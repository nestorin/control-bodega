import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BatchForm } from "@/components/labeling/BatchForm";

const mocks = vi.hoisted(() => ({
  createBatch: vi.fn(),
  planLabelingBatch: vi.fn(),
  loadBatchDetail: vi.fn(),
  setError: vi.fn(),
}));

vi.mock("@/hooks/useLabelingCatalog", () => ({
  useLabelingCatalog: () => ({
    catalogosLoading: false,
    labelingCompanies: [],
    availablePallets: [
      {
        trackingKey: "product-1|LOT-1|2027-05-15",
        productId: "product-1",
        productName: "Producto uno",
        sku: "SKU-1",
        lot: "LOT-1",
        expiryDate: "2027-05-15",
        availableBoxes: 10,
        sourcePallets: [],
      },
    ],
  }),
}));

vi.mock("@/hooks/useLabelingBatch", () => ({
  useLabelingBatch: () => ({
    loadBatchDetail: mocks.loadBatchDetail,
    setError: mocks.setError,
  }),
}));

vi.mock("@/hooks/useLabelingBatchCallables", () => ({
  useLabelingBatchCallables: () => ({
    createBatch: mocks.createBatch,
    planLabelingBatch: mocks.planLabelingBatch,
  }),
}));

describe("BatchForm draft persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createBatch.mockResolvedValue({ batchId: "server-batch", version: 1 });
    mocks.loadBatchDetail.mockResolvedValue({});
  });

  it("persists captured lines before closing a draft", async () => {
    const onClose = vi.fn();

    render(
      <BatchForm
        warehouseId="warehouse-1"
        capturedPallets={[
          {
            qr: "TQR-1",
            palletId: "pallet-1",
            productId: "product-1",
            productName: "Producto uno",
            lot: "LOT-1",
            expiryDate: "2027-05-15",
            boxes: 10,
            warehouseId: "warehouse-1",
            status: "VALID",
            isDuplicate: false,
          },
        ]}
        onClose={onClose}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("Nombre de la empresa etiquetadora"), {
      target: { value: "Etiquetadora Uno" },
    });
    fireEvent.change(screen.getByLabelText(/Fecha de entrega/), {
      target: { value: "2026-12-22" },
    });
    fireEvent.change(screen.getByLabelText(/Tiempo estimado de entrega/), {
      target: { value: "14:30" },
    });
    fireEvent.change(screen.getByPlaceholderText("Nombre de la persona que recibe en etiquetado"), {
      target: { value: "Receptor Uno" },
    });
    fireEvent.change(screen.getByPlaceholderText("Nombre de la persona que entrega desde bodega"), {
      target: { value: "Entregador Uno" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirmar lote a etiquetado" }));

    await waitFor(() => expect(mocks.createBatch).toHaveBeenCalledTimes(1));

    expect(mocks.createBatch).toHaveBeenCalledWith({
      warehouseId: "warehouse-1",
      labelingCompanyId: "manual-etiquetadora-uno",
      labelingCompanyName: "Etiquetadora Uno",
      scheduledDate: "2026-12-22",
      estimatedDeliveryTime: "14:30",
      receiverName: "Receptor Uno",
      deliveredByName: "Entregador Uno",
      lines: [
        {
          trackingKey: "product-1|LOT-1|2027-05-15",
          productId: "product-1",
          productSnapshot: { id: "product-1", sku: "SKU-1", name: "Producto uno" },
          lotKey: "LOT-1",
          lotSnapshot: "LOT-1",
          expiryKey: "2027-05-15",
          expiryDate: "2027-05-15",
          estimatedBoxes: 10,
          estimatedPallets: 1,
          sourcePallets: [
            {
              boxes: 10,
              expiryDate: "2027-05-15",
              lot: "LOT-1",
              palletId: "pallet-1",
              productId: "product-1",
              qrIdentifier: "TQR-1",
            },
          ],
        },
      ],
    });
    await waitFor(() => expect(mocks.loadBatchDetail).toHaveBeenCalledWith("server-batch"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
