import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

const firestoreHarness = vi.hoisted(() => ({
  enabled: false,
  loading: false,
  palletsLoading: false,
  receptionError: null as Error | null,
  palletsError: null as Error | null,
  reception: null as any,
  pallets: [] as any[],
  palletsOptions: null as any,
  confirm: vi.fn(),
  correctPalletQuantity: vi.fn(),
  getById: vi.fn(),
  navigate: vi.fn(),
  refreshReception: vi.fn(),
  refreshPallets: vi.fn(),
}));

vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: () => firestoreHarness.enabled,
}));
vi.mock("@/hooks/useFirestore", () => ({
  useDocument: () => ({
    data: firestoreHarness.reception,
    loading: firestoreHarness.loading,
    error: firestoreHarness.receptionError,
    refresh: firestoreHarness.refreshReception,
  }),
  useCollection: (_db: unknown, _path: string, options: unknown) => {
    firestoreHarness.palletsOptions = options;
    return {
      data: firestoreHarness.pallets,
      loading: firestoreHarness.palletsLoading,
      error: firestoreHarness.palletsError,
      refresh: firestoreHarness.refreshPallets,
    };
  },
  useOfflineQueue: () => ({ enqueue: vi.fn(), isOnline: true }),
}));
vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => ({
    canQuery: firestoreHarness.enabled,
    user: { displayName: "Current Operator" },
  }),
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    receptions: {
      confirmReception: firestoreHarness.confirm,
      correctPalletQuantity: firestoreHarness.correctPalletQuantity,
      getById: firestoreHarness.getById,
    },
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
vi.mock("firebase/firestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/firestore")>();
  return { ...actual, where: vi.fn(actual.where) };
});

import RecepcionCompletada from "./RecepcionCompletada";

describe("RecepcionCompletada without Firestore observation", () => {
  beforeEach(async () => {
    firestoreHarness.enabled = false;
    firestoreHarness.loading = false;
    firestoreHarness.palletsLoading = false;
    firestoreHarness.receptionError = null;
    firestoreHarness.palletsError = null;
    firestoreHarness.reception = null;
    firestoreHarness.pallets = [];
    firestoreHarness.palletsOptions = null;
    firestoreHarness.confirm.mockReset().mockResolvedValue(undefined);
    firestoreHarness.getById.mockReset();
    firestoreHarness.navigate.mockReset();
    firestoreHarness.refreshReception.mockReset();
    firestoreHarness.refreshPallets.mockReset();
    const { generateEvidencePdf } = await import("@/services/evidencePdf");
    vi.mocked(generateEvidencePdf).mockClear();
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
    expect(screen.getByText(/La recepción quedó registrada/)).toHaveAttribute("role", "status");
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
          palletNumber: 1,
          qrIdentifier: "QR-1",
          productId: "p1",
          productName: "Agua",
          quantity: 10,
          receivedQuantity: 8,
          status: "ACTIVE",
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
    expect(screen.getByLabelText("Cajas tarima 1")).toHaveValue(8);
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(firestoreHarness.confirm).not.toHaveBeenCalled();
    firestoreHarness.enabled = false;
  });

  it("persists a pallet-specific correction before recalculating the variance", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.correctPalletQuantity.mockResolvedValue(undefined);
    firestoreHarness.refreshReception.mockResolvedValue(undefined);
    firestoreHarness.reception = {
      status: "IN_PROGRESS",
      version: 3,
      warehouseId: "wh-1",
      plannedPallets: [
        {
          palletNumber: 1,
          qrIdentifier: "QR-1",
          productId: "p1",
          productName: "Agua",
          quantity: 10,
          receivedQuantity: 8,
          status: "ACTIVE",
        },
        {
          palletNumber: 2,
          qrIdentifier: "QR-2",
          productId: "p1",
          productName: "Agua",
          quantity: 10,
          receivedQuantity: 8,
          status: "ACTIVE",
        },
      ],
    };
    const user = userEvent.setup();
    render(<RecepcionCompletada />);
    await user.click(await screen.findByRole("button", { name: "Confirmar recepción" }));
    await user.clear(screen.getByLabelText("Cajas tarima 1"));
    await user.type(screen.getByLabelText("Cajas tarima 1"), "10");
    await user.clear(screen.getByLabelText("Cajas tarima 2"));
    await user.type(screen.getByLabelText("Cajas tarima 2"), "6");
    await user.click(screen.getByRole("button", { name: "Guardar correcciones" }));
    await waitFor(() => expect(firestoreHarness.correctPalletQuantity).toHaveBeenCalledTimes(2));
    expect(firestoreHarness.correctPalletQuantity.mock.calls[0]).toEqual([
      "reception-op-1",
      "wh-1",
      "QR-1",
      10,
      expect.any(String),
      3,
    ]);
    expect(firestoreHarness.correctPalletQuantity.mock.calls[1]).toEqual([
      "reception-op-1",
      "wh-1",
      "QR-2",
      6,
      expect.any(String),
      4,
    ]);
    expect(firestoreHarness.confirm).not.toHaveBeenCalled();
    expect(firestoreHarness.refreshReception).toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    firestoreHarness.enabled = false;
  });

  it("requires an explicit continue and sends the displayed variance acknowledgement", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = {
      status: "IN_PROGRESS",
      plannedPallets: [
        {
          palletNumber: 1,
          qrIdentifier: "QR-1",
          productId: "p1",
          productName: "Agua",
          quantity: 10,
          receivedQuantity: 8,
          status: "ACTIVE",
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

  it("builds the report from persisted receipt identity, products, date, actual boxes and all evidence attachments", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = {
      id: "persisted-r-88",
      evidenceId: "EV-PERSISTED-88",
      purchaseOrderNumber: "OC-PERSISTED-88",
      supplierName: "Persisted supplier",
      logisticsProvider: "Persisted carrier",
      warehouseId: "warehouse-persisted",
      actorUserId: "actor-persisted",
      receivedAt: { toDate: () => new Date("2026-10-11T12:30:00.000Z") },
      plannedPallets: [
        {
          palletNumber: 1,
          qrIdentifier: "QR-1",
          productName: "Beans",
          quantity: 10,
          receivedQuantity: 8,
          status: "RECEIVED",
        },
        {
          palletNumber: 2,
          qrIdentifier: "QR-2",
          productName: "Rice",
          quantity: 5,
          receivedQuantity: 4,
          status: "ACTIVE",
        },
      ],
      evidencePhotos: {
        trailer: "trailer-path",
        product: "product-path",
        documentation: "document-path",
        purchaseOrder: "po-path",
        supplierInvoice: "invoice-path",
      },
      invoicePreviewPath: "invoice-preview-path",
    };
    firestoreHarness.pallets = [
      { qrIdentifier: "QR-1", quantity: 8, lot: "ACTUAL-LOT-1", expiryDate: "2027-01-01" },
      { qrIdentifier: "QR-2", quantity: 4, lot: "ACTUAL-LOT-2", expiryDate: "2027-02-01" },
    ];
    const { generateEvidencePdf } = await import("@/services/evidencePdf");
    const user = userEvent.setup();
    render(<RecepcionCompletada />);
    await user.click(screen.getByRole("button", { name: "Descargar reporte" }));
    await waitFor(() =>
      expect(generateEvidencePdf).toHaveBeenCalledWith(
        expect.objectContaining({
          evidenceId: "EV-PERSISTED-88",
          receptionId: "persisted-r-88",
          item: "Beans, Rice",
          supplier: "Persisted supplier",
          logisticsProvider: "Persisted carrier",
          purchaseOrderNumber: "OC-PERSISTED-88",
          warehouse: "Almacén (warehouse-persisted)",
          responsible: "Current Operator",
          receivedPalletCount: 2,
          programmedBoxes: 15,
          verifiedBoxes: 12,
          documentationPhoto: "document-path",
          invoicePreviewPhoto: "invoice-preview-path",
          pallets: [
            expect.objectContaining({ quantity: 8, programmedQuantity: 10, lot: "ACTUAL-LOT-1" }),
            expect.objectContaining({ quantity: 4, programmedQuantity: 5, lot: "ACTUAL-LOT-2" }),
          ],
        }),
      ),
    );
    const input = vi.mocked(generateEvidencePdf).mock.calls.at(-1)?.[0];
    expect(input?.date).not.toContain("19 Sep 2026");
  });

  it("bounds the receipt pallet subscription to the Firestore rules limit", () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = { id: "bounded-report", plannedPallets: [] };
    render(<RecepcionCompletada />);
    expect(firestoreHarness.palletsOptions).toEqual(expect.objectContaining({ limitCount: 43 }));
  });

  it("gates report actions until both authoritative snapshots resolve", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.loading = true;
    firestoreHarness.palletsLoading = true;
    firestoreHarness.reception = null;
    const { generateEvidencePdf } = await import("@/services/evidencePdf");
    const view = render(<RecepcionCompletada />);
    expect(screen.getByRole("button", { name: "Descargar reporte" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Imprimir reporte" })).toBeDisabled();
    expect(screen.getByText(/Cargando la información completa/)).toHaveAttribute("role", "status");
    expect(generateEvidencePdf).not.toHaveBeenCalled();

    firestoreHarness.loading = false;
    firestoreHarness.palletsLoading = false;
    firestoreHarness.reception = { id: "persisted-ready", status: "CONFIRMED", plannedPallets: [] };
    view.rerender(<RecepcionCompletada />);
    expect(screen.getByRole("button", { name: "Descargar reporte" })).toBeEnabled();
  });

  it("does not create a partial report on snapshot failure and offers a retry", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.receptionError = new Error("offline");
    const { generateEvidencePdf } = await import("@/services/evidencePdf");
    render(<RecepcionCompletada />);
    expect(screen.getByText(/No se pudo cargar la información del reporte/)).toHaveAttribute(
      "role",
      "alert",
    );
    expect(screen.getByRole("button", { name: "Descargar reporte" })).toBeDisabled();
    expect(generateEvidencePdf).not.toHaveBeenCalled();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Reintentar carga del reporte" }));
    expect(firestoreHarness.refreshReception).toHaveBeenCalledOnce();
    expect(firestoreHarness.refreshPallets).toHaveBeenCalledOnce();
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

  it("resumes after a failed confirm and completes exactly one transition", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = { status: "IN_PROGRESS", plannedPallets: [] };
    // First attempt never commits (authoritative reread still IN_PROGRESS),
    // so the retry must be allowed; the backend only confirms from
    // IN_PROGRESS, which is what keeps a late first attempt from duplicating
    // movements.
    firestoreHarness.confirm
      .mockRejectedValueOnce(new Error("network dropped after send"))
      .mockResolvedValueOnce(undefined);
    firestoreHarness.getById.mockResolvedValue({ status: "IN_PROGRESS" });
    const user = userEvent.setup();
    render(<RecepcionCompletada />);

    await user.click(await screen.findByRole("button", { name: "Confirmar recepción" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo confirmar la recepción");
    expect(firestoreHarness.navigate).not.toHaveBeenCalled();

    // The persisted document still says IN_PROGRESS: the button is offered again.
    await user.click(screen.getByRole("button", { name: "Confirmar recepción" }));
    await waitFor(() => expect(firestoreHarness.navigate).toHaveBeenCalledWith("recepciones"));
    expect(firestoreHarness.confirm).toHaveBeenCalledTimes(2);
    expect(firestoreHarness.navigate).toHaveBeenCalledTimes(1);
  });

  it("scopes the pallet query to the reception warehouse with the filters the rules require", async () => {
    const { where } = await import("firebase/firestore");
    vi.mocked(where).mockClear();
    firestoreHarness.enabled = true;
    firestoreHarness.reception = {
      status: "CONFIRMED",
      warehouseId: "piloto-1",
      plannedPallets: [],
    };
    render(<RecepcionCompletada />);

    expect(vi.mocked(where)).toHaveBeenCalledWith("organizationId", "==", "org_exepa_001");
    expect(vi.mocked(where)).toHaveBeenCalledWith("warehouseId", "==", "piloto-1");
    // No composite index covers (organizationId, warehouseId, createdAt) in
    // production, so the subscription must keep Firestore's document-id order.
    expect(firestoreHarness.palletsOptions.orderByField).toBeNull();
    expect(firestoreHarness.palletsOptions.limitCount).toBe(43);
    expect(firestoreHarness.palletsOptions.enabled).toBe(true);
  });

  it("waits for the persisted warehouse before subscribing to pallets", () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = { status: "IN_PROGRESS", plannedPallets: [] };
    render(<RecepcionCompletada />);

    // Without the warehouse filter the rules deny the list, so an unfiltered
    // subscription must never be issued.
    expect(firestoreHarness.palletsOptions.enabled).toBe(false);
    expect(firestoreHarness.palletsOptions.constraints).toEqual([]);
  });
});
