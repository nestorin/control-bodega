/**
 * useWorkingWarehouseSelection — the WORKING CONTEXT of the operator.
 *
 * The working warehouse is the warehouse the operator is working in right now.
 * It is NOT the permission set (`membership.warehouseIds`) and it is NOT the
 * document ownership (`reception.warehouseId`).
 *
 * Resolution rules:
 * - The candidates are the ACCESSIBLE warehouses (membership INTERSECT active
 *   catalog), resolved by `useWarehouseScope`. A warehouse the operator may
 *   not access is never offered.
 * - The DEFAULT is only set when the catalog publishes exactly ONE active
 *   warehouse and the operator may access it. Production publishes several
 *   active warehouses, so there is no unambiguous default: the selection
 *   starts empty and the operator has to choose.
 * - An EXISTING document pins the selection: once a reception exists it owns
 *   its warehouse and the operator cannot move it from this screen.
 * - There is NEVER a hardcoded fallback.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  buildWorkingWarehouseOptions,
  defaultWorkingWarehouseId,
  useOptionalCatalogosContext,
} from "@/context/CatalogosContext";
import { useWarehouseScope } from "@/hooks/useWarehouseScope";
import type { Almacen } from "@/types";

export interface WorkingWarehouseSelection {
  /** The selected warehouse id. Empty when the operator has not chosen yet. */
  warehouseId: string;
  setWarehouseId: (warehouseId: string) => void;
  /** The warehouses the operator may work in. */
  options: Array<{ value: string; label: string }>;
  /** The accessible scope (membership INTERSECT active catalog). */
  accessibleWarehouseIds: string[];
  /** Every warehouse published as active, accessible or not. */
  activeWarehouseIds: string[];
  /** The unique active warehouse, when the catalog publishes exactly one. */
  activeWarehouse: Almacen | undefined;
  /** True when several warehouses are active: the working context is ambiguous. */
  hasAmbiguousActiveWarehouses: boolean;
  /** True when no warehouse is active at all. */
  hasNoActiveWarehouse: boolean;
  /** True when the selection is pinned by an existing document. */
  isLocked: boolean;
}

export function useWorkingWarehouseSelection(
  initialWarehouseId?: string,
): WorkingWarehouseSelection {
  const { accessibleWarehouseIds, warehouseScopeKey, catalogWarehouseIds } = useWarehouseScope();
  const catalogos = useOptionalCatalogosContext();
  const catalogoAlmacenes = catalogos?.catalogoAlmacenes;

  const catalogNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const almacen of catalogoAlmacenes ?? []) {
      names.set(almacen.id, almacen.nombre);
    }
    return names;
  }, [catalogoAlmacenes]);

  const options = useMemo(
    () => buildWorkingWarehouseOptions(accessibleWarehouseIds, catalogNames),
    [accessibleWarehouseIds, catalogNames],
  );

  const activeWarehouseIds = catalogWarehouseIds;
  const activeWarehouseKey = activeWarehouseIds.join(",");

  // DOCUMENT OWNERSHIP: an existing reception keeps the warehouse it owns.
  const lockedWarehouseId =
    initialWarehouseId && accessibleWarehouseIds.includes(initialWarehouseId)
      ? initialWarehouseId
      : "";

  const defaultId = useMemo(
    () =>
      lockedWarehouseId || defaultWorkingWarehouseId(activeWarehouseIds, accessibleWarehouseIds),
    // The scope and the active set are content-keyed so a rebuilt array with
    // the same content does not reset the operator's choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeWarehouseKey, warehouseScopeKey, lockedWarehouseId],
  );

  const [warehouseId, setWarehouseIdState] = useState(defaultId);

  useEffect(() => {
    // A warehouse that left the accessible scope can never stay selected.
    setWarehouseIdState((current) =>
      current && accessibleWarehouseIds.includes(current) ? current : defaultId,
    );
  }, [defaultId, warehouseScopeKey]);

  const setWarehouseId = useCallback(
    (next: string) => {
      // A document that already exists owns its warehouse.
      if (lockedWarehouseId) return;
      setWarehouseIdState(next);
    },
    [lockedWarehouseId],
  );

  const activeWarehouse = useMemo(
    () =>
      activeWarehouseIds.length === 1
        ? catalogoAlmacenes?.find((almacen) => almacen.id === activeWarehouseIds[0])
        : undefined,
    [activeWarehouseIds, catalogoAlmacenes],
  );

  return {
    warehouseId,
    setWarehouseId,
    options,
    accessibleWarehouseIds,
    activeWarehouseIds,
    activeWarehouse,
    hasAmbiguousActiveWarehouses: activeWarehouseIds.length > 1,
    hasNoActiveWarehouse: activeWarehouseIds.length === 0,
    isLocked: Boolean(lockedWarehouseId),
  };
}
