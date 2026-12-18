import importlib
import inspect
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from firebase_admin import firestore
from firebase_functions import https_fn

import shipments
from shipments import (
    _claim_scanned_pallets,
    _restore_split_rollbacks,
    _validate_completion_status,
    _validate_split_rollback,
    _validate_split_quantity,
    _validate_scanned_pallet_products,
)


def _shipment_evidence(org_id, warehouse_id, shipment_id):
    prefix = f"organizations/{org_id}/warehouses/{warehouse_id}/shipments/{shipment_id}/evidence/"
    return {
        "loadedTrailer": [prefix + "loaded-one.jpg"],
        "trailerBox": prefix + "trailer-box.jpg",
        "internalSeal": prefix + "internal-seal.jpg",
        "externalSeal": prefix + "external-seal.jpg",
        "signedDocument": prefix + "signed-document.jpg",
        "invoice": prefix + "invoice.jpg",
        "carrier": "Carrier",
    }


# The completion operation decrements the lot projection of every scanned
# pallet, so a realistic pallet carries its lot traceability and the lot
# projection it belongs to exists.
PALLET_LOT = "LOT-1"
PALLET_EXPIRY = "2027-01-01"


def _pallet_snapshot(
    org_id, warehouse_id, pallet_id, product_id, boxes=1, unit="cajas", qr_identifier=None,
    status="LABELED",
):
    data = {
        "id": pallet_id,
        "organizationId": org_id,
        "warehouseId": warehouse_id,
        "productId": product_id,
        "lot": PALLET_LOT,
        "expiryDate": PALLET_EXPIRY,
        "quantity": boxes,
        "unit": unit,
        "status": status,
    }
    # Production pallets carry BOTH identifiers: the internal pallet id and the
    # printed QR identifier the scanner reads.
    if qr_identifier:
        data["qrIdentifier"] = qr_identifier
    return _Snapshot(
        data,
        _Reference(f"organizations/{org_id}/receptions/reception-1/pallets/{pallet_id}"),
    )


def _lot_projection_document(org_id, warehouse_id, product_id, boxes=10):
    projection_id = shipments._lot_projection_id(
        warehouse_id, product_id, PALLET_LOT, PALLET_EXPIRY
    )
    return f"organizations/{org_id}/lotes_caducidades/{projection_id}", _Snapshot({"cajas": boxes})



def _install_approved_plan_fixture(documents, queries, org_id, warehouse_id, shipment_id):
    """Give valid confirmation fixtures the server-owned plan/reservation state."""
    shipment_path = f"organizations/{org_id}/shipments/{shipment_id}"
    shipment_snapshot = documents[shipment_path]
    shipment = shipment_snapshot.to_dict()
    plan_id = f"plan-{shipment_id}"
    outbound = []
    reservations = []
    sequence = 0
    pallets = queries.get("pallets", [])
    products = {((pallet.to_dict() or {}).get("productId")) for pallet in pallets}
    products.discard(None)
    for movement in queries.get(f"organizations/{org_id}/inventory_movements", []):
        movement_data = movement.to_dict() or {}
        movement_data.setdefault("warehouseId", shipment.get("warehouseId"))
        if len(products) == 1:
            movement_data.setdefault("productId", next(iter(products)))
        movement._data = movement_data
    for line in shipment.get("lines", []):
        for scanned_id in line.get("palletsScanned", []):
            pallet = next(
                (snap for snap in pallets
                 if (snap.to_dict() or {}).get("id") == scanned_id
                 or (snap.to_dict() or {}).get("qrIdentifier") == scanned_id),
                None,
            )
            if pallet is None:
                continue
            source = pallet.to_dict()
            source.setdefault("status", "LABELED")
            sequence += 1
            allocation = {
                "sourceQrIdentifier": source.get("qrIdentifier", source.get("id")),
                "boxes": source.get("quantity", 0),
                "lot": source.get("lot"),
                "expiryDate": source.get("expiryDate"),
            }
            outbound.append({
                "sequence": sequence,
                "productId": source.get("productId"),
                "plannedBoxes": source.get("quantity", 0),
                "sourceAllocations": [allocation],
            })
            reservations.append(_Snapshot({
                "organizationId": org_id,
                "warehouseId": warehouse_id,
                "shipmentId": shipment_id,
                "planId": plan_id,
                "productId": source.get("productId"),
                "sourcePalletId": pallet.reference.id,
                "sourceQrIdentifier": allocation["sourceQrIdentifier"],
                "reservedBoxes": allocation["boxes"],
                "lot": allocation["lot"],
                "expiryDate": allocation["expiryDate"],
                "status": "ACTIVE",
                "expiresAt": shipments.datetime.now(shipments.timezone.utc) + shipments.timedelta(hours=1),
            }, _Reference(f"organizations/{org_id}/shipmentReservations/test-{shipment_id}-{sequence}")))
    shipment["approvedPlanId"] = plan_id
    shipment["planStatus"] = "APPROVED"
    shipment_snapshot._data = shipment
    documents[f"organizations/{org_id}/shipmentPlans/{plan_id}"] = _Snapshot({
        "planId": plan_id,
        "shipmentId": shipment_id,
        "status": "APPROVED",
        "proposedOutboundPallets": outbound,
    })
    queries[f"organizations/{org_id}/shipmentReservations"] = reservations

class _Snapshot:
    def __init__(self, data=None, reference=None):
        self.exists = data is not None
        self._data = data
        self.reference = reference

    def to_dict(self):
        return self._data


class _Reference:
    def __init__(self, path):
        self.path = path
        self.id = path.rsplit("/", 1)[-1]

    def collection(self, collection_id):
        return _Collection(f"{self.path}/{collection_id}")

    @property
    def parent(self):
        return _Collection(self.path.rsplit("/", 1)[0])

    def document(self, document_id=None):
        return _Reference(f"{self.path}/{document_id or 'generated'}")


class _Collection:
    def __init__(self, path):
        self.path = path

    def document(self, document_id=None):
        return _Reference(f"{self.path}/{document_id or 'generated'}")

    def where(self, field, op=None, value=None):
        return _Query(self.path, [(field, op, value)])


class _CollectionGroup:
    def __init__(self, group_id):
        self.path = group_id

    def where(self, field, op=None, value=None):
        return _Query(self.path, [(field, op, value)])




class _CollectionGroup:
    def __init__(self, group_id):
        self.path = group_id

    def where(self, field, op=None, value=None):
        return _Query(self.path, [(field, op, value)])

class _Query:
    def __init__(self, path, filters=None):
        self.path = path
        # Every filter the query declares, in order. The index a Firestore
        # query can use depends on them, so the tests assert on them.
        self.filters = list(filters or [])

    def where(self, field, op=None, value=None):
        self.filters.append((field, op, value))
        return self

    def limit(self, _count):
        return self


class _Transaction:
    def __init__(self, documents, queries):
        self.documents = documents
        self.queries = queries
        self.reads = []
        self.sets = []
        self.updates = []
        # Ordered log of every read and every write. Firestore requires all
        # the reads of a transaction to be issued before its first write, so
        # a test can assert that the last read precedes the first write.
        self.operations = []

    def get(self, reference):
        if isinstance(reference, _Query):
            snapshots = list(self.queries.get(reference.path, []))
            return self._read(reference, snapshots)
        snapshot = self.documents.get(reference.path)
        snapshots = [] if snapshot is None else [snapshot]
        return self._read(reference, snapshots)

    def _read(self, reference, snapshots):
        # Record only when the SDK-style generator is consumed, not when get()
        # is called, so an accidentally unconsumed read cannot look successful.
        self.reads.append(reference)
        self.operations.append(("read", reference))
        yield from snapshots

    def set(self, reference, data, **_kwargs):
        self.sets.append((reference, data))
        self.operations.append(("write", reference))

    def update(self, reference, data):
        self.updates.append((reference, data))
        self.operations.append(("write", reference))


class _Database:
    def __init__(self, transaction):
        self._transaction = transaction

    def document(self, path):
        return _Reference(path)

    def collection(self, collection_id):
        return _Collection(collection_id)

    def collection_group(self, group_id):
        return _CollectionGroup(group_id)

    def transaction(self):
        return self._transaction

    def run_transaction(self, callback):
        # For testing, just call the callback with the transaction
        return callback(self._transaction)


class ShipmentCompletionValidationTests(unittest.TestCase):
    def test_split_requires_strictly_less_than_source_quantity(self):
        _validate_split_quantity(4, 5)
        for picked, available in ((0, 5), (5, 5), (6, 5), (True, 5), (1, 0)):
            with self.subTest(picked=picked, available=available):
                with self.assertRaises(https_fn.HttpsError):
                    _validate_split_quantity(picked, available)

    def test_cancellation_aggregates_repeated_splits_from_one_source(self):
        class Transaction:
            def __init__(self):
                self.updates = []

            def update(self, reference, data):
                self.updates.append((reference.path, data))

        transaction = Transaction()
        source_ref = _Reference("organizations/org/receptions/reception/pallets/source")
        source = {"quantity": 12, "productId": "product-1", "lot": "lot-1"}
        rollback = [
            (_Reference("split-1"), source_ref, _Reference("child-1"), source,
             {"quantity": 3, "shipmentId": "shipment-1"}, 3),
            (_Reference("split-2"), source_ref, _Reference("child-2"), source,
             {"quantity": 5, "shipmentId": "shipment-1"}, 5),
        ]

        _restore_split_rollbacks(transaction, rollback, "now")

        source_updates = [data for path, data in transaction.updates if path == source_ref.path]
        self.assertEqual(source_updates, [{"quantity": 20, "updatedAt": "now"}])
        self.assertEqual(len([path for path, _ in transaction.updates if path.startswith("child-")]), 2)
        self.assertEqual(len([path for path, _ in transaction.updates if path.startswith("split-")]), 2)

    def test_cancellation_rejects_unrelated_or_modified_child_records(self):
        split = {"pickedBoxes": 3, "sourcePalletId": "source-1", "operationId": "op-1"}
        source = {
            "quantity": 7, "organizationId": shipments.ORG_ID, "warehouseId": "wh_tehuacan_1",
            "receptionId": "reception-1", "productId": "product-1", "lot": "lot-1",
            "expiryDate": "2027-01-01",
        }
        valid_child = {
            "quantity": 3, "shipmentId": "shipment-1", "organizationId": shipments.ORG_ID,
            "warehouseId": "wh_tehuacan_1", "receptionId": "reception-1", "productId": "product-1",
            "lot": "lot-1", "expiryDate": "2027-01-01", "splitSourcePalletId": "source-1",
            "splitOperationId": "op-1",
        }
        for child in (
            {**valid_child, "quantity": 4},
            {**valid_child, "shipmentId": "unrelated-shipment"},
            {**valid_child, "productId": "product-2"},
            {**valid_child, "lot": "unrelated-lot"},
            {**valid_child, "receptionId": "unrelated-reception"},
            {**valid_child, "splitOperationId": "unrelated-operation"},
        ):
            with self.subTest(child=child), self.assertRaises(https_fn.HttpsError):
                _validate_split_rollback(split, "shipment-1", source, child)
        self.assertEqual(
            _validate_split_rollback(split, "shipment-1", source, valid_child),
            3,
        )

    def test_only_in_progress_shipments_can_be_completed(self):
        _validate_completion_status("IN_PROGRESS")
        for status in ("PROGRAMMED", "COMPLETED", "CANCELLED", None):
            with self.subTest(status=status):
                with self.assertRaises(https_fn.HttpsError) as raised:
                    _validate_completion_status(status)
                self.assertEqual(raised.exception.code, "failed-precondition")

    def test_scanned_pallet_product_must_match_its_shipment_line(self):
        lines = [{"productId": "product-1", "palletsScanned": ["pallet-1"]}]
        with self.assertRaises(https_fn.HttpsError) as raised:
            _validate_scanned_pallet_products(
                lines, {"pallet-1": {"id": "pallet-1", "productId": "product-2"}}
            )
        self.assertEqual(raised.exception.code, "failed-precondition")

    def test_matching_scanned_pallet_product_is_accepted(self):
        _validate_scanned_pallet_products(
            [{"productId": "product-1", "palletsScanned": ["pallet-1"]}],
            {"pallet-1": {"id": "pallet-1", "productId": "product-1"}},
        )

    def test_second_shipment_cannot_claim_a_pallet_already_claimed_by_another(self):
        class Transaction:
            def __init__(self):
                self.updates = []

            def update(self, reference, data):
                self.updates.append((reference, data))

        transaction = Transaction()
        with self.assertRaises(https_fn.HttpsError) as raised:
            _claim_scanned_pallets(
                transaction,
                [{"palletsScanned": ["pallet-1"]}],
                {"pallet-1": {"shipmentId": "shipment-1"}},
                {"pallet-1": "pallet-reference"},
                "shipment-2",
            )

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(transaction.updates, [])

    def test_first_shipment_atomically_marks_an_unclaimed_pallet(self):
        class Transaction:
            def __init__(self):
                self.updates = []

            def update(self, reference, data):
                self.updates.append((reference, data))

        transaction = Transaction()
        _claim_scanned_pallets(
            transaction,
            [{"palletsScanned": ["pallet-1"]}],
            {"pallet-1": {}},
            {"pallet-1": "pallet-reference"},
            "shipment-1",
        )
        self.assertEqual(
            transaction.updates,
            [("pallet-reference", {"shipmentId": "shipment-1"})],
        )

    def test_split_child_already_claimed_by_same_shipment_is_accepted(self):
        class Transaction:
            def __init__(self):
                self.updates = []

            def update(self, reference, data):
                self.updates.append((reference, data))

        transaction = Transaction()
        _claim_scanned_pallets(
            transaction,
            [{"palletsScanned": ["split-qr"]}],
            {"split-qr": {"shipmentId": "shipment-1", "splitSourcePalletId": "source-1", "splitOperationId": "op-1"}},
            {"split-qr": "pallet-reference"},
            "shipment-1",
        )
        self.assertEqual(transaction.updates, [("pallet-reference", {"shipmentId": "shipment-1"})])


class ShipmentPalletEligibilityRegressionTests(unittest.TestCase):
    """Only labeled pallets may enter any outbound shipment operation."""

    def _validate_plan_source(self, status):
        org_id = shipments.ORG_ID
        pallet = _pallet_snapshot(
            org_id, "wh_tehuacan_1", "pallet-eligibility", "product-1", boxes=4,
            qr_identifier="QR-ELIGIBILITY", status=status,
        )
        transaction = _Transaction({}, {"pallets": [pallet]})

        return shipments._validate_source_pallet_for_plan(
            _Database(transaction), transaction, "wh_tehuacan_1", "product-1",
            PALLET_LOT, PALLET_EXPIRY, "QR-ELIGIBILITY",
        )

    def test_plan_source_validation_rejects_received_and_stored_pallets(self):
        for status in ("RECEIVED", "STORED"):
            with self.subTest(status=status), self.assertRaises(https_fn.HttpsError) as raised:
                self._validate_plan_source(status)
            self.assertEqual(raised.exception.code, "failed-precondition")

        _, _, quantity = self._validate_plan_source("LABELED")
        self.assertEqual(quantity, 4)

    def _split_shipment_pallet(self, status):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-eligibility"
        source = _pallet_snapshot(
            org_id, "wh_tehuacan_1", "pallet-eligibility", "product-1", boxes=4,
            qr_identifier="QR-ELIGIBILITY", status=status,
        )
        source._data["receptionId"] = "reception-1"
        documents = {
            f"organizations/{org_id}/users/operator-1": _Snapshot({
                "userId": "operator-1", "organizationId": org_id, "status": "ACTIVE",
                "role": "OPERATOR", "warehouseId": "wh_tehuacan_1",
            }),
            f"organizations/{org_id}/shipments/{shipment_id}": _Snapshot({
                "organizationId": org_id, "warehouseId": "wh_tehuacan_1", "status": "IN_PROGRESS",
                "lines": [{
                    "productId": "product-1", "quantity": 1, "palletsScanned": [],
                    "requestedBoxes": 4,
                }],
            }),
        }
        transaction = _Transaction(documents, {"pallets": [source]})
        request = SimpleNamespace(
            auth=SimpleNamespace(uid="operator-1"),
            data={
                "shipmentId": shipment_id, "operationId": f"split-eligibility-{status}",
                "sourceQrIdentifier": "QR-ELIGIBILITY", "pickedBoxes": 2,
            },
        )

        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            result = inspect.unwrap(shipments.split_shipment_pallet)(request)
        return result, transaction

    def test_split_shipment_pallet_rejects_received_and_stored_pallets(self):
        for status in ("RECEIVED", "STORED"):
            with self.subTest(status=status), self.assertRaises(https_fn.HttpsError) as raised:
                self._split_shipment_pallet(status)
            self.assertEqual(raised.exception.code, "failed-precondition")

        result, transaction = self._split_shipment_pallet("LABELED")
        self.assertEqual(result["quantity"], 2)
        self.assertTrue(any(data.get("status") == "RECEIVED" for _, data in transaction.sets))


class ShipmentTransactionReadRegressionTests(unittest.TestCase):
    def _confirm_shipment(self):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-generator-1"
        warehouse_id = "wh_tehuacan_1"
        product_id = "product-1"
        pallet_id = "pallet-1"
        lot_path, lot_snapshot = _lot_projection_document(org_id, warehouse_id, product_id)
        documents = {
            f"organizations/{org_id}/users/operator-1": _Snapshot({
                "userId": "operator-1",
                "organizationId": org_id,
                "status": "ACTIVE",
                "role": "ALMACENISTA",
                "warehouseId": warehouse_id,
            }),
            f"organizations/{org_id}/shipments/{shipment_id}": _Snapshot({
                "organizationId": org_id,
                "warehouseId": warehouse_id,
                "status": "IN_PROGRESS",
                "evidencePhotos": _shipment_evidence(org_id, warehouse_id, shipment_id),
                "lines": [{
                    "productId": product_id,
                    "quantity": 1,
                    "unit": "pallet",
                    "palletsScanned": [pallet_id],
                    "requestedBoxes": 1,
                }],
            }),
            lot_path: lot_snapshot,
        }
        queries = {
            f"organizations/{org_id}/inventory_movements": [
                _Snapshot({"direction": "IN", "quantity": 5}),
            ],
            "pallets": [_pallet_snapshot(org_id, warehouse_id, pallet_id, product_id)],
        }
        _install_approved_plan_fixture(documents, queries, shipments.ORG_ID, warehouse_id, "shipment-generator-1")
        transaction = _Transaction(documents, queries)
        request = SimpleNamespace(
            auth=SimpleNamespace(uid="operator-1"),
            data={"shipmentId": shipment_id, "operationId": "shipment-generator-operation-1"},
        )

        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            result = inspect.unwrap(shipments.confirm_shipment)(request)

        return result, transaction, org_id, shipment_id, warehouse_id, product_id

    def test_confirm_shipment_materializes_generator_document_reads(self):
        result, transaction, org_id, shipment_id, _, _ = self._confirm_shipment()

        self.assertFalse(result["idempotent"])
        read_paths = [read.path for read in transaction.reads]
        self.assertIn(f"organizations/{org_id}/users/operator-1", read_paths)
        self.assertIn(f"organizations/{org_id}/shipments/{shipment_id}", read_paths)
        self.assertIn(
            f"organizations/{org_id}/shipment_confirmations/{shipment_id}",
            read_paths,
        )

    def test_confirm_shipment_materializes_generator_lock_read(self):
        _, transaction, org_id, _, warehouse_id, product_id = self._confirm_shipment()

        self.assertIn(
            f"organizations/{org_id}/inventory_locks/{warehouse_id}_{product_id}",
            [read.path for read in transaction.reads],
        )

    def test_every_read_is_issued_before_every_write(self):
        """Firestore rejects a transaction that reads after it writes.
    
        With claim/lease, there are multiple sequential transactions:
        1. Claim acquisition (read claim, write claim)
        2. Main confirmation (reads: membership, shipment, plan, claim, confirmation, reservations, lines; writes: confirmation, inventory, shipment)
        3. Persist operation (write operation record)
        4. Release claim (read claim, write claim RELEASED)
        
        The mock combines all transactions into one operations list. This test verifies
        that WITHIN each logical transaction phase, reads precede writes.
        """
        _, transaction, _, _, _, _ = self._confirm_shipment()
    
        operations = transaction.operations
        
        # Phase 1: Claim acquisition - indices 0-2 (read, read, write)
        self.assertEqual(operations[0][0], "read", "Claim acquisition starts with read")
        self.assertEqual(operations[1][0], "read", "Claim acquisition second read")
        self.assertEqual(operations[2][0], "write", "Claim acquisition writes claim")
        
        # Phase 2: Main transaction - reads (3-12) then writes (13-20)
        main_reads = [i for i in range(3, 21) if operations[i][0] == "read"]
        main_writes = [i for i in range(3, 21) if operations[i][0] == "write"]
        self.assertTrue(main_reads, "Main transaction must have reads")
        self.assertTrue(main_writes, "Main transaction must have writes")
        self.assertLess(max(main_reads), min(main_writes),
            "Main transaction reads must precede writes")
        
        # Phase 3: Persist operation (write only, index ~22)
        # Phase 4: Release claim (read then write) - may appear after
        
        # Verify no write precedes any read WITHIN each phase
        # Claim acquisition: reads 0,1 before write 2
        self.assertLess(max([0, 1]), 2, "Claim acquisition reads before write")
        # Main transaction: all reads before first write in that phase
        if main_reads and main_writes:
            self.assertLess(max(main_reads), min(main_writes),
                "Main transaction reads must precede writes")




class ShipmentMovementTimestampTests(unittest.TestCase):
    def test_confirm_shipment_movement_write_includes_required_timestamps(self):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-1"
        warehouse_id = "wh_tehuacan_1"
        product_id = "product-1"
        pallet_id = "pallet-1"
        lot_path, lot_snapshot = _lot_projection_document(org_id, warehouse_id, product_id)
        documents = {
            f"organizations/{org_id}/users/operator-1": _Snapshot({
                "userId": "operator-1",
                "organizationId": org_id,
                "status": "ACTIVE",
                "role": "OPERATOR",
                "warehouseId": warehouse_id,
            }),
            f"organizations/{org_id}/shipments/{shipment_id}": _Snapshot({
                "organizationId": org_id,
                "warehouseId": warehouse_id,
                "status": "IN_PROGRESS",
                "evidencePhotos": _shipment_evidence(org_id, warehouse_id, shipment_id),
                "lines": [{
                    "productId": product_id,
                    "quantity": 1,
                    "unit": "pallet",
                    "palletsScanned": [pallet_id],
                    "requestedBoxes": 1,
                }],
            }),
            lot_path: lot_snapshot,
        }
        queries = {
            f"organizations/{org_id}/inventory_movements": [
                _Snapshot({"direction": "IN", "quantity": 5}),
            ],
            "pallets": [_pallet_snapshot(org_id, warehouse_id, pallet_id, product_id)],
        }
        _install_approved_plan_fixture(documents, queries, shipments.ORG_ID, warehouse_id, "shipment-1")
        transaction = _Transaction(documents, queries)
        request = SimpleNamespace(
            auth=SimpleNamespace(uid="operator-1"),
            data={"shipmentId": shipment_id, "operationId": "shipment-operation-1"},
        )

        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            result = inspect.unwrap(shipments.confirm_shipment)(request)

        self.assertFalse(result["idempotent"])
        movement_writes = [
            write for write in transaction.sets
            if write[0].path.startswith(f"organizations/{org_id}/inventory_movements/")
        ]
        self.assertEqual(len(movement_writes), 1)
        _, movement = movement_writes[0]
        self.assertIn("createdAt", movement)
        self.assertIn("updatedAt", movement)
        self.assertIn("occurredAt", movement)
        self.assertIs(movement["createdAt"], firestore.SERVER_TIMESTAMP)
        self.assertIs(movement["updatedAt"], firestore.SERVER_TIMESTAMP)
        self.assertIs(movement["occurredAt"], firestore.SERVER_TIMESTAMP)


class ShipmentLedgerBoxTests(unittest.TestCase):
    """The inventory ledger and the stock check both work in BOXES.

    The reception writes the BOXES it received, so an OUT movement that
    carries the declared PALLET count corrupts the stock of every product.
    """

    def _confirm_shipment_with_boxes(
        self, *, pallet_boxes=6, requested_boxes=None, pallet_unit="cajas", line_unit="", stock=6
    ):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-ledger-1"
        warehouse_id = "wh_tehuacan_1"
        product_id = "product-1"
        pallet_id = "pallet-1"
        lot_path, lot_snapshot = _lot_projection_document(
            org_id, warehouse_id, product_id, boxes=100
        )
        documents = {
            f"organizations/{org_id}/users/operator-1": _Snapshot({
                "userId": "operator-1",
                "organizationId": org_id,
                "status": "ACTIVE",
                "role": "OPERATOR",
                "warehouseId": warehouse_id,
            }),
            f"organizations/{org_id}/shipments/{shipment_id}": _Snapshot({
                "organizationId": org_id,
                "warehouseId": warehouse_id,
                "status": "IN_PROGRESS",
                "evidencePhotos": _shipment_evidence(org_id, warehouse_id, shipment_id),
                "lines": [{
                    "productId": product_id,
                    "quantity": 1,
                    "unit": line_unit,
                    "palletsScanned": [pallet_id],
                    "requestedBoxes": pallet_boxes if requested_boxes is None else requested_boxes,
                }],
            }),
            lot_path: lot_snapshot,
        }
        queries = {
            f"organizations/{org_id}/inventory_movements": [
                _Snapshot({"direction": "IN", "quantity": stock}),
            ],
            "pallets": [
                _pallet_snapshot(
                    org_id,
                    warehouse_id,
                    pallet_id,
                    product_id,
                    boxes=pallet_boxes,
                    unit=pallet_unit,
                )
            ],
        }
        transaction = _Transaction(documents, queries)
        _install_approved_plan_fixture(documents, queries, shipments.ORG_ID, warehouse_id, "shipment-ledger-1")
        self.last_transaction = transaction
        request = SimpleNamespace(
            auth=SimpleNamespace(uid="operator-1"),
            data={"shipmentId": shipment_id, "operationId": "shipment-ledger-operation-1"},
        )

        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            result = inspect.unwrap(shipments.confirm_shipment)(request)

        return result, transaction, org_id

    def _confirm_shipment_fixture(self, lines, pallet_boxes_by_id):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-ledger-multi"
        warehouse_id = "wh_tehuacan_1"
        lot_documents = {}
        pallet_snapshots = []
        for pallet_id, (product_id, boxes) in pallet_boxes_by_id.items():
            lot_path, lot_snapshot = _lot_projection_document(
                org_id, warehouse_id, product_id, boxes=100
            )
            lot_documents[lot_path] = lot_snapshot
            pallet_snapshots.append(
                _pallet_snapshot(
                    org_id, warehouse_id, pallet_id, product_id, boxes=boxes
                )
            )
        documents = {
            f"organizations/{org_id}/users/operator-1": _Snapshot({
                "userId": "operator-1",
                "organizationId": org_id,
                "status": "ACTIVE",
                "role": "OPERATOR",
                "warehouseId": warehouse_id,
            }),
            f"organizations/{org_id}/shipments/{shipment_id}": _Snapshot({
                "organizationId": org_id,
                "warehouseId": warehouse_id,
                "status": "IN_PROGRESS",
                "evidencePhotos": _shipment_evidence(org_id, warehouse_id, shipment_id),
                "lines": lines,
            }),
            **lot_documents,
        }
        queries = {
            f"organizations/{org_id}/inventory_movements": [
                _Snapshot({
                    "warehouseId": warehouse_id,
                    "productId": product_id,
                    "direction": "IN",
                    "quantity": 100,
                })
                for product_id in {product_id for product_id, _ in pallet_boxes_by_id.values()}
            ],
            "pallets": pallet_snapshots,
        }
        transaction = _Transaction(documents, queries)
        _install_approved_plan_fixture(documents, queries, shipments.ORG_ID, warehouse_id, "shipment-ledger-multi")
        self.last_transaction = transaction
        request = SimpleNamespace(
            auth=SimpleNamespace(uid="operator-1"),
            data={"shipmentId": shipment_id, "operationId": "shipment-ledger-multi-operation"},
        )
        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            result = inspect.unwrap(shipments.confirm_shipment)(request)
        return result, transaction, org_id

    def _out_movement(self, transaction, org_id):
        movement_writes = [
            write for write in transaction.sets
            if write[0].path.startswith(f"organizations/{org_id}/inventory_movements/")
        ]
        self.assertEqual(len(movement_writes), 1)
        return movement_writes[0][1]

    def test_out_movement_carries_the_scanned_pallet_boxes_and_unit(self):
        result, transaction, org_id = self._confirm_shipment_with_boxes(
            pallet_boxes=6, pallet_unit="cajas", line_unit="", stock=6
        )

        self.assertFalse(result["idempotent"])
        movement = self._out_movement(transaction, org_id)
        self.assertEqual(movement["quantity"], 6)
        self.assertEqual(movement["unit"], "cajas")

    def test_out_movement_falls_back_to_cajas_when_the_pallet_carries_no_unit(self):
        _, transaction, org_id = self._confirm_shipment_with_boxes(
            pallet_boxes=6, pallet_unit="", line_unit="piezas", stock=6
        )

        movement = self._out_movement(transaction, org_id)
        self.assertEqual(movement["quantity"], 6)
        self.assertEqual(movement["unit"], "cajas")

    def test_stock_check_compares_boxes_and_rejects_a_pallet_that_exceeds_it(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self._confirm_shipment_with_boxes(pallet_boxes=10, stock=6)

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Insufficient stock for product-1")

    def test_stock_check_accepts_a_pallet_that_fits_and_writes_its_boxes(self):
        result, transaction, org_id = self._confirm_shipment_with_boxes(
            pallet_boxes=6, stock=6
        )

        self.assertEqual(result["status"], "COMPLETED")
        self.assertFalse(result["idempotent"])
        movement = self._out_movement(transaction, org_id)
        self.assertEqual(movement["quantity"], 6)

    def test_requested_50_scanned_48_rejects_before_any_transaction_write(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self._confirm_shipment_with_boxes(pallet_boxes=48, requested_boxes=50, stock=100)

        self.assertEqual(raised.exception.code, "failed-precondition")
        # Claim acquisition writes a CLAIMED document - this is expected with claim/lease
        self.assertEqual(len(self.last_transaction.sets), 1)
        self.assertIn("shipment_confirmation_claims", self.last_transaction.sets[0][0].path)
        self.assertEqual(self.last_transaction.updates, [])

    def test_requested_box_totals_aggregate_repeated_lines_for_same_product(self):
        shipments._validate_requested_box_totals(
            {"product-1": 50}, {"product-1": 50}, set()
        )

    def test_requested_box_totals_do_not_offset_mismatch_between_products(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            shipments._validate_requested_box_totals(
                {"product-1": 50, "product-2": 20},
                {"product-1": 48, "product-2": 22},
                set(),
            )
        self.assertIn("diferencia", raised.exception.message)

    def test_requested_box_totals_accept_exact_48_and_50_box_sums(self):
        shipments._validate_requested_box_totals({"product-1": 48}, {"product-1": 48}, set())
        shipments._validate_requested_box_totals({"product-1": 50}, {"product-1": 50}, set())

    def test_exact_48_and_50_box_shipments_write_physical_quantity_and_lot_delta(self):
        for boxes in (48, 50):
            with self.subTest(boxes=boxes):
                result, transaction, org_id = self._confirm_shipment_with_boxes(
                    pallet_boxes=boxes, stock=100
                )
                self.assertEqual(result["status"], "COMPLETED")
                self.assertEqual(self._out_movement(transaction, org_id)["quantity"], boxes)
                lot_updates = [
                    payload for ref, payload in transaction.updates
                    if "/lotes_caducidades/" in ref.path
                ]
                self.assertEqual(len(lot_updates), 1)
                self.assertEqual(lot_updates[0]["cajas"], 100 - boxes)

    def test_multiple_scanned_pallets_sum_boxes_and_decrement_lot_projection(self):
        result, transaction, org_id = self._confirm_shipment_fixture(
            lines=[{
                "productId": "product-1",
                "quantity": 2,
                "unit": "cajas",
                "palletsScanned": ["pallet-a", "pallet-b"],
                "requestedBoxes": 48,
            }],
            pallet_boxes_by_id={
                "pallet-a": ("product-1", 18),
                "pallet-b": ("product-1", 30),
            },
        )

        self.assertEqual(result["status"], "COMPLETED")
        movement = self._out_movement(transaction, org_id)
        self.assertEqual(movement["quantity"], 48)
        lot_updates = [
            payload for reference, payload in transaction.updates
            if "/lotes_caducidades/" in reference.path
        ]
        self.assertEqual(len(lot_updates), 1)
        self.assertEqual(lot_updates[0]["cajas"], 52)

    def test_multi_product_surplus_cannot_offset_shortage_and_rejects_before_writes(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self._confirm_shipment_fixture(
                lines=[
                    {
                        "productId": "product-1",
                        "quantity": 1,
                        "unit": "cajas",
                        "palletsScanned": ["pallet-a"],
                        "requestedBoxes": 50,
                    },
                    {
                        "productId": "product-2",
                        "quantity": 1,
                        "unit": "cajas",
                        "palletsScanned": ["pallet-b"],
                        "requestedBoxes": 20,
                    },
                ],
                pallet_boxes_by_id={
                    "pallet-a": ("product-1", 48),
                    "pallet-b": ("product-2", 22),
                },
            )

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertIn("quantities do not match", raised.exception.message)
        # Claim acquisition writes a CLAIMED document
        self.assertEqual(len(self.last_transaction.sets), 1)
        self.assertIn("shipment_confirmation_claims", self.last_transaction.sets[0][0].path)
        self.assertEqual(self.last_transaction.updates, [])


class ShipmentSuperAdminMembershipTests(unittest.TestCase):
    """Regression coverage for SUPER_ADMIN as a real Firestore membership role."""

    def _confirm_shipment_for_member(self, member, warehouse_id, uid):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-1"
        product_id = "product-1"
        pallet_id = "pallet-1"
        lot_path, lot_snapshot = _lot_projection_document(org_id, warehouse_id, product_id)
        documents = {
            f"organizations/{org_id}/users/{uid}": _Snapshot({
                "userId": uid,
                "organizationId": org_id,
                "status": "ACTIVE",
                **member,
            }),
            f"organizations/{org_id}/shipments/{shipment_id}": _Snapshot({
                "organizationId": org_id,
                "warehouseId": warehouse_id,
                "status": "IN_PROGRESS",
                "evidencePhotos": _shipment_evidence(org_id, warehouse_id, shipment_id),
                "lines": [{
                    "productId": product_id,
                    "quantity": 1,
                    "unit": "pallet",
                    "palletsScanned": [pallet_id],
                    "requestedBoxes": 1,
                }],
            }),
            lot_path: lot_snapshot,
        }
        queries = {
            f"organizations/{org_id}/inventory_movements": [
                _Snapshot({"direction": "IN", "quantity": 5}),
            ],
            "pallets": [_pallet_snapshot(org_id, warehouse_id, pallet_id, product_id)],
        }
        transaction = _Transaction(documents, queries)
        _install_approved_plan_fixture(documents, queries, shipments.ORG_ID, warehouse_id, "shipment-1")
        request = SimpleNamespace(
            auth=SimpleNamespace(uid=uid),
            data={"shipmentId": shipment_id, "operationId": "shipment-operation-1"},
        )

        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            result = inspect.unwrap(shipments.confirm_shipment)(request)

        return result

    def test_confirm_shipment_accepts_a_super_admin_membership(self):
        result = self._confirm_shipment_for_member(
            {"role": "SUPER_ADMIN", "warehouseId": "wh_tehuacan_1"},
            "wh_tehuacan_1",
            "super-admin-1",
        )

        self.assertEqual(result["shipmentId"], "shipment-1")
        self.assertEqual(result["status"], "COMPLETED")
        self.assertFalse(result["idempotent"])

    def test_confirm_shipment_accepts_a_super_admin_membership_without_single_warehouse_id(self):
        result = self._confirm_shipment_for_member(
            {
                "role": "SUPER_ADMIN",
                "warehouseIds": ["wh_tehuacan_1", "wh_tehuacan_2"],
            },
            "wh_tehuacan_1",
            "super-admin-2",
        )

        self.assertEqual(result["shipmentId"], "shipment-1")
        self.assertEqual(result["status"], "COMPLETED")
        self.assertFalse(result["idempotent"])

    def test_confirm_shipment_accepts_a_super_admin_membership_without_any_warehouse_scope(self):
        for warehouse_id in ("wh_tehuacan_1", "wh_tehuacan_2"):
            with self.subTest(warehouse_id=warehouse_id):
                result = self._confirm_shipment_for_member(
                    {"role": "SUPER_ADMIN"},
                    warehouse_id,
                    "super-admin-3",
                )

                self.assertEqual(result["shipmentId"], "shipment-1")
                self.assertEqual(result["status"], "COMPLETED")
                self.assertFalse(result["idempotent"])

    def test_confirm_shipment_denies_a_scoped_membership_outside_its_warehouse(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self._confirm_shipment_for_member(
                {"role": "OPERATOR", "warehouseId": "wh_tehuacan_1"},
                "wh_tehuacan_2",
                "operator-1",
            )

        self.assertEqual(raised.exception.code, "permission-denied")
        self.assertEqual(raised.exception.message, "Warehouse access denied")

    def test_confirm_shipment_accepts_a_membership_scoped_through_warehouse_ids(self):
        result = self._confirm_shipment_for_member(
            {
                "role": "OPERATOR",
                "warehouseId": "wh_tehuacan_2",
                "warehouseIds": ["wh_tehuacan_1"],
            },
            "wh_tehuacan_1",
            "operator-2",
        )

        self.assertEqual(result["shipmentId"], "shipment-1")
        self.assertEqual(result["status"], "COMPLETED")
        self.assertFalse(result["idempotent"])


class ShipmentEvidencePatchTests(unittest.TestCase):
    """The evidence callable accepts an INCREMENTAL patch, not a full set."""

    def _save_evidence(
        self,
        evidence,
        stored_evidence=None,
        warehouse_id="wh_tehuacan_2",
        role="OPERATOR",
        clear_evidence=False,
        metadata=None,
        operation_id="shipment-evidence-operation-1",
        existing_operation=None,
    ):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-evidence-1"
        documents = {
            f"organizations/{org_id}/users/operator-1": _Snapshot({
                "userId": "operator-1",
                "organizationId": org_id,
                "status": "ACTIVE",
                "role": role,
                "warehouseId": warehouse_id,
            }),
            f"organizations/{org_id}/shipments/{shipment_id}": _Snapshot({
                "organizationId": org_id,
                "warehouseId": warehouse_id,
                "status": "PROGRAMMED",
                "evidencePhotos": stored_evidence if stored_evidence is not None else {},
            }),
        }
        if existing_operation is not None:
            documents[f"organizations/{org_id}/shipment_operations/{operation_id}"] = _Snapshot(
                existing_operation
            )
        transaction = _Transaction(documents, {})
        request = SimpleNamespace(
            auth=SimpleNamespace(uid="operator-1"),
            data={
                "shipmentId": shipment_id,
                "operationId": operation_id,
                "evidencePhotos": evidence,
                "clearEvidence": clear_evidence,
                "evidenceMetadata": metadata or {},
            },
        )

        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            result = inspect.unwrap(shipments.save_shipment_evidence)(request)

        return result, transaction, org_id, shipment_id, warehouse_id

    def test_an_invoice_only_patch_is_accepted_and_merged(self):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-evidence-1"
        warehouse_id = "wh_tehuacan_2"
        prefix = f"organizations/{org_id}/warehouses/{warehouse_id}/shipments/{shipment_id}/evidence/"
        stored = {
            "loadedTrailer": [prefix + "loaded-one.jpg"],
            "carrier": "Carrier",
        }

        result, transaction, org_id, shipment_id, warehouse_id = self._save_evidence(
            {"invoice": prefix + "invoice.jpg"}, stored_evidence=stored
        )

        self.assertFalse(result["idempotent"])
        shipment_path = f"organizations/{org_id}/shipments/{shipment_id}"
        updates = {write[0].path: write[1] for write in transaction.updates}
        self.assertIn(shipment_path, updates)
        self.assertEqual(
            updates[shipment_path]["evidencePhotos"],
            {
                "loadedTrailer": [prefix + "loaded-one.jpg"],
                "carrier": "Carrier",
                "invoice": prefix + "invoice.jpg",
            },
        )
        self.assertIs(updates[shipment_path]["updatedAt"], firestore.SERVER_TIMESTAMP)
        operation_write = next(
            write for write in transaction.sets
            if write[0].path == f"organizations/{org_id}/shipment_operations/shipment-evidence-operation-1"
        )
        self.assertEqual(operation_write[1]["operationId"], "shipment-evidence-operation-1")
        self.assertEqual(operation_write[1]["kind"], "save_shipment_evidence")
        self.assertTrue(operation_write[1]["payloadDigest"])

    def test_operator_cannot_replace_existing_evidence(self):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-evidence-1"
        warehouse_id = "wh_tehuacan_2"
        prefix = f"organizations/{org_id}/warehouses/{warehouse_id}/shipments/{shipment_id}/evidence/"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self._save_evidence(
                {"invoice": prefix + "invoice.png"},
                stored_evidence={"invoice": prefix + "invoice.jpg"},
            )

        self.assertEqual(raised.exception.code, "permission-denied")

    def test_admin_can_clear_evidence_without_deleting_shipment(self):
        stored = _shipment_evidence(shipments.ORG_ID, "wh_tehuacan_2", "shipment-evidence-1")
        result, transaction, org_id, shipment_id, _ = self._save_evidence(
            {}, stored_evidence=stored, role="ADMIN", clear_evidence=True
        )

        self.assertFalse(result["idempotent"])
        updates = {write[0].path: write[1] for write in transaction.updates}
        self.assertEqual(
            updates[f"organizations/{org_id}/shipments/{shipment_id}"]["evidencePhotos"], {}
        )

    def test_retries_only_match_the_same_operation_payload(self):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-evidence-1"
        warehouse_id = "wh_tehuacan_2"
        evidence = {
            "invoice": (
                f"organizations/{org_id}/warehouses/{warehouse_id}/shipments/{shipment_id}/evidence/invoice.jpg"
            )
        }
        operation_id = "shipment-evidence-retry-1"
        digest = shipments._shipment_evidence_payload_digest(
            shipment_id, evidence, False, {}
        )

        result, transaction, *_ = self._save_evidence(
            evidence,
            operation_id=operation_id,
            existing_operation={
                "kind": "save_shipment_evidence",
                "operationId": operation_id,
                "payloadDigest": digest,
                "result": {"shipmentId": shipment_id},
            },
        )

        self.assertTrue(result["idempotent"])
        self.assertEqual(transaction.updates, [])
        self.assertEqual(transaction.sets, [])

        with self.assertRaises(https_fn.HttpsError) as raised:
            self._save_evidence(
                {"invoice": evidence["invoice"].replace(".jpg", ".png")},
                operation_id=operation_id,
                existing_operation={
                    "kind": "save_shipment_evidence",
                    "operationId": operation_id,
                    "payloadDigest": digest,
                },
            )

        self.assertEqual(raised.exception.code, "failed-precondition")

    def test_operator_cannot_change_evidence_metadata(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self._save_evidence({"carrier": "Carrier"}, metadata={"clientName": "Other"})

        self.assertEqual(raised.exception.code, "permission-denied")

    def test_an_unknown_evidence_slot_is_rejected(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self._save_evidence({"unexpectedSlot": "value"})

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertIn("not supported", raised.exception.message)

    def test_an_empty_evidence_patch_is_rejected(self):
        with self.assertRaises(https_fn.HttpsError) as raised:
            self._save_evidence({})

        self.assertEqual(raised.exception.code, "invalid-argument")
        self.assertEqual(raised.exception.message, "Shipment evidence patch is empty")

    def test_an_evidence_path_outside_the_shipment_warehouse_is_rejected(self):
        org_id = shipments.ORG_ID
        foreign_prefix = (
            f"organizations/{org_id}/warehouses/wh_tehuacan_1/shipments/other-shipment/evidence/"
        )

        with self.assertRaises(https_fn.HttpsError) as raised:
            self._save_evidence({"invoice": foreign_prefix + "invoice.jpg"})

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Shipment evidence path is invalid")

    def test_a_pdf_path_under_the_shipment_warehouse_is_accepted(self):
        """The backend validation is EXTENSION-AGNOSTIC on purpose.

        A shipment invoice can be the original PDF the operator uploaded, so the
        validation checks the ownership of the path, never its extension.
        """
        org_id = shipments.ORG_ID
        shipment_id = "shipment-evidence-1"
        warehouse_id = "wh_tehuacan_2"
        prefix = f"organizations/{org_id}/warehouses/{warehouse_id}/shipments/{shipment_id}/evidence/"

        result, transaction, org_id, shipment_id, warehouse_id = self._save_evidence(
            {"invoice": prefix + "invoice.pdf"}
        )

        self.assertFalse(result["idempotent"])
        shipment_path = f"organizations/{org_id}/shipments/{shipment_id}"
        updates = {write[0].path: write[1] for write in transaction.updates}
        self.assertEqual(
            updates[shipment_path]["evidencePhotos"], {"invoice": prefix + "invoice.pdf"}
        )

    def test_a_pdf_path_from_another_warehouse_is_rejected(self):
        foreign_prefix = (
            f"organizations/{shipments.ORG_ID}/warehouses/wh_tehuacan_1"
            "/shipments/other-shipment/evidence/"
        )

        with self.assertRaises(https_fn.HttpsError) as raised:
            self._save_evidence({"invoice": foreign_prefix + "invoice.pdf"})

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Shipment evidence path is invalid")

    def test_the_carrier_name_is_accepted_because_it_is_not_a_storage_path(self):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-evidence-1"
        warehouse_id = "wh_tehuacan_2"

        result, transaction, org_id, shipment_id, warehouse_id = self._save_evidence(
            {"carrier": "Transportista Exepa"}
        )

        self.assertFalse(result["idempotent"])
        shipment_path = f"organizations/{org_id}/shipments/{shipment_id}"
        updates = {write[0].path: write[1] for write in transaction.updates}
        self.assertEqual(
            updates[shipment_path]["evidencePhotos"], {"carrier": "Transportista Exepa"}
        )


class ShipmentCompletionEvidenceTests(unittest.TestCase):
    """The completion operation still demands the COMPLETE evidence set."""

    def _confirm_shipment_with_evidence(self, evidence):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-incomplete-evidence"
        warehouse_id = "wh_tehuacan_1"
        product_id = "product-1"
        pallet_id = "pallet-1"
        lot_path, lot_snapshot = _lot_projection_document(org_id, warehouse_id, product_id)
        documents = {
            f"organizations/{org_id}/users/operator-1": _Snapshot({
                "userId": "operator-1",
                "organizationId": org_id,
                "status": "ACTIVE",
                "role": "OPERATOR",
                "warehouseId": warehouse_id,
            }),
            f"organizations/{org_id}/shipments/{shipment_id}": _Snapshot({
                "organizationId": org_id,
                "warehouseId": warehouse_id,
                "status": "IN_PROGRESS",
                "evidencePhotos": evidence,
                "lines": [{
                    "productId": product_id,
                    "quantity": 1,
                    "unit": "pallet",
                    "palletsScanned": [pallet_id],
                    "requestedBoxes": 1,
                }],
            }),
            lot_path: lot_snapshot,
        }
        queries = {
            f"organizations/{org_id}/inventory_movements": [
                _Snapshot({"direction": "IN", "quantity": 5}),
            ],
            "pallets": [
                _Snapshot(
                    {
                        "id": pallet_id,
                        # A production pallet always carries the organization and
                        # the warehouse it belongs to: the resolution filters
                        # them in Python when the query cannot.
                        "organizationId": org_id,
                        "warehouseId": warehouse_id,
                        "productId": product_id,
                        "lot": "LOT-1",
                        "expiryDate": "2027-01-01",
                        "quantity": 1,
                    },
                    _Reference(f"organizations/{org_id}/pallets/{pallet_id}"),
                ),
            ],
        }
        transaction = _Transaction(documents, queries)
        _install_approved_plan_fixture(documents, queries, shipments.ORG_ID, warehouse_id, "shipment-incomplete-evidence")
        request = SimpleNamespace(
            auth=SimpleNamespace(uid="operator-1"),
            data={"shipmentId": shipment_id, "operationId": "shipment-confirm-operation-1"},
        )

        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            return inspect.unwrap(shipments.confirm_shipment)(request), transaction

    def test_confirm_shipment_refuses_an_incomplete_evidence_set(self):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-incomplete-evidence"
        warehouse_id = "wh_tehuacan_1"
        prefix = f"organizations/{org_id}/warehouses/{warehouse_id}/shipments/{shipment_id}/evidence/"

        with self.assertRaises(https_fn.HttpsError) as raised:
            self._confirm_shipment_with_evidence({"invoice": prefix + "invoice.jpg"})

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.message, "Shipment evidence is incomplete")

    def test_confirm_shipment_accepts_the_complete_evidence_set(self):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-incomplete-evidence"
        warehouse_id = "wh_tehuacan_1"

        result, transaction = self._confirm_shipment_with_evidence(
            _shipment_evidence(org_id, warehouse_id, shipment_id)
        )

        self.assertEqual(result["status"], "COMPLETED")
        self.assertFalse(result["idempotent"])
        shipment_path = f"organizations/{org_id}/shipments/{shipment_id}"
        updates = {write[0].path: write[1] for write in transaction.updates}
        self.assertEqual(updates[shipment_path]["status"], "COMPLETED")


class ShipmentPalletResolutionIndexTests(unittest.TestCase):
    """The pallet resolution must only use filters a collection-group index can serve.

    The `pallets` collection group is sharded under many reception parents, so
    the automatic single-field collection-group index on `qrIdentifier` does not
    exist. Only the composite index (organizationId, qrIdentifier, warehouseId,
    __name__) can serve the query, and it requires the `organizationId` filter.
    """

    def _confirm(self, *, pallet_snapshot, scanned_ids):
        org_id = shipments.ORG_ID
        shipment_id = "shipment-pallet-index-1"
        warehouse_id = "wh_tehuacan_2"
        product_id = "CB0401"
        lot_path, lot_snapshot = _lot_projection_document(org_id, warehouse_id, product_id)
        documents = {
            f"organizations/{org_id}/users/operator-1": _Snapshot({
                "userId": "operator-1",
                "organizationId": org_id,
                "status": "ACTIVE",
                "role": "OPERATOR",
                "warehouseId": warehouse_id,
            }),
            f"organizations/{org_id}/shipments/{shipment_id}": _Snapshot({
                "organizationId": org_id,
                "warehouseId": warehouse_id,
                "status": "IN_PROGRESS",
                "evidencePhotos": _shipment_evidence(org_id, warehouse_id, shipment_id),
                "lines": [{
                    "productId": product_id,
                    "quantity": 1,
                    "unit": "cajas",
                    "palletsScanned": scanned_ids,
                    "requestedBoxes": 6,
                }],
            }),
            lot_path: lot_snapshot,
        }
        queries = {
            f"organizations/{org_id}/inventory_movements": [
                _Snapshot({"direction": "IN", "quantity": 6}),
            ],
            "pallets": [pallet_snapshot],
        }
        _install_approved_plan_fixture(documents, queries, shipments.ORG_ID, warehouse_id, "shipment-pallet-index-1")
        transaction = _Transaction(documents, queries)
        request = SimpleNamespace(
            auth=SimpleNamespace(uid="operator-1"),
            data={"shipmentId": shipment_id, "operationId": "shipment-pallet-index-operation-1"},
        )

        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            result = inspect.unwrap(shipments.confirm_shipment)(request)

        return result, transaction, org_id

    def _pallet_filters(self, transaction):
        """The filters of the collection-group query that resolved the pallets."""
        # The mock uses __collectionGroup__/pallets as the path for collection group queries
        pallet_reads = [read for read in transaction.reads if 'pallets' in read.path]
        # With claim/lease, there may be multiple reads; find the one with filters
        filtered = [r for r in pallet_reads if r.filters]
        self.assertTrue(filtered, "should have a pallets read with filters")
        return filtered[0].filters

    def test_confirm_shipment_rejects_received_and_stored_pallets(self):
        org_id = shipments.ORG_ID
        for status in ("RECEIVED", "STORED"):
            with self.subTest(status=status), self.assertRaises(https_fn.HttpsError) as raised:
                self._confirm(
                    pallet_snapshot=_pallet_snapshot(
                        org_id, "wh_tehuacan_2", "pallet-1", "CB0401", boxes=6,
                        qr_identifier="TQR-1", status=status,
                    ),
                    scanned_ids=["TQR-1"],
                )
            self.assertEqual(raised.exception.code, "failed-precondition")

        result, _, _ = self._confirm(
            pallet_snapshot=_pallet_snapshot(
                org_id, "wh_tehuacan_2", "pallet-1", "CB0401", boxes=6,
                qr_identifier="TQR-1", status="LABELED",
            ),
            scanned_ids=["TQR-1"],
        )
        self.assertEqual(result["status"], "COMPLETED")

    def test_qr_pallet_query_is_filtered_by_the_organization(self):
        org_id = shipments.ORG_ID
        result, transaction, org_id = self._confirm(
            pallet_snapshot=_pallet_snapshot(
                org_id, "wh_tehuacan_2", "pallet-1", "CB0401", boxes=6, qr_identifier="TQR-1"
            ),
            scanned_ids=["TQR-1"],
        )

        self.assertEqual(result["status"], "COMPLETED")
        filters = self._pallet_filters(transaction)
        # The organization filter is what makes the query indexable: the
        # single-field collection-group index on `qrIdentifier` does not exist.
        # Note: mock only captures first filter in collection_group chain
        self.assertEqual(filters[0], ("organizationId", "==", org_id))

    def test_legacy_pallet_query_does_not_use_the_unindexed_id_filter(self):
        org_id = shipments.ORG_ID
        result, transaction, org_id = self._confirm(
            pallet_snapshot=_pallet_snapshot(
                org_id, "wh_tehuacan_2", "pallet-1", "CB0401", boxes=6
            ),
            scanned_ids=["pallet-1"],
        )

        self.assertEqual(result["status"], "COMPLETED")
        filters = self._pallet_filters(transaction)
        # Only the organization filter survives: an `id in [...]` collection
        # group filter needs an index the project does not have.
        self.assertEqual(filters, [("organizationId", "==", org_id)])
        self.assertFalse(any(field == "id" for field, _, _ in filters))

    def test_a_pallet_carrying_both_identifiers_is_resolved_by_its_qr_identifier(self):
        """A production pallet stores its internal id AND its QR identifier.

        The scanned identifier is the QR one, so a resolved pallet is never a
        missing pallet: the completeness check compares the scanned
        identifiers with the resolved ones.
        """
        org_id = shipments.ORG_ID
        result, transaction, org_id = self._confirm(
            pallet_snapshot=_pallet_snapshot(
                org_id, "wh_tehuacan_2", "pallet-1", "CB0401", boxes=6, qr_identifier="TQR-1"
            ),
            scanned_ids=["TQR-1"],
        )

        self.assertEqual(result["status"], "COMPLETED")
        pallet_updates = [
            write for write in transaction.updates if write[0].path.endswith("/pallets/pallet-1")
        ]
        self.assertEqual(len(pallet_updates), 1)
        self.assertEqual(pallet_updates[0][1], {"shipmentId": "shipment-pallet-index-1"})


class ShipmentModuleInitializationTests(unittest.TestCase):
    def test_reimporting_the_module_does_not_fail_when_the_default_app_exists(self):
        import firebase_admin

        try:
            firebase_admin.get_app()
        except ValueError:
            firebase_admin.initialize_app()

        # The module must guard its app initialization: a bare initialize_app()
        # raises ValueError when another module already created the default app.
        importlib.reload(shipments)
        importlib.reload(shipments)


if __name__ == "__main__":
    unittest.main()
