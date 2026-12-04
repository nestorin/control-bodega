import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

// The report loads the evidence through the protected Storage resolver, so
// only app-owned paths are readable and the network is never hit directly.
// The loader is mocked here because the resolver resolves the Firebase app
// with a dynamic import that the vmThreads pool does not route through the
// module mock registry; the resolver itself is covered by evidenceStorage.test.ts.
const storageMock = vi.hoisted(() => ({ getBlob: vi.fn() }));

vi.mock("@/services/evidenceStorage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/evidenceStorage")>();
  return {
    ...actual,
    loadEvidenceBlob: vi.fn(async (source: string) => storageMock.getBlob(source)),
  };
});

// The PDF renderer needs a canvas, which the test environment does not have:
// the report must degrade to a text line instead of failing.
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: () => ({ promise: Promise.reject(new Error("PDF rendering unavailable")) }),
}));

const EVIDENCE_ROOT =
  "organizations/org_exepa_001/warehouses/wh_tehuacan_2/shipments/shipment-1/evidence";

const baseInput: ShipmentEvidencePdfInput = {
  evidenceId: "EV-EMB-001",
  shipmentId: "EMB-001",
  date: "20/09/2026 · 14:30",
  client: "Súper Ahorro S.A. de C.V.",
  folio: "FAC-2024-0891",
  carrier: "Roberto Méndez",
  warehouse: "Tehuacan-1",
  responsible: "Juan Pérez",
  loadedTrailerPhotos: [`${EVIDENCE_ROOT}/loaded-abc123.jpg`],
  trailerBoxPhoto: `${EVIDENCE_ROOT}/trailer-box.jpg`,
  internalSealPhoto: `${EVIDENCE_ROOT}/internal-seal.jpg`,
  externalSealPhoto: `${EVIDENCE_ROOT}/external-seal.jpg`,
  signedDocumentPhoto: `${EVIDENCE_ROOT}/signed-document.jpg`,
  invoicePhoto: `${EVIDENCE_ROOT}/invoice.jpg`,
  items: [
    { productName: "Coca Cola regular 235ml", quantity: 4, unit: "tarimas" },
    { productName: "Agua mineral 355ml c/24", quantity: 2, unit: "tarimas" },
  ],
};

beforeEach(() => {
  storageMock.getBlob.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  pdfMock.state.texts.length = 0;
  pdfMock.state.images.length = 0;
  pdfMock.state.pages = 1;
  pdfMock.state.activePage = 1;
});

describe("generateShipmentEvidencePdf", () => {
  it("generates a PDF with shipment info, products table, and evidence photos", async () => {
    storageMock.getBlob.mockResolvedValue(new window.Blob(["image-bytes"], { type: "image/jpeg" }));

    const blob = await generateShipmentEvidencePdf(baseInput);

    expect(storageMock.getBlob).toHaveBeenCalledTimes(6); // 6 photos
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
    storageMock.getBlob.mockRejectedValue(new Error("Evidence photo download failed (503)"));

    await expect(
      generateShipmentEvidencePdf({
        ...baseInput,
        loadedTrailerPhotos: [`${EVIDENCE_ROOT}/loaded-bad.jpg`],
      }),
    ).rejects.toThrow("Evidence photo download failed (503)");
  });

  it("does not break when an evidence entry is a PDF", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    storageMock.getBlob.mockImplementation(async (source: string) =>
      source.endsWith(".pdf")
        ? new window.Blob(["%PDF-1.4"], { type: "application/pdf" })
        : new window.Blob(["image-bytes"], { type: "image/jpeg" }),
    );

    const blob = await generateShipmentEvidencePdf({
      ...baseInput,
      invoicePhoto: `${EVIDENCE_ROOT}/invoice.pdf`,
    });

    expect(blob.type).toBe("application/pdf");
    // The PDF cannot be rasterized in this environment, so it is named in the
    // report instead of breaking the generation.
    expect(
      pdfMock.state.texts.some(
        (text) => text.includes("Factura") && text.includes(`${EVIDENCE_ROOT}/invoice.pdf`),
      ),
    ).toBe(true);
    expect(pdfMock.state.images).toHaveLength(5);
    consoleError.mockRestore();
  });
});
