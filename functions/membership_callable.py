"""Callable to provision membership for existing users who lack one."""

from firebase_admin import firestore
from firebase_functions import https_fn

ORG_ID = "org_exepa_001"
DEFAULT_WAREHOUSE_IDS = ["wh_tehuacan_1", "wh_tehuacan_2"]


@https_fn.on_call(region="us-central1")
def provision_membership_for_user(req: https_fn.CallableRequest) -> dict:
    """Create default membership for the calling user if missing.

    Only creates if document doesn't exist. Returns status.
    """
    if not req.auth:
        raise https_fn.HttpsError(
            "unauthenticated", "User must be authenticated"
        )

    uid = req.auth.uid
    reference = firestore.client().document(f"organizations/{ORG_ID}/users/{uid}")

    # Check if already exists
    doc_snapshot = reference.get()
    if doc_snapshot.exists:
        return {"status": "existing"}

    membership = {
        "userId": uid,
        "organizationId": ORG_ID,
        "role": "ALMACENISTA",
        "status": "ACTIVE",
        "warehouseId": None,
        "warehouseIds": DEFAULT_WAREHOUSE_IDS,
        "createdAt": firestore.SERVER_TIMESTAMP,
    }

    reference.set(membership)
    return {"status": "created"}