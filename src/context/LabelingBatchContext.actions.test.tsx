/**
 * Regression tests for the backend wiring of `registerReturn`,
 * `reconcileBatch` and `closeBatch` in LabelingBatchContext.
 *
 * BUG: the three actions only dispatched local reducer actions and never
 * called Firebase, so returns did not persist, reconcile reverted on reload
 * and close never unlocked the batch. The tests pin the callable contract
 * (normalized payload, no extra fields) and the "server is authoritative"
 * refresh: on success only `loadBatchDetail` runs (the local reducer action
 * must NOT be dispatched or the version double-bumps); on failure nothing is
 * hydrated and the error is surfaced.
 */
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LabelingBatchProvider, useLabelingBatchContext } from "./LabelingBatchContext";

const mocks = vi.hoisted(() => ({
  registerReturn: vi.fn(),
  reconcileLabelingBatch: vi.fn(),
  closeLabelingBatch: vi.fn(),
  getLabelingBatchDetail: vi.fn(),
}));

vi.mock("@/hooks/useLabelingBatchCallables", () => ({
  useLabelingBatchCallables: () => ({
    registerReturn: mocks.registerReturn,
    reconcileLabelingBatch: mocks.reconcileLabelingBatch,
    closeLabelingBatch: mocks.closeLabelingBatch,
    getLabelingBatchDetail: mocks.getLabelingBatchDetail,
  }),
}));

// Reassigned on every provider render, so tests always act on the latest ctx.
let ctx: any;

function Probe() {
  ctx = useLabelingBatchContext();
  return (
    <>
      <div data-testid="error">{ctx.error ?? "none"}</div>
      <div data-testid="version">{String(ctx.version)}</div>
      <div data-testid="returns-size">{String(ctx.returns.size)}</div>
    </>
  );
}

function renderProvider() {
  return render(
    <LabelingBatchProvider
      initialState={{ currentBatch: { batchId: "batch-1" }, status: "in_progress", version: 4 }}
    >
      <Probe />
    </LabelingBatchProvider>,
  );
}

describe("LabelingBatchContext backend actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.registerReturn.mockResolvedValue({ returnId: "ret-1", version: 5 });
    mocks.reconcileLabelingBatch.mockResolvedValue({ batchId: "batch-1", version: 5 });
    mocks.closeLabelingBatch.mockResolvedValue({ batchId: "batch-1", version: 6 });
    mocks.getLabelingBatchDetail.mockResolvedValue({
      batch: { batchId: "batch-1", status: "in_progress" },
      version: 9,
    });
    renderProvider();
  });

  it("registerReturn sends the normalized contract payload", async () => {
    await act(async () => {
      await ctx.registerReturn({
        returnId: "ret-1",
        assignmentId: "assignment-77",
        sourceQr: "TQR-OC123-1",
        receivedBoxes: 12,
        shortageBoxes: 2,
        shortageReason: "damaged_merchandise",
        evidenceRefs: ["ev-1"],
        trackingKey: "CL0201|LOT|2027-08-31",
        actor: "current_user",
        receivedAt: "2026-01-01T00:00:00Z",
        idempotencyKey: "not-a-uuid",
      });
    });

    expect(mocks.registerReturn).toHaveBeenCalledTimes(1);
    // toEqual is exact: returnId, shortageBoxes, evidenceRefs, trackingKey,
    // actor, receivedAt and idempotencyKey are NOT part of the contract, and
    // sourceQr is dropped when a real assignmentId is present.
    expect(mocks.registerReturn).toHaveBeenCalledWith({
      assignmentId: "assignment-77",
      receivedBoxes: 12,
      shortageReason: "damaged_merchandise",
      expectedVersion: 4,
    });
  });

  it("omits an empty shortageReason instead of sending null", async () => {
    await act(async () => {
      await ctx.registerReturn({
        assignmentId: "assignment-77",
        receivedBoxes: 10,
        shortageReason: null,
      });
    });

    expect(mocks.registerReturn).toHaveBeenCalledWith({
      assignmentId: "assignment-77",
      receivedBoxes: 10,
      expectedVersion: 4,
    });
    expect(mocks.registerReturn.mock.calls[0][0]).not.toHaveProperty("shortageReason");
  });

  it("uses sourceQr for synthetic assignment ids and refuses without identity", async () => {
    // No identity at all: must fail before any backend call, on fresh state.
    let ok = true;
    await act(async () => {
      ok = await ctx.registerReturn({ receivedBoxes: 5 });
    });
    expect(ok).toBe(false);
    expect(mocks.registerReturn).not.toHaveBeenCalled();
    expect(screen.getByTestId("error")).toHaveTextContent("identificar la asignación");
    expect(screen.getByTestId("version")).toHaveTextContent("4");

    // Synthetic id minted client-side: identify by the scanned sourceQr.
    await act(async () => {
      ok = await ctx.registerReturn({
        assignmentId: "assign-1700000000000",
        sourceQr: "TQR-OC123-1",
        receivedBoxes: 5,
      });
    });
    expect(ok).toBe(true);
    expect(mocks.registerReturn).toHaveBeenCalledWith({
      sourceQr: "TQR-OC123-1",
      receivedBoxes: 5,
      expectedVersion: 4,
    });
    expect(mocks.registerReturn.mock.calls[0][0]).not.toHaveProperty("assignmentId");
  });

  it("success re-hydrates after the callable and never dispatches locally", async () => {
    let ok = false;
    await act(async () => {
      ok = await ctx.registerReturn({
        assignmentId: "assignment-77",
        receivedBoxes: 12,
      });
    });

    expect(ok).toBe(true);
    expect(mocks.getLabelingBatchDetail).toHaveBeenCalledWith({
      batchId: "batch-1",
      pageSize: 20,
    });
    // Callable strictly before the refresh.
    expect(mocks.registerReturn.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.getLabelingBatchDetail.mock.invocationCallOrder[0],
    );
    // Server version wins and no local REGISTER_RETURN ran: the local action
    // would have added a return entry (double bump / phantom local state).
    expect(screen.getByTestId("version")).toHaveTextContent("9");
    expect(screen.getByTestId("returns-size")).toHaveTextContent("0");
    expect(screen.getByTestId("error")).toHaveTextContent("none");
  });

  it("failure surfaces the message, returns false and skips the refresh", async () => {
    mocks.registerReturn.mockRejectedValueOnce(new Error("Version conflict"));
    let ok = true;
    await act(async () => {
      ok = await ctx.registerReturn({ assignmentId: "assignment-77", receivedBoxes: 12 });
    });

    expect(ok).toBe(false);
    expect(screen.getByTestId("error")).toHaveTextContent("Version conflict");
    expect(mocks.getLabelingBatchDetail).not.toHaveBeenCalled();
    expect(screen.getByTestId("version")).toHaveTextContent("4");
  });

  it("reconcileBatch sends { batchId, expectedVersion } and refreshes on success", async () => {
    let ok = false;
    await act(async () => {
      ok = await ctx.reconcileBatch(4);
    });

    expect(ok).toBe(true);
    expect(mocks.reconcileLabelingBatch).toHaveBeenCalledWith({
      batchId: "batch-1",
      expectedVersion: 4,
    });
    expect(mocks.getLabelingBatchDetail).toHaveBeenCalledWith({
      batchId: "batch-1",
      pageSize: 20,
    });
  });

  it("closeBatch passes the resolution through unchanged with batchId and version", async () => {
    const resolution = {
      type: "with_discrepancy",
      reason: "Merchandise damaged during labeling",
      evidenceRefs: ["ev-1", "ev-2"],
      discrepancyIds: ["disc-1", "disc-2"],
    };
    let ok = false;
    await act(async () => {
      ok = await ctx.closeBatch(resolution, 7);
    });

    expect(ok).toBe(true);
    expect(mocks.closeLabelingBatch).toHaveBeenCalledWith({
      batchId: "batch-1",
      expectedVersion: 7,
      resolution,
    });

    // Failure path: no refresh, error surfaced, false returned.
    mocks.closeLabelingBatch.mockRejectedValueOnce(new Error("Batch is not in reconciling"));
    let failed = true;
    await act(async () => {
      failed = await ctx.closeBatch({ type: "reconciled" }, 7);
    });
    expect(failed).toBe(false);
    expect(screen.getByTestId("error")).toHaveTextContent("Batch is not in reconciling");
    expect(mocks.getLabelingBatchDetail).toHaveBeenCalledTimes(1);
  });
});
