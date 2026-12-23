import { jsPDF } from "jspdf";
import { loadEvidenceEntry } from "./evidenceImage";

export interface EvidencePalletRow {
  palletNumber: number;
  qrIdentifier?: string;
  productName?: string;
  quantity?: number | null;
  programmedQuantity?: number | null;
  lot?: string;
  expiryDate?: string | Date | { toDate?: () => Date };
}

export interface EvidencePdfInput {
  evidenceId: string;
  receptionId: string;
  date: string;
  item: string;
  supplier: string;
  logisticsProvider: string;
  purchaseOrderNumber: string;
  lot?: string;
  expiryDate?: string;
  receivedPalletCount: number;
  programmedBoxes?: number | null;
  verifiedBoxes?: number | null;
  orderBoxes?: number | null;
  trailerPhoto?: string | null;
  productPhoto?: string | null;
  purchaseOrderPhoto?: string | null;
  supplierInvoicePhoto?: string | null;
  documentationPhoto?: string | null;
  invoicePreviewPhoto?: string | null;
  pallets: EvidencePalletRow[];
  operationType?: "reception" | "shipment";
  warehouse?: string;
  responsible?: string;
  invoiceReference?: string;
}

export interface EvidencePdfViewModel {
  evidenceId: string;
  receptionId: string;
  date: string;
  item: string;
  supplier: string;
  logisticsProvider: string;
  purchaseOrderNumber: string;
  receivedPalletCount: number;
  programmedBoxes?: number | null;
  verifiedBoxes?: number | null;
  orderBoxes?: number | null;
  palletRows: Array<{
    pallet: string;
    productName: string;
    boxes: string;
    programmedBoxes: string;
    lot: string;
    expiry: string;
  }>;
  trailerPhoto?: string;
  productPhoto?: string;
  purchaseOrderPhoto?: string;
  supplierInvoicePhoto?: string;
  documentationPhoto?: string;
  invoicePreviewPhoto?: string;
  operationType: "reception" | "shipment";
  warehouse: string;
  responsible: string;
  invoiceReference: string;
}

function formatExpiry(value: EvidencePalletRow["expiryDate"]): string {
  if (!value) return "Sin dato";
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  let date: Date;
  if (value instanceof Date) date = value;
  else if (typeof value === "object" && typeof value.toDate === "function") date = value.toDate();
  else date = new Date(value as string);
  return Number.isNaN(date.getTime()) ? "Sin dato" : date.toLocaleDateString("es-MX");
}

export function buildEvidencePdfViewModel(input: EvidencePdfInput): EvidencePdfViewModel {
  return {
    evidenceId: input.evidenceId,
    receptionId: input.receptionId,
    date: input.date,
    item: input.item,
    supplier: input.supplier,
    logisticsProvider: input.logisticsProvider,
    purchaseOrderNumber: input.purchaseOrderNumber,
    receivedPalletCount: input.receivedPalletCount,
    programmedBoxes: input.programmedBoxes,
    verifiedBoxes:
      input.verifiedBoxes !== undefined
        ? input.verifiedBoxes
        : input.pallets.length > 0 &&
            input.pallets.every((pallet) => Number.isInteger(pallet.quantity))
          ? input.pallets.reduce((total, pallet) => total + (pallet.quantity as number), 0)
          : null,
    orderBoxes: input.orderBoxes,
    palletRows: input.pallets.map((pallet) => ({
      pallet: String(pallet.palletNumber) + "/" + String(input.receivedPalletCount),
      productName: pallet.productName || "Sin dato",
      boxes: Number.isInteger(pallet.quantity) ? `${pallet.quantity} cajas` : "Sin dato",
      programmedBoxes:
        pallet.programmedQuantity === undefined || pallet.programmedQuantity === null
          ? "Sin dato"
          : `${pallet.programmedQuantity} cajas`,
      lot: pallet.lot || input.lot || "Sin dato",
      expiry: formatExpiry(pallet.expiryDate || input.expiryDate),
    })),
    trailerPhoto: input.trailerPhoto || undefined,
    productPhoto: input.productPhoto || undefined,
    purchaseOrderPhoto: input.purchaseOrderPhoto || undefined,
    supplierInvoicePhoto: input.supplierInvoicePhoto || undefined,
    documentationPhoto: input.documentationPhoto || undefined,
    invoicePreviewPhoto: input.invoicePreviewPhoto || undefined,
    operationType: input.operationType || "reception",
    warehouse: input.warehouse || "Sin dato",
    responsible: input.responsible || "Sin dato",
    invoiceReference: input.invoiceReference || "Sin dato",
  };
}

export async function generateEvidencePdf(input: EvidencePdfInput): Promise<Blob> {
  const view = buildEvidencePdfViewModel(input);
  const photos = [
    view.trailerPhoto ? { label: "Mercancía en tráiler", url: view.trailerPhoto } : null,
    view.productPhoto
      ? {
          label: view.operationType === "shipment" ? "Producto embarcado" : "Producto y caducidad",
          url: view.productPhoto,
        }
      : null,
    view.purchaseOrderPhoto ? { label: "Orden de compra", url: view.purchaseOrderPhoto } : null,
    view.supplierInvoicePhoto
      ? { label: "Factura del proveedor", url: view.supplierInvoicePhoto }
      : null,
    view.documentationPhoto
      ? { label: "Documento de recepción", url: view.documentationPhoto }
      : null,
    view.invoicePreviewPhoto
      ? { label: "Vista previa de factura", url: view.invoicePreviewPhoto }
      : null,
  ].filter((photo): photo is { label: string; url: string } => photo !== null);
  const uniquePhotos = photos.filter(
    (photo, index, all) => all.findIndex((candidate) => candidate.url === photo.url) === index,
  );
  const missingPhotos = [
    !view.trailerPhoto ? "Mercancía en tráiler" : null,
    !view.productPhoto
      ? view.operationType === "shipment"
        ? "Producto embarcado"
        : "Producto y caducidad"
      : null,
  ].filter((label): label is string => label !== null);
  const photoEntries = await Promise.all(
    uniquePhotos.map(async (photo) => ({
      label: photo.label,
      ...(await loadEvidenceEntry(photo.url, photo.label)),
    })),
  );
  const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const width = pdf.internal.pageSize.getWidth();
  const height = pdf.internal.pageSize.getHeight();
  const margin = 14;
  const contentWidth = width - margin * 2;
  let y = 18;
  const primary: [number, number, number] = [22, 51, 63];
  const muted: [number, number, number] = [96, 112, 120];
  const navy: [number, number, number] = [22, 51, 63];
  const mustard: [number, number, number] = [242, 183, 73];
  const bottom = height - 19;
  const newPage = () => {
    pdf.addPage();
    y = 18;
  };
  const ensureSpace = (needed: number) => {
    if (y + needed > bottom) newPage();
  };
  const section = (title: string) => {
    ensureSpace(12);
    pdf.setFillColor(...navy);
    pdf.rect(margin, y - 5, contentWidth, 9, "F");
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(9);
    pdf.setTextColor(255, 255, 255);
    pdf.text(title.toUpperCase(), margin + 3, y + 1);
    y += 10;
  };
  pdf.setFillColor(...mustard);
  pdf.rect(0, 0, width, 35, "F");
  pdf.setTextColor(...navy);
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(19);
  pdf.text(
    view.operationType === "shipment" ? "EVIDENCIA DE EMBARQUE" : "EVIDENCIA DE RECEPCIÓN",
    margin,
    17,
  );
  pdf.setFontSize(10);
  pdf.text("BODEGA Exapa", margin, 25);
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(8);
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(9);
  pdf.text(`ID: ${view.evidenceId}`, margin, 44);
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(8);
  pdf.text(`Fecha: ${view.date || "Sin dato"}`, margin, 53);
  pdf.text(
    `${view.operationType === "shipment" ? "Embarque" : "Recepción"}: ${view.receptionId}`,
    margin,
    59,
  );
  y = 73;

  section("Información de la mercancía");
  const infoParts: Array<[string, string]> = [
    ["Ítem", view.item],
    ["Proveedor", view.supplier],
    ["Proveedor logístico", view.logisticsProvider],
    ["Orden de compra", view.purchaseOrderNumber],
    ["Bodega", view.warehouse],
    ["Responsable", view.responsible],
    ...(view.operationType === "reception"
      ? [
          ["Lote", view.palletRows.length > 0 ? view.palletRows[0].lot : "Sin dato"] as [
            string,
            string,
          ],
        ]
      : []),
    [
      view.operationType === "shipment" ? "Tarimas embarcadas" : "Tarimas recibidas",
      String(view.receivedPalletCount) + " tarimas",
    ],
    ...(view.operationType === "reception"
      ? [
          [
            "Cajas programadas",
            view.programmedBoxes == null ? "Sin dato" : `${view.programmedBoxes} cajas`,
          ] as [string, string],
          [
            "Cajas verificadas",
            view.verifiedBoxes == null ? "Sin dato" : `${view.verifiedBoxes} cajas`,
          ] as [string, string],
          [
            "Diferencia",
            view.programmedBoxes == null || view.verifiedBoxes == null
              ? "Sin dato"
              : `${view.verifiedBoxes - view.programmedBoxes} cajas`,
          ] as [string, string],
        ]
      : [
          [
            "Cajas del pedido",
            view.orderBoxes == null ? "Sin dato" : `${view.orderBoxes} cajas`,
          ] as [string, string],
          [
            "Cajas verificadas",
            view.verifiedBoxes == null ? "Sin dato" : `${view.verifiedBoxes} cajas`,
          ] as [string, string],
        ]),
    ...(view.operationType === "reception"
      ? [
          ["Caducidad", view.palletRows.length > 0 ? view.palletRows[0].expiry : "Sin dato"] as [
            string,
            string,
          ],
        ]
      : []),
  ];
  const rowHeight = 8;
  for (const [label, rawValue] of infoParts) {
    ensureSpace(rowHeight);
    const value = rawValue || "Sin dato";
    pdf.setFillColor(246, 247, 249);
    pdf.rect(margin, y - 5, contentWidth, rowHeight, "F");
    pdf.setFontSize(8);
    pdf.setFont("helvetica", "bold");
    pdf.setTextColor(...muted);
    pdf.text(label, margin + 3, y);
    pdf.setFont("helvetica", "normal");
    pdf.setTextColor(...primary);
    const lines = pdf.splitTextToSize(value, contentWidth * 0.57);
    pdf.text(lines[0] || "Sin dato", margin + contentWidth * 0.42, y);
    y += rowHeight;
  }
  y += 4;
  section("Detalle por tarima");
  pdf.setFontSize(8);
  pdf.setFont("helvetica", "bold");
  pdf.setTextColor(...muted);
  pdf.text("Tarima", margin + 2, y);
  pdf.text("Producto", margin + 25, y);
  if (view.operationType === "reception") pdf.text("Prog. cajas", margin + 83, y);
  pdf.text("Cajas", view.operationType === "reception" ? margin + 110 : margin + 145, y);
  if (view.operationType === "reception") {
    pdf.text("Lote", margin + 132, y);
    pdf.text("Caducidad", margin + 163, y);
  }
  y += 5;
  pdf.setDrawColor(220, 228, 231);
  pdf.line(margin, y, width - margin, y);
  y += 5;
  pdf.setFont("helvetica", "normal");
  pdf.setTextColor(...primary);
  const palletRows = view.palletRows.length
    ? view.palletRows
    : [
        {
          pallet: "Sin detalle",
          productName: "Sin dato",
          boxes: "Sin dato",
          programmedBoxes: "Sin dato",
          lot: "Sin dato",
          expiry: "Sin dato",
        },
      ];
  for (const row of palletRows) {
    ensureSpace(7);
    pdf.text(row.pallet, margin + 2, y);
    pdf.text(row.productName, margin + 25, y, { maxWidth: 54 });
    if (view.operationType === "reception")
      pdf.text(row.programmedBoxes, margin + 83, y, { maxWidth: 24 });
    pdf.text(row.boxes, view.operationType === "reception" ? margin + 110 : margin + 145, y, {
      maxWidth: 20,
    });
    if (view.operationType === "reception") {
      pdf.text(row.lot, margin + 132, y, { maxWidth: 29 });
      pdf.text(row.expiry, margin + 163, y, { maxWidth: 28 });
    }
    y += 6;
  }
  y += 4;
  section("Fotos de evidencia");
  for (const photo of photoEntries) {
    if (photo.kind === "image") {
      // Load image to get actual dimensions for proper aspect ratio
      const imgDataUrl = photo.data;
      const img = new Image();
      const imgLoaded = new Promise<void>((resolve) => {
        img.onload = () => resolve();
        img.onerror = () => resolve();
        img.src = imgDataUrl;
      });
      await imgLoaded;

      const imgNaturalWidth = img.naturalWidth;
      const imgNaturalHeight = img.naturalHeight;
      const aspectRatio = imgNaturalWidth / imgNaturalHeight;
      const isLandscape = imgNaturalWidth > imgNaturalHeight;

      // Start new page for each photo to use full page
      newPage();

      // Add title
      pdf.setFontSize(12);
      pdf.setTextColor(...navy);
      pdf.setFont("helvetica", "bold");
      pdf.text(photo.label.toUpperCase(), margin, y);
      y += 6;

      // Calculate image dimensions to fit page while maintaining aspect ratio
      const maxContentWidth = width - margin * 2;
      const maxContentHeight = height - y - margin - 20; // leave space for footer

      let imgWidth, imgHeight;

      if (isLandscape) {
        // Landscape image - use full page width
        imgWidth = width - margin * 2;
        imgHeight = imgWidth / aspectRatio;

        // If still too tall, scale down
        if (imgHeight > maxContentHeight) {
          imgHeight = maxContentHeight;
          imgWidth = imgHeight * aspectRatio;
        }
      } else {
        // Portrait image - use full page height
        imgHeight = maxContentHeight;
        imgWidth = imgHeight * aspectRatio;

        // If still too wide, scale down
        if (imgWidth > maxContentWidth) {
          imgWidth = maxContentWidth;
          imgHeight = imgWidth / aspectRatio;
        }
      }

      // Center the image horizontally
      const xOffset = (width - imgWidth) / 2;

      // Add the image with error handling for corrupted images
      try {
        pdf.addImage(photo.data, photo.format, xOffset, y, imgWidth, imgHeight, undefined, "SLOW");
        y += imgHeight + 4;
      } catch (imgError) {
        console.warn(`[PDF] Failed to embed image ${photo.label}:`, imgError);
        // Continue without this image - add placeholder text
        pdf.setFontSize(9);
        pdf.setTextColor(...muted);
        pdf.setFont("helvetica", "italic");
        pdf.text(`[No se pudo cargar la imagen: ${photo.label}]`, margin, y);
        y += 10;
        continue; // Skip caption for failed image
      }

      // Add caption with original resolution info
      pdf.setFontSize(7);
      pdf.setTextColor(...muted);
      pdf.setFont("helvetica", "italic");
      pdf.text(
        `Resolución original: ${imgNaturalWidth} × ${imgNaturalHeight} px`,
        margin,
        y
      );
      y += 4;
    } else {
      // Text entry (PDF fallback)
      ensureSpace(18);
      pdf.setFontSize(9);
      pdf.setTextColor(...primary);
      pdf.text(photo.label, margin, y);
      y += 3;
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(8);
      pdf.setTextColor(...muted);
      pdf.text(photo.text, margin, y);
      y += 10;
    }
  }
  if (photoEntries.length === 0) {
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(9);
    pdf.setTextColor(...muted);
    pdf.text("No hay fotografías asociadas a esta evidencia.", margin, y);
    y += 6;
  }
  for (const missing of missingPhotos) {
    ensureSpace(8);
    pdf.setFont("helvetica", "italic");
    pdf.setFontSize(8);
    pdf.setTextColor(...muted);
    pdf.text(missing + ": fotografía no adjuntada.", margin, y);
    y += 5;
  }
  const pageCount = pdf.getNumberOfPages();
  for (let page = 1; page <= pageCount; page += 1) {
    pdf.setPage(page);
    pdf.setDrawColor(...mustard);
    pdf.setLineWidth(1.3);
    pdf.line(margin, height - 14, width - margin, height - 14);
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(7);
    pdf.setTextColor(...muted);
    pdf.text("Generado desde TarimaQR - BODEGA Exapa", margin, 286);
    pdf.text("Página " + page + " de " + pageCount, width - margin, 286, { align: "right" });
  }
  return pdf.output("blob");
}
