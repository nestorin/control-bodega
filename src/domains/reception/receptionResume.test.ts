import { describe, expect, it } from "vitest";
import type { PlannedReceptionPallet } from "@/services/firestore/types";
import { mapReceptionDocToReceptionData, resolveResumeTarget } from "./receptionResume";

function plannedPallet(
  status: PlannedReceptionPallet["status"],
  activated = false,
): PlannedReceptionPallet {
  return {
    palletNumber: 1,
    lineIndex: 0,
    productId: "product-1",
    productName: "Producto",
    quantity: 6,
    unit: "cajas",
    qrIdentifier: "TQR-reception-1-001",
    status,
    activated,
  };
}

describe("resolveResumeTarget", () => {
  it("sends a draft without a plan to editing", () => {
    expect(resolveResumeTarget("DRAFT")).toBe("editar-recepcion");
  });

  it("sends a draft without a generated pallet plan to editing", () => {
    expect(resolveResumeTarget("DRAFT", [])).toBe("editar-recepcion");
  });

  it("keeps an in-progress reception in pallet capture", () => {
    expect(resolveResumeTarget("IN_PROGRESS")).toBe("captura-tarima");
  });

  it("does not resume terminal states", () => {
    expect(resolveResumeTarget("CONFIRMED")).toBeNull();
    expect(resolveResumeTarget("CANCELLED")).toBeNull();
  });

  it("sends an in-progress reception with every planned pallet captured to the completed screen", () => {
    expect(
      resolveResumeTarget("IN_PROGRESS", [
        plannedPallet("ACTIVE"),
        plannedPallet("RECEIVED"),
        plannedPallet("PLANNED", true),
      ]),
    ).toBe("completada");
  });

  it("keeps an in-progress reception with one incomplete pallet in pallet capture", () => {
    expect(
      resolveResumeTarget("IN_PROGRESS", [plannedPallet("ACTIVE"), plannedPallet("PLANNED")]),
    ).toBe("captura-tarima");
  });

  it("keeps an in-progress reception without planned pallets in pallet capture", () => {
    expect(resolveResumeTarget("IN_PROGRESS", [])).toBe("captura-tarima");
  });

  it("keeps the legacy single-argument call in pallet capture", () => {
    expect(resolveResumeTarget("IN_PROGRESS")).toBe("captura-tarima");
  });
});

describe("mapReceptionDocToReceptionData", () => {
  it("restores product and case quantity from persisted reception lines without creating pallet codes", () => {
    const mapped = mapReceptionDocToReceptionData(
      {
        id: "reception-1",
        warehouseId: "warehouse-1",
        status: "DRAFT",
        operationId: "op-1",
        actorUserId: "user-1",
      } as any,
      [{ productId: "product-1", quantity: 24, unit: "cajas" } as any],
    );

    expect(mapped.productos).toEqual([
      expect.objectContaining({
        productId: "product-1",
        nombre: "product-1",
        cantidad: 24,
        unidad: "cajas",
      }),
    ]);
    expect(mapped.plannedPallets).toEqual([]);
    expect(mapped.tarimas).toBe(0);
  });
});
