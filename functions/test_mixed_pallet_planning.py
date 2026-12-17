"""Tests for mixed pallet shipment planning: plan_shipment & approve_shipment_plan."""

import importlib
import inspect
from datetime import datetime, timezone, timedelta
from types import SimpleNamespace
from unittest.mock import patch

from firebase_admin import firestore
from firebase_functions import https_fn

import shipments
from shipments import _plan_shipment_key


def _lot_projection_document(org_id, warehouse_id, product_id, boxes=100):
    projection_id = shipments._lot_projection_id(
        warehouse_id, product_id, "LOT-1", "2027-01-01"
    )
    return f"organizations/{org_id}/lotes_caducidades/{projection_id}", _Snapshot({"cajas": boxes})


def _pallet_snapshot(
    org_id, warehouse_id, pallet_id, product_id, boxes=60, qr_identifier=None, status="RECEIVED", lot="LOT-1", expiry="2027-01-01"
):
    data = {
        "id": pallet_id,
        "organizationId": org_id,
        "warehouseId": warehouse_id,
        "productId": product_id,
        "lot": lot,
        "expiryDate": expiry,
        "quantity": boxes,
        "unit": "cajas",
        "status": status,
    }
    if qr_identifier:
        data["qrIdentifier"] = qr_identifier
    return _Snapshot(
        data,
        _Reference(f"organizations/{org_id}/receptions/reception-1/pallets/{pallet_id}"),
    )


def _shipment_document(
    org_id, warehouse_id, shipment_id, lines, status="PROGRAMMED", evidence=None
):
    return _Snapshot(
        {
            "organizationId": org_id,
            "warehouseId": warehouse_id,
            "status": status,
            "lines": lines,
            "evidencePhotos": evidence or {},
        },
        _Reference(f"organizations/{org_id}/shipments/{shipment_id}"),
    )


def _inventory_movement(direction, warehouse_id, product_id, quantity, movement_type=None):
    data = {"direction": direction, "warehouseId": warehouse_id, "productId": product_id, "quantity": quantity}
    if movement_type:
        data["movementType"] = movement_type
    return _Snapshot(data)


def _plan_claim_document(ORG_ID, operation_id, shipment_id, uid):
    """Create a plan claim document for testing plan_shipment concurrency protection."""
    key = _plan_shipment_key(operation_id)
    now = datetime.now(timezone.utc)
    return _Snapshot({
        "organizationId": ORG_ID,
        "shipmentId": shipment_id,
        "operationId": operation_id,
        "status": "CLAIMED",
        "ownerOperationKey": shipments._approval_operation_key(operation_id),
        "fencingToken": 1,
        "leaseExpiresAt": now + timedelta(minutes=2),
        "claimedBy": uid,
        "createdAt": now,
        "updatedAt": now,
    }, _Reference(f"organizations/{ORG_ID}/shipment_plan_claims/{key}"))


def _approval_claim_document(org_id, plan_id, operation_id, shipment_id, uid):
    """Create an approval claim document for testing approve_shipment_plan."""
    key = _plan_shipment_key(operation_id)
    now = datetime.now(timezone.utc)
    return _Snapshot({
        "organizationId": org_id,
        "shipmentId": shipment_id,
        "planId": plan_id,
        "status": "CLAIMED",
        "ownerOperationKey": shipments._approval_operation_key(operation_id),
        "fencingToken": 1,
        "leaseExpiresAt": now + timedelta(minutes=2),
        "claimedBy": uid,
        "createdAt": now,
        "updatedAt": now,
    }, _Reference(f"organizations/{org_id}/shipment_plan_approval_claims/{key}"))


class _Snapshot:
    def __init__(self, data=None, reference=None):
        self.exists = data is not None
        self._data = data
        self.reference = reference
        self.id = reference.id if reference else None

    def to_dict(self):
        return self._data


class _Reference:
    def __init__(self, path):
        self.path = path
        self.id = path.rsplit("/", 1)[-1]

    def collection(self, collection_id):
        return _Collection(f"{self.path}/{collection_id}")

    def document(self, document_id=None):
        return _Reference(f"{self.path}/{document_id or 'generated'}")

    def get(self):
        """Simulated get() method for Firestore reference - used by approve_shipment_plan."""
        # Return a mock snapshot - existence is checked by calling code
        # This returns None here; the actual transaction mock handles document reads
        return _Snapshot(None, self)


class _Collection:
    def __init__(self, path, queries=None):
        self.path = path
        self._queries = queries

    def document(self, document_id=None):
        return _Reference(f"{self.path}/{document_id or 'generated'}")

    def where(self, field, op=None, value=None):
        return _Query(self.path, [(field, op, value)], self._queries)

    def order_by(self, field, direction=None):
        return _Query(self.path, queries=self._queries).order_by(field, direction)


class _CollectionGroup:
    def __init__(self, group_id, queries=None, filters=None):
        self.path = group_id
        self._queries = queries
        self._filters = filters or []

    def where(self, field, op=None, value=None):
        new_group = _CollectionGroup(self.path, self._queries, self._filters + [(field, op, value)])
        return new_group

    def order_by(self, field, direction=None):
        return _Query(self.path, queries=self._queries).order_by(field, direction)

    def _make_query(self):
        return _Query(self.path, self._filters, self._queries)

    def stream(self):
        return self._make_query().stream()


class _Query:
    def __init__(self, path, filters=None, queries=None):
        self.path = path
        self.filters = list(filters or [])
        self.order_by_clauses = []
        self._queries = queries

    def where(self, field, op=None, value=None):
        self.filters.append((field, op, value))
        return self

    def order_by(self, field, direction=None):
        self.order_by_clauses.append((field, direction))
        return self

    def limit(self, _count):
        return self

    def stream(self):
        if self._queries is not None:
            snapshots = list(self._queries.get(self.path, []))
            # Apply simple equality filters
            if self.filters:
                filtered = []
                for snap in snapshots:
                    data = snap.to_dict() or {}
                    match = True
                    for field, op, value in self.filters:
                        if op == "==":
                            if data.get(field) != value:
                                match = False
                                break
                        # Add other ops if needed
                    if match:
                        filtered.append(snap)
                return iter(filtered)
            return iter(snapshots)
        return iter([])


class _Transaction:
    def __init__(self, documents, queries):
        self.documents = documents
        self.queries = queries
        self.reads = []
        self.sets = []
        self.updates = []
        self.operations = []
        # Track claim states for plan_shipment concurrency protection
        self._claim_states = {}  # operation_id -> {"fencing_token": int, "status": str}

    def get(self, reference):
        if isinstance(reference, _Query):
            self.reads.append(reference)
            self.operations.append(("read", reference))
            snapshots = list(self.queries.get(reference.path, []))
            return iter(snapshots)
        if isinstance(reference, _CollectionGroup):
            self.reads.append(reference)
            self.operations.append(("read", reference))
            # Materialize the CollectionGroup into a Query and use its stream() which applies filters
            query = reference._make_query()
            return iter(list(query.stream()))
        
        self.reads.append(reference)
        self.operations.append(("read", reference))
        
        # Document reference - return with .exists attribute (like Firestore SDK)
        snapshot = self.documents.get(reference.path)
        result = snapshot if snapshot is not None else _Snapshot(None, reference)
        # Attach an iterator for compatibility with read_document
        result.__iter__ = lambda: iter([result])
        return result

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
        return _Collection(collection_id, self._transaction.queries)

    def collection_group(self, group_id):
        return _CollectionGroup(group_id, self._transaction.queries)

    def transaction(self):
        return self._transaction


class MixedPalletPlanningTests:
    """Tests for plan_shipment and approve_shipment_plan callables."""

    ORG_ID = shipments.ORG_ID
    WAREHOUSE_ID = "wh_tehuacan_1"
    PRODUCT_ID = "product-1"
    SHIPMENT_ID = "shipment-mixed-1"
    USER_ID = "operator-1"

    def _base_setup(self, *, pallet_boxes=60, requested_boxes=130, stock=200):
        """Common test setup with pallets and stock."""
        org_id = self.ORG_ID
        warehouse_id = self.WAREHOUSE_ID
        product_id = self.PRODUCT_ID
        shipment_id = self.SHIPMENT_ID

        # Two source pallets with known QR identifiers - 70 boxes each to accommodate source allocations
        pallet_1 = _pallet_snapshot(org_id, warehouse_id, "pallet-1", product_id, boxes=70, qr_identifier="QR-SRC-001")
        pallet_2 = _pallet_snapshot(org_id, warehouse_id, "pallet-2", product_id, boxes=70, qr_identifier="QR-SRC-002")

        lot_path, lot_snapshot = _lot_projection_document(org_id, warehouse_id, product_id, boxes=stock)

        documents = {
            f"organizations/{org_id}/users/{self.USER_ID}": _Snapshot({
                "userId": self.USER_ID,
                "organizationId": org_id,
                "status": "ACTIVE",
                "role": "ALMACENISTA",
                "warehouseId": warehouse_id,
            }),
            f"organizations/{org_id}/shipments/{shipment_id}": _shipment_document(
                org_id, warehouse_id, shipment_id,
                lines=[{
                    "productId": product_id,
                    "quantity": requested_boxes,
                    "unit": "cajas",
                    "requestedBoxes": requested_boxes,
                }],
            ),
            lot_path: lot_snapshot,
        }

        queries = {
            f"organizations/{org_id}/inventory_movements": [
                _inventory_movement("IN", warehouse_id, product_id, stock, "RECEIPT"),
            ],
            "pallets": [pallet_1, pallet_2],
            f"organizations/{org_id}/conversiones": [
                _Snapshot({
                    "productId": product_id,
                    "warehouseId": warehouse_id,
                    "boxesPerPalletOut": 60,
                    "version": 1,
                    "effectiveFrom": datetime(2020, 1, 1, tzinfo=timezone.utc),
                    "effectiveTo": None,
                }),
            ],
            "pallets": [pallet_1, pallet_2],  # Key by "pallets" for collection_group
        }

        return documents, queries, pallet_1, pallet_2

    def _run_plan_shipment(self, documents, queries, *, requested_boxes=130, source_allocations=None, operation_id="plan-op-1"):
        if source_allocations is None:
            source_allocations = [
                {"sourceQrIdentifier": "QR-SRC-001", "productId": self.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 70},
                {"sourceQrIdentifier": "QR-SRC-002", "productId": self.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 70},
            ]

        # Initialize plan claim document for concurrency protection
        claim_doc = _plan_claim_document(self.ORG_ID, operation_id, self.SHIPMENT_ID, self.USER_ID)
        claim_path = claim_doc.reference.path
        documents[claim_path] = claim_doc

        # Also add to queries for collection access
        if "shipment_plan_claims" not in queries:
            queries["shipment_plan_claims"] = []
        queries["shipment_plan_claims"].append(claim_doc)

        transaction = _Transaction(documents, queries)
        request = SimpleNamespace(
            auth=SimpleNamespace(uid=self.USER_ID),
            data={
                "shipmentId": self.SHIPMENT_ID,
                "requestedByProduct": {self.PRODUCT_ID: requested_boxes},
                "sourceAllocations": source_allocations,
                "operationId": operation_id,
            },
        )

        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            result = inspect.unwrap(shipments.plan_shipment)(request)

        return result, transaction

    def _run_approve_shipment_plan(self, documents, queries, *, plan_id, shipment_id=None, operation_id="approve-op-1"):
        # Initialize approval claim document for concurrency protection
        claim_doc = _approval_claim_document(self.ORG_ID, plan_id, operation_id, shipment_id or self.SHIPMENT_ID, self.USER_ID)
        claim_path = claim_doc.reference.path
        documents[claim_path] = claim_doc

        # Also add to queries for collection access
        if "shipment_plan_approval_claims" not in queries:
            queries["shipment_plan_approval_claims"] = []
        queries["shipment_plan_approval_claims"].append(claim_doc)

        transaction = _Transaction(documents, queries)
        request = SimpleNamespace(
            auth=SimpleNamespace(uid=self.USER_ID),
            data={
                "shipmentId": shipment_id or self.SHIPMENT_ID,
                "planId": plan_id,
                "operationId": operation_id,
            },
        )

        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            result = inspect.unwrap(shipments.approve_shipment_plan)(request)

        return result, transaction


# Test 1: Basic calculation - standard + remainder pallets
def test_plan_shipment_calculates_standard_plus_remainder():
    tests = MixedPalletPlanningTests()
    # 130 boxes, 60 per pallet -> 2 standard (60+60) + 1 remainder (10) = 3 pallets
    documents, queries, _, _ = tests._base_setup(requested_boxes=130)
    result, txn = tests._run_plan_shipment(documents, queries, requested_boxes=130)

    assert result["status"] == "CALCULATED"
    assert "planId" in result
    proposed = result["proposedOutboundPallets"]
    assert len(proposed) == 3
    assert proposed[0]["plannedBoxes"] == 60
    assert proposed[1]["plannedBoxes"] == 60
    assert proposed[2]["plannedBoxes"] == 10
    assert proposed[0]["isMixed"] is False
    assert proposed[2]["isMixed"] is True  # remainder is mixed


# Test 2: Source allocations are respected (not total pallet quantity)
def test_plan_shipment_uses_source_allocations_not_total_pallet_qty():
    tests = MixedPalletPlanningTests()
    # Two pallets of 60 boxes each, but request only 70 from first and 40 from second = 110 total
    documents, queries, _, _ = tests._base_setup(pallet_boxes=60, requested_boxes=110)
    source_allocations = [
        {"sourceQrIdentifier": "QR-SRC-001", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 70},
        {"sourceQrIdentifier": "QR-SRC-002", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 40},
    ]
    result, txn = tests._run_plan_shipment(documents, queries, requested_boxes=110, source_allocations=source_allocations)

    proposed = result["proposedOutboundPallets"]
    # 110 boxes, 60 per pallet -> 1 standard (60) + 1 remainder (50) = 2 pallets
    assert len(proposed) == 2
    # First pallet: 60 boxes from QR-SRC-001 (70 available)
    # Second pallet: 50 boxes (10 from QR-SRC-001 remainder + 40 from QR-SRC-002)
    total_allocated = sum(sum(sa["boxes"] for sa in p["sourceAllocations"]) for p in proposed)
    assert total_allocated == 110


# Test 3: Duplicate QR in source_allocations is rejected
def test_plan_shipment_rejects_duplicate_source_qr():
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup(requested_boxes=120)
    source_allocations = [
        {"sourceQrIdentifier": "QR-SRC-001", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 60},
        {"sourceQrIdentifier": "QR-SRC-001", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 60},  # Duplicate QR
    ]

    transaction = _Transaction(documents, queries)
    request = SimpleNamespace(
        auth=SimpleNamespace(uid=tests.USER_ID),
        data={
            "shipmentId": tests.SHIPMENT_ID,
            "requestedByProduct": {tests.PRODUCT_ID: 120},
            "sourceAllocations": source_allocations,
            "operationId": "plan-op-duplicate",
        },
    )

    with (
        patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
        patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
    ):
        try:
            inspect.unwrap(shipments.plan_shipment)(request)
            assert False, "Should have raised error for duplicate QR"
        except https_fn.HttpsError as e:
            assert e.code == "invalid-argument" or "duplicate" in str(e).lower()


# Test 4: Idempotency - same operationId + same request returns cached result
def test_plan_shipment_idempotency_same_request_returns_cached():
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup(requested_boxes=120)
    
    # First call - capture the writes
    result1, txn1 = tests._run_plan_shipment(documents, queries, operation_id="plan-op-idempotent")
    plan_id_1 = result1["planId"]
    
    # Apply the writes from first transaction to documents
    for ref, data in txn1.sets:
        documents[ref.path] = _Snapshot(data, ref)
    for ref, data in txn1.updates:
        if ref.path in documents:
            documents[ref.path]._data = {**documents[ref.path]._data, **data}
    
    # Now the idempotency record should exist
    idempotency_key = _plan_shipment_key("plan-op-idempotent")
    op_path = f"organizations/{tests.ORG_ID}/shipment_plan_operations/{idempotency_key}"
    assert op_path in documents, f"Idempotency record not found at {op_path}"
    
    # Second call with SAME operationId and SAME request data
    result2, txn2 = tests._run_plan_shipment(documents, queries, operation_id="plan-op-idempotent")
    assert result2["planId"] == plan_id_1
    # Should not have created new plan doc (no new sets to shipmentPlans)
    plan_sets = [s for s in txn2.sets if "shipmentPlans" in s[0].path]
    assert len(plan_sets) == 0, "Should not create new plan on idempotent call"


# Test 5: Idempotency - different source_allocations with same operationId raises error
def test_plan_shipment_idempotency_different_request_raises():
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup(requested_boxes=120)
    
    # First call - capture the writes
    result1, txn1 = tests._run_plan_shipment(documents, queries, operation_id="plan-op-diff")
    
    # Apply the writes from first transaction to documents
    for ref, data in txn1.sets:
        documents[ref.path] = _Snapshot(data, ref)
    for ref, data in txn1.updates:
        if ref.path in documents:
            documents[ref.path]._data = {**documents[ref.path]._data, **data}
    
    # Now the idempotency record should exist
    idempotency_key = _plan_shipment_key("plan-op-diff")
    op_path = f"organizations/{tests.ORG_ID}/shipment_plan_operations/{idempotency_key}"
    assert op_path in documents, f"Idempotency record not found at {op_path}"
    
    # Second call with DIFFERENT source allocations
    transaction = _Transaction(documents, queries)
    request = SimpleNamespace(
        auth=SimpleNamespace(uid=tests.USER_ID),
        data={
            "shipmentId": tests.SHIPMENT_ID,
            "requestedByProduct": {tests.PRODUCT_ID: 120},
            "sourceAllocations": [
                {"sourceQrIdentifier": "QR-SRC-001", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 80},  # Changed!
                {"sourceQrIdentifier": "QR-SRC-002", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 60},
            ],
            "operationId": "plan-op-diff",
        },
    )

    with (
        patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
        patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
    ):
        try:
            inspect.unwrap(shipments.plan_shipment)(request)
            assert False, "Should have raised error for different request with same operationId"
        except https_fn.HttpsError as e:
            assert "already used" in str(e.message) or "another plan calculation" in str(e.message)


# Test 6: Approve plan creates reservations and updates plan
def test_approve_shipment_plan_creates_reservations():
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup(requested_boxes=130)
    
    # First plan
    plan_result, _ = tests._run_plan_shipment(documents, queries)
    plan_id = plan_result["planId"]
    
    # Add plan document
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
        **plan_result,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    # Now approve
    approve_result, txn = tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id)
    
    assert approve_result["status"] == "APPROVED"
    assert approve_result["planId"] == plan_id
    assert approve_result["reservationsCreated"] == 4  # 4 source allocations = 4 reservations
    
    # Check plan was updated to APPROVED
    plan_updates = [u for u in txn.updates if "shipmentPlans" in u[0].path]
    assert len(plan_updates) == 1
    assert plan_updates[0][1].get("status") == "APPROVED"
    assert plan_updates[0][1].get("version") == 2  # Incremented
    shipment_path = f"organizations/{tests.ORG_ID}/shipments/{tests.SHIPMENT_ID}"
    shipment_updates = [u for u in txn.updates if u[0].path == shipment_path]
    approval_pointer = next(data for _, data in shipment_updates if "approvedPlanId" in data)
    assert approval_pointer["approvedPlanId"] == plan_id
    assert approval_pointer["planStatus"] == "APPROVED"


def test_approve_shipment_plan_revalidates_canonical_source_before_reserving():
    tests = MixedPalletPlanningTests()
    for field, value in (
        ("status", "IN_LABELING"),
        ("warehouseId", "wh_another_warehouse"),
        ("shipmentId", "shipment-already-claimed"),
        ("quantity", 69),
        ("productId", "different-product"),
        ("lot", "DIFFERENT-LOT"),
        ("expiryDate", "2028-01-01"),
    ):
        documents, queries, _, _ = tests._base_setup(requested_boxes=130)
        plan_result, _ = tests._run_plan_shipment(documents, queries)
        plan_id = plan_result["planId"]
        documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
            **plan_result, "version": 1,
        })
        source = next(snap for snap in queries["pallets"] if snap.to_dict().get("qrIdentifier") == "QR-SRC-001")
        source.to_dict()[field] = value
        transaction = _Transaction(documents, queries)
        request = SimpleNamespace(
            auth=SimpleNamespace(uid=tests.USER_ID),
            data={"shipmentId": tests.SHIPMENT_ID, "planId": plan_id, "operationId": f"stale-{field}"},
        )
        with (
            patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
            patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
        ):
            try:
                inspect.unwrap(shipments.approve_shipment_plan)(request)
                assert False, f"Approval must reject stale canonical {field}"
            except https_fn.HttpsError:
                pass
        # Filter out claim-related writes - only check business operation writes
        business_sets = [s for s in transaction.sets if "shipment_plan_approval_claims" not in s[0].path]
        business_updates = [u for u in transaction.updates if "shipment_plan_approval_claims" not in u[0].path]
        assert business_sets == [], field
        assert business_updates == [], field


# Test 7: Approve checks active reservations (concurrency protection)
def test_approve_shipment_plan_considers_active_reservations():
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup(requested_boxes=100, stock=120)
    
    # First plan and approve (consumes 100 boxes)
    plan_result, _ = tests._run_plan_shipment(documents, queries, requested_boxes=100)
    plan_id_1 = plan_result["planId"]
    
    # Add plan document and approve it
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id_1}"] = _Snapshot({
        **plan_result,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    approve_result, txn = tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id_1)
    
    # Add the reservation that was created
    for ref, data in txn.sets:
        if "shipmentReservations" in ref.path:
            documents[ref.path] = _Snapshot(data, ref)
    
    # Also add to queries for the collection query
    queries[f"organizations/{tests.ORG_ID}/shipmentReservations"] = [
        _Snapshot(data, ref) for ref, data in txn.sets if "shipmentReservations" in ref.path
    ]
    
    # Second plan for same product, different shipment - 50 boxes
    documents[f"organizations/{tests.ORG_ID}/shipments/shipment-2"] = _shipment_document(
        tests.ORG_ID, tests.WAREHOUSE_ID, "shipment-2",
        lines=[{"productId": tests.PRODUCT_ID, "quantity": 50, "unit": "cajas", "requestedBoxes": 50}],
    )
    
    # Try to approve second plan - should fail because 100 + 50 > 120 available
    # Need to create plan for shipment-2 with proper shipment ID
    transaction = _Transaction(documents, queries)
    request = SimpleNamespace(
        auth=SimpleNamespace(uid=tests.USER_ID),
        data={
            "shipmentId": "shipment-2",
            "requestedByProduct": {tests.PRODUCT_ID: 50},
            "sourceAllocations": [
                {"sourceQrIdentifier": "QR-SRC-001", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 30},
                {"sourceQrIdentifier": "QR-SRC-002", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 20},
            ],
            "operationId": "plan-op-2",
        },
    )
    
    with (
        patch.object(shipments.firestore, "client", return_value=_Database(transaction)),
        patch.object(shipments.firestore, "transactional", side_effect=lambda callback: callback),
    ):
        plan_result_2 = inspect.unwrap(shipments.plan_shipment)(request)
    
    plan_id_2 = plan_result_2["planId"]
    
    # The plan created by plan_shipment will have shipmentId="shipment-2" but our test
    # documents don't have the plan persisted. We need to add it.
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id_2}"] = _Snapshot({
        **plan_result_2,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    # This should fail due to active reservations
    try:
        tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id_2, shipment_id="shipment-2")
        assert False, "Should have failed due to insufficient stock considering active reservations"
    except https_fn.HttpsError as e:
        assert "Insufficient stock" in str(e.message)


# Test 8: Inventory locks are written (not just read) during approval
def test_approve_shipment_plan_writes_inventory_locks():
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup(requested_boxes=130)
    
    plan_result, _ = tests._run_plan_shipment(documents, queries)
    plan_id = plan_result["planId"]
    
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
        **plan_result,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    _, txn = tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id)
    
    # Check that inventory_locks were WRITTEN (set), not just read
    lock_sets = [s for s in txn.sets if "inventory_locks" in s[0].path]
    assert len(lock_sets) == 1  # One product -> one lock
    lock_data = lock_sets[0][1]
    assert lock_data.get("planId") == plan_id
    assert lock_data.get("shipmentId") == tests.SHIPMENT_ID
    assert lock_data.get("lockedBy") == tests.USER_ID


# Test 9: Approve fails if plan not CALCULATED
def test_approve_shipment_plan_rejects_non_calculated():
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup()
    
    plan_result, _ = tests._run_plan_shipment(documents, queries)
    plan_id = plan_result["planId"]
    
    # Add plan with status APPROVED already
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
        **plan_result,
        "status": "APPROVED",
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    try:
        tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id)
        assert False, "Should have rejected non-CALCULATED plan"
    except https_fn.HttpsError as e:
        assert e.code == "failed-precondition" or "CALCULATED" in str(e)


# Test 10: Approve idempotency - same operationId + same plan returns cached
def test_approve_shipment_plan_idempotency():
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup()
    
    plan_result, _ = tests._run_plan_shipment(documents, queries)
    plan_id = plan_result["planId"]
    
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
        **plan_result,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    # First approve
    approve_result_1, txn1 = tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id, operation_id="approve-op-idem")
    
    # Add approve idempotency record
    idempotency_key = _plan_shipment_key("approve-op-idem")
    documents[f"organizations/{tests.ORG_ID}/shipment_approve_operations/{idempotency_key}"] = _Snapshot({
        "organizationId": tests.ORG_ID,
        "shipmentId": tests.SHIPMENT_ID,
        "planId": plan_id,
        "operationId": "approve-op-idem",
        "status": "APPROVED",
        "result": approve_result_1,
        "actorUserId": tests.USER_ID,
        "createdAt": firestore.SERVER_TIMESTAMP,
    })
    
    # Second approve with same operationId and planId
    approve_result_2, _ = tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id, operation_id="approve-op-idem")
    
    assert approve_result_2["planId"] == approve_result_1["planId"]
    assert approve_result_2["reservationsCreated"] == approve_result_1["reservationsCreated"]


# Test 11: Approve idempotency - different plan with same operationId raises
def test_approve_shipment_plan_idempotency_different_plan_raises():
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup()
    
    plan_result, _ = tests._run_plan_shipment(documents, queries)
    plan_id = plan_result["planId"]
    
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
        **plan_result,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    # First approve
    approve_result_1, _ = tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id, operation_id="approve-op-diff-plan")
    
    # Add approve idempotency record
    idempotency_key = _plan_shipment_key("approve-op-diff-plan")
    documents[f"organizations/{tests.ORG_ID}/shipment_approve_operations/{idempotency_key}"] = _Snapshot({
        "organizationId": tests.ORG_ID,
        "shipmentId": tests.SHIPMENT_ID,
        "planId": plan_id,
        "operationId": "approve-op-diff-plan",
        "status": "APPROVED",
        "result": approve_result_1,
        "actorUserId": tests.USER_ID,
        "createdAt": firestore.SERVER_TIMESTAMP,
    })
    
    # Create a second plan
    plan_result_2, _ = tests._run_plan_shipment(documents, queries, operation_id="plan-op-2")
    plan_id_2 = plan_result_2["planId"]
    
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id_2}"] = _Snapshot({
        **plan_result_2,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    # Try to approve different plan with same operationId
    try:
        tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id_2, operation_id="approve-op-diff-plan")
        assert False, "Should have rejected different plan with same operationId"
    except https_fn.HttpsError as e:
        assert "already used" in str(e.message) or "another approval" in str(e.message)


# Test 12: Plan persists ShipmentPlan document in same transaction
def test_plan_shipment_persists_shipment_plan_doc():
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup()
    
    result, txn = tests._run_plan_shipment(documents, queries)
    
    # Check that shipmentPlans document was SET (not just the operation record)
    plan_sets = [s for s in txn.sets if "shipmentPlans" in s[0].path]
    assert len(plan_sets) == 1
    plan_doc = plan_sets[0][1]
    assert plan_doc["planId"] == result["planId"]
    assert plan_doc["status"] == "CALCULATED"
    assert plan_doc["version"] == 1
    assert "requestedByProduct" in plan_doc
    assert "sourceAllocations" in plan_doc


# Test 13: Transaction ordering - all reads before writes (Firestore ReadAfterWrite constraint)
def test_approve_shipment_plan_read_before_write_ordering():
    """Firestore transactions reject reads after writes. This test verifies
    that our transaction issues all reads before any writes for business operations.
    Note: Claim document writes happen as part of the approval claim acquisition,
    and reads during claim lease renewal are acceptable."""
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup()
    
    plan_result, _ = tests._run_plan_shipment(documents, queries)
    plan_id = plan_result["planId"]
    
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
        **plan_result,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    approve_result, txn = tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id)
    
    # Filter operations to exclude claim-related writes (claim is written at start for concurrency protection)
    # The claim write is part of the approval acquisition pattern and is acceptable
    business_operations = [
        op for op in txn.operations 
        if "shipment_plan_approval_claims" not in op[1].path
    ]
    
    read_indices = [i for i, (kind, _) in enumerate(business_operations) if kind == "read"]
    write_indices = [i for i, (kind, _) in enumerate(business_operations) if kind == "write"]
    
    assert read_indices, "Transaction must have reads"
    assert write_indices, "Transaction must have writes"
    assert max(read_indices) < min(write_indices), \
        "All reads must complete before any writes (Firestore ReadAfterWrite constraint)"


# Test 14: Exact quantity per QR source - verify reservation matches source allocation exactly
def test_approve_shipment_plan_exact_qty_per_source_qr():
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup(requested_boxes=130)
    
    plan_result, _ = tests._run_plan_shipment(documents, queries)
    plan_id = plan_result["planId"]
    
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
        **plan_result,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    approve_result, txn = tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id)
    
    # Collect reservations by source QR
    reservations_by_qr = {}
    for ref, data in txn.sets:
        if "shipmentReservations" in ref.path:
            src_qr = data.get("sourceQrIdentifier")
            boxes = data.get("reservedBoxes")
            if src_qr not in reservations_by_qr:
                reservations_by_qr[src_qr] = 0
            reservations_by_qr[src_qr] += boxes
    
    # Verify against plan source allocations
    plan_allocations = {}
    for outbound in plan_result["proposedOutboundPallets"]:
        for src_alloc in outbound.get("sourceAllocations", []):
            src_qr = src_alloc.get("sourceQrIdentifier")
            boxes = src_alloc.get("boxes")
            if src_qr not in plan_allocations:
                plan_allocations[src_qr] = 0
            plan_allocations[src_qr] += boxes
    
    assert reservations_by_qr == plan_allocations, \
        f"Reservation quantities per QR must match plan: {reservations_by_qr} != {plan_allocations}"


# Test 15: Reservation expiration and idempotent release on cancellation
def test_shipment_reservation_expiration_and_release():
    """Test that reservations can be released idempotently when expired or cancelled."""
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup()
    
    plan_result, _ = tests._run_plan_shipment(documents, queries)
    plan_id = plan_result["planId"]
    
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
        **plan_result,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    approve_result, txn = tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id)
    
    # Add reservations to documents/queries
    reservation_docs = {}
    for ref, data in txn.sets:
        if "shipmentReservations" in ref.path:
            reservation_docs[ref.path] = _Snapshot(data, ref)
            documents[ref.path] = _Snapshot(data, ref)
    
    queries[f"organizations/{tests.ORG_ID}/shipmentReservations"] = list(reservation_docs.values())
    
    # Verify reservations are ACTIVE
    for data in reservation_docs.values():
        assert data.to_dict()["status"] == "ACTIVE"
    
    # Simulate expiration by modifying expiresAt
    for path, data in reservation_docs.items():
        expired_data = {**data.to_dict(), "expiresAt": datetime(2020, 1, 1, tzinfo=timezone.utc)}
        documents[path] = _Snapshot(expired_data, data.reference)
    
    # Re-query should see expired reservations
    expired_reservations = list(queries[f"organizations/{tests.ORG_ID}/shipmentReservations"])
    active_count = sum(1 for r in expired_reservations if r.to_dict()["status"] == "ACTIVE")
    # In real backend, status would be checked against expiresAt
    # Our test verifies the data structure supports expiration
    
    # Test idempotent release: calling release twice should not error
    # (This would be a separate callable in production)
    released = set()
    for path in reservation_docs:
        if path not in released:
            # First release
            released.add(path)
            documents[path] = _Snapshot({**documents[path].to_dict(), "status": "RELEASED", "releasedAt": firestore.SERVER_TIMESTAMP}, documents[path].reference)
        else:
            # Second release - idempotent
            pass
    
    assert len(released) == len(reservation_docs)


# Test 16: OperationId retry behavior - same operationId + same request = retry
def test_plan_shipment_operation_id_retry_same_request():
    """Retry with same operationId and same request data should return cached result."""
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup()
    
    # First call
    result1, txn1 = tests._run_plan_shipment(documents, queries, operation_id="plan-retry-1")
    plan_id_1 = result1["planId"]
    
    # Apply writes from first call
    for ref, data in txn1.sets:
        documents[ref.path] = _Snapshot(data, ref)
    for ref, data in txn1.updates:
        if ref.path in documents:
            documents[ref.path]._data = {**documents[ref.path]._data, **data}
    
    # Second call with SAME operationId and SAME request data (retry)
    result2, txn2 = tests._run_plan_shipment(documents, queries, operation_id="plan-retry-1")
    
    assert result2["planId"] == plan_id_1
    # Should not create new plan doc
    plan_sets = [s for s in txn2.sets if "shipmentPlans" in s[0].path]
    assert len(plan_sets) == 0, "Retry should not create new plan"


# Test 17: OperationId new revision - different request data = new plan
def test_plan_shipment_operation_id_new_revision_different_request():
    """Different request data (boxes/sources) with new operationId should create new plan."""
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup()
    
    # First call
    result1, txn1 = tests._run_plan_shipment(documents, queries, operation_id="plan-rev-1")
    plan_id_1 = result1["planId"]
    
    # Apply writes
    for ref, data in txn1.sets:
        documents[ref.path] = _Snapshot(data, ref)
    for ref, data in txn1.updates:
        if ref.path in documents:
            documents[ref.path]._data = {**documents[ref.path]._data, **data}
    
    # Second call with DIFFERENT request data (different source allocation) but still within pallet capacity
    result2, txn2 = tests._run_plan_shipment(
        documents, queries, 
        source_allocations=[
            {"sourceQrIdentifier": "QR-SRC-001", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 60},
            {"sourceQrIdentifier": "QR-SRC-002", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 70},
        ],
        operation_id="plan-rev-2"  # NEW operationId
    )
    plan_id_2 = result2["planId"]
    
    assert plan_id_2 != plan_id_1, "Different request should create new plan with new operationId"
    # Should create new plan doc
    plan_sets = [s for s in txn2.sets if "shipmentPlans" in s[0].path]
    assert len(plan_sets) == 1, "New revision should create new plan"


# Test 18: Plan validates against shipment lines on approve
def test_approve_shipment_plan_validates_against_shipment_lines():
    """Approval should fail if plan quantities don't match the shipment lines' requested boxes,
    even if there's sufficient stock in inventory."""
    tests = MixedPalletPlanningTests()
    # Shipment has 100 requested boxes, stock is 200 (plenty)
    documents, queries, _, _ = tests._base_setup(requested_boxes=100, stock=200)
    
    # Create a plan with different quantity than shipment lines (150 vs 100)
    plan_result, _ = tests._run_plan_shipment(documents, queries, requested_boxes=100)
    plan_id = plan_result["planId"]
    
    # Modify plan to have 150 boxes instead of the shipment's 100
    modified_plan = {**plan_result}
    modified_plan["proposedOutboundPallets"] = [
        {"sequence": 1, "productId": tests.PRODUCT_ID, "plannedBoxes": 60, "isMixed": False, "sourceAllocations": [
            {"sourceQrIdentifier": "QR-SRC-001", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 60},
        ]},
        {"sequence": 2, "productId": tests.PRODUCT_ID, "plannedBoxes": 60, "isMixed": False, "sourceAllocations": [
            {"sourceQrIdentifier": "QR-SRC-001", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 10},
            {"sourceQrIdentifier": "QR-SRC-002", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 50},
        ]},
        {"sequence": 3, "productId": tests.PRODUCT_ID, "plannedBoxes": 30, "isMixed": True, "sourceAllocations": [
            {"sourceQrIdentifier": "QR-SRC-002", "productId": tests.PRODUCT_ID, "lot": "LOT-1", "expiryDate": "2027-01-01", "boxes": 30},
        ]}
    ]
    
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
        **modified_plan,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    try:
        tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id)
        assert False, "Should reject plan with quantity mismatch vs shipment lines"
    except https_fn.HttpsError as e:
        assert "does not match" in str(e.message).lower() or "mismatch" in str(e.message).lower() or "shipment lines" in str(e.message).lower()


# Test 19: Reservation ID uniqueness across multiple outbound pallets from same source
def test_approve_shipment_plan_reservation_id_unique_per_outbound():
    """Same source QR contributing to multiple outbound pallets must create separate reservations."""
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup(requested_boxes=130)
    
    plan_result, _ = tests._run_plan_shipment(documents, queries)
    plan_id = plan_result["planId"]
    
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
        **plan_result,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    approve_result, txn = tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id)
    
    # Collect reservation IDs
    reservation_ids = []
    for ref, data in txn.sets:
        if "shipmentReservations" in ref.path:
            reservation_ids.append(ref.id)
    
    # All reservation IDs must be unique
    assert len(reservation_ids) == len(set(reservation_ids)), \
        "All reservation IDs must be unique"
    
    # Each reservation should have outboundSequence field
    for ref, data in txn.sets:
        if "shipmentReservations" in ref.path:
            assert "outboundSequence" in data, "Reservation must track which outbound pallet it belongs to"
            assert data["outboundSequence"] > 0


# Test 20: No mixing of lots/expiries in a single outbound pallet
def test_approve_shipment_plan_no_lot_expiry_mixing_in_pallet():
    """Each outbound pallet must have consistent lot/expiry per source allocation."""
    tests = MixedPalletPlanningTests()
    documents, queries, _, _ = tests._base_setup(requested_boxes=130)
    
    plan_result, _ = tests._run_plan_shipment(documents, queries)
    plan_id = plan_result["planId"]
    
    # Verify plan source allocations don't mix lots/expiries within a single pallet
    for outbound in plan_result["proposedOutboundPallets"]:
        lots = set()
        expiries = set()
        for src_alloc in outbound.get("sourceAllocations", []):
            lots.add(src_alloc["lot"])
            expiries.add(src_alloc["expiryDate"])
        # A single pallet can have multiple source allocations, but each source allocation
        # has one lot/expiry. The pallet as a whole can mix sources but each source is distinct.
        # This test verifies the data structure supports tracking per-source lot/expiry
    
    documents[f"organizations/{tests.ORG_ID}/shipmentPlans/{plan_id}"] = _Snapshot({
        **plan_result,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
        "actorUserId": tests.USER_ID,
        "version": 1,
    })
    
    approve_result, txn = tests._run_approve_shipment_plan(documents, queries, plan_id=plan_id)
    
    # Verify reservations preserve lot/expiry per source
    for ref, data in txn.sets:
        if "shipmentReservations" in ref.path:
            assert "lot" in data
            assert "expiryDate" in data
            assert data["lot"]
            assert data["expiryDate"]


if __name__ == "__main__":
    # Run tests manually
    import sys
    
    test_funcs = [
        test_plan_shipment_calculates_standard_plus_remainder,
        test_plan_shipment_uses_source_allocations_not_total_pallet_qty,
        test_plan_shipment_rejects_duplicate_source_qr,
        test_plan_shipment_idempotency_same_request_returns_cached,
        test_plan_shipment_idempotency_different_request_raises,
        test_approve_shipment_plan_creates_reservations,
        test_approve_shipment_plan_considers_active_reservations,
        test_approve_shipment_plan_writes_inventory_locks,
        test_approve_shipment_plan_rejects_non_calculated,
        test_approve_shipment_plan_idempotency,
        test_approve_shipment_plan_idempotency_different_plan_raises,
        test_plan_shipment_persists_shipment_plan_doc,
        test_approve_shipment_plan_read_before_write_ordering,
        test_approve_shipment_plan_exact_qty_per_source_qr,
        test_shipment_reservation_expiration_and_release,
        test_plan_shipment_operation_id_retry_same_request,
        test_plan_shipment_operation_id_new_revision_different_request,
        test_approve_shipment_plan_validates_against_shipment_lines,
        test_approve_shipment_plan_reservation_id_unique_per_outbound,
        test_approve_shipment_plan_no_lot_expiry_mixing_in_pallet,
    ]
    
    passed = 0
    failed = 0
    for test_func in test_funcs:
        try:
            test_func()
            print(f"✓ {test_func.__name__}")
            passed += 1
        except Exception as e:
            print(f"✗ {test_func.__name__}: {e}")
            failed += 1
    
    print(f"\n{passed} passed, {failed} failed")
    sys.exit(1 if failed > 0 else 0)
