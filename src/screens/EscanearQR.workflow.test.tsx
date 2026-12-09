import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  matches: [] as any[],
  reception: null as any,
  getByQRMatches: vi.fn(),
  getReception: vi.fn(),
  getActiveReceptions: vi.fn(),
  validatePalletScan: vi.fn(),
  setCurrentReception: vi.fn(),
  setScannedQrCode: vi.fn(),
  navigate: vi.fn(),
  startScanning: vi.fn(),
  stopScanning: vi.fn(),
  canQuery: true,
  warehouseIds: ["warehouse-1"] as string[],
}));

vi.mock("@/lib/firebase", () => ({ db: {} }));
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
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    pallets: { getByQRMatches: mocks.getByQRMatches },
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

  it("offers incomplete-module actions for validated pallets without mutating them", async () => {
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
    await screen.findByRole("button", { name: "Enviar a etiquetado" });
    fireEvent.click(screen.getByRole("button", { name: "Enviar a etiquetado" }));
    expect(await screen.findByText(/Módulo aún no terminado/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Marcar como dañada" })).toBeInTheDocument();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.validatePalletScan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Marcar como dañada" }));
    expect(
      await screen.findByText(/Marcar como dañada: Módulo aún no terminado/),
    ).toBeInTheDocument();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.validatePalletScan).not.toHaveBeenCalled();
  });

  it("read-only mode only opens detail and never enters workflow actions", async () => {
    render(<EscanearQR />);
    fireEvent.click(screen.getByRole("checkbox", { name: /Solo lectura/i }));
    scan();
    await waitFor(() => expect(mocks.setScannedQrCode).toHaveBeenCalledWith("TQR-OC-1-001"));
    expect(mocks.navigate).toHaveBeenCalledWith("tarima-detalle", "qr");
    expect(mocks.getByQRMatches).not.toHaveBeenCalled();
    expect(mocks.setCurrentReception).not.toHaveBeenCalled();
  });

  it("uses the same unavailable notice for labeling scans and keeps scanner restart available", async () => {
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
    expect(await screen.findByText(/Módulo aún no terminado/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cerrar aviso" }));
    fireEvent.click(screen.getByRole("button", { name: "Iniciar cámara" }));
    expect(mocks.startScanning).toHaveBeenCalledOnce();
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
