/*
  Newer Claude models tie each piece of reasoning to exactly what came before it, and OpenAI's drop
  reasoning whose history changed. Blacksite's context block used to move along the conversation, so
  every tool round changed the message before the last reasoning: the next request failed, or the
  model lost its own thinking. These drive a real session over a stubbed fetch and check the only
  thing that matters on the wire: what was sent once is sent again unchanged, with news at the end.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage, ContextSection } from "@blacksite-agent/llm";
import { anthropicSseStream, eventFrame, responsesReasoningToolCallTurn, responsesTextTurn, streamFromChunks } from "@blacksite-agent/llm/testing";
import { AgentSession, type AgentEvent, type AgentSessionOptions } from "../../src/agent-session.js";
import { AttachedCopies, withAttachedCopies, withoutAttachedCopies } from "../../src/context/attached-copies.js";

vi.mock("node:fs/promises", async (original) => ({ ...(await original<typeof import("node:fs/promises")>()), mkdir: vi.fn(async () => {}) }));
afterEach(() => { vi.unstubAllGlobals(); });

type Body = Record<string, unknown>;
type Route = "anthropic" | "mantle" | "bedrock" | "openrouter" | "responses";

const bedrock = { region: "us-east-1", accessKeyId: "AKIA_TEST", secretAccessKey: "secret" };
const ROUTES: Record<Route, Partial<AgentSessionOptions>> = {
  anthropic: { provider: "anthropic", model: "claude-opus-5-6", thinking: { enabled: true, budgetTokens: 4000, effort: "medium" } },
  mantle: { provider: "bedrock", bedrockApi: "mantle", bedrock, model: "anthropic.claude-sonnet-5-5", thinking: { enabled: true, budgetTokens: 4000, effort: "medium" } },
  bedrock: { provider: "bedrock", bedrockApi: "converse", bedrock, model: "us.anthropic.claude-opus-5-6", thinking: { enabled: true, budgetTokens: 4000, effort: "medium" } },
  openrouter: { provider: "openrouter", model: "anthropic/claude-opus-5.6", thinking: { enabled: true, budgetTokens: 4000, effort: "medium" } },
  responses: { provider: "openai", model: "gpt-6.2-sol", useResponsesApi: true, reasoningEffort: "medium" },
};

/** Named parts, so a change to one of them can be told from the rest. */
function workspace(changes: () => number) {
  return async () => {
    const n = changes();
    const sections: ContextSection[] = [
      { key: "instructions", text: "## Instructions\nUse tabs." },
      { key: "roots", text: `## Roots\n${"apps/service, ".repeat(60)}` },
      { key: "git", text: `## Git\n${n} files changed` },
    ];
    const combined = sections.map((section) => section.text).join("\n\n");
    return { combined, stable: sections.slice(0, 2).map((section) => section.text).join("\n\n"), live: sections[2]!.text, sections };
  };
}

function createSession(route: Route, extra: Partial<AgentSessionOptions> = {}): AgentSession {
  let refresh = 0;
  return new AgentSession({
    apiKey: "test-key",
    systemPrompt: "You are the fixture agent.",
    workspaceRoot: "C:/workspace",
    runtime: { handleMessage: vi.fn(async () => ({ result: { ok: true, content: "# Readme\nhello" } })) } as never,
    context: { workspaceState: { get: (_key: string, fallback: unknown) => fallback, update: async () => {} } } as never,
    memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" } as never,
    maxIterations: 6,
    checkpointingEnabled: false,
    retryPolicy: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    workspaceContextProvider: workspace(() => ++refresh),
    ...ROUTES[route],
    ...extra,
  } as AgentSessionOptions);
}

function sse(lines: Body[]): ReadableStream<Uint8Array> {
  return streamFromChunks([...lines.map((line) => `data: ${JSON.stringify(line)}\n\n`), "data: [DONE]\n\n"].map((text) => new TextEncoder().encode(text)));
}

function toolTurn(route: Route, n: number): ReadableStream<Uint8Array> {
  const path = `file-${n}.md`;
  if (route === "anthropic" || route === "mantle") return anthropicSseStream([
    { type: "message_start", message: { usage: { input_tokens: 100 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: `SIG_${n}` } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: `toolu_${n}`, name: "file_read", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path }) } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
  ]);
  if (route === "bedrock") return streamFromChunks([
    eventFrame("messageStart", { role: "assistant" }),
    eventFrame("contentBlockDelta", { delta: { reasoningContent: { signature: `SIG_${n}` } }, contentBlockIndex: 0 }),
    eventFrame("contentBlockStop", { contentBlockIndex: 0 }),
    eventFrame("contentBlockStart", { start: { toolUse: { toolUseId: `tooluse_${n}`, name: "file_read" } }, contentBlockIndex: 1 }),
    eventFrame("contentBlockDelta", { delta: { toolUse: { input: JSON.stringify({ path }) } }, contentBlockIndex: 1 }),
    eventFrame("contentBlockStop", { contentBlockIndex: 1 }),
    eventFrame("messageStop", { stopReason: "tool_use" }),
    eventFrame("metadata", { usage: { inputTokens: 100, outputTokens: 20 } }),
  ]);
  if (route === "responses") return responsesReasoningToolCallTurn({
    reasoningId: `rs_${n}`, summaryText: "Read it.", encryptedContent: `ENC_${n}`, callId: `call_${n}`, toolName: "file_read", toolArgs: { path },
  });
  return sse([
    { choices: [{ delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: "file_read", arguments: JSON.stringify({ path }) } }] }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 20 } },
  ]);
}

function textTurn(route: Route): ReadableStream<Uint8Array> {
  if (route === "anthropic" || route === "mantle") return anthropicSseStream([
    { type: "message_start", message: { usage: { input_tokens: 100 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
  ]);
  if (route === "bedrock") return streamFromChunks([
    eventFrame("messageStart", { role: "assistant" }),
    eventFrame("contentBlockDelta", { delta: { text: "Done." }, contentBlockIndex: 0 }),
    eventFrame("contentBlockStop", { contentBlockIndex: 0 }),
    eventFrame("messageStop", { stopReason: "end_turn" }),
    eventFrame("metadata", { usage: { inputTokens: 100, outputTokens: 5 } }),
  ]);
  if (route === "responses") return responsesTextTurn("Done.");
  return sse([
    { choices: [{ delta: { role: "assistant", content: "Done." }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5 } },
  ]);
}

/** Cache markers say where to cache and are not part of what the model reads. */
function withoutMarkers(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((item) => !(item && typeof item === "object" && "cachePoint" in item)).map(withoutMarkers);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "cache_control" && key !== "prompt_cache_breakpoint").map(([key, inner]) => [key, withoutMarkers(inner)]));
}
const historyOf = (body: Body): unknown[] => (body["messages"] ?? body["input"]) as unknown[];
/** OpenRouter turns a marked string back into a one-part list and out again; both say the same. */
const comparable = (body: Body): string[] => (withoutMarkers(historyOf(body)) as Body[]).map((message) =>
  JSON.stringify(typeof message["content"] === "string" ? { ...message, content: [{ type: "text", text: message["content"] }] } : message));

function stubFetch(turns: Array<ReadableStream<Uint8Array> | { status: number; body: string }>) {
  const bodies: Body[] = [];
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Body);
    const turn = turns.shift()!;
    return "status" in turn
      ? { ok: false, status: turn.status, headers: new Headers(), text: async () => turn.body }
      : { ok: true, status: 200, headers: new Headers(), body: turn };
  });
  vi.stubGlobal("fetch", fetchMock);
  return bodies;
}

async function run(session: AgentSession, prompt: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of session.send(prompt)) events.push(event);
  return events;
}

describe("a route that must be sent the same history", () => {
  for (const route of Object.keys(ROUTES) as Route[]) {
    it(`${route}: every request starts with the one before it`, async () => {
      const bodies = stubFetch([toolTurn(route, 1), toolTurn(route, 2), textTurn(route), textTurn(route)]);
      const session = createSession(route);
      await run(session, "Read both files.");
      await run(session, "Thanks. Anything else?");
      expect(bodies).toHaveLength(4);

      for (let i = 1; i < bodies.length; i++) {
        const before = comparable(bodies[i - 1]!), after = comparable(bodies[i]!);
        expect(after.length).toBeGreaterThan(before.length);
        expect(after.slice(0, before.length)).toEqual(before);
        for (const field of ["system", "instructions", "tools", "toolConfig"]) {
          expect(withoutMarkers(bodies[i]![field])).toEqual(withoutMarkers(bodies[i - 1]![field]));
        }
      }
      // The first message has the whole block; each later one only what changed since.
      const added = bodies.map((body, i) => comparable(body).slice(i ? comparable(bodies[i - 1]!).length : 0).join("\n"));
      expect(added[0]).toContain("Use tabs.");
      expect(added[0]).toContain("1 files changed");
      for (let i = 1; i < added.length; i++) {
        expect(added[i]).toContain(`${i + 1} files changed`);
        expect(added[i]).not.toContain("Use tabs.");
      }
    });
  }

  it("leaves other models as they were: one block, moving with the conversation", async () => {
    const bodies = stubFetch([toolTurn("anthropic", 1), textTurn("anthropic")]);
    await run(createSession("anthropic", { model: "claude-sonnet-4-6" }), "Read it.");
    expect(JSON.stringify(historyOf(bodies[1]!)[0])).not.toContain("blacksite-context");
    expect(JSON.stringify(historyOf(bodies[1]!).at(-1))).toContain("Use tabs.");
  });
});

const BOUND = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to \"drop_block\"." } });

describe("reasoning a model refuses to read back", () => {
  for (const route of ["anthropic", "mantle", "bedrock"] as const) {
    it(`${route}: drops it, retries once, and keeps what the model thinks afterwards`, async () => {
      const refusal = { status: 400, body: route === "bedrock" ? JSON.stringify({ message: BOUND }) : BOUND };
      const bodies = stubFetch([toolTurn(route, 1), refusal, toolTurn(route, 2), textTurn(route)]);
      const events = await run(createSession(route), "Read both files.");
      expect(bodies).toHaveLength(4);
      expect(JSON.stringify(bodies[1])).toContain("SIG_1");
      expect(JSON.stringify(bodies[2])).not.toContain("SIG_1");
      expect(JSON.stringify(bodies[3])).not.toContain("SIG_1");
      expect(JSON.stringify(bodies[3])).toContain("SIG_2");
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(events.at(-1)?.type === "turn_complete" || events.some((event) => event.type === "turn_complete")).toBe(true);
    });
  }

  it("reports the error when there is nothing left to drop", async () => {
    const refusal = { status: 400, body: BOUND };
    const bodies = stubFetch([toolTurn("anthropic", 1), refusal, refusal]);
    const events = await run(createSession("anthropic"), "Read it.");
    expect(bodies).toHaveLength(3);
    expect(JSON.stringify(events)).toContain("bound to a different conversation");
  });
});

describe("AttachedCopies", () => {
  const user = (content: string): AgentMessage => ({ role: "user", content });
  const reply = (content: string): AgentMessage => ({ role: "assistant", content });
  const parts = (git: string): ContextSection[] => [{ key: "rules", text: `## Rules\n${"Use tabs. ".repeat(40)}` }, { key: "git", text: `## Git\n${git}` }];
  const whole = (git: string): string => `<whole>${parts(git).map((part) => part.text).join("\n")}</whole>`;
  const attach = (copies: AttachedCopies, messages: AgentMessage[], git: string): string | undefined => {
    const plan = copies.plan(messages, parts(git), whole(git));
    plan.commit();
    return plan.text;
  };

  it("attaches the whole block once, then changes, then nothing", () => {
    const copies = new AttachedCopies();
    const messages = [user("one")];
    expect(attach(copies, messages, "clean")).toBe(whole("clean"));
    messages.push(reply("ok"), user("two"));
    const update = attach(copies, messages, "2 changed")!;
    expect(update).toContain("2 changed");
    expect(update).not.toContain("Use tabs.");
    messages.push(reply("ok"), user("three"));
    expect(attach(copies, messages, "2 changed")).toBeUndefined();
    expect(messages[4]!.attached).toBeUndefined();
  });

  it("plans the newest message afresh on a retry", () => {
    const copies = new AttachedCopies();
    const messages = [user("one"), reply("ok"), user("two")];
    copies.plan(messages.slice(0, 1), parts("clean"), whole("clean")).commit();
    attach(copies, messages, "1 changed");
    expect(attach(copies, messages, "2 changed")).toContain("2 changed");
    expect(messages[2]!.attached).not.toContain("1 changed");
    // Back to what the first message already said: nothing is due, and the stale copy goes.
    expect(attach(copies, messages, "clean")).toBeUndefined();
    expect(messages[2]!.attached).toBeUndefined();
  });

  it("starts over when history no longer holds the copies it knows", () => {
    const copies = new AttachedCopies();
    const messages = [user("one")];
    attach(copies, messages, "clean");
    messages.push(reply("ok"), user("two"));
    attach(copies, messages, "1 changed");
    // Compaction removed the message with the whole block.
    const compacted = [...messages.slice(1), reply("ok"), user("three")];
    expect(attach(copies, compacted, "1 changed")).toBe(whole("1 changed"));
    // A saved chat reopened: its copies are known by their text only.
    const restored = JSON.parse(JSON.stringify([...messages, reply("ok"), user("three")])) as AgentMessage[];
    expect(attach(new AttachedCopies(), restored, "1 changed")).toBe(whole("1 changed"));
  });

  it("goes back to what a rewound conversation knew", () => {
    const copies = new AttachedCopies();
    const messages = [user("one")];
    attach(copies, messages, "clean");
    messages.push(reply("ok"), user("two"));
    attach(copies, messages, "1 changed");
    messages.push(reply("ok"), user("three"));
    attach(copies, messages, "1 changed");
    const rewound = [messages[0]!, reply("other"), user("again")];
    expect(attach(copies, rewound, "1 changed")).toContain("1 changed");
  });

  it("changes nothing until committed, and never sends its own field", () => {
    const copies = new AttachedCopies();
    const messages = [user("one")];
    const plan = copies.plan(messages, parts("clean"), whole("clean"));
    expect(messages[0]!.attached).toBeUndefined();
    const sent = withAttachedCopies(messages, plan);
    expect(sent[0]).toEqual({ role: "user", content: [{ type: "text", text: "one" }, { type: "text", text: whole("clean") }] });
    plan.commit();
    expect(withoutAttachedCopies(messages)).toEqual([{ role: "user", content: "one" }]);
    expect(copies.plan([user("one"), reply("done")], parts("clean"), whole("clean"))).toMatchObject({ index: -1 });
  });
});
