/**
 * Context-window and output-token limits for Claude models — one table, two consumers.
 *
 * These were previously two independent stale tables, and both were wrong in the expensive
 * direction:
 *
 *  - The context window fell back to 200K for every Claude id, so Opus 4.8 (a **1M** window) was
 *    compacted at 60% of 200K — roughly 12% of its real capacity. Long runs were shedding history
 *    they had ample room for, which is precisely the failure the long-horizon work exists to avoid.
 *  - The output ceiling was known only for Bedrock Claude (64K), so an "Unlimited" max-tokens run
 *    on the Anthropic path could request 200K and take a hard 400.
 *
 * Keeping both in one place means a model added here fixes compaction *and* the output clamp at
 * once, and they cannot disagree about what a model is.
 *
 * Pure module (no vscode/node imports) — the webview reads it too.
 */

import { parseClaudeVersion, stripBedrockProfilePrefix } from "./thinking-modes.js";
import type { OpenAIServiceTier, ProviderName } from "./types.js";

export interface ClaudeLimits {
  /** Total context window (input + output). */
  contextWindow: number;
  /** Hard cap on `max_tokens`. Requests above it are rejected outright. */
  maxOutputTokens: number;
}

/** Claude 4.6 and later: 1M context, 128K output. */
const MODERN_LIMITS: ClaudeLimits = { contextWindow: 1_000_000, maxOutputTokens: 128_000 };
/** Haiku is the one current model that didn't get the big window or the big output cap. */
const HAIKU_LIMITS: ClaudeLimits = { contextWindow: 200_000, maxOutputTokens: 64_000 };
/** Claude 3.7 – 4.5. 200K context; output caps vary by model and several are undocumented here,
 *  so 64K is used as the conservative known-good ceiling for the family. */
const LEGACY_LIMITS: ClaudeLimits = { contextWindow: 200_000, maxOutputTokens: 64_000 };

/**
 * Bedrock rejects a Claude `max_tokens` above 64000 regardless of what the model supports on the
 * first-party API ("maximum tokens you requested exceeds the model limit of 64000"). This is an
 * observed platform cap, not a model property, so it is applied on top of the model's own limit
 * rather than baked into the table.
 */
const BEDROCK_CLAUDE_MAX_OUTPUT_TOKENS = 64_000;

/**
 * Limits for a Claude model, or null when the id isn't a Claude model we recognise.
 *
 * Threshold-shaped for the same reason as the thinking table: a model released after this code was
 * written resolves to the current family's limits rather than silently inheriting a 200K window
 * that would compact it five times too early.
 */
export function resolveClaudeLimits(modelId: string | null | undefined): ClaudeLimits | null {
  const v = parseClaudeVersion(modelId);
  if (!v) return null;

  if (v.family === "fable" || v.family === "mythos") return MODERN_LIMITS;
  // Haiku 4.x stayed at 200K/64K. A future Haiku 5 is assumed to join the modern family.
  if (v.family === "haiku" && v.major < 5) return HAIKU_LIMITS;
  if (v.major >= 5) return MODERN_LIMITS;
  // Opus and Sonnet crossed to 1M/128K at 4.6.
  if (v.major > 4 || (v.major === 4 && v.minor >= 6)) return MODERN_LIMITS;
  return LEGACY_LIMITS;
}

/**
 * Whether Bedrock accepts `ttl: "1h"` on a cache point for this model. AWS lists Haiku 4.5, the
 * 4.5+ Sonnet and Opus lines, and the current generation. Anything else — older Claude, non-Claude
 * Bedrock families — gets the 5-minute default, because a rejected cache point makes the session
 * give up on prompt caching altogether, which costs far more than the shorter TTL.
 */
export function bedrockSupportsCacheTtl1h(modelId: string | null | undefined): boolean {
  const v = parseClaudeVersion(modelId);
  if (!v) return false;
  if (v.family === "fable" || v.family === "mythos" || v.major >= 5) return true;
  return v.major === 4 && v.minor >= 5;
}

/** Context window for a model, or undefined when unknown (caller keeps its own default). */
export function resolveContextWindow(modelId: string | null | undefined): number | undefined {
  return resolveClaudeLimits(modelId)?.contextWindow;
}

/**
 * The hard response ceiling for a model/provider. Live catalog metadata wins when supplied;
 * otherwise documented family limits cover providers whose model-list endpoint omits them. Null
 * means genuinely unknown, so the caller applies its explicit conservative fallback.
 */
export function resolveOutputCeiling(
  model: string | null | undefined,
  provider: string | null | undefined,
  reportedMaxOutputTokens?: number | null,
): number | null {
  const limits = resolveClaudeLimits(model);
  const reported = Number.isFinite(reportedMaxOutputTokens) && Number(reportedMaxOutputTokens) > 0
    ? Math.floor(Number(reportedMaxOutputTokens))
    : null;

  // A live catalog value is more authoritative than a release-family heuristic. Bedrock's
  // Claude cap is a platform constraint, however, so it still applies on top of live metadata.
  if (reported != null) {
    return provider === "bedrock" && limits
      ? Math.min(reported, BEDROCK_CLAUDE_MAX_OUTPUT_TOKENS)
      : reported;
  }
  if (limits) {
    return provider === "bedrock"
      ? Math.min(limits.maxOutputTokens, BEDROCK_CLAUDE_MAX_OUTPUT_TOKENS)
      : limits.maxOutputTokens;
  }

  // OpenAI's /v1/models response only identifies models; it does not include token limits.
  // Keep its documented family limits here so direct OpenAI sessions still resolve a cap, and
  // so OpenRouter has a useful offline fallback when top_provider.max_completion_tokens is absent.
  const id = (model ?? "")
    .trim()
    .toLowerCase()
    .replace(/^openai\//, "")
    .replace(/-\d{4}-\d{2}-\d{2}$/, "")
    .replace(/[-:]\d{8}$/, "");
  if (!id) return null;

  if (/^gpt-(?:[5-9]|\d{2,})(?:[.-]|$)/.test(id)) return 128_000;
  if (/^gpt-4\.1(?:-|$)/.test(id)) return 32_768;
  if (/^(?:chatgpt-)?gpt-4o(?:-|$)/.test(id) || id === "chatgpt-4o-latest") return 16_384;
  if (/^gpt-4-turbo(?:-|$)/.test(id)) return 4_096;
  if (/^gpt-4(?:-|$)/.test(id)) return 8_192;
  if (/^gpt-3\.5-turbo(?:-|$)/.test(id)) return 4_096;
  if (/^o1-preview(?:-|$)/.test(id)) return 32_768;
  if (/^o1-mini(?:-|$)/.test(id)) return 65_536;
  if (/^o[134](?:-|$)/.test(id)) return 100_000;

  // Every Gemini text model from 2.5 on. Gemini 4 can write more in one reply, but only through
  // Google's separate long-decode mode.
  if (GEMINI_TEXT_FAMILY.test(geminiId(model ?? ""))) return GEMINI_MAX_OUTPUT_TOKENS;
  return null;
}

/** What one ordinary Gemini request can write. */
export const GEMINI_MAX_OUTPUT_TOKENS = 65_536;
const GEMINI_TEXT_FAMILY = /^gemini-(?:2\.5|[3-9]|\d{2,}|helium|flash|pro)(?:[.-]|$)/;
const geminiId = (model: string): string => model.trim().toLowerCase().replace(/^(?:google|models)\//, "");

/**
 * OpenAI reasoning families that use max_completion_tokens and reject custom temperature.
 * gpt-5 and everything after it (gpt-5.x, gpt-6…) is reasoning-native, so match any
 * gpt-N with N >= 5 rather than pinning to the ids known today.
 *
 * Shared by both the main turn path (agent-session.ts) and the background-compaction
 * summarizer (compressor.ts) — a model that needs this on one path needs it on the other,
 * and this single source of truth is what keeps them from silently diverging again.
 */
export function isOpenAIReasoningModel(model: string): boolean {
  const id = model.toLowerCase();
  if (/^o[134](-|$)/.test(id) || id.startsWith("o1") || id.startsWith("o3") || id.startsWith("o4")) return true;
  const m = /^gpt-(\d+)/.exec(id);
  return m !== null && Number(m[1]) >= 5;
}

/** The version in an OpenAI GPT id as a number ("gpt-6.2-sol" is 6.2), or undefined for any other
 *  model. Minor versions are single digits, so ordinary comparison orders them. */
export function openAIModelVersion(model: string): number | undefined {
  const match = /^gpt-(\d+)(?:\.(\d))?(?!\d)/i.exec(model.trim());
  return match ? Number(`${match[1]}.${match[2] ?? 0}`) : undefined;
}

/**
 * The full OpenAI reasoning-depth ladder, ordered shallowest → deepest. Which rungs a
 * given model accepts varies by family (see {@link supportedReasoningEfforts}); requests
 * clamp to the nearest supported rung via {@link resolveReasoningEffort} so switching
 * models can never turn a persisted setting into a 400-per-turn failure.
 */
export type OpenAIReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Ladder order for nearest-rung clamping — shallowest to deepest. "max" (GPT-5.6+) sits
 *  above "xhigh"; it is a reasoning DEPTH rung, unrelated to "ultra mode" (a separate
 *  multi-agent orchestration feature with no reasoning_effort value of its own). */
const REASONING_EFFORT_LADDER: readonly OpenAIReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Reasoning-effort rungs each OpenAI model family accepts. Known families are pinned to
 * what their API actually takes. "minimal" is NOT a monotonically-growing feature: 5.0 had
 * it, 5.1 replaced it with "none", and it stayed gone through 5.6 — so the fail-open
 * default for versions newer than the table does NOT include "minimal" (offering a rung a
 * model actually rejects would 400 the request; under-offering only hides a rung the user
 * could otherwise pick, which {@link resolveReasoningEffort} degrades gracefully from
 * anyway). "max" (confirmed on the whole 5.6 family — gpt-5.6/-terra/-luna/-sol) IS
 * included in the fail-open default, since the deepest levels are exactly what a newer
 * model is likely to keep adding.
 */
export function supportedReasoningEfforts(model: string): OpenAIReasoningEffort[] {
  const id = model.toLowerCase();
  const gpt = /^gpt-(\d+)(?:\.(\d+))?/.exec(id);
  if (!gpt) return ["low", "medium", "high"]; // o-series and unknown reasoning models
  const major = Number(gpt[1]);
  const minor = gpt[2] ? Number(gpt[2]) : 0;
  if (major === 5 && minor === 0) return ["minimal", "low", "medium", "high"];
  if (major === 5 && minor === 1) {
    // 5.1 swapped "minimal" for "none"; the codex-max line added "xhigh".
    return id.includes("codex") && id.includes("max")
      ? ["none", "low", "medium", "high", "xhigh"]
      : ["none", "low", "medium", "high"];
  }
  // "minimal" was dropped at 5.1 and never came back. "xhigh" arrived at 5.2, "max" at 5.6.
  if (major === 5 && minor < 6) return ["none", "low", "medium", "high", "xhigh"];
  // From GPT-6 on only the smaller models can be told not to reason; the rest answer "none" with a
  // 400, and so may anything newer than this list.
  const canSkip = major === 5 || /^gpt-(?:6-(?:sol|luna)|6\.1-terra)(?![a-z])/.test(id);
  return [...(canSkip ? ["none" as const] : []), "low", "medium", "high", "xhigh", "max"];
}

/** OpenAI's own API, in any of its data regions, rather than a gateway that copies its format. */
export function isOfficialOpenAIEndpoint(baseUrl: string | undefined): boolean {
  return !baseUrl?.trim() || /^https:\/\/(?:[a-z]{2}\.)?api\.openai\.com\//i.test(baseUrl.trim());
}

/**
 * Whether an OpenAI model is reached through the Responses API, and whether that is a choice at all.
 *
 * Unset, a reasoning model uses it on OpenAI's own endpoint: only there does a model keep its
 * reasoning between tool calls and get web search. Another endpoint may offer Chat Completions
 * only, so it has to be asked for. From GPT-5.4 on there is nothing to choose on OpenAI's endpoint,
 * because Chat Completions refuses tool calls from a model that is reasoning.
 */
export function openAIResponsesUse(model: string, baseUrl?: string, preference?: boolean): { on: boolean; fixed: boolean } {
  if (!isOpenAIReasoningModel(model)) return { on: false, fixed: true };
  const official = isOfficialOpenAIEndpoint(baseUrl);
  if (official && (openAIModelVersion(model) ?? 0) >= 5.4) return { on: true, fixed: true };
  return { on: preference ?? official, fixed: false };
}

/** Whether OpenAI's Pro reasoning mode is offered for this model: more work per answer, billed as
 *  ordinary tokens. GPT-6.3 Astra dropped it. */
export function supportsProReasoning(model: string): boolean {
  const version = openAIModelVersion(model) ?? 0;
  return version >= 5.6 && version < 6.3;
}

const ULTRAFAST = /^gpt-6(?:\.2-(?:astra|sol)|-astra|\.1-sol)(?![a-z])/i;

/** The processing tiers this model can run at, besides the account's default. */
export function openAIServiceTiers(model: string): Array<"default" | "flex" | "fast" | "ultrafast"> {
  const version = openAIModelVersion(model) ?? 0;
  return ["default", ...(version < 6.2 ? ["flex" as const] : []), "fast", ...(ULTRAFAST.test(model.trim()) ? ["ultrafast" as const] : [])];
}

/** The tier to ask for: the chosen one if this model has it, otherwise none, which is the account's
 *  default. A tier chosen for one model outlives a switch to another. */
export function resolveOpenAIServiceTier<T extends string>(model: string, tier: T | undefined): T | undefined {
  if (!tier || tier === "auto") return undefined;
  const wanted = tier === "priority" ? "fast" : tier;
  return openAIServiceTiers(model).some((offered) => offered === wanted) ? tier : undefined;
}

/**
 * The processing tiers a route can be asked for, besides sending none; empty where it has none to
 * choose. OpenAI's differ by model. Google and Amazon list theirs by model too, but only a
 * request settles it, so theirs are the ones the route has.
 */
export function serviceTiersFor(route: { provider: ProviderName; bedrockApi?: "converse" | "mantle" }, model: string): Array<Exclude<OpenAIServiceTier, "auto">> {
  switch (route.provider) {
    case "openai": return openAIServiceTiers(model);
    case "openrouter": return /^~?openai\//i.test(model) ? openAIServiceTiers(model.replace(/^~?openai\//i, "")) : ["default", "flex", "priority"];
    case "gemini": return ["flex", "priority"];
    case "bedrock": return route.bedrockApi === "mantle" ? [] : ["flex", "priority"];
    case "anthropic": return [];
  }
}

/** The chosen tier as OpenRouter takes it, or undefined where it lists none by that name for `model`. */
export function resolveOpenRouterServiceTier(model: string, tier: OpenAIServiceTier | undefined): OpenAIServiceTier | undefined {
  if (/^~?openai\//i.test(model)) return resolveOpenAIServiceTier(model.replace(/^~?openai\//i, ""), tier);
  const wanted = tier === "fast" ? "priority" : tier;
  return serviceTiersFor({ provider: "openrouter" }, model).find((offered) => offered === wanted);
}

/** The chosen tier as Google and Amazon name it, or undefined for their standard one. */
export function resolvePriorityTier(tier: string | undefined): "flex" | "priority" | undefined {
  if (tier === "flex") return "flex";
  return tier === "priority" || tier === "fast" ? "priority" : undefined;
}

/**
 * Clamp a requested reasoning effort to what the target model supports, preferring the
 * nearest shallower rung, then the nearest deeper one ("xhigh" on a plain 5.1 → "high";
 * "minimal" on 5.1 → "none"; "none" on an o-series model → "low"). Returns undefined for
 * no effort at all — the caller then omits the parameter and the model uses its default.
 * This is what lets a persisted setting survive a model switch instead of 400ing.
 */
export function resolveReasoningEffort(
  model: string,
  effort: OpenAIReasoningEffort | undefined,
): OpenAIReasoningEffort | undefined {
  return nearestEffort(supportedReasoningEfforts(model), effort);
}

function nearestEffort<E extends OpenAIReasoningEffort>(supported: readonly E[], effort: OpenAIReasoningEffort | undefined): E | undefined {
  if (!effort) return undefined;
  const find = (rung: OpenAIReasoningEffort | undefined): E | undefined => supported.find((candidate) => candidate === rung);
  const exact = find(effort);
  if (exact) return exact;
  const idx = REASONING_EFFORT_LADDER.indexOf(effort);
  if (idx < 0) return undefined;
  for (let step = 1; step < REASONING_EFFORT_LADDER.length; step++) {
    const nearest = find(REASONING_EFFORT_LADDER[idx - step]) ?? find(REASONING_EFFORT_LADDER[idx + step]);
    if (nearest) return nearest;
  }
  return undefined;
}

/** How a model on Bedrock is told how deeply to reason. */
export interface BedrockReasoning {
  /** Converse has no setting of its own for this, so each maker's models read a different field. */
  field: "reasoningConfig" | "reasoning_effort" | "reasoning";
  /** The depths the model takes, shallowest first. */
  efforts: OpenAIReasoningEffort[];
  /** The depth it runs at when told nothing, where Amazon says. */
  fallback?: OpenAIReasoningEffort;
}

/**
 * The reasoning setting of a model on Bedrock's Converse API, other than Claude's. Only models whose
 * field is documented for Converse, or has been shown working on it, are listed. Others that reason
 * (Grok, Nemotron, Kimi) are left at their own depth: Amazon gives no Converse field for the first
 * two, and says not to set Kimi's there.
 */
export function bedrockReasoning(model: string): BedrockReasoning | undefined {
  const id = stripBedrockProfilePrefix(model.trim().toLowerCase().replace(/^.*\//, ""));
  if (/^amazon\.nova-2-lite(?![a-z])/.test(id)) return { field: "reasoningConfig", efforts: ["none", "low", "medium", "high"], fallback: "none" };
  if (/^zai\.glm-5\.3(?!\d)/.test(id)) return { field: "reasoning_effort", efforts: ["low", "medium", "high", "xhigh", "max"], fallback: "max" };
  if (/^zai\.glm-5\.4(?!\d)/.test(id)) return { field: "reasoning_effort", efforts: ["low", "high", "max"], fallback: "max" };
  if (/^openai\.gpt-oss-/.test(id)) return { field: "reasoning_effort", efforts: ["low", "medium", "high"] };
  const gpt = id.replace(/^openai\./, "");
  const version = gpt === id ? undefined : openAIModelVersion(gpt);
  if (version === undefined || version < 5.4) return undefined;
  return { field: "reasoning", efforts: supportedReasoningEfforts(gpt), ...(version >= 6 ? { fallback: "medium" as const } : {}) };
}

/** Whether a model on Bedrock takes a temperature. OpenAI's reasoning models take none at any depth. */
export function takesBedrockSampling(model: string): boolean {
  return bedrockReasoning(model)?.field !== "reasoning";
}

/** Whether a model on Bedrock, at the depth it will run at, refuses a temperature, Top P and an output
 *  limit. Nova 2 does at its deepest. */
export function bedrockReasoningIsUnbounded(model: string, effort: OpenAIReasoningEffort | undefined): boolean {
  return bedrockReasoning(model)?.field === "reasoningConfig" && resolveBedrockReasoningEffort(model, effort) === "high";
}

/** The depth to ask a model on Bedrock for: the nearest one it takes, or none to leave it be. */
export function resolveBedrockReasoningEffort(model: string, effort: OpenAIReasoningEffort | undefined): OpenAIReasoningEffort | undefined {
  return nearestEffort(bedrockReasoning(model)?.efforts ?? [], effort);
}

/** Gemini's `thinking_level`. A subset of the OpenAI ladder, so one stored setting serves both. */
export type GeminiThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh";

/**
 * The thinking levels each Gemini model accepts, from Google's thinking guide. Models it does not
 * list get the three every listed model from 3.1 on shares, and a family with no documented levels
 * (2.5 Pro, 2.5 Flash, Gemma) gets none: the request then leaves the model to its own setting.
 */
export function supportedGeminiThinkingLevels(model: string): GeminiThinkingLevel[] {
  const id = geminiId(model);
  if (!id.startsWith("gemini-")) return [];
  if (/^gemini-2/.test(id)) return id.startsWith("gemini-2.5-flash-lite") ? ["low", "medium", "high"] : [];
  if (/^gemini-helium/.test(id)) return ["minimal", "low", "medium", "high", "xhigh"];
  if (/^gemini-4-(?:neon|hydrogen)/.test(id)) return ["low", "medium", "high", "xhigh"];
  if (/^gemini-3-pro/.test(id)) return ["low", "high"];
  if (/^gemini-3(?:-flash|\.1-flash-lite|\.5-flash-lite|\.6-flash)/.test(id)) return ["minimal", "low", "medium", "high"];
  return ["low", "medium", "high"];
}

/** The level a Gemini model runs at when a request names none. Undefined where Google does not say. */
export function defaultGeminiThinkingLevel(model: string): GeminiThinkingLevel | undefined {
  const id = geminiId(model);
  if (/^gemini-(?:helium|4-(?:neon|hydrogen)|3\.1-pro|3-pro|3-flash)/.test(id)) return "high";
  if (/^gemini-(?:4-carbon|3\.8-flash|3\.6-flash)/.test(id)) return "medium";
  if (/^gemini-3\.[15]-flash-lite/.test(id)) return "minimal";
  return undefined;
}

/** The level to send for a chosen effort: the nearest one the model accepts, or none to leave it be. */
export function resolveGeminiThinkingLevel(model: string, effort: OpenAIReasoningEffort | undefined): GeminiThinkingLevel | undefined {
  return nearestEffort(supportedGeminiThinkingLevels(model), effort);
}

/**
 * The shallowest rung the model accepts — its cheapest, fastest reasoning setting, and as
 * close to "off" as the OpenAI wire gets. "none" on gpt-5.1+, "minimal" on gpt-5.0, "low"
 * on the o-series, which has no shallower rung to offer. Used by background compaction,
 * which wants a transcript summarised rather than thought about.
 */
export function shallowestReasoningEffort(model: string): OpenAIReasoningEffort {
  return supportedReasoningEfforts(model)[0] ?? "low";
}

/** The depths in a provider's catalog row that this build knows, shallowest first. */
export function catalogReasoningEfforts(listed: readonly string[] | undefined): OpenAIReasoningEffort[] {
  return REASONING_EFFORT_LADDER.filter((rung) => listed?.includes(rung));
}

/**
 * The effort to send in OpenRouter's `reasoning` parameter, or undefined to send none.
 *
 * With the model's catalog row this is the nearest depth the row lists, "none" included when the
 * model can be told not to reason. Without one, only the three depths every reasoning model shares
 * are safe to ask for, and "none" sends nothing: the parameter turns reasoning on by being there.
 */
export function toOpenRouterReasoningEffort(effort: OpenAIReasoningEffort, listed?: readonly string[]): OpenAIReasoningEffort | undefined {
  const known = catalogReasoningEfforts(listed);
  if (known.length) return nearestEffort(known, effort);
  if (effort === "none") return undefined;
  return nearestEffort(["low", "medium", "high"], effort);
}
