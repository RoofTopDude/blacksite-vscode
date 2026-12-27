/**
 * What each provider's route offers beyond a plain reply: its own web search, its processing tiers
 * and its deeper reasoning. Each as the request that asks for it and the stream that answers.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assistantMessageFromTurn,
  completeText,
  createModelClient,
  estimateUsageCostUsd,
  fetchModels,
  planThinking,
  ProviderTurnRunner,
  serviceTierMultiplier,
  serviceTiersFor,
  signBedrockRequest,
  toGeminiSteps,
  toOpenAIMessages,
  toResponsesInputItems,
  type AgentMessage,
  type HostedSearchRoute,
  type ModelClientConfig,
  type ModelRequest,
  type ProviderTurnStreamEvent,
} from "../src/index.js";
import { eventFrame, geminiSseStream, responsesSseStream, streamFromChunks, successStream } from "../src/testing/index.js";
import { resolveBedrockCredentialsFromEnvironment } from "../src/node/index.js";

afterEach(() => { vi.unstubAllGlobals(); });

const TOOL = { name: "read_file", description: "Read a file", input_schema: { type: "object" as const, properties: { path: { type: "string" } }, required: ["path"] } };
const AWS_KEYS = { region: "us-east-1", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret" };
const POLICY = { scope: "any" as const, allowedDomains: ["nodejs.org"], deniedDomains: ["denied.example"] };

function request(config: ModelClientConfig, model: string, overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model,
    system: "You are a test.",
    systemSummary: "",
    contextTail: "",
    messages: [{ role: "user", content: "Hello" }],
    tools: { wire: [TOOL], deferred: new Set() },
    thinking: planThinking({ model, provider: config.provider, configuredMaxTokens: 8192, ceiling: 65_536, thinkingEnabled: false, budgetTokens: 0, effort: undefined, temperature: undefined }),
    conversationId: "c1",
    turnIndex: 0,
    ...overrides,
  };
}

const stub = (...answers: Array<ReadableStream<Uint8Array> | Response>) => {
  const fetch = vi.fn();
  for (const answer of answers) fetch.mockResolvedValueOnce(answer instanceof Response ? answer : new Response(answer));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
const sent = (fetch: ReturnType<typeof vi.fn>, call = 0) => JSON.parse(String((fetch.mock.calls[call]![1] as RequestInit).body)) as Record<string, any>;
const refusal = (status: number, message: string) => new Response(JSON.stringify({ error: { message }, message }), { status });
const text = (value: string) => new Response(value);

const clientFor = (config: Partial<ModelClientConfig> & Pick<ModelClientConfig, "provider">) =>
  createModelClient({ apiKey: "test-key", bedrock: AWS_KEYS, retryPolicy: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 2 }, ...config });

async function run(client: ReturnType<typeof clientFor>, model: string, overrides: Partial<ModelRequest> = {}): Promise<ProviderTurnStreamEvent[]> {
  const events: ProviderTurnStreamEvent[] = [];
  for await (const event of client.stream(request(client.config, model, overrides))) events.push(event);
  return events;
}
const searching = (client: ReturnType<typeof clientFor>, model: string) => ({ hostedSearch: { ...(client.hostedSearchRoute(model) as HostedSearchRoute), ...POLICY } });
const only = <T extends ProviderTurnStreamEvent["type"]>(events: ProviderTurnStreamEvent[], type: T) => events.filter((event): event is Extract<ProviderTurnStreamEvent, { type: T }> => event.type === type);

/** The message a reply leaves in history, by way of the runner that builds it. */
async function historyOf(events: ProviderTurnStreamEvent[]): Promise<AgentMessage> {
  const result = await new ProviderTurnRunner().run(async function* () { yield* events; }, { emit: () => {} }, { label: "test", model: "test" });
  return assistantMessageFromTurn(result);
}

describe("Gemini", () => {
  const SUGGESTIONS = "<style>.chip{color:red}</style><div class=\"chip\"><a href=\"https://www.google.com/search?q=node\">node lts</a></div>";
  const steps = (events: Array<[Record<string, unknown>, ...Array<Record<string, unknown>>]>) => events.flatMap(([step, ...deltas], index) => [
    { index, step, event_type: "step.start" },
    ...deltas.map((delta) => ({ index, delta, event_type: "step.delta" })),
    { index, event_type: "step.stop" },
  ]);
  const searched = (extra: Record<string, unknown> = {}) => geminiSseStream([
    ...steps([
      [{ type: "google_search_call", id: "s1" }, { type: "google_search_call", arguments: { queries: ["node lts", "Node LTS"] }, signature: "SIG1" }],
      [{ type: "google_search_result", call_id: "s1" }, { type: "google_search_result", result: [{ search_suggestions: SUGGESTIONS }], signature: "SIG2" }],
      [{ type: "model_output" }, { type: "text", text: "Node 24." }, { type: "text_annotation_delta", annotations: [{ type: "url_citation", url: "https://nodejs.org/", title: "nodejs.org", start_index: 0, end_index: 7 }] }],
    ]),
    { interaction: { id: "v1", status: "completed", usage: { total_input_tokens: 10, total_output_tokens: 5, total_tool_use_tokens: 9000 }, ...extra }, event_type: "interaction.completed" },
  ]);

  it("asks for Google Search next to its own tools, and shows the search while it runs and when it is done", async () => {
    const fetch = stub(searched());
    const client = clientFor({ provider: "gemini" });
    const events = await run(client, "gemini-helium", searching(client, "gemini-helium"));
    expect(sent(fetch).tools[0]).toEqual({ type: "google_search" });
    expect(sent(fetch).tools[1]).toMatchObject({ type: "function", name: "read_file" });
    expect(only(events, "hosted_search")).toEqual([
      { type: "hosted_search", id: "s1", query: "node lts · Node LTS", results: [], pending: true },
      { type: "hosted_search", id: "s1", query: "node lts · Node LTS", results: [{ title: "nodejs.org", url: "https://nodejs.org/" }], suggestionsHtml: SUGGESTIONS },
    ]);
    // Google bills a query once, however it is written, and not the text it brought in.
    expect(only(events, "usage_update")[0]).toMatchObject({ webSearchRequests: 1, inputTokens: 10 });
  });

  it("sends the search back exactly as it came, or not at all", async () => {
    stub(searched());
    const client = clientFor({ provider: "gemini" });
    const message = await historyOf(await run(client, "gemini-helium", searching(client, "gemini-helium")));
    expect(toGeminiSteps([message]).map((step) => step.type)).toEqual(["google_search_call", "google_search_result", "model_output"]);
    expect(toGeminiSteps([message])[0]).toEqual({ type: "google_search_call", id: "s1", arguments: { queries: ["node lts", "Node LTS"] }, signature: "SIG1" });
    const half = { ...message, content: (message.content as Array<{ block?: { type: string } }>).filter((block) => block.block?.type !== "google_search_result") } as AgentMessage;
    expect(toGeminiSteps([half]).map((step) => step.type)).toEqual(["model_output"]);
  });

  it("finishes one search's row before the next begins", async () => {
    stub(geminiSseStream([
      ...steps([
        [{ type: "google_search_call", id: "a", arguments: { query: "one" } }],
        [{ type: "google_search_result", call_id: "a", result: [{ title: "A", url: "https://a.example/" }] }],
        [{ type: "google_search_call", id: "b", arguments: { queries: ["two"] } }],
        [{ type: "google_search_result", call_id: "b", is_error: true }],
      ]),
      { interaction: { id: "v1", status: "completed", usage: {} }, event_type: "interaction.completed" },
    ]));
    const client = clientFor({ provider: "gemini" });
    const rows = only(await run(client, "gemini-helium", searching(client, "gemini-helium")), "hosted_search").map((row) => [row.id, row.pending ?? false, row.results.length, row.error]);
    expect(rows).toEqual([["a", true, 0, undefined], ["a", false, 1, undefined], ["b", true, 0, undefined], ["b", false, 0, "unavailable"]]);
  });

  it("goes on without search when the model refuses it, as a tool or in the history", async () => {
    stub(searched());
    const client = clientFor({ provider: "gemini" });
    const messages = [{ role: "user" as const, content: "Hi" }, await historyOf(await run(client, "gemini-helium", searching(client, "gemini-helium"))), { role: "user" as const, content: "And now?" }];
    const fetch = stub(refusal(400, "Built-in tools and Function Calling cannot be combined."), searched(), searched());
    const events = await run(client, "gemini-helium", { ...searching(client, "gemini-helium"), messages });
    expect(only(events, "notice")).toHaveLength(1);
    expect(only(await run(client, "gemini-helium", { ...searching(client, "gemini-helium"), messages }), "notice")).toHaveLength(0);
    expect(JSON.stringify(sent(fetch))).toContain("google_search_call");
    for (const call of [1, 2]) {
      expect(JSON.stringify(sent(fetch, call))).not.toContain("google_search");
      expect(JSON.stringify(sent(fetch, call))).toContain("Node 24.");
      expect(sent(fetch, call).tools).toHaveLength(1);
    }
  });

  it("asks for the tier chosen, and prices the reply by the one that served it", async () => {
    const fetch = stub(searched({ service_tier: "standard" }), searched());
    const client = clientFor({ provider: "gemini", serviceTier: "fast" });
    expect(only(await run(client, "gemini-helium"), "usage_update")[0]!.serviceTier).toBe("standard");
    expect(sent(fetch).service_tier).toBe("priority");
    expect(only(await run(client, "gemini-helium"), "usage_update")[0]!.serviceTier).toBe("priority");
  });

  it("falls back to the standard tier: for one reply without capacity, for good without the tier", async () => {
    const busy = clientFor({ provider: "gemini", serviceTier: "flex" });
    let fetch = stub(refusal(503, "The model is overloaded."), searched(), searched());
    expect(only(await run(busy, "gemini-helium"), "notice")[0]!.message).toContain("no spare capacity");
    await run(busy, "gemini-helium");
    expect([0, 1, 2].map((call) => sent(fetch, call).service_tier)).toEqual(["flex", undefined, "flex"]);

    const without = clientFor({ provider: "gemini", serviceTier: "flex" });
    fetch = stub(refusal(400, "service_tier flex is not supported for this model."), searched(), searched());
    expect(only(await run(without, "gemini-helium"), "notice")).toHaveLength(1);
    expect(only(await run(without, "gemini-helium"), "notice")).toHaveLength(0);
    expect([0, 1, 2].map((call) => sent(fetch, call).service_tier)).toEqual(["flex", undefined, undefined]);
  });
});

describe("OpenAI", () => {
  const completed = (extra: Record<string, unknown> = {}) => ({ type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 5 }, ...extra } });
  const SEARCH_ITEM = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", queries: ["node lts"], query: "node lts", sources: [{ type: "url", url: "https://nodejs.org/" }, { type: "url", url: "https://nodejs.org/" }] } };
  const answer = (item: Record<string, unknown>, value: string) => [
    { type: "response.output_text.delta", delta: value },
    { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: value }], ...item } },
  ];

  it("searches OpenAI's index with the sites to leave out, and shows what it looked at", async () => {
    const fetch = stub(responsesSseStream([
      { type: "response.output_item.done", item: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC" } },
      { type: "response.output_item.done", item: SEARCH_ITEM },
      { type: "response.output_item.done", item: { type: "web_search_call", id: "ws_2", status: "completed", action: { type: "open_page", url: "https://nodejs.org/" } } },
      ...answer({}, "Node 24."),
      completed(),
    ]));
    const client = clientFor({ provider: "openai" });
    const events = await run(client, "gpt-5.6", searching(client, "gpt-5.6"));
    expect(sent(fetch).tools.at(-1)).toEqual({ type: "web_search", external_web_access: false, filters: { blocked_domains: ["denied.example"] } });
    expect(sent(fetch)).toMatchObject({ include: ["reasoning.encrypted_content", "web_search_call.action.sources"], max_tool_calls: 15 });
    expect(only(events, "hosted_search")).toEqual([{ type: "hosted_search", id: "ws_1", query: "node lts", results: [{ url: "https://nodejs.org/" }] }]);
    expect(only(events, "usage_update")[0]!.webSearchRequests).toBe(1);
    // Everything goes back in the order it came, the opened page included.
    expect(toResponsesInputItems([await historyOf(events)]).map((item) => item["id"] ?? item["type"])).toEqual(["rs_1", "ws_1", "ws_2", "message"]);
  });

  it("keeps apart what the model said while working and its answer", async () => {
    const events = await (stub(responsesSseStream([...answer({ phase: "commentary" }, "Looking."), ...answer({ phase: "final_answer" }, "Done."), completed()])), run(clientFor({ provider: "openai" }), "gpt-5.6"));
    const items = toResponsesInputItems([await historyOf(events)]);
    expect(items.map((item) => [item["phase"], item["content"]])).toEqual([["commentary", "Looking."], ["final_answer", "Done."]]);
  });

  it("asks for Pro mode only on a model that has it", async () => {
    const fetch = stub(responsesSseStream([completed()]), responsesSseStream([completed()]));
    const client = clientFor({ provider: "openai", reasoningMode: "pro", reasoningEffort: "max" });
    await run(client, "gpt-5.6");
    await run(client, "gpt-6.3-astra");
    expect(sent(fetch).reasoning).toEqual({ effort: "max", summary: "auto", mode: "pro" });
    expect(sent(fetch, 1).reasoning).toEqual({ effort: "max", summary: "auto" });
  });

  it("reasons a little more than minimally when it can search", async () => {
    const fetch = stub(responsesSseStream([completed()]), responsesSseStream([completed()]));
    const client = clientFor({ provider: "openai", reasoningEffort: "minimal" });
    await run(client, "gpt-5");
    await run(client, "gpt-5", searching(client, "gpt-5"));
    expect([0, 1].map((call) => sent(fetch, call).reasoning.effort)).toEqual(["minimal", "low"]);
  });

  it("goes on without reasoning summaries for an account that may not see them, and says so once", async () => {
    const fetch = stub(refusal(400, "Your organization must be verified to generate reasoning summaries. (reasoning.summary)"), responsesSseStream([completed()]), responsesSseStream([completed()]));
    const client = clientFor({ provider: "openai", reasoningEffort: "low" });
    expect(only(await run(client, "gpt-5.6"), "notice")).toHaveLength(1);
    expect(only(await run(client, "gpt-5.6"), "notice")).toHaveLength(0);
    expect([1, 2].map((call) => sent(fetch, call).reasoning)).toEqual([{ effort: "low" }, { effort: "low" }]);
  });

  it("drops reasoning another account produced, and a search's link to it", async () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "Hi" },
      { role: "assistant", content: [
        { type: "thinking", text: "", encryptedContent: "OTHER", reasoningItemId: "rs_9" },
        { type: "provider_native", provider: "openai", block: SEARCH_ITEM },
        { type: "text", text: "Node 24." },
      ] },
      { role: "user", content: "Thanks" },
    ];
    const fetch = stub(refusal(400, "The encrypted content for item rs_9 could not be verified. Reason: invalid_encrypted_content"), responsesSseStream([completed()]));
    expect(only(await run(clientFor({ provider: "openai" }), "gpt-5.6", { messages }), "notice")[0]!.message).toContain("another account");
    const input = sent(fetch, 1).input as Array<Record<string, unknown>>;
    expect(JSON.stringify(input)).not.toContain("OTHER");
    expect(input.find((item) => item["type"] === "web_search_call")).not.toHaveProperty("id");
  });

  it("goes on without search when OpenAI refuses it, with nothing left that depended on it", async () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "Hi" },
      { role: "assistant", content: [
        { type: "thinking", text: "", encryptedContent: "ENC", reasoningItemId: "rs_1" },
        { type: "provider_native", provider: "openai", block: SEARCH_ITEM },
        { type: "text", text: "Node 24." },
      ] },
      { role: "user", content: "Thanks" },
    ];
    const fetch = stub(refusal(404, "Item with id 'ws_1' not found."), responsesSseStream([completed()]), responsesSseStream([completed()]));
    const client = clientFor({ provider: "openai" });
    const overrides = { ...searching(client, "gpt-5.6"), messages };
    expect(only(await run(client, "gpt-5.6", overrides), "notice")[0]!.message).toContain("Item with id 'ws_1' not found.");
    expect(only(await run(client, "gpt-5.6", overrides), "notice")).toHaveLength(0);
    for (const call of [1, 2]) {
      expect(JSON.stringify(sent(fetch, call))).not.toMatch(/web_search|ENC/);
      expect(JSON.stringify(sent(fetch, call))).toContain("Node 24.");
    }
  });

  it("sends a tier only to a model that has it", async () => {
    const fetch = stub(responsesSseStream([completed({ service_tier: "default" })]), responsesSseStream([completed()]));
    const client = clientFor({ provider: "openai", serviceTier: "ultrafast" });
    expect(only(await run(client, "gpt-6.2-sol"), "usage_update")[0]!.serviceTier).toBe("default");
    await run(client, "gpt-5.6");
    expect([0, 1].map((call) => sent(fetch, call).service_tier)).toEqual(["ultrafast", undefined]);
  });
});

describe("OpenRouter", () => {
  const chat = (chunks: Array<Record<string, unknown>>) => text(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
  const delta = (value: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }] });

  it("puts a model's reasoning back together and returns it to the same company's models only", async () => {
    stub(chat([
      delta({ reasoning_details: [{ type: "reasoning.text", text: "I should ", index: 0, format: "anthropic-claude-v1" }] }),
      delta({ reasoning_details: [{ type: "reasoning.text", text: "read it.", signature: "SIGNED", index: 0 }] }),
      delta({ reasoning_details: [{ type: "reasoning.encrypted", data: "SEALED", index: 1 }] }),
      delta({ content: "Reading." }),
      delta({}, "stop"),
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0123 } },
    ]));
    const events = await run(clientFor({ provider: "openrouter" }), "anthropic/claude-sonnet-5.6");
    const history = [{ role: "user" as const, content: "Hi" }, await historyOf(events)];
    const details = [
      { type: "reasoning.text", text: "I should read it.", signature: "SIGNED", index: 0, format: "anthropic-claude-v1" },
      { type: "reasoning.encrypted", data: "SEALED", index: 1 },
    ];
    const assistant = (model?: string) => toOpenAIMessages(history, "S", model).find((message) => message["role"] === "assistant");
    expect(assistant("anthropic/claude-opus-5.6")).toMatchObject({ content: "Reading.", reasoning_details: details });
    expect(assistant("openai/gpt-5.6")).not.toHaveProperty("reasoning_details");
    expect(assistant()).not.toHaveProperty("reasoning_details");
    expect(only(events, "usage_update")[0]!.costUsd).toBe(0.0123);
  });

  it("asks for the depth, mode, tier and data handling chosen", async () => {
    const fetch = stub(chat([delta({ content: "ok" }, "stop")]), chat([delta({ content: "ok" }, "stop")]));
    await run(clientFor({ provider: "openrouter", reasoningEffort: "xhigh", modelReasoningEfforts: ["xhigh", "high", "low"], reasoningMode: "pro", serviceTier: "flex", openrouterProvider: { zdr: true } }), "openai/gpt-5.6");
    expect(sent(fetch)).toMatchObject({ reasoning: { effort: "xhigh", mode: "pro" }, service_tier: "flex", provider: { zdr: true } });
    await run(clientFor({ provider: "openrouter", reasoningEffort: "xhigh", reasoningMode: "pro" }), "google/gemini-3.1-pro-preview");
    expect(sent(fetch, 1).reasoning).toEqual({ effort: "high" });
    expect(sent(fetch, 1)).not.toHaveProperty("service_tier");
  });

  it("does not carry a tier over to a model that has none by that name", async () => {
    const reply = () => chat([delta({ content: "ok" }, "stop")]);
    const fetch = stub(reply(), reply(), reply());
    await run(clientFor({ provider: "openrouter", serviceTier: "ultrafast" }), "openai/gpt-6.2-sol");
    await run(clientFor({ provider: "openrouter", serviceTier: "ultrafast" }), "z-ai/glm-5");
    await run(clientFor({ provider: "openrouter", serviceTier: "fast" }), "z-ai/glm-5");
    expect([0, 1, 2].map((call) => sent(fetch, call).service_tier)).toEqual(["ultrafast", undefined, "priority"]);
  });

  it("reads the depths a model has from the catalog", async () => {
    stub(new Response(JSON.stringify({ data: [
      { id: "openai/gpt-5.6", name: "GPT", context_length: 1000, architecture: { output_modalities: ["text"] }, supported_parameters: ["reasoning", "tools"], reasoning: { supported_efforts: ["xhigh", "high", "low"], default_effort: "high", mandatory: false } },
    ] })));
    const catalog = await fetchModels("openrouter", "test-key");
    const model = (Array.isArray(catalog) ? catalog : (catalog as { models: Array<Record<string, unknown>> }).models)[0] as Record<string, unknown>;
    expect(model["reasoningEfforts"]).toEqual(["none", "low", "high", "xhigh"]);
    expect(model["defaultReasoningEffort"]).toBe("high");
  });
});

describe("Bedrock", () => {
  it("asks for the tier chosen, reports the one that served it, and gives up on one the model lacks", async () => {
    const served = streamFromChunks([
      eventFrame("contentBlockDelta", { delta: { text: "ok" }, contentBlockIndex: 0 }),
      eventFrame("contentBlockStop", { contentBlockIndex: 0 }),
      eventFrame("messageStop", { stopReason: "end_turn" }),
      eventFrame("metadata", { usage: { inputTokens: 10, outputTokens: 5 }, serviceTier: { type: "default" } }),
    ]);
    const fetch = stub(served, refusal(400, "The provided service tier is not supported for this model."), successStream("ok"), successStream("ok"));
    const client = clientFor({ provider: "bedrock", serviceTier: "priority" });
    expect(only(await run(client, "us.amazon.nova-2-pro-v1:0"), "usage_update")[0]!.serviceTier).toBe("default");
    expect(sent(fetch).serviceTier).toEqual({ type: "priority" });
    const model = "openai.gpt-oss-120b-1:0";
    const recovered = await run(client, model);
    expect(only(recovered, "notice")).toHaveLength(1);
    expect(only(recovered, "usage_update")[0]!.serviceTier).toBeUndefined();
    expect(only(await run(client, model), "notice")).toHaveLength(0);
    expect([1, 2, 3].map((call) => sent(fetch, call).serviceTier)).toEqual([{ type: "priority" }, undefined, undefined]);
  });

  it("sets how deeply each maker's models reason, in the field that maker reads", async () => {
    const extra = async (model: string, config: Partial<ModelClientConfig> = {}) => {
      const fetch = stub(successStream("ok"));
      await run(clientFor({ provider: "bedrock", ...config }), model, { thinking: { ...request({ provider: "bedrock" }, model).thinking, temperature: 0.7 } });
      const { additionalModelRequestFields, inferenceConfig } = sent(fetch);
      return { fields: additionalModelRequestFields, inference: inferenceConfig };
    };
    const NOVA = "us.amazon.nova-2-lite-v1:0";
    const inference = { maxTokens: 8192, temperature: 0.7 };
    expect(await extra(NOVA)).toEqual({ fields: undefined, inference });
    expect(await extra(NOVA, { reasoningEffort: "none" })).toEqual({ fields: undefined, inference });
    expect(await extra(NOVA, { reasoningEffort: "low", sampling: { topP: 0.9 } })).toEqual({ fields: { reasoningConfig: { type: "enabled", maxReasoningEffort: "low" } }, inference: { ...inference, topP: 0.9 } });
    // At its deepest Nova refuses a temperature, Top P and an output limit.
    expect(await extra(NOVA, { reasoningEffort: "max", sampling: { topP: 0.9 } })).toEqual({ fields: { reasoningConfig: { type: "enabled", maxReasoningEffort: "high" } }, inference: {} });

    expect(await extra("global.zai.glm-5.4")).toEqual({ fields: undefined, inference });
    expect((await extra("global.zai.glm-5.4", { reasoningEffort: "medium" })).fields).toEqual({ reasoning_effort: "low" });
    expect((await extra("zai.glm-5.3", { reasoningEffort: "none" })).fields).toEqual({ reasoning_effort: "low" });
    expect((await extra("openai.gpt-oss-120b-1:0", { reasoningEffort: "high" })).fields).toEqual({ reasoning_effort: "high" });

    // OpenAI's show their reasoning only when asked for a summary, and take no temperature.
    expect(await extra("global.openai.gpt-6-luna", { sampling: { topP: 0.9 } })).toEqual({ fields: { reasoning: { summary: "auto" } }, inference: { maxTokens: 8192 } });
    expect((await extra("in.openai.gpt-5.6-luna", { reasoningEffort: "xhigh" })).fields).toEqual({ reasoning: { effort: "xhigh", summary: "auto" } });

    // No setting is sent where Amazon documents none for this API, nor Claude's Top P.
    for (const model of ["us.xai.grok-4.7", "global.moonshotai.kimi-k3", "nvidia.nemotron-super-3-120b", "us.amazon.nova-pro-v1:0"]) {
      expect((await extra(model, { reasoningEffort: "high" })).fields).toBeUndefined();
    }
    expect((await extra("us.anthropic.claude-haiku-4-5-20251001-v1:0", { reasoningEffort: "high", sampling: { topP: 0.9 } })).inference).toEqual(inference);
  });

  it("goes on without each thing a model refuses, though it refuses several in one turn", async () => {
    const model = "global.openai.gpt-6-luna";
    const fetch = stub(
      refusal(400, "The model does not support cachePoint."),
      refusal(400, "additionalModelRequestFields: unknown field reasoning"),
      refusal(400, "The provided service tier is not supported for this model."),
      successStream("ok"), successStream("ok"),
    );
    const client = clientFor({ provider: "bedrock", serviceTier: "flex", reasoningEffort: "high" });
    const events = await run(client, model);
    expect(only(events, "notice").map((notice) => notice.message)).toEqual([
      expect.stringContaining("prompt caching"), expect.stringContaining("reasoning setting"), expect.stringContaining("tier"),
    ]);
    expect(only(events, "text_delta").map((event) => event.text).join("")).toBe("ok");
    expect(only(await run(client, model), "notice")).toHaveLength(0);
    const last = sent(fetch, 4);
    expect(last.additionalModelRequestFields).toBeUndefined();
    expect(last.serviceTier).toBeUndefined();
    expect(JSON.stringify(last)).not.toContain("cachePoint");
    expect(last.inferenceConfig).toEqual({ maxTokens: 8192 });
    // A refusal none of those explains is the turn's own failure.
    stub(refusal(400, "The model returned the following errors: messages.0 is empty"));
    await expect(run(client, model)).rejects.toThrow("messages.0");
  });

  it("shows no reasoning where Nova keeps it back", async () => {
    stub(streamFromChunks([
      eventFrame("contentBlockDelta", { delta: { reasoningContent: { text: "[REDACTED]" } }, contentBlockIndex: 0 }),
      eventFrame("contentBlockStop", { contentBlockIndex: 0 }),
      eventFrame("contentBlockDelta", { delta: { text: "Yes." }, contentBlockIndex: 1 }),
      eventFrame("contentBlockStop", { contentBlockIndex: 1 }),
      eventFrame("messageStop", { stopReason: "end_turn" }),
    ]));
    const events = await run(clientFor({ provider: "bedrock", reasoningEffort: "low" }), "us.amazon.nova-2-lite-v1:0");
    expect(only(events, "thinking_delta")).toHaveLength(0);
    expect((await historyOf(events)).content).toEqual([{ type: "text", text: "Yes." }]);
  });

  it("asks helper calls for as little reasoning as the model can do", async () => {
    const answer = () => new Response(JSON.stringify({ output: { message: { role: "assistant", content: [{ text: "ok" }] } }, stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } }));
    const fetch = stub(answer(), answer(), answer());
    for (const model of ["global.zai.glm-5.3", "us.amazon.nova-2-lite-v1:0", "us.anthropic.claude-haiku-4-5-20251001-v1:0"]) {
      expect(await completeText({ provider: "bedrock", model, bedrock: AWS_KEYS, maxTokens: 400, systemPrompt: "Judge.", userPrompt: "Is it safe?" })).toBe("ok");
    }
    expect([0, 1, 2].map((call) => sent(fetch, call).additionalModelRequestFields)).toEqual([{ reasoning_effort: "low" }, undefined, undefined]);
  });

  it("signs in to the models with a Bedrock API key, and to nothing else", async () => {
    const headers = { "content-type": "application/json" };
    for (const service of ["bedrock", "bedrock-mantle"]) {
      expect(await signBedrockRequest({ region: "us-east-1", apiKey: "key" }, "POST", "https://x.example/", headers, "{}", service)).toEqual({ ...headers, Authorization: "Bearer key" });
    }
    expect((await signBedrockRequest({ ...AWS_KEYS, apiKey: "key" }, "POST", "https://x.example/", headers, "{}", "bedrock-agentcore"))["Authorization"]).toContain("AWS4-HMAC-SHA256");
    await expect(signBedrockRequest({ region: "us-east-1", apiKey: "key" }, "POST", "https://x.example/", headers, "{}", "bedrock-agentcore")).rejects.toThrow("incomplete");
  });

  it("finds a Bedrock API key in the environment", () => {
    const home = "C:/nowhere";
    expect(resolveBedrockCredentialsFromEnvironment({ AWS_BEARER_TOKEN_BEDROCK: "key", AWS_REGION: "us-west-2" }, home)).toEqual({ region: "us-west-2", apiKey: "key" });
    expect(resolveBedrockCredentialsFromEnvironment({ AWS_BEARER_TOKEN_BEDROCK: "key" }, home)).toBeUndefined();
  });

  describe("web search", () => {
    const search = (query: string, policy: Parameters<ReturnType<typeof clientFor>["searchWeb"]>[1] = POLICY, bedrock: ModelClientConfig["bedrock"] = AWS_KEYS) => clientFor({ provider: "bedrock", bedrock }).searchWeb(query, policy);

    it("sends the query and the sites it is held to, signed for the search service", async () => {
      const fetch = stub(
        new Response(JSON.stringify({ results: [{ title: "Node", url: "https://nodejs.org/", text: " v24 is LTS ", publishedAt: "2026-12-01T00:00:00Z" }, { title: "Empty" }] })),
        new Response(JSON.stringify({ results: [] })),
      );
      expect(await search(" node lts ")).toEqual([{ title: "Node", url: "https://nodejs.org/", snippet: "v24 is LTS", age: "2026-12-01T00:00:00Z" }]);
      expect(String(fetch.mock.calls[0]![0])).toBe("https://bedrock-agentcore.us-east-1.amazonaws.com/web-search/web-search.v1/invoke");
      expect(((fetch.mock.calls[0]![1] as RequestInit).headers as Record<string, string>)["Authorization"]).toContain("/us-east-1/bedrock-agentcore/aws4_request");
      expect(sent(fetch)).toEqual({ searchQuery: "node lts", maxResults: 10, filters: { domainFilter: { exclude: ["denied.example"] } } });
      await search("x", { scope: "approved", allowedDomains: ["nodejs.org"], deniedDomains: [] });
      expect(sent(fetch, 1).filters).toEqual({ domainFilter: { include: ["nodejs.org"] } });
    });

    it("says what is wrong without sending anything it knows will fail", async () => {
      const fetch = stub();
      await expect(search("x".repeat(201))).rejects.toThrow("up to 200 characters");
      await expect(search("x", POLICY, { region: "us-east-1", apiKey: "key" })).rejects.toThrow("needs an AWS access key");
      await expect(search("x", POLICY, { ...AWS_KEYS, region: "eu-central-1" })).rejects.toThrow("does not run in eu-central-1");
      expect(fetch).not.toHaveBeenCalled();
      stub(refusal(403, "User is not authorized."));
      await expect(search("x")).rejects.toThrow(/AWS Web Search 403: User is not authorized\. .*InvokeWebSearch/);
    });
  });
});

describe("tiers and what they cost", () => {
  it("offers each route the tiers it has", () => {
    expect(serviceTiersFor({ provider: "openai" }, "gpt-5.6")).toEqual(["default", "flex", "fast"]);
    expect(serviceTiersFor({ provider: "openai" }, "gpt-6.2-sol")).toEqual(["default", "fast", "ultrafast"]);
    expect(serviceTiersFor({ provider: "openrouter" }, "openai/gpt-6.2-sol")).toEqual(["default", "fast", "ultrafast"]);
    expect(serviceTiersFor({ provider: "openrouter" }, "z-ai/glm-5")).toEqual(["default", "flex", "priority"]);
    expect(serviceTiersFor({ provider: "gemini" }, "gemini-helium")).toEqual(["flex", "priority"]);
    expect(serviceTiersFor({ provider: "bedrock" }, "m")).toEqual(["flex", "priority"]);
    expect(serviceTiersFor({ provider: "bedrock", bedrockApi: "mantle" }, "m")).toEqual([]);
    expect(serviceTiersFor({ provider: "anthropic" }, "claude-opus-5-6")).toEqual([]);
  });

  it("prices a tier as its provider does", () => {
    const before = Date.UTC(2027, 0, 1), after = Date.UTC(2027, 5, 1);
    expect(serviceTierMultiplier("priority", "gemini-helium", "gemini")).toBe(1.8);
    expect(serviceTierMultiplier("priority", "m", "bedrock")).toBe(1.75);
    expect(serviceTierMultiplier("fast", "gpt-5.5", "openai")).toBe(2.5);
    expect(serviceTierMultiplier("ultrafast", "gpt-6.2-sol", "openai", before)).toBe(3);
    expect(serviceTierMultiplier("ultrafast", "gpt-6.2-sol", "openai", after)).toBe(6);
    expect(serviceTierMultiplier("standard", "gemini-helium", "gemini")).toBe(1);
  });

  it("adds each search at its provider's price, and takes a total the provider reports over any estimate", () => {
    const pricing = { inputPricePerM: 1, outputPricePerM: 1 };
    expect(estimateUsageCostUsd(pricing, { input: 1_000_000, webSearchRequests: 2, webSearchUsd: 0.014 })!.costUsd).toBeCloseTo(1.028);
    expect(estimateUsageCostUsd(pricing, { input: 1_000_000, webSearchRequests: 2, reportedUsd: 0.5 })).toEqual({ costUsd: 0.5, partial: false });
    expect(estimateUsageCostUsd(undefined, { input: 1, reportedUsd: 0 })!.costUsd).toBe(0);
  });
});
