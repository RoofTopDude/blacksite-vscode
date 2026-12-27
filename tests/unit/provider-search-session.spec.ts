/**
 * A provider's own web search as the chat shows and bills it, for the routes where that differs from
 * a call that arrives whole: Google reports a search before it has its sources, and AWS runs one as a
 * request apart from the model's.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentEvent, type AgentSessionOptions } from "../../src/agent-session.js";
import { BrowserApprovalCoordinator } from "../../src/browser/approval-coordinator.js";
import type { HostedSearchSwitch } from "../../src/browser/approval-types.js";
import { DomainPolicy } from "../../src/browser/domain-policy.js";
import { ResearchService } from "../../src/browser/research-service.js";
import { eventFrame, geminiSseStream, streamFromChunks, successStream } from "@blacksite-agent/llm/testing";

afterEach(() => { vi.unstubAllGlobals(); });

const ANY = { scope: "any" as const, allowedDomains: [], deniedDomains: [] };

function session(extra: Record<string, unknown>) {
  return new AgentSession({
    apiKey: "test", systemPrompt: "Test", workspaceRoot: "C:/workspace",
    runtime: { handleMessage: vi.fn(async () => ({ result: { ok: true } })) },
    context: { workspaceState: { get: (_key: string, fallback: unknown) => fallback, update: async () => {} } },
    memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
    researchProvider: { dispatch: vi.fn(async () => ({ ok: true })), hostedSearch: () => ANY },
    maxIterations: 3, checkpointingEnabled: false,
    retryPolicy: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
    ...extra,
  } as unknown as AgentSessionOptions);
}

async function run(s: AgentSession): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of s.send("What is the current Node LTS?")) events.push(event);
  return events;
}
const of = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) => events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);

describe("Google Search in the chat", () => {
  const call = (index: number, id: string) => [
    { index, step: { type: "google_search_call", id, arguments: { queries: ["node lts"] } }, event_type: "step.start" },
    { index, event_type: "step.stop" },
  ];
  const answer = (index: number) => [
    { index, step: { type: "model_output" }, event_type: "step.start" },
    { index, delta: { type: "text", text: "Node 24." }, event_type: "step.delta" },
    { index, delta: { type: "text_annotation_delta", annotations: [{ type: "url_citation", url: "https://nodejs.org/", title: "nodejs.org" }] }, event_type: "step.delta" },
    { index, event_type: "step.stop" },
    { interaction: { id: "v1", status: "completed", usage: { total_input_tokens: 10, total_output_tokens: 5 } }, event_type: "interaction.completed" },
  ];
  const gemini = { provider: "gemini", model: "gemini-helium" };

  it("shows one row for a search, from its start to its sources", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(geminiSseStream([
      ...call(0, "s1"),
      { index: 1, step: { type: "google_search_result", call_id: "s1", result: [{ search_suggestions: "<div>chips</div>" }] }, event_type: "step.start" },
      { index: 1, event_type: "step.stop" },
      ...answer(2),
    ]))));
    const events = await run(session(gemini));
    expect(of(events, "tool_call_start").map((event) => [event.toolCallId, event.toolName, event.input])).toEqual([["s1", "web_search", { query: "node lts" }]]);
    expect(of(events, "tool_call_result").map((event) => event.result)).toEqual([
      { ok: true, hosted: "Google", query: "node lts", results: [{ title: "nodejs.org", url: "https://nodejs.org/" }], suggestionsHtml: "<div>chips</div>" },
    ]);
    expect(of(events, "usage_update")[0]).toMatchObject({ webSearchRequests: 1 });
  });

  it("closes the row of a search whose reply broke off, then of the one that replaced it", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(geminiSseStream([...call(0, "lost"), { index: 1, step: { type: "model_output" }, event_type: "step.start" }, { index: 1, delta: { type: "text", text: "Nod" }, event_type: "step.delta" }], { done: false })))
      .mockResolvedValue(new Response(geminiSseStream([...call(0, "kept"), ...answer(1)]))));
    const events = await run(session(gemini));
    const results = of(events, "tool_call_result").map((event) => [event.toolCallId, (event.result as { ok: boolean }).ok]);
    expect(results).toEqual([["lost", false], ["kept", true]]);
    expect(of(events, "tool_call_start")).toHaveLength(2);
  });

  it("closes it when the reply fails outright", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(geminiSseStream([...call(0, "lost"), { error: { code: "permission_denied", message: "Key revoked." }, event_type: "error" }]))));
    const events = await run(session({ ...gemini, retryPolicy: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } }));
    expect(of(events, "tool_call_result").map((event) => event.toolCallId)).toEqual(["lost"]);
    expect(of(events, "error")).toHaveLength(1);
  });
});

describe("AWS search in the chat", () => {
  /** The real research service, on a chat where the user answers the consent card. */
  function research(decision: "session" | "deny") {
    const policy = new DomainPolicy({ allowedDomains: [], deniedDomains: [], unknownDomainPolicy: "ask", searchProvider: "none" });
    const approvals = new BrowserApprovalCoordinator(policy, { ask: async (proposal) => ({ id: proposal.id, decision }) });
    let on = false;
    const hosted: HostedSearchSwitch = { enabled: () => on, policy: () => (on ? ANY : undefined), enable: async () => { on = true; }, declined: () => false, decline: () => {} };
    const service = new ResearchService(approvals, async () => undefined, undefined, hosted);
    return {
      dispatch: (_type: string, payload: Record<string, unknown>, signal: unknown, anchor: unknown, context: unknown) => service.dispatch("search", payload, signal as never, { sessionId: "s", turnId: "t", toolCallId: "c", ...(anchor as object) } as never, context as never),
      hostedSearch: () => (on ? ANY : undefined),
    };
  }
  const asks = () => new Response(streamFromChunks([
    eventFrame("contentBlockStart", { start: { toolUse: { toolUseId: "t1", name: "web_search" } }, contentBlockIndex: 0 }),
    eventFrame("contentBlockDelta", { delta: { toolUse: { input: JSON.stringify({ query: "node lts" }) } }, contentBlockIndex: 0 }),
    eventFrame("contentBlockStop", { contentBlockIndex: 0 }),
    eventFrame("messageStop", { stopReason: "tool_use" }),
    eventFrame("metadata", { usage: { inputTokens: 10, outputTokens: 5 } }),
  ]));
  const FOUND = { results: [{ title: "Node releases", url: "https://nodejs.org/", text: "v24 is LTS" }] };
  const bedrock = { provider: "bedrock", model: "us.amazon.nova-2-pro-v1:0", bedrock: { region: "us-east-1", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret" } };
  const stub = () => {
    let models = 0;
    const fetch = vi.fn(async (url: string | URL) => String(url).includes("bedrock-agentcore")
      ? new Response(JSON.stringify(FOUND))
      : models++ === 0 ? asks() : new Response(successStream("Node 24.")));
    vi.stubGlobal("fetch", fetch);
    return (host: string) => fetch.mock.calls.filter(([url]) => String(url).includes(host)).length;
  };

  it("searches as soon as it is allowed, shows the query and its links, and bills it once", async () => {
    const requests = stub();
    const events = await run(session({ ...bedrock, researchProvider: research("session") }));
    expect(requests("bedrock-agentcore")).toBe(1);
    const start = of(events, "tool_call_start").find((event) => event.toolName === "web_search")!;
    expect(start.input).toEqual({ query: "node lts" });
    const result = of(events, "tool_call_result").find((event) => event.toolName === "web_search")!;
    expect(JSON.stringify(result.result)).toContain("https://nodejs.org/");
    expect(of(events, "usage_update").map((event) => event.webSearchRequests ?? 0)).toEqual([0, 1]);
  });

  it("sends no search when the user declines", async () => {
    const requests = stub();
    const events = await run(session({ ...bedrock, researchProvider: research("deny") }));
    expect(requests("bedrock-agentcore")).toBe(0);
    expect(of(events, "usage_update").map((event) => event.webSearchRequests ?? 0)).toEqual([0, 0]);
  });
});
