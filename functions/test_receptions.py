import inspect
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

from firebase_functions import https_fn
from firebase_admin import firestore

import receptions
from receptions import (
    _canonical_warehouse_id,
    _digest,
    _expiry_month_key,
    _lot_projection_id,
    _operation_result,
    _normalize_planned_pallets,
    _iso_expiry,
    _validate_capture_ready,
    _validate_planned_scan,
    _transaction_snapshot,
    _validate_operation_id,
    _validate_reception_create_write_count,
    _apply_reception_capture_defaults,
)


class ReceptionVariablePalletTests(unittest.TestCase):
    def test_quantity_correction_reconciles_pallet_lot_and_inventory_once(self):
        class Ref:
            def __init__(self, path): self.path, self.id = path, path.rsplit("/", 1)[-1]
            def collection(self, name): return Coll(f"{self.path}/{name}")
            def document(self, name=None): return Ref(f"{self.path}/{name or 'generated'}")
        class Coll:
            def __init__(self, path): self.path = path
            def document(self, name=None): return Ref(f"{self.path}/{name or 'generated'}")
        class Snap:
            def __init__(self, value): self.exists, self.value = value is not None, value
            def to_dict(self): return self.value
        class Tx:
            def __init__(self): self.sets, self.updates = [], []
            def set(self, ref, value): self.sets.append((ref, value))
            def update(self, ref, value): self.updates.append((ref, value))
        class Db:
            def __init__(self, tx): self.tx = tx
            def collection(self, name): return Coll(name)
            def transaction(self): return self.tx

        reception_id, qr = "r-correction", "TQR-r-correction-001"
        root = f"organizations/{receptions.ORG_ID}"
        lot_id = _lot_projection_id("wh_tehuacan_1", "product-1", "L-1", "2027-03-15")
        values = {
            f"{root}/receptions/{reception_id}": {"organizationId": receptions.ORG_ID,
                "warehouseId": "wh_tehuacan_1", "status": "IN_PROGRESS", "version": 2,
                "plannedPallets": [{"palletId": "pallet-1", "palletNumber": 1,
                    "productId": "product-1", "productName": "Agua", "quantity": 10,
                    "receivedQuantity": 8, "unit": "cajas", "qrIdentifier": qr, "status": "ACTIVE"}]},
            f"{root}/receptions/{reception_id}/pallets/pallet-1": {"productId": "product-1",
                "quantity": 8, "unit": "cajas", "lot": "L-1", "expiryDate": datetime(2027, 3, 15, tzinfo=timezone.utc)},
            f"{root}/lotes_caducidades/{lot_id}": {"cajas": 8},
        }
        tx = Tx()
        request = SimpleNamespace(data={"operationId": "correct-r-1", "receptionId": reception_id,
            "warehouseId": "wh_tehuacan_1", "qrIdentifier": qr, "quantity": 12, "expectedVersion": 2})
        def snapshot(_tx, ref): return Snap(values.get(ref.path))
        with (patch.object(receptions.firestore, "client", return_value=Db(tx)),
              patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
              patch.object(receptions, "_check_actor", return_value={"userId": "op"}),
              patch.object(receptions, "_transaction_snapshot", side_effect=snapshot)):
            result = inspect.unwrap(receptions.correct_reception_pallet_quantity)(request)
        self.assertEqual(result["delta"], 4)
        self.assertEqual(len([1 for ref, _ in tx.sets if "/inventory_movements/" in ref.path]), 1)
        movement = next(value for ref, value in tx.sets if "/inventory_movements/" in ref.path)
        self.assertEqual((movement["movementType"], movement["direction"], movement["quantity"]), ("ADJUSTMENT", "IN", 4))
        self.assertTrue(any(ref.path.endswith("/pallet-1") and value.get("quantity") == 12 for ref, value in tx.updates))
        self.assertTrue(any(ref.path.endswith("/" + lot_id) and value.get("cajas") == 12 for ref, value in tx.updates))
        reception_update = next(value for ref, value in tx.updates if ref.path.endswith("/receptions/" + reception_id))
        self.assertEqual(reception_update["plannedPallets"][0]["receivedQuantity"], 12)

    def test_variable_pallet_counts_must_preserve_the_product_box_total(self):
        planned = [
            {
                "productId": "product-1",
                "quantity": 5,
                "receivedQuantity": 7,
                "status": "RECEIVED",
            },
            {
                "productId": "product-1",
                "quantity": 5,
                "receivedQuantity": 3,
                "status": "RECEIVED",
            },
        ]

        variance = receptions._calculate_reception_box_totals(planned)
        self.assertFalse(variance["hasMismatch"])
        self.assertEqual(variance["programmedBoxes"], variance["verifiedBoxes"])

    def test_confirmation_reports_box_variance_by_product(self):
        planned = [
            {
                "productId": "product-1",
                "productName": "Producto",
                "quantity": 5,
                "receivedQuantity": 4,
                "status": "RECEIVED",
            },
            {
                "productId": "product-1",
                "quantity": 5,
                "receivedQuantity": 4,
                "status": "RECEIVED",
            },
        ]

        variance = receptions._calculate_reception_box_totals(planned)

        self.assertEqual(variance["programmedBoxes"], 10)
        self.assertEqual(variance["verifiedBoxes"], 8)
        self.assertTrue(variance["hasMismatch"])
        self.assertEqual(
            variance["products"],
            [{
                "productId": "product-1",
                "productName": "Producto",
                "programmedBoxes": 10,
                "verifiedBoxes": 8,
                "difference": -2,
            }],
        )

    def test_registration_cannot_overfill_and_leave_zero_boxes_for_another_pallet(self):
        planned = [
            {
                "productId": "product-1",
                "quantity": 5,
                "receivedQuantity": 8,
                "status": "RECEIVED",
                "qrIdentifier": "TQR-1",
            },
            {
                "productId": "product-1",
                "quantity": 5,
                "status": "IN_CAPTURE",
                "qrIdentifier": "TQR-2",
            },
        ]
        reception = {"plannedPallets": planned}

        with self.assertRaises(https_fn.HttpsError):
            receptions._validate_reception_pallet_quantity(reception, planned[1], 3)


class ReceptionQuantityVarianceConfirmationTests(unittest.TestCase):
    def _confirmation_fixture(self, operation_id="confirm-reception-1"):
        class Reference:
            def __init__(self, path):
                self.path = path

            def collection(self, collection_id):
                return Reference(f"{self.path}/{collection_id}")

            def document(self, document_id=None):
                return Reference(f"{self.path}/{document_id or 'generated'}")

        class Snapshot:
            def __init__(self, data=None):
                self.exists = data is not None
                self._data = data

            def to_dict(self):
                return self._data

        class Transaction:
            def __init__(self, documents):
                self.documents = documents
                self.updates = []
                self.sets = []

            def get(self, reference):
                snapshot = Snapshot(self.documents.get(reference.path))
                return (item for item in [snapshot])

            def update(self, reference, data):
                self.updates.append((reference, data))
                existing = self.documents.get(reference.path, {})
                self.documents[reference.path] = {**existing, **data}

            def set(self, reference, data):
                self.sets.append((reference, data))
                self.documents[reference.path] = data

        class Database:
            def __init__(self, transaction):
                self._transaction = transaction

            def collection(self, collection_id):
                return Reference(collection_id)

            def transaction(self):
                return self._transaction

        reception_path = f"organizations/{receptions.ORG_ID}/receptions/reception-1"
        transaction = Transaction({reception_path: {
            "organizationId": receptions.ORG_ID,
            "warehouseId": "wh_tehuacan_1",
            "status": "IN_PROGRESS",
            "version": 2,
            "plannedPallets": [
                {
                    "productId": "product-1",
                    "productName": "Agua mineral",
                    "quantity": 5,
                    "receivedQuantity": 6,
                    "status": "RECEIVED",
                    "activated": True,
                },
                {
                    "productId": "product-1",
                    "productName": "Agua mineral",
                    "quantity": 5,
                    "receivedQuantity": 3,
                    "status": "ACTIVE",
                    "activated": True,
                },
            ],
        }})
        request = SimpleNamespace(data={
            "operationId": operation_id,
            "receptionId": "reception-1",
        })
        return Database(transaction), transaction, request

    def test_mismatch_requires_explicit_acknowledgement_before_any_write(self):
        database, transaction, request = self._confirmation_fixture()
        with (
            patch.object(receptions.firestore, "client", return_value=database),
            patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
            patch.object(receptions, "_check_actor", return_value={"userId": "operator-1"}),
        ):
            with self.assertRaises(https_fn.HttpsError) as raised:
                inspect.unwrap(receptions.confirm_reception)(request)

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.details["programmedBoxes"], 10)
        self.assertEqual(raised.exception.details["verifiedBoxes"], 9)
        self.assertEqual(transaction.updates, [])
        self.assertEqual(transaction.sets, [])

    def test_acknowledged_mismatch_closes_and_audits_actual_and_programmed_totals(self):
        database, transaction, request = self._confirmation_fixture()
        planned = database._transaction.documents[
            f"organizations/{receptions.ORG_ID}/receptions/reception-1"
        ]["plannedPallets"]
        request.data["acceptQuantityVariance"] = True
        request.data["quantityVarianceAcknowledgement"] = receptions._calculate_reception_box_totals(planned)

        with (
            patch.object(receptions.firestore, "client", return_value=database),
            patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
            patch.object(receptions, "_check_actor", return_value={"userId": "operator-1"}),
        ):
            result = inspect.unwrap(receptions.confirm_reception)(request)

        self.assertEqual(result["receptionId"], "reception-1")
        self.assertEqual(len(transaction.updates), 1)
        reception_update = transaction.updates[0][1]
        self.assertEqual(reception_update["status"], "CONFIRMED")
        self.assertEqual(
            reception_update["quantityVarianceAcknowledgement"]["programmedBoxes"], 10,
        )
        self.assertEqual(
            reception_update["quantityVarianceAcknowledgement"]["verifiedBoxes"], 9,
        )
        self.assertEqual(
            reception_update["quantityVarianceAcknowledgement"]["acknowledgedByUserId"],
            "operator-1",
        )
        audit_events = [data for ref, data in transaction.sets if "/audit_events/" in ref.path]
        self.assertEqual(len(audit_events), 1)
        self.assertTrue(audit_events[0]["quantityVarianceAcknowledged"])
        self.assertEqual(audit_events[0]["quantityVariance"]["verifiedBoxes"], 9)
        self.assertEqual(audit_events[0]["actorUserId"], "operator-1")

    def test_stale_variance_acknowledgement_is_rejected_after_actual_quantity_changes(self):
        database, transaction, request = self._confirmation_fixture()
        reception_path = f"organizations/{receptions.ORG_ID}/receptions/reception-1"
        planned = transaction.documents[reception_path]["plannedPallets"]
        request.data["acceptQuantityVariance"] = True
        request.data["quantityVarianceAcknowledgement"] = receptions._calculate_reception_box_totals(planned)
        transaction.documents[reception_path]["plannedPallets"][0]["receivedQuantity"] = 5

        with (
            patch.object(receptions.firestore, "client", return_value=database),
            patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
            patch.object(receptions, "_check_actor", return_value={"userId": "operator-1"}),
        ):
            with self.assertRaises(https_fn.HttpsError) as raised:
                inspect.unwrap(receptions.confirm_reception)(request)

        self.assertEqual(raised.exception.code, "failed-precondition")
        self.assertEqual(raised.exception.details["verifiedBoxes"], 8)
        self.assertEqual(transaction.updates, [])
        self.assertEqual(transaction.sets, [])

    def test_acknowledged_confirmation_retry_is_idempotent_without_duplicate_audit_or_stock_writes(self):
        database, transaction, request = self._confirmation_fixture()
        reception_path = f"organizations/{receptions.ORG_ID}/receptions/reception-1"
        planned = transaction.documents[reception_path]["plannedPallets"]
        request.data["acceptQuantityVariance"] = True
        request.data["quantityVarianceAcknowledgement"] = receptions._calculate_reception_box_totals(planned)

        with (
            patch.object(receptions.firestore, "client", return_value=database),
            patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
            patch.object(receptions, "_check_actor", return_value={"userId": "operator-1"}),
        ):
            first = inspect.unwrap(receptions.confirm_reception)(request)
            retry = inspect.unwrap(receptions.confirm_reception)(request)

        self.assertEqual(first["receptionId"], retry["receptionId"])
        self.assertEqual(len(transaction.updates), 1)
        audit_events = [data for ref, data in transaction.sets if "/audit_events/" in ref.path]
        self.assertEqual(len(audit_events), 1)
        self.assertFalse(any("inventory_movements" in ref.path for ref, _ in transaction.sets))


class ReceptionCommandContractTests(unittest.TestCase):
    def test_almacenista_can_pass_reception_actor_boundary(self):
        request = SimpleNamespace(auth=SimpleNamespace(uid="warehouse-user", token={}))
        actor = {
            "userId": "warehouse-user",
            "role": "ALMACENISTA",
            "warehouseId": "wh_tehuacan_1",
        }
        with patch.object(receptions, "_actor", return_value=actor):
            self.assertEqual(
                receptions._check_actor(request, object(), "wh_tehuacan_1"), actor
            )

    def test_create_reception_line_limit_matches_transaction_write_boundary(self):
        _validate_reception_create_write_count(497)
        with self.assertRaises(https_fn.HttpsError) as raised:
            _validate_reception_create_write_count(498)
        self.assertEqual(raised.exception.code, "resource-exhausted")

    def test_edit_reception_rejects_after_capture_has_started(self):
        class Reference:
            def __init__(self, path):
                self.path = path

            def collection(self, collection_id):
                return Collection(f"{self.path}/{collection_id}")

            def document(self, document_id=None):
                return Reference(f"{self.path}/{document_id or 'generated'}")

        class Collection:
            def __init__(self, path):
                self.path = path

            def document(self, document_id=None):
                return Reference(f"{self.path}/{document_id or 'generated'}")

        class Snapshot:
            def __init__(self, data=None):
                self.exists = data is not None
                self._data = data

            def to_dict(self):
                return self._data

        class Transaction:
            def __init__(self):
                self.writes = []

            def get(self, reference):
                snapshot = Snapshot({
                    "warehouseId": "wh_tehuacan_1",
                    "status": "IN_PROGRESS",
                    "version": 2,
                    "plannedPallets": [{"status": "IN_CAPTURE", "activated": False}],
                } if reference.path.endswith("/receptions/reception-1") else None)
                return (item for item in [snapshot])

            def update(self, *args):
                self.writes.append(args)

            def set(self, *args):
                self.writes.append(args)

        class Database:
            def __init__(self, transaction):
                self._transaction = transaction

            def collection(self, collection_id):
                return Collection(collection_id)

            def transaction(self):
                return self._transaction

        transaction = Transaction()
        request = SimpleNamespace(data={
            "operationId": "edit-draft-1",
            "receptionId": "reception-1",
            "warehouseId": "wh_tehuacan_1",
            "folio": "REC-1",
            "lines": [{"productId": "product-1", "quantity": 2, "unit": "cajas"}],
            "plannedPallets": [{
                "palletNumber": 1, "lineIndex": 0, "productId": "product-1",
                "productName": "Producto", "quantity": 2, "unit": "cajas",
            }],
        })

        with (
            patch.object(receptions.firestore, "client", return_value=Database(transaction)),
            patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
            patch.object(receptions, "_check_actor", return_value={"userId": "operator-1"}),
        ):
            with self.assertRaises(https_fn.HttpsError):
                inspect.unwrap(receptions.edit_reception)(request)

        self.assertEqual(transaction.writes, [])

    def test_digest_is_stable_for_key_order(self):
        self.assertEqual(_digest({"b": 2, "a": 1}), _digest({"a": 1, "b": 2}))

    def test_legacy_warehouse_alias_is_canonicalized(self):
        self.assertEqual(_canonical_warehouse_id("alm_norte"), "wh_tehuacan_1")

    def test_operation_id_bounds_are_enforced(self):
        self.assertEqual(_validate_operation_id("receipt_01"), "receipt_01")
        self.assertEqual(_validate_operation_id("receipt_01:0"), "receipt_01:0")
        with self.assertRaises(https_fn.HttpsError):
            _validate_operation_id("x" * 129)
        with self.assertRaises(https_fn.HttpsError):
            _validate_operation_id("receipt/01")

    def test_replay_requires_same_kind_and_payload(self):
        class Snapshot:
            def to_dict(self):
                return {"kind": "create_reception", "payloadDigest": "digest", "result": {"receptionId": "r"}}

        self.assertEqual(_operation_result(Snapshot(), "create_reception", "digest"), {"receptionId": "r"})
        with self.assertRaises(https_fn.HttpsError):
            _operation_result(Snapshot(), "confirm", "digest")

    def test_transaction_snapshot_supports_single_snapshot_and_iterable_apis(self):
        class Snapshot:
            exists = True

        class Transaction:
            def __init__(self, result):
                self.result = result

            def get(self, _reference):
                return self.result

        snapshot = Snapshot()
        self.assertIs(_transaction_snapshot(Transaction(snapshot), "ref"), snapshot)
        self.assertIs(_transaction_snapshot(Transaction(iter([snapshot])), "ref"), snapshot)
        self.assertIsNone(_transaction_snapshot(Transaction(iter([])), "ref"))

    def test_planned_pallets_bind_assignments_to_stable_reception_qr_ids(self):
        lines = [
            {"productId": "prod-1", "quantity": 25, "unit": "cajas"},
            {"productId": "prod-2", "quantity": 6, "unit": "cajas"},
        ]
        requested = [
            {
                "palletNumber": 1,
                "lineIndex": 0,
                "productId": "prod-1",
                "productName": "Agua mineral",
                "quantity": 20,
                "unit": "cajas",
            },
            {
                "palletNumber": 2,
                "lineIndex": 0,
                "productId": "prod-1",
                "productName": "Agua mineral",
                "quantity": 5,
                "unit": "cajas",
            },
            {
                "palletNumber": 3,
                "lineIndex": 1,
                "productId": "prod-2",
                "productName": "Cereal",
                "quantity": 6,
                "unit": "cajas",
            },
        ]

        result = _normalize_planned_pallets("reception-op-20261024", "reception-1", lines, requested)

        self.assertEqual(
            [pallet["qrIdentifier"] for pallet in result],
            [
                "TQR-20261024-001",
                "TQR-20261024-002",
                "TQR-20261024-003",
            ],
        )
        self.assertEqual([pallet["productId"] for pallet in result], ["prod-1", "prod-1", "prod-2"])
        self.assertEqual([pallet["quantity"] for pallet in result], [20, 5, 6])
        self.assertEqual(result[0]["status"], "PLANNED")
        self.assertFalse(result[0]["activated"])
        self.assertEqual(result[0]["receptionId"], "reception-1")
        self.assertEqual(result[0]["palletId"], "pallet-20261024-001")

    def test_qr_uses_human_reference_and_total_pallet_metadata(self):
        result = _normalize_planned_pallets(
            "reception-op-20261024",
            "reception-1",
            [{"productId": "prod-1", "quantity": 25, "unit": "cajas"}],
            [{
                "palletNumber": 1,
                "lineIndex": 0,
                "productId": "prod-1",
                "productName": "Agua mineral",
                "quantity": 20,
                "unit": "cajas",
            }, {
                "palletNumber": 2,
                "lineIndex": 0,
                "productId": "prod-1",
                "productName": "Agua mineral",
                "quantity": 5,
                "unit": "cajas",
            }],
            "OC123/2026",
        )
        self.assertEqual([pallet["qrIdentifier"] for pallet in result], ["TQR-OC123-2026-001", "TQR-OC123-2026-002"])
        self.assertEqual([pallet["palletCount"] for pallet in result], [2, 2])

    def test_scan_accepts_only_planned_or_in_capture_qr_for_this_reception(self):
        planned = {"qrIdentifier": "TQR-reception-1-001", "status": "PLANNED", "activated": False}
        reception = {"status": "IN_PROGRESS", "plannedPallets": [planned]}
        self.assertIs(_validate_planned_scan(reception, planned["qrIdentifier"]), planned)
        with self.assertRaises(https_fn.HttpsError):
            _validate_planned_scan(reception, "TQR-reception-2-001")

    def test_scan_rejects_active_qr(self):
        with self.assertRaises(https_fn.HttpsError):
            _validate_planned_scan(
                {"status": "IN_PROGRESS", "plannedPallets": [{
                    "qrIdentifier": "TQR-reception-1-001", "status": "ACTIVE", "activated": True,
                }]},
                "TQR-reception-1-001",
            )

    def test_activation_requires_saved_lot_and_expiry_checkpoint(self):
        checkpoint = {"lot": "LT-1", "expiryDate": "2027-03-15"}
        self.assertEqual(_validate_capture_ready(checkpoint, "LT-1", "2027-03-15"), ("LT-1", "2027-03-15"))
        with self.assertRaises(https_fn.HttpsError):
            _validate_capture_ready(checkpoint, "LT-2", "2027-03-15")
        with self.assertRaises(https_fn.HttpsError):
            _validate_capture_ready({"lot": "LT-1"}, "LT-1", "2027-03-15")

    def test_first_capture_persists_defaults_without_overwriting_a_pallet_override(self):
        next_plan = _apply_reception_capture_defaults(
            [
                {"qrIdentifier": "TQR-1", "status": "PLANNED"},
                {"qrIdentifier": "TQR-2", "status": "PLANNED"},
                {
                    "qrIdentifier": "TQR-3",
                    "status": "PLANNED",
                    "lot": "LOT-OTHER",
                    "expiryDate": "2027-05-01",
                },
            ],
            "TQR-1",
            "LOT-DEFAULT",
            "2027-04-15",
        )

        self.assertEqual(next_plan[0]["status"], "IN_CAPTURE")
        self.assertEqual(next_plan[1]["lot"], "LOT-DEFAULT")
        self.assertEqual(next_plan[1]["expiryDate"], "2027-04-15")
        self.assertEqual(next_plan[2]["lot"], "LOT-OTHER")
        self.assertEqual(next_plan[2]["expiryDate"], "2027-05-01")

    def test_expiry_uses_iso_calendar_date(self):
        self.assertEqual(_iso_expiry("2027-03-15", required=True), "2027-03-15")
        for value in ("15/03/2027", "2027-02-30", "2027-03"):
            with self.subTest(value=value), self.assertRaises(https_fn.HttpsError):
                _iso_expiry(value, required=True)

    def test_lot_projection_identity_keeps_expiry_lots_distinct(self):
        projection_id = _lot_projection_id("wh_tehuacan_1", "product-1", "L-001", "2027-03-15")
        self.assertEqual(projection_id, _lot_projection_id("wh_tehuacan_1", "product-1", "L-001", "2027-03-15"))
        self.assertNotEqual(projection_id, _lot_projection_id("wh_tehuacan_1", "product-1", "L-001", "2027-04-15"))
        self.assertEqual(_expiry_month_key("2027-03-15"), "Mar-27")

    def test_planned_pallet_quantity_must_reconcile_to_reception_lines(self):
        with self.assertRaises(https_fn.HttpsError):
            _normalize_planned_pallets(
                "reception-op-20261024",
                "reception-1",
                [{"productId": "prod-1", "quantity": 20, "unit": "cajas"}],
                [{
                    "palletNumber": 1,
                    "lineIndex": 0,
                    "productId": "prod-1",
                    "productName": "Agua mineral",
                    "quantity": 19,
                    "unit": "cajas",
                }],
            )

    def test_planned_pallet_number_rejects_bool_and_float(self):
        base = {
            "lineIndex": 0,
            "productId": "prod-1",
            "productName": "Agua mineral",
            "quantity": 1,
            "unit": "cajas",
        }
        for invalid_number in (True, 1.0):
            with self.subTest(palletNumber=invalid_number):
                with self.assertRaises(https_fn.HttpsError):
                    _normalize_planned_pallets(
                        "reception-op-20261024",
                        "reception-1",
                        [{"productId": "prod-1", "quantity": 1, "unit": "cajas"}],
                        [{**base, "palletNumber": invalid_number}],
                    )

    def test_register_pallet_materializes_activation_timestamp_in_planned_array(self):
        class Reference:
            def __init__(self, path):
                self.path = path
                self.id = path.rsplit("/", 1)[-1]

            def collection(self, collection_id):
                return Collection(f"{self.path}/{collection_id}")

        class Collection:
            def __init__(self, path):
                self.path = path

            def document(self, document_id=None):
                return Reference(f"{self.path}/{document_id or 'generated'}")

        class Snapshot:
            def __init__(self, data=None):
                self.exists = data is not None
                self._data = data

            def to_dict(self):
                return self._data

        class Transaction:
            def __init__(self, documents):
                self.documents = documents
                self.updates = []
                self.sets = []

            def get(self, reference):
                data = self.documents.get(reference.path)
                snapshots = [] if data is None else [Snapshot(data)]
                return (item for item in snapshots)

            def set(self, reference, data):
                self.sets.append((reference, data))

            def update(self, reference, data):
                self.updates.append((reference, data))

        class Database:
            def __init__(self, transaction):
                self._transaction = transaction

            def collection(self, collection_id):
                return Collection(collection_id)

            def transaction(self):
                return self._transaction

        reception_id = "reception-1"
        qr_identifier = "TQR-reception-1-001"
        root = f"organizations/{receptions.ORG_ID}"
        transaction = Transaction({
            f"{root}/receptions/{reception_id}": {
                "organizationId": receptions.ORG_ID,
                "warehouseId": "wh_tehuacan_1",
                "status": "IN_PROGRESS",
                "version": 4,
                "plannedPallets": [{
                    "palletId": "pallet-reception-1-001",
                    "receptionId": reception_id,
                    "palletNumber": 1,
                    "productId": "product-1",
                    "productName": "Agua mineral",
                    "quantity": 24,
                    "unit": "cajas",
                    "qrIdentifier": qr_identifier,
                    "status": "IN_CAPTURE",
                    "activated": False,
                    "lot": "L-001",
                    "expiryDate": "2027-03-15",
                }],
            },
        })
        request = SimpleNamespace(data={
            "operationId": "register-pallet-1",
            "receptionId": reception_id,
            "warehouseId": "wh_tehuacan_1",
            "productId": "product-1",
            "qrIdentifier": qr_identifier,
            "quantity": 20,
            "unit": "cajas",
            "lot": "L-001",
            "expiryDate": "2027-03-15",
        })

        with (
            patch.object(receptions.firestore, "client", return_value=Database(transaction)),
            patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
            patch.object(receptions, "_check_actor", return_value={"userId": "operator-1"}),
        ):
            inspect.unwrap(receptions.register_reception_pallet)(request)

        self.assertEqual(len(transaction.updates), 1)
        planned_pallet = transaction.updates[0][1]["plannedPallets"][0]
        self.assertIsInstance(planned_pallet["activatedAt"], datetime)
        self.assertEqual(planned_pallet["activatedAt"].tzinfo, timezone.utc)
        self.assertIsNot(planned_pallet["activatedAt"], firestore.SERVER_TIMESTAMP)
        self.assertIs(transaction.updates[0][1]["updatedAt"], firestore.SERVER_TIMESTAMP)
        lot_writes = [write for write in transaction.sets if "/lotes_caducidades/" in write[0].path]
        self.assertEqual(len(lot_writes), 1)
        _, lot_projection = lot_writes[0]
        self.assertEqual(lot_projection["productName"], "Agua mineral")
        self.assertEqual(lot_projection["lot"], "L-001")
        self.assertEqual(lot_projection["expiryDate"], datetime(2027, 3, 15, tzinfo=timezone.utc))
        self.assertEqual(lot_projection["monthKey"], "Mar-27")
        self.assertEqual(lot_projection["cajas"], 20)
        pallet_writes = [write for write in transaction.sets if "/pallets/" in write[0].path]
        self.assertEqual(pallet_writes[0][1]["quantity"], 20)
        self.assertEqual(transaction.updates[0][1]["plannedPallets"][0]["quantity"], 24)
        self.assertEqual(transaction.updates[0][1]["plannedPallets"][0]["receivedQuantity"], 20)

        second_qr_identifier = "TQR-reception-1-002"
        lot_projection_id = _lot_projection_id("wh_tehuacan_1", "product-1", "L-001", "2027-03-15")
        second_transaction = Transaction({
            f"{root}/receptions/{reception_id}": {
                "organizationId": receptions.ORG_ID,
                "warehouseId": "wh_tehuacan_1",
                "status": "IN_PROGRESS",
                "version": 5,
                "plannedPallets": [{
                    "palletId": "pallet-reception-1-002",
                    "receptionId": reception_id,
                    "palletNumber": 2,
                    "productId": "product-1",
                    "productName": "Agua mineral",
                    "quantity": 5,
                    "unit": "cajas",
                    "qrIdentifier": second_qr_identifier,
                    "status": "IN_CAPTURE",
                    "activated": False,
                    "lot": "L-001",
                    "expiryDate": "2027-03-15",
                }],
            },
            f"{root}/lotes_caducidades/{lot_projection_id}": {"cajas": 24},
        })
        second_request = SimpleNamespace(data={
            "operationId": "register-pallet-2",
            "receptionId": reception_id,
            "warehouseId": "wh_tehuacan_1",
            "productId": "product-1",
            "qrIdentifier": second_qr_identifier,
            "quantity": 5,
            "unit": "cajas",
            "lot": "L-001",
            "expiryDate": "2027-03-15",
        })
        with (
            patch.object(receptions.firestore, "client", return_value=Database(second_transaction)),
            patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
            patch.object(receptions, "_check_actor", return_value={"userId": "operator-1"}),
        ):
            inspect.unwrap(receptions.register_reception_pallet)(second_request)
        lot_updates = [write for write in second_transaction.updates if write[0].path.endswith(lot_projection_id)]
        self.assertEqual(lot_updates[0][1]["cajas"], 29)

    def test_register_pallet_replay_requires_existing_lot_projection_without_recounting(self):
        class Reference:
            def __init__(self, path):
                self.path = path
                self.id = path.rsplit("/", 1)[-1]

            def collection(self, collection_id):
                return Collection(f"{self.path}/{collection_id}")

        class Collection:
            def __init__(self, path):
                self.path = path

            def document(self, document_id=None):
                return Reference(f"{self.path}/{document_id or 'generated'}")

        class Snapshot:
            def __init__(self, data=None):
                self.exists = data is not None
                self._data = data

            def to_dict(self):
                return self._data

        class Transaction:
            def __init__(self, documents):
                self.documents = documents
                self.sets = []
                self.updates = []

            def get(self, reference):
                data = self.documents.get(reference.path)
                snapshots = [] if data is None else [Snapshot(data)]
                return (item for item in snapshots)

            def set(self, reference, data):
                self.sets.append((reference, data))

            def update(self, reference, data):
                self.updates.append((reference, data))

        class Database:
            def __init__(self, transaction):
                self._transaction = transaction

            def collection(self, collection_id):
                return Collection(collection_id)

            def transaction(self):
                return self._transaction

        reception_id = "reception-1"
        qr_identifier = "TQR-reception-1-001"
        warehouse_id = "wh_tehuacan_1"
        root = f"organizations/{receptions.ORG_ID}"
        lot_projection_id = _lot_projection_id(warehouse_id, "product-1", "L-001", "2027-03-15")
        transaction = Transaction({
            f"{root}/receptions/{reception_id}": {
                "organizationId": receptions.ORG_ID,
                "warehouseId": warehouse_id,
                "status": "IN_PROGRESS",
                "plannedPallets": [{
                    "palletId": "pallet-reception-1-001",
                    "receptionId": reception_id,
                    "palletNumber": 1,
                    "productId": "product-1",
                    "productName": "Agua mineral",
                    "quantity": 24,
                    "unit": "cajas",
                    "qrIdentifier": qr_identifier,
                    "status": "ACTIVE",
                    "activated": True,
                    "lot": "L-001",
                    "expiryDate": "2027-03-15",
                }],
            },
            f"{root}/receptions/{reception_id}/pallets/pallet-reception-1-001": {"id": "pallet-reception-1-001"},
            f"{root}/inventory_movements/movement-{reception_id}-001": {"id": "movement"},
            f"{root}/lotes_caducidades/{lot_projection_id}": {"cajas": 24},
        })
        request = SimpleNamespace(data={
            "operationId": "register-pallet-retry-1",
            "receptionId": reception_id,
            "warehouseId": warehouse_id,
            "productId": "product-1",
            "qrIdentifier": qr_identifier,
            "quantity": 24,
            "unit": "cajas",
            "lot": "L-001",
            "expiryDate": "2027-03-15",
        })

        with (
            patch.object(receptions.firestore, "client", return_value=Database(transaction)),
            patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
            patch.object(receptions, "_check_actor", return_value={"userId": "operator-1"}),
        ):
            result = inspect.unwrap(receptions.register_reception_pallet)(request)

        self.assertTrue(result["idempotent"])
        self.assertEqual(result["lotProjectionId"], lot_projection_id)
        self.assertEqual(transaction.updates, [])
        self.assertEqual(len(transaction.sets), 1)  # only the new operation receipt

    def test_register_pallet_movement_write_includes_created_and_updated_timestamps(self):
        class Reference:
            def __init__(self, path):
                self.path = path
                self.id = path.rsplit("/", 1)[-1]

            def collection(self, collection_id):
                return Collection(f"{self.path}/{collection_id}")

            def document(self, document_id=None):
                return Reference(f"{self.path}/{document_id or 'generated'}")

        class Collection:
            def __init__(self, path):
                self.path = path

            def document(self, document_id=None):
                return Reference(f"{self.path}/{document_id or 'generated'}")

        class Snapshot:
            def __init__(self, data=None):
                self.exists = data is not None
                self._data = data

            def to_dict(self):
                return self._data

        class Transaction:
            def __init__(self, documents):
                self.documents = documents
                self.sets = []
                self.updates = []

            def get(self, reference):
                data = self.documents.get(reference.path)
                snapshots = [] if data is None else [Snapshot(data)]
                return (item for item in snapshots)

            def set(self, reference, data):
                self.sets.append((reference, data))

            def update(self, reference, data):
                self.updates.append((reference, data))

        class Database:
            def __init__(self, transaction):
                self._transaction = transaction

            def collection(self, collection_id):
                return Collection(collection_id)

            def transaction(self):
                return self._transaction

        reception_id = "reception-1"
        qr_identifier = "TQR-reception-1-001"
        root = f"organizations/{receptions.ORG_ID}"
        transaction = Transaction({
            f"{root}/receptions/{reception_id}": {
                "organizationId": receptions.ORG_ID,
                "warehouseId": "wh_tehuacan_1",
                "status": "IN_PROGRESS",
                "version": 4,
                "plannedPallets": [{
                    "palletId": "pallet-reception-1-001",
                    "receptionId": reception_id,
                    "palletNumber": 1,
                    "productId": "product-1",
                    "productName": "Agua mineral",
                    "quantity": 24,
                    "unit": "cajas",
                    "qrIdentifier": qr_identifier,
                    "status": "IN_CAPTURE",
                    "activated": False,
                    "lot": "L-001",
                    "expiryDate": "2027-03-15",
                }],
            },
        })
        request = SimpleNamespace(data={
            "operationId": "register-pallet-timestamps-1",
            "receptionId": reception_id,
            "warehouseId": "wh_tehuacan_1",
            "productId": "product-1",
            "qrIdentifier": qr_identifier,
            "quantity": 24,
            "unit": "cajas",
            "lot": "L-001",
            "expiryDate": "2027-03-15",
        })

        with (
            patch.object(receptions.firestore, "client", return_value=Database(transaction)),
            patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
            patch.object(receptions, "_check_actor", return_value={"userId": "operator-1"}),
        ):
            inspect.unwrap(receptions.register_reception_pallet)(request)

        movement_writes = [write for write in transaction.sets if "/inventory_movements/" in write[0].path]
        self.assertEqual(len(movement_writes), 1)
        _, movement = movement_writes[0]
        self.assertIn("createdAt", movement)
        self.assertIn("updatedAt", movement)
        self.assertIn("occurredAt", movement)
        self.assertIs(movement["createdAt"], firestore.SERVER_TIMESTAMP)
        self.assertIs(movement["updatedAt"], firestore.SERVER_TIMESTAMP)
        self.assertIs(movement["occurredAt"], firestore.SERVER_TIMESTAMP)


class ReceptionLinesQueryRegressionTests(unittest.TestCase):
    def test_delete_draft_reads_lines_as_query_and_deletes_draft_lines(self):
        reception_id = "reception-1"
        operation_id = "delete-reception-1"
        root_path = f"organizations/{receptions.ORG_ID}"
        reception_path = f"{root_path}/receptions/{reception_id}"
        lines_path = f"{reception_path}/lines"

        class Snapshot:
            def __init__(self, data=None, reference=None):
                self.exists = data is not None
                self._data = data
                self.reference = reference

            def to_dict(self):
                return self._data

        class Reference:
            def __init__(self, path):
                self.path = path
                self.id = path.rsplit("/", 1)[-1]

            def collection(self, collection_id):
                return Collection(f"{self.path}/{collection_id}")

            def document(self, document_id=None):
                return Reference(f"{self.path}/{document_id or 'generated'}")

            def get(self):
                return reception_snapshot

        class DependencyQuery:
            def __init__(self, path):
                self.path = path

            def limit(self, _count):
                return self

        class Collection:
            def __init__(self, path):
                self.path = path

            def document(self, document_id=None):
                return Reference(f"{self.path}/{document_id or 'generated'}")

            def where(self, _field_path, _op_string, _value):
                return DependencyQuery(self.path)

            def limit(self, _count):
                return DependencyQuery(self.path)

        line_reference = Reference(f"{lines_path}/line-1")
        reception_snapshot = Snapshot({
            "organizationId": receptions.ORG_ID,
            "warehouseId": "wh_tehuacan_1",
            "status": "DRAFT",
            "version": 1,
        })
        line_snapshot = Snapshot({"id": "line-1"}, line_reference)

        class Transaction:
            def __init__(self):
                self.reads = []
                self.deletes = []
                self.sets = []

            def get(self, reference):
                self.reads.append(reference)
                if isinstance(reference, DependencyQuery):
                    return (item for item in [])
                if isinstance(reference, firestore.Query):
                    parent_path = getattr(reference._parent, "path", None)
                    snapshots = [line_snapshot] if parent_path == lines_path else []
                    return (item for item in snapshots)
                if getattr(reference, "path", None) == reception_path:
                    return (item for item in [reception_snapshot])
                if getattr(reference, "path", None) == lines_path:
                    return (item for item in [])
                return (item for item in [])

            def delete(self, reference):
                self.deletes.append(reference)

            def set(self, reference, data):
                self.sets.append((reference, data))

            def update(self, reference, data):
                self.sets.append((reference, data))

        class Database:
            def __init__(self, transaction):
                self._transaction = transaction

            def collection(self, collection_id):
                return Collection(collection_id)

            def transaction(self):
                return self._transaction

        transaction = Transaction()
        request = SimpleNamespace(
            auth=SimpleNamespace(uid="admin-1", token={}),
            data={
                "receptionId": reception_id,
                "operationId": operation_id,
                "action": "DELETE_DRAFT",
            },
        )

        with (
            patch.object(receptions.firestore, "client", return_value=Database(transaction)),
            patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
            patch.object(receptions, "_admin_reception_actor", return_value={"userId": "admin-1"}),
            patch.object(receptions, "_storage_evidence_exists", return_value=False),
        ):
            result = inspect.unwrap(receptions.mutate_reception)(request)

        line_queries = [
            read for read in transaction.reads
            if isinstance(read, firestore.Query)
            and getattr(read._parent, "path", None) == lines_path
        ]
        self.assertEqual(len(line_queries), 1, "Expected draft lines to be read with a Query")
        read_arg = line_queries[0]
        self.assertIsInstance(read_arg, firestore.Query)
        self.assertNotIsInstance(read_arg, firestore.CollectionReference)

        deleted_paths = [reference.path for reference in transaction.deletes]
        self.assertIn(line_reference.path, deleted_paths)
        self.assertIn(reception_path, deleted_paths)
        self.assertEqual(result["action"], "DELETE_DRAFT")
        self.assertFalse(result["idempotent"])

    def test_edit_reception_reads_existing_lines_as_query(self):
        reception_id = "reception-1"
        operation_id = "edit-reception-1"
        root_path = f"organizations/{receptions.ORG_ID}"
        reception_path = f"{root_path}/receptions/{reception_id}"
        lines_path = f"{reception_path}/lines"

        class Snapshot:
            def __init__(self, data=None, reference=None):
                self.exists = data is not None
                self._data = data
                self.reference = reference

            def to_dict(self):
                return self._data

        class Reference:
            def __init__(self, path):
                self.path = path
                self.id = path.rsplit("/", 1)[-1]

            def collection(self, collection_id):
                return Collection(f"{self.path}/{collection_id}")

            def document(self, document_id=None):
                return Reference(f"{self.path}/{document_id or 'generated'}")

        class Collection:
            def __init__(self, path):
                self.path = path

            def document(self, document_id=None):
                return Reference(f"{self.path}/{document_id or 'generated'}")

        old_line_reference = Reference(f"{lines_path}/line-old-1")
        reception_snapshot = Snapshot({
            "organizationId": receptions.ORG_ID,
            "warehouseId": "wh_tehuacan_1",
            "status": "DRAFT",
            "version": 1,
            "plannedPallets": [],
        })
        old_line_snapshot = Snapshot({"id": "line-old-1"}, old_line_reference)

        class Transaction:
            def __init__(self):
                self.reads = []
                self.deletes = []
                self.updates = []
                self.sets = []

            def get(self, reference):
                self.reads.append(reference)
                if isinstance(reference, firestore.Query):
                    parent_path = getattr(reference._parent, "path", None)
                    snapshots = [old_line_snapshot] if parent_path == lines_path else []
                    return (item for item in snapshots)
                if getattr(reference, "path", None) == reception_path:
                    return (item for item in [reception_snapshot])
                if getattr(reference, "path", None) == lines_path:
                    return (item for item in [])
                return (item for item in [])

            def delete(self, reference):
                self.deletes.append(reference)

            def update(self, reference, data):
                self.updates.append((reference, data))

            def set(self, reference, data):
                self.sets.append((reference, data))

        class Database:
            def __init__(self, transaction):
                self._transaction = transaction

            def collection(self, collection_id):
                return Collection(collection_id)

            def transaction(self):
                return self._transaction

        transaction = Transaction()
        request = SimpleNamespace(
            auth=SimpleNamespace(uid="operator-1", token={}),
            data={
                "operationId": operation_id,
                "receptionId": reception_id,
                "warehouseId": "wh_tehuacan_1",
                "expectedVersion": 1,
                "folio": "REC-1",
                "supplierId": "supplier-1",
                "supplierPurchaseOrderId": "PO-1",
                "supplierPurchaseOrderNumber": "1",
                "supplierCode": "SUP",
                "supplierName": "Supplier",
                "logisticsProvider": "Provider",
                "lines": [{"productId": "product-1", "quantity": 2, "unit": "cajas"}],
                "plannedPallets": [{
                    "palletNumber": 1,
                    "lineIndex": 0,
                    "productId": "product-1",
                    "productName": "Product",
                    "quantity": 2,
                    "unit": "cajas",
                }],
            },
        )

        with (
            patch.object(receptions.firestore, "client", return_value=Database(transaction)),
            patch.object(receptions.firestore, "transactional", side_effect=lambda callback: callback),
            patch.object(receptions, "_check_actor", return_value={"userId": "operator-1"}),
        ):
            result = inspect.unwrap(receptions.edit_reception)(request)

        line_queries = [
            read for read in transaction.reads
            if isinstance(read, firestore.Query)
            and getattr(read._parent, "path", None) == lines_path
        ]
        self.assertEqual(len(line_queries), 1, "Expected existing lines to be read with a Query")
        read_arg = line_queries[0]
        self.assertIsInstance(read_arg, firestore.Query)
        self.assertNotIsInstance(read_arg, firestore.CollectionReference)

        deleted_paths = [reference.path for reference in transaction.deletes]
        self.assertIn(old_line_reference.path, deleted_paths)
        self.assertEqual(result["receptionId"], reception_id)
        self.assertEqual(result["status"], "IN_PROGRESS")
        self.assertEqual(transaction.updates[0][1]["status"], "IN_PROGRESS")
        self.assertFalse(result["idempotent"])


if __name__ == "__main__":
    unittest.main()
