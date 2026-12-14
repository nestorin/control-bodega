"""Authoritative shipment confirmation transaction for Firestore."""
from hashlib import sha256
import json
from datetime import datetime, timezone
from firebase_functions import https_fn
from firebase_admin import firestore, get_app, initialize_app

from firestore_transactions import read_document, read_documents
from http_cors import CORS_OPTS
from rbac import _warehouse_allowed

try:
    get_app()
except ValueError:
    initialize_app()

ORG_ID = "org_exepa_001"
WAREHOUSE_IDS = {"wh_tehuacan_1", "wh_tehuacan_2"}
WAREHOUSE_ALIASES = {
    "wh_tehuacan_1": {"wh_tehuacan_1", "Tehuacan-1", "ALM-001", "almacen-001", "warehouse-1"},
    "wh_tehuacan_2": {"wh_tehuacan_2", "Tehuacan-2", "ALM-002", "almacen-002", "warehouse-2"},
}
# SUPER_ADMIN is a real Firestore membership role: firestore.rules grants it the
# same authority as ADMIN, receptions.py already accepts it, and production
# memberships carry it.
ALLOWED_ROLES = {
    "OPERATOR", "SUPERVISOR", "AUDITOR", "ADMIN", "SUPER_ADMIN",
    "AUXILIAR_ALMACENISTA", "ALMACENISTA", "GERENTE_ALMACEN",
}

# The evidence slots a shipment accepts. An incremental patch may carry any
# subset of them, but never a slot outside this set.
SHIPMENT_EVIDENCE_SLOTS = frozenset({
    "loadedTrailer",
    "trailerBox",
    "internalSeal",
    "externalSeal",
    "signedDocument",
    "invoice",
    "carrier",
})
# `carrier` holds the carrier name, not a storage path. Every other slot holds
# one (or a list of) storage paths under the shipment's own warehouse.
SHIPMENT_EVIDENCE_PATH_SLOTS = frozenset(SHIPMENT_EVIDENCE_SLOTS - {"carrier"})


def _shipment_evidence_payload_digest(
    shipment_id: str, evidence: dict, clear_evidence: bool, metadata: dict
) -> str:
    """Bind an idempotency key to the complete evidence mutation payload."""
    payload = {
        "shipmentId": shipment_id,
        "evidencePhotos": evidence,
        "clearEvidence": clear_evidence,
        "evidenceMetadata": metadata,
    }
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return sha256(encoded.encode("utf-8")).hexdigest()

def _error(message: str) -> https_fn.HttpsError:
    return https_fn.HttpsError("failed-precondition", message)


def _validate_requested_box_totals(requested_by_product: dict, scanned_by_product: dict, missing_products: set) -> None:
    """Require requested and physically scanned box totals to match per product."""
    for product_id, requested in requested_by_product.items():
        scanned = scanned_by_product.get(product_id, 0)
        if product_id in missing_products:
            raise _error(
                f"Product {product_id}: cantidad de cajas solicitada no definida. "
                "Actualizá el embarque para declarar las cajas solicitadas."
            )
        if requested != scanned:
            diff = scanned - requested
            raise _error(
                f"Product {product_id}: solicitadas {requested} cajas, "
                f"escaneadas {scanned} cajas (diferencia {diff:+d}). "
                "Corregí el plan o escaneá las tarimas correctas antes de cerrar."
            )


def _shipment_evidence_prefix(warehouse_id: str, shipment_id: str) -> str:
    return f"organizations/{ORG_ID}/warehouses/{warehouse_id}/shipments/{shipment_id}/evidence/"


def _validate_shipment_evidence_patch(evidence: dict, shipment_id: str, warehouse_id: str, *, allow_removal: bool = False) -> None:
    """Validate an INCREMENTAL evidence patch.

    Only the slots present in the patch are validated: the shipment may still
    be missing the rest of its evidence while it is being prepared. The
    completeness of the whole set is the completion operation's business
    (`_validate_shipment_evidence`).
    """
    unknown = sorted(set(evidence) - SHIPMENT_EVIDENCE_SLOTS)
    if unknown:
        raise _error(f"Shipment evidence slot is not supported: {unknown[0]}")
    if not evidence:
        raise _error("Shipment evidence patch is empty")

    prefix = _shipment_evidence_prefix(warehouse_id, shipment_id)
    for field, value in evidence.items():
        if value is None:
            if allow_removal:
                continue
            raise _error("Only administrators may remove shipment evidence")
        if field == "loadedTrailer":
            if (
                not isinstance(value, list)
                or not value
                or any(not isinstance(path, str) or not path for path in value)
            ):
                raise _error("Loaded trailer evidence is required")
            paths = list(value)
        else:
            if not isinstance(value, str) or not value:
                raise _error(f"Shipment evidence slot {field} is invalid")
            paths = [value] if field in SHIPMENT_EVIDENCE_PATH_SLOTS else []
        if any(not path.startswith(prefix) or path.startswith("blob:") for path in paths):
            raise _error("Shipment evidence path is invalid")


def _lot_projection_id(warehouse_id, product_id, lot, expiry_date):
    """Match the deterministic lot projection id created by receptions."""
    projection_key = "\0".join((warehouse_id, product_id, lot, expiry_date))
    return f"lot-{sha256(projection_key.encode('utf-8')).hexdigest()[:32]}"


def _validate_completion_status(status: object) -> None:
    if status != "IN_PROGRESS":
        raise _error("Only IN_PROGRESS shipments can be completed")


def _validate_shipment_evidence(shipment: dict, shipment_id: str, warehouse_id: str) -> None:
    evidence = shipment.get("evidencePhotos")
    if not isinstance(evidence, dict):
        raise _error("Shipment evidence is required")
    required = {"trailerBox", "internalSeal", "externalSeal", "signedDocument", "invoice", "carrier"}
    if any(not isinstance(evidence.get(field), str) or not evidence.get(field) for field in required):
        raise _error("Shipment evidence is incomplete")
    loaded = evidence.get("loadedTrailer")
    if not isinstance(loaded, list) or not loaded or any(not isinstance(path, str) for path in loaded):
        raise _error("Loaded trailer evidence is required")
    prefix = _shipment_evidence_prefix(warehouse_id, shipment_id)
    image_paths = [*loaded, *(evidence[field] for field in required if field != "carrier")]
    if any(not path.startswith(prefix) or path.startswith("blob:") for path in image_paths):
        raise _error("Shipment evidence path is invalid")


def _validate_scanned_pallet_products(lines: list, pallets_by_id: dict) -> None:
    for line in lines:
        for pallet_id in line["palletsScanned"]:
            pallet = pallets_by_id.get(pallet_id)
            if pallet is not None and pallet.get("productId") != line["productId"]:
                raise _error("Scanned pallet product does not match its shipment line")


def _pallet_matches_scanned_ids(pallet: dict, pallet_ids: list) -> bool:
    """True when a pallet document is one of the scanned ones.

    A pallet is addressed either by its internal id or by its QR identifier,
    so both are compared.
    """
    return any(
        identifier in pallet_ids
        for identifier in (pallet.get("id"), pallet.get("qrIdentifier"))
        if identifier
    )


def _claim_scanned_pallets(
    transaction, lines: list, pallets_by_id: dict, pallet_refs_by_id: dict, shipment_id: str
) -> None:
    pallet_ids = [pallet_id for line in lines for pallet_id in line["palletsScanned"]]
    for pallet_id in pallet_ids:
        pallet = pallets_by_id[pallet_id]
        assigned_shipment = pallet.get("shipmentId")
        is_reserved_child = (
            assigned_shipment == shipment_id
            and isinstance(pallet.get("splitSourcePalletId"), str)
            and isinstance(pallet.get("splitOperationId"), str)
        )
        if assigned_shipment is not None and not is_reserved_child:
            raise _error("A scanned pallet has already been assigned to a shipment")
    for pallet_id in pallet_ids:
        transaction.update(pallet_refs_by_id[pallet_id], {"shipmentId": shipment_id})


def _split_operation_key(operation_id: str) -> str:
    return sha256(operation_id.encode("utf-8")).hexdigest()


def _validate_split_quantity(picked_boxes: object, source_boxes: object) -> None:
    if (isinstance(picked_boxes, bool) or not isinstance(picked_boxes, int) or picked_boxes <= 0
            or isinstance(source_boxes, bool) or not isinstance(source_boxes, int) or source_boxes <= 0):
        raise _error("Split quantities must be positive integers")
    if picked_boxes >= source_boxes:
        raise _error("A split must take fewer boxes than the source pallet contains; use the whole-pallet scan when equal")


def _active_member(transaction, db, uid):
    membership_ref = db.document(f"organizations/{ORG_ID}/users/{uid}")
    membership = read_document(transaction, membership_ref)
    if membership is None or not membership.exists:
        raise _error("Organization membership required")
    member = membership.to_dict() or {}
    if (member.get("userId") != uid or member.get("organizationId") != ORG_ID
            or member.get("status") != "ACTIVE" or member.get("role") not in ALLOWED_ROLES):
        raise _error("Active organization membership required")
    return member


def _validate_split_rollback(split: dict, shipment_id: str, source: dict, child: dict) -> int:
    amount = split.get("pickedBoxes")
    if (not isinstance(amount, int) or isinstance(amount, bool) or amount <= 0
            or isinstance(source.get("quantity"), bool) or not isinstance(source.get("quantity"), int)
            or child.get("shipmentId") != shipment_id or child.get("quantity") != amount
            or source.get("organizationId") != ORG_ID or child.get("organizationId") != ORG_ID
            or source.get("warehouseId") != child.get("warehouseId")
            or source.get("receptionId") != child.get("receptionId")
            or source.get("productId") != child.get("productId") or source.get("lot") != child.get("lot")
            or source.get("expiryDate") != child.get("expiryDate")
            or child.get("splitSourcePalletId") != split.get("sourcePalletId")
            or child.get("splitOperationId") != split.get("operationId")):
        raise _error("Split pallet records do not match; cancellation cannot safely restore stock")
    return amount


def _restore_split_rollbacks(transaction, rollback: list, now) -> None:
    """Restore all children and aggregate repeated source quantities atomically."""
    source_restores = {}
    for split_ref, source_ref, child_ref, source, child, amount in rollback:
        source_path = source_ref.path
        current = source_restores.get(source_path)
        source_restores[source_path] = (
            source_ref,
            source,
            (current[2] if current else 0) + amount,
        )
        transaction.update(child_ref, {"status": "BLOCKED", "shipmentId": firestore.DELETE_FIELD, "updatedAt": now})
        transaction.update(split_ref, {"status": "ROLLED_BACK", "rolledBackAt": now})
    for source_ref, source, amount in source_restores.values():
        transaction.update(source_ref, {"quantity": source["quantity"] + amount, "updatedAt": now})


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def split_shipment_pallet(req: https_fn.CallableRequest):
    """Split a source pallet into an inventory-neutral shipment child atomically."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    data = req.data or {}
    shipment_id, operation_id = data.get("shipmentId"), data.get("operationId")
    source_qr, picked = data.get("sourceQrIdentifier"), data.get("pickedBoxes")
    if not isinstance(shipment_id, str) or not shipment_id or len(shipment_id) > 128:
        raise https_fn.HttpsError("invalid-argument", "shipmentId is required")
    if not isinstance(operation_id, str) or not operation_id or len(operation_id) > 128:
        raise https_fn.HttpsError("invalid-argument", "operationId is required")
    if not isinstance(source_qr, str) or not source_qr or len(source_qr) > 128:
        raise https_fn.HttpsError("invalid-argument", "sourceQrIdentifier is required")
    if isinstance(picked, bool) or not isinstance(picked, int) or picked <= 0:
        raise https_fn.HttpsError("invalid-argument", "pickedBoxes must be a positive integer")

    db = firestore.client()
    uid = req.auth.uid
    shipment_ref = db.document(f"organizations/{ORG_ID}/shipments/{shipment_id}")
    op_ref = db.document(f"organizations/{ORG_ID}/shipment_split_operations/{_split_operation_key(operation_id)}")

    @firestore.transactional
    def _transaction(transaction):
        member = _active_member(transaction, db, uid)
        op_snapshot = read_document(transaction, op_ref)
        if op_snapshot is not None and op_snapshot.exists:
            old = op_snapshot.to_dict() or {}
            if (old.get("shipmentId") == shipment_id and old.get("sourceQrIdentifier") == source_qr
                    and old.get("pickedBoxes") == picked and old.get("status") == "ACTIVE"):
                return old["result"]
            raise _error("operationId was already used for another pallet split")

        shipment_snapshot = read_document(transaction, shipment_ref)
        if shipment_snapshot is None or not shipment_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Shipment not found")
        shipment = shipment_snapshot.to_dict() or {}
        warehouse_id = shipment.get("warehouseId")
        if shipment.get("organizationId") != ORG_ID or warehouse_id not in WAREHOUSE_IDS:
            raise _error("Shipment organization or warehouse is invalid")
        if not _warehouse_allowed(member, warehouse_id):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
        if shipment.get("status") not in {"PROGRAMMED", "IN_PROGRESS"}:
            raise _error("Only an in-progress shipment can split a pallet")

        pallet_query = db.collection_group("pallets").where("organizationId", "==", ORG_ID).where("qrIdentifier", "==", source_qr)
        matches = list(read_documents(transaction, pallet_query))
        matching = [snap for snap in matches if (snap.to_dict() or {}).get("warehouseId") in WAREHOUSE_ALIASES[warehouse_id]]
        if len(matching) != 1:
            raise _error("Source pallet was not found uniquely in the shipment warehouse")
        source_snapshot = matching[0]
        source = source_snapshot.to_dict() or {}
        source_ref = source_snapshot.reference
        source_pallet_id = source.get("id") if isinstance(source.get("id"), str) and source.get("id") else source_ref.id
        quantity = source.get("quantity")
        if (source.get("organizationId") != ORG_ID or source.get("warehouseId") not in WAREHOUSE_ALIASES[warehouse_id]
                or source.get("status") not in {"RECEIVED", "STORED", "LABELED"}
                or source.get("shipmentId") or not isinstance(quantity, int) or isinstance(quantity, bool)):
            raise _error("Source pallet is not available for splitting")
        _validate_split_quantity(picked, quantity)
        if not all(isinstance(source.get(field), str) and source.get(field) for field in ("productId", "lot", "receptionId")) or not source.get("expiryDate"):
            raise _error("Source pallet is missing product or lot traceability")

        lines = shipment.get("lines")
        if not isinstance(lines, list) or not lines or len(lines) > 30:
            raise _error("Shipment lines are invalid")
        for item in lines:
            if (not isinstance(item, dict) or not isinstance(item.get("productId"), str)
                    or isinstance(item.get("quantity"), bool) or not isinstance(item.get("quantity"), int)
                    or item.get("quantity") < 1 or not isinstance(item.get("palletsScanned"), list)):
                raise _error("Shipment line has invalid types or limits")
        line_index = next((i for i, line in enumerate(lines) if isinstance(line, dict)
                           and line.get("productId") == source.get("productId")
                           and len(line.get("palletsScanned", [])) < line.get("quantity", 0)), None)
        if line_index is None:
            raise _error("No shipment line has capacity for this pallet product")
        if any(source_qr in (line.get("palletsScanned") or []) for line in lines if isinstance(line, dict)):
            raise _error("Source pallet is already included in this shipment")
        line = lines[line_index]
        existing_ids = line.get("palletsScanned", [])
        if not isinstance(existing_ids, list) or any(not isinstance(item, str) for item in existing_ids):
            raise _error("Shipment scanned-pallet list is invalid")
        scanned_ids = [identifier for item in lines if isinstance(item, dict)
                       for identifier in (item.get("palletsScanned") or [])]
        if any(not isinstance(identifier, str) for identifier in scanned_ids) or len(scanned_ids) > 30:
            raise _error("Shipment scanned-pallet list is invalid")
        scanned_boxes = 0
        if scanned_ids:
            scanned_query = (db.collection_group("pallets").where("organizationId", "==", ORG_ID)
                             .where("qrIdentifier", "in", list(set(scanned_ids))))
            for snap in read_documents(transaction, scanned_query):
                item = snap.to_dict() or {}
                if (item.get("warehouseId") in WAREHOUSE_ALIASES[warehouse_id]
                        and item.get("productId") == source.get("productId")):
                    scanned_boxes += int(item.get("quantity") or 0)
        requested_values = [item.get("requestedBoxes") for item in lines
                            if isinstance(item, dict) and item.get("productId") == source.get("productId")]
        if requested_values and all(isinstance(value, int) and not isinstance(value, bool) and value >= 0
                                    for value in requested_values):
            requested = sum(requested_values)
            if scanned_boxes + picked > requested:
                raise _error("Split quantity exceeds the requested boxes for this shipment product")

        operation_key = _split_operation_key(operation_id)
        child_id = f"split-{operation_key[:24]}"
        child_qr = f"TQR-SPL-{operation_key[:20].upper()}"
        child_ref = source_ref.parent.document(child_id)
        child_snapshot = read_document(transaction, child_ref)
        if child_snapshot is not None and child_snapshot.exists:
            raise _error("Generated shipment pallet id collision")
        now = firestore.SERVER_TIMESTAMP
        child = {**source, "id": child_id, "qrIdentifier": child_qr, "quantity": picked,
                 "shipmentId": shipment_id, "status": "RECEIVED", "createdAt": now, "updatedAt": now,
                 "splitSourcePalletId": source_pallet_id, "splitOperationId": operation_key}
        updated_lines = [dict(item) for item in lines]
        updated_line = dict(line)
        updated_line["palletsScanned"] = [*existing_ids, child_qr]
        updated_lines[line_index] = updated_line
        existing_shipment_pallets = shipment.get("tarimasEscaneadas", [])
        if not isinstance(existing_shipment_pallets, list):
            raise _error("Shipment pallet summary is invalid")
        updated_shipment_pallets = [*existing_shipment_pallets, {
            "id": child_qr, "productoId": source["productId"],
            "productoNombre": source.get("productName") or source["productId"],
            "cajas": picked, "timestamp": datetime.now(timezone.utc).isoformat(),
        }]
        result = {"shipmentId": shipment_id, "sourcePalletId": source_pallet_id, "sourceQrIdentifier": source_qr,
                  "childPalletId": child_id, "childQrIdentifier": child_qr, "productId": source["productId"],
                  "quantity": picked, "lineIndex": line_index}
        transaction.update(source_ref, {"quantity": quantity - picked, "updatedAt": now})
        transaction.set(child_ref, child)
        transaction.update(shipment_ref, {"lines": updated_lines, "tarimasEscaneadas": updated_shipment_pallets,
                                          "status": "IN_PROGRESS", "updatedAt": now})
        transaction.set(op_ref, {"organizationId": ORG_ID, "shipmentId": shipment_id, "sourcePalletId": source_pallet_id,
                                 "sourceQrIdentifier": source_qr, "childPalletId": child_id,
                                 "childQrIdentifier": child_qr, "pickedBoxes": picked, "status": "ACTIVE",
                                 "actorUserId": uid, "operationId": operation_key, "result": result, "createdAt": now})
        audit_ref = db.collection(f"organizations/{ORG_ID}/audit_events").document()
        transaction.set(audit_ref, {"entityType": "shipment", "entityId": shipment_id, "action": "SPLIT_PALLET",
                                     "actorUserId": uid, "operationId": operation_key,
                                     "metadata": json.dumps(result, sort_keys=True), "occurredAt": now})
        return result

    return _transaction(db.transaction())


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def cancel_shipment(req: https_fn.CallableRequest):
    """Cancel an uncompleted shipment and roll back its split reservations once."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    data = req.data or {}
    shipment_id, operation_id = data.get("shipmentId"), data.get("operationId")
    if not isinstance(shipment_id, str) or not shipment_id or not isinstance(operation_id, str) or not operation_id:
        raise https_fn.HttpsError("invalid-argument", "shipmentId and operationId are required")
    if len(shipment_id) > 128 or len(operation_id) > 128:
        raise https_fn.HttpsError("invalid-argument", "shipmentId or operationId is too long")
    db, uid = firestore.client(), req.auth.uid
    shipment_ref = db.document(f"organizations/{ORG_ID}/shipments/{shipment_id}")
    cancel_ref = db.document(f"organizations/{ORG_ID}/shipment_cancellations/{shipment_id}")

    @firestore.transactional
    def _transaction(transaction):
        member = _active_member(transaction, db, uid)
        snapshot = read_document(transaction, shipment_ref)
        if snapshot is None or not snapshot.exists:
            raise https_fn.HttpsError("not-found", "Shipment not found")
        shipment = snapshot.to_dict() or {}
        warehouse_id = shipment.get("warehouseId")
        if shipment.get("organizationId") != ORG_ID or warehouse_id not in WAREHOUSE_IDS:
            raise _error("Shipment organization or warehouse is invalid")
        if not _warehouse_allowed(member, warehouse_id):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
        prior = read_document(transaction, cancel_ref)
        if prior is not None and prior.exists:
            return {"shipmentId": shipment_id, "status": "CANCELLED", "idempotent": True}
        if shipment.get("status") == "COMPLETED":
            raise _error("Completed shipments cannot be cancelled")
        if shipment.get("status") == "CANCELLED":
            raise _error("Shipment is already cancelled")
        if shipment.get("status") not in {"PROGRAMMED", "IN_PROGRESS"}:
            raise _error("Only a programmed or in-progress shipment can be cancelled")
        split_query = db.collection(f"organizations/{ORG_ID}/shipment_split_operations").where("shipmentId", "==", shipment_id)
        split_snapshots = list(read_documents(transaction, split_query))
        active = [snap for snap in split_snapshots if (snap.to_dict() or {}).get("status") == "ACTIVE"]
        rollback = []
        for split_snapshot in active:
            split = split_snapshot.to_dict() or {}
            source_qr = split.get("sourceQrIdentifier")
            child_qr = split.get("childQrIdentifier")
            if not isinstance(source_qr, str) or not isinstance(child_qr, str):
                raise _error("Split history is incomplete; cancellation cannot safely restore stock")
            query = db.collection_group("pallets").where("organizationId", "==", ORG_ID).where("qrIdentifier", "in", [source_qr, child_qr])
            pallets = list(read_documents(transaction, query))
            matching_pallets = [p for p in pallets
                                if (p.to_dict() or {}).get("warehouseId") in WAREHOUSE_ALIASES[warehouse_id]]
            by_qr = {(p.to_dict() or {}).get("qrIdentifier"): p for p in matching_pallets}
            source_snap, child_snap = by_qr.get(source_qr), by_qr.get(child_qr)
            if (source_snap is None or child_snap is None or len(matching_pallets) != 2
                    or len(by_qr) != 2):
                raise _error("Split source or child pallet is missing; cancellation cannot safely restore stock")
            source, child = source_snap.to_dict() or {}, child_snap.to_dict() or {}
            amount = _validate_split_rollback(split, shipment_id, source, child)
            rollback.append((split_snapshot.reference, source_snap.reference, child_snap.reference, source, child, amount))
        now = firestore.SERVER_TIMESTAMP
        _restore_split_rollbacks(transaction, rollback, now)
        transaction.update(shipment_ref, {"status": "CANCELLED", "updatedAt": now})
        transaction.set(cancel_ref, {"operationId": operation_id, "actorUserId": uid, "createdAt": now})
        audit_ref = db.collection(f"organizations/{ORG_ID}/audit_events").document()
        transaction.set(audit_ref, {"entityType": "shipment", "entityId": shipment_id, "action": "CANCEL",
                                     "actorUserId": uid, "operationId": operation_id, "occurredAt": now})
        return {"shipmentId": shipment_id, "status": "CANCELLED", "rolledBackSplits": len(rollback)}

    return _transaction(db.transaction())


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def confirm_shipment(req: https_fn.CallableRequest):
    """Confirm a shipment with membership, stock and pallet checks in one transaction."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    data = req.data or {}
    shipment_id = data.get("shipmentId")
    operation_id = data.get("operationId")
    if not isinstance(shipment_id, str) or not shipment_id:
        raise https_fn.HttpsError("invalid-argument", "shipmentId is required")
    if not isinstance(operation_id, str) or not operation_id:
        raise https_fn.HttpsError("invalid-argument", "operationId is required")
    if len(operation_id) > 128:
        raise https_fn.HttpsError("invalid-argument", "operationId is too long")

    db = firestore.client()
    uid = req.auth.uid
    shipment_ref = db.document(f"organizations/{ORG_ID}/shipments/{shipment_id}")
    membership_ref = db.document(f"organizations/{ORG_ID}/users/{uid}")
    confirmation_ref = db.document(
        f"organizations/{ORG_ID}/shipment_confirmations/{shipment_id}"
    )

    @firestore.transactional
    def _transaction(transaction):
        membership = read_document(transaction, membership_ref)
        if membership is None or not membership.exists:
            raise _error("Organization membership required")
        member = membership.to_dict() or {}
        if (
            member.get("userId") != uid
            or member.get("organizationId") != ORG_ID
            or member.get("status") != "ACTIVE"
            or member.get("role") not in ALLOWED_ROLES
        ):
            raise _error("Active organization membership required")

        shipment_snapshot = read_document(transaction, shipment_ref)
        if shipment_snapshot is None or not shipment_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Shipment not found")
        shipment = shipment_snapshot.to_dict() or {}
        if shipment.get("organizationId") != ORG_ID:
            raise _error("Shipment organization is invalid")
        warehouse_id = shipment.get("warehouseId")
        if warehouse_id not in WAREHOUSE_IDS:
            raise _error("Shipment warehouse is not canonical")
        # The Firestore rules grant ADMIN and SUPER_ADMIN global warehouse access,
        # the inventory callables already implement that, and production memberships
        # rely on it, so reuse the same scope rule here.
        if not _warehouse_allowed(member, warehouse_id):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")

        confirmation = read_document(transaction, confirmation_ref)
        if confirmation is not None and confirmation.exists:
            previous = confirmation.to_dict() or {}
            if previous.get("operationId") == operation_id:
                return {"shipmentId": shipment_id, "status": "COMPLETED", "idempotent": True}
            raise _error("Shipment confirmation already has another operation")
        _validate_completion_status(shipment.get("status"))
        _validate_shipment_evidence(shipment, shipment_id, warehouse_id)

        lines = shipment.get("lines")
        if not isinstance(lines, list) or not lines or len(lines) > 30:
            raise _error("Shipment lines are invalid")
        requested_pallets = {}
        requested_boxes = {}
        missing_requested_boxes = set()
        pallet_ids = []
        for line in lines:
            if not isinstance(line, dict):
                raise _error("Shipment line is invalid")
            product_id = line.get("productId")
            quantity = line.get("quantity")
            scanned = line.get("palletsScanned")
            requested_boxes_val = line.get("requestedBoxes")
            if (
                not isinstance(product_id, str)
                or not product_id
                or len(product_id) > 128
                or isinstance(quantity, bool)
                or not isinstance(quantity, int)
                or quantity < 1
                or quantity > 30
                or not isinstance(scanned, list)
                or len(scanned) > 30
                or any(not isinstance(pallet_id, str) or not pallet_id or len(pallet_id) > 128 for pallet_id in scanned)
            ):
                raise _error("Shipment line has invalid types or limits")
            if len(scanned) != quantity:
                raise _error(f"Product {product_id}: scanned pallets mismatch")
            requested_pallets[product_id] = requested_pallets.get(product_id, 0) + quantity
            # Validate requestedBoxes if present
            if requested_boxes_val is not None:
                if isinstance(requested_boxes_val, bool) or not isinstance(requested_boxes_val, int) or requested_boxes_val < 0:
                    raise _error(f"Product {product_id}: requestedBoxes must be a non-negative integer")
            if requested_boxes_val is None:
                missing_requested_boxes.add(product_id)
            else:
                requested_boxes[product_id] = requested_boxes.get(product_id, 0) + requested_boxes_val
            pallet_ids.extend(scanned)
        if len(pallet_ids) != len(set(pallet_ids)):
            raise _error("Duplicate pallet scan")

        if len(pallet_ids) > 30:
            raise _error("Shipment exceeds the Firestore pallet validation limit")

        product_ids = sorted(requested_pallets)
        lock_refs = [
            db.document(
                f"organizations/{ORG_ID}/inventory_locks/{warehouse_id}_{product_id}"
            )
            for product_id in product_ids
        ]
        # Deterministic lock documents serialize confirmations for the same
        # warehouse/product pairs and are read before any transaction writes.
        for lock_ref in lock_refs:
            read_document(transaction, lock_ref)

        # ── READ PHASE ──────────────────────────────────────────────────────────
        # Firestore requires EVERY read to be issued before ANY write, so the
        # scanned pallets, the stock movements and the lot projections are all
        # read here. The writes start only after this block.

        # The scanned pallets are resolved FIRST: the inventory ledger is
        # unit-blind and works in BOXES, so the boxes each pallet carries must
        # be known before the available stock can be compared with the stock
        # the shipment requests.
        pallets_by_id = {}
        pallet_refs_by_id = {}
        if pallet_ids:
            # The scanner submits printed QR identifiers (TQR-...). Resolve
            # those directly; legacy callers may still submit internal pallet ids.
            if all(pallet_id.startswith("TQR-") for pallet_id in pallet_ids):
                # The `organizationId` filter is MANDATORY: the `pallets`
                # collection group is sharded under many reception parents, so
                # the automatic single-field collection-group index on
                # `qrIdentifier` does not exist. Only the composite index
                # (organizationId, qrIdentifier, warehouseId, __name__) can
                # serve this query.
                pallet_query = (
                    db.collection_group("pallets")
                    .where("organizationId", "==", ORG_ID)
                    .where("qrIdentifier", "in", pallet_ids[:30])
                )
                pallet_snapshots = [
                    snapshot for snapshot in read_documents(transaction, pallet_query)
                    if (snapshot.to_dict() or {}).get("organizationId") == ORG_ID
                    and (snapshot.to_dict() or {}).get("warehouseId") in WAREHOUSE_ALIASES[warehouse_id]
                ]
            else:
                # Legacy internal pallet ids have no collection-group index of
                # their own: an `id in [...]` filter needs one the project does
                # not have. The organization-scoped query is the only shape the
                # existing composite index can serve, so the scanned ids and
                # the warehouse are matched in Python.
                pallet_query = db.collection_group("pallets").where("organizationId", "==", ORG_ID)
                pallet_snapshots = [
                    snapshot for snapshot in read_documents(transaction, pallet_query)
                    if (snapshot.to_dict() or {}).get("organizationId") == ORG_ID
                    and (snapshot.to_dict() or {}).get("warehouseId") in WAREHOUSE_ALIASES[warehouse_id]
                    and _pallet_matches_scanned_ids(snapshot.to_dict() or {}, pallet_ids)
                ]
            pallets_by_id = {
                key: item
                for snapshot in pallet_snapshots
                for item in [snapshot.to_dict() or {}]
                for key in (item.get("id"), item.get("qrIdentifier"))
                if key
            }
            pallet_refs_by_id = {
                key: snapshot.reference
                for snapshot in pallet_snapshots
                for item in [snapshot.to_dict() or {}]
                for key in (item.get("id"), item.get("qrIdentifier"))
                if key
            }
            # A resolved pallet is indexed by BOTH its internal id and its QR
            # identifier. The completeness check compares the SCANNED
            # identifiers with the resolved ones: a pallet that carries both
            # aliases is a resolved pallet, not a missing one.
            found = {key for key in pallets_by_id if key in set(pallet_ids)}
            if found != set(pallet_ids):
                raise _error("One or more pallets are missing or belong to another warehouse")
            _validate_scanned_pallet_products(lines, pallets_by_id)

        # Single source of truth for the boxes and the unit every scanned
        # pallet carries. The lot projection and the OUT movement use these
        # exact numbers, so the two can never diverge.
        pallet_boxes = {}
        pallet_units = {}
        for pallet_id in pallet_ids:
            pallet = pallets_by_id[pallet_id]
            pallet_boxes[pallet_id] = int(pallet.get("quantity") or 0)
            unit = pallet.get("unit")
            pallet_units[pallet_id] = unit if isinstance(unit, str) and unit else None

        # The actual boxes the scanned pallets carry.
        actual_scanned_boxes = {}
        for line in lines:
            product_id = line["productId"]
            boxes = sum(pallet_boxes[pallet_id] for pallet_id in line["palletsScanned"])
            actual_scanned_boxes[product_id] = actual_scanned_boxes.get(product_id, 0) + boxes

        # Compare product totals consistently: duplicate lines for one product
        # aggregate on both requested and physically scanned boxes.
        _validate_requested_box_totals(
            requested_boxes, actual_scanned_boxes, missing_requested_boxes
        )

        # Firestore Python transactions support query reads; stock and pallets
        # are therefore re-read before any writes in the same transaction.
        for product_id, required_boxes in actual_scanned_boxes.items():
            movement_query = (
                db.collection(f"organizations/{ORG_ID}/inventory_movements")
                .where("warehouseId", "==", warehouse_id)
                .where("productId", "==", product_id)
            )
            available = 0
            for movement in read_documents(transaction, movement_query):
                item = movement.to_dict() or {}
                if item.get("direction") == "IN" or item.get("movementType") in {"RECEIPT", "TRANSFER"}:
                    available += int(item.get("quantity", 0))
                elif item.get("direction") == "OUT" or item.get("movementType") == "SHIPMENT":
                    available -= int(item.get("quantity", 0))
            if available < required_boxes:
                raise _error(f"Insufficient stock for {product_id}")

        # Keep the lot read model aligned with the authoritative movement
        # ledger. Each scanned pallet contributes its boxes to the shipment.
        lot_deltas = {}
        lot_refs = {}
        for pallet_id in pallet_ids:
            pallet = pallets_by_id[pallet_id]
            lot = pallet.get("lot")
            expiry = pallet.get("expiryDate")
            product_id = pallet.get("productId")
            quantity = pallet_boxes[pallet_id]
            if not all(isinstance(value, str) and value for value in (lot, product_id)):
                raise _error("Scanned pallet is missing lot traceability")
            if hasattr(expiry, "to_datetime"):
                expiry = expiry.to_datetime().date().isoformat()
            elif hasattr(expiry, "isoformat"):
                expiry = expiry.date().isoformat() if hasattr(expiry, "date") else expiry.isoformat()
            if not isinstance(expiry, str) or not expiry:
                raise _error("Scanned pallet is missing expiry traceability")
            projection_id = _lot_projection_id(warehouse_id, product_id, lot, expiry)
            lot_refs[projection_id] = db.document(
                f"organizations/{ORG_ID}/lotes_caducidades/{projection_id}"
            )
            lot_deltas[projection_id] = lot_deltas.get(projection_id, 0) + quantity
        lot_snapshots = {
            projection_id: read_document(transaction, lot_ref)
            for projection_id, lot_ref in lot_refs.items()
        }

        # ── WRITE PHASE ─────────────────────────────────────────────────────────
        if pallet_ids:
            _claim_scanned_pallets(
                transaction, lines, pallets_by_id, pallet_refs_by_id, shipment_id
            )

        for projection_id, delta in lot_deltas.items():
            lot_snapshot = lot_snapshots.get(projection_id)
            if lot_snapshot is None or not lot_snapshot.exists:
                raise _error("Lot projection not found for scanned pallet")
            current_boxes = int((lot_snapshot.to_dict() or {}).get("cajas", 0))
            if current_boxes < delta:
                raise _error("Lot projection has insufficient boxes")
            transaction.update(lot_refs[projection_id], {
                "cajas": current_boxes - delta,
                "updatedAt": firestore.SERVER_TIMESTAMP,
            })

        transaction.update(shipment_ref, {"status": "COMPLETED"})
        for lock_ref in lock_refs:
            transaction.set(lock_ref, {
                "organizationId": ORG_ID,
                "warehouseId": warehouse_id,
                "updatedBy": uid,
                "operationId": operation_id,
            }, merge=True)
        for line in lines:
            movement_ref = db.collection(f"organizations/{ORG_ID}/inventory_movements").document()
            # The ledger is unit-blind and sums BOXES: the reception wrote the
            # boxes it received, so the OUT movement must carry the same boxes.
            # `line.quantity` is the declared PALLET count and `line.unit` is
            # the product unit for display; neither describes the stock.
            line_pallet_ids = line["palletsScanned"]
            boxes = sum(pallet_boxes[pallet_id] for pallet_id in line_pallet_ids)
            unit = next(
                (
                    pallet_units[pallet_id]
                    for pallet_id in line_pallet_ids
                    if pallet_units[pallet_id]
                ),
                "cajas",
            )
            transaction.set(movement_ref, {
                "organizationId": ORG_ID,
                "warehouseId": warehouse_id,
                "productId": line.get("productId"),
                "movementType": "SHIPMENT",
                "direction": "OUT",
                "quantity": boxes,
                "unit": unit,
                "operationId": operation_id,
                "actorUserId": uid,
                "createdAt": firestore.SERVER_TIMESTAMP,
                "updatedAt": firestore.SERVER_TIMESTAMP,
                "occurredAt": firestore.SERVER_TIMESTAMP,
            })
        transaction.set(confirmation_ref, {
            "shipmentId": shipment_id,
            "operationId": operation_id,
            "actorUserId": uid,
            "warehouseId": warehouse_id,
        })
        audit_ref = db.collection(f"organizations/{ORG_ID}/audit_events").document()
        transaction.set(audit_ref, {
            "organizationId": ORG_ID,
            "warehouseId": warehouse_id,
            "entityType": "shipment",
            "entityId": shipment_id,
            "action": "COMPLETE",
            "actorUserId": uid,
            "operationId": operation_id,
        })
        return {"shipmentId": shipment_id, "status": "COMPLETED", "idempotent": False}

    return _transaction(db.transaction())


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def save_shipment_evidence(req: https_fn.CallableRequest):
    """Persist shipment evidence photos (storage paths) to the shipment document."""
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    data = req.data or {}
    shipment_id = data.get("shipmentId")
    operation_id = data.get("operationId")
    evidence = data.get("evidencePhotos")
    clear_evidence = data.get("clearEvidence", False)
    metadata = data.get("evidenceMetadata", {})
    if not isinstance(shipment_id, str) or not shipment_id:
        raise https_fn.HttpsError("invalid-argument", "shipmentId is required")
    if not isinstance(operation_id, str) or not operation_id:
        raise https_fn.HttpsError("invalid-argument", "operationId is required")
    if len(operation_id) > 128:
        raise https_fn.HttpsError("invalid-argument", "operationId is too long")
    if not isinstance(evidence, dict) or not isinstance(clear_evidence, bool) or not isinstance(metadata, dict):
        raise https_fn.HttpsError("invalid-argument", "shipment evidence payload is invalid")
    if clear_evidence and evidence:
        raise https_fn.HttpsError("invalid-argument", "clearEvidence cannot include an evidence patch")
    if not clear_evidence and not evidence and not metadata:
        raise https_fn.HttpsError("invalid-argument", "Shipment evidence patch is empty")
    if not set(metadata).issubset({"clientName", "folio"}):
        raise https_fn.HttpsError("invalid-argument", "shipment evidence metadata is invalid")
    if any(not isinstance(value, str) or not value.strip() or len(value) > 256 for value in metadata.values()):
        raise https_fn.HttpsError("invalid-argument", "shipment evidence metadata is invalid")
    payload_digest = _shipment_evidence_payload_digest(
        shipment_id, evidence, clear_evidence, metadata
    )

    db = firestore.client()
    uid = req.auth.uid
    shipment_ref = db.document(f"organizations/{ORG_ID}/shipments/{shipment_id}")
    membership_ref = db.document(f"organizations/{ORG_ID}/users/{uid}")
    operation_ref = db.document(f"organizations/{ORG_ID}/shipment_operations/{operation_id}")

    @firestore.transactional
    def _transaction(transaction):
        membership = read_document(transaction, membership_ref)
        if membership is None or not membership.exists:
            raise _error("Organization membership required")
        member = membership.to_dict() or {}
        if (
            member.get("userId") != uid
            or member.get("organizationId") != ORG_ID
            or member.get("status") != "ACTIVE"
            or member.get("role") not in ALLOWED_ROLES
        ):
            raise _error("Active organization membership required")

        shipment_snapshot = read_document(transaction, shipment_ref)
        if shipment_snapshot is None or not shipment_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Shipment not found")
        shipment = shipment_snapshot.to_dict() or {}
        if shipment.get("organizationId") != ORG_ID:
            raise _error("Shipment organization is invalid")
        warehouse_id = shipment.get("warehouseId")
        if warehouse_id not in WAREHOUSE_IDS:
            raise _error("Shipment warehouse is not canonical")
        if not _warehouse_allowed(member, warehouse_id):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")

        stored_evidence = shipment.get("evidencePhotos")
        stored_evidence = dict(stored_evidence) if isinstance(stored_evidence, dict) else {}
        is_admin = member.get("role") in {"ADMIN", "SUPER_ADMIN"}
        replaces_or_removes = clear_evidence or bool(metadata) or any(
            value is None or field in stored_evidence for field, value in evidence.items()
        )
        if replaces_or_removes and not is_admin:
            raise https_fn.HttpsError("permission-denied", "Only administrators may edit evidence")

        # Validate the INCREMENTAL patch: only the supplied slots are checked,
        # and every supplied path must live under the shipment's own warehouse.
        if evidence:
            _validate_shipment_evidence_patch(
                evidence, shipment_id, warehouse_id, allow_removal=is_admin
            )

        previous = read_document(transaction, operation_ref)
        if previous is not None and previous.exists:
            previous_data = previous.to_dict() or {}
            if (
                previous_data.get("kind") == "save_shipment_evidence"
                and previous_data.get("operationId") == operation_id
                and previous_data.get("payloadDigest") == payload_digest
            ):
                return {"shipmentId": shipment_id, "idempotent": True}
            raise _error("Shipment evidence operation payload does not match its previous attempt")

        # Operators can populate missing slots once; corrections and deletion
        # are restricted above. Clear only evidence metadata, never the shipment.
        if clear_evidence:
            merged_evidence = {}
        else:
            merged_evidence = dict(stored_evidence)
            for field, value in evidence.items():
                if value is None:
                    merged_evidence.pop(field, None)
                else:
                    merged_evidence[field] = value

        updates = {"evidencePhotos": merged_evidence, "updatedAt": firestore.SERVER_TIMESTAMP}
        updates.update(metadata)
        transaction.update(shipment_ref, updates)
        audit_ref = db.collection(f"organizations/{ORG_ID}/audit_events").document()
        transaction.set(audit_ref, {"organizationId": ORG_ID, "warehouseId": warehouse_id,
            "entityType": "shipment", "entityId": shipment_id, "action": "SAVE_EVIDENCE",
            "actorUserId": uid, "operationId": operation_id})
        transaction.set(operation_ref, {
            "kind": "save_shipment_evidence",
            "operationId": operation_id,
            "payloadDigest": payload_digest,
            "result": {"shipmentId": shipment_id},
            "actorUserId": uid,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })
        return {"shipmentId": shipment_id, "idempotent": False}

    return _transaction(db.transaction())
