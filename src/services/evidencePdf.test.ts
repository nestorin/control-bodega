import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildEvidencePdfViewModel,
  generateEvidencePdf,
  type EvidencePdfInput,
} from "./evidencePdf";

const pdfMock = vi.hoisted(() => {
  const state = { texts: [] as string[], images: [] as unknown[][], pages: 1, activePage: 1 };
  class MockJsPdf {
    internal = { pageSize: { getWidth: () => 210, getHeight: () => 297 } };
    setFont() {}
    setFontSize() {}
    setTextColor() {}
    setDrawColor() {}
    setFillColor() {}
    setLineWidth() {}
    rect() {}
    line() {}
    text(value: string) {
      state.texts.push(value);
    }
    addPage() {
      state.pages += 1;
    }
    getNumberOfPages() {
      return state.pages;
    }
    setPage(page: number) {
      state.activePage = page;
    }
    addImage(...args: unknown[]) {
      state.images.push(args);
    }
    splitTextToSize(text: string, maxWidth: number) {
      // Simple mock: split by double space (our delimiter)
      return text.split("  ").filter(Boolean);
    }
    output() {
      return new Blob(["%PDF mock"], { type: "application/pdf" });
    }
  }

  return { MockJsPdf, state };
});

vi.mock("jspdf", () => ({ jsPDF: pdfMock.MockJsPdf }));

const baseInput: EvidencePdfInput = {
  evidenceId: "EV-20260920-730",
  receptionId: "reception-20260920",
  date: "20/09/2026 · 22:07",
  item: "Agua mineral",
  supplier: "El Florido",
  logisticsProvider: "Logística Veloz",
  purchaseOrderNumber: "OC-AUTO",
  receivedPalletCount: 2,
  pallets: [
    { palletNumber: 1, lot: "LT-A", expiryDate: "2027-03-15" },
    { palletNumber: 2, lot: "LT-B", expiryDate: new Date("2027-04-15T00:00:00.000Z") },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
  pdfMock.state.texts.length = 0;
  pdfMock.state.images.length = 0;
  pdfMock.state.pages = 1;
  pdfMock.state.activePage = 1;
});

describe("buildEvidencePdfViewModel", () => {
  it("includes pallet product names and all persisted attachment categories without duplicate files", async () => {
    const input = {
      ...baseInput,
      item: "Beans, Rice",
      trailerPhoto: null,
      productPhoto: null,
      purchaseOrderPhoto: null,
      supplierInvoicePhoto: null,
      documentationPhoto: null,
      invoicePreviewPhoto: null,
      pallets: [{ palletNumber: 1, productName: "Beans", quantity: 8, programmedQuantity: 10 }],
    };
    const view = buildEvidencePdfViewModel(input);
    expect(view.palletRows[0].productName).toBe("Beans");
    await generateEvidencePdf(input);
    const text = pdfMock.state.texts.join(" ");
    expect(text).toContain("Beans, Rice");
    expect(text).toContain("Beans");
  });
  it("does not label shipment report fields as lot or expiry", async () => {
    await generateEvidencePdf({ ...baseInput, operationType: "shipment", productPhoto: null });
    const text = pdfMock.state.texts.join(" ");
    expect(text).not.toMatch(/Ítem recibido|Lote|Caducidad/);
    expect(text).toContain("Tarimas embarcadas");
    expect(text).not.toContain("Tarimas recibidas");
    expect(text).toContain("EVIDENCIA DE EMBARQUE");
  });
  it("includes receipt identity, supplier, order, count, photos, and separate pallet lot/expiry", () => {
    const view = buildEvidencePdfViewModel({
      ...baseInput,
      trailerPhoto: "data:image/jpeg;base64,dHJhaWxlcg==",
      productPhoto: "data:image/png;base64,cHJvZHVjdA==",
    });

    expect(view).toMatchObject({
      evidenceId: "EV-20260920-730",
      receptionId: "reception-20260920",
      supplier: "El Florido",
      logisticsProvider: "Logística Veloz",
      purchaseOrderNumber: "OC-AUTO",
      receivedPalletCount: 2,
      trailerPhoto: "data:image/jpeg;base64,dHJhaWxlcg==",
      productPhoto: "data:image/png;base64,cHJvZHVjdA==",
    });
    expect(view.palletRows).toHaveLength(2);
    expect(view.palletRows[0]).toEqual({
      pallet: "1/2",
      productName: "Sin dato",
      boxes: "Sin dato",
      programmedBoxes: "Sin dato",
      lot: "LT-A",
      expiry: expect.any(String),
    });
    expect(view.palletRows[1]).toEqual({
      pallet: "2/2",
      productName: "Sin dato",
      boxes: "Sin dato",
      programmedBoxes: "Sin dato",
      lot: "LT-B",
      expiry: expect.any(String),
    });
    expect(view.palletRows[0].lot).not.toBe(view.palletRows[1].lot);
  });

  it("uses explicit fallbacks when a reception has no pallet metadata", () => {
    const view = buildEvidencePdfViewModel({
      evidenceId: "EV-legacy",
      receptionId: "legacy",
      date: "",
      item: "Producto",
      supplier: "Proveedor",
      logisticsProvider: "Transporte",
      purchaseOrderNumber: "OC-1",
      receivedPalletCount: 1,
      lot: "LT-LEGACY",
      expiryDate: "2027-01-01",
      pallets: [{ palletNumber: 1 }],
    });
    expect(view.palletRows[0].lot).toBe("LT-LEGACY");
    expect(view.palletRows[0].expiry).not.toBe("Sin dato");
    expect(view.palletRows[0].boxes).toBe("Sin dato");
  });

  it("shows actual pallet boxes, programmed and verified reception totals, and mismatch", async () => {
    const view = buildEvidencePdfViewModel({
      ...baseInput,
      programmedBoxes: 20,
      verifiedBoxes: 18,
      pallets: [
        { palletNumber: 1, quantity: 10, programmedQuantity: 10 },
        { palletNumber: 2, quantity: 8, programmedQuantity: 10 },
      ],
    });
    expect(view.palletRows.map((row) => [row.boxes, row.programmedBoxes])).toEqual([
      ["10 cajas", "10 cajas"],
      ["8 cajas", "10 cajas"],
    ]);
    expect(view.verifiedBoxes).toBe(18);

    await generateEvidencePdf({
      ...baseInput,
      programmedBoxes: 20,
      verifiedBoxes: 18,
      pallets: [
        { palletNumber: 1, quantity: 10, programmedQuantity: 10 },
        { palletNumber: 2, quantity: 8, programmedQuantity: 10 },
      ],
    });
    expect(pdfMock.state.texts).toContain("Cajas programadas");
    expect(pdfMock.state.texts).toContain("20 cajas");
    expect(pdfMock.state.texts).toContain("Cajas verificadas");
    expect(pdfMock.state.texts).toContain("18 cajas");
    expect(pdfMock.state.texts).toContain("-2 cajas");
  });

  it("shows shipment order boxes versus actual scanned pallet boxes", async () => {
    await generateEvidencePdf({
      ...baseInput,
      operationType: "shipment",
      orderBoxes: 24,
      pallets: [{ palletNumber: 1, quantity: 20 }],
    });
    expect(pdfMock.state.texts).toContain("Cajas del pedido");
    expect(pdfMock.state.texts).toContain("24 cajas");
    expect(pdfMock.state.texts).toContain("Cajas verificadas");
    expect(pdfMock.state.texts).toContain("20 cajas");
    expect(pdfMock.state.texts).toContain("20 cajas");
  });

  it("generates a one-page PDF and labels missing photos when no images are attached", async () => {
    const blob = await generateEvidencePdf({
      ...baseInput,
      trailerPhoto: null,
      productPhoto: null,
    });

    expect(blob.type).toBe("application/pdf");
    expect(pdfMock.state.pages).toBe(1);
    expect(pdfMock.state.texts).toContain("EVIDENCIA DE RECEPCIÓN");
    expect(pdfMock.state.texts).toContain("INFORMACIÓN DE LA MERCANCÍA");
    expect(pdfMock.state.texts).toContain("FOTOS DE EVIDENCIA");
    expect(pdfMock.state.texts).toContain("No hay fotografías asociadas a esta evidencia.");
    expect(pdfMock.state.texts).toContain("Mercancía en tráiler: fotografía no adjuntada.");
    expect(pdfMock.state.texts.some((text) => text.includes("EV-20260920-730"))).toBe(true);
  });

  it("fetches and embeds both evidence photos in the generated PDF", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        ({
          ok: true,
          status: 200,
          blob: async () => new window.Blob(["image-bytes"], { type: "image/png" }),
        }) as Response,
    );

    const blob = await generateEvidencePdf({
      ...baseInput,
      trailerPhoto: "data:image/png;base64,dHJhaWxlcg==",
      productPhoto: "data:image/png;base64,cHJvZHVjdA==",
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(blob.type).toBe("application/pdf");
    expect(pdfMock.state.images).toHaveLength(2);
    expect(pdfMock.state.images.map((image) => image[1])).toEqual(["PNG", "PNG"]);
  });

  it("rejects when an attached photo cannot be downloaded", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));

    await expect(
      generateEvidencePdf({
        ...baseInput,
        trailerPhoto: "data:image/jpeg;base64,dW5hdmFpbGFibGU=",
      }),
    ).rejects.toThrow("Evidence photo download failed (503)");
  });

  it("adds pages when the per-pallet lot and expiry table exceeds one page", async () => {
    const pallets = Array.from({ length: 60 }, (_, index) => ({
      palletNumber: index + 1,
      lot: `LOT-${index + 1}`,
      expiryDate: "2027-03-15",
    }));
    const blob = await generateEvidencePdf({
      ...baseInput,
      receivedPalletCount: pallets.length,
      pallets,
    });

    expect(blob.type).toBe("application/pdf");
    expect(pdfMock.state.pages).toBeGreaterThan(1);
    expect(pdfMock.state.activePage).toBe(pdfMock.state.pages);
  });
});
