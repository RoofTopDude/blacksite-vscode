import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanningStore } from "../../src/planning-store.js";
import { answersIn, parsePlanReview, PlanReview, planReviewSystemPrompt } from "../../src/plans/plan-review.js";
import { communicationPrompt, normalizeCommunication, type Reading } from "../../src/shared/communication.js";

const CTX = { sessionId: "s1" };
let root: string;
let store: PlanningStore;
beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), "plan-review-")); store = new PlanningStore(root); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function plan(): Promise<string> {
  const { planId } = await store.dispatch("create", { title: "Dark mode", summary: "A dark theme", phases: [{ title: "Colours", objective: "Tokens", steps: [{ title: "Pick them" }] }] }, CTX);
  return String(planId);
}
const stored = (planId: string) => store.read().plans.find((entry) => entry.id === planId)!;
const say = (verdict: object): string => JSON.stringify(verdict);

function review(replies: Array<string | Error>, reading: Reading = "intent") {
  const decide = vi.fn(async (_system: string, _user: string) => {
    const reply = replies.shift() ?? replies.at(-1) ?? new Error("nobody there");
    if (reply instanceof Error) throw reply;
    return reply;
  });
  return { decide, review: new PlanReview({ store, model: () => ({ decide }), requests: () => ["Add a dark mode, and make it look great"], answers: () => ["Which? → Blue"], reading: () => reading }) };
}

describe("a finished plan", () => {
  it("is held against the user's own words, and marked when it holds up", async () => {
    const planId = await plan();
    await store.dispatch("docWrite", { planId, title: "Palette", kind: "spec", body: "Slate and amber" }, CTX);
    const { review: reviewer, decide } = review([say({ verdict: "ready", summary: "Covers it.", missing: [], ideas: ["Follow the system setting"] })]);
    expect(await reviewer.ready({ planId }, CTX)).toMatchObject({ ok: true, readyForReview: true, ideas: ["Follow the system setting"] });
    const [, asked] = decide.mock.calls[0]!;
    for (const part of ["Add a dark mode, and make it look great", "Which? → Blue", "Dark mode", "Pick them", "Slate and amber"]) expect(asked).toContain(part);
    expect(stored(planId).ready).toMatchObject({ checkedBy: "reviewer", summary: "Covers it.", open: [] });
    expect(stored(planId).executionApproved).toBe(false);
    await reviewer.ready({ planId }, CTX);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("goes back to its author with what is missing, and to the user after two rounds", async () => {
    const planId = await plan();
    const { review: reviewer } = review(Array.from({ length: 3 }, () => say({ verdict: "revise", summary: "Not yet.", missing: ["Contrast"], ideas: [] })));
    for (let round = 0; round < 2; round++) {
      expect(await reviewer.ready({ planId }, CTX)).toMatchObject({ ok: true, readyForReview: false, missing: ["Contrast"] });
      expect(stored(planId).ready).toBeUndefined();
    }
    expect(await reviewer.ready({ planId }, CTX)).toMatchObject({ readyForReview: true, stillOpen: ["Contrast"] });
    expect(stored(planId).ready!.open).toEqual(["Contrast"]);
  });

  it("loses the mark when it changes, and keeps it through progress and approval", async () => {
    const planId = await plan();
    const ready = say({ verdict: "ready", summary: "", missing: [], ideas: [] });
    const { review: reviewer } = review([ready, ready]);
    await reviewer.ready({ planId }, CTX);
    store.setExecutionApproved(planId, true);
    await store.dispatch("update", { planId, phaseId: "phase-1", stepId: "step-1", stepStatus: "in_progress" }, CTX);
    expect(stored(planId).ready).toBeDefined();
    await store.dispatch("update", { planId, phaseId: "phase-1", phaseObjective: "Tokens and contrast" }, CTX);
    expect(stored(planId).ready).toBeUndefined();
    expect(await reviewer.ready({ planId }, CTX)).toMatchObject({ readyForReview: true });
  });

  it("is checked by its author where no reviewer can be had, and says so", async () => {
    const planId = await plan();
    const { review: reviewer } = review([new Error("chat only"), "not a verdict"]);
    expect(await reviewer.ready({ planId }, CTX)).toMatchObject({ readyForReview: false, userWrote: ["Add a dark mode, and make it look great"] });
    expect(await reviewer.ready({ planId, note: "Read it again; it covers both." }, CTX)).toMatchObject({ readyForReview: true });
    expect(stored(planId).ready).toMatchObject({ checkedBy: "agent", summary: "Read it again; it covers both." });
  });

  it("is not marked when it was changed during the review", async () => {
    const planId = await plan();
    const reviewer = new PlanReview({ store, requests: () => [], answers: () => [], reading: () => "intent", model: () => ({
      decide: async () => { await store.dispatch("update", { planId, title: "Light mode" }, CTX); return say({ verdict: "ready" }); },
    }) });
    expect(await reviewer.ready({ planId }, CTX)).toMatchObject({ ok: false, error: expect.stringContaining("changed while") });
    expect(stored(planId).ready).toBeUndefined();
  });

  it("has to exist", async () => {
    expect(await review([]).review.ready({ planId: "nope" }, CTX)).toMatchObject({ ok: false });
  });
});

describe("the reviewer's verdict", () => {
  it("is read out of whatever surrounds it, and needs a reason to send a plan back", () => {
    expect(parsePlanReview('Sure:\n```json\n{"verdict":"revise","summary":"s","missing":["a",3,""],"ideas":["b"]}\n```')).toEqual({ ready: false, summary: "s", missing: ["a"], ideas: ["b"] });
    expect(parsePlanReview('{"verdict":"revise","missing":[]}')).toMatchObject({ ready: true });
    expect(parsePlanReview("Looks good")).toBeUndefined();
    expect(parsePlanReview('{"verdict":"ready","ideas":["b"]}', "literal")).toMatchObject({ ideas: [] });
  });

  it("goes by how the user wants to be taken", () => {
    const prompts = (["literal", "intent", "beyond"] as const).map(planReviewSystemPrompt);
    expect(new Set(prompts).size).toBe(3);
    expect(prompts[0]).toContain("exactly what they wrote");
  });
});

describe("answers on question cards", () => {
  it("are found in the history", () => {
    expect(answersIn([
      { content: "hi" },
      { content: [{ type: "tool_use", id: "1", name: "question_card" }, { type: "tool_use", id: "2", name: "git_op" }] },
      { content: [{ type: "tool_result", tool_use_id: "1", content: '{"ok":true,"answers":[{"question":"Which?","selectedKeys":["a"],"selectedLabels":["Red"]},{"question":"Why?","text":"Warm"}]}' }, { type: "tool_result", tool_use_id: "2", content: '{"answers":[{"question":"no"}]}' }] },
    ])).toEqual(["Which? → Red", 'Why? → {"text":"Warm"}']);
  });
});

describe("how literally messages are meant", () => {
  it("adds nothing until the user chooses, and only what they chose", () => {
    expect(normalizeCommunication(undefined)).toEqual({ reading: "intent", writing: "balanced" });
    expect(normalizeCommunication({ reading: "wild", writing: "literal" })).toEqual({ reading: "intent", writing: "literal" });
    expect(communicationPrompt({ reading: "intent", writing: "balanced" })).toBe("");
    const literal = communicationPrompt({ reading: "literal", writing: "balanced" });
    expect(literal).toContain("at their word");
    expect(literal.match(/^- /gm)).toHaveLength(1);
  });
});
