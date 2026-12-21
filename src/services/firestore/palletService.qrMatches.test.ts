import { describe, expect, it, vi } from "vitest";
import { PalletService, ReceptionService } from "./domainServices";

vi.mock("firebase/functions", () => ({
  getFunctions: vi.fn(),
  httpsCallable: vi.fn(),
}));

describe("PalletService.getByQRMatches", () => {
  it("sends an explicit page size the deployed rules accept, wide enough to spot duplicates", async () => {
    const service = new PalletService({} as never, "org_exepa_001");
    const queryMatches = vi.spyOn(service as any, "collectionGroupQuery").mockResolvedValue([]);
    await service.getByQRMatches("TQR-1-001", ["warehouse-1", "warehouse-2"]);

    expect(queryMatches).toHaveBeenCalledTimes(1);
    const [collection, options] = queryMatches.mock.calls[0] as [
      string,
      { where: Array<[string, string, unknown]>; limit?: number },
    ];
    expect(collection).toBe("pallets");
    expect(options.where).toEqual([
      ["qrIdentifier", "==", "TQR-1-001"],
      ["warehouseId", "in", ["warehouse-1", "warehouse-2"]],
    ]);

    // firestore.rules `isBoundedPalletQuery()` accepts 1..43 on collection-group
    // pallet lists. An omitted limit falls back to baseService's 500 default and
    // Firestore denies the whole query with `permission-denied`.
    expect(options.limit, "an omitted limit falls back to the denied 500 default").toBeTypeOf(
      "number",
    );
    expect(options.limit, "must stay inside the deployed rules bound of 43").toBeLessThanOrEqual(
      43,
    );
    // A limit-one page can never surface a duplicated QR, because every caller
    // branches on `matches.length !== 1`.
    expect(options.limit, "a limit-one page hides duplicated QRs").toBeGreaterThanOrEqual(2);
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
