import { describe, expect, it } from "vitest";
import {
  addQuestionCard, answerQuestionCard, appendText, appendThinking, applyToolResult, createAssistantTurn, createChatState,
  ensureLaneTurn, ensureToolCall, finalizeTurn, type ChatState, type Turn,
} from "../../src/webview/react/lib/chat-model.js";
import { callPhrase, describeWork, pastTense, thoughtOpening, timelineOf } from "../../src/webview/react/lib/activity.js";

function live(): { state: ChatState; turn: Turn } {
  const state = createChatState();
  const turn = createAssistantTurn(state, "t1");
  state.currentLiveTurnId = "t1";
  return { state, turn };
}

let ids = 0;
function run(state: ChatState, turn: Turn, toolName: string, input: Record<string, unknown> = {}, result: unknown = { ok: true }) {
  const id = `call-${++ids}`;
  const call = ensureToolCall(state, turn, { toolCallId: id, toolName, input });
  if (result) applyToolResult(turn, call, result, 5);
  return call;
}

const shape = (turn: Turn) => timelineOf(turn).entries.map((entry) => (entry.kind === "text" ? `“${entry.text}”`
  : entry.kind === "work" ? entry.steps.map((step) => (step.kind === "call" ? step.call.toolName : "thought")).join("+") : entry.kind));

describe("timelineOf", () => {
  it("tells a turn in the order it happened, with the reply on its own", () => {
    const { state, turn } = live();
    appendThinking(turn, "Look first.");
    appendText(turn, "Checking the session code.");
    run(state, turn, "file_read", { path: "src/a.ts" });
    run(state, turn, "file_read", { path: "src/b.ts" });
    appendText(turn, "Now the fix.");
    run(state, turn, "file_edit", { path: "src/a.ts" });
    appendText(turn, "Fixed.");
    finalizeTurn(turn, { status: "complete" });
    expect(shape(turn)).toEqual(["thought", "“Checking the session code.”", "file_read+file_read", "“Now the fix.”", "file_edit"]);
    expect(timelineOf(turn).reply).toBe("Fixed.");
  });

  it("does not call an update a reply when a tool call cut it off", () => {
    const { state, turn } = live();
    appendText(turn, "Looking.");
    run(state, turn, "file_read", { path: "src/a.ts" });
    expect(timelineOf(turn).reply).toBe("");
    expect(shape(turn)).toEqual(["“Looking.”", "file_read"]);
  });

  /* An open question is asked above the composer; showing it in the transcript too would ask twice. */
  it("records a question once it is settled, and leaves an open one to the dock", () => {
    const { state, turn } = live();
    ensureToolCall(state, turn, { toolCallId: "q1", toolName: "question_card", input: {} });
    addQuestionCard(state, turn, "q1", [{ question: "Go?", options: [{ key: "y", label: "Yes" }] }]);
    expect(shape(turn)).toEqual([]);
    answerQuestionCard(turn, "q1", 0, { keys: ["y"] });
    expect(shape(turn)).toEqual(["question"]);
  });

  it("puts a subagent where it was started", () => {
    const { state, turn } = live();
    run(state, turn, "file_read", { path: "src/a.ts" });
    ensureToolCall(state, turn, { toolCallId: "spawn", toolName: "subagent_spawn", input: {} });
    ensureLaneTurn(state, { id: "t1", laneId: "lane-1", parentToolCallId: "spawn", label: "Auditor", task: "audit" });
    run(state, turn, "file_edit", { path: "src/a.ts" });
    expect(shape(turn)).toEqual(["file_read", "lane", "file_edit"]);
  });

  it("keeps the last words of a turn that says nothing else", () => {
    const { turn } = live();
    appendText(turn, "Just an answer.");
    expect(timelineOf(turn)).toEqual({ entries: [], reply: "Just an answer." });
  });
});

describe("wording", () => {
  it("speaks of finished work in the past and of running work in the present", () => {
    const { state, turn } = live();
    const running = run(state, turn, "file_read", { path: "src/deep/auth.ts" }, null);
    expect(callPhrase(running)).toEqual({ verb: "Reading", target: "auth.ts" });
    applyToolResult(turn, running, { ok: true }, 5);
    expect(callPhrase(running)).toEqual({ verb: "Read", target: "auth.ts" });
    expect(pastTense("Finding uses of")).toBe("Found uses of");
    expect(pastTense("Deploy preview")).toBe("Deploy preview");
  });

  it("sums a stretch of work up in one line", () => {
    const { state, turn } = live();
    for (const name of ["a", "b", "c"]) run(state, turn, "file_read", { path: `src/${name}.ts` });
    run(state, turn, "file_edit", { path: "src/a.ts" });
    run(state, turn, "file_edit", { path: "src/b.ts" });
    run(state, turn, "shell_run", { command: "npm", args: ["test"] });
    expect(describeWork(turn.toolCallList)).toBe("Read 3 files, edited a.ts and b.ts, ran npm test");
  });

  it("counts the same file once", () => {
    const { state, turn } = live();
    run(state, turn, "file_read", { path: "src/a.ts" });
    run(state, turn, "file_read", { path: "src/a.ts" });
    expect(describeWork(turn.toolCallList)).toBe("Read a.ts");
  });

  it("opens a thought with its first words, not its markup", () => {
    const { turn } = live();
    appendThinking(turn, "\n\n**Weighing the options**\nmore");
    expect(thoughtOpening(turn.thinkingSegments[0]!)).toBe("Weighing the options");
  });
});
