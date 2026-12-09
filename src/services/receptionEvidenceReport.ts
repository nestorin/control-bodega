import type { EvidencePdfInput, EvidencePalletRow } from "@/services/evidencePdf";
import { getWarehouseName } from "@/config/warehouses";

type ActualPallet = {
  palletNumber?: number;
  qrIdentifier?: string;
  quantity?: number | null;
  lot?: string;
  expiryDate?: EvidencePalletRow["expiryDate"];
};

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (value && typeof value === "object" && "toDate" in value) {
    const date = (value as { toDate?: () => Date }).toDate?.();
    return date instanceof Date && !Number.isNaN(date.getTime()) ? date : null;
  }
  if (typeof value === "string" || typeof value === "number") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

/** Build report contents exclusively from the persisted reception and its pallet snapshots. */
export function buildReceptionEvidencePdfInput(
  reception: Record<string, any>,
  options: {
    receptionId: string;
    actualPallets?: ActualPallet[];
    responsibleDisplayName?: string | null;
  },
): EvidencePdfInput {
  const id = String(reception.id || options.receptionId);
  const planned = Array.isArray(reception.plannedPallets) ? reception.plannedPallets : [];
  const actual = options.actualPallets ?? [];
  const actualByQr = new Map(
    actual.filter((pallet) => pallet.qrIdentifier).map((pallet) => [pallet.qrIdentifier, pallet]),
  );
  const rows: EvidencePalletRow[] = planned.length
    ? planned.map((pallet: any, index: number) => {
        const actualPallet = actualByQr.get(pallet.qrIdentifier);
        return {
          palletNumber: isInteger(pallet.palletNumber) ? pallet.palletNumber : index + 1,
          qrIdentifier: pallet.qrIdentifier,
          productName: pallet.productName,
          quantity: isInteger(actualPallet?.quantity)
            ? actualPallet.quantity
            : isInteger(pallet.receivedQuantity)
              ? pallet.receivedQuantity
              : null,
          programmedQuantity: isInteger(pallet.quantity) ? pallet.quantity : null,
          lot: actualPallet?.lot || pallet.lot,
          expiryDate: actualPallet?.expiryDate || pallet.expiryDate,
        };
      })
    : actual.map((pallet, index) => ({
        palletNumber: isInteger(pallet.palletNumber) ? pallet.palletNumber : index + 1,
        qrIdentifier: pallet.qrIdentifier,
        productName: undefined,
        quantity: isInteger(pallet.quantity) ? pallet.quantity : null,
        lot: pallet.lot,
        expiryDate: pallet.expiryDate,
      }));
  const actualQuantities = rows.map((row) => row.quantity);
  const verifiedBoxes =
    rows.length > 0 && actualQuantities.every(isInteger)
      ? actualQuantities.reduce((total, quantity) => total + quantity, 0)
      : null;
  const programmedBoxes =
    planned.length > 0 && planned.every((pallet: any) => isInteger(pallet.quantity))
      ? planned.reduce((total: number, pallet: any) => total + pallet.quantity, 0)
      : null;
  const products = [
    ...new Set(
      planned.map((pallet: any) => String(pallet.productName || "").trim()).filter(Boolean),
    ),
  ];
  const timestamp = asDate(reception.receivedAt) || asDate(reception.createdAt);
  const date = timestamp
    ? `${timestamp.toLocaleDateString("es-MX")} · ${timestamp.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" })}`
    : reception.scheduledDate || "Fecha no registrada";
  const dateKey = String(reception.scheduledDate || timestamp?.toISOString() || "")
    .replace(/\D/g, "")
    .slice(0, 8);
  const evidenceId =
    reception.evidenceId || `EV-${dateKey || "SINFECHA"}-${id.slice(-6).toUpperCase()}`;
  const evidencePhotos = reception.evidencePhotos || {};
  const actorId = String(reception.actorUserId || "").trim();

  return {
    evidenceId,
    receptionId: id,
    date,
    item: products.join(", ") || reception.productName || "Sin producto",
    supplier: reception.supplierName || reception.supplierCode || "Sin proveedor registrado",
    logisticsProvider: reception.logisticsProvider || "Sin proveedor logístico registrado",
    purchaseOrderNumber:
      reception.purchaseOrderNumber ||
      reception.folio ||
      reception.purchaseOrderId ||
      "Sin orden de compra registrada",
    lot: rows.find((row) => row.lot)?.lot,
    expiryDate:
      typeof rows.find((row) => row.expiryDate)?.expiryDate === "string"
        ? (rows.find((row) => row.expiryDate)?.expiryDate as string)
        : undefined,
    receivedPalletCount: planned.length || actual.length || reception.palletCount || 0,
    programmedBoxes,
    verifiedBoxes,
    trailerPhoto: evidencePhotos.trailer,
    productPhoto: evidencePhotos.product,
    documentationPhoto: evidencePhotos.documentation,
    purchaseOrderPhoto: evidencePhotos.purchaseOrder,
    supplierInvoicePhoto: evidencePhotos.supplierInvoice,
    invoicePreviewPhoto: reception.invoicePreviewPath || reception.invoicePreviewUrl,
    pallets: rows,
    warehouse: reception.warehouseId
      ? (getWarehouseName(String(reception.warehouseId)) ?? `Almacén (${reception.warehouseId})`)
      : "Almacén no asignado",
    responsible:
      options.responsibleDisplayName?.trim() ||
      (actorId ? `ID de usuario: ${actorId}` : "Responsable no identificado"),
  };
}
