/* The agent's side of an outside database: what it is told, what the user is asked, and above all that
   nothing it read is left behind in anything that is written down. */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentEvent, type ApprovalReviewRequest } from "../../../src/agent-session.js";
import { ToolOutputStore } from "../../../src/agent/tool-output-store.js";
import { stripMediaForPersistence } from "../../../src/agent/transcript-hygiene.js";
import { ContextArchive } from "../../../src/context/archive.js";
import { approvalCategory } from "../../../src/approval-scope.js";
import { triageAutoApproval } from "../../../src/auto-approval-policy.js";
import { ActivityLog } from "../../../src/database/activity-log.js";
import { AgentDatabasePort, type AgentConnection } from "../../../src/database/agent-port.js";
import { AgentDatabaseTools, failureForAgent, withParams } from "../../../src/database/agent-tools.js";
import { databaseTool, keptInput, keptResult } from "../../../src/database/kept.js";
import { DatabaseError, type ReadResult } from "../../../src/database/types.js";
import { createStructuredEventEntry } from "../../../src/execution-log-format.js";
import { planModeWithholds } from "../../../src/plan-mode-policy.js";
import { envelopeCovers, RUN_PERMISSIONS } from "../../../src/plans/run-envelope.js";
import { ALL_TOOLS, DATABASE_TOOLS } from "../../../src/tools/definitions.js";
import { ScriptedProviderSession } from "../helpers/scripted-provider-session.js";

const SECRET = "marker-7f3a@example.com";
const PARAM = "param-marker-51c";
const LITERAL = "literal-marker-90d";
const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
const folders: string[] = [];
const folder = (): string => { const made = mkdtempSync(join(tmpdir(), "blacksite-db-tools-")); folders.push(made); return made; };
afterEach(() => { for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true }); });

const connection = (over: Partial<AgentConnection> = {}): AgentConnection => ({ id: "c1", name: "shop", environment: "production", asks: true, readable: 3, tables: 5, queries: [], ...over });
const found = (rows = 1): ReadResult => ({ columns: [{ name: "id", type: "integer" }, { name: "email", type: "text" }], rows: Array.from({ length: rows }, (_, at) => [at + 1, SECRET]), ms: 4 });

function setup(options: { connections?: AgentConnection[]; result?: () => ReadResult } = {}) {
  const directory = folder();
  const read = vi.fn(async () => (options.result ?? found)());
  const port = new AgentDatabasePort({
    connections: () => options.connections ?? [connection()], client: async () => ({ read }) as never,
    activity: new ActivityLog(directory), saveQuery: async () => undefined, changed: () => undefined,
  });
  return { directory, read, port, tools: new AgentDatabaseTools(port) };
}

function everythingIn(directory: string): string {
  return readdirSync(directory).map((name) => { const file = join(directory, name); return statSync(file).isDirectory() ? everythingIn(file) : readFileSync(file, "utf8"); }).join("\n");
}

async function run(tools: AgentDatabaseTools, calls: Array<{ id: string; name: string; input: Record<string, unknown> }[]>, over: Partial<ConstructorParameters<typeof AgentSession>[0]> = {}) {
  const kept = new Map<string, unknown>();
  const seen: unknown[] = [];
  const session = new AgentSession({
    apiKey: "k", model: "claude-sonnet-4-6", systemPrompt: "t", workspaceRoot: "C:/workspace", provider: "anthropic", maxIterations: 8,
    runtime: { handleMessage: vi.fn(async () => ({ result: { ok: true } })) } as never,
    context: { workspaceState: { get: (key: string, other: unknown) => kept.get(key) ?? other, update: async (key: string, value: unknown) => { kept.set(key, JSON.parse(JSON.stringify(value ?? null))); } } } as never,
    memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
    databaseProvider: tools,
    providerTurnSessionFactory: () => new ScriptedProviderSession(({ turnIndex, toolResults }) => {
      seen.push(JSON.parse(JSON.stringify(toolResults)));
      const next = calls[turnIndex];
      return next ? { toolCalls: next.map((call) => ({ type: "tool_use" as const, ...call })), stopReason: "tool_use", usage } : { text: "done", stopReason: "end_turn", usage };
    }),
    ...over,
  });
  const events: AgentEvent[] = [];
  for await (const event of session.send("How many customers do we have?", { userText: "How many customers do we have?" })) events.push(event);
  return { session, events, kept, seen };
}
const resultOf = (events: AgentEvent[], id: string) => events.find((event): event is Extract<AgentEvent, { type: "tool_call_result" }> => event.type === "tool_call_result" && event.toolCallId === id)!;
const query = (id: string, input: Record<string, unknown> = {}) => ({ id, name: "database_query", input: { sql: `select id, email from customers where note <> '${LITERAL}' and ref = $1`, params: [PARAM], ...input } });

describe("every rule covers every database tool", () => {
  it.each(DATABASE_TOOLS.map((tool) => [tool.name, tool.runtimeType]))("%s", (name, runtimeType) => {
    expect(runtimeType).toMatch(/^database\./);
    expect(databaseTool(name)).toBe(true);
    const category = approvalCategory(name, runtimeType);
    expect(category).toBe("database");
    const request = { category, tier: "read", toolName: name, input: {}, description: "x" };
    expect(triageAutoApproval(request).action).toBe("escalate");
    expect(envelopeCovers(request, { allow: [...RUN_PERMISSIONS], runBranch: "b" }).covered).toBe(false);
    expect(planModeWithholds(name)).toBe(false);
    const store = new ToolOutputStore(new ContextArchive({ dir: folder() }));
    store.cap("t", "x", name);
    expect(store.isPrivate("t")).toBe(true);
  });
  it("leaves no other tool looking like one of them", () => {
    expect(ALL_TOOLS.filter((tool) => databaseTool(tool.name) || tool.runtimeType.startsWith("database.")).map((tool) => tool.name)).toEqual(DATABASE_TOOLS.map((tool) => tool.name));
  });
});

describe("what is written down", () => {
  it("has no row, parameter or literal in the saved chat, the log, the archive, the events or the activity list", async () => {
    const archive = folder();
    const indexed = vi.fn(async () => undefined);
    const looked = vi.fn(async () => []);
    const { tools, directory } = setup({ result: () => found(900) });
    const { session, events, kept, seen } = await run(tools, [
      [query("q1")],
      [{ id: "p1", name: "tool_output_page", input: { toolCallId: "q1", offset: 100 } }, { id: "s1", name: "tool_output_search", input: { toolCallId: "q1", pattern: SECRET } }],
      [{ id: "p2", name: "tool_output_page", input: { toolCallId: "p1", offset: 0 } }],
    ], {
      approvalProvider: async () => "allow", contextArchiveRoot: archive,
      agentMemoryIndex: { indexToolCall: indexed, similarToolCalls: looked } as never,
    } as never);
    // The model did get them.
    expect(JSON.stringify(seen)).toContain(SECRET);
    expect(resultOf(events, "q1")).toMatchObject({ ok: true, summary: "900 rows from shop" });
    expect(resultOf(events, "p1").ok).toBe(true);
    await new Promise((done) => setTimeout(done, 50));
    const log = events.map((event) => createStructuredEventEntry({ ts: "", sessionId: "s" } as never, event));
    const written = {
      events: JSON.stringify(events), log: JSON.stringify(log), checkpoint: JSON.stringify([...kept]), state: JSON.stringify(session.exportState(true)),
      messages: JSON.stringify(stripMediaForPersistence(session.history as never)), archive: everythingIn(archive), activity: everythingIn(directory),
    };
    for (const [where, text] of Object.entries(written)) for (const value of [SECRET, PARAM, LITERAL]) expect(text.includes(value), `${value} in ${where}`).toBe(false);
    expect(written.activity).toContain("How many customers");
    expect(written.messages).toContain("select id, email from customers where note <> ? and ref = $1");
    expect(indexed.mock.calls.filter(([, name]: unknown[]) => String(name) !== "tool_search")).toEqual([]);
    expect(looked.mock.calls.filter(([name]: unknown[]) => String(name).startsWith("database_"))).toEqual([]);
  });

  it("knows a page of a result whose own call has been compacted away", () => {
    const store = new ToolOutputStore();
    store.cap("q1", JSON.stringify({ ok: true, rows: [[SECRET]] }), "database_query");
    const messages = [
      { role: "assistant" as const, content: [{ type: "tool_use" as const, id: "p1", name: "tool_output_search", input: { toolCallId: "q1", pattern: SECRET } }] },
      { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: "p1", content: JSON.stringify(store.search({ toolCallId: "q1", pattern: SECRET })) }] },
    ];
    expect(JSON.stringify(messages)).toContain("matches");
    expect(JSON.stringify(stripMediaForPersistence(messages as never))).not.toContain(SECRET);
  });

  it("keeps the shape, the columns and the counts, and never the value an error quotes", () => {
    expect(keptInput({ connection: "shop", sql: "select 1 where a = 'x'", params: [1, "b"] })).toEqual({ connection: "shop", sql: "select ? where a = ?", params: "2 values, not kept" });
    expect(keptResult("database_query", { ok: true, connection: "shop", rowCount: 1, columns: ["id integer"], rows: [[1]], note: "n" })).toEqual({ ok: true, connection: "shop", rowCount: 1, columns: ["id integer"], note: expect.stringContaining("not kept") });
    expect(keptResult("database_query", { ok: false, error: `invalid input syntax for type integer: "${SECRET}"`, code: "22P02" })).toEqual({ ok: false, error: "A value did not fit.", code: "22P02" });
    expect(JSON.stringify(keptResult("database_query", { ok: false, error: `syntax error at or near "'${SECRET}'"`, code: "42601" }))).not.toContain(SECRET);
  });
});

describe("asking", () => {
  it("asks once in a chat, offers one answer, and remembers it for that chat only", async () => {
    const { tools, port } = setup();
    const approve = vi.fn(async () => "allow" as const);
    const { events, session } = await run(tools, [[query("q1")], [query("q2")]], { approvalProvider: approve });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(events.find((event) => event.type === "approval_pending")).toMatchObject({ only: "Allow in this chat", tier: "read", description: expect.stringContaining('Production database "shop"') });
    expect(JSON.stringify(events.filter((event) => event.type === "approval_pending"))).not.toContain(LITERAL);
    expect(port.needsApproval(connection(), session.sessionId)).toBe(false);
    expect(port.needsApproval(connection(), "another chat")).toBe(true);
  });

  it("does not reach the database when the user says no, and lists it", async () => {
    const { tools, read, directory } = setup();
    const { events } = await run(tools, [[query("q1")]], { approvalProvider: async () => "deny" });
    expect(read).not.toHaveBeenCalled();
    expect(resultOf(events, "q1")).toMatchObject({ ok: false, summary: expect.stringContaining("said no") });
    expect(everythingIn(directory)).toContain("You said no.");
  });

  it("runs without asking where the user chose that, and never for a list of names", async () => {
    const { tools, read } = setup({ connections: [connection({ asks: false })] });
    const approve = vi.fn(async () => "deny" as const);
    const { events } = await run(tools, [[{ id: "l1", name: "database_list", input: {} }, query("q1")]], { approvalProvider: approve });
    expect(approve).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    expect(resultOf(events, "l1").result).toMatchObject({ connections: [{ name: "shop", access: "read only", sharedTables: 3 }] });
  });

  it("is refused in a run with nobody to ask", async () => {
    const { tools, read } = setup();
    const { events } = await run(tools, [[query("q1")]], { autonomousApprovalPolicy: "deny" });
    expect(read).not.toHaveBeenCalled();
    expect(resultOf(events, "q1").summary).toContain("no interactive approver");
  });

  it("marks the chat as having read outside content", async () => {
    const { tools } = setup({ connections: [connection({ asks: false })] });
    const reviewed: ApprovalReviewRequest[] = [];
    const { session } = await run(tools, [[query("q1")]], { approvalReviewer: async (request) => { reviewed.push(request); return null; } });
    expect(session.untrustedContentSources).toEqual(["database"]);
  });
});

describe("what the agent is told", () => {
  const call = { chat: "chat", toolCallId: "t" };

  it("is offered the tools only while something is shared", async () => {
    const none = await run(setup({ connections: [] }).tools, [[query("q1")]]);
    expect(resultOf(none.events, "q1").ok).toBe(false);
    expect(setup({ connections: [] }).tools.available()).toBe(false);
  });

  it("is never told an address or a login", async () => {
    const failure = { kind: "unreachable" as const, message: "Nothing answered at that address and port.", detail: "connect ECONNREFUSED 10.1.2.3:5432", code: "ECONNREFUSED" };
    expect(JSON.stringify(failureForAgent(failure))).not.toContain("10.1.2.3");
    const { tools, read } = setup();
    read.mockRejectedValueOnce(new DatabaseError({ kind: "password", message: "The user name or password was not accepted.", detail: 'password authentication failed for user "blacksite_agent"', code: "28P01" }));
    expect(JSON.stringify(await tools.dispatch("query", { sql: "select 1" }, call))).not.toContain("blacksite_agent");
  });

  it("gets Postgres's own words, hint and place for a mistake in its statement", async () => {
    const { tools, read } = setup();
    read.mockRejectedValueOnce(new DatabaseError({ kind: "statement", message: 'column "emial" does not exist', code: "42703", hint: 'Perhaps you meant "customers.email".', position: 8 }));
    expect(await tools.dispatch("query", { sql: "select emial from customers" }, call)).toEqual({ ok: false, error: 'column "emial" does not exist', code: "42703", hint: 'Perhaps you meant "customers.email".', position: 8 });
  });

  it("names the connections when it asks for one that is not there", async () => {
    const { tools } = setup({ connections: [connection(), connection({ id: "c2", name: "billing" })] });
    expect(await tools.dispatch("query", { sql: "select 1" }, call)).toMatchObject({ ok: false, error: expect.stringContaining("shop, billing") });
  });
});

describe("the statement the user can open", () => {
  it("has its values in place, and leaves text that only looks like one alone", () => {
    expect(withParams(`select '$1', "$1", $1, $2, $3 -- $1`, ["it's", 5, null])).toBe(`select '$1', "$1", 'it''s', 5, NULL -- $1`);
    expect(withParams("select $tag$ $1 $tag$, $1", ["a\\b"])).toBe("select $tag$ $1 $tag$, E'a\\\\b'");
    expect(withParams("select $10", ["a"])).toBe("select $10");
  });
});
