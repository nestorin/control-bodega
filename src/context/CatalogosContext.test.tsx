/**
 * Working warehouse resolution.
 *
 * The working warehouse is the ONLY active warehouse. Production publishes
 * every warehouse with `active: true`, so `find((a) => a.activo)` used to
 * resolve the working warehouse by alphabetical accident (`wh_alta_servicios`,
 * the first by `code asc`). The catalog now refuses to pick one when the
 * active set is ambiguous and exposes the whole active set instead.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { CatalogosProvider, useCatalogosContext } from "./CatalogosContext";

const harness = vi.hoisted(() => ({
  warehousesGetAll: vi.fn(),
}));

vi.mock("@/lib/firebase", () => ({ db: {}, storage: null }));
vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: (flag: string) => flag === "USE_FIRESTORE_CATALOGOS",
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    products: { getAll: vi.fn(async () => ({ data: [] })) },
    suppliers: { getAll: vi.fn(async () => ({ data: [] })) },
    conversions: { getAll: vi.fn(async () => ({ data: [] })) },
    warehouses: { getAll: harness.warehousesGetAll },
  }),
}));

function WarehouseProbe() {
  const { getAlmacenActivo, getActiveWarehouses } = useCatalogosContext();
  const active = getAlmacenActivo();
  return (
    <div>
      <div data-testid="working-warehouse">{active?.id ?? "none"}</div>
      <div data-testid="active-warehouses">
        {getActiveWarehouses()
          .map((warehouse) => warehouse.id)
          .join(",")}
      </div>
    </div>
  );
}

function renderProbe() {
  return render(
    <CatalogosProvider canQuery={true}>
      <WarehouseProbe />
    </CatalogosProvider>,
  );
}

describe("CatalogosContext working warehouse", () => {
  beforeEach(() => {
    harness.warehousesGetAll.mockReset();
  });

  it("resolves the working warehouse when exactly ONE warehouse is active", async () => {
    harness.warehousesGetAll.mockResolvedValue({
      data: [
        {
          id: "wh_alta_servicios",
          name: "Alta Servicios",
          code: "WH-ALTA-SERVICIOS",
          active: false,
        },
        { id: "wh_tehuacan_2", name: "Tehuacan-2", code: "WH-TEHUACAN-2", active: true },
      ],
    });

    renderProbe();

    await waitFor(() =>
      expect(screen.getByTestId("active-warehouses")).toHaveTextContent("wh_tehuacan_2"),
    );
    expect(screen.getByTestId("working-warehouse")).toHaveTextContent("wh_tehuacan_2");
  });

  it("resolves NO working warehouse when several warehouses are active", async () => {
    // Production state: every warehouse is published as active.
    harness.warehousesGetAll.mockResolvedValue({
      data: [
        {
          id: "wh_alta_servicios",
          name: "Alta Servicios",
          code: "WH-ALTA-SERVICIOS",
          active: true,
        },
        { id: "wh_tehuacan_1", name: "Tehuacan-1", code: "WH-TEHUACAN-1", active: true },
        { id: "wh_tehuacan_2", name: "Tehuacan-2", code: "WH-TEHUACAN-2", active: true },
      ],
    });

    renderProbe();

    await waitFor(() =>
      expect(screen.getByTestId("active-warehouses")).toHaveTextContent("wh_alta_servicios"),
    );
    // The ambiguity is exposed instead of resolved by accident.
    expect(screen.getByTestId("working-warehouse")).toHaveTextContent("none");
    expect(screen.getByTestId("active-warehouses")).toHaveTextContent(
      "wh_alta_servicios,wh_tehuacan_1,wh_tehuacan_2",
    );
  });

  it("resolves NO working warehouse when no warehouse is active", async () => {
    harness.warehousesGetAll.mockResolvedValue({
      data: [{ id: "wh_tehuacan_1", name: "Tehuacan-1", code: "WH-TEHUACAN-1", active: false }],
    });

    renderProbe();

    await waitFor(() => expect(screen.getByTestId("active-warehouses")).toHaveTextContent(""));
    expect(screen.getByTestId("working-warehouse")).toHaveTextContent("none");
  });
});
