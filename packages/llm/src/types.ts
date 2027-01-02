/**
 * The provider-neutral vocabulary of @blacksite-agent/llm: history messages and content blocks,
 * the normalized stream events every provider route produces, and the small configuration types
 * those routes share.
 */

/**
 * How a model turn ended, normalized across providers.
 *
 * - "refusal": the provider declined (or finished) on content grounds — Bedrock
 *   `guardrail_intervened`/`content_filtered`, Anthropic `refusal`, OpenAI `content_filter`. A
 *   terminal, legitimate outcome, distinct from "protocol_violation", which means the turn ended
 *   without a valid terminal event. Keeping them apart matters: truncation recovery treats
 *   protocol_violation as a cut-off response and retries with a larger output budget, which for a
 *   refusal just re-provokes the same refusal.
 * - "context_window_exceeded": the prompt exceeded the model's context window (Claude 4.5+
 *   reports this as its own stop reason). Distinct from "max_tokens", the output cut-off: the fix
 *   is to shrink the input, not to grant more output.
 * - "max_iterations", "approval_pending", "question_pending", "paused": never produced by a
 *   provider. An agent loop assigns them, and the normalizers pass them through untouched so a
 *   value the loop assigned can round-trip.
 */
export type ModelStopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "max_iterations"
  | "approval_pending"
  | "question_pending"
  | "cancelled"
  | "paused"
  | "error"
  | "refusal"
  | "context_window_exceeded"
  | "protocol_violation";

export type ProviderName = "anthropic" | "openrouter" | "openai" | "bedrock" | "gemini";

/** Prompt-cache breakpoint TTL. "5m" (the default — sends the bare `{type:"ephemeral"}`
 *  shape) or "1h" (adds `ttl:"1h"`, a 2x cache-write premium instead of 1.25x, but survives
 *  gaps in bursty traffic that would otherwise miss a 5-minute cache). */
export type CacheTtl = "5m" | "1h";

/**
 * OpenAI processing tier. "flex" trades latency (queued, capacity-dependent) for half-price
 * tokens (the Batch API rate) on supported flagship models; "fast" is the inverse — double
 * rates for up to 2.5x standard speed. "auto"/unset sends no service_tier field at all,
 * leaving the account default in charge. "ultrafast" is quicker and dearer again, on a few GPT-6
 * models only. A tier the selected model does not have is left out of the request.
 *
 * "priority" is the pre-2026-07-30 name for "fast". OpenAI kept it accepted on the wire for
 * backwards compatibility and routes it to Fast mode, so both spellings are valid here and
 * both are billed at the same 2x multiplier.
 */
export type OpenAIServiceTier = "auto" | "default" | "flex" | "priority" | "fast" | "ultrafast";

/**
 * OpenRouter's `provider` routing-preferences object, forwarded verbatim on the request.
 * All fields optional — an empty/all-undefined object sends nothing, leaving OpenRouter's
 * own defaults (try every provider of the routed model, no ZDR requirement) in charge.
 */
export interface OpenRouterProviderPreferences {
  /** Provider slugs to try, in order (e.g. ["anthropic", "google-vertex"]). */
  order?: string[];
  /** When false, only the ordered providers are tried — no silent fallback to others. */
  allowFallbacks?: boolean;
  /** "deny" restricts routing to providers that do not store prompts to train on. */
  dataCollection?: "allow" | "deny";
  /** Restrict routing to endpoints that keep nothing at all (zero data retention). */
  zdr?: boolean;
  sort?: "price" | "throughput" | "latency";
}

/** A tool as a model sees it: name, description and JSON-Schema input. */
export interface ToolSchema {
  name: string;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
}

/** Where hosted search results may come from. "any" excludes denied domains where the provider
 *  can; "approved" limits results to the allowed and session-granted domains. */
export type SearchScope = "any" | "approved";

/** What a request needs to declare a provider's own (hosted) web search tool. */
export interface HostedSearchPolicy {
  scope: SearchScope;
  /** Allowed plus session-granted domains, registrable form. */
  allowedDomains: string[];
  deniedDomains: string[];
}

/** The provider route a request runs on, when that route has a web search of its own. */
export interface HostedSearchRoute {
  provider: "anthropic" | "openrouter" | "chatgpt" | "openai" | "gemini" | "bedrock";
  /** What a consent prompt calls it: "Claude", "OpenRouter", "Google". */
  label: string;
  /** What the search can be held to: a list of sites and sites to leave out, a list only, or neither. */
  filters: "allow-and-deny" | "allow" | "none";
  /** The search is a request of its own (`ModelTransport.searchWeb`) and not a tool the provider
   *  runs inside a reply. The model asks for it through the host's own search tool. */
  separate?: boolean;
}

export interface TextBlock {
  type: "text";
  text: string;
  /** Source citations Anthropic attached to this text during a hosted search. Part of what the
   *  model wrote, so they go back unchanged; every other route sends the text alone. */
  citations?: unknown[];
  /** Whether OpenAI's model meant this as a progress note or as its answer. Sent back with the text
   *  on the Responses API, where a note without it can be taken for the final answer. */
  phase?: string;
}

export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  /**
   * Anthropic's cryptographic signature for the reasoning block. Present only on the
   * Anthropic-direct / Mantle paths, which stream it via `signature_delta`. It MUST be
   * echoed back verbatim when the block is replayed in history: with extended thinking
   * enabled, Anthropic validates the signature and rejects an unsigned (or tampered)
   * thinking block with a 400. Bedrock Converse likewise requires its signed reasoning
   * content to be replayed verbatim.
   */
  signature?: string;
  /**
   * The OpenAI Responses API's opaque encrypted reasoning payload (requested via
   * `include: ["reasoning.encrypted_content"]`, present only for a reasoning
   * model on the Responses API). Mutually exclusive with `signature` — a block carries one or the
   * other depending on which provider produced it, never both. Like `signature`, it MUST be
   * replayed verbatim to preserve reasoning continuity across a tool-call turn; unlike
   * `signature`, dropping it does not 400 the next request (the model just loses continuity
   * and re-reasons from scratch), so it degrades rather than breaks.
   */
  encryptedContent?: string;
  /** The Responses API reasoning item's own `id` — required to reconstruct the exact
   *  `{type:"reasoning", id, ...}` input item on replay. OpenAI-origin blocks only. */
  reasoningItemId?: string;
}

/**
 * A thinking block whose content Anthropic's safety systems encrypted. The reasoning is opaque to
 * us — only `data` survives — but it is still a *structural* part of the assistant turn and must be
 * replayed verbatim.
 *
 * Dropping it is not a cosmetic loss. With thinking enabled, Anthropic requires an assistant turn
 * that made tool calls to lead with its reasoning; replaying a turn whose reasoning was silently
 * discarded leads with `tool_use` instead and takes a 400. The parser used to have no case for this
 * block type at all, so it vanished on arrival.
 */
export interface RedactedThinkingBlock {
  type: "redacted_thinking";
  data: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string;
}

/** Anthropic's wire shape, but for `toolUseId`, which {@link resolveAnthropicNativeBlocks} removes:
 *  the Anthropic-direct and Bedrock-Mantle send paths serialize ContentBlock[] unmodified. */
export interface ImageBlock {
  type: "image";
  source: { type: "base64"; media_type: string; data: string };
  /** The tool call that returned this picture, for a provider that answers each call separately. */
  toolUseId?: string;
}

/** A sound clip. Which providers and formats can carry one is decided in media.ts; the rest get a
 *  line of text in its place. `name` is said next to the clip, so several can be told apart. */
export interface AudioBlock {
  type: "audio";
  source: { type: "base64"; media_type: string; data: string };
  name?: string;
  /** See {@link ImageBlock.toolUseId}. */
  toolUseId?: string;
}

/** A video clip, with whatever sound it has. See {@link AudioBlock}. */
export interface VideoBlock {
  type: "video";
  source: { type: "base64"; media_type: string; data: string };
  name?: string;
  /** See {@link ImageBlock.toolUseId}. */
  toolUseId?: string;
}

/** Anything a message can show or play to a model. */
export type MediaBlock = ImageBlock | AudioBlock | VideoBlock;

/**
 * A server-side conversation summary (Anthropic beta `compact-2026-01-12`). Opaque to us —
 * `content` is the model-generated summary text, but its real purpose is structural: replaying
 * it verbatim in the next request's message history is what tells the API where the compacted
 * boundary is. The API drops everything *before* this block server-side on the next request, so
 * dropping it ourselves (or extracting only surrounding text) would silently discard the
 * server's compaction state and re-send the full uncompacted history next turn.
 */
export interface CompactionBlock {
  type: "compaction";
  content: string;
}

/**
 * Part of a turn that only the provider that produced it can read back, kept exactly as it was sent.
 * Anthropic needs its `server_tool_use` / `web_search_tool_result` blocks replayed verbatim (the
 * result's `encrypted_content` is how the model sees the search again, and a modified one is a 400),
 * a Codex search arrives as an `exec` cell whose output holds the results, OpenAI's reasoning items
 * must be followed by the `web_search_call` they led to, and Gemini's `thought` and search steps
 * carry the signatures it resumes from. OpenRouter's `reasoning_details` hold whichever of these the
 * model behind it needs. Every other wire format skips the block; the model keeps whatever it wrote
 * about it.
 */
export interface ProviderNativeBlock {
  type: "provider_native";
  provider: "anthropic" | "codex" | "gemini" | "openai" | "openrouter";
  block: Record<string, unknown>;
}

export type ContentBlock =
  | TextBlock
  | ThinkingBlock
  | RedactedThinkingBlock
  | ToolUseBlock
  | ToolResultBlock
  | ImageBlock
  | AudioBlock
  | VideoBlock
  | CompactionBlock
  | ProviderNativeBlock;

/** One result of a provider-hosted web search, as shown in the transcript. */
export interface HostedSearchResult {
  title?: string;
  url?: string;
  snippet?: string;
  /** When the source was last updated, as the provider reports it ("April 30, 2025"). */
  age?: string;
}

/** The two block types that carry model reasoning and must be replayed ahead of any tool_use. */
export type ReasoningBlock = ThinkingBlock | RedactedThinkingBlock;

export interface AgentMessage {
  role: "user" | "assistant";
  content: string | ContentBlock[];
  /** Context the host attached to this message when it was sent, for a route that must be sent the
   *  same history every time (see {@link ModelTransport.keepsPrefix}). Host bookkeeping: the host
   *  folds it into `content` before building a request, and no request carries this field. */
  attached?: string;
}

export interface ProviderTurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** See {@link ProviderTurnUsageEvent.cacheWrite1hTokens}. */
  cacheWrite1hTokens?: number;
  /** See {@link ProviderTurnUsageEvent.webSearchRequests}. */
  webSearchRequests?: number;
}

export type ProviderTurnStreamEvent =
  | ProviderActivityEvent
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "thinking_block"; text: string; signature?: string; encryptedContent?: string; reasoningItemId?: string }
  /** A safety-encrypted thinking block. Opaque, but structurally required on replay. */
  | { type: "redacted_thinking_block"; data: string }
  /** The end of one text block, from a route whose replies must be replayed block for block. Not
   *  shown to a sink: the text itself has already streamed. */
  | { type: "text_block_end"; citations?: unknown[]; phase?: string }
  | { type: "tool_use_block"; block: ToolUseBlock }
  /** Server-side compaction summary (Anthropic beta) — see {@link CompactionBlock}. */
  | { type: "compaction_block"; content: string }
  /** A provider-executed block to keep in history for replay — see {@link ProviderNativeBlock}. */
  | { type: "provider_native_block"; block: ProviderNativeBlock }
  /** A search the provider ran itself. Display only: the session shows it as a finished
   *  web_search row; nothing about it is executed or answered locally. */
  | { type: "hosted_search"; id: string; query: string; results: HostedSearchResult[]; error?: string;
      /** HTML the provider's terms require to be shown with the results (Google's Search Suggestions). */
      suggestionsHtml?: string;
      /** The search ran, but what it found is still to come: the same id follows with its results. */
      pending?: boolean }
  | { type: "stop_reason"; reason: ModelStopReason }
  /** Out-of-band operational message (e.g. "retrying after 429…") surfaced to the UI as
   *  an execution diagnostic; carries no model-facing content and is ignored by the
   *  turn-result accumulator. */
  | { type: "notice"; level: "info" | "warn"; message: string }
  /** The turn is being re-attempted after a retryable mid-stream failure: everything
   *  streamed so far belongs to a generation that never completed. Consumers must discard
   *  the in-progress assistant output (the accumulator resets, and the webview clears the
   *  live bubble) — otherwise the retry's output would be appended to a partial prefix,
   *  producing a duplicated, seam-spliced message. Carries no model-facing content. */
  | { type: "turn_reset"; reason: string }
  | ProviderTurnUsageEvent;

/** Operational state only; never added to model history or presented as model reasoning. */
export interface ProviderActivityEvent {
  type: "provider_activity";
  phase: "waiting" | "thinking" | "responding" | "tool_input" | "retrying" | "idle";
  message: string;
  /** Set while a plan run is waiting out a provider outage, rather than failing the turn. */
  outage?: boolean;
  /** When the next attempt happens (epoch ms). Present with `outage`. */
  retryAt?: number;
}

export interface ProviderTurnUsageEvent {
  type: "usage_update";
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /**
   * How many of `cacheWriteTokens` were written with the 1-hour TTL, which costs 2x input where a
   * 5-minute write costs 1.25x. Set when the route knows: the response's own breakdown (Anthropic
   * `usage.cache_creation`, Bedrock `usage.cacheDetails`), or the TTL the request was sent with.
   * Undefined means unknown, and the cost estimate falls back to the session's configured TTL.
   */
  cacheWrite1hTokens?: number;
  /**
   * Tokens in the context of the last request, when that is not what the counts above add up to: a
   * route that makes several requests for one step reports what they cost together, which is no
   * measure of how full the window is.
   */
  contextTokens?: number;
  /** Searches the provider ran itself during this request. Billed per search, not per token. */
  webSearchRequests?: number;
  /** What the provider says the request cost in US dollars, searches and all. OpenRouter reports it;
   *  an estimate is made everywhere else. */
  costUsd?: number;
  /** The processing tier that actually served the request, as echoed back by the provider —
   *  not the tier that was requested, which OpenAI may decline to honour and downgrade. Cost
   *  estimation scales the model's rates by it (flex bills at half, fast at double), so this
   *  must come from the response rather than from settings. Anthropic's fast mode reports here
   *  as "fast", from the response's `usage.speed`. Undefined on providers with no such concept. */
  serviceTier?: string;
}

export interface ProviderTurnSink {
  emit(event: ProviderTurnStreamEvent): void;
}

export interface ProviderTurnResult {
  text: string;
  /** Thinking and redacted-thinking blocks, in arrival order. Replayed ahead of text and tool_use
   *  on the next turn — Anthropic rejects an assistant turn that made tool calls but leads with
   *  something other than its reasoning. */
  thinkingBlocks: ReasoningBlock[];
  toolCalls: ToolUseBlock[];
  stopReason: ModelStopReason;
  usage?: ProviderTurnUsage;
  /** True when the turn produced nothing the user can see: no text and no tool calls. Thinking
   *  blocks do not count — a reasoning-only reply still leaves the transcript without an answer. */
  empty: boolean;
  /** Present only when server-side compaction fired this turn. Always placed first in the
   *  reconstructed assistant turn — see {@link CompactionBlock}. */
  compactionBlock?: CompactionBlock;
  /** The turn's blocks in the order the provider produced them. Present when the canonical order
   *  would move something: a hosted search sits between the reasoning and text around it, and
   *  reasoning that came after text or a call is tied to what was before it. */
  orderedBlocks?: ContentBlock[];
}
