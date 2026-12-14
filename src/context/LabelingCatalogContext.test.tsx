import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LabelingCatalogProvider, useLabelingCatalogContext } from "./LabelingCatalogContext";

const harness = vi.hoisted(() => ({
  palletsGetByWarehouse: vi.fn(),
}));

vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: () => true,
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    pallets: { getByWarehouse: harness.palletsGetByWarehouse },
  }),
}));

function Probe() {
  const { catalogosLoading, catalogosError, loadCatalogs } = useLabelingCatalogContext();
  return (
    <>
      <div data-testid="loading">{String(catalogosLoading)}</div>
      <div data-testid="error">{catalogosError?.message ?? "none"}</div>
      <button onClick={() => loadCatalogs("")}>reload</button>
    </>
  );
}

describe("LabelingCatalogProvider", () => {
  beforeEach(() => {
    harness.palletsGetByWarehouse.mockReset();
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
