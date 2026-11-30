import { ref, uploadBytes, type FirebaseStorage } from "firebase/storage";

export type ShipmentEvidenceFileSlot =
  | "loadedTrailer"
  | "trailerBox"
  | "internalSeal"
  | "externalSeal"
  | "signedDocument"
  | "invoice";

/**
 * Evidence slots split by WHAT the operator can attach:
 *
 * - PHOTO slots only accept a picture taken in the warehouse.
 * - DOCUMENT slots also accept the original PDF (an invoice or a signed
 *   document). The PDF is stored as-is: it is never rasterized before the
 *   upload.
 */
type ShipmentEvidenceSlotKind = "photo" | "document";

const SLOT_KINDS: Record<ShipmentEvidenceFileSlot, ShipmentEvidenceSlotKind> = {
  loadedTrailer: "photo",
  trailerBox: "photo",
  internalSeal: "photo",
  externalSeal: "photo",
  signedDocument: "document",
  invoice: "document",
};

export const SHIPMENT_EVIDENCE_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;

export const SHIPMENT_EVIDENCE_DOCUMENT_TYPES = [
  ...SHIPMENT_EVIDENCE_IMAGE_TYPES,
  "application/pdf",
] as const;

/** `accept` attribute for a photo slot: images only. */
export const SHIPMENT_EVIDENCE_PHOTO_ACCEPT = SHIPMENT_EVIDENCE_IMAGE_TYPES.join(",");

const FILE_NAMES: Record<Exclude<ShipmentEvidenceFileSlot, "loadedTrailer">, string> = {
  trailerBox: "trailer-box",
  internalSeal: "internal-seal",
  externalSeal: "external-seal",
  signedDocument: "signed-document",
  invoice: "invoice",
};

/**
 * How every evidence slot is named for the OPERATOR.
 *
 * The rejection messages are shown verbatim on the screen, so they must be
 * written in the language the operator reads.
 */
const SLOT_LABELS: Record<ShipmentEvidenceFileSlot, string> = {
  loadedTrailer: "La foto de la carga",
  trailerBox: "El número de caja del tráiler",
  internalSeal: "El sello interno",
  externalSeal: "El sello externo",
  signedDocument: "El documento firmado",
  invoice: "La factura",
};

/** True when the file is a PDF document, whatever the slot that receives it. */
export function isPdfFile(file: { type: string }): boolean {
  return file.type === "application/pdf";
}

/** The MIME types a slot accepts. */
export function shipmentEvidenceAcceptedTypes(slot: ShipmentEvidenceFileSlot): readonly string[] {
  return SLOT_KINDS[slot] === "document"
    ? SHIPMENT_EVIDENCE_DOCUMENT_TYPES
    : SHIPMENT_EVIDENCE_IMAGE_TYPES;
}

/** The `accept` attribute a slot must expose to the file picker. */
export function shipmentEvidenceAcceptAttribute(slot: ShipmentEvidenceFileSlot): string {
  return shipmentEvidenceAcceptedTypes(slot).join(",");
}

/**
 * The rejection message is slot-specific: a photo slot never accepts a PDF,
 * while a document slot does.
 */
function rejectedTypeMessage(slot: ShipmentEvidenceFileSlot): string {
  return SLOT_KINDS[slot] === "document"
    ? `${SLOT_LABELS[slot]} debe ser una imagen JPG, PNG o WebP o un PDF`
    : `${SLOT_LABELS[slot]} debe ser una imagen JPG, PNG o WebP`;
}

function evidenceExtension(file: File): "jpg" | "png" | "webp" | "pdf" {
  if (file.type === "image/png") return "png";
  if (file.type === "image/webp") return "webp";
  if (file.type === "application/pdf") return "pdf";
  return "jpg";
}

export function shipmentEvidencePath(
  organizationId: string,
  warehouseId: string,
  shipmentId: string,
  slot: ShipmentEvidenceFileSlot,
  file: File,
  uniqueId = crypto.randomUUID(),
): string {
  const name = slot === "loadedTrailer" ? `loaded-${uniqueId}` : FILE_NAMES[slot];
  return `organizations/${organizationId}/warehouses/${warehouseId}/shipments/${shipmentId}/evidence/${name}.${evidenceExtension(file)}`;
}

export async function uploadShipmentEvidence(
  storage: FirebaseStorage,
  organizationId: string,
  warehouseId: string,
  shipmentId: string,
  slot: ShipmentEvidenceFileSlot,
  file: File,
): Promise<string> {
  if (!shipmentEvidenceAcceptedTypes(slot).includes(file.type)) {
    throw new Error(rejectedTypeMessage(slot));
  }
  if (file.size > 10 * 1024 * 1024) {
    throw new Error(`${SLOT_LABELS[slot]} no debe superar 10 MB`);
  }
  const path = shipmentEvidencePath(organizationId, warehouseId, shipmentId, slot, file);
  await uploadBytes(ref(storage, path), file, { contentType: file.type });
  return path;
}
