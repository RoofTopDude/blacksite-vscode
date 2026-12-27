import { describe, expect, it } from "vitest";
import { PROVIDER_SETTING_UPDATES, RejectedSetting } from "../../src/chat/setting-updates.js";
import type { ProviderSettings } from "../../src/chat/settings-schema.js";

const current: ProviderSettings = { model: "m", temperature: 1, maxTokens: 8192, sampling: { topP: 0.9 } as ProviderSettings["sampling"] };
const apply = (type: string, msg: Record<string, unknown>, subscription = false): unknown =>
  PROVIDER_SETTING_UPDATES[type]!(msg, { current, subscription });

describe("provider setting updates", () => {
  it("ignores values it cannot use instead of storing them", () => {
    expect(apply("set_temperature", { temperature: "warm" })).toBeUndefined();
    expect(apply("set_max_tokens", { maxTokens: 0 })).toBeUndefined();
    expect(apply("set_reasoning_effort", { effort: "maximum" })).toBeUndefined();
    expect(apply("set_service_tier", { tier: "gold" })).toBeUndefined();
    expect(apply("set_sampling", { key: "notASetting", value: 1 })).toBeUndefined();
  });

  it("keeps the reasoning depth of a ChatGPT sign-in apart from the API key's", () => {
    expect(apply("set_reasoning_effort", { effort: "high" })).toEqual({ reasoningEffort: "high" });
    expect(apply("set_reasoning_effort", { effort: "high" }, true)).toEqual({ subscriptionReasoningEffort: "high" });
  });

  it("stores a tier and Pro mode as chosen", () => {
    expect(apply("set_service_tier", { tier: "ultrafast" })).toEqual({ serviceTier: "ultrafast" });
    expect(apply("set_reasoning_mode", { mode: "pro" })).toEqual({ reasoningMode: "pro" });
    expect(apply("set_reasoning_mode", { mode: "anything" })).toEqual({ reasoningMode: "standard" });
  });

  it("clears a sampling control on null, which is not the same as a neutral value", () => {
    const change = apply("set_sampling", { key: "topP", value: null }) as { sampling: Record<string, unknown> };
    expect("topP" in change.sampling).toBe(false);
  });

  it("stores the cache lifetime as a literal, since the default is the longer one", () => {
    expect(apply("set_cache_ttl", { ttl: "5m" })).toEqual({ cacheTtl: "5m" });
    expect(apply("set_cache_ttl", { ttl: "1h" })).toEqual({ cacheTtl: "1h" });
  });

  it("turns a token budget off with zero or nothing", () => {
    expect(apply("set_task_budget", { tokens: 0 })).toEqual({ taskBudgetTokens: undefined });
    expect(apply("set_compaction", { tokens: "60000.7" })).toEqual({ compactionTriggerTokens: 60000 });
  });

  it("refuses an endpoint that is not a web address, with a reason", () => {
    expect(apply("set_base_url", { baseUrl: "" })).toEqual({ baseUrl: undefined });
    expect(apply("set_base_url", { baseUrl: " https://proxy.example/v1 " })).toEqual({ baseUrl: "https://proxy.example/v1" });
    for (const bad of ["proxy.example", "file:///etc/hosts"]) {
      const refused = apply("set_base_url", { baseUrl: bad });
      expect(refused).toBeInstanceOf(RejectedSetting);
      expect((refused as RejectedSetting).message).toContain("not a valid http(s) URL");
    }
  });
});
