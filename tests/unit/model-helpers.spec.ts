import { describe, expect, it } from "vitest";
import { bedrockEffortChoice, effortChoice, effortSetting, findModelByQuery, geminiThinkingLevel, modelShortLabel, offersProMode, planFor, providerConnected, providerSettingsWithDefaults, samplingControls, serviceTierChoice, takesTemperature } from "../../src/webview/react/components/settings/helpers.js";
import type { ExtendedSettings } from "../../src/webview/react/lib/protocol.js";
import type { ModelInfo } from "@blacksite-agent/llm";

const MODELS: ModelInfo[] = [
  { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextLength: 200000 },
  { id: "anthropic/claude-opus-4-8", name: "Claude Opus 4.8", contextLength: 200000 },
  { id: "openai/gpt-5", name: "GPT-5", contextLength: 400000 },
  { id: "openai/gpt-4o", name: "GPT-4o", contextLength: 128000 },
];

describe("how a provider is used", () => {
  const settings = (gemini: Record<string, unknown>): ExtendedSettings => ({ provider: "gemini", providerSettings: { gemini } }) as unknown as ExtendedSettings;
  const store = (value: ExtendedSettings, antigravity: string) => ({ settings: value, keyStatus: { gemini: true }, chatgpt: { status: "disconnected" }, antigravity: { status: antigravity } }) as unknown as Parameters<typeof providerConnected>[0];

  it("asks the account, not a leftover key, once Gemini is on a Google account", () => {
    const google = settings({ authMode: "google", model: "" });
    expect(planFor(google, "gemini")).toBe("google");
    expect(planFor(google, "openai")).toBeNull();
    expect(providerConnected(store(google, "disconnected"), "gemini")).toBe(false);
    expect(providerConnected(store(google, "connected"), "gemini")).toBe(true);
    expect(providerConnected(store(settings({ model: "gemini-helium" }), "disconnected"), "gemini")).toBe(true);
  });

  it("leaves an account's model open until its list is known, and a key's never empty", () => {
    expect(providerSettingsWithDefaults(settings({ authMode: "google", model: "" }), "gemini").model).toBe("");
    expect(providerSettingsWithDefaults(settings({ model: "" }), "gemini").model).toBe("gemini-helium");
  });

  it("shows a thinking level the model has", () => {
    const shown = geminiThinkingLevel({ model: "gemini-helium", temperature: 1, maxTokens: 1, reasoningEffort: "none" });
    expect(["minimal", "low", "medium", "high"]).toContain(shown);
  });
});

describe("what the generation settings offer", () => {
  const settings = (provider: string, own: Record<string, unknown>, rest: Record<string, unknown> = {}): ExtendedSettings =>
    ({ provider, providerSettings: { [provider]: own }, ...rest }) as unknown as ExtendedSettings;
  const tiers = (provider: string, own: Record<string, unknown>, rest?: Record<string, unknown>) => {
    const choice = serviceTierChoice(settings(provider, own, rest));
    return choice && [choice.value, choice.options.map((option) => option.label)];
  };

  it("lists the tiers of the route in use, and names the one chosen as that route does", () => {
    expect(tiers("openai", { model: "gpt-5.6", serviceTier: "priority" })).toEqual(["fast", ["Auto", "Standard", "Flex", "Fast"]]);
    expect(tiers("gemini", { model: "gemini-helium", serviceTier: "fast" })).toEqual(["priority", ["Standard", "Flex", "Priority"]]);
    expect(tiers("bedrock", { model: "m" })).toEqual(["auto", ["Standard", "Flex", "Priority"]]);
    expect(tiers("bedrock", { model: "m" }, { bedrockApi: "mantle" })).toBeNull();
    expect(tiers("anthropic", { model: "claude-opus-5-6" })).toBeNull();
    // A plan has its own speeds, or none.
    expect(tiers("gemini", { model: "", authMode: "google" })).toBeNull();
  });

  it("offers a Bedrock model the depths its maker gives it, at the one it runs at", () => {
    const depth = (model: string, own: Record<string, unknown> = {}, rest?: Record<string, unknown>) => bedrockEffortChoice(settings("bedrock", { model, ...own }, rest));
    expect(depth("us.amazon.nova-2-lite-v1:0")).toEqual({ value: "none", efforts: ["none", "low", "medium", "high"], unbounded: false });
    expect(depth("us.amazon.nova-2-lite-v1:0", { reasoningEffort: "max" })).toMatchObject({ value: "high", unbounded: true });
    expect(depth("global.zai.glm-5.4")?.value).toBe("max");
    expect(depth("global.openai.gpt-6-luna")).toEqual({ value: "medium", efforts: ["none", "low", "medium", "high", "xhigh", "max"], unbounded: false });
    // Amazon does not say what GPT-OSS runs at, so nothing is shown as chosen.
    expect(depth("openai.gpt-oss-120b-1:0")).toEqual({ value: "", efforts: ["low", "medium", "high"], unbounded: false });
    expect(depth("us.anthropic.claude-sonnet-4-6")).toBeNull();
    expect(depth("us.amazon.nova-2-lite-v1:0", {}, { bedrockApi: "mantle" })).toBeNull();
    expect(bedrockEffortChoice(settings("openrouter", { model: "amazon.nova-2-lite" }))).toBeNull();
  });

  it("gives the chat one effort control, at what the next request will carry", () => {
    const shown = (provider: string, own: Record<string, unknown>, info: Record<string, unknown> | null = null, rest?: Record<string, unknown>) => {
      const choice = effortChoice(settings(provider, own, rest), info as never);
      return choice && [choice.value, choice.options.map((option) => option.label).join(" "), choice.options.find((option) => option.hint === "default")?.value];
    };
    const thinking = (enabled: boolean, effort?: string) => ({ thinking: { enabled, budgetTokens: 12000, effort } });
    // Claude's effort applies whether or not it thinks, except that some models have less without.
    expect(shown("anthropic", { model: "claude-opus-4-8" })).toEqual(["high", "Low Medium High X-High Max", "high"]);
    expect(shown("anthropic", { model: "claude-opus-5", ...thinking(true, "max") })?.[0]).toBe("max");
    expect(shown("anthropic", { model: "claude-opus-5", ...thinking(false, "max") })?.[0]).toBe("high");
    expect(shown("bedrock", { model: "us.anthropic.claude-sonnet-4-6", ...thinking(false, "low") }, null, { bedrockApi: "mantle" })?.[0]).toBe("low");
    // Older ones take a number of tokens instead, and a number set elsewhere is still listed.
    expect(shown("anthropic", { model: "claude-haiku-4-5", ...thinking(true) })).toEqual(["12000", "Off 1K 5K 10K 12K 16K 32K 64K", undefined]);
    expect(shown("anthropic", { model: "claude-haiku-4-5" })?.[0]).toBe("0");
    // OpenRouter cannot send Claude an effort without thinking.
    expect(shown("openrouter", { model: "anthropic/claude-opus-4.8", ...thinking(false, "max") })).toEqual(["none", "Off Low Medium High X-High Max", "none"]);
    expect(shown("openrouter", { model: "anthropic/claude-opus-5.6" })).toEqual(["high", "Low Medium High X-High Max", "high"]);
    expect(shown("openrouter", { model: "z-ai/glm-5", reasoningEffort: "low" }, { supportsThinking: true, reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" })).toEqual(["low", "Low High", "high"]);

    expect(shown("openai", { model: "gpt-5.6", reasoningEffort: "xhigh" })).toEqual(["xhigh", "Off Low Medium High X-High Max", "medium"]);
    expect(shown("openai", { model: "gpt-6-codex", authMode: "chatgpt", reasoningEffort: "max" }, { id: "gpt-6-codex", reasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "low" })).toEqual(["low", "Low Medium High", "low"]);
    expect(shown("gemini", { model: "gemini-helium" })).toEqual(["high", "Minimal Low Medium High X-High", "high"]);
    expect(shown("gemini", { model: "gemini-3.5-flash" })).toEqual(["", "Low Medium High", undefined]);
    expect(shown("bedrock", { model: "us.amazon.nova-2-lite-v1:0" })).toEqual(["none", "Off Low Medium High", "none"]);

    for (const [provider, own] of [["openai", { model: "gpt-4o" }], ["openrouter", { model: "meta/llama-4" }], ["bedrock", { model: "us.amazon.nova-pro-v1:0" }], ["gemini", { model: "gemini-pro", authMode: "google" }]] as const) {
      expect(shown(provider, own)).toBeNull();
    }
  });

  it("carries out an effort chosen in the chat, turning thinking on only where the model needs it", () => {
    const chosen = (provider: string, own: Record<string, unknown>, value: string) => effortSetting(settings(provider, own), value);
    const off = { thinking: { enabled: false, budgetTokens: 12000, effort: "low" } };
    expect(chosen("anthropic", { model: "claude-opus-5", ...off }, "medium")).toEqual({ thinking: { enabled: false, budgetTokens: 12000, effort: "medium" } });
    expect(chosen("anthropic", { model: "claude-opus-5", ...off }, "max")).toEqual({ thinking: { enabled: true, budgetTokens: 12000, effort: "max" } });
    expect(chosen("anthropic", { model: "claude-haiku-4-5", ...off }, "5000")).toEqual({ thinking: { enabled: true, budgetTokens: 5000, effort: "low" } });
    expect(chosen("anthropic", { model: "claude-haiku-4-5", ...off }, "0")).toEqual({ thinking: { enabled: false, budgetTokens: 12000, effort: "low" } });
    expect(chosen("openrouter", { model: "anthropic/claude-opus-4.8", ...off }, "low")).toEqual({ thinking: { enabled: true, budgetTokens: 12000, effort: "low" } });
    expect(chosen("openrouter", { model: "anthropic/claude-opus-4.8", thinking: { enabled: true, budgetTokens: 1, effort: "max" } }, "none")).toEqual({ thinking: { enabled: false, budgetTokens: 1, effort: "max" } });
    expect(chosen("openai", { model: "gpt-5.6" }, "none")).toEqual({ effort: "none" });
    expect(chosen("bedrock", { model: "global.zai.glm-5.4" }, "max")).toEqual({ effort: "max" });
    // Whatever is offered, choosing it is what is then shown.
    for (const [provider, model] of [["anthropic", "claude-opus-5"], ["anthropic", "claude-sonnet-5-5"], ["anthropic", "claude-opus-5-6"], ["anthropic", "claude-opus-4-5"], ["anthropic", "claude-haiku-4-5"], ["openrouter", "anthropic/claude-opus-4.8"], ["openrouter", "anthropic/claude-opus-4.5"], ["bedrock", "us.anthropic.claude-opus-5-v1:0"], ["bedrock", "global.openai.gpt-6-luna"], ["openai", "gpt-6.2-sol"], ["gemini", "gemini-helium"]] as const) {
      for (const { value } of effortChoice(settings(provider, { model }), null)!.options) {
        const next = chosen(provider, { model }, value);
        const own = "effort" in next ? { model, reasoningEffort: next.effort } : { model, thinking: next.thinking };
        expect([model, effortChoice(settings(provider, own), null)!.value]).toEqual([model, value]);
      }
    }
  });

  it("shows only the sampling controls that are sent", () => {
    const shown = (provider: string, own: Record<string, unknown>) =>
      [takesTemperature(settings(provider, own)), samplingControls(settings(provider, own), null).map((spec) => spec.key)];
    const all = ["topP", "frequencyPenalty", "presencePenalty", "seed"];
    expect(shown("openai", { model: "gpt-4o" })).toEqual([true, all]);
    expect(shown("openrouter", { model: "z-ai/glm-5" })).toEqual([true, all]);
    expect(shown("openai", { model: "gpt-6.2-sol" })).toEqual([false, []]);
    expect(shown("gemini", { model: "gemini-helium" })).toEqual([false, []]);
    expect(shown("anthropic", { model: "claude-haiku-4-5" })).toEqual([true, []]);
    expect(shown("bedrock", { model: "us.anthropic.claude-haiku-4-5-20251001-v1:0" })).toEqual([true, []]);
    expect(shown("bedrock", { model: "us.amazon.nova-pro-v1:0" })).toEqual([true, ["topP"]]);
    expect(shown("bedrock", { model: "global.openai.gpt-6-luna" })).toEqual([false, []]);
  });

  it("offers Pro mode where the model and the route have it", () => {
    expect(offersProMode(settings("openai", { model: "gpt-5.6" }))).toBe(true);
    expect(offersProMode(settings("openrouter", { model: "openai/gpt-5.6" }))).toBe(true);
    expect(offersProMode(settings("openai", { model: "gpt-5.5" }))).toBe(false);
    expect(offersProMode(settings("openrouter", { model: "z-ai/glm-5" }))).toBe(false);
  });
});

describe("modelShortLabel", () => {
  it("drops the provider prefix", () => {
    expect(modelShortLabel("anthropic/claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
  });
  it("prefers the display name from a ModelInfo", () => {
    expect(modelShortLabel(MODELS[0])).toBe("Claude Sonnet 4.6");
  });
  it("handles bare ids and empties", () => {
    expect(modelShortLabel("gpt-4o")).toBe("gpt-4o");
    expect(modelShortLabel("")).toBe("");
    expect(modelShortLabel(undefined)).toBe("");
  });
});

describe("findModelByQuery", () => {
  it("matches on a trailing id segment", () => {
    expect(findModelByQuery(MODELS, "gpt-5")?.id).toBe("openai/gpt-5");
  });
  it("matches a display-name substring", () => {
    expect(findModelByQuery(MODELS, "opus")?.id).toBe("anthropic/claude-opus-4-8");
  });
  it("prefers exact over substring", () => {
    // "gpt-5" is a substring of "gpt-4o"? no; but ensure exact id wins over other partials
    expect(findModelByQuery(MODELS, "openai/gpt-5")?.id).toBe("openai/gpt-5");
  });
  it("returns null when nothing matches", () => {
    expect(findModelByQuery(MODELS, "gemini")).toBeNull();
    expect(findModelByQuery(MODELS, "")).toBeNull();
  });
});
