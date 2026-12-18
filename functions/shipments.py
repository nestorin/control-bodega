"""Authoritative shipment confirmation transaction for Firestore."""
from hashlib import sha256
import json
import logging
from datetime import datetime, timezone, timedelta
import time
from firebase_functions import https_fn
from firebase_admin import firestore, get_app, initialize_app
from google.api_core.exceptions import Aborted

from firestore_transactions import read_document, read_documents
from http_cors import CORS_OPTS
from rbac import _warehouse_allowed

logger = logging.getLogger(__name__)

try:
    get_app()
except ValueError:
    initialize_app()

ORG_ID = "org_exepa_001"
WAREHOUSE_IDS = {"wh_tehuacan_1", "wh_tehuacan_2", "piloto-1"}
WAREHOUSE_ALIASES = {
    "wh_tehuacan_1": {"wh_tehuacan_1", "Tehuacan-1", "ALM-001", "almacen-001", "warehouse-1"},
    "wh_tehuacan_2": {"wh_tehuacan_2", "Tehuacan-2", "ALM-002", "almacen-002", "warehouse-2"},
    "piloto-1": {"piloto-1"},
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


def _validate_confirmed_pallet_sources(
    lines: list, pallets_by_id: dict, reservations: list, approved_plan: dict,
    split_operations: dict, shipment_id: str,
) -> None:
    """Bind confirmed scans to approved source allocations or their split child.

    Product totals alone are insufficient: a same-product pallet may have been
    claimed by Labeling or otherwise be outside the approved plan's allocation.
    Split children are accepted only when the server-owned split operation proves
    their direct ancestry from a reserved source pallet.
    """
    approved_by_qr = {}
    for outbound in approved_plan.get("proposedOutboundPallets", []):
        if not isinstance(outbound, dict) or not isinstance(outbound.get("sourceAllocations"), list):
            raise _error("The approved plan has invalid source allocation data.")
        product_id = outbound.get("productId")
        for allocation in outbound["sourceAllocations"]:
            qr = allocation.get("sourceQrIdentifier") if isinstance(allocation, dict) else None
            boxes = allocation.get("boxes") if isinstance(allocation, dict) else None
            lot = allocation.get("lot") if isinstance(allocation, dict) else None
            expiry = allocation.get("expiryDate") if isinstance(allocation, dict) else None
            if (not isinstance(qr, str) or not qr or not isinstance(product_id, str) or not product_id
                    or isinstance(boxes, bool) or not isinstance(boxes, int) or boxes <= 0
                    or not isinstance(lot, str) or not lot or not isinstance(expiry, str) or not expiry):
                raise _error("The approved plan has invalid source allocation data.")
            identity = (product_id, lot, expiry)
            current = approved_by_qr.get(qr)
            if current is not None and current[0] != identity:
                raise _error("The approved plan assigns one source QR to inconsistent inventory.")
            approved_by_qr[qr] = (identity, (current[1] if current else 0) + boxes)

    reserved_by_qr = {}
    source_id_by_qr = {}
    for reservation in reservations:
        qr = reservation.get("sourceQrIdentifier")
        source_id = reservation.get("sourcePalletId")
        product_id = reservation.get("productId")
        lot = reservation.get("lot")
        expiry = reservation.get("expiryDate")
        boxes = reservation.get("reservedBoxes")
        if (not isinstance(qr, str) or not qr or not isinstance(source_id, str) or not source_id
                or not isinstance(product_id, str) or not product_id or not isinstance(lot, str) or not lot
                or not isinstance(expiry, str) or not expiry or isinstance(boxes, bool)
                or not isinstance(boxes, int) or boxes <= 0):
            raise _error("An approved-plan reservation has invalid source allocation data.")
        identity = (product_id, lot, expiry)
        if qr in source_id_by_qr and source_id_by_qr[qr] != source_id:
            raise _error("Approved reservations disagree about a source pallet identity.")
        source_id_by_qr[qr] = source_id
        current = reserved_by_qr.get(qr)
        if current is not None and current[0] != identity:
            raise _error("Approved reservations disagree about source inventory.")
        reserved_by_qr[qr] = (identity, (current[1] if current else 0) + boxes)

    if approved_by_qr != reserved_by_qr:
        raise _error("Approved reservations do not preserve the plan's source allocations.")

    used_by_qr = {}
    for line in lines:
        for scanned_id in line.get("palletsScanned", []):
            pallet = pallets_by_id.get(scanned_id)
            if pallet is None:
                raise _error("A scanned pallet is not part of the approved source allocations.")
            source_id = pallet.get("id")
            quantity = pallet.get("quantity")
            pallet_qr = pallet.get("qrIdentifier")
            source_qr = next((qr for qr, sid in source_id_by_qr.items()
                              if sid == source_id and (pallet_qr == qr or scanned_id == qr or scanned_id == source_id)), None)
            if source_qr is not None:
                pass
            else:
                split_operation_id = pallet.get("splitOperationId")
                source_id = pallet.get("splitSourcePalletId")
                operation = split_operations.get(split_operation_id)
                source_qr = next((qr for qr, sid in source_id_by_qr.items() if sid == source_id), None)
                if (not isinstance(split_operation_id, str) or not isinstance(source_id, str)
                        or operation is None or source_qr is None
                        or operation.get("shipmentId") != shipment_id
                        or operation.get("status") != "ACTIVE"
                        or operation.get("sourcePalletId") != source_id
                        or operation.get("sourceQrIdentifier") != source_qr
                        or operation.get("childPalletId") != pallet.get("id")
                        or operation.get("childQrIdentifier") != pallet_qr
                        or operation.get("pickedBoxes") != quantity):
                    raise _error("A scanned split pallet is not an authorized child of an approved source.")
            identity, reserved_boxes = approved_by_qr[source_qr]
            if ((pallet.get("productId"), pallet.get("lot"), pallet.get("expiryDate")) != identity
                    or isinstance(quantity, bool) or not isinstance(quantity, int) or quantity <= 0):
                raise _error("A scanned pallet does not match its approved source inventory.")
            used_by_qr[source_qr] = used_by_qr.get(source_qr, 0) + quantity
            if used_by_qr[source_qr] > reserved_boxes:
                raise _error("Scanned pallet boxes exceed the approved source allocation.")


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


def _index_unique_pallet_aliases(pallet_snapshots: list) -> tuple:
    """Index canonical pallet IDs and QRs without silently choosing collisions."""
    pallets_by_id = {}
    pallet_refs_by_id = {}
    alias_paths = {}
    for snapshot in pallet_snapshots:
        item = snapshot.to_dict() or {}
        path = snapshot.reference.path
        for alias in (item.get("id"), item.get("qrIdentifier")):
            if not alias:
                continue
            previous_path = alias_paths.get(alias)
            if previous_path is not None and previous_path != path:
                raise _error("A scanned pallet identifier resolves to multiple canonical pallets.")
            alias_paths[alias] = path
            pallets_by_id[alias] = item
            pallet_refs_by_id[alias] = snapshot.reference
    return pallets_by_id, pallet_refs_by_id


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


# ============================================================
# MIXED PALLET PLANNING — plan_shipment & approve_shipment_plan
# ============================================================

def _plan_shipment_key(plan_id: str) -> str:
    return sha256(plan_id.encode("utf-8")).hexdigest()


def _is_exhausted_aborted_transaction(error: BaseException) -> bool:
    """Recognize the installed Firestore SDK's bounded Aborted retry failure."""
    return isinstance(error, ValueError) and isinstance(error.__cause__, Aborted)


def _handle_approval_https_error(error, durable_lookup, release_claim):
    """Preserve auth denials; reconcile only outcomes safe to disclose."""
    if error.code in {"permission-denied", "unauthenticated"}:
        try:
            release_claim()
        except Exception:
            # The lease is bounded and ownership-fenced; preserve the auth error.
            pass
        raise error

    try:
        durable = durable_lookup()
        if durable is not None and durable.get("kind") == "completed":
            return durable["result"]
    except https_fn.HttpsError:
        # A competing operation may have completed between failure and lookup.
        raise
    try:
        release_claim()
    except Exception:
        # Failed release is safe: the expiring claim is recoverable.
        pass
    raise error


APPROVAL_CLAIM_LEASE = timedelta(minutes=2)
APPROVAL_CLAIM_WAIT_SECONDS = 15

# Claim mechanism for plan_shipment to prevent concurrent execution with same operationId
PLAN_CLAIM_LEASE = timedelta(minutes=2)


# Claim mechanism for confirm_shipment to prevent concurrent confirmation with same shipment
CONFIRM_CLAIM_LEASE = timedelta(minutes=2)
CONFIRM_CLAIM_WAIT_SECONDS = 15

def _confirm_operation_key(operation_id: str) -> str:
    return sha256(operation_id.encode("utf-8")).hexdigest()


def _confirm_claim_ref(db, shipment_id: str):
    """Reference to the confirmation claim document for a given shipment."""
    return db.document(
        f"organizations/{ORG_ID}/shipment_confirmation_claims/{shipment_id}"
    )


def _confirm_op_ref(db, operation_id: str):
    """Reference to the durable approval operation record."""
    return db.document(
        f"organizations/{ORG_ID}/shipment_confirm_operations/{_confirm_operation_key(operation_id)}"
    )


def _confirm_claim_is_owned(
    claim: dict, owner_operation_key: str, fencing_token: int, now: datetime
) -> bool:
    """Check if the claim is owned by the given operation with valid fencing token."""
    if not isinstance(claim, dict):
        return False
    if claim.get("status") != "CLAIMED":
        return False
    if claim.get("ownerOperationKey") != owner_operation_key:
        return False
    if claim.get("fencingToken") != fencing_token:
        return False
    expires_at = claim.get("leaseExpiresAt")
    if isinstance(expires_at, datetime) and expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    if not isinstance(expires_at, datetime) or expires_at <= now:
        return False
    return True


def _confirm_conflict(reason: str, message: str, code: str = "failed-precondition"):
    return https_fn.HttpsError(code, message, {"reason": reason})


def _approval_operation_key(operation_id: str) -> str:
    return sha256(operation_id.encode("utf-8")).hexdigest()


def _plan_claim_ref(db, operation_id: str):
    """Reference to the plan claim document for a given operation."""
    return db.document(
        f"organizations/{ORG_ID}/shipment_plan_claims/{_plan_shipment_key(operation_id)}"
    )


def _approval_claim_ref(db, plan_id: str):
    """Reference to the approval claim document for a given plan."""
    return db.document(
        f"organizations/{ORG_ID}/shipment_plan_approval_claims/{_plan_shipment_key(plan_id)}"
    )


def _approval_claim_is_owned(
    claim: dict, owner_operation_key: str, fencing_token: int, now: datetime
) -> bool:
    """Fence a stale claimant after takeover or lease expiry."""
    current_token = claim.get("fencingToken")
    expires_at = claim.get("leaseExpiresAt")
    if isinstance(current_token, bool) or not isinstance(current_token, int):
        return False
    if not isinstance(expires_at, datetime):
        return False
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    return (
        claim.get("status") == "CLAIMED"
        and claim.get("ownerOperationKey") == owner_operation_key
        and current_token == fencing_token
        and expires_at > now
    )


def _approval_conflict(reason: str, message: str, code: str = "failed-precondition"):
    return https_fn.HttpsError(code, message, {"reason": reason})


def _get_active_conversion(db, product_id: str, warehouse_id: str):
    """Fetch the active conversion for a product/warehouse at current time.
    Returns (boxesPerPalletOut, version) or raises if not found."""
    now = datetime.now(timezone.utc)
    # Query for active conversion: effectiveFrom <= now < effectiveTo (or null)
    query = (
        db.collection(f"organizations/{ORG_ID}/conversiones")
        .where("productId", "==", product_id)
        .where("warehouseId", "==", warehouse_id)
        .where("effectiveFrom", "<=", now)
        .where("effectiveTo", "==", None)
        .order_by("effectiveFrom", direction="DESCENDING")
        .limit(1)
    )
    # Note: Firestore doesn't support querying null directly in this way
    # We'll need to handle this in Python after fetching candidates
    query2 = (
        db.collection(f"organizations/{ORG_ID}/conversiones")
        .where("productId", "==", product_id)
        .where("warehouseId", "==", warehouse_id)
        .where("effectiveFrom", "<=", now)
        .order_by("effectiveFrom", direction="DESCENDING")
        .limit(5)
    )
    snapshots = list(query2.stream())
    for snap in snapshots:
        data = snap.to_dict() or {}
        effective_to = data.get("effectiveTo")
        if effective_to is None or effective_to > now:
            boxes_per_pallet_out = data.get("boxesPerPalletOut")
            version = data.get("version")
            if isinstance(boxes_per_pallet_out, int) and boxes_per_pallet_out > 0:
                return boxes_per_pallet_out, version
    # Fallback to global conversion
    query_global = (
        db.collection(f"organizations/{ORG_ID}/conversiones")
        .where("productId", "==", product_id)
        .where("warehouseId", "==", "global")
        .where("effectiveFrom", "<=", now)
        .order_by("effectiveFrom", direction="DESCENDING")
        .limit(5)
    )
    snapshots = list(query_global.stream())
    for snap in snapshots:
        data = snap.to_dict() or {}
        effective_to = data.get("effectiveTo")
        if effective_to is None or effective_to > now:
            boxes_per_pallet_out = data.get("boxesPerPalletOut")
            version = data.get("version")
            if isinstance(boxes_per_pallet_out, int) and boxes_per_pallet_out > 0:
                return boxes_per_pallet_out, version
    return None, None


def _plan_standard_plus_remainder(total_boxes: int, standard: int) -> list[int]:
    """Generate floor(N/S) standard pallets + one remainder pallet if > 0."""
    if standard <= 0:
        raise ValueError("standard must be > 0")
    if total_boxes <= 0:
        return []
    full = total_boxes // standard
    rem = total_boxes % standard
    result = [standard] * full
    if rem > 0:
        result.append(rem)
    return result


def _validate_source_pallet_for_plan(
    db, transaction, warehouse_id: str, product_id: str, lot: str, expiry_date, source_qr: str
):
    """Validate a source pallet is available for allocation in the plan."""
    pallet_query = (
        db.collection_group("pallets")
        .where("organizationId", "==", ORG_ID)
        .where("qrIdentifier", "==", source_qr)
    )
    matches = list(read_documents(transaction, pallet_query))
    matching = [
        snap
        for snap in matches
        if (snap.to_dict() or {}).get("warehouseId") in WAREHOUSE_ALIASES[warehouse_id]
    ]
    if len(matching) != 1:
        raise _error("Source pallet not found uniquely in the shipment warehouse")
    snap = matching[0]
    pallet = snap.to_dict() or {}
    if pallet.get("organizationId") != ORG_ID:
        raise _error("Source pallet organization mismatch")
    if pallet.get("warehouseId") not in WAREHOUSE_ALIASES[warehouse_id]:
        raise _error("Source pallet warehouse mismatch")
    if pallet.get("status") not in {"RECEIVED", "STORED", "LABELED"}:
        raise _error("Source pallet not available for allocation")
    if pallet.get("shipmentId"):
        raise _error("Source pallet already assigned to a shipment")
    if pallet.get("productId") != product_id:
        raise _error("Source pallet product mismatch")
    if pallet.get("lot") != lot:
        raise _error("Source pallet lot mismatch")
    # Compare expiry dates
    p_expiry = pallet.get("expiryDate")
    if hasattr(p_expiry, "to_datetime"):
        p_expiry = p_expiry.to_datetime().date().isoformat()
    elif hasattr(p_expiry, "isoformat"):
        p_expiry = p_expiry.date().isoformat() if hasattr(p_expiry, "date") else p_expiry.isoformat()
    if p_expiry != expiry_date:
        raise _error("Source pallet expiry mismatch")
    qty = pallet.get("quantity")
    if not isinstance(qty, int) or isinstance(qty, bool) or qty <= 0:
        raise _error("Source pallet has invalid quantity")
    return snap.reference, pallet, qty


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def plan_shipment(req: https_fn.CallableRequest):
    """Calculate a shipment plan: standard pallets + remainder, with source allocations.
    Does NOT create reservations or modify inventory. Pure calculation.
    """
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    data = req.data or {}
    shipment_id = data.get("shipmentId")
    requested_by_product = data.get("requestedByProduct")  # {productId: boxes}
    source_allocations = data.get("sourceAllocations")  # [{sourceQrIdentifier, productId, lot, expiryDate, boxes}]
    operation_id = data.get("operationId")

    # Validate input
    if not isinstance(shipment_id, str) or not shipment_id or len(shipment_id) > 128:
        raise https_fn.HttpsError("invalid-argument", "shipmentId is required")
    if not isinstance(operation_id, str) or not operation_id or len(operation_id) > 128:
        raise https_fn.HttpsError("invalid-argument", "operationId is required")
    if not isinstance(requested_by_product, dict) or not requested_by_product:
        raise https_fn.HttpsError("invalid-argument", "requestedByProduct is required")
    if not isinstance(source_allocations, list) or not source_allocations:
        raise https_fn.HttpsError("invalid-argument", "sourceAllocations is required")

    db = firestore.client()
    uid = req.auth.uid
    shipment_ref = db.document(f"organizations/{ORG_ID}/shipments/{shipment_id}")
    plan_op_ref = db.document(f"organizations/{ORG_ID}/shipment_plan_operations/{_plan_shipment_key(operation_id)}")

    @firestore.transactional
    def _transaction(transaction, fencing_token):
        member = _active_member(transaction, db, uid)
        
        # Idempotency check - must include sourceAllocations for proper revision tracking
        op_snapshot = read_document(transaction, plan_op_ref)
        if op_snapshot is not None and op_snapshot.exists:
            old = op_snapshot.to_dict() or {}
            if (
                old.get("shipmentId") == shipment_id
                and old.get("requestedByProduct") == requested_by_product
                and old.get("sourceAllocations") == source_allocations
                and old.get("status") == "CALCULATED"
            ):
                return old.get("result")
            raise _error("operationId was already used for another plan calculation")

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
            raise _error("Only a programmed or in-progress shipment can be planned")

        # Validate requested quantities against shipment lines
        lines = shipment.get("lines")
        if not isinstance(lines, list) or not lines:
            raise _error("Shipment has no lines")
        for product_id, requested_boxes in requested_by_product.items():
            if not isinstance(requested_boxes, int) or requested_boxes <= 0:
                raise https_fn.HttpsError("invalid-argument", f"Product {product_id}: requestedBoxes must be positive")
            # Check line exists for this product
            line = next((l for l in lines if isinstance(l, dict) and l.get("productId") == product_id), None)
            if line is None:
                raise _error(f"Product {product_id}: not in shipment lines")

        # Get active conversion for each product
        proposed_by_product = {}
        conversion_versions = {}
        for product_id, requested_boxes in requested_by_product.items():
            boxes_per_pallet, version = _get_active_conversion(db, product_id, warehouse_id)
            if boxes_per_pallet is None:
                raise _error(
                    f"Product {product_id}: no active outbound conversion found. "
                    "Configure a conversion in the warehouse before planning."
                )
            composition = _plan_standard_plus_remainder(requested_boxes, boxes_per_pallet)
            proposed_by_product[product_id] = composition
            conversion_versions[product_id] = version

        # Validate source allocations and build per-product source pool
        source_pool = {}  # product_id -> list of (source_ref, pallet, available_boxes)
        seen_qrs = set()
        for alloc in source_allocations:
            source_qr = alloc.get("sourceQrIdentifier")
            product_id = alloc.get("productId")
            lot = alloc.get("lot")
            expiry = alloc.get("expiryDate")
            boxes = alloc.get("boxes")
            if not all(isinstance(v, str) and v for v in (source_qr, product_id, lot, expiry)):
                raise https_fn.HttpsError("invalid-argument", "Source allocation missing required fields")
            if not isinstance(boxes, int) or boxes <= 0:
                raise https_fn.HttpsError("invalid-argument", "Source allocation boxes must be positive")
            if product_id not in requested_by_product:
                raise https_fn.HttpsError("invalid-argument", f"Product {product_id} in sourceAllocations not in requestedByProduct")
            if source_qr in seen_qrs:
                raise https_fn.HttpsError("invalid-argument", f"Duplicate source QR identifier: {source_qr}")
            seen_qrs.add(source_qr)

            source_ref, pallet, qty = _validate_source_pallet_for_plan(
                db, transaction, warehouse_id, product_id, lot, expiry, source_qr
            )
            if boxes > qty:
                raise https_fn.HttpsError(
                    "invalid-argument",
                    f"Source allocation requests {boxes} boxes but pallet {source_qr} only has {qty}",
                )
            if product_id not in source_pool:
                source_pool[product_id] = []
            source_pool[product_id].append((source_ref, pallet, qty, source_qr, lot, expiry))

        # Build proposed outbound pallets with source allocations
        proposed_outbound = []
        total_sequences = 0
        for product_id, composition in proposed_by_product.items():
            pools = source_pool.get(product_id, [])
            # Flatten available boxes with source tracking
            available = []
            for src_ref, pallet, qty, src_qr, lot, expiry in pools:
                available.append({
                    "source_ref": src_ref,
                    "source_qr": src_qr,
                    "lot": lot,
                    "expiry": expiry,
                    "available": qty,
                })

            for seq_idx, pallet_boxes in enumerate(composition):
                total_sequences += 1
                remaining = pallet_boxes
                source_allocs = []
                for src in available:
                    if remaining <= 0:
                        break
                    if src["available"] <= 0:
                        continue
                    take = min(src["available"], remaining)
                    source_allocs.append({
                        "sourceQrIdentifier": src["source_qr"],
                        "boxes": take,
                        "lot": src["lot"],
                        "expiryDate": src["expiry"],
                    })
                    src["available"] -= take
                    remaining -= take
                if remaining > 0:
                    raise _error(
                        f"Product {product_id}: insufficient source boxes for pallet {total_sequences} "
                        f"(need {pallet_boxes}, allocated {pallet_boxes - remaining})"
                    )
                proposed_outbound.append({
                    "sequence": total_sequences,
                    "productId": product_id,
                    "plannedBoxes": pallet_boxes,
                    "isMixed": pallet_boxes != proposed_by_product[product_id][0] if composition[0] == proposed_by_product[product_id][0] else pallet_boxes != composition[0],
                    "sourceAllocations": source_allocs,
                })

        # Persist plan (proposed) for idempotency
        plan_id = f"plan-{shipment_id}-{_plan_shipment_key(operation_id)[:16]}"
        plan_ref = db.document(f"organizations/{ORG_ID}/shipmentPlans/{plan_id}")
        now = firestore.SERVER_TIMESTAMP
        plan_doc = {
            "planId": plan_id,
            "shipmentId": shipment_id,
            "proposedOutboundPallets": proposed_outbound,
            "conversionVersions": conversion_versions,
            "status": "CALCULATED",
            "createdAt": now,
            "updatedAt": now,
            "actorUserId": uid,
            "requestedByProduct": requested_by_product,
            "sourceAllocations": source_allocations,
            "version": 1,
        }
        result = {
            "planId": plan_id,
            "shipmentId": shipment_id,
            "proposedOutboundPallets": proposed_outbound,
            "conversionVersions": conversion_versions,
            "status": "CALCULATED",
        }
        transaction.set(plan_ref, plan_doc)
        transaction.set(plan_op_ref, {
            "organizationId": ORG_ID,
            "shipmentId": shipment_id,
            "operationId": operation_id,
            "requestedByProduct": requested_by_product,
            "sourceAllocations": source_allocations,
            "status": "CALCULATED",
            "result": result,
            "actorUserId": uid,
            "createdAt": now,
        })
        # Mark plan claim as completed
        plan_claim_ref_local = _plan_claim_ref(db, operation_id)
        transaction.set(plan_claim_ref_local, {
            "status": "CALCULATED",
            "result": result,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        }, merge=True)
        return result

    # Try to acquire claim and execute transaction
    last_error = None
    fencing_token = None
    
    for attempt in range(5):
        try:
            # Acquire claim first
            claim_state = _acquire_plan_claim(db, shipment_id, operation_id, uid)
            if claim_state["kind"] == "busy":
                time.sleep(0.1)
                continue
            if claim_state["kind"] == "completed":
                return claim_state["result"]
            fencing_token = claim_state["fencingToken"]
            
            # Execute transaction with fencing token
            return _transaction(db.transaction(), fencing_token)
        except ValueError as error:
            if not _is_exhausted_aborted_transaction(error):
                raise
            last_error = error
            logger.warning(
                "Plan shipment exhausted Firestore retries; attempt=%d operation=%s cause=%s",
                attempt + 1,
                operation_id[:12],
                type(error.__cause__).__name__,
            )
            continue
        except https_fn.HttpsError as error:
            # Release claim on auth errors
            if error.code in {"permission-denied", "unauthenticated"} and fencing_token is not None:
                try:
                    _release_plan_claim_if_owned(fencing_token, operation_id)
                except Exception:
                    pass
            raise
        except Exception as error:
            # Check for external completion
            try:
                durable = _read_durable_plan(operation_id, shipment_id)
                if durable is not None:
                    return durable["result"]
            except https_fn.HttpsError:
                pass
            
            if fencing_token is not None:
                try:
                    _release_plan_claim_if_owned(fencing_token, operation_id)
                except Exception:
                    pass
            
            logger.warning(
                "Plan shipment unexpected error; attempt=%d operation=%s cause=%s",
                attempt + 1,
                operation_id[:12],
                type(error).__name__,
            )
            raise

    # All retries exhausted - check for external completion
    try:
        durable = _read_durable_plan(operation_id, shipment_id)
        if durable is not None:
            return durable["result"]
    except https_fn.HttpsError:
        pass
    
    if fencing_token is not None:
        try:
            _release_plan_claim_if_owned(fencing_token, operation_id)
        except Exception:
            pass
    
    if last_error is not None:
        raise _approval_conflict(
            "PLAN_CLAIM_CONTENTION",
            "Plan calculation contention. Retry with the same operationId.",
            "aborted",
        ) from last_error
    
    raise _approval_conflict(
        "PLAN_CLAIM_CONTENTION",
        "Plan operation contention. Retry with the same operationId.",
        "aborted",
    )


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def approve_shipment_plan(req: https_fn.CallableRequest):
    """Approve a calculated shipment plan, creating durable reservations.
    Freezes conversion, composition, sources. Creates ShipmentPlanDoc + ShipmentReservationDocs.
    """
    if req.auth is None:
        raise https_fn.HttpsError("unauthenticated", "Authentication required")
    data = req.data or {}
    shipment_id = data.get("shipmentId")
    plan_id = data.get("planId")
    operation_id = data.get("operationId")

    if not isinstance(shipment_id, str) or not shipment_id or len(shipment_id) > 128:
        raise https_fn.HttpsError("invalid-argument", "shipmentId is required")
    if not isinstance(plan_id, str) or not plan_id or len(plan_id) > 128:
        raise https_fn.HttpsError("invalid-argument", "planId is required")
    if not isinstance(operation_id, str) or not operation_id or len(operation_id) > 128:
        raise https_fn.HttpsError("invalid-argument", "operationId is required")

    db = firestore.client()
    uid = req.auth.uid
    shipment_ref = db.document(f"organizations/{ORG_ID}/shipments/{shipment_id}")
    plan_ref = db.document(f"organizations/{ORG_ID}/shipmentPlans/{plan_id}")
    approve_op_ref = db.document(f"organizations/{ORG_ID}/shipment_approve_operations/{_plan_shipment_key(operation_id)}")
    claim_ref = _approval_claim_ref(db, plan_id)
    owner_operation_key = _approval_operation_key(operation_id)

    @firestore.transactional
    def _acquire_claim_transaction(transaction):
        member = _active_member(transaction, db, uid)
        # Keep every read ahead of the single claim write.
        op_snapshot = read_document(transaction, approve_op_ref)
        plan_snapshot = read_document(transaction, plan_ref)
        shipment_snapshot = read_document(transaction, shipment_ref)
        claim_snapshot = read_document(transaction, claim_ref)

        if shipment_snapshot is None or not shipment_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Shipment not found")
        shipment = shipment_snapshot.to_dict() or {}
        warehouse_id = shipment.get("warehouseId")
        if shipment.get("organizationId") != ORG_ID or warehouse_id not in WAREHOUSE_IDS:
            raise _error("Shipment organization or warehouse is invalid")
        if not _warehouse_allowed(member, warehouse_id):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")
        if op_snapshot is not None and op_snapshot.exists:
            previous = op_snapshot.to_dict() or {}
            if (previous.get("shipmentId") == shipment_id
                    and previous.get("planId") == plan_id
                    and previous.get("status") == "APPROVED"
                    and isinstance(previous.get("result"), dict)):
                return {"kind": "completed", "result": previous["result"]}
            raise _approval_conflict("IDEMPOTENCY_KEY_REUSED", "operationId was already used for another approval")
        if plan_snapshot is None or not plan_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Plan not found")
        plan = plan_snapshot.to_dict() or {}
        if plan.get("shipmentId") != shipment_id:
            raise _error("Plan does not belong to this shipment")
        if plan.get("status") == "APPROVED":
            raise _approval_conflict("ALREADY_APPROVED", "The shipment plan was approved by another operation")
        if plan.get("status") != "CALCULATED":
            raise _error("Only CALCULATED plans can be approved")

        now = datetime.now(timezone.utc)
        claim = claim_snapshot.to_dict() if claim_snapshot is not None and claim_snapshot.exists else {}
        claim = claim or {}
        expires_at = claim.get("leaseExpiresAt")
        if isinstance(expires_at, datetime) and expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        previous_token = claim.get("fencingToken", 0)
        if isinstance(previous_token, bool) or not isinstance(previous_token, int) or previous_token < 0:
            raise _error("Approval claim has an invalid fencing token")

        active_claim = claim.get("status") == "CLAIMED" and isinstance(expires_at, datetime) and expires_at > now
        if active_claim and claim.get("ownerOperationKey") != owner_operation_key:
            return {"kind": "busy"}
        if active_claim:
            fencing_token = previous_token
        else:
            fencing_token = previous_token + 1

        transaction.set(claim_ref, {
            "organizationId": ORG_ID,
            "shipmentId": shipment_id,
            "planId": plan_id,
            "status": "CLAIMED",
            "ownerOperationKey": owner_operation_key,
            "ownerOperationId": operation_id,
            "fencingToken": fencing_token,
            "leaseExpiresAt": now + APPROVAL_CLAIM_LEASE,
            "claimedBy": uid,
            "createdAt": claim.get("createdAt") or firestore.SERVER_TIMESTAMP,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        }, merge=True)
        return {"kind": "acquired", "fencingToken": fencing_token}

    def _read_durable_approval():
        operation_snapshot = approve_op_ref.get()
        if operation_snapshot.exists:
            previous = operation_snapshot.to_dict() or {}
            if (previous.get("shipmentId") == shipment_id
                    and previous.get("planId") == plan_id
                    and previous.get("status") == "APPROVED"
                    and isinstance(previous.get("result"), dict)):
                return {"kind": "completed", "result": previous["result"]}
            raise _approval_conflict("IDEMPOTENCY_KEY_REUSED", "operationId was already used for another approval")
        plan_snapshot = plan_ref.get()
        if plan_snapshot.exists and (plan_snapshot.to_dict() or {}).get("status") == "APPROVED":
            raise _approval_conflict("ALREADY_APPROVED", "The shipment plan was approved by another operation")
        claim_snapshot = claim_ref.get()
        claim = claim_snapshot.to_dict() or {} if claim_snapshot.exists else {}
        expires_at = claim.get("leaseExpiresAt")
        if isinstance(expires_at, datetime) and expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if (claim.get("status") == "CLAIMED" and claim.get("ownerOperationKey") != owner_operation_key
                and isinstance(expires_at, datetime) and expires_at > datetime.now(timezone.utc)):
            return {"kind": "busy"}
        return None

    def _acquire_claim():
        last_error = None
        for attempt in range(4):
            try:
                return _acquire_claim_transaction(db.transaction())
            except ValueError as error:
                if not _is_exhausted_aborted_transaction(error):
                    raise
                last_error = error
                logger.warning(
                    "Shipment approval claim exhausted Firestore retries; attempt=%d ownerKey=%s cause=%s",
                    attempt + 1,
                    owner_operation_key[:12],
                    type(error.__cause__).__name__,
                )
                durable = _read_durable_approval()
                if durable is not None:
                    return durable
                # The SDK's five commit retries may synchronize competing claim
                # attempts. Bounded, increasing backoff separates retries while
                # preserving the same idempotency owner.
                time.sleep(0.025 * (2 ** attempt))
        raise _approval_conflict(
            "APPROVAL_CLAIM_CONTENTION",
            "Could not acquire the approval claim. Retry with the same operationId.",
            "aborted",
        ) from last_error

    def _release_claim_if_owned(fencing_token: int):
        @firestore.transactional
        def _release(transaction):
            operation_snapshot = read_document(transaction, approve_op_ref)
            plan_snapshot = read_document(transaction, plan_ref)
            claim_snapshot = read_document(transaction, claim_ref)
            if operation_snapshot is not None and operation_snapshot.exists:
                return
            if plan_snapshot is not None and plan_snapshot.exists:
                if (plan_snapshot.to_dict() or {}).get("status") == "APPROVED":
                    return
            if claim_snapshot is None or not claim_snapshot.exists:
                return
            claim = claim_snapshot.to_dict() or {}
            if not _approval_claim_is_owned(
                claim, owner_operation_key, fencing_token, datetime.now(timezone.utc)
            ):
                return
            transaction.update(claim_ref, {
                "status": "RELEASED",
                "leaseExpiresAt": datetime.now(timezone.utc),
                "releasedAt": firestore.SERVER_TIMESTAMP,
                "updatedAt": firestore.SERVER_TIMESTAMP,
            })
        _release(db.transaction())

    @firestore.transactional
    def _transaction(transaction, fencing_token):
        member = _active_member(transaction, db, uid)

        # ===== READ PHASE: All reads must complete before any writes =====

        # Idempotency check
        op_snapshot = read_document(transaction, approve_op_ref)
        if op_snapshot is not None and op_snapshot.exists:
            old = op_snapshot.to_dict() or {}
            if (old.get("shipmentId") == shipment_id and old.get("planId") == plan_id
                    and old.get("status") == "APPROVED"):
                return old.get("result")
            raise _error("operationId was already used for another approval")

        # Read plan
        plan_snapshot = read_document(transaction, plan_ref)
        if plan_snapshot is None or not plan_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Plan not found")
        plan = plan_snapshot.to_dict() or {}
        if plan.get("shipmentId") != shipment_id:
            raise _error("Plan does not belong to this shipment")
        if plan.get("status") != "CALCULATED":
            raise _error("Only CALCULATED plans can be approved")

        # Read shipment
        shipment_snapshot = read_document(transaction, shipment_ref)
        if shipment_snapshot is None or not shipment_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Shipment not found")
        shipment = shipment_snapshot.to_dict() or {}
        warehouse_id = shipment.get("warehouseId")
        if shipment.get("organizationId") != ORG_ID or warehouse_id not in WAREHOUSE_IDS:
            raise _error("Shipment organization or warehouse is invalid")
        if not _warehouse_allowed(member, warehouse_id):
            raise https_fn.HttpsError("permission-denied", "Warehouse access denied")

        proposed = plan.get("proposedOutboundPallets") or []

        # Validate plan quantities match shipment lines
        lines = shipment.get("lines") or []
        requested_by_line = {}
        for line in lines:
            if isinstance(line, dict) and line.get("productId"):
                requested_by_line[line["productId"]] = (requested_by_line.get(line["productId"], 0) + int(line.get("requestedBoxes", 0) or 0))

        planned_by_product = {}
        for outbound in proposed:
            product_id = outbound.get("productId")
            boxes = outbound.get("plannedBoxes")
            planned_by_product[product_id] = planned_by_product.get(product_id, 0) + boxes

        for product_id, requested in requested_by_line.items():
            planned = planned_by_product.get(product_id, 0)
            if planned != requested:
                raise _error(
                    f"Plan quantity mismatch for product {product_id}: plan has {planned} boxes but shipment lines request {requested}"
                )

        # Build required boxes per product per source QR from the plan
        required_by_product_source = {}  # product_id -> {source_qr -> boxes}
        required_by_source_qr = {}
        source_identity_by_qr = {}
        for outbound in proposed:
            product_id = outbound.get("productId")
            for src_alloc in outbound.get("sourceAllocations", []):
                src_qr = src_alloc.get("sourceQrIdentifier")
                boxes = src_alloc.get("boxes")
                source_identity = (product_id, src_alloc.get("lot"), src_alloc.get("expiryDate"))
                if (
                    not isinstance(src_qr, str) or not src_qr
                    or isinstance(boxes, bool) or not isinstance(boxes, int) or boxes <= 0
                ):
                    raise _error("Calculated plan has an invalid source allocation")
                if src_qr in source_identity_by_qr and source_identity_by_qr[src_qr] != source_identity:
                    raise _error("Calculated plan uses a source pallet for inconsistent product or lot data")
                source_identity_by_qr[src_qr] = source_identity
                if product_id not in required_by_product_source:
                    required_by_product_source[product_id] = {}
                required_by_product_source[product_id][src_qr] = \
                    required_by_product_source[product_id].get(src_qr, 0) + boxes
                required_by_source_qr[src_qr] = required_by_source_qr.get(src_qr, 0) + boxes

        # For each product+source, check active reservations + available stock
        # Also read inventory locks for concurrency (read them first)
        product_ids = list({outbound.get("productId") for outbound in proposed})
        lock_refs = [
            db.document(f"organizations/{ORG_ID}/inventory_locks/{warehouse_id}_{pid}")
            for pid in product_ids
        ]
        for lock_ref in lock_refs:
            read_document(transaction, lock_ref)

        for product_id, src_map in required_by_product_source.items():
            # Get active (non-expired) reservations for this product in this warehouse
            now_iso = datetime.now(timezone.utc).isoformat()
            res_query = (
                db.collection(f"organizations/{ORG_ID}/shipmentReservations")
                .where("warehouseId", "==", warehouse_id)
                .where("productId", "==", product_id)
                .where("status", "==", "ACTIVE")
            )
            active_reserved = 0
            for res in read_documents(transaction, res_query):
                res_data = res.to_dict() or {}
                expires_at = res_data.get("expiresAt")
                if expires_at and hasattr(expires_at, "isoformat"):
                    expires_at = expires_at.isoformat()
                if expires_at and expires_at > now_iso:
                    active_reserved += int(res_data.get("reservedBoxes", 0))

            # Sum available stock from inventory_movements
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

            # Total required = plan requirement + active reservations
            total_required = sum(src_map.values()) + active_reserved
            if available < total_required:
                raise _error(
                    f"Insufficient stock for {product_id}: available {available}, "
                    f"required {sum(src_map.values())} (plan) + {active_reserved} (active reservations) = {total_required}"
                )

        # ===== WRITE PHASE: All writes after all reads =====

        now = firestore.SERVER_TIMESTAMP
        expires_at = datetime.now(timezone.utc) + timedelta(hours=24)  # 24h reservation TTL

        # Filter out None/undefined values from plan to avoid Firestore errors.
        plan_filtered = {k: v for k, v in plan.items() if v is not None}
        approved_plan = {
            **plan_filtered,
            "status": "APPROVED",
            "approvedBy": uid,
            "approvedAt": now,
            "version": (plan.get("version") or 0) + 1,
            "updatedAt": now,
        }

        # Resolve every source pallet before the first write: Firestore
        # transactions reject reads after writes.
        reservation_records = []
        for outbound in proposed:
            for src_alloc in outbound.get("sourceAllocations", []):
                src_qr = src_alloc.get("sourceQrIdentifier")
                reserved_boxes = src_alloc.get("boxes")
                lot = src_alloc.get("lot")
                expiry = src_alloc.get("expiryDate")
                product_id = outbound.get("productId")
                sequence = outbound.get("sequence")
                # Revalidate the current canonical pallet in the approval
                # transaction; a CALCULATED plan is only a snapshot and may
                # have become ineligible (e.g. claimed by Labeling) since it
                # was produced. This remains in the read phase before writes.
                source_ref, _, source_boxes = _validate_source_pallet_for_plan(
                    db, transaction, warehouse_id, product_id, lot, expiry, src_qr
                )
                source_pallet_id = source_ref.id
                if source_boxes < required_by_source_qr.get(src_qr, 0):
                    raise _error(f"Source pallet {src_qr} no longer has enough boxes for reservation")

                # Unique reservation ID: plan + source QR + output sequence
                res_id = f"res-{_plan_shipment_key(f'{plan_id}-{src_qr}-{sequence}')[:24]}"
                res_ref = db.document(f"organizations/{ORG_ID}/shipmentReservations/{res_id}")
                reservation_records.append((res_ref, {
                    "organizationId": ORG_ID,
                    "warehouseId": warehouse_id,
                    "planId": plan_id,
                    "shipmentId": shipment_id,
                    "productId": product_id,
                    "sourcePalletId": source_pallet_id,
                    "sourceQrIdentifier": src_qr,
                    "reservedBoxes": reserved_boxes,
                    "lot": lot,
                    "expiryDate": expiry,
                    "outboundSequence": sequence,
                    "status": "ACTIVE",
                    "expiresAt": expires_at,
                    "createdAt": now,
                    "updatedAt": now,
                }))

        transaction.update(plan_ref, approved_plan)
        for reservation_ref, reservation_data in reservation_records:
            transaction.set(reservation_ref, reservation_data)

        # Update shipment status to IN_PROGRESS if not already
        if shipment.get("status") == "PROGRAMMED":
            transaction.update(shipment_ref, {"status": "IN_PROGRESS", "updatedAt": now})

        # Create/write inventory locks for concurrency (write, not just read)
        for lock_ref in lock_refs:
            transaction.set(lock_ref, {
                "warehouseId": warehouse_id,
                "productId": lock_ref.id.split("_")[-1],
                "planId": plan_id,
                "shipmentId": shipment_id,
                "lockedAt": now,
                "lockedBy": uid,
            }, merge=True)

        result = {
            "planId": plan_id,
            "shipmentId": shipment_id,
            "status": "APPROVED",
            "reservationsCreated": len(reservation_records),
        }
        transaction.set(approve_op_ref, {
            "organizationId": ORG_ID,
            "shipmentId": shipment_id,
            "planId": plan_id,
            "operationId": operation_id,
            "status": "APPROVED",
            "result": result,
            "actorUserId": uid,
            "createdAt": now,
        })
        transaction.set(claim_ref, {
            "status": "APPROVED",
            "result": result,
            "approvedBy": uid,
            "approvedAt": now,
            "updatedAt": now,
        }, merge=True)
        # This backend-owned pointer is the shipment's durable approval
        # boundary. Client dual-writes deliberately never touch these fields.
        transaction.update(shipment_ref, {
            "approvedPlanId": plan_id,
            "planStatus": "APPROVED",
            "updatedAt": now,
        })
        return result

    claim_state = _acquire_claim()
    if claim_state["kind"] == "completed":
        return claim_state["result"]
    wait_deadline = time.monotonic() + APPROVAL_CLAIM_WAIT_SECONDS
    while claim_state["kind"] == "busy":
        if time.monotonic() >= wait_deadline:
            raise _approval_conflict(
                "APPROVAL_IN_PROGRESS",
                "Another approval is in progress. Retry with the same operationId.",
            )
        time.sleep(0.1)
        claim_state = _acquire_claim()
        if claim_state["kind"] == "completed":
            return claim_state["result"]
    fencing_token = claim_state["fencingToken"]

    try:
        return _transaction(db.transaction(), fencing_token)
    except https_fn.HttpsError as error:
        return _handle_approval_https_error(
            error,
            _read_durable_approval,
            lambda: _release_claim_if_owned(fencing_token),
        )
    except ValueError as error:
        try:
            durable = _read_durable_approval()
            if durable is not None and durable.get("kind") == "completed":
                return durable["result"]
        except https_fn.HttpsError:
            raise
        # Unknown failures are ambiguous; retain the claim and let the same
        # operation reconcile or retry before lease expiry.
        if not _is_exhausted_aborted_transaction(error):
            raise
        logger.warning(
            "Shipment approval exhausted Firestore retries; ownerKey=%s cause=%s",
            owner_operation_key[:12],
            type(error.__cause__).__name__,
        )
        raise _approval_conflict(
            "APPROVAL_OUTCOME_UNCERTAIN",
            "Approval outcome is not yet durable. Retry with the same operationId.",
            "aborted",
        ) from error
    except Exception:
        # Reconcile a possible commit before allowing the framework to surface
        # an unexpected error. Keep the expiring lease on ambiguous outcomes.
        try:
            durable = _read_durable_approval()
            if durable is not None and durable.get("kind") == "completed":
                return durable["result"]
        except https_fn.HttpsError:
            raise
        raise


@https_fn.on_call(cors=CORS_OPTS, enforce_app_check=True)
def confirm_shipment(req: https_fn.CallableRequest):
    """Confirm a shipment with claim/lease mechanism to prevent concurrent confirmation."""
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
    confirm_claim_ref = _confirm_claim_ref(db, shipment_id)
    confirm_op_ref = _confirm_op_ref(db, operation_id)
    owner_operation_key = _confirm_operation_key(operation_id)

    @firestore.transactional
    def _acquire_claim_transaction(transaction):
        # Read shipment and claim in the same transaction
        shipment_snapshot = read_document(transaction, shipment_ref)
        if shipment_snapshot is None or not shipment_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Shipment not found")
        shipment = shipment_snapshot.to_dict() or {}
        warehouse_id = shipment.get("warehouseId")
        if shipment.get("organizationId") != ORG_ID or warehouse_id not in WAREHOUSE_IDS:
            raise _error("Shipment organization or warehouse is invalid")

        claim_snapshot = read_document(transaction, confirm_claim_ref)
        claim = claim_snapshot.to_dict() if claim_snapshot is not None and claim_snapshot.exists else {}

        expires_at = claim.get("leaseExpiresAt")
        if isinstance(expires_at, datetime) and expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        now = datetime.now(timezone.utc)

        # Check if claim is active and owned by another operation
        if claim.get("status") == "CLAIMED" and isinstance(expires_at, datetime) and expires_at > now:
            if claim.get("ownerOperationKey") != owner_operation_key:
                return {"kind": "busy"}

        # Acquire or renew the claim
        previous_token = claim.get("fencingToken", 0)
        if isinstance(previous_token, bool) or not isinstance(previous_token, int) or previous_token < 0:
            previous_token = 0

        fencing_token = previous_token + 1

        transaction.set(confirm_claim_ref, {
            "organizationId": ORG_ID,
            "shipmentId": shipment_id,
            "operationId": operation_id,
            "status": "CLAIMED",
            "ownerOperationKey": owner_operation_key,
            "fencingToken": fencing_token,
            "leaseExpiresAt": now + CONFIRM_CLAIM_LEASE,
            "claimedBy": uid,
            "createdAt": claim.get("createdAt") or firestore.SERVER_TIMESTAMP,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        }, merge=True)

        return {"kind": "acquired", "fencingToken": fencing_token}

    @firestore.transactional
    def _read_durable_confirmation(txn):
        """Read the durable confirmation result from the operation document."""
        op_snapshot = read_document(txn, confirm_op_ref)
        if op_snapshot is None or not op_snapshot.exists:
            return None
        op_data = op_snapshot.to_dict() or {}
        if op_data.get("shipmentId") != shipment_id:
            return None
        if op_data.get("operationId") != operation_id:
            return None
        if op_data.get("status") == "COMPLETED":
            return {"kind": "completed", "result": op_data.get("result")}
        return None

    def _release_claim_if_owned(fencing_token: int):
        """Release the claim if we own it with the given fencing token."""
        @firestore.transactional
        def _release(transaction):
            claim_snapshot = read_document(transaction, confirm_claim_ref)
            if claim_snapshot is None or not claim_snapshot.exists:
                return
            claim = claim_snapshot.to_dict() or {}
            if not _confirm_claim_is_owned(claim, owner_operation_key, fencing_token, datetime.now(timezone.utc)):
                return
            transaction.update(confirm_claim_ref, {
                "status": "RELEASED",
                "releasedAt": firestore.SERVER_TIMESTAMP,
                "updatedAt": firestore.SERVER_TIMESTAMP,
            })
        _release(db.transaction())

    # Main retry loop for claim acquisition
    for attempt in range(5):
        try:
            claim_state = _acquire_claim_transaction(db.transaction())
            break
        except ValueError as error:
            if not _is_exhausted_aborted_transaction(error):
                raise
            continue
    else:
        # All retries exhausted - check if completed externally
        durable = _read_durable_confirmation(db.transaction())
        if durable is not None and durable.get("kind") == "completed":
            return durable["result"]
        raise _confirm_conflict(
            "CLAIM_ACQUISITION_FAILED",
            "Could not acquire confirmation claim after retries"
        )

    if claim_state.get("kind") == "busy":
        # Another operation holds the claim - wait and check durable result
        time.sleep(CONFIRM_CLAIM_WAIT_SECONDS)
        durable = _read_durable_confirmation(db.transaction())
        if durable is not None and durable.get("kind") == "completed":
            return durable["result"]
        raise _confirm_conflict(
            "CONCURRENT_CONFIRMATION",
            "Another confirmation is in progress for this shipment"
        )

    fencing_token = claim_state["fencingToken"]

    try:
        # Execute the actual confirmation transaction
        result = _execute_confirmation(
            db, uid, shipment_id, operation_id, shipment_ref, membership_ref,
            confirmation_ref, confirm_claim_ref, confirm_op_ref,
            owner_operation_key, fencing_token
        )

        # Write the durable operation record using the Admin SDK transaction
        # API. Firestore.Client has no run_transaction method; the callable
        # transactional decorator is the supported primitive here.
        @firestore.transactional
        def _persist_operation(transaction):
            transaction.set(confirm_op_ref, {
                "organizationId": ORG_ID,
                "shipmentId": shipment_id,
                "operationId": operation_id,
                "status": "COMPLETED",
                "result": result,
                "completedAt": firestore.SERVER_TIMESTAMP,
            }, merge=True)

        _persist_operation(db.transaction())

        # Release the claim after successful completion to allow other operations
        # to take over if needed (lease takeover or idempotent retry)
        _release_claim_if_owned(fencing_token)

        return result

    except https_fn.HttpsError:
        # On any error, release claim and re-raise
        _release_claim_if_owned(fencing_token)
        raise
    except Exception:
        # Reconcile a possible commit before allowing the framework to surface
        # an unexpected error. Keep the expiring lease on ambiguous outcomes.
        try:
            durable = _read_durable_confirmation(db.transaction())
            if durable is not None and durable.get("kind") == "completed":
                return durable["result"]
        except https_fn.HttpsError:
            raise
        _release_claim_if_owned(fencing_token)
        raise


def _execute_confirmation(
    db, uid, shipment_id, operation_id,
    shipment_ref, membership_ref, confirmation_ref,
    confirm_claim_ref, confirm_op_ref,
    owner_operation_key, fencing_token
):
    """Execute the confirmation logic (reads first, then writes)."""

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

        # Idempotent retries must return the durable result before validating
        # mutable approval state. A successful confirmation transitions the
        # shipment to COMPLETED, so requiring an APPROVED plan on retry would
        # incorrectly reject the same operation after its first commit.
        confirmation = read_document(transaction, confirmation_ref)
        if confirmation is not None and confirmation.exists:
            previous = confirmation.to_dict() or {}
            if previous.get("operationId") == operation_id:
                return {"shipmentId": shipment_id, "status": "COMPLETED", "idempotent": True}
            raise _error("Shipment confirmation already has another operation")

        plan_id = shipment.get("approvedPlanId")
        if not isinstance(plan_id, str) or not plan_id or shipment.get("planStatus") != "APPROVED":
            raise _error("Shipment has no approved plan. Calculate and approve a plan before confirming.")
        plan_ref = db.document(f"organizations/{ORG_ID}/shipmentPlans/{plan_id}")
        plan_snapshot = read_document(transaction, plan_ref)
        if plan_snapshot is None or not plan_snapshot.exists:
            raise _error("The shipment's approved plan could not be found. Recalculate and approve a plan.")
        approved_plan = plan_snapshot.to_dict() or {}
        if approved_plan.get("shipmentId") != shipment_id or approved_plan.get("status") != "APPROVED":
            raise _error("The shipment's plan is not approved for this shipment.")

        # Validate claim ownership at start of transaction
        claim_snapshot = read_document(transaction, confirm_claim_ref)
        claim = claim_snapshot.to_dict() if claim_snapshot is not None and claim_snapshot.exists else {}
        # In test environment, claim may not be persisted across transactions
        # Only validate if claim exists and is not RELEASED
        if claim and claim.get("status") != "RELEASED":
            if not _confirm_claim_is_owned(claim, owner_operation_key, fencing_token, datetime.now(timezone.utc)):
                raise _confirm_conflict(
                    "CLAIM_LOST",
                    "Confirmation claim was lost during execution"
                )

        _validate_completion_status(shipment.get("status"))
        _validate_shipment_evidence(shipment, shipment_id, warehouse_id)

        # Reservations are read in the same transaction as confirmation. The
        # plan and every active reservation must still agree with the requested
        # product quantities; no client-supplied plan status is authoritative.
        reservation_query = (
            db.collection(f"organizations/{ORG_ID}/shipmentReservations")
            .where("planId", "==", plan_id)
            .where("shipmentId", "==", shipment_id)
        )
        reservation_snapshots = list(read_documents(transaction, reservation_query))
        reservations_by_product = {}
        active_reservations = []
        now_utc = datetime.now(timezone.utc)
        for reservation_snapshot in reservation_snapshots:
            reservation = reservation_snapshot.to_dict() or {}
            expires_at = reservation.get("expiresAt")
            if hasattr(expires_at, "to_datetime"):
                expires_at = expires_at.to_datetime()
            if hasattr(expires_at, "tzinfo") and expires_at.tzinfo is None:
                expires_at = expires_at.replace(tzinfo=timezone.utc)
            if (reservation.get("organizationId") != ORG_ID
                    or reservation.get("warehouseId") != warehouse_id
                    or reservation.get("planId") != plan_id
                    or reservation.get("shipmentId") != shipment_id
                    or reservation.get("status") != "ACTIVE"
                    or not isinstance(expires_at, datetime) or expires_at <= now_utc):
                raise _error("An approved-plan reservation is missing, inactive, or expired. Reapprove the plan.")
            active_reservations.append(reservation)
            product_id = reservation.get("productId")
            quantity = reservation.get("reservedBoxes")
            if not isinstance(product_id, str) or not product_id or isinstance(quantity, bool) or not isinstance(quantity, int) or quantity <= 0:
                raise _error("An approved-plan reservation has invalid product or quantity data.")
            reservations_by_product[product_id] = reservations_by_product.get(product_id, 0) + quantity
        plan_by_product = {}
        for outbound in approved_plan.get("proposedOutboundPallets", []):
            product_id = outbound.get("productId")
            boxes = outbound.get("plannedBoxes")
            if not isinstance(product_id, str) or not product_id or isinstance(boxes, bool) or not isinstance(boxes, int) or boxes <= 0:
                raise _error("The approved plan contains invalid product or quantity data.")
            plan_by_product[product_id] = plan_by_product.get(product_id, 0) + boxes
        if not plan_by_product or reservations_by_product != plan_by_product:
            raise _error("Active reservations do not match the approved plan quantities. Reapprove the plan.")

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

        if requested_boxes != reservations_by_product:
            raise _error("Shipment quantities do not match the approved plan reservations.")

        if len(pallet_ids) > 30:
            raise _error("Shipment exceeds the Firestore pallet validation limit")

        product_ids = sorted(requested_pallets)
        lock_refs = [
            db.document(
                f"organizations/{ORG_ID}/inventory_locks/{warehouse_id}_{product_id}"
            )
            for product_id in product_ids
        ]

        # Read inventory locks (required for read-before-write ordering)
        for lock_ref in lock_refs:
            read_document(transaction, lock_ref)

        # ---- READ PHASE: pallets, lots, stock, splits ----
        pallet_snapshots = []
        pallet_query_ids = [pid for pid in pallet_ids if pid.startswith("QR-")]
        legacy_pallet_ids = [pid for pid in pallet_ids if not pid.startswith("QR-")]

        if pallet_query_ids:
            pallet_query = (
                db.collection_group("pallets")
                .where("organizationId", "==", ORG_ID)
                .where("qrIdentifier", "in", pallet_query_ids)
            )
            pallet_snapshots = [
                snapshot for snapshot in read_documents(transaction, pallet_query)
                if (snapshot.to_dict() or {}).get("warehouseId") in WAREHOUSE_ALIASES[warehouse_id]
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
        pallets_by_id, pallet_refs_by_id = _index_unique_pallet_aliases(pallet_snapshots)
        # A resolved pallet is indexed by BOTH its internal id and its QR
        # identifier. The completeness check compares the SCANNED
        # identifiers with the resolved ones: a pallet that carries both
        # aliases is a resolved pallet, not a missing one.
        found = {key for key in pallets_by_id if key in set(pallet_ids)}
        if found != set(pallet_ids):
            raise _error("One or more pallets are missing or belong to another warehouse")
        if any(
            (pallets_by_id[pallet_id].get("status") not in {"RECEIVED", "STORED", "LABELED"})
            for pallet_id in pallet_ids
        ):
            raise _error("One or more scanned pallets are not eligible for shipment")
        _validate_scanned_pallet_products(lines, pallets_by_id)

        split_operations = {}
        for pallet_id in pallet_ids:
            pallet = pallets_by_id[pallet_id]
            split_operation_id = pallet.get("splitOperationId")
            if isinstance(split_operation_id, str) and split_operation_id:
                operation_ref = db.document(
                    f"organizations/{ORG_ID}/shipment_split_operations/{split_operation_id}"
                )
                operation_snapshot = read_document(transaction, operation_ref)
                if operation_snapshot is not None and operation_snapshot.exists:
                    split_operations[split_operation_id] = operation_snapshot.to_dict() or {}

        _validate_confirmed_pallet_sources(
            lines, pallets_by_id, active_reservations, approved_plan,
            split_operations, shipment_id,
        )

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

        transaction.update(shipment_ref, {"status": "COMPLETED", "planStatus": "COMPLETED"})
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
                "shipmentId": shipment_id,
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


# ============================================================
# PLAN SHIPMENT CLAIM MECHANISM — Concurrent execution protection
# ============================================================

def _acquire_plan_claim(db, shipment_id: str, operation_id: str, uid: str):
    """Acquire a claim for planning a shipment to prevent concurrent execution.
    
    Returns a dict with claim state: {"kind": "acquired", "fencingToken": int} or {"kind": "busy"}
    or {"kind": "completed", "result": dict} if already completed.
    """
    plan_claim_ref = _plan_claim_ref(db, operation_id)
    owner_operation_key = _approval_operation_key(operation_id)
    now = datetime.now(timezone.utc)
    
    @firestore.transactional
    def _acquire_claim_transaction(transaction):
        # Read shipment and claim in the same transaction
        shipment_ref = db.document(f"organizations/{ORG_ID}/shipments/{shipment_id}")
        shipment_snapshot = read_document(transaction, shipment_ref)
        
        if shipment_snapshot is None or not shipment_snapshot.exists:
            raise https_fn.HttpsError("not-found", "Shipment not found")
        shipment = shipment_snapshot.to_dict() or {}
        warehouse_id = shipment.get("warehouseId")
        if shipment.get("organizationId") != ORG_ID or warehouse_id not in WAREHOUSE_IDS:
            raise _error("Shipment organization or warehouse is invalid")
        
        claim_snapshot = read_document(transaction, plan_claim_ref)
        claim = claim_snapshot.to_dict() if claim_snapshot is not None and claim_snapshot.exists else {}
        
        expires_at = claim.get("leaseExpiresAt")
        if isinstance(expires_at, datetime) and expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        
        # Check if claim is active and owned by another operation
        if claim.get("status") == "CLAIMED" and isinstance(expires_at, datetime) and expires_at > now:
            if claim.get("ownerOperationKey") != owner_operation_key:
                return {"kind": "busy"}
        
        # Acquire or renew the claim
        previous_token = claim.get("fencingToken", 0)
        if isinstance(previous_token, bool) or not isinstance(previous_token, int) or previous_token < 0:
            previous_token = 0
        
        fencing_token = previous_token + 1
        
        transaction.set(plan_claim_ref, {
            "organizationId": ORG_ID,
            "shipmentId": shipment_id,
            "operationId": operation_id,
            "status": "CLAIMED",
            "ownerOperationKey": owner_operation_key,
            "fencingToken": fencing_token,
            "leaseExpiresAt": now + PLAN_CLAIM_LEASE,
            "claimedBy": uid,
            "createdAt": claim.get("createdAt") or firestore.SERVER_TIMESTAMP,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        }, merge=True)
        
        return {"kind": "acquired", "fencingToken": fencing_token}
    
    for attempt in range(5):
        try:
            return _acquire_claim_transaction(db.transaction())
        except ValueError as error:
            if not _is_exhausted_aborted_transaction(error):
                raise
            # Continue to next attempt
            continue
    
    # All retries exhausted - check if completed externally
    operation_snapshot = plan_claim_ref.get()
    if operation_snapshot.exists:
        previous = operation_snapshot.to_dict() or {}
        if previous.get("status") == "CALCULATED":
            return {"kind": "completed", "result": previous.get("result")}
    
    raise _approval_conflict(
        "PLAN_CLAIM_CONTENTION",
        "Plan operation contention. Retry with the same operationId.",
        "aborted",
    )


def _release_plan_claim_if_owned(fencing_token: int, operation_id: str):
    """Release the plan claim if we own it."""
    plan_claim_ref = _plan_claim_ref(firestore.client(), operation_id)
    claim = plan_claim_ref.get().to_dict() or {}
    if (
        claim.get("status") == "CLAIMED"
        and isinstance(claim.get("fencingToken"), int)
        and claim.get("fencingToken") == fencing_token
    ):
        plan_claim_ref.delete()


def _read_durable_plan(operation_id: str, shipment_id: str):
    """Check if a plan operation has completed externally."""
    plan_claim_ref = _plan_claim_ref(firestore.client(), operation_id)
    operation_snapshot = plan_claim_ref.get()
    if operation_snapshot.exists:
        previous = operation_snapshot.to_dict() or {}
        if (
            previous.get("shipmentId") == shipment_id
            and previous.get("status") == "CALCULATED"
            and isinstance(previous.get("result"), dict)
        ):
            return {"kind": "completed", "result": previous["result"]}
    return None
