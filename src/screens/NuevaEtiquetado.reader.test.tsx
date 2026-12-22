/**
 * NuevaEtiquetado — Reader visual parity with EscanearQR.
 *
 * "Nuevo Lote" must reuse the shared pallet reader with the same four controls
 * EscanearQR exposes: an inline viewer, an "Iniciar cámara" trigger, a manual
 * QR input and a "Cancelar" button.
 *
 * BatchForm is mocked but must forward `captureSection`, otherwise the reader
 * under test would never render and these assertions would test nothing.
 */

import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NuevaEtiquetado } from "@/screens/NuevaEtiquetado";

vi.mock("@/components/labeling/BatchForm", () => ({
  BatchForm: ({ captureSection }: { captureSection?: ReactNode }) => (
    <div data-testid="batch-form">{captureSection}</div>
  ),
}));

vi.mock("@/hooks/useLabelingBatch", () => ({
  useLabelingBatch: () => ({ status: "draft", isLoading: false, error: null }),
}));

vi.mock("@/hooks/useLabelingCatalog", () => ({
  useLabelingCatalog: () => ({ availablePallets: [], catalogosLoading: false }),
}));

vi.mock("@/hooks/useWarehouseScope", () => ({
  useWarehouseScope: () => ({
    primaryWarehouseId: "warehouse-active",
    accessibleWarehouseIds: ["wh-test-1"],
    warehouseScopeKey: "scope-test",
  }),
}));

vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => ({
    user: { uid: "test-user" },
    canQuery: true,
    warehouseIds: ["wh-test-1"],
  }),
  isPermissionDenied: () => false,
}));

vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("@/config/featureFlags", () => ({ isFeatureEnabled: () => false }));

describe("NuevaEtiquetado reader parity with EscanearQR", () => {
  it("renders the shared reader with an inline viewer", () => {
    render(<NuevaEtiquetado />);

    expect(screen.getByTestId("batch-form")).toBeInTheDocument();
    expect(screen.getByLabelText("Escáner QR")).toBeInTheDocument();
  });

  it("offers the same manual QR input as EscanearQR", () => {
    render(<NuevaEtiquetado />);

    expect(screen.getByPlaceholderText(/pegar código qr/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /agregar/i })).toBeInTheDocument();
  });

  it("exposes an Iniciar cámara trigger without needing Cancelar first", () => {
    render(<NuevaEtiquetado />);

    expect(screen.getByRole("button", { name: /iniciar cámara/i })).toBeInTheDocument();
  });

  it("offers a Cancelar action for the capture section", () => {
    render(<NuevaEtiquetado />);

    expect(screen.getByRole("button", { name: /^cancelar$/i })).toBeInTheDocument();
  });
});
