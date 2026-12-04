import { describe, expect, it } from "vitest";
import {
  applyReceptionCaptureDefaults,
  receptionCaptureDefaults,
} from "./captureDefaults";

describe("reception capture defaults", () => {
  it("reuses the first persisted capture after resume and preserves explicit per-pallet values", () => {
    const defaults = receptionCaptureDefaults(
      [
        { status: "IN_CAPTURE", lot: "LOT-100", expiryDate: "2027-04-15" },
        { status: "PLANNED" },
      ],
      { lot: "", expiryDate: "" },
    );

    expect(
      applyReceptionCaptureDefaults(
        [
          { lote: "LOT-100", caducidad: "2027-04-15", completed: true },
          { lote: "", caducidad: "", completed: false },
          { lote: "LOT-OVERRIDE", caducidad: "2027-05-01", completed: false },
        ],
        defaults,
      ),
    ).toEqual([
      { lote: "LOT-100", caducidad: "2027-04-15", completed: true },
      { lote: "LOT-100", caducidad: "2027-04-15", completed: false },
      { lote: "LOT-OVERRIDE", caducidad: "2027-05-01", completed: false },
    ]);
  });
});
