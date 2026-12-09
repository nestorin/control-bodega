import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Embarques from "@/screens/Embarques";

/**
 * Regression coverage for the three layers of warehouse resolution:
 *
 * - PERMISSION: `membership.warehouseIds` (both warehouses are reachable).
 * - WORKING CONTEXT: several warehouses are active, so there is NO default
 *   and the operator MUST choose.
 * - DOCUMENT OWNERSHIP: the shipment belongs to `wh_tehuacan_2` even though
 *   `wh_tehuacan_1` is the first warehouse the operator may access.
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
}));

vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: () => true,
}));

vi.mock("@/hooks/useAuthorization", () => ({
  isPermissionDenied: () => false,
  useAuthorization: () => ({
    canQuery: true,
    warehouseIds: ["wh_tehuacan_1", "wh_tehuacan_2"],
    hasAnyRole: () => false,
  }),
}));

vi.mock("@/lib/firebase", () => ({ db: {}, storage: {} }));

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
          id: "wh_tehuacan_1",
          nombre: "Tehuacan-1",
          ubicacion: "",
          responsable: "",
          activo: true,
          creadoEn: "",
        },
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

const SHIPMENT_WAREHOUSE_ID = "wh_tehuacan_2";
const FIRST_ACCESSIBLE_WAREHOUSE_ID = "wh_tehuacan_1";
const CANONICAL_QR = "TQR-zwecewem-001";

const shipmentDoc = (overrides: Record<string, unknown> = {}) => ({
  id: "shipment-1",
  folio: "EMB-TEST-20261128-B",
  cliente: "Cliente QA",
  bodega: "Tehuacan-2",
  warehouseId: SHIPMENT_WAREHOUSE_ID,
  lines: [{ productId: "CB0401", quantity: 1, unit: "pallet", palletsScanned: [] }],
  tarimasEscaneadas: [],
  evidencePhotos: {},
  status: "IN_PROGRESS",
  paso: 2,
  fechaCreacion: "2026-11-28",
  ...overrides,
});

const palletDoc = {
  id: "pallet-1",
  organizationId: "org_exepa_001",
  warehouseId: SHIPMENT_WAREHOUSE_ID,
  receptionId: "reception-1",
  qrIdentifier: CANONICAL_QR,
  status: "STORED",
  productId: "CB0401",
  quantity: 10,
  unit: "pallet",
};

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

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.removeItem("shipmentPalletPrefill");
  seedShipment();
  mocks.update.mockResolvedValue(undefined);
  mocks.scanPallet.mockResolvedValue({});
  mocks.saveEvidence.mockResolvedValue(undefined);
  mocks.getLotsByProduct.mockResolvedValue([]);
  mocks.getPalletByQR.mockImplementation((qr: string, warehouseIds: string[]) =>
    Promise.resolve(
      qr === CANONICAL_QR && warehouseIds.includes(SHIPMENT_WAREHOUSE_ID) ? palletDoc : null,
    ),
  );
  mocks.getPalletsByWarehouse.mockResolvedValue([palletDoc]);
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

describe("Embarques warehouse ownership", () => {
  it("scans a pallet with the canonical identifier of the shipment's own warehouse", async () => {
    const user = userEvent.setup();
    renderScreen();

    await user.click(await screen.findByRole("button", { name: /Continuar/ }));

    await user.type(
      screen.getByPlaceholderText("Escanear QR o ingresar ID de tarima…"),
      CANONICAL_QR,
    );
    await user.click(screen.getByRole("button", { name: "Validar" }));

    await waitFor(() => expect(mocks.scanPallet).toHaveBeenCalled());
    // The scanned text reaches the pallet lookup verbatim: the backend
    // compares `qrIdentifier` literally.
    expect(mocks.getPalletByQR).toHaveBeenCalledWith(CANONICAL_QR, [SHIPMENT_WAREHOUSE_ID]);
    // The canonical identifier is the one the stock confirmation compares.
    expect(mocks.scanPallet).toHaveBeenCalledWith(
      "shipment-1",
      CANONICAL_QR,
      "CB0401",
      "user",
      expect.any(String),
    );
    expect(mocks.scanPallet).not.toHaveBeenCalledWith(
      "shipment-1",
      "TQR-ZWECEWEM-001",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("keeps the scanned pallet in the shipment lines it is persisted with", async () => {
    const user = userEvent.setup();
    renderScreen();

    await user.click(await screen.findByRole("button", { name: /Continuar/ }));

    await user.type(
      screen.getByPlaceholderText("Escanear QR o ingresar ID de tarima…"),
      CANONICAL_QR,
    );
    await user.click(screen.getByRole("button", { name: "Validar" }));

    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    const payload = mocks.update.mock.calls.at(-1)?.[1] as {
      lines: Array<{ palletsScanned: string[] }>;
    };
    expect(payload.lines[0].palletsScanned).toEqual([CANONICAL_QR]);
  });

  it("rejects a pallet already assigned to another shipment before attempting a scan", async () => {
    const user = userEvent.setup();
    mocks.getPalletByQR.mockResolvedValue({ ...palletDoc, shipmentId: "shipment-other" });
    renderScreen();

    await user.click(await screen.findByRole("button", { name: /Continuar/ }));
    await user.type(
      screen.getByPlaceholderText("Escanear QR o ingresar ID de tarima…"),
      CANONICAL_QR,
    );
    await user.click(screen.getByRole("button", { name: "Validar" }));

    expect(await screen.findByText(/ya está asignada a otro embarque/i)).toBeInTheDocument();
    expect(mocks.scanPallet).not.toHaveBeenCalled();
  });

  it("uploads the shipment evidence into the shipment's own warehouse", async () => {
    const user = userEvent.setup();
    seedShipment({ paso: 3 });
    renderScreen();

    await user.click(await screen.findByRole("button", { name: /Continuar/ }));

    const slotLabel = await screen.findByText("Foto del número de caja del tráiler");
    const input = slotLabel.parentElement?.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["image"], "trailer-box.jpg", { type: "image/jpeg" });

    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    await waitFor(() => expect(mocks.uploadShipmentEvidence).toHaveBeenCalled());
    expect(mocks.uploadShipmentEvidence).toHaveBeenCalledWith(
      expect.anything(),
      "org_exepa_001",
      SHIPMENT_WAREHOUSE_ID,
      "shipment-1",
      "trailerBox",
      file,
    );
    // The screen selector is never the source of the evidence path.
    expect(mocks.uploadShipmentEvidence).not.toHaveBeenCalledWith(
      expect.anything(),
      "org_exepa_001",
      FIRST_ACCESSIBLE_WAREHOUSE_ID,
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("does not guess a warehouse when the working context is ambiguous", async () => {
    const user = userEvent.setup();
    renderScreen();

    await waitFor(() => expect(mocks.getByWarehouse).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole("button", { name: "Nuevo embarque" }));

    expect(mocks.createShipment).not.toHaveBeenCalled();
    expect(screen.getByText(/Selecciona el almacén de salida del embarque/)).toBeInTheDocument();
  });

  it("creates the shipment in the explicitly selected warehouse", async () => {
    const user = userEvent.setup();
    mocks.createShipment.mockResolvedValue({ id: "shipment-new" });
    renderScreen();

    await waitFor(() => expect(mocks.getByWarehouse).toHaveBeenCalledTimes(2));
    await user.selectOptions(screen.getByLabelText("Filtrar por almacén"), SHIPMENT_WAREHOUSE_ID);
    await user.click(screen.getByRole("button", { name: "Nuevo embarque" }));

    await waitFor(() => expect(mocks.createShipment).toHaveBeenCalled());
    expect(mocks.createShipment).toHaveBeenCalledWith(
      expect.objectContaining({ warehouseId: SHIPMENT_WAREHOUSE_ID }),
      "user",
      expect.any(String),
    );
  });

  it("opens an authorized prefilled draft for a labeled pallet without confirming it", async () => {
    window.sessionStorage.setItem(
      "shipmentPalletPrefill",
      JSON.stringify({
        qrIdentifier: CANONICAL_QR,
        productId: "CB0401",
        productName: "Pallet product",
        quantity: 10,
        unit: "cajas",
        warehouseId: SHIPMENT_WAREHOUSE_ID,
      }),
    );
    mocks.createShipment.mockResolvedValue({ id: "shipment-prefilled" });
    renderScreen();

    await waitFor(() => expect(mocks.createShipment).toHaveBeenCalled());
    expect(mocks.createShipment).toHaveBeenCalledWith(
      expect.objectContaining({
        warehouseId: SHIPMENT_WAREHOUSE_ID,
        lines: [expect.objectContaining({ productId: "CB0401", quantity: 1 })],
      }),
      "user",
      expect.any(String),
    );
    expect(mocks.createShipment.mock.calls[0][0]).not.toMatchObject({ status: "COMPLETED" });
    expect(window.sessionStorage.getItem("shipmentPalletPrefill")).toBeNull();
  });
});
