import { ref, uploadBytes, type FirebaseStorage } from "firebase/storage";

export type ShipmentEvidenceFileSlot =
  | "loadedTrailer"
  | "trailerBox"
  | "internalSeal"
  | "externalSeal"
  | "signedDocument"
  | "invoice";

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

function imageExtension(file: File): "jpg" | "png" | "webp" {
  if (file.type === "image/png") return "png";
  if (file.type === "image/webp") return "webp";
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
  return `organizations/${organizationId}/warehouses/${warehouseId}/shipments/${shipmentId}/evidence/${name}.${imageExtension(file)}`;
}

export async function uploadShipmentEvidence(
  storage: FirebaseStorage,
  organizationId: string,
  warehouseId: string,
  shipmentId: string,
  slot: ShipmentEvidenceFileSlot,
  file: File,
): Promise<string> {
  if (!file.type.match(/^image\/(jpeg|png|webp)$/)) {
    throw new Error(`${SLOT_LABELS[slot]} debe ser una imagen JPG, PNG o WebP`);
  }
  if (file.size > 10 * 1024 * 1024) {
    throw new Error(`${SLOT_LABELS[slot]} no debe superar 10 MB`);
  }
  const path = shipmentEvidencePath(organizationId, warehouseId, shipmentId, slot, file);
  await uploadBytes(ref(storage, path), file, { contentType: file.type });
  return path;
}
