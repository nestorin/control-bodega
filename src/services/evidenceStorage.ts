import { getBlob, ref, type FirebaseStorage, type StorageReference } from "firebase/storage";

// An edit never overwrites the previous file: every change is written under a
// versioned name and Firestore keeps the reference to the current one. The
// optional suffix keeps the canonical slot name valid.
const EVIDENCE_PATH =
  /^organizations\/org_exepa_001\/warehouses\/[^/]+\/(?:receptions\/[^/]+\/evidence\/(?:documentation|purchase-order|supplier-invoice|invoice-preview|trailer|product)(?:-[A-Za-z0-9]{1,40})?|shipments\/[^/]+\/evidence\/(?:loaded-[A-Za-z0-9-]+|trailer-box|internal-seal|external-seal|signed-document|invoice)(?:-[A-Za-z0-9]{1,40})?)\.(?:pdf|jpg|jpeg|png|webp)$/i;

/**
 * Build the file name for a NEW evidence version.
 *
 * The stored file is the physical proof of a custody event: it is never
 * overwritten and never deleted. A change writes a new object next to the
 * previous one, and Firestore points at the version that is currently valid.
 */
export function versionedEvidenceFileName(slot: string, extension: string): string {
  const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${slot}-${token}.${extension}`;
}

/** Resolve only app-owned evidence paths and legacy download URLs for this exact bucket. */
export function resolveEvidenceStorageReference(
  storage: FirebaseStorage,
  source: string,
): StorageReference {
  if (EVIDENCE_PATH.test(source)) return ref(storage, source);

  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new Error("Invalid evidence storage location");
  }
  const bucket = storage.app.options.storageBucket;
  if (!bucket || url.protocol !== "https:" || url.hostname !== "firebasestorage.googleapis.com") {
    throw new Error("Evidence URL is outside the configured Firebase Storage bucket");
  }
  const match = url.pathname.match(/^\/v0\/b\/([^/]+)\/o\/(.+)$/);
  let urlBucket: string;
  try {
    urlBucket = match ? decodeURIComponent(match[1]) : "";
  } catch {
    throw new Error("Invalid evidence storage path");
  }
  if (!match || urlBucket !== bucket) {
    throw new Error("Evidence URL is outside the configured Firebase Storage bucket");
  }
  let path: string;
  try {
    path = decodeURIComponent(match[2]);
  } catch {
    throw new Error("Invalid evidence storage path");
  }
  if (!EVIDENCE_PATH.test(path)) throw new Error("Invalid evidence storage path");
  return ref(storage, source);
}

export async function loadEvidenceBlob(source: string): Promise<Blob> {
  if (source.startsWith("blob:") || source.startsWith("data:")) {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`Evidence photo download failed (${response.status})`);
    return response.blob();
  }
  const { storage } = await import("@/lib/firebase");
  if (!storage) throw new Error("Firebase Storage is unavailable");
  return getBlob(resolveEvidenceStorageReference(storage, source));
}
