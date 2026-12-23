/**
 * Regression tests for the "Enviar a Etiquetado" payload.
 *
 * The backend validates every submission against the persisted sourcePallets
 * of each line (palletId, qrIdentifier and boxes must match exactly) and
 * requires a UUID idempotency key. Building the payload from line.lineId and
 * a non-existent top-level line.sourceQr failed with "sourceQr is invalid".
 */
import { renderHook, act } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLabelingBatch } from "@/hooks/useLabelingBatch";

const mocks = vi.hoisted(() => ({
  context: {} as Record<string, any>,
  submit: vi.fn(),
  loadBatchDetail: vi.fn(),
  setError: vi.fn(),
}));

vi.mock("@/context/LabelingBatchContext", () => ({
  useLabelingBatchContext: () => mocks.context,
}));
vi.mock("@/hooks/useLabelingBatchCallables", () => ({
  useLabelingBatchCallables: () => ({ submitLabelingBatchToLabeling: mocks.submit }),
}));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function givenPlannedBatch(line: Record<string, unknown> | null) {
  mocks.context.currentBatch = { batchId: "batch-1", warehouseId: "piloto-1" };
  mocks.context.status = "planned";
  mocks.context.version = 2;
  mocks.context.setError = mocks.setError;
  mocks.context.loadBatchDetail = mocks.loadBatchDetail;
  mocks.context.lines = new Map(
    line ? [[line.trackingKey as string, line]] : [],
  );
  mocks.submit.mockReset().mockResolvedValue({ batchId: "batch-1", version: 3 });
  mocks.loadBatchDetail.mockReset().mockResolvedValue({});
  mocks.setError.mockReset();
}

describe("useLabelingBatch.submitToLabeling", () => {
  beforeEach(() => {
    givenPlannedBatch({
      lineId: "line-1",
      trackingKey: "CL0201|LOT|2027-08-31",
      estimatedBoxes: 48,
      sourcePallets: [{ palletId: "pallet-1", qrIdentifier: "TQR-QA-001", boxes: 48 }],
    });
  });

  it("builds pallets from the persisted sourcePallets, not from line fields", async () => {
    const { result } = renderHook(() => useLabelingBatch());

    await act(async () => {
      await result.current.submitToLabeling();
    });

    expect(mocks.submit).toHaveBeenCalledTimes(1);
    const payload = mocks.submit.mock.calls[0][0];
    expect(payload).toEqual({
      batchId: "batch-1",
      warehouseId: "piloto-1",
      expectedVersion: 2,
      operationId: expect.any(String),
      pallets: [{ palletId: "pallet-1", sourceQr: "TQR-QA-001", confirmedBoxes: 48 }],
    });
    expect(payload.operationId).toMatch(UUID_RE);
    // The pre-fix payload leaked the line id and an empty sourceQr.
    expect(payload.pallets[0].palletId).not.toBe("line-1");
    expect(payload.pallets[0].sourceQr).not.toBe("");
    expect(mocks.loadBatchDetail).toHaveBeenCalledWith("batch-1");
    // Only the intentional error-clear (null) is allowed, never a message.
    expect(mocks.setError).not.toHaveBeenCalledWith(expect.any(String));
  });

  it("reuses the operation id across retries of the same batch version", async () => {
    const { result, rerender } = renderHook(() => useLabelingBatch());

    await act(async () => {
      await result.current.submitToLabeling();
    });
    await act(async () => {
      await result.current.submitToLabeling();
    });

    const first = mocks.submit.mock.calls[0][0].operationId;
    const second = mocks.submit.mock.calls[1][0].operationId;
    expect(first).toBe(second);

    // A new batch version is a new logical submission: fresh operation id.
    mocks.context.version = 3;
    rerender();
    await act(async () => {
      await result.current.submitToLabeling();
    });
    expect(mocks.submit.mock.calls[2][0].operationId).not.toBe(first);
    expect(mocks.submit.mock.calls[2][0].operationId).toMatch(UUID_RE);
  });

  it("refuses to submit a line without persisted pallet identities", async () => {
    givenPlannedBatch({
      lineId: "line-1",
      trackingKey: "CL0201|LOT|2027-08-31",
      estimatedBoxes: 48,
    });
    const { result } = renderHook(() => useLabelingBatch());

    await act(async () => {
      await result.current.submitToLabeling();
    });

    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.setError).toHaveBeenCalledWith(
      "El lote no tiene tarimas con identidad persistida para enviar",
    );
  });

  it("maps every source pallet of a multi-pallet line", async () => {
    givenPlannedBatch({
      lineId: "line-1",
      trackingKey: "CL0201|LOT|2027-08-31",
      estimatedBoxes: 96,
      sourcePallets: [
        { palletId: "pallet-1", qrIdentifier: "TQR-A", boxes: 48 },
        { palletId: "pallet-2", qrIdentifier: "TQR-B", boxes: 48 },
      ],
    });
    const { result } = renderHook(() => useLabelingBatch());

    await act(async () => {
      await result.current.submitToLabeling();
    });

    expect(mocks.submit.mock.calls[0][0].pallets).toEqual([
      { palletId: "pallet-1", sourceQr: "TQR-A", confirmedBoxes: 48 },
      { palletId: "pallet-2", sourceQr: "TQR-B", confirmedBoxes: 48 },
    ]);
  });
});
