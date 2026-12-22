import { describe, expect, it } from "vitest";
import { WAREHOUSE_IDS } from "./warehouses";
import { getVisibleNavItems } from "./navigation";

describe("warehouse-scoped navigation", () => {
  it("shows Etiquetado for all warehouses when the labeling feature is enabled", () => {
    // The pilot exclusivity has been removed: Etiquetado appears in navigation
    // for any warehouse when ENABLE_LABELING_UI is true.
    expect(getVisibleNavItems(WAREHOUSE_IDS.PILOTO, true).map((item) => item.id)).toContain(
      "etiquetado",
    );
    expect(getVisibleNavItems(WAREHOUSE_IDS.NORTH, true).map((item) => item.id)).toContain(
      "etiquetado",
    );
    expect(getVisibleNavItems(WAREHOUSE_IDS.SOUTH, true).map((item) => item.id)).toContain(
      "etiquetado",
    );
  });

  it("hides Etiquetado when the labeling feature flag is disabled for all warehouses", () => {
    // Without the global flag, Etiquetado is hidden everywhere.
    const pilotItems = getVisibleNavItems(WAREHOUSE_IDS.PILOTO, false).map((item) => item.id);
    const northItems = getVisibleNavItems(WAREHOUSE_IDS.NORTH, false).map((item) => item.id);
    const southItems = getVisibleNavItems(WAREHOUSE_IDS.SOUTH, false).map((item) => item.id);

    expect(pilotItems).not.toContain("etiquetado");
    expect(northItems).not.toContain("etiquetado");
    expect(southItems).not.toContain("etiquetado");

    // Other modules remain visible
    expect(pilotItems).toContain("recepciones");
    expect(northItems).toContain("recepciones");
  });
});
