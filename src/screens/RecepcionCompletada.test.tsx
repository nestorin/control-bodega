import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

const firestoreHarness = vi.hoisted(() => ({
  enabled: false,
  loading: false,
  reception: null as any,
  confirm: vi.fn(),
}));

vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: () => firestoreHarness.enabled,
}));
vi.mock("@/hooks/useFirestore", () => ({
  useDocument: () => ({
    data: firestoreHarness.reception,
    loading: firestoreHarness.loading,
    error: null,
  }),
  useCollection: () => ({ data: [], loading: false, error: null }),
  useOfflineQueue: () => ({ enqueue: vi.fn(), isOnline: true }),
}));
vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => ({ canQuery: firestoreHarness.enabled }),
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({ receptions: { confirmReception: firestoreHarness.confirm } }),
}));
vi.mock("@/hooks/useReceptionFlow", () => ({
  useReceptionFlow: () => ({
    currentReception: {
      ocFolio: "REC-2026-0001",
      tarimas: 2,
      proveedor: "El Florido",
      proveedorLogistico: "Transportes Herrera",
      receptionId: "reception-op-1",
    },
    navigate: vi.fn(),
    transition: vi.fn(),
  }),
}));

import RecepcionCompletada from "./RecepcionCompletada";

describe("RecepcionCompletada without Firestore observation", () => {
  beforeEach(() => {
    firestoreHarness.enabled = false;
    firestoreHarness.loading = false;
    firestoreHarness.reception = null;
    firestoreHarness.confirm.mockReset().mockResolvedValue(undefined);
  });
  it("shows the local completion summary instead of waiting forever", () => {
    render(<RecepcionCompletada />);

    expect(screen.getByText("Recepción completada")).toBeInTheDocument();
    expect(screen.queryByText("Cargando...")).not.toBeInTheDocument();
  });

  it("shows the completion summary and navigation while Firestore is still loading", () => {
    firestoreHarness.enabled = true;
    firestoreHarness.loading = true;

    render(<RecepcionCompletada />);

    expect(screen.getByText("Recepción completada")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("La recepción quedó registrada");
    expect(screen.queryByText("Cargando...")).not.toBeInTheDocument();

    firestoreHarness.enabled = false;
    firestoreHarness.loading = false;
  });

  it("asks before confirming a box mismatch and keeps the reception open when canceled", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = {
      status: "IN_PROGRESS",
      plannedPallets: [
        {
          productId: "p1",
          productName: "Agua",
          quantity: 10,
          receivedQuantity: 8,
        },
      ],
    };
    const user = userEvent.setup();
    render(<RecepcionCompletada />);

    await user.click(await screen.findByRole("button", { name: "Confirmar recepción" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "El total de cajas programadas no coincide con lo verificado.",
    );
    expect(screen.getByRole("dialog")).toHaveTextContent("Programado: 10 cajas");
    expect(screen.getByRole("dialog")).toHaveTextContent("Verificado: 8 cajas");
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(firestoreHarness.confirm).not.toHaveBeenCalled();
    firestoreHarness.enabled = false;
  });

  it("requires an explicit continue and sends the displayed variance acknowledgement", async () => {
    firestoreHarness.enabled = true;
    firestoreHarness.reception = {
      status: "IN_PROGRESS",
      plannedPallets: [
        {
          productId: "p1",
          productName: "Agua",
          quantity: 10,
          receivedQuantity: 8,
        },
      ],
    };
    const user = userEvent.setup();
    render(<RecepcionCompletada />);

    await user.click(await screen.findByRole("button", { name: "Confirmar recepción" }));
    expect(firestoreHarness.confirm).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Continuar" }));
    await waitFor(() =>
      expect(firestoreHarness.confirm).toHaveBeenCalledWith(
        "reception-op-1",
        "user",
        expect.any(String),
        {
          programmedBoxes: 10,
          verifiedBoxes: 8,
          hasMismatch: true,
          products: [
            {
              productId: "p1",
              productName: "Agua",
              programmedBoxes: 10,
              verifiedBoxes: 8,
              difference: -2,
            },
          ],
        },
      ),
    );
    firestoreHarness.enabled = false;
  });
});
