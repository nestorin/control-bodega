/**
 * useWarehouseScope — resolves the warehouse scope a signed-in user may see.
 *
 * The scope is the membership assignment intersected with the ACTIVE
 * warehouses published in the Firestore catalog. It is the single source of
 * truth for every warehouse selector and every warehouse-scoped query in the
 * application.
 *
 * Rules:
 * - Global roles (ADMIN | SUPER_ADMIN) expand to every active catalog
 *   warehouse.
 * - Non-global members only see the warehouses assigned to their membership.
 * - A member with no assignment has an empty scope. There is never a
 *   fallback to a default warehouse.
 * - Inactive warehouses are never part of the scope.
 * - An assigned warehouse the catalog does not know stays in the scope: the
 *   Firestore rules are the authority, the frontend must not deny access
 *   they would grant.
 */

import { useMemo } from "react";
import { useAuthorization } from "@/hooks/useAuthorization";
import { useOptionalCatalogosContext } from "@/context/CatalogosContext";
import { CANONICAL_WAREHOUSE_IDS, normalizeMembershipWarehouses } from "@/schemas/membership";
import type { Almacen } from "@/types";

export interface WarehouseScope {
  /** Warehouse ids the user may see. ACTIVE warehouses only. */
  accessibleWarehouseIds: string[];
  /** Content-keyed representation of the scope, stable for effect deps. */
  warehouseScopeKey: string;
  /** True for ADMIN and SUPER_ADMIN memberships. */
  isGlobalRole: boolean;
  /** Active warehouse ids published by the Firestore catalog. */
  catalogWarehouseIds: string[];
  /** True when the catalog context is mounted and has published warehouses. */
  isCatalogReady: boolean;
  /** First accessible warehouse id, or null when the scope is empty. */
  primaryWarehouseId: string | null;
}

/**
 * Resolve the id an assigned warehouse is queried by.
 *
 * - The catalog document id wins: a user-created warehouse keeps its own id
 *   so the query and the label point at the same Firestore document.
 * - A legacy alias resolves to the canonical id through the membership schema
 *   (`normalizeMembershipWarehouses`), never through a raw comparison.
 * - An id the schema cannot recognize is kept verbatim: the Firestore rules
 *   are the authority, the frontend must not deny access they would grant.
 */
function resolveAssignedId(assignedId: string, catalogIds: ReadonlySet<string>): string {
  if (catalogIds.has(assignedId)) return assignedId;
  const normalized = normalizeMembershipWarehouses({ warehouseIds: [assignedId] }) ?? [];
  return normalized[0] ?? assignedId;
}

export function useWarehouseScope(): WarehouseScope {
  const { warehouseIds, hasAnyRole } = useAuthorization();
  const catalogos = useOptionalCatalogosContext();

  const isGlobalRole = hasAnyRole?.(["ADMIN", "SUPER_ADMIN"]) ?? false;

  const catalogoAlmacenes = catalogos?.catalogoAlmacenes;

  // Every catalog document, active or not: an inactive warehouse must be
  // recognized in order to be excluded.
  const catalogById = useMemo(() => {
    const byId = new Map<string, Almacen>();
    for (const almacen of catalogoAlmacenes ?? []) {
      byId.set(almacen.id, almacen);
    }
    return byId;
  }, [catalogoAlmacenes]);

  const catalogWarehouseIds = useMemo(
    () => (catalogoAlmacenes ?? []).filter((almacen) => almacen.activo === true).map((a) => a.id),
    [catalogoAlmacenes],
  );

  // The catalog is only authoritative once its provider is mounted and the
  // load has completed. Until then the membership assignment is used.
  const isCatalogReady = Boolean(
    catalogos && !catalogos.catalogosLoading && catalogoAlmacenes && catalogoAlmacenes.length > 0,
  );

  const assigned = warehouseIds ?? [];

  // Content keys keep the memo stable even when the membership array is
  // rebuilt with the same values on every render.
  const assignedKey = assigned.join(",");

  const accessibleWarehouseIds = useMemo(() => {
    if (isGlobalRole) {
      // Global roles are not warehouse-scoped: they reach every warehouse the
      // organization publishes. Without a catalog the canonical set is used.
      if (catalogById.size === 0) return [...CANONICAL_WAREHOUSE_IDS];
      return catalogWarehouseIds;
    }

    const catalogIds = new Set(catalogById.keys());
    const resolved: string[] = [];

    for (const assignedId of assigned) {
      const id = resolveAssignedId(assignedId, catalogIds);
      // A warehouse is excluded only when the catalog knows it and it is
      // inactive. An assignment the catalog does not know stays in scope.
      const catalogEntry = catalogById.get(id) ?? catalogById.get(assignedId);
      if (catalogEntry && catalogEntry.activo !== true) continue;
      if (!resolved.includes(id)) resolved.push(id);
    }

    return resolved;
    // `assigned` is content-keyed through `assignedKey`, so a fresh array
    // identity with the same content does not rebuild the scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isGlobalRole, assignedKey, catalogById, catalogWarehouseIds]);

  const warehouseScopeKey = accessibleWarehouseIds.join(",");
  const primaryWarehouseId = accessibleWarehouseIds[0] ?? null;

  return {
    accessibleWarehouseIds,
    warehouseScopeKey,
    isGlobalRole,
    catalogWarehouseIds,
    isCatalogReady,
    primaryWarehouseId,
  };
}
