/**
 * Fase A — cierre normal: `createOutputPallets` wiring in LabelingBatchContext.
 *
 * Pins three guarantees that the "Crear tarimas de salida" action depends on:
 *  1. the payload is built from the HYDRATED state with the backend's per-line
 *     rule (`assigned - approvedLoss - output`) and the returned balance;
 *  2. server is authoritative: on success only `loadBatchDetail` runs — no
 *     local reducer dispatch (it would double-bump the version);
 *  3. a double click or a retry cannot fire twice: an in-flight guard drops the
 *     second call and a STABLE idempotency key (canonical UUID, same batch +
 *     version) lets a retry replay the stored receipt.
 */
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LabelingBatchProvider, useLabelingBatchContext } from "./LabelingBatchContext";

const mocks = vi.hoisted(() => ({
  createOutputPallets: vi.fn(),
  getLabelingBatchDetail: vi.fn(),
  registerReturn: vi.fn(),
  reconcileLabelingBatch: vi.fn(),
  closeLabelingBatch: vi.fn(),
}));

vi.mock("@/hooks/useLabelingBatchCallables", () => ({
  useLabelingBatchCallables: () => ({
    createOutputPallets: mocks.createOutputPallets,
    getLabelingBatchDetail: mocks.getLabelingBatchDetail,
    registerReturn: mocks.registerReturn,
    reconcileLabelingBatch: mocks.reconcileLabelingBatch,
    closeLabelingBatch: mocks.closeLabelingBatch,
  }),
}));

const TK = "CL0201|QA-HERMES-2212-FINAL|2027-08-31";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// 48 assigned, 48 returned, 0 approved loss, 0 output => difference = 48.
function reconciledState() {
  return {
    currentBatch: { batchId: "ELJCAuylEDJQINsj93ho", status: "reconciling" },
    status: "reconciling",
    version: 6,
    lines: new Map([
      [
        TK,
        {
          lineId: "line-1",
          trackingKey: TK,
          assignedBoxes: 48,
          returnedBoxes: 48,
          approvedLossBoxes: 0,
          outputBoxes: 0,
          pendingBoxes: 0,
        },
      ],
    ]),
    returns: new Map([
      [
        "ret-1",
        {
          id: "ret-1",
          trackingKey: TK,
          receivedBoxes: 48,
          workedBoxes: 0,
          discrepancyId: "",
        },
      ],
    ]),
  };
}

let ctx: any;

function Probe() {
  ctx = useLabelingBatchContext();
  return (
    <>
      <div data-testid="error">{ctx.error ?? "none"}</div>
      <div data-testid="loading">{String(ctx.isLoading)}</div>
      <div data-testid="version">{String(ctx.version)}</div>
    </>
  );
}

function renderProvider(state = reconciledState()) {
  return render(
    <LabelingBatchProvider initialState={state}>
      <Probe />
    </LabelingBatchProvider>,
  );
}

describe("createOutputPallets (Fase A)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createOutputPallets.mockResolvedValue({ idempotent: false, version: 7 });
    mocks.getLabelingBatchDetail.mockResolvedValue({
      batch: { batchId: "ELJCAuylEDJQINsj93ho", status: "reconciling" },
      version: 7,
    });
  });

  it("sends the per-line payload with a canonical stable idempotency key", async () => {
    renderProvider();

    let ok = false;
    await act(async () => {
      ok = await ctx.createOutputPallets();
    });

    expect(ok).toBe(true);
    expect(mocks.createOutputPallets).toHaveBeenCalledTimes(1);
    const payload = mocks.createOutputPallets.mock.calls[0][0];
    expect(payload.batchId).toBe("ELJCAuylEDJQINsj93ho");
    expect(payload.expectedVersion).toBe(6);
    expect(payload.outputs).toEqual([
      {
        trackingKey: TK,
        boxes: 48,
        sourceAllocation: [{ type: "return", refId: "ret-1", boxes: 48 }],
      },
    ]);
    expect(payload.idempotencyKey).toMatch(UUID_V4);
    expect(screen.getByTestId("error")).toHaveTextContent("none");
  });

  it("derives the same idempotency key for the same batch+version", async () => {
    renderProvider();
    await act(async () => {
      await ctx.createOutputPallets();
    });
    const first = mocks.createOutputPallets.mock.calls[0][0].idempotencyKey;

    // Fresh provider, same server state => same key => server replays the
    // stored receipt instead of failing with VERSION_CONFLICT.
    const secondRender = renderProvider();
    await act(async () => {
      await ctx.createOutputPallets();
    });
    const second = mocks.createOutputPallets.mock.calls[1][0].idempotencyKey;

    expect(second).toBe(first);
    secondRender.unmount();
  });

  it("drops a second click while the first call is still in flight", async () => {
    renderProvider();
    let release: (value: unknown) => void = () => {};
    mocks.createOutputPallets.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    let first: Promise<boolean> | undefined;
    let second: boolean | undefined;
    await act(async () => {
      first = ctx.createOutputPallets();
      second = await ctx.createOutputPallets();
    });

    expect(second).toBe(false);
    expect(mocks.createOutputPallets).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("loading")).toHaveTextContent("true");

    await act(async () => {
      release({ idempotent: false, version: 7 });
      await first;
    });

    expect(mocks.createOutputPallets).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("loading")).toHaveTextContent("false");
  });

  it("re-hydrates from the server on success without dispatching locally", async () => {
    renderProvider();

    let ok = false;
    await act(async () => {
      ok = await ctx.createOutputPallets();
    });

    expect(ok).toBe(true);
    expect(mocks.getLabelingBatchDetail).toHaveBeenCalledWith({
      batchId: "ELJCAuylEDJQINsj93ho",
      pageSize: 20,
    });
    expect(mocks.createOutputPallets.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.getLabelingBatchDetail.mock.invocationCallOrder[0],
    );
    // Server version wins; a local dispatch would have bumped it to 7 locally.
    expect(screen.getByTestId("version")).toHaveTextContent("7");
  });

  it("surfaces backend failures and skips the refresh", async () => {
    mocks.createOutputPallets.mockRejectedValueOnce(new Error("Batch is not in progress"));
    renderProvider();

    let ok = true;
    await act(async () => {
      ok = await ctx.createOutputPallets();
    });

    expect(ok).toBe(false);
    expect(screen.getByTestId("error")).toHaveTextContent("Batch is not in progress");
    expect(mocks.getLabelingBatchDetail).not.toHaveBeenCalled();
    expect(screen.getByTestId("version")).toHaveTextContent("6");
    // The guard is released so the operator can retry.
    expect(screen.getByTestId("loading")).toHaveTextContent("false");
  });

  it("refuses to call the backend when the per-line difference is already zero", async () => {
    const state = reconciledState();
    const line = state.lines.get(TK)!;
    line.outputBoxes = 48;
    renderProvider(state);

    let ok = true;
    await act(async () => {
      ok = await ctx.createOutputPallets();
    });

    expect(ok).toBe(false);
    expect(mocks.createOutputPallets).not.toHaveBeenCalled();
    expect(screen.getByTestId("error")).toHaveTextContent("diff ≤ 0");
  });

  it("refuses when the returned balance cannot back the difference", async () => {
    const state = reconciledState();
    state.returns.set("ret-1", { ...state.returns.get("ret-1")!, receivedBoxes: 40 });
    renderProvider(state);

    let ok = true;
    await act(async () => {
      ok = await ctx.createOutputPallets();
    });

    expect(ok).toBe(false);
    expect(mocks.createOutputPallets).not.toHaveBeenCalled();
    expect(screen.getByTestId("error")).toHaveTextContent("returns insuficientes");
  });
});
