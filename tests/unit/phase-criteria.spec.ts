import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PlanningStore, summarizePlanningStateForPrompt } from "../../src/planning-store.js";
import { planIsComplete } from "../../src/plans/plan-recovery.js";
import { atRisk } from "../../src/workspace-context.js";

/* A phase finishes when what the agent can measure is measured, and then waits for the user only for
   what they alone can judge. */

let root: string;
let store: PlanningStore;
const ctx = { sessionId: "chat-1" };
const update = (payload: Record<string, unknown>) => store.dispatch("update", { planId, phaseId: "phase-1", ...payload }, ctx);
let planId = "";

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "criteria-"));
  store = new PlanningStore(root);
  const made = await store.dispatch("create", {
    title: "A short scary game", executionApproved: true,
    phases: [{
      title: "First room", steps: [{ title: "Build it" }, { title: "Tune it" }],
      acceptanceCriteria: ["A session lasts 9 to 12 minutes", "Every room can be walked to"],
      userChecks: ["Was the creature frightening?", "Where did you get bored?"],
    }],
  }, ctx);
  planId = String(made["planId"]);
});
afterEach(() => { store.dispose(); fs.rmSync(root, { recursive: true, force: true }); });

const phase = () => store.read().plans[0]!.phases[0]!;
const both = [{ criterion: "1", met: true, evidence: "three runs: 610, 640 and 655 s" }, { criterion: "every room can be walked to", met: true, evidence: "a script walked all 7" }];

describe("finishing a phase", () => {
  it("is refused while one of its criteria has no result, and saves nothing", async () => {
    await update({ stepId: "step-1", stepStatus: "completed" });
    const refused = await update({ stepId: "step-2", stepStatus: "completed", criteriaResults: both.slice(0, 1) });
    expect(refused).toMatchObject({ ok: false });
    expect(String(refused["error"])).toContain("2. Every room can be walked to");
    expect(String(refused["error"])).not.toContain("1. A session lasts");
    expect(phase().steps[1]!.status).toBe("pending");
    expect(phase().criteriaResults).toBeUndefined();
  });

  it("is refused while one is not met, or has a result without evidence", async () => {
    await update({ stepId: "step-1", stepStatus: "completed" });
    const unmet = await update({ stepId: "step-2", stepStatus: "completed", criteriaResults: [{ ...both[0], met: false, evidence: "it lasted 4 minutes" }, both[1]] });
    expect(String(unmet["error"])).toMatch(/Not met: 1\. .*it lasted 4 minutes/);
    expect(String((await update({ criteriaResults: [{ criterion: "1", met: true, evidence: "" }] }))["error"])).toContain("what you measured");
    expect(String((await update({ criteriaResults: [{ criterion: "looks nice", met: true, evidence: "yes it does" }] }))["error"])).toContain("is not one of the criteria");
  });

  it("then waits for the user, who is asked once the work is there", async () => {
    await update({ stepId: "step-1", stepStatus: "completed" });
    expect(store.unaskedQuestions("chat-1")).toEqual([]);
    const done = await update({ stepId: "step-2", stepStatus: "completed", criteriaResults: both });
    expect(done).toMatchObject({ ok: true, askTheUser: ["Was the creature frightening?", "Where did you get bored?"] });
    expect(store.unaskedQuestions("chat-1")).toHaveLength(1);
    expect(store.unaskedQuestions("another chat")).toEqual([]);
    expect(store.read().plans[0]!.status).toBe("active");
    // Nothing is left for the agent, so a run ends and does not look for more to do.
    expect(planIsComplete(store.read().plans[0]!)).toBe(true);
    expect(summarizePlanningStateForPrompt(root)).toContain("waiting for the user's judgement");
    expect(await store.dispatch("update", { planId, status: "completed" }, ctx)).toMatchObject({ ok: false });

    store.noteQuestions([{ question: "Was the creature frightening?" }, { question: "Something else?" }]);
    expect(store.unaskedQuestions("chat-1")).toEqual([]);
    store.noteQuestions([{ question: "was the creature frightening", answer: "Only the first time" }, { question: "Where did you get bored?", answer: "The cellar" }]);
    expect(phase().criteriaResults?.filter(({ by }) => by === "user").map(({ evidence }) => evidence)).toEqual(["Only the first time", "The cellar"]);
    expect(store.read().plans[0]!.status).toBe("completed");
  });

  it("starts over when the phase is worked on again", async () => {
    await update({ stepId: "step-1", stepStatus: "completed" });
    await update({ stepId: "step-2", stepStatus: "completed", criteriaResults: both });
    store.noteQuestions([{ question: "Was the creature frightening?", answer: "No" }]);
    await update({ addSteps: [{ title: "Make it frightening" }] });
    expect(phase()).toMatchObject({ status: "in_progress" });
    expect(phase().criteriaResults).toBeUndefined();
    expect(await update({ stepId: "step-3", stepStatus: "completed" })).toMatchObject({ ok: false });
  });

  it("is the user's to close from the Plans page", async () => {
    await update({ stepId: "step-1", stepStatus: "completed" });
    await update({ stepId: "step-2", stepStatus: "completed", criteriaResults: both });
    expect(store.setPlanStatus(planId, "completed").plans[0]!.status).toBe("completed");
    expect(store.unaskedQuestions("chat-1")).toEqual([]);
  });

  it("leaves phases finished before this alone", async () => {
    const file = path.join(root, ".blacksite", "planning.json");
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { plans: Array<{ phases: Array<{ status: string; userChecks?: unknown; steps: Array<{ status: string }> }> }> };
    const old = saved.plans[0]!.phases[0]!;
    old.status = "completed";
    delete old.userChecks;
    for (const step of old.steps) step.status = "completed";
    fs.writeFileSync(file, JSON.stringify(saved));
    expect(new PlanningStore(root).read().plans[0]!.status).toBe("completed");
  });
});

describe("work that no commit holds", () => {
  const now = Date.parse("2027-01-01T12:00:00Z");
  it("is mentioned once it has gone on for a while", () => {
    expect(atRisk(31, "2026-12-31T12:00:00Z", now)).toBe(" | 31 changed paths are not committed, last commit 24 hours ago");
    expect(atRisk(1, "2026-12-20T12:00:00Z", now)).toContain("1 changed path is not committed, last commit 12 days ago");
    expect(atRisk(31, "2027-01-01T11:00:00Z", now)).toBe("");
    expect(atRisk(4, undefined, now)).toContain("nothing here has ever been committed");
  });
});
