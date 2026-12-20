import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LabelingCatalogProvider, useLabelingCatalogContext } from "./LabelingCatalogContext";

const harness = vi.hoisted(() => ({
  palletsGetByWarehouse: vi.fn(),
  palletsGetByQRMatches: vi.fn(),
  transitionLifecycle: vi.fn(),
}));

vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: () => true,
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    pallets: {
      getByWarehouse: harness.palletsGetByWarehouse,
      getByQRMatches: harness.palletsGetByQRMatches,
      transitionLifecycle: harness.transitionLifecycle,
    },
  }),
}));

function Probe() {
  const { catalogosLoading, catalogosError, loadCatalogs, activatePalletForLabeling } =
    useLabelingCatalogContext();
  return (
    <>
      <div data-testid="loading">{String(catalogosLoading)}</div>
      <div data-testid="error">{catalogosError?.message ?? "none"}</div>
      <button onClick={() => loadCatalogs("")}>reload</button>
      <button onClick={() => activatePalletForLabeling("TQR-1")}>activate</button>
    </>
  );
}

describe("LabelingCatalogProvider", () => {
  beforeEach(() => {
    harness.palletsGetByWarehouse.mockReset();
    harness.palletsGetByQRMatches.mockReset();
    harness.transitionLifecycle.mockReset();
  });

  it("never queries an empty warehouse and honors the active warehouse", async () => {
    harness.palletsGetByWarehouse.mockResolvedValue([]);

    const { rerender } = render(
      <LabelingCatalogProvider canQuery warehouseId="">
        <Probe />
      </LabelingCatalogProvider>,
    );
    await waitFor(() =>
      expect(harness.palletsGetByWarehouse).toHaveBeenCalledWith("piloto-1", "IN_LABELING"),
    );

    harness.palletsGetByWarehouse.mockClear();
    rerender(
      <LabelingCatalogProvider canQuery warehouseId="wh_tehuacan_1">
        <Probe />
      </LabelingCatalogProvider>,
    );
    await waitFor(() =>
      expect(harness.palletsGetByWarehouse).toHaveBeenCalledWith("wh_tehuacan_1", "IN_LABELING"),
    );
  });

  it("activates a received pallet through the lifecycle callable and refreshes", async () => {
    harness.palletsGetByWarehouse.mockResolvedValue([]);
    harness.palletsGetByQRMatches.mockResolvedValue([
      { qrIdentifier: "TQR-1", warehouseId: "piloto-1", status: "RECEIVED" },
    ]);
    harness.transitionLifecycle.mockResolvedValue({ status: "IN_LABELING" });

    render(
      <LabelingCatalogProvider canQuery warehouseId="piloto-1">
        <Probe />
      </LabelingCatalogProvider>,
    );
    await waitFor(() => expect(harness.palletsGetByWarehouse).toHaveBeenCalledTimes(1));
    screen.getByRole("button", { name: "activate" }).click();

    await waitFor(() =>
      expect(harness.transitionLifecycle).toHaveBeenCalledWith(
        "TQR-1",
        "piloto-1",
        "RECEIVED",
        "IN_LABELING",
      ),
    );
    await waitFor(() => expect(harness.palletsGetByWarehouse).toHaveBeenCalledTimes(2));
  });

  it("deduplicates a child-triggered request while the provider load is pending", async () => {
    let resolvePallets!: (value: never[]) => void;
    harness.palletsGetByWarehouse.mockReturnValue(
      new Promise((resolve) => {
        resolvePallets = resolve;
      }),
    );

    render(
      <LabelingCatalogProvider canQuery>
        <Probe />
      </LabelingCatalogProvider>,
    );

    await waitFor(() => expect(harness.palletsGetByWarehouse).toHaveBeenCalledTimes(1));
    await act(async () => {
      screen.getByRole("button", { name: "reload" }).click();
      resolvePallets([]);
    });

    expect(screen.getByTestId("loading")).toHaveTextContent("false");
    expect(harness.palletsGetByWarehouse).toHaveBeenCalledTimes(1);
  });

  it("settles loading and records the timeout error without retrying", async () => {
    vi.useFakeTimers();
    harness.palletsGetByWarehouse.mockReturnValue(new Promise(() => {}));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      render(
        <LabelingCatalogProvider canQuery>
          <Probe />
        </LabelingCatalogProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(screen.getByTestId("loading")).toHaveTextContent("false");
      expect(screen.getByTestId("error")).toHaveTextContent("Timeout loading available pallets");
      expect(harness.palletsGetByWarehouse).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
