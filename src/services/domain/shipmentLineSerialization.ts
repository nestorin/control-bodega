import type { ShipmentLine } from "@/services/firestore/types";

/** The commercial unit a shipment line is expressed in. */
export type ShipmentUnit = "cajas" | "piezas";

/**
 * The minimum shape a shipment line is serialized from.
 *
 * The screen owns the operator's inputs; this module only owns how they
 * travel to Firestore.
 */
export interface ShipmentLineProductLike {
  id: string;
  productId?: string;
  nombre: string;
  /** The product unit the operator sees. */
  unidad: string;
  /** The operator-entered commercial quantity, in `unidad`. */
  cantidad: number;
  /** The operator-entered unit price. */
  precioUnitario: number;
  /** The number of pallets the operator declares for this line. */
  tarimasDeclaradas: number;
  /** The canonical requested box quantity for this line. */
  requestedBoxes?: number;
}

/**
 * Normalizes the unit of a shipment line.
 *
 * The catalog stores "kg" for products measured by weight, but the shipment
 * lines only distinguish between boxes and pieces. An unknown, empty or
 * missing unit falls back to "cajas", which is the default the receptions
 * use for the pallet documents.
 */
export function normalizeShipmentUnit(value: string | null | undefined): ShipmentUnit {
  if (value === "piezas" || value === "kg") return "piezas";
  return "cajas";
}

/**
 * The declared pallet count is always an INTEGER.
 *
 * Documents written by older clients store `lines[].quantity` as a string
 * ("1"). The backend compares the value literally and rejects a string, so
 * the count is normalized at the boundary instead of travelling through the
 * UI as a string.
 *
 * A value that cannot be read as a number (a non-numeric string, null,
 * undefined, NaN) or a negative count is NOT turned into a plausible count:
 * it becomes 0, and the line cannot reach completion until the operator
 * declares the real number of pallets.
 */
export function toDeclaredPalletCount(value: unknown): number {
  let numeric: number;
  if (typeof value === "number") {
    numeric = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    numeric = Number(value.trim());
  } else {
    return 0;
  }
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, Math.trunc(numeric));
}

/** A commercial value the operator typed is persisted as a finite number. */
function toFiniteNumber(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

/**
 * Converts the operator's product rows into the Firestore shipment lines.
 *
 * `quantity` is the declared PALLET count (the backend contract requires
 * `palletsScanned.length === quantity`), while `cantidad` and
 * `precioUnitario` are the commercial values the operator entered. The
 * backend ignores the commercial fields; they exist so the shipment keeps
 * what the operator sees.
 *
 * `requestedBoxes` is the canonical requested box quantity - this is what
 * the scanned pallet boxes will be compared against for completion validation.
 */
export function toShipmentLines(productos: ShipmentLineProductLike[]): ShipmentLine[] {
  return productos.map((product) => ({
    productId: product.productId ?? product.id,
    // The declared pallet count always travels as an integer.
    quantity: toDeclaredPalletCount(product.tarimasDeclaradas),
    unit: normalizeShipmentUnit(product.unidad),
    palletsScanned: [],
    cantidad: toFiniteNumber(product.cantidad),
    precioUnitario: toFiniteNumber(product.precioUnitario),
    requestedBoxes:
      product.requestedBoxes != null && Number.isFinite(product.requestedBoxes)
        ? Math.max(0, Math.trunc(product.requestedBoxes))
        : undefined,
  }));
}
