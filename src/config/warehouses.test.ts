import { describe, expect, it } from "vitest";
import {
  getWarehouseName,
  isOpaqueWarehouseId,
  isUserCreatedWarehouseId,
  LEGACY_RESERVED_WAREHOUSE_CODES,
  nextUserCreatedWarehouseId,
  normalizeWarehouseId,
  WAREHOUSE_IDS,
  warehouseIdsInUse,
} from "./warehouses";

describe("warehouse identity", () => {
  it.each([
    ["ALM-001", WAREHOUSE_IDS.NORTH],
    ["almacen-001", WAREHOUSE_IDS.NORTH],
    ["alm_norte", WAREHOUSE_IDS.NORTH],
    ["warehouse-1", WAREHOUSE_IDS.NORTH],
    ["ALM-002", WAREHOUSE_IDS.SOUTH],
    ["almacen-002", WAREHOUSE_IDS.SOUTH],
    ["warehouse-2", WAREHOUSE_IDS.SOUTH],
  ])("normalizes %s to %s", (legacyId, canonicalId) => {
    expect(normalizeWarehouseId(legacyId)).toBe(canonicalId);
  });

  it("keeps canonical ids unchanged", () => {
    expect(normalizeWarehouseId(WAREHOUSE_IDS.NORTH)).toBe(WAREHOUSE_IDS.NORTH);
    expect(normalizeWarehouseId(WAREHOUSE_IDS.SOUTH)).toBe(WAREHOUSE_IDS.SOUTH);
    expect(normalizeWarehouseId(WAREHOUSE_IDS.PILOTO)).toBe(WAREHOUSE_IDS.PILOTO);
    expect(normalizeWarehouseId(WAREHOUSE_IDS.ALTA_SERVICIOS)).toBe(WAREHOUSE_IDS.ALTA_SERVICIOS);
  });

  it("keeps a user-created code as its own identity", () => {
    expect(normalizeWarehouseId("ALM-003")).toBe("ALM-003");
    expect(normalizeWarehouseId("ALM-004")).toBe("ALM-004");
  });

  it("normalizes the application namespace to upper case", () => {
    // The namespace the application mints is always upper case: a lower case
    // code is the same warehouse, not a different one.
    expect(normalizeWarehouseId("alm-003")).toBe("ALM-003");
  });

  it("keeps a console-created warehouse key as its own identity", () => {
    expect(normalizeWarehouseId("wh_alta_servicios")).toBe("wh_alta_servicios");
    expect(normalizeWarehouseId("wh_consola_9")).toBe("wh_consola_9");
    // The console namespace is case-sensitive: the key is returned verbatim.
    expect(normalizeWarehouseId("WH_ALTA_SERVICIOS")).toBe("WH_ALTA_SERVICIOS");
  });

  it("never resolves a reserved code as an opaque identity", () => {
    for (const reserved of LEGACY_RESERVED_WAREHOUSE_CODES) {
      expect(isUserCreatedWarehouseId(reserved)).toBe(false);
      expect(isOpaqueWarehouseId(reserved)).toBe(false);
    }
    // The reserved codes keep their historical meaning inside memberships,
    // in any case, and never resolve as a namespace code.
    expect(normalizeWarehouseId("ALM-001")).toBe(WAREHOUSE_IDS.NORTH);
    expect(normalizeWarehouseId("ALM-002")).toBe(WAREHOUSE_IDS.SOUTH);
    expect(normalizeWarehouseId("alm-001")).toBe(WAREHOUSE_IDS.NORTH);
    expect(normalizeWarehouseId("alm-002")).toBe(WAREHOUSE_IDS.SOUTH);
  });

  it("does not treat an unknown ID as a valid warehouse", () => {
    expect(normalizeWarehouseId("warehouse-unknown")).toBeNull();
    expect(normalizeWarehouseId("not-a-warehouse")).toBeNull();
    expect(normalizeWarehouseId("ALM-03")).toBeNull();
    expect(normalizeWarehouseId("")).toBeNull();
    expect(getWarehouseName("warehouse-unknown")).toBeNull();
  });

  it("keeps display names separate from stable IDs", () => {
    expect(getWarehouseName(WAREHOUSE_IDS.NORTH)).toBe("Tehuacan-1");
    expect(getWarehouseName("ALM-001")).toBe("Tehuacan-1");
    expect(getWarehouseName(WAREHOUSE_IDS.ALTA_SERVICIOS)).toBe("Alta Servicios");
    // A user-created warehouse has no canonical display name.
    expect(getWarehouseName("ALM-003")).toBeNull();
  });
});

describe("user-created warehouse codes", () => {
  it("accepts the application namespace outside the reserved codes", () => {
    expect(isUserCreatedWarehouseId("ALM-003")).toBe(true);
    expect(isUserCreatedWarehouseId("ALM-999")).toBe(true);
  });

  it("rejects the reserved codes and non-matching values", () => {
    expect(isUserCreatedWarehouseId("ALM-001")).toBe(false);
    expect(isUserCreatedWarehouseId("ALM-002")).toBe(false);
    expect(isUserCreatedWarehouseId("ALM-1")).toBe(false);
    expect(isUserCreatedWarehouseId("ALM-0001")).toBe(false);
    expect(isUserCreatedWarehouseId("alm-003")).toBe(false);
    expect(isUserCreatedWarehouseId("wh_tehuacan_1")).toBe(false);
    expect(isUserCreatedWarehouseId(null)).toBe(false);
    expect(isUserCreatedWarehouseId(undefined)).toBe(false);
  });
});

describe("nextUserCreatedWarehouseId", () => {
  it("starts at ALM-003", () => {
    expect(nextUserCreatedWarehouseId([])).toBe("ALM-003");
  });

  it("skips the codes already in use", () => {
    expect(nextUserCreatedWarehouseId(["ALM-003"])).toBe("ALM-004");
    expect(nextUserCreatedWarehouseId(["ALM-003", "ALM-004"])).toBe("ALM-005");
    expect(nextUserCreatedWarehouseId(["wh_tehuacan_1", "wh_tehuacan_2", "ALM-003"])).toBe(
      "ALM-004",
    );
  });

  it("never returns a reserved code", () => {
    for (const reserved of LEGACY_RESERVED_WAREHOUSE_CODES) {
      const minted = nextUserCreatedWarehouseId([]);
      expect(minted).not.toBe(reserved);
      expect(nextUserCreatedWarehouseId([reserved])).toBe(minted);
    }
  });
});

describe("warehouseIdsInUse", () => {
  it("returns the catalog ids when there are no memberships", () => {
    expect(warehouseIdsInUse(["wh_tehuacan_1", "ALM-003"], [])).toEqual([
      "wh_tehuacan_1",
      "ALM-003",
    ]);
  });

  it("adds every warehouse id referenced by a membership", () => {
    // A membership grants access on its own: an id that lives only in a
    // membership is already a permission and must never be minted again.
    expect(
      warehouseIdsInUse(
        ["wh_tehuacan_1"],
        [{ warehouseIds: ["wh_tehuacan_2", "ALM-003"] }, { warehouseIds: ["ALM-003"] }],
      ),
    ).toEqual(["wh_tehuacan_1", "wh_tehuacan_2", "ALM-003"]);
  });

  it("collects the legacy single warehouse id as well", () => {
    expect(
      warehouseIdsInUse(
        [],
        [{ warehouseId: "ALM-004" }, { warehouseId: null }, { warehouseId: "" }],
      ),
    ).toEqual(["ALM-004"]);
  });

  it("collects both fields of a membership that carries both", () => {
    // The rules grant a canonical warehouse from the legacy field and any id
    // from the list: the guard must not depend on which one holds the grant.
    expect(
      warehouseIdsInUse([], [{ warehouseId: "wh_tehuacan_1", warehouseIds: ["ALM-003"] }]),
    ).toEqual(["ALM-003", "wh_tehuacan_1"]);
  });

  it("keeps unknown ids: the frontend must not deny what the rules grant", () => {
    expect(
      warehouseIdsInUse([], [{ warehouseIds: ["warehouse-unknown", "wh_console_9"] }]),
    ).toEqual(["warehouse-unknown", "wh_console_9"]);
  });

  it("does not throw on empty input", () => {
    expect(warehouseIdsInUse([], [])).toEqual([]);
    expect(warehouseIdsInUse([], [{}])).toEqual([]);
  });
});
