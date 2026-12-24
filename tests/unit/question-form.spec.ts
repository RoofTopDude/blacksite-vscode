import { describe, expect, it } from "vitest";
import { addRemark, currentDraft, draftAnswer, moveKey, startingValue, toggleOption } from "../../src/webview/react/lib/question-form.js";
import type { QCardQuestion } from "../../src/shared/questions.js";

const choose: QCardQuestion = { question: "Q", options: [{ key: "a", label: "A" }, { key: "b", label: "B" }] };

describe("the question form", () => {
  /* A slider and a ranking always show a position, so what is on screen can be sent as it stands. */
  it("treats what is on screen as the answer only where something is shown", () => {
    expect(draftAnswer(choose, null)).toBeNull();
    expect(draftAnswer({ question: "Q", kind: "text", options: [] }, null)).toBeNull();
    expect(draftAnswer({ ...choose, kind: "rank" }, null)).toEqual({ keys: ["a", "b"] });
    expect(draftAnswer({ question: "Q", kind: "scale", options: [], scale: { min: 0, max: 20, step: 1, default: 6 } }, null)).toEqual({ keys: [], value: 6 });
  });

  it("starts a slider in the middle, on a step", () => {
    expect(startingValue({ min: 0, max: 5, step: 2 })).toBe(2);
    expect(startingValue({ min: 0, max: 1, step: 0.05 })).toBe(0.5);
    expect(startingValue({ min: 0, max: 0.3, step: 0.1 })).toBeLessThanOrEqual(0.3);
  });

  it("replaces a single choice, typed words included, and adds to a multiple one", () => {
    const typed = { keys: [], text: "Neither" };
    expect(toggleOption(choose, typed, "a")).toEqual({ keys: ["a"] });
    expect(toggleOption(choose, { keys: ["a"] }, "b")).toEqual({ keys: ["b"] });
    const many = { ...choose, multiSelect: true };
    expect(toggleOption(many, { keys: ["a"], text: "and logs" }, "b")).toEqual({ keys: ["a", "b"], text: "and logs" });
    expect(toggleOption(many, { keys: ["a", "b"] }, "a")).toEqual({ keys: ["b"] });
  });

  /* "Too fast at 0:06" is about what was shown, so it stands beside the pick and outlives it. */
  it("adds remarks about a moment, choosing what is remarked on when nothing is chosen", () => {
    const first = addRemark(choose, { keys: [] }, { key: "a", label: "A" }, "0:06.0 (Orbit)");
    expect(first).toEqual({ keys: ["a"], text: "A at 0:06.0 (Orbit): " });
    const said = { ...first, text: `${first.text}too fast` };
    expect(addRemark(choose, said, { key: "b", label: "B" }, "0:01.0")).toEqual({ keys: ["a"], text: "A at 0:06.0 (Orbit): too fast\nB at 0:01.0: " });
    expect(toggleOption(choose, said, "b")).toEqual({ keys: ["b"], text: said.text });
    expect(addRemark({ question: "Q", kind: "text", options: [] }, { keys: [] }, {}, "0:02.0")).toEqual({ keys: [], text: "At 0:02.0: " });
  });

  it("moves one entry of a ranking and ignores a move to nowhere", () => {
    expect(moveKey(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveKey(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveKey(["a", "b"], 0, 5)).toEqual(["a", "b"]);
  });

  it("keeps the user's draft over the starting position", () => {
    expect(currentDraft({ ...choose, kind: "rank" }, { keys: ["b", "a"] })).toEqual({ keys: ["b", "a"] });
  });
});
