/**
 * The chat's stored settings: their shape, and what an install that has chosen nothing starts with.
 * Read and written by ChatProvider; changed one field at a time by setting-updates.ts.
 */

import {
  BEDROCK_CONVERSE_DEFAULT_MODEL,
  type CacheTtl,
  type OpenAIReasoningEffort,
  type OpenAIServiceTier,
  type ProviderName,
  type SamplingKey,
  type ThinkingConfig,
} from "@blacksite-agent/llm";
import type { Communication } from "../shared/communication.js";

export interface ProviderSettings {
  /** How the provider is reached. `chatgpt` is OpenAI's plan, through Codex; `google` is a Google
   *  account, which runs Google's own agent, Antigravity, instead of Blacksite's (see
   *  external-agent/). Everything else uses an API key. */
  authMode?: "apiKey" | "chatgpt" | "google";
  model: string;
  /** OpenAI and Gemini: the API-key model, kept while a sign-in is active so switching back
   *  restores it rather than resetting to the default. */
  apiKeyModel?: string;
  temperature: number;
  maxTokens: number;
  /** When true, `maxTokens` is ignored and AgentSession requests the highest output budget
   *  it will ask for (see MAX_ESCALATED_OUTPUT_TOKENS_UNLIMITED in agent-session.ts). */
  maxTokensUnlimited?: boolean;
  thinking?: ThinkingConfig;
  /** Full OpenAI depth ladder — clamped per model family at request time. Gemini's thinking levels
   *  are a subset of it and use the same field. */
  reasoningEffort?: OpenAIReasoningEffort;
  /** The depth chosen under ChatGPT sign-in. Kept apart from `reasoningEffort` because the two
   *  routes offer different rungs: an API-key choice such as "Off" does not exist on a ChatGPT
   *  model and must not carry over to it. */
  subscriptionReasoningEffort?: OpenAIReasoningEffort;
  /** OpenAI processing tier ("flex" = reduced rates, queued latency). Meaningful for the openai provider only. */
  serviceTier?: OpenAIServiceTier;
  /**
   * Full endpoint URL override (e.g. an Azure OpenAI deployment, a corporate proxy, or a local
   * OpenAI-compatible server). Blank/undefined = the provider's canonical endpoint. Not used by
   * bedrock, whose endpoint is derived from the AWS region. Model *listing* still hits the
   * canonical catalog endpoints — an unreachable catalog just falls back to the static list.
   */
  baseUrl?: string;
  /** Prompt-cache breakpoint TTL ("5m" default or "1h"). Anthropic, Bedrock Mantle, and
   *  Claude/Gemini-via-OpenRouter routes. */
  cacheTtl?: CacheTtl;
  /** Anthropic fast mode (beta, Opus 4.8/4.7 only, first-party API). ~2.5x faster output at
   *  premium pricing. No-op elsewhere — see supportsFastMode. */
  fastMode?: boolean;
  /** Task budget (beta) in tokens — Anthropic-direct only, Fable5/Sonnet5/Opus4.8/4.7. No-op
   *  elsewhere — see supportsTaskBudget. Minimum 20,000 (clamped up at request time). */
  taskBudgetTokens?: number;
  /** Context editing (beta) — clears stale tool_use/tool_result content server-side.
   *  Anthropic-direct and Bedrock Mantle. */
  contextEditingEnabled?: boolean;
  /** Server-side refusal fallback (beta) for models whose classifiers can decline a request
   *  (Fable 5 / Mythos 5 / Opus 5) — retries the declined turn within the same request on
   *  Anthropic's recommended substitute for that refusal category. Defaults to on for those
   *  models (undefined = on); set false to disable. Anthropic-direct only. */
  refusalFallbackEnabled?: boolean;
  /** Server-side compaction (beta) trigger, in input tokens. Minimum 50,000 (clamped up);
   *  undefined/0 disables it. Anthropic-direct and Bedrock Mantle only. When set, the
   *  session's own client-side auto-compression is skipped for this provider — running both
   *  would double-summarize and waste a full extra model call for no benefit. */
  compactionTriggerTokens?: number;
  /** Use the OpenAI Responses API instead of Chat Completions, for reasoning that carries across
   *  tool calls and for web search. Unset leaves it to the model and endpoint: see
   *  openAIResponsesUse. */
  useResponsesApi?: boolean;
  /** OpenAI's Pro mode: more work on each answer, on the models that have it. */
  reasoningMode?: "standard" | "pro";
  /** Sampling controls beyond temperature, keyed by SamplingKey. Stored per provider; only
   *  the subset the selected model accepts is offered in the UI or sent on the wire — see
   *  sampling-parameters.ts. */
  sampling?: Partial<Record<SamplingKey, number>>;
}

export interface CompressionSettings {
  mode?: "background" | "paused";
  enabled: boolean;
  /** Provider to use for compression calls (defaults to main provider). */
  provider?: ProviderName;
  /** Model to use for compression (defaults to main model). */
  model?: string;
  /** Percent of context window that triggers compression (10–90). Default: 60. */
  triggerPct: number;
  /** Recent messages to keep verbatim after compression. Default: 20. */
  keepRecent: number;
}

export interface AgentMemorySettings {
  enabled: boolean;
  /** Cosine similarity threshold for related-call injection (0–1). Default: 0.70. */
  similarityThreshold?: number;
}

export interface EmbeddingSettings {
  /** Embedding provider — openai/openrouter/gemini/bedrock embed directly; voyage is a dedicated
   *  embeddings-only provider (Anthropic's recommended partner); anthropic itself has no
   *  embeddings endpoint and falls back to an openai/openrouter key. */
  provider?: ProviderName | "voyage";
  /** Embedding model id (e.g. text-embedding-3-small). Blank = built-in default. */
  model?: string;
  /** Output vector dimensions for the chosen model. Changing this requires a rebuild. */
  dims?: number;
}

/** Optional secondary model used to describe images when the active chat model has no vision support. */
export interface VisionFallbackSettings {
  provider?: ProviderName;
  model?: string;
}

/**
 * Audio is intentionally normalized to text before the agent turn. That makes spoken requests
 * work with every chat provider, including models whose native audio wire format differs or is
 * unavailable through an OpenAI-compatible gateway.
 */
export interface AudioTranscriptionSettings {
  /** Defaults to enabled when an OpenAI key is configured. */
  enabled?: boolean;
  /** Blank uses the lower-latency gpt-4o-mini-transcribe default. */
  model?: string;
  /** Optional language hint (for example, "en" or "es"). */
  language?: string;
}

export interface OpenRouterConfig {
  httpReferer?: string;
  xTitle?: string;
  /** Model fallback list — OpenRouter tries these in order if the primary model is
   *  rate-limited or unavailable, sent as the top-level `models` field alongside `model`. */
  fallbackModels?: string[];
  /** Provider slugs to try, in order (e.g. ["anthropic", "google-vertex"]). */
  providerOrder?: string[];
  /** When false, only the ordered providers are tried — no silent fallback to others. */
  allowFallbacks?: boolean;
  /** "deny" leaves out providers that may store or train on prompts. */
  dataCollection?: "allow" | "deny";
  /** Route only to endpoints that keep nothing at all. */
  zdr?: boolean;
  sort?: "price" | "throughput" | "latency";
}

export interface SubagentProfile {
  id: string;
  name: string;
  description: string;
  systemPromptAddition?: string;
  builtin?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SubagentSettings {
  provider?: ProviderName;
  model?: string;
  maxConcurrent?: number;
  profiles: SubagentProfile[];
}

export interface ExtendedSettings {
  provider: ProviderName;
  providerSettings: Partial<Record<ProviderName, ProviderSettings>>;
  maxIterations: number;
  disabledTools: string[];
  compression?: CompressionSettings;
  agentMemory?: AgentMemorySettings;
  embedding?: EmbeddingSettings;
  visionFallback?: VisionFallbackSettings;
  audioTranscription?: AudioTranscriptionSettings;
  openrouterConfig?: OpenRouterConfig;
  subagent?: SubagentSettings;
  /** Selects the Bedrock API path: "converse" (default) or "mantle" (Messages API). */
  bedrockApi?: "converse" | "mantle";
  /** Mirrors `blacksite.bedrock.latestDefaultModel` (read from VS Code settings, never stored):
   *  false keeps the pre-Sonnet-5 Converse default for users who have not picked a model. */
  bedrockLatestDefaultModel?: boolean;
  costGuardrails?: CostGuardrailSettings;
  /** How literally messages are meant, in both directions. */
  communication?: Communication;
}

export interface CostGuardrailSettings {
  /** Zero/undefined disables the session ceiling. */
  sessionMaxUsd?: number;
  /** Warn before the hard ceiling, as a percentage from 1-100. */
  warningPct: number;
  /** Abort before another tool round once observed usage reaches the ceiling. */
  hardStop: boolean;
}

/** The guardrails with every field filled in and in range. */
export function normalizeCostGuardrails(value: CostGuardrailSettings | undefined): CostGuardrailSettings & { warningPct: number; hardStop: boolean } {
  const max = value?.sessionMaxUsd;
  return {
    sessionMaxUsd: typeof max === "number" && Number.isFinite(max) && max > 0 ? Math.min(max, 100_000) : undefined,
    warningPct: Number.isFinite(value?.warningPct) ? Math.min(Math.max(Math.round(value!.warningPct), 1), 100) : 80,
    hardStop: value?.hardStop !== false,
  };
}

// Applied only where a provider has no persisted entry — an install that has ever picked a model
// keeps it. Each default moves to the current generation of the *same tier* rather than to the
// provider's flagship: someone who never opened the model picker should get a capability upgrade,
// not a silent jump onto a materially pricier tier. (Sonnet 5 is in fact cheaper than the Sonnet
// 4.6 it replaces while introductory pricing lasts.)
// cacheTtl defaults to "1h" for every provider: a real agent session routinely has gaps over
// 5 minutes (reading a diff, testing, thinking), and a 5-minute breakpoint that expires between
// turns can only ever be rewritten, never read — see withRollingCacheBreakpoint and friends. The
// write premium is a small, one-time cost against a session; a cold cache on every turn is not.
// Only Anthropic-direct, Bedrock Mantle, and OpenRouter's Claude/Gemini cache-control path
// actually consume this field today (see cacheControlFor's callers) — it is a harmless no-op for
// direct OpenAI, Gemini and Bedrock Converse, whose own cache dialects don't expose a TTL choice.
export const PROVIDER_DEFAULTS: Record<ProviderName, ProviderSettings> = {
  anthropic:  { model: "claude-sonnet-5",             temperature: 1.0, maxTokens: 8192, thinking: { enabled: false, budgetTokens: 10000, effort: "high" }, cacheTtl: "1h" },
  openrouter: { model: "anthropic/claude-sonnet-5",   temperature: 1.0, maxTokens: 8192, cacheTtl: "1h" },
  openai:     { model: "gpt-5.6-terra",               temperature: 1.0, maxTokens: 8192, cacheTtl: "1h" },
  gemini:     { model: "gemini-helium",               temperature: 1.0, maxTokens: 8192, cacheTtl: "1h" },
  bedrock:    { model: BEDROCK_CONVERSE_DEFAULT_MODEL, temperature: 1.0, maxTokens: 8192, thinking: { enabled: false, budgetTokens: 10000, effort: "high" }, cacheTtl: "1h" },
};
