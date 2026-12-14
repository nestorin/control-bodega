import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LabelingCatalogProvider, useLabelingCatalogContext } from "./LabelingCatalogContext";

const harness = vi.hoisted(() => ({
  productsGetAll: vi.fn(),
}));

vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("@/config/featureFlags", () => ({
  isFeatureEnabled: () => true,
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    products: { getAll: harness.productsGetAll },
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
    harness.productsGetAll.mockReset();
  });

  it("deduplicates a child-triggered request while the provider load is pending", async () => {
    let resolveProducts!: (value: { data: never[] }) => void;
    harness.productsGetAll.mockReturnValue(
      new Promise((resolve) => {
        resolveProducts = resolve;
      }),
    );

    render(
      <LabelingCatalogProvider canQuery>
        <Probe />
      </LabelingCatalogProvider>,
    );

    await waitFor(() => expect(harness.productsGetAll).toHaveBeenCalledTimes(1));
    await act(async () => {
      screen.getByRole("button", { name: "reload" }).click();
      resolveProducts({ data: [] });
    });

    expect(screen.getByTestId("loading")).toHaveTextContent("false");
    expect(harness.productsGetAll).toHaveBeenCalledTimes(1);
  });

  it("settles loading and records the timeout error without retrying", async () => {
    vi.useFakeTimers();
    harness.productsGetAll.mockReturnValue(new Promise(() => {}));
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
      expect(screen.getByTestId("error")).toHaveTextContent("Timeout loading eligible products");
      expect(harness.productsGetAll).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
