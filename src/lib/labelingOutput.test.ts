/**
 * Unit tests for the output-pallet payload builders (Fase A, cierre normal).
 *
 * Two contracts are pinned here:
 *  1. the per-LINE rule from the backend (`assigned - approvedLoss - output`),
 *     never a net total across lines;
 *  2. the stable idempotency key, which must be a canonical v4 UUID because
 *     functions/labeling.py validates it with `uuid.UUID(...)`.
 */
import { describe, expect, it } from "vitest";
import {
  buildOutputPalletsPayload,
  computeLineDiff,
  stableOperationKey,
  validateOutputPalletsPayload,
  type MinimalLine,
  type MinimalReturn,
} from "./labelingOutput";

const TK = "CL0201|QA-HERMES-2212-FINAL|2027-08-31";

function line(overrides: Partial<MinimalLine> = {}): MinimalLine {
  return {
    trackingKey: TK,
    assignedBoxes: 48,
    approvedLossBoxes: 0,
    outputBoxes: 0,
    ...overrides,
  };
}

function ret(overrides: Partial<MinimalReturn> = {}): MinimalReturn {
  return {
    id: "ret-1",
    trackingKey: TK,
    receivedBoxes: 48,
    workedBoxes: 0,
    discrepancyId: "",
    ...overrides,
  };
}

function mapOf<T>(key: string, value: T): Map<string, T> {
  return new Map([[key, value]]);
}

describe("computeLineDiff — per-line rule", () => {
  it("computes assigned - approvedLoss - output for a single line", () => {
    expect(computeLineDiff(line())).toBe(48);
    expect(computeLineDiff(line({ approvedLossBoxes: 8 }))).toBe(40);
    expect(computeLineDiff(line({ outputBoxes: 48 }))).toBe(0);
  });

  it("never nets across lines: a closed line stays at 0 next to an open one", () => {
    const closed = computeLineDiff(line({ trackingKey: "A", outputBoxes: 48 }));
    const open = computeLineDiff(line({ trackingKey: "B" }));
    expect(closed).toBe(0);
    expect(open).toBe(48);
    // The sum is NOT used as evidence that any individual line is balanced.
    expect(closed + open).toBe(48);
  });

  it("treats missing quantities as zero instead of NaN", () => {
    expect(computeLineDiff({ trackingKey: TK } as MinimalLine)).toBe(0);
  });
});

describe("buildOutputPalletsPayload", () => {
  it("covers the whole difference from a single returned balance", () => {
    const { outputs, skippedLines, errors } = buildOutputPalletsPayload(
      mapOf(TK, line()),
      mapOf("ret-1", ret()),
    );

    expect(errors).toEqual([]);
    expect(skippedLines).toEqual([]);
    expect(outputs).toEqual([
      {
        trackingKey: TK,
        boxes: 48,
        sourceAllocation: [{ type: "return", refId: "ret-1", boxes: 48 }],
      },
    ]);
  });

  it("subtracts already worked boxes from the available balance", () => {
    const { outputs, errors } = buildOutputPalletsPayload(
      mapOf(TK, line({ outputBoxes: 30 })),
      mapOf("ret-1", ret({ workedBoxes: 30 })),
    );

    expect(errors).toEqual([]);
    // diff = 48 - 0 - 30 = 18, and only 48 - 30 = 18 remain in the return.
    expect(outputs[0].boxes).toBe(18);
    expect(outputs[0].sourceAllocation[0].boxes).toBe(18);
  });

  it("fails when the returns cannot back the difference", () => {
    const { outputs, errors } = buildOutputPalletsPayload(
      mapOf(TK, line()),
      mapOf("ret-1", ret({ receivedBoxes: 40 })),
    );

    expect(outputs).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("returns insuficientes");
    expect(errors[0]).toContain("faltan 8");
  });

  it("splits the allocation greedily across several returns", () => {
    const returns = new Map<string, MinimalReturn>([
      ["ret-1", ret({ id: "ret-1", receivedBoxes: 30 })],
      ["ret-2", ret({ id: "ret-2", receivedBoxes: 30 })],
    ]);

    const { outputs, errors } = buildOutputPalletsPayload(mapOf(TK, line()), returns);

    expect(errors).toEqual([]);
    expect(outputs[0].boxes).toBe(48);
    expect(outputs[0].sourceAllocation).toEqual([
      { type: "return", refId: "ret-1", boxes: 30 },
      { type: "return", refId: "ret-2", boxes: 18 },
    ]);
    expect(outputs[0].sourceAllocation.reduce((sum, a) => sum + a.boxes, 0)).toBe(48);
  });

  it("skips lines whose difference is already zero", () => {
    const { outputs, skippedLines, errors } = buildOutputPalletsPayload(
      mapOf(TK, line({ outputBoxes: 48 })),
      mapOf("ret-1", ret({ workedBoxes: 48 })),
    );

    expect(errors).toEqual([]);
    expect(outputs).toEqual([]);
    expect(skippedLines).toEqual([TK]);
  });

  it("ignores returns that belong to a different line", () => {
    const foreign = ret({ id: "ret-other", trackingKey: "OTHER|LOT|2027-01-01" });

    const { errors } = buildOutputPalletsPayload(mapOf(TK, line()), mapOf("ret-other", foreign));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("faltan 48");
  });

  it("prefers discrepancyId as the source ref and falls back to the doc id", () => {
    const withDiscrepancy = buildOutputPalletsPayload(
      mapOf(TK, line()),
      mapOf("ret-1", ret({ discrepancyId: "disc-9" })),
    );
    expect(withDiscrepancy.outputs[0].sourceAllocation[0].refId).toBe("disc-9");

    const withoutDiscrepancy = buildOutputPalletsPayload(
      mapOf(TK, line()),
      mapOf("ret-1", ret({ discrepancyId: "" })),
    );
    expect(withoutDiscrepancy.outputs[0].sourceAllocation[0].refId).toBe("ret-1");
  });
});

describe("validateOutputPalletsPayload", () => {
  const valid = [
    {
      trackingKey: TK,
      boxes: 48,
      sourceAllocation: [{ type: "return" as const, refId: "ret-1", boxes: 48 }],
    },
  ];

  it("accepts a well-formed payload", () => {
    expect(validateOutputPalletsPayload(valid)).toEqual([]);
  });

  it("rejects an empty payload", () => {
    expect(validateOutputPalletsPayload([])).toHaveLength(1);
  });

  it("rejects allocations that do not add up to the output boxes", () => {
    const bad = [
      {
        trackingKey: TK,
        boxes: 48,
        sourceAllocation: [{ type: "return" as const, refId: "ret-1", boxes: 47 }],
      },
    ];
    const errors = validateOutputPalletsPayload(bad);
    expect(errors.some((e) => e.includes("≠"))).toBe(true);
  });

  it("rejects non-return sources, blank refs and non-positive boxes", () => {
    const bad = [
      {
        trackingKey: TK,
        boxes: 0,
        sourceAllocation: [{ type: "assignment" as any, refId: "", boxes: 0 }],
      },
    ];
    const errors = validateOutputPalletsPayload(bad);
    expect(errors.some((e) => e.includes("boxes debe ser > 0"))).toBe(true);
    expect(errors.some((e) => e.includes('type debe ser "return"'))).toBe(true);
    expect(errors.some((e) => e.includes("refId inválido"))).toBe(true);
    expect(errors.some((e) => e.includes("fuera de rango"))).toBe(true);
  });

  it("enforces the backend caps (50 outputs, 50 allocs each, 200 total)", () => {
    const manyOutputs = Array.from({ length: 51 }, (_, i) => ({
      trackingKey: `tk-${i}`,
      boxes: 1,
      sourceAllocation: [{ type: "return" as const, refId: `ret-${i}`, boxes: 1 }],
    }));
    expect(validateOutputPalletsPayload(manyOutputs).some((e) => e.includes("máx 50"))).toBe(true);

    const manyAllocs = [
      {
        trackingKey: TK,
        boxes: 51,
        sourceAllocation: Array.from({ length: 51 }, (_, i) => ({
          type: "return" as const,
          refId: `ret-${i}`,
          boxes: 1,
        })),
      },
    ];
    expect(
      validateOutputPalletsPayload(manyAllocs).some((e) =>
        e.includes("demasiadas sourceAllocation"),
      ),
    ).toBe(true);
  });
});

describe("stableOperationKey", () => {
  const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it("returns a canonical lowercase v4 UUID (backend validates with uuid.UUID)", async () => {
    const key = await stableOperationKey("createOutputPallets", "ELJCAuylEDJQINsj93ho", 2);
    expect(key).toMatch(UUID_V4);
    expect(key).toBe(key.toLowerCase());
  });

  it("is deterministic for the same operation", async () => {
    const a = await stableOperationKey("createOutputPallets", "batch-1", 2);
    const b = await stableOperationKey("createOutputPallets", "batch-1", 2);
    expect(a).toBe(b);
  });

  it("changes with scope, batch and version", async () => {
    const base = await stableOperationKey("createOutputPallets", "batch-1", 2);
    expect(await stableOperationKey("closeBatch", "batch-1", 2)).not.toBe(base);
    expect(await stableOperationKey("createOutputPallets", "batch-2", 2)).not.toBe(base);
    expect(await stableOperationKey("createOutputPallets", "batch-1", 3)).not.toBe(base);
  });

  it("stays a valid UUID when WebCrypto is unavailable", async () => {
    const original = globalThis.crypto;
    try {
      Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
      const key = await stableOperationKey("createOutputPallets", "batch-1", 2);
      expect(key).toMatch(UUID_V4);
      // Still deterministic without WebCrypto.
      expect(await stableOperationKey("createOutputPallets", "batch-1", 2)).toBe(key);
    } finally {
      Object.defineProperty(globalThis, "crypto", { value: original, configurable: true });
    }
  });
});
