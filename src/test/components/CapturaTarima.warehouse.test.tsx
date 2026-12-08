/**
 * Regression coverage for the reception capture flow.
 *
 * A reception OWNS its warehouse: every write derived from that document must
 * land in the RECEPTION's warehouse, never in the globally active one and
 * never in a hardcoded default.
 *
 * Before the fix the QR scan was validated with the active warehouse and the
 * stock was added to it. The catalog used to be empty (the rules denied the
 * query), so the fallback to `WAREHOUSE_IDS.NORTH` happened to match the
 * Tehuacan-1 receptions. Fixing the catalog exposed the latent wrong-warehouse
 * write: production has every warehouse with `active: true`, so
 * `find((a) => a.activo)` resolves to the first one by code asc
 * (`wh_alta_servicios`).
 *
 * The fixture below reproduces that production state exactly: three active
 * warehouses, with the active one DIFFERENT from the reception's warehouse
 * and from the NORTH fallback, so every wrong target is distinguishable.
 * With three active warehouses there is no single working warehouse: the
 * catalog now says so instead of picking one alphabetically.
 */
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  validatePalletScan: vi.fn(),
  savePalletCapture: vi.fn(),
  createPalletsForReception: vi.fn(),
  warehousesGetAll: vi.fn(),
  refreshInventarioAlmacen: vi.fn(),
}));

/** The reception belongs to this warehouse: it owns every write. */
const RECEPTION_WAREHOUSE = "wh_tehuacan_2";
/** The globally active warehouse in production (first by `code asc`). */
const ACTIVE_WAREHOUSE = "wh_alta_servicios";
/** The hardcoded fallback the buggy code used when the catalog was empty. */
const NORTH_FALLBACK = "wh_tehuacan_1";

/** Production has every warehouse active, so `find()` picks the first one. */
const catalogWarehouses = [
  { id: ACTIVE_WAREHOUSE, name: "Alta Servicios", code: "WH-ALTA-SERVICIOS", active: true },
  { id: NORTH_FALLBACK, name: "Tehuacan-1", code: "WH-TEHUACAN-1", active: true },
  { id: RECEPTION_WAREHOUSE, name: "Tehuacan-2", code: "WH-TEHUACAN-2", active: true },
];

vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: (flag: string) =>
    flag === "USE_FIRESTORE_RECEPCIONES" || flag === "USE_FIRESTORE_CATALOGOS",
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
    aumentarInventario: vi.fn(),
    reducirInventario: vi.fn(),
    getInventarioAlmacen: vi.fn(() => ({})),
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
import { useCatalogos } from "@/hooks/useCatalogos";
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

/** Exposes the working warehouse the catalog resolves, so the test proves the
 *  scenario it reproduces instead of assuming it.
 *
 *  With several active warehouses there is NO single working warehouse: the
 *  catalog exposes the whole active set and `getAlmacenActivo()` refuses to
 *  pick one by accident. The probe therefore publishes the active ids. */
function ActiveWarehouseProbe() {
  const { getActiveWarehouses, getAlmacenActivo } = useCatalogos();
  return (
    <div data-testid="active-warehouse">
      {getActiveWarehouses()
        .map((warehouse) => warehouse.id)
        .join(",")}
      {getAlmacenActivo() ? "" : "|ambiguous"}
    </div>
  );
}

/**
 * The identifiers the backend issues end with the tail of the operation id, so
 * they carry lowercase characters (`TQR-zwecewem-001`). The manual entry used
 * to uppercase the operator's text and the match was case-sensitive: a valid
 * code was reported as "not in this reception", and the backend would have
 * rejected the uppercased copy too.
 */
const productionQr = "TQR-zwecewem-001";

const productionReception = {
  ...currentReception,
  ocFolio: "REC-2026-0773",
  plannedPallets: [
    {
      palletNumber: 1,
      lineIndex: 0,
      productId: "product-1",
      productName: "Producto",
      quantity: 6,
      unit: "cajas",
      qrIdentifier: productionQr,
      status: "PLANNED" as const,
    },
  ],
};

function renderCaptura(onAumentarInventario = vi.fn(), reception = currentReception) {
  const result = renderWithAppProviders(
    <>
      <ActiveWarehouseProbe />
      <CapturaTarima
        onBack={vi.fn()}
        onFinish={vi.fn()}
        onAumentarInventario={onAumentarInventario}
        catalogos={{ productos: [] }}
        currentReception={reception}
      />
    </>,
    { canQuery: true },
  );
  return { ...result, onAumentarInventario };
}

/** Waits until the catalog is loaded and the active set contains the
 *  warehouse the buggy code used to pick by accident. */
async function waitForActiveWarehouse() {
  await waitFor(() => {
    const probe = screen.getByTestId("active-warehouse").textContent ?? "";
    expect(probe).toContain(ACTIVE_WAREHOUSE);
    // Several active warehouses: the working context is ambiguous.
    expect(probe).toContain("|ambiguous");
  });
}

async function scanReceptionQr() {
  fireEvent.change(screen.getByLabelText("Ingresar ID de tarima manualmente"), {
    target: { value: receptionQr },
  });
  fireEvent.click(screen.getByRole("button", { name: "Validar ID" }));
}

describe("CapturaTarima warehouse ownership", () => {
  beforeEach(() => {
    localStorage.clear();
    harness.warehousesGetAll.mockReset();
    harness.warehousesGetAll.mockResolvedValue({ data: catalogWarehouses });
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
    harness.refreshInventarioAlmacen.mockReset();
    harness.refreshInventarioAlmacen.mockResolvedValue(undefined);
  });

  it("validates the QR against the reception's warehouse", async () => {
    renderCaptura();
    await waitForActiveWarehouse();

    await scanReceptionQr();

    await waitFor(() =>
      expect(harness.validatePalletScan).toHaveBeenCalledWith(
        "reception-wh-1",
        receptionQr,
        RECEPTION_WAREHOUSE,
      ),
    );
    // Neither the globally active warehouse nor the hardcoded NORTH fallback.
    expect(harness.validatePalletScan).not.toHaveBeenCalledWith(
      "reception-wh-1",
      receptionQr,
      ACTIVE_WAREHOUSE,
    );
    expect(harness.validatePalletScan).not.toHaveBeenCalledWith(
      "reception-wh-1",
      receptionQr,
      NORTH_FALLBACK,
    );
  });

  it("names the warehouse mismatch instead of claiming the QR was used", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => undefined);
    // The setup file replaces `console.error` in a `beforeAll`, so the spy has
    // to be installed per test, after that hook has run.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const denial = Object.assign(new Error("Reception warehouse mismatch"), {
      code: "functions/permission-denied",
    });
    harness.validatePalletScan.mockRejectedValueOnce(denial);

    renderCaptura();
    await waitForActiveWarehouse();
    await scanReceptionQr();

    await waitFor(() =>
      expect(alert).toHaveBeenCalledWith("Este QR pertenece a una recepción de otro almacén."),
    );
    expect(alert).not.toHaveBeenCalledWith(
      expect.stringContaining("no está disponible para esta recepción"),
    );
    // The original error stays diagnosable in the console.
    expect(consoleError).toHaveBeenCalledWith("Reception QR validation failed:", denial);
    alert.mockRestore();
    consoleError.mockRestore();
  });

  it("matches the production identifier case and sends the canonical one", async () => {
    renderCaptura(vi.fn(), productionReception);
    await waitForActiveWarehouse();

    // The operator types (or the camera decodes) the identifier in another
    // case: the match must succeed and the backend must receive the exact
    // identifier the plan issued.
    fireEvent.change(screen.getByLabelText("Ingresar ID de tarima manualmente"), {
      target: { value: productionQr.toUpperCase() },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validar ID" }));

    await waitFor(() =>
      expect(harness.validatePalletScan).toHaveBeenCalledWith(
        "reception-wh-1",
        productionQr,
        RECEPTION_WAREHOUSE,
      ),
    );
    expect(harness.validatePalletScan).not.toHaveBeenCalledWith(
      "reception-wh-1",
      productionQr.toUpperCase(),
      RECEPTION_WAREHOUSE,
    );
    expect(await screen.findByText("✓ QR Detectado")).toBeInTheDocument();
  });

  it("refreshes the reception's warehouse instead of writing a second movement", async () => {
    const { onAumentarInventario } = renderCaptura();
    await waitForActiveWarehouse();

    await scanReceptionQr();
    expect(await screen.findByText("✓ QR Detectado")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Guardar y siguiente/ }));

    // The backend callable committed the RECEIPT movement, the lot projection
    // and the pallet document in one transaction.
    await waitFor(() => expect(harness.createPalletsForReception).toHaveBeenCalledTimes(1));

    // The ledger is the sum of its movements: a client movement would count
    // the same physical boxes twice.
    expect(onAumentarInventario).not.toHaveBeenCalled();

    // The stale cache is re-read from the ledger of the RECEPTION's warehouse:
    // neither the globally active warehouse nor the hardcoded NORTH fallback.
    await waitFor(() =>
      expect(harness.refreshInventarioAlmacen).toHaveBeenCalledWith(RECEPTION_WAREHOUSE),
    );
    expect(harness.refreshInventarioAlmacen).not.toHaveBeenCalledWith(
      ACTIVE_WAREHOUSE,
      expect.anything(),
    );
    expect(harness.refreshInventarioAlmacen).not.toHaveBeenCalledWith(
      NORTH_FALLBACK,
      expect.anything(),
    );
  });

  it("registers the actual box count when a pallet differs from its planned split", async () => {
    const twoPalletReception = {
      ...currentReception,
      tarimas: 2,
      plannedPallets: [
        {
          ...currentReception.plannedPallets[0],
          quantity: 5,
        },
        {
          ...currentReception.plannedPallets[0],
          palletNumber: 2,
          quantity: 5,
          qrIdentifier: `${receptionQr.slice(0, -3)}002`,
        },
      ],
    };
    renderCaptura(vi.fn(), twoPalletReception);
    await waitForActiveWarehouse();
    await scanReceptionQr();
    expect(await screen.findByText("✓ QR Detectado")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Cajas recibidas *"), {
      target: { value: "7" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Guardar y siguiente/ }));

    await waitFor(() => expect(harness.createPalletsForReception).toHaveBeenCalledTimes(1));
    expect(harness.createPalletsForReception.mock.calls[0][1][0]).toMatchObject({
      qrIdentifier: receptionQr,
      quantity: 7,
      unit: "cajas",
    });
  });

  it("restores the actual box count when resuming an activated pallet", async () => {
    const resumedReception = {
      ...currentReception,
      plannedPallets: [
        {
          ...currentReception.plannedPallets[0],
          status: "ACTIVE" as const,
          receivedQuantity: 7,
        },
      ],
    };
    renderCaptura(vi.fn(), resumedReception);
    await waitForActiveWarehouse();

    expect(await screen.findByLabelText("Cajas recibidas *")).toHaveValue(7);
    expect(screen.getByText("Completada")).toBeInTheDocument();
  });
});
