import { describe, expect, it, vi } from "vitest";
import { WAREHOUSE_IDS } from "./warehouses";

vi.unmock("@/config/featureFlags");

import { isLabelingUiEnabledForWarehouse } from "./featureFlags";

describe("Etiquetado feature gate", () => {
  it("enables the UI for all warehouses when the flag is enabled", () => {
    // The pilot exclusivity has been removed: the feature is now available
    // to all warehouses where the user has membership access.
    expect(isLabelingUiEnabledForWarehouse(WAREHOUSE_IDS.PILOTO, true)).toBe(true);
    expect(isLabelingUiEnabledForWarehouse(WAREHOUSE_IDS.NORTH, true)).toBe(true);
    expect(isLabelingUiEnabledForWarehouse(WAREHOUSE_IDS.SOUTH, true)).toBe(true);
  });

  it("keeps the UI hidden for all warehouses when the feature flag is disabled", () => {
    expect(isLabelingUiEnabledForWarehouse(WAREHOUSE_IDS.PILOTO, false)).toBe(false);
    expect(isLabelingUiEnabledForWarehouse(WAREHOUSE_IDS.NORTH, false)).toBe(false);
    expect(isLabelingUiEnabledForWarehouse(WAREHOUSE_IDS.SOUTH, false)).toBe(false);
  });
});
