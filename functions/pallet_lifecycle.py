"""Server-authoritative, inventory-neutral pallet status transitions."""

from firebase_admin import firestore
from firebase_functions import https_fn

from http_cors import CORS_OPTS
from rbac import ORG_ID, _actor, _warehouse_allowed

STATUS_EDGES = {
    ("RECEIVED", "IN_LABELING"),
    ("STORED", "IN_LABELING"),
    ("RECEIVED", "DAMAGED"),
    ("STORED", "DAMAGED"),
    ("IN_LABELING", "LABELED"),
}


def _transition_allowed(expected_status, target_status):
    return (expected_status, target_status) in STATUS_EDGES


def _validate_pallet_transition(pallet, expected_status, target_status, warehouse_id):
    if pallet.get("warehouseId") != warehouse_id or pallet.get("organizationId") != ORG_ID:
        raise https_fn.HttpsError("permission-denied", "Pallet scope does not match")
    if pallet.get("shipmentId"):
        raise https_fn.HttpsError("failed-precondition", "Pallet is already assigned to a shipment")
    if pallet.get("status") != expected_status:
        raise https_fn.HttpsError("aborted", "Pallet status changed; scan again")
    if not _transition_allowed(expected_status, target_status):
        raise https_fn.HttpsError("invalid-argument", "Unsupported pallet status transition")


def _status_update(target_status):
    # Status-only lifecycle: inventory, lots and movements are never touched.
    return {"status": target_status, "updatedAt": firestore.SERVER_TIMESTAMP}


def _required_string(data, key):
    value = data.get(key)
    if not isinstance(value, str) or not value.strip() or len(value) > 128 or "/" in value:
        raise https_fn.HttpsError("invalid-argument", f"{key} is invalid")
    return value.strip()


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def transition_pallet_lifecycle(req: https_fn.CallableRequest):
    """Change only status and updatedAt, after exact QR, scope and CAS checks."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    data = req.data if isinstance(req.data, dict) else {}
    qr_identifier = _required_string(data, "qrIdentifier")
    warehouse_id = _required_string(data, "warehouseId")
    expected_status = _required_string(data, "expectedStatus")
    target_status = _required_string(data, "targetStatus")
    if not _transition_allowed(expected_status, target_status):
        raise https_fn.HttpsError("invalid-argument", "Unsupported pallet status transition")

    db = firestore.client()
    actor = _actor(req, db)
    if not _warehouse_allowed(actor, warehouse_id):
        raise https_fn.HttpsError("permission-denied", "Warehouse access denied")

    matches_query = (
        db.collection_group("pallets")
        .where(filter=firestore.FieldFilter("qrIdentifier", "==", qr_identifier))
        .where(filter=firestore.FieldFilter("warehouseId", "==", warehouse_id))
        .limit(2)
    )

    @firestore.transactional
    def _transaction(transaction):
        matches = list(transaction.get(matches_query))
        if len(matches) != 1:
            raise https_fn.HttpsError("failed-precondition", "Pallet QR is missing or ambiguous")
        snapshot = matches[0]
        pallet = snapshot.to_dict() or {}
        _validate_pallet_transition(pallet, expected_status, target_status, warehouse_id)
        if pallet.get("qrIdentifier") != qr_identifier:
            raise https_fn.HttpsError("permission-denied", "Pallet QR does not match")
        transaction.update(snapshot.reference, _status_update(target_status))
        return {"qrIdentifier": qr_identifier, "warehouseId": warehouse_id, "status": target_status}

    return _transaction(db.transaction())
