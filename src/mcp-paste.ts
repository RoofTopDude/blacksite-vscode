/* Turns whatever a server's documentation offers into something that can be added: a piece of a
 * config file, an install link, a `claude mcp add` command, a plain address or a command line.
 *
 * Pure, and it only describes: nothing found here is added until the user has seen it in full. */

import { parseJsonc, splitCommandLine } from "./mcp-config.js";
import { candidateFrom, isServer, serverMap, type ImportCandidate } from "./mcp-import.js";
import { parseToml } from "./mcp-toml.js";

const SOURCE = "Clipboard";
const MAX_CHARS = 256 * 1024;
const LAUNCHERS = /^(npx|npm|pnpm|yarn|bunx?|uvx?|pipx|python[\d.]*|py|node|deno|docker|podman|dotnet|go|cargo|java)(\.exe|\.cmd)?$/i;

type Config = Record<string, unknown>;

export function parsePastedServers(input: string): ImportCandidate[] {
  const text = unwrap(input);
  if (!text || text.length > MAX_CHARS) return [];
  return fromLink(text) ?? fromToml(text) ?? fromJson(text) ?? fromCommand(text) ?? [];
}

/** The text without a Markdown code block around it or a shell prompt in front. */
function unwrap(input: string): string {
  const text = input.replace(/^\uFEFF/, "").trim();
  const fenced = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\s*\1\s*$/.exec(text);
  return (fenced ? fenced[2]! : text).trim().replace(/^(?:\$|PS [^>\n]*>|>)\s+/, "");
}

function record(value: unknown): Config | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Config : undefined;
}

function one(name: string, config: Config, inputs?: unknown): ImportCandidate[] {
  const candidate = candidateFrom(name, config, SOURCE, { inputs });
  return candidate ? [candidate] : [];
}

// ── Config files ──────────────────────────────────────────────────────────────

function fromToml(text: string): ImportCandidate[] | undefined {
  if (!/^\s*\[\s*mcp_servers\s*\./m.test(text)) return undefined;
  return fromConfig(parseToml(text));
}

function fromJson(text: string): ImportCandidate[] | undefined {
  // Documentation often shows only the entry, to be put between braces that are already there.
  for (const candidate of /^[{[]/.test(text) ? [text] : /^"[^"\n]+"\s*:/.test(text) ? [`{${text}}`] : []) {
    let parsed: unknown;
    try { parsed = parseJsonc(candidate); } catch { return []; }
    return Array.isArray(parsed)
      ? parsed.flatMap((item) => (isServer(item) ? one(nameOf(item as Config), item as Config) : []))
      : fromConfig(record(parsed));
  }
  return undefined;
}

function fromConfig(root: Config | undefined): ImportCandidate[] {
  if (!root) return [];
  if (isServer(root)) return one(nameOf(root), root, root["inputs"]);
  const servers = serverMap(root) ?? Object.fromEntries(Object.entries(root).filter(([, value]) => isServer(value)));
  return Object.entries(servers).flatMap(([name, value]) => (record(value) ? one(name, value as Config, root["inputs"]) : []));
}

// ── Links ─────────────────────────────────────────────────────────────────────

/** JSON, or JSON in base64, as the clients' install links carry a config. */
function decodeConfig(value: string): Config | undefined {
  for (const text of [value, Buffer.from(value.replace(/ /g, "+"), "base64").toString("utf8")]) {
    try {
      const parsed = record(JSON.parse(text));
      if (parsed) return parsed;
    } catch { /* the other spelling, or not a config */ }
  }
  return undefined;
}

function fromLink(text: string, depth = 0): ImportCandidate[] | undefined {
  if (/\s/.test(text) || depth > 2) return undefined;
  const vscode = /^vscode(?:-insiders)?:(?:\/\/)?mcp\/install\?(.+)$/.exec(text);
  if (vscode) {
    let config: Config | undefined;
    try { config = record(JSON.parse(decodeURIComponent(vscode[1]!))); } catch { return []; }
    return config ? fromConfig(config) : [];
  }
  let url: URL;
  try { url = new URL(text); } catch { return undefined; }
  // Cursor, LM Studio, Kiro and VS Code's web redirects: ?name=…&config=…
  const config = decodeConfig(url.searchParams.get("config") ?? "");
  if (config) {
    let inputs: unknown;
    try { inputs = JSON.parse(url.searchParams.get("inputs") ?? "null"); } catch { inputs = undefined; }
    const inner = isServer(config) ? config : record(Object.values(config).find(isServer));
    return inner ? one(url.searchParams.get("name") || nameOf(inner), inner, inputs) : [];
  }
  const nested = url.searchParams.get("url");
  if (nested && /^vscode(-insiders)?:/.test(nested)) return fromLink(nested, depth + 1);
  if (!/^https?:$/.test(url.protocol)) return undefined;
  return one(nameOfUrl(url), { url: text });
}

// ── Command lines ─────────────────────────────────────────────────────────────

/** Options of the clients' `mcp add` commands that take a value. */
const TAKES_VALUE = new Set([
  "transport", "t", "type", "scope", "s", "env", "e", "header", "H", "client-id", "client-secret", "callback-port",
  "url", "bearer-token-env-var", "timeout", "description", "include-tools", "exclude-tools",
]);

function fromCommand(text: string): ImportCandidate[] | undefined {
  // One command, possibly continued over several lines.
  const line = text.replace(/[\\`^]\r?\n\s*/g, " ");
  if (/\r?\n\s*\S/.test(line)) return undefined;
  // A shell would have filled in $NAME; here the server's own environment does.
  const words = splitCommandLine(line).map((word) => (/^[{[]/.test(word) ? word : word.replace(/\$([A-Za-z_]\w*)/g, "${env:$1}")));

  const added = words.indexOf("--add-mcp");
  if (added > 0) return fromJson(words[added + 1] ?? "") ?? [];
  const mcp = words.indexOf("mcp");
  if (mcp === 1 && words[2] === "add-json") {
    const at = words.findIndex((word, index) => index > 2 && word.startsWith("{"));
    const config = decodeConfig(words[at] ?? "");
    return config && at > 3 ? one(words[at - 1]!, config) : [];
  }
  if (mcp === 1 && words[2] === "add") return fromAdd(words.slice(3));

  const env: Record<string, string> = {};
  while (/^[A-Za-z_]\w*=/.test(words[0] ?? "")) {
    const [name, ...value] = words.shift()!.split("=");
    env[name!] = value.join("=");
  }
  const [command, ...args] = words;
  const program = command?.split(/[\\/]/).pop() ?? "";
  if (!command || (!LAUNCHERS.test(program) && !(program !== command && args.length === 0) && !/^([A-Za-z]:)?[\\/]/.test(command))) return undefined;
  return one(nameOfCommand(program, args), { command, args, env });
}

/** `mcp add` as Claude Code, Codex and Gemini CLI spell it. */
function fromAdd(words: string[]): ImportCandidate[] {
  const positional: string[] = [];
  const options = new Map<string, string[]>();
  let rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    // From the program on, everything is its own. An address takes no arguments, so options may
    // follow it, and usually do.
    if (word === "--") { rest = words.slice(i + 1); break; }
    if (positional.length === 2 && !/^https?:/i.test(positional[1]!)) { rest = words.slice(i); break; }
    const option = /^--?([A-Za-z][\w-]*)(?:=(.*))?$/.exec(word);
    if (!option) { positional.push(word); continue; }
    if (!TAKES_VALUE.has(option[1]!)) continue;
    const values = options.get(option[1]!) ?? [];
    values.push(option[2] ?? words[++i] ?? "");
    // Claude Code takes several variables after one --env.
    if (option[1] === "env" || option[1] === "e") while (/^[A-Za-z_]\w*=/.test(words[i + 1] ?? "")) values.push(words[++i]!);
    options.set(option[1]!, values);
  }
  const values = (...names: string[]): string[] => names.flatMap((name) => options.get(name) ?? []);
  const pairs = (items: string[], separator: string): Record<string, string> => Object.fromEntries(items.flatMap((item) => {
    const at = item.indexOf(separator);
    return at > 0 ? [[item.slice(0, at).trim(), item.slice(at + 1).trim()]] : [];
  }));

  const name = positional[0];
  const [target, ...args] = [...positional.slice(1), ...rest];
  const url = values("url")[0] ?? (/^https?:\/\//i.test(target ?? "") ? target : undefined);
  if (!name || (!url && !target)) return [];
  const type = values("transport", "t", "type")[0];
  const list = (key: string): string[] => values(key).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
  const clientId = values("client-id")[0];
  const port = Number(values("callback-port")[0]);
  return one(name, url
    ? {
        ...(type ? { type } : {}), url,
        headers: pairs(values("header", "H"), ":"),
        ...(values("bearer-token-env-var")[0] ? { bearer_token_env_var: values("bearer-token-env-var")[0] } : {}),
        ...(clientId ? { oauth: { clientId, ...(port ? { callbackPort: port } : {}) } } : {}),
        includeTools: list("include-tools"), excludeTools: list("exclude-tools"),
      }
    : { command: target, args, env: pairs(values("env", "e"), "="), includeTools: list("include-tools"), excludeTools: list("exclude-tools") });
}

// ── Names ─────────────────────────────────────────────────────────────────────

function nameOf(config: Config): string {
  if (typeof config["name"] === "string" && config["name"].trim()) return config["name"].trim();
  const url = config["url"] ?? config["httpUrl"] ?? config["serverUrl"];
  if (typeof url === "string") { try { return nameOfUrl(new URL(url)); } catch { return "MCP server"; } }
  const words = [config["command"], config["args"]].flat().filter((word): word is string => typeof word === "string");
  return nameOfCommand(words[0] ?? "", words.slice(1));
}

/** "linear" for https://mcp.linear.app/mcp. */
function nameOfUrl(url: URL): string {
  if (/^(localhost|[\d.]+|\[.*\])$/.test(url.hostname)) return url.host;
  const labels = url.hostname.split(".").slice(0, -1).filter((label) => !/^(www|mcp|api|co|com)$/.test(label));
  return labels[labels.length - 1] ?? url.hostname;
}

/** "filesystem" for npx -y @modelcontextprotocol/server-filesystem@1.2 . */
function nameOfCommand(program: string, args: string[]): string {
  const plain = args.filter((arg) => !arg.startsWith("-") && !/^(run|exec|dlx|x|tool|start)$/.test(arg));
  const container = /^(docker|podman)/i.test(program);
  const word = (container ? plain.filter((arg) => /^[\w.-]+(\.[\w-]+)*(:\d+)?\/[\w./-]+/.test(arg)).pop() : plain[0]) ?? plain[0] ?? program;
  const base = word.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? word;
  const name = base.replace(/(?<=.)[@:].*$/, "").replace(/\.(exe|cmd|m?js|ts|py|jar|dll)$/i, "");
  return name.replace(/^(mcp-)?(server-)?(?=.)/, "").replace(/(-mcp)?(-server)?$/, "") || name || "MCP server";
}
