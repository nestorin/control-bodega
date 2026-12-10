import { describe, expect, it } from "vitest";
import {
  getScreenBackFallback,
  popScreenHistory,
  pushScreenHistory,
} from "@/navigation/screenHistory";

describe("top-level screen history", () => {
  it("ignores repeated screen synchronization and reverses a transition to the previous screen", () => {
    const history = pushScreenHistory(["home", "recepciones"], "recepciones");

    expect(history).toEqual(["home", "recepciones"]);
    expect(popScreenHistory(history, "recepciones")).toEqual({
      screen: "home",
      history: ["home"],
    });
  });

  it("uses a parent screen when a deep-linked screen has no prior navigation entry", () => {
    expect(popScreenHistory(["tarima-detalle"], "tarima-detalle")).toEqual({
      screen: "escanear-qr",
      history: ["escanear-qr"],
    });
    expect(getScreenBackFallback("evidencia-detalle")).toBe("evidencias");
    expect(getScreenBackFallback("unknown-screen")).toBe("home");
  });

  it("treats returning to home as an explicit exit instead of retaining abandoned screens", () => {
    expect(pushScreenHistory(["home", "escanear-qr", "tarima-detalle"], "home")).toEqual([
      "home",
    ]);
  });
});
