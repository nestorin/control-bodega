import { describe, expect, it } from "vitest";
import { buildReceptionEvidencePdfInput } from "./receptionEvidenceReport";

describe("buildReceptionEvidencePdfInput", () => {
  it("builds a complete report from persisted reception and pallet truth", () => {
    const input = buildReceptionEvidencePdfInput(
      {
        id: "reception-123456",
        evidenceId: "EV-DB-001",
        purchaseOrderNumber: "OC-DB-9",
        supplierName: "Persisted supplier",
        logisticsProvider: "Persisted carrier",
        productName: "Root fallback product",
        warehouseId: "wh_tehuacan_1",
        actorUserId: "actor-7",
        receivedAt: { toDate: () => new Date("2026-09-20T16:32:00.000Z") },
        palletCount: 9,
        plannedPallets: [
          {
            palletNumber: 2,
            qrIdentifier: "TQR-DB-002",
            productId: "p1",
            productName: "Water",
            quantity: 10,
            receivedQuantity: 8,
            status: "RECEIVED",
            lot: "LOT-A",
            expiryDate: "2027-03-15",
          },
          {
            palletNumber: 4,
            qrIdentifier: "TQR-DB-004",
            productId: "p2",
            productName: "Juice",
            quantity: 5,
            receivedQuantity: 4,
            status: "ACTIVE",
            lot: "LOT-B",
            expiryDate: "2027-04-15",
          },
        ],
        evidencePhotos: {
          trailer: "trailer.jpg",
          product: "product.jpg",
          documentation: "docs.pdf",
          purchaseOrder: "po.pdf",
          supplierInvoice: "invoice.jpg",
        },
        invoicePreviewPath: "invoice-preview.pdf",
      },
      {
        receptionId: "context-reception-id",
        actualPallets: [
          { qrIdentifier: "TQR-DB-002", quantity: 8, lot: "ACT-LOT-A", expiryDate: "2027-03-15" },
          { qrIdentifier: "TQR-DB-004", quantity: 4, lot: "ACT-LOT-B", expiryDate: "2027-04-15" },
        ],
        responsibleDisplayName: "Operator Display",
      },
    );

    expect(input).toMatchObject({
      evidenceId: "EV-DB-001",
      receptionId: "reception-123456",
      item: "Water, Juice",
      supplier: "Persisted supplier",
      logisticsProvider: "Persisted carrier",
      purchaseOrderNumber: "OC-DB-9",
      receivedPalletCount: 2,
      programmedBoxes: 15,
      verifiedBoxes: 12,
      warehouse: "Tehuacan-1",
      responsible: "Operator Display",
      trailerPhoto: "trailer.jpg",
      productPhoto: "product.jpg",
      documentationPhoto: "docs.pdf",
      purchaseOrderPhoto: "po.pdf",
      supplierInvoicePhoto: "invoice.jpg",
      invoicePreviewPhoto: "invoice-preview.pdf",
    });
    expect(input.pallets).toEqual([
      expect.objectContaining({
        palletNumber: 2,
        quantity: 8,
        programmedQuantity: 10,
        productName: "Water",
        lot: "ACT-LOT-A",
      }),
      expect.objectContaining({
        palletNumber: 4,
        quantity: 4,
        programmedQuantity: 5,
        productName: "Juice",
        lot: "ACT-LOT-B",
      }),
    ]);
    expect(input.date).not.toContain("19 Sep 2026");
  });

  it("uses labeled actor identity fallback and reports incomplete actual quantities as unknown", () => {
    const input = buildReceptionEvidencePdfInput(
      {
        id: "r-abcdef",
        actorUserId: "uid-9",
        plannedPallets: [
          {
            palletNumber: 1,
            qrIdentifier: "QR1",
            productName: "Item",
            quantity: 6,
            status: "PLANNED",
          },
        ],
      },
      { receptionId: "context-r", actualPallets: [] },
    );
    expect(input.responsible).toBe("ID de usuario: uid-9");
    expect(input.programmedBoxes).toBe(6);
    expect(input.verifiedBoxes).toBeNull();
    expect(input.pallets[0]).toMatchObject({ quantity: null, programmedQuantity: 6 });
  });
});
