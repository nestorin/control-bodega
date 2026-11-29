import { describe, expect, it } from "vitest";
import type { PlannedReceptionPallet } from "@/services/firestore/types";
import { resolveResumeTarget } from "./receptionResume";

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
  it("sends a draft to capture so it can become in progress", () => {
    expect(resolveResumeTarget("DRAFT")).toBe("captura-tarima");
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
