import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom";

const mocks = vi.hoisted(() => ({ getBlob: vi.fn(), downloadBlob: vi.fn() }));

vi.mock("@/lib/firebase", () => ({ db: {}, storage: {} }));
vi.mock("firebase/storage", () => ({
  ref: (_storage: unknown, path: string) => path,
  getBlob: mocks.getBlob,
}));
vi.mock("@/services/pdfGenerator", () => ({ downloadBlob: mocks.downloadBlob }));
vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => ({ user: { uid: "user-1" }, canQuery: true, hasAnyRole: () => false }),
  isPermissionDenied: () => false,
}));
vi.mock("@/config/featureFlags", () => ({ isFeatureEnabled: () => true }));

import { renderWithAppProviders } from "../../test/utils/renderWithAppProviders";
import EvidenciaDetalle from "../../screens/EvidenciaDetalle";
import { mapReceptionEvidence, mapShipmentEvidence } from "../../screens/Evidencias";

describe("evidence document display", () => {
  it("maps actual and programmed reception pallet boxes without converting estimates to actuals", () => {
    const evidence = mapReceptionEvidence({
      id: "reception-boxes",
      plannedPallets: [
        {
          palletNumber: 1,
          qrIdentifier: "TQR-1",
          productName: "Agua",
          quantity: 10,
          receivedQuantity: 8,
          status: "RECEIVED",
        },
        {
          palletNumber: 2,
          qrIdentifier: "TQR-2",
          productName: "Agua",
          quantity: 10,
          status: "PLANNED",
        },
      ],
    });

    expect(evidence.programmedBoxes).toBe(20);
    expect(evidence.pallets).toEqual([
      expect.objectContaining({ productName: "Agua", quantity: 8, programmedQuantity: 10 }),
    ]);
  });

  it("maps shipment order boxes only from explicit caja quantities and includes scanned QR rows", () => {
    const evidence = mapShipmentEvidence({
      id: "shipment-boxes",
      lines: [{ productId: "product-1", unit: "cajas", cantidad: 24, quantity: 1 }],
      tarimasEscaneadas: [{ id: "TQR-S1", productoNombre: "Agua" }],
    });
    expect(evidence.orderBoxes).toBe(24);
    expect(evidence.pallets?.[0]).toMatchObject({ qrIdentifier: "TQR-S1", quantity: null });

    const legacy = mapShipmentEvidence({
      id: "shipment-legacy",
      lines: [{ productId: "product-1", unit: "cajas", quantity: 2 }],
    });
    expect(legacy.orderBoxes).toBeUndefined();
  });

  it("uses shipment-specific detail labels and omits reception-only lot and expiry", () => {
    renderWithAppProviders(<EvidenciaDetalle />, {
      initialReceptionState: {
        selectedEvidencia: {
          id: "shipment-1",
          source: "shipment",
          shipmentId: "shipment-1",
          evidenceId: "evidence-ship-1",
          proveedor: "Proveedor",
          proveedorLogistico: "Carrier",
          item: "Producto",
          tarimas: 2,
          caducidad: "2027-01-01",
          lote: "LOT-X",
          ocFolio: "EMB-1",
          fecha: "2026-09-20",
          hora: "10:00",
          pallets: [],
          estado: "COMPLETADA",
          color: "#3276a8",
          bg: "#e8f2f7",
          img: "/assets/check.svg",
        },
      },
    });
    expect(screen.getByText("Ítem embarcado")).toBeInTheDocument();
    expect(screen.getByText("Tarimas embarcadas")).toBeInTheDocument();
    expect(screen.queryByText("Ítem recibido")).not.toBeInTheDocument();
    expect(screen.queryByText("Lote")).not.toBeInTheDocument();
    expect(screen.queryByText("Caducidad del producto")).not.toBeInTheDocument();
  });

  it("maps and downloads the protected purchase-order document separately from photos", async () => {
    const documentPath =
      "organizations/org_exepa_001/warehouses/warehouse-1/receptions/reception-1/evidence/documentation.pdf";
    const evidence = mapReceptionEvidence({
      id: "reception-1",
      evidencePhotos: {
        trailer: "photo-trailer",
        product: "photo-product",
        documentation: documentPath,
      },
    });
    expect(evidence.documento).toBe(documentPath);
    mocks.getBlob.mockResolvedValueOnce(new Blob(["pdf"], { type: "application/pdf" }));

    renderWithAppProviders(<EvidenciaDetalle />, {
      currentReception: {
        id: "reception-1",
        ocFolio: "OC-12345",
        tarimas: 5,
      } as any,
      initialReceptionState: {
        selectedEvidencia: {
          id: "evidence-1",
          fotoTrailer: "photo-trailer",
          fotoProducto: "photo-product",
          documento: documentPath,
          proveedor: "Proveedor Test",
          proveedorLogistico: "Logistica Test",
          item: "Item Test",
          tarimas: 5,
          caducidad: "2025-12-31",
          lote: "LOTE-1",
          ocFolio: "OC-12345",
          fecha: "2025-01-15",
          hora: "10:00",
          estado: "COMPLETADA",
          color: "#3276a8",
          bg: "#e8f2f7",
          img: "/assets/check.svg",
          receptionId: "reception-1",
          evidenceId: "evidence-1",
          purchaseOrderNumber: "OC-12345",
          pallets: [],
        },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Descargar documento" }));

    await waitFor(() => expect(mocks.getBlob).toHaveBeenCalledWith(documentPath));
    expect(mocks.downloadBlob).toHaveBeenCalledWith(expect.any(Blob), "Documento-reception-1.pdf");
  });
});
