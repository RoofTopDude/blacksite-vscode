/* From what the user set up to what the runtime is given: the registry's side of values, files,
   limits and sign-ins, single-field edits in the panel, and adding servers from elsewhere. */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { McpOAuthClient, tokenRequest, type OAuthStorage, type OAuthTokenSet } from "../../src/mcp-auth.js";
import { addMcpServersFromClipboard } from "../../src/mcp-commands.js";
import { entryTarget, normalizeEntry, parseEnvFile, serializeEntry, splitCommandLine, type McpServerEntry } from "../../src/mcp-config.js";
import { candidateFrom } from "../../src/mcp-import.js";
import { fieldPatch, shareableConfig } from "../../src/mcp-panel.js";
import { parsePastedServers } from "../../src/mcp-paste.js";
import { McpRegistry } from "../../src/mcp-registry.js";

const roots: string[] = [];
function setup(root = "C:/workspace") {
  const [workspace, global] = [new Map<string, unknown>(), new Map<string, unknown>()];
  const secrets = new Map<string, string>();
  const memento = (map: Map<string, unknown>) => ({
    get: (key: string, fallback?: unknown) => (map.has(key) ? map.get(key) : fallback),
    update: async (key: string, value: unknown) => { map.set(key, value); },
  });
  const context = {
    workspaceState: memento(workspace), globalState: memento(global),
    secrets: { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); }, delete: async (key: string) => { secrets.delete(key); } },
  } as unknown as vscode.ExtensionContext;
  return { registry: new McpRegistry(context, () => [root]), secrets, global };
}
const stdio = (extra: Partial<McpServerEntry> = {}) => ({ name: "Local", transport: "stdio" as const, command: "acme", enabled: true, ...extra });
const http = (extra: Partial<McpServerEntry> = {}) => ({ name: "Remote", transport: "http" as const, url: "https://mcp.example.com/mcp", enabled: true, ...extra });
const inventory = (fetchedAt = new Date().toISOString()) => ({ fetchedAt, tools: [{ name: "search" }] });
const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => (vscode.workspace as unknown as { __clearConfig(): void }).__clearConfig());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("what a server is started with", () => {
  it("fills in values the user gave, and says which one is missing until then", async () => {
    const { registry, secrets } = setup();
    const { id } = await registry.addEntry(stdio({ args: ["--key", "${input:api-key}"] }));
    expect(await registry.resolveForAgent(id)).toMatchObject({ ok: false, reason: "auth_required", message: expect.stringContaining("api-key") });
    await registry.setInputSecret(id, "api-key", "abcdef123");
    expect(await registry.resolveForAgent(id)).toMatchObject({ ok: true, server: { args: ["--key", "abcdef123"], secrets: ["abcdef123"] } });
    await registry.removeEntry(id);
    expect([...secrets.keys()]).toEqual([]);
  });

  it("reads an environment file, which the entry's own values win over", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-env-"));
    roots.push(root);
    fs.writeFileSync(path.join(root, ".env"), "# keys\nexport ACME_TOKEN=\"from file\"\nMODE=slow # why\nLEVEL=1\n");
    const { registry } = setup(root);
    const { id } = await registry.addEntry(stdio({ envFile: ".env", env: [{ name: "MODE", value: "fast" }] }));
    expect(await registry.resolveForAgent(id)).toMatchObject({ ok: true, server: { env: { ACME_TOKEN: "from file", MODE: "fast", LEVEL: "1" }, secrets: ["from file"] } });
    await registry.updateEntry(id, { envFile: "missing.env" });
    expect(await registry.resolveForAgent(id)).toMatchObject({ ok: false, reason: "invalid", message: expect.stringContaining("missing.env") });
  });

  it("passes the limits on", async () => {
    const { registry } = setup();
    const { id } = await registry.addEntry(http({ timeoutMs: 5000, startupTimeoutMs: 7000, keepAlive: true }), "user");
    expect(await registry.resolveForAgent(id)).toMatchObject({ ok: true, server: { timeoutMs: 5000, startupTimeoutMs: 7000, keepAlive: true } });
  });

  it("brings another client's choice of tools along", async () => {
    const { registry } = setup();
    const { id } = await registry.addEntry(http());
    await registry.setToolPolicy(id, { only: ["search"] });
    expect(registry.policyFor(id)).toEqual({ allow: ["search"], deny: [], fallback: "deny" });
    await registry.setToolPolicy(id, { without: ["delete"] });
    expect(registry.policyFor(id)).toEqual({ allow: [], deny: ["delete"], fallback: "allow" });
  });
});

describe("sign-ins", () => {
  const issued = (extra: Partial<OAuthTokenSet> = {}): OAuthTokenSet => ({ accessToken: "old", refreshToken: "r1", expiresAt: Date.now() - 1, tokenType: "Bearer", ...extra });
  const metadata = { issuer: "https://auth.example.com", authorization_endpoint: "https://auth.example.com/a", token_endpoint: "https://auth.example.com/t" };

  it("keeps a server's tools when its token is renewed", async () => {
    const { registry } = setup();
    const { id } = await registry.addEntry(http({ auth: { mode: "oauth" } }));
    await registry.writeTokens(id, issued());
    await registry.setCache(id, inventory());
    await registry.writeTokens(id, issued({ accessToken: "new" }));
    expect(registry.cachedTools(id)).toHaveLength(1);
  });

  it("keeps the sign-in when the authorization server cannot be reached, and says so", async () => {
    const { registry } = setup();
    const { id } = await registry.addEntry(http({ auth: { mode: "oauth" } }));
    await registry.writeTokens(id, issued());
    vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
    expect(await registry.resolveForAgent(id)).toMatchObject({ ok: false, reason: "invalid", message: expect.stringContaining("sign-in is kept") });
    expect(await registry.readTokens(id)).toMatchObject({ refreshToken: "r1" });
  });

  it("renews once for several calls at the same time, with the client's secret", async () => {
    const { registry } = setup();
    const { id } = await registry.addEntry(http({ auth: { mode: "oauth", clientId: "app" } }));
    await registry.setClientSecret(id, "shh");
    await registry.writeClient(id, { clientId: "app", clientSecret: "shh", issuer: metadata.issuer, redirectUri: "http://127.0.0.1/callback", registeredAt: 0 });
    await registry.writeTokens(id, issued());
    const forms: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return String(url).includes("oauth-authorization-server") ? respond(200, metadata) : respond(404, {});
      forms.push(String(init.body));
      return respond(200, { access_token: "new", refresh_token: "r2", expires_in: 3600 });
    });
    const all = await Promise.all([1, 2, 3].map(() => registry.resolveForAgent(id)));
    expect(all.map((one) => one.ok && one.server.apiKey)).toEqual(["new", "new", "new"]);
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain("client_secret=shh");
  });

  it("ends the sign-in only when the server says it is over", async () => {
    let tokens: OAuthTokenSet | undefined = issued();
    const storage = { readTokens: async () => tokens, writeTokens: async (_id: string, value: OAuthTokenSet) => { tokens = value; }, clearTokens: async () => { tokens = undefined; }, readClient: async () => ({ clientId: "c", issuer: metadata.issuer, redirectUri: "", registeredAt: 0 }), writeClient: async () => undefined } satisfies OAuthStorage;
    let answer = respond(503, {});
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => (init?.method === "POST" ? answer : respond(200, metadata)));
    const client = new McpOAuthClient(storage);
    await expect(client.getAccessToken("s", "https://mcp.example.com/mcp")).rejects.toThrow();
    expect(tokens).toBeDefined();
    answer = respond(400, { error: "invalid_grant" });
    expect(await client.getAccessToken("s", "https://mcp.example.com/mcp")).toBeUndefined();
    expect(tokens).toBeUndefined();
  });

  it("proves a client with a secret the way the server takes it", () => {
    const client = { clientId: "a:b", clientSecret: "c d", issuer: "", redirectUri: "", registeredAt: 0 };
    const endpoints = { issuer: "", authorizationEndpoint: "", tokenEndpoint: "" };
    const basic = tokenRequest(new URLSearchParams(), client, { ...endpoints, tokenEndpointAuthMethodsSupported: ["client_secret_basic"] });
    expect(Buffer.from((basic.headers as Record<string, string>)["Authorization"]!.slice(6), "base64").toString()).toBe("a%3Ab:c+d");
    expect(basic.body).not.toContain("client_secret");
    expect(tokenRequest(new URLSearchParams(), client, endpoints).body).toContain("client_secret=c+d");
  });

  it("publishes the client description under the address it names", () => {
    const published = JSON.parse(fs.readFileSync(path.join(__dirname, "../../site/oauth-client.json"), "utf8")) as Record<string, unknown>;
    expect(published["client_id"]).toBe("https://rooftopdude.github.io/blacksite-vscode/oauth-client.json");
    expect(published["redirect_uris"]).toContain("http://127.0.0.1:33418/callback");
  });
});

describe("tool lists that have grown old", () => {
  const old = new Date(Date.now() - 48 * 3600_000).toISOString();
  it("are renewed in the background for a remote server, and on use for a local one", async () => {
    const { registry } = setup();
    const refreshed: string[] = [];
    const [remote, fresh, local] = [await registry.addEntry(http()), await registry.addEntry(http({ url: "https://b.example/mcp" })), await registry.addEntry(stdio())];
    await registry.setCache(remote.id, inventory(old));
    await registry.setCache(fresh.id, inventory());
    await registry.setCache(local.id, inventory(old));
    vi.spyOn(registry, "refreshInventory").mockImplementation(async (id) => { refreshed.push(id); return { ok: true, message: "" }; });
    vi.useFakeTimers();
    registry.startAutoDiscovery();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(refreshed).toEqual([remote.id]);
    await registry.resolveForAgent(local.id);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(refreshed).toEqual([remote.id, local.id]);
    registry.dispose();
  });
});

describe("the config file", () => {
  it("keeps every field through a save", () => {
    const entry: McpServerEntry = { id: "a", ...stdio({ args: ["x y"], cwd: "/w", envFile: ".env", timeoutMs: 1500, startupTimeoutMs: 60_000, keepAlive: true }) };
    expect(normalizeEntry(serializeEntry(entry))).toMatchObject(entry);
  });

  it.each([
    ["opencode", { type: "local", command: ["npx", "-y", "acme"], environment: { A: "1" } }, { transport: "stdio", command: "npx", args: ["-y", "acme"], env: [{ name: "A", value: "1" }] }],
    ["Gemini CLI", { httpUrl: "https://a.example/mcp", timeout: 600_000 }, { transport: "http", url: "https://a.example/mcp", timeoutMs: 600_000 }],
    ["Cline, in seconds", { command: "acme", timeout: 60 }, { timeoutMs: 60_000 }],
    ["Zed", { command: { path: "acme", args: ["-x"], env: { A: "1" } } }, { command: "acme", args: ["-x"], env: [{ name: "A", value: "1" }] }],
    ["Cursor's own client", { url: "https://a.example/mcp", auth: { CLIENT_ID: "app", scopes: ["read"] } }, { auth: { mode: "oauth", clientId: "app", scopes: ["read"] } }],
  ])("reads what %s writes", (_name, raw, expected) => { expect(normalizeEntry(raw, "a")).toMatchObject(expected); });

  it("splits a command line into the words it was written from", () => {
    for (const args of [["a b", "c"], ['say "hi"'], ["it's", `both ' and "`], ["C:\\Program Files\\x\\", "--ok"], [""], ["C:\\dir\\file.js"]]) {
      expect(splitCommandLine(entryTarget({ transport: "stdio", command: "run", args }))).toEqual(["run", ...args]);
    }
  });

  it("reads .env files as they are written in practice", () => {
    expect(parseEnvFile("A=1\r\nB='x # y'\nC=\"l1\\nl2\"\n#D=2\nE = spaced \nF=\nnot a line")).toEqual({ A: "1", B: "x # y", C: "l1\nl2", E: "spaced", F: "" });
  });
});

describe("importing", () => {
  it("leaves a reference to the environment in place, rather than sending it as the token", () => {
    const found = candidateFrom("a", { url: "https://a.example/mcp", headers: { Authorization: "Bearer ${MY_TOKEN}" } }, "x")!;
    expect(found.entry.headers).toEqual({ Authorization: "Bearer ${MY_TOKEN}" });
    expect(found.secrets).toEqual([]);
  });

  it("never brings along permission to run tools unasked", () => {
    const found = candidateFrom("a", { command: "acme", autoApproveReadOnly: true, autoApprove: ["x"], alwaysAllow: ["x"], trust: true }, "x")!;
    expect(JSON.stringify(found)).not.toMatch(/autoApprove|alwaysAllow|trust/);
  });

  it("takes keys out of arguments and addresses", () => {
    const found = candidateFrom("a", { command: "acme", args: ["--api-key=abcdef123", "--token", "tok_987654", "--mode", "fast", "--auth", "none-of-it"] }, "x")!;
    expect(found.entry.args).toEqual(["--api-key=${input:api-key}", "--token", "${input:token}", "--mode", "fast", "--auth", "none-of-it"]);
    expect(candidateFrom("a", { url: "https://a.example/mcp?api_key=abcdef123&x=1" }, "x")!.entry.url).toBe("https://a.example/mcp?api_key=${input:api_key}&x=1");
  });

  it("takes a password out of a database address", () => {
    const address = `postgresql://app:${"hunter22"}@db.example:5432/x`;
    const found = candidateFrom("db", { command: "npx", args: ["-y", "pg-mcp", address], env: { DATABASE_URL: address, OTHER_URL: "https://a.example" } }, "x")!;
    expect(JSON.stringify(found.entry)).not.toContain("hunter22");
    expect(found.secrets).toEqual([{ kind: "env", name: "DATABASE_URL", value: address }, { kind: "input", name: "connection", value: address }]);
  });

  it("adds what is on the clipboard with its credentials already in place", async () => {
    const { registry, secrets } = setup();
    vi.spyOn(vscode.env.clipboard, "readText").mockResolvedValue(JSON.stringify({ mcpServers: { acme: { command: "acme", args: ["--region", "${input:region}"], env: { ACME_KEY: "real-key-1" } } } }));
    vi.spyOn(vscode.window, "showQuickPick").mockImplementation((async (items: Array<{ candidate?: unknown; value?: string }>) => (items.some((item) => item.candidate) ? items.filter((item) => item.candidate) : items[0])) as never);
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("eu" as never);
    let atFirstSight: unknown;
    registry.onDidChange(() => { const [entry] = registry.listEntries(); if (entry && !atFirstSight) atFirstSight = registry.resolveForAgent(entry.id); });
    expect(await addMcpServersFromClipboard(registry)).toBe(1);
    // Listed servers are started at once, so one listed before its key was stored failed to start.
    expect(await atFirstSight).toMatchObject({ ok: true, server: { args: ["--region", "eu"], env: { ACME_KEY: "real-key-1" } } });
    expect(JSON.stringify(registry.listEntries())).not.toContain("real-key-1");
    expect([...secrets.values()].sort()).toEqual(["eu", "real-key-1"]);
  });
});

describe("the panel", () => {
  const entry: McpServerEntry = { id: "a", ...stdio({ args: ["--root", "my files"] }) };

  it("changes only the field that was edited", () => {
    expect(fieldPatch(entry, "name", "Renamed")).toEqual({ name: "Renamed" });
    expect(fieldPatch(entry, "target", entryTarget(entry))).toEqual({});
    expect(fieldPatch(entry, "target", 'acme --root "other files" -v')).toEqual({ command: "acme", args: ["--root", "other files", "-v"] });
    expect(fieldPatch(entry, "timeoutSec", "90")).toEqual({ timeoutMs: 90_000 });
    expect(fieldPatch(entry, "timeoutSec", "")).toEqual({ timeoutMs: undefined });
  });

  it("explains what it cannot take", () => {
    const remote: McpServerEntry = { id: "b", ...http() };
    for (const [field, value] of [["target", "http://mcp.example.com"], ["name", " "], ["startupSec", "-1"], ["timeoutSec", "abc"], ["redirectUri", "https://evil.example/cb"]] as const) {
      expect(fieldPatch(remote, field, value), field).toHaveProperty("problem");
    }
  });

  it("copies a config that can be added again and holds no credential", () => {
    const local: McpServerEntry = { ...entry, env: [{ name: "ACME_KEY", secret: true }, { name: "MODE", value: "fast" }] };
    const remote: McpServerEntry = { id: "b", ...http({ auth: { mode: "bearer" }, headers: { "X-Team": "core" } }) };
    expect(JSON.parse(shareableConfig(local))).toEqual({ mcpServers: { Local: { command: "acme", args: ["--root", "my files"], env: { ACME_KEY: "<ACME_KEY>", MODE: "fast" } } } });
    const [again] = parsePastedServers(shareableConfig(remote));
    expect(again).toMatchObject({ name: "Remote", entry: { url: remote.url, auth: { mode: "bearer" }, headers: { "X-Team": "core" } }, missingSecrets: ["Authorization"], secrets: [] });
  });
});
