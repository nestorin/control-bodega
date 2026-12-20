import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NuevaEtiquetado } from "@/screens/NuevaEtiquetado";

vi.mock("@/components/labeling/BatchForm", () => ({
  BatchForm: ({ warehouseId, draftOnly }: { warehouseId?: string | null; draftOnly?: boolean }) => (
    <div data-testid="batch-form-props">
      {warehouseId ?? "no-warehouse"}|{String(draftOnly)}
    </div>
  ),
}));

vi.mock("@/components/labeling/PalletCapture", () => ({
  PalletCapture: () => <div>captura compartida</div>,
}));

vi.mock("@/hooks/useLabelingBatch", () => ({
  useLabelingBatch: () => ({ status: "draft", isLoading: false, error: null }),
}));

vi.mock("@/hooks/useLabelingCatalog", () => ({
  useLabelingCatalog: () => ({ availablePallets: [], catalogosLoading: false }),
}));

vi.mock("@/hooks/useWarehouseScope", () => ({
  useWarehouseScope: () => ({ primaryWarehouseId: "warehouse-active" }),
}));

describe("NuevaEtiquetado", () => {
  it("passes the active warehouse to the draft-only batch form", () => {
    render(<NuevaEtiquetado />);

    expect(screen.getByTestId("batch-form-props")).toHaveTextContent("warehouse-active|true");
  });
});
