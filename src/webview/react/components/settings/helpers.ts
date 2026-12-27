import type { ExtendedSettings, ModelInfo, ProviderName, ProviderSettings, ReasoningEffort, ServiceTier, ThinkingConfig } from "@/lib/protocol";
import type { Store } from "@/lib/store";
import {
  acceptsSamplingParams,
  bedrockReasoning,
  bedrockReasoningIsUnbounded,
  canDisableThinking,
  catalogReasoningEfforts,
  DEFAULT_CLAUDE_EFFORT,
  defaultBedrockModel,
  defaultGeminiThinkingLevel,
  planThinking,
  resolveBedrockReasoningEffort,
  resolveEffort,
  resolveGeminiThinkingLevel,
  resolveThinkingMode,
  serviceTierMultiplier,
  serviceTiersFor,
  supportedEfforts,
  supportedGeminiThinkingLevels,
  supportedReasoningEfforts as modelReasoningEfforts,
  supportedSamplingParameters,
  supportsProReasoning,
  takesBedrockSampling,
  toOpenRouterReasoningEffort,
  type ClaudeEffort,
  type SamplingParameterSpec,
} from "@blacksite-agent/llm";

export const PROVIDER_DEFAULTS: Record<ProviderName, ProviderSettings> = {
  anthropic: { model: "claude-sonnet-4-6", temperature: 1.0, maxTokens: 8192, thinking: { enabled: false, budgetTokens: 10000 } },
  openrouter: { model: "anthropic/claude-sonnet-4-6", temperature: 1.0, maxTokens: 8192 },
  openai: { model: "gpt-4o", temperature: 1.0, maxTokens: 8192, reasoningEffort: "medium" },
  bedrock: { model: defaultBedrockModel("converse"), temperature: 1.0, maxTokens: 8192, thinking: { enabled: false, budgetTokens: 10000 } },
  gemini: { model: "gemini-helium", temperature: 1.0, maxTokens: 8192 },
};

export const PROVIDER_TABS: Array<{ id: ProviderName; label: string }> = [
  { id: "anthropic", label: "Anthropic" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "openai", label: "OpenAI" },
  { id: "gemini", label: "Gemini" },
  { id: "bedrock", label: "Bedrock" },
];

export const KEY_PROVIDERS: Array<{ id: string; label: string }> = [
  { id: "anthropic", label: "Anthropic" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "openai", label: "OpenAI" },
  { id: "gemini", label: "Google Gemini" },
  { id: "bedrock", label: "AWS Bedrock" },
  { id: "voyage", label: "Voyage AI (embeddings)" },
  { id: "github", label: "GitHub PAT" },
  { id: "gitlab", label: "GitLab PAT" },
  { id: "jira", label: "Jira (email:token)" },
  { id: "confluence", label: "Confluence (email:token)" },
  { id: "salesforce", label: "Salesforce" },
];

/** The plan a provider is used through, or null when it uses a key. */
export function planFor(settings: ExtendedSettings, provider: ProviderName): "chatgpt" | "google" | null {
  const mode = settings.providerSettings?.[provider]?.authMode;
  if (provider === "openai" && mode === "chatgpt") return "chatgpt";
  return provider === "gemini" && mode === "google" ? "google" : null;
}

/** Google allows its account sign-in for the chat alone. Shown wherever another use is picked. */
export const GOOGLE_CHAT_ONLY = "Gemini is set to your Google account, which works in the chat only. Switch it to an API key in the Model tab to use it here.";

/** Whether a provider has what it needs to answer: its key, or a signed-in account. */
export function providerConnected(store: Pick<Store, "settings" | "keyStatus" | "chatgpt" | "antigravity">, provider: ProviderName): boolean {
  switch (planFor(store.settings, provider)) {
    case "chatgpt": return store.chatgpt.status === "connected";
    case "google": return store.antigravity.status === "connected";
    default: return !!store.keyStatus[provider];
  }
}

/** The thinking level a Gemini model runs at: the one chosen, or the model's own. */
export function geminiThinkingLevel(settings: ProviderSettings): string {
  return resolveGeminiThinkingLevel(settings.model, settings.reasoningEffort) ?? defaultGeminiThinkingLevel(settings.model) ?? "";
}

/** The reasoning depths of a Bedrock model that is not Claude, and the one it runs at: the depth
 *  chosen, or its own. Empty where its own is not known, and null where there is none to set. */
export function bedrockEffortChoice(settings: ExtendedSettings): { value: ReasoningEffort | ""; efforts: ReasoningEffort[]; unbounded: boolean } | null {
  if (settings.provider !== "bedrock" || settings.bedrockApi === "mantle") return null;
  const { model, reasoningEffort } = currentProviderSettings(settings);
  const reasoning = bedrockReasoning(model);
  return reasoning ? { value: resolveBedrockReasoningEffort(model, reasoningEffort) ?? reasoning.fallback ?? "", efforts: reasoning.efforts, unbounded: bedrockReasoningIsUnbounded(model, reasoningEffort) } : null;
}

/** Whether the route takes a temperature for this model. */
export function takesTemperature(settings: ExtendedSettings): boolean {
  if (planFor(settings, settings.provider)) return false;
  const { model } = currentProviderSettings(settings);
  switch (settings.provider) {
    // Google advises against changing how current Gemini models sample, so nothing is sent.
    case "gemini": return false;
    case "openai": return !isReasoningModel(model);
    case "bedrock": return takesBedrockSampling(model);
    default: return true;
  }
}

/** The sampling controls besides temperature that the route sends for this model. */
export function samplingControls(settings: ExtendedSettings, info: ModelInfo | null): SamplingParameterSpec[] {
  const { model } = currentProviderSettings(settings);
  if (!takesTemperature(settings) || !acceptsSamplingParams(model)) return [];
  const accepted = supportedSamplingParameters(info?.supportedParameters);
  switch (settings.provider) {
    case "anthropic": return [];
    // Converse has a field for Top P alone, and Claude refuses it next to a temperature.
    case "bedrock": return resolveThinkingMode(model) === "none" && !/claude/i.test(model) ? accepted.filter((spec) => spec.key === "topP") : [];
    default: return accepted;
  }
}

export function providerSettingsWithDefaults(settings: ExtendedSettings, provider: ProviderName): ProviderSettings {
  const base = provider === "bedrock"
    ? { ...PROVIDER_DEFAULTS.bedrock, model: defaultBedrockModel(settings.bedrockApi, { latest: settings.bedrockLatestDefaultModel !== false }) }
    : PROVIDER_DEFAULTS[provider];
  const merged = { ...base, ...(settings.providerSettings?.[provider] || {}) };
  if (!merged.model?.trim()) merged.model = planFor(settings, provider) ? "" : base.model;
  return merged;
}

export function currentProviderSettings(settings: ExtendedSettings): ProviderSettings {
  const provider = settings.provider || "anthropic";
  return providerSettingsWithDefaults(settings, provider);
}

export function isReasoningModel(modelId: string | undefined): boolean {
  if (!modelId) return false;
  const id = modelId.toLowerCase();
  if (/^o[134]/.test(id) || /^openai\/o/.test(id)) return true;
  // gpt-5 and everything after it is reasoning-native — match gpt-N, N ≥ 5.
  const m = /^gpt-(\d+)/.exec(id);
  return m !== null && Number(m[1]) >= 5;
}

/** The reasoning depths the selected OpenAI model accepts. */
export function supportedReasoningEfforts(modelId: string | undefined, info?: ModelInfo | null): ReasoningEffort[] {
  // Under ChatGPT sign-in the catalog is the authority: Codex models start at "low" and never
  // offer "none", which the name-based table would otherwise list.
  const listed = (info?.reasoningEfforts ?? []).filter((effort): effort is ReasoningEffort => effort in EFFORT_LABELS);
  return listed.length ? listed : modelReasoningEfforts(modelId ?? "");
}

export const EFFORT_LABELS: Record<ReasoningEffort, { full: string; chip: string }> = {
  none:    { full: "None",    chip: "Off" },
  minimal: { full: "Minimal", chip: "Min" },
  low:     { full: "Low",     chip: "Lo" },
  medium:  { full: "Medium",  chip: "Med" },
  high:    { full: "High",    chip: "Hi" },
  xhigh:   { full: "X-High",  chip: "XHi" },
  max:     { full: "Max",     chip: "Max" },
};

/** Default rung when the persisted effort isn't supported by the selected model. With a catalog
 *  entry, the model's own default stands in for a depth nobody has chosen. */
export function effectiveReasoningEffort(modelId: string | undefined, effort: ReasoningEffort | undefined, info?: ModelInfo | null): ReasoningEffort {
  const supported = supportedReasoningEfforts(modelId, info);
  if (effort && supported.includes(effort)) return effort;
  const fallback = info?.defaultReasoningEffort as ReasoningEffort | undefined;
  return fallback && supported.includes(fallback) ? fallback : "medium";
}

/** The depth to show under ChatGPT sign-in. Only a depth the user chose is stored as theirs; the
 *  merged settings always carry the API-key default, which must not stand in for it here. */
export function subscriptionReasoningEffort(settings: ExtendedSettings, info: ModelInfo | null): ReasoningEffort {
  const chosen = settings.providerSettings?.openai?.subscriptionReasoningEffort;
  return effectiveReasoningEffort(info?.id, chosen, info);
}

/** The depths to offer for a model behind OpenRouter: what its catalog row lists, or the three every
 *  reasoning model shares plus "none", which then sends nothing. */
export function openRouterEfforts(info: ModelInfo | null): ReasoningEffort[] {
  const listed = catalogReasoningEfforts(info?.reasoningEfforts);
  return listed.length ? listed : ["none", "low", "medium", "high"];
}

/** The depth a model behind OpenRouter runs at: the nearest one it has to the depth chosen, or its
 *  own when none was. Empty when its own is not known. */
export function effectiveOpenRouterEffort(effort: ReasoningEffort | undefined, info: ModelInfo | null): ReasoningEffort | "" {
  if (effort) return toOpenRouterReasoningEffort(effort, info?.reasoningEfforts) ?? "none";
  if (!info?.reasoningEfforts?.length) return "none";
  return openRouterEfforts(info).find((offered) => offered === info.defaultReasoningEffort) ?? "";
}

/** The processing tiers to offer for the current model and the one in effect, or null when the route
 *  has none. "auto" sends nothing. */
export function serviceTierChoice(settings: ExtendedSettings): { value: ServiceTier; options: Array<{ id: ServiceTier; label: string; hint: string }> } | null {
  const { provider } = settings;
  const ps = currentProviderSettings(settings);
  const offered = planFor(settings, provider) ? [] : serviceTiersFor({ provider, bedrockApi: settings.bedrockApi }, ps.model);
  if (!offered.length) return null;
  const times = (tier: ServiceTier) => `${serviceTierMultiplier(tier, ps.model.replace(/^~?openai\//i, ""), provider)}x the standard price`;
  const describe: Record<ServiceTier, { label: string; hint: string }> = {
    auto: offered.includes("default")
      ? { label: "Auto", hint: provider === "openrouter" ? "OpenRouter picks among the endpoints that serve this model." : "Uses your OpenAI project's own tier, which is Standard unless you changed it." }
      : { label: "Standard", hint: "Standard price and speed." },
    default: { label: "Standard", hint: "Standard price and speed." },
    flex: { label: "Flex", hint: provider === "openrouter"
      ? "Lower price for slower replies, from the providers that offer it."
      : `Half the standard price, for slower replies.${provider === "bedrock" ? "" : " A reply runs at Standard when there is no spare capacity."}` },
    priority: { label: "Priority", hint: provider === "openrouter" ? "Faster replies at a higher price, from the providers that offer it." : `Faster replies at ${times("priority")}.` },
    fast: { label: "Fast", hint: `Faster replies at ${times("fast")}.` },
    ultrafast: { label: "Ultrafast", hint: `The fastest replies, at ${times("ultrafast")}.` },
  };
  // "Fast" and "Priority" are one tier under two names; show the one this route uses.
  const chosen = ps.serviceTier === "fast" && offered.includes("priority") ? "priority"
    : ps.serviceTier === "priority" && offered.includes("fast") ? "fast"
    : ps.serviceTier;
  const ids: ServiceTier[] = ["auto", ...offered];
  return { value: ids.find((id) => id === chosen) ?? "auto", options: ids.map((id) => ({ id, ...describe[id] })) };
}

/** Whether OpenAI's Pro mode is offered for the current model, directly or through OpenRouter. */
export function offersProMode(settings: ExtendedSettings): boolean {
  const { model } = currentProviderSettings(settings);
  if (planFor(settings, settings.provider)) return false;
  return settings.provider === "openai" ? supportsProReasoning(model)
    : settings.provider === "openrouter" && /^~?openai\//i.test(model) && supportsProReasoning(model.replace(/^~?openai\//i, ""));
}

/**
 * True when the selected OpenRouter model takes the unified `reasoning` parameter but not the
 * Claude thinking dialect — i.e. the model the new per-request effort control applies to.
 * Claude-routed models keep the thinking toggle instead (their reasoning rides the thinking plan).
 */
export function isOpenRouterReasoningModel(modelId: string | undefined, info: ModelInfo | null): boolean {
  if (!modelId) return false;
  if (resolveThinkingMode(modelId) !== "none") return false;
  const bare = modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
  return isReasoningModel(bare) || !!info?.supportsThinking;
}

/** The chat's one control for how much a model thinks. */
export interface EffortChoice {
  /** "budget" counts thinking tokens, for the Claude models that take no effort. */
  kind: "effort" | "budget";
  /** The option the next request runs at, or "" where that is the model's own and not known. */
  value: string;
  options: Array<{ value: string; label: string; hint?: string }>;
}

const THINKING_BUDGETS = [1000, 5000, 10000, 16000, 32000, 64000];

/** How a Claude model on this route is told how much to think, or null for any other model.
 *  OpenRouter has no way to send an effort without thinking, and takes only a budget where a model
 *  accepts one. */
function claudeEffortDialect(settings: ExtendedSettings): "effort" | "effort-with-thinking" | "budget" | null {
  const { model } = currentProviderSettings(settings);
  const mode = resolveThinkingMode(model);
  if (mode === "none" || planFor(settings, settings.provider) || !["anthropic", "bedrock", "openrouter"].includes(settings.provider)) return null;
  if (settings.provider === "openrouter") return mode === "budget" ? "budget" : "effort-with-thinking";
  return supportedEfforts(model).length ? "effort" : "budget";
}

function claudeThinking(settings: ExtendedSettings): ThinkingConfig {
  return currentProviderSettings(settings).thinking ?? { enabled: false, budgetTokens: 10000 };
}

/** The effort a request will carry. With thinking off some models refuse the deepest ones, and are
 *  sent the deepest they take. */
function claudeEffortSent(settings: ExtendedSettings, enabled: boolean, effort: ClaudeEffort | undefined): ClaudeEffort | undefined {
  const { model } = currentProviderSettings(settings);
  return planThinking({ model, provider: settings.provider, configuredMaxTokens: 8192, ceiling: null, thinkingEnabled: enabled, budgetTokens: 1024, effort, temperature: undefined }).effort;
}

/** What the current model lets someone choose, and the choice in effect. Null where there is nothing
 *  to choose: a model that does not reason, or Antigravity, whose models each have their own depth. */
export function effortChoice(settings: ExtendedSettings, info: ModelInfo | null): EffortChoice | null {
  const ps = currentProviderSettings(settings);
  const list = (efforts: readonly string[], value: string, fallback?: string): EffortChoice | null => efforts.length ? {
    kind: "effort",
    value,
    options: efforts.map((id) => ({ value: id, label: id === "none" ? "Off" : EFFORT_LABELS[id as ReasoningEffort].full, ...(id === fallback ? { hint: "default" } : {}) })),
  } : null;

  const claude = claudeEffortDialect(settings);
  if (claude) {
    const thinking = claudeThinking(settings);
    if (claude === "budget") {
      const now = thinking.enabled ? thinking.budgetTokens || 10000 : 0;
      const budgets = [...new Set([0, ...THINKING_BUDGETS, now])].sort((a, b) => a - b);
      return { kind: "budget", value: String(now), options: budgets.map((n) => ({ value: String(n), label: n ? fmtK(n) : "Off", ...(n ? { hint: "tokens" } : {}) })) };
    }
    const efforts = supportedEfforts(ps.model);
    if (claude === "effort") return list(efforts, claudeEffortSent(settings, thinking.enabled, thinking.effort) ?? "", DEFAULT_CLAUDE_EFFORT);
    const canStop = canDisableThinking(ps.model);
    const idle = canStop ? "none" : DEFAULT_CLAUDE_EFFORT;
    return list(canStop ? ["none", ...efforts] : efforts, thinking.enabled ? resolveEffort(ps.model, thinking.effort) ?? "" : idle, idle);
  }

  switch (planFor(settings, settings.provider)) {
    case "google": return null;
    case "chatgpt": return isReasoningModel(ps.model) || info?.reasoningEfforts?.length
      ? list(supportedReasoningEfforts(ps.model, info), subscriptionReasoningEffort(settings, info), info?.defaultReasoningEffort)
      : null;
  }
  switch (settings.provider) {
    case "openai": return isReasoningModel(ps.model) ? list(supportedReasoningEfforts(ps.model), effectiveReasoningEffort(ps.model, ps.reasoningEffort), "medium") : null;
    case "gemini": return list(supportedGeminiThinkingLevels(ps.model), geminiThinkingLevel(ps), defaultGeminiThinkingLevel(ps.model));
    case "openrouter": return isOpenRouterReasoningModel(ps.model, info) ? list(openRouterEfforts(info), effectiveOpenRouterEffort(ps.reasoningEffort, info), info?.defaultReasoningEffort) : null;
    case "bedrock": {
      const choice = bedrockEffortChoice(settings);
      return choice && list(choice.efforts, choice.value, bedrockReasoning(ps.model)?.fallback);
    }
    default: return null;
  }
}

/** The setting that makes a choice from {@link effortChoice} so: Claude's thinking, or the effort
 *  every other model reads. */
export function effortSetting(settings: ExtendedSettings, value: string): { thinking: ThinkingConfig } | { effort: ReasoningEffort } {
  const claude = claudeEffortDialect(settings);
  if (!claude) return { effort: value as ReasoningEffort };
  const thinking = claudeThinking(settings);
  if (claude === "budget") return { thinking: { ...thinking, enabled: value !== "0", budgetTokens: Number(value) || thinking.budgetTokens } };
  if (value === "none") return { thinking: { ...thinking, enabled: false } };
  const effort = value as ClaudeEffort;
  // Thinking stays as it was, unless this effort is one the model has only while it thinks.
  const enabled = thinking.enabled || claude === "effort-with-thinking" || claudeEffortSent(settings, false, effort) !== effort;
  return { thinking: { ...thinking, enabled, effort } };
}

export function fmtCtx(n: number | undefined): string {
  if (!n) return "";
  if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(0)}K`;
  return String(n);
}

export function fmtPrice(inp: number | undefined, out: number | undefined): string {
  if (inp == null || out == null) return "";
  const fmt = (v: number) => (v >= 1 ? `$${v}` : `$${v.toFixed(2).replace(/\.?0+$/, "")}`);
  return `${fmt(inp)}/${fmt(out)}`;
}

export function fmtK(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(0)}K`;
  return String(n);
}

export function selectedModelInfo(settings: ExtendedSettings, models: ModelInfo[]): ModelInfo | null {
  const ps = currentProviderSettings(settings);
  return models.find((m) => m.id === ps.model) || null;
}

/** Compact display label for a model id/info — drops the provider prefix and version tail. */
export function modelShortLabel(model: ModelInfo | string | undefined): string {
  if (!model) return "";
  const id = typeof model === "string" ? model : (model.name || model.id);
  if (!id) return "";
  const slash = id.lastIndexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}

/**
 * Resolve a free-text query (e.g. from `/model sonnet`) to a concrete model.
 * Ranks exact id > exact name > id-prefix > substring on id or name. Returns null
 * when nothing plausibly matches so callers can decide whether to fall back to the
 * raw string as a literal model id.
 */
export function findModelByQuery(models: ModelInfo[], query: string): ModelInfo | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  let best: ModelInfo | null = null;
  let bestScore = 0;
  for (const m of models) {
    const id = m.id.toLowerCase();
    const name = (m.name ?? "").toLowerCase();
    let score = 0;
    if (id === q || name === q) score = 5;
    else if (id.startsWith(q) || name.startsWith(q)) score = 4;
    else if (id.endsWith(`/${q}`)) score = 3;
    else if (id.includes(q) || name.includes(q)) score = 2;
    if (score > bestScore || (score === bestScore && score > 0 && m.id.length < (best?.id.length ?? Infinity))) {
      best = m;
      bestScore = score;
    }
  }
  return bestScore > 0 ? best : null;
}
