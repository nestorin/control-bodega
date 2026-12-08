import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { ReceptionProvider } from "@/context/ReceptionContext";
import { CatalogosProvider } from "@/context/CatalogosContext";
import { InventoryProvider } from "@/context/InventoryContext";
import { UIProvider } from "@/context/UIContext";
import { useReceptionContext } from "@/context/ReceptionContext";

vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => ({
    user: null,
    profile: null,
    canQuery: true,
  }),
}));

vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: vi.fn(() => false),
}));

import CapturaEvidencia from "@/screens/CapturaEvidencia";

const renderWithProviders = (ui: React.ReactElement, initialReceptionState = {}) => {
  return render(
    <ReceptionProvider initialState={initialReceptionState}>
      <CatalogosProvider canQuery={true}>
        <InventoryProvider>
          <UIProvider>{ui}</UIProvider>
        </InventoryProvider>
      </CatalogosProvider>
    </ReceptionProvider>,
  );
};

function ReceptionDefaultsProbe() {
  const { currentReception } = useReceptionContext();
  return (
    <output data-testid="reception-defaults">
      {currentReception?.lote}|{currentReception?.caducidad}
    </output>
  );
}

describe("CapturaEvidencia inherited data", () => {
  it("prefills provider, product, lot and expiry from ReceptionContext", async () => {
    const initialState = {
      currentReception: {
        proveedor: "Proveedor Norte",
        productos: [{ nombre: "Producto Demo" }],
        tarimas: 3,
        lote: "LOT-001",
        caducidad: "2027-01-15",
      },
      sessionState: "planning",
    };

    renderWithProviders(<CapturaEvidencia />, initialState);

    expect(screen.getByDisplayValue("Proveedor Norte")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Producto Demo")).toBeInTheDocument();
    expect(screen.getByDisplayValue("LOT-001")).toBeInTheDocument();
    expect(screen.getByDisplayValue("2027-01-15")).toBeInTheDocument();
  });

  it("saves the edited lot and expiry in reception state before continuing to pallet capture", async () => {
    const onContinue = vi.fn();
    const initialState = {
      currentReception: {
        proveedor: "Proveedor Norte",
        productos: [{ nombre: "Producto Demo" }],
        tarimas: 1,
        lote: "",
        caducidad: "",
      },
      sessionState: "evidence" as const,
    };
    const { container } = renderWithProviders(
      <>
        <CapturaEvidencia onContinue={onContinue} />
        <ReceptionDefaultsProbe />
      </>,
      initialState,
    );

    fireEvent.change(screen.getByLabelText("Lote del producto (opcional)"), {
      target: { value: "LOT-FIRST-CAPTURE" },
    });
    fireEvent.change(screen.getByLabelText("Caducidad del producto"), {
      target: { value: "2027-06-30" },
    });

    const fileInputs = container.querySelectorAll('input[type="file"][accept="image/*"]');
    expect(fileInputs).toHaveLength(3);
    for (const [index, input] of Array.from(fileInputs).entries()) {
      fireEvent.change(input, {
        target: {
          files: [new File([`evidence-${index}`], `evidence-${index}.png`, { type: "image/png" })],
        },
      });
    }

    fireEvent.click(screen.getByRole("button", { name: "Continuar" }));

    expect(await screen.findByTestId("reception-defaults")).toHaveTextContent(
      "LOT-FIRST-CAPTURE|2027-06-30",
    );
    expect(onContinue).toHaveBeenCalledOnce();
  });
});
