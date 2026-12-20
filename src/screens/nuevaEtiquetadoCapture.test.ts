import { describe, expect, it } from "vitest";
import { resolveDraftCapturedPallet } from "@/screens/nuevaEtiquetadoCapture";
import type { LabelingAvailablePallet } from "@/types/labeling";

const availablePallets = [
  {
    trackingKey: "product-1|LOT-1|2027-05-15",
    productId: "product-1",
    productName: "Producto uno",
    sku: "SKU-1",
    lot: "LOT-1",
    expiryDate: "2027-05-15" as never,
    availableBoxes: 10,
    sourcePallets: [{ palletId: "pallet-1", qrIdentifier: "TQR-ONE", boxes: 10 }],
  },
] satisfies LabelingAvailablePallet[];

describe("resolveDraftCapturedPallet", () => {
  it("maps an exact QR match into a draft-only captured pallet", () => {
    expect(resolveDraftCapturedPallet(" TQR-ONE ", availablePallets, "warehouse-1")).toEqual({
      qr: "TQR-ONE",
      palletId: "pallet-1",
      productId: "product-1",
      productName: "Producto uno",
      lot: "LOT-1",
      expiryDate: "2027-05-15",
      boxes: 10,
      warehouseId: "warehouse-1",
      status: "VALID",
      isDuplicate: false,
    });
  });

  it("rejects QR values that match more than one source pallet", () => {
    const ambiguous = [
      ...availablePallets,
      {
        ...availablePallets[0],
        trackingKey: "product-2|LOT-2|2027-06-15",
        productId: "product-2",
        sourcePallets: [{ palletId: "pallet-2", qrIdentifier: "TQR-ONE", boxes: 8 }],
      },
    ];

    expect(resolveDraftCapturedPallet("TQR-ONE", ambiguous, "warehouse-1")).toBeNull();
  });
});
