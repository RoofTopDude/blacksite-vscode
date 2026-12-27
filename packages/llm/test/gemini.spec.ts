/**
 * Google Gemini over the Interactions API: the request it is sent, the stream it answers with, and
 * the rule everything else hangs on, that its thoughts go back exactly as they came.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assistantMessageFromTurn,
  ProviderTurnRunner,
  completeText,
  compressHistory,
  createModelClient,
  extractContextOverflowLimit,
  fetchModels,
  geminiPricing,
  getContextLength,
  getMaxOutputTokens,
  getModelPricing,
  isContextOverflowErrorMessage,
  planThinking,
  resolveGeminiThinkingLevel,
  supportedGeminiThinkingLevels,
  toGeminiSchema,
  toGeminiSteps,
  toResponsesInputItems,
  type AgentMessage,
  type ModelClientConfig,
  type ModelRequest,
  type ProviderTurnStreamEvent,
} from "../src/index.js";
import { geminiSseStream, geminiTurn, geminiTurnEvents } from "../src/testing/index.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const READ_FILE = { name: "read_file", description: "Read a file", input_schema: { type: "object" as const, properties: { path: { type: "string" } }, required: ["path"] } };

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  const model = overrides.model ?? "gemini-helium";
  return {
    model,
    system: "You are a test.",
    systemSummary: "",
    contextTail: "",
    messages: [{ role: "user", content: "Hello" }],
    tools: { wire: [READ_FILE], deferred: new Set() },
    thinking: planThinking({ model, provider: "gemini", configuredMaxTokens: 8192, ceiling: 65_536, thinkingEnabled: false, budgetTokens: 0, effort: undefined, temperature: 0.5 }),
    conversationId: "c1",
    turnIndex: 0,
    ...overrides,
  };
}

const client = (config: Partial<ModelClientConfig> = {}) => createModelClient({ provider: "gemini", apiKey: "test-key", retryPolicy: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 }, ...config });
const stub = (...bodies: Array<ReadableStream<Uint8Array> | Response>) => {
  const fetch = vi.fn();
  for (const body of bodies) fetch.mockResolvedValueOnce(body instanceof Response ? body : new Response(body));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
const sent = (fetch: ReturnType<typeof vi.fn>, call = 0) => JSON.parse(String((fetch.mock.calls[call]![1] as RequestInit).body)) as Record<string, any>;
const errorBody = (error: Record<string, unknown>, status: number) => new Response(JSON.stringify([{ error }]), { status });

async function collect(stream: AsyncIterable<ProviderTurnStreamEvent>): Promise<ProviderTurnStreamEvent[]> {
  const events: ProviderTurnStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
const run = (config: Partial<ModelClientConfig> = {}, overrides: Partial<ModelRequest> = {}) => collect(client(config).stream(request(overrides)));

describe("the request", () => {
  it("sends the conversation without asking Google to keep it", async () => {
    const fetch = stub(geminiTurn({ text: ["Hi"] }));
    await run({}, { contextStable: "Project rules.", systemSummary: "Earlier work.", contextTail: "Open file: a.ts" });
    const [url, init] = fetch.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(init.headers).toMatchObject({ "x-goog-api-key": "test-key", "x-goog-api-client": expect.stringMatching(/^blacksite-vscode\/[\d.]+$/) });
    const body = sent(fetch);
    expect(body).toMatchObject({ model: "gemini-helium", store: false, stream: true });
    expect(body["system_instruction"]).toContain("You are a test.\n\nProject rules.");
    expect(body["system_instruction"]).toContain("Earlier work.");
    // What changes on every request comes last, so the rest is read from cache.
    expect(body["input"]).toEqual([
      { type: "user_input", content: [{ type: "text", text: "Hello" }] },
      { type: "user_input", content: [{ type: "text", text: "Open file: a.ts" }] },
    ]);
    expect(body["tools"]).toEqual([{ type: "function", name: "read_file", description: "Read a file", parameters: READ_FILE.input_schema }]);
    // Gemini 4 takes no sampling settings.
    expect(body["generation_config"]).toEqual({ max_output_tokens: 8192, thinking_summaries: "auto" });
  });

  it("leaves the tools out when there are none", async () => {
    const fetch = stub(geminiTurn({ text: ["Hi"] }));
    await run({}, { tools: { wire: [], deferred: new Set() } });
    expect(sent(fetch)).not.toHaveProperty("tools");
  });

  it.each([
    ["gemini-helium", "none", "minimal"],
    ["gemini-helium", "max", "xhigh"],
    ["gemini-4-carbon", "xhigh", "high"],
    ["gemini-4-neon", "minimal", "low"],
    ["gemini-3-pro-preview", "medium", "low"],
    ["gemini-3.8-flash", "high", "high"],
    ["gemini-9-unheard-of", "xhigh", "high"],
  ] as const)("sends %s the nearest level it has to %s", async (model, effort, level) => {
    const fetch = stub(geminiTurn({ text: ["Hi"] }));
    await run({ reasoningEffort: effort }, { model });
    expect(sent(fetch)["generation_config"]["thinking_level"]).toBe(level);
  });

  it("says nothing about thinking to a model with no documented levels", async () => {
    const fetch = stub(geminiTurn({ text: ["Hi"] }));
    await run({ reasoningEffort: "high" }, { model: "gemma-4-31b-it" });
    expect(sent(fetch)["generation_config"]).toEqual({ max_output_tokens: 8192 });
    expect(supportedGeminiThinkingLevels("gemini-2.5-pro")).toEqual([]);
    expect(resolveGeminiThinkingLevel("gemini-2.5-pro", "high")).toBeUndefined();
  });

  it("sends pictures, sound and video under Google's names for them, and says what it left out", async () => {
    const fetch = stub(geminiTurn({ text: ["Seen"] }));
    await run({}, { messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1n" } },
      { type: "audio", name: "note.mp3", source: { type: "base64", media_type: "audio/mpeg", data: "bXAz" } },
      { type: "video", source: { type: "base64", media_type: "video/quicktime", data: "bW92" } },
      { type: "video", name: "old.mkv", source: { type: "base64", media_type: "video/x-matroska", data: "bWt2" } },
      { type: "text", text: "What is this?" },
    ] }] });
    expect(sent(fetch)["input"]).toEqual([{ type: "user_input", content: [
      { type: "image", mime_type: "image/png", data: "aW1n" },
      { type: "text", text: "note.mp3:" },
      { type: "audio", mime_type: "audio/mp3", data: "bXAz" },
      { type: "video", mime_type: "video/mov", data: "bW92" },
      { type: "text", text: expect.stringContaining("old.mkv") },
      { type: "text", text: "What is this?" },
    ] }]);
  });
});

describe("a turn", () => {
  it("streams a thought, text and calls, and puts them back in the order they came", async () => {
    const thought = { summary: ["Looking at ", "the file."], signature: "sig-1" };
    stub(geminiTurn({ thought, text: ["I will ", "read it."], calls: [
      { id: "call_1", name: "read_file", args: { path: "a.txt" }, signature: "call-sig" },
      { id: "call_2", name: "read_file", args: { path: "b.txt" } },
    ], usage: { total_cached_tokens: 600, total_output_tokens: 40, total_thought_tokens: 25 } }));
    const events: ProviderTurnStreamEvent[] = [];
    const result = await new ProviderTurnRunner().run(() => client().stream(request()), { emit: (event) => { events.push(event as ProviderTurnStreamEvent); } }, { label: "gemini", model: "gemini-helium" });

    expect(events.filter((event) => event.type === "thinking_delta").map((event) => (event as { text: string }).text).join("")).toBe("Looking at the file.");
    expect(result).toMatchObject({ text: "I will read it.", stopReason: "tool_use" });
    // Cached input is billed apart, and thinking is billed as output.
    expect(result.usage).toMatchObject({ inputTokens: 400, cacheReadTokens: 600, cacheWriteTokens: 0, outputTokens: 65 });

    const history: AgentMessage[] = [
      { role: "user", content: "Read a.txt and b.txt" },
      assistantMessageFromTurn(result),
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "call_1", content: "alpha" },
        { type: "tool_result", tool_use_id: "call_2", content: "" },
      ] },
    ];
    expect(toGeminiSteps(history)).toEqual([
      { type: "user_input", content: [{ type: "text", text: "Read a.txt and b.txt" }] },
      { type: "thought", signature: "sig-1", summary: [{ type: "text", text: "Looking at the file." }] },
      { type: "model_output", content: [{ type: "text", text: "I will read it." }] },
      { type: "function_call", id: "call_1", name: "read_file", arguments: { path: "a.txt" }, signature: "call-sig" },
      { type: "function_call", id: "call_2", name: "read_file", arguments: { path: "b.txt" } },
      { type: "function_result", name: "read_file", call_id: "call_1", result: [{ type: "text", text: "alpha" }] },
      { type: "function_result", name: "read_file", call_id: "call_2", result: [{ type: "text", text: "(no output)" }] },
    ]);
    // Another provider reading this history must not meet Google's blocks.
    expect(JSON.stringify(toResponsesInputItems(history))).not.toMatch(/sig-1|call-sig|thought/);
  });

  it("keeps a thought that has a signature and no summary", async () => {
    stub(geminiTurn({ thought: { signature: "sig-2" }, text: ["Done"] }));
    const events = await run();
    expect(events.find((event) => event.type === "provider_native_block")).toMatchObject({ block: { provider: "gemini", block: { type: "thought", signature: "sig-2" } } });
  });

  it("does not send back a thought that was cut off before it was signed", () => {
    expect(toGeminiSteps([{ role: "assistant", content: [
      { type: "provider_native", provider: "gemini", block: { type: "thought", signature: "", summary: [] } },
      { type: "provider_native", provider: "codex", block: { type: "custom_tool_call", call_id: "x" } },
      { type: "thinking", thinking: "Claude's", signature: "s" },
      { type: "text", text: "Hi" },
    ] }])).toEqual([{ type: "model_output", content: [{ type: "text", text: "Hi" }] }]);
  });

  it("answers no call that is not in the request, and none twice", () => {
    const result = { type: "tool_result" as const, tool_use_id: "call_9", content: "x" };
    expect(toGeminiSteps([{ role: "user", content: [result, { type: "text", text: "Go on" }] }])).toEqual([{ type: "user_input", content: [{ type: "text", text: "Go on" }] }]);
    expect(toGeminiSteps([
      { role: "assistant", content: [{ type: "tool_use", id: "call_9", name: "read_file", input: {} }] },
      { role: "user", content: [result, result] },
    ]).filter((step) => step.type === "function_result")).toHaveLength(1);
  });

  it.each([
    ["incomplete", "max_tokens"],
    ["requires_continuation", "max_tokens"],
    ["cancelled", "cancelled"],
    ["completed", "end_turn"],
    ["something_new", "protocol_violation"],
  ])("reads the status %s as %s", async (status, reason) => {
    stub(geminiTurn({ text: ["Partial"], status }));
    expect(await run()).toContainEqual({ type: "stop_reason", reason });
  });

  it("never runs a call that was cut off", async () => {
    const events = geminiTurnEvents({ calls: [{ id: "call_1", name: "write_file", args: { path: "a.txt", content: "hello" } }], status: "incomplete" });
    const cut = events.filter((event) => !(event["event_type"] === "step.delta" && String((event["delta"] as Record<string, unknown>)["arguments"]).endsWith("}")));
    stub(geminiSseStream(cut));
    const seen = await run();
    expect(seen.some((event) => event.type === "tool_use_block")).toBe(false);
    expect(seen).toContainEqual({ type: "stop_reason", reason: "max_tokens" });
  });

  it("tries again after a call it cannot read", async () => {
    const events = geminiTurnEvents({ calls: [{ id: "call_1", name: "write_file", args: { path: "a.txt" } }] })
      .filter((event) => !(event["event_type"] === "step.delta" && String((event["delta"] as Record<string, unknown>)["arguments"]).endsWith("}")));
    stub(geminiSseStream(events));
    await expect(run()).rejects.toMatchObject({ name: "ProviderStreamError", retryable: true });
  });

  it("does not take a dropped connection for a finished reply", async () => {
    stub(geminiSseStream(geminiTurnEvents({ text: ["Half"] }).slice(0, -1), { done: false }));
    await expect(run()).rejects.toMatchObject({ name: "ProviderStreamError", retryable: true });
  });
});

describe("failures", () => {
  const streamError = (code: string | number, message = "Nope") => geminiSseStream([...geminiTurnEvents({ text: ["Half"] }).slice(0, -1), { error: { code, message }, event_type: "error" }]);

  it.each([["service_unavailable", true], ["gateway_timeout", true], [503, true], ["never_heard_of_it", true], ["quota_exceeded", false], ["invalid_request", false], [400, false]] as const)(
    "takes the stream error %s as retryable: %s", async (code, retryable) => {
      stub(streamError(code));
      await expect(run()).rejects.toMatchObject({ retryable, message: expect.stringContaining("Nope") });
    });

  it("reports a reply Google's rules stopped as a refusal, with the reason", async () => {
    stub(streamError("prohibited_content", "Blocked by policy"));
    const events = await run();
    expect(events).toContainEqual({ type: "notice", level: "warn", message: "Blocked by policy" });
    expect(events.at(-1)).toEqual({ type: "stop_reason", reason: "refusal" });
  });

  it("names a bad key, from the shape Google sends one in", async () => {
    stub(errorBody({ code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }] }, 400));
    await expect(run()).rejects.toThrow("Gemini 400 (API_KEY_INVALID): API key not valid. Please pass a valid API key.");
  });

  it("waits and tries again when it is rate limited, then gives the reason", async () => {
    const limited = () => errorBody({ code: "rate_limit_exceeded", message: "Slow down" }, 429);
    const fetch = stub(limited(), geminiTurn({ text: ["Hi"] }));
    expect(await run()).toContainEqual({ type: "text_delta", text: "Hi" });
    expect(fetch).toHaveBeenCalledTimes(2);
    stub(limited(), limited());
    await expect(run()).rejects.toThrow("Gemini 429 (rate_limit_exceeded): Slow down");
  });

  it("goes on without a thinking level the model turns out not to take", async () => {
    const fetch = stub(errorBody({ code: "invalid_request", message: "thinking_level 'high' is not supported for this model." }, 400), geminiTurn({ text: ["Hi"] }));
    const events = await run({ reasoningEffort: "high" }, { model: "gemini-9-unheard-of" });
    expect(events).toContainEqual({ type: "text_delta", text: "Hi" });
    expect(sent(fetch, 1)["generation_config"]).toEqual({ max_output_tokens: 8192 });
  });

  it("recognizes a conversation that no longer fits, and the size it has to fit", () => {
    const message = "Gemini 400 (INVALID_ARGUMENT): The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).";
    expect(isContextOverflowErrorMessage(message)).toBe(true);
    expect(extractContextOverflowLimit(message)).toBe(1_048_576);
  });
});

describe("tool schemas", () => {
  it("keeps what Gemini reads and drops what it would refuse", () => {
    expect(toGeminiSchema({
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        path: { type: "string", pattern: "^/", minLength: 1, default: "/", description: "Where", format: "uri" },
        when: { type: "string", format: "date-time" },
        mode: { const: "fast" },
        count: { type: "integer", minimum: 0, exclusiveMaximum: 10 },
        list: { type: "array", items: { type: "string", examples: ["a"] }, uniqueItems: true, maxItems: 5 },
        nullable: { type: ["string", "null"] },
      },
      required: ["path", "gone"],
      additionalProperties: false,
    })).toEqual({
      type: "object",
      properties: {
        path: { type: "string", description: "Where" },
        when: { type: "string", format: "date-time" },
        mode: { enum: ["fast"] },
        count: { type: "integer", minimum: 0 },
        list: { type: "array", items: { type: "string" }, maxItems: 5 },
        nullable: { type: ["string", "null"] },
      },
      required: ["path"],
      additionalProperties: false,
    });
  });

  it("writes references out, and stops at one that leads back to itself", () => {
    expect(toGeminiSchema({
      type: "object",
      properties: { node: { $ref: "#/$defs/Node", description: "Root" }, away: { $ref: "https://example.com/x.json" } },
      $defs: { Node: { type: "object", description: "A node", properties: { name: { type: "string" }, child: { $ref: "#/$defs/Node" } } } },
    })).toEqual({
      type: "object",
      properties: { node: { type: "object", description: "Root", properties: { name: { type: "string" }, child: {} } }, away: {} },
    });
  });

  it("turns a choice at the top into one object with every property", () => {
    expect(toGeminiSchema({
      oneOf: [
        { type: "object", properties: { id: { type: "string" }, a: { type: "string" } }, required: ["id", "a"] },
        { type: "object", properties: { id: { type: "string" }, b: { type: "number" } }, required: ["id"] },
      ],
    })).toEqual({ type: "object", properties: { id: { type: "string" }, a: { type: "string" }, b: { type: "number" } }, required: ["id"] });
    // A choice that only says which properties go together has nothing Gemini would enforce.
    expect(toGeminiSchema({ type: "object", properties: { a: {}, b: {} }, anyOf: [{ required: ["a"] }, { required: ["b"] }] })).toEqual({ type: "object", properties: { a: {}, b: {} } });
  });

  it("joins the parts of an allOf, and keeps a property that is itself called properties", () => {
    expect(toGeminiSchema({ allOf: [{ type: "object", properties: { a: { type: "string" } }, required: ["a"] }, { properties: { properties: { type: "object" } }, required: ["properties"] }] }))
      .toEqual({ type: "object", properties: { a: { type: "string" }, properties: { type: "object" } }, required: expect.arrayContaining(["a", "properties"]) });
    expect(toGeminiSchema(undefined)).toEqual({ type: "object", properties: {} });
  });
});

describe("helper calls", () => {
  const reply = (body: Record<string, unknown>) => new Response(JSON.stringify({ status: "completed", usage: { total_input_tokens: 10, total_output_tokens: 2, total_thought_tokens: 3 }, ...body }));
  const steps = [{ type: "thought", signature: "s" }, { type: "model_output", content: [{ type: "text", text: " A short " }, { type: "text", text: "answer " }] }];

  it("asks for one plain answer with as little thinking as the model has", async () => {
    const fetch = stub(reply({ steps }));
    const onUsage = vi.fn();
    const text = await completeText({ provider: "gemini", model: "gemini-helium", apiKey: "k", maxTokens: 100, systemPrompt: "S", userPrompt: "U", image: { mediaType: "image/png", data: "aW1n" }, onUsage });
    expect(text).toBe("A short answer");
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const body = sent(fetch);
    expect(body).toMatchObject({ store: false, system_instruction: "S", generation_config: { thinking_level: "minimal" } });
    expect(body).not.toHaveProperty("stream");
    // Thinking spends the same budget, so a hundred tokens of answer need room above them.
    expect(body["generation_config"]["max_output_tokens"]).toBeGreaterThan(1000);
  });

  it("asks again without a thinking level when the model does not take the one guessed for it", async () => {
    const refused = (message: string) => new Response(JSON.stringify({ error: { code: "invalid_request", message } }), { status: 400 });
    const request = { provider: "gemini" as const, model: "gemini-9-new", apiKey: "k", maxTokens: 100, systemPrompt: "S", userPrompt: "U" };
    const fetch = stub(refused("Thinking level low is not supported for this model."), reply({ steps }));
    await expect(completeText(request)).resolves.toBe("A short answer");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sent(fetch)["generation_config"]).toHaveProperty("thinking_level");
    expect(JSON.parse(String((fetch.mock.calls[1]![1] as RequestInit).body))["generation_config"]).not.toHaveProperty("thinking_level");
    // Anything else wrong with the request is not retried.
    const other = stub(refused("The image is too large."));
    await expect(completeText(request)).rejects.toThrow("The image is too large.");
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("summarizes a conversation, and splits one whose summary does not fit", async () => {
    const summary = (objective: string) => [{ type: "model_output", content: [{ type: "text", text: JSON.stringify({ objective }) }] }];
    const fetch = stub(reply({ status: "incomplete", steps: summary("cut") }), reply({ steps: summary("first") }), reply({ steps: summary("second") }));
    const text = await compressHistory({ provider: "gemini", model: "gemini-helium", apiKey: "k" }, [{ role: "user", content: "a" }, { role: "assistant", content: "b" }]);
    expect(JSON.parse(text)).toMatchObject({ objective: "second" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe("models and prices", () => {
  it("lists the models that hold a conversation, current ones first", async () => {
    const listed = (names: string[], nextPageToken?: string) => new Response(JSON.stringify({ models: names.map((name) => ({ name: `models/${name}`, displayName: name, inputTokenLimit: 1_048_576, outputTokenLimit: 1_048_576, thinking: true })), nextPageToken }));
    const fetch = stub(
      listed(["gemini-2.5-pro", "gemini-3.8-flash-tts", "gemini-nano-banana-3", "gemini-embedding-2", "lyria-4", "gemini-4-live"], "next"),
      listed(["gemma-4-31b-it", "gemini-4-carbon", "gemini-helium", "gemini-omni-1.2-flash"]),
    );
    const models = await fetchModels("gemini", "k");
    expect(models.map((model) => model.id)).toEqual(["gemini-helium", "gemini-4-carbon", "gemini-2.5-pro", "gemma-4-31b-it"]);
    expect(String(fetch.mock.calls[1]![0])).toContain("pageToken=next");
    expect(models[0]).toMatchObject({ contextLength: 1_048_576, maxOutputTokens: 65_536, inputPricePerM: 1.5, supportsVideo: true, source: "api" });
    // The key goes in a header, never in an address a proxy might log.
    expect(String(fetch.mock.calls[0]![0])).not.toContain("key=");
  });

  it("prices each model as itself, and moves to an announced price on its day", () => {
    expect(geminiPricing("gemini-3.8-flash", Date.UTC(2026, 11, 31, 23, 59))).toMatchObject({ inputPricePerM: 0.75, outputPricePerM: 3.75 });
    expect(geminiPricing("gemini-3.8-flash", Date.UTC(2027, 0, 1))).toMatchObject({ inputPricePerM: 1.5, outputPricePerM: 7.5, cacheReadPricePerM: 0.15 });
    expect(getModelPricing("gemini", "gemini-3.5-flash")).toBeUndefined(); // not Flash-Lite's price
    expect(getModelPricing("gemini", "gemini-3.1-pro-preview")?.longContextPricing).toMatchObject({ aboveInputTokens: 200_000, inputPricePerM: 4 });
    expect(getContextLength("gemini", "gemini-9-unheard-of")).toBe(1_048_576);
    expect(getMaxOutputTokens("gemini", "gemini-9-unheard-of")).toBe(65_536);
  });
});
