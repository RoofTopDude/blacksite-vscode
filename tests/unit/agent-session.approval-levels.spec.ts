/* What one answer covers, with the real command assessment deciding what asks. Only the running of
   commands is faked. Fifteen approvals in a row for one request, and one "always allow git" that
   also covered a force push, were the two halves of the same problem; these pin both. */

import { describe, expect, it, vi } from "vitest";
import { LocalRuntime, type CommandPolicy } from "@blacksite/local-runtime";
import type { ToolUseBlock } from "@blacksite-agent/llm";
import { AgentSession, type AgentEvent, type AgentSessionOptions, type ApprovalBatchCandidate } from "../../src/agent-session.js";
import { TurnApprovalGrants } from "../../src/approval-scope.js";
import type { ApprovalDecision } from "../../src/approval-gate.js";
import { ScriptedProviderSession } from "./helpers/scripted-provider-session.js";

const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };

function decidingRuntime(policy: CommandPolicy) {
  const real = new LocalRuntime(process.cwd(), policy);
  const ran: string[] = [];
  return {
    ran,
    runtime: {
      confirmationFor: (message: { type: string; payload?: Record<string, unknown> }) => real.confirmationFor(message),
      handleMessage: vi.fn(async (message: { type: string; payload: Record<string, unknown> }) => {
        const ask = message.payload["confirmed"] === true ? undefined : real.confirmationFor(message);
        if (ask) return { result: ask };
        ran.push([message.payload["command"] ?? message.type, ...((message.payload["args"] as string[] | undefined) ?? [])].join(" "));
        return { result: { ok: true, exitCode: 0, stdout: "ran", stderr: "" } };
      }),
    },
  };
}

let seq = 0;
function run(line: string): ToolUseBlock {
  const [command = "", ...args] = line.split(" ");
  return { type: "tool_use", id: `call-${++seq}`, name: "shell_run", input: { command, args } };
}

function sessionWith(calls: ToolUseBlock[], answers: ApprovalDecision[], policy: CommandPolicy = {}, extra: Partial<AgentSessionOptions> = {}) {
  const { runtime, ran } = decidingRuntime(policy);
  const values = new Map<string, unknown>();
  const left = [...answers];
  const approvalProvider = vi.fn(async (_id: string, _tool: string, _description: string) => left.shift() ?? ("deny" as ApprovalDecision));
  let served = false;
  const scripted = new ScriptedProviderSession(() => {
    if (served) return { text: "done", stopReason: "end_turn", usage };
    served = true;
    return { toolCalls: calls, stopReason: "tool_use", usage };
  });
  const session = new AgentSession({
    apiKey: "key", model: "claude-sonnet-4-6", systemPrompt: "test", workspaceRoot: process.cwd(),
    runtime: runtime as never,
    context: { workspaceState: { get: (key: string, fallback?: unknown) => values.get(key) ?? fallback, update: async (key: string, value: unknown) => { values.set(key, value); } } } as never,
    provider: "anthropic", maxIterations: 4, checkpointingEnabled: false, approvalProvider,
    memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
    providerTurnSessionFactory: () => scripted,
    ...extra,
  } as AgentSessionOptions);
  return { session, ran, asked: () => approvalProvider.mock.calls.map((call) => call[2]) };
}

async function drain(stream: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const pending = (events: AgentEvent[]) => events.filter((event) => event.type === "approval_pending");

describe("what one approval covers", () => {
  it("asks once for a run of similar commands", async () => {
    const { session, ran, asked } = sessionWith(
      [run("git push origin main"), run("git pull"), run("git push origin v1"), run("npm install left-pad")],
      ["allow_all", "deny"],
    );
    await drain(session.send("ship it"));
    expect(asked()).toHaveLength(2); // the pushes and pull together, then the install
    expect(ran).toEqual(["git push origin main", "git pull", "git push origin v1"]);
  });

  it("always asks about a command that cannot be undone, and never lets it cover the next one", async () => {
    const { session, ran, asked } = sessionWith(
      [run("git push origin main"), run("git push --force origin main"), run("git push --force origin main")],
      ["allow_all", "deny"],
      { autoApprove: ["git"] },
    );
    const events = await drain(session.send("ship it"));
    expect(asked()).toHaveLength(2); // `git` is allowed in advance; each force push still asks
    expect(ran).toEqual(["git push origin main", "git push --force origin main"]);
    expect(pending(events)).toEqual([
      expect.objectContaining({ irreversible: true }),
      expect.objectContaining({ irreversible: true }),
    ]);
    expect(pending(events)[0]).not.toHaveProperty("similar");
    expect(pending(events)[0]).not.toHaveProperty("rule");
    // "Allow similar" is not on offer, and an answer that says it anyway counts for one call.
    expect(events).toContainEqual(expect.objectContaining({ type: "approval_result", decision: "allow" }));
  });

  it("names what each answer would cover", async () => {
    const { session } = sessionWith([run("git push origin main"), run("npm test")], ["deny", "deny"]);
    expect(pending(await drain(session.send("go")))).toEqual([
      expect.objectContaining({ similar: "git push, pull and fetch", rule: "git push" }),
      expect.objectContaining({ similar: "this project's tests, builds and linters", rule: "@project" }),
    ]);
  });

  it("does not ask twice while a saved rule is still being written", async () => {
    const { session, ran, asked } = sessionWith([run("npm test"), run("npm run lint")], ["allow_always"]);
    await drain(session.send("go"));
    expect(asked()).toHaveLength(1);
    expect(ran).toEqual(["npm test", "npm run lint"]);
  });

  it("runs a trusted project's checks without asking", async () => {
    const { session, ran, asked } = sessionWith([run("npm test"), run("npx vitest run")], [], { trustProject: true });
    await drain(session.send("go"));
    expect(asked()).toEqual([]);
    expect(ran).toEqual(["npm test", "npx vitest run"]);
  });

  it("uses the chat's answers in a lane, and leaves clearing them to the chat", async () => {
    const approvalGrants = new TurnApprovalGrants();
    approvalGrants.grant({ category: "command", tier: "network", family: "git-remote" });
    const { session, asked } = sessionWith([run("git push origin main")], [], {}, { approvalGrants });
    await drain(session.send("your part of the work"));
    expect(asked()).toEqual([]);
    expect(approvalGrants.size).toBe(1);
  });
});

describe("reviewing a batch ahead of time", () => {
  const reviewer = () => vi.fn(async (calls: ApprovalBatchCandidate[]) =>
    Object.fromEntries(calls.map((call) => [call.toolCallId, { action: "allow" as const, reason: "asked for" }])));

  it("sends only the calls that will ask", async () => {
    const approvalReviewerBatch = reviewer();
    const push = run("git push origin main");
    const install = run("npm install left-pad");
    const { session, asked } = sessionWith(
      [run("git status"), run("npm test"), push, install, run("git push --force")],
      ["deny"], { trustProject: true },
      { approvalReviewerBatch, approvalReviewer: async (request) => request.tier === "destructive" ? { action: "escalate", reason: "cannot be undone" } : null },
    );
    await drain(session.send("ship it"));
    expect(approvalReviewerBatch).toHaveBeenCalledTimes(1);
    expect(approvalReviewerBatch.mock.calls[0]![0].map((call) => call.toolCallId)).toEqual([push.id, install.id]);
    expect(asked()).toHaveLength(1); // the force push
  });

  it("makes no review call when nothing in the batch asks", async () => {
    const approvalReviewerBatch = reviewer();
    const { session } = sessionWith([run("git status"), run("git log -5"), run("npm test")], [], { trustProject: true }, { approvalReviewerBatch });
    await drain(session.send("look around"));
    expect(approvalReviewerBatch).not.toHaveBeenCalled();
  });
});
