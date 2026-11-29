/**
 * Canonical warehouse identities used by the application.
 *
 * The ID is an immutable Firestore reference; `name` is display-only and may
 * be changed without changing memberships or operational records.
 */
export const WAREHOUSE_IDS = {
  NORTH: "wh_tehuacan_1",
  SOUTH: "wh_tehuacan_2",
  PILOTO: "piloto-1",
  ALTA_SERVICIOS: "wh_alta_servicios",
} as const;

/** Identities the application knows by name. */
export type CanonicalWarehouseId = (typeof WAREHOUSE_IDS)[keyof typeof WAREHOUSE_IDS];

/** Namespace minted by the application for warehouses created from the UI. */
export type UserCreatedWarehouseId = `ALM-${string}`;

/** Keys of warehouses created outside the application (Firestore console). */
export type ConsoleWarehouseId = `wh_${string}`;

/** Every warehouse identity the application accepts. */
export type WarehouseId = CanonicalWarehouseId | UserCreatedWarehouseId | ConsoleWarehouseId;

export interface WarehouseDefinition {
  id: CanonicalWarehouseId;
  name: string;
}

export const WAREHOUSES: readonly WarehouseDefinition[] = [
  { id: WAREHOUSE_IDS.NORTH, name: "Tehuacan-1" },
  { id: WAREHOUSE_IDS.SOUTH, name: "Tehuacan-2" },
  { id: WAREHOUSE_IDS.PILOTO, name: "Piloto-1" },
  { id: WAREHOUSE_IDS.ALTA_SERVICIOS, name: "Alta Servicios" },
];

/**
 * Compatibility aliases found in local fixtures and older memberships.
 * These are read-only migration aliases; new writes must use canonical IDs.
 */
const WAREHOUSE_ALIASES: Record<string, CanonicalWarehouseId> = {
  "almacen-001": WAREHOUSE_IDS.NORTH,
  "almacen-002": WAREHOUSE_IDS.SOUTH,
  alm_norte: WAREHOUSE_IDS.NORTH,
  alm_sur: WAREHOUSE_IDS.SOUTH,
  "ALM-001": WAREHOUSE_IDS.NORTH,
  "ALM-002": WAREHOUSE_IDS.SOUTH,
  "warehouse-1": WAREHOUSE_IDS.NORTH,
  "warehouse-2": WAREHOUSE_IDS.SOUTH,
  "piloto-1": WAREHOUSE_IDS.PILOTO,
  "Piloto-1": WAREHOUSE_IDS.PILOTO,
  piloto1: WAREHOUSE_IDS.PILOTO,
  pilot1: WAREHOUSE_IDS.PILOTO,
};

/**
 * Historical codes. Older memberships stored ALM-001/ALM-002 meaning the two
 * Tehuacan warehouses. They keep that meaning inside membership records and
 * are never minted nor used as a warehouse document key.
 */
export const LEGACY_RESERVED_WAREHOUSE_CODES = ["ALM-001", "ALM-002"] as const;

/** Exact shape of the namespace the application mints for new warehouses. */
const USER_CREATED_WAREHOUSE_ID_PATTERN = /^ALM-\d{3}$/;

/** Shape of a warehouse key created outside the application (console). */
const CONSOLE_WAREHOUSE_KEY_PATTERN = /^wh_[a-z0-9_]+$/i;

/**
 * Shapes accepted for a warehouse key the application cannot know in advance
 * (a warehouse created from the Firebase console). `ALM-###` is matched
 * case-insensitively on the prefix; `wh_<slug>` is the console convention.
 */
export const WAREHOUSE_KEY_PATTERN = /^(?:ALM-\d{3}|wh_[a-z0-9_]+)$/i;

const canonicalIds = new Set<string>(Object.values(WAREHOUSE_IDS));
const reservedWarehouseCodes = new Set<string>(LEGACY_RESERVED_WAREHOUSE_CODES);

function isReservedWarehouseCode(value: string): boolean {
  return reservedWarehouseCodes.has(value.toUpperCase());
}

/**
 * True for the `ALM-###` namespace the application mints, excluding the two
 * legacy codes reserved for the Tehuacan aliases.
 */
export function isUserCreatedWarehouseId(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  if (!USER_CREATED_WAREHOUSE_ID_PATTERN.test(value)) return false;
  return !isReservedWarehouseCode(value);
}

/**
 * True for a warehouse key the application accepts as an opaque identity: a
 * user-created `ALM-###` code or a console-created `wh_<slug>` key. The two
 * legacy reserved codes are never opaque identities.
 */
export function isOpaqueWarehouseId(value: string | null | undefined): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  if (isReservedWarehouseCode(value)) return false;
  return WAREHOUSE_KEY_PATTERN.test(value);
}

/**
 * True for a warehouse key created outside the application (Firestore
 * console). The key is case-sensitive: it is the document key, so it is never
 * rewritten.
 */
export function isConsoleWarehouseId(value: string | null | undefined): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  return CONSOLE_WAREHOUSE_KEY_PATTERN.test(value);
}

/**
 * Smallest `ALM-###` code (from 003 upwards) that is not used yet. ALM-001 and
 * ALM-002 are reserved for the legacy Tehuacan aliases and are never minted.
 */
export function nextUserCreatedWarehouseId(existingIds: readonly string[]): string {
  const used = new Set(existingIds.map((id) => id.trim().toUpperCase()));
  for (let sequence = 3; sequence <= 999; sequence += 1) {
    const candidate = `ALM-${String(sequence).padStart(3, "0")}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error("No user-created warehouse code is available (ALM-003..ALM-999 exhausted).");
}

/**
 * Warehouse identities already in use: the catalog documents plus every id a
 * membership references.
 *
 * A membership alone grants access, so an id that lives only in a membership
 * is already a permission. The mint must skip it: a warehouse identity must
 * never materialize under an existing grant.
 *
 * Unknown ids are kept on purpose: the frontend must never deny an access the
 * rules would grant. Both fields of a membership are collected: the rules
 * grant a canonical warehouse from the legacy single `warehouseId` and any id
 * from the `warehouseIds` list, so the guard does not depend on that split.
 */
export function warehouseIdsInUse(
  catalogIds: readonly string[],
  memberships: ReadonlyArray<{ warehouseId?: string | null; warehouseIds?: readonly string[] }>,
): string[] {
  const inUse = new Set<string>();

  const add = (id: string | null | undefined) => {
    if (typeof id === "string" && id.trim().length > 0) inUse.add(id);
  };

  for (const id of catalogIds) add(id);

  for (const membership of memberships) {
    for (const id of membership.warehouseIds ?? []) add(id);
    add(membership.warehouseId);
  }

  return Array.from(inUse);
}

export function normalizeWarehouseId(value: string | null | undefined): WarehouseId | null {
  if (!value) return null;
  if (canonicalIds.has(value)) return value as CanonicalWarehouseId;
  const alias = WAREHOUSE_ALIASES[value];
  if (alias) return alias;
  // The reserved legacy codes keep their historical meaning in any case: they
  // are aliases of the canonical Tehuacan warehouses, never namespace codes.
  const upperCased = value.toUpperCase();
  if (upperCased === LEGACY_RESERVED_WAREHOUSE_CODES[0]) return WAREHOUSE_IDS.NORTH;
  if (upperCased === LEGACY_RESERVED_WAREHOUSE_CODES[1]) return WAREHOUSE_IDS.SOUTH;
  // The application namespace is always upper case: a lower case code is the
  // same warehouse, not a different one.
  if (isUserCreatedWarehouseId(upperCased)) return upperCased as UserCreatedWarehouseId;
  // The console namespace is case-sensitive: the document key is the identity,
  // so it is returned verbatim.
  if (isConsoleWarehouseId(value)) return value as ConsoleWarehouseId;
  return null;
}

export function getWarehouseName(value: string | null | undefined): string | null {
  const id = normalizeWarehouseId(value);
  return WAREHOUSES.find((warehouse) => warehouse.id === id)?.name ?? null;
}
