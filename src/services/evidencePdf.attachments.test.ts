import { afterEach, describe, expect, it, vi } from "vitest";

const pdfState = vi.hoisted(() => ({ texts: [] as string[] }));
vi.mock("jspdf", () => ({
  jsPDF: class {
    internal = { pageSize: { getWidth: () => 210, getHeight: () => 297 } };
    setFillColor() {}
    setTextColor() {}
    setFont() {}
    setFontSize() {}
    setDrawColor() {}
    setLineWidth() {}
    rect() {}
    line() {}
    text(value: string) {
      pdfState.texts.push(value);
    }
    splitTextToSize(value: string) {
      return [value];
    }
    addPage() {}
    getNumberOfPages() {
      return 1;
    }
    setPage() {}
    output() {
      return new Blob(["pdf"], { type: "application/pdf" });
    }
  },
}));
vi.mock("./evidenceImage", () => ({
  loadEvidenceEntry: async (_url: string, label: string) => ({
    kind: "text",
    text: `Attachment: ${label}`,
  }),
}));

import { generateEvidencePdf } from "./evidencePdf";

afterEach(() => {
  pdfState.texts.length = 0;
});

describe("evidence PDF attachments", () => {
  it("includes documentation and invoice preview, de-duplicating identical stored paths", async () => {
    const sharedInvoicePath = "organizations/org/receptions/r/evidence/invoice.pdf";
    await generateEvidencePdf({
      evidenceId: "EV-1",
      receptionId: "r",
      date: "11/10/2026",
      item: "Beans, Rice",
      supplier: "Supplier",
      logisticsProvider: "Carrier",
      purchaseOrderNumber: "PO-1",
      receivedPalletCount: 1,
      pallets: [{ palletNumber: 1, productName: "Beans", quantity: 8, programmedQuantity: 10 }],
      trailerPhoto: "trailer.jpg",
      productPhoto: "product.jpg",
      documentationPhoto: "docs.pdf",
      purchaseOrderPhoto: "po.pdf",
      supplierInvoicePhoto: sharedInvoicePath,
      invoicePreviewPhoto: sharedInvoicePath,
    });

    const content = pdfState.texts.join(" ");
    expect(content).toContain("Attachment: Documento de recepción");
    expect(content).toContain("Attachment: Orden de compra");
    expect(content).toContain("Attachment: Factura del proveedor");
    expect(content).not.toContain("Vista previa de factura");
    expect(content).toContain("Beans, Rice");
    expect(content).toContain("Beans");
  });
});
