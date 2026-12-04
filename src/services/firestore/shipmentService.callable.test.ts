import { beforeEach, describe, expect, it, vi } from "vitest";
import { getFunctions, httpsCallable } from "firebase/functions";
import { ShipmentService } from "./domainServices";

/**
 * Regression coverage for the CLIENT LINK that registers shipment evidence.
 *
 * The browser uploads the file to Cloud Storage and then asks the backend to
 * register the resulting path. That second leg is a Firebase callable, and
 * the callable NAME is the contract with the deployed function: a rename on
 * either side silently stops the registration (the shipment keeps
 * `evidencePhotos = {}`) without failing anywhere visible.
 *
 * The test therefore names the callable EXPLICITLY and pins the payload
 * shape, so a rename or a wrong payload breaks the build.
 */

vi.mock("firebase/functions", () => ({
  getFunctions: vi.fn(),
  httpsCallable: vi.fn(),
}));

const ORG_ID = "org_exepa_001";
const SHIPMENT_ID = "shipment-1";
const INVOICE_PATH = `organizations/${ORG_ID}/warehouses/wh_tehuacan_2/shipments/${SHIPMENT_ID}/evidence/invoice.jpg`;

describe("Shipment write services", () => {
  beforeEach(() => vi.clearAllMocks());

  it("registers shipment evidence through the save_shipment_evidence callable", async () => {
    const callable = vi.fn().mockResolvedValue({ data: { idempotent: false } });
    vi.mocked(httpsCallable).mockReturnValue(callable as never);

    await new ShipmentService({} as never, ORG_ID).saveEvidence(
      SHIPMENT_ID,
      { invoice: INVOICE_PATH },
      "operator-1",
      "op-evidence-1",
    );

    // The callable name is the contract: a rename breaks here, not silently
    // in production.
    expect(httpsCallable).toHaveBeenCalledTimes(1);
    expect(getFunctions).toHaveBeenCalled();
    expect(httpsCallable).toHaveBeenCalledWith(undefined, "save_shipment_evidence");
    expect(callable).toHaveBeenCalledWith({
      shipmentId: SHIPMENT_ID,
      evidencePhotos: { invoice: INVOICE_PATH },
      clearEvidence: false,
      evidenceMetadata: {},
      operationId: "op-evidence-1",
    });
  });

  it("pins the soft-delete payload: the slots are cleared, the files stay", async () => {
    const callable = vi.fn().mockResolvedValue({ data: { idempotent: false } });
    vi.mocked(httpsCallable).mockReturnValue(callable as never);

    await new ShipmentService({} as never, ORG_ID).saveEvidence(
      SHIPMENT_ID,
      {},
      "operator-1",
      "op-evidence-3",
      { clearEvidence: true },
    );

    // clearEvidence empties the Firestore map. Nothing in this payload can
    // delete a file from Storage.
    expect(callable).toHaveBeenCalledWith({
      shipmentId: SHIPMENT_ID,
      evidencePhotos: {},
      clearEvidence: true,
      evidenceMetadata: {},
      operationId: "op-evidence-3",
    });
  });

  it("sends the uploaded slot only, so the other evidence slots are never touched", async () => {
    const callable = vi.fn().mockResolvedValue({ data: { idempotent: false } });
    vi.mocked(httpsCallable).mockReturnValue(callable as never);

    await new ShipmentService({} as never, ORG_ID).saveEvidence(
      SHIPMENT_ID,
      { invoice: INVOICE_PATH },
      "operator-1",
      "op-evidence-2",
    );

    const payload = callable.mock.calls[0]?.[0] as {
      shipmentId: string;
      evidencePhotos: Record<string, unknown>;
      operationId: string;
    };
    expect(payload.shipmentId).toBe(SHIPMENT_ID);
    expect(payload.operationId).toBe("op-evidence-2");
    expect(payload.evidencePhotos).toEqual({ invoice: INVOICE_PATH });
    expect(Object.keys(payload.evidencePhotos)).toEqual(["invoice"]);
  });
});
