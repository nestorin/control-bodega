import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Embarques from "@/screens/Embarques";

/**
 * Regression coverage for the carrier evidence of the shipment screen.
 *
 * Production never closed a shipment: the carrier was collected in React state
 * and never persisted. The only writer of `evidencePhotos` is the
 * `save_shipment_evidence` callable, and the screen called it for FILES only,
 * so the backend rejected the confirmation with "Shipment evidence is
 * incomplete". The operator saw nothing happen because the only error banner
 * lives far above the button.
 *
 * This test mounts the REAL orchestration (the screen is not mocked at its
 * callable boundary) and asserts the three guarantees:
 *
 *   1. the carrier is persisted through the callable BEFORE the close is
 *      issued;
 *   2. a carrier that cannot be persisted stops the close;
 *   3. the backend rejection is rendered NEXT TO the button.
 */

const mocks = vi.hoisted(() => ({
  getByWarehouse: vi.fn(),
  createShipment: vi.fn(),
  update: vi.fn(),
  scanPallet: vi.fn(),
  saveEvidence: vi.fn(),
  getPalletByQR: vi.fn(),
  getPalletsByWarehouse: vi.fn(),
  getLotsByProduct: vi.fn(),
  uploadShipmentEvidence: vi.fn(),
  httpsCallable: vi.fn(),
  confirmCallable: vi.fn(),
  /** The ordered log of the calls that matter: the carrier and the close. */
  calls: [] as string[],
}));

vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: () => true,
}));

vi.mock("@/hooks/useAuthorization", () => ({
  isPermissionDenied: () => false,
  useAuthorization: () => ({
    canQuery: true,
    warehouseIds: ["wh_tehuacan_2"],
    hasAnyRole: () => false,
  }),
}));

vi.mock("@/lib/firebase", () => ({ db: {}, storage: {} }));

vi.mock("@/hooks/useOcr", () => ({
  useOcr: () => ({
    runOcr: vi.fn(),
    loading: false,
    result: null,
    error: null,
    clear: vi.fn(),
  }),
}));

vi.mock("@/context/CatalogosContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/context/CatalogosContext")>();
  return {
    ...actual,
    useOptionalCatalogosContext: () => ({
      catalogoProductos: [],
      catalogoProveedores: [],
      catalogoConversiones: [],
      catalogoAlmacenes: [
        {
          id: "wh_tehuacan_2",
          nombre: "Tehuacan-2",
          ubicacion: "",
          responsable: "",
          activo: true,
          creadoEn: "",
        },
      ],
      catalogosLoading: false,
      catalogosError: null,
    }),
  };
});

vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    conversions: { getAll: vi.fn().mockResolvedValue({ data: [] }) },
    shipments: {
      getByWarehouse: mocks.getByWarehouse,
      createShipment: mocks.createShipment,
      update: mocks.update,
      scanPallet: mocks.scanPallet,
      saveEvidence: mocks.saveEvidence,
    },
    pallets: {
      getByQR: mocks.getPalletByQR,
      getByWarehouse: mocks.getPalletsByWarehouse,
    },
    lotesCaducidades: {
      getByProduct: mocks.getLotsByProduct,
    },
  }),
}));

vi.mock("@/services/shipmentEvidence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/shipmentEvidence")>();
  return { ...actual, uploadShipmentEvidence: mocks.uploadShipmentEvidence };
});

// The confirmation callable is the only boundary that is faked: the screen
// runs its real close sequence around it.
vi.mock("firebase/functions", () => ({
  getFunctions: () => ({}),
  httpsCallable: (...args: unknown[]) => mocks.httpsCallable(...args),
}));

const ORG_ID = "org_exepa_001";
const SHIPMENT_WAREHOUSE_ID = "wh_tehuacan_2";
const SHIPMENT_ID = "shipment-carrier-1";
const CARRIER = "SAICAM";

const evidencePath = (name: string) =>
  `organizations/${ORG_ID}/warehouses/${SHIPMENT_WAREHOUSE_ID}/shipments/${SHIPMENT_ID}/evidence/${name}`;

/** The evidence the production shipment stores: EVERY slot but the carrier. */
const EVIDENCE_WITHOUT_CARRIER = {
  loadedTrailer: [evidencePath("loaded-one.jpg")],
  trailerBox: evidencePath("trailer-box.jpg"),
  internalSeal: evidencePath("internal-seal.jpg"),
  externalSeal: evidencePath("external-seal.jpg"),
  signedDocument: evidencePath("signed-document.jpg"),
  invoice: evidencePath("invoice.jpg"),
};

const shipmentDoc = (overrides: Record<string, unknown> = {}) => ({
  id: SHIPMENT_ID,
  folio: "EMB-QA-20261129",
  cliente: "Cliente QA",
  bodega: "Tehuacan-2",
  warehouseId: SHIPMENT_WAREHOUSE_ID,
  lines: [
    {
      productId: "CB0401",
      quantity: 1,
      unit: "cajas",
      palletsScanned: ["TQR-zwecewem-001"],
      requestedBoxes: 1,
    },
  ],
  tarimasEscaneadas: [
    { id: "TQR-zwecewem-001", productoNombre: "CB0401", timestamp: "10:00", cajas: 1 },
  ],
  evidencePhotos: EVIDENCE_WITHOUT_CARRIER,
  status: "IN_PROGRESS",
  paso: 3,
  fechaCreacion: "2026-11-29",
  ...overrides,
});

function seedShipment(overrides: Record<string, unknown> = {}) {
  mocks.getByWarehouse.mockImplementation((warehouseId: string) =>
    Promise.resolve(warehouseId === SHIPMENT_WAREHOUSE_ID ? [shipmentDoc(overrides)] : []),
  );
}

function renderScreen() {
  return render(
    <Embarques catalogoProductos={[]} catalogoProveedores={[]} catalogoConversiones={[]} />,
  );
}

/** The transportista field of the evidence step. */
function carrierInput(): HTMLInputElement {
  const input = screen.getByPlaceholderText("Buscar transportista registrado…");
  return input as HTMLInputElement;
}

async function openShipment(user: ReturnType<typeof userEvent.setup>) {
  renderScreen();
  await user.click(await screen.findByRole("button", { name: /Continuar/ }));
  await screen.findByPlaceholderText("Buscar transportista registrado…");
}

/** The operator types the carrier and asks to close the shipment. */
async function typeCarrierAndClose(user: ReturnType<typeof userEvent.setup>) {
  await user.type(carrierInput(), CARRIER);
  const closeButton = await screen.findByRole("button", { name: /Cerrar embarque/ });
  await waitFor(() => expect(closeButton).toBeEnabled());
  await user.click(closeButton);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.calls.length = 0;
  seedShipment();
  mocks.update.mockResolvedValue(undefined);
  mocks.scanPallet.mockResolvedValue({});
  mocks.saveEvidence.mockImplementation(async () => {
    mocks.calls.push("saveEvidence");
  });
  mocks.httpsCallable.mockReturnValue(mocks.confirmCallable);
  mocks.confirmCallable.mockImplementation(async () => {
    mocks.calls.push("confirm");
    return { data: { shipmentId: SHIPMENT_ID, status: "COMPLETED" } };
  });
  mocks.getLotsByProduct.mockResolvedValue([]);
  mocks.getPalletByQR.mockResolvedValue(null);
  mocks.getPalletsByWarehouse.mockResolvedValue([]);
  mocks.uploadShipmentEvidence.mockImplementation(
    async (
      _storage: unknown,
      _organizationId: string,
      warehouseId: string,
      shipmentId: string,
      slot: string,
    ) =>
      `organizations/org_exepa_001/warehouses/${warehouseId}/shipments/${shipmentId}/evidence/${slot}.jpg`,
  );
});

describe("Embarques carrier evidence registration", () => {
  it("persists the carrier through the evidence callable before the close is issued", async () => {
    const user = userEvent.setup();
    await openShipment(user);

    await typeCarrierAndClose(user);

    // The carrier is written through the callable that owns the evidence.
    await waitFor(() => expect(mocks.saveEvidence).toHaveBeenCalled());
    const [shipmentId, patch, actorUserId, operationId] = mocks.saveEvidence.mock.calls[0] as [
      string,
      Record<string, unknown>,
      string,
      string,
    ];
    expect(shipmentId).toBe(SHIPMENT_ID);
    expect(patch).toEqual({ carrier: CARRIER });
    expect(actorUserId).toBe("user");
    expect(operationId).toMatch(/^op-carrier-/);

    // The close is issued only after the carrier is persisted.
    await waitFor(() => expect(mocks.confirmCallable).toHaveBeenCalled());
    expect(mocks.calls).toContain("saveEvidence");
    expect(mocks.calls.indexOf("saveEvidence")).toBeLessThan(mocks.calls.indexOf("confirm"));
    // The confirmation carries the shipment it closes.
    expect(mocks.httpsCallable).toHaveBeenCalledWith(expect.anything(), "confirm_shipment");
    expect(mocks.confirmCallable).toHaveBeenCalledWith(
      expect.objectContaining({ shipmentId: SHIPMENT_ID }),
    );
  });

  it("does not close the shipment when the carrier cannot be persisted", async () => {
    const user = userEvent.setup();
    mocks.saveEvidence.mockImplementation(async () => {
      mocks.calls.push("saveEvidence");
      throw new Error("FirebaseError: [code=permission-denied] Organization membership required");
    });
    await openShipment(user);

    await typeCarrierAndClose(user);

    // The close is never issued: the backend would reject it anyway.
    await waitFor(() => expect(screen.getByTestId("shipment-close-error")).toBeInTheDocument());
    expect(mocks.confirmCallable).not.toHaveBeenCalled();
    expect(mocks.calls).not.toContain("confirm");
    // The operator reads WHY the close did not happen, next to the button.
    expect(screen.getByTestId("shipment-close-error")).toHaveTextContent(
      "No se pudo cerrar el embarque",
    );
    expect(screen.getByTestId("shipment-close-error")).toHaveTextContent(
      "Organization membership required",
    );
  });

  it("renders the backend rejection next to the close button", async () => {
    const user = userEvent.setup();
    mocks.confirmCallable.mockImplementation(async () => {
      mocks.calls.push("confirm");
      throw new Error("FirebaseError: [code=failed-precondition] Shipment evidence is incomplete");
    });
    await openShipment(user);

    await typeCarrierAndClose(user);

    const closeError = await screen.findByTestId("shipment-close-error");
    // The raw backend reason stays visible: the operator can act on it.
    expect(closeError).toHaveTextContent("Shipment evidence is incomplete");
    expect(closeError).toHaveTextContent("No se pudo cerrar el embarque");
    expect(closeError).toHaveTextContent("Intentá de nuevo");
    // The rejection is also reported in the global banner.
    expect(screen.getByText(/Shipment evidence is incomplete/)).toBeInTheDocument();
  });
});
