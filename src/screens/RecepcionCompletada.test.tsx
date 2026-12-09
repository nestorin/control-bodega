import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

const firestoreHarness = vi.hoisted(() => ({
  enabled: false,
  loading: false,
  reception: null as any,
  confirm: vi.fn(),
  getById: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: () => firestoreHarness.enabled,
}));
vi.mock("@/hooks/useFirestore", () => ({
  useDocument: () => ({
    data: firestoreHarness.reception,
    loading: firestoreHarness.loading,
    error: null,
  }),
  useCollection: () => ({ data: [], loading: false, error: null }),
  useOfflineQueue: () => ({ enqueue: vi.fn(), isOnline: true }),
}));
vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => ({ canQuery: firestoreHarness.enabled }),
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    receptions: { confirmReception: firestoreHarness.confirm, getById: firestoreHarness.getById },
  }),
}));
vi.mock("@/services/evidencePdf", () => ({
  generateEvidencePdf: vi.fn().mockResolvedValue(new Blob(["pdf"])),
}));
vi.mock("@/services/pdfGenerator", () => ({ downloadBlob: vi.fn() }));
vi.mock("@/hooks/useReceptionFlow", () => ({
  useReceptionFlow: () => ({
    currentReception: {
      ocFolio: "REC-2026-0001",
      tarimas: 2,
      proveedor: "El Florido",
      proveedorLogistico: "Transportes Herrera",
      receptionId: "reception-op-1",
    },
    navigate: firestoreHarness.navigate,
    transition: vi.fn(),
  }),
}));

import RecepcionCompletada from "./RecepcionCompletada";

describe("RecepcionCompletada without Firestore observation", () => {
  beforeEach(() => {
    firestoreHarness.enabled = false;
    firestoreHarness.loading = false;
    firestoreHarness.reception = null;
    firestoreHarness.confirm.mockReset().mockResolvedValue(undefined);
    firestoreHarness.getById.mockReset();
    firestoreHarness.navigate.mockReset();
  });
  it("shows the local completion summary instead of waiting forever", () => {
    render(<RecepcionCompletada />);

    expect(screen.getByText("Recepción completada")).toBeInTheDocument();
    expect(screen.queryByText("Cargando...")).not.toBeInTheDocument();
  });

  it("shows the completion summary and navigation while Firestore is still loading", () => {
    firestoreHarness.enabled = true;
    firestoreHarness.loading = true;

    render(<RecepcionCompletada />);

    expect(screen.getByText("Recepción completada")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("La recepción quedó registrada");
    expect(screen.queryByText("Cargando...")).not.toBeInTheDocument();

    firestoreHarness.enabled = false;
    firestoreHarness.loading = false;
  });

  it("asks before confirming a box mismatch and keeps the reception open when canceled", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = {
      status: "IN_PROGRESS",
      plannedPallets: [
        {
          productId: "p1",
          productName: "Agua",
          quantity: 10,
          receivedQuantity: 8,
        },
      ],
    };
    const user = userEvent.setup();
    render(<RecepcionCompletada />);

    await user.click(await screen.findByRole("button", { name: "Confirmar recepción" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "El total de cajas programadas no coincide con lo verificado.",
    );
    expect(screen.getByRole("dialog")).toHaveTextContent("Programado: 10 cajas");
    expect(screen.getByRole("dialog")).toHaveTextContent("Verificado: 8 cajas");
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(firestoreHarness.confirm).not.toHaveBeenCalled();
    firestoreHarness.enabled = false;
  });

  it("requires an explicit continue and sends the displayed variance acknowledgement", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = {
      status: "IN_PROGRESS",
      plannedPallets: [
        {
          productId: "p1",
          productName: "Agua",
          quantity: 10,
          receivedQuantity: 8,
        },
      ],
    };
    const user = userEvent.setup();
    render(<RecepcionCompletada />);

    await user.click(await screen.findByRole("button", { name: "Confirmar recepción" }));
    expect(firestoreHarness.confirm).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Continuar" }));
    await waitFor(() =>
      expect(firestoreHarness.confirm).toHaveBeenCalledWith(
        "reception-op-1",
        "user",
        expect.any(String),
        {
          programmedBoxes: 10,
          verifiedBoxes: 8,
          hasMismatch: true,
          products: [
            {
              productId: "p1",
              productName: "Agua",
              programmedBoxes: 10,
              verifiedBoxes: 8,
              difference: -2,
            },
          ],
        },
      ),
    );
    firestoreHarness.enabled = false;
  });

  it("shows confirmation pending and navigates to Recepciones after success", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = { status: "IN_PROGRESS", plannedPallets: [] };
    let resolve!: () => void;
    firestoreHarness.confirm.mockReturnValue(
      new Promise<void>((r) => {
        resolve = r;
      }),
    );
    const user = userEvent.setup();
    render(<RecepcionCompletada />);
    const button = await screen.findByRole("button", { name: "Confirmar recepción" });
    await user.click(button);
    expect(screen.getByRole("button", { name: "Confirmando…" })).toBeDisabled();
    expect(firestoreHarness.confirm).toHaveBeenCalledOnce();
    resolve();
    await waitFor(() => expect(firestoreHarness.navigate).toHaveBeenCalledWith("recepciones"));
  });

  it("does not offer inert QR generation and keeps report download available", () => {
    render(<RecepcionCompletada />);
    expect(screen.queryByRole("button", { name: "Generar QR" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Descargar reporte" })).toBeInTheDocument();
  });

  it("downloads a report with the stored receipt evidence photos", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = {
      status: "CONFIRMED",
      evidencePhotos: {
        trailer: "organizations/org_exepa_001/warehouses/w1/receptions/r1/evidence/trailer.jpg",
        product: "organizations/org_exepa_001/warehouses/w1/receptions/r1/evidence/product.jpg",
        supplierInvoice:
          "organizations/org_exepa_001/warehouses/w1/receptions/r1/evidence/supplier-invoice.jpg",
      },
    };
    const { generateEvidencePdf } = await import("@/services/evidencePdf");
    const user = userEvent.setup();
    render(<RecepcionCompletada />);
    await user.click(screen.getByRole("button", { name: "Descargar reporte" }));
    await waitFor(() =>
      expect(generateEvidencePdf).toHaveBeenCalledWith(
        expect.objectContaining({
          trailerPhoto: expect.stringContaining("/trailer.jpg"),
          productPhoto: expect.stringContaining("/product.jpg"),
          supplierInvoicePhoto: expect.stringContaining("/supplier-invoice.jpg"),
        }),
      ),
    );
  });

  it("prints the generated report PDF instead of the interactive completion screen", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = { status: "CONFIRMED", evidencePhotos: {} };
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:receipt-report");
    const { generateEvidencePdf } = await import("@/services/evidencePdf");
    const user = userEvent.setup();
    render(<RecepcionCompletada />);
    await user.click(screen.getByRole("button", { name: "Imprimir reporte" }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith("blob:receipt-report", "_blank", "noopener,noreferrer"),
    );
    expect(generateEvidencePdf).toHaveBeenCalledWith(
      expect.objectContaining({ receptionId: "reception-op-1" }),
    );
  });

  it("treats a rejected confirm as success if authoritative reread is confirmed", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = { status: "IN_PROGRESS", plannedPallets: [] };
    firestoreHarness.confirm.mockRejectedValue(new Error("connection lost after commit"));
    firestoreHarness.getById.mockResolvedValue({ status: "CONFIRMED" });
    const user = userEvent.setup();
    render(<RecepcionCompletada />);
    await user.click(await screen.findByRole("button", { name: "Confirmar recepción" }));
    await waitFor(() => expect(firestoreHarness.navigate).toHaveBeenCalledWith("recepciones"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a real confirmation failure visible after authoritative reread", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = { status: "IN_PROGRESS", plannedPallets: [] };
    firestoreHarness.confirm.mockRejectedValue(new Error("permission denied"));
    firestoreHarness.getById.mockResolvedValue({ status: "IN_PROGRESS" });
    const user = userEvent.setup();
    render(<RecepcionCompletada />);
    await user.click(await screen.findByRole("button", { name: "Confirmar recepción" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo confirmar la recepción");
    expect(firestoreHarness.navigate).not.toHaveBeenCalled();
  });
});
