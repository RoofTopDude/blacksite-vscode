/**
 * Per-provider settings the webview can change: one entry per message, each turning the message
 * into the fields it changes. ChatProvider does the rest the same way for all of them: write the
 * document, and tell the session slot, so a change made mid-run waits for the run to finish.
 *
 * An entry returns undefined for a message it cannot use, which leaves the settings untouched.
 */

import {
  CLAUDE_EFFORT_LADDER,
  normalizeSamplingValue,
  samplingParameter,
  type ClaudeEffort,
  type OpenAIReasoningEffort,
  type OpenAIServiceTier,
  type SamplingKey,
} from "@blacksite-agent/llm";
import type { ProviderSettings } from "./settings-schema.js";

type Message = Record<string, unknown>;

export interface SettingUpdateContext {
  /** The provider's settings as they are now. */
  current: ProviderSettings;
  /** Signed in with ChatGPT, whose reasoning depth is stored apart from the API key's. */
  subscription: boolean;
}

/** A value refused with a reason the user should see, rather than one silently ignored. */
export class RejectedSetting {
  constructor(readonly message: string) {}
}

export type SettingUpdate = (msg: Message, context: SettingUpdateContext) => Partial<ProviderSettings> | RejectedSetting | undefined;

const REASONING_EFFORTS: ReadonlySet<unknown> = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const SERVICE_TIERS: ReadonlySet<unknown> = new Set(["auto", "default", "flex", "priority", "fast", "ultrafast"]);

/** A token count, where zero or nothing turns the feature off. */
function tokenCount(value: unknown): number | undefined {
  const tokens = Number(value);
  return Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : undefined;
}

export const PROVIDER_SETTING_UPDATES: Readonly<Record<string, SettingUpdate>> = {
  set_temperature: (msg) => {
    const temperature = Number(msg.temperature);
    return Number.isNaN(temperature) ? undefined : { temperature };
  },

  set_max_tokens: (msg) => {
    const maxTokens = Number(msg.maxTokens);
    return Number.isNaN(maxTokens) || maxTokens < 1 ? undefined : { maxTokens };
  },

  set_max_tokens_unlimited: (msg) => ({ maxTokensUnlimited: Boolean(msg.unlimited) }),

  set_sampling: (msg, { current }) => {
    const key = msg.key as SamplingKey | undefined;
    if (!key || !samplingParameter(key)) return undefined;
    // null clears the control back to the model's own default, which is not the same as
    // pinning it to a neutral value — see SamplingSettings.
    const value = msg.value == null ? undefined : normalizeSamplingValue(key, msg.value);
    const sampling = { ...current.sampling, [key]: value };
    if (value === undefined) delete sampling[key];
    return { sampling };
  },

  // Both dialects are persisted: `budgetTokens` steers pre-4.6 Claude, `effort` steers 4.6+.
  // Keeping both means switching models back and forth doesn't discard the other's setting,
  // and planThinking sends only the one the selected model actually accepts.
  set_thinking: (msg) => ({
    thinking: {
      enabled: Boolean(msg.enabled),
      budgetTokens: Number(msg.budgetTokens) || 10_000,
      effort: CLAUDE_EFFORT_LADDER.includes(msg.effort as ClaudeEffort) ? (msg.effort as ClaudeEffort) : undefined,
    },
  }),

  set_reasoning_effort: (msg, { subscription }) => {
    if (!REASONING_EFFORTS.has(msg.effort)) return undefined;
    const effort = msg.effort as OpenAIReasoningEffort;
    return subscription ? { subscriptionReasoningEffort: effort } : { reasoningEffort: effort };
  },

  set_reasoning_mode: (msg) => ({ reasoningMode: msg.mode === "pro" ? "pro" : "standard" }),

  set_service_tier: (msg) => (SERVICE_TIERS.has(msg.tier) ? { serviceTier: msg.tier as OpenAIServiceTier } : undefined),

  // Blank clears the override; anything else must parse as an http(s) URL. A typo'd endpoint
  // silently breaking every turn is worse than refusing the edit here.
  set_base_url: (msg) => {
    const raw = typeof msg.baseUrl === "string" ? msg.baseUrl.trim() : "";
    if (!raw) return { baseUrl: undefined };
    try {
      const { protocol } = new URL(raw);
      if (protocol === "https:" || protocol === "http:") return { baseUrl: raw };
    } catch { /* refused below */ }
    return new RejectedSetting(`"${raw}" is not a valid http(s) URL — endpoint override was not saved.`);
  },

  // Stored as a literal, never `undefined` for "5m": the provider defaults say "1h", so an absent
  // value would read as the opposite of what was chosen.
  set_cache_ttl: (msg) => ({ cacheTtl: msg.ttl === "1h" ? "1h" : "5m" }),

  set_fast_mode: (msg) => ({ fastMode: !!msg.enabled }),
  set_task_budget: (msg) => ({ taskBudgetTokens: tokenCount(msg.tokens) }),
  set_context_editing: (msg) => ({ contextEditingEnabled: !!msg.enabled }),
  set_refusal_fallback: (msg) => ({ refusalFallbackEnabled: !!msg.enabled }),
  set_compaction: (msg) => ({ compactionTriggerTokens: tokenCount(msg.tokens) }),
  set_responses_api: (msg) => ({ useResponsesApi: !!msg.enabled }),
};
