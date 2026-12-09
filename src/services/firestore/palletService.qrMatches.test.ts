import { describe, expect, it, vi } from "vitest";
import { PalletService, ReceptionService } from "./domainServices";

vi.mock("firebase/functions", () => ({
  getFunctions: vi.fn(),
  httpsCallable: vi.fn(),
}));

describe("PalletService.getByQRMatches", () => {
  it("queries exact QR identity within the authorized warehouse scope without limit-one ambiguity", async () => {
    const service = new PalletService({} as never, "org_exepa_001");
    const queryMatches = vi.spyOn(service as any, "collectionGroupQuery").mockResolvedValue([]);
    await service.getByQRMatches("TQR-1-001", ["warehouse-1", "warehouse-2"]);
    expect(queryMatches).toHaveBeenCalledWith("pallets", {
      where: [
        ["qrIdentifier", "==", "TQR-1-001"],
        ["warehouseId", "in", ["warehouse-1", "warehouse-2"]],
      ],
    });
  });

  it("does not query when no authorized warehouse exists", async () => {
    const service = new PalletService({} as never, "org_exepa_001");
    const queryMatches = vi.spyOn(service as any, "collectionGroupQuery");
    await expect(service.getByQRMatches("TQR-1-001", [])).resolves.toEqual([]);
    expect(queryMatches).not.toHaveBeenCalled();
  });
});

describe("PalletService status-only lifecycle", () => {
  it("uses the trusted callable for expected-status transitions", async () => {
    const callable = vi.fn().mockResolvedValue({
      data: { qrIdentifier: "TQR-1-001", warehouseId: "warehouse-1", status: "IN_LABELING" },
    });
    const { httpsCallable } = await import("firebase/functions");
    vi.mocked(httpsCallable).mockReturnValue(callable as never);
    const service = new PalletService({} as never, "org_exepa_001");

    await expect(
      service.transitionLifecycle("TQR-1-001", "warehouse-1", "RECEIVED", "IN_LABELING"),
    ).resolves.toMatchObject({ status: "IN_LABELING" });
    expect(httpsCallable).toHaveBeenCalledWith(undefined, "transition_pallet_lifecycle");
    expect(callable).toHaveBeenCalledWith({
      qrIdentifier: "TQR-1-001",
      warehouseId: "warehouse-1",
      expectedStatus: "RECEIVED",
      targetStatus: "IN_LABELING",
    });
  });
});

describe("ReceptionService.getInProgressByPlannedQr", () => {
  it("queries active reception scope and matches planned QR identifiers exactly", async () => {
    const service = new ReceptionService({} as never, "org_exepa_001");
    const getAll = vi.spyOn(service, "getAll").mockResolvedValue({
      data: [
        { id: "r1", plannedPallets: [{ qrIdentifier: "TQR-1-001" }] },
        { id: "r2", plannedPallets: [{ qrIdentifier: "TQR-1-001-extra" }] },
      ],
      hasMore: false,
    } as never);
    await expect(service.getInProgressByPlannedQr("TQR-1-001", "warehouse-1")).resolves.toEqual([
      { id: "r1", plannedPallets: [{ qrIdentifier: "TQR-1-001" }] },
    ]);
    expect(getAll).toHaveBeenCalledWith({
      where: [
        ["warehouseId", "==", "warehouse-1"],
        ["status", "==", "IN_PROGRESS"],
      ],
      orderBy: null,
    });
  });
});
