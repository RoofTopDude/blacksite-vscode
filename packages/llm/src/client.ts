/*
  The entry point: a client for one conversation on one provider route. It picks the route from
  its config and the requested model, and keeps what the routes learn about the endpoint (the
  capability latches) for the rest of the conversation.
*/
import { isOfficialOpenAIEndpoint, openAIModelVersion, openAIResponsesUse } from "./model-limits.js";
import { streamAnthropic } from "./providers/anthropic.js";
import { streamBedrockConverseTurn } from "./providers/bedrock-converse.js";
import { streamBedrockMantle } from "./providers/bedrock-mantle.js";
import { streamGemini } from "./providers/gemini.js";
import { streamOpenAIChat } from "./providers/openai-chat.js";
import { streamOpenAIResponses } from "./providers/openai-responses.js";
import { awsSearchAvailable, searchWebWithAws } from "./bedrock-search.js";
import { geminiSearchesWithTools } from "./hosted-search.js";
import { preservesThinking } from "./thinking-modes.js";
import { freshLatches, resolveCredential, type ModelClientConfig, type ModelRequest, type TransportLatches } from "./transport/request.js";
import type { HostedSearchPolicy, HostedSearchResult, HostedSearchRoute, ProviderTurnStreamEvent } from "./types.js";

/** The wire format a request goes out in. */
export type ModelRoute = "anthropic" | "bedrock-converse" | "bedrock-mantle" | "openai-chat" | "openai-responses" | "gemini";

/** Anything that can stream a model turn: the built-in client, a gateway, a test double. */
export interface ModelTransport {
  stream(req: ModelRequest, signal?: AbortSignal): AsyncGenerator<ProviderTurnStreamEvent>;
  /** The route's own web search for `model`, when it has one; absent means requests never declare one. */
  hostedSearchRoute?(model: string): HostedSearchRoute | undefined;
  /** Runs one search, on a route whose search is a request of its own (`HostedSearchRoute.separate`). */
  searchWeb?(query: string, policy: HostedSearchPolicy, signal?: AbortSignal): Promise<HostedSearchResult[]>;
  /**
   * For a route that accepts calls to tools it was told about but keeps out of the prompt: the name
   * the model calls `tool` by. Undefined when this model or endpoint cannot do that, in which case
   * a tool has to be added to the request before it can be called.
   */
  deferredToolName?(model: string, tool: string): string | undefined;
  /**
   * Whether `model` on this route has to be sent the same history every time, with anything new at
   * the end. For such a model the host attaches changing context to the newest message and leaves it
   * there, instead of moving one block along the conversation (`ModelRequest.contextTail`).
   */
  keepsPrefix?(model: string): boolean;
}

/** Which route a request for `model` takes under `config`. */
export function modelRouteFor(config: ModelClientConfig, model: string): ModelRoute {
  switch (config.provider) {
    case "anthropic": return "anthropic";
    case "bedrock": return config.bedrockApi === "mantle" ? "bedrock-mantle" : "bedrock-converse";
    case "openai": return openAIResponsesUse(model, config.baseUrl, config.useResponsesApi).on ? "openai-responses" : "openai-chat";
    case "openrouter": return "openai-chat";
    case "gemini": return "gemini";
  }
}

/**
 * See {@link ModelTransport.keepsPrefix}. Two kinds of model lose their own reasoning when history
 * changes under it: the Claude models that sign their thinking to what came before, wherever they
 * are hosted, and OpenAI's reasoning models, which drop it from GPT-6.2 on and before that lose the
 * prompt cache. The second kind only replays reasoning on the Responses API, or through OpenRouter.
 */
export function keepsPrefixFor(config: ModelClientConfig, model: string): boolean {
  if (preservesThinking(model)) return true;
  if (config.provider === "openrouter") {
    const version = openAIModelVersion(model.replace(/^openai\//i, ""));
    return /^openai\//i.test(model) && version !== undefined && version >= 6.2;
  }
  return modelRouteFor(config, model) === "openai-responses";
}

/**
 * The route's own web search for `model`, or none. A custom base URL may be a gateway that rejects
 * a provider's server tools, so a search is offered on the provider's own endpoint only.
 */
export function hostedSearchRouteFor(config: ModelClientConfig, model: string): HostedSearchRoute | undefined {
  const base = config.baseUrl;
  switch (config.provider) {
    case "anthropic": return !base || /^https:\/\/api\.anthropic\.com\//i.test(base) ? { provider: "anthropic", label: "Claude", filters: "allow-and-deny" } : undefined;
    case "openrouter": return !base || /^https:\/\/openrouter\.ai\//i.test(base) ? { provider: "openrouter", label: "OpenRouter", filters: "allow-and-deny" } : undefined;
    // The older chat models have it on Chat Completions only as separate search models.
    case "openai": return isOfficialOpenAIEndpoint(base) && modelRouteFor(config, model) === "openai-responses" ? { provider: "openai", label: "OpenAI", filters: "allow-and-deny" } : undefined;
    case "gemini": return (!base || /^https:\/\/generativelanguage\.googleapis\.com\//i.test(base)) && geminiSearchesWithTools(model) ? { provider: "gemini", label: "Google", filters: "none" } : undefined;
    // Credentials that are only known at request time get the benefit of the doubt: a search they
    // cannot run says why.
    case "bedrock": return config.bedrock && (typeof config.bedrock === "function" || awsSearchAvailable(config.bedrock)) ? { provider: "bedrock", label: "AWS", filters: "allow-and-deny", separate: true } : undefined;
  }
}

/**
 * Streams model turns for one conversation. Create one per conversation, never share one: the
 * latches it keeps (a rejected cache marker, an unsupported strict schema) are facts about this
 * conversation's endpoint and model.
 */
export class ModelClient implements ModelTransport {
  readonly latches: TransportLatches = freshLatches();

  constructor(readonly config: ModelClientConfig) {}

  hostedSearchRoute(model: string): HostedSearchRoute | undefined {
    return hostedSearchRouteFor(this.config, model);
  }

  async searchWeb(query: string, policy: HostedSearchPolicy, signal?: AbortSignal): Promise<HostedSearchResult[]> {
    const credentials = this.config.provider === "bedrock" ? await resolveCredential(this.config.bedrock) : undefined;
    if (!credentials) throw new Error("This provider has no web search to call directly.");
    return searchWebWithAws(credentials, query, policy, { signal });
  }

  keepsPrefix(model: string): boolean {
    return keepsPrefixFor(this.config, model);
  }

  stream(req: ModelRequest, signal?: AbortSignal): AsyncGenerator<ProviderTurnStreamEvent> {
    const ctx = { config: this.config, latches: this.latches, signal };
    switch (modelRouteFor(this.config, req.model)) {
      case "anthropic": return streamAnthropic(ctx, req);
      case "bedrock-converse": return streamBedrockConverseTurn(ctx, req);
      case "bedrock-mantle": return streamBedrockMantle(ctx, req);
      case "openai-responses": return streamOpenAIResponses(ctx, req);
      case "openai-chat": return streamOpenAIChat(ctx, req);
      case "gemini": return streamGemini(ctx, req);
    }
  }
}

export function createModelClient(config: ModelClientConfig): ModelClient {
  return new ModelClient(config);
}
