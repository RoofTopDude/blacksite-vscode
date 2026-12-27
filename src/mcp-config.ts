/* The shape of one configured MCP server, and the rules for reading one from wherever it was
 * written: Blacksite's own settings, workspace state, or a config file another MCP client wrote.
 *
 * Pure on purpose (no vscode import), so the parsing every entry passes through is testable on
 * its own. The registry decides where entries live; this file only decides what they mean.
 *
 * The de facto format every MCP README, Claude Desktop, Claude Code, Cursor and VS Code use is
 * `command` + `args` + an `env` object (or `url` + `headers`). The first version of this parser
 * accepted only a single command line and an array of {name, value} env entries, and silently
 * dropped `args`, `cwd` and an `env` object, so a server copied from its README launched as a
 * bare `npx` with no arguments and no credentials. Both spellings are accepted now. */

export type McpAuthMode = "none" | "bearer" | "header" | "oauth";

export interface McpEnvVar {
  name: string;
  /** Present for plain values. Secret values live in SecretStorage and leave this undefined. */
  value?: string;
  secret?: boolean;
}

export interface McpAuthConfig {
  mode: McpAuthMode;
  /** For "header": which header carries the secret (e.g. `X-API-Key`). */
  headerName?: string;
  /** For "oauth": scopes to request; empty means "whatever the server advertises". */
  scopes?: string[];
  /** For "oauth": a pre-registered client, when the server has no dynamic registration. */
  clientId?: string;
  /** For "oauth": the redirect URI that pre-registered client was created with. */
  redirectUri?: string;
}

/** Where an entry is stored, which is also who can see it. */
export type McpServerScope = "user" | "workspace" | "plugin";

export interface McpServerEntry {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command?: string;
  url?: string;
  enabled: boolean;
  auth?: McpAuthConfig;
  /** stdio only. The usual way a local MCP server receives its credentials. */
  env?: McpEnvVar[];
  /** Static, non-secret headers for HTTP servers. */
  headers?: Record<string, string>;
  /** Explicit transport override for a server that mis-advertises which revision it speaks. */
  transportHint?: "auto" | "http" | "sse";
  /** stdio only: an explicit argument vector (`command` is then the bare executable). */
  args?: string[];
  /** stdio only: the working directory. Defaults to the workspace root. */
  cwd?: string;
  /** stdio only: a file of NAME=value lines to add to the environment. `env` wins over it. */
  envFile?: string;
  /** How long one tool call may go without an answer or a progress report. */
  timeoutMs?: number;
  /** How long the server may take to start and answer. */
  startupTimeoutMs?: number;
  /** Keep the server connected while it is not in use, for one that remembers things between calls. */
  keepAlive?: boolean;
  /** Run this server's tools that declare `readOnlyHint` without asking first. */
  autoApproveReadOnly?: boolean;
  /** Set on a server an Agent Plugin provides. Such entries are read-only here: enabling,
   *  editing and removing them is the plugin registry's decision (see setPluginSource). */
  pluginKey?: string;
  /** Derived when listing, never stored: "user" entries are in user settings and appear in
   *  every project, "workspace" entries only in the project that added them. */
  scope?: McpServerScope;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!key) continue;
    if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") out[key] = String(entry);
  }
  return Object.keys(out).length ? out : undefined;
}

/** `env` as either `[{ name, value, secret }]` (Blacksite) or `{ NAME: "value" }` (everyone else). */
export function normalizeEnv(raw: unknown): McpEnvVar[] | undefined {
  if (Array.isArray(raw)) {
    const vars = raw
      .map((v) => (v && typeof v === "object" ? v as Record<string, unknown> : null))
      .filter((v): v is Record<string, unknown> => !!v && typeof v["name"] === "string" && !!v["name"])
      .map((v) => ({
        name: String(v["name"]),
        ...(typeof v["value"] === "string" ? { value: v["value"] } : {}),
        ...(v["secret"] === true ? { secret: true } : {}),
      }));
    return vars.length ? vars : undefined;
  }
  const record = stringRecord(raw);
  return record ? Object.entries(record).map(([name, value]) => ({ name, value })) : undefined;
}

function strings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item) => typeof item === "string" || typeof item === "number").map(String);
  return out.length ? out : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Longest limit worth storing: a day. */
const MAX_LIMIT_MS = 24 * 60 * 60_000;

/** A time limit in milliseconds. Clients disagree on the unit of a plain `timeout`; nobody means
 *  a limit under a second, so a number that small is seconds. */
function limitMs(value: unknown, unit?: "s"): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(Math.round(unit === "s" || value < 1000 ? value * 1000 : value), MAX_LIMIT_MS);
}

/** Authentication as Blacksite stores it (`auth.mode`), or as Claude Code, opencode (`oauth`) and
 *  Cursor (`auth.CLIENT_ID`) write a client of one's own. A secret found here is never kept. */
function normalizeAuth(e: Record<string, unknown>): McpAuthConfig | undefined {
  const object = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined);
  const own = object(e["auth"]);
  const foreign = object(e["oauth"]) ?? (own && !own["mode"] && own["CLIENT_ID"] ? own : undefined);
  const from = own?.["mode"] ? own : foreign ?? own;
  if (!from) return undefined;
  const mode = from["mode"];
  const scope = from["scopes"] ?? from["scope"];
  const port = from["callbackPort"];
  const auth: McpAuthConfig = {
    mode: mode === "bearer" || mode === "header" || mode === "oauth" || mode === "none" ? mode : foreign ? "oauth" : "none",
    headerName: text(from["headerName"]),
    scopes: strings(scope) ?? text(scope)?.split(/[\s,]+/),
    clientId: text(from["clientId"]) ?? text(from["CLIENT_ID"]),
    redirectUri: text(from["redirectUri"]) ?? (typeof port === "number" ? `http://127.0.0.1:${port}/callback` : undefined),
  };
  return Object.fromEntries(Object.entries(auth).filter(([, value]) => value !== undefined)) as unknown as McpAuthConfig;
}

/** Headers, with the ones Codex takes from environment variables written as references to them. */
function normalizeHeaders(e: Record<string, unknown>): Record<string, string> | undefined {
  const headers: Record<string, string> = { ...stringRecord(e["headers"]), ...stringRecord(e["http_headers"]) };
  for (const [name, variable] of Object.entries(stringRecord(e["env_http_headers"]) ?? {})) headers[name] = `\${env:${variable}}`;
  const bearer = text(e["bearer_token_env_var"]);
  if (bearer) headers["Authorization"] = `Bearer \${env:${bearer}}`;
  return Object.keys(headers).length ? headers : undefined;
}

/** The transport another client's `type` field means. */
function transportFromType(type: unknown): { transport?: "stdio" | "http"; hint?: "http" | "sse" } {
  const t = typeof type === "string" ? type.toLowerCase().replace(/[^a-z]/g, "") : "";
  if (t === "stdio" || t === "local") return { transport: "stdio" };
  if (t === "sse") return { transport: "http", hint: "sse" };
  if (t === "http" || t === "streamablehttp" || t === "remote") return { transport: "http" };
  return {};
}

export function normalizeEntry(raw: unknown, fallbackId?: string): McpServerEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const id = typeof e["id"] === "string" && e["id"] ? e["id"] : fallbackId ?? "";
  if (!id) return null;
  // opencode writes the command and its arguments as one list; Zed used to nest them in an object.
  const nested = e["command"] && typeof e["command"] === "object" && !Array.isArray(e["command"]) ? e["command"] as Record<string, unknown> : undefined;
  const line = strings(e["command"]);
  const command = typeof e["command"] === "string" ? e["command"] : line ? line[0] : text(nested?.["path"]);
  // Gemini CLI has a second name for a Streamable HTTP address, Windsurf one of its own for any.
  const url = [e["url"], e["httpUrl"], e["serverUrl"]].find((value): value is string => typeof value === "string" && !!value);
  const fromType = transportFromType(e["type"]);
  const transport: "stdio" | "http" = e["transport"] === "stdio" || e["transport"] === "http"
    ? e["transport"]
    : fromType.transport ?? (command && !url ? "stdio" : "http");
  const args = strings(e["args"]) ?? strings(nested?.["args"]) ?? (line && line.length > 1 ? line.slice(1) : undefined);
  const timeoutMs = limitMs(e["timeoutMs"]) ?? limitMs(e["tool_timeout_sec"], "s") ?? limitMs(e["timeout"]);
  const startupTimeoutMs = limitMs(e["startupTimeoutMs"]) ?? limitMs(e["startup_timeout_sec"], "s") ?? limitMs(e["startup_timeout_ms"]);
  const hint = e["transportHint"] === "http" || e["transportHint"] === "sse" ? e["transportHint"] : fromType.hint;
  return {
    id,
    name: typeof e["name"] === "string" && e["name"] ? e["name"] : id,
    transport,
    command,
    url,
    enabled: e["enabled"] !== false && e["disabled"] !== true,
    auth: normalizeAuth(e),
    env: normalizeEnv(e["env"]) ?? normalizeEnv(e["environment"]) ?? normalizeEnv(nested?.["env"]),
    headers: normalizeHeaders(e),
    transportHint: hint,
    ...(args?.length ? { args } : {}),
    ...(typeof e["cwd"] === "string" && e["cwd"] ? { cwd: e["cwd"] } : {}),
    ...(text(e["envFile"]) ? { envFile: text(e["envFile"]) } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(startupTimeoutMs ? { startupTimeoutMs } : {}),
    ...(e["keepAlive"] === true ? { keepAlive: true } : {}),
    ...(e["autoApproveReadOnly"] === true ? { autoApproveReadOnly: true } : {}),
  };
}

/** The stored form: derived and plugin-only fields removed, empty fields left out. `env` keeps
 *  the compact object form people write by hand unless a variable is a secret. */
export function serializeEntry(entry: McpServerEntry): Record<string, unknown> {
  const out: Record<string, unknown> = { id: entry.id, name: entry.name, transport: entry.transport };
  if (entry.transport === "stdio") {
    if (entry.command) out["command"] = entry.command;
    if (entry.args?.length) out["args"] = [...entry.args];
    if (entry.cwd) out["cwd"] = entry.cwd;
    if (entry.envFile) out["envFile"] = entry.envFile;
    if (entry.env?.length) {
      out["env"] = entry.env.some((v) => v.secret || v.value === undefined)
        ? entry.env.map((v) => ({ name: v.name, ...(v.value !== undefined ? { value: v.value } : {}), ...(v.secret ? { secret: true } : {}) }))
        : Object.fromEntries(entry.env.map((v) => [v.name, v.value ?? ""]));
    }
  } else {
    if (entry.url) out["url"] = entry.url;
    if (entry.transportHint && entry.transportHint !== "auto") out["transportHint"] = entry.transportHint;
    if (entry.auth && entry.auth.mode !== "none") out["auth"] = { ...entry.auth };
  }
  if (entry.headers && Object.keys(entry.headers).length) out["headers"] = { ...entry.headers };
  out["enabled"] = entry.enabled;
  if (entry.timeoutMs) out["timeoutMs"] = entry.timeoutMs;
  if (entry.startupTimeoutMs) out["startupTimeoutMs"] = entry.startupTimeoutMs;
  if (entry.keepAlive) out["keepAlive"] = true;
  if (entry.autoApproveReadOnly) out["autoApproveReadOnly"] = true;
  return out;
}

/** The launch target: the URL, or the command with its arguments, for display and dedupe. */
export function entryTarget(entry: Pick<McpServerEntry, "transport" | "url" | "command" | "args">): string {
  if (entry.transport === "http") return (entry.url ?? "").trim();
  const command = (entry.command ?? "").trim();
  if (!entry.args?.length) return command;
  return [command, ...entry.args].map(quoteWord).join(" ");
}

function quoteWord(word: string): string {
  if (word && !/[\s"']/.test(word)) return word;
  // Backslashes stay as they are: in this line they are nearly always a Windows path.
  if (!word.includes("\"")) return `"${word}"`;
  return word.includes("'") ? `"${word.replace(/"/g, "\\\"")}"` : `'${word}'`;
}

/** The words of a command line, the inverse of how {@link entryTarget} writes one. */
export function splitCommandLine(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let open = false;
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quote) {
      const next = line[i + 1];
      // An escaped quote, unless it ends the word: then the backslash ends a folder's path.
      if (char === "\\" && next === "\"" && quote === "\"" && line[i + 2] !== undefined && !/\s/.test(line[i + 2]!)) { word += next; i += 1; }
      else if (char === quote) quote = "";
      else word += char;
    } else if (char === "\"" || char === "'") { quote = char; open = true; }
    else if (/\s/.test(char)) { if (open) words.push(word); word = ""; open = false; }
    else { word += char; open = true; }
  }
  if (open) words.push(word);
  return words;
}

/** The `${input:…}` values an entry needs, in the order they appear. */
export function inputIds(entry: Omit<McpServerEntry, "id">): string[] {
  const values = [entry.command, entry.url, entry.cwd, entry.envFile, ...(entry.args ?? []), ...(entry.env ?? []).map((v) => v.value), ...Object.values(entry.headers ?? {})];
  const ids = new Set<string>();
  for (const value of values) for (const match of (value ?? "").matchAll(/\$\{input:([^}]+)\}/g)) ids.add(match[1]!);
  return [...ids];
}

/** NAME=value lines, as `.env` files are written. */
export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!match) continue;
    const quoted = /^(["'])(.*)\1(?:\s+#.*)?$/.exec(match[2]!);
    out[match[1]!] = quoted ? (quoted[1] === "\"" ? quoted[2]!.replace(/\\n/g, "\n") : quoted[2]!) : match[2]!.replace(/\s+#.*$/, "");
  }
  return out;
}

export interface ExpansionContext {
  env: Record<string, string | undefined>;
  workspaceFolder?: string;
  userHome?: string;
  /** Values for `${input:…}`. Without them those are left as written. */
  inputs?: Record<string, string>;
}

/**
 * Expand the variables other clients' config files use: `${env:NAME}` (VS Code), `${NAME}` and
 * `${NAME:-default}` (Claude Code), `${workspaceFolder}` and `${userHome}`. An unset variable
 * becomes empty (or its default). `${input:…}` names a value the user was asked for, kept in
 * secret storage; one that is not known stays as written.
 */
export function expandVariables(value: string, context: ExpansionContext): string {
  return value.replace(/\$\{([^}]+)\}/g, (match, body: string) => {
    if (body === "workspaceFolder") return context.workspaceFolder ?? match;
    if (body === "workspaceFolderBasename") return context.workspaceFolder?.split(/[\\/]/).filter(Boolean).pop() ?? match;
    if (body === "userHome") return context.userHome ?? match;
    if (body === "pathSeparator" || body === "/") return process.platform === "win32" ? "\\" : "/";
    if (body.startsWith("input:")) return context.inputs?.[body.slice(6)] ?? match;
    const name = body.startsWith("env:") ? body.slice(4) : body;
    const [variable, fallback] = name.split(":-", 2) as [string, string | undefined];
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) return match;
    const resolved = context.env[variable];
    return resolved !== undefined && resolved !== "" ? resolved : fallback ?? "";
  });
}

/** Parse JSON that may carry comments and trailing commas, as VS Code's mcp.json does. */
export function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += char;
      if (char === "\\") { out += next ?? ""; i++; continue; }
      if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") { inString = true; out += char; continue; }
    if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += char;
  }
  // Second pass, also string-aware: drop a comma whose next non-space character closes a bracket.
  let clean = "";
  inString = false;
  for (let i = 0; i < out.length; i++) {
    const char = out[i]!;
    if (inString) {
      clean += char;
      if (char === "\\") { clean += out[i + 1] ?? ""; i++; continue; }
      if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") inString = true;
    if (char === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j]!)) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    clean += char;
  }
  return JSON.parse(clean.replace(/^\uFEFF/, ""));
}
