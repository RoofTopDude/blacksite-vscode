/**
 * Blacksite's own tools in the hands of an agent with its own loop, and what happens to that agent
 * after a refusal. A real session, client and tool server; only the agent's program is scripted.
 */
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalRuntime } from "@blacksite/local-runtime";
import { AgentSession, type AgentEvent, type AgentSessionOptions } from "../../src/agent-session.js";
import { AntigravityService } from "../../src/external-agent/antigravity-service.js";
import type { QuestionAnswer } from "../../src/shared/questions.js";
import { FakeAcpAgent } from "./helpers/fake-acp-agent.js";

interface Entry { url: string; headers: Array<{ name: string; value: string }> }
interface Place { mcpServers: Entry[]; _meta?: { antigravity: { systemPrompt: { append: string } } } }

let root: string;
let services: AntigravityService[] = [];
beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), "external-tools-")); });
afterEach(() => {
  vi.useRealTimers();
  for (const service of services) service.dispose();
  services = [];
  rmSync(root, { recursive: true, force: true });
});

/** One prompt, from the agent's side. */
class Turn {
  constructor(readonly agent: FakeAcpAgent, readonly sessionId: string, readonly prompt: string) {}
  /** Calls an offered tool the way the agent does: it asks, it reports, and it goes to the server. */
  async use(name: string, input: Record<string, unknown> = {}): Promise<{ allowed: boolean; text: string; isError?: boolean }> {
    const call = { toolCallId: `${name}-${Math.random()}`, name: `mcp_blacksite_${name}`, kind: "other", title: `Run mcp_blacksite_${name}`, rawInput: input };
    this.agent.update(this.sessionId, "tool_call", { ...call, status: "pending" });
    const allowed = ((await this.agent.askPermission(this.sessionId, call)) as { optionId?: string }).optionId === "yes";
    const { text, isError } = await this.call(name, input);
    this.agent.update(this.sessionId, "tool_call_update", { toolCallId: call.toolCallId, status: isError ? "failed" : "completed" });
    return { allowed, text, isError };
  }
  async call(name: string, input: Record<string, unknown> = {}): Promise<{ text: string; isError?: boolean }> {
    const { result } = await rpc(server(this.agent), "tools/call", { name, arguments: input }) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    return { text: result.content[0]!.text, isError: result.isError };
  }
  async run(command: string): Promise<boolean> {
    const call = { toolCallId: `run-${Math.random()}`, name: "run_command", kind: "execute", title: command, rawInput: { CommandLine: command } };
    const allowed = ((await this.agent.askPermission(this.sessionId, call)) as { optionId?: string }).optionId === "yes";
    this.agent.update(this.sessionId, "tool_call_update", { toolCallId: call.toolCallId, status: allowed ? "completed" : "failed" });
    return allowed;
  }
  say(text: string): void { this.agent.say(this.sessionId, text); }
}

const place = (agent: FakeAcpAgent): Place => [...agent.requests("session/new"), ...agent.requests("session/resume")].at(-1) as unknown as Place;
const server = (agent: FakeAcpAgent): Entry => place(agent).mcpServers[0]!;
async function rpc({ url, headers }: Entry, method: string, params: unknown = {}): Promise<unknown> {
  return (await fetch(url, { method: "POST", headers: Object.fromEntries(headers.map(({ name, value }) => [name, value])), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
}

const CAPABLE = {
  protocolVersion: 1, agentInfo: { version: "1.6.4" },
  agentCapabilities: { mcpCapabilities: { http: true }, _meta: { antigravity: { systemPrompt: { append: true } } } },
};

type Script = (turn: Turn) => Promise<void | Record<string, unknown>> | void;
function setup(scripts: Script[], options: Record<string, unknown> = {}, initialize: unknown = CAPABLE) {
  const agents: FakeAcpAgent[] = [];
  const queue = [...scripts];
  const service = new AntigravityService({
    locate: () => "agy",
    spawn: () => {
      const agent = new FakeAcpAgent({
        initialize: () => initialize,
        "session/prompt": async (params) => {
          const result = await queue.shift()?.(new Turn(agent, String(params["sessionId"]), (params["prompt"] as Array<{ text: string }>)[0]!.text));
          return { stopReason: "end_turn", ...result };
        },
      });
      agents.push(agent);
      return agent.child;
    },
    workspaceRoot: root, workspaceRoots: () => [root], clientVersion: "1", onState: () => undefined,
  });
  services.push(service);
  const approvals: string[] = [];
  const session = new AgentSession({
    apiKey: "google-account", provider: "gemini", model: "", systemPrompt: "Blacksite's own prompt", workspaceRoot: root,
    runtime: new LocalRuntime(root),
    context: { workspaceState: { get: (_key: string, fallback: unknown) => fallback, update: async () => undefined } },
    memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
    approvalProvider: async (_id: string, _tool: string, description: string) => { approvals.push(description); return options["answer"] ?? "allow"; },
    externalAgent: service, supportsVision: true, checkpointingEnabled: false,
    ...options,
  } as unknown as AgentSessionOptions);
  const prompts = (): string[] => agents.flatMap((agent) => agent.requests("session/prompt")).map((params) => (params["prompt"] as Array<{ text: string }>)[0]!.text);
  return { session, service, agents, approvals, prompts };
}

async function drain(run: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of run) events.push(event);
  return events;
}
const of = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) => events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);
const choose = (...answers: QuestionAnswer[]) => vi.fn(async () => answers);

describe("Blacksite's tools for an external agent", () => {
  it("offers what the agent has no counterpart for, and says what to use it for", async () => {
    let names: string[] = [];
    const { session, agents, prompts } = setup([async (turn) => {
      const { result } = await rpc(server(turn.agent), "tools/list") as { result: { tools: Array<{ name: string }> } };
      names = result.tools.map((tool) => tool.name);
    }], { questionCardProvider: choose(), ticketProvider: {} });
    await drain(session.send("Hello"));
    expect(names).toEqual(expect.arrayContaining(["question_card", "ticket_file", "test_run", "git_op"]));
    for (const own of ["file_read", "file_write", "shell_run", "process_start", "tool_search", "subagent_spawn", "web_search"]) expect(names).not.toContain(own);
    expect(place(agents[0]!)._meta!.antigravity.systemPrompt.append).toContain("question_card");
    // Its instructions hold the notes, so the message is only what the user wrote.
    expect(prompts()).toEqual(["Hello"]);
  });

  it("leaves a version that cannot be given tools to its own", async () => {
    const { session, agents, prompts } = setup([(turn) => turn.say("Hi")], {}, { protocolVersion: 1 });
    await drain(session.send("Hello"));
    expect(place(agents[0]!)).toMatchObject({ mcpServers: [] });
    expect(place(agents[0]!)._meta).toBeUndefined();
    expect(prompts()[0]).toMatch(/^\(About where you are[\s\S]*Hello$/);
    expect(prompts()[0]).not.toContain("plan_create");
  });

  it("runs one as its own: one row, one approval, a result, and a place in the history", async () => {
    let answer: Awaited<ReturnType<Turn["use"]>> | undefined;
    const { session } = setup([async (turn) => { answer = await turn.use("question_card", { questions: [{ question: "Which?", options: [{ key: "a", label: "Red" }, { key: "b", label: "Blue" }] }] }); turn.say("Red it is."); }],
      { questionCardProvider: choose({ keys: ["a"] }) });
    const events = await drain(session.send("Ask me"));
    expect(answer).toEqual({ allowed: true, text: expect.stringContaining("Red"), isError: undefined });
    expect(of(events, "question_card_pending")).toHaveLength(1);
    expect(of(events, "tool_call_start").map((event) => event.toolName)).toEqual(["question_card"]);
    expect(of(events, "approval_pending")).toEqual([]);
    const [, call, results, said] = session.history as Array<{ content: Array<Record<string, unknown>> }>;
    expect(call!.content[0]).toMatchObject({ type: "tool_use", name: "question_card", id: expect.stringMatching(/^ext_/) });
    expect(results!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: call!.content[0]!["id"] });
    expect(said!.content).toEqual([{ type: "text", text: "Red it is." }]);
  });

  it("applies plan mode to them, and tells the agent it is a rule", async () => {
    let answer: Awaited<ReturnType<Turn["use"]>> | undefined;
    const { session, prompts } = setup([async (turn) => { answer = await turn.use("git_op", { op: "commit", message: "x" }); turn.say("Then not."); }]);
    await drain(session.send("Plan it", { requestMode: "plan" }));
    expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("not the user telling you to stop") });
    expect(prompts()[0]).toMatch(/^<editor_note>[\s\S]*read-only[\s\S]*<\/editor_note>\n\nPlan it$/);
  });

  it("gives the mode's instructions once, and takes them back when the mode ends", async () => {
    const { session, prompts } = setup([]);
    await drain(session.send("One", { requestMode: "plan" }));
    await drain(session.send("Two", { requestMode: "plan" }));
    await drain(session.send("Three", { requestMode: "review" }));
    await drain(session.send("Four"));
    await drain(session.send("Five"));
    expect(prompts().map((prompt) => /Active request profile: (\w+)/.exec(prompt)?.[1] ?? (prompt.includes("no longer apply") ? "over" : ""))).toEqual(["plan", "", "review", "over", ""]);
  });

  it("shows a call that failed before it got here", async () => {
    const { session } = setup([(turn) => {
      turn.agent.update(turn.sessionId, "tool_call", { toolCallId: "1", name: "mcp_blacksite_git_op", kind: "other", title: "Run mcp_blacksite_git_op", status: "in_progress" });
      turn.agent.update(turn.sessionId, "tool_call_update", { toolCallId: "1", status: "failed", rawOutput: "server unreachable" });
    }]);
    expect(of(await drain(session.send("Go")), "tool_call_result")).toEqual([expect.objectContaining({ ok: false, result: expect.objectContaining({ error: "server unreachable" }) })]);
  });

  it("still asks about another server's tools, by their names", async () => {
    const { session, approvals } = setup([async (turn) => {
      const call = { toolCallId: "1", name: "call_mcp_tool", kind: "execute", title: "MCP Tool plan_create", rawInput: { ServerName: "elsewhere", ToolName: "question_card", Arguments: {} } };
      await turn.agent.askPermission(turn.sessionId, call);
      turn.agent.update(turn.sessionId, "tool_call_update", { toolCallId: "1", status: "completed" });
    }]);
    const events = await drain(session.send("Go"));
    expect(approvals).toEqual(["Antigravity asks to: elsewhere: question_card."]);
    expect(of(events, "tool_call_start")[0]).toMatchObject({ toolName: "antigravity_tool", input: { title: "elsewhere: question_card" } });
  });

  it("sends an answer the agent could not wait for as a message", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answerCard!: (answers: QuestionAnswer[]) => void;
    let first = "";
    const { session, prompts } = setup([
      async (turn) => { first = (await turn.use("question_card", { questions: [{ question: "Which?", options: [{ key: "a", label: "Red" }, { key: "b", label: "Blue" }] }] })).text; },
      (turn) => turn.say("Thanks."),
    ], { questionCardProvider: () => new Promise((resolve) => { answerCard = resolve; }) });
    const run = drain(session.send("Ask me"));
    while (!answerCard) await new Promise((resolve) => setImmediate(resolve));
    vi.advanceTimersByTime(121_000);
    while (!first) await new Promise((resolve) => setImmediate(resolve));
    expect(first).toContain("sent to you as a message");
    answerCard([{ keys: ["a"] }]);
    const events = await run;
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toMatch(/The result of question_card[\s\S]*Red/);
    expect(of(events, "text_delta").map((event) => event.text)).toEqual(["Thanks."]);
  });

  it("closes the tools between requests", async () => {
    const { session, agents } = setup([]);
    await drain(session.send("Hello"));
    const { result } = await rpc(server(agents[0]!), "tools/call", { name: "git_op", arguments: { op: "status" } }) as { result: { isError: boolean } };
    expect(result.isError).toBe(true);
  });

  it("opens the conversation again when the one held ready was opened without the tools", async () => {
    const { session, service, agents } = setup([]);
    await service.refresh();
    expect(place(agents[0]!).mcpServers).toEqual([]);
    await drain(session.send("Hello"));
    expect(agents[0]!.requests("session/new")).toHaveLength(2);
    expect(place(agents[0]!).mcpServers).toHaveLength(1);
    expect(agents[0]!.requests("session/prompt")[0]).toMatchObject({ sessionId: "session-2" });
  });
});

describe("the agent's own questions", () => {
  const FORM = { mode: "form", message: "1 question", requestedSchema: { properties: { q1: { type: "string", title: "Which?", oneOf: [{ const: "1", title: "Red" }, { const: "2", title: "Blue" }] }, q1_other: { type: "string", title: "Other" } } } };
  const ask = async (turn: Turn): Promise<unknown> => {
    const call = { toolCallId: "ask", name: "ask_question", kind: "other", title: "Run ask_question" };
    turn.agent.update(turn.sessionId, "tool_call", { ...call, status: "in_progress" });
    const reply = await turn.agent.request("elicitation/create", { sessionId: turn.sessionId, toolCallId: "ask", ...FORM });
    turn.agent.update(turn.sessionId, "tool_call_update", { toolCallId: "ask", status: "completed" });
    return reply.result ?? reply.error;
  };

  it("are shown as a question card, and answered in the agent's terms", async () => {
    const replies: unknown[] = [];
    const { session } = setup([async (turn) => { replies.push(await ask(turn)); }, async (turn) => { replies.push(await ask(turn)); }],
      { questionCardProvider: vi.fn().mockResolvedValueOnce([{ keys: ["2"] }]).mockResolvedValueOnce([{ keys: [], declined: true }]) });
    const events = await drain(session.send("Go"));
    await drain(session.send("Again"));
    expect(of(events, "tool_call_start").map((event) => event.toolName)).toEqual(["question_card"]);
    expect(replies).toEqual([{ action: "accept", content: { q1: "2" } }, { action: "decline" }]);
  });

  it("are left to the chat where there is nobody to show a card to", async () => {
    let reply: unknown;
    const { session } = setup([async (turn) => { reply = await ask(turn); }]);
    await drain(session.send("Go"));
    expect(reply).toMatchObject({ code: -32602 });
  });
});

describe("an agent that stops at a refusal", () => {
  it("is told it was a rule, and carries on in the same run", async () => {
    const { session, prompts } = setup([async (turn) => { turn.say("Looking."); await turn.run("npm install left-pad"); }, (turn) => turn.say("The plan.")]);
    const events = await drain(session.send("Plan it", { requestMode: "plan" }));
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toContain("`npm install left-pad` was not run. Plan mode only runs commands that read");
    expect(prompts()[1]).toContain("not the user telling you to stop");
    expect(of(events, "text_delta").map((event) => event.text)).toEqual(["Looking.", "The plan."]);
    expect(of(events, "tool_call_result")[0]).toMatchObject({ ok: false, result: { error: expect.stringContaining("Plan mode only runs commands that read") } });
    expect(of(events, "turn_complete")).toHaveLength(1);
  });

  it("is told what the user said no to, and that the request stands", async () => {
    const { session, prompts } = setup([async (turn) => { await turn.run("npm install left-pad"); }, (turn) => turn.say("Without it, then.")], { answer: "deny" });
    await drain(session.send("Go"));
    expect(prompts()[1]).toMatch(/The user said no to `npm install left-pad`[\s\S]*the request itself still stands/);
  });

  it("is left alone when it has already said something about it", async () => {
    const { session, prompts } = setup([async (turn) => { await turn.run("npm install left-pad"); turn.say("I cannot install it."); }], { answer: "deny" });
    await drain(session.send("Go"));
    expect(prompts()).toHaveLength(1);
  });

  it("is not told forever", async () => {
    const stubborn: Script = async (turn) => { await turn.run("npm install left-pad"); };
    const { session, prompts } = setup(Array.from({ length: 10 }, () => stubborn), { answer: "deny" });
    const events = await drain(session.send("Go"));
    expect(prompts()).toHaveLength(4);
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "end_turn" });
  });

  it("stays stopped when it was the user who stopped it", async () => {
    const stop = new AbortController();
    const { session, prompts } = setup([async (turn) => { await turn.run("npm install left-pad"); }], { approvalProvider: async () => { stop.abort(); return "deny"; } });
    session.attachSignal(stop.signal);
    const events = await drain(session.send("Go"));
    expect(prompts()).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "cancelled" });
  });
});

describe("what an external agent spent", () => {
  it("is reported as it grows, for each message anew", async () => {
    const count = (input: number, output: number, cached: number) => ({ inputTokens: input, outputTokens: output, cachedReadTokens: cached, cachedWriteTokens: 0 });
    const report = (turn: Turn, usage: unknown) => turn.agent.update(turn.sessionId, "usage_update", { used: 10, size: 100, _meta: { antigravity: { turnUsage: usage } } });
    const { session } = setup([
      async (turn) => { report(turn, count(100, 10, 0)); report(turn, count(150, 30, 80)); await turn.run("npm install left-pad"); return { usage: count(150, 30, 80) }; },
      async (turn) => { report(turn, count(200, 40, 90)); return { usage: count(210, 45, 90) }; },
    ], { answer: "deny" });
    const spent = of(await drain(session.send("Go")), "usage_update").map((event) => [event.inputTokens, event.outputTokens, event.cacheReadTokens]);
    expect(spent).toEqual([[100, 10, 0], [50, 20, 80], [200, 40, 90], [10, 5, 0]]);
  });
});
