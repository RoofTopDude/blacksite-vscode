/*
  What a model client is configured with (once per session) and what it is asked for (once per
  turn). The request is plain data: everything a provider route needs to build its wire body, so
  a route never reaches back into the agent that built it.
*/
import type { ContextSection } from "../context-update.js";
import type { BedrockCredentials } from "../bedrock-types.js";
import type { OpenAIReasoningEffort } from "../model-limits.js";
import type { RetryPolicy } from "../provider-retry.js";
import type { SamplingKey } from "../sampling-parameters.js";
import type { AnthropicBetaOptions, ThinkingPlan } from "../thinking-plan.js";
import type {
  AgentMessage,
  CacheTtl,
  HostedSearchPolicy,
  HostedSearchRoute,
  OpenAIServiceTier,
  OpenRouterProviderPreferences,
  ProviderName,
  ToolSchema,
} from "../types.js";

/** The endpoint each route posts to when no base URL override is configured. */
export const PROVIDER_BASE_URLS = {
  anthropic: "https://api.anthropic.com/v1/messages",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
  openai: "https://api.openai.com/v1/chat/completions",
  openaiResponses: "https://api.openai.com/v1/responses",
  gemini: "https://generativelanguage.googleapis.com/v1beta/interactions",
} as const;

/** A credential, or a function that returns the current one. A function is called once per request
 *  attempt, so short-lived credentials (STS, SSO, a gateway token) can refresh between turns. */
export type CredentialSource<T> = T | (() => T | Promise<T>);

export async function resolveCredential<T>(source: CredentialSource<T> | undefined): Promise<T | undefined> {
  return typeof source === "function" ? await (source as () => T | Promise<T>)() : source;
}

/** Session-lived settings for one provider route. */
export interface ModelClientConfig {
  provider: ProviderName;
  /** Anthropic, OpenAI, OpenRouter and Gemini key. Unused on Bedrock, which has `bedrock`. */
  apiKey?: CredentialSource<string>;
  /** Overrides the provider's endpoint (a proxy, a gateway, a local server). */
  baseUrl?: string;
  bedrock?: CredentialSource<BedrockCredentials>;
  bedrockApi?: "converse" | "mantle";
  /** Read per turn: whether Bedrock's newer stop reasons are mapped rather than collapsed. */
  bedrockExtendedStopReasons?: () => boolean;
  /** Reach OpenAI reasoning models through the Responses API, which keeps their reasoning between
   *  tool calls and has web search. Unset: on OpenAI's own endpoint. See `openAIResponsesUse`. */
  useResponsesApi?: boolean;
  /** OpenAI's Pro mode does more work per answer, at the model's ordinary token rates. */
  reasoningMode?: "standard" | "pro";
  cacheTtl?: CacheTtl;
  retryPolicy?: RetryPolicy;
  serviceTier?: OpenAIServiceTier;
  /** OpenAI's reasoning effort, and Gemini's thinking level. Each route sends the nearest one its
   *  model accepts. */
  reasoningEffort?: OpenAIReasoningEffort;
  /** Sampling controls beyond temperature, filtered to `modelSupportedParameters`. */
  sampling?: Partial<Record<SamplingKey, number | undefined>>;
  modelSupportedParameters?: string[];
  /** Reasoning depths the provider's catalog lists for the model, where it lists them (OpenRouter). */
  modelReasoningEfforts?: string[];
  /** OpenRouter attribution headers. */
  httpReferer?: string;
  xTitle?: string;
  openrouterProvider?: OpenRouterProviderPreferences;
  openrouterFallbackModels?: string[];
}

/** The tools one request declares. */
export interface ModelToolPlan {
  /** The definitions to send, in order. */
  wire: ToolSchema[];
  /** Names the provider holds back from the prompt: `defer_loading` on the Anthropic API, a deferred
   *  namespace on the ChatGPT route. Empty on every other route. */
  deferred: ReadonlySet<string>;
  /** tool_search results to expand into `tool_reference` blocks, by tool_use id. */
  references?: ReadonlyMap<string, readonly string[]>;
}

/** One model turn. */
export interface ModelRequest {
  model: string;
  /** The stable system prompt. */
  system: string;
  /** A compressed summary of older history; sent next to the system prompt. Empty for none. */
  systemSummary: string;
  /** The per-request block (workspace state and the like), sent after the cache breakpoints so
   *  the cached prefix survives it changing every turn. Empty for none. */
  contextTail: string;
  /** Attached state that changes rarely (instructions, skills, project memory). Sent as a system
   *  block after the static prompt and before the summary, with the system cache breakpoint moved
   *  onto it, so it is read from cache instead of re-billed at the tail on every call. Routes
   *  without a system cache (ChatGPT sign-in) send it ahead of the tail instead. Empty or absent:
   *  none, and every route builds exactly the request it built before this field existed. */
  contextStable?: string;
  /** The same attached state as `contextStable` and `contextTail` together, as named parts. Read
   *  only by a route that keeps every copy it is sent (ChatGPT sign-in), to send what changed. */
  contextSections?: readonly ContextSection[];
  /** The conversation. Each route normalizes it for its own wire format. */
  messages: AgentMessage[];
  tools: ModelToolPlan;
  /** max_tokens, thinking and temperature, already reconciled with the model. */
  thinking: ThinkingPlan;
  /** The provider's own web search, when it is on for this request. */
  hostedSearch?: HostedSearchPolicy & HostedSearchRoute;
  /** Expand `tools.references` natively (Anthropic tool search). */
  nativeToolSearch?: boolean;
  /** Stable per conversation: OpenAI's `prompt_cache_key`, and part of synthesized ids. */
  conversationId: string;
  /** Which round of the conversation this is; part of synthesized ids. */
  turnIndex: number;
  /** Opt-in Anthropic features (fast mode, task budgets, context editing, compaction, fallbacks). */
  anthropicBeta?: AnthropicBetaOptions;
}

/** Facts a route learns about its endpoint mid-session and keeps for the rest of it. */
export interface TransportLatches {
  /** The endpoint rejected `strict` tool schemas. */
  strictToolsUnsupported: boolean;
  /** This Bedrock model rejected cache points. */
  bedrockCacheUnsupported: boolean;
  /** This Bedrock model rejected the 1-hour cache TTL. */
  bedrockCacheTtlUnsupported: boolean;
  /** OpenRouter rejected the tool-result cache anchor. */
  openRouterToolCacheRejected: boolean;
  /** Reasoning the model refused to read back, by signature or encrypted payload: history before it
   *  changed, or another account produced it. */
  refusedReasoning: Set<string>;
  /** Parts of OpenAI's `reasoning` parameter this account or model rejected ("summary", "mode"). */
  rejectedReasoningOptions: Set<string>;
  /** Models that turned out not to have the processing tier the session asks for. */
  modelsWithoutTier: Set<string>;
  /** Models on Bedrock that refused the reasoning setting sent with the request. */
  modelsWithoutReasoningSetting: Set<string>;
  /** Models that refused the provider's own web search, as a tool or in the history of the chat. */
  modelsWithoutSearch: Set<string>;
}

export function freshLatches(): TransportLatches {
  return {
    strictToolsUnsupported: false,
    bedrockCacheUnsupported: false,
    bedrockCacheTtlUnsupported: false,
    openRouterToolCacheRejected: false,
    refusedReasoning: new Set(),
    rejectedReasoningOptions: new Set(),
    modelsWithoutTier: new Set(),
    modelsWithoutReasoningSetting: new Set(),
    modelsWithoutSearch: new Set(),
  };
}

/** What every route function receives alongside the request. */
export interface TransportContext {
  config: ModelClientConfig;
  latches: TransportLatches;
  signal?: AbortSignal;
}

export function makeAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/** Human-readable backoff delay for a retry notice ("800ms", "3s"). */
export function formatDelay(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}
