import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  matches: [] as any[],
  reception: null as any,
  getByQRMatches: vi.fn(),
  getReception: vi.fn(),
  getActiveReceptions: vi.fn(),
  validatePalletScan: vi.fn(),
  transitionLifecycle: vi.fn(),
  setCurrentReception: vi.fn(),
  setScannedQrCode: vi.fn(),
  navigate: vi.fn(),
  startScanning: vi.fn(),
  stopScanning: vi.fn(),
  createBatch: vi.fn(),
  submitLabelingBatchToLabeling: vi.fn(),
  canQuery: true,
  warehouseIds: ["warehouse-1"] as string[],
}));

vi.mock("@/lib/firebase", () => ({ db: {}, app: {} }));
vi.mock("@/hooks/useWarehouseScope", () => ({
  useWarehouseScope: () => ({ primaryWarehouseId: "warehouse-1" }),
}));
vi.mock("@/hooks/useLabelingBatchCallables", () => ({
  useCreateBatch: () => mocks.createBatch,
  useSubmitLabelingBatchToLabeling: () => mocks.submitLabelingBatchToLabeling,
}));
vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => ({ canQuery: mocks.canQuery, warehouseIds: mocks.warehouseIds }),
}));
vi.mock("@/hooks/useReceptionFlow", () => ({
  useReceptionFlow: () => ({
    navigate: mocks.navigate,
    setCurrentReception: mocks.setCurrentReception,
    setScannedQrCode: mocks.setScannedQrCode,
  }),
}));
vi.mock("@/hooks/useQrScanner", () => ({
  useQrScanner: () => ({
    qrReaderRef: { current: null },
    isScanning: false,
    scanError: null,
    lastResult: null,
    startScanning: mocks.startScanning,
    stopScanning: mocks.stopScanning,
  }),
}));
vi.mock("@/components/labeling/PalletCapture", () => ({
  PalletCapture: ({ onChange }: { onChange: (pallets: any[]) => void }) => (
    <div data-testid="pallet-capture">
      Captura de tarimas
      <button
        type="button"
        onClick={() =>
          onChange([
            {
              qr: "TQR-OC-1-001",
              palletId: "pallet-1",
              productId: "product-1",
              productName: "Producto uno",
              sku: "SKU-1",
              lot: "LOT-1",
              expiryDate: "2027-01-01",
              boxes: 10,
              warehouseId: "warehouse-1",
              status: "VALID",
              isDuplicate: false,
            },
          ])
        }
      >
        Agregar tarima de prueba
      </button>
    </div>
  ),
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    pallets: {
      getByQRMatches: mocks.getByQRMatches,
      transitionLifecycle: mocks.transitionLifecycle,
    },
    receptions: {
      getById: mocks.getReception,
      getInProgressByPlannedQr: mocks.getActiveReceptions,
      validatePalletScan: mocks.validatePalletScan,
    },
  }),
}));

import EscanearQR from "./EscanearQR";

const activeReception = {
  id: "reception-1",
  status: "IN_PROGRESS",
  warehouseId: "warehouse-1",
  purchaseOrderNumber: "OC-1",
  supplierName: "Proveedor",
  logisticsProvider: "Transporte",
  palletCount: 1,
  plannedPallets: [
    {
      qrIdentifier: "TQR-OC-1-001",
      palletNumber: 1,
      productId: "p1",
      productName: "Producto",
      quantity: 4,
      unit: "cajas",
      status: "PLANNED",
    },
  ],
};

function scan(qr = "TQR-OC-1-001") {
  fireEvent.change(screen.getByPlaceholderText("TQR-24891-003"), { target: { value: qr } });
  fireEvent.click(screen.getByRole("button", { name: "Buscar" }));
}

describe("EscanearQR workflow routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canQuery = true;
    mocks.warehouseIds = ["warehouse-1"];
    mocks.getByQRMatches.mockResolvedValue([
      {
        id: "pallet-1",
        qrIdentifier: "TQR-OC-1-001",
        warehouseId: "warehouse-1",
        receptionId: "reception-1",
        status: "CREATED",
        productId: "p1",
        quantity: 4,
        unit: "cajas",
      },
    ]);
    mocks.getReception.mockResolvedValue(activeReception);
    mocks.getActiveReceptions.mockResolvedValue([activeReception]);
    mocks.validatePalletScan.mockResolvedValue({
      receptionId: "reception-1",
      qrIdentifier: "TQR-OC-1-001",
      status: "PLANNED",
      activated: false,
    });
    mocks.transitionLifecycle.mockImplementation(async (_qr, _warehouse, _expected, target) => ({
      qrIdentifier: "TQR-OC-1-001",
      warehouseId: "warehouse-1",
      status: target,
    }));
    mocks.createBatch.mockResolvedValue({ batchId: "batch-1", version: 1 });
    mocks.submitLabelingBatchToLabeling.mockResolvedValue({
      batchId: "batch-1",
      version: 2,
      assignmentIds: ["assignment-1"],
      status: "in_progress",
      idempotent: false,
    });
  });

  it("validates then routes only an exact unique CREATED pallet in its exact IN_PROGRESS reception", async () => {
    render(<EscanearQR />);
    scan();
    await waitFor(() =>
      expect(mocks.validatePalletScan).toHaveBeenCalledWith(
        "reception-1",
        "TQR-OC-1-001",
        "warehouse-1",
      ),
    );
    expect(mocks.setCurrentReception).toHaveBeenCalledWith(
      expect.objectContaining({ receptionId: "reception-1", warehouseId: "warehouse-1" }),
    );
    expect(mocks.setScannedQrCode).toHaveBeenCalledWith("TQR-OC-1-001");
    expect(mocks.navigate).toHaveBeenCalledWith("captura-tarima");
  });

  it("shows pending progress and calls read-only validation once while the response is deferred", async () => {
    let resolve!: (value: unknown) => void;
    mocks.validatePalletScan.mockReturnValue(
      new Promise((res) => {
        resolve = res;
      }),
    );
    render(<EscanearQR />);
    scan();
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Verificando tarima y QR con la recepción",
    );
    await waitFor(() => expect(mocks.validatePalletScan).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "Buscar" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Buscar" }));
    expect(mocks.validatePalletScan).toHaveBeenCalledOnce();
    expect(mocks.navigate).not.toHaveBeenCalled();
    resolve({
      receptionId: "reception-1",
      qrIdentifier: "TQR-OC-1-001",
      status: "IN_CAPTURE",
      activated: false,
    });
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith("captura-tarima"));
  });

  it("does not route when the read-only validation rejects or returns an unsafe response", async () => {
    mocks.validatePalletScan.mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "functions/permission-denied" }),
    );
    render(<EscanearQR />);
    scan();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /no tenés permiso|almacén autorizado/i,
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle / historial" }));
    expect(mocks.navigate).toHaveBeenCalledWith("tarima-detalle", "qr");
    fireEvent.click(screen.getByRole("button", { name: "Iniciar cámara" }));
    expect(mocks.startScanning).toHaveBeenCalledOnce();

    mocks.navigate.mockClear();
    mocks.validatePalletScan.mockResolvedValueOnce({
      receptionId: "reception-1",
      qrIdentifier: "TQR-OTHER-001",
      status: "PLANNED",
      activated: false,
    });
    scan();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /no coincide|respuesta de validación/i,
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("fails closed if the callable reports the pallet was already activated", async () => {
    mocks.validatePalletScan.mockResolvedValueOnce({
      receptionId: "reception-1",
      qrIdentifier: "TQR-OC-1-001",
      status: "IN_CAPTURE",
      activated: true,
    });
    render(<EscanearQR />);
    scan();
    expect(await screen.findByRole("alert")).toHaveTextContent(/respuesta de validación/);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.setScannedQrCode).not.toHaveBeenCalled();
  });

  it("does not guess for unknown or ambiguous exact QR matches", async () => {
    render(<EscanearQR />);
    mocks.getByQRMatches.mockResolvedValueOnce([]);
    scan("TQR-UNKNOWN-001");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /No encontramos|almacenes autorizados/i,
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.validatePalletScan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle / historial" }));
    expect(mocks.navigate).toHaveBeenCalledWith("tarima-detalle", "qr");
    mocks.navigate.mockClear();

    mocks.getByQRMatches.mockResolvedValueOnce([
      {
        id: "p1",
        qrIdentifier: "TQR-OC-1-001",
        warehouseId: "warehouse-1",
        receptionId: "r1",
        status: "CREATED",
      },
      {
        id: "p2",
        qrIdentifier: "TQR-OC-1-001",
        warehouseId: "warehouse-1",
        receptionId: "r2",
        status: "CREATED",
      },
    ]);
    scan();
    expect(await screen.findByRole("alert")).toHaveTextContent(/más de una|ambig/i);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("does not offer direct IN_LABELING transitions for stored pallets", async () => {
    mocks.getByQRMatches.mockResolvedValue([
      {
        id: "pallet-1",
        qrIdentifier: "TQR-OC-1-001",
        warehouseId: "warehouse-1",
        receptionId: "reception-1",
        status: "STORED",
        productId: "p1",
        quantity: 4,
        unit: "cajas",
      },
    ]);
    render(<EscanearQR />);
    scan();
    await screen.findByRole("button", { name: "Marcar como dañada" });
    expect(screen.getByRole("button", { name: "Marcar como dañada" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Iniciar etiquetado" })).not.toBeInTheDocument();
    expect(mocks.transitionLifecycle).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.validatePalletScan).not.toHaveBeenCalled();
  });

  it("starts in history mode with the existing QR controls available", () => {
    render(<EscanearQR />);
    expect(screen.getByRole("combobox", { name: "Modo de escaneo" })).toHaveValue("history");
    expect(screen.getByPlaceholderText("TQR-24891-003")).toBeInTheDocument();
  });

  it("requires batch submission for received pallets", async () => {
    mocks.getByQRMatches.mockResolvedValue([
      {
        id: "pallet-1",
        qrIdentifier: "TQR-OC-1-001",
        warehouseId: "warehouse-1",
        receptionId: "reception-1",
        status: "RECEIVED",
        productId: "p1",
        quantity: 4,
        unit: "cajas",
      },
    ]);
    render(<EscanearQR />);
    scan();
    await screen.findByRole("status");
    expect(mocks.transitionLifecycle).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Iniciar etiquetado" })).not.toBeInTheDocument();
  });

  it("asks before advancing an IN_LABELING scan to LABELED and honors cancel", async () => {
    mocks.getByQRMatches.mockResolvedValue([
      {
        id: "pallet-1",
        qrIdentifier: "TQR-OC-1-001",
        warehouseId: "warehouse-1",
        receptionId: "reception-1",
        status: "IN_LABELING",
        productId: "p1",
        quantity: 4,
        unit: "cajas",
      },
    ]);
    render(<EscanearQR />);
    scan();
    expect(await screen.findByRole("dialog")).toHaveTextContent(/cambiará a Etiquetada/i);
    expect(mocks.transitionLifecycle).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.transitionLifecycle).not.toHaveBeenCalled();
    scan();
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(await screen.findByText(/Estado LABELED/)).toBeInTheDocument();
    expect(mocks.transitionLifecycle).toHaveBeenCalledWith(
      "TQR-OC-1-001",
      "warehouse-1",
      "IN_LABELING",
      "LABELED",
    );
  });

  it("never offers label or shipment transitions for a damaged pallet", async () => {
    mocks.getByQRMatches.mockResolvedValue([
      {
        id: "pallet-1",
        qrIdentifier: "TQR-OC-1-001",
        warehouseId: "warehouse-1",
        receptionId: "reception-1",
        status: "DAMAGED",
        productId: "p1",
        quantity: 4,
        unit: "cajas",
      },
    ]);
    render(<EscanearQR />);
    scan();
    expect(await screen.findByRole("alert")).toHaveTextContent(/marcada como dañada/i);
    expect(screen.queryByRole("button", { name: /etiquetado|embarque/i })).not.toBeInTheDocument();
    expect(mocks.transitionLifecycle).not.toHaveBeenCalled();
  });

  it("routes an authorized LABELED pallet to a prefilled shipment draft", async () => {
    mocks.getByQRMatches.mockResolvedValue([
      {
        id: "pallet-1",
        qrIdentifier: "TQR-OC-1-001",
        warehouseId: "warehouse-1",
        receptionId: "reception-1",
        status: "LABELED",
        productId: "p1",
        productName: "Producto",
        quantity: 4,
        unit: "cajas",
      },
    ]);
    render(<EscanearQR />);
    scan();
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith("embarques"));
    expect(
      JSON.parse(window.sessionStorage.getItem("shipmentPalletPrefill") || "{}"),
    ).toMatchObject({ qrIdentifier: "TQR-OC-1-001", productId: "p1", warehouseId: "warehouse-1" });
  });

  it("does not route a CREATED pallet whose reception is no longer active", async () => {
    mocks.getActiveReceptions.mockResolvedValue([]);
    render(<EscanearQR />);
    scan();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /No encontramos una recepción activa/,
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.validatePalletScan).not.toHaveBeenCalled();
  });

  it("does not enter validation when multiple active receptions plan the exact QR", async () => {
    mocks.getActiveReceptions.mockResolvedValue([
      activeReception,
      { ...activeReception, id: "reception-2" },
    ]);
    render(<EscanearQR />);
    scan();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /No encontramos una recepción activa/,
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.validatePalletScan).not.toHaveBeenCalled();
  });

  it("fails closed without warehouse authorization and does not query data", async () => {
    mocks.canQuery = false;
    mocks.warehouseIds = [];
    render(<EscanearQR />);
    scan();
    expect(await screen.findByRole("alert")).toHaveTextContent(/No tenés un almacén autorizado/);
    expect(mocks.getByQRMatches).not.toHaveBeenCalled();
    expect(mocks.validatePalletScan).not.toHaveBeenCalled();
  });

  it("does not start another workflow for a pallet already associated with a shipment", async () => {
    mocks.getByQRMatches.mockResolvedValue([
      {
        id: "p1",
        qrIdentifier: "TQR-OC-1-001",
        warehouseId: "warehouse-1",
        receptionId: "reception-1",
        shipmentId: "shipment-1",
        status: "STORED",
      },
    ]);
    render(<EscanearQR />);
    scan();
    expect(await screen.findByRole("alert")).toHaveTextContent(/ya está asociada a un embarque/);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.validatePalletScan).not.toHaveBeenCalled();
  });
});

describe("EscanearQR scan modes", () => {
  it("persists scanner captures and submits the same persisted pallet identities", async () => {
    render(<EscanearQR />);

    fireEvent.change(screen.getByRole("combobox", { name: "Modo de escaneo" }), {
      target: { value: "batch-labelling" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Agregar tarima de prueba" }));
    fireEvent.change(screen.getByLabelText("Empresa etiquetadora"), {
      target: { value: "Etiquetadora Uno" },
    });
    fireEvent.change(screen.getByLabelText("Responsable que recibe"), {
      target: { value: "Receptor Uno" },
    });
    fireEvent.change(screen.getByLabelText("Responsable que entrega"), {
      target: { value: "Entregador Uno" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));

    await waitFor(() => expect(mocks.createBatch).toHaveBeenCalledOnce());
    expect(mocks.createBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        warehouseId: "warehouse-1",
        lines: [
          expect.objectContaining({
            sourcePallets: [
              expect.objectContaining({
                palletId: "pallet-1",
                qrIdentifier: "TQR-OC-1-001",
                boxes: 10,
                productId: "product-1",
                lot: "LOT-1",
                expiryDate: "2027-01-01",
              }),
            ],
          }),
        ],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Enviar lote a Etiquetado" }));
    await waitFor(() => expect(mocks.submitLabelingBatchToLabeling).toHaveBeenCalledOnce());
    expect(mocks.submitLabelingBatchToLabeling).toHaveBeenCalledWith(
      expect.objectContaining({
        batchId: "batch-1",
        expectedVersion: 1,
        pallets: [{ palletId: "pallet-1", sourceQr: "TQR-OC-1-001", confirmedBoxes: 10 }],
      }),
    );
  });

  it("defaults to history and isolates batch and transfer modes from the history workflow", () => {
    render(<EscanearQR />);

    const mode = screen.getByRole("combobox", { name: "Modo de escaneo" });
    expect(mode).toHaveValue("history");
    expect(screen.getByPlaceholderText("TQR-24891-003")).toBeInTheDocument();

    fireEvent.change(mode, { target: { value: "batch-labelling" } });
    expect(screen.queryByPlaceholderText("TQR-24891-003")).not.toBeInTheDocument();
    expect(screen.getByTestId("pallet-capture")).toBeInTheDocument();
    expect(mocks.getByQRMatches).not.toHaveBeenCalled();
    expect(mocks.transitionLifecycle).not.toHaveBeenCalled();

    fireEvent.change(mode, { target: { value: "transfer" } });
    expect(
      screen.getByText(/Transferir mercancía entre almacenes estará disponible próximamente/i),
    ).toBeInTheDocument();
    expect(mocks.getByQRMatches).not.toHaveBeenCalled();
    expect(mocks.transitionLifecycle).not.toHaveBeenCalled();
  });
});
