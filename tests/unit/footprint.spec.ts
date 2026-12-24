import { describe, expect, it } from "vitest";
import { applyToolResult, createAssistantTurn, createChatState, ensureLaneTurn, ensureToolCall, type ChatState, type Turn } from "../../src/webview/react/lib/chat-model.js";
import { footprintOf, pathsOf, splitPath, whereNow } from "../../src/webview/react/lib/footprint.js";

let ids = 0;
function run(state: ChatState, turn: Turn, toolName: string, input: Record<string, unknown>, result: unknown = { ok: true, ...input }) {
  const call = ensureToolCall(state, turn, { toolCallId: `f-${++ids}`, toolName, input });
  if (result) applyToolResult(turn, call, result, 5);
  return call;
}
function live() {
  const state = createChatState();
  const turn = createAssistantTurn(state, "t1");
  state.currentLiveTurnId = "t1";
  return { state, turn };
}
const listed = (folders: ReturnType<typeof footprintOf>["read"]) => folders.map((folder) => `${folder.dir}: ${folder.files.map((file) => file.name).join(" ")}`);

describe("footprintOf", () => {
  it("files what the agent touched by folder, and what it changed apart from what it only read", () => {
    const { state, turn } = live();
    run(state, turn, "file_read", { path: "src/auth/session.ts" });
    run(state, turn, "file_read", { path: "src/auth/refresh.ts" });
    run(state, turn, "file_read", { path: "README.md" });
    run(state, turn, "file_edit", { path: "src/auth/session.ts" });
    const footprint = footprintOf(state);
    expect(listed(footprint.changed)).toEqual(["src/auth: session.ts"]);
    expect(listed(footprint.read)).toEqual([": README.md", "src/auth: refresh.ts"]);
    expect(footprint).toMatchObject({ changedCount: 1, readCount: 2 });
  });

  it("knows a file by its full path and its workspace path", () => {
    const { state, turn } = live();
    run(state, turn, "file_read", { path: "C:\\work\\app\\src\\a.ts" });
    run(state, turn, "file_edit", { path: "src/a.ts" });
    expect(footprintOf(state)).toMatchObject({ changedCount: 1, readCount: 0 });
  });

  it("marks the file being worked in, a subagent's included, until the step is over", () => {
    const { state, turn } = live();
    const lane = ensureLaneTurn(state, { id: "t1", laneId: "lane-1", label: "Reader", task: "read" })!;
    const call = run(state, lane, "file_read", { path: "src/a.ts" }, null);
    expect(footprintOf(state).read[0]!.files[0]).toMatchObject({ name: "a.ts", live: true });
    applyToolResult(lane, call, { ok: true }, 5);
    expect(footprintOf(state).read[0]!.files[0]!.live).toBe(false);
    expect(turn.lanes).toHaveLength(1);
  });

  it("does not claim a file whose read failed", () => {
    const { state, turn } = live();
    run(state, turn, "file_read", { path: "src/missing.ts" }, { ok: false, error: "not found" });
    expect(footprintOf(state).readCount).toBe(0);
  });
});

describe("where the agent is", () => {
  it("names the folder of the running step, and nothing when the step is not about one file", () => {
    const { state, turn } = live();
    run(state, turn, "file_read", { path: "src/auth/a.ts" }, null);
    expect(whereNow(turn)).toBe("src/auth");
    const other = live();
    run(other.state, other.turn, "shell_run", { command: "npm" }, null);
    expect(whereNow(other.turn)).toBe("");
  });

  it("reads the paths of a batch once each", () => {
    const { state, turn } = live();
    const call = run(state, turn, "file_edit_batch", { edits: [{ path: "./a.ts" }, { path: "a.ts" }, { path: "b\\c.ts" }] }, null);
    expect(pathsOf(call)).toEqual(["a.ts", "b/c.ts"]);
    expect(splitPath("a.ts")).toEqual({ name: "a.ts", dir: "" });
  });
});
