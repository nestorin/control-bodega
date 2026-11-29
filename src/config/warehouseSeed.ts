import { WAREHOUSE_IDS } from "./warehouses";

export const ORGANIZATION_ID = "org_exepa_001";

/**
 * Warehouses provisioned by this seed, written under `warehouses/${id}`.
 *
 * The pilot warehouse is deliberately absent: production keeps it under the
 * `wh_piloto_1` document key with the internal id `piloto-1`, so seeding it
 * here would create a second document for the same warehouse. The names match
 * the live documents, so a seed run never fights the production data.
 */
export const CANONICAL_WAREHOUSE_SEED = [
  { id: WAREHOUSE_IDS.NORTH, code: "WH-TEHUACAN-1", name: "Tehuacan-1" },
  { id: WAREHOUSE_IDS.SOUTH, code: "WH-TEHUACAN-2", name: "Tehuacan-2" },
  { id: WAREHOUSE_IDS.ALTA_SERVICIOS, code: "WH-ALTA-SERVICIOS", name: "Alta-Servicios" },
] as const;

export type WarehouseSeed = (typeof CANONICAL_WAREHOUSE_SEED)[number];

export function validateExistingWarehouse(
  existing: Record<string, unknown>,
  expected: WarehouseSeed,
): string[] {
  const errors: string[] = [];
  for (const [field, value] of Object.entries(expected)) {
    if (existing[field] !== value) {
      errors.push(`${field} expected ${String(value)}, found ${String(existing[field])}`);
    }
  }
  if (existing.organizationId !== ORGANIZATION_ID) {
    errors.push(
      `organizationId expected ${ORGANIZATION_ID}, found ${String(existing.organizationId)}`,
    );
  }
  return errors;
}
