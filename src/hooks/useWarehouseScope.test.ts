import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Almacen } from "@/types";

const authState = vi.hoisted(() => ({
  current: {
    canQuery: true,
    warehouseIds: [] as string[],
    hasAnyRole: (_roles: string[]): boolean => false,
  },
}));

const catalogState = vi.hoisted(() => ({
  current: null as null | {
    catalogoAlmacenes: Array<Pick<Almacen, "id" | "nombre" | "activo">>;
    catalogosLoading: boolean;
  },
}));

vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => authState.current,
}));

vi.mock("@/context/CatalogosContext", () => ({
  useOptionalCatalogosContext: () => catalogState.current,
}));

import { useWarehouseScope } from "./useWarehouseScope";

function catalog(warehouses: Array<Pick<Almacen, "id" | "nombre" | "activo">>) {
  catalogState.current = { catalogoAlmacenes: warehouses, catalogosLoading: false };
}

const WH1 = "wh_tehuacan_1";
const WH2 = "wh_tehuacan_2";
const WH3 = "piloto-1";
const WH4 = "wh_alta_servicios";
const CANONICAL_IDS = [WH1, WH2, WH3, WH4];

describe("useWarehouseScope", () => {
  it("expands a global role to every active catalog warehouse", () => {
    authState.current = {
      canQuery: true,
      warehouseIds: [],
      hasAnyRole: (roles) => roles.includes("ADMIN"),
    };
    catalog([
      { id: WH1, nombre: "Tehuacan-1", activo: true },
      { id: WH2, nombre: "Tehuacan-2", activo: true },
      { id: WH3, nombre: "Piloto-1", activo: false },
    ]);

    const { result } = renderHook(() => useWarehouseScope());

    expect(result.current.isGlobalRole).toBe(true);
    expect(result.current.accessibleWarehouseIds).toEqual([WH1, WH2]);
    expect(result.current.catalogWarehouseIds).toEqual([WH1, WH2]);
    expect(result.current.warehouseScopeKey).toBe(`${WH1},${WH2}`);
    expect(result.current.primaryWarehouseId).toBe(WH1);
    expect(result.current.isCatalogReady).toBe(true);
  });

  it("shows the canonical set to a global role while the catalog is not loaded", () => {
    authState.current = {
      canQuery: true,
      warehouseIds: [],
      hasAnyRole: (roles) => roles.includes("SUPER_ADMIN"),
    };
    catalog([]);

    const { result } = renderHook(() => useWarehouseScope());

    expect(result.current.isGlobalRole).toBe(true);
    expect(result.current.isCatalogReady).toBe(false);
    expect(result.current.accessibleWarehouseIds).toEqual(CANONICAL_IDS);
    expect(result.current.warehouseScopeKey).toBe(CANONICAL_IDS.join(","));
  });

  it("scopes a non-global member to the assigned warehouses only", () => {
    authState.current = {
      canQuery: true,
      warehouseIds: [WH1, WH2],
      hasAnyRole: () => false,
    };
    catalog([
      { id: WH1, nombre: "Tehuacan-1", activo: true },
      { id: WH2, nombre: "Tehuacan-2", activo: true },
      { id: WH3, nombre: "Piloto-1", activo: true },
    ]);

    const { result } = renderHook(() => useWarehouseScope());

    expect(result.current.isGlobalRole).toBe(false);
    expect(result.current.accessibleWarehouseIds).toEqual([WH1, WH2]);
    expect(result.current.warehouseScopeKey).toBe(`${WH1},${WH2}`);
    expect(result.current.primaryWarehouseId).toBe(WH1);
  });

  it("resolves a legacy alias to the canonical warehouse id", () => {
    authState.current = {
      canQuery: true,
      warehouseIds: ["warehouse-1", "almacen-002"],
      hasAnyRole: () => false,
    };
    catalog([
      { id: WH1, nombre: "Tehuacan-1", activo: true },
      { id: WH2, nombre: "Tehuacan-2", activo: true },
    ]);

    const { result } = renderHook(() => useWarehouseScope());

    expect(result.current.accessibleWarehouseIds).toEqual([WH1, WH2]);
    expect(result.current.warehouseScopeKey).toBe(`${WH1},${WH2}`);
  });

  it("excludes an assigned warehouse that is inactive in the catalog", () => {
    authState.current = {
      canQuery: true,
      warehouseIds: [WH1, WH2],
      hasAnyRole: () => false,
    };
    catalog([
      { id: WH1, nombre: "Tehuacan-1", activo: false },
      { id: WH2, nombre: "Tehuacan-2", activo: true },
    ]);

    const { result } = renderHook(() => useWarehouseScope());

    expect(result.current.accessibleWarehouseIds).toEqual([WH2]);
    expect(result.current.catalogWarehouseIds).toEqual([WH2]);
    expect(result.current.primaryWarehouseId).toBe(WH2);
  });

  it("keeps an assigned warehouse the catalog does not know", () => {
    authState.current = {
      canQuery: true,
      warehouseIds: [WH1, "ALM-777"],
      hasAnyRole: () => false,
    };
    catalog([{ id: WH1, nombre: "Tehuacan-1", activo: true }]);

    const { result } = renderHook(() => useWarehouseScope());

    // The Firestore rules are the authority: an unknown assignment must not
    // be denied by the frontend.
    expect(result.current.accessibleWarehouseIds).toEqual([WH1, "ALM-777"]);
    expect(result.current.warehouseScopeKey).toBe(`${WH1},ALM-777`);
  });

  it("keeps a user-created warehouse that the catalog publishes", () => {
    authState.current = {
      canQuery: true,
      warehouseIds: ["ALM-003"],
      hasAnyRole: () => false,
    };
    catalog([{ id: "ALM-003", nombre: "Almacén nuevo", activo: true }]);

    const { result } = renderHook(() => useWarehouseScope());

    expect(result.current.accessibleWarehouseIds).toEqual(["ALM-003"]);
  });

  it("resolves a reserved legacy code to its canonical warehouse", () => {
    authState.current = {
      canQuery: true,
      // ALM-001 is a legacy alias of the first Tehuacan warehouse: it can
      // never identify a warehouse document, so it resolves to the canonical
      // id even when the catalog does not publish it.
      warehouseIds: ["ALM-001"],
      hasAnyRole: () => false,
    };
    catalog([{ id: WH1, nombre: "Tehuacan-1", activo: true }]);

    const { result } = renderHook(() => useWarehouseScope());

    expect(result.current.accessibleWarehouseIds).toEqual([WH1]);
  });

  it("keeps an empty scope empty without falling back to a default warehouse", () => {
    authState.current = {
      canQuery: true,
      warehouseIds: [],
      hasAnyRole: () => false,
    };
    catalog([
      { id: WH1, nombre: "Tehuacan-1", activo: true },
      { id: WH2, nombre: "Tehuacan-2", activo: true },
    ]);

    const { result } = renderHook(() => useWarehouseScope());

    expect(result.current.accessibleWarehouseIds).toEqual([]);
    expect(result.current.warehouseScopeKey).toBe("");
    expect(result.current.primaryWarehouseId).toBeNull();
  });

  it("does not throw when the catalog context is not mounted", () => {
    authState.current = {
      canQuery: true,
      warehouseIds: [WH1],
      hasAnyRole: () => false,
    };
    catalogState.current = null;

    const { result } = renderHook(() => useWarehouseScope());

    expect(result.current.isCatalogReady).toBe(false);
    expect(result.current.catalogWarehouseIds).toEqual([]);
    expect(result.current.accessibleWarehouseIds).toEqual([WH1]);
    expect(result.current.warehouseScopeKey).toBe(WH1);
    expect(result.current.primaryWarehouseId).toBe(WH1);
  });
});
