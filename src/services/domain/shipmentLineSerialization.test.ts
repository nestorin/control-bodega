import { describe, expect, it } from "vitest";
import {
  normalizeShipmentUnit,
  toShipmentLines,
  type ShipmentLineProductLike,
} from "./shipmentLineSerialization";

function product(overrides: Partial<ShipmentLineProductLike> = {}): ShipmentLineProductLike {
  return {
    id: "p-1",
    productId: "prod-1",
    nombre: "Producto",
    unidad: "cajas",
    cantidad: 24,
    precioUnitario: 10,
    tarimasDeclaradas: 2,
    requestedBoxes: 48,
    ...overrides,
  };
}

describe("normalizeShipmentUnit", () => {
  it("keeps the pieces unit", () => {
    expect(normalizeShipmentUnit("piezas")).toBe("piezas");
  });

  it("maps the weight unit to pieces", () => {
    expect(normalizeShipmentUnit("kg")).toBe("piezas");
  });

  it("falls back to boxes for an empty, missing or unknown unit", () => {
    expect(normalizeShipmentUnit("")).toBe("cajas");
    expect(normalizeShipmentUnit(undefined)).toBe("cajas");
    expect(normalizeShipmentUnit(null)).toBe("cajas");
    expect(normalizeShipmentUnit("CAJAS")).toBe("cajas");
  });
});

describe("toShipmentLines", () => {
  it("persists the declared pallet count, the normalized unit and the commercial values", () => {
    expect(toShipmentLines([product({ unidad: "kg" })])).toEqual([
      {
        productId: "prod-1",
        quantity: 2,
        unit: "piezas",
        palletsScanned: [],
        cantidad: 24,
        precioUnitario: 10,
        requestedBoxes: 48,
      },
    ]);
  });

  it("keeps the declared pallet count out of the commercial quantity", () => {
    const [line] = toShipmentLines([product({ tarimasDeclaradas: 3, cantidad: 120 })]);

    expect(line.quantity).toBe(3);
    expect(line.cantidad).toBe(120);
  });

  it("persists a non-finite commercial value as zero", () => {
    const [line] = toShipmentLines([
      product({ cantidad: Number.NaN, precioUnitario: Number.POSITIVE_INFINITY }),
    ]);

    expect(line.cantidad).toBe(0);
    expect(line.precioUnitario).toBe(0);
  });

  it("normalizes an invalid declared pallet count to zero", () => {
    const [line] = toShipmentLines([product({ tarimasDeclaradas: Number.NaN })]);

    expect(line.quantity).toBe(0);
  });

  it("persists the canonical requested box quantity", () => {
    const [line] = toShipmentLines([product({ requestedBoxes: 50 })]);

    expect(line.requestedBoxes).toBe(50);
  });

  it("does not infer requested boxes from a commercial quantity in another unit", () => {
    const [line] = toShipmentLines([
      product({ unidad: "piezas", cantidad: 120, requestedBoxes: undefined }),
    ]);
    expect(line.cantidad).toBe(120);
    expect(line.requestedBoxes).toBeUndefined();
  });

  it("normalizes a non-finite requested box quantity to undefined", () => {
    const [line] = toShipmentLines([product({ requestedBoxes: Number.NaN })]);

    expect(line.requestedBoxes).toBeUndefined();
  });

  it("falls back to the row id when the product has no catalog id", () => {
    const [line] = toShipmentLines([product({ productId: undefined, id: "p-9" })]);

    expect(line.productId).toBe("p-9");
  });
});
