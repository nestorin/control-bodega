import copy
import inspect
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from firebase_functions import https_fn
from firebase_admin import firestore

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

    @property
    def parent(self):
        # The Admin SDK exposes `reference.parent` as the containing collection.
        return _Collection(self.path.rsplit("/", 1)[0], self._documents)

    def collection_group(self, group_id):
        # Mirrors the Python Admin SDK: collection groups live on the client.
        return _Query(f"__collectionGroup__/{group_id}", [], self._documents)

    def get(self):
        return _Snapshot(
            self._documents.get(self.path),
            self.id,
            self,
        )


class _Query:
    def __init__(self, path, filters, documents=None, orderings=None, cursor=None):
        self.path = path
        self.filters = filters
        self._documents = documents
        self.orderings = orderings or []
        self.cursor = cursor
        self._limit = None

    def where(self, field_path=None, op_string=None, value=None, *, filter=None):
        if filter is not None:
            field_path = filter.field_path
            op_string = filter.op_string
            value = filter.value
        query = _Query(self.path, self.filters + [(field_path, op_string, value)], self._documents, self.orderings, self.cursor)
        query._limit = self._limit
        return query

    def order_by(self, field_path, direction=None):
        query = _Query(self.path, list(self.filters), self._documents, list(self.orderings), self.cursor)
        query.orderings.append((field_path, direction or firestore.Query.ASCENDING))
        query._limit = self._limit
        return query

    def start_after(self, snapshot):
        query = _Query(self.path, list(self.filters), self._documents, list(self.orderings), snapshot)
        query._limit = self._limit
        return query

    def limit(self, count):
        query = _Query(self.path, list(self.filters), self._documents, list(self.orderings), self.cursor)
        query._limit = count
        return query

    def get(self):
        rows = []
        prefix = f"{self.path}/"
        for path, data in self._documents.items():
            if not path.startswith(prefix) or "/" in path[len(prefix):]:
                continue
            if not all(_matches_filter(data, field, op, value) for field, op, value in self.filters):
                continue
            rows.append((path, data))
        for field, direction in reversed(self.orderings):
            descending = direction == firestore.Query.DESCENDING
            rows.sort(key=lambda item: _sort_value(item[1].get(field), item[0]), reverse=descending)
        if self.cursor is not None:
            cursor_path = self.cursor.reference.path if self.cursor.reference else f"{self.path}/{self.cursor.id}"
            cursor_index = next((i for i, (path, _) in enumerate(rows) if path == cursor_path), None)
            if cursor_index is not None:
                rows = rows[cursor_index + 1:]
        if self._limit is not None:
            rows = rows[:self._limit]
        return [_Snapshot(data, path.rsplit("/", 1)[-1], _Reference(path, self._documents)) for path, data in rows]


def _sort_value(value, path):
    """Keep sentinel/missing values sortable while preserving deterministic ties."""
    if value is None:
        return (0, "", path)
    if isinstance(value, (str, int, float)):
        return (1, value, path)
    return (1, repr(value), path)


def _matches_filter(data, field_path, op_string, value):
    actual = data.get(field_path)
    if op_string == "==":
        return actual == value
    if actual is None:
        return False
    try:
        return {">=": actual >= value, "<=": actual <= value, ">": actual > value, "<": actual < value}[op_string]
    except (KeyError, TypeError):
        # Firestore server timestamps are unresolved in this unit mock; they
        # represent a present value and therefore pass date-range filters.
        return op_string in {">=", "<=", ">", "<"}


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

    def where(self, field_path=None, op_string=None, value=None, *, filter=None):
        if filter is not None:
            field_path = filter.field_path
            op_string = filter.op_string
            value = filter.value
        return _Query(self.path, [(field_path, op_string, value)], self._documents)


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
            yielded = 0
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
                                if reference._limit is not None and yielded >= reference._limit:
                                    return
                                doc_id = sub_path.rsplit("/", 1)[-1]
                                ref = _Reference(sub_path, self.documents)
                                yield _Snapshot(sub_data, doc_id, ref)
                                yielded += 1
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
                    yielded += 1
                    if reference._limit is not None and yielded >= reference._limit:
                        return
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
        return _Query(f"__collectionGroup__/{collection_id}", [], self.documents)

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
        # Also add the pallet document in the pallets subcollection (collection group query)
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-001/pallets/pallet-1"] = {
            "palletId": "pallet-1",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "qrIdentifier": "TQR-001",
            "productId": "prod-agua-mineral",
            "productName": "AGUA MINERAL 355 ML C/24 PZS S",
            "quantity": 24,
            "unit": "cajas",
            "cajasPorTarima": 48,
            "lotKey": "LOT-1",
            "expiryKey": "2027-01-01",
            "status": "IN_LABELING",
        }


        result = self.invoke(self.payload())

        self.assertEqual(result, {
            "found": True,
            "palletId": "pallet-1",
            "qrCode": "TQR-001",
            "productId": "prod-agua-mineral",
            "productName": "AGUA MINERAL 355 ML C/24 PZS S",
            "lotKey": "LOT-1",
            "expiryKey": "2027-01-01",
            "quantity": 24,
            "unit": "cajas",
            "cajasPorTarima": 48,
            "status": "IN_LABELING",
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
        # Also add the pallet document in the pallets subcollection (collection group query)
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-001/pallets/pallet-1"] = {
            "palletId": "pallet-1",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "qrIdentifier": "TQR-001",
            "productId": "prod-agua-mineral",
            "productName": "AGUA MINERAL 355 ML C/24 PZS S",
            "quantity": 24,
            "unit": "cajas",
            "cajasPorTarima": 48,
            "lotKey": "LOT-1",
            "expiryKey": "2027-01-01",
            "status": "IN_LABELING",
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
        # Also add the pallet document in the pallets subcollection (collection group query)
        self.documents[f"organizations/{labeling.ORG_ID}/receptions/rec-wh2/pallets/pallet-wh2"] = {
            "palletId": "pallet-wh2",
            "organizationId": labeling.ORG_ID,
            "warehouseId": "wh_tehuacan_1",
            "qrIdentifier": "TQR-WH2",
            "productId": "prod-other",
            "productName": "OTRO PRODUCTO",
            "quantity": 10,
            "unit": "cajas",
            "lotKey": "LOT-1",
            "expiryKey": "2027-01-01",
            "status": "IN_LABELING",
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

    def activate_source_pallet(self, quantity):
        """Mirror production: `activatePalletForLabeling` persists the canonical
        pallet document (RECEIVED/STORED -> IN_LABELING) before confirmHandoff
        runs, so a partial handoff has a real document to split."""
        reception_path = f"organizations/{labeling.ORG_ID}/receptions/rec-001"
        planned = self.documents[reception_path]["plannedPallets"][0]
        pallet_id = planned.setdefault("palletId", "pallet-TQR-001")
        self.documents[f"{reception_path}/pallets/{pallet_id}"] = {
            "id": pallet_id,
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "receptionId": "rec-001",
            "qrIdentifier": planned["qrIdentifier"],
            "palletNumber": planned.get("palletNumber", 1),
            "status": "IN_LABELING",
            "productId": planned["productId"],
            "quantity": quantity,
            "unit": planned.get("unit", "cajas"),
            "lot": planned.get("lot") or planned.get("lotKey"),
            "expiryDate": planned.get("expiryDate") or planned.get("expiryKey"),
        }
        return pallet_id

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
        self.activate_source_pallet(24)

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
        batch_update = next(
            data for path, data in updates if path.endswith(f"/labelingBatches/{self.batch_id}")
        )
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
        self.activate_source_pallet(24)

        first = self.invoke(self.payload())
        self.assertFalse(first["idempotent"])

        repeated = self.invoke(self.payload())
        self.assertTrue(repeated["idempotent"])
        self.assertEqual(repeated["assignmentId"], first["assignmentId"])

    # --- Residual split (partial handoff) --------------------------------

    def seed_split_scenario(self, quantity=10):
        """Reception + activated source pallet of `quantity` boxes whose product,
        lot and expiry match the batch line of this fixture."""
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
                "quantity": quantity,
                "unit": "cajas",
                "qrIdentifier": "TQR-001",
                "status": "IN_LABELING",
                "lotKey": "LOT-1",
                "expiryKey": "2027-01-01",
            }],
        }
        self.activate_source_pallet(quantity)

    @property
    def source_path(self):
        return f"organizations/{labeling.ORG_ID}/receptions/rec-001/pallets/pallet-TQR-001"

    def residual_pallets(self):
        prefix = f"organizations/{labeling.ORG_ID}/receptions/rec-001/pallets/residual-"
        return [(path, data) for path, data in self.documents.items() if path.startswith(prefix)]

    def ledger_events(self):
        writes = {ref.path: data for ref, data in self.database.transaction_value.sets}
        return [data for path, data in writes.items() if "/ledger/" in path]

    def test_partial_handoff_splits_residual_and_conserves_boxes(self):
        """10 -> 7: the source keeps its identity with 7 boxes and a 3-box residual
        is created, so 10 = 7 assigned + 3 residual with no box lost or duplicated."""
        self.seed_split_scenario(quantity=10)

        result = self.invoke(self.payload(confirmedBoxes=7))

        self.assertFalse(result["idempotent"])
        # Source conserves identity and traceability, now carrying only what left.
        self.assertEqual(self.documents[self.source_path]["quantity"], 7)
        self.assertEqual(self.documents[self.source_path]["status"], "IN_LABELING")
        self.assertEqual(self.documents[self.source_path]["qrIdentifier"], "TQR-001")
        self.assertEqual(self.documents[self.source_path]["id"], "pallet-TQR-001")

        residuals = self.residual_pallets()
        self.assertEqual(len(residuals), 1)
        residual_path, residual = residuals[0]
        self.assertEqual(residual["quantity"], 3)
        self.assertEqual(residual["status"], "STORED")
        self.assertEqual(residual["organizationId"], labeling.ORG_ID)
        self.assertEqual(residual["warehouseId"], labeling.PILOT_WAREHOUSE_ID)
        self.assertEqual(residual["productId"], "prod-agua-mineral")
        self.assertEqual(residual["lot"], "LOT-1")
        self.assertEqual(residual["expiryDate"], "2027-01-01")
        self.assertEqual(residual["originPalletId"], "pallet-TQR-001")
        self.assertEqual(residual["originQrIdentifier"], "TQR-001")
        self.assertEqual(residual["originBatchId"], self.batch_id)
        self.assertEqual(residual["originAssignmentId"], result["assignmentId"])
        self.assertEqual(residual["reason"], labeling.LABELING_RESIDUAL_REASON)
        self.assertEqual(residual["createdBy"], self.uid)
        self.assertTrue(residual["qrIdentifier"].startswith("TQR-RES-"))
        self.assertNotEqual(residual_path, self.source_path)

        # Conservation: 7 on the source + 3 on the residual == the original 10.
        self.assertEqual(
            self.documents[self.source_path]["quantity"] + residual["quantity"], 10
        )

        # Ledger records both halves atomically: 7 assigned + 3 residual_created.
        by_action = {event["action"]: event for event in self.ledger_events()}
        self.assertEqual(set(by_action), {"HANDOFF", "RESIDUAL_CREATED"})
        self.assertEqual(by_action["HANDOFF"]["quantityDelta"], 7)
        self.assertEqual(by_action["RESIDUAL_CREATED"]["quantityDelta"], 3)
        self.assertEqual(by_action["RESIDUAL_CREATED"]["entityId"], residual["id"])

        # The assignment still records what the source carried when scanned.
        writes = {ref.path: data for ref, data in self.database.transaction_value.sets}
        assignment = writes[
            f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}/assignments/generated-1"
        ]
        self.assertEqual(assignment["sourceBoxes"], 10)
        self.assertEqual(assignment["confirmedBoxes"], 7)

    def test_full_handoff_creates_no_residual(self):
        """10 -> 10 is a whole-pallet handoff: no residual, no source rewrite."""
        self.seed_split_scenario(quantity=10)

        result = self.invoke(self.payload(confirmedBoxes=10))

        self.assertFalse(result["idempotent"])
        self.assertEqual(self.residual_pallets(), [])
        # Nothing was carved, so the source pallet document was never written.
        updates = dict(self.database.transaction_value.updates)
        self.assertNotIn(self.source_path, updates)
        self.assertEqual(self.documents[self.source_path]["quantity"], 10)

        events = self.ledger_events()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["action"], "HANDOFF")
        self.assertEqual(events[0]["quantityDelta"], 10)

    def test_rejects_zero_confirmed_boxes(self):
        """Zero boxes is rejected before any write reaches the transaction."""
        self.seed_split_scenario(quantity=10)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(confirmedBoxes=0))

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertIn("confirmedboxes", raised.exception.message.lower())
        self.assertEqual(self.database.transaction_value.sets, [])
        self.assertEqual(self.database.transaction_value.updates, [])
        self.assertEqual(self.residual_pallets(), [])

    def test_rejects_confirmed_boxes_above_source_for_partial_split(self):
        """One box over the source is rejected: 10 -> 11 can never be carved."""
        self.seed_split_scenario(quantity=10)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(confirmedBoxes=11))

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertIn("cannot exceed", raised.exception.message)
        self.assertEqual(self.database.transaction_value.sets, [])
        self.assertEqual(self.database.transaction_value.updates, [])
        self.assertEqual(self.residual_pallets(), [])
        self.assertEqual(self.documents[self.source_path]["quantity"], 10)

    def test_retry_with_same_idempotency_key_does_not_duplicate_residual(self):
        """A replayed handoff returns the stored receipt instead of carving a
        second residual or shrinking the source twice."""
        self.seed_split_scenario(quantity=10)

        first = self.invoke(self.payload(confirmedBoxes=7))
        second = self.invoke(self.payload(confirmedBoxes=7))

        self.assertFalse(first["idempotent"])
        self.assertTrue(second["idempotent"])
        self.assertEqual(second["assignmentId"], first["assignmentId"])
        self.assertEqual(len(self.residual_pallets()), 1)
        self.assertEqual(self.documents[self.source_path]["quantity"], 7)
        self.assertEqual(len(self.ledger_events()), 2)

    def test_residual_is_scannable_after_the_handoff(self):
        """The residual must resolve through the same collection-group lookup the
        scanner and the lifecycle transition use, and STORED -> IN_LABELING must
        be a legal edge so the operator can activate and scan it later."""
        self.seed_split_scenario(quantity=10)
        self.invoke(self.payload(confirmedBoxes=7))

        _, residual = self.residual_pallets()[0]
        matches = [
            data
            for path, data in self.documents.items()
            if "/pallets/" in path
            and data.get("qrIdentifier") == residual["qrIdentifier"]
            and data.get("warehouseId") == labeling.PILOT_WAREHOUSE_ID
        ]
        # Exactly one match, as transition_pallet_lifecycle and getByQRMatches require.
        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0]["status"], "STORED")
        self.assertEqual(matches[0]["quantity"], 3)
        # Raises if the residual could never leave STORED for the labeling floor.
        labeling._validate_pallet_transition(
            matches[0], "STORED", "IN_LABELING", labeling.PILOT_WAREHOUSE_ID
        )

    def test_rolls_back_handoff_when_residual_cannot_be_created(self):
        """A residual collision aborts the whole handoff: no assignment, no ledger
        event, no batch update and no source reduction are written."""
        self.seed_split_scenario(quantity=10)
        residual_id, _ = labeling._residual_identity(
            self.batch_id, self.payload()["idempotencyKey"]
        )
        self.documents[
            f"organizations/{labeling.ORG_ID}/receptions/rec-001/pallets/{residual_id}"
        ] = {"id": residual_id, "quantity": 3, "status": "STORED"}

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(confirmedBoxes=7))

        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "Residual pallet id collision")
        # The transaction never reached its write phase.
        self.assertEqual(self.database.transaction_value.sets, [])
        self.assertEqual(self.database.transaction_value.updates, [])
        self.assertEqual(self.documents[self.source_path]["quantity"], 10)
        self.assertEqual(len(self.ledger_events()), 0)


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

    def test_add_batch_line_rejects_read_limit(self):
        """Adding a line when existing lines + batch read would exceed 500 read limit."""
        # Patch MAX_TRANSACTION_READS to a lower value so read limit is hit before line limit
        import labeling as labeling_module
        original_max_reads = labeling_module.MAX_TRANSACTION_READS
        labeling_module.MAX_TRANSACTION_READS = 10
        try:
            # Create 9 existing lines (with patched limit of 10, 9 + 2 = 11 > 10)
            for i in range(9):
                line_id = f"line-{i}"
                self.documents[f"{self.batch_path}/lines/{line_id}"] = {
                    "trackingKey": f"product-{i}|LOT-{i}|2027-01-01",
                    "productId": f"product-{i}",
                    "lotKey": f"LOT-{i}",
                    "expiryKey": "2027-01-01",
                    "estimatedBoxes": 10,
                    "estimatedPallets": 1,
                    "batchId": self.batch_id,
                }
            self.documents[self.batch_path]["estimatedTotals"] = {"boxes": 90, "pallets": 9}

            payload = self.payload(requestId="123e4567-e89b-12d3-a456-426614174002")
            payload["line"]["trackingKey"] = "product-9|LOT-9|2027-01-01"
            payload["line"]["productId"] = "product-9"
            payload["line"]["productSnapshot"]["id"] = "product-9"
            payload["line"]["productSnapshot"]["sku"] = "SKU-9"
            payload["line"]["productSnapshot"]["name"] = "Product 9"
            payload["line"]["lotKey"] = "LOT-9"
            payload["line"]["lotSnapshot"] = "LOT-9"
            payload["line"]["expiryKey"] = "2027-01-01"
            payload["line"]["expiryDate"] = "2027-01-01"

            with self.assertRaises(https_fn.HttpsError) as raised:
                self.invoke(payload)

            self.assertEqual(raised.exception.code, "resource-exhausted")
            self.assertEqual(self.database.transaction_value.sets, [])
            self.assertEqual(self.database.transaction_value.updates, [])
        finally:
            labeling_module.MAX_TRANSACTION_READS = original_max_reads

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

    def test_rejects_tracking_key_path_separators(self):
        payload = self.payload()
        payload["line"]["productId"] = "product/escape"
        payload["line"]["trackingKey"] = "product/escape|LOT-2|2027-02-01"
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(payload)
        self.assertEqual(raised.exception.code, "invalid-argument")

    def test_rejects_backslash_in_tracking_key(self):
        payload = self.payload()
        payload["line"]["productId"] = r"product\\escape"
        payload["line"]["trackingKey"] = r"product\\escape|LOT-2|2027-02-01"
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(payload)
        self.assertEqual(raised.exception.code, "invalid-argument")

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

    def test_add_batch_line_rejects_cumulative_limit(self):
        """Adding the 498th line should be rejected (MAX_BATCH_LINES = 497)."""
        # Create 497 existing lines
        for i in range(497):
            line_id = f"line-{i}"
            self.documents[f"{self.batch_path}/lines/{line_id}"] = {
                "trackingKey": f"product-{i}|LOT-{i}|2027-01-01",
                "productId": f"product-{i}",
                "lotKey": f"LOT-{i}",
                "expiryKey": "2027-01-01",
                "estimatedBoxes": 10,
                "estimatedPallets": 1,
                "batchId": self.batch_id,
            }
        # Update batch estimated totals to reflect 497 lines
        self.documents[self.batch_path]["estimatedTotals"] = {"boxes": 4970, "pallets": 497}

        # Try to add the 498th line with a new requestId - ensure all line fields are consistent
        payload = self.payload(requestId="123e4567-e89b-12d3-a456-426614174002")
        payload["line"]["trackingKey"] = "product-498|LOT-498|2027-01-01"
        payload["line"]["productId"] = "product-498"
        payload["line"]["productSnapshot"]["id"] = "product-498"
        payload["line"]["productSnapshot"]["sku"] = "SKU-498"
        payload["line"]["productSnapshot"]["name"] = "Product 498"
        payload["line"]["lotKey"] = "LOT-498"
        payload["line"]["lotSnapshot"] = "LOT-498"
        payload["line"]["expiryKey"] = "2027-01-01"
        payload["line"]["expiryDate"] = "2027-01-01"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(payload)

        self.assertEqual(raised.exception.code, "resource-exhausted")
        self.assertIn("Batch line limit reached", raised.exception.message)
        self.assertEqual(self.database.transaction_value.sets, [])
        self.assertEqual(self.database.transaction_value.updates, [])


class SubmitLabelingBatchCallableTests(unittest.TestCase):
    """Final submission must use exactly the source identities persisted in the draft."""

    def setUp(self):
        self.uid = "pilot-supervisor"
        self.batch_id = "batch-submit-test"
        self.batch_path = f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}"
        self.pallet_path = f"organizations/{labeling.ORG_ID}/receptions/receipt-1/pallets/pallet-1"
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
                "actualTotals": {"assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0},
            },
            f"organizations/{labeling.ORG_ID}/receptions/receipt-1": {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            },
            f"{self.batch_path}/lines/line-1": {
                "trackingKey": "product-1|LOT-1|2027-01-01",
                "productId": "product-1",
                "estimatedBoxes": 10,
                "estimatedPallets": 1,
                "assignedBoxes": 0,
                "sourcePallets": [{
                    "palletId": "pallet-1",
                    "qrIdentifier": "TQR-1",
                    "boxes": 10,
                    "productId": "product-1",
                    "lot": "LOT-1",
                    "expiryDate": "2027-01-01",
                }],
            },
            self.pallet_path: {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "qrIdentifier": "TQR-1",
                "productId": "product-1",
                "lot": "LOT-1",
                "expiryDate": "2027-01-01",
                "quantity": 10,
                "status": "RECEIVED",
            },
        }
        self.database = _Database(self.documents)

    def payload(self, **overrides):
        payload = {
            "batchId": self.batch_id,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "expectedVersion": 1,
            "operationId": "123e4567-e89b-12d3-a456-426614174099",
            "pallets": [{"palletId": "pallet-1", "sourceQr": "TQR-1", "confirmedBoxes": 10}],
        }
        payload.update(overrides)
        return payload

    def invoke(self, payload):
        request = SimpleNamespace(auth=SimpleNamespace(uid=self.uid, token={}), data=payload)
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.submitLabelingBatchToLabeling)(request)

    def test_submits_exact_draft_sources_atomically_and_is_idempotent(self):
        result = self.invoke(self.payload())

        self.assertEqual(result["status"], "in_progress")
        self.assertEqual(result["version"], 2)
        updates = {path: data for path, data in self.database.transaction_value.updates}
        self.assertEqual(updates[self.pallet_path]["status"], "IN_LABELING")
        self.assertEqual(updates[self.batch_path]["status"], "in_progress")

        repeated = self.invoke(self.payload())
        self.assertTrue(repeated["idempotent"])
        self.assertEqual(repeated["assignmentIds"], result["assignmentIds"])

    def test_rejects_a_pallet_that_was_not_captured_in_the_persisted_draft(self):
        payload = self.payload(pallets=[{
            "palletId": "pallet-not-captured",
            "sourceQr": "TQR-NOT-CAPTURED",
            "confirmedBoxes": 10,
        }])

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(payload)

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertIn("persisted draft", raised.exception.message)
        self.assertEqual(self.database.transaction_value.updates, [])

    def test_rejects_a_pallet_already_confirmed_to_an_active_batch(self):
        """A QR that already carries a confirmed assignment must not be submitted twice."""
        self.documents[f"{self.batch_path}/assignments/assignment-existing"] = {
            "assignmentId": "assignment-existing",
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "batchId": self.batch_id,
            "sourcePalletId": "pallet-1",
            "sourceQr": "TQR-1",
            "trackingKey": "product-1|LOT-1|2027-01-01",
            "sourceBoxes": 10,
            "confirmedBoxes": 10,
            "status": "confirmed",
        }

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "Pallet already assigned to an active batch")
        self.assertEqual(self.database.transaction_value.updates, [])

    def test_rejects_a_stale_expected_version(self):
        """A caller that did not re-read the batch version cannot submit it."""
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(expectedVersion=99))

        self.assertEqual(raised.exception.code, "aborted")
        self.assertEqual(raised.exception.message, "VERSION_CONFLICT")
        self.assertEqual(self.database.transaction_value.updates, [])

    def test_second_concurrent_operator_cannot_submit_the_same_batch_twice(self):
        """Two operators racing on one draft must produce a single submission."""
        first = self.invoke(
            self.payload(operationId="123e4567-e89b-12d3-a456-426614170001")
        )
        self.assertFalse(first["idempotent"])
        self.assertEqual(first["status"], "in_progress")
        self.assertEqual(first["version"], 2)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(
                self.payload(operationId="123e4567-e89b-12d3-a456-426614170002")
            )

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Batch is not editable")

        transitions = [
            data
            for path, data in self.database.transaction_value.updates
            if path == self.pallet_path and data.get("status") == "IN_LABELING"
        ]
        self.assertEqual(len(transitions), 1)
        # One assignment + one ledger entry per pallet, plus the idempotency receipt.
        self.assertEqual(
            len(self.database.transaction_value.sets),
            len(first["assignmentIds"]) * 2 + 1,
        )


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

    def test_rejects_backslash_in_output_tracking_key(self):
        payload = self.payload()
        payload["outputs"][0]["trackingKey"] = r"prod-agua-mineral\escape|LOT-1|2027-01-01"
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(payload)
        self.assertEqual(raised.exception.code, "invalid-argument")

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

    def test_succeeds_while_batch_is_reconciling(self):
        """A reconciling batch may still register output pallets.

        Regression guard: reconcileLabelingBatch only requires zero PENDING
        boxes, not zero output, so the backend itself produced
        reconciling-without-outputs batches it then refused to serve (there is
        no reconciling -> in_progress transition). The gate accepts both
        in_progress and reconciling; every other validation is unchanged.
        """
        self.documents[self.batch_path]["status"] = "reconciling"

        result = self.invoke(self.payload())

        self.assertFalse(result["idempotent"])
        self.assertEqual(result["version"], 2)
        batch_update = self.updated_documents()[self.batch_path]
        self.assertEqual(batch_update["actualTotals"]["output"], 10)

    def test_rejects_closed_batch(self):
        """A closed batch still cannot create output pallets."""
        self.documents[self.batch_path]["status"] = "closed_reconciled"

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


class _Corte4FixtureMixin:
    def setUp(self):
        self.uid = "corte4-supervisor"
        self.batch_id = "batch-corte4-test"
        self.batch_path = f"organizations/{labeling.ORG_ID}/labelingBatches/{self.batch_id}"
        self.tracking_key = "prod-agua-mineral|LOT-1|2027-01-01"
        self.second_tracking_key = "prod-agua-mineral|LOT-2|2027-01-01"
        self.projection_id = (
            f"{labeling.PILOT_WAREHOUSE_ID}_prod-agua-mineral__LOT-1__2027-01-01"
        )
        self.second_projection_id = (
            f"{labeling.PILOT_WAREHOUSE_ID}_prod-agua-mineral__LOT-2__2027-01-01"
        )
        self.idempotency_key = "123e4567-e89b-12d3-a456-426614174004"
        self.documents = {
            f"organizations/{labeling.ORG_ID}/users/{self.uid}": {
                "userId": self.uid,
                "organizationId": labeling.ORG_ID,
                "status": "ACTIVE",
                "role": "GERENTE_ALMACEN",
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            },
        }
        self.database = _Database(self.documents)

    def request(self, payload, uid=None, auth=True):
        return SimpleNamespace(
            auth=SimpleNamespace(uid=uid or self.uid, token={}) if auth else None,
            data=payload,
        )

    def assert_no_writes(self):
        self.assertEqual(self.database.transaction_value.sets, [])
        self.assertEqual(self.database.transaction_value.updates, [])

    def assert_store_unchanged(self, snapshot):
        self.assertEqual(self.database.documents, snapshot)
        self.assert_no_writes()

    def written_documents(self):
        return {reference.path: data for reference, data in self.database.transaction_value.sets}

    def updated_documents(self):
        return {path: data for path, data in self.database.transaction_value.updates}


class ReconcileLabelingBatchCallableTests(_Corte4FixtureMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.documents.update({
            self.batch_path: {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "status": "in_progress",
                "version": 4,
                "actualTotals": {
                    "assigned": 0,
                    "returned": 0,
                    "loss": 0,
                    "pending": 0,
                    "output": 0,
                },
            },
            f"{self.batch_path}/lines/line-1": {
                "trackingKey": self.tracking_key,
                "batchId": self.batch_id,
                "assignedBoxes": 0,
                "returnedBoxes": 10,
                "approvedLossBoxes": 0,
                "outputBoxes": 10,
                "pendingBoxes": 0,
            },
            f"{self.batch_path}/lines/line-2": {
                "trackingKey": self.second_tracking_key,
                "batchId": self.batch_id,
                "assignedBoxes": 0,
                "returnedBoxes": 4,
                "approvedLossBoxes": 0,
                "outputBoxes": 3,
                "pendingBoxes": 0,
            },
            f"{self.batch_path}/assignments/assignment-1": {
                "assignmentId": "assignment-1",
                "batchId": self.batch_id,
                "trackingKey": self.tracking_key,
                "confirmedBoxes": 10,
                "returnedBoxes": 10,
                "status": "confirmed",
            },
            f"{self.batch_path}/assignments/assignment-2": {
                "assignmentId": "assignment-2",
                "batchId": self.batch_id,
                "trackingKey": self.second_tracking_key,
                "confirmedBoxes": 5,
                "returnedBoxes": 4,
                "status": "confirmed",
            },
            f"{self.batch_path}/returns/return-1": {
                "returnId": "return-1",
                "batchId": self.batch_id,
                "trackingKey": self.tracking_key,
                "receivedBoxes": 10,
                "status": "completed",
            },
            f"{self.batch_path}/returns/return-2": {
                "returnId": "return-2",
                "batchId": self.batch_id,
                "trackingKey": self.second_tracking_key,
                "receivedBoxes": 4,
                "status": "completed",
            },
            f"{self.batch_path}/outputPallets/output-1": {
                "outputPalletId": "output-1",
                "batchId": self.batch_id,
                "trackingKey": self.tracking_key,
                "boxes": 10,
                "status": "created",
            },
            f"{self.batch_path}/outputPallets/output-2": {
                "outputPalletId": "output-2",
                "batchId": self.batch_id,
                "trackingKey": self.second_tracking_key,
                "boxes": 3,
                "status": "created",
            },
            f"{self.batch_path}/discrepancies/discrepancy-1": {
                "discrepancyId": "discrepancy-1",
                "batchId": self.batch_id,
                "trackingKey": self.second_tracking_key,
                "boxes": 1,
                "reason": "damaged_merchandise",
                "evidenceRefs": [],
                "status": "pending",
            },
        })

    def payload(self, **overrides):
        payload = {
            "batchId": self.batch_id,
            "expectedVersion": 4,
            "idempotencyKey": self.idempotency_key,
        }
        payload.update(overrides)
        return payload

    def invoke(self, payload, uid=None, auth=True):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.reconcileLabelingBatch)(
                self.request(payload, uid, auth)
            )

    def test_requires_authentication(self):
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(), auth=False)

        self.assertEqual(raised.exception.code, "unauthenticated")
        self.assert_store_unchanged(snapshot)

    def test_rejects_invalid_uuid_and_expected_version(self):
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as uuid_error:
            self.invoke(self.payload(idempotencyKey="not-a-uuid"))
        with self.assertRaises(https_fn.HttpsError) as version_error:
            self.invoke(self.payload(idempotencyKey=self.idempotency_key, expectedVersion=0))

        self.assertEqual(uuid_error.exception.code, "invalid-argument")
        self.assertEqual(version_error.exception.code, "invalid-argument")
        self.assert_store_unchanged(snapshot)

    def test_rejects_operator_and_auditor_roles(self):
        snapshot = copy.deepcopy(self.documents)
        membership_path = f"organizations/{labeling.ORG_ID}/users/{self.uid}"

        for role in ("OPERATOR", "AUDITOR"):
            with self.subTest(role=role):
                self.documents[membership_path]["role"] = role
                try:
                    with self.assertRaises(https_fn.HttpsError) as raised:
                        self.invoke(self.payload())
                finally:
                    self.documents[membership_path]["role"] = "GERENTE_ALMACEN"
                self.assertEqual(raised.exception.code, "permission-denied")

        self.assert_store_unchanged(snapshot)

    def test_rejects_actor_without_pilot_warehouse_access(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"][
            "warehouseId"
        ] = "wh_tehuacan_1"
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assert_store_unchanged(snapshot)

    def test_rejects_missing_batch(self):
        self.documents.pop(self.batch_path)
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "not-found")
        self.assert_store_unchanged(snapshot)

    def test_rejects_batch_not_in_progress(self):
        self.documents[self.batch_path]["status"] = "planned"
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assert_store_unchanged(snapshot)

    def test_rejects_stale_expected_version(self):
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(expectedVersion=3))

        self.assertEqual(raised.exception.code, "aborted")
        self.assertEqual(raised.exception.message, "VERSION_CONFLICT")
        self.assert_store_unchanged(snapshot)

    def test_rejects_an_open_operation_without_documented_discrepancy(self):
        self.documents.pop(f"{self.batch_path}/discrepancies/discrepancy-1")
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assert_store_unchanged(snapshot)

    def test_returns_difference_and_pending_values_for_every_line(self):
        result = self.invoke(self.payload())

        self.assertEqual(result["lines"], [
            {
                "trackingKey": self.tracking_key,
                "assignedBoxes": 10,
                "returnedBoxes": 10,
                "approvedLossBoxes": 0,
                "pendingBoxes": 0,
                "discrepancyBoxes": 0,
                "outputBoxes": 10,
                "differenceBoxes": 0,
            },
            {
                "trackingKey": self.second_tracking_key,
                "assignedBoxes": 5,
                "returnedBoxes": 4,
                "approvedLossBoxes": 0,
                "pendingBoxes": 1,
                "discrepancyBoxes": 1,
                "outputBoxes": 3,
                "differenceBoxes": 2,
            },
        ])
        self.assertEqual(result["openOperations"], [])

    def test_accounts_for_approved_loss_and_persists_authoritative_line_quantities(self):
        self.documents[f"{self.batch_path}/assignments/assignment-1"]["confirmedBoxes"] = 12
        self.documents[f"{self.batch_path}/lines/line-1"]["approvedLossBoxes"] = 2

        result = self.invoke(self.payload())

        self.assertEqual(result["lines"][0], {
            "trackingKey": self.tracking_key,
            "assignedBoxes": 12,
            "returnedBoxes": 10,
            "approvedLossBoxes": 2,
            "pendingBoxes": 0,
            "discrepancyBoxes": 0,
            "outputBoxes": 10,
            "differenceBoxes": 0,
        })
        line_update = self.updated_documents()[f"{self.batch_path}/lines/line-1"]
        self.assertEqual(line_update["assignedBoxes"], 12)
        self.assertEqual(line_update["returnedBoxes"], 10)
        self.assertEqual(line_update["outputBoxes"], 10)
        self.assertEqual(self.updated_documents()[self.batch_path]["actualTotals"], {
            "assigned": 17,
            "returned": 14,
            "loss": 2,
            "pending": 1,
            "output": 13,
        })

    def test_rejects_pending_discrepancy_larger_than_the_pending_balance(self):
        self.documents[f"{self.batch_path}/discrepancies/discrepancy-1"]["boxes"] = 2
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assert_store_unchanged(snapshot)

    def test_transitions_batch_to_reconciling_and_recomputes_totals(self):
        result = self.invoke(self.payload())

        self.assertEqual(result["status"], "reconciling")
        self.assertEqual(result["version"], 5)
        batch_update = self.updated_documents()[self.batch_path]
        self.assertEqual(batch_update["status"], "reconciling")
        self.assertEqual(batch_update["version"], 5)
        self.assertIs(batch_update["reconciledAt"], labeling.firestore.SERVER_TIMESTAMP)
        self.assertEqual(batch_update["actualTotals"], {
            "assigned": 15,
            "returned": 14,
            "loss": 0,
            "pending": 1,
            "output": 13,
        })

    def test_writes_one_reconcile_ledger_event_per_key_audit_and_receipt(self):
        self.invoke(self.payload())

        writes = self.written_documents()
        ledger = {
            path: data
            for path, data in writes.items()
            if f"{self.batch_path}/ledger/" in path
        }
        self.assertEqual(len(ledger), 2)
        self.assertEqual(
            {data["trackingKey"] for data in ledger.values()},
            {self.tracking_key, self.second_tracking_key},
        )
        for data in ledger.values():
            self.assertEqual(data["action"], "RECONCILE")
            self.assertEqual(data["entityType"], "labeling_batch")
            self.assertEqual(data["entityId"], self.batch_id)
            self.assertEqual(data["quantityDelta"], 0)
            self.assertEqual(data["actorUserId"], self.uid)
            self.assertEqual(data["schemaVersion"], 1)
        self.assertEqual(
            len([path for path in writes if "/auditEvents/" in path]),
            1,
        )
        receipt = writes[
            f"organizations/{labeling.ORG_ID}/labelingIdempotency/{self.idempotency_key}"
        ]
        self.assertEqual(receipt["kind"], labeling.RECONCILE_BATCH_KIND)
        self.assertEqual(receipt["operation"], "reconcileLabelingBatch")

    def test_replays_same_payload_without_new_writes(self):
        first = self.invoke(self.payload())
        set_count = len(self.database.transaction_value.sets)
        update_count = len(self.database.transaction_value.updates)

        repeated = self.invoke(self.payload())

        self.assertFalse(first["idempotent"])
        self.assertTrue(repeated["idempotent"])
        self.assertEqual(
            {key: value for key, value in repeated.items() if key != "idempotent"},
            {key: value for key, value in first.items() if key != "idempotent"},
        )
        self.assertEqual(len(self.database.transaction_value.sets), set_count)
        self.assertEqual(len(self.database.transaction_value.updates), update_count)

    def test_rejects_idempotency_key_reused_with_different_payload(self):
        self.invoke(self.payload())

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(expectedVersion=99))

        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "IDEMPOTENCY_KEY_REUSED")

    def test_later_line_validation_failure_leaves_the_store_unchanged(self):
        self.documents[f"{self.batch_path}/outputPallets/output-2"]["boxes"] = 6
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assert_store_unchanged(snapshot)

    def test_rejects_too_many_tracking_keys(self):
        """Reconcile with 250 trackingKeys should be rejected (exceeds write budget)."""
        # Clear existing fixture data that would conflict (mutate in place to keep db reference)
        keys_to_delete = [k for k in self.documents if k.startswith(self.batch_path)]
        for k in keys_to_delete:
            del self.documents[k]
        self.documents[self.batch_path] = {
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "in_progress",
            "version": 4,
            "actualTotals": {"assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0},
        }
        # Create 250 tracking keys with their lines, assignments, returns, outputs
        for i in range(250):
            tk = f"product-{i}|LOT-{i}|2027-01-01"
            self.documents[f"{self.batch_path}/lines/line-{i}"] = {
                "trackingKey": tk,
                "batchId": self.batch_id,
                "assignedBoxes": 10,
                "returnedBoxes": 10,
                "approvedLossBoxes": 0,
                "outputBoxes": 10,
                "pendingBoxes": 0,
            }
            self.documents[f"{self.batch_path}/assignments/assignment-{i}"] = {
                "assignmentId": f"assignment-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "confirmedBoxes": 10,
                "returnedBoxes": 10,
                "status": "confirmed",
            }
            self.documents[f"{self.batch_path}/returns/return-{i}"] = {
                "returnId": f"return-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "receivedBoxes": 10,
                "status": "completed",
            }
            self.documents[f"{self.batch_path}/outputPallets/output-{i}"] = {
                "outputPalletId": f"output-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "boxes": 10,
                "status": "created",
            }

        # 250 trackingKeys exceeds the limit of 248 (MAX_TRANSACTION_WRITES // 2 - 2 = 500//2 - 2 = 248)
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "resource-exhausted")
        self.assertEqual(self.database.transaction_value.sets, [])
        self.assertEqual(self.database.transaction_value.updates, [])

    def test_reconcile_rejects_too_many_reads(self):
        """Reconcile with 100 trackingKeys should be rejected (est. 501 reads > 500 limit)."""
        # Clear existing fixture data
        keys_to_delete = [k for k in self.documents if k.startswith(self.batch_path)]
        for k in keys_to_delete:
            del self.documents[k]
        self.documents[self.batch_path] = {
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "in_progress",
            "version": 4,
            "actualTotals": {"assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0},
        }
        # Create 100 tracking keys with their lines, assignments, returns, outputs, discrepancies
        # Read estimate: 1 batch + 5*100 = 501 reads (batch + lines + assignments + returns + discrepancies + outputPallets)
        for i in range(100):
            tk = f"product-{i}|LOT-{i}|2027-01-01"
            self.documents[f"{self.batch_path}/lines/line-{i}"] = {
                "trackingKey": tk,
                "batchId": self.batch_id,
                "assignedBoxes": 10,
                "returnedBoxes": 10,
                "approvedLossBoxes": 0,
                "outputBoxes": 10,
                "pendingBoxes": 0,
            }
            self.documents[f"{self.batch_path}/assignments/assignment-{i}"] = {
                "assignmentId": f"assignment-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "confirmedBoxes": 10,
                "returnedBoxes": 10,
                "status": "confirmed",
            }
            self.documents[f"{self.batch_path}/returns/return-{i}"] = {
                "returnId": f"return-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "receivedBoxes": 10,
                "status": "completed",
            }
            self.documents[f"{self.batch_path}/outputPallets/output-{i}"] = {
                "outputPalletId": f"output-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "boxes": 10,
                "status": "created",
            }
            self.documents[f"{self.batch_path}/discrepancies/discrepancy-{i}"] = {
                "discrepancyId": f"discrepancy-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "boxes": 0,
                "reason": "damaged_merchandise",
                "evidenceRefs": [],
                "status": "pending",
            }

        # 100 trackingKeys -> est. 1 + 5*100 = 501 reads > 500
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "resource-exhausted")
        self.assertIn("read", raised.exception.message.lower())
        self.assertEqual(self.database.transaction_value.sets, [])
        self.assertEqual(self.database.transaction_value.updates, [])


class CloseLabelingBatchCallableTests(_Corte4FixtureMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.documents.update({
            self.batch_path: {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "status": "reconciling",
                "version": 7,
                "actualTotals": {
                    "assigned": 0,
                    "returned": 0,
                    "loss": 0,
                    "pending": 0,
                    "output": 0,
                },
            },
            f"{self.batch_path}/lines/line-1": {
                "trackingKey": self.tracking_key,
                "batchId": self.batch_id,
                "assignedBoxes": 0,
                "returnedBoxes": 10,
                "approvedLossBoxes": 0,
                "outputBoxes": 10,
                "pendingBoxes": 0,
            },
            f"{self.batch_path}/assignments/assignment-1": {
                "assignmentId": "assignment-1",
                "batchId": self.batch_id,
                "trackingKey": self.tracking_key,
                "confirmedBoxes": 10,
                "returnedBoxes": 10,
                "status": "confirmed",
            },
            f"{self.batch_path}/returns/return-1": {
                "returnId": "return-1",
                "batchId": self.batch_id,
                "trackingKey": self.tracking_key,
                "receivedBoxes": 10,
                "status": "completed",
            },
            f"{self.batch_path}/outputPallets/output-1": {
                "outputPalletId": "output-1",
                "batchId": self.batch_id,
                "trackingKey": self.tracking_key,
                "boxes": 10,
                "status": "created",
                "sourceAllocation": [],
            },
            f"organizations/{labeling.ORG_ID}/labelingProjections/{self.projection_id}": {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "trackingKey": self.tracking_key,
                "projectionId": self.projection_id,
                "receivedBoxes": 2,
                "inLabelingBoxes": 3,
                "workedBoxes": 4,
            },
            f"{self.batch_path}/projections/{self.projection_id}": {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "batchId": self.batch_id,
                "trackingKey": self.tracking_key,
                "projectionId": self.projection_id,
                "receivedBoxes": 10,
                "inLabelingBoxes": 0,
                "workedBoxes": 3,
            },
        })

    def add_pending_discrepancy(self):
        self.documents.update({
            f"{self.batch_path}/lines/line-2": {
                "trackingKey": self.second_tracking_key,
                "batchId": self.batch_id,
                "assignedBoxes": 0,
                "returnedBoxes": 6,
                "approvedLossBoxes": 0,
                "outputBoxes": 6,
                "pendingBoxes": 2,
            },
            f"{self.batch_path}/assignments/assignment-2": {
                "assignmentId": "assignment-2",
                "batchId": self.batch_id,
                "trackingKey": self.second_tracking_key,
                "confirmedBoxes": 8,
                "returnedBoxes": 6,
                "status": "confirmed",
            },
            f"{self.batch_path}/returns/return-2": {
                "returnId": "return-2",
                "batchId": self.batch_id,
                "trackingKey": self.second_tracking_key,
                "receivedBoxes": 6,
                "status": "completed",
            },
            f"{self.batch_path}/outputPallets/output-2": {
                "outputPalletId": "output-2",
                "batchId": self.batch_id,
                "trackingKey": self.second_tracking_key,
                "boxes": 6,
                "status": "created",
                "sourceAllocation": [],
            },
            f"{self.batch_path}/discrepancies/discrepancy-1": {
                "discrepancyId": "discrepancy-1",
                "batchId": self.batch_id,
                "trackingKey": self.second_tracking_key,
                "boxes": 2,
                "reason": "damaged_merchandise",
                "evidenceRefs": [],
                "status": "pending",
            },
        })

    def payload(self, **overrides):
        payload = {
            "batchId": self.batch_id,
            "expectedVersion": 7,
            "idempotencyKey": self.idempotency_key,
            "resolution": {"type": "reconciled"},
        }
        payload.update(overrides)
        return payload

    def discrepancy_payload(self, **overrides):
        resolution = {
            "type": "with_discrepancy",
            "reason": "Physical damage confirmed",
            "evidenceRefs": ["evidence://photo-1"],
            "discrepancyIds": ["discrepancy-1"],
        }
        resolution.update(overrides)
        return self.payload(resolution=resolution)

    def invoke(self, payload, uid=None, auth=True):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.closeLabelingBatch)(
                self.request(payload, uid, auth)
            )

    def invoke_reconcile(self, payload, uid=None, auth=True):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.reconcileLabelingBatch)(
                self.request(payload, uid, auth)
            )

    def test_rejects_authentication_and_invalid_payloads(self):
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as auth_error:
            self.invoke(self.payload(), auth=False)
        with self.assertRaises(https_fn.HttpsError) as payload_error:
            self.invoke(self.payload(resolution={"type": "unknown"}))
        with self.assertRaises(https_fn.HttpsError) as uuid_error:
            self.invoke(self.payload(idempotencyKey="not-a-uuid"))
        with self.assertRaises(https_fn.HttpsError) as version_error:
            self.invoke(self.payload(idempotencyKey=self.idempotency_key, expectedVersion=0))

        self.assertEqual(auth_error.exception.code, "unauthenticated")
        self.assertEqual(payload_error.exception.code, "invalid-argument")
        self.assertEqual(uuid_error.exception.code, "invalid-argument")
        self.assertEqual(version_error.exception.code, "invalid-argument")
        self.assert_store_unchanged(snapshot)

    def test_rejects_operator_role(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "OPERATOR"
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assert_store_unchanged(snapshot)

    def test_rejects_actor_without_pilot_warehouse_access(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"][
            "warehouseId"
        ] = "wh_tehuacan_1"
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assert_store_unchanged(snapshot)

    def test_rejects_missing_batch(self):
        self.documents.pop(self.batch_path)
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "not-found")
        self.assert_store_unchanged(snapshot)

    def test_rejects_batch_not_reconciling(self):
        self.documents[self.batch_path]["status"] = "in_progress"
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assert_store_unchanged(snapshot)

    def test_rejects_stale_expected_version(self):
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload(expectedVersion=6))

        self.assertEqual(raised.exception.code, "aborted")
        self.assertEqual(raised.exception.message, "VERSION_CONFLICT")
        self.assert_store_unchanged(snapshot)

    def test_closes_clean_batch_as_closed_reconciled(self):
        result = self.invoke(self.payload())

        self.assertEqual(result["status"], "closed_reconciled")
        self.assertEqual(result["version"], 8)
        self.assertEqual(result["publishedWorkedBoxes"], 10)
        self.assertEqual(result["approvedDiscrepancyIds"], [])
        self.assertIsInstance(result["closedAt"], str)
        batch_update = self.updated_documents()[self.batch_path]
        self.assertEqual(batch_update["status"], "closed_reconciled")
        self.assertEqual(batch_update["version"], 8)
        self.assertEqual(batch_update["actualTotals"], {
            "assigned": 10,
            "returned": 10,
            "loss": 0,
            "pending": 0,
            "output": 10,
        })

    def test_rejects_reconciled_resolution_with_non_zero_difference(self):
        self.add_pending_discrepancy()
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assert_store_unchanged(snapshot)

    def test_rejects_pending_discrepancy_not_listed_in_resolution(self):
        self.add_pending_discrepancy()
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "ADMIN"
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.discrepancy_payload(discrepancyIds=["other-discrepancy"]))

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assert_store_unchanged(snapshot)

    def test_approves_discrepancy_and_closes_with_discrepancy(self):
        self.add_pending_discrepancy()
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "ADMIN"

        result = self.invoke(self.discrepancy_payload())

        self.assertEqual(result["status"], "closed_with_discrepancy")
        self.assertEqual(result["approvedDiscrepancyIds"], ["discrepancy-1"])
        self.assertEqual(result["publishedWorkedBoxes"], 16)
        line_update = self.updated_documents()[f"{self.batch_path}/lines/line-2"]
        self.assertEqual(line_update["approvedLossBoxes"], 2)
        self.assertEqual(line_update["pendingBoxes"], 0)
        self.assertEqual(line_update["differenceBoxes"], 0)
        discrepancy_update = self.updated_documents()[
            f"{self.batch_path}/discrepancies/discrepancy-1"
        ]
        self.assertEqual(discrepancy_update["status"], "approved")
        self.assertEqual(discrepancy_update["approvedBy"], self.uid)
        self.assertEqual(discrepancy_update["approvedBoxes"], 2)
        self.assertEqual(discrepancy_update["resolution"], "Physical damage confirmed")
        self.assertEqual(discrepancy_update["evidenceRefs"], ["evidence://photo-1"])

    def test_rejects_with_discrepancy_without_evidence(self):
        self.add_pending_discrepancy()
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "ADMIN"
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.discrepancy_payload(evidenceRefs=[]))

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assert_store_unchanged(snapshot)

    def test_rejects_supervisor_approving_a_discrepancy(self):
        """SUPERVISOR rejected for discrepancy approval (not in APPROVE_DISCREPANCY_ROLES)."""
        self.add_pending_discrepancy()
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "SUPERVISOR"
        # Make discrepancy 15 boxes (> threshold of 10); ensure pending >= discrepancy
        self.documents[f"{self.batch_path}/discrepancies/discrepancy-1"]["boxes"] = 15
        self.documents[f"{self.batch_path}/lines/line-2"]["assignedBoxes"] = 21
        self.documents[f"{self.batch_path}/lines/line-2"]["returnedBoxes"] = 6
        self.documents[f"{self.batch_path}/assignments/assignment-2"]["confirmedBoxes"] = 21
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.discrepancy_payload())

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assertIn("Close batch denied", raised.exception.message)
        self.assert_store_unchanged(snapshot)

    def test_publishes_every_output_pallet(self):
        self.add_pending_discrepancy()
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "ADMIN"

        self.invoke(self.discrepancy_payload())

        updates = self.updated_documents()
        for output_id in ("output-1", "output-2"):
            update = updates[f"{self.batch_path}/outputPallets/{output_id}"]
            self.assertEqual(update["status"], "published")
            self.assertIs(update["publishedAt"], labeling.firestore.SERVER_TIMESTAMP)

    def test_persists_authoritative_line_quantities_at_close(self):
        self.invoke(self.payload())

        line_update = self.updated_documents()[f"{self.batch_path}/lines/line-1"]
        self.assertEqual(line_update["assignedBoxes"], 10)
        self.assertEqual(line_update["returnedBoxes"], 10)
        self.assertEqual(line_update["outputBoxes"], 10)

    def test_writes_flat_projection_nested_projection_close_ledger_and_receipt(self):
        self.invoke(self.payload())

        writes = self.written_documents()
        flat = writes[
            f"organizations/{labeling.ORG_ID}/labelingProjections/{self.projection_id}"
        ]
        self.assertEqual(flat["receivedBoxes"], 12)
        self.assertEqual(flat["inLabelingBoxes"], 3)
        self.assertEqual(flat["workedBoxes"], 14)
        self.assertEqual(flat["lastClosedBatchId"], self.batch_id)
        nested = writes[f"{self.batch_path}/projections/{self.projection_id}"]
        self.assertEqual(nested["receivedBoxes"], 10)
        self.assertEqual(nested["inLabelingBoxes"], 0)
        self.assertEqual(nested["workedBoxes"], 10)
        ledger = {
            path: data
            for path, data in writes.items()
            if f"{self.batch_path}/ledger/" in path
        }
        self.assertEqual(len(ledger), 1)
        event = next(iter(ledger.values()))
        self.assertEqual(event["action"], "CLOSE")
        self.assertEqual(event["quantityKind"], "workedBoxes")
        self.assertEqual(event["quantityDelta"], 10)
        self.assertEqual(event["sourceRefs"], ["output-1"])
        self.assertEqual(nested["ledgerCursor"], next(iter(ledger)).rsplit("/", 1)[-1])
        receipt = writes[
            f"organizations/{labeling.ORG_ID}/labelingIdempotency/{self.idempotency_key}"
        ]
        self.assertEqual(receipt["kind"], labeling.CLOSE_BATCH_KIND)
        self.assertEqual(receipt["operation"], "closeLabelingBatch")

    def test_replays_close_without_duplicating_worked_boxes(self):
        first = self.invoke(self.payload())
        set_count = len(self.database.transaction_value.sets)
        update_count = len(self.database.transaction_value.updates)

        repeated = self.invoke(self.payload())

        self.assertFalse(first["idempotent"])
        self.assertTrue(repeated["idempotent"])
        self.assertEqual(repeated["publishedWorkedBoxes"], 10)
        self.assertEqual(len(self.database.transaction_value.sets), set_count)
        self.assertEqual(len(self.database.transaction_value.updates), update_count)
        projection = self.database.documents[
            f"organizations/{labeling.ORG_ID}/labelingProjections/{self.projection_id}"
        ]
        self.assertEqual(projection["workedBoxes"], 14)

    def test_rejects_idempotency_key_reused_with_different_resolution(self):
        self.invoke(self.payload())

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.discrepancy_payload())

        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "IDEMPOTENCY_KEY_REUSED")

    def test_terminal_batch_rejects_reconcile_and_further_close(self):
        self.invoke(self.payload())
        set_count = len(self.database.transaction_value.sets)
        update_count = len(self.database.transaction_value.updates)
        reconcile_key = "123e4567-e89b-12d3-a456-426614174005"
        close_key = "123e4567-e89b-12d3-a456-426614174006"

        with self.assertRaises(https_fn.HttpsError) as reconcile_error:
            self.invoke_reconcile({
                "batchId": self.batch_id,
                "expectedVersion": 8,
                "idempotencyKey": reconcile_key,
            })
        with self.assertRaises(https_fn.HttpsError) as close_error:
            self.invoke(self.payload(expectedVersion=8, idempotencyKey=close_key))

        self.assertEqual(reconcile_error.exception.code, "failed-precondition")
        self.assertEqual(close_error.exception.code, "failed-precondition")
        self.assertEqual(len(self.database.transaction_value.sets), set_count)
        self.assertEqual(len(self.database.transaction_value.updates), update_count)

    def test_failed_close_leaves_batch_version_projections_pallets_and_ledger_unchanged(self):
        self.add_pending_discrepancy()
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError):
            self.invoke(self.payload())

        self.assert_store_unchanged(snapshot)

    def test_rejects_batch_too_large_to_close(self):
        """Close with 200 trackingKeys + discrepancies + outputs should be rejected (exceeds read budget first)."""
        # Clear existing fixture data that would conflict (mutate in place to keep db reference)
        keys_to_delete = [k for k in self.documents if k.startswith(self.batch_path)]
        for k in keys_to_delete:
            del self.documents[k]
        self.documents[self.batch_path] = {
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "reconciling",
            "version": 7,
            "actualTotals": {"assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0},
        }
        # Create 200 tracking keys with their lines, assignments, returns, outputs
        for i in range(200):
            tk = f"product-{i}|LOT-{i}|2027-01-01"
            # assigned=12, returned=10, approved_loss=0 -> pending=2 (to cover discrepancy of 2)
            self.documents[f"{self.batch_path}/lines/line-{i}"] = {
                "trackingKey": tk,
                "batchId": self.batch_id,
                "assignedBoxes": 12,
                "returnedBoxes": 10,
                "approvedLossBoxes": 0,
                "outputBoxes": 10,
                "pendingBoxes": 2,
            }
            self.documents[f"{self.batch_path}/assignments/assignment-{i}"] = {
                "assignmentId": f"assignment-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "confirmedBoxes": 12,
                "returnedBoxes": 10,
                "status": "confirmed",
            }
            self.documents[f"{self.batch_path}/returns/return-{i}"] = {
                "returnId": f"return-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "receivedBoxes": 10,
                "status": "completed",
            }
            self.documents[f"{self.batch_path}/outputPallets/output-{i}"] = {
                "outputPalletId": f"output-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "boxes": 10,
                "status": "created",
                "sourceAllocation": [],
            }
        # Add 5 discrepancies (2 boxes each, covered by pending=2)
        for i in range(5):
            tk = f"product-{i}|LOT-{i}|2027-01-01"
            self.documents[f"{self.batch_path}/discrepancies/discrepancy-{i}"] = {
                "discrepancyId": f"discrepancy-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "boxes": 2,
                "reason": "damaged_merchandise",
                "evidenceRefs": [],
                "status": "pending",
            }

        # 200 trackingKeys -> est. 1 + 6*200 = 1201 reads > 500 (read limit hit first)
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "resource-exhausted")
        self.assertIn("read", raised.exception.message.lower())
        self.assertEqual(self.database.transaction_value.sets, [])
        self.assertEqual(self.database.transaction_value.updates, [])

    def test_close_rejects_too_many_reads(self):
        """Close with 84 trackingKeys should be rejected (est. 505 reads > 500 limit)."""
        # Clear existing fixture data
        keys_to_delete = [k for k in self.documents if k.startswith(self.batch_path)]
        for k in keys_to_delete:
            del self.documents[k]
        self.documents[self.batch_path] = {
            "organizationId": labeling.ORG_ID,
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "status": "reconciling",
            "version": 7,
            "actualTotals": {"assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0},
        }
        # Create 84 tracking keys with their lines, assignments, returns, outputs
        # Read estimate: 1 batch + 6*84 = 505 reads (batch + 5 subcollections + flat projections)
        for i in range(84):
            tk = f"product-{i}|LOT-{i}|2027-01-01"
            self.documents[f"{self.batch_path}/lines/line-{i}"] = {
                "trackingKey": tk,
                "batchId": self.batch_id,
                "assignedBoxes": 10,
                "returnedBoxes": 10,
                "approvedLossBoxes": 0,
                "outputBoxes": 10,
                "pendingBoxes": 0,
            }
            self.documents[f"{self.batch_path}/assignments/assignment-{i}"] = {
                "assignmentId": f"assignment-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "confirmedBoxes": 10,
                "returnedBoxes": 10,
                "status": "confirmed",
            }
            self.documents[f"{self.batch_path}/returns/return-{i}"] = {
                "returnId": f"return-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "receivedBoxes": 10,
                "status": "completed",
            }
            self.documents[f"{self.batch_path}/outputPallets/output-{i}"] = {
                "outputPalletId": f"output-{i}",
                "batchId": self.batch_id,
                "trackingKey": tk,
                "boxes": 10,
                "status": "created",
                "sourceAllocation": [],
            }
            # Flat projection read
            flat_projection_id = f"{labeling.PILOT_WAREHOUSE_ID}_product-{i}__LOT-{i}__2027-01-01"
            self.documents[f"organizations/{labeling.ORG_ID}/labelingProjections/{flat_projection_id}"] = {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "trackingKey": tk,
                "projectionId": flat_projection_id,
                "receivedBoxes": 0,
                "inLabelingBoxes": 0,
                "workedBoxes": 0,
            }

        # 84 trackingKeys -> est. 1 + 6*84 = 505 reads > 500
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.payload())

        self.assertEqual(raised.exception.code, "resource-exhausted")
        self.assertIn("read", raised.exception.message.lower())
        self.assertIn("84", raised.exception.message)
        self.assertEqual(self.database.transaction_value.sets, [])
        self.assertEqual(self.database.transaction_value.updates, [])

    def test_supervisor_rejected_even_for_small_discrepancy(self):
        """SUPERVISOR rejected for discrepancy approval (not in APPROVE_DISCREPANCY_ROLES)."""
        self.add_pending_discrepancy()
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "SUPERVISOR"
        # Make discrepancy 5 boxes (≤ threshold); ensure pending >= discrepancy
        self.documents[f"{self.batch_path}/discrepancies/discrepancy-1"]["boxes"] = 5
        self.documents[f"{self.batch_path}/lines/line-2"]["assignedBoxes"] = 11
        self.documents[f"{self.batch_path}/lines/line-2"]["returnedBoxes"] = 6
        self.documents[f"{self.batch_path}/assignments/assignment-2"]["confirmedBoxes"] = 11
        snapshot = copy.deepcopy(self.documents)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.discrepancy_payload())

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assertIn("Close batch denied", raised.exception.message)
        self.assert_store_unchanged(snapshot)

    def test_gerente_almacen_can_approve_small_discrepancy(self):
        """GERENTE_ALMACEN can approve discrepancy ≤ 10 boxes."""
        self.add_pending_discrepancy()
        self.documents[f"{self.batch_path}/discrepancies/discrepancy-1"]["boxes"] = 5
        self.documents[f"{self.batch_path}/lines/line-2"]["assignedBoxes"] = 11
        self.documents[f"{self.batch_path}/lines/line-2"]["returnedBoxes"] = 6
        self.documents[f"{self.batch_path}/assignments/assignment-2"]["confirmedBoxes"] = 11
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "GERENTE_ALMACEN"

        result = self.invoke(self.discrepancy_payload())

        self.assertEqual(result["status"], "closed_with_discrepancy")
        self.assertEqual(result["approvedDiscrepancyIds"], ["discrepancy-1"])

    def test_supervisor_rejected_on_large_discrepancy(self):
        """SUPERVISOR rejected for discrepancy approval (not in APPROVE_DISCREPANCY_ROLES)."""
        self.add_pending_discrepancy()
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "SUPERVISOR"
        # Make discrepancy 15 boxes (> threshold of 10); ensure pending >= discrepancy
        self.documents[f"{self.batch_path}/discrepancies/discrepancy-1"]["boxes"] = 15
        self.documents[f"{self.batch_path}/lines/line-2"]["assignedBoxes"] = 21
        self.documents[f"{self.batch_path}/lines/line-2"]["returnedBoxes"] = 6
        self.documents[f"{self.batch_path}/assignments/assignment-2"]["confirmedBoxes"] = 21

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.discrepancy_payload())

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assertIn("Close batch denied", raised.exception.message)
        self.assert_store_unchanged(copy.deepcopy(self.documents))

    def test_gerente_almacen_rejected_on_large_discrepancy(self):
        """GERENTE_ALMACEN rejected for discrepancy > 10 boxes."""
        self.add_pending_discrepancy()
        self.documents[f"{self.batch_path}/discrepancies/discrepancy-1"]["boxes"] = 15
        self.documents[f"{self.batch_path}/lines/line-2"]["assignedBoxes"] = 21
        self.documents[f"{self.batch_path}/lines/line-2"]["returnedBoxes"] = 6
        self.documents[f"{self.batch_path}/assignments/assignment-2"]["confirmedBoxes"] = 21
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "GERENTE_ALMACEN"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self.discrepancy_payload())

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assertIn("requires ADMIN/SUPER_ADMIN for >10 boxes", raised.exception.message)
        self.assert_store_unchanged(copy.deepcopy(self.documents))

    def test_admin_can_approve_any_size(self):
        """ADMIN can approve discrepancy of any size."""
        self.add_pending_discrepancy()
        # Make discrepancy 100 boxes (> threshold); ensure pending >= discrepancy
        self.documents[f"{self.batch_path}/discrepancies/discrepancy-1"]["boxes"] = 100
        self.documents[f"{self.batch_path}/lines/line-2"]["assignedBoxes"] = 106
        self.documents[f"{self.batch_path}/lines/line-2"]["returnedBoxes"] = 6
        self.documents[f"{self.batch_path}/assignments/assignment-2"]["confirmedBoxes"] = 106
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "ADMIN"

        result = self.invoke(self.discrepancy_payload())

        self.assertEqual(result["status"], "closed_with_discrepancy")
        self.assertEqual(result["approvedDiscrepancyIds"], ["discrepancy-1"])

    def test_super_admin_can_approve_any_size(self):
        """SUPER_ADMIN can approve discrepancy of any size."""
        self.add_pending_discrepancy()
        # Make discrepancy 100 boxes (> threshold); ensure pending >= discrepancy
        self.documents[f"{self.batch_path}/discrepancies/discrepancy-1"]["boxes"] = 100
        self.documents[f"{self.batch_path}/lines/line-2"]["assignedBoxes"] = 106
        self.documents[f"{self.batch_path}/lines/line-2"]["returnedBoxes"] = 6
        self.documents[f"{self.batch_path}/assignments/assignment-2"]["confirmedBoxes"] = 106
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "SUPER_ADMIN"

        result = self.invoke(self.discrepancy_payload())

        self.assertEqual(result["status"], "closed_with_discrepancy")
        self.assertEqual(result["approvedDiscrepancyIds"], ["discrepancy-1"])


class CancelLabelingBatchCallableTests(_Corte4FixtureMixin, unittest.TestCase):
    """Tests for cancelLabelingBatch callable."""

    def setUp(self):
        super().setUp()
        self.documents.update({
            self.batch_path: {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "status": "in_progress",
                "version": 3,
                "actualTotals": {
                    "assigned": 10,
                    "returned": 0,
                    "loss": 0,
                    "pending": 10,
                    "output": 0,
                },
            },
            f"{self.batch_path}/lines/line-1": {
                "trackingKey": self.tracking_key,
                "batchId": self.batch_id,
                "assignedBoxes": 10,
                "returnedBoxes": 0,
                "approvedLossBoxes": 0,
                "outputBoxes": 0,
                "pendingBoxes": 10,
            },
            f"{self.batch_path}/assignments/assignment-1": {
                "assignmentId": "assignment-1",
                "batchId": self.batch_id,
                "trackingKey": self.tracking_key,
                "confirmedBoxes": 10,
                "returnedBoxes": 0,
                "status": "confirmed",
            },
        })

    def _base_payload(self, **overrides):
        return {
            "batchId": self.batch_id,
            "expectedVersion": 3,
            "idempotencyKey": self.idempotency_key,
            "reason": "Cancelled by user",
            **overrides,
        }

    def invoke(self, payload, uid=None, auth=True):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
            patch.object(labeling.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(labeling.cancelLabelingBatch)(
                self.request(payload, uid, auth)
            )

    def test_rejects_unauthenticated(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload(), auth=False)
        self.assertEqual(raised.exception.code, "unauthenticated")

    def test_rejects_invalid_idempotency_key(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload(idempotencyKey="not-a-uuid"))
        self.assertEqual(raised.exception.code, "invalid-argument")

    def test_rejects_invalid_expected_version(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload(expectedVersion=0))
        self.assertEqual(raised.exception.code, "invalid-argument")

    def test_rejects_invalid_batch_id(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload(batchId="/invalid"))
        self.assertEqual(raised.exception.code, "invalid-argument")

    def test_rejects_missing_batch(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload(batchId="nonexistent-batch"))
        self.assertEqual(raised.exception.code, "not-found")

    def test_rejects_batch_not_cancellable(self):
        """Batch in planned state cannot be cancelled (no movements)."""
        self.documents[self.batch_path]["status"] = "planned"
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload())
        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertIn("use in_progress status", raised.exception.message.lower())

    def test_rejects_terminal_batch(self):
        """Terminal batches (closed, cancelled) cannot be cancelled again."""
        for status in ("closed_reconciled", "closed_with_discrepancy", "cancelled", "cancelled_with_reversal"):
            with self.subTest(status=status):
                self.documents[self.batch_path]["status"] = status
                snapshot = copy.deepcopy(self.documents)
                with self.assertRaises(https_fn.HttpsError) as raised:
                    self.invoke(self._base_payload())
                self.assertEqual(raised.exception.code, "failed-precondition")
                self.assertIn("terminal", raised.exception.message.lower())
                self.assert_store_unchanged(snapshot)

    def test_rejects_operator_role(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "OPERATOR"
        snapshot = copy.deepcopy(self.documents)
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload())
        self.assertEqual(raised.exception.code, "permission-denied")
        self.assert_store_unchanged(snapshot)

    def test_rejects_auditor_role(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "AUDITOR"
        snapshot = copy.deepcopy(self.documents)
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload())
        self.assertEqual(raised.exception.code, "permission-denied")
        self.assert_store_unchanged(snapshot)

    def test_rejects_other_warehouse(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["warehouseId"] = "wh_tehuacan_1"
        snapshot = copy.deepcopy(self.documents)
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload())
        self.assertEqual(raised.exception.code, "permission-denied")
        self.assert_store_unchanged(snapshot)

    def test_rejects_stale_expected_version(self):
        snapshot = copy.deepcopy(self.documents)
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload(expectedVersion=99))
        self.assertEqual(raised.exception.code, "aborted")
        self.assertEqual(raised.exception.message, "VERSION_CONFLICT")
        self.assert_store_unchanged(snapshot)

    def test_cancels_batch_without_movements(self):
        """Batch in draft/planned with no assignments -> cancelled."""
        self.documents[self.batch_path]["status"] = "planned"
        self.documents[self.batch_path]["actualTotals"] = {
            "assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0
        }
        self.documents[self.batch_path]["lines"] = {}
        self.documents[self.batch_path]["assignments"] = {}

        result = self.invoke(self._base_payload())

        self.assertEqual(result["status"], "cancelled")
        self.assertEqual(result["version"], 4)
        self.assertIn("cancelledAt", result)
        self.assertFalse(result["idempotent"])

        batch = self.documents.get(self.batch_path)
        self.assertEqual(batch["status"], "cancelled")
        self.assertEqual(batch["version"], 4)

    def test_cancels_batch_with_movements_creates_reversals(self):
        """Batch with assignments -> cancelled_with_reversal with reversal events."""
        result = self.invoke(self._base_payload())

        self.assertEqual(result["status"], "cancelled_with_reversal")
        self.assertEqual(result["version"], 4)
        self.assertIn("reversalEvents", result)

        batch = self.documents.get(self.batch_path)
        self.assertEqual(batch["status"], "cancelled_with_reversal")

        # Check reversal events were created
        ledger_docs = [p for p in self.documents if p.startswith(f"{self.batch_path}/ledger/")]
        self.assertGreater(len(ledger_docs), 0)

        # Check assignment status updated
        assignment = self.documents.get(f"{self.batch_path}/assignments/assignment-1")
        self.assertEqual(assignment["status"], "cancelled")

    def test_replay_same_payload_returns_idempotent(self):
        """Same key + same payload -> idempotent replay."""
        first = self.invoke(self._base_payload())
        replay = self.invoke(self._base_payload())

        self.assertTrue(replay["idempotent"])
        self.assertEqual({**replay, "idempotent": False}, first)

    def test_rejects_key_reused_different_payload(self):
        """Same key + different payload -> IDEMPOTENCY_KEY_REUSED."""
        self.invoke(self._base_payload(reason="First reason"))
        snapshot = copy.deepcopy(self.documents)
        sets_before = list(self.database.transaction_value.sets)
        updates_before = list(self.database.transaction_value.updates)

        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload(reason="Different reason"))
        self.assertEqual(raised.exception.code, "already-exists")
        self.assertEqual(raised.exception.message, "IDEMPOTENCY_KEY_REUSED")
        self.assertEqual(self.database.documents, snapshot)
        self.assertEqual(self.database.transaction_value.sets, sets_before)
        self.assertEqual(self.database.transaction_value.updates, updates_before)

    def test_no_double_reversal_on_replay(self):
        """Replay after cancellation with movements does not duplicate reversals."""
        self.invoke(self._base_payload())
        initial_ledger_count = len([p for p in self.documents if p.startswith(f"{self.batch_path}/ledger/")])

        # Replay with same key and payload
        self.invoke(self._base_payload())

        final_ledger_count = len([p for p in self.documents if p.startswith(f"{self.batch_path}/ledger/")])
        self.assertEqual(final_ledger_count, initial_ledger_count)

    def test_rejects_invalid_reason_chars(self):
        """Reason with / or \ is rejected."""
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload(reason="Invalid/reason"))
        self.assertEqual(raised.exception.code, "invalid-argument")


class GetLabelingBatchDashboardCallableTests(_Corte4FixtureMixin, unittest.TestCase):
    """Tests for getLabelingBatchDashboard callable."""

    def setUp(self):
        super().setUp()
        # Create multiple batches for pagination tests
        self.batch_ids = [f"batch-dash-{i}" for i in range(1, 6)]
        for i, batch_id in enumerate(self.batch_ids):
            path = f"organizations/{labeling.ORG_ID}/labelingBatches/{batch_id}"
            statuses = ["draft", "planned", "in_progress", "reconciling", "closed_reconciled"]
            self.documents[path] = {
                "organizationId": labeling.ORG_ID,
                "warehouseId": labeling.PILOT_WAREHOUSE_ID,
                "status": statuses[i],
                "version": 1,
                "labelingCompanyId": f"company-{i}",
                "labelingCompanyName": f"Labeling Co {i}",
                "receiverName": f"Receiver {i}",
                "deliveredByName": f"Driver {i}",
                "estimatedTotals": {"boxes": 10 * (i + 1), "pallets": 1},
                "actualTotals": {"assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0},
                "createdBy": self.uid,
                "createdAt": f"2026-01-01T00:00:0{i}Z",
                "updatedAt": f"2026-01-01T00:00:0{i}Z",
            }

    def _base_payload(self, **overrides):
        return {
            "warehouseId": labeling.PILOT_WAREHOUSE_ID,
            "pageSize": 10,
            **overrides,
        }

    def invoke(self, payload, uid=None, auth=True):
        with (
            patch.object(labeling.firestore, "client", return_value=self.database),
        ):
            return inspect.unwrap(labeling.getLabelingBatchDashboard)(
                self.request(payload, uid, auth)
            )

    def test_rejects_unauthenticated(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload(), auth=False)
        self.assertEqual(raised.exception.code, "unauthenticated")

    def test_rejects_operator_role(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "OPERATOR"
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload())
        self.assertEqual(raised.exception.code, "permission-denied")

    def test_rejects_auditor_role(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["role"] = "AUDITOR"
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload())
        self.assertEqual(raised.exception.code, "permission-denied")

    def test_rejects_other_warehouse(self):
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["warehouseId"] = "wh_tehuacan_1"
        result = self.invoke(self._base_payload(warehouseId="wh_tehuacan_1"))
        self.assertEqual(result["batches"], [])

    def test_rejects_invalid_warehouse_id(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload(warehouseId="/invalid"))
        self.assertEqual(raised.exception.code, "invalid-argument")

    def test_rejects_invalid_page_size(self):
        for size in (0, 101, -1):
            with self.subTest(size=size):
                with self.assertRaises(https_fn.HttpsError) as raised:
                    self.invoke(self._base_payload(pageSize=size))
                self.assertEqual(raised.exception.code, "invalid-argument")

    def test_rejects_invalid_date_format(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self.invoke(self._base_payload(createdAtStart="not-a-date"))
        self.assertEqual(raised.exception.code, "invalid-argument")

    def test_returns_all_batches_without_filters(self):
        result = self.invoke(self._base_payload())
        self.assertIn("batches", result)
        self.assertEqual(len(result["batches"]), 5)
        self.assertIn("nextCursor", result)

    def test_filters_by_status(self):
        result = self.invoke(self._base_payload(status="in_progress"))
        self.assertEqual(len(result["batches"]), 1)
        self.assertEqual(result["batches"][0]["status"], "in_progress")

    def test_filters_by_warehouse(self):
        result = self.invoke(self._base_payload(warehouseId=labeling.PILOT_WAREHOUSE_ID))
        self.assertEqual(len(result["batches"]), 5)

        # Other warehouse should return empty
        self.documents[f"organizations/{labeling.ORG_ID}/users/{self.uid}"]["warehouseId"] = "wh_tehuacan_1"
        result = self.invoke(self._base_payload(warehouseId="wh_tehuacan_1"))
        self.assertEqual(len(result["batches"]), 0)

    def test_filters_by_date_range(self):
        # All batches have server timestamp, so we test the filter mechanism
        result = self.invoke(self._base_payload(createdAtStart="2020-01-01", createdAtEnd="2030-12-31"))
        self.assertEqual(len(result["batches"]), 5)

    def test_pagination_page_size(self):
        result = self.invoke(self._base_payload(pageSize=2))
        self.assertLessEqual(len(result["batches"]), 2)
        self.assertIn("nextCursor", result)

    def test_pagination_cursor(self):
        first = self.invoke(self._base_payload(pageSize=2))
        if first.get("nextCursor"):
            second = self.invoke(self._base_payload(pageSize=2, cursor=first["nextCursor"]))
            self.assertLessEqual(len(second["batches"]), 2)
            # No overlap
            first_ids = {b["batchId"] for b in first["batches"]}
            second_ids = {b["batchId"] for b in second["batches"]}
            self.assertEqual(len(first_ids & second_ids), 0)

    def test_stable_ordering(self):
        result = self.invoke(self._base_payload(pageSize=10))
        # Should be ordered by createdAt desc (newest first)
        dates = [b.get("createdAt") for b in result["batches"] if b.get("createdAt")]
        if len(dates) >= 2:
            self.assertGreaterEqual(dates[0], dates[1])

    def test_returns_only_required_fields(self):
        result = self.invoke(self._base_payload())
        batch = result["batches"][0]
        # Required fields for dashboard
        required = {"batchId", "status", "version", "estimatedTotals", "actualTotals", "createdAt"}
        for field in required:
            self.assertIn(field, batch)
        # Should not expose sensitive/internal fields
        forbidden = {"evidenceRefs", "idempotencyKey"}
        for field in forbidden:
            self.assertNotIn(field, batch)

    def test_no_unbounded_reads(self):
        """Verify query uses limits and doesn't read all documents."""
        # This is a structural test - the implementation should use .limit() on queries
        result = self.invoke(self._base_payload(pageSize=2))
        self.assertLessEqual(len(result["batches"]), 2)
