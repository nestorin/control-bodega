import type { CapturedPallet, LabelingAvailablePallet } from "@/types/labeling";

type ExpiryValue = LabelingAvailablePallet["expiryDate"] | Date | string | null | undefined;

function toDateOnly(expiryDate: ExpiryValue): string | null {
  if (!expiryDate) return null;

  if (typeof expiryDate === "string") return expiryDate.split("T")[0] || null;
  if (expiryDate instanceof Date) return expiryDate.toISOString().split("T")[0];
  if (typeof expiryDate === "object" && "toDate" in expiryDate) {
    return expiryDate.toDate().toISOString().split("T")[0];
  }

  return null;
}

/**
 * Adapts catalog data to the shared capture component without reserving or
 * mutating the source pallet. The server remains responsible for revalidation
 * and assignment during final handoff.
 */
export function resolveDraftCapturedPallet(
  qr: string,
  availablePallets: readonly LabelingAvailablePallet[],
  warehouseId: string,
): CapturedPallet | null {
  const normalizedQr = qr.trim();
  const matches = availablePallets.flatMap((pallet) =>
    pallet.sourcePallets
      .filter((source) => source.qrIdentifier === normalizedQr)
      .map((source) => ({ pallet, source })),
  );

  if (matches.length !== 1) return null;

  const [{ pallet, source }] = matches;
  return {
    qr: source.qrIdentifier,
    palletId: source.palletId,
    productId: pallet.productId,
    productName: pallet.productName,
    lot: pallet.lot,
    expiryDate: toDateOnly(pallet.expiryDate),
    boxes: source.boxes,
    warehouseId,
    status: "VALID",
    isDuplicate: false,
  };
}
