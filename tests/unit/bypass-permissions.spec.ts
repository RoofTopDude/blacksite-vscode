/* Bypass permissions. The contract: while it is on nothing waits for an approval, whichever door the
   request comes through; only the user can turn it on; turning it off counts at once; and what
   Blacksite refuses outright stays refused. */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { LocalRuntime } from "@blacksite/local-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentEvent, type ApprovalReviewRequest } from "../../src/agent-session.js";
import { createAutoModeEditProvider, type ApprovalMode } from "../../src/auto-approval-policy.js";
import {
  BYPASS_KEY, bypassEnabled, handBypassToCopy, setBypass, takeBypassForCopy,
} from "../../src/bypass-permissions.js";
import { ChatProvider } from "../../src/chat-provider.js";
import type { EditApprovalRequest } from "../../src/workspace-edit-applier.js";
import { ScriptedProviderSession } from "./helpers/scripted-provider-session.js";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

vi.mock("../../src/workspace-context.js", async (original) => ({
  ...await original<object>(),
  gatherWorkspaceSnapshot: async () => ({ openFiles: [] }),
  buildWorkspaceContextParts: () => ({ sections: [], combined: "all of it", stable: "the stable half", live: "the live half" }),
}));

function memento(initial: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get: (key: string) => values.get(key),
    update: async (key: string, value: unknown) => { if (value === undefined) values.delete(key); else values.set(key, value); },
    keys: () => [...values.keys()],
  } as unknown as vscode.Memento & { values: Map<string, unknown> };
}

afterEach(() => vi.restoreAllMocks());

/** A chat provider with only what the approval paths touch. `setting` is the user's approvalMode. */
function makeChat(options: { on?: boolean; setting?: unknown; workspaceSetting?: unknown; run?: boolean } = {}) {
  const workspaceState = memento(options.on ? { [BYPASS_KEY]: true } : {});
  const posts: Any[] = [];
  const noted: Any[] = [];
  const config = { global: options.setting as unknown };
  vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((() => ({
    get: (_key: string, fallback: unknown) => fallback,
    inspect: () => ({ globalValue: config.global, workspaceValue: options.workspaceSetting }),
    update: async (_key: string, value: unknown) => { config.global = value; },
  })) as Any);
  const queued: unknown[] = [];
  const approveQueued = vi.fn();
  const research = { waiting: 0, allowWaiting: vi.fn(), send: vi.fn(async () => undefined) };
  const chat: Any = Object.create(ChatProvider.prototype);
  Object.assign(chat, {
    _context: { workspaceState }, _pendingApprovals: new Map(), _liveGates: new Map(), _research: research,
    _runner: { signal: undefined }, _liveTurnId: "turn-1", _editApprovalSeq: 0,
    _post: (message: Any) => posts.push(message),
    _runController: {
      gateContext: () => (options.run ? { charter: { allow: [] }, review: () => ({}) } : undefined),
      takePreapproval: () => undefined, observe: () => undefined, queuedApprovals: () => queued, approveQueued,
      service: { noteAutoAllowed: (record: Any) => noted.push(record), deferralGraceMs: () => undefined },
    },
    createContinuationModel: () => { throw new Error("no model may be asked"); },
  });
  return { chat, workspaceState, posts, noted, research, config, queued, approveQueued };
}
const dialog = (answer: string | undefined) => vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(answer as never);

describe("turning it on and off", () => {
  it("asks in a native dialog, and stays off when that is declined", async () => {
    const { chat, workspaceState, posts } = makeChat();
    const asked = dialog(undefined);
    await chat._setApprovalMode("bypass");
    expect(asked).toHaveBeenCalledWith("Bypass permissions in this project?", expect.objectContaining({ modal: true }), "Turn on");
    expect(bypassEnabled(workspaceState)).toBe(false);
    expect(posts.at(-1)).toEqual({ type: "approval_mode", mode: "ask" });
  });

  it("is on for the project once confirmed, and not written to settings", async () => {
    const { chat, workspaceState, posts, config } = makeChat({ setting: "auto" });
    dialog("Turn on");
    await chat._setApprovalMode("bypass");
    expect(workspaceState.values.get(BYPASS_KEY)).toBe(true);
    expect(config.global).toBe("auto");
    expect(posts.at(-1)).toEqual({ type: "approval_mode", mode: "bypass" });
  });

  it("cannot be turned on by a settings file, the user's or a repository's", () => {
    expect(makeChat({ setting: "bypass", workspaceSetting: "bypass" }).chat._approvalMode()).toBe("ask");
  });

  it("goes off with any other choice, even when the setting was already that or cannot be written", async () => {
    const same = makeChat({ on: true, setting: "auto" });
    await same.chat._setApprovalMode("auto");
    expect(same.chat._approvalMode()).toBe("auto");
    expect(same.posts.at(-1)).toEqual({ type: "approval_mode", mode: "auto" });

    const broken = makeChat({ on: true });
    vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((() => ({
      inspect: () => ({}), update: async () => { throw new Error("settings.json has errors"); },
    })) as Any);
    dialog(undefined);
    await broken.chat._setApprovalMode("ask");
    expect(bypassEnabled(broken.workspaceState)).toBe(false);
    expect(broken.posts.at(-1)).toEqual({ type: "approval_mode", mode: "ask" });
  });

  it("allows what was already waiting, and says how many in the dialog", async () => {
    const { chat, research, queued, approveQueued } = makeChat();
    queued.push({ id: "D1" });
    const answers: string[] = [];
    chat._createApprovalPromise("a", "shell_run", "Run x", "write").then((answer: string) => answers.push(answer));
    chat._createApprovalPromise("b", "shell_run", "Run y", "write").then((answer: string) => answers.push(answer));
    research.waiting = 1;
    const asked = dialog("Turn on");
    await chat._setApprovalMode("bypass");
    expect((asked.mock.calls[0] as Any)[1].detail).toContain("The 4 requests waiting for you now will be allowed.");
    expect(answers).toEqual(["allow", "allow"]);
    expect(chat._pendingApprovals.size).toBe(0);
    expect(research.allowWaiting).toHaveBeenCalledTimes(1);
    expect(approveQueued).toHaveBeenCalledTimes(1);
  });

  it("leaves waiting cards alone when declined", async () => {
    const { chat, research } = makeChat();
    void chat._createApprovalPromise("a", "shell_run", "Run x", "write");
    dialog(undefined);
    await chat._setApprovalMode("bypass");
    expect(chat._pendingApprovals.size).toBe(1);
    expect(research.allowWaiting).not.toHaveBeenCalled();
  });
});

describe("what the chat answers while it is on", () => {
  const request = (over: Partial<ApprovalReviewRequest>): ApprovalReviewRequest => ({ toolCallId: "t", category: "command", tier: "write", toolName: "shell_run", description: "Run x", input: {}, ...over }) as ApprovalReviewRequest;

  it("allows everything auto mode never would, without a model call", async () => {
    const { chat } = makeChat({ on: true });
    const review = chat._approvalReviewer();
    for (const over of [{ tier: "destructive" }, { category: "service", tier: "network" }, { category: "sequence" }, { category: "mcp", tier: "destructive" },
      { category: "scope", tier: "scope" }, { category: "edit", toolName: "file_write", input: { path: ".git/config" } }] as Partial<ApprovalReviewRequest>[]) {
      expect(await review(request(over)), JSON.stringify(over)).toMatchObject({ action: "allow", bypassed: true });
    }
    expect(await chat._approvalReviewerBatch()([{ toolCallId: "a" }, { toolCallId: "b" }])).toEqual({});
  });

  it("records what a plan run did unasked, but not its ordinary edits", async () => {
    const { chat, noted } = makeChat({ on: true, run: true });
    const review = chat._approvalReviewer();
    await review(request({ toolName: "file_write", category: "edit", input: { path: "src/a.ts" } }));
    expect(noted).toEqual([]);
    await review(request({ tier: "destructive", description: "Run git push --force" }));
    expect(noted).toEqual([expect.objectContaining({ by: "bypass", description: "Run git push --force" })]);
  });

  it("never raises a card, for an edit or for a gate with no reviewer in front of it", async () => {
    const { chat, posts } = makeChat({ on: true });
    expect(await chat._requestEditApproval({ summary: "s", fileCount: 1 })).toBe("apply");
    expect(await chat._createApprovalPromise("lane:scope:1", "file_edit", "outside the contract", "scope")).toBe("allow");
    expect(posts).toEqual([]);
  });

  it("does not run something for a turn that was already stopped", async () => {
    const { chat } = makeChat({ on: true });
    await expect(chat._createApprovalPromise("a", "shell_run", "Run x", "write", AbortSignal.abort())).rejects.toThrow("Cancelled.");
    chat._runner.signal = AbortSignal.abort();
    expect(await chat._requestEditApproval({ summary: "s", fileCount: 1 })).toBe("reject");
  });

  it("tells the chat's agents that nothing is reviewed, and not a lane that has its own reviewer", async () => {
    const { chat } = makeChat({ on: true });
    Object.assign(chat, {
      _enabledMcpServers: () => [], _buildSkillRoster: () => "", _buildToolchainSummary: () => "",
      _projectsInPlay: () => [""], _projectCommands: { describe: () => "- npm test" },
    });
    const mine = await chat._buildWorkspaceContextBlock();
    expect(mine.live).toContain("How this has been run before");
    expect(mine.live).toContain("Bypass permissions");
    expect(mine.combined).toContain("Bypass permissions");
    expect(mine.stable).not.toContain("Bypass permissions");
    expect((await chat._buildWorkspaceContextBlock(false)).combined).not.toContain("Bypass permissions");
    await setBypass(chat._context.workspaceState, false);
    expect((await chat._buildWorkspaceContextBlock()).combined).not.toContain("Bypass permissions");
  });
});

describe("edits", () => {
  const risky: EditApprovalRequest = { summary: "delete", fileCount: 1, paths: [".git/config"], destructive: true, resourceOperations: 1 };
  async function route(modes: { now: ApprovalMode }, autoApprove = false, signal?: () => AbortSignal | undefined) {
    let options: Any;
    const delegate = { applyEdit: async (_input: unknown, opts: Any) => { options = opts; return { ok: true, path: "a", replacements: 1 }; } };
    const escalate = vi.fn(async () => "reject" as const);
    const onBypassed = vi.fn();
    const provider = createAutoModeEditProvider(delegate as Any, { mode: () => modes.now, escalate, onBypassed, signal });
    await provider.applyEdit({ path: "a", oldString: "x", newString: "y" }, { autoApprove });
    return { options, escalate, onBypassed };
  }

  it("applies a delete of a protected file with no preview and no card, and reports it", async () => {
    const { options, escalate, onBypassed } = await route({ now: "bypass" });
    expect(options.shouldPreview(risky)).toBe(false);
    expect(await options.approvalProvider(risky)).toBe("apply");
    expect(escalate).not.toHaveBeenCalled();
    expect(onBypassed).toHaveBeenCalledWith(risky);
    await options.approvalProvider({ summary: "edit", fileCount: 1, paths: ["src/a.ts"] });
    expect(onBypassed).toHaveBeenCalledTimes(1);
  });

  it("covers the deletes an Allow-all grant leaves out", async () => {
    const { options } = await route({ now: "bypass" }, true);
    expect(await options.approvalProvider(risky)).toBe("apply");
  });

  it("does not apply an edit that only gets its turn after Stop, even once another run has started", async () => {
    let run = new AbortController();
    const { options, escalate, onBypassed } = await route({ now: "bypass" }, false, () => run.signal);
    run.abort();
    run = new AbortController();
    expect(await options.approvalProvider(risky)).toBe("reject");
    expect(escalate).not.toHaveBeenCalled();
    expect(onBypassed).not.toHaveBeenCalled();
  });

  it("goes back to asking for an edit that was still queued when it was turned off", async () => {
    const modes: { now: ApprovalMode } = { now: "bypass" };
    const { options, escalate } = await route(modes);
    modes.now = "ask";
    expect(options.shouldPreview(risky)).toBe(true);
    expect(await options.approvalProvider(risky)).toBe("reject");
    expect(escalate).toHaveBeenCalledTimes(1);
    modes.now = "auto";
    expect(await options.approvalProvider({ summary: "edit", fileCount: 1, paths: ["src/a.ts"] })).toBe("apply");
    expect(await options.approvalProvider(risky)).toBe("reject");
  });
});

describe("an agent with the real command runtime", () => {
  async function run(command: string, args: string[], root: string) {
    const { chat } = makeChat({ on: true });
    const asked = vi.fn(async () => "deny" as const);
    let served = false;
    const session = new AgentSession({
      apiKey: "k", model: "claude-sonnet-4-6", systemPrompt: "s", workspaceRoot: root, provider: "anthropic",
      runtime: new LocalRuntime(root, { deniedCommands: ["curl"] }) as Any,
      context: { workspaceState: { get: () => undefined, update: async () => undefined } } as Any,
      checkpointingEnabled: false, maxIterations: 4, approvalProvider: asked, approvalReviewer: chat._approvalReviewer(),
      memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
      providerTurnSessionFactory: () => new ScriptedProviderSession(() => {
        const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
        if (served) return { text: "done", stopReason: "end_turn", usage };
        served = true;
        return { toolCalls: [{ type: "tool_use", id: "c1", name: "shell_run", input: { command, args } }], stopReason: "tool_use", usage };
      }),
    });
    const events: AgentEvent[] = [];
    for await (const event of session.send("go")) events.push(event);
    return { events, asked, result: events.find((event) => event.type === "tool_call_result") as Any };
  }

  it("runs a command that can't be undone, and says it was not reviewed", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bypass-run-"));
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "a.txt"), "x");
    const { events, asked, result } = await run("rm", ["-rf", "src"], root);
    expect(asked).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: "approval_review", toolCallId: "c1", verdict: "bypassed" }));
    expect(events.some((event) => event.type === "approval_pending")).toBe(false);
    // Without `rm` on this machine the command still got past the gate and failed on its own terms.
    if (result.ok) expect(fs.existsSync(path.join(root, "src"))).toBe(false);
    else expect(JSON.stringify(result.result)).not.toMatch(/denied/i);
  });

  it("still refuses a command the user has blocked", async () => {
    const { events, result } = await run("curl", ["https://example.com"], fs.mkdtempSync(path.join(os.tmpdir(), "bypass-deny-")));
    expect(result.ok).toBe(false);
    expect(events.some((event) => event.type === "approval_review")).toBe(false);
  });
});

describe("an isolated copy", () => {
  it("starts with bypass on once, only in the copy it was handed to, and only for a while", async () => {
    const state = memento();
    const copy = path.join(os.tmpdir(), "worktrees", "repo-1a2b3c");
    await handBypassToCopy(state, copy, 1_000);
    expect(await takeBypassForCopy(state, path.join(os.tmpdir(), "worktrees", "repo-1a2b3cd"), 2_000)).toBe(false);
    expect(await takeBypassForCopy(state, path.dirname(copy), 2_000)).toBe(false);
    expect(await takeBypassForCopy(state, path.join(copy, "packages", "app"), 2_000)).toBe(true);
    expect(await takeBypassForCopy(state, copy, 3_000)).toBe(false);

    await handBypassToCopy(state, copy, 1_000);
    expect(await takeBypassForCopy(state, copy, 1_000 + 31 * 60_000)).toBe(false);
  });
});
