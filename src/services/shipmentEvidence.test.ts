import { beforeEach, describe, expect, it, vi } from "vitest";

const uploadBytes = vi.hoisted(() => vi.fn());
vi.mock("firebase/storage", () => ({
  ref: (_storage: unknown, path: string) => path,
  uploadBytes,
}));

import { shipmentEvidencePath, uploadShipmentEvidence } from "./shipmentEvidence";

describe("shipment evidence storage", () => {
  beforeEach(() => {
    uploadBytes.mockReset().mockResolvedValue({});
    vi.stubGlobal("crypto", { randomUUID: () => "upload-1" });
  });

  it("builds a warehouse-scoped persistent path", () => {
    const file = new File(["photo"], "invoice.png", { type: "image/png" });
    expect(
      shipmentEvidencePath(
        "org-1",
        "warehouse-2",
        "shipment-3",
        "invoice",
        file,
        "00000000-0000-4000-8000-000000000001",
      ),
    ).toBe("organizations/org-1/warehouses/warehouse-2/shipments/shipment-3/evidence/invoice.png");
  });

  it("uploads loaded-trailer evidence without returning a blob URL", async () => {
    vi.stubGlobal("crypto", { randomUUID: () => "photo-1" });
    const file = new File(["photo"], "load.webp", { type: "image/webp" });
    const path = await uploadShipmentEvidence(
      {} as never,
      "org-1",
      "warehouse-2",
      "shipment-3",
      "loadedTrailer",
      file,
    );
    expect(path).toContain("/loaded-photo-1.webp");
    expect(path).not.toMatch(/^blob:/);
    expect(uploadBytes).toHaveBeenCalledWith(path, file, { contentType: "image/webp" });
  });

  it("accepts a PDF invoice and stores the original file with the pdf extension", async () => {
    const file = new File(["%PDF-1.4"], "factura.pdf", { type: "application/pdf" });
    const path = await uploadShipmentEvidence(
      {} as never,
      "org-1",
      "warehouse-2",
      "shipment-3",
      "invoice",
      file,
    );

    expect(path).toBe(
      "organizations/org-1/warehouses/warehouse-2/shipments/shipment-3/evidence/invoice.pdf",
    );
    expect(path.endsWith(".pdf")).toBe(true);
    expect(uploadBytes).toHaveBeenCalledWith(path, file, { contentType: "application/pdf" });
  });

  it("accepts a PDF for the signed document slot", async () => {
    const file = new File(["%PDF-1.4"], "firmado.pdf", { type: "application/pdf" });
    const path = await uploadShipmentEvidence(
      {} as never,
      "org-1",
      "warehouse-2",
      "shipment-3",
      "signedDocument",
      file,
    );

    expect(path).toBe(
      "organizations/org-1/warehouses/warehouse-2/shipments/shipment-3/evidence/signed-document.pdf",
    );
    expect(uploadBytes).toHaveBeenCalledWith(path, file, { contentType: "application/pdf" });
  });

  it("rejects a PDF for a photo slot", async () => {
    const file = new File(["%PDF-1.4"], "sello.pdf", { type: "application/pdf" });

    await expect(
      uploadShipmentEvidence(
        {} as never,
        "org-1",
        "warehouse-2",
        "shipment-3",
        "internalSeal",
        file,
      ),
    ).rejects.toThrow("El sello interno debe ser una imagen JPG, PNG o WebP");
    expect(uploadBytes).not.toHaveBeenCalled();
  });

  it("keeps the 10 MB limit for a PDF invoice", async () => {
    const file = new File(["%PDF-1.4"], "factura.pdf", { type: "application/pdf" });
    Object.defineProperty(file, "size", { value: 10 * 1024 * 1024 + 1 });

    await expect(
      uploadShipmentEvidence({} as never, "org-1", "warehouse-2", "shipment-3", "invoice", file),
    ).rejects.toThrow("La factura no debe superar 10 MB");
    expect(uploadBytes).not.toHaveBeenCalled();
  });
});
