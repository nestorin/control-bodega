import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Embarques from "@/screens/Embarques";
import { shipmentEvidenceAcceptedTypes } from "@/services/shipmentEvidence";

/**
 * Regression coverage for the invoice evidence chain of the shipment screen.
 *
 * Production stopped registering the invoice because the browser never sent
 * the callable request: the file reached Cloud Storage and the shipment
 * document kept `evidencePhotos = {}`. The screen was the only place where
 * that whole chain was wired, and nothing asserted it.
 *
 * This test mounts the REAL orchestration (the screen is not mocked at its
 * `onInvoiceUpload` boundary) and asserts the three legs:
 *
 *   1. the file is uploaded to Storage under the shipment's own warehouse;
 *   2. the resulting path is registered with an INCREMENTAL patch that
 *      touches the invoice slot only;
 *   3. the local shipment state carries the invoice, so the operator is no
 *      longer blocked by "falta factura".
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
  uploadBytes: vi.fn(),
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

// The Storage client is the only boundary that is faked: the real
// `uploadShipmentEvidence` runs, so the path under test is the path the
// application actually builds.
vi.mock("firebase/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/storage")>();
  return {
    ...actual,
    ref: (_storage: unknown, path: string) => path,
    uploadBytes: mocks.uploadBytes,
  };
});

// The original module is spread so the helpers the screen imports
// (`shipmentEvidenceAcceptAttribute`, `isPdfFile`, ...) keep working.
vi.mock("@/services/shipmentEvidence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/shipmentEvidence")>();
  return {
    ...actual,
    uploadShipmentEvidence: (...args: Parameters<typeof actual.uploadShipmentEvidence>) => {
      mocks.uploadShipmentEvidence(...args);
      return actual.uploadShipmentEvidence(...args);
    },
  };
});

const ORG_ID = "org_exepa_001";
const SHIPMENT_WAREHOUSE_ID = "wh_tehuacan_2";
const SHIPMENT_ID = "shipment-1";

/** Evidence the shipment already stores: the invoice patch must not touch it. */
const STORED_TRAILER_BOX_PATH = `organizations/${ORG_ID}/warehouses/${SHIPMENT_WAREHOUSE_ID}/shipments/${SHIPMENT_ID}/evidence/trailer-box.jpg`;

const shipmentDoc = (overrides: Record<string, unknown> = {}) => ({
  id: SHIPMENT_ID,
  folio: "EMB-TEST-20261129-A",
  cliente: "Cliente QA",
  bodega: "Tehuacan-2",
  warehouseId: SHIPMENT_WAREHOUSE_ID,
  lines: [{ productId: "CB0401", quantity: 1, unit: "cajas", palletsScanned: [] }],
  tarimasEscaneadas: [],
  evidencePhotos: { trailerBox: STORED_TRAILER_BOX_PATH },
  status: "IN_PROGRESS",
  paso: 1,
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

/** The file picker of the invoice slot. */
function invoiceInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector('input[type="file"]');
  if (!input) throw new Error("The invoice file input was not rendered");
  return input as HTMLInputElement;
}

async function openShipment(user: ReturnType<typeof userEvent.setup>) {
  const view = renderScreen();
  await user.click(await screen.findByRole("button", { name: /Continuar/ }));
  return view;
}

beforeEach(() => {
  vi.clearAllMocks();
  seedShipment();
  mocks.update.mockResolvedValue(undefined);
  mocks.scanPallet.mockResolvedValue({});
  mocks.saveEvidence.mockResolvedValue(undefined);
  mocks.getLotsByProduct.mockResolvedValue([]);
  mocks.getPalletByQR.mockResolvedValue(null);
  mocks.getPalletsByWarehouse.mockResolvedValue([]);
  mocks.uploadBytes.mockResolvedValue({});
  vi.stubGlobal("crypto", {
    randomUUID: () => "00000000-0000-4000-8000-0000000000ff",
    getRandomValues: (array: Uint8Array) => array,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Embarques invoice evidence registration", () => {
  it("registers a JPG invoice through Storage and the evidence callable", async () => {
    const user = userEvent.setup();
    const view = await openShipment(user);

    // The invoice is missing: the operator cannot advance yet.
    expect(screen.getByRole("button", { name: /Continuar a carga/ })).toBeDisabled();
    expect(screen.getByTestId("shipment-missing-requirements")).toHaveTextContent("factura");

    const input = invoiceInput(view.container);
    // The file picker accepts the operator's real file (a JPEG) and the PDF.
    expect(input).toHaveAttribute("accept", "image/jpeg,image/png,image/webp,application/pdf");
    expect(shipmentEvidenceAcceptedTypes("invoice")).toContain("image/jpeg");
    expect(shipmentEvidenceAcceptedTypes("invoice")).toContain("application/pdf");

    const file = new File(["image"], "factura.jpg", { type: "image/jpeg" });
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    // 1. The file is uploaded to Storage under the shipment's own warehouse.
    await waitFor(() => expect(mocks.uploadShipmentEvidence).toHaveBeenCalled());
    expect(mocks.uploadShipmentEvidence).toHaveBeenCalledWith(
      expect.anything(),
      ORG_ID,
      SHIPMENT_WAREHOUSE_ID,
      SHIPMENT_ID,
      "invoice",
      file,
    );

    const expectedPath = `organizations/${ORG_ID}/warehouses/${SHIPMENT_WAREHOUSE_ID}/shipments/${SHIPMENT_ID}/evidence/invoice.jpg`;
    expect(mocks.uploadBytes).toHaveBeenCalledWith(expectedPath, file, {
      contentType: "image/jpeg",
    });

    // 2. The path is registered with an INCREMENTAL patch: only the uploaded
    //    slot is sent, the other slots are never touched.
    await waitFor(() => expect(mocks.saveEvidence).toHaveBeenCalled());
    expect(mocks.saveEvidence).toHaveBeenCalledTimes(1);
    const [persistedShipmentId, patch, actorUserId, operationId] = mocks.saveEvidence.mock
      .calls[0] as [string, Record<string, unknown>, string, string];
    expect(persistedShipmentId).toBe(SHIPMENT_ID);
    expect(patch).toEqual({ invoice: expectedPath });
    expect(Object.keys(patch)).toEqual(["invoice"]);
    // The evidence the shipment already stores is never part of the patch.
    expect(patch).not.toHaveProperty("trailerBox");
    expect(actorUserId).toBe("user");
    expect(operationId).toMatch(/^op-evidence-/);

    // 3. The local shipment state carries the invoice, so the shipment is no
    //    longer blocked by "falta factura".
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Continuar a carga/ })).toBeEnabled(),
    );
    expect(screen.queryByTestId("shipment-missing-requirements")).not.toBeInTheDocument();
    expect(screen.getByText("Factura almacenada como evidencia del embarque.")).toBeInTheDocument();
    // The evidence the shipment already stored survives the registration.
    expect(mocks.saveEvidence.mock.calls[0]?.[1]).toEqual({ invoice: expectedPath });
  });

  it("keeps registering a PDF invoice with its own extension", async () => {
    const user = userEvent.setup();
    const view = await openShipment(user);

    const input = invoiceInput(view.container);
    const file = new File(["%PDF-1.4"], "factura.pdf", { type: "application/pdf" });
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    await waitFor(() => expect(mocks.saveEvidence).toHaveBeenCalled());
    const expectedPath = `organizations/${ORG_ID}/warehouses/${SHIPMENT_WAREHOUSE_ID}/shipments/${SHIPMENT_ID}/evidence/invoice.pdf`;
    expect(mocks.uploadBytes).toHaveBeenCalledWith(expectedPath, file, {
      contentType: "application/pdf",
    });

    const [, patch] = mocks.saveEvidence.mock.calls[0] as [string, Record<string, unknown>];
    expect(patch).toEqual({ invoice: expectedPath });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Continuar a carga/ })).toBeEnabled(),
    );
  });

  it("does not register an invoice the Storage upload rejected", async () => {
    const user = userEvent.setup();
    const view = await openShipment(user);

    const input = invoiceInput(view.container);
    const file = new File(["not-an-image"], "factura.txt", { type: "text/plain" });
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "La factura debe ser una imagen JPG, PNG o WebP o un PDF",
      ),
    );
    expect(mocks.saveEvidence).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Continuar a carga/ })).toBeDisabled();
  });
});
