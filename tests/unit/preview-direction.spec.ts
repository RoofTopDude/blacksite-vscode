import { describe, expect, it } from "vitest";
import {
  describeDirection, framingAt, MAX_CONTROLS, readControls, readFraming, readPreviewDirection, tidyFraming, withControl, withMove, type PreviewControl, type PreviewDirection, type PreviewFraming,
} from "../../src/shared/preview-direction.js";
import { answerForAgent, describeAnswer, readAnswer, type QCardQuestion } from "../../src/shared/questions.js";
import { addRemark, directionOf, setDirection, setText, toggleOption } from "../../src/webview/react/lib/question-form.js";
import { inTurn } from "../../src/webview/react/lib/preview-turns.js";

const wide: PreviewFraming = { at: [0, 2, 8], look: [0, 1, 0], fov: 35 };
const close: PreviewFraming = { at: [1, 1.5, 3], look: [0.5, 1, 0], fov: 50 };
const sun: PreviewControl = { key: "sun", label: "Sun", min: 0, max: 8, value: 3, unit: "x" };

describe("a direction set by hand", () => {
  it("keeps what is well formed and drops the rest", () => {
    expect(readPreviewDirection({
      time: 2.5, extra: 1,
      cameras: [{ shot: " Reveal ", from: wide, to: close, junk: true }, { shot: "Reveal", from: close }, { shot: "Lost", to: close }, { from: { ...wide, fov: 900 } }, null],
      controls: { sun: 4, bad: "5", worse: Infinity },
    })).toEqual({ time: 2.5, cameras: [{ shot: "Reveal", from: wide, to: close }, { from: { ...wide, fov: 120 } }], controls: { sun: 4 } });
  });

  it("is nothing when nothing was set", () => {
    for (const empty of [undefined, null, "x", [], {}, { time: 3 }, { cameras: [], controls: {} }, { cameras: [{ from: { at: [0, 0], look: [0, 0, 0] } }] }]) expect(readPreviewDirection(empty)).toBeUndefined();
    expect(readFraming({ at: [1, 1, 1], look: [1, 1, 1], fov: 30 })).toBeUndefined();
  });

  it("rounds to what can be seen at the scene's own size", () => {
    expect(tidyFraming({ at: [1.23456789, 0, -0.00000001], look: [0, 0, 5.4321987], fov: 34.96 })).toEqual({ at: [1.2346, 0, 0], look: [0, 0, 5.4322], fov: 35 });
    expect(tidyFraming({ at: [1234.56789, 0, 0], look: [0, 0, 0], fov: 35 }).at[0]).toBe(1234.6);
    expect(tidyFraming({ at: [0.0123456, 0, 0], look: [0, 0, 0], fov: 35 }).at[0]).toBeCloseTo(0.012346, 6);
  });

  it("moves from the start to the end gently, and holds still with only a start", () => {
    expect(framingAt({ from: wide, to: close }, 0)).toEqual(wide);
    expect(framingAt({ from: wide, to: close }, 1)).toEqual(close);
    expect(framingAt({ from: wide, to: close }, 0.5)).toEqual({ at: [0.5, 1.75, 5.5], look: [0.25, 1, 0], fov: 42.5 });
    expect(framingAt({ from: wide, to: close }, 0.1).fov).toBeLessThan(wide.fov + (close.fov - wide.fov) * 0.05);
    expect(framingAt({ from: wide }, 0.7)).toBe(wide);
  });

  it("changes one shot or one slider and leaves the others", () => {
    const one = withMove(undefined, "Reveal", { from: wide });
    const both = withMove(withControl(one, sun, 5), "Wide", { from: close });
    expect(both).toEqual({ cameras: [{ shot: "Reveal", from: wide }, { shot: "Wide", from: close }], controls: { sun: 5 } });
    expect(withMove(both, "Reveal", undefined)).toEqual({ cameras: [{ shot: "Wide", from: close }], controls: { sun: 5 } });
    // Back where the scene had it says nothing, and nothing at all is no direction.
    expect(withControl({ controls: { sun: 5 } }, sun, 3)).toBeUndefined();
    expect(withMove(one, "Reveal", undefined)).toBeUndefined();
  });

  it("reads the sliders a scene offers, six at most", () => {
    expect(readControls([{ key: "sun", min: 0, max: 8, value: 30, step: 0.5, unit: "x" }, { key: "none", min: 1, max: 1, value: 1 }, { min: 0, max: 1 }])).toEqual([{ key: "sun", label: "sun", min: 0, max: 8, value: 8, step: 0.5, unit: "x" }]);
    expect(readControls(Array.from({ length: 9 }, (_, i) => ({ key: `c${i}`, min: 0, max: 1, value: 0 })))).toHaveLength(MAX_CONTROLS);
  });

  it("is said in a few words", () => {
    expect(describeDirection({ cameras: [{ shot: "Reveal", from: wide }], controls: { sun: 4.25001 } }, [sun])).toBe("camera set by hand (Reveal), Sun 4.25x");
    expect(describeDirection({ cameras: [{ from: wide }] })).toBe("camera set by hand");
  });
});

describe("a direction in an answer", () => {
  const preview = { type: "script" as const, content: "stage()" };
  const question: QCardQuestion = { question: "Which opening?", options: [{ key: "a", label: "Slow", preview }, { key: "b", label: "Fast", preview }, { key: "c", label: "Neither" }] };
  const open: QCardQuestion = { question: "How should it look?", kind: "text", options: [], preview };
  const set: PreviewDirection = { time: 3, cameras: [{ shot: "Reveal", from: wide }] };

  it("reaches the agent with the option it belongs to and what the numbers mean", () => {
    const answer = readAnswer(question, { keys: ["a"], directions: [{ key: "a", direction: set }, { key: "c", direction: set }, { key: "zzz", direction: set }, { key: "b", direction: {} }] })!;
    expect(answer.directions).toEqual([{ key: "a", direction: set }]);
    expect(answerForAgent(question, answer)).toMatchObject({ setByHand: [{ option: "Slow", ...set }], aboutSetByHand: expect.stringContaining("put them into the source as they are") });
    expect(describeAnswer(question, answer)).toBe("Slow — camera set by hand (Reveal)");
  });

  it("keeps one set on an option that was not chosen, and says whose it is", () => {
    const answer = readAnswer(question, { keys: ["b"], directions: [{ key: "a", direction: set }] })!;
    expect(describeAnswer(question, answer)).toBe("Fast — Slow: camera set by hand (Reveal)");
  });

  it("answers an open question on its own, but does not choose an option", () => {
    expect(readAnswer(open, { keys: [], directions: [{ direction: set }] })).toEqual({ keys: [], directions: [{ direction: set }] });
    expect(readAnswer(question, { keys: [], directions: [{ key: "a", direction: set }] })).toBeNull();
    expect(answerForAgent(question, readAnswer(question, { keys: ["c"] })!)).not.toHaveProperty("aboutSetByHand");
  });

  it("is kept in the form while the rest of the answer changes", () => {
    const begun = setDirection(question, { keys: [] }, "a", set);
    expect(begun).toEqual({ keys: ["a"], directions: [{ key: "a", direction: set }] });
    const changed = setText(addRemark(question, toggleOption(question, begun, "b"), { key: "b", label: "Fast" }, "0:01.0"), ["b"], "Quicker");
    expect(changed).toEqual({ keys: ["b"], text: "Quicker", directions: [{ key: "a", direction: set }] });
    expect(directionOf(changed, "a")).toBe(set);
    expect(directionOf(changed)).toBeUndefined();
    expect(setDirection(question, changed, "a", undefined)).toEqual({ keys: ["b"], text: "Quicker" });
  });
});

describe("scenes taking turns", () => {
  it("starts one after another, and is not held up by one that went away", () => {
    const started: string[] = [];
    const [first, second, third] = ["first", "second", "third"].map((name) => inTurn(() => started.push(name))) as [() => void, () => void, () => void];
    expect(started).toEqual(["first"]);
    second();
    first();
    first();
    expect(started).toEqual(["first", "third"]);
    third();
    inTurn(() => started.push("later"))();
    expect(started).toEqual(["first", "third", "later"]);
  });
});
