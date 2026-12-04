export type ReceptionPalletCapture = {
  lot?: string;
  expiryDate?: string;
  status?: string;
};

export type CaptureDefaults = {
  lot: string;
  expiryDate: string;
};

/**
 * The first captured pallet is the reception-wide default. Existing pallet
 * values win so a later pallet can deliberately use a different lot/date.
 */
export function receptionCaptureDefaults(
  pallets: readonly ReceptionPalletCapture[] | undefined,
  fallback: CaptureDefaults,
): CaptureDefaults {
  const captured = pallets?.find(
    (pallet) =>
      ["IN_CAPTURE", "ACTIVE", "RECEIVED"].includes(pallet.status ?? "") &&
      Boolean(pallet.lot) &&
      Boolean(pallet.expiryDate),
  );
  return {
    lot: captured?.lot || fallback.lot,
    expiryDate: captured?.expiryDate || fallback.expiryDate,
  };
}

/** Fill only missing values; a per-pallet override is never overwritten. */
export function applyReceptionCaptureDefaults<
  TPallet extends { lote: string; caducidad: string; completed: boolean },
>(pallets: readonly TPallet[], defaults: CaptureDefaults): TPallet[] {
  return pallets.map((pallet) => {
    if (pallet.completed) return pallet;
    const lote = pallet.lote || defaults.lot;
    const caducidad = pallet.caducidad || defaults.expiryDate;
    return lote === pallet.lote && caducidad === pallet.caducidad
      ? pallet
      : { ...pallet, lote, caducidad };
  });
}
