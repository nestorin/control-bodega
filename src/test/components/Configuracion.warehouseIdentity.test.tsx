/**
 * Regression coverage for the warehouse identity minted from Configuración.
 *
 * The minted `ALM-###` code is the Firestore document key, and a membership
 * grants access to the warehouses it lists. Minting a code that a membership
 * already references materializes a warehouse under an existing permission:
 * the new warehouse would silently inherit an access grant that nobody
 * approved.
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom";
import { ReceptionProvider, CatalogosProvider, InventoryProvider, UIProvider } from "@/context";
import Configuracion from "@/screens/Configuracion";

const mocks = vi.hoisted(() => {
  const state = {
    catalog: [] as Array<Record<string, unknown>>,
    members: [] as Array<Record<string, unknown>>,
  };
  const services = {
    warehouses: {
      getCanonical: vi.fn(async () => ({ data: [] })),
      getAll: vi.fn(async () => ({ data: state.catalog })),
      createWithId: vi.fn(async () => ({ id: "created" })),
      activateWarehouse: vi.fn(async () => {}),
      update: vi.fn(async () => ({ id: "updated" })),
      delete: vi.fn(async () => {}),
    },
    products: { getAll: vi.fn(async () => ({ data: [] })) },
    suppliers: { getAll: vi.fn(async () => ({ data: [] })) },
    conversions: { getAll: vi.fn(async () => ({ data: [] })) },
    userMemberships: { getAllMembers: vi.fn(async () => ({ data: state.members })) },
  };
  return { state, services };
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

/**
 * The catalog holds NO `ALM-###` id: the only way a minted code can collide
 * with an existing permission is through a membership.
 */
const CATALOG = [
  { id: "wh_tehuacan_1", code: "WH-TEH-01", name: "Tehuacan-1", active: true },
  { id: "wh_tehuacan_2", code: "WH-TEH-02", name: "Tehuacan-2", active: false },
  { id: "wh_bodega_central", code: "WH-CEN-01", name: "Bodega Central", active: false },
];

function Harness() {
  return (
    <ReceptionProvider>
      <CatalogosProvider canQuery>
        <InventoryProvider>
          <UIProvider>
            <Configuracion />
          </UIProvider>
        </InventoryProvider>
      </CatalogosProvider>
    </ReceptionProvider>
  );
}

/** Drives the new-warehouse modal exactly as an admin does. */
async function createWarehouse(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /Nuevo almacén/i }));
  await user.type(screen.getByPlaceholderText("Bodega Oriente"), "Bodega Norte");
  await user.type(screen.getByPlaceholderText("Calle, Colonia, Ciudad"), "Calle 1, Colonia Centro");
  await user.type(screen.getByPlaceholderText("Nombre completo"), "Ana Perez");
  await user.click(screen.getByRole("button", { name: "Crear almacén" }));
}

describe("Configuracion warehouse identity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.catalog = [...CATALOG];
    mocks.state.members = [];
  });

  it("never mints a code that a membership already references", async () => {
    // Production case: the membership holds ALM-003 and there is NO catalog
    // document with that id.
    mocks.state.members = [
      {
        id: "member-1",
        userId: "user-1",
        role: "SUPER_ADMIN",
        status: "ACTIVE",
        warehouseIds: ["wh_tehuacan_1", "wh_tehuacan_2", "ALM-003"],
      },
    ];

    const user = userEvent.setup();
    render(<Harness />);

    // The catalog load finished: only the Firestore catalog holds this one.
    await screen.findByText("Bodega Central");

    await createWarehouse(user);

    await waitFor(() => {
      expect(mocks.services.warehouses.createWithId).toHaveBeenCalledWith(
        "ALM-004",
        expect.objectContaining({ code: "ALM-004", name: "Bodega Norte" }),
        "current-user",
        expect.stringContaining("op-create-ALM-004-"),
      );
    });
    expect(mocks.services.warehouses.createWithId).not.toHaveBeenCalledWith(
      "ALM-003",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("mints ALM-003 when no membership references an ALM code", async () => {
    mocks.state.members = [
      {
        id: "member-1",
        userId: "user-1",
        role: "ALMACENISTA",
        status: "ACTIVE",
        warehouseIds: ["wh_tehuacan_1"],
      },
    ];

    const user = userEvent.setup();
    render(<Harness />);

    await screen.findByText("Bodega Central");

    await createWarehouse(user);

    await waitFor(() => {
      expect(mocks.services.warehouses.createWithId).toHaveBeenCalledWith(
        "ALM-003",
        expect.objectContaining({ code: "ALM-003", name: "Bodega Norte" }),
        "current-user",
        expect.stringContaining("op-create-ALM-003-"),
      );
    });
  });

  it("aborts the creation when the memberships cannot be read", async () => {
    // Without the memberships the mint cannot know which ids are already a
    // permission. Falling back to the catalog alone would reuse ALM-003, so
    // the creation must fail loudly instead.
    mocks.services.userMemberships.getAllMembers.mockRejectedValueOnce(
      new Error("permission-denied"),
    );

    const user = userEvent.setup();
    render(<Harness />);

    await screen.findByText("Bodega Central");

    await createWarehouse(user);

    await waitFor(() => {
      expect(mocks.services.warehouses.createWithId).not.toHaveBeenCalled();
    });
    expect(await screen.findAllByText(/No se pudo crear el almacén/i)).not.toHaveLength(0);
  });

  it("shows a dangling warehouse assignment as missing from the catalog", async () => {
    mocks.state.members = [
      {
        id: "member-1",
        userId: "user-1",
        role: "ALMACENISTA",
        status: "ACTIVE",
        displayName: "Ana Perez",
        email: "ana@example.com",
        warehouseIds: ["ALM-003"],
      },
    ];

    const user = userEvent.setup();
    render(<Harness />);

    await screen.findByText("Bodega Central");
    await user.click(screen.getByRole("tab", { name: /Roles y usuarios/i }));

    const chips = await screen.findAllByText("ALM-003 · sin catálogo");
    expect(chips.length).toBeGreaterThan(0);
    // The assignment stays removable.
    expect(
      screen.getAllByLabelText("Eliminar almacén ALM-003 · sin catálogo").length,
    ).toBeGreaterThan(0);
  });
});
