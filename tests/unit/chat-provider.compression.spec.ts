import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatProvider, type ExtendedSettings, type ProviderSettings } from "../../src/chat-provider.js";
import type { CompressionProvider } from "../../src/agent-session.js";
import * as compressor from "@blacksite-agent/llm";

// Exercise the real factory without constructing unrelated webviews, databases or runners.
function factory(settings: ExtendedSettings, getApiKey = vi.fn(async () => "current-key")) {
  const host = Object.create(ChatProvider.prototype) as {
    _secrets: { getApiKey: typeof getApiKey };
    _buildCompressionProvider(key: string, settings: ExtendedSettings, main: ProviderSettings): CompressionProvider;
  };
  host._secrets = { getApiKey };
  const note = vi.fn();
  (host as unknown as { _session: unknown })._session = { noteCompaction: note };
  const provider = host._buildCompressionProvider("captured-key", settings, settings.providerSettings.openai!);
  return { provider, getApiKey, note };
}

function settings(): ExtendedSettings {
  return {
    provider: "openai", maxIterations: 10, disabledTools: [],
    providerSettings: {
      openai: { model: "gpt-5.2" },
      openrouter: { model: "routed/model", baseUrl: "https://proxy.example/chat/completions" },
    },
    compression: { enabled: true, provider: "openrouter" },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("compression provider configuration", () => {
  it("uses the selected provider's model, key and endpoint when no compression model is specified", async () => {
    const compress = vi.spyOn(compressor, "compressHistory").mockResolvedValue("summary");
    const { provider, getApiKey } = factory(settings());
    await provider.compress([]);
    expect(getApiKey).toHaveBeenCalledWith("openrouter");
    expect(compress).toHaveBeenCalledWith(expect.objectContaining({
      provider: "openrouter", model: "routed/model", apiKey: "current-key", baseUrl: "https://proxy.example/chat/completions",
    }), []);
    expect(provider.handlesRetries).toBe(true);
  });

  it("honors an explicit compression model", async () => {
    const compress = vi.spyOn(compressor, "compressHistory").mockResolvedValue("summary");
    const config = settings();
    config.compression!.model = "custom/summary";
    await factory(config).provider.compress([]);
    expect(compress).toHaveBeenCalledWith(expect.objectContaining({ model: "custom/summary" }), []);
  });

  it("refreshes the same-provider key after rotation during a session", async () => {
    const compress = vi.spyOn(compressor, "compressHistory").mockResolvedValue("summary");
    const config = settings();
    config.compression!.provider = "openai";
    const getApiKey = vi.fn().mockResolvedValueOnce("first-key").mockResolvedValueOnce("rotated-key");
    const { provider } = factory(config, getApiKey);
    await provider.compress([]);
    await provider.compress([]);
    expect(compress).toHaveBeenNthCalledWith(1, expect.objectContaining({ apiKey: "first-key", model: "gpt-5.2" }), []);
    expect(compress).toHaveBeenNthCalledWith(2, expect.objectContaining({ apiKey: "rotated-key", model: "gpt-5.2" }), []);
  });

  it("never sends the main provider's key to another provider when its key is missing", async () => {
    const compress = vi.spyOn(compressor, "compressHistory").mockResolvedValue("summary");
    const { provider } = factory(settings(), vi.fn(async (name?: string) => (name === "openai" ? "chat-key" : undefined)) as never);
    await provider.compress([]);
    expect(compress.mock.calls.map(([options]) => [options.provider, options.apiKey])).toEqual([["openai", "chat-key"]]);
  });

  describe("when the chosen helper cannot work", () => {
    const failing = (message: string) => vi.spyOn(compressor, "compressHistory")
      .mockImplementation(async (options) => { if (options.provider === "openrouter") throw new Error(message); return "own summary"; });

    it("uses the chat's own model on the same pass, says why once, and stays there", async () => {
      const compress = failing('OpenRouter 402: {"error":{"message":"Insufficient credits"}}');
      const { provider, note } = factory(settings());
      await expect(provider.compress([])).resolves.toBe("own summary");
      await expect(provider.compress([])).resolves.toBe("own summary");
      expect(compress.mock.calls.map(([options]) => `${options.provider}/${options.model}`)).toEqual(["openrouter/routed/model", "openai/gpt-5.2", "openai/gpt-5.2"]);
      expect(note).toHaveBeenCalledTimes(1);
      expect(note.mock.calls[0]![0]).toMatchObject({ level: "warn", message: expect.stringMatching(/gpt-5\.2.*routed\/model.*out of credit/) });
    });

    it.each(["OpenRouter 503: overloaded", "fetch failed", "OpenRouter 429: rate limited"])("leaves a failure that may pass to the usual retry: %s", async (message) => {
      const compress = failing(message);
      const { provider, note } = factory(settings());
      await expect(provider.compress([])).rejects.toThrow(message);
      expect(compress).toHaveBeenCalledTimes(1);
      expect(note).not.toHaveBeenCalled();
    });

    it("has nothing to switch to when the chat's own model is the one failing", async () => {
      vi.spyOn(compressor, "compressHistory").mockRejectedValue(new Error("OpenAI 402: insufficient_quota"));
      const config = settings();
      config.compression = { enabled: true };
      await expect(factory(config).provider.compress([])).rejects.toThrow("402");
    });
  });
});
