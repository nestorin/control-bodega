import inspect
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from firebase_functions import https_fn

import labeling


class _Snapshot:
    def __init__(self, data=None, doc_id=None, reference=None):
        self.exists = data is not None
        self._data = data
        self.id = doc_id
        self.reference = reference

    def to_dict(self):
        return self._data


class _Reference:
    def __init__(self, path, documents):
        self.path = path
        self.id = path.rsplit("/", 1)[-1]
        self._documents = documents

    def collection(self, collection_id):
        return _Collection(f"{self.path}/{collection_id}", self._documents)

    def get(self):
        return _Snapshot(self._documents.get(self.path))


class _Query:
    def __init__(self, path, filters):
        self.path = path
        self.filters = filters

    def where(self, field_path, op_string, value):
        return _Query(self.path, self.filters + [(field_path, op_string, value)])


class _Collection:
    def __init__(self, path, documents):
        self.path = path
        self._documents = documents
        self._sequence = 0

    def document(self, document_id=None):
        if document_id is None:
            self._sequence += 1
            document_id = f"generated-{self._sequence}"
        return _Reference(f"{self.path}/{document_id}", self._documents)

    def where(self, field_path, op_string, value):
        return _Query(self.path, [(field_path, op_string, value)])


class _Transaction:
    def __init__(self, documents):
        self.documents = documents
        self.sets = []
        self.updates = []
        self.queries = []
        self._read_versions = {}  # path -> version at time of read
        self._wrote = False

    def begin(self):
        """Start a new transaction attempt: a fresh read phase, same audit trail."""
        self._wrote = False
        self.queries = []

    def _assert_read_before_write(self):
        # Firestore rejects a transaction that reads after writing
        # ("Attempted read after write in a transaction").
        if self._wrote:
            raise AssertionError("Attempted read after write in a transaction")

    def get(self, reference):
        self._assert_read_before_write()
        if isinstance(reference, _Query):
            self.queries.append(reference)
            # Handle collectionGroup queries
            if reference.path.startswith("__collectionGroup__/"):
                collection_id = reference.path.split("/", 1)[1]
                for path, data in self.documents.items():
                    # Check if this document has a subcollection with the given name
                    # by checking if any document path starts with path/collection_id/
                    prefix = f"{path}/{collection_id}/"
                    for sub_path, sub_data in self.documents.items():
                        if sub_path.startswith(prefix):
                            # Filters are data-field filters only: Firestore rejects a
                            # relative `__name__` filter on a collection group.
                            match = True
                            for field_path, op_string, value in reference.filters:
                                if sub_data.get(field_path) != value:
                                    match = False
                                    break
                            if match:
                                doc_id = sub_path.rsplit("/", 1)[-1]
                                ref = _Reference(sub_path, self.documents)
                                yield _Snapshot(sub_data, doc_id, ref)
                                if "version" in sub_data:
                                    self._read_versions[sub_path] = sub_data["version"]
                return
            for path, data in self.documents.items():
                if path.startswith(f"{reference.path}/") and all(
                    op_string == "==" and data.get(field_path) == value
                    for field_path, op_string, value in reference.filters
                ):
                    doc_id = path.rsplit("/", 1)[-1]
                    ref = _Reference(path, self.documents)
                    yield _Snapshot(data, doc_id, ref)
                    # Track version for optimistic locking simulation
                    if "version" in data:
                        self._read_versions[path] = data["version"]
            return
        if isinstance(reference, _Collection):
            # Collection query with no filters
            for path, data in self.documents.items():
                if path.startswith(f"{reference.path}/"):
                    doc_id = path.rsplit("/", 1)[-1]
                    ref = _Reference(path, self.documents)
                    yield _Snapshot(data, doc_id, ref)
                    if "version" in data:
                        self._read_versions[path] = data["version"]
            return
        data = self.documents.get(reference.path)
        doc_id = reference.path.rsplit("/", 1)[-1] if reference.path else None
        ref = _Reference(reference.path, self.documents)
        yield _Snapshot(data, doc_id, ref)
        if data and "version" in data:
            self._read_versions[reference.path] = data["version"]

    def set(self, reference, data):
        self._wrote = True
        self.sets.append((reference, data))
        self.documents[reference.path] = data

    def update(self, reference, data):
        self._wrote = True
        # Simulate optimistic locking: check if document version matches what we read
        if reference.path in self._read_versions:
            read_version = self._read_versions[reference.path]
            current_version = self.documents.get(reference.path, {}).get("version")
            if current_version is not None and current_version != read_version:
                # Version changed since read - simulate Firestore abort
                raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")
            # Also check if update version is exactly read_version + 1
            if "version" in data and data["version"] != read_version + 1:
                raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")
        self.updates.append((reference.path, data))
        self.documents[reference.path] = {**self.documents[reference.path], **data}


class _Database:
    def __init__(self, documents):
        self.documents = documents
        self.transaction_value = _Transaction(documents)

    def collection(self, collection_id):
        return _Collection(collection_id, self.documents)

    def collection_group(self, collection_id):
        # Mirrors the Python Admin SDK: collection groups live on the client.
        return _Query(f"__collectionGroup__/{collection_id}", [])

    def document(self, path):
        return _Reference(path, self.documents)

    def transaction(self):
        self.transaction_value.begin()
        return self.transaction_value


class CreateBatchCallableTests(unittest.TestCase):
    def setUp(self):
        self.uid = "pilot-supervisor"
        self.documents = {
            f"organizations/{labeling.ORG_ID}/users/{self.uid}": {
                "userId": self.uid,
                "organizationId": labeling.ORG_ID,
                "status": "ACTIVE",
                "role": "SUPERVISOR",
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            }
        }
        self.database = _Database(self.documents)

    def payload(self, **overrides):
        payload = {
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "idempotencyKey": "123e4567-e89b-12d3-a456-426614174000",
            "labelingCompanyId": "labeling-co-1",
            "labelingCompanyName": "Labeling Co",
            "receiverName": "Receiver Name",
            "deliveredByName": "Warehouse Driver",
            "lines": [{
                "trackingKey": "product-1|LOT-1|2027-01-01",
                "productId": "product-1",
                "productSnapshot": {"id": "product-1", "sku": "SKU-1", "name": "Product One"},
                "lotKey": "LOT-1",
                "lotSnapshot": "LOT-1",
                "expiryKey": "2027-01-01",
                "expiryDate": "2027-01-01",
                "estimatedBoxes": 10,
                "estimatedPallets": 1,
            }],
        }
        payload.update(overrides)
        return payload

    def request(self, payload):
        return SimpleNamespace(auth=SimpleNamespace(uid=self.uid, token={}), data=payload)

    def invoke(self, payload):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.createBatch)(self.request(payload))

    def test_rejects_warehouse_outside_pilot_scope(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(warehouseId="wh_tehuacan_1"))

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assertEqual(self.database.transaction_value.sets, [])

    def test_requires_uuid_idempotency_key(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(idempotencyKey=None))

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(raised.exception.message, "idempotencyKey is invalid")
        self.assertEqual(self.database.transaction_value.sets, [])

    def test_reuses_matching_idempotency_key_without_duplicate_writes(self):
        first = self.invoke(self.payload())
        writes_after_first = len(self.database.transaction_value.sets)

        repeated = self.invoke(self.payload())

        self.assertFalse(first["idempotent"])
        self.assertTrue(repeated["idempotent"])
        self.assertEqual(repeated["batchId"], first["batchId"])
        self.assertEqual(len(self.database.transaction_value.sets), writes_after_first)

    def test_rejects_changed_payload_for_existing_idempotency_key(self):
        self.invoke(self.payload())

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(receiverName="Different Receiver"))

        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "IDEMPOTENCY_KEY_REUSED")

    def test_creates_draft_batch_lines_audit_and_idempotency_receipt(self):
        result = self.invoke(self.payload())

        self.assertEqual(result, {
            "batchId": "generated-1",
            "correlationId": "generated-1",
            "version": 1,
            "idempotent": False,
        })
        writes = {reference.path: data for reference, data in self.database.transaction_value.sets}
        batch = writes[f"organizations/{labeling.ORG_ID}/labelingBatches/generated-1"]
        self.assertEqual(batch["status"], "draft")
        self.assertEqual(batch["version"], 1)
        self.assertEqual(batch["estimatedTotals"], {"boxes": 10, "pallets": 1})
        self.assertEqual(batch["createdBy"], self.uid)
        self.assertIn(
            f"organizations/{labeling.ORG_ID}/labelingBatches/generated-1/lines/generated-1",
            writes,
        )
        self.assertIn(
            f"organizations/{labeling.ORG_ID}/auditEvents/generated-1",
            writes,
        )
        receipt = writes[
            f"organizations/{labeling.ORG_ID}/labelingIdempotency/123e4567-e89b-12d3-a456-426614174000"
        ]
        self.assertEqual(receipt["operation"], "createBatch")
        self.assertEqual(receipt["resourceId"], result["batchId"])


class PlanBatchCallableTests(unittest.TestCase):
    def setUp(self):
        self.uid = "pilot-supervisor"
        self.batch_id = "batch-1"
        self.batch_path = f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}"
        self.documents = {
            f"organizations/{labeling.ORG_ID}/users/{self.uid}": {
                "userId": self.uid,
                "organizationId": labeling.ORG_ID,
                "status": "ACTIVE",
                "role": "SUPERVISOR",
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            },
            self.batch_path: {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "status": "draft",
                "version": 1,
                "estimatedTotals": {"boxes": 10, "pallets": 1},
                "lines": {},
            },
        }
        self.database = _Database(self.documents)

    def payload(self, **overrides):
        payload = {
            "batchId": self.batch_id,
            "expectedVersion": 1,
            "idempotencyKey": "123e4567-e89b-12d3-a456-426614174002",
        }
        payload.update(overrides)
        return payload

    def request(self, payload):
        return SimpleNamespace(auth=SimpleNamespace(uid=self.uid, token={}), data=payload)

    def invoke(self, payload):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.planLabelingBatch)(self.request(payload))

    def test_transitions_draft_to_planned_recalculates_totals(self):
        # Setup: batch in draft with lines
        self.documents[f"{self.batch_path}/lines/line-1"] = {
            "estimatedBoxes": 10,
            "estimatedPallets": 1,
            "trackingKey": "product-1|LOT-1|2027-01-01",
        }
        self.documents[f"{self.batch_path}/lines/line-2"] = {
            "estimatedBoxes": 20,
            "estimatedPallets": 2,
            "trackingKey": "product-2|LOT-2|2027-02-01",
        }

        result = self.invoke(self.payload())

        self.assertEqual(result, {
            "batchId": self.batch_id,
            "correlationId": self.batch_id,
            "version": 2,
            "idempotent": False,
        })
        # Check batch updated to planned with recalculated totals
        writes = {ref.path: data for ref, data in self.database.transaction_value.sets}
        updates = self.database.transaction_value.updates
        self.assertEqual(updates[0][0], f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}")
        self.assertEqual(updates[0][1]["status"], "planned")
        self.assertEqual(updates[0][1]["version"], 2)
        self.assertEqual(updates[0][1]["estimatedTotals"], {"boxes": 30, "pallets": 3})

    def test_rejects_non_draft_batch(self):
        self.documents[self.batch_path]["status"] = "planned"
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())
        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Batch is not draft")

    def test_rejects_version_conflict(self):
        # First call with wrong version should fail
        # Add lines first so the correct version call can succeed
        self.documents[f"{self.batch_path}/lines/line-1"] = {
            "estimatedBoxes": 10,
            "estimatedPallets": 1,
            "trackingKey": "product-1|LOT-1|2027-01-01",
        }
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(expectedVersion=999))
        self.assertEqual(raised.exception.code, "aborted")
        self.assertEqual(raised.exception.message, "VERSION_CONFLICT")
        # Correct version should succeed
        result = self.invoke(self.payload())
        self.assertEqual(result["version"], 2)

    def test_rejects_missing_batch(self):
        self.documents.pop(self.batch_path)
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())
        self.assertEqual(raised.exception.code, "not-found")

    def test_rejects_warehouse_outside_pilot_scope(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["warehouseId"] = "wh_tehuacan_1"
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())
        self.assertEqual(raised.exception.code, "permission-denied")
        self.assertEqual(self.database.transaction_value.sets, [])

    def test_reuses_idempotency_key(self):
        # Add lines so the calls succeed
        self.documents[f"{self.batch_path}/lines/line-1"] = {
            "estimatedBoxes": 10,
            "estimatedPallets": 1,
            "trackingKey": "product-1|LOT-1|2027-01-01",
        }
        first = self.invoke(self.payload())
        self.assertFalse(first["idempotent"])
        repeated = self.invoke(self.payload())
        self.assertTrue(repeated["idempotent"])
        self.assertEqual(repeated["batchId"], first["batchId"])

    def test_rejects_different_batch_same_idempotency_key(self):
        # Different batchId with same idempotencyKey should fail
        # First, add lines to the original batch so the first call succeeds
        self.documents[f"{self.batch_path}/lines/line-1"] = {
            "estimatedBoxes": 10,
            "estimatedPallets": 1,
            "trackingKey": "product-1|LOT-1|2027-01-01",
        }
        self.invoke(self.payload())
        # Set up the different batch document with lines
        different_batch_path = f"organizations/{labeling.ORG_ID}/labelingBatches/different-batch"
        self.documents[different_batch_path] = {
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "draft",
            "version": 1,
            "estimatedTotals": {"boxes": 0, "pallets": 0},
            "lines": {},
        }
        self.documents[f"{different_batch_path}/lines/line-1"] = {
            "estimatedBoxes": 5,
            "estimatedPallets": 1,
            "trackingKey": "product-2|LOT-2|2027-02-01",
        }
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(batchId="different-batch"))
        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "IDEMPOTENCY_KEY_REUSED")

    def test_rejects_empty_lines(self):
        # Batch with no lines should fail
        self.documents[f"{self.batch_path}/lines"] = {}
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())
        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertIn("lines", raised.exception.message.lower())

    def test_rejects_lines_with_zero_boxes(self):
        # Lines with zero boxes should fail
        self.documents[f"{self.batch_path}/lines/line-1"] = {
            "estimatedBoxes": 0,
            "estimatedPallets": 1,
            "trackingKey": "product-1|LOT-1|2027-01-01",
        }
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())
        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertIn("boxes", raised.exception.message.lower())

    def test_rejects_lines_with_zero_pallets(self):
        # Lines with zero pallets should fail
        self.documents[f"{self.batch_path}/lines/line-1"] = {
            "estimatedBoxes": 10,
            "estimatedPallets": 0,
            "trackingKey": "product-1|LOT-1|2027-01-01",
        }
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())
        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertIn("pallets", raised.exception.message.lower())

    def test_sets_opened_at_when_planning(self):
        # Verify openedAt is set when transitioning to planned
        self.documents[f"{self.batch_path}/lines/line-1"] = {
            "estimatedBoxes": 10,
            "estimatedPallets": 1,
            "trackingKey": "product-1|LOT-1|2027-01-01",
        }
        result = self.invoke(self.payload())
        self.assertEqual(result["version"], 2)
        writes = {ref.path: data for ref, data in self.database.transaction_value.sets}
        updates = self.database.transaction_value.updates
        batch_update = updates[0][1]
        self.assertEqual(batch_update["status"], "planned")
        self.assertIn("openedAt", batch_update)
        self.assertIsNotNone(batch_update["openedAt"])


class ScanSourcePalletCallableTests(unittest.TestCase):
    """Tests for scanSourcePallet callable - scans QR and returns pallet info without mutating."""

    def setUp(self):
        self.uid = "pilot-supervisor"
        self.batch_id = "batch-scan-test"
        self.batch_path = f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}"
        self.documents = {
            f"organizations/{labeling.ORG_ID}/users/{self.uid}": {
                "userId": self.uid,
                "organizationId": labeling.ORG_ID,
                "status": "ACTIVE",
                "role": "SUPERVISOR",
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            },
            f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}": {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "status": "planned",
                "version": 1,
                "estimatedTotals": {"boxes": 20, "pallets": 2},
                "actualTotals": {"assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0},
            },
            f"{self.batch_path}/lines/line-1": {
                "productId": "prod-agua-mineral",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
                "trackingKey": "prod-agua-mineral|LOT-1|2027-01-01",
                "estimatedBoxes": 20,
                "estimatedPallets": 2,
            },
        }
        self.database = _Database(self.documents)

    def payload(self, **overrides):
        payload = {
            "batchId": self.batch_id,
            "qrCode": "TQR-001",
        }
        payload.update(overrides)
        return payload

    def request(self, payload):
        return SimpleNamespace(auth=SimpleNamespace(uid=self.uid, token={}), data=payload)

    def invoke(self, payload):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.scanSourcePallet)(self.request(payload))

    def test_returns_pallet_snapshot_for_valid_qr(self):
        """Valid QR returns pallet snapshot with product, lot, expiry, boxes."""
        # Setup: a reception pallet exists in Firestore
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-001"] = {
            "id": "rec-001",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "COMPLETED",
            "folio": "OC-001",
            "supplierName": "Proveedor Test",
            "logisticsProvider": "Logística Test",
            "productName": "AGUA MINERAL 355 ML C/24 PZS S",
            "palletCount": 1,
            "plannedPallets": [{
                "palletNumber": 1,
                "lineIndex": 0,
                "productId": "prod-agua-mineral",
                "productName": "AGUA MINERAL 355 ML C/24 PZS S",
                "quantity": 24,
                "unit": "cajas",
                "piecesPerBox": 24,
                "cajasPorTarima": 48,
                "qrIdentifier": "TQR-001",
                "status": "COMPLETED",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
            }],
        }

        result = self.invoke(self.payload())

        self.assertEqual(result, {
            "found": True,
            "palletId": "rec-001",
            "qrCode": "TQR-001",
            "productId": "prod-agua-mineral",
            "productName": "AGUA MINERAL 355 ML C/24 PZS S",
            "lotKey": "LOT-1",
            "expiryKey": "2027-01-01",
            "quantity": 24,
            "unit": "cajas",
            "cajasPorTarima": 48,
            "status": "COMPLETED",
            "sourceBoxes": 24,
            "eligibleForHandoff": True,
            "idempotent": False,
        })

    def test_rejects_invalid_qr(self):
        """Invalid/unknown QR returns not found."""
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(qrCode="TQR-INVALID"))

        self.assertEqual(raised.exception.code, "not-found")
        self.assertEqual(raised.exception.message, "Pallet not found")

    def test_rejects_duplicate_qr_already_assigned(self):
        """QR already assigned to another assignment should be rejected."""
        # Setup: reception pallet exists
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-001"] = {
            "id": "rec-001",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "COMPLETED",
            "plannedPallets": [{
                "palletNumber": 1,
                "lineIndex": 0,
                "productId": "prod-agua-mineral",
                "productName": "AGUA MINERAL 355 ML C/24 PZS S",
                "quantity": 24,
                "unit": "cajas",
                "piecesPerBox": 24,
                "cajasPorTarima": 48,
                "qrIdentifier": "TQR-001",
                "status": "COMPLETED",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
            }],
        }
        # First, add an existing assignment with this QR in the SAME batch
        self.documents[f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}/assignments/assignment-1"] = {
            "assignmentId": "assignment-1",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "batchId": self.batch_id,
            "sourcePalletId": "rec-001",
            "sourceQr": "TQR-001",
            "trackingKey": "prod-agua-mineral|LOT-1|2027-01-01",
            "sourceBoxes": 10,
            "confirmedBoxes": 10,
            "status": "confirmed",
        }

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "QR already assigned")

    def test_rejects_qr_from_other_warehouse(self):
        """QR from different warehouse should be rejected."""
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-wh2"] = {
            "id": "rec-wh2",
            "organizationId": labeling.ORG_ID,
            "warehouseId": "wh_tehuacan_1",
            "status": "COMPLETED",
            "plannedPallets": [{
                "palletNumber": 1,
                "lineIndex": 0,
                "productId": "prod-other",
                "productName": "OTRO PRODUCTO",
                "quantity": 10,
                "unit": "cajas",
                "piecesPerBox": 10,
                "cajasPorTarima": 20,
                "qrIdentifier": "TQR-WH2",
                "status": "COMPLETED",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
            }],
        }

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(qrCode="TQR-WH2"))

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assertEqual(raised.exception.message, "Pallet not in pilot warehouse")


class ConfirmHandoffCallableTests(unittest.TestCase):
    """Tests for confirmHandoff callable - confirms physical boxes and creates assignment."""

    def setUp(self):
        self.uid = "pilot-supervisor"
        self.batch_id = "batch-handoff-test"
        self.batch_path = f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}"
        self.documents = {
            f"organizations/{labeling.ORG_ID}/users/{self.uid}": {
                "userId": self.uid,
                "organizationId": labeling.ORG_ID,
                "status": "ACTIVE",
                "role": "SUPERVISOR",
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            },
            f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}": {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "status": "planned",
                "version": 1,
                "estimatedTotals": {"boxes": 20, "pallets": 1},
                "actualTotals": {"assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0},
            },
            f"{self.batch_path}/lines/line-1": {
                "productId": "prod-agua-mineral",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
                "trackingKey": "prod-agua-mineral|LOT-1|2027-01-01",
                "estimatedBoxes": 20,
                "estimatedPallets": 1,
            },
        }
        self.database = _Database(self.documents)

    def payload(self, **overrides):
        payload = {
            "batchId": self.batch_id,
            "qrCode": "TQR-001",
            "confirmedBoxes": 20,
            "expectedVersion": 1,
            "idempotencyKey": "123e4567-e89b-12d3-a456-426614174003",
        }
        payload.update(overrides)
        return payload

    def request(self, payload):
        return SimpleNamespace(auth=SimpleNamespace(uid=self.uid, token={}), data=payload)

    def invoke(self, payload):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.confirmHandoff)(self.request(payload))

    def test_confirms_handoff_creates_assignment_and_updates_totals(self):
        """Valid handoff creates assignment and updates batch totals."""
        # Setup: reception pallet exists
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-001"] = {
            "id": "rec-001",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "COMPLETED",
            "folio": "OC-001",
            "supplierName": "Proveedor Test",
            "logisticsProvider": "Logística Test",
            "productName": "AGUA MINERAL 355 ML C/24 PZS S",
            "palletCount": 1,
            "plannedPallets": [{
                "palletNumber": 1,
                "lineIndex": 0,
                "productId": "prod-agua-mineral",
                "productName": "AGUA MINERAL 355 ML C/24 PZS S",
                "quantity": 24,
                "unit": "cajas",
                "piecesPerBox": 24,
                "cajasPorTarima": 48,
                "qrIdentifier": "TQR-001",
                "status": "COMPLETED",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
            }],
        }

        result = self.invoke(self.payload())

        # Verify result
        self.assertEqual(result, {
            "batchId": self.batch_id,
            "assignmentId": "generated-1",
            "correlationId": self.batch_id,
            "version": 2,
            "idempotent": False,
        })

        # Verify batch updated
        writes = {ref.path: data for ref, data in self.database.transaction_value.sets}
        updates = self.database.transaction_value.updates
        batch_update = updates[0][1]
        self.assertEqual(batch_update["status"], "in_progress")
        self.assertEqual(batch_update["version"], 2)
        self.assertEqual(batch_update["actualTotals"], {"assigned": 20, "returned": 0, "loss": 0, "pending": 0, "output": 0})

        # Verify assignment created
        assignment = writes[f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}/assignments/generated-1"]
        self.assertEqual(assignment["batchId"], self.batch_id)
        self.assertEqual(assignment["sourcePalletId"], "rec-001")
        self.assertEqual(assignment["sourceQr"], "TQR-001")
        self.assertEqual(assignment["trackingKey"], "prod-agua-mineral|LOT-1|2027-01-01")
        self.assertEqual(assignment["sourceBoxes"], 24)
        self.assertEqual(assignment["confirmedBoxes"], 20)
        self.assertEqual(assignment["status"], "confirmed")

        # Verify ledger event created
        ledger = writes[f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}/ledger/generated-1"]
        self.assertEqual(ledger["action"], "HANDOFF")
        self.assertEqual(ledger["quantityDelta"], 20)

    def test_rejects_confirmed_boxes_exceeding_source(self):
        """Confirmed boxes cannot exceed source pallet boxes."""
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-001"] = {
            "id": "rec-001",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "COMPLETED",
            "plannedPallets": [{
                "palletNumber": 1,
                "lineIndex": 0,
                "productId": "prod-agua-mineral",
                "productName": "AGUA MINERAL 355 ML C/24 PZS S",
                "quantity": 10,
                "unit": "cajas",
                "piecesPerBox": 10,
                "cajasPorTarima": 20,
                "qrIdentifier": "TQR-001",
                "status": "COMPLETED",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
            }],
        }

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(confirmedBoxes=25))  # exceeds source 10

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertIn("confirmedboxes", raised.exception.message.lower())

    def test_rejects_handoff_for_unplanned_product(self):
        """QR for product not in batch lines should be rejected."""
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-001"] = {
            "id": "rec-001",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "COMPLETED",
            "plannedPallets": [{
                "palletNumber": 1,
                "lineIndex": 0,
                "productId": "prod-other",
                "productName": "OTRO PRODUCTO",
                "quantity": 24,
                "unit": "cajas",
                "piecesPerBox": 24,
                "cajasPorTarima": 48,
                "qrIdentifier": "TQR-001",
                "status": "COMPLETED",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
            }],
        }

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "not-found")
        self.assertIn("not in batch", raised.exception.message.lower())

    def test_rejects_handoff_for_already_assigned_qr(self):
        """QR already assigned to another assignment should be rejected."""
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-001"] = {
            "id": "rec-001",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "COMPLETED",
            "plannedPallets": [{
                "palletNumber": 1,
                "lineIndex": 0,
                "productId": "prod-agua-mineral",
                "productName": "AGUA MINERAL 355 ML C/24 PZS S",
                "quantity": 24,
                "unit": "cajas",
                "piecesPerBox": 24,
                "cajasPorTarima": 48,
                "qrIdentifier": "TQR-001",
                "status": "COMPLETED",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
            }],
        }
        # Existing assignment with same QR in the SAME batch
        self.documents[f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}/assignments/assignment-1"] = {
            "assignmentId": "assignment-1",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "batchId": self.batch_id,
            "sourcePalletId": "rec-001",
            "sourceQr": "TQR-001",
            "trackingKey": "prod-agua-mineral|LOT-1|2027-01-01",
            "sourceBoxes": 24,
            "confirmedBoxes": 24,
            "status": "confirmed",
        }

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "QR already assigned")

    def test_rejects_handoff_for_non_draft_batch(self):
        """Batch must be in planned status to confirm handoff."""
        self.documents[f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}"]["status"] = "draft"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Batch is not planned")

    def test_rejects_handoff_for_version_conflict(self):
        """Optimistic locking prevents concurrent handoffs."""
        # Setup: reception pallet exists
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-001"] = {
            "id": "rec-001",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "COMPLETED",
            "plannedPallets": [{
                "palletNumber": 1,
                "lineIndex": 0,
                "productId": "prod-agua-mineral",
                "productName": "AGUA MINERAL 355 ML C/24 PZS S",
                "quantity": 24,
                "unit": "cajas",
                "piecesPerBox": 24,
                "cajasPorTarima": 48,
                "qrIdentifier": "TQR-001",
                "status": "COMPLETED",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
            }],
        }
        self.documents[f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}"]["version"] = 999

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "aborted")
        self.assertEqual(raised.exception.message, "VERSION_CONFLICT")

    def test_reuses_idempotency_key(self):
        """Same idempotencyKey returns same assignment without duplication."""
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-001"] = {
            "id": "rec-001",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "COMPLETED",
            "plannedPallets": [{
                "palletNumber": 1,
                "lineIndex": 0,
                "productId": "prod-agua-mineral",
                "productName": "AGUA MINERAL 355 ML C/24 PZS S",
                "quantity": 24,
                "unit": "cajas",
                "piecesPerBox": 24,
                "cajasPorTarima": 48,
                "qrIdentifier": "TQR-001",
                "status": "COMPLETED",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
            }],
        }

        first = self.invoke(self.payload())
        self.assertFalse(first["idempotent"])

        repeated = self.invoke(self.payload())
        self.assertTrue(repeated["idempotent"])
        self.assertEqual(repeated["assignmentId"], first["assignmentId"])


class AddBatchLineCallableTests(unittest.TestCase):
    def setUp(self):
        self.uid = "pilot-supervisor"
        self.batch_id = "batch-1"
        self.batch_path = f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}"
        self.documents = {
            f"organizations/{labeling.ORG_ID}/users/{self.uid}": {
                "userId": self.uid,
                "organizationId": labeling.ORG_ID,
                "status": "ACTIVE",
                "role": "SUPERVISOR",
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            },
            self.batch_path: {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "status": "draft",
                "version": 1,
                "estimatedTotals": {"boxes": 0, "pallets": 0},
            },
        }
        self.database = _Database(self.documents)

    def payload(self, **overrides):
        payload = {
            "requestId": "123e4567-e89b-12d3-a456-426614174001",
            "batchId": self.batch_id,
            "expectedVersion": 1,
            "line": {
                "trackingKey": "product-2|LOT-2|2027-02-01",
                "productId": "product-2",
                "productSnapshot": {"id": "product-2", "sku": "SKU-2", "name": "Product Two"},
                "lotKey": "LOT-2",
                "lotSnapshot": "LOT-2",
                "expiryKey": "2027-02-01",
                "expiryDate": "2027-02-01",
                "estimatedBoxes": 20,
                "estimatedPallets": 2,
            },
        }
        payload.update(overrides)
        return payload

    def request(self, payload):
        return SimpleNamespace(auth=SimpleNamespace(uid=self.uid, token={}), data=payload)

    def invoke(self, payload):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.addBatchLine)(self.request(payload))

    def test_adds_line_updates_version_and_writes_audit(self):
        result = self.invoke(self.payload())

        self.assertEqual(result, {
            "batchId": self.batch_id,
            "lineId": "generated-1",
            "correlationId": self.batch_id,
            "version": 2,
            "idempotent": False,
        })
        self.assertEqual(self.database.transaction_value.updates, [(
            self.batch_path,
            {
                "estimatedTotals": {"boxes": 20, "pallets": 2},
                "version": 2,
                "updatedAt": labeling.firestore.SERVER_TIMESTAMP,
            },
        )])
        writes = {reference.path: data for reference, data in self.database.transaction_value.sets}
        line = writes[f"{self.batch_path}/lines/generated-1"]
        self.assertEqual(line["batchId"], self.batch_id)
        self.assertEqual(line["trackingKey"], "product-2|LOT-2|2027-02-01")
        audit = writes[f"organizations/{labeling.ORG_ID}/auditEvents/generated-1"]
        self.assertEqual(audit["action"], "ADD_LINE")
        self.assertEqual(audit["actorUserId"], self.uid)

    def test_rejects_missing_batch(self):
        self.documents.pop(self.batch_path)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "not-found")
        self.assertEqual(self.database.transaction_value.sets, [])

    def test_rejects_non_draft_batch(self):
        self.documents[self.batch_path]["status"] = "planned"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Batch is not draft")

    def test_reuses_matching_request_id_without_duplicate_writes(self):
        first = self.invoke(self.payload())
        writes_after_first = len(self.database.transaction_value.sets)
        updates_after_first = len(self.database.transaction_value.updates)

        repeated = self.invoke(self.payload())

        self.assertFalse(first["idempotent"])
        self.assertTrue(repeated["idempotent"])
        self.assertEqual(repeated["lineId"], first["lineId"])
        self.assertEqual(len(self.database.transaction_value.sets), writes_after_first)
        self.assertEqual(len(self.database.transaction_value.updates), updates_after_first)

    def test_rejects_member_without_pilot_warehouse_scope(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["warehouseId"] = "wh_tehuacan_1"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assertEqual(self.database.transaction_value.sets, [])


class RegisterReturnCallableTests(unittest.TestCase):
    """Tests for registerReturn callable - registers physical return of a source pallet from the labeler."""

    def setUp(self):
        self.uid = "pilot-supervisor"
        self.batch_id = "batch-return-test"
        self.batch_path = f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}"
        self.assignment_id = "assignment-1"
        self.assignment_path = f"{self.batch_path}/assignments/{self.assignment_id}"
        self.documents = {
            f"organizations/{labeling.ORG_ID}/users/{self.uid}": {
                "userId": self.uid,
                "organizationId": labeling.ORG_ID,
                "status": "ACTIVE",
                "role": "SUPERVISOR",
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            },
            self.batch_path: {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "status": "in_progress",
                "version": 1,
                "estimatedTotals": {"boxes": 20, "pallets": 1},
                "actualTotals": {"assigned": 20, "returned": 0, "loss": 0, "pending": 20, "output": 0},
            },
            f"{self.batch_path}/lines/line-1": {
                "productId": "prod-agua-mineral",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
                "trackingKey": "prod-agua-mineral|LOT-1|2027-01-01",
                "estimatedBoxes": 20,
                "estimatedPallets": 1,
                "assignedBoxes": 20,
                "returnedBoxes": 0,
                "approvedLossBoxes": 0,
                "pendingBoxes": 20,
                "outputBoxes": 0,
            },
            self.assignment_path: {
                "assignmentId": self.assignment_id,
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "batchId": self.batch_id,
                "sourcePalletId": "rec-001",
                "sourceQr": "TQR-001",
                "trackingKey": "prod-agua-mineral|LOT-1|2027-01-01",
                "sourceBoxes": 24,
                "confirmedBoxes": 20,
                "returnedBoxes": 0,
                "status": "confirmed",
                "actorUserId": self.uid,
                "actorRole": "SUPERVISOR",
                "correlationId": self.batch_id,
                "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:00:00Z",
            },
        }
        self.database = _Database(self.documents)

    def payload(self, **overrides):
        payload = {
            "assignmentId": self.assignment_id,
            "receivedBoxes": 20,
            "expectedVersion": 1,
            "idempotencyKey": "123e4567-e89b-12d3-a456-426614174004",
        }
        payload.update(overrides)
        return payload

    def payload_with_source_qr(self, **overrides):
        payload = {
            "sourceQr": "TQR-001",
            "receivedBoxes": 20,
            "expectedVersion": 1,
            "idempotencyKey": "123e4567-e89b-12d3-a456-426614174004",
        }
        payload.update(overrides)
        return payload

    def request(self, payload):
        return SimpleNamespace(auth=SimpleNamespace(uid=self.uid, token={}), data=payload)

    def invoke(self, payload):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.registerReturn)(self.request(payload))

    def test_registers_return_full_no_shortage(self):
        """Full return without shortage updates assignment, line, batch and creates ledger."""
        result = self.invoke(self.payload())

        self.assertEqual(result, {
            "batchId": self.batch_id,
            "returnId": "generated-1",
            "assignmentId": self.assignment_id,
            "receivedBoxes": 20,
            "shortageBoxes": 0,
            "shortageReason": None,
            "correlationId": self.batch_id,
            "version": 2,
            "idempotent": False,
        })

        # Verify assignment updated
        updates = self.database.transaction_value.updates
        assignment_update = None
        for path, data in updates:
            if path == self.assignment_path:
                assignment_update = data
                break
        self.assertIsNotNone(assignment_update)
        self.assertEqual(assignment_update["returnedBoxes"], 20)

        # Verify line updated
        line_update = None
        for path, data in updates:
            if path.endswith("/lines/line-1"):
                line_update = data
                break
        self.assertIsNotNone(line_update)
        self.assertEqual(line_update["returnedBoxes"], 20)

        # Verify batch updated
        batch_update = None
        for path, data in updates:
            if path == self.batch_path:
                batch_update = data
                break
        self.assertIsNotNone(batch_update)
        self.assertEqual(batch_update["version"], 2)
        self.assertEqual(batch_update["actualTotals"]["returned"], 20)
        self.assertEqual(batch_update["actualTotals"]["pending"], 0)

        # Verify return created (nested under batch)
        writes = {ref.path: data for ref, data in self.database.transaction_value.sets}
        return_doc = writes[f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}/returns/generated-1"]
        self.assertEqual(return_doc["receivedBoxes"], 20)
        self.assertEqual(return_doc["shortageBoxes"], 0)
        self.assertEqual(return_doc["status"], "completed")

        # Verify ledger event
        ledger = writes[f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}/ledger/generated-1"]
        self.assertEqual(ledger["action"], "RETURN")
        self.assertEqual(ledger["quantityDelta"], -20)

    def test_registers_return_partial_with_shortage_creates_discrepancy(self):
        """Partial return with shortage creates discrepancy and updates pending."""
        result = self.invoke(self.payload(receivedBoxes=15, shortageReason="damaged_during_labeling"))

        self.assertEqual(result["receivedBoxes"], 15)
        self.assertEqual(result["shortageBoxes"], 5)
        self.assertEqual(result["shortageReason"], "damaged_during_labeling")

        # Verify discrepancy created (nested under batch)
        writes = {ref.path: data for ref, data in self.database.transaction_value.sets}
        discrepancy = None
        for path, data in writes.items():
            if path.startswith(f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}/discrepancies/"):
                discrepancy = data
                break
        self.assertIsNotNone(discrepancy)
        self.assertEqual(discrepancy["boxes"], 5)
        self.assertEqual(discrepancy["reason"], "damaged_during_labeling")
        self.assertEqual(discrepancy["status"], "pending")

        # Verify batch pending reflects shortage
        updates = self.database.transaction_value.updates
        batch_update = None
        for path, data in updates:
            if path == self.batch_path:
                batch_update = data
                break
        self.assertIsNotNone(batch_update)
        # pending = 20 - 15 = 5 (shortage boxes become pending)
        self.assertEqual(batch_update["actualTotals"]["pending"], 5)

    def test_rejects_excess_received_boxes(self):
        """Received boxes exceeding available should be rejected."""
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(receivedBoxes=25))  # exceeds available 20

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertIn("exceed available", raised.exception.message.lower())

    def test_rejects_negative_received_boxes(self):
        """Negative received boxes should be rejected."""
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(receivedBoxes=-5))

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertIn("non-negative", raised.exception.message.lower())

    def test_rejects_shortage_without_reason(self):
        """Shortage without reason should be rejected."""
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(receivedBoxes=15, shortageReason=None))

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertIn("required", raised.exception.message.lower())

    def test_rejects_invalid_shortage_reason(self):
        """Invalid shortage reason should be rejected."""
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(receivedBoxes=15, shortageReason="invalid_reason"))

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertIn("invalid", raised.exception.message.lower())

    def test_rejects_missing_assignment(self):
        """Missing assignment should be rejected."""
        self.documents.pop(self.assignment_path)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "not-found")
        self.assertIn("assignment", raised.exception.message.lower())

    def test_rejects_batch_not_in_progress(self):
        """Batch not in in_progress should be rejected."""
        self.documents[self.batch_path]["status"] = "planned"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertIn("in progress", raised.exception.message.lower())

    def test_rejects_version_conflict(self):
        """Optimistic locking prevents concurrent returns."""
        self.documents[self.batch_path]["version"] = 999

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "aborted")
        self.assertEqual(raised.exception.message, "VERSION_CONFLICT")

    def test_rejects_cross_warehouse_access(self):
        """User without warehouse scope should be rejected."""
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["warehouseId"] = "wh_tehuacan_1"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "permission-denied")

    def test_reuses_idempotency_key(self):
        """Same idempotencyKey returns same return without duplication."""
        first = self.invoke(self.payload())
        self.assertFalse(first["idempotent"])

        repeated = self.invoke(self.payload())
        self.assertTrue(repeated["idempotent"])
        self.assertEqual(repeated["returnId"], first["returnId"])
        self.assertEqual(repeated["assignmentId"], first["assignmentId"])

    def test_works_with_source_qr_instead_of_assignment_id(self):
        """Can invoke with sourceQr instead of assignmentId."""
        result = self.invoke(self.payload_with_source_qr())
        self.assertEqual(result["assignmentId"], self.assignment_id)
        self.assertEqual(result["receivedBoxes"], 20)

    def test_rejects_duplicate_return_for_same_qr(self):
        """Second return for same QR should be rejected."""
        # First return
        first = self.invoke(self.payload())
        self.assertEqual(first["version"], 2)

        # Second return for same QR with different idempotency key and correct expected version
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(idempotencyKey="123e4567-e89b-12d3-a456-426614174005", expectedVersion=2))

        self.assertEqual(raised.exception.code, "already-exists")
        self.assertIn("already registered", raised.exception.message.lower())

    def collection_group_queries(self):
        return [
            query
            for query in self.database.transaction_value.queries
            if query.path.startswith("__collectionGroup__/")
        ]

    def test_resolves_assignment_with_an_organization_scoped_collection_group_query(self):
        """The assignment lookup uses a client collection group filtered by data fields.

        Regression guard: the previous implementation called
        `DocumentReference.collectionGroup` (absent from the Python Admin SDK) and
        filtered by a relative `__name__` (rejected by Firestore with
        "__key__ filter value must be a Key").
        """
        self.invoke(self.payload())

        queries = self.collection_group_queries()
        self.assertEqual(len(queries), 1)
        self.assertEqual(
            queries[0].filters,
            [
                ("organizationId", "==", labeling.ORG_ID),
                ("assignmentId", "==", self.assignment_id),
            ],
        )
        self.assertNotIn("__name__", [field for field, _op, _value in queries[0].filters])

    def test_resolves_source_qr_with_an_organization_scoped_collection_group_query(self):
        """The sourceQr lookup keeps the organization scope and the confirmed status."""
        self.invoke(self.payload_with_source_qr())

        queries = self.collection_group_queries()
        self.assertEqual(len(queries), 1)
        self.assertEqual(
            queries[0].filters,
            [
                ("organizationId", "==", labeling.ORG_ID),
                ("sourceQr", "==", "TQR-001"),
                ("status", "==", "confirmed"),
            ],
        )


class CreateOutputPalletsCallableTests(unittest.TestCase):
    """Tests for createOutputPallets - publishes worked output pallets from returned boxes."""

    def setUp(self):
        self.uid = "pilot-operator"
        self.batch_id = "batch-output-test"
        self.batch_path = f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}"
        self.tracking_key = "prod-agua-mineral|LOT-1|2027-01-01"
        self.second_tracking_key = "prod-agua-mineral|LOT-2|2027-01-01"
        self.projection_id = f"{labeling.PILOT_WAREHOUSE_ID}_prod-agua-mineral__LOT-1__2027-01-01"
        self.second_projection_id = f"{labeling.PILOT_WAREHOUSE_ID}_prod-agua-mineral__LOT-2__2027-01-01"
        self.return_id = "return-1"
        self.return_path = f"{self.batch_path}/returns/{self.return_id}"
        self.second_return_id = "return-2"
        self.second_return_path = f"{self.batch_path}/returns/{self.second_return_id}"
        self.third_return_id = "return-3"
        self.third_return_path = f"{self.batch_path}/returns/{self.third_return_id}"
        self.line_path = f"{self.batch_path}/lines/line-1"
        self.second_line_path = f"{self.batch_path}/lines/line-2"
        self.assignment_path = f"{self.batch_path}/assignments/assignment-1"
        self.idempotency_key = "123e4567-e89b-12d3-a456-426614174005"
        self.documents = {
            f"organizations/{labeling.ORG_ID}/users/{self.uid}": {
                "userId": self.uid,
                "organizationId": labeling.ORG_ID,
                "status": "ACTIVE",
                "role": "OPERATOR",
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            },
            self.batch_path: {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "status": "in_progress",
                "version": 1,
                "estimatedTotals": {"boxes": 20, "pallets": 1},
                "actualTotals": {"assigned": 20, "returned": 20, "loss": 0, "pending": 0, "output": 0},
            },
            self.line_path: {
                "productId": "prod-agua-mineral",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
                "trackingKey": self.tracking_key,
                "estimatedBoxes": 24,
                "estimatedPallets": 2,
                "assignedBoxes": 24,
                "returnedBoxes": 24,
                "approvedLossBoxes": 0,
                "pendingBoxes": 0,
                "outputBoxes": 0,
            },
            self.second_line_path: {
                "productId": "prod-agua-mineral",
                "lotKey": "LOT-2",
                "expiryKey": "2027-01-01",
                "trackingKey": self.second_tracking_key,
                "estimatedBoxes": 5,
                "estimatedPallets": 1,
                "assignedBoxes": 5,
                "returnedBoxes": 5,
                "approvedLossBoxes": 0,
                "pendingBoxes": 0,
                "outputBoxes": 0,
            },
            self.return_path: {
                "returnId": self.return_id,
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "batchId": self.batch_id,
                "assignmentId": "assignment-1",
                "sourceQr": "TQR-001",
                "trackingKey": self.tracking_key,
                "receivedBoxes": 20,
                "workedBoxes": 0,
                "shortageBoxes": 0,
                "status": "completed",
                "actorUserId": self.uid,
                "correlationId": self.batch_id,
                "createdAt": "2026-01-01T00:00:00Z",
            },
            self.second_return_path: {
                "returnId": self.second_return_id,
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "batchId": self.batch_id,
                "assignmentId": "assignment-1",
                "sourceQr": "TQR-002",
                "trackingKey": self.tracking_key,
                "receivedBoxes": 4,
                "workedBoxes": 0,
                "shortageBoxes": 0,
                "status": "completed",
                "actorUserId": self.uid,
                "correlationId": self.batch_id,
                "createdAt": "2026-01-01T00:00:00Z",
            },
            self.third_return_path: {
                "returnId": self.third_return_id,
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "batchId": self.batch_id,
                "assignmentId": "assignment-2",
                "sourceQr": "TQR-003",
                "trackingKey": self.second_tracking_key,
                "receivedBoxes": 5,
                "workedBoxes": 0,
                "shortageBoxes": 0,
                "status": "completed",
                "actorUserId": self.uid,
                "correlationId": self.batch_id,
                "createdAt": "2026-01-01T00:00:00Z",
            },
            self.assignment_path: {
                "assignmentId": "assignment-1",
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "batchId": self.batch_id,
                "sourcePalletId": "rec-001",
                "sourceQr": "TQR-001",
                "trackingKey": self.tracking_key,
                "sourceBoxes": 20,
                "confirmedBoxes": 20,
                "returnedBoxes": 20,
                "status": "confirmed",
            },
        }
        self.database = _Database(self.documents)

    def payload(self, **overrides):
        payload = {
            "batchId": self.batch_id,
            "expectedVersion": 1,
            "idempotencyKey": self.idempotency_key,
            "outputs": [
                {
                    "trackingKey": self.tracking_key,
                    "boxes": 10,
                    "sourceAllocation": [
                        {"type": "return", "refId": self.return_id, "boxes": 10},
                    ],
                },
            ],
        }
        payload.update(overrides)
        return payload

    def request(self, payload, uid=None, auth=True):
        return SimpleNamespace(
            auth=SimpleNamespace(uid=uid or self.uid, token={}) if auth else None,
            data=payload,
        )

    def invoke(self, payload, uid=None, auth=True):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.createOutputPallets)(self.request(payload, uid, auth))

    def assert_no_writes(self):
        self.assertEqual(self.database.transaction_value.sets, [])
        self.assertEqual(self.database.transaction_value.updates, [])

    def written_documents(self):
        return {reference.path: data for reference, data in self.database.transaction_value.sets}

    def updated_documents(self):
        return {path: data for path, data in self.database.transaction_value.updates}

    def test_publishes_output_pallet_and_updates_server_state(self):
        result = self.invoke(self.payload())

        self.assertEqual(result, {
            "batchId": self.batch_id,
            "correlationId": self.batch_id,
            "version": 2,
            "outputPallets": [
                {
                    "outputPalletId": "generated-1",
                    "outputQr": f"TQR-{self.batch_id}-001",
                    "trackingKey": self.tracking_key,
                    "boxes": 10,
                    "status": "created",
                    "sourceAllocation": [
                        {
                            "type": "return",
                            "refId": self.return_id,
                            "boxes": 10,
                            "trackingKey": self.tracking_key,
                        },
                    ],
                },
            ],
            "idempotent": False,
        })

        pallet = self.written_documents()[f"{self.batch_path}/outputPallets/generated-1"]
        self.assertEqual(pallet["outputPalletId"], "generated-1")
        self.assertEqual(pallet["organizationId"], labeling.ORG_ID)
        self.assertEqual(pallet["warehouseId"], labeling.PILOT_WAREHOUSE_ID)
        self.assertEqual(pallet["batchId"], self.batch_id)
        self.assertEqual(pallet["outputQr"], f"TQR-{self.batch_id}-001")
        self.assertEqual(pallet["status"], "created")
        self.assertIs(pallet["createdAt"], labeling.firestore.SERVER_TIMESTAMP)
        self.assertEqual(pallet["sourceAllocation"][0]["trackingKey"], self.tracking_key)

        updates = self.updated_documents()
        self.assertEqual(updates[self.return_path]["workedBoxes"], 10)
        self.assertEqual(updates[self.line_path]["outputBoxes"], 10)
        self.assertEqual(updates[self.batch_path]["actualTotals"]["output"], 10)
        self.assertEqual(updates[self.batch_path]["version"], 2)

    def test_batch_update_keeps_returned_pending_and_status_untouched(self):
        self.invoke(self.payload())

        batch_update = self.updated_documents()[self.batch_path]
        self.assertEqual(batch_update["actualTotals"]["returned"], 20)
        self.assertEqual(batch_update["actualTotals"]["pending"], 0)
        self.assertNotIn("status", batch_update)

    def test_writes_pallets_returns_lines_ledger_projections_batch_and_receipt_in_order(self):
        self.invoke(self.payload())

        self.assertEqual(
            [reference.path for reference, _ in self.database.transaction_value.sets],
            [
                f"{self.batch_path}/outputPallets/generated-1",
                f"{self.batch_path}/ledger/generated-1",
                f"{self.batch_path}/projections/{self.projection_id}",
                f"organizations/{labeling.ORG_ID}/labelingIdempotency/{self.idempotency_key}",
            ],
        )
        self.assertEqual(
            [path for path, _ in self.database.transaction_value.updates],
            [
                self.return_path,
                self.line_path,
                self.batch_path,
            ],
        )

    def test_projection_carries_the_sdd_state_fields(self):
        self.invoke(self.payload())

        projection = self.written_documents()[f"{self.batch_path}/projections/{self.projection_id}"]
        self.assertEqual(projection["receivedBoxes"], 24)
        self.assertEqual(projection["inLabelingBoxes"], 0)
        self.assertEqual(projection["workedBoxes"], 10)
        self.assertEqual(projection["ledgerCursor"], "generated-1")
        self.assertIs(projection["updatedAt"], labeling.firestore.SERVER_TIMESTAMP)

    def test_projection_keeps_the_boxes_still_in_labeling(self):
        self.documents[self.line_path]["returnedBoxes"] = 12
        self.documents[self.line_path]["assignedBoxes"] = 20
        self.documents[self.line_path]["approvedLossBoxes"] = 2

        self.invoke(self.payload())

        projection = self.written_documents()[f"{self.batch_path}/projections/{self.projection_id}"]
        self.assertEqual(projection["receivedBoxes"], 12)
        self.assertEqual(projection["inLabelingBoxes"], 6)

    def test_ledger_event_records_the_negative_output_delta(self):
        self.invoke(self.payload())

        ledger = self.written_documents()[f"{self.batch_path}/ledger/generated-1"]
        self.assertEqual(ledger["entityType"], "labeling_output_pallet")
        self.assertEqual(ledger["action"], "OUTPUT_PALLET")
        self.assertEqual(ledger["entityId"], "generated-1")
        self.assertEqual(ledger["trackingKey"], self.tracking_key)
        self.assertEqual(ledger["quantityDelta"], -10)
        self.assertEqual(ledger["organizationId"], labeling.ORG_ID)
        self.assertEqual(ledger["warehouseId"], labeling.PILOT_WAREHOUSE_ID)

    def test_requires_authentication(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(), auth=False)

        self.assertEqual(raised.exception.code, "unauthenticated")
        self.assert_no_writes()

    def test_rejects_membership_without_output_permission(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "AUDITOR"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assertEqual(raised.exception.message, "Create output pallets denied")
        self.assert_no_writes()

    def test_rejects_inactive_membership(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["status"] = "INACTIVE"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Active organization membership required")
        self.assert_no_writes()

    def test_rejects_missing_batch(self):
        self.documents.pop(self.batch_path)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "not-found")
        self.assertEqual(raised.exception.message, "Labeling batch not found")
        self.assert_no_writes()

    def test_rejects_batch_outside_the_pilot_warehouse(self):
        self.documents[self.batch_path]["warehouseId"] = "wh_tehuacan_1"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assertEqual(raised.exception.message, "Warehouse access denied")
        self.assert_no_writes()

    def test_rejects_batch_not_in_progress(self):
        self.documents[self.batch_path]["status"] = "planned"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Batch is not in progress")
        self.assert_no_writes()

    def test_rejects_version_conflict(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(expectedVersion=2))

        self.assertEqual(raised.exception.code, "aborted")
        self.assertEqual(raised.exception.message, "VERSION_CONFLICT")
        self.assert_no_writes()

    def test_rejects_assignment_source_type(self):
        payload = self.payload()
        payload["outputs"][0]["sourceAllocation"][0]["type"] = "assignment"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(payload)

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(raised.exception.message, "sourceAllocation type must be return")
        self.assert_no_writes()

    def test_rejects_duplicate_ref_id_within_an_output(self):
        payload = self.payload()
        payload["outputs"][0]["sourceAllocation"].append(
            {"type": "return", "refId": self.return_id, "boxes": 0}
        )
        payload["outputs"][0]["sourceAllocation"][1]["boxes"] = 0

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(payload)

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(
            raised.exception.message,
            "sourceAllocation refId must be unique within an output",
        )
        self.assert_no_writes()

    def test_rejects_allocation_sum_mismatch(self):
        payload = self.payload()
        payload["outputs"][0]["sourceAllocation"][0]["boxes"] = 9

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(payload)

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(
            raised.exception.message,
            "sourceAllocation boxes must sum to output boxes",
        )
        self.assert_no_writes()

    def test_rejects_empty_outputs(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(outputs=[]))

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(raised.exception.message, "outputs is invalid")
        self.assert_no_writes()

    def test_rejects_more_outputs_than_the_cap(self):
        output = {
            "trackingKey": self.tracking_key,
            "boxes": 1,
            "sourceAllocation": [{"type": "return", "refId": self.return_id, "boxes": 1}],
        }

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(outputs=[dict(output) for _ in range(51)]))

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(raised.exception.message, "outputs is invalid")
        self.assert_no_writes()

    def test_rejects_source_without_returned_balance(self):
        self.documents[self.return_path]["workedBoxes"] = 20

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Source return has no returned balance")
        self.assert_no_writes()

    def test_rejects_source_balance_exceeded(self):
        self.documents[self.return_path]["receivedBoxes"] = 5

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(raised.exception.message, "Source return returned balance exceeded")
        self.assert_no_writes()

    def test_rejects_conservation_violation(self):
        self.documents[self.line_path]["returnedBoxes"] = 5

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(raised.exception.message, "Conservation violated for trackingKey")
        self.assert_no_writes()

    def test_rejects_source_return_of_another_tracking_key(self):
        self.documents[self.return_path]["trackingKey"] = "prod-agua-mineral|LOT-2|2027-01-01"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(
            raised.exception.message,
            "Source return trackingKey does not match the output",
        )
        self.assert_no_writes()

    def test_rejects_source_return_of_another_batch(self):
        self.documents[self.return_path]["batchId"] = "batch-other"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(
            raised.exception.message,
            "Source return does not belong to the batch",
        )
        self.assert_no_writes()

    def test_rejects_two_tracking_keys_inside_one_output(self):
        payload = self.payload(outputs=[
            {
                "trackingKey": self.tracking_key,
                "boxes": 10,
                "sourceAllocation": [
                    {"type": "return", "refId": self.return_id, "boxes": 6},
                    {"type": "return", "refId": self.third_return_id, "boxes": 4},
                ],
            },
        ])

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(payload)

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(
            raised.exception.message,
            "Source return trackingKey does not match the output",
        )
        self.assert_no_writes()

    def test_accepts_two_tracking_keys_in_one_call(self):
        payload = self.payload(outputs=[
            {
                "trackingKey": self.tracking_key,
                "boxes": 10,
                "sourceAllocation": [{"type": "return", "refId": self.return_id, "boxes": 10}],
            },
            {
                "trackingKey": self.second_tracking_key,
                "boxes": 5,
                "sourceAllocation": [{"type": "return", "refId": self.third_return_id, "boxes": 5}],
            },
        ])

        result = self.invoke(payload)

        self.assertEqual(
            [pallet["trackingKey"] for pallet in result["outputPallets"]],
            [self.tracking_key, self.second_tracking_key],
        )
        self.assertEqual(
            [pallet["outputQr"] for pallet in result["outputPallets"]],
            [f"TQR-{self.batch_id}-001", f"TQR-{self.batch_id}-002"],
        )
        updates = self.updated_documents()
        self.assertEqual(updates[self.return_path]["workedBoxes"], 10)
        self.assertEqual(updates[self.third_return_path]["workedBoxes"], 5)
        self.assertEqual(updates[self.line_path]["outputBoxes"], 10)
        self.assertEqual(updates[self.second_line_path]["outputBoxes"], 5)
        writes = self.written_documents()
        self.assertEqual(
            writes[f"{self.batch_path}/projections/{self.projection_id}"]["workedBoxes"],
            10,
        )
        self.assertEqual(
            writes[f"{self.batch_path}/projections/{self.second_projection_id}"]["workedBoxes"],
            5,
        )

    def test_partial_failure_writes_nothing(self):
        # The first output is valid, the second source has no returned balance.
        # The whole transaction must be rejected before the first write.
        self.documents[self.third_return_path]["workedBoxes"] = 5
        payload = self.payload(outputs=[
            {
                "trackingKey": self.tracking_key,
                "boxes": 10,
                "sourceAllocation": [{"type": "return", "refId": self.return_id, "boxes": 10}],
            },
            {
                "trackingKey": self.second_tracking_key,
                "boxes": 5,
                "sourceAllocation": [{"type": "return", "refId": self.third_return_id, "boxes": 5}],
            },
        ])

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(payload)

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Source return has no returned balance")
        self.assert_no_writes()

    def test_rejects_missing_source_return(self):
        self.documents.pop(self.return_path)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "not-found")
        self.assertEqual(raised.exception.message, "Source return not found")
        self.assert_no_writes()

    def test_rejects_output_qr_already_used_by_a_batch_pallet(self):
        self.documents[f"{self.batch_path}/outputPallets/existing-1"] = {
            "outputPalletId": "existing-1",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "batchId": self.batch_id,
            "outputQr": f"TQR-{self.batch_id}-001",
            "trackingKey": self.tracking_key,
            "boxes": 4,
            "status": "created",
        }
        self.documents[f"{self.batch_path}/outputPallets/existing-2"] = {
            "outputPalletId": "existing-2",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "batchId": self.batch_id,
            "outputQr": f"TQR-{self.batch_id}-003",
            "trackingKey": self.tracking_key,
            "boxes": 4,
            "status": "created",
        }

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "Output QR already exists")
        self.assert_no_writes()

    def test_rejects_output_qr_already_used_by_a_source_assignment(self):
        self.documents[self.assignment_path]["sourceQr"] = f"TQR-{self.batch_id}-001"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "Output QR already exists")
        self.assert_no_writes()

    def test_splits_a_return_into_several_output_pallets(self):
        payload = self.payload(outputs=[
            {
                "trackingKey": self.tracking_key,
                "boxes": 10,
                "sourceAllocation": [{"type": "return", "refId": self.return_id, "boxes": 10}],
            },
            {
                "trackingKey": self.tracking_key,
                "boxes": 10,
                "sourceAllocation": [{"type": "return", "refId": self.return_id, "boxes": 10}],
            },
        ])

        result = self.invoke(payload)

        self.assertEqual(
            [pallet["outputQr"] for pallet in result["outputPallets"]],
            [f"TQR-{self.batch_id}-001", f"TQR-{self.batch_id}-002"],
        )
        self.assertEqual(
            [pallet["outputPalletId"] for pallet in result["outputPallets"]],
            ["generated-1", "generated-2"],
        )
        self.assertEqual(self.updated_documents()[self.return_path]["workedBoxes"], 20)
        self.assertEqual(self.updated_documents()[self.line_path]["outputBoxes"], 20)
        projection = self.written_documents()[f"{self.batch_path}/projections/{self.projection_id}"]
        self.assertEqual(projection["workedBoxes"], 20)
        self.assertEqual(projection["ledgerCursor"], "generated-2")

    def test_merges_two_returns_into_one_output_pallet(self):
        payload = self.payload(outputs=[
            {
                "trackingKey": self.tracking_key,
                "boxes": 10,
                "sourceAllocation": [
                    {"type": "return", "refId": self.return_id, "boxes": 6},
                    {"type": "return", "refId": self.second_return_id, "boxes": 4},
                ],
            },
        ])

        result = self.invoke(payload)

        self.assertEqual(len(result["outputPallets"]), 1)
        self.assertEqual(
            result["outputPallets"][0]["sourceAllocation"],
            [
                {"type": "return", "refId": self.return_id, "boxes": 6, "trackingKey": self.tracking_key},
                {
                    "type": "return",
                    "refId": self.second_return_id,
                    "boxes": 4,
                    "trackingKey": self.tracking_key,
                },
            ],
        )
        updates = self.updated_documents()
        self.assertEqual(updates[self.return_path]["workedBoxes"], 6)
        self.assertEqual(updates[self.second_return_path]["workedBoxes"], 4)
        self.assertEqual(updates[self.line_path]["outputBoxes"], 10)

    def test_reuses_idempotency_key_without_duplicate_writes(self):
        first = self.invoke(self.payload())
        writes_after_first = len(self.database.transaction_value.sets)

        repeated = self.invoke(self.payload())

        self.assertFalse(first["idempotent"])
        self.assertTrue(repeated["idempotent"])
        self.assertEqual(repeated["outputPallets"], first["outputPallets"])
        self.assertEqual(repeated["version"], first["version"])
        self.assertEqual(len(self.database.transaction_value.sets), writes_after_first)

    def test_rejects_idempotency_key_reused_with_a_different_payload(self):
        self.invoke(self.payload())

        payload = self.payload()
        payload["outputs"][0]["boxes"] = 8
        payload["outputs"][0]["sourceAllocation"][0]["boxes"] = 8

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(payload)

        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "IDEMPOTENCY_KEY_REUSED")

    def test_requires_uuid_idempotency_key(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(idempotencyKey="not-a-uuid"))

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(raised.exception.message, "idempotencyKey is invalid")
        self.assert_no_writes()

    def test_records_the_idempotency_receipt_at_organization_scope(self):
        self.invoke(self.payload())

        receipt = self.written_documents()[
            f"organizations/{labeling.ORG_ID}/labelingIdempotency/{self.idempotency_key}"
        ]
        self.assertEqual(receipt["kind"], labeling.CREATE_OUTPUT_PALLETS_KIND)
        self.assertEqual(receipt["operation"], "createOutputPallets")
        self.assertEqual(receipt["resourceId"], self.batch_id)
        self.assertEqual(receipt["result"]["outputPallets"][0]["outputQr"], f"TQR-{self.batch_id}-001")
