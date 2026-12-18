import { describe, expect, it, vi } from "vitest";
import { ShipmentService } from "./domainServices";
import type { ShipmentDoc } from "./types";

function shipment(): ShipmentDoc {
  return {
    id: "shipment-1",
    organizationId: "org-1",
    warehouseId: "warehouse-1",
    clientName: "Client",
    createdAt: { toDate: () => new Date(0) } as never,
    status: "IN_PROGRESS",
    lines: [
      {
        productId: "product-1",
        quantity: 1,
        unit: "cajas",
        palletsScanned: ["pallet-a"],
        requestedBoxes: 10,
      },
      {
        productId: "product-1",
        quantity: 2,
        unit: "cajas",
        palletsScanned: [],
        requestedBoxes: 20,
      },
    ],
  };
}

describe("ShipmentService.scanPallet repeated product lines", () => {
  it("omits undefined optional fields before Firestore writes", () => {
    const service = new ShipmentService({} as never, "org-1");
    class FakeTimestamp {
      toDate() {
        return new Date(0);
      }
    }
    const timestamp = new FakeTimestamp();

    const serialized = (service as any).toFirestore({
      id: "shipment-1",
      cliente: undefined,
      lines: [{ productId: "product-1", requestedBoxes: undefined, palletsScanned: ["pallet-a"] }],
      updatedAt: timestamp,
    });

    expect(serialized).not.toHaveProperty("cliente");
    expect(serialized.lines[0]).toEqual({ productId: "product-1", palletsScanned: ["pallet-a"] });
    expect(serialized.updatedAt).toBe(timestamp);
  });

  it("assigns a scan to the next same-product line with remaining capacity", async () => {
    const service = new ShipmentService({} as never, "org-1");
    const current = shipment();
    const update = vi.spyOn(service, "update").mockResolvedValue(current);
    const getById = vi.spyOn(service, "getById");
    getById.mockResolvedValueOnce(current).mockResolvedValueOnce(current);

    await service.scanPallet("shipment-1", "pallet-b", "product-1", "operator-1", "op-1");

    expect(update).toHaveBeenCalledWith(
      "shipment-1",
      expect.objectContaining({
        lines: [
          expect.objectContaining({ palletsScanned: ["pallet-a"] }),
          expect.objectContaining({ palletsScanned: ["pallet-b"] }),
        ],
      }),
      "operator-1",
      "op-1",
    );
  });

  it("refuses a scan when every matching line has reached declared capacity", async () => {
    const service = new ShipmentService({} as never, "org-1");
    const current = shipment();
    current.lines[1].palletsScanned = ["pallet-b", "pallet-c"];
    vi.spyOn(service, "getById").mockResolvedValue(current);
    const update = vi.spyOn(service, "update");

    await expect(
      service.scanPallet("shipment-1", "pallet-d", "product-1", "operator-1", "op-2"),
    ).rejects.toThrow(/capacidad declarada disponible/);
    expect(update).not.toHaveBeenCalled();
  });
});
