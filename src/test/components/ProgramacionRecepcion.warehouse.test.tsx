/**
 * The active new-reception flow must ask the operator where they are working.
 *
 * The three layers of the product model must never be mixed:
 * - PERMISSION (`membership.warehouseIds`) decides what is OFFERED.
 * - WORKING CONTEXT is the warehouse the operator is working in right now.
 * - DOCUMENT OWNERSHIP (`reception.warehouseId`) is where the write lands.
 *
 * Before the fix the reception was stamped with `profile?.warehouseId ||
 * WAREHOUSE_IDS.NORTH`: a permission record (and a hardcoded fallback) decided
 * where the stock landed. The flow had no warehouse selector at all.
 */
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  createReception: vi.fn(),
  editReception: vi.fn(),
  warehousesGetAll: vi.fn(),
}));

/** The warehouse the operator SELECTS: it owns the reception. */
const SELECTED_WAREHOUSE = "wh_tehuacan_2";
/** The membership's legacy first-assigned warehouse: a permission, not a target. */
const MEMBERSHIP_WAREHOUSE = "wh_alta_servicios";
/** The hardcoded fallback the buggy code used. */
const NORTH_FALLBACK = "wh_tehuacan_1";
/** Active in the catalog but outside the membership: never offered. */
const OUT_OF_SCOPE_WAREHOUSE = "wh_piloto_1";

/** Production publishes every warehouse as active. */
const catalogWarehouses = [
  { id: MEMBERSHIP_WAREHOUSE, name: "Alta Servicios", code: "WH-ALTA-SERVICIOS", active: true },
  { id: OUT_OF_SCOPE_WAREHOUSE, name: "Piloto-1", code: "WH-PILOTO-1", active: true },
  { id: NORTH_FALLBACK, name: "Tehuacan-1", code: "WH-TEHUACAN-1", active: true },
  { id: SELECTED_WAREHOUSE, name: "Tehuacan-2", code: "WH-TEHUACAN-2", active: true },
];

vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: (flag: string) =>
    flag === "USE_FIRESTORE_RECEPCIONES" || flag === "USE_FIRESTORE_CATALOGOS",
}));
vi.mock("@/lib/firebase", () => ({ db: {}, storage: null }));
vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => ({
    user: { uid: "user-uid-1" },
    profile: { userId: "user-uid-1", role: "ALMACENISTA", warehouseId: MEMBERSHIP_WAREHOUSE },
    canQuery: true,
    // PERMISSION: what the operator may access. It never decides the target.
    warehouseIds: [MEMBERSHIP_WAREHOUSE, SELECTED_WAREHOUSE],
  }),
}));
vi.mock("@/hooks/useOcr", () => ({
  useOcr: () => ({
    runOcr: vi.fn(),
    loading: false,
    result: null,
    error: null,
    clear: vi.fn(),
  }),
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    products: { getAll: vi.fn(async () => ({ data: [] })) },
    suppliers: { getAll: vi.fn(async () => ({ data: [] })) },
    conversions: { getAll: vi.fn(async () => ({ data: [] })) },
    warehouses: { getAll: harness.warehousesGetAll },
    receptions: {
      createReception: harness.createReception,
      editReception: harness.editReception,
    },
  }),
}));

import ProgramacionRecepcion from "@/screens/ProgramacionRecepcion";
import { renderWithAppProviders } from "@/test/utils/renderWithAppProviders";

const catalogs = {
  proveedores: [
    {
      id: "sup-1",
      nombre: "Proveedor Norte",
      contacto: "",
      telefono: "",
      email: "",
      tipo: "mercancia" as const,
    },
    {
      id: "log-1",
      nombre: "Logística Remota",
      contacto: "",
      telefono: "",
      email: "",
      tipo: "logistica" as const,
    },
  ],
  productos: [
    {
      id: "prod-1",
      nombre: "Producto Seleccionable",
      sku: "SKU-1",
      unidad: "cajas" as const,
      activo: true,
    },
  ],
};

/** The operator says where they are working. */
function selectWorkingWarehouse(warehouseId: string) {
  fireEvent.change(screen.getByLabelText("Almacén destino"), { target: { value: warehouseId } });
}

/** Walks the flow from the order form to the review step. */
function goToReviewStep() {
  fireEvent.change(screen.getByLabelText("Número de orden de compra o folio de recepción"), {
    target: { value: "OC-WH-TEST" },
  });
  fireEvent.click(screen.getByRole("button", { name: /No tengo Orden de Compra/ }));
  fireEvent.change(screen.getByLabelText("Proveedor de mercancía"), {
    target: { value: "Proveedor Norte" },
  });
  fireEvent.change(screen.getByLabelText("Proveedor logístico"), {
    target: { value: "Logística Remota" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Continuar" }));
}

/** Walks the flow up to the review step with one confirmed product. */
function fillReception() {
  fireEvent.click(screen.getByRole("button", { name: "Agregar primer producto" }));

  const productInput = screen.getAllByPlaceholderText("Escribe para buscar...")[0];
  fireEvent.change(productInput, { target: { value: "Producto Seleccionable" } });
  fireEvent.click(screen.getByRole("button", { name: /Producto Seleccionable/ }));
  fireEvent.click(screen.getAllByRole("button", { name: "Confirmar producto" })[0]);
  fireEvent.change(screen.getAllByRole("spinbutton")[0], { target: { value: "1" } });
  fireEvent.change(screen.getAllByRole("spinbutton")[1], { target: { value: "1" } });
}

describe("ProgramacionRecepcion working warehouse", () => {
  beforeEach(() => {
    harness.warehousesGetAll.mockReset();
    harness.warehousesGetAll.mockResolvedValue({ data: catalogWarehouses });
    harness.createReception.mockReset();
    harness.createReception.mockResolvedValue({
      id: "reception-wh-1",
      folio: "OC-WH-TEST",
      warehouseId: SELECTED_WAREHOUSE,
      plannedPallets: [
        {
          palletNumber: 1,
          lineIndex: 0,
          productId: "prod-1",
          productName: "Producto Seleccionable",
          quantity: 1,
          unit: "cajas",
          qrIdentifier: "TQR-OC-WH-TEST-001",
          status: "PLANNED",
        },
      ],
    });
    harness.editReception.mockReset();
  });

  it("shows the warehouse selector before loading an order and preserves the selection in review", async () => {
    renderWithAppProviders(
      <ProgramacionRecepcion onBack={vi.fn()} onFinish={vi.fn()} catalogos={catalogs} />,
      { canQuery: true },
    );

    await waitFor(() => expect(screen.getByLabelText("Almacén destino")).toBeInTheDocument());
    const options = screen.getAllByRole("option").map((option) => option.getAttribute("value"));

    // Membership INTERSECT active catalog. A warehouse outside the membership
    // is never offered, and the hardcoded fallback is not part of the scope.
    expect(options).toContain(MEMBERSHIP_WAREHOUSE);
    expect(options).toContain(SELECTED_WAREHOUSE);
    expect(options).not.toContain(OUT_OF_SCOPE_WAREHOUSE);
    expect(options).not.toContain(NORTH_FALLBACK);

    selectWorkingWarehouse(SELECTED_WAREHOUSE);
    goToReviewStep();

    await waitFor(() =>
      expect(screen.getByLabelText("Almacén destino")).toHaveValue(SELECTED_WAREHOUSE),
    );
  });

  it("creates the reception in the warehouse the operator selected", async () => {
    renderWithAppProviders(
      <ProgramacionRecepcion onBack={vi.fn()} onFinish={vi.fn()} catalogos={catalogs} />,
      { canQuery: true },
    );

    goToReviewStep();
    await waitFor(() => expect(screen.getByLabelText("Almacén destino")).toBeInTheDocument());
    fillReception();
    selectWorkingWarehouse(SELECTED_WAREHOUSE);
    fireEvent.click(screen.getByRole("button", { name: "Generar Códigos" }));

    await waitFor(() => expect(harness.createReception).toHaveBeenCalledTimes(1));
    const [reception] = harness.createReception.mock.calls[0];
    expect(reception.warehouseId).toBe(SELECTED_WAREHOUSE);
    // Neither the membership's legacy warehouse nor the hardcoded fallback.
    expect(reception.warehouseId).not.toBe(MEMBERSHIP_WAREHOUSE);
    expect(reception.warehouseId).not.toBe(NORTH_FALLBACK);
  });

  it("refuses to save without a working warehouse and writes no document", async () => {
    renderWithAppProviders(
      <ProgramacionRecepcion onBack={vi.fn()} onFinish={vi.fn()} catalogos={catalogs} />,
      { canQuery: true },
    );

    goToReviewStep();
    await waitFor(() => expect(screen.getByLabelText("Almacén destino")).toBeInTheDocument());
    fillReception();
    // Several warehouses are active: there is no unambiguous default, so the
    // operator has to choose.
    expect(screen.getByLabelText("Almacén destino")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Generar Códigos" }));

    expect(
      await screen.findByText(
        /Elegí el almacén donde vas a trabajar antes de guardar la recepción\./,
      ),
    ).toBeInTheDocument();
    expect(harness.createReception).not.toHaveBeenCalled();
  });
});
