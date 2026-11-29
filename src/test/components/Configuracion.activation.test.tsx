/**
 * Regression coverage for the warehouse activation.
 *
 * The warehouse catalog is organization-wide: activating a warehouse in
 * Configuración must publish the new state to the catalog context. Before the
 * fix only the screen state was updated, so every other module (inventory
 * scope, working context, warehouse selectors) kept serving the previous
 * active warehouse: the operator activated Tehuacan-2 and the inventory
 * filter still offered Tehuacan-1.
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom";
import { ReceptionProvider, CatalogosProvider, InventoryProvider, UIProvider } from "@/context";
import { useOptionalCatalogosContext } from "@/context/CatalogosContext";
import Configuracion from "@/screens/Configuracion";

const mocks = vi.hoisted(() => {
  const state = { activated: false };
  const beforeActivation = [
    { id: "wh_a", name: "Almacén A", code: "WH-A", active: true },
    { id: "wh_b", name: "Almacén B", code: "WH-B", active: false },
  ];
  const afterActivation = [
    { id: "wh_a", name: "Almacén A", code: "WH-A", active: false },
    { id: "wh_b", name: "Almacén B", code: "WH-B", active: true },
  ];
  const activateWarehouse = vi.fn(async () => {
    state.activated = true;
  });
  const services = {
    warehouses: {
      getCanonical: vi.fn().mockResolvedValue({ data: [] }),
      getAll: vi.fn(async () => ({ data: state.activated ? afterActivation : beforeActivation })),
      activateWarehouse,
    },
    products: { getAll: vi.fn().mockResolvedValue({ data: [] }) },
    suppliers: { getAll: vi.fn().mockResolvedValue({ data: [] }) },
    conversions: { getAll: vi.fn().mockResolvedValue({ data: [] }) },
    userMemberships: { getAllMembers: vi.fn().mockResolvedValue({ data: [] }) },
  };
  return { state, activateWarehouse, services };
});

vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: () => true,
}));

vi.mock("@/hooks/useAuthorization", () => ({
  isPermissionDenied: () => false,
  useAuthorization: () => ({ canQuery: true, user: { uid: "current-user" } }),
}));

vi.mock("@/context/AuthContext", () => ({
  useAuth: vi.fn(() => ({ user: { uid: "current-user" } as any })),
}));

vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => mocks.services,
}));

/** Publishes the catalog the context holds, so the test observes what every
 *  other module of the application resolves its warehouse scope from. */
function CatalogProbe() {
  const catalogos = useOptionalCatalogosContext();
  const published =
    catalogos?.catalogoAlmacenes.map((almacen) => `${almacen.id}:${almacen.activo}`).join(",") ??
    "";
  return <div data-testid="catalog">{published}</div>;
}

function Harness() {
  return (
    <ReceptionProvider>
      <CatalogosProvider canQuery>
        <InventoryProvider>
          <UIProvider>
            <CatalogProbe />
            <Configuracion />
          </UIProvider>
        </InventoryProvider>
      </CatalogosProvider>
    </ReceptionProvider>
  );
}

describe("Configuracion warehouse activation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.activated = false;
  });

  it("publishes the activated warehouse to the catalog context", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await waitFor(() => expect(screen.getByTestId("catalog").textContent).toContain("wh_a:true"));

    await user.click(screen.getByRole("button", { name: "Activar" }));

    await waitFor(() => expect(screen.getByTestId("catalog").textContent).toContain("wh_b:true"));
    expect(screen.getByTestId("catalog").textContent).not.toContain("wh_a:true");
    expect(mocks.activateWarehouse).toHaveBeenCalledWith(
      "wh_b",
      "current-user",
      expect.stringContaining("op-activate-wh_b-"),
    );
  });
});
