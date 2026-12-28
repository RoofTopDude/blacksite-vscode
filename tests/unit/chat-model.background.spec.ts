import { describe, expect, it } from "vitest";
import { backgroundCallsOf, createChatState, currentActionOf, ensureParentLiveTurn, ensureToolCall, restoreConversation, toolStateClass } from "../../src/webview/react/lib/chat-model";
import { BackgroundJobs, backgroundResultText, describeJob, interruptedText, processEndedText, splitBackground, startedResult } from "../../src/agent/background-jobs.js";
import type { BackgroundJob } from "../../src/agent/background-jobs.js";

const never = (() => ({ next: () => new Promise(() => undefined) })) as never;
function job(run = never): BackgroundJob {
  const { job } = new BackgroundJobs().start({ toolCallId: "tooluse_build", toolName: "shell_run", what: "`npm run build`", purpose: "see whether it compiles", key: "k", editsAtStart: 0, media: [], run });
  return job;
}
const chat = (started: BackgroundJob, note: string) => [
  { role: "user", content: "does it build?" },
  { role: "assistant", content: [{ type: "tool_use", id: "tooluse_build", name: "shell_run", input: { command: "npm", args: ["run", "build"], background: "see whether it compiles" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "tooluse_build", content: JSON.stringify(startedResult(started)) }] },
  { role: "assistant", content: [{ type: "text", text: "Meanwhile." }] },
  { role: "user", content: note },
  { role: "assistant", content: [{ type: "text", text: "It does not compile." }] },
] as never;

describe("background calls in the transcript", () => {
  it("gives a restored row its real result, and shows no message for it", () => {
    const done = job();
    done.outcome = { ok: false, summary: "", block: { type: "tool_result", tool_use_id: "tooluse_build", content: JSON.stringify({ ok: false, exitCode: 2, stdout: "TS2322 in a.ts", error: "Exit code 2" }) } };
    const state = createChatState();
    restoreConversation(state, chat(done, backgroundResultText(done, ["src/a.ts"])));
    expect(state.turns.map((turn) => turn.role)).toEqual(["user", "assistant"]);
    const call = state.turns[1]!.toolCallList[0]!;
    expect(toolStateClass(call)).toBe("fail");
    expect(JSON.stringify(call.result)).toContain("TS2322 in a.ts");
  });

  it("does not leave a call that was cut off looking as if it had worked", () => {
    const cut = job();
    const state = createChatState();
    restoreConversation(state, chat(cut, interruptedText(cut, "The window closed.")));
    expect(toolStateClass(state.turns[1]!.toolCallList[0]!)).toBe("fail");
  });

  it("hides the news that a process ended", () => {
    const state = createChatState();
    restoreConversation(state, chat(job(), processEndedText({ handleId: "proc_1", what: "`npm run dev`", startedAt: 0 }, 1, "")));
    expect(state.turns.map((turn) => turn.role)).toEqual(["user", "assistant"]);
  });

  it("does not take a background call for what the agent is doing now", () => {
    const state = createChatState();
    const turn = ensureParentLiveTurn(state, "t");
    const call = ensureToolCall(state, turn, { toolCallId: "b", toolName: "shell_run", input: {} });
    expect(currentActionOf(turn)?.call.id).toBe("b");
    call.background = { purpose: "" };
    expect(currentActionOf(turn)).toBeNull();
    expect(backgroundCallsOf(turn)).toEqual([call]);
  });
});

describe("the background argument", () => {
  it("takes a reason, a bare yes, and a no", () => {
    expect(splitBackground({ command: "npm", background: "know if it builds" })).toEqual({ input: { command: "npm" }, purpose: "know if it builds" });
    expect(splitBackground({ command: "npm", background: "true" })).toEqual({ input: { command: "npm" }, purpose: "" });
    for (const no of ["", "false", "no", null, undefined]) expect(splitBackground({ background: no })).toEqual({ input: {} });
    const plain = { command: "npm" };
    expect(splitBackground(plain).input).toBe(plain);
  });

  it("names what is running in a few words", () => {
    expect(describeJob("shell_run", { command: "npm", args: ["run", "build"] })).toBe("`npm run build`");
    expect(describeJob("db_run_read_query", { sql: `SELECT ${"x, ".repeat(100)}` }).length).toBeLessThanOrEqual(141);
  });
});

describe("ending a job", () => {
  it("gives up on one that will not stop, and closes its row", async () => {
    const jobs = new BackgroundJobs();
    const { job } = jobs.start({ toolCallId: "c", toolName: "shell_run", what: "x", purpose: "", key: "k", editsAtStart: 0, media: [], run: never });
    job.detached = true;
    await jobs.stop(job, "You stopped it.", 30);
    expect(job.running).toBe(false);
    expect(jobs.takeEvents()).toMatchObject([{ type: "tool_call_result", toolCallId: "c", ok: false }]);
  });
});
