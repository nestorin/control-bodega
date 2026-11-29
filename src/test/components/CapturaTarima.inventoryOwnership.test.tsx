/**
 * Regression coverage for the inventory ownership of the reception capture.
 *
 * The backend callable `createPalletsForReception` commits the RECEIPT
 * movement, the lot projection and the pallet document in ONE Firestore
 * transaction. The inventory ledger is the SUM of its movements, so a SECOND
 * movement written by the client counts the same physical boxes twice.
 *
 * Production proof (reception REC-2026-0773, warehouse `wh_tehuacan_2`):
 *   - `movement-reception-op-reception-1795928519309-001`  IN 6 cajas  (backend)
 *   - `XnrJlywTBqtrHd7gpj4p`                                IN 6 cajas  (client)
 * The stock read 12 boxes while the lot projection read 6.
 *
 * Before the fix the capture screen always called `aumentarInventario`, even
 * after the backend had already committed the movement. Now the client only
 * refreshes its cache from the ledger when the backend owns the write, and it
 * keeps the client-side increase for the local-only path, where no backend
 * wrote anything.
 */
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  /** Whether the reception capture runs against Firestore. */
  useFirestoreEnabled: true,
  validatePalletScan: vi.fn(),
  savePalletCapture: vi.fn(),
  createPalletsForReception: vi.fn(),
  warehousesGetAll: vi.fn(),
  aumentarInventario: vi.fn(),
  getInventarioAlmacen: vi.fn(),
  refreshInventarioAlmacen: vi.fn(),
}));

/** The reception owns its warehouse: every write derived from it lands there. */
const RECEPTION_WAREHOUSE = "wh_tehuacan_2";

vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: (flag: string) =>
    flag === "USE_FIRESTORE_RECEPCIONES" ? harness.useFirestoreEnabled : false,
}));
vi.mock("@/lib/firebase", () => ({ db: {}, storage: null }));
vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => ({
    accessStatus: "ACTIVE",
    profile: { userId: "user-uid-1", role: "ALMACENISTA", warehouseId: RECEPTION_WAREHOUSE },
    canQuery: true,
  }),
}));
vi.mock("@/hooks/useInventory", () => ({
  useInventory: () => ({
    inventario: {},
    almacenActivo: null,
    loading: false,
    error: null,
    inicializarInventario: vi.fn(),
    activarAlmacen: vi.fn(),
    aumentarInventario: harness.aumentarInventario,
    reducirInventario: vi.fn(),
    getInventarioAlmacen: harness.getInventarioAlmacen,
    refreshInventarioAlmacen: harness.refreshInventarioAlmacen,
  }),
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    products: { getAll: vi.fn(async () => ({ data: [] })) },
    suppliers: { getAll: vi.fn(async () => ({ data: [] })) },
    conversions: { getAll: vi.fn(async () => ({ data: [] })) },
    warehouses: { getAll: harness.warehousesGetAll },
    receptions: {
      validatePalletScan: harness.validatePalletScan,
      savePalletCapture: harness.savePalletCapture,
    },
    pallets: { createPalletsForReception: harness.createPalletsForReception },
  }),
}));

import CapturaTarima from "@/screens/CapturaTarima";
import { renderWithAppProviders } from "@/test/utils/renderWithAppProviders";

const receptionQr = "TQR-OC-2026-WH-001-001";

const currentReception = {
  ocFolio: "OC-2026-WH-001",
  tarimas: 1,
  proveedor: "Proveedor",
  proveedorLogistico: "Logística",
  receptionId: "reception-wh-1",
  warehouseId: RECEPTION_WAREHOUSE,
  productos: [
    {
      productId: "product-1",
      codigo: "CB0301",
      nombre: "Producto",
      unidad: "cajas",
      cantidad: 10,
      precio: 0,
      importe: 0,
      estadoMatch: "confirmado" as const,
    },
  ],
  plannedPallets: [
    {
      palletNumber: 1,
      lineIndex: 0,
      productId: "product-1",
      productName: "Producto",
      quantity: 10,
      unit: "cajas",
      qrIdentifier: receptionQr,
      status: "PLANNED" as const,
      lot: "LOT-1",
      expiryDate: "2027-12-31",
    },
  ],
};

function renderCaptura(reception = currentReception) {
  return renderWithAppProviders(
    <CapturaTarima
      onBack={vi.fn()}
      onFinish={vi.fn()}
      catalogos={{ productos: [] }}
      currentReception={reception}
    />,
    { canQuery: true },
  );
}

async function scanReceptionQr() {
  fireEvent.change(screen.getByLabelText("Ingresar ID de tarima manualmente"), {
    target: { value: receptionQr },
  });
  fireEvent.click(screen.getByRole("button", { name: "Validar ID" }));
}

describe("CapturaTarima inventory ownership", () => {
  beforeEach(() => {
    localStorage.clear();
    harness.useFirestoreEnabled = true;
    harness.warehousesGetAll.mockReset();
    harness.warehousesGetAll.mockResolvedValue({ data: [] });
    harness.validatePalletScan.mockReset();
    harness.validatePalletScan.mockResolvedValue({
      receptionId: "reception-wh-1",
      qrIdentifier: receptionQr,
      status: "PLANNED",
      lot: "LOT-1",
      expiryDate: "2027-12-31",
      activated: false,
    });
    harness.savePalletCapture.mockReset();
    harness.savePalletCapture.mockResolvedValue(undefined);
    harness.createPalletsForReception.mockReset();
    harness.createPalletsForReception.mockResolvedValue(undefined);
    harness.aumentarInventario.mockReset();
    harness.aumentarInventario.mockResolvedValue(undefined);
    harness.getInventarioAlmacen.mockReset();
    harness.getInventarioAlmacen.mockReturnValue({});
    harness.refreshInventarioAlmacen.mockReset();
    harness.refreshInventarioAlmacen.mockResolvedValue(undefined);
  });

  it("does not write a second movement after the backend committed one", async () => {
    renderCaptura();
    await scanReceptionQr();
    expect(await screen.findByText("✓ QR Detectado")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Guardar y siguiente/ }));

    // The backend callable committed the RECEIPT movement, the lot projection
    // and the pallet document in one transaction.
    await waitFor(() => expect(harness.createPalletsForReception).toHaveBeenCalledTimes(1));

    // The cache is stale instead, so it is re-read from the ledger.
    await waitFor(() =>
      expect(harness.refreshInventarioAlmacen).toHaveBeenCalledWith(RECEPTION_WAREHOUSE),
    );

    // The ledger is the sum of its movements: a client movement would count
    // the same physical boxes twice (12 boxes instead of 6).
    expect(harness.aumentarInventario).not.toHaveBeenCalled();
  });

  it("keeps the client-side increase when no backend owns the write", async () => {
    // Local-only mode: no backend writes anything, so the client owns the
    // stock and must record it.
    harness.useFirestoreEnabled = false;
    renderCaptura();
    await scanReceptionQr();
    expect(await screen.findByText("✓ QR Detectado")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Guardar y siguiente/ }));

    await waitFor(() =>
      expect(harness.aumentarInventario).toHaveBeenCalledWith(RECEPTION_WAREHOUSE, [
        { productoId: "product-1", cajas: 10 },
      ]),
    );
    expect(harness.createPalletsForReception).not.toHaveBeenCalled();
    expect(harness.refreshInventarioAlmacen).not.toHaveBeenCalled();
  });
});
