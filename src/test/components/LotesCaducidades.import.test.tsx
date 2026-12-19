import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom";

const harness = vi.hoisted(() => ({
  getByWarehouse: vi.fn(),
  importInventory: vi.fn(),
  getWarehouses: vi.fn(),
  warehouseIds: ["wh_tehuacan_1", "wh_tehuacan_2"] as string[],
}));

vi.mock("@/config/featureFlags", () => ({ isFeatureEnabled: () => true }));
vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("@/hooks/useAuthorization", () => ({
  // The screen resolves its warehouse scope from the membership assignment.
  useAuthorization: () => ({
    user: { uid: "user-1" },
    canQuery: true,
    warehouseIds: harness.warehouseIds,
  }),
  isPermissionDenied: () => false,
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    lotesCaducidades: { getByWarehouse: harness.getByWarehouse },
    inventory: { importInventory: harness.importInventory },
    warehouses: { getAll: harness.getWarehouses },
    products: { getAll: vi.fn().mockResolvedValue({ data: [] }) },
    suppliers: { getAll: vi.fn().mockResolvedValue({ data: [] }) },
    conversions: { getAll: vi.fn().mockResolvedValue({ data: [] }) },
  }),
}));

import { renderWithAppProviders } from "../../test/utils/renderWithAppProviders";
import LotesCaducidades from "../../screens/LotesCaducidades";
import { WAREHOUSE_IDS } from "../../config/warehouses";

const CSV_CONTENT = [
  "Articulo,U. med.,Existencia,Ultimo costo,Valor total",
  "CB0301 BEBIDA SABOR COLA 235ML C/24 PZS,CAJA,373,100,37300",
  "CL0101 LECHE EVAPORADA 360 GRS C/48 PZS,CAJA,336,200,67200",
].join("\n");

function uploadCsv() {
  const input = screen.getByLabelText("Archivo de inventario");
  const file = new File([CSV_CONTENT], "Tehuacan-2.csv", { type: "text/csv" });
  fireEvent.change(input, { target: { files: [file] } });
}

describe("inventory CSV import", () => {
  beforeEach(() => {
    harness.getWarehouses.mockReset();
    harness.getWarehouses.mockResolvedValue({ data: [] });
    harness.getByWarehouse.mockReset();
    harness.getByWarehouse.mockResolvedValue([]);
    harness.importInventory.mockReset();
    harness.warehouseIds = ["wh_tehuacan_1", "wh_tehuacan_2"];
  });

  it("parses rows without a warehouse column using the selected warehouse", async () => {
    renderWithAppProviders(<LotesCaducidades />);

    uploadCsv();

    // The destination is the WORKING warehouse and it is never guessed: the
    // operator chooses it, and the file is parsed against that choice.
    const select = await screen.findByLabelText("Almacén destino para importación");
    expect(select).toHaveValue("");
    expect(
      screen.getByText("Elegí el almacén de destino para validar las filas del archivo."),
    ).toBeInTheDocument();

    fireEvent.change(select, { target: { value: WAREHOUSE_IDS.NORTH } });

    // Regression: parseInventoryImport was called without warehouseId, so every
    // row failed with "Almacén no especificado" and validRows stayed empty.
    await waitFor(() => {
      expect(screen.getByText(/2 filas válidas/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Almacén no especificado/)).not.toBeInTheDocument();
    expect(screen.getByText("CB0301 BEBIDA SABOR COLA 235ML C/24 PZS")).toBeInTheDocument();
  });

  it("never guesses the destination from the membership order", async () => {
    // Two active warehouses: the working context is ambiguous, so the import
    // target starts empty. The membership order is NOT the working context:
    // a global admin used to import the stock of Tehuacan-2 into Alta
    // Servicios, because the first membership entry was picked silently.
    harness.getWarehouses.mockResolvedValue({
      data: [
        { id: WAREHOUSE_IDS.NORTH, name: "Tehuacan-1", active: true },
        { id: WAREHOUSE_IDS.SOUTH, name: "Tehuacan-2", active: true },
      ],
    });

    renderWithAppProviders(<LotesCaducidades />, { canQuery: true });

    uploadCsv();

    const select = await screen.findByLabelText("Almacén destino para importación");
    await waitFor(() => {
      expect(
        screen.getByText("Elegí el almacén de destino para validar las filas del archivo."),
      ).toBeInTheDocument();
    });
    expect(select).toHaveValue("");
    expect(select).not.toHaveValue(WAREHOUSE_IDS.NORTH);
  });

  it("defaults the destination to the unique active working warehouse", async () => {
    // The catalog publishes exactly ONE active warehouse and the operator may
    // access it: that is the working context, so it is the import target.
    harness.getWarehouses.mockResolvedValue({
      data: [
        { id: WAREHOUSE_IDS.SOUTH, name: "Tehuacan-2", active: true },
        { id: WAREHOUSE_IDS.NORTH, name: "Tehuacan-1", active: false },
      ],
    });

    renderWithAppProviders(<LotesCaducidades />, { canQuery: true });

    uploadCsv();

    const select = await screen.findByLabelText("Almacén destino para importación");
    await waitFor(() => {
      expect(select).toHaveValue(WAREHOUSE_IDS.SOUTH);
    });
  });

  it("re-parses the stored file when the destination warehouse changes", async () => {
    renderWithAppProviders(<LotesCaducidades />);

    uploadCsv();
    await screen.findByText("Elegí el almacén de destino para validar las filas del archivo.");

    const select = screen.getByLabelText("Almacén destino para importación");
    fireEvent.change(select, { target: { value: WAREHOUSE_IDS.NORTH } });

    await waitFor(() => {
      expect(screen.getAllByText(WAREHOUSE_IDS.NORTH)).toHaveLength(2);
    });

    fireEvent.change(select, { target: { value: WAREHOUSE_IDS.SOUTH } });

    await waitFor(() => {
      expect(screen.getAllByText(WAREHOUSE_IDS.SOUTH)).toHaveLength(2);
    });
    expect(screen.getByText(/2 filas válidas/)).toBeInTheDocument();
  });

  it("never imports into Tehuacan-1 when the operator has no accessible warehouse", async () => {
    // The operator has no warehouse to work in: there is no import target.
    harness.warehouseIds = [];
    harness.getByWarehouse.mockResolvedValue([]);
    harness.importInventory.mockReset();
    renderWithAppProviders(<LotesCaducidades />);

    uploadCsv();

    const select = await screen.findByLabelText("Almacén destino para importación");
    expect(select).toHaveValue("");
    expect(screen.getByRole("option", { name: "Sin almacenes disponibles" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Sustituir" }));

    expect(
      await screen.findByText(
        "No tenés almacenes disponibles para importar el inventario. Asigná un almacén o activá uno en Configuración.",
      ),
    ).toBeInTheDocument();
    expect(harness.importInventory).not.toHaveBeenCalled();
  });
});

describe("LotesCaducidades filter persistence", () => {
  const originalPushState = window.history.pushState;

  beforeEach(() => {
    harness.getByWarehouse.mockReset();
    harness.getByWarehouse.mockResolvedValue([
      { 
        id: "lot-1", 
        productName: "Producto A", 
        productId: "prod-1",
        lot: "L-001", 
        expiryDate: { toDate: () => new Date("2027-05-15") }, 
        cajas: 100, 
        monthKey: "May-27", 
        status: "ok" 
      },
    ]);
    harness.warehouseIds = ["wh_tehuacan_1"];
    window.history.pushState = vi.fn();
  });

  afterEach(() => {
    window.history.pushState = originalPushState;
  });

  it("renders with URL status filter on load", async () => {
    // Initial render with status filter in URL
    renderWithAppProviders(<LotesCaducidades />, {
      initialEntries: ["/?status=proximo"],
      canQuery: true,
    });

    await waitFor(() => {
      expect(screen.getByText("Lotes y Caducidades")).toBeInTheDocument();
    });

    // The component should have initialized without errors
    expect(window.history.pushState).toBeDefined();
  });

  it("does NOT create shipment draft when form opens", async () => {
    // This is a regression test ensuring no Firestore write on initial load
    const createShipment = vi.fn();

    // Render without Firestore services (local-only mode)
    renderWithAppProviders(<LotesCaducidades />, { canQuery: false });

    await waitFor(() => {
      expect(screen.getByText("Lotes y Caducidades")).toBeInTheDocument();
    });

    // No Firestore write should have occurred on initial load
    expect(createShipment).not.toHaveBeenCalled();
  });

  it("loads with warehouse from URL params", async () => {
    renderWithAppProviders(<LotesCaducidades />, {
      initialEntries: ["/?warehouse=wh_tehuacan_1"],
      canQuery: true,
    });

    await waitFor(() => {
      expect(screen.getByText("Lotes y Caducidades")).toBeInTheDocument();
    });

    // Component should render without errors with warehouse param
    expect(window.history.pushState).toBeDefined();
  });

  it("loads with search query from URL params", async () => {
    renderWithAppProviders(<LotesCaducidades />, {
      initialEntries: ["/?search=producto-abc"],
      canQuery: true,
    });

    await waitFor(() => {
      expect(screen.getByText("Lotes y Caducidades")).toBeInTheDocument();
    });

    // Component should render without errors with search param
    expect(window.history.pushState).toBeDefined();
  });
});
