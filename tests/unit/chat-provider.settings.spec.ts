import { afterEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { ChatProvider, type ExtendedSettings } from "../../src/chat-provider.js";

/* Settings round-trips through the sidebar handlers. Every handler writes back what
   _readSettings returns, so these pin that a stored preference survives unrelated writes and
   that a no-op or reversible switch never silently changes the user's model. */

const SETTINGS_KEY = "blacksite.settings.v2";

interface Host {
  _readSettings(): ExtendedSettings;
  _onSettingsMessage(type: string, msg: Record<string, unknown>): Promise<boolean>;
  _onCredentialMessage(type: string, msg: Record<string, unknown>): Promise<boolean>;
  _session: unknown;
}

function makeHost(stored?: Partial<ExtendedSettings>): { host: Host; state: Map<string, unknown> } {
  const state = new Map<string, unknown>();
  if (stored) {
    state.set(SETTINGS_KEY, { provider: "anthropic", providerSettings: {}, maxIterations: 40, disabledTools: [], ...stored });
  }
  const host = Object.assign(Object.create(ChatProvider.prototype), {
    _context: {
      globalState: {
        get: (key: string) => state.get(key),
        update: async (key: string, value: unknown) => { state.set(key, structuredClone(value)); },
      },
    },
    _runner: { busy: false },
    _session: { live: true },
    _modelCache: new Map(),
    _modelFetchInFlight: new Map(),
    _post: vi.fn(),
    _persistSession: vi.fn(),
    _sendSettingsToWebview: vi.fn(async () => undefined),
    _fetchAndSendModels: vi.fn(async () => undefined),
    _chatGptService: () => ({ refresh: async () => undefined }),
  }) as Host;
  return { host, state };
}

afterEach(() => {
  (vscode.workspace as unknown as { __clearConfig(): void }).__clearConfig();
  vi.restoreAllMocks();
});

describe("ChatProvider settings — stored preferences survive other writes", () => {
  it("keeps audio transcription switched off across an unrelated settings write", async () => {
    const { host, state } = makeHost({});
    await host._onSettingsMessage("set_audio_transcription", { enabled: false, language: "en" });
    expect(host._readSettings().audioTranscription).toEqual({ enabled: false, language: "en" });

    await host._onSettingsMessage("set_temperature", { provider: "anthropic", temperature: 0.5 });
    expect((state.get(SETTINGS_KEY) as ExtendedSettings).audioTranscription).toEqual({ enabled: false, language: "en" });
    expect(host._readSettings().audioTranscription?.enabled).toBe(false);
  });
});

describe("ChatProvider settings — semantic memory", () => {
  it("is on until the user turns it off, and then stays off", async () => {
    expect(makeHost().host._readSettings().agentMemory?.enabled).toBe(true);
    expect(makeHost({}).host._readSettings().agentMemory?.enabled).toBe(true);

    const { host } = makeHost({ agentMemory: { enabled: false } });
    expect(host._readSettings().agentMemory?.enabled).toBe(false);
    await host._onSettingsMessage("set_temperature", { provider: "anthropic", temperature: 0.5 });
    expect(host._readSettings().agentMemory?.enabled).toBe(false);
  });
});

describe("ChatProvider settings — switches that must not reset the model", () => {
  it("ignores a click on the Bedrock API that is already active", async () => {
    const picked = "us.anthropic.claude-opus-4-8-v1:0";
    const { host } = makeHost({
      provider: "bedrock",
      bedrockApi: "converse",
      providerSettings: { bedrock: { model: picked, temperature: 1, maxTokens: 8192 } },
    });
    await host._onCredentialMessage("set_bedrock_api", { api: "converse" });
    expect(host._readSettings().providerSettings.bedrock?.model).toBe(picked);
    expect(host._session).not.toBeNull();
  });

  it("restores the API-key model after trying ChatGPT sign-in", async () => {
    const { host } = makeHost({
      provider: "openai",
      providerSettings: { openai: { model: "gpt-5.6-luna", temperature: 1, maxTokens: 8192 } },
    });
    await host._onCredentialMessage("set_openai_auth_mode", { mode: "chatgpt" });
    expect(host._readSettings().providerSettings.openai).toMatchObject({ authMode: "chatgpt", model: "" });

    await host._onCredentialMessage("set_openai_auth_mode", { mode: "apiKey" });
    expect(host._readSettings().providerSettings.openai).toMatchObject({ authMode: "apiKey", model: "gpt-5.6-luna" });
  });
});

/* Gemini on a Google account is Google's own agent in the chat, and may be nothing else: its terms
   rule out using it as a model for anything of ours. These pin the places that would. */
describe("ChatProvider settings — Gemini on a Google account", () => {
  const google = { provider: "gemini" as const, providerSettings: { gemini: { authMode: "google" as const, model: "", temperature: 1, maxTokens: 8192 } } };
  const service = (fields: Record<string, unknown> = {}) => ({ state: { status: "connected" }, busy: false, refresh: vi.fn(async () => undefined), signOut: vi.fn(async () => undefined), ...fields });
  type Inner = Host & Record<string, (...args: unknown[]) => unknown>;

  it("keeps the API-key model aside, and checks Antigravity once it is chosen", async () => {
    const { host } = makeHost({ provider: "gemini", providerSettings: { gemini: { model: "gemini-carbon", temperature: 1, maxTokens: 8192 } } });
    const antigravity = service();
    Object.assign(host, { _antigravity: antigravity });
    await host._onCredentialMessage("set_gemini_auth_mode", { mode: "google" });
    expect(host._readSettings().providerSettings.gemini).toMatchObject({ authMode: "google", model: "" });
    expect(antigravity.refresh).toHaveBeenCalledOnce();
    await host._onCredentialMessage("set_gemini_auth_mode", { mode: "google" });
    expect(antigravity.refresh).toHaveBeenCalledOnce();
    await host._onCredentialMessage("set_gemini_auth_mode", { mode: "apiKey" });
    expect(host._readSettings().providerSettings.gemini).toMatchObject({ authMode: "apiKey", model: "gemini-carbon" });
  });

  it("gives no other part of Blacksite a credential for it", async () => {
    const host = makeHost(google).host as Inner;
    await expect(host._modelCredential!("gemini")).rejects.toThrow("works in the chat only");
    await expect(host._generateAssistantText!("system", "user")).rejects.toThrow("works in the chat only");
    await expect(host._chatCredential!("gemini")).resolves.toBe("google-account");
    expect(host._buildCompressionProvider!("google-account", host._readSettings(), {}, { forceEnabled: true })).toBeUndefined();
  });

  it("uses the key for everything when Gemini is on a key", async () => {
    const host = makeHost({ provider: "gemini", providerSettings: { gemini: { authMode: "apiKey", model: "gemini-helium", temperature: 1, maxTokens: 8192 } } }).host as Inner;
    Object.assign(host, { _secrets: { getOrPromptApiKey: async () => "key", getApiKey: async () => "key" } });
    await expect(host._modelCredential!("gemini")).resolves.toBe("key");
    expect(host._cachedPricing!("gemini", "gemini-helium")).toMatchObject({ inputPricePerM: expect.any(Number) });
  });

  it("turns a subagent away with the reason, and leaves one on another provider alone", async () => {
    const host = makeHost(google).host as Inner;
    const lane = async (settings: ExtendedSettings): Promise<unknown> => {
      const run = host._runDelegatedLane!("google-account", settings, {}, { input: { task: "Look around" } }) as AsyncGenerator<unknown>;
      return (await run.next()).value;
    };
    expect(JSON.stringify(await lane(host._readSettings()))).toContain("works in the chat only");
    const elsewhere = { ...host._readSettings(), subagent: { provider: "anthropic" as const } };
    // It gets as far as needing the rest of the host, which this one does not have.
    const reached = await lane(elsewhere as ExtendedSettings).then((value) => `${JSON.stringify(value)}`, String);
    expect(reached).not.toContain("works in the chat only");
  });

  it("never hands the chat's key to the provider chosen for subagents", async () => {
    const host = makeHost({ provider: "anthropic" }).host as Inner;
    const stored: Record<string, string> = {};
    Object.assign(host, { _secrets: { getApiKey: async (name: string) => stored[name], getBedrockConfig: async () => ({ region: "us-east-1" }) } });
    const settings = { ...host._readSettings(), subagent: { provider: "gemini" as const } };
    const run = host._runDelegatedLane!("anthropic-key", settings, {}, { input: { task: "Look around" } }) as AsyncGenerator<unknown>;
    expect(JSON.stringify((await run.next()).value)).toContain("No API key for gemini, the provider chosen for subagents");
    stored["gemini"] = "gemini-key";
    await expect(host._laneCredential!("gemini")).resolves.toBe("gemini-key");
    // Bedrock's AWS credentials can come from the computer, with nothing stored here.
    await expect(host._laneCredential!("bedrock")).resolves.toBe("aws-credentials");
  });

  it("opens a chat to compact it on the chat's own key, not the one that writes the summary", async () => {
    const host = makeHost({ provider: "anthropic", compression: { enabled: true, provider: "openai", model: "gpt-5.6" } as never }).host as Inner;
    const opened = vi.fn(async () => ({}));
    const summarizer = vi.fn(() => undefined);
    Object.assign(host, {
      _session: null, _restoredSessionState: null, _startSession: opened, _buildCompressionProvider: summarizer,
      _sessionStore: { loadActive: () => ({ messages: [{ role: "user", content: "hi" }] }) }, _restoreSessionFromState: vi.fn(),
      _secrets: { getApiKey: async (name: string) => `${name}-key`, getOrPromptApiKey: async (name: string) => `${name}-key` },
    });
    await host["compactConversation"]!();
    expect(opened).toHaveBeenCalledWith("anthropic-key");
    expect(summarizer).toHaveBeenCalledWith("openai-key", expect.anything(), expect.anything(), { forceEnabled: true });
  });

  it("prices nothing, and claims no context window, for an account that is not billed by the token", () => {
    const host = makeHost(google).host as Inner;
    expect(host._cachedPricing!("gemini", "gemini-helium")).toBeUndefined();
    expect(host._cachedContextLength!("gemini", "gemini-helium")).toBeUndefined();
    expect(host._defaultModelsForProvider!("gemini", host._readSettings())).toEqual([]);
  });

  it("lists the account's own models, and settles on its default", async () => {
    const { host } = makeHost(google);
    const models = [{ id: "gemini-pro", name: "Gemini Pro", source: "api" }];
    Object.assign(host, { _antigravity: service({ models: async () => models }) });
    delete (host as unknown as Record<string, unknown>)["_fetchAndSendModels"];
    await (host as Inner)._fetchAndSendModels!("gemini");
    expect((host as unknown as { _post: ReturnType<typeof vi.fn> })._post).toHaveBeenCalledWith({ type: "models_data", provider: "gemini", models, source: "subscription" });
    expect(host._readSettings().providerSettings.gemini?.model).toBe("gemini-pro");
  });

  it("asks before signing Antigravity out, and stops only a chat that is using it", async () => {
    const { host } = makeHost(google);
    const runner = { busy: true, cancel: vi.fn() };
    const antigravity = service();
    Object.assign(host, { _antigravity: antigravity, _runner: runner });
    const ask = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined as never);
    await host._onCredentialMessage("antigravity_account", { action: "logout" });
    expect(antigravity.signOut).not.toHaveBeenCalled();
    ask.mockResolvedValue("Sign out" as never);
    await host._onCredentialMessage("antigravity_account", { action: "logout" });
    expect(antigravity.signOut).toHaveBeenCalledOnce();
    expect(runner.cancel).not.toHaveBeenCalled();
    antigravity.busy = true;
    await host._onCredentialMessage("antigravity_account", { action: "logout" });
    expect(runner.cancel).toHaveBeenCalledOnce();
  });
});

describe("ChatProvider settings — the visible-settings mirror", () => {
  it("finishes a provider switch even when the settings file cannot be written", async () => {
    const { host } = makeHost({});
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: () => undefined,
      inspect: () => undefined,
      update: async () => { throw new Error("Unable to write into user settings because the file has unsaved changes."); },
    } as unknown as ReturnType<typeof vscode.workspace.getConfiguration>);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(host._onSettingsMessage("set_active_provider", { provider: "openai" })).resolves.toBe(true);
    expect(host._readSettings().provider).toBe("openai");
    expect(host._session).toBeNull();
  });

  it("writes the mirror to user settings, never the open folder", async () => {
    const { host } = makeHost({});
    const targets: unknown[] = [];
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: () => undefined,
      inspect: () => undefined,
      update: async (_key: string, _value: unknown, target: unknown) => { targets.push(target); },
    } as unknown as ReturnType<typeof vscode.workspace.getConfiguration>);
    const workspace = vscode.workspace as unknown as { workspaceFolders: unknown };
    const previousFolders = workspace.workspaceFolders;
    workspace.workspaceFolders = [{ name: "repo", index: 0, uri: vscode.Uri.file(process.cwd()) }];
    try {
      await host._onSettingsMessage("set_active_provider", { provider: "openai" });
    } finally {
      workspace.workspaceFolders = previousFolders;
    }
    expect(targets).toHaveLength(3);
    expect(new Set(targets)).toEqual(new Set([vscode.ConfigurationTarget.Global]));
  });

  it("seeds a new install from the user-level provider, not a repository's workspace setting", () => {
    const config = vscode.workspace as unknown as { __setConfig(k: string, v: unknown): void; __setGlobalConfig(k: string, v: unknown): void };
    config.__setConfig("blacksite.provider", "openrouter");
    expect(makeHost().host._readSettings().provider).toBe("anthropic");

    config.__setGlobalConfig("blacksite.provider", "openai");
    expect(makeHost().host._readSettings().provider).toBe("openai");
  });
});
