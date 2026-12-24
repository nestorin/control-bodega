"""Server-authoritative labeling batch commands for the pilot warehouse.

The Admin SDK bypasses Firestore rules, so authorization, pilot scope, payload
validation, idempotency, and audit persistence are enforced before and inside
the transaction.
"""

from datetime import date, datetime, timezone
from hashlib import sha256
import json
import uuid

from firebase_functions import https_fn
from firebase_admin import firestore
from google.protobuf.timestamp_pb2 import Timestamp

from firestore_transactions import read_document, read_documents
from http_cors import CORS_OPTS
from rbac import (
    MAX_TRANSACTION_READS,
    MAX_TRANSACTION_WRITES,
    ORG_ID,
    _actor,
    _canonical_warehouse_id,
    _error,
    _warehouse_allowed,
)
from pallet_lifecycle import _validate_pallet_transition, _status_update


class _TransactionReadBudget:
    """Conservative per-transaction read budget (Firestore hard limit: 500)."""

    def __init__(self, limit=None):
        self.limit = MAX_TRANSACTION_READS if limit is None else limit
        self.used = 0

    @property
    def remaining(self):
        return self.limit - self.used

    def consume_document(self):
        if self.remaining <= 0:
            raise https_fn.HttpsError(
                "resource-exhausted", "Transaction read budget exhausted"
            )
        self.used += 1

    def consume_query(self, count, requested):
        if count > requested or self.used + count > self.limit:
            raise https_fn.HttpsError(
                "resource-exhausted", "Transaction read budget exhausted"
            )
        self.used += count


def _budgeted_document(transaction, reference, budget):
    budget.consume_document()
    return read_document(transaction, reference)


def _budgeted_documents(transaction, query, budget):
    remaining = budget.remaining
    if remaining <= 0:
        raise https_fn.HttpsError("resource-exhausted", "Transaction read budget exhausted")
    snapshots = read_documents(transaction, query.limit(remaining))
    budget.consume_query(len(snapshots), remaining)
    return snapshots


class _BudgetedTransaction:
    """Transaction facade that bounds every read before delegating to Firestore."""

    def __init__(self, transaction, budget=None):
        self._transaction = transaction
        self.budget = budget or _TransactionReadBudget()

    def get(self, reference):
        if hasattr(reference, "where") or hasattr(reference, "filters"):
            remaining = self.budget.remaining
            if remaining <= 0:
                raise https_fn.HttpsError("resource-exhausted", "Transaction read budget exhausted")
            if not hasattr(reference, "limit"):
                result = self._transaction.get(reference)
                values = list(result)
                self.budget.used += len(values)
                if self.budget.used >= self.budget.limit:
                    raise https_fn.HttpsError("resource-exhausted", "Transaction read budget exhausted")
                return iter(values)
            result = self._transaction.get(reference.limit(remaining))
            if hasattr(result, "exists"):
                self.budget.consume_document()
                return result
            values = list(result)
            self.budget.used += len(values)
            if len(values) >= remaining:
                raise https_fn.HttpsError("resource-exhausted", "Transaction read budget exhausted")
            return iter(values)
        self.budget.consume_document()
        return self._transaction.get(reference)

    def set(self, *args, **kwargs):
        return self._transaction.set(*args, **kwargs)

    def update(self, *args, **kwargs):
        return self._transaction.update(*args, **kwargs)

PILOT_WAREHOUSE_ID = "piloto-1"
CREATE_BATCH_KIND = "labeling_create_batch"
MAX_BATCH_LINES = 497  # batch, audit, and idempotency receipt share Firestore's 500-write limit.
CREATE_BATCH_ROLES = {"SUPERVISOR", "ADMIN", "GERENTE_ALMACEN", "SUPER_ADMIN"}

REGISTER_RETURN_KIND = "labeling_register_return"
REGISTER_RETURN_ROLES = {"SUPERVISOR", "ADMIN", "GERENTE_ALMACEN", "SUPER_ADMIN", "OPERATOR"}
VALID_SHORTAGE_REASONS = {"damaged_merchandise", "poor_condition", "damaged_during_labeling"}

CREATE_OUTPUT_PALLETS_KIND = "labeling_create_output_pallets"
# Creating a worked output pallet is a labeling-floor action, so the role set
# matches registerReturn: the operator who returns the boxes is the operator
# who may publish the worked pallet.
CREATE_OUTPUT_PALLETS_ROLES = {"SUPERVISOR", "ADMIN", "GERENTE_ALMACEN", "SUPER_ADMIN", "OPERATOR"}
MAX_OUTPUT_PALLETS = 50
MAX_SOURCE_ALLOCATIONS = 50
# The transaction writes one output pallet, one ledger event and (at most) one
# return update per allocation, plus one line and one projection per tracking
# key. The total allocation count is bounded so the atomic write and read
# budgets of Firestore (500) can never be exceeded.
MAX_TOTAL_SOURCE_ALLOCATIONS = 200
# Projection documents are keyed by warehouse + trackingKey. The `|` of the
# trackingKey becomes `__` so the document id stays readable and path-safe.
PROJECTION_ID_SEPARATOR = "__"

RECONCILE_BATCH_KIND = "labeling_reconcile_batch"
RECONCILE_BATCH_ROLES = {"GERENTE_ALMACEN", "ADMIN", "SUPER_ADMIN"}
CLOSE_BATCH_KIND = "labeling_close_batch"
CLOSE_BATCH_ROLES = {"GERENTE_ALMACEN", "ADMIN", "SUPER_ADMIN"}
APPROVE_DISCREPANCY_ROLES = {"GERENTE_ALMACEN", "ADMIN", "SUPER_ADMIN"}
DISCREPANCY_APPROVAL_THRESHOLD = 10  # boxes; can be overridden by env/config later

SUPPLIER_CREDIT_ELIGIBLE = {"supplier_shortage", "supplier_damaged", "supplier_wrong_product"}

CANCEL_BATCH_KIND = "labeling_cancel_batch"
CANCEL_BATCH_ROLES = {"GERENTE_ALMACEN", "ADMIN", "SUPER_ADMIN"}

RESOLVE_DISCREPANCY_KIND = "labeling_resolve_discrepancy"
RESOLVE_DISCREPANCY_ROLES = {"GERENTE_ALMACEN", "ADMIN", "SUPER_ADMIN"}

DASHBOARD_ROLES = {"SUPERVISOR", "GERENTE_ALMACEN", "ADMIN", "SUPER_ADMIN"}

# A partial confirmHandoff carves the boxes that stayed behind into a residual
# pallet. The reason is stamped on the residual so audits can tell an automatic
# split from a manual one.
LABELING_RESIDUAL_REASON = "LABELING_RESIDUAL"


def _data(req):
    return req.data if isinstance(req.data, dict) else {}


def _string(value, name, max_len=256):
    if not isinstance(value, str) or not value.strip() or len(value) > max_len:
        raise https_fn.HttpsError("invalid-argument", f"{name} is invalid")
    return value.strip()


def _optional_string(value, name, max_len=256):
    if value is None or value == "":
        return ""
    return _string(value, name, max_len)


def _positive_int(value, name, maximum=100000):
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= maximum:
        raise https_fn.HttpsError("invalid-argument", f"{name} is invalid")
    return value


def _nonnegative_int(value, name, maximum=100000):
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= maximum:
        raise https_fn.HttpsError("invalid-argument", f"{name} must be non-negative")
    return value


def _uuid(value, name):
    if not isinstance(value, str) or len(value) > 64:
        raise https_fn.HttpsError("invalid-argument", f"{name} is invalid")
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError, TypeError) as exc:
        raise https_fn.HttpsError("invalid-argument", f"{name} is invalid") from exc
    if str(parsed) != value.lower():
        raise https_fn.HttpsError("invalid-argument", f"{name} is invalid")
    return value.lower()


def _idempotency_key(value):
    return _uuid(value, "idempotencyKey")


def _request_id(value):
    return _uuid(value, "requestId")


def _document_id(value, name):
    value = _string(value, name, 128)
    if "/" in value or "\\" in value:
        raise https_fn.HttpsError("invalid-argument", f"{name} is invalid")
    return value


def _version(value):
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise https_fn.HttpsError("invalid-argument", "expectedVersion is invalid")
    return value


def _digest(payload):
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return sha256(encoded.encode("utf-8")).hexdigest()


def _residual_identity(batch_id, idempotency_key):
    """Deterministic residual pallet id and QR for a partial handoff.

    Mirrors the shipment split child naming (`split-…` / `TQR-SPL-…`) and is
    derived from the idempotency key, so a retry reproduces the same identity
    instead of forking a second residual pallet for the same boxes.
    """
    key = _digest({
        "batchId": batch_id,
        "idempotencyKey": idempotency_key,
        "reason": LABELING_RESIDUAL_REASON,
    })
    return f"residual-{key[:24]}", f"TQR-RES-{key[:20].upper()}"


def _iso_date(value, name):
    value = _string(value, name, 10)
    try:
        dt = date.fromisoformat(value)
    except ValueError as exc:
        raise https_fn.HttpsError("invalid-argument", f"{name} is invalid") from exc
    # Return ISO date string for Firestore query (Firestore accepts ISO date strings for Timestamp fields)
    return value


def _line(line):
    if not isinstance(line, dict):
        raise https_fn.HttpsError("invalid-argument", "line is invalid")

    tracking_key = _string(line.get("trackingKey"), "trackingKey", 512)
    product_id = _string(line.get("productId"), "productId", 128)
    lot_key = _string(line.get("lotKey"), "lotKey", 128)
    expiry_key = _string(line.get("expiryKey"), "expiryKey", 32)
    if any("/" in value or "\\" in value for value in (tracking_key, product_id, lot_key, expiry_key)):
        raise https_fn.HttpsError("invalid-argument", "trackingKey contains an invalid path character")
    if tracking_key != f"{product_id}|{lot_key}|{expiry_key}":
        raise https_fn.HttpsError("invalid-argument", "trackingKey does not match line components")

    product_snapshot = line.get("productSnapshot")
    if not isinstance(product_snapshot, dict):
        raise https_fn.HttpsError("invalid-argument", "productSnapshot is invalid")
    snapshot = {
        "id": _string(product_snapshot.get("id"), "productSnapshot.id", 128),
        "sku": _string(product_snapshot.get("sku"), "productSnapshot.sku", 128),
        "name": _string(product_snapshot.get("name"), "productSnapshot.name", 256),
    }
    if snapshot["id"] != product_id:
        raise https_fn.HttpsError("invalid-argument", "productSnapshot.id does not match productId")

    lot_snapshot = _string(line.get("lotSnapshot"), "lotSnapshot", 128)
    expiry_date = _iso_date(line.get("expiryDate"), "expiryDate")
    estimated_boxes = _positive_int(line.get("estimatedBoxes"), "estimatedBoxes")
    estimated_pallets = _positive_int(line.get("estimatedPallets"), "estimatedPallets", 10000)

    source_pallets = line.get("sourcePallets")
    if source_pallets is not None:
        if not isinstance(source_pallets, list) or not source_pallets or len(source_pallets) > 50:
            raise https_fn.HttpsError("invalid-argument", "sourcePallets is invalid")
        normalized_sources = []
        seen_source_ids = set()
        seen_source_qrs = set()
        for source in source_pallets:
            if not isinstance(source, dict):
                raise https_fn.HttpsError("invalid-argument", "sourcePallet is invalid")
            source_id = _document_id(source.get("palletId"), "sourcePallet.palletId")
            source_qr = _string(source.get("qrIdentifier"), "sourcePallet.qrIdentifier", 256)
            source_boxes = _positive_int(source.get("boxes"), "sourcePallet.boxes")
            if source_id in seen_source_ids or source_qr in seen_source_qrs:
                raise https_fn.HttpsError("already-exists", "Duplicate source pallet in draft")
            if (
                _string(source.get("productId"), "sourcePallet.productId", 128) != product_id
                or _string(source.get("lot"), "sourcePallet.lot", 128) != lot_snapshot
                or _iso_date(source.get("expiryDate"), "sourcePallet.expiryDate") != expiry_date
            ):
                raise https_fn.HttpsError("invalid-argument", "sourcePallet does not match line")
            seen_source_ids.add(source_id)
            seen_source_qrs.add(source_qr)
            normalized_sources.append({
                "palletId": source_id,
                "qrIdentifier": source_qr,
                "boxes": source_boxes,
                "productId": product_id,
                "lot": lot_snapshot,
                "expiryDate": expiry_date,
            })
        if len(normalized_sources) != estimated_pallets or sum(
            source["boxes"] for source in normalized_sources
        ) != estimated_boxes:
            raise https_fn.HttpsError("invalid-argument", "sourcePallets do not match line totals")
    else:
        normalized_sources = None

    normalized_line = {
        "trackingKey": tracking_key,
        "productId": product_id,
        "productSnapshot": snapshot,
        "lotKey": lot_key,
        "lotSnapshot": lot_snapshot,
        "expiryKey": expiry_key,
        "expiryDate": expiry_date,
        "estimatedBoxes": estimated_boxes,
        "estimatedPallets": estimated_pallets,
        "assignedBoxes": 0,
        "returnedBoxes": 0,
        "approvedLossBoxes": 0,
        "outputBoxes": 0,
        "pendingBoxes": 0,
        "differenceBoxes": 0,
    }
    if normalized_sources is not None:
        normalized_line["sourcePallets"] = normalized_sources
    return normalized_line


def _create_payload(data):
    warehouse_id = _canonical_warehouse_id(_string(data.get("warehouseId"), "warehouseId", 128))
    idempotency_key = _idempotency_key(data.get("idempotencyKey"))
    lines = data.get("lines")
    if not isinstance(lines, list) or not lines or len(lines) > MAX_BATCH_LINES:
        raise https_fn.HttpsError("invalid-argument", "lines is invalid")
    normalized_lines = [_line(line) for line in lines]
    if len({line["trackingKey"] for line in normalized_lines}) != len(normalized_lines):
        raise https_fn.HttpsError("invalid-argument", "trackingKey must be unique within a batch")

    return {
        "warehouseId": warehouse_id,
        "idempotencyKey": idempotency_key,
        "labelingCompanyId": _string(data.get("labelingCompanyId"), "labelingCompanyId", 128),
        "labelingCompanyName": _string(data.get("labelingCompanyName"), "labelingCompanyName", 256),
        "scheduledDate": _optional_string(data.get("scheduledDate"), "scheduledDate", 32),
        "estimatedDeliveryTime": _optional_string(
            data.get("estimatedDeliveryTime"), "estimatedDeliveryTime", 16
        ),
        "receiverName": _string(data.get("receiverName"), "receiverName", 256),
        "deliveredByName": _string(data.get("deliveredByName"), "deliveredByName", 256),
        "lines": normalized_lines,
    }


def _check_actor(req, db, warehouse_id=None):
    actor = _actor(req, db)
    if actor.get("role") not in CREATE_BATCH_ROLES:
        raise https_fn.HttpsError("permission-denied", "Labeling batch creation denied")
    if warehouse_id is not None and (
        warehouse_id != PILOT_WAREHOUSE_ID or not _warehouse_allowed(actor, warehouse_id)
    ):
        raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
    return actor


def _operation_result_for(snapshot, kind, digest):
    previous = snapshot.to_dict() or {}
    if previous.get("kind") != kind or previous.get("payloadDigest") != digest:
        raise https_fn.HttpsError("already-exists", "IDEMPOTENCY_KEY_REUSED")
    result = previous.get("result")
    if not isinstance(result, dict):
        raise _error("Idempotency record is invalid")
    return result


def _operation_result(snapshot, digest):
    return _operation_result_for(snapshot, CREATE_BATCH_KIND, digest)


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True, memory=1024, cpu=0.5, concurrency=1)
def createBatch(req: https_fn.CallableRequest):
    """Create one draft batch and lines atomically for the authorized pilot warehouse."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    payload = _create_payload(_data(req))
    db = firestore.client()
    actor = _check_actor(req, db, payload["warehouseId"])
    root = db.collection("organizations").document(ORG_ID)
    operation_ref = root.collection("labelingIdempotency").document(payload["idempotencyKey"])
    payload_digest = _digest(payload)

    @firestore.transactional
    def _transaction(transaction):
        transaction = _BudgetedTransaction(transaction)
        previous = read_document(transaction, operation_ref)
        if previous is not None and previous.exists:
            return _operation_result(previous, payload_digest), True

        batch_ref = root.collection("labelingBatches").document()
        audit_ref = root.collection("auditEvents").document()
        now = firestore.SERVER_TIMESTAMP
        estimated_totals = {
            "boxes": sum(line["estimatedBoxes"] for line in payload["lines"]),
            "pallets": sum(line["estimatedPallets"] for line in payload["lines"]),
        }
        transaction.set(batch_ref, {
            "organizationId": ORG_ID,
            "warehouseId": payload["warehouseId"],
            "labelingCompanyId": payload["labelingCompanyId"],
            "labelingCompanyName": payload["labelingCompanyName"],
            "scheduledDate": payload["scheduledDate"],
            "estimatedDeliveryTime": payload["estimatedDeliveryTime"],
            "receiverName": payload["receiverName"],
            "deliveredByName": payload["deliveredByName"],
            "status": "draft",
            "estimatedTotals": estimated_totals,
            "actualTotals": {"assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0},
            "openedAt": None,
            "closedAt": None,
            "version": 1,
            "evidenceRefs": [],
            "createdBy": req.auth.uid,
            "createdAt": now,
            "updatedAt": now,
        })
        for line in payload["lines"]:
            line_ref = batch_ref.collection("lines").document()
            transaction.set(line_ref, {
                **line,
                "organizationId": ORG_ID,
                "warehouseId": payload["warehouseId"],
                "batchId": batch_ref.id,
                "lineId": line_ref.id,
                "createdBy": req.auth.uid,
                "createdAt": now,
                "updatedAt": now,
            })
        result = {"batchId": batch_ref.id, "correlationId": batch_ref.id, "version": 1}
        transaction.set(audit_ref, {
            "organizationId": ORG_ID,
            "warehouseId": payload["warehouseId"],
            "entityType": "labeling_batch",
            "entityId": batch_ref.id,
            "action": "CREATE",
            "actorUserId": req.auth.uid,
            "actorRole": actor["role"],
            "correlationId": batch_ref.id,
            "idempotencyKey": payload["idempotencyKey"],
            "occurredAt": now,
            "schemaVersion": 1,
        })
        transaction.set(operation_ref, {
            "key": payload["idempotencyKey"],
            "kind": CREATE_BATCH_KIND,
            "operation": "createBatch",
            "payloadDigest": payload_digest,
            "resourceId": batch_ref.id,
            "result": result,
            "actorUserId": req.auth.uid,
            "createdAt": now,
        })
        return result, False

    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def addBatchLine(req: https_fn.CallableRequest):
    """Append one unique planned line to a draft batch with optimistic locking."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    data = _data(req)
    request_id = _request_id(data.get("requestId"))
    batch_id = _document_id(data.get("batchId"), "batchId")
    expected_version = _version(data.get("expectedVersion"))
    line = _line(data.get("line"))
    payload = {
        "requestId": request_id,
        "batchId": batch_id,
        "expectedVersion": expected_version,
        "line": line,
    }
    payload_digest = _digest(payload)
    db = firestore.client()
    actor = _check_actor(req, db)
    root = db.collection("organizations").document(ORG_ID)
    batch_ref = root.collection("labelingBatches").document(batch_id)
    operation_ref = root.collection("labelingIdempotency").document(request_id)

    @firestore.transactional
    def _transaction(transaction):
        budget = _TransactionReadBudget()
        previous = _budgeted_document(transaction, operation_ref, budget)
        if previous is not None and previous.exists:
            return _operation_result_for(previous, "labeling_add_batch_line", payload_digest), True

        batch_snapshot = _budgeted_document(transaction, batch_ref, budget)
        if batch_snapshot is None or not batch_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Labeling batch not found")
        batch = batch_snapshot.to_dict() or {}
        warehouse_id = batch.get("warehouseId")
        if (
            batch.get("organizationId") != ORG_ID
            or warehouse_id != PILOT_WAREHOUSE_ID
            or not _warehouse_allowed(actor, warehouse_id)
        ):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
        if batch.get("status") != "draft":
            raise _error("Batch is not draft")
        if batch.get("version") != expected_version:
            raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")

        # P0: prevent cumulative lines from exceeding MAX_BATCH_LINES (497)
        # batch + audit + receipt + N lines must stay within 500 writes
        existing_lines = _budgeted_documents(
            transaction,
            batch_ref.collection("lines").where(filter=firestore.FieldFilter("batchId", "==", batch_id))
            , budget
        )
        if len(existing_lines) >= MAX_BATCH_LINES:
            raise https_fn.HttpsError("resource-exhausted", "Batch line limit reached")

        # P0: prevent read limit exceedance — 1 batch + N lines read
        existing = _budgeted_documents(
            transaction,
            batch_ref.collection("lines").where(filter=firestore.FieldFilter("trackingKey", "==", line["trackingKey"])),
            budget,
        )
        if existing:
            raise https_fn.HttpsError("already-exists", "TRACKING_KEY_EXISTS")

        estimated_totals = batch.get("estimatedTotals")
        if (
            not isinstance(estimated_totals, dict)
            or isinstance(estimated_totals.get("boxes"), bool)
            or isinstance(estimated_totals.get("pallets"), bool)
            or not isinstance(estimated_totals.get("boxes"), int)
            or not isinstance(estimated_totals.get("pallets"), int)
            or estimated_totals["boxes"] < 0
            or estimated_totals["pallets"] < 0
        ):
            raise _error("Batch estimated totals are invalid")

        line_ref = batch_ref.collection("lines").document()
        audit_ref = root.collection("auditEvents").document()
        now = firestore.SERVER_TIMESTAMP
        next_version = expected_version + 1
        next_totals = {
            "boxes": estimated_totals["boxes"] + line["estimatedBoxes"],
            "pallets": estimated_totals["pallets"] + line["estimatedPallets"],
        }
        transaction.set(line_ref, {
            **line,
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "batchId": batch_id,
            "lineId": line_ref.id,
            "createdBy": req.auth.uid,
            "createdAt": now,
            "updatedAt": now,
        })
        transaction.update(batch_ref, {
            "estimatedTotals": next_totals,
            "version": next_version,
            "updatedAt": now,
        })
        result = {
            "batchId": batch_id,
            "lineId": line_ref.id,
            "correlationId": batch_id,
            "version": next_version,
        }
        transaction.set(audit_ref, {
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "entityType": "labeling_batch_line",
            "entityId": line_ref.id,
            "batchId": batch_id,
            "action": "ADD_LINE",
            "actorUserId": req.auth.uid,
            "actorRole": actor["role"],
            "correlationId": batch_id,
            "requestId": request_id,
            "previousVersion": expected_version,
            "version": next_version,
            "occurredAt": now,
            "schemaVersion": 1,
        })
        transaction.set(operation_ref, {
            "key": request_id,
            "kind": "labeling_add_batch_line",
            "operation": "addBatchLine",
            "payloadDigest": payload_digest,
            "resourceId": line_ref.id,
            "result": result,
            "actorUserId": req.auth.uid,
            "createdAt": now,
        })
        return result, False

    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}

PLAN_BATCH_KIND = "labeling_plan_batch"
PLAN_BATCH_ROLES = {"SUPERVISOR", "ADMIN", "GERENTE_ALMACEN", "SUPER_ADMIN"}


def _plan_payload(data):
    batch_id = _document_id(data.get("batchId"), "batchId")
    expected_version = _version(data.get("expectedVersion"))
    idempotency_key = _idempotency_key(data.get("idempotencyKey"))
    return {
        "batchId": batch_id,
        "expectedVersion": expected_version,
        "idempotencyKey": idempotency_key,
    }


def _check_actor_plan(req, db, warehouse_id=None):
    actor = _actor(req, db)
    if actor.get("role") not in PLAN_BATCH_ROLES:
        raise https_fn.HttpsError("permission-denied", "Labeling batch planning denied")
    if warehouse_id is not None and (
        warehouse_id != PILOT_WAREHOUSE_ID or not _warehouse_allowed(actor, warehouse_id)
    ):
        raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
    return actor


def _operation_result_plan(snapshot, kind, digest):
    previous = snapshot.to_dict() or {}
    if previous.get("kind") != kind or previous.get("payloadDigest") != digest:
        raise https_fn.HttpsError("already-exists", "IDEMPOTENCY_KEY_REUSED")
    result = previous.get("result")
    if not isinstance(result, dict):
        raise _error("Idempotency record is invalid")
    return result


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def planLabelingBatch(req: https_fn.CallableRequest):
    """Transition a draft batch to planned by recalculating totals from lines."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    payload = _plan_payload(_data(req))
    db = firestore.client()
    actor = _check_actor_plan(req, db)
    root = db.collection("organizations").document(ORG_ID)
    batch_ref = root.collection("labelingBatches").document(payload["batchId"])
    operation_ref = root.collection("labelingIdempotency").document(payload["idempotencyKey"])
    payload_digest = _digest(payload)

    @firestore.transactional
    def _transaction(transaction):
        transaction = _BudgetedTransaction(transaction)
        previous = read_document(transaction, operation_ref)
        if previous is not None and previous.exists:
            return _operation_result_plan(previous, PLAN_BATCH_KIND, payload_digest), True

        batch_snapshot = read_document(transaction, batch_ref)
        if batch_snapshot is None or not batch_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Labeling batch not found")
        batch = batch_snapshot.to_dict() or {}
        warehouse_id = batch.get("warehouseId")
        if (
            batch.get("organizationId") != ORG_ID
            or warehouse_id != PILOT_WAREHOUSE_ID
            or not _warehouse_allowed(actor, warehouse_id)
        ):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
        if batch.get("status") != "draft":
            raise _error("Batch is not draft")
        if batch.get("version") != payload["expectedVersion"]:
            raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")

        # Read all lines to recalculate totals
        lines_ref = batch_ref.collection("lines")
        lines_snapshots = read_documents(transaction, lines_ref)
        if not lines_snapshots:
            raise https_fn.HttpsError("invalid-argument", "lines must not be empty")

        total_boxes = 0
        total_pallets = 0
        tracking_keys = []
        for line_snap in lines_snapshots:
            line = line_snap.to_dict() or {}
            estimated_boxes = line.get("estimatedBoxes", 0)
            estimated_pallets = line.get("estimatedPallets", 0)
            tracking_key = line.get("trackingKey")
            if estimated_boxes <= 0:
                raise https_fn.HttpsError("invalid-argument", "estimatedBoxes must be positive")
            if estimated_pallets <= 0:
                raise https_fn.HttpsError("invalid-argument", "estimatedPallets must be positive")
            if not tracking_key:
                raise https_fn.HttpsError("invalid-argument", "line missing trackingKey")
            total_boxes += estimated_boxes
            total_pallets += estimated_pallets
            tracking_keys.append(tracking_key)

        # Global duplicate check: verify no trackingKey in this batch
        # already exists in another batch (not this one) in the same warehouse.
        # Uses collection group query across all batches in the warehouse.
        if tracking_keys:
            for tracking_key in tracking_keys:
                lines_cg_query = (
                    db.collection_group("lines")
                    .where(filter=firestore.FieldFilter("organizationId", "==", ORG_ID))
                    .where(filter=firestore.FieldFilter("warehouseId", "==", warehouse_id))
                    .where(filter=firestore.FieldFilter("trackingKey", "==", tracking_key))
                    .where(filter=firestore.FieldFilter("batchId", "!=", payload["batchId"]))
                )
                existing = read_documents(transaction, lines_cg_query.limit(1))
                if existing:
                    raise https_fn.HttpsError(
                        "already-exists",
                        f"TRACKING_KEY_EXISTS_GLOBAL: {tracking_key} ya existe en otro lote"
                    )

        audit_ref = root.collection("auditEvents").document()
        now = firestore.SERVER_TIMESTAMP
        next_version = payload["expectedVersion"] + 1
        next_totals = {"boxes": total_boxes, "pallets": total_pallets}
        transaction.update(batch_ref, {
            "status": "planned",
            "estimatedTotals": next_totals,
            "version": next_version,
            "updatedAt": now,
            "openedAt": now,
        })
        result = {
            "batchId": payload["batchId"],
            "correlationId": payload["batchId"],
            "version": next_version,
        }
        transaction.set(audit_ref, {
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "entityType": "labeling_batch",
            "entityId": payload["batchId"],
            "action": "PLAN",
            "actorUserId": req.auth.uid,
            "actorRole": actor["role"],
            "correlationId": payload["batchId"],
            "idempotencyKey": payload["idempotencyKey"],
            "occurredAt": now,
            "schemaVersion": 1,
        })
        transaction.set(operation_ref, {
            "key": payload["idempotencyKey"],
            "kind": PLAN_BATCH_KIND,
            "operation": "planLabelingBatch",
            "payloadDigest": payload_digest,
            "resourceId": payload["batchId"],
            "result": result,
            "actorUserId": req.auth.uid,
            "createdAt": now,
        })
        return result, False

    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}

SCAN_SOURCE_PALLET_KIND = "labeling_scan_source_pallet"
SCAN_SOURCE_PALLET_ROLES = {"SUPERVISOR", "ADMIN", "GERENTE_ALMACEN", "SUPER_ADMIN", "OPERATOR"}

CONFIRM_HANDOFF_KIND = "labeling_confirm_handoff"
CONFIRM_HANDOFF_ROLES = {"SUPERVISOR", "ADMIN", "GERENTE_ALMACEN", "SUPER_ADMIN", "OPERATOR"}
SUBMIT_LABELING_KIND = "labeling_submit_to_labeling"


def _scan_payload(data):
    batch_id = _document_id(data.get("batchId"), "batchId")
    qr_code = _string(data.get("qrCode"), "qrCode", 128)
    idempotency_key = data.get("idempotencyKey")
    if not idempotency_key:
        idempotency_key = str(uuid.uuid4())
    else:
        idempotency_key = _idempotency_key(idempotency_key)
    return {
        "batchId": batch_id,
        "qrCode": qr_code,
        "idempotencyKey": idempotency_key,
    }


def _handoff_payload(data):
    batch_id = _document_id(data.get("batchId"), "batchId")
    qr_code = _string(data.get("qrCode"), "qrCode", 128)
    confirmed_boxes = _positive_int(data.get("confirmedBoxes"), "confirmedBoxes")
    expected_version = _version(data.get("expectedVersion"))
    idempotency_key = _idempotency_key(data.get("idempotencyKey"))
    return {
        "batchId": batch_id,
        "qrCode": qr_code,
        "confirmedBoxes": confirmed_boxes,
        "expectedVersion": expected_version,
        "idempotencyKey": idempotency_key,
    }


def _check_actor_scan(req, db, warehouse_id=None):
    actor = _actor(req, db)
    if actor.get("role") not in SCAN_SOURCE_PALLET_ROLES:
        raise https_fn.HttpsError("permission-denied", "Scan source pallet denied")
    if warehouse_id is not None and (
        warehouse_id != PILOT_WAREHOUSE_ID or not _warehouse_allowed(actor, warehouse_id)
    ):
        raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
    return actor


def _check_actor_handoff(req, db, warehouse_id=None):
    actor = _actor(req, db)
    if actor.get("role") not in CONFIRM_HANDOFF_ROLES:
        raise https_fn.HttpsError("permission-denied", "Confirm handoff denied")
    if warehouse_id is not None and (
        warehouse_id != PILOT_WAREHOUSE_ID or not _warehouse_allowed(actor, warehouse_id)
    ):
        raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
    return actor


def _submit_labeling_payload(data):
    batch_id = _document_id(data.get("batchId"), "batchId")
    warehouse_id = _canonical_warehouse_id(_string(data.get("warehouseId"), "warehouseId", 128))
    operation_id = _idempotency_key(data.get("operationId"))
    expected_version = _version(data.get("expectedVersion"))
    pallets = data.get("pallets")
    if not isinstance(pallets, list) or not pallets or len(pallets) > 50:
        raise https_fn.HttpsError("invalid-argument", "pallets is invalid")
    normalized = []
    seen_qr = set()
    seen_ids = set()
    for item in pallets:
        if not isinstance(item, dict):
            raise https_fn.HttpsError("invalid-argument", "pallet is invalid")
        pallet_id = _document_id(item.get("palletId"), "palletId")
        source_qr = _string(item.get("sourceQr"), "sourceQr", 256)
        confirmed_boxes = _positive_int(item.get("confirmedBoxes"), "confirmedBoxes")
        if source_qr in seen_qr or pallet_id in seen_ids:
            raise https_fn.HttpsError("already-exists", "Duplicate pallet in submission")
        seen_qr.add(source_qr)
        seen_ids.add(pallet_id)
        normalized.append({
            "palletId": pallet_id,
            "sourceQr": source_qr,
            "confirmedBoxes": confirmed_boxes,
        })
    return {
        "batchId": batch_id,
        "warehouseId": warehouse_id,
        "operationId": operation_id,
        "expectedVersion": expected_version,
        "pallets": normalized,
    }


def _operation_result_scan(snapshot, kind, digest):
    previous = snapshot.to_dict() or {}
    if previous.get("kind") != kind or previous.get("payloadDigest") != digest:
        raise https_fn.HttpsError("already-exists", "IDEMPOTENCY_KEY_REUSED")
    result = previous.get("result")
    if not isinstance(result, dict):
        raise _error("Idempotency record is invalid")
    return result


def _operation_result_handoff(snapshot, kind, digest):
    previous = snapshot.to_dict() or {}
    if previous.get("kind") != kind or previous.get("payloadDigest") != digest:
        raise https_fn.HttpsError("already-exists", "IDEMPOTENCY_KEY_REUSED")
    result = previous.get("result")
    if not isinstance(result, dict):
        raise _error("Idempotency record is invalid")
    return result


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def scanSourcePallet(req: https_fn.CallableRequest):
    """Scan a source pallet QR and return its details without mutating state."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    payload = _scan_payload(_data(req))
    db = firestore.client()
    actor = _check_actor_scan(req, db)
    root = db.collection("organizations").document(ORG_ID)
    batch_ref = root.collection("labelingBatches").document(payload["batchId"])
    operation_ref = root.collection("labelingIdempotency").document(payload["idempotencyKey"])
    payload_digest = _digest(payload)

    def _make_transaction(operation_ref, payload_digest, batch_ref, root, actor, db):
        @firestore.transactional
        def _transaction(transaction):
            transaction = _BudgetedTransaction(transaction)
            previous = read_document(transaction, operation_ref)
            if previous is not None and previous.exists:
                return _operation_result_scan(previous, SCAN_SOURCE_PALLET_KIND, payload_digest), True

            batch_snapshot = read_document(transaction, batch_ref)
            if batch_snapshot is None or not batch_snapshot.exists:
                raise https_fn.HttpsError("not-found", "Labeling batch not found")
            batch = batch_snapshot.to_dict() or {}
            warehouse_id = batch.get("warehouseId")
            if (
                batch.get("organizationId") != ORG_ID
                or warehouse_id != PILOT_WAREHOUSE_ID
                or not _warehouse_allowed(actor, warehouse_id)
            ):
                raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
            if batch.get("status") not in ("planned", "in_progress"):
                raise _error("Batch is not planned or in progress")

            # Validate the canonical pallet document, not the reception's
            # plannedPallets snapshot. Lifecycle transitions update the pallet
            # subcollection and that current status is authoritative.
            pallet_query = (
                db.collection_group("pallets")
                .where(filter=firestore.FieldFilter("organizationId", "==", ORG_ID))
                .where(filter=firestore.FieldFilter("qrIdentifier", "==", payload["qrCode"]))
            )
            pallet_matches = list(read_documents(transaction, pallet_query))
            warehouse_matches = [
                snapshot
                for snapshot in pallet_matches
                if (snapshot.to_dict() or {}).get("warehouseId") == warehouse_id
            ]
            if len(warehouse_matches) != 1:
                if pallet_matches:
                    raise https_fn.HttpsError("permission-denied", "Pallet not in pilot warehouse")
                raise https_fn.HttpsError("not-found", "Pallet not found")

            source_pallet_snap = warehouse_matches[0]
            pallet_data = source_pallet_snap.to_dict() or {}
            if pallet_data.get("status") != "IN_LABELING" or pallet_data.get("shipmentId"):
                raise _error("Pallet is not available for labeling handoff")

            lot_key = pallet_data.get("lotKey") or pallet_data.get("lot")
            expiry_key = pallet_data.get("expiryKey") or pallet_data.get("expiryDate")
            if hasattr(expiry_key, "to_datetime"):
                expiry_key = expiry_key.to_datetime().date().isoformat()
            elif hasattr(expiry_key, "isoformat"):
                expiry_key = (
                    expiry_key.date().isoformat()
                    if hasattr(expiry_key, "date")
                    else expiry_key.isoformat()
                )

            # Check if QR is already assigned in any batch assignment
            assignments_ref = root.collection("labelingBatches").document(payload["batchId"]).collection("assignments")
            assignments_query = assignments_ref.where(filter=firestore.FieldFilter("sourceQr", "==", payload["qrCode"])).where(filter=firestore.FieldFilter("status", "==", "confirmed"))
            assignments_snapshots = read_documents(transaction, assignments_query)
            if assignments_snapshots:
                raise https_fn.HttpsError("already-exists", "QR already assigned")

            # Verify the pallet product matches a batch line
            batch_snapshot = read_document(transaction, batch_ref)
            batch = batch_snapshot.to_dict() or {}
            lines_ref = batch_ref.collection("lines")
            lines_snapshots = read_documents(transaction, lines_ref)
            line_match = None
            for line_snap in lines_snapshots:
                line = line_snap.to_dict() or {}
                tracking_key = f"{line.get('productId')}|{line.get('lotKey')}|{line.get('expiryKey')}"
                if tracking_key == f"{pallet_data.get('productId')}|{lot_key}|{expiry_key}":
                    line_match = line
                    break

            if not line_match:
                raise https_fn.HttpsError("not-found", "Pallet product not in batch lines")

            # Build the response
            result = {
                "found": True,
                "palletId": source_pallet_snap.id,
                "qrCode": payload["qrCode"],
                "productId": pallet_data.get("productId"),
                "productName": pallet_data.get("productName"),
                "lotKey": lot_key,
                "expiryKey": expiry_key,
                "quantity": pallet_data.get("quantity"),
                "unit": pallet_data.get("unit", "cajas"),
                "cajasPorTarima": pallet_data.get("cajasPorTarima", 0),
                "status": pallet_data.get("status"),
                "sourceBoxes": pallet_data.get("quantity"),
                "eligibleForHandoff": True,
            }

            # Create idempotency receipt
            payload_digest = _digest(payload)
            idempotency_ref = db.collection("organizations").document(ORG_ID).collection("labelingIdempotency").document(payload["idempotencyKey"])
            transaction.set(idempotency_ref, {
                "key": payload["idempotencyKey"],
                "kind": SCAN_SOURCE_PALLET_KIND,
                "operation": "scanSourcePallet",
                "payloadDigest": payload_digest,
                "resourceId": source_pallet_snap.id,
                "result": result,
                "actorUserId": req.auth.uid,
                "createdAt": firestore.SERVER_TIMESTAMP,
            })

            return result, False

        return _transaction

    _transaction = _make_transaction(operation_ref, payload_digest, batch_ref, root, actor, db)
    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def confirmHandoff(req: https_fn.CallableRequest):
    """Confirm physical handoff of a source pallet to the labeler, creating an assignment."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    payload = _handoff_payload(_data(req))
    db = firestore.client()
    actor = _check_actor_handoff(req, db)
    root = db.collection("organizations").document(ORG_ID)
    batch_ref = root.collection("labelingBatches").document(payload["batchId"])
    operation_ref = root.collection("labelingIdempotency").document(payload["idempotencyKey"])
    payload_digest = _digest(payload)

    @firestore.transactional
    def _transaction(transaction):
        transaction = _BudgetedTransaction(transaction)
        previous = read_document(transaction, operation_ref)
        if previous is not None and previous.exists:
            return _operation_result_handoff(previous, CONFIRM_HANDOFF_KIND, payload_digest), True

        batch_snapshot = read_document(transaction, batch_ref)
        if batch_snapshot is None or not batch_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Labeling batch not found")
        batch = batch_snapshot.to_dict() or {}
        warehouse_id = batch.get("warehouseId")
        if (
            batch.get("organizationId") != ORG_ID
            or warehouse_id != PILOT_WAREHOUSE_ID
            or not _warehouse_allowed(actor, warehouse_id)
        ):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
        if batch.get("status") != "planned":
            raise _error("Batch is not planned")
        if batch.get("version") != payload["expectedVersion"]:
            raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")

        # Find the reception pallet with this QR
        receptions_ref = root.collection("receptions")
        receptions_query = receptions_ref.where(filter=firestore.FieldFilter("status", "==", "COMPLETED"))
        receptions_snapshots = read_documents(transaction, receptions_query)

        source_pallet_snap = None
        pallet_data = None
        found_in_other_warehouse = False
        for reception_snap in receptions_snapshots:
            reception = reception_snap.to_dict() or {}
            planned_pallets = reception.get("plannedPallets", [])
            for pallet in planned_pallets:
                if pallet.get("qrIdentifier") == payload["qrCode"]:
                    if reception.get("warehouseId") == PILOT_WAREHOUSE_ID:
                        source_pallet_snap = reception_snap
                        pallet_data = pallet
                        break
                    else:
                        found_in_other_warehouse = True
            if source_pallet_snap:
                break

        if not source_pallet_snap:
            if found_in_other_warehouse:
                raise https_fn.HttpsError("permission-denied", "Pallet not in pilot warehouse")
            raise https_fn.HttpsError("not-found", "Pallet not found")

        # Check if QR is already assigned in any batch assignment
        assignments_ref = root.collection("labelingBatches").document(payload["batchId"]).collection("assignments")
        assignments_query = assignments_ref.where(filter=firestore.FieldFilter("sourceQr", "==", payload["qrCode"])).where(filter=firestore.FieldFilter("status", "==", "confirmed"))
        assignments_snapshots = read_documents(transaction, assignments_query)
        if assignments_snapshots:
            raise https_fn.HttpsError("already-exists", "QR already assigned")

        # Planned pallets persist `lot`/`expiryDate`; batch lines persist
        # `lotKey`/`expiryKey`. Resolve both sides exactly like scanSourcePallet
        # does, otherwise a real reception can never match its batch line.
        lot_key = pallet_data.get("lotKey") or pallet_data.get("lot") or ""
        expiry_key = pallet_data.get("expiryKey") or pallet_data.get("expiryDate") or ""
        if hasattr(expiry_key, "to_datetime"):
            expiry_key = expiry_key.to_datetime().date().isoformat()
        elif hasattr(expiry_key, "isoformat"):
            expiry_key = (
                expiry_key.date().isoformat() if hasattr(expiry_key, "date") else expiry_key.isoformat()
            )
        pallet_tracking_key = f"{pallet_data.get('productId')}|{lot_key}|{expiry_key}"

        # Verify the pallet product matches a batch line
        lines_ref = root.collection("labelingBatches").document(payload["batchId"]).collection("lines")
        lines_snapshots = read_documents(transaction, lines_ref)
        line_match = None
        for line_snap in lines_snapshots:
            line = line_snap.to_dict() or {}
            tracking_key = f"{line.get('productId')}|{line.get('lotKey')}|{line.get('expiryKey')}"
            if tracking_key == pallet_tracking_key:
                line_match = line
                break

        if not line_match:
            raise https_fn.HttpsError("not-found", "Pallet product not in batch lines")

        # Validate confirmed boxes
        source_boxes = pallet_data.get("quantity", 0)
        confirmed_boxes = payload["confirmedBoxes"]
        if confirmed_boxes <= 0:
            raise https_fn.HttpsError("invalid-argument", "confirmedBoxes must be positive")
        if confirmed_boxes > source_boxes:
            raise https_fn.HttpsError("invalid-argument", "confirmedBoxes cannot exceed source boxes")

        # Check if QR is already assigned in this batch
        assignments_ref = root.collection("labelingBatches").document(payload["batchId"]).collection("assignments")
        assignments_query = assignments_ref.where(filter=firestore.FieldFilter("sourceQr", "==", payload["qrCode"])).where(filter=firestore.FieldFilter("status", "==", "confirmed"))
        assignments_snapshots = read_documents(transaction, assignments_query)
        if assignments_snapshots:
            raise https_fn.HttpsError("already-exists", "QR already assigned")

        # Create assignment
        assignment_ref = root.collection("labelingBatches").document(payload["batchId"]).collection("assignments").document()
        assignment_id = assignment_ref.id
        audit_ref = root.collection("auditEvents").document()
        now = firestore.SERVER_TIMESTAMP
        next_version = payload["expectedVersion"] + 1

        tracking_key = pallet_tracking_key
        confirmed_boxes = payload["confirmedBoxes"]
        source_boxes = pallet_data.get("quantity", 0)

        # A partial handoff leaves boxes that are neither on the source pallet nor
        # in the batch. Carve them into a residual pallet in the SAME transaction so
        # no box is lost or duplicated: source 10 -> 7 assigned + 3 residual = 10.
        # Every read below happens before the first write (Firestore forbids
        # reading after writing inside a transaction).
        residual_boxes = source_boxes - confirmed_boxes
        residual_id = None
        residual_ref = None
        source_pallet_ref = None
        if residual_boxes > 0:
            source_pallet_id = pallet_data.get("palletId")
            if not isinstance(source_pallet_id, str) or not source_pallet_id:
                raise https_fn.HttpsError(
                    "failed-precondition", "Source pallet identity is missing"
                )
            source_pallet_ref = (
                root.collection("receptions")
                .document(source_pallet_snap.id)
                .collection("pallets")
                .document(source_pallet_id)
            )
            source_snapshot = read_document(transaction, source_pallet_ref)
            if source_snapshot is None or not source_snapshot.exists:
                raise https_fn.HttpsError(
                    "failed-precondition",
                    "Source pallet document not found; a partial handoff requires an activated pallet",
                )
            canonical = source_snapshot.to_dict() or {}
            if canonical.get("organizationId") != ORG_ID or canonical.get("warehouseId") != warehouse_id:
                raise https_fn.HttpsError("permission-denied", "Pallet scope does not match")
            if canonical.get("status") != "IN_LABELING":
                raise https_fn.HttpsError(
                    "failed-precondition", "Pallet is not available for labeling handoff"
                )
            canonical_boxes = canonical.get("quantity")
            if isinstance(canonical_boxes, bool) or not isinstance(canonical_boxes, int):
                raise https_fn.HttpsError("failed-precondition", "Pallet quantity is invalid")
            if canonical_boxes != source_boxes:
                raise https_fn.HttpsError("aborted", "Pallet quantity changed; scan again")

            residual_id, residual_qr = _residual_identity(
                payload["batchId"], payload["idempotencyKey"]
            )
            residual_ref = source_pallet_ref.parent.document(residual_id)
            residual_snapshot = read_document(transaction, residual_ref)
            if residual_snapshot is not None and residual_snapshot.exists:
                raise https_fn.HttpsError("already-exists", "Residual pallet id collision")
            residual_data = {
                **canonical,
                "id": residual_id,
                "qrIdentifier": residual_qr,
                "quantity": residual_boxes,
                "status": "STORED",
                "originPalletId": source_pallet_id,
                "originQrIdentifier": payload["qrCode"],
                "originBatchId": payload["batchId"],
                "originAssignmentId": assignment_id,
                "reason": LABELING_RESIDUAL_REASON,
                "createdBy": req.auth.uid,
                "createdAt": now,
                "updatedAt": now,
            }

        transaction.set(assignment_ref, {
            "assignmentId": assignment_id,
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "batchId": payload["batchId"],
            "sourcePalletId": source_pallet_snap.id,
            "sourceQr": payload["qrCode"],
            "trackingKey": tracking_key,
            "sourceBoxes": source_boxes,
            "confirmedBoxes": confirmed_boxes,
            "status": "confirmed",
            "actorUserId": req.auth.uid,
            "actorRole": actor["role"],
            "correlationId": payload["batchId"],
            "createdAt": now,
            "updatedAt": now,
        })

        if residual_ref is not None:
            # The source keeps its identity and QR; only its box count shrinks to
            # what actually left for labeling. The residual carries the remainder.
            transaction.update(
                source_pallet_ref, {"quantity": confirmed_boxes, "updatedAt": now}
            )
            transaction.set(residual_ref, residual_data)

        # Update batch actual totals
        actual_totals = batch.get("actualTotals", {"assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0})
        actual_totals["assigned"] = actual_totals.get("assigned", 0) + confirmed_boxes
        transaction.update(batch_ref, {
            "actualTotals": actual_totals,
            "version": next_version,
            "status": "in_progress",
            "updatedAt": now,
        })

        result = {
            "batchId": payload["batchId"],
            "assignmentId": assignment_id,
            "correlationId": payload["batchId"],
            "version": next_version,
            "idempotent": False,
        }

        # Create ledger event
        ledger_collection = batch_ref.collection("ledger")
        ledger_ref = ledger_collection.document()
        transaction.set(ledger_ref, {
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "entityType": "labeling_assignment",
            "entityId": assignment_id,
            "action": "HANDOFF",
            "actorUserId": req.auth.uid,
            "actorRole": actor["role"],
            "correlationId": payload["batchId"],
            "idempotencyKey": payload["idempotencyKey"],
            "quantityDelta": confirmed_boxes,
            "occurredAt": now,
            "schemaVersion": 1,
        })
        if residual_ref is not None:
            residual_ledger_ref = ledger_collection.document()
            transaction.set(residual_ledger_ref, {
                "organizationId": ORG_ID,
                "warehouseId": warehouse_id,
                "entityType": "pallet_residual",
                "entityId": residual_id,
                "action": "RESIDUAL_CREATED",
                "actorUserId": req.auth.uid,
                "actorRole": actor["role"],
                "correlationId": payload["batchId"],
                "idempotencyKey": payload["idempotencyKey"],
                "quantityDelta": residual_boxes,
                "occurredAt": now,
                "schemaVersion": 1,
            })
        transaction.set(operation_ref, {
            "key": payload["idempotencyKey"],
            "kind": CONFIRM_HANDOFF_KIND,
            "operation": "confirmHandoff",
            "payloadDigest": _digest(payload),
            "resourceId": payload["batchId"],
            "result": result,
            "actorUserId": req.auth.uid,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })

        return result, False

    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}


def _return_payload(data):
    assignment_id = data.get("assignmentId")
    source_qr = data.get("sourceQr")
    if not assignment_id and not source_qr:
        raise https_fn.HttpsError("invalid-argument", "assignmentId or sourceQr is required")
    received_boxes = _nonnegative_int(data.get("receivedBoxes"), "receivedBoxes")
    shortage_reason = data.get("shortageReason")
    expected_version = _version(data.get("expectedVersion"))
    idempotency_key = _idempotency_key(data.get("idempotencyKey"))
    return {
        "assignmentId": _document_id(assignment_id, "assignmentId") if assignment_id else None,
        "sourceQr": _string(source_qr, "sourceQr", 128) if source_qr else None,
        "receivedBoxes": received_boxes,
        "shortageReason": shortage_reason,
        "expectedVersion": expected_version,
        "idempotencyKey": idempotency_key,
    }


def _check_actor_return(req, db, warehouse_id=None):
    actor = _actor(req, db)
    if actor.get("role") not in REGISTER_RETURN_ROLES:
        raise https_fn.HttpsError("permission-denied", "Register return denied")
    if warehouse_id is not None and (
        warehouse_id != PILOT_WAREHOUSE_ID or not _warehouse_allowed(actor, warehouse_id)
    ):
        raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
    return actor


def _operation_result_return(snapshot, kind, digest):
    previous = snapshot.to_dict() or {}
    if previous.get("kind") != kind or previous.get("payloadDigest") != digest:
        raise https_fn.HttpsError("already-exists", "IDEMPOTENCY_KEY_REUSED")
    result = previous.get("result")
    if not isinstance(result, dict):
        raise _error("Idempotency record is invalid")
    return result


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def submitLabelingBatchToLabeling(req: https_fn.CallableRequest):
    """Atomically submit a draft batch and move its canonical pallets to IN_LABELING."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    payload = _submit_labeling_payload(_data(req))
    db = firestore.client()
    actor = _check_actor_handoff(req, db, payload["warehouseId"])
    root = db.collection("organizations").document(ORG_ID)
    batch_ref = root.collection("labelingBatches").document(payload["batchId"])
    operation_ref = root.collection("labelingIdempotency").document(payload["operationId"])
    digest = _digest(payload)

    @firestore.transactional
    def _transaction(transaction):
        transaction = _BudgetedTransaction(transaction)
        previous = read_document(transaction, operation_ref)
        if previous is not None and previous.exists:
            return _operation_result_for(previous, SUBMIT_LABELING_KIND, digest), True

        batch_snapshot = read_document(transaction, batch_ref)
        if batch_snapshot is None or not batch_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Labeling batch not found")
        batch = batch_snapshot.to_dict() or {}
        if batch.get("organizationId") != ORG_ID or batch.get("warehouseId") != payload["warehouseId"]:
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
        if batch.get("status") not in ("draft", "planned"):
            raise _error("Batch is not editable")
        if batch.get("version") != payload["expectedVersion"]:
            raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")

        lines = list(read_documents(transaction, batch_ref.collection("lines")))
        line_by_tracking = {((snap.to_dict() or {}).get("trackingKey")): (snap, snap.to_dict() or {}) for snap in lines}
        draft_sources = {}
        for _, line in line_by_tracking.values():
            sources = line.get("sourcePallets")
            if not isinstance(sources, list) or not sources:
                raise https_fn.HttpsError(
                    "failed-precondition", "Batch is missing persisted pallet identities"
                )
            for source in sources:
                source_id = source.get("palletId")
                source_qr = source.get("qrIdentifier")
                if not isinstance(source_id, str) or not isinstance(source_qr, str):
                    raise _error("Persisted pallet identity is invalid")
                if source_id in draft_sources or source_qr in {
                    value["qrIdentifier"] for value in draft_sources.values()
                }:
                    raise _error("Persisted pallet identities are duplicated")
                draft_sources[source_id] = source
        submitted_sources = {requested["palletId"]: requested for requested in payload["pallets"]}
        if set(submitted_sources) != set(draft_sources):
            raise https_fn.HttpsError(
                "failed-precondition", "Submitted pallets do not match the persisted draft"
            )
        for pallet_id, requested in submitted_sources.items():
            source = draft_sources[pallet_id]
            if (
                requested["sourceQr"] != source["qrIdentifier"]
                or requested["confirmedBoxes"] != source["boxes"]
            ):
                raise https_fn.HttpsError(
                    "failed-precondition", "Submitted pallet does not match the persisted draft"
                )
        pallet_snapshots = []
        for requested in payload["pallets"]:
            assignments_query = db.collection_group("assignments").where(filter=firestore.FieldFilter("sourceQr", "==", requested["sourceQr"])).where(filter=firestore.FieldFilter("status", "==", "confirmed")).limit(1)
            if list(read_documents(transaction, assignments_query)):
                raise https_fn.HttpsError("already-exists", "Pallet already assigned to an active batch")
            query = (
                db.collection_group("pallets")
                .where(filter=firestore.FieldFilter("organizationId", "==", ORG_ID))
                .where(filter=firestore.FieldFilter("qrIdentifier", "==", requested["sourceQr"]))
                .where(filter=firestore.FieldFilter("warehouseId", "==", payload["warehouseId"]))
                .limit(2)
            )
            matches = list(read_documents(transaction, query))
            if len(matches) != 1 or matches[0].id != requested["palletId"]:
                raise https_fn.HttpsError("failed-precondition", "Pallet QR is missing or ambiguous")
            pallet_snapshot = matches[0]
            pallet = pallet_snapshot.to_dict() or {}
            if pallet.get("status") not in ("RECEIVED", "STORED"):
                raise https_fn.HttpsError("failed-precondition", "Pallet is not eligible for labeling")
            source_boxes = int(pallet.get("quantity") or pallet.get("boxes") or 0)
            if requested["confirmedBoxes"] > source_boxes:
                raise https_fn.HttpsError("invalid-argument", "confirmedBoxes exceeds source boxes")
            lot = pallet.get("lotKey") or pallet.get("lot") or ""
            expiry = pallet.get("expiryKey") or pallet.get("expiryDate") or ""
            if hasattr(expiry, "date"):
                expiry = expiry.date().isoformat()
            elif hasattr(expiry, "isoformat"):
                expiry = expiry.isoformat()
            tracking_key = f"{pallet.get('productId')}|{lot}|{expiry}"
            if tracking_key not in line_by_tracking:
                raise https_fn.HttpsError("failed-precondition", "Pallet does not match a batch line")
            pallet_snapshots.append((requested, pallet_snapshot, pallet, source_boxes, tracking_key))

        now = firestore.SERVER_TIMESTAMP
        next_version = payload["expectedVersion"] + 1
        assignment_ids = []
        total_boxes = 0
        assigned_by_tracking = {}
        for requested, pallet_snapshot, pallet, source_boxes, tracking_key in pallet_snapshots:
            _validate_pallet_transition(pallet, pallet.get("status"), "IN_LABELING", payload["warehouseId"])
            transaction.update(pallet_snapshot.reference, _status_update("IN_LABELING"))
            assignment_ref = batch_ref.collection("assignments").document()
            assignment_id = assignment_ref.id
            assignment_ids.append(assignment_id)
            confirmed = requested["confirmedBoxes"]
            total_boxes += confirmed
            assigned_by_tracking[tracking_key] = assigned_by_tracking.get(tracking_key, 0) + confirmed
            transaction.set(assignment_ref, {
                "assignmentId": assignment_id,
                "organizationId": ORG_ID,
                "warehouseId": payload["warehouseId"],
                "batchId": payload["batchId"],
                "sourcePalletId": pallet_snapshot.id,
                "sourceQr": requested["sourceQr"],
                "trackingKey": tracking_key,
                "sourceBoxes": source_boxes,
                "confirmedBoxes": confirmed,
                "status": "confirmed",
                "actorUserId": req.auth.uid,
                "createdAt": now,
                "updatedAt": now,
            })
            ledger_ref = batch_ref.collection("ledger").document()
            transaction.set(ledger_ref, {
                "organizationId": ORG_ID,
                "warehouseId": payload["warehouseId"],
                "entityType": "labeling_assignment",
                "entityId": assignment_id,
                "action": "SUBMIT_TO_LABELING",
                "actorUserId": req.auth.uid,
                "correlationId": payload["operationId"],
                "idempotencyKey": payload["operationId"],
                "quantityDelta": confirmed,
                "occurredAt": now,
                "schemaVersion": 1,
            })

        for tracking_key, added_boxes in assigned_by_tracking.items():
            line_snapshot, line = line_by_tracking[tracking_key]
            assigned_boxes = int(line.get("assignedBoxes") or 0) + added_boxes
            transaction.update(line_snapshot.reference, {
                "assignedBoxes": assigned_boxes,
                "pendingBoxes": max(int(line.get("estimatedBoxes") or 0) - assigned_boxes, 0),
                "updatedAt": now,
            })

        transaction.update(batch_ref, {
            "status": "in_progress",
            "version": next_version,
            "actualTotals.assigned": total_boxes,
            "updatedAt": now,
        })
        result = {
            "batchId": payload["batchId"],
            "assignmentIds": assignment_ids,
            "version": next_version,
            "status": "in_progress",
            "idempotent": False,
        }
        transaction.set(operation_ref, {
            "key": payload["operationId"],
            "kind": SUBMIT_LABELING_KIND,
            "operation": "submitLabelingBatchToLabeling",
            "payloadDigest": digest,
            "resourceId": payload["batchId"],
            "result": result,
            "actorUserId": req.auth.uid,
            "createdAt": now,
        })
        return result, False

    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def registerReturn(req: https_fn.CallableRequest):
    """Register physical return of a source pallet from the labeler, creating a return and discrepancy if shortage."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    payload = _return_payload(_data(req))
    db = firestore.client()
    actor = _check_actor_return(req, db)
    root = db.collection("organizations").document(ORG_ID)
    operation_ref = root.collection("labelingIdempotency").document(payload["idempotencyKey"])
    payload_digest = _digest(payload)

    @firestore.transactional
    def _transaction(transaction):
        transaction = _BudgetedTransaction(transaction)
        previous = read_document(transaction, operation_ref)
        if previous is not None and previous.exists:
            return _operation_result_return(previous, REGISTER_RETURN_KIND, payload_digest), True

        # Find assignment by assignmentId or sourceQr - nested under batch
        # We need to find the batch first or search across all batches
        assignment_ref = None
        assignment_snap = None
        batch_id = None
        batch_ref = None

        if payload["assignmentId"]:
            # Collection-group lookup on a DATA field.
            #
            # Two runtime constraints force this shape:
            #   * the Python Admin SDK exposes collection groups on the CLIENT
            #     (`db.collection_group`), never on a document reference;
            #   * Firestore rejects a relative `__name__` filter on a collection
            #     group ("__key__ filter value must be a Key"), so the lookup
            #     filters the `assignmentId` field instead.
            # The organization filter keeps the query scoped to this tenant.
            assignments_query = (
                db.collection_group("assignments")
                .where(filter=firestore.FieldFilter("organizationId", "==", ORG_ID))
                .where(filter=firestore.FieldFilter("assignmentId", "==", payload["assignmentId"]))
            )
            assignments_snaps = read_documents(transaction, assignments_query)
            if not assignments_snaps:
                raise https_fn.HttpsError("not-found", "Assignment not found")
            if len(assignments_snaps) > 1:
                raise https_fn.HttpsError("invalid-argument", "Multiple assignments found")
            assignment_snap = assignments_snaps[0]
            assignment_ref = assignment_snap.reference
            assignment = assignment_snap.to_dict() or {}
            batch_id = assignment.get("batchId")
        else:
            # Search by sourceQr across the assignments of this organization.
            assignments_query = (
                db.collection_group("assignments")
                .where(filter=firestore.FieldFilter("organizationId", "==", ORG_ID))
                .where(filter=firestore.FieldFilter("sourceQr", "==", payload["sourceQr"]))
                .where(filter=firestore.FieldFilter("status", "==", "confirmed"))
            )
            assignments_snaps = read_documents(transaction, assignments_query)
            if not assignments_snaps:
                raise https_fn.HttpsError("not-found", "Assignment not found")
            if len(assignments_snaps) > 1:
                raise https_fn.HttpsError("invalid-argument", "Multiple assignments found for QR")
            assignment_snap = assignments_snaps[0]
            assignment_ref = assignment_snap.reference
            assignment = assignment_snap.to_dict() or {}
            batch_id = assignment.get("batchId")

        if assignment_snap is None or not assignment_snap.exists:
            raise https_fn.HttpsError("not-found", "Assignment not found")
        assignment = assignment_snap.to_dict() or {}

        if not batch_id:
            raise https_fn.HttpsError("invalid-argument", "Assignment missing batchId")

        # Verify batch exists and is in in_progress
        batch_ref = root.collection("labelingBatches").document(batch_id)
        batch_snapshot = read_document(transaction, batch_ref)
        if batch_snapshot is None or not batch_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Labeling batch not found")
        batch = batch_snapshot.to_dict() or {}
        warehouse_id = batch.get("warehouseId")
        if (
            batch.get("organizationId") != ORG_ID
            or warehouse_id != PILOT_WAREHOUSE_ID
            or not _warehouse_allowed(actor, warehouse_id)
        ):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
        if batch.get("status") != "in_progress":
            raise _error("Batch is not in progress")
        if batch.get("version") != payload["expectedVersion"]:
            raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")

        # Check if this QR already has a return (idempotency at assignment level) - must be before validation
        # Search returns nested under this batch
        returns_query = batch_ref.collection("returns").where(filter=firestore.FieldFilter("sourceQr", "==", assignment.get("sourceQr"))).where(filter=firestore.FieldFilter("status", "==", "completed"))
        returns_snaps = read_documents(transaction, returns_query)
        if returns_snaps:
            raise https_fn.HttpsError("already-exists", "Return already registered for this QR")

        # Validate received boxes against assignment confirmed - returned
        confirmed_boxes = assignment.get("confirmedBoxes", 0)
        returned_boxes = assignment.get("returnedBoxes", 0)
        available_boxes = confirmed_boxes - returned_boxes
        received_boxes = payload["receivedBoxes"]
        shortage_reason = payload["shortageReason"]

        if received_boxes < 0:
            raise https_fn.HttpsError("invalid-argument", "receivedBoxes must be non-negative")
        if received_boxes > available_boxes:
            raise https_fn.HttpsError("invalid-argument", "receivedBoxes cannot exceed available boxes")

        shortage_boxes = available_boxes - received_boxes
        if shortage_boxes > 0:
            if not shortage_reason:
                raise https_fn.HttpsError("invalid-argument", "shortageReason is required when receivedBoxes < available")
            if shortage_reason not in VALID_SHORTAGE_REASONS:
                raise https_fn.HttpsError("invalid-argument", "shortageReason is invalid")

        # Every read must happen before the first write: Firestore rejects a
        # transaction that reads after it has written ("Attempted read after
        # write in a transaction").
        tracking_key = assignment.get("trackingKey")
        source_qr = assignment.get("sourceQr")
        lines_ref = batch_ref.collection("lines")
        lines_query = lines_ref.where(filter=firestore.FieldFilter("trackingKey", "==", tracking_key))
        lines_snaps = read_documents(transaction, lines_query)

        # Create return - nested under batch
        return_ref = batch_ref.collection("returns").document()
        return_id = return_ref.id
        now = firestore.SERVER_TIMESTAMP

        return_data = {
            "returnId": return_id,
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "batchId": batch_id,
            "assignmentId": assignment_snap.id,
            "sourceQr": source_qr,
            "trackingKey": tracking_key,
            "receivedBoxes": received_boxes,
            "shortageBoxes": shortage_boxes,
            "shortageReason": shortage_reason,
            "status": "completed",
            "actorUserId": req.auth.uid,
            "actorRole": actor["role"],
            "correlationId": batch_id,
            "createdAt": now,
        }
        transaction.set(return_ref, return_data)

        # Create discrepancy if shortage - nested under batch
        if shortage_boxes > 0:
            discrepancy_ref = batch_ref.collection("discrepancies").document()
            transaction.set(discrepancy_ref, {
                "discrepancyId": discrepancy_ref.id,
                "organizationId": ORG_ID,
                "warehouseId": warehouse_id,
                "batchId": batch_id,
                "trackingKey": tracking_key,
                "type": "shortage",
                "boxes": shortage_boxes,
                "reason": shortage_reason,
                "evidenceRefs": [],
                "reportedBy": req.auth.uid,
                "approvedBy": None,
                "resolution": None,
                "status": "pending",
                "createdAt": now,
            })

        # Update assignment returnedBoxes
        new_returned = returned_boxes + received_boxes
        transaction.update(assignment_ref, {
            "returnedBoxes": new_returned,
            "updatedAt": now,
        })

        # Update line returnedBoxes
        for line_snap in lines_snaps:
            line = line_snap.to_dict() or {}
            current_returned = line.get("returnedBoxes", 0)
            transaction.update(line_snap.reference, {
                "returnedBoxes": current_returned + received_boxes,
                "updatedAt": now,
            })

        # Update batch actual totals
        actual_totals = batch.get("actualTotals", {"assigned": 0, "returned": 0, "loss": 0, "pending": 0, "output": 0})
        actual_totals["returned"] = actual_totals.get("returned", 0) + received_boxes
        actual_totals["pending"] = actual_totals.get("pending", 0) - received_boxes
        if actual_totals["pending"] < 0:
            actual_totals["pending"] = 0
        next_version = batch.get("version", 1) + 1
        transaction.update(batch_ref, {
            "actualTotals": actual_totals,
            "version": next_version,
            "updatedAt": now,
        })

        result = {
            "batchId": batch_id,
            "returnId": return_id,
            "assignmentId": assignment_snap.id,
            "receivedBoxes": received_boxes,
            "shortageBoxes": shortage_boxes,
            "shortageReason": shortage_reason,
            "correlationId": batch_id,
            "version": next_version,
            "idempotent": False,
        }

        # Create ledger event
        ledger_ref = batch_ref.collection("ledger").document()
        transaction.set(ledger_ref, {
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "entityType": "labeling_return",
            "entityId": return_id,
            "action": "RETURN",
            "actorUserId": req.auth.uid,
            "actorRole": actor["role"],
            "correlationId": batch_id,
            "idempotencyKey": payload["idempotencyKey"],
            "quantityDelta": -received_boxes,
            "occurredAt": now,
            "schemaVersion": 1,
        })
        transaction.set(operation_ref, {
            "key": payload["idempotencyKey"],
            "kind": REGISTER_RETURN_KIND,
            "operation": "registerReturn",
            "payloadDigest": _digest(payload),
            "resourceId": return_id,
            "result": result,
            "actorUserId": req.auth.uid,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })

        return result, False

    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}


def _output_pallets_payload(data):
    """Validate the createOutputPallets payload.

    The client proposes the distribution of boxes; the server derives every
    identity (warehouse, output QR, output pallet id) and the returned balance
    that backs the pallet.
    """
    batch_id = _document_id(data.get("batchId"), "batchId")
    expected_version = _version(data.get("expectedVersion"))
    idempotency_key = _idempotency_key(data.get("idempotencyKey"))
    outputs = data.get("outputs")
    if not isinstance(outputs, list) or not 1 <= len(outputs) <= MAX_OUTPUT_PALLETS:
        raise https_fn.HttpsError("invalid-argument", "outputs is invalid")

    normalized_outputs = []
    total_allocations = 0
    for output in outputs:
        if not isinstance(output, dict):
            raise https_fn.HttpsError("invalid-argument", "output is invalid")
        tracking_key = _string(output.get("trackingKey"), "trackingKey", 512)
        if "/" in tracking_key or "\\" in tracking_key:
            raise https_fn.HttpsError("invalid-argument", "trackingKey contains an invalid path character")
        boxes = _positive_int(output.get("boxes"), "boxes")
        allocations = output.get("sourceAllocation")
        if not isinstance(allocations, list) or not 1 <= len(allocations) <= MAX_SOURCE_ALLOCATIONS:
            raise https_fn.HttpsError("invalid-argument", "sourceAllocation is invalid")
        total_allocations += len(allocations)
        if total_allocations > MAX_TOTAL_SOURCE_ALLOCATIONS:
            raise https_fn.HttpsError("invalid-argument", "sourceAllocation exceeds the allowed total")

        seen_ref_ids = set()
        normalized_allocations = []
        allocated_boxes = 0
        for allocation in allocations:
            if not isinstance(allocation, dict):
                raise https_fn.HttpsError("invalid-argument", "sourceAllocation entry is invalid")
            # Only a return carries a returned balance. An assignment source was
            # delivered to the labeler but has not produced any returned box yet.
            if allocation.get("type") != "return":
                raise https_fn.HttpsError("invalid-argument", "sourceAllocation type must be return")
            ref_id = _document_id(allocation.get("refId"), "refId")
            if ref_id in seen_ref_ids:
                raise https_fn.HttpsError(
                    "invalid-argument",
                    "sourceAllocation refId must be unique within an output",
                )
            seen_ref_ids.add(ref_id)
            allocation_boxes = _positive_int(allocation.get("boxes"), "sourceAllocation boxes")
            allocated_boxes += allocation_boxes
            normalized_allocations.append({
                "type": "return",
                "refId": ref_id,
                "boxes": allocation_boxes,
            })
        if allocated_boxes != boxes:
            raise https_fn.HttpsError(
                "invalid-argument",
                "sourceAllocation boxes must sum to output boxes",
            )
        normalized_outputs.append({
            "trackingKey": tracking_key,
            "boxes": boxes,
            "sourceAllocation": normalized_allocations,
        })

    return {
        "batchId": batch_id,
        "expectedVersion": expected_version,
        "idempotencyKey": idempotency_key,
        "outputs": normalized_outputs,
    }


def _check_actor_output_pallets(req, db):
    actor = _actor(req, db)
    if actor.get("role") not in CREATE_OUTPUT_PALLETS_ROLES:
        raise https_fn.HttpsError("permission-denied", "Create output pallets denied")
    return actor


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def createOutputPallets(req: https_fn.CallableRequest):
    """Create worked output pallets from returned boxes, atomically."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    payload = _output_pallets_payload(_data(req))
    db = firestore.client()
    actor = _check_actor_output_pallets(req, db)
    root = db.collection("organizations").document(ORG_ID)
    batch_ref = root.collection("labelingBatches").document(payload["batchId"])
    operation_ref = root.collection("labelingIdempotency").document(payload["idempotencyKey"])
    payload_digest = _digest(payload)

    # The atomic budgets are bounded by the payload caps: one receipt, one
    # batch, one output-pallet query, one line and one projection per tracking
    # key, one return per source and one assignment query per generated QR.
    tracking_key_count = len({output["trackingKey"] for output in payload["outputs"]})
    source_count = len({
        allocation["refId"]
        for output in payload["outputs"]
        for allocation in output["sourceAllocation"]
    })
    estimated_reads = 3 + (2 * tracking_key_count) + source_count + len(payload["outputs"])
    if estimated_reads > MAX_TRANSACTION_READS:
        raise https_fn.HttpsError(
            "resource-exhausted",
            "Output pallet operation exceeds the atomic read limit",
        )
    estimated_writes = (2 * len(payload["outputs"])) + source_count + (2 * tracking_key_count) + 2
    if estimated_writes > MAX_TRANSACTION_WRITES:
        raise https_fn.HttpsError(
            "resource-exhausted",
            "Output pallet operation exceeds the atomic write limit",
        )

    @firestore.transactional
    def _transaction(transaction):
        transaction = _BudgetedTransaction(transaction)
        # The idempotency receipt is the FIRST read of the transaction, so a
        # replay never re-reads mutable state and never writes.
        previous = read_document(transaction, operation_ref)
        if previous is not None and previous.exists:
            return _operation_result_for(previous, CREATE_OUTPUT_PALLETS_KIND, payload_digest), True

        batch_snapshot = read_document(transaction, batch_ref)
        if batch_snapshot is None or not batch_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Labeling batch not found")
        batch = batch_snapshot.to_dict() or {}
        warehouse_id = batch.get("warehouseId")
        if (
            batch.get("organizationId") != ORG_ID
            or warehouse_id != PILOT_WAREHOUSE_ID
            or not _warehouse_allowed(actor, warehouse_id)
        ):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
        if batch.get("status") not in ("in_progress", "reconciling"):
            raise _error("Batch is not in progress")
        if batch.get("version") != payload["expectedVersion"]:
            raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")

        outputs = payload["outputs"]
        tracking_keys = []
        for output in outputs:
            if output["trackingKey"] not in tracking_keys:
                tracking_keys.append(output["trackingKey"])

        # ------------------------------------------------------------------
        # READ PHASE: every read happens before the first write.
        # ------------------------------------------------------------------
        existing_output_pallets = read_documents(
            transaction,
            batch_ref.collection("outputPallets").where(filter=firestore.FieldFilter("batchId", "==", payload["batchId"])),
        )
        existing_output_qrs = {
            (snapshot.to_dict() or {}).get("outputQr") for snapshot in existing_output_pallets
        }

        lines = {}
        for tracking_key in tracking_keys:
            line_snaps = read_documents(
                transaction,
                batch_ref.collection("lines").where(filter=firestore.FieldFilter("trackingKey", "==", tracking_key)),
            )
            if not line_snaps:
                raise https_fn.HttpsError("not-found", "Labeling line not found")
            lines[tracking_key] = line_snaps[0]

        sources = {}
        for output in outputs:
            for allocation in output["sourceAllocation"]:
                ref_id = allocation["refId"]
                if ref_id in sources:
                    continue
                return_snapshot = read_document(
                    transaction, batch_ref.collection("returns").document(ref_id)
                )
                if return_snapshot is None or not return_snapshot.exists:
                    raise https_fn.HttpsError("not-found", "Source return not found")
                return_data = return_snapshot.to_dict() or {}
                if return_data.get("batchId") != payload["batchId"]:
                    raise https_fn.HttpsError(
                        "invalid-argument",
                        "Source return does not belong to the batch",
                    )
                worked_before = return_data.get("workedBoxes", 0)
                sources[ref_id] = {
                    "snapshot": return_snapshot,
                    "data": return_data,
                    "workedBefore": worked_before,
                    "available": return_data.get("receivedBoxes", 0) - worked_before,
                    "allocated": 0,
                }

        requested_by_tracking_key = {tracking_key: 0 for tracking_key in tracking_keys}
        for output in outputs:
            for allocation in output["sourceAllocation"]:
                source = sources[allocation["refId"]]
                if source["data"].get("trackingKey") != output["trackingKey"]:
                    raise https_fn.HttpsError(
                        "invalid-argument",
                        "Source return trackingKey does not match the output",
                    )
                source["allocated"] += allocation["boxes"]
                requested_by_tracking_key[output["trackingKey"]] += allocation["boxes"]

        # The source must hold a returned balance and must not be over-drawn.
        for source in sources.values():
            if source["available"] <= 0:
                raise https_fn.HttpsError(
                    "failed-precondition",
                    "Source return has no returned balance",
                )
            if source["allocated"] > source["available"]:
                raise https_fn.HttpsError(
                    "invalid-argument",
                    "Source return returned balance exceeded",
                )

        # Conservation per trackingKey: the line must hold enough returned and
        # not-yet-output boxes for the requested distribution.
        for tracking_key in tracking_keys:
            line = lines[tracking_key].to_dict() or {}
            available = line.get("returnedBoxes", 0) - line.get("outputBoxes", 0)
            if requested_by_tracking_key[tracking_key] > available:
                raise https_fn.HttpsError(
                    "invalid-argument",
                    "Conservation violated for trackingKey",
                )

        # The QR is server-derived from the current pallet count, but it still
        # has to be free inside the batch and across the organization source QRs.
        planned = []
        sequence_base = len(existing_output_pallets)
        for index, output in enumerate(outputs):
            sequence = sequence_base + 1 + index
            output_qr = f"TQR-{payload['batchId']}-{sequence:03d}"
            if output_qr in existing_output_qrs:
                raise https_fn.HttpsError("already-exists", "Output QR already exists")
            assignments_query = (
                db.collection_group("assignments")
                .where(filter=firestore.FieldFilter("organizationId", "==", ORG_ID))
                .where(filter=firestore.FieldFilter("sourceQr", "==", output_qr))
            )
            if read_documents(transaction, assignments_query):
                raise https_fn.HttpsError("already-exists", "Output QR already exists")
            planned.append((output, output_qr))

        projections = {}
        for tracking_key in tracking_keys:
            # The batch-nested `projections` collection follows firestore.rules
            # (rules:746-751); the flat SDD `labelingProjections` collection is
            # intentionally not used yet because client reads are not authorized.
            projection_id = f"{warehouse_id}_{tracking_key.replace('|', PROJECTION_ID_SEPARATOR)}"
            projection_snapshot = read_document(
                transaction, batch_ref.collection("projections").document(projection_id)
            )
            projection = {}
            if projection_snapshot is not None and projection_snapshot.exists:
                projection = projection_snapshot.to_dict() or {}
            projections[tracking_key] = {
                "id": projection_id,
                "workedBoxes": projection.get("workedBoxes", 0),
            }

        # ------------------------------------------------------------------
        # WRITE PHASE: pallets, returns, lines, ledger, projections, batch,
        # idempotency receipt.
        # ------------------------------------------------------------------
        now = firestore.SERVER_TIMESTAMP
        next_version = payload["expectedVersion"] + 1
        total_boxes = sum(output["boxes"] for output in outputs)
        output_pallets_collection = batch_ref.collection("outputPallets")
        pallet_refs = []
        for output, output_qr in planned:
            pallet_ref = output_pallets_collection.document()
            pallet_refs.append(pallet_ref)
            transaction.set(pallet_ref, {
                "outputPalletId": pallet_ref.id,
                "organizationId": ORG_ID,
                "warehouseId": warehouse_id,
                "batchId": payload["batchId"],
                "outputQr": output_qr,
                "trackingKey": output["trackingKey"],
                "boxes": output["boxes"],
                "sourceAllocation": [
                    {
                        "type": "return",
                        "refId": allocation["refId"],
                        "boxes": allocation["boxes"],
                        "trackingKey": output["trackingKey"],
                    }
                    for allocation in output["sourceAllocation"]
                ],
                "status": "created",
                "actorUserId": req.auth.uid,
                "actorRole": actor["role"],
                "correlationId": payload["batchId"],
                "idempotencyKey": payload["idempotencyKey"],
                "createdAt": now,
                "updatedAt": now,
            })

        for source in sources.values():
            transaction.update(source["snapshot"].reference, {
                "workedBoxes": source["workedBefore"] + source["allocated"],
                "updatedAt": now,
            })

        for tracking_key in tracking_keys:
            line_snapshot = lines[tracking_key]
            line = line_snapshot.to_dict() or {}
            transaction.update(line_snapshot.reference, {
                "outputBoxes": line.get("outputBoxes", 0) + requested_by_tracking_key[tracking_key],
                "updatedAt": now,
            })

        ledger_collection = batch_ref.collection("ledger")
        ledger_cursor_by_tracking_key = {}
        for (output, output_qr), pallet_ref in zip(planned, pallet_refs):
            ledger_ref = ledger_collection.document()
            transaction.set(ledger_ref, {
                "organizationId": ORG_ID,
                "warehouseId": warehouse_id,
                "entityType": "labeling_output_pallet",
                "entityId": pallet_ref.id,
                "action": "OUTPUT_PALLET",
                "trackingKey": output["trackingKey"],
                "actorUserId": req.auth.uid,
                "actorRole": actor["role"],
                "correlationId": payload["batchId"],
                "idempotencyKey": payload["idempotencyKey"],
                "quantityDelta": -output["boxes"],
                "occurredAt": now,
                "schemaVersion": 1,
            })
            # The projection cursor points at the LAST ledger event of the key.
            ledger_cursor_by_tracking_key[output["trackingKey"]] = ledger_ref.id

        for tracking_key in tracking_keys:
            projection = projections[tracking_key]
            line = lines[tracking_key].to_dict() or {}
            received_boxes = line.get("returnedBoxes", 0)
            in_labeling_boxes = max(
                0,
                line.get("assignedBoxes", 0) - received_boxes - line.get("approvedLossBoxes", 0),
            )
            transaction.set(batch_ref.collection("projections").document(projection["id"]), {
                "organizationId": ORG_ID,
                "warehouseId": warehouse_id,
                "batchId": payload["batchId"],
                "trackingKey": tracking_key,
                "projectionId": projection["id"],
                "receivedBoxes": received_boxes,
                "inLabelingBoxes": in_labeling_boxes,
                "workedBoxes": projection["workedBoxes"] + requested_by_tracking_key[tracking_key],
                "ledgerCursor": ledger_cursor_by_tracking_key.get(tracking_key),
                "updatedAt": now,
            })

        actual_totals = dict(batch.get("actualTotals") or {})
        actual_totals["output"] = actual_totals.get("output", 0) + total_boxes
        transaction.update(batch_ref, {
            "actualTotals": actual_totals,
            "version": next_version,
            "updatedAt": now,
        })

        result = {
            "batchId": payload["batchId"],
            "correlationId": payload["batchId"],
            "version": next_version,
            "outputPallets": [
                {
                    "outputPalletId": pallet_ref.id,
                    "outputQr": output_qr,
                    "trackingKey": output["trackingKey"],
                    "boxes": output["boxes"],
                    "status": "created",
                    "sourceAllocation": [
                        {
                            "type": "return",
                            "refId": allocation["refId"],
                            "boxes": allocation["boxes"],
                            "trackingKey": output["trackingKey"],
                        }
                        for allocation in output["sourceAllocation"]
                    ],
                }
                for (output, output_qr), pallet_ref in zip(planned, pallet_refs)
            ],
            "idempotent": False,
        }

        transaction.set(operation_ref, {
            "key": payload["idempotencyKey"],
            "kind": CREATE_OUTPUT_PALLETS_KIND,
            "operation": "createOutputPallets",
            "payloadDigest": payload_digest,
            "resourceId": payload["batchId"],
            "result": result,
            "actorUserId": req.auth.uid,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })

        return result, False

    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}


def _reconcile_payload(data):
    return {
        "batchId": _document_id(data.get("batchId"), "batchId"),
        "expectedVersion": _version(data.get("expectedVersion")),
        "idempotencyKey": _idempotency_key(data.get("idempotencyKey")),
    }


def _close_payload(data):
    resolution = data.get("resolution")
    if not isinstance(resolution, dict):
        raise https_fn.HttpsError("invalid-argument", "resolution is invalid")
    resolution_type = resolution.get("type")
    if resolution_type == "reconciled":
        normalized_resolution = {"type": "reconciled"}
    elif resolution_type == "with_discrepancy":
        normalized_resolution = {
            "type": "with_discrepancy",
            "reason": resolution.get("reason"),
            "evidenceRefs": resolution.get("evidenceRefs"),
            "discrepancyIds": resolution.get("discrepancyIds"),
        }
    else:
        raise https_fn.HttpsError("invalid-argument", "resolution is invalid")
    return {
        "batchId": _document_id(data.get("batchId"), "batchId"),
        "expectedVersion": _version(data.get("expectedVersion")),
        "idempotencyKey": _idempotency_key(data.get("idempotencyKey")),
        "resolution": normalized_resolution,
    }


def _check_actor_reconcile(req, db):
    actor = _actor(req, db)
    if actor.get("role") not in RECONCILE_BATCH_ROLES:
        raise https_fn.HttpsError("permission-denied", "Reconcile batch denied")
    return actor


def _check_actor_close(req, db):
    actor = _actor(req, db)
    if actor.get("role") not in CLOSE_BATCH_ROLES:
        raise https_fn.HttpsError("permission-denied", "Close batch denied")
    return actor


def _batch_documents(transaction, batch_ref, batch_id, collection_id, budget):
    query = batch_ref.collection(collection_id).where(
        filter=firestore.FieldFilter("batchId", "==", batch_id)
    )
    remaining = budget.remaining
    if remaining <= 0:
        raise https_fn.HttpsError("resource-exhausted", "Transaction read budget exhausted")
    snapshots = read_documents(transaction, query.limit(remaining))
    budget.used += len(snapshots)
    if len(snapshots) == remaining:
        raise https_fn.HttpsError("resource-exhausted", "Transaction read budget exhausted")
    return snapshots


def _state_quantity(data, field, label):
    value = data.get(field, 0)
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise _error(f"{label} is invalid")
    return value


def _read_labeling_state(transaction, batch_ref, batch_id, budget):
    """Read the authoritative batch quantities before any transaction write."""
    line_snapshots = _batch_documents(transaction, batch_ref, batch_id, "lines", budget)
    assignment_snapshots = _batch_documents(transaction, batch_ref, batch_id, "assignments", budget)
    return_snapshots = _batch_documents(transaction, batch_ref, batch_id, "returns", budget)
    discrepancy_snapshots = _batch_documents(
        transaction, batch_ref, batch_id, "discrepancies", budget
    )
    output_snapshots = _batch_documents(transaction, batch_ref, batch_id, "outputPallets", budget)

    lines = {}
    for snapshot in line_snapshots:
        data = snapshot.to_dict() or {}
        tracking_key = data.get("trackingKey")
        if not isinstance(tracking_key, str) or not tracking_key:
            raise _error("Labeling line trackingKey is invalid")
        if tracking_key in lines:
            raise _error("Labeling line trackingKey is duplicated")
        lines[tracking_key] = snapshot

    def group_by_tracking_key(snapshots, quantity_field, label):
        grouped = {tracking_key: 0 for tracking_key in lines}
        grouped_snapshots = {tracking_key: [] for tracking_key in lines}
        for snapshot in snapshots:
            data = snapshot.to_dict() or {}
            tracking_key = data.get("trackingKey")
            if tracking_key not in lines:
                raise _error(f"{label} trackingKey is not in the batch")
            grouped[tracking_key] += _state_quantity(data, quantity_field, label)
            grouped_snapshots[tracking_key].append(snapshot)
        return grouped, grouped_snapshots

    assigned, assignment_sources = group_by_tracking_key(
        assignment_snapshots, "confirmedBoxes", "Assignment"
    )
    returned, return_sources = group_by_tracking_key(
        return_snapshots, "receivedBoxes", "Return"
    )
    output, output_sources = group_by_tracking_key(
        output_snapshots, "boxes", "Output pallet"
    )

    pending_discrepancies = []
    pending_discrepancy_boxes = {tracking_key: 0 for tracking_key in lines}
    discrepancy_sources = {tracking_key: [] for tracking_key in lines}
    for snapshot in discrepancy_snapshots:
        data = snapshot.to_dict() or {}
        tracking_key = data.get("trackingKey")
        if tracking_key not in lines:
            raise _error("Discrepancy trackingKey is not in the batch")
        boxes = _state_quantity(data, "boxes", "Discrepancy")
        status = data.get("status")
        if status == "pending":
            pending_discrepancies.append(snapshot)
            pending_discrepancy_boxes[tracking_key] += boxes
        discrepancy_sources[tracking_key].append(snapshot)

    metrics = {}
    open_operations = []
    for tracking_key, line_snapshot in lines.items():
        line = line_snapshot.to_dict() or {}
        line_returned = _state_quantity(line, "returnedBoxes", "Labeling line")
        approved_loss = _state_quantity(line, "approvedLossBoxes", "Labeling line")
        pending = assigned[tracking_key] - returned[tracking_key] - approved_loss
        difference = assigned[tracking_key] - approved_loss - output[tracking_key]
        if returned[tracking_key] != line_returned:
            raise _error("Labeling line returnedBoxes does not match returns")
        if pending < 0 or difference < 0 or output[tracking_key] > returned[tracking_key]:
            raise _error("Conservation violated for trackingKey")
        discrepancy_boxes = pending_discrepancy_boxes[tracking_key]
        if discrepancy_boxes > pending:
            raise _error("Discrepancy exceeds the pending balance")
        open_boxes = pending - discrepancy_boxes
        if open_boxes > 0:
            open_operations.append({
                "trackingKey": tracking_key,
                "assignedBoxes": assigned[tracking_key],
                "returnedBoxes": returned[tracking_key],
                "approvedLossBoxes": approved_loss,
                "documentedDiscrepancyBoxes": discrepancy_boxes,
                "openBoxes": open_boxes,
            })
        metrics[tracking_key] = {
            "line": line_snapshot,
            "assignedBoxes": assigned[tracking_key],
            "returnedBoxes": returned[tracking_key],
            "approvedLossBoxes": approved_loss,
            "pendingBoxes": pending,
            "discrepancyBoxes": discrepancy_boxes,
            "outputBoxes": output[tracking_key],
            "differenceBoxes": difference,
            "sourceRefs": [
                snapshot.id
                for snapshot in (
                    assignment_sources[tracking_key]
                    + return_sources[tracking_key]
                    + discrepancy_sources[tracking_key]
                    + output_sources[tracking_key]
                )
            ],
        }

    return {
        "metrics": metrics,
        "openOperations": open_operations,
        "pendingDiscrepancies": pending_discrepancies,
        "assignments": assignment_snapshots,
        "returns": return_snapshots,
        "discrepancies": discrepancy_snapshots,
        "outputPallets": output_snapshots,
    }


def _resolution_evidence(existing, incoming):
    if not isinstance(incoming, list) or not incoming:
        raise _error("Discrepancy evidenceRefs are required")
    if any(
        not isinstance(reference, str) or not reference.strip() or len(reference) > 512
        for reference in incoming
    ):
        raise _error("Discrepancy evidenceRefs are invalid")
    existing_refs = existing if isinstance(existing, list) else []
    return list(dict.fromkeys([*existing_refs, *incoming]))


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def reconcileLabelingBatch(req: https_fn.CallableRequest):
    """Reconcile authoritative batch quantities and advance to reconciling."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    payload = _reconcile_payload(_data(req))
    db = firestore.client()
    actor = _check_actor_reconcile(req, db)
    root = db.collection("organizations").document(ORG_ID)
    batch_ref = root.collection("labelingBatches").document(payload["batchId"])
    operation_ref = root.collection("labelingIdempotency").document(payload["idempotencyKey"])
    payload_digest = _digest(payload)

    @firestore.transactional
    def _transaction(transaction):
        budget = _TransactionReadBudget()
        previous = _budgeted_document(transaction, operation_ref, budget)
        if previous is not None and previous.exists:
            return _operation_result_for(previous, RECONCILE_BATCH_KIND, payload_digest), True

        batch_snapshot = _budgeted_document(transaction, batch_ref, budget)
        if batch_snapshot is None or not batch_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Labeling batch not found")
        batch = batch_snapshot.to_dict() or {}
        warehouse_id = batch.get("warehouseId")
        if (
            batch.get("organizationId") != ORG_ID
            or warehouse_id != PILOT_WAREHOUSE_ID
            or not _warehouse_allowed(actor, warehouse_id)
        ):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
        if batch.get("status") != "in_progress":
            raise _error("Batch is not in progress")
        if batch.get("version") != payload["expectedVersion"]:
            raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")

        state = _read_labeling_state(transaction, batch_ref, payload["batchId"], budget)
        if state["openOperations"]:
            raise _error("Batch has open operations")

        metrics = state["metrics"]

        tracking_key_count = len(metrics)

        # P0: transaction write budget — 2 writes per trackingKey (line + ledger) + 3 fixed
        if len(metrics) > MAX_TRANSACTION_WRITES // 2 - 2:  # 500//2 - 2 = 248
            raise https_fn.HttpsError(
                "resource-exhausted",
                f"Too many trackingKeys ({len(metrics)}) to reconcile atomically"
            )

        now = firestore.SERVER_TIMESTAMP
        next_version = payload["expectedVersion"] + 1
        ledger_collection = batch_ref.collection("ledger")
        audit_ref = root.collection("auditEvents").document()

        for tracking_key in sorted(metrics):
            metric = metrics[tracking_key]
            transaction.update(metric["line"].reference, {
                "assignedBoxes": metric["assignedBoxes"],
                "returnedBoxes": metric["returnedBoxes"],
                "outputBoxes": metric["outputBoxes"],
                "pendingBoxes": metric["pendingBoxes"],
                "differenceBoxes": metric["differenceBoxes"],
                "updatedAt": now,
            })
            ledger_ref = ledger_collection.document()
            transaction.set(ledger_ref, {
                "organizationId": ORG_ID,
                "warehouseId": warehouse_id,
                "entityType": "labeling_batch",
                "entityId": payload["batchId"],
                "action": "RECONCILE",
                "batchId": payload["batchId"],
                "trackingKey": tracking_key,
                "quantityDelta": 0,
                "differenceBoxes": metric["differenceBoxes"],
                "pendingBoxes": metric["pendingBoxes"],
                "actorUserId": req.auth.uid,
                "actorRole": actor["role"],
                "correlationId": payload["batchId"],
                "idempotencyKey": payload["idempotencyKey"],
                "sourceRefs": metric["sourceRefs"],
                "occurredAt": now,
                "schemaVersion": 1,
            })

        actual_totals = {
            "assigned": sum(metric["assignedBoxes"] for metric in metrics.values()),
            "returned": sum(metric["returnedBoxes"] for metric in metrics.values()),
            "loss": sum(metric["approvedLossBoxes"] for metric in metrics.values()),
            "pending": sum(metric["pendingBoxes"] for metric in metrics.values()),
            "output": sum(metric["outputBoxes"] for metric in metrics.values()),
        }
        transaction.update(batch_ref, {
            "status": "reconciling",
            "reconciledAt": now,
            "actualTotals": actual_totals,
            "version": next_version,
            "updatedAt": now,
        })

        result = {
            "batchId": payload["batchId"],
            "correlationId": payload["batchId"],
            "version": next_version,
            "status": "reconciling",
            "lines": [
                {
                    "trackingKey": tracking_key,
                    "assignedBoxes": metrics[tracking_key]["assignedBoxes"],
                    "returnedBoxes": metrics[tracking_key]["returnedBoxes"],
                    "approvedLossBoxes": metrics[tracking_key]["approvedLossBoxes"],
                    "pendingBoxes": metrics[tracking_key]["pendingBoxes"],
                    "discrepancyBoxes": metrics[tracking_key]["discrepancyBoxes"],
                    "outputBoxes": metrics[tracking_key]["outputBoxes"],
                    "differenceBoxes": metrics[tracking_key]["differenceBoxes"],
                }
                for tracking_key in sorted(metrics)
            ],
            "openOperations": [],
            "idempotent": False,
        }

        transaction.set(audit_ref, {
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "entityType": "labeling_batch",
            "entityId": payload["batchId"],
            "action": "RECONCILE",
            "actorUserId": req.auth.uid,
            "actorRole": actor["role"],
            "correlationId": payload["batchId"],
            "idempotencyKey": payload["idempotencyKey"],
            "occurredAt": now,
            "schemaVersion": 1,
        })
        transaction.set(operation_ref, {
            "key": payload["idempotencyKey"],
            "kind": RECONCILE_BATCH_KIND,
            "operation": "reconcileLabelingBatch",
            "payloadDigest": payload_digest,
            "resourceId": payload["batchId"],
            "result": result,
            "actorUserId": req.auth.uid,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })
        return result, False

    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def closeLabelingBatch(req: https_fn.CallableRequest):
    """Close a reconciled batch and publish its authoritative worked projection."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    payload = _close_payload(_data(req))
    db = firestore.client()
    actor = _check_actor_close(req, db)
    root = db.collection("organizations").document(ORG_ID)
    batch_ref = root.collection("labelingBatches").document(payload["batchId"])
    operation_ref = root.collection("labelingIdempotency").document(payload["idempotencyKey"])
    payload_digest = _digest(payload)

    @firestore.transactional
    def _transaction(transaction):
        budget = _TransactionReadBudget()
        previous = _budgeted_document(transaction, operation_ref, budget)
        if previous is not None and previous.exists:
            return _operation_result_for(previous, CLOSE_BATCH_KIND, payload_digest), True
        if payload["resolution"]["type"] == "with_discrepancy":
            actor_role = actor.get("role")
            if actor_role not in APPROVE_DISCREPANCY_ROLES:
                raise https_fn.HttpsError("permission-denied", "Discrepancy approval denied")

        batch_snapshot = _budgeted_document(transaction, batch_ref, budget)
        if batch_snapshot is None or not batch_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Labeling batch not found")
        batch = batch_snapshot.to_dict() or {}
        warehouse_id = batch.get("warehouseId")
        if (
            batch.get("organizationId") != ORG_ID
            or warehouse_id != PILOT_WAREHOUSE_ID
            or not _warehouse_allowed(actor, warehouse_id)
        ):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
        if batch.get("status") != "reconciling":
            raise _error("Batch is not reconciling")
        if batch.get("version") != payload["expectedVersion"]:
            raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")

        state = _read_labeling_state(transaction, batch_ref, payload["batchId"], budget)
        metrics = state["metrics"]
        resolution = payload["resolution"]
        pending_discrepancies = state["pendingDiscrepancies"]
        tracking_key_count = len(metrics)
        # P0: read budget — reconcile reads + N flat projections = 1 + 5*keys + 1*keys = 1 + 6*keys
        # P0: transaction write budget estimation
        discrepancy_count = len(pending_discrepancies)
        output_pallet_count = len(state["outputPallets"])
        # 3 writes per trackingKey (ledger + nested proj + flat proj) + 1 per discrepancy + 1 per outputPallet + 4 fixed
        estimated_writes = (3 * tracking_key_count) + discrepancy_count + output_pallet_count + 4
        if estimated_writes > MAX_TRANSACTION_WRITES:
            raise https_fn.HttpsError(
                "resource-exhausted",
                f"Batch too large to close atomically (est. {estimated_writes} writes, limit {MAX_TRANSACTION_WRITES})"
            )
        # P0: threshold check — only ADMIN/SUPER_ADMIN can approve > threshold
        if payload["resolution"]["type"] == "with_discrepancy":
            actor_role = actor.get("role")
            if actor_role not in {"ADMIN", "SUPER_ADMIN"}:
                for discrepancy_id in resolution.get("discrepancyIds", []):
                    # Find the discrepancy in pending_discrepancies
                    for snapshot in pending_discrepancies:
                        disc = snapshot.to_dict() or {}
                        disc_id = disc.get("discrepancyId") or snapshot.id
                        if disc_id == discrepancy_id:
                            boxes = _state_quantity(disc, "boxes", "Discrepancy")
                            if boxes > DISCREPANCY_APPROVAL_THRESHOLD:
                                raise https_fn.HttpsError(
                                    "permission-denied",
                                    f"Discrepancy approval requires ADMIN/SUPER_ADMIN for >{DISCREPANCY_APPROVAL_THRESHOLD} boxes"
                                )
                            break
        approved_by_key = {
            tracking_key: metric["approvedLossBoxes"]
            for tracking_key, metric in metrics.items()
        }
        approved_discrepancies = []

        if resolution["type"] == "reconciled":
            if pending_discrepancies:
                raise _error("Pending discrepancies must be approved before close")
            if any(metric["differenceBoxes"] != 0 for metric in metrics.values()):
                raise _error("Batch has unresolved differences")
        else:
            reason = resolution.get("reason")
            if not isinstance(reason, str) or not reason.strip() or len(reason) > 1000:
                raise _error("Discrepancy resolution reason is required")
            evidence_refs = _resolution_evidence([], resolution.get("evidenceRefs"))
            discrepancy_ids = resolution.get("discrepancyIds")
            if not isinstance(discrepancy_ids, list) or not discrepancy_ids:
                raise _error("Discrepancy resolution ids are required")
            if any(
                not isinstance(discrepancy_id, str)
                or not discrepancy_id.strip()
                or len(discrepancy_id) > 128
                for discrepancy_id in discrepancy_ids
            ):
                raise _error("Discrepancy resolution ids are invalid")

            selectors = {}
            for snapshot in pending_discrepancies:
                selectors[snapshot.id] = snapshot
                discrepancy_id = (snapshot.to_dict() or {}).get("discrepancyId")
                if isinstance(discrepancy_id, str) and discrepancy_id:
                    selectors[discrepancy_id] = snapshot
            selected = []
            selected_ids = set()
            for discrepancy_id in discrepancy_ids:
                snapshot = selectors.get(discrepancy_id)
                if snapshot is None or snapshot.id in selected_ids:
                    raise _error("Resolution must cover every pending discrepancy")
                selected.append(snapshot)
                selected_ids.add(snapshot.id)
            if selected_ids != {snapshot.id for snapshot in pending_discrepancies}:
                raise _error("Resolution must cover every pending discrepancy")

            for snapshot in selected:
                discrepancy = snapshot.to_dict() or {}
                tracking_key = discrepancy.get("trackingKey")
                boxes = _state_quantity(discrepancy, "boxes", "Discrepancy")
                open_balance = (
                    metrics[tracking_key]["assignedBoxes"]
                    - metrics[tracking_key]["returnedBoxes"]
                    - approved_by_key[tracking_key]
                )
                if boxes > open_balance:
                    raise _error("Discrepancy exceeds the open balance")
                approved_by_key[tracking_key] += boxes
                approved_discrepancies.append((snapshot, discrepancy, reason, evidence_refs))

            for tracking_key, metric in metrics.items():
                final_difference = (
                    metric["assignedBoxes"]
                    - approved_by_key[tracking_key]
                    - metric["outputBoxes"]
                )
                final_pending = (
                    metric["assignedBoxes"]
                    - metric["returnedBoxes"]
                    - approved_by_key[tracking_key]
                )
                if final_difference != 0 or final_pending != 0:
                    raise _error("Batch has unresolved differences")

        for tracking_key, metric in metrics.items():
            final_difference = (
                metric["assignedBoxes"]
                - approved_by_key[tracking_key]
                - metric["outputBoxes"]
            )
            final_pending = (
                metric["assignedBoxes"]
                - metric["returnedBoxes"]
                - approved_by_key[tracking_key]
            )
            if final_difference != 0 or final_pending != 0:
                raise _error("Batch has unresolved differences")

        projection_reads = {}
        # Each tracking key requires one projection read after the five state
        # queries. Reject conservatively before starting that read phase.
        if 1 + 6 * tracking_key_count > MAX_TRANSACTION_READS:
            raise https_fn.HttpsError(
                "resource-exhausted",
                f"Transaction read budget exhausted before projections ({tracking_key_count} projections required)",
            )
        for tracking_key in sorted(metrics):
            projection_id = (
                f"{warehouse_id}_{tracking_key.replace('|', PROJECTION_ID_SEPARATOR)}"
            )
            projection_ref = root.collection("labelingProjections").document(projection_id)
            projection_snapshot = _budgeted_document(transaction, projection_ref, budget)
            projection = {}
            if projection_snapshot is not None and projection_snapshot.exists:
                projection = projection_snapshot.to_dict() or {}
            projection_reads[tracking_key] = {
                "id": projection_id,
                "receivedBoxes": _state_quantity(
                    projection, "receivedBoxes", "Labeling projection"
                ),
                "inLabelingBoxes": _state_quantity(
                    projection, "inLabelingBoxes", "Labeling projection"
                ),
                "workedBoxes": _state_quantity(
                    projection, "workedBoxes", "Labeling projection"
                ),
            }

        now = firestore.SERVER_TIMESTAMP
        next_version = payload["expectedVersion"] + 1
        closed_at = datetime.now(timezone.utc).isoformat()
        final_status = (
            "closed_reconciled"
            if resolution["type"] == "reconciled"
            else "closed_with_discrepancy"
        )
        ledger_collection = batch_ref.collection("ledger")
        audit_ref = root.collection("auditEvents").document()

        for snapshot, discrepancy, reason, evidence_refs in approved_discrepancies:
            transaction.update(snapshot.reference, {
                "status": "approved",
                "approvedBy": req.auth.uid,
                "approvedAt": now,
                "approvedBoxes": discrepancy["boxes"],
                "resolution": reason.strip(),
                "evidenceRefs": _resolution_evidence(
                    discrepancy.get("evidenceRefs"), evidence_refs
                ),
                "updatedAt": now,
            })

        for tracking_key, metric in metrics.items():
            transaction.update(metric["line"].reference, {
                "assignedBoxes": metric["assignedBoxes"],
                "returnedBoxes": metric["returnedBoxes"],
                "approvedLossBoxes": approved_by_key[tracking_key],
                "outputBoxes": metric["outputBoxes"],
                "pendingBoxes": 0,
                "differenceBoxes": 0,
                "updatedAt": now,
            })

        for snapshot in state["outputPallets"]:
            transaction.update(snapshot.reference, {
                "status": "published",
                "publishedAt": now,
                "updatedAt": now,
            })

        output_sources = {}
        for snapshot in state["outputPallets"]:
            tracking_key = (snapshot.to_dict() or {}).get("trackingKey")
            output_sources.setdefault(tracking_key, []).append(snapshot.id)

        projection_results = []
        for tracking_key in sorted(metrics):
            metric = metrics[tracking_key]
            published_boxes = metric["outputBoxes"]
            ledger_ref = ledger_collection.document()
            transaction.set(ledger_ref, {
                "organizationId": ORG_ID,
                "warehouseId": warehouse_id,
                "entityType": "labeling_batch",
                "entityId": payload["batchId"],
                "action": "CLOSE",
                "batchId": payload["batchId"],
                "trackingKey": tracking_key,
                "quantityDelta": published_boxes,
                "quantityKind": "workedBoxes",
                "publishedBoxes": published_boxes,
                "differenceBoxes": 0,
                "actorUserId": req.auth.uid,
                "actorRole": actor["role"],
                "correlationId": payload["batchId"],
                "idempotencyKey": payload["idempotencyKey"],
                "sourceRefs": output_sources.get(tracking_key, []),
                "occurredAt": now,
                "schemaVersion": 1,
            })

            projection = projection_reads[tracking_key]
            remaining = (
                metric["assignedBoxes"]
                - metric["returnedBoxes"]
                - approved_by_key[tracking_key]
            )
            transaction.set(batch_ref.collection("projections").document(projection["id"]), {
                "organizationId": ORG_ID,
                "warehouseId": warehouse_id,
                "batchId": payload["batchId"],
                "trackingKey": tracking_key,
                "projectionId": projection["id"],
                "receivedBoxes": metric["returnedBoxes"],
                "inLabelingBoxes": remaining,
                "workedBoxes": published_boxes,
                "ledgerCursor": ledger_ref.id,
                "updatedAt": now,
            })

            final_worked = projection["workedBoxes"] + published_boxes
            transaction.set(root.collection("labelingProjections").document(projection["id"]), {
                "organizationId": ORG_ID,
                "warehouseId": warehouse_id,
                "batchId": payload["batchId"],
                "trackingKey": tracking_key,
                "projectionId": projection["id"],
                "receivedBoxes": projection["receivedBoxes"] + metric["returnedBoxes"],
                "inLabelingBoxes": projection["inLabelingBoxes"] + remaining,
                "workedBoxes": final_worked,
                "ledgerCursor": ledger_ref.id,
                "lastClosedBatchId": payload["batchId"],
                "updatedAt": now,
            })
            projection_results.append({
                "trackingKey": tracking_key,
                "projectionId": projection["id"],
                "workedBoxes": final_worked,
            })

        actual_totals = {
            "assigned": sum(metric["assignedBoxes"] for metric in metrics.values()),
            "returned": sum(metric["returnedBoxes"] for metric in metrics.values()),
            "loss": sum(approved_by_key.values()),
            "pending": 0,
            "output": sum(metric["outputBoxes"] for metric in metrics.values()),
        }
        transaction.update(batch_ref, {
            "status": final_status,
            "closedAt": now,
            "actualTotals": actual_totals,
            "version": next_version,
            "updatedAt": now,
        })

        result = {
            "batchId": payload["batchId"],
            "correlationId": payload["batchId"],
            "version": next_version,
            "status": final_status,
            "closedAt": closed_at,
            "publishedWorkedBoxes": actual_totals["output"],
            "approvedDiscrepancyIds": sorted(
                snapshot.id for snapshot, _, _, _ in approved_discrepancies
            ),
            "projections": projection_results,
            "idempotent": False,
        }

        transaction.set(audit_ref, {
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "entityType": "labeling_batch",
            "entityId": payload["batchId"],
            "action": "CLOSE",
            "actorUserId": req.auth.uid,
            "actorRole": actor["role"],
            "correlationId": payload["batchId"],
            "idempotencyKey": payload["idempotencyKey"],
            "occurredAt": now,
            "schemaVersion": 1,
        })
        transaction.set(operation_ref, {
            "key": payload["idempotencyKey"],
            "kind": CLOSE_BATCH_KIND,
            "operation": "closeLabelingBatch",
            "payloadDigest": payload_digest,
            "resourceId": payload["batchId"],
            "result": result,
            "actorUserId": req.auth.uid,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })
        return result, False

    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}


def _cancel_payload(data):
    payload = {}
    payload["batchId"] = _document_id(data.get("batchId"), "batchId")
    payload["expectedVersion"] = _version(data.get("expectedVersion"))
    payload["idempotencyKey"] = _idempotency_key(data.get("idempotencyKey"))
    payload["reason"] = _string(data.get("reason"), "reason", 1000)
    return payload


def _resolve_discrepancy_payload(data):
    payload = {}
    payload["batchId"] = _document_id(data.get("batchId"), "batchId")
    payload["discrepancyId"] = _document_id(data.get("discrepancyId"), "discrepancyId")
    payload["expectedVersion"] = _version(data.get("expectedVersion"))
    payload["idempotencyKey"] = _idempotency_key(data.get("idempotencyKey"))
    payload["action"] = _string(data.get("action"), "action", 32)  # "approve" or "reject"
    if "resolution" in data:
        payload["resolution"] = _string(data.get("resolution"), "resolution", 1000)
    if "evidenceRefs" in data:
        payload["evidenceRefs"] = data.get("evidenceRefs")
        if not isinstance(payload["evidenceRefs"], list):
            raise https_fn.HttpsError("invalid-argument", "evidenceRefs must be a list")
    if "approvedBoxes" in data:
        payload["approvedBoxes"] = _nonnegative_int(data.get("approvedBoxes"), "approvedBoxes")
    if "rejectionReason" in data:
        payload["rejectionReason"] = _string(data.get("rejectionReason"), "rejectionReason", 1000)
    return payload


def _check_actor_resolve(req, db):
    actor = _actor(req, db)
    if actor.get("role") not in RESOLVE_DISCREPANCY_ROLES:
        raise https_fn.HttpsError("permission-denied", "Resolve discrepancy denied")
    return actor


def _operation_result_resolve(snapshot, digest):
    return _operation_result_for(snapshot, RESOLVE_DISCREPANCY_KIND, digest)


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def resolveDiscrepancy(req: https_fn.CallableRequest):
    """Approve or reject a labeling discrepancy."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    payload = _resolve_discrepancy_payload(_data(req))
    db = firestore.client()
    actor = _check_actor_resolve(req, db)
    root = db.collection("organizations").document(ORG_ID)
    batch_ref = root.collection("labelingBatches").document(payload["batchId"])
    operation_ref = root.collection("labelingIdempotency").document(payload["idempotencyKey"])
    discrepancy_ref = batch_ref.collection("discrepancies").document(payload["discrepancyId"])
    payload_digest = _digest(payload)

    @firestore.transactional
    def _transaction(transaction):
        transaction = _BudgetedTransaction(transaction)
        previous = read_document(transaction, operation_ref)
        if previous is not None and previous.exists:
            return _operation_result_resolve(previous, payload_digest), True

        # Read discrepancy
        discrepancy_snapshot = read_document(transaction, discrepancy_ref)
        if discrepancy_snapshot is None or not discrepancy_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Discrepancy not found")
        discrepancy = discrepancy_snapshot.to_dict() or {}
        if discrepancy.get("status") != "pending":
            raise _error("Discrepancy already resolved")

        # Read batch to verify version and get warehouse
        batch_snapshot = read_document(transaction, batch_ref)
        if batch_snapshot is None or not batch_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Labeling batch not found")
        batch = batch_snapshot.to_dict() or {}
        if batch.get("version") != payload["expectedVersion"]:
            raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")

        warehouse_id = batch.get("warehouseId")
        if not _warehouse_allowed(_actor(req, db), warehouse_id):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")

        action = payload["action"]
        now = firestore.SERVER_TIMESTAMP

        if action == "approve":
            if "resolution" not in payload or not payload["resolution"].strip():
                raise _error("Resolution text is required for approval")
            if "approvedBoxes" not in payload:
                raise _error("approvedBoxes is required for approval")
            approved_boxes = payload["approvedBoxes"]
            discrepancy_boxes = discrepancy.get("boxes", 0)
            if approved_boxes < 0 or approved_boxes > discrepancy_boxes:
                raise _error("approvedBoxes must be between 0 and discrepancy boxes")

            # Update discrepancy
            transaction.update(discrepancy_ref, {
                "status": "approved",
                "approvedBy": req.auth.uid,
                "approvedAt": now,
                "approvedBoxes": approved_boxes,
                "resolution": payload["resolution"].strip(),
                "evidenceRefs": payload.get("evidenceRefs", []),
                "updatedAt": now,
            })

        elif action == "reject":
            if "rejectionReason" not in payload or not payload["rejectionReason"].strip():
                raise _error("Rejection reason is required")
            # Update discrepancy
            transaction.update(discrepancy_ref, {
                "status": "rejected",
                "approvedBy": req.auth.uid,
                "approvedAt": now,
                "approvedBoxes": 0,
                "resolution": "Rejected: " + payload["rejectionReason"].strip(),
                "evidenceRefs": [],
                "updatedAt": now,
            })

        else:
            raise _error("Invalid action. Must be 'approve' or 'reject'")

        # Create ledger event for resolution
        ledger_ref = batch_ref.collection("ledger").document()
        transaction.set(ledger_ref, {
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "entityType": "labeling_discrepancy",
            "entityId": payload["discrepancyId"],
            "action": "RESOLVE_" + action.upper(),
            "actorUserId": req.auth.uid,
            "actorRole": _actor(req, db).get("role"),
            "correlationId": payload["batchId"],
            "idempotencyKey": payload["idempotencyKey"],
            "quantityDelta": 0,
            "occurredAt": now,
            "schemaVersion": 1,
        })

        transaction.set(operation_ref, {
            "key": payload["idempotencyKey"],
            "kind": RESOLVE_DISCREPANCY_KIND,
            "operation": "resolveDiscrepancy",
            "payloadDigest": payload_digest,
            "resourceId": payload["discrepancyId"],
            "result": {
                "batchId": payload["batchId"],
                "discrepancyId": payload["discrepancyId"],
                "action": action,
                "status": "approved" if action == "approve" else "rejected",
                "approvedBoxes": payload.get("approvedBoxes", 0),
            },
            "actorUserId": req.auth.uid,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })

        return {
            "batchId": payload["batchId"],
            "discrepancyId": payload["discrepancyId"],
            "action": action,
            "status": "approved" if action == "approve" else "rejected",
            "approvedBoxes": payload.get("approvedBoxes", 0),
        }, False

    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}


def _dashboard_payload(data):
    payload = {}
    payload["warehouseId"] = _canonical_warehouse_id(_document_id(data.get("warehouseId"), "warehouseId"))
    payload["pageSize"] = _positive_int(data.get("pageSize", 20), "pageSize", 100)
    if "cursor" in data and data["cursor"] is not None:
        payload["cursor"] = _string(data.get("cursor"), "cursor", 512)
    if "status" in data and data["status"] is not None:
        payload["status"] = _string(data.get("status"), "status", 32)
    if "createdAtStart" in data and data["createdAtStart"] is not None:
        payload["createdAtStart"] = _iso_datetime(
            _iso_date(data.get("createdAtStart"), "createdAtStart")
        )
    if "createdAtEnd" in data and data["createdAtEnd"] is not None:
        payload["createdAtEnd"] = _iso_datetime(
            _iso_date(data.get("createdAtEnd"), "createdAtEnd"), end_of_day=True
        )
    return payload


def generateCreditNote(data):
    """Generate a credit note for supplier discrepancies.
    
    Only generates when:
    - reason in SUPPLIER_CREDIT_ELIGIBLE
    - discrepancy is approved
    - Creates one note per call (idempotent by design)
    """
    if data.get("action") != "generate":
        raise https_fn.HttpsError("invalid-argument", "Action must be 'generate'")
    
    batch_id = _document_id(data.get("batchId"), "batchId")
    discrepancy_id = _document_id(data.get("discrepancyId"), "discrepancyId")
    reason = data.get("reason", "")
    
    # Verify the reason is eligible
    if reason not in SUPPLIER_CREDIT_ELIGIBLE:
        raise https_fn.HttpsError(
            "invalid-argument",
            f"Credit note not eligible for reason: {reason}",
        )
    
    # Verify the discrepancy exists and is approved
    db = firestore.client()
    org_ref = db.collection("organizations").document(ORG_ID)
    discrepancy_ref = org_ref.collection("labelingBatches").document(batch_id).collection("discrepancies").document(discrepancy_id)
    discrepancy_snapshot = db.document(discrepancy_ref.path).get()
    if not discrepancy_snapshot.exists:
        raise https_fn.HttpsError("not-found", "Discrepancy not found")
    
    discrepancy = discrepancy_snapshot.to_dict() or {}
    if discrepancy.get("status") != "approved":
        raise https_fn.HttpsError(
            "failed-precondition", "Discrepancy must be approved first"
        )
    
    if discrepancy.get("reason") not in SUPPLIER_CREDIT_ELIGIBLE:
        raise https_fn.HttpsError(
            "invalid-argument",
            "Discrepancy reason not eligible for credit note",
        )
    
    # Generate credit note
    now = datetime.now(timezone.utc).isoformat()
    credit_note_id = str(uuid4())
    
    credit_note = {
        "creditNoteId": credit_note_id,
        "batchId": batch_id,
        "discrepancyId": discrepancy_id,
        "reason": reason,
        "approvedBoxes": discrepancy.get("approvedBoxes", 0),
        "approvedBy": discrepancy.get("approvedBy"),
        "approvedAt": discrepancy.get("approvedAt"),
        "status": "pending",
        "createdAt": now,
    }
    
    # Save to Firestore in organizations/{org}/credit_notes collection
    credit_note_ref = org_ref.collection("credit_notes").document(credit_note_id)
    db.run_transaction(lambda transaction: transaction.set(credit_note_ref, credit_note))
    
    # TODO: Integrate with supplier notification system
    
    return {
        "creditNoteId": credit_note_id,
        "batchId": batch_id,
        "discrepancyId": discrepancy_id,
        "reason": reason,
        "approvedBoxes": discrepancy.get("approvedBoxes", 0),
        "status": "pending",
        "createdAt": now,
    }, False


def _iso_datetime(value, end_of_day=False):
    """Convert a validated ISO date string to a UTC datetime for timestamp filters."""
    from datetime import date, datetime, timezone
    day = date.fromisoformat(value)
    if end_of_day:
        return datetime(day.year, day.month, day.day, 23, 59, 59, 999999, tzinfo=timezone.utc)
    return datetime(day.year, day.month, day.day, tzinfo=timezone.utc)


def _iso_timestamp(value):
    """Serialize a stored timestamp (datetime/Timestamp) as ISO-8601 text."""
    if value is None:
        return None
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return value


def _iso_datetime(value, end_of_day=False):
    """Convert a validated ISO date string to a UTC datetime for timestamp filters.

    Firestore compares timestamp fields against timestamp values only; a bare
    date string would be rejected server-side. The end bound is inclusive for
    the whole day.
    """
    day = date.fromisoformat(value)
    if end_of_day:
        return datetime(day.year, day.month, day.day, 23, 59, 59, 999999, tzinfo=timezone.utc)
    return datetime(day.year, day.month, day.day, tzinfo=timezone.utc)


def _iso_timestamp(value):
    """Serialize a stored timestamp (datetime/Timestamp) as ISO-8601 text."""
    if value is None:
        return None
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return value


def _check_actor_cancel(req, db):
    actor = _actor(req, db)
    if actor.get("role") not in CANCEL_BATCH_ROLES:
        raise https_fn.HttpsError("permission-denied", "Cancel batch denied")
    return actor


def _check_actor_dashboard(req, db, warehouse_id):
    actor = _actor(req, db)
    if actor.get("role") not in DASHBOARD_ROLES:
        raise https_fn.HttpsError("permission-denied", "Dashboard access denied")
    # Dashboard queries are deliberately warehouse-filtered.  A dashboard
    # member may ask for another warehouse, but receives an empty page rather
    # than a permission error; the query itself never exposes other data.
    return actor


def _operation_result_cancel(snapshot, digest):
    return _operation_result_for(snapshot, CANCEL_BATCH_KIND, digest)


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def cancelLabelingBatch(req: https_fn.CallableRequest):
    """Cancel a labeling batch (with or without reversal)."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    payload = _cancel_payload(_data(req))
    db = firestore.client()
    actor = _check_actor_cancel(req, db)
    root = db.collection("organizations").document(ORG_ID)
    batch_ref = root.collection("labelingBatches").document(payload["batchId"])
    operation_ref = root.collection("labelingIdempotency").document(payload["idempotencyKey"])
    payload_digest = _digest(payload)

    @firestore.transactional
    def _transaction(transaction):
        transaction = _BudgetedTransaction(transaction)
        previous = read_document(transaction, operation_ref)
        if previous is not None and previous.exists:
            return _operation_result_cancel(previous, payload_digest), True

        batch_snapshot = read_document(transaction, batch_ref)
        if batch_snapshot is None or not batch_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Labeling batch not found")
        batch = batch_snapshot.to_dict() or {}
        warehouse_id = batch.get("warehouseId")
        if (
            batch.get("organizationId") != ORG_ID
            or warehouse_id != PILOT_WAREHOUSE_ID
            or not _warehouse_allowed(actor, warehouse_id)
        ):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")

        status = batch.get("status")
        if status in ("cancelled", "cancelled_with_reversal", "closed_reconciled", "closed_with_discrepancy"):
            raise https_fn.HttpsError("failed-precondition", "Batch is in a terminal state and cannot be cancelled")

        if status not in ("draft", "planned", "in_progress", "reconciling"):
            raise https_fn.HttpsError("failed-precondition", f"Batch status '{status}' is not cancellable")

        # For "planned" status, batch must have been properly planned (has lines, no assignments yet)
        if status == "planned":
            actual_totals = batch.get("actualTotals", {})
            if actual_totals.get("assigned", 0) > 0:
                raise https_fn.HttpsError(
                    "failed-precondition",
                    "Batch cannot be cancelled: assignments recorded while status is 'planned'; use in_progress status",
                )

        if batch.get("version") != payload["expectedVersion"]:
            raise https_fn.HttpsError("aborted", "VERSION_CONFLICT")

        # Validate reason field - reject / and \ characters
        if "/" in payload["reason"] or "\\" in payload["reason"]:
            raise https_fn.HttpsError("invalid-argument", "Reason contains invalid characters")

        now = firestore.SERVER_TIMESTAMP
        cancelled_at_iso = datetime.now(timezone.utc).isoformat()
        next_version = payload["expectedVersion"] + 1
        # Check for actual movements using batch document totals (fast path)
        actual_totals = batch.get("actualTotals", {})
        has_movements = (
            actual_totals.get("assigned", 0) > 0
            or actual_totals.get("returned", 0) > 0
            or actual_totals.get("output", 0) > 0
            or actual_totals.get("loss", 0) > 0
        )

        if has_movements:
            final_status = "cancelled_with_reversal"
            # Read state to create reversals
            state = _read_labeling_state(transaction, batch_ref, payload["batchId"], transaction.budget)
            reversal_events = []

            # Cancel assignments
            for assignment_snapshot in state["assignments"]:
                assignment_ref = assignment_snapshot.reference
                assignment_data = assignment_snapshot.to_dict() or {}
                confirmed = assignment_data.get("confirmedBoxes", 0)
                transaction.update(assignment_ref, {
                    "status": "cancelled",
                    "updatedAt": firestore.SERVER_TIMESTAMP,
                })
                # Create reversal ledger event
                ledger_ref = batch_ref.collection("ledger").document()
                transaction.set(ledger_ref, {
                    "organizationId": ORG_ID,
                    "warehouseId": warehouse_id,
                    "entityType": "labeling_assignment",
                    "entityId": assignment_snapshot.id,
                    "action": "CANCEL",
                    "batchId": payload["batchId"],
                    "trackingKey": assignment_data.get("trackingKey"),
                    "quantityDelta": -confirmed,
                    "actorUserId": req.auth.uid,
                    "actorRole": actor["role"],
                    "correlationId": payload["batchId"],
                    "idempotencyKey": payload["idempotencyKey"],
                    "occurredAt": firestore.SERVER_TIMESTAMP,
                    "schemaVersion": 1,
                })
                reversal_events.append(ledger_ref.id)

            # Cancel returns
            for return_snapshot in state["returns"]:
                return_ref = return_snapshot.reference
                transaction.update(return_ref, {
                    "status": "cancelled",
                    "updatedAt": firestore.SERVER_TIMESTAMP,
                })

            # Cancel output pallets
            for output_snapshot in state["outputPallets"]:
                output_ref = output_snapshot.reference
                transaction.update(output_ref, {
                    "status": "cancelled",
                    "updatedAt": firestore.SERVER_TIMESTAMP,
                })

            # Cancel discrepancies
            for discrepancy_snapshot in state["discrepancies"]:
                discrepancy_ref = discrepancy_snapshot.reference
                transaction.update(discrepancy_ref, {
                    "status": "cancelled",
                    "updatedAt": firestore.SERVER_TIMESTAMP,
                })
            final_status = "cancelled_with_reversal"
        else:
            final_status = "cancelled"

        transaction.update(batch_ref, {
            "status": final_status,
            "version": next_version,
            "cancelledAt": now,
            "updatedAt": now,
        })

        result = {
            "batchId": payload["batchId"],
            "correlationId": payload["batchId"],
            "version": next_version,
            "status": final_status,
            "cancelledAt": datetime.now(timezone.utc).isoformat(),
            "idempotent": False,
        }
        if has_movements:
            result["reversalEvents"] = reversal_events

        audit_ref = root.collection("auditEvents").document()
        transaction.set(audit_ref, {
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "entityType": "labeling_batch",
            "entityId": payload["batchId"],
            "action": "CANCEL",
            "actorUserId": req.auth.uid,
            "actorRole": actor["role"],
            "correlationId": payload["batchId"],
            "idempotencyKey": payload["idempotencyKey"],
            "occurredAt": now,
            "schemaVersion": 1,
        })
        transaction.set(operation_ref, {
            "key": payload["idempotencyKey"],
            "kind": CANCEL_BATCH_KIND,
            "operation": "cancelLabelingBatch",
            "payloadDigest": payload_digest,
            "resourceId": payload["batchId"],
            "result": result,
            "actorUserId": req.auth.uid,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })
        return result, False

    result, idempotent = _transaction(db.transaction())
    return {**result, "idempotent": idempotent}


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def getLabelingBatchDashboard(req: https_fn.CallableRequest):
    """Get paginated dashboard of labeling batches for a warehouse."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    raw_data = _data(req)
    payload = _dashboard_payload(raw_data)
    db = firestore.client()
    actor = _check_actor_dashboard(req, db, payload["warehouseId"])

    # Build query with filters
    query = db.collection("organizations").document(ORG_ID).collection("labelingBatches")

    # Filter by warehouse
    query = query.where(filter=firestore.FieldFilter("warehouseId", "==", payload["warehouseId"]))

    if "status" in payload:
        query = query.where(filter=firestore.FieldFilter("status", "==", payload["status"]))

    if "createdAtStart" in payload:
        query = query.where(filter=firestore.FieldFilter("createdAt", ">=", payload["createdAtStart"]))

    if "createdAtEnd" in payload:
        query = query.where(filter=firestore.FieldFilter("createdAt", "<=", payload["createdAtEnd"]))

    # Order by createdAt descending for stable pagination
    query = query.order_by("createdAt", direction=firestore.Query.DESCENDING)

    # Apply cursor if provided
    if "cursor" in payload and payload["cursor"]:
        cursor_doc = db.collection("organizations").document(ORG_ID).collection("labelingBatches").document(payload["cursor"]).get()
        if cursor_doc.exists:
            query = query.start_after(cursor_doc)

    # Apply page limit + 1 to detect if there's a next page
    page_size = min(payload["pageSize"], 100)
    query = query.limit(page_size + 1)

    snapshots = query.get()

    batches = []
    for snap in snapshots[:page_size]:
        data = snap.to_dict() or {}
        batches.append({
            "batchId": snap.id,
            "status": data.get("status"),
            "version": data.get("version"),
            "estimatedTotals": data.get("estimatedTotals"),
            "actualTotals": data.get("actualTotals"),
            "labelingCompanyId": data.get("labelingCompanyId"),
            "labelingCompanyName": data.get("labelingCompanyName"),
            "scheduledDate": data.get("scheduledDate"),
            "estimatedDeliveryTime": data.get("estimatedDeliveryTime"),
            "receiverName": data.get("receiverName"),
            "deliveredByName": data.get("deliveredByName"),
            "createdAt": _iso_timestamp(data.get("createdAt")),
            "updatedAt": _iso_timestamp(data.get("updatedAt")),
        })

    # The cursor must be the last returned document so start_after resumes
    # without skipping the first document of the next page.
    next_cursor = batches[-1]["batchId"] if len(snapshots) > page_size and batches else None

    result = {
        "batches": batches,
        "nextCursor": next_cursor,
    }
    return result



@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True, memory=1024, cpu=0.5, concurrency=1)
def getLabelingBatchDetail(req: https_fn.CallableRequest):
    """Get detailed labeling batch information with paginated collections.
    
    Returns batch detail including lines, assignments, returns, outputPallets,
    and discrepancies with collection-specific cursors for pagination.
    """
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    data = req.data or {}
    batch_id = data.get("batchId")
    page_size = data.get("pageSize", 20)
    cursors = data.get("cursors", {})
    
    if not isinstance(batch_id, str) or not batch_id:
        raise https_fn.HttpsError("invalid-argument", "batchId is required")
    if not isinstance(page_size, int) or page_size < 1 or page_size > 100:
        raise https_fn.HttpsError("invalid-argument", "pageSize must be between 1 and 100")
    
    db = firestore.client()
    uid = req.auth.uid
    batch_ref = db.document(f"organizations/{ORG_ID}/labelingBatches/{batch_id}")
    
    @firestore.transactional
    def _read_batch(transaction):
        batch_snapshot = read_document(transaction, batch_ref)
        if batch_snapshot is None or not batch_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Batch not found")
        batch = batch_snapshot.to_dict() or {}
        if batch.get("organizationId") != ORG_ID:
            raise https_fn.HttpsError("permission-denied", "Batch belongs to another organization")
        return batch
    
    batch = _read_batch(db.transaction())
    
    # Build base query for each subcollection
    base_path = f"organizations/{ORG_ID}/labelingBatches/{batch_id}"
    
    def query_collection(coll_id, cursor):
        coll_ref = db.collection(f"{base_path}/{coll_id}")
        if cursor:
            coll_ref = coll_ref.start_after({'batchId': cursor})
        return coll_ref.order_by('batchId').limit(page_size + 1)
    
    # Fetch all collections with their cursors
    lines_cursor = cursors.get('lines')
    assignments_cursor = cursors.get('assignments')
    returns_cursor = cursors.get('returns')
    output_pallets_cursor = cursors.get('outputPallets')
    discrepancies_cursor = cursors.get('discrepancies')
    
    lines_snapshots = list(query_collection('lines', lines_cursor).get())
    assignments_snapshots = list(query_collection('assignments', assignments_cursor).get())
    returns_snapshots = list(query_collection('returns', returns_cursor).get())
    output_pallets_snapshots = list(query_collection('outputPallets', output_pallets_cursor).get())
    discrepancies_snapshots = list(query_collection('discrepancies', discrepancies_cursor).get())
    
    def process_snapshots(snapshots, extra_fields=None):
        result = []
        for snap in snapshots[:page_size]:
            doc = snap.to_dict() or {}
            item = {
                'id': snap.id,
                **doc,
            }
            if extra_fields:
                for field in extra_fields:
                    if field in doc:
                        item[field] = doc[field]
            result.append(item)
        next_cursor = snapshots[page_size].id if len(snapshots) > page_size else None
        return result, next_cursor
    
    lines, lines_next = process_snapshots(lines_snapshots, ['trackingKey', 'assignedBoxes', 'returnedBoxes', 'approvedLossBoxes', 'estimatedBoxes', 'estimatedPallets', 'sourcePallets'])
    assignments, assignments_next = process_snapshots(assignments_snapshots, ['trackingKey', 'confirmedBoxes', 'returnedBoxes', 'status', 'createdAt'])
    returns, returns_next = process_snapshots(returns_snapshots)
    output_pallets, output_pallets_next = process_snapshots(output_pallets_snapshots)
    discrepancies, discrepancies_next = process_snapshots(discrepancies_snapshots)
    
    return {
        'batch': {
            'batchId': batch_id,
            'warehouseId': batch.get('warehouseId'),
            'status': batch.get('status'),
            'version': batch.get('version', 0),
            'actualTotals': batch.get('actualTotals', {}),
            'scheduledDate': batch.get('scheduledDate', ''),
            'estimatedDeliveryTime': batch.get('estimatedDeliveryTime', ''),
            'sourceQr': batch.get('sourceQr', ''),
            'labelingCompanyName': batch.get('labelingCompanyName', ''),
            'receiverName': batch.get('receiverName', ''),
            'deliveredByName': batch.get('deliveredByName', ''),
        } if batch else None,
        'version': batch.get('version', 0),
        'cursors': {
            'lines': lines_next,
            'assignments': assignments_next,
            'returns': returns_next,
            'outputPallets': output_pallets_next,
            'discrepancies': discrepancies_next,
        },
        'lines': lines,
        'assignments': assignments,
        'returns': returns,
        'outputPallets': output_pallets,
        'discrepancies': discrepancies,
    }


