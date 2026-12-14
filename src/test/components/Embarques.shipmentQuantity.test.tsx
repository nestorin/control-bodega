import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Embarques from "@/screens/Embarques";

/**
 * Regression coverage for the declared pallet count of a shipment line.
 *
 * Production documents written by an older client store `lines[].quantity` as
 * a STRING ("1"). The backend compares the value literally and rejects a
 * string, so the count must be READ as a number and PERSISTED as an integer.
 *
 * A count that cannot be read at all (a non-numeric string) is never turned
 * into a plausible one: the line is blocked from completion until the
 * operator declares the real number of pallets.
 */

const mocks = vi.hoisted(() => ({
  getByWarehouse: vi.fn(),
  createShipment: vi.fn(),
  update: vi.fn(),
  scanPallet: vi.fn(),
  splitPallet: vi.fn(),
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
    warehouseIds: ["wh_tehuacan_2"],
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
      splitPallet: mocks.splitPallet,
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
const CANONICAL_QR = "TQR-zwecewem-001";

const COMPLETE_EVIDENCE = {
  loadedTrailer: [
    "organizations/org_exepa_001/warehouses/wh_tehuacan_2/shipments/shipment-1/evidence/loaded.jpg",
  ],
  trailerBox:
    "organizations/org_exepa_001/warehouses/wh_tehuacan_2/shipments/shipment-1/evidence/box.jpg",
  carrier: "Transportista Exepa",
  internalSeal:
    "organizations/org_exepa_001/warehouses/wh_tehuacan_2/shipments/shipment-1/evidence/internal.jpg",
  externalSeal:
    "organizations/org_exepa_001/warehouses/wh_tehuacan_2/shipments/shipment-1/evidence/external.jpg",
  signedDocument:
    "organizations/org_exepa_001/warehouses/wh_tehuacan_2/shipments/shipment-1/evidence/signed.jpg",
  invoice:
    "organizations/org_exepa_001/warehouses/wh_tehuacan_2/shipments/shipment-1/evidence/invoice.jpg",
};

/** A shipment document whose line quantity is the STRING "1", as production stores it. */
const shipmentDoc = (overrides: Record<string, unknown> = {}) => ({
  id: "shipment-1",
  folio: "EMB-TEST-20261128-B",
  cliente: "Cliente QA",
  bodega: "Tehuacan-2",
  warehouseId: SHIPMENT_WAREHOUSE_ID,
  lines: [
    { productId: "CB0401", quantity: "1", unit: "cajas", palletsScanned: [], requestedBoxes: 10 },
  ],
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
  seedShipment();
  mocks.update.mockResolvedValue(undefined);
  mocks.scanPallet.mockResolvedValue({});
  mocks.splitPallet.mockResolvedValue({
    childQrIdentifier: "TQR-SPLIT-CHILD",
    childPalletId: "split-child",
    productId: "CB0401",
    quantity: 4,
  });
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

describe("Embarques shipment line quantity", () => {
  it("creates and scans a child pallet from a strict partial source quantity", async () => {
    const user = userEvent.setup();
    seedShipment({
      lines: [
        { productId: "CB0401", quantity: 1, unit: "cajas", palletsScanned: [], requestedBoxes: 4 },
      ],
    });
    renderScreen();
    await user.click(await screen.findByRole("button", { name: /Continuar/ }));
    await user.click(screen.getByRole("checkbox", { name: /Fraccionar una tarima existente/ }));
    await user.type(screen.getByLabelText("Cajas reales que se tomarán"), "4");
    await user.type(
      screen.getByPlaceholderText("Escanear QR o ingresar ID de tarima…"),
      CANONICAL_QR,
    );
    await user.click(screen.getByRole("button", { name: "Validar" }));

    await waitFor(() =>
      expect(mocks.splitPallet).toHaveBeenCalledWith(
        "shipment-1",
        CANONICAL_QR,
        4,
        expect.any(String),
      ),
    );
    // The split child QR appears in the "QR Detectado" badge
    await waitFor(() => expect(screen.getByText("✓ QR Detectado")).toBeInTheDocument());
    const qrBadge = screen.getByText("✓ QR Detectado").closest("div");
    expect(qrBadge).toHaveTextContent("TQR-SPLIT-CHILD");
    // Also appears in the scanned log list
    expect(screen.getByText("Solicitadas: 4 cajas · Verificadas: 4 cajas")).toBeInTheDocument();
    expect(mocks.scanPallet).not.toHaveBeenCalled();
  });

  it("reuses the pending split operation id after an uncertain callable response", async () => {
    const user = userEvent.setup();
    seedShipment({
      lines: [
        { productId: "CB0401", quantity: 1, unit: "cajas", palletsScanned: [], requestedBoxes: 4 },
      ],
    });
    mocks.splitPallet
      .mockRejectedValueOnce(new Error("network response lost"))
      .mockResolvedValueOnce({
        childQrIdentifier: "TQR-SPLIT-CHILD",
        childPalletId: "split-child",
        productId: "CB0401",
        quantity: 4,
      });
    renderScreen();
    await user.click(await screen.findByRole("button", { name: /Continuar/ }));
    await user.click(screen.getByRole("checkbox", { name: /Fraccionar una tarima existente/ }));
    await user.type(screen.getByLabelText("Cajas reales que se tomarán"), "4");
    const qrInput = screen.getByPlaceholderText("Escanear QR o ingresar ID de tarima…");
    await user.type(qrInput, CANONICAL_QR);
    const validate = screen.getByRole("button", { name: "Validar" });

    await user.click(validate);
    expect(await screen.findByText("network response lost")).toBeInTheDocument();
    await user.click(validate);

    await waitFor(() => expect(mocks.splitPallet).toHaveBeenCalledTimes(2));
    expect(mocks.splitPallet.mock.calls[0]).toEqual(mocks.splitPallet.mock.calls[1]);
    // The split child QR appears in the "QR Detectado" badge
    await waitFor(() => expect(screen.getByText("✓ QR Detectado")).toBeInTheDocument());
    const qrBadge = screen.getByText("✓ QR Detectado").closest("div");
    expect(qrBadge).toHaveTextContent("TQR-SPLIT-CHILD");
  });

  it("reads a stored string quantity as a number and persists it as a number", async () => {
    const user = userEvent.setup();
    renderScreen();

    await user.click(await screen.findByRole("button", { name: /Continuar/ }));

    await user.type(
      screen.getByPlaceholderText("Escanear QR o ingresar ID de tarima…"),
      CANONICAL_QR,
    );
    await user.click(screen.getByRole("button", { name: "Validar" }));

    expect(await screen.findByText(/CB0401 · 10 cajas/)).toBeInTheDocument();
    expect(screen.getByText(/Solicitadas: 10 cajas · Verificadas: 10 cajas/)).toBeInTheDocument();

    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    const payload = mocks.update.mock.calls.at(-1)?.[1] as {
      lines: Array<{ productId: string; quantity: unknown }>;
    };
    // The string "1" stored in the document is read as the number 1...
    expect(payload.lines[0].quantity).toBe(1);
    expect(typeof payload.lines[0].quantity).toBe("number");
    // ...and the next write never sends the string back.
    expect(payload.lines[0].quantity).not.toBe("1");
  });

  it("advances a fully scanned Firestore shipment from loading to evidence", async () => {
    const user = userEvent.setup();
    seedShipment({
      lines: [
        {
          productId: "CB0401",
          quantity: 1,
          unit: "cajas",
          palletsScanned: [CANONICAL_QR],
          requestedBoxes: 10,
        },
      ],
      tarimasEscaneadas: [
        {
          id: CANONICAL_QR,
          productoNombre: "CB0401",
          timestamp: "10:00",
          cajas: 10,
        },
      ],
    });
    renderScreen();

    await user.click(await screen.findByRole("button", { name: /Continuar/ }));

    const closeLoading = await screen.findByRole("button", {
      name: "Cerrar carga del embarque",
    });
    await user.click(closeLoading);

    expect(await screen.findByText("Evidencia del embarque")).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith(
        "shipment-1",
        expect.objectContaining({ paso: 3 }),
        "user",
        expect.stringMatching(/^op-/),
      ),
    );
  });

  it("keeps a numeric string quantity completable", async () => {
    const user = userEvent.setup();
    seedShipment({
      paso: 3,
      evidencePhotos: COMPLETE_EVIDENCE,
      lines: [
        {
          productId: "CB0401",
          quantity: "1",
          unit: "cajas",
          palletsScanned: [],
          requestedBoxes: 1,
        },
      ],
    });
    renderScreen();

    await user.click(await screen.findByRole("button", { name: /Continuar/ }));

    expect(await screen.findByRole("button", { name: "Cerrar embarque" })).toBeEnabled();
    expect(screen.queryByTestId("shipment-count-missing")).not.toBeInTheDocument();
  });

  it("blocks the completion of a line whose stored count cannot be read", async () => {
    const user = userEvent.setup();
    seedShipment({
      paso: 3,
      evidencePhotos: COMPLETE_EVIDENCE,
      lines: [
        {
          productId: "CB0401",
          quantity: "no legible",
          unit: "cajas",
          palletsScanned: [],
          requestedBoxes: 1,
        },
      ],
    });
    renderScreen();

    await user.click(await screen.findByRole("button", { name: /Continuar/ }));

    expect(await screen.findByRole("button", { name: "Cerrar embarque" })).toBeDisabled();
    expect(screen.getByTestId("shipment-count-missing")).toBeInTheDocument();
    expect(screen.getByText(/no declaran una cantidad de tarimas válida/)).toBeInTheDocument();
  });

  it("shows missing requested boxes instead of substituting the commercial quantity", async () => {
    const user = userEvent.setup();
    seedShipment({
      lines: [
        {
          productId: "CB0401",
          quantity: 1,
          unit: "piezas",
          cantidad: 120,
          palletsScanned: [],
          requestedBoxes: undefined,
        },
      ],
    });
    renderScreen();

    await user.click(await screen.findByRole("button", { name: /Continuar/ }));

    expect(await screen.findByText(/Solicitadas: — cajas/)).toBeInTheDocument();
    expect(screen.getByText(/Cantidad solicitada no definida/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /faltan cantidades/ })).toBeDisabled();
  });

  it("aggregates duplicate product lines into one requested-versus-scanned total", async () => {
    const user = userEvent.setup();
    seedShipment({
      lines: [
        { productId: "CB0401", quantity: 1, unit: "cajas", palletsScanned: [], requestedBoxes: 20 },
        { productId: "CB0401", quantity: 1, unit: "cajas", palletsScanned: [], requestedBoxes: 30 },
      ],
      tarimasEscaneadas: [
        {
          id: "pallet-a",
          productoId: "CB0401",
          productoNombre: "CB0401",
          timestamp: "10:00",
          cajas: 20,
        },
        {
          id: "pallet-b",
          productoId: "CB0401",
          productoNombre: "CB0401",
          timestamp: "10:01",
          cajas: 30,
        },
      ],
    });
    renderScreen();

    await user.click(await screen.findByRole("button", { name: /Continuar/ }));

    expect(await screen.findByText(/Solicitadas: 50 cajas/)).toBeInTheDocument();
    expect(screen.getByText(/Verificadas: 50 cajas/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cerrar carga del embarque" })).toBeEnabled();
  });

  it("assigns repeated-product scans once each within declared line capacity", async () => {
    const user = userEvent.setup();
    const secondQr = "TQR-second-001";
    const thirdQr = "TQR-third-001";
    seedShipment({
      lines: [
        { productId: "CB0401", quantity: 1, unit: "cajas", palletsScanned: [], requestedBoxes: 10 },
        { productId: "CB0401", quantity: 2, unit: "cajas", palletsScanned: [], requestedBoxes: 30 },
      ],
      tarimasEscaneadas: [],
    });
    mocks.getPalletByQR.mockImplementation((qr: string, warehouseIds: string[]) =>
      Promise.resolve(
        warehouseIds.includes(SHIPMENT_WAREHOUSE_ID) &&
          [CANONICAL_QR, secondQr, thirdQr].includes(qr)
          ? { ...palletDoc, qrIdentifier: qr, quantity: qr === secondQr ? 20 : 10 }
          : null,
      ),
    );
    renderScreen();
    await user.click(await screen.findByRole("button", { name: /Continuar/ }));

    const input = screen.getByPlaceholderText("Escanear QR o ingresar ID de tarima…");
    for (const [index, qr] of [CANONICAL_QR, secondQr, thirdQr].entries()) {
      await user.type(input, qr);
      await user.click(screen.getByRole("button", { name: "Validar" }));
      await waitFor(() => expect(mocks.scanPallet).toHaveBeenCalledTimes(index + 1));
      await waitFor(() => expect(mocks.update).toHaveBeenCalled());
      await user.clear(input);
    }

    const persisted = mocks.update.mock.calls.at(-1)?.[1] as {
      lines: Array<{
        productId: string;
        quantity: number;
        requestedBoxes: number;
        palletsScanned: string[];
      }>;
    };
    expect(persisted.lines.map((line) => line.palletsScanned)).toEqual([
      [CANONICAL_QR],
      [secondQr, thirdQr],
    ]);
    expect(persisted.lines.reduce((sum, line) => sum + line.palletsScanned.length, 0)).toBe(3);
    expect(await screen.findByText(/Solicitadas: 40 cajas/)).toBeInTheDocument();
    expect(screen.getByText(/Verificadas: 40 cajas/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cerrar carga del embarque" })).toBeEnabled();
  });

  it("lets the operator declare the missing count and then close the shipment", async () => {
    const user = userEvent.setup();
    seedShipment({
      paso: 3,
      evidencePhotos: COMPLETE_EVIDENCE,
      lines: [
        {
          productId: "CB0401",
          quantity: "no legible",
          unit: "cajas",
          palletsScanned: [],
          requestedBoxes: 1,
        },
      ],
    });
    renderScreen();

    await user.click(await screen.findByRole("button", { name: /Continuar/ }));

    const banner = await screen.findByTestId("shipment-count-missing");
    const countInput = within(banner).getByPlaceholderText("—");
    await user.type(countInput, "2");

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Cerrar embarque" })).toBeEnabled(),
    );
    // The declared count is persisted as an integer.
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    const payload = mocks.update.mock.calls.at(-1)?.[1] as {
      lines: Array<{ quantity: unknown }>;
    };
    expect(payload.lines[0].quantity).toBe(2);
  });
});
