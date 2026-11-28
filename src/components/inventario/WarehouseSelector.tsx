/**
 * WarehouseSelector — Reusable warehouse selector component.
 *
 * The option source is the warehouse scope resolved by `useWarehouseScope`:
 * the ACTIVE warehouses of the Firestore catalog the signed-in user is
 * allowed to see. It never falls back to a hardcoded warehouse list.
 */
import { useId, useMemo } from "react";
import { useOptionalCatalogosContext } from "@/context/CatalogosContext";
import { getWarehouseName } from "@/config/warehouses";
import { useWarehouseScope } from "@/hooks/useWarehouseScope";

export interface WarehouseSelectorProps {
  /** Current selection: "all" for every accessible warehouse, or a warehouse id. */
  value: string;
  /** Callback invoked with the selected warehouse id. */
  onChange: (warehouseId: string) => void;
  /** Visible label of the control. */
  label?: string;
  /** Whether the control is disabled. */
  disabled?: boolean;
  /** Extra classes for the wrapper element. */
  className?: string;
}

export function WarehouseSelector({
  value,
  onChange,
  label = "Almacén",
  disabled = false,
  className = "",
}: WarehouseSelectorProps) {
  const { accessibleWarehouseIds } = useWarehouseScope();
  const catalogos = useOptionalCatalogosContext();
  const controlId = useId();

  const catalogoAlmacenes = catalogos?.catalogoAlmacenes;

  const options = useMemo(
    () =>
      accessibleWarehouseIds.map((id) => ({
        id,
        name:
          catalogoAlmacenes?.find((almacen) => almacen.id === id)?.nombre ??
          getWarehouseName(id) ??
          id,
      })),
    [accessibleWarehouseIds, catalogoAlmacenes],
  );

  const hasWarehouses = options.length > 0;

  return (
    <div className={`flex flex-col gap-1 ${className}`}>
      <label htmlFor={controlId} className="text-xs font-medium text-[#607078]">
        {label}
      </label>
      <select
        id={controlId}
        aria-label="Filtrar por almacén"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled || !hasWarehouses}
        className={`border border-[#dce4e7] rounded-lg px-3 py-2 text-sm text-[#172126] bg-white focus:border-[#3276a8] focus:outline-none min-w-[180px] ${
          disabled || !hasWarehouses ? "bg-[#f4f7f8]" : ""
        }`}
      >
        {hasWarehouses ? (
          <>
            <option value="all">Todos</option>
            {options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}
              </option>
            ))}
          </>
        ) : (
          <option value="all">Sin almacenes asignados</option>
        )}
      </select>
    </div>
  );
}
