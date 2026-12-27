/* Import MCP servers another client already has configured, instead of retyping them.
 *
 * Pure apart from reading files through the `readFile` the caller passes, so the parsers and
 * the location list are testable without a filesystem. Nothing here is loaded automatically:
 * a repository's .vscode/mcp.json or .mcp.json can name any command, so every server found is
 * shown to the user, with its command line, and added only when they pick it. That choice is the
 * trust decision a plugin's trust prompt makes for plugin servers.
 *
 * Credentials found in another client's file are not copied into Blacksite's settings: an env
 * variable or header that looks like a secret is moved into SecretStorage, and a VS Code
 * `${input:…}` prompt becomes a secret to fill in. */

import * as path from "path";
import { inputIds, normalizeEntry, parseJsonc, type McpAuthConfig, type McpEnvVar, type McpServerEntry } from "./mcp-config.js";
import { parseToml } from "./mcp-toml.js";

/** What needs special reading. Everything else is a JSON file with a map of servers in it. */
export type ImportFormat = "vscode" | "mcpServers" | "claude-code-user" | "codex" | "gemini";

export interface ImportSource {
  /** Where it came from, as the picker shows it: "Claude Desktop", "VS Code (this project)". */
  label: string;
  file: string;
  format: ImportFormat;
}

/** A server found in another client's config, ready to add. */
export interface ImportCandidate {
  name: string;
  source: string;
  entry: Omit<McpServerEntry, "id">;
  /** Values to store in SecretStorage after the entry is added. */
  secrets: ImportSecret[];
  /** Secrets that need a value the other client would have prompted for. */
  missingSecrets: string[];
  /** The same, with what to ask and where the answer belongs. */
  prompts: ImportPrompt[];
  /** Tools the other client was told to use, or to leave out. */
  tools?: { only?: string[]; without?: string[] };
}

export type ImportSecret =
  | { kind: "env"; name: string; value: string }
  | { kind: "input"; name: string; value: string }
  | { kind: "token"; value: string }
  | { kind: "clientSecret"; value: string };

export interface ImportPrompt {
  kind: "env" | "input" | "token";
  name: string;
  description?: string;
  /** False for a plain setting, such as a region, that may be shown while it is typed. */
  password: boolean;
  default?: string;
}

/** Names that hold a credential. Matched against env-var and header names. */
const SECRET_NAME = /(token|secret|password|passwd|api[-_]?key|apikey|access[-_]?key|private[-_]?key|credential|auth|pat\b|_pat|cookie|session|(^|[-_])key$)/i;
/** An address with a password in it, as database servers take one. */
const HAS_PASSWORD = /:\/\/[^/\s:@]*:[^/\s@]+@/;

export function looksSecret(name: string): boolean {
  return SECRET_NAME.test(name);
}

interface LocationContext {
  platform: NodeJS.Platform;
  home: string;
  /** %APPDATA% on Windows. */
  appData?: string;
  /** VS Code's user folder (the one holding settings.json). */
  vscodeUserDir?: string;
  workspaceRoots: string[];
}

/** Every file another client keeps MCP servers in, in the order the picker lists them. */
export function importSources(context: LocationContext): ImportSource[] {
  const sources: ImportSource[] = [];
  const multiRoot = context.workspaceRoots.length > 1;
  for (const root of context.workspaceRoots) {
    const where = multiRoot ? ` (${path.basename(root)})` : " (this project)";
    sources.push({ label: `VS Code${where}`, file: path.join(root, ".vscode", "mcp.json"), format: "vscode" });
    sources.push({ label: `Claude Code${where}`, file: path.join(root, ".mcp.json"), format: "mcpServers" });
    sources.push({ label: `Cursor${where}`, file: path.join(root, ".cursor", "mcp.json"), format: "mcpServers" });
    sources.push({ label: `Codex${where}`, file: path.join(root, ".codex", "config.toml"), format: "codex" });
    sources.push({ label: `Gemini CLI${where}`, file: path.join(root, ".gemini", "settings.json"), format: "gemini" });
    sources.push({ label: `opencode${where}`, file: path.join(root, "opencode.json"), format: "mcpServers" });
    sources.push({ label: `Roo Code${where}`, file: path.join(root, ".roo", "mcp.json"), format: "mcpServers" });
    sources.push({ label: `Kiro${where}`, file: path.join(root, ".kiro", "settings", "mcp.json"), format: "mcpServers" });
    sources.push({ label: `Zed${where}`, file: path.join(root, ".zed", "settings.json"), format: "mcpServers" });
  }
  if (context.vscodeUserDir) {
    sources.push({ label: "VS Code (user)", file: path.join(context.vscodeUserDir, "mcp.json"), format: "vscode" });
    const extensions = path.join(context.vscodeUserDir, "globalStorage");
    sources.push({ label: "Cline", file: path.join(extensions, "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json"), format: "mcpServers" });
    sources.push({ label: "Roo Code", file: path.join(extensions, "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json"), format: "mcpServers" });
  }
  sources.push({ label: "Claude Code (user)", file: path.join(context.home, ".claude.json"), format: "claude-code-user" });
  const desktop = context.platform === "win32"
    ? path.join(context.appData ?? path.join(context.home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json")
    : context.platform === "darwin"
      ? path.join(context.home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : path.join(context.home, ".config", "Claude", "claude_desktop_config.json");
  sources.push({ label: "Claude Desktop", file: desktop, format: "mcpServers" });
  sources.push({ label: "Cursor (user)", file: path.join(context.home, ".cursor", "mcp.json"), format: "mcpServers" });
  sources.push({ label: "Windsurf", file: path.join(context.home, ".codeium", "windsurf", "mcp_config.json"), format: "mcpServers" });
  sources.push({ label: "Codex", file: path.join(context.home, ".codex", "config.toml"), format: "codex" });
  sources.push({ label: "Gemini CLI", file: path.join(context.home, ".gemini", "settings.json"), format: "gemini" });
  sources.push({ label: "Antigravity", file: path.join(context.home, ".gemini", "antigravity", "mcp_config.json"), format: "mcpServers" });
  sources.push({ label: "GitHub Copilot CLI", file: path.join(context.home, ".copilot", "mcp-config.json"), format: "mcpServers" });
  sources.push({ label: "opencode", file: path.join(context.home, ".config", "opencode", "opencode.json"), format: "mcpServers" });
  sources.push({ label: "opencode", file: path.join(context.home, ".config", "opencode", "opencode.jsonc"), format: "mcpServers" });
  const zed = context.platform === "win32"
    ? path.join(context.appData ?? path.join(context.home, "AppData", "Roaming"), "Zed", "settings.json")
    : path.join(context.home, ".config", "zed", "settings.json");
  sources.push({ label: "Zed", file: zed, format: "mcpServers" });
  sources.push({ label: "Kiro", file: path.join(context.home, ".kiro", "settings", "mcp.json"), format: "mcpServers" });
  sources.push({ label: "LM Studio", file: path.join(context.home, ".lmstudio", "mcp.json"), format: "mcpServers" });
  return sources;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The map of servers in a config, whichever client's name for it is used. */
export function serverMap(root: Record<string, unknown>): Record<string, unknown> | undefined {
  // VS Code: `servers`. Zed: `context_servers`. Codex: `mcp_servers`. Nearly everyone else: `mcpServers`.
  const named = record(root["mcpServers"]) ?? record(root["servers"]) ?? record(root["context_servers"]) ?? record(root["mcp_servers"]);
  if (named) return named;
  // opencode puts servers under `mcp`, beside settings in newer versions; old VS Code under `mcp.servers`.
  const mcp = record(root["mcp"]);
  if (!mcp) return undefined;
  const servers = record(mcp["servers"]) ?? Object.fromEntries(Object.entries(mcp).filter(([, value]) => isServer(value)));
  return Object.keys(servers).length ? servers : undefined;
}

/** Whether something is one server's config: it names a program or an address. */
export function isServer(value: unknown): boolean {
  const config = record(value);
  return !!config && (["command", "url", "httpUrl", "serverUrl"].some((key) => !!config[key]));
}

/** The `{ name: config }` maps a file holds, with a source label for each. */
function serverMaps(parsed: unknown, source: ImportSource): Array<{ label: string; servers: Record<string, unknown> }> {
  const root = record(parsed);
  if (!root) return [];
  const maps: Array<{ label: string; servers: Record<string, unknown> }> = [];
  const top = serverMap(root);
  if (top) maps.push({ label: source.label, servers: top });
  if (source.format === "claude-code-user") {
    // ~/.claude.json keeps "local"-scope servers per project path.
    for (const [projectPath, project] of Object.entries(record(root["projects"]) ?? {})) {
      const servers = record(record(project)?.["mcpServers"]);
      if (servers && Object.keys(servers).length) maps.push({ label: `Claude Code (${path.basename(projectPath) || projectPath})`, servers });
    }
  }
  return maps;
}

/** A reference to a variable, as opposed to a value of its own or a prompt. */
const REFERENCE = /\$\{(?!input:)[^}]+\}/;
const ONE_INPUT = /^\$\{input:([^}]+)\}$/;
/** Names of arguments and address parameters that carry a credential. Narrower than
 *  {@link looksSecret}, because `--auth none` and `--token-file x` are ordinary settings. */
const SECRET_ARGUMENT = /(token|secret|password|passwd|api[-_]?key|access[-_]?key)$/i;

/** What a README writes where the reader's own credential goes. */
export function isPlaceholder(value: string): boolean {
  return /^<[^<>]+>$|^\[[^\]]+\]$|^(your|insert|enter|replace|paste)[-_ ]|[-_ ]here$|^x{3,}$|^\.{3}$|^\*{3,}$/i.test(value.trim());
}

/** Other clients' spellings of an environment variable, in the one that is expanded here. */
function respell(value: unknown, format: ImportFormat): unknown {
  if (typeof value === "string") {
    const respelled = value.replace(/(?<!\$)\{env:([^}]+)\}/g, (_match, variable: string) => `\${env:${variable}}`);
    return format === "gemini" ? respelled.replace(/^\$([A-Za-z_]\w*)$/, (_match, variable: string) => `\${env:${variable}}`) : respelled;
  }
  if (Array.isArray(value)) return value.map((item) => respell(item, format));
  const object = record(value);
  return object ? Object.fromEntries(Object.entries(object).map(([key, item]) => [key, respell(item, format)])) : value;
}

/** Take credentials out of the arguments and the address, leaving `${input:name}` where they were. */
function extractArgumentSecrets(entry: Omit<McpServerEntry, "id">, secrets: ImportSecret[]): void {
  const take = (label: string, value: string): string => {
    const base = label.replace(/^-+/, "");
    let name = base;
    if (isPlaceholder(value)) return `\${input:${name}}`; // asked for, with every other input
    for (let n = 2; secrets.some((secret) => secret.kind === "input" && secret.name === name); n++) name = `${base}-${n}`;
    secrets.push({ kind: "input", name, value });
    return `\${input:${name}}`;
  };
  const isValue = (value: string): boolean => (value.length >= 8 || isPlaceholder(value)) && !value.startsWith("-") && !value.includes("${");
  entry.args = entry.args?.map((arg, index, all) => {
    const inline = /^(-{0,2}[\w-]+)=(.+)$/.exec(arg);
    if (inline && SECRET_ARGUMENT.test(inline[1]!) && isValue(inline[2]!)) return `${inline[1]}=${take(inline[1]!, inline[2]!)}`;
    if (HAS_PASSWORD.test(arg) && !arg.includes("${")) return take("connection", arg);
    const flag = all[index - 1] ?? "";
    return /^--?[\w-]+$/.test(flag) && SECRET_ARGUMENT.test(flag) && isValue(arg) ? take(flag, arg) : arg;
  });
  entry.url = entry.url?.replace(/([?&])([^=&#]+)=([^&#]+)/g, (whole, mark: string, key: string, value: string) =>
    (SECRET_ARGUMENT.test(key) && isValue(value) ? `${mark}${key}=${take(key, value)}` : whole));
}

/** Turn one server's config into an entry, moving anything that looks like a credential out
 *  of it. Returns undefined for a config that names neither a command nor a URL. `inputs` are the
 *  prompts VS Code's file declares beside its servers. */
export function candidateFrom(name: string, rawConfig: unknown, source: string, options: { format?: ImportFormat; inputs?: unknown } = {}): ImportCandidate | undefined {
  const raw = respell(rawConfig, options.format ?? "mcpServers");
  const normalized = normalizeEntry(raw, name);
  if (!normalized) return undefined;
  const { id: _id, ...entry } = normalized;
  entry.name = name;
  if (!(entry.transport === "http" ? entry.url : entry.command)) return undefined;
  // How much another client lets run without asking is not brought along: that is decided here.
  delete entry.autoApproveReadOnly;
  const secrets: ImportSecret[] = [];
  const prompts: ImportPrompt[] = [];
  const declared = new Map((Array.isArray(options.inputs) ? options.inputs : []).flatMap((input) => {
    const id = record(input)?.["id"];
    return typeof id === "string" ? [[id, record(input)!] as const] : [];
  }));
  const ask = (kind: ImportPrompt["kind"], target: string, input?: string): void => {
    const prompt = input === undefined ? undefined : declared.get(input);
    prompts.push({
      kind, name: target,
      ...(typeof prompt?.["description"] === "string" ? { description: prompt["description"] } : {}),
      ...(typeof prompt?.["default"] === "string" ? { default: prompt["default"] } : {}),
      password: kind !== "input" || !prompt || prompt["password"] === true,
    });
  };

  if (entry.env?.length) {
    entry.env = entry.env.map((variable): McpEnvVar => {
      const value = variable.value ?? "";
      const input = ONE_INPUT.exec(value)?.[1];
      if (input !== undefined && declared.get(input)?.["password"] !== false) {
        ask("env", variable.name, input);
        return { name: variable.name, secret: true };
      }
      // A reference to the user's own environment is not a secret value; keep it as written.
      if (looksSecret(variable.name) && isPlaceholder(value)) {
        ask("env", variable.name);
        return { name: variable.name, secret: true };
      }
      if ((looksSecret(variable.name) || HAS_PASSWORD.test(value)) && value && !value.includes("${")) {
        secrets.push({ kind: "env", name: variable.name, value });
        return { name: variable.name, secret: true };
      }
      return variable;
    });
  }

  if (entry.transport === "http" && entry.headers) {
    const headers = { ...entry.headers };
    let auth: McpAuthConfig | undefined;
    for (const [header, value] of Object.entries(headers)) {
      const isAuthorization = header.toLowerCase() === "authorization";
      if (!isAuthorization && !looksSecret(header)) continue;
      // "Bearer ${TOKEN}" is filled in from the environment on every start; storing it as if it
      // were the token itself sent the server the text "${TOKEN}".
      if (REFERENCE.test(value)) continue;
      const prefixed = isAuthorization ? value.replace(/^bearer\s+/i, "") : value;
      const input = ONE_INPUT.exec(prefixed)?.[1];
      if (auth || (input === undefined && value.includes("${"))) continue; // one credential header becomes the auth mode; others stay as written
      delete headers[header];
      if (input !== undefined || isPlaceholder(prefixed)) {
        ask("token", header, input);
        auth = isAuthorization && prefixed !== value ? { mode: "bearer" } : { mode: "header", headerName: header };
        continue;
      }
      if (isAuthorization && /^bearer\s+/i.test(value)) {
        auth = { mode: "bearer" };
        secrets.push({ kind: "token", value: value.replace(/^bearer\s+/i, "").trim() });
      } else {
        auth = { mode: "header", headerName: header };
        secrets.push({ kind: "token", value });
      }
    }
    entry.headers = Object.keys(headers).length ? headers : undefined;
    if (auth) entry.auth = auth;
  }

  const config = record(raw) ?? {};
  const client = record(config["oauth"]) ?? record(config["auth"]);
  const clientSecret = client?.["clientSecret"] ?? client?.["CLIENT_SECRET"];
  if (entry.auth?.clientId && typeof clientSecret === "string" && clientSecret && !clientSecret.includes("${")) secrets.push({ kind: "clientSecret", value: clientSecret });

  extractArgumentSecrets(entry, secrets);
  for (const id of inputIds(entry)) if (!secrets.some((secret) => secret.kind === "input" && secret.name === id)) ask("input", id, id);

  const list = (...keys: string[]): string[] | undefined => {
    for (const key of keys) {
      const value = config[key];
      if (Array.isArray(value) && value.length && !value.includes("*")) return value.filter((item): item is string => typeof item === "string");
    }
    return undefined;
  };
  const only = list("includeTools", "enabled_tools", "enabledTools", "tools");
  const without = list("excludeTools", "disabled_tools", "disabledTools");
  return {
    name, source, entry, secrets, prompts,
    missingSecrets: prompts.map((prompt) => prompt.name),
    ...(only || without ? { tools: { ...(only ? { only } : {}), ...(without ? { without } : {}) } } : {}),
  };
}

/** Every server in one file. A missing or unreadable file yields nothing; a malformed one is
 *  reported so the picker can say why a file it knows about contributed no servers. */
export function readImportSource(source: ImportSource, readFile: (file: string) => string | undefined): { candidates: ImportCandidate[]; error?: string } {
  const text = readFile(source.file);
  if (text === undefined) return { candidates: [] };
  let parsed: unknown;
  try { parsed = source.format === "codex" ? parseToml(text) : parseJsonc(text); } catch (error) {
    return { candidates: [], error: `${source.label}: ${path.basename(source.file)} is not valid JSON (${error instanceof Error ? error.message : String(error)}).` };
  }
  const candidates: ImportCandidate[] = [];
  for (const map of serverMaps(parsed, source)) {
    for (const [name, raw] of Object.entries(map.servers)) {
      const candidate = candidateFrom(name, raw, map.label, { format: source.format, inputs: record(parsed)?.["inputs"] });
      if (candidate) candidates.push(candidate);
    }
  }
  return { candidates };
}
