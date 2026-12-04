import { afterEach, describe, expect, it, vi } from "vitest";

// Mock loadEvidenceBlob to avoid dynamic import of @/lib/firebase
// The mock calls fetch so the test's fetch spy works
vi.mock("./evidenceStorage", () => ({
  loadEvidenceBlob: vi.fn(async (source: string) => {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`Evidence photo download failed (${response.status})`);
    return response.blob();
  }),
  resolveEvidenceStorageReference: vi.fn((_storage: unknown, path: string) => ({ fullPath: path })),
}));

import { generateShipmentEvidencePdf, type ShipmentEvidencePdfInput } from "./shipmentEvidencePdf";

const pdfMock = vi.hoisted(() => {
  const state = { texts: [] as string[], images: [] as unknown[][], pages: 1, activePage: 1 };
  class MockJsPdf {
    internal = { pageSize: { getWidth: () => 210 } };
    setFont() {}
    setFontSize() {}
    setTextColor() {}
    setDrawColor() {}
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

// The PDF renderer needs a canvas, which the test environment does not have:
// the report must degrade to a text line instead of failing.
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: () => ({ promise: Promise.reject(new Error("PDF rendering unavailable")) }),
}));

// Mock firebase/storage for getBlob and ref
vi.mock("firebase/storage", () => ({
  getBlob: vi.fn().mockResolvedValue(new Blob(["image-bytes"], { type: "image/jpeg" })),
  ref: vi.fn((_storage: unknown, path: string) => ({ fullPath: path })),
}));

const TEST_BUCKET = "test-bucket.appspot.com";
const TEST_BASE = `https://firebasestorage.googleapis.com/v0/b/${TEST_BUCKET}/o/`;

const baseInput: ShipmentEvidencePdfInput = {
  evidenceId: "EV-EMB-001",
  shipmentId: "EMB-001",
  date: "20/09/2026 · 14:30",
  client: "Súper Ahorro S.A. de C.V.",
  folio: "FAC-2024-0891",
  carrier: "Roberto Méndez",
  warehouse: "Tehuacan-1",
  responsible: "Juan Pérez",
  loadedTrailerPhotos: [
    `${TEST_BASE}organizations%2Forg_exepa_001%2Fwarehouses%2Fwh_tehuacan_2%2Fshipments%2FEMB-001%2Fevidence%2Floaded-trailer.jpg?alt=media`,
  ],
  trailerBoxPhoto: `${TEST_BASE}organizations%2Forg_exepa_001%2Fwarehouses%2Fwh_tehuacan_2%2Fshipments%2FEMB-001%2Fevidence%2Ftrailer-box.jpg?alt=media`,
  internalSealPhoto: `${TEST_BASE}organizations%2Forg_exepa_001%2Fwarehouses%2Fwh_tehuacan_2%2Fshipments%2FEMB-001%2Fevidence%2Finternal-seal.jpg?alt=media`,
  externalSealPhoto: `${TEST_BASE}organizations%2Forg_exepa_001%2Fwarehouses%2Fwh_tehuacan_2%2Fshipments%2FEMB-001%2Fevidence%2Fexternal-seal.jpg?alt=media`,
  signedDocumentPhoto: `${TEST_BASE}organizations%2Forg_exepa_001%2Fwarehouses%2Fwh_tehuacan_2%2Fshipments%2FEMB-001%2Fevidence%2Fsigned-document.jpg?alt=media`,
  invoicePhoto: `${TEST_BASE}organizations%2Forg_exepa_001%2Fwarehouses%2Fwh_tehuacan_2%2Fshipments%2FEMB-001%2Fevidence%2Finvoice.jpg?alt=media`,
  items: [
    { productName: "Coca Cola regular 235ml", quantity: 4, unit: "tarimas" },
    { productName: "Agua mineral 355ml c/24", quantity: 2, unit: "tarimas" },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
  pdfMock.state.texts.length = 0;
  pdfMock.state.images.length = 0;
  pdfMock.state.pages = 1;
  pdfMock.state.activePage = 1;
});

describe("generateShipmentEvidencePdf", () => {
  it("generates a PDF with shipment info, products table, and evidence photos", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        ({
          ok: true,
          status: 200,
          blob: async () => new window.Blob(["image-bytes"], { type: "image/jpeg" }),
        }) as Response,
    );

    const blob = await generateShipmentEvidencePdf(baseInput);

    expect(fetchMock).toHaveBeenCalledTimes(6); // 6 photos
    expect(blob.type).toBe("application/pdf");
    expect(pdfMock.state.images).toHaveLength(6);
    expect(pdfMock.state.texts.some((t) => t.includes("EVIDENCIA DE EMBARQUE"))).toBe(true);
    expect(pdfMock.state.texts.some((t) => t.includes("Súper Ahorro"))).toBe(true);
    expect(pdfMock.state.texts.some((t) => t.includes("Roberto Méndez"))).toBe(true);
    expect(pdfMock.state.texts.some((t) => t.includes("Coca Cola"))).toBe(true);
    expect(pdfMock.state.texts.some((t) => t.includes("FOTOS DE EVIDENCIA"))).toBe(true);
  });

  it("labels missing photos when not all images are attached", async () => {
    const incompleteInput = {
      ...baseInput,
      loadedTrailerPhotos: [],
      trailerBoxPhoto: null,
      internalSealPhoto: null,
      externalSealPhoto: null,
      signedDocumentPhoto: null,
      invoicePhoto: null,
    };

    const blob = await generateShipmentEvidencePdf(incompleteInput);

    expect(blob.type).toBe("application/pdf");
    expect(pdfMock.state.texts).toContain("No hay fotografías asociadas a esta evidencia.");
    expect(
      pdfMock.state.texts.some((t) => t.includes("Embarque cargado: fotografía no adjuntada.")),
    ).toBe(true);
    expect(
      pdfMock.state.texts.some((t) =>
        t.includes("Número de caja del tráiler: fotografía no adjuntada."),
      ),
    ).toBe(true);
    expect(pdfMock.state.texts.some((t) => t.includes("Factura: fotografía no adjuntada."))).toBe(
      true,
    );
  });

  it("rejects when an attached photo cannot be downloaded", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));

    // Use a valid evidence type (loaded-test) so it passes regex validation
    // but then fails at fetch with 503
    const badUrl = `${TEST_BASE}organizations%2Forg_exepa_001%2Fwarehouses%2Fwh_tehuacan_2%2Fshipments%2FEMB-001%2Fevidence%2Floaded-test.jpg?alt=media`;

    await expect(
      generateShipmentEvidencePdf({
        ...baseInput,
        loadedTrailerPhotos: [badUrl],
      }),
    ).rejects.toThrow("Evidence photo download failed (503)");
  });

  it("does not break when an evidence entry is a PDF", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input: RequestInfo | URL) =>
        ({
          ok: true,
          status: 200,
          blob: async () =>
            String(input).endsWith(".pdf")
              ? new window.Blob(["%PDF-1.4"], { type: "application/pdf" })
              : new window.Blob(["image-bytes"], { type: "image/jpeg" }),
        }) as Response,
    );

    const pdfUrl = `${TEST_BASE}organizations%2Forg_exepa_001%2Fwarehouses%2Fwh_tehuacan_2%2Fshipments%2FEMB-001%2Fevidence%2Finvoice.pdf?alt=media`;

    const blob = await generateShipmentEvidencePdf({
      ...baseInput,
      invoicePhoto: pdfUrl,
    });

    expect(blob.type).toBe("application/pdf");
    // The PDF cannot be rasterized in this environment, so it is named in the
    // report instead of breaking the generation.
    expect(
      pdfMock.state.texts.some((text) => text.includes("Factura") && text.includes(pdfUrl)),
    ).toBe(true);
    expect(pdfMock.state.images).toHaveLength(5);
    consoleError.mockRestore();
  });
});
