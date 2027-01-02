import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentEvent } from "../../src/agent-session.js";
import type { ToolUseBlock } from "@blacksite-agent/llm";
import type { EditProvider, EditResult } from "../../src/diff-edit-service.js";
import { ScriptedProviderSession, type ScriptedTurnFactory } from "./helpers/scripted-provider-session.js";

const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };

function context() {
  const values = new Map<string, unknown>();
  return { workspaceState: { get: <T>(key: string, fallback?: T) => values.has(key) ? values.get(key) as T : fallback, update: async (key: string, value: unknown) => { values.set(key, value); } } };
}

async function eventsFor(
  factory: ScriptedTurnFactory,
  testResult = { ok: true, passed: 3, failed: 0, skipped: 0 },
  lspResult?: Record<string, unknown>,
): Promise<{ events: AgentEvent[]; scripted: ScriptedProviderSession; session: AgentSession }> {
  const scripted = new ScriptedProviderSession(factory);
  const editProvider = { applyEdit: async (input: { path: string }): Promise<EditResult> => ({ ok: true, path: input.path, replacements: 1 }) } as EditProvider;
  const runtime = {
    handleMessage: vi.fn(async (message: { type: string }) => ({ result: message.type === "test.run" ? testResult : { ok: true } })),
  };
  const session = new AgentSession({
    apiKey: "key", model: "claude-sonnet-4-6", systemPrompt: "test", workspaceRoot: "C:/workspace",
    runtime: runtime as any, context: context() as any, provider: "anthropic", maxIterations: 12,
    checkpointingEnabled: false, editProvider, graphProvider: undefined,
    lspProvider: lspResult ? { dispatch: vi.fn(async () => lspResult) } as any : undefined,
    memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
    providerTurnSessionFactory: () => scripted,
  });
  const events: AgentEvent[] = [];
  for await (const event of session.send("make the edit")) events.push(event);
  return { events, scripted, session };
}

const edit: ToolUseBlock = { type: "tool_use", id: "edit", name: "file_edit", input: { path: "src/a.ts", oldString: "a", newString: "b" } };
const test: ToolUseBlock = { type: "tool_use", id: "test", name: "test_run", input: { filter: "a" } };
const diagnostics: ToolUseBlock = { type: "tool_use", id: "diagnostics", name: "code_diagnostics", input: { path: "src/a.ts" } };
const rename: ToolUseBlock = { type: "tool_use", id: "rename", name: "code_rename", input: { target: { path: "src/renamed.ts", line: 1 }, newName: "renamed" } };

describe("post-edit verification gate", () => {
  it("forces a continuation after the final edit and clears on a passing targeted test", async () => {
    const { events, scripted, session } = await eventsFor(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [edit], stopReason: "tool_use", usage };
      if (turnIndex === 1) return { text: "done", stopReason: "end_turn", usage };
      if (turnIndex === 2) return { toolCalls: [test], stopReason: "tool_use", usage };
      return { text: "verified", stopReason: "end_turn", usage };
    });

    expect(scripted.userTexts.some((text) => text.includes("not verified yet") && text.includes("src/a.ts"))).toBe(true);
    expect(events.filter((event) => event.type === "turn_complete")).toHaveLength(1);
    expect(session.runtimeState.verification).toMatchObject({ status: "passed", method: "tests", files: ["src/a.ts"] });
  });

  it("persists a failed check and fails open after the bounded reminder cap", async () => {
    const { events, session } = await eventsFor(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [edit], stopReason: "tool_use", usage };
      if (turnIndex === 1) return { toolCalls: [test], stopReason: "tool_use", usage };
      return { text: "cannot fix", stopReason: "end_turn", usage };
    }, { ok: false, passed: 0, failed: 1, skipped: 0 });

    expect(events.some((event) => event.type === "execution_diagnostic" && event.message.includes("unverified edits"))).toBe(true);
    expect(session.runtimeState.verification.status).toBe("skipped");
    expect(session.exportState().verification?.files).toEqual(["src/a.ts"]);
  });

  it("does not accept partial diagnostics as a clean verification result", async () => {
    const { scripted, session } = await eventsFor(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [edit], stopReason: "tool_use", usage };
      if (turnIndex === 1) return { toolCalls: [diagnostics], stopReason: "tool_use", usage };
      return { text: "done", stopReason: "end_turn", usage };
    }, undefined, { ok: true, status: "partial", counts: { error: 0 } });

    expect(scripted.userTexts.some((text) => text.includes("Diagnostics returned 'partial'"))).toBe(true);
    expect(session.runtimeState.verification.status).toBe("skipped");
  });

  it("counts a run that found no tests as no check at all, not as a failure", async () => {
    const { scripted, session } = await eventsFor(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [edit], stopReason: "tool_use", usage };
      if (turnIndex === 1) return { toolCalls: [test], stopReason: "tool_use", usage };
      return { text: "done", stopReason: "end_turn", usage };
    }, { ok: false, framework: "unknown", passed: 0, failed: 0, skipped: 0 } as never);
    const reminder = scripted.userTexts.find((text) => text.includes("not verified yet"));
    expect(reminder).toContain("settled nothing: No tests were found");
    expect(scripted.userTexts.join("\n")).not.toMatch(/tests failed|verification failed/);
    expect(session.runtimeState.verification.status).not.toBe("passed");
  });

  it("does not call a file failed because its language server was slow, but does when it has an error", async () => {
    const run = (lsp: Record<string, unknown>) => eventsFor(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [edit], stopReason: "tool_use", usage };
      if (turnIndex === 1) return { toolCalls: [diagnostics], stopReason: "tool_use", usage };
      return { text: "done", stopReason: "end_turn", usage };
    }, undefined, lsp);
    const slow = await run({ ok: true, status: "timed_out", counts: { error: 0 }, problems: [] });
    expect(slow.scripted.userTexts.join("\n")).not.toContain("The last verification failed");
    const broken = await run({ ok: true, status: "timed_out", counts: { error: 1 }, problems: [{ severity: "error", path: "src/a.ts" }] });
    expect(broken.scripted.userTexts.join("\n")).toContain("The last verification failed: 1 diagnostic error remains.");
  });

  describe("a file nothing here can check", () => {
    const script: ToolUseBlock = { type: "tool_use", id: "edit", name: "file_edit", input: { path: "player.zzz", oldString: "a", newString: "b" } };
    async function endsAfter(files: string[], state: string) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "bs-gate-"));
      for (const file of files) fs.writeFileSync(path.join(root, file), "{}");
      const scripted = new ScriptedProviderSession(({ turnIndex }) => (turnIndex === 0
        ? { toolCalls: [script], stopReason: "tool_use", usage } : { text: "done", stopReason: "end_turn", usage }));
      const session = new AgentSession({
        apiKey: "key", model: "claude-sonnet-4-6", systemPrompt: "test", workspaceRoot: root,
        runtime: { handleMessage: vi.fn(async () => ({ result: { ok: true } })) } as any, context: context() as any, provider: "anthropic", maxIterations: 12,
        checkpointingEnabled: false, mapNotes: "off",
        editProvider: { applyEdit: async (input: { path: string }) => ({ ok: true, path: input.path, replacements: 1, diagnostics: { freshness: { files: { [`root:${input.path}`]: state } } } }) } as any,
        memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
        providerTurnSessionFactory: () => scripted,
      });
      try { for await (const _ of session.send("go")) { /* run it */ } } finally { fs.rmSync(root, { recursive: true, force: true }); }
      return { reminders: scripted.userTexts.filter((text) => text.includes("not verified yet")).length, verification: session.runtimeState.verification };
    }

    it("ends the turn without another step, recorded as unchecked", async () => {
      const { reminders, verification } = await endsAfter(["project.zzz"], "no_checker");
      expect(reminders).toBe(0);
      expect(verification).toMatchObject({ status: "skipped", uncheckedFiles: ["player.zzz"] });
    });

    it.each([["the project has a build or tests", ["package.json"], "no_checker"], ["a language server covers it", [], "timed_out"]] as const)("still asks when %s", async (_why, files, state) => {
      expect((await endsAfter([...files], state)).reminders).toBeGreaterThan(0);
    });
  });

  it("tracks the target path of an LSP rename even when its result only reports a file count", async () => {
    const { session } = await eventsFor(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [rename], stopReason: "tool_use", usage };
      return { text: "done", stopReason: "end_turn", usage };
    }, undefined, { ok: true, files: 2 });

    expect(session.runtimeState.verification).toMatchObject({ status: "skipped", files: ["src/renamed.ts"] });
  });
});

/* A workspace holding several projects: services/billing (Python), apps/web (TypeScript), and a
   root-level project. A check run inside one project speaks for that project only. */
function projectRootOf(value: string): string {
  if (value === "services/billing" || value.startsWith("services/billing/")) return "services/billing";
  if (value === "apps/web" || value.startsWith("apps/web/")) return "apps/web";
  return ".";
}

async function multiProject(
  factory: ScriptedTurnFactory,
  options: { shell?: Record<string, unknown>; lsp?: Record<string, unknown>; subagentProvider?: unknown } = {},
): Promise<{ events: AgentEvent[]; scripted: ScriptedProviderSession; session: AgentSession }> {
  const scripted = new ScriptedProviderSession(factory);
  const editProvider = { applyEdit: async (input: { path: string }): Promise<EditResult> => ({ ok: true, path: input.path, replacements: 1 }) } as EditProvider;
  const runtime = {
    handleMessage: vi.fn(async (message: { type: string }) => ({
      result: message.type === "system.shell" ? (options.shell ?? { ok: true, exitCode: 0, stdout: "", stderr: "" }) : { ok: true },
    })),
  };
  const graphProvider = {
    dispatch: vi.fn(async () => ({ ok: true })),
    projectRootOf,
    isMapIndexable: () => true,
  };
  const session = new AgentSession({
    apiKey: "key", model: "claude-sonnet-4-6", systemPrompt: "test", workspaceRoot: path.resolve("/workspace"),
    runtime: runtime as any, context: context() as any, provider: "anthropic", maxIterations: 12,
    checkpointingEnabled: false, editProvider, graphProvider: graphProvider as any, mapNotes: "off",
    lspProvider: options.lsp ? { dispatch: vi.fn(async () => options.lsp) } as any : undefined,
    subagentProvider: options.subagentProvider as any,
    memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
    providerTurnSessionFactory: () => scripted,
  });
  const events: AgentEvent[] = [];
  for await (const event of session.send("make the edits")) events.push(event);
  return { events, scripted, session };
}

const editAt = (id: string, path: string): ToolUseBlock => ({ type: "tool_use", id, name: "file_edit", input: { path, oldString: "a", newString: "b" } });
const shellAt = (id: string, command: string, args: string[], cwd?: string): ToolUseBlock => ({ type: "tool_use", id, name: "shell_run", input: { command, args, ...(cwd ? { cwd } : {}) } });

describe("verification across several projects", () => {
  it("counts pytest run inside one project for that project only", async () => {
    const { scripted, session } = await multiProject(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [editAt("e1", "services/billing/app.py"), editAt("e2", "apps/web/main.ts")], stopReason: "tool_use", usage };
      if (turnIndex === 1) return { toolCalls: [shellAt("t", "pytest", ["-q"], "services/billing")], stopReason: "tool_use", usage };
      return { text: "done", stopReason: "end_turn", usage };
    });

    const reminder = scripted.userTexts.find((text) => text.includes("not verified yet"));
    expect(reminder).toContain("apps/web/main.ts");
    expect(reminder).not.toContain("services/billing/app.py");
    expect(session.exportState().verification).toMatchObject({ files: ["services/billing/app.py", "apps/web/main.ts"] });
  });

  it("names the project each outstanding file belongs to", async () => {
    const { scripted } = await multiProject(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [editAt("e1", "services/billing/app.py"), editAt("e2", "apps/web/main.ts")], stopReason: "tool_use", usage };
      return { text: "done", stopReason: "end_turn", usage };
    });

    const reminder = scripted.userTexts.find((text) => text.includes("not verified yet"))!;
    expect(reminder).toContain("services/billing: services/billing/app.py");
    expect(reminder).toContain("apps/web: apps/web/main.ts");
  });

  it("does not count a run that printed errors as passed, whatever its exit code", async () => {
    const run = (shell: Record<string, unknown>, ...args: string[]) => multiProject(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [editAt("e1", "game/a.gd"), editAt("e2", "game/b.gd")], stopReason: "tool_use", usage };
      if (turnIndex === 1) return { toolCalls: [shellAt("t", "C:/Tools/Godot_v4.8_console.exe", ["--headless", "--path", "game", ...args])], stopReason: "tool_use", usage };
      return { text: "done", stopReason: "end_turn", usage };
    }, { shell: { ok: true, stdout: "", stderr: "", ...shell } });

    const printed = await run({ exitCode: 0, problems: ["SCRIPT ERROR: nope (res://a.gd:4)"] }, "--quit-after", "60");
    expect(printed.scripted.userTexts.find((text) => text.includes("not verified yet"))).toContain("SCRIPT ERROR: nope");
    expect(printed.session.runtimeState.verification.status).not.toBe("passed");
    expect((await run({ exitCode: 0 }, "--quit-after", "60")).session.runtimeState.verification.status).toBe("passed");
    // One script parsed says nothing of the other, and a failure the tool caused itself says nothing at all.
    const one = await run({ exitCode: 0 }, "--check-only", "--script", "res://a.gd");
    expect(one.scripted.userTexts.find((text) => text.includes("not verified yet"))).toMatch(/b\.gd/);
    expect(one.scripted.userTexts.find((text) => text.includes("not verified yet"))).not.toMatch(/a\.gd/);
    const doubted = await run({ exitCode: 1, problems: ["x"], doubt: "It does not load autoloads." }, "--check-only", "--script", "res://a.gd");
    expect(doubted.session.runtimeState.verification.status).not.toBe("failed");
  });

  it("lets a check run from the workspace root cover everything", async () => {
    const { session } = await multiProject(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [editAt("e1", "services/billing/app.py"), editAt("e2", "apps/web/main.ts")], stopReason: "tool_use", usage };
      if (turnIndex === 1) return { toolCalls: [shellAt("t", "npm", ["test"])], stopReason: "tool_use", usage };
      return { text: "done", stopReason: "end_turn", usage };
    });

    expect(session.runtimeState.verification.status).toBe("passed");
  });

  it("settles each file of a code_diagnostics batch on its own", async () => {
    const diagnostics: ToolUseBlock = { type: "tool_use", id: "d", name: "code_diagnostics", input: { paths: ["services/billing/app.py", "deploy/values.yaml"] } };
    const { session } = await multiProject(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [editAt("e1", "services/billing/app.py"), editAt("e2", "deploy/values.yaml")], stopReason: "tool_use", usage };
      if (turnIndex === 1) return { toolCalls: [diagnostics], stopReason: "tool_use", usage };
      return { text: "done", stopReason: "end_turn", usage };
    }, {
      lsp: {
        ok: true, status: "ready", counts: { error: 0 }, errors: 0, problems: [],
        freshness: { files: { "workspace:services/billing/app.py": "ready", "workspace:deploy/values.yaml": "no_checker" } },
      },
    });

    expect(session.runtimeState.verification).toMatchObject({ status: "passed", uncheckedFiles: ["deploy/values.yaml"] });
  });

  it("never asks to verify prose", async () => {
    const { scripted, session } = await multiProject(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [editAt("e1", "docs/architecture.md")], stopReason: "tool_use", usage };
      return { text: "done", stopReason: "end_turn", usage };
    });

    expect(scripted.userTexts.some((text) => text.includes("not verified yet"))).toBe(false);
    expect(session.runtimeState.verification.status).toBe("idle");
  });

  it("counts a delegated lane's own test run for the parent", async () => {
    async function* spawn(): AsyncGenerator<unknown> {
      const lane = { type: "subagent_lane_event", parentToolCallId: "lane", laneId: "l1" };
      yield { ...lane, event: { type: "tool_call_start", toolCallId: "l1:e", toolName: "file_edit", inputPreview: "", input: { path: "services/billing/app.py" } } };
      yield { ...lane, event: { type: "tool_call_result", toolCallId: "l1:e", toolName: "file_edit", ok: true, summary: "", elapsedMs: 1, result: { ok: true, path: "services/billing/app.py" } } };
      yield { ...lane, event: { type: "tool_call_start", toolCallId: "l1:t", toolName: "shell_run", inputPreview: "", input: { command: "uv", args: ["run", "pytest"], cwd: "services/billing" } } };
      yield { ...lane, event: { type: "tool_call_result", toolCallId: "l1:t", toolName: "shell_run", ok: true, summary: "", elapsedMs: 1, result: { ok: true, exitCode: 0 } } };
      yield { type: "subagent_tool_result", result: { ok: true, subRequestId: "s1", answer: "fixed and tested", toolRounds: 2 } };
    }
    const delegate: ToolUseBlock = { type: "tool_use", id: "lane", name: "subagent_spawn", input: { task: "fix billing" } };
    const { scripted, session } = await multiProject(({ turnIndex }) => {
      if (turnIndex === 0) return { toolCalls: [delegate], stopReason: "tool_use", usage };
      return { text: "done", stopReason: "end_turn", usage };
    }, { subagentProvider: { spawn } });

    expect(session.runtimeState.verification).toMatchObject({ status: "passed", files: ["services/billing/app.py"] });
    expect(scripted.userTexts.some((text) => text.includes("not verified yet"))).toBe(false);
  });
});
