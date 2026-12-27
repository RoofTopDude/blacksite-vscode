/* MCP client: session-oriented transports over the pure protocol layer in mcp-protocol.ts.
 *
 * The previous implementation sent a bare `tools/list` and hoped. That works against toy
 * servers and fails against most real ones, because MCP is a *stateful* protocol: a server
 * may reject every request that arrives before `initialize`, and a Streamable HTTP server
 * hands out an `Mcp-Session-Id` on that handshake which every later request has to carry.
 * Spawning a fresh stdio process per call had the same problem plus the startup cost.
 *
 * So connections are real objects here, cached per server and reused across calls:
 *
 *   stdio            one long-lived child process, newline-delimited JSON-RPC both ways
 *   streamable HTTP  POST per request; answers arrive as JSON or as an SSE stream (2025-03-26+)
 *   legacy HTTP+SSE  a held-open GET stream plus POSTs to the endpoint it names (2024-11-05)
 *
 * Transport selection probes rather than trusts configuration: a URL is tried as Streamable
 * HTTP first and falls back to the legacy pair when the server answers the way a legacy
 * server does. Users should not have to know which revision their server implements.
 *
 * Every path funnels through listMcpTools/callMcpTool, which is also where the tool policy is
 * enforced — see filterToolsByPolicy in mcp-protocol.ts for why that single choke point
 * matters. */

import fs from "fs";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { killProcessTree, OWN_PROCESS_GROUP } from "./kill-tree.js";
import type { McpServer } from "./types.js";
import { planSpawn } from "./security.js";
import { detectMissingCommand, installHintFor } from "./missing-command.js";
import {
  DEFAULT_CLIENT_IDENTITY, LATEST_PROTOCOL_VERSION, SseParser,
  buildInitializeParams, buildNotification, buildRequest, describeRpcError,
  filterToolsByPolicy, isResponseFor, isServerRequest, isToolAllowed,
  parseDiscoverResult, parseInitializeResult, parseToolsPage, resourceMetadataUrlFrom,
  unknownToolError, withModernRequestMeta,
  type JsonRpcNotification, type JsonRpcRequest, type JsonRpcResponseMessage,
  type McpClientIdentity, type McpInitializeResult, type McpToolDescriptor,
} from "./mcp-protocol.js";

const DEFAULT_TIMEOUT_MS = 30_000;
/** A local server may have to be downloaded before it can start: npx and uvx do that on first use. */
const STDIO_STARTUP_TIMEOUT_MS = 90_000;
/** How long a local server gets to answer the modern probe before the older handshake is tried
 *  beside it. A server that ignores methods it does not know would otherwise hold every start up
 *  for the whole start-up limit. */
const STDIO_PROBE_GRACE_MS = 4_000;
const HTTP_PROBE_TIMEOUT_MS = 10_000;
const TOOL_CALL_TIMEOUT_MS = 120_000;
/** A server reporting progress keeps its call alive, but not for ever. */
const MAX_REQUEST_MS = 60 * 60_000;
/** Rounds of questions a server may ask within one request. */
const MAX_INPUT_ROUNDS = 10;
/** The 2025-11-25 error for "the user has to visit a page before this can run". */
const URL_ELICITATION_REQUIRED = -32042;
/** Reconnects to a stream the server closed early, without anything new arriving on it. */
const MAX_STREAM_RESUMES = 5;
const MAX_MCP_RESPONSE_BYTES = 10 * 1024 * 1024;
/** Connections idle this long are closed: an stdio server is a live child process, and holding
 *  one open for a server used once an hour ago is pure cost. Long enough that a server with state
 *  (an open browser page, a database session) survives the user reading a reply or an approval. */
const IDLE_CONNECTION_MS = 30 * 60_000;
/** tools/list is cursor-paginated. Bounded so a server whose cursor never terminates
 *  cannot spin here forever. */
const MAX_TOOL_PAGES = 50;
/** Inline base64 payloads are replaced past this size — see redactLargeBlobs. */
const MAX_INLINE_BLOB_CHARS = 8 * 1024;
/** Images a tool result may hand to the host for the model's eyes, and the largest one taken.
 *  The host downscales what it keeps; this only bounds what crosses the process boundary. */
const MAX_RESULT_IMAGES = 4;
const MAX_RESULT_IMAGE_CHARS = 8 * 1024 * 1024;
const MAX_RESULT_FILES = 8;
const MAX_RESULT_FILE_CHARS = 48 * 1024 * 1024;
/** stderr lines forwarded to the MCP log per connection. Servers log freely while healthy;
 *  past this the log notes the cut once instead of flooding the channel. */
const MAX_LOGGED_STDERR_LINES = 400;

// ── Log ───────────────────────────────────────────────────────────────────────

export type McpLogLevel = "info" | "warn" | "error";
export interface McpLogEntry { server: string; level: McpLogLevel; message: string }

let mcpLog: ((entry: McpLogEntry) => void) | undefined;

/** Where connection events, server stderr and call outcomes are reported. Without it an MCP
 *  server that fails to start leaves nothing to read but a truncated error. Never receives a
 *  credential: messages carry server labels, method names and timings only. */
export function setMcpLogger(logger: ((entry: McpLogEntry) => void) | undefined): void {
  mcpLog = logger;
}

function logMcp(server: { label: string; secrets?: readonly string[] }, level: McpLogLevel, message: string): void {
  try { mcpLog?.({ server: server.label, level, message: maskSecrets(message, server.secrets) }); } catch { /* the log must never fail a call */ }
}

/** `text` without the given values. Very short ones are left: masking them would garble the rest. */
export function maskSecrets(text: string, secrets: readonly string[] | undefined): string {
  let out = text;
  for (const secret of secrets ?? []) if (secret.length >= 6) out = out.split(secret).join("••••••");
  return out;
}

// ── Questions to the user ─────────────────────────────────────────────────────

/** Something a server needs from the user before it can go on. */
export interface McpElicitation {
  /** The server's name as the user configured it. */
  server: string;
  message: string;
  /** Set for a page the user has to visit, such as a sign-in at a third party. */
  url?: string;
  /** Set for a form: a flat object schema whose properties are strings, numbers, booleans and choices. */
  schema?: Record<string, unknown>;
}

export interface McpElicitationAnswer {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, string | number | boolean | string[]>;
}

type ElicitationHandler = (request: McpElicitation, signal: AbortSignal) => Promise<McpElicitationAnswer>;

let elicitationHandler: ElicitationHandler | undefined;

/** How servers' questions reach the user. Without a handler, servers are not told they can ask. */
export function setMcpElicitationHandler(handler: ElicitationHandler | undefined): void {
  elicitationHandler = handler;
}

async function askUser(server: { label: string; secrets?: readonly string[] }, params: unknown, signal: AbortSignal): Promise<McpElicitationAnswer> {
  const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  const schema = p["requestedSchema"];
  const url = p["mode"] === "url" && typeof p["url"] === "string" ? p["url"] : undefined;
  if (!elicitationHandler || (p["mode"] === "url" && !url)) return { action: "cancel" };
  logMcp(server, "info", url ? "The server asks the user to open a page." : "The server asks the user a question.");
  let answer: McpElicitationAnswer;
  try {
    answer = await elicitationHandler({
      server: server.label,
      message: typeof p["message"] === "string" ? p["message"] : "",
      ...(url ? { url } : { schema: schema && typeof schema === "object" ? schema as Record<string, unknown> : {} }),
    }, signal);
  } catch {
    answer = { action: "cancel" };
  }
  logMcp(server, "info", `The user's answer: ${answer.action}.`); // never what was answered
  return answer;
}

// ── Errors ────────────────────────────────────────────────────────────────────

/** A 401 from an MCP endpoint. Carries the RFC 9728 discovery pointer so the host can start
 *  the OAuth flow instead of reporting a dead end. */
export class McpAuthError extends Error {
  constructor(
    message: string,
    readonly resourceMetadataUrl?: string,
    readonly wwwAuthenticate?: string,
    readonly status = 401,
  ) {
    super(message);
    this.name = "McpAuthError";
  }
}

/** Raised when a Streamable HTTP server refuses the POST in the specific ways a legacy
 *  HTTP+SSE server does, so the caller knows to retry on the older transport. */
class TransportMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransportMismatchError";
  }
}

class ModernProtocolUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModernProtocolUnavailableError";
  }
}

/** The server answered, with an error. The connection is fine, and so is any state behind it. */
class McpRpcError extends Error {
  constructor(message: string, readonly code: number, readonly data?: unknown) {
    super(message);
    this.name = "McpRpcError";
  }
}

/** Nothing came back in time. The server may still be working. */
class McpTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`MCP request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    this.name = "McpTimeoutError";
  }
}

/** An HTTP failure other than a refused credential. */
class McpHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "McpHttpError";
  }
}

/** The server no longer knows this session: it restarted, or the session ran out. */
class SessionExpiredError extends Error {}

class McpMissingCommandError extends Error {
  constructor(readonly command: string) {
    const hint = installHintFor(command);
    const install = hint.options.length ? ` Install it with ${hint.options.map((option) => `\`${option.command}\``).join(" or ")}.` : hint.docsUrl ? ` See ${hint.docsUrl}.` : "";
    super(`This server needs \`${hint.command}\`, which was not found on this machine.${install} If it is installed, put its full path in the server's command.`);
    this.name = "McpMissingCommandError";
  }
}

/** Whether a failed request leaves the connection worth keeping. */
function connectionSurvives(error: unknown): boolean {
  return error instanceof McpRpcError || error instanceof McpTimeoutError || error instanceof McpHttpError;
}

// ── Shared plumbing ───────────────────────────────────────────────────────────

/** What one request may be given besides its parameters. */
interface RequestOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Called with each progress report, in words. */
  onProgress?: (text: string) => void;
}

interface OpenRequest { restart(): void; hold(): void; release(): void; close(): void; report?: (text: string) => void }

/**
 * The requests a connection is waiting on, and their time limits.
 *
 * A limit measures silence: progress starts it again, and it stands still while the server waits
 * for the user to answer something. A fixed limit ended long calls that were visibly working.
 */
class OpenRequests {
  private readonly _open = new Map<string, OpenRequest>();
  private _questions = new AbortController();

  get busy(): boolean { return this._open.size > 0; }

  open(id: number, timeoutMs: number, onTimeout: () => void, report?: (text: string) => void): () => void {
    const started = Date.now();
    let paused = 0;
    let pausedAt = 0;
    let holds = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      if (holds) return;
      const left = Math.max(MAX_REQUEST_MS, timeoutMs) - (Date.now() - started - paused);
      timer = setTimeout(onTimeout, Math.max(0, Math.min(timeoutMs, left)));
    };
    arm();
    this._open.set(String(id), {
      report,
      restart: arm,
      hold: () => { if (holds++ === 0) { pausedAt = Date.now(); clearTimeout(timer); } },
      release: () => { if (--holds === 0) { paused += Date.now() - pausedAt; arm(); } },
      close: () => clearTimeout(timer),
    });
    return () => {
      this._open.get(String(id))?.close();
      this._open.delete(String(id));
      // Nobody is waiting any more, so an open question has lost its purpose.
      if (!this._open.size) { this._questions.abort(); this._questions = new AbortController(); }
    };
  }

  progress(params: unknown): void {
    const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
    const request = this._open.get(String(p["progressToken"]));
    if (!request) return;
    request.restart();
    const done = typeof p["progress"] === "number" ? p["progress"] : undefined;
    const total = typeof p["total"] === "number" && p["total"] > 0 ? p["total"] : undefined;
    const amount = done === undefined ? "" : total ? `${Math.min(100, Math.round((done / total) * 100))}%` : "";
    const text = [amount, typeof p["message"] === "string" ? p["message"].slice(0, 500) : ""].filter(Boolean).join(" ");
    if (text) request.report?.(text);
  }

  /** Ask the user, with every limit standing still meanwhile. */
  async ask(server: NormalizedServer, params: unknown): Promise<McpElicitationAnswer> {
    const waiting = [...this._open.values()];
    for (const request of waiting) request.hold();
    try { return await askUser(server, params, this._questions.signal); }
    finally { for (const request of waiting) request.release(); }
  }
}

/** Ask for progress reports on a tool call; the request id doubles as the token. */
function withProgressToken(method: string, params: unknown, id: number): unknown {
  if (method !== "tools/call" || !params || typeof params !== "object") return params;
  const p = params as Record<string, unknown>;
  const meta = p["_meta"] && typeof p["_meta"] === "object" ? p["_meta"] as Record<string, unknown> : {};
  return { ...p, _meta: { ...meta, progressToken: id } };
}

interface Pending {
  resolve: (value: JsonRpcResponseMessage) => void;
  reject: (error: Error) => void;
  done: () => void;
}

type OutgoingMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponseMessage;

interface McpConnection {
  readonly info: McpInitializeResult;
  readonly alive: boolean;
  readonly requests: OpenRequests;
  request(method: string, params: unknown, timeoutMs: number, options?: RequestOptions): Promise<unknown>;
  readonly requiresToolCatalog?: boolean;
  acceptsTool?(tool: McpToolDescriptor): boolean;
  toolCallHeaders?(tool: McpToolDescriptor, args: Record<string, unknown>): Record<string, string>;
  close(): void;
}

interface NormalizedServer {
  target: string;
  /** Explicit argv for a stdio server; absent means `target` is a command line to tokenize. */
  args?: string[];
  isHttp: boolean;
  apiKey: string;
  headers: Record<string, string>;
  env: Record<string, string>;
  cwd?: string;
  transport: "auto" | "http" | "sse" | "stdio";
  roots: string[];
  timeoutMs?: number;
  startupTimeoutMs: number;
  keepAlive: boolean;
  secrets: string[];
  client: McpClientIdentity;
  onToolsChanged?: () => void;
  onCommandMissing?: () => Promise<boolean>;
  label: string;
}

function normalizeServer(server: McpServer): NormalizedServer {
  const target = typeof server.url === "string" ? server.url.trim() : "";
  const positive = (value: unknown): number | undefined => (typeof value === "number" && value > 0 ? value : undefined);
  const isHttp = /^https?:\/\//i.test(target);
  return {
    label: (typeof server.label === "string" && server.label.trim()) || server.id || target.split(/\s+/)[0] || "MCP server",
    target,
    args: Array.isArray(server.args) ? server.args.map(String) : undefined,
    isHttp,
    apiKey: typeof server.apiKey === "string" ? server.apiKey.trim() : "",
    headers: server.headers && typeof server.headers === "object" ? server.headers : {},
    env: server.env && typeof server.env === "object" ? server.env : {},
    cwd: typeof server.cwd === "string" && server.cwd ? server.cwd : undefined,
    transport: server.transport ?? "auto",
    roots: Array.isArray(server.roots) ? server.roots.filter((r): r is string => typeof r === "string" && !!r) : [],
    timeoutMs: positive(server.timeoutMs),
    startupTimeoutMs: positive(server.startupTimeoutMs) ?? (isHttp ? DEFAULT_TIMEOUT_MS : STDIO_STARTUP_TIMEOUT_MS),
    keepAlive: server.keepAlive === true,
    secrets: [...(Array.isArray(server.secrets) ? server.secrets : []), ...(server.apiKey ? [server.apiKey] : [])],
    client: server.client && typeof server.client.name === "string" && typeof server.client.version === "string"
      ? server.client
      : DEFAULT_CLIENT_IDENTITY,
    onToolsChanged: typeof server.onToolsChanged === "function" ? server.onToolsChanged : undefined,
    onCommandMissing: typeof server.onCommandMissing === "function" ? server.onCommandMissing : undefined,
  };
}

/** Auth material is applied here and nowhere else, so there is exactly one place to audit for
 *  "could a credential reach a server it does not belong to". */
function buildHttpHeaders(server: NormalizedServer, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...server.headers };
  if (server.apiKey) headers["Authorization"] = `Bearer ${server.apiKey}`;
  headers["Content-Type"] = "application/json";
  headers["Accept"] = "application/json, text/event-stream";
  return { ...headers, ...extra };
}

function encodeMcpHeaderValue(value: string): string {
  const plain = /^[\x20-\x7e]*$/.test(value)
    && value.trim() === value
    && !(value.startsWith("=?base64?") && value.endsWith("?="));
  return plain ? value : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

interface McpToolHeaderMapping { header: string; path: string[]; type: "string" | "integer" | "boolean" }

function toolHeaderMappings(tool: McpToolDescriptor): McpToolHeaderMapping[] | null {
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== "object") return [];
  const mappings: McpToolHeaderMapping[] = [];
  const names = new Set<string>();
  let invalid = false;
  const visit = (node: unknown, path: string[], reachable: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, path, false);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(record, "x-mcp-header")) {
      const header = record["x-mcp-header"];
      const type = record["type"];
      const key = typeof header === "string" ? header.toLowerCase() : "";
      if (!reachable || path.length === 0 || typeof header !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header)
        || (type !== "string" && type !== "integer" && type !== "boolean") || names.has(key)) {
        invalid = true;
      } else {
        names.add(key);
        mappings.push({ header, path, type });
      }
    }
    for (const [key, child] of Object.entries(record)) {
      if (key === "properties" && child && typeof child === "object" && !Array.isArray(child)) {
        for (const [property, propertySchema] of Object.entries(child as Record<string, unknown>)) {
          visit(propertySchema, [...path, property], reachable);
        }
      } else if (key !== "x-mcp-header" && child && typeof child === "object") {
        // An annotation under items/composition/$defs is invalid even if another path could
        // eventually reach it; the modern spec permits only a chain of `properties` keys.
        visit(child, path, false);
      }
    }
  };
  visit(schema, [], true);
  return invalid ? null : mappings;
}

function valueAtPath(value: Record<string, unknown>, path: string[]): unknown {
  let current: unknown = value;
  for (const segment of path) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = (): void => { clearTimeout(timer); reject(new Error("MCP request cancelled.")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
}

function jsonParseOrNull(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

/** JSON-RPC allows a batch (array) frame; unwrap so callers only ever see single messages. */
function flattenFrames(parsed: unknown): unknown[] {
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** Whether `work` succeeds in time. A failure answers at once; it does not throw. */
async function succeedsWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try { return await Promise.race([work.then(() => true, () => false), late]); } finally { clearTimeout(timer); }
}

function resultOrThrow(response: JsonRpcResponseMessage, method: string): unknown {
  if (response.error) throw new McpRpcError(describeRpcError(response.error, `${method} failed`), response.error.code, response.error.data);
  return response.result;
}

/**
 * Answer a server→client request.
 *
 * Ignoring these is not neutral: a server that asks for roots and never hears back can block
 * its own tool call until our timeout fires. Pings, roots and questions to the user are answered;
 * everything else is declined with the JSON-RPC "method not found" code, which servers treat as
 * "this client cannot do that" and route around.
 */
async function answerServerRequest(connection: { requests: OpenRequests }, server: NormalizedServer, request: JsonRpcRequest): Promise<JsonRpcResponseMessage> {
  const roots = server.roots;
  if (request.method === "elicitation/create" && elicitationHandler) {
    return { jsonrpc: "2.0", id: request.id, result: await connection.requests.ask(server, request.params) };
  }
  if (request.method === "ping") {
    return { jsonrpc: "2.0", id: request.id, result: {} };
  }
  if (request.method === "roots/list") {
    return {
      jsonrpc: "2.0",
      id: request.id,
      result: {
        roots: roots.map((root) => ({
          uri: root.startsWith("file://") ? root : `file:///${root.replace(/\\/g, "/").replace(/^\/+/, "")}`,
          name: root.split(/[\\/]/).filter(Boolean).pop() ?? root,
        })),
      },
    };
  }
  return {
    jsonrpc: "2.0",
    id: request.id,
    error: { code: -32601, message: `Method not supported by this client: ${request.method}` },
  };
}

/** A server→client notification: a frame with a method and no id. */
function isNotification(message: unknown): message is JsonRpcNotification {
  if (!message || typeof message !== "object") return false;
  const m = message as Record<string, unknown>;
  return typeof m["method"] === "string" && (m["id"] === undefined || m["id"] === null);
}

/**
 * React to what a server announces on its own.
 *
 * `tools/list_changed` used to be dropped, so a server that grew or lost a tool kept its old
 * inventory until someone pressed Discover again: the agent was offered a tool that no longer
 * existed, or never saw a new one. Now the connection's catalog is invalidated and the host is
 * told, so it can refresh what it persisted. Log notifications go to the MCP log.
 */
function handleServerNotification(connection: McpConnection, server: NormalizedServer, message: JsonRpcNotification): void {
  if (message.method === "notifications/progress") {
    connection.requests.progress(message.params);
    return;
  }
  if (message.method === "notifications/tools/list_changed") {
    connectionToolCatalogs.delete(connection);
    logMcp(server, "info", "Server reported a changed tool list.");
    try { server.onToolsChanged?.(); } catch { /* host callback errors are not the server's problem */ }
    return;
  }
  if (message.method === "notifications/message") {
    const params = (message.params && typeof message.params === "object" ? message.params : {}) as Record<string, unknown>;
    const level = String(params["level"] ?? "info");
    const data = typeof params["data"] === "string" ? params["data"] : JSON.stringify(params["data"] ?? "");
    logMcp(server, /error|critical|alert|emergency/.test(level) ? "error" : level === "warning" ? "warn" : "info", `[server ${level}] ${data.slice(0, 500)}`);
  }
}

/** Tracks in-flight requests for the transports whose replies arrive out of band. */
class PendingRegistry {
  private readonly _pending = new Map<string, Pending>();

  constructor(private readonly _requests: OpenRequests) {}

  add(id: number, timeoutMs: number, onTimeout: () => void, onProgress?: (text: string) => void): Promise<JsonRpcResponseMessage> {
    return new Promise<JsonRpcResponseMessage>((resolve, reject) => {
      const done = this._requests.open(id, timeoutMs, () => {
        this.cancel(id, new McpTimeoutError(timeoutMs));
        onTimeout();
      }, onProgress);
      this._pending.set(String(id), { resolve, reject, done });
    });
  }

  settle(message: JsonRpcResponseMessage): boolean {
    const entry = this._pending.get(String(message.id));
    if (!entry) return false;
    entry.done();
    this._pending.delete(String(message.id));
    entry.resolve(message);
    return true;
  }

  cancel(id: number | string, error: Error): boolean {
    const entry = this._pending.get(String(id));
    if (!entry) return false;
    entry.done();
    this._pending.delete(String(id));
    entry.reject(error);
    return true;
  }

  rejectAll(error: Error): void {
    for (const [, entry] of this._pending) {
      entry.done();
      entry.reject(error);
    }
    this._pending.clear();
  }
}

// ── stdio transport ───────────────────────────────────────────────────────────

function parseCommandLine(cmdString: string): string[] {
  const args: string[] = [];
  let current = "";
  let inQuotes = false;
  let quoteChar = "";
  for (let i = 0; i < cmdString.length; i++) {
    const char = cmdString[i]!;
    if (inQuotes) {
      if (char === quoteChar) inQuotes = false;
      else current += char;
    } else {
      if (char === '"' || char === "'") { inQuotes = true; quoteChar = char; }
      else if (/\s/.test(char)) { if (current) { args.push(current); current = ""; } }
      else current += char;
    }
  }
  if (current) args.push(current);
  return args;
}

/**
 * One child process per configured server, held open across calls.
 *
 * Beyond the handshake requirement, this is what makes stdio servers usable at all: the
 * npx-launched servers most people configure take seconds to boot, which the old
 * spawn-per-call design paid on every single tool call.
 */
class StdioConnection implements McpConnection {
  readonly requests = new OpenRequests();
  private readonly _pending = new PendingRegistry(this.requests);
  /** Requests in a row that ran out of time with nothing heard from the server in between. */
  private _unanswered = 0;
  private _child: ChildProcessWithoutNullStreams | undefined;
  private _stdout = "";
  private _stderr = "";
  private _alive = false;
  private _modern = false;
  info!: McpInitializeResult;

  constructor(private readonly _server: NormalizedServer) {}

  get alive(): boolean { return this._alive; }

  async connect(): Promise<void> {
    this._startChild();
    // The current protocol era is stateless and starts with server/discover. Older servers
    // generally answer method-not-found (or pre-initialize) and remain usable, so fall back
    // to the newest handshake revision on that same process. If a strict implementation
    // exits on the probe, restart it before the legacy handshake.
    const probe = this._request(
      "server/discover",
      withModernRequestMeta({}, this._server.client, LATEST_PROTOCOL_VERSION, !!elicitationHandler),
      this._server.startupTimeoutMs,
    ).then(parseDiscoverResult);

    if (!await succeedsWithin(probe, STDIO_PROBE_GRACE_MS)) {
      if (this._missing) throw this._missing;
      let restarted = !this._alive;
      if (restarted) this._startChild();
      // Beside a probe that is still open, not after it: one still starting up reads both once it
      // is ready. Many then answer both, and an accepted handshake commits them to the older era,
      // so an answer to the probe only counts when the handshake is refused or left unanswered.
      let handshake = this._initialize();
      const era = async (): Promise<boolean> => {
        await Promise.any([probe, handshake]);
        return !await succeedsWithin(handshake, STDIO_PROBE_GRACE_MS);
      };
      const modern = await era().catch(() => undefined);
      if (this._missing) throw this._missing;
      if (modern === undefined && !this._alive && !restarted) {
        restarted = true;
        this._startChild();
        handshake = this._initialize();
      }
      if (!modern) {
        this.info = await handshake;
        this._pending.rejectAll(new Error("The server speaks an older protocol."));
        // Notification, not a request: nothing answers it, and skipping it leaves spec-strict
        // servers refusing every subsequent call as "not initialized".
        this._write(buildNotification("notifications/initialized"));
        return;
      }
    }

    this.info = await probe;
    this._modern = true;
    this._pending.rejectAll(new Error("The server speaks the current protocol."));
    // This era announces changes only to a client that asked. Nothing waits for the answer: it
    // comes when the server ends the subscription.
    const tools = this.info.capabilities["tools"];
    if (tools && typeof tools === "object" && (tools as Record<string, unknown>)["listChanged"] === true) {
      this._write(buildRequest(nextRequestId(), "subscriptions/listen", this._withMeta({ notifications: { toolsListChanged: true } })));
    }
  }

  private async _initialize(): Promise<McpInitializeResult> {
    return parseInitializeResult(await this._request(
      "initialize", buildInitializeParams(this._server.client, undefined, !!elicitationHandler), this._server.startupTimeoutMs,
    ));
  }

  private _withMeta(params: unknown): unknown {
    return this._modern ? withModernRequestMeta(params, this._server.client, this.info.protocolVersion, !!elicitationHandler) : params;
  }

  private _startChild(): void {
    const tokens = this._server.args ? [this._server.target, ...this._server.args] : parseCommandLine(this._server.target);
    const command = tokens[0];
    if (!command) throw new Error("Missing MCP command.");
    // A missing folder fails the spawn exactly like a missing command does, so tell them apart here.
    if (this._server.cwd && !fs.existsSync(this._server.cwd)) throw new Error(`The server's working directory does not exist: ${this._server.cwd}`);
    const plan = planSpawn(command, tokens.slice(1));

    const child = spawn(plan.command, plan.args, {
      stdio: ["pipe", "pipe", "pipe"],
      ...OWN_PROCESS_GROUP,
      shell: plan.shell,
      cwd: this._server.cwd,
      // Inherit the ambient environment so servers find node/python and the user's PATH,
      // then layer the per-server variables (API keys, workspace ids) on top.
      env: { ...process.env, ...this._server.env },
    });
    this._child = child;
    this._alive = true;
    this._stdout = "";
    this._stderr = "";
    this._stderrLine = "";
    this._stderrLogged = 0;
    logMcp(this._server, "info", `Starting ${[plan.command, ...plan.args].join(" ").slice(0, 300)}${this._server.cwd ? ` in ${this._server.cwd}` : ""}`);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this._onStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      // The first 4 KB is kept as failure context for the error message; every line goes to
      // the MCP log, since servers log freely to stderr and that is where a failure is explained.
      if (this._stderr.length < 4096) this._stderr += chunk.slice(0, 4096 - this._stderr.length);
      this._logStderr(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") this._missing = new McpMissingCommandError(command);
      this._die(this._missing ?? error, child);
    });
    child.on("exit", (code) => {
      // Behind cmd.exe a missing program is an ordinary exit whose reason is only in the text.
      const missing = this.info || code === 0 ? null : detectMissingCommand(this._stderr);
      if (missing) this._missing = new McpMissingCommandError(missing);
      this._die(this._missing ?? new Error(
        `MCP server process exited (${code}).${this._stderr.trim() ? ` Stderr: ${this._stderr.trim().slice(0, 400)}` : ""}`,
      ), child);
    });
  }

  private _stderrLine = "";
  private _stderrLogged = 0;
  /** Set when the server cannot start because a program it needs is not installed. */
  private _missing: McpMissingCommandError | undefined;

  private _logStderr(chunk: string): void {
    this._stderrLine += chunk;
    const lines = this._stderrLine.split(/\r?\n/);
    this._stderrLine = (lines.pop() ?? "").slice(-2000);
    for (const line of lines) {
      if (!line.trim()) continue;
      this._stderrLogged += 1;
      if (this._stderrLogged === MAX_LOGGED_STDERR_LINES + 1) logMcp(this._server, "info", "[stderr] further output is not logged for this process.");
      if (this._stderrLogged > MAX_LOGGED_STDERR_LINES) continue;
      logMcp(this._server, "info", `[stderr] ${line.slice(0, 500)}`);
    }
  }

  request(method: string, params: unknown, timeoutMs: number, options?: RequestOptions): Promise<unknown> {
    return this._request(method, this._withMeta(params), timeoutMs, options);
  }

  close(): void {
    this._alive = false;
    this._pending.rejectAll(new Error("MCP connection closed."));
    const child = this._child;
    this._child = undefined;
    if (!child) return;
    try { child.stdin.end(); } catch { /* already gone */ }
    // A server started through npx, uvx or a shim runs behind a wrapper, and killing only that
    // orphans the real server whenever it does not exit on stdin EOF — one more stray process per
    // idle close or settings change. Close the whole tree, as the shell runner does.
    killProcessTree(child, process.platform === "win32");
  }

  private async _request(method: string, params: unknown, timeoutMs: number, { signal, onProgress }: RequestOptions = {}): Promise<unknown> {
    if (!this._alive) throw this._missing ?? new Error("MCP server process is not running.");
    if (signal?.aborted) throw new Error("MCP request cancelled.");
    const id = nextRequestId();
    const cancelled = (reason: string): void => this._write(buildNotification("notifications/cancelled", this._withMeta({ requestId: id, reason })));
    const waiter = this._pending.add(id, timeoutMs, () => {
      if (!this.info) return; // still connecting: whoever opened this closes it
      // One slow tool is no reason to end the process and whatever it holds. A server that has
      // said nothing at all through two limits in a row is hung, and only a restart helps.
      if (++this._unanswered >= 2) this.close();
      else cancelled("The request timed out");
    }, onProgress);
    const onAbort = (): void => {
      cancelled("User requested cancellation");
      this._pending.cancel(id, new Error("MCP request cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    this._write(buildRequest(id, method, withProgressToken(method, params, id)));
    try {
      return resultOrThrow(await waiter, method);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private _write(message: OutgoingMessage): void {
    if (!this._child) return;
    try { this._child.stdin.write(`${JSON.stringify(message)}\n`); } catch { /* exit handler reports it */ }
  }

  private _onStdout(chunk: string): void {
    this._stdout += chunk;
    // Bound only the incomplete frame. Counting lifetime traffic killed every healthy,
    // long-lived server eventually, even when each response was tiny.
    if (Buffer.byteLength(this._stdout, "utf8") > MAX_MCP_RESPONSE_BYTES) {
      this._die(new Error("MCP process output exceeded the 10 MiB limit."));
      return;
    }
    let index: number;
    while ((index = this._stdout.indexOf("\n")) !== -1) {
      const line = this._stdout.slice(0, index).trim();
      this._stdout = this._stdout.slice(index + 1);
      if (!line) continue;
      const parsed = jsonParseOrNull(line);
      // Servers that print banners or logs to stdout are technically out of spec and common
      // in practice; a non-JSON line is skipped rather than treated as a protocol failure.
      if (parsed === null) continue;
      for (const frame of flattenFrames(parsed)) this._onMessage(frame);
    }
  }

  private _onMessage(message: unknown): void {
    this._unanswered = 0;
    if (isServerRequest(message)) {
      void answerServerRequest(this, this._server, message).then((answer) => this._write(answer));
      return;
    }
    if (isNotification(message)) {
      handleServerNotification(this, this._server, message);
      return;
    }
    if (message && typeof message === "object" && ("result" in message || "error" in message)) {
      this._pending.settle(message as JsonRpcResponseMessage);
    }
  }

  private _die(error: Error, child?: ChildProcessWithoutNullStreams): void {
    if (child && this._child !== child) return;
    if (!this._alive && !this._child) return;
    logMcp(this._server, "warn", error.message.slice(0, 600));
    this._alive = false;
    this._child = undefined;
    this._pending.rejectAll(error);
  }
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

async function readBodyBounded(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_MCP_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("MCP response exceeded the 10 MiB limit.");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_MCP_RESPONSE_BYTES) throw new Error("MCP response exceeded the 10 MiB limit.");
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    try { await reader.cancel(); } catch { /* best effort */ }
  }
}

/** Follow only same-origin redirects. Fetch's built-in redirect mode can carry arbitrary
 *  custom credential headers to a different origin; MCP endpoints are user-configured trust
 *  boundaries, so a redirect must not silently widen that boundary. */
async function fetchMcp(url: string, init: RequestInit): Promise<Response> {
  const origin = new URL(url).origin;
  let current = url;
  for (let redirects = 0; redirects <= 5; redirects++) {
    const response = await fetch(current, { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    const next = new URL(location, current);
    // A server behind a TLS proxy often does not know it is, and redirects to its own http:
    // address. Following it as https: stays on the same host and never sends anything in the clear.
    const from = new URL(url);
    if (from.protocol === "https:" && next.protocol === "http:" && next.hostname === from.hostname && !next.port) {
      next.protocol = "https:";
      next.port = from.port;
    }
    await response.body?.cancel().catch(() => undefined);
    if (next.origin !== origin) throw new Error(`MCP endpoint redirected to a different origin: ${next.origin}`);
    if ((init.method ?? "GET").toUpperCase() !== "GET" && ![307, 308].includes(response.status)) {
      throw new Error(`MCP endpoint redirected a POST with HTTP ${response.status}; use the canonical endpoint URL.`);
    }
    current = next.href;
  }
  throw new Error("MCP endpoint redirected too many times.");
}

/** Turn a non-2xx into the most actionable error we can: a 401 becomes an McpAuthError
 *  carrying the discovery pointer, everything else keeps the server's own message. */
async function httpFailure(response: Response, context: string): Promise<Error> {
  if (response.status === 401 || response.status === 403) {
    const header = response.headers.get("www-authenticate");
    const detail = response.status === 401 ? "requires authorization" : "refused the credentials supplied";
    await response.body?.cancel().catch(() => undefined);
    return new McpAuthError(`The MCP server ${detail} (HTTP ${response.status}).`, resourceMetadataUrlFrom(header), header ?? undefined, response.status);
  }
  const text = await readBodyBounded(response).catch(() => "");
  const parsed = jsonParseOrNull(text) as { error?: { message?: string } } | null;
  const message = parsed?.error?.message ?? text.slice(0, 300);
  return new McpHttpError(`${context} failed with HTTP ${response.status}${message ? `: ${message}` : ""}`, response.status);
}

// ── Streamable HTTP transport (2025-03-26 and later) ──────────────────────────

class StreamableHttpConnection implements McpConnection {
  readonly requests = new OpenRequests();
  private _sessionId: string | undefined;
  private _protocolVersion = LATEST_PROTOCOL_VERSION;
  private _alive = false;
  private _modern = false;
  private _endpoint: string;
  info!: McpInitializeResult;

  constructor(private readonly _server: NormalizedServer) {
    this._endpoint = _server.target;
  }

  get alive(): boolean { return this._alive; }
  get sessionId(): string | undefined { return this._sessionId; }
  get requiresToolCatalog(): boolean { return this._modern; }

  acceptsTool(tool: McpToolDescriptor): boolean {
    return !this._modern || toolHeaderMappings(tool) !== null;
  }

  toolCallHeaders(tool: McpToolDescriptor, args: Record<string, unknown>): Record<string, string> {
    if (!this._modern) return {};
    const mappings = toolHeaderMappings(tool);
    if (!mappings) return {};
    const headers: Record<string, string> = {};
    for (const mapping of mappings) {
      const value = valueAtPath(args, mapping.path);
      if (value === undefined || value === null) continue;
      if (mapping.type === "string" && typeof value !== "string") continue;
      if (mapping.type === "boolean" && typeof value !== "boolean") continue;
      if (mapping.type === "integer" && (typeof value !== "number" || !Number.isSafeInteger(value))) continue;
      headers[`Mcp-Param-${mapping.header}`] = encodeMcpHeaderValue(String(value));
    }
    return headers;
  }

  /** The address is used as it was written: `/mcp` and `/mcp/` are different resources to some
   *  servers. The other spelling is tried only when the one given leads nowhere. */
  async connect(): Promise<void> {
    try {
      await this._connect();
    } catch (error) {
      const other = this._endpoint.replace(/\/+$/, "");
      if (!(error instanceof TransportMismatchError) || other === this._endpoint || new URL(this._endpoint).pathname === "/") throw error;
      this._endpoint = other;
      await this._connect();
    }
  }

  private async _connect(): Promise<void> {
    try {
      const discovered = await this._exchange(
        "server/discover",
        withModernRequestMeta({}, this._server.client, LATEST_PROTOCOL_VERSION, !!elicitationHandler),
        Math.min(this._server.startupTimeoutMs, HTTP_PROBE_TIMEOUT_MS),
        "probe",
      );
      this.info = parseDiscoverResult(discovered);
      this._protocolVersion = this.info.protocolVersion;
      this._modern = true;
      this._alive = true;
      return;
    } catch (error) {
      // Authentication is independent of protocol era. Retrying a 401/403 through older
      // transports hides the actionable challenge and may contact the server twice.
      if (error instanceof McpAuthError) throw error;
    }
    await this._handshake();
  }

  private async _handshake(): Promise<void> {
    this._protocolVersion = "";
    this._sessionId = undefined;
    const raw = await this._exchange(
      "initialize",
      buildInitializeParams(this._server.client, undefined, !!elicitationHandler),
      this._server.startupTimeoutMs,
      "handshake",
    );
    this.info = parseInitializeResult(raw);
    this._protocolVersion = this.info.protocolVersion;
    this._alive = true;
    // Best effort: a server that rejects the notification still works for requests, and
    // failing the connection over it would be worse than the mild spec deviation.
    await this._tell(buildNotification("notifications/initialized"));
  }

  /** Send something that gets no answer worth waiting for. */
  private async _tell(message: OutgoingMessage): Promise<void> {
    try {
      const response = await this._send("POST", AbortSignal.timeout(DEFAULT_TIMEOUT_MS), message);
      await response.body?.cancel();
    } catch { /* the request it belongs to reports what is wrong */ }
  }

  async request(
    method: string,
    params: unknown,
    timeoutMs: number,
    options?: RequestOptions,
  ): Promise<unknown> {
    const wire = this._modern ? withModernRequestMeta(params, this._server.client, this._protocolVersion, !!elicitationHandler) : params;
    try {
      return await this._exchange(method, wire, timeoutMs, "request", options);
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      // The server refused the request because it does not know the session, so nothing ran and
      // it is safe to send again on a new one.
      logMcp(this._server, "info", "The server has forgotten this session. Starting a new one.");
      try { await this._handshake(); } catch (failure) { this._alive = false; throw failure; }
      return await this._exchange(method, wire, timeoutMs, "request", options);
    }
  }

  close(): void {
    if (!this._alive) return;
    this._alive = false;
    const sessionId = this._sessionId;
    this._sessionId = undefined;
    // Explicit teardown so the server can release the session; failure is unremarkable
    // (the spec makes DELETE optional and many servers answer 405).
    if (!sessionId) return;
    void fetchMcp(this._endpoint, {
      method: "DELETE",
      headers: buildHttpHeaders(this._server, { "Mcp-Session-Id": sessionId, "MCP-Protocol-Version": this._protocolVersion }),
    }).then((response) => response.body?.cancel().catch(() => undefined)).catch(() => undefined);
  }

  /** One request and its answer, all under one time limit: sending it, and reading what comes back. */
  private async _exchange(
    method: string,
    params: unknown,
    timeoutMs: number,
    kind: "probe" | "handshake" | "request",
    { signal, headers, onProgress }: RequestOptions = {},
  ): Promise<unknown> {
    const id = nextRequestId();
    const controller = new AbortController();
    let timedOut = false;
    const done = this.requests.open(id, timeoutMs, () => { timedOut = true; controller.abort(); }, onProgress);
    const abort = (): void => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      const response = await this._send("POST", controller.signal, buildRequest(id, method, withProgressToken(method, params, id)), headers);
      return await this._readAnswer(response, id, method, kind, controller.signal);
    } catch (error) {
      if (!signal?.aborted && !timedOut) throw error;
      // Dropping the connection is how the current protocol cancels; the older one wants to be told.
      if (kind === "request" && !this._modern) {
        void this._tell(buildNotification("notifications/cancelled", { requestId: id, reason: timedOut ? "The request timed out" : "User requested cancellation" }));
      }
      throw signal?.aborted ? new Error("MCP request cancelled.") : new McpTimeoutError(timeoutMs);
    } finally {
      done();
      signal?.removeEventListener("abort", abort);
    }
  }

  private async _readAnswer(response: Response, id: number, method: string, kind: "probe" | "handshake" | "request", signal: AbortSignal): Promise<unknown> {
    if (kind === "handshake") {
      const sessionId = response.headers.get("mcp-session-id");
      if (sessionId) this._sessionId = sessionId;
    }

    if (response.status === 202) {
      await response.body?.cancel().catch(() => undefined);
      // Streamable HTTP allows 202 only for a POST that carried no request. Getting one for
      // a request means the server is acknowledging it and intends to answer somewhere else
      // — which is precisely how the legacy transport behaves, so treat it as a mismatch
      // rather than a dead end.
      if (kind === "probe") throw new ModernProtocolUnavailableError(`Server acknowledged ${method} without answering it.`);
      if (kind === "handshake") throw new TransportMismatchError(`Server acknowledged ${method} without answering it.`);
      throw new Error(`${method} was accepted but produced no response.`);
    }
    if (!response.ok) {
      if (kind === "handshake" && (response.status === 404 || response.status === 405 || response.status === 501)) {
        await response.body?.cancel().catch(() => undefined);
        throw new TransportMismatchError(`Server does not accept Streamable HTTP POSTs (HTTP ${response.status}).`);
      }
      const failure = await httpFailure(response, method);
      if (kind === "probe" && (response.status === 400 || response.status === 404 || response.status === 405 || response.status === 501)) {
        throw new ModernProtocolUnavailableError(failure.message);
      }
      // 404 is what the protocol says for a session the server has forgotten; several servers
      // answer 400 with a message about it instead.
      if (kind === "request" && this._sessionId && (response.status === 404 || (response.status === 400 && /session/i.test(failure.message)))) {
        throw new SessionExpiredError(failure.message);
      }
      throw failure;
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream")) return this._readFromStream(response, id, method, signal);

    const text = await readBodyBounded(response);
    const parsed = jsonParseOrNull(text);
    if (parsed === null) {
      if (kind === "probe") throw new ModernProtocolUnavailableError(`Server answered ${method} with a non-JSON body.`);
      if (kind === "handshake") throw new TransportMismatchError(`Server answered ${method} with a non-JSON body.`);
      throw new Error(`${method} returned a non-JSON response: ${text.slice(0, 200)}`);
    }
    for (const frame of flattenFrames(parsed)) {
      if (isResponseFor(frame, id)) {
        try { return resultOrThrow(frame, method); }
        catch (error) {
          if (kind === "probe") throw new ModernProtocolUnavailableError(error instanceof Error ? error.message : String(error));
          throw error;
        }
      }
    }
    throw new Error(`${method} returned no matching response frame.`);
  }

  /**
   * Read the event stream until our response arrives, answering any server request that shows up on
   * the way (those travel on the same stream).
   *
   * A server may end the stream early on a long job and expect the client to come back for the
   * rest, naming the last event it saw (2025-11-25). That is only offered by a stream whose events
   * carry ids; without one, an early end is a failure.
   */
  private async _readFromStream(first: Response, id: number, method: string, signal: AbortSignal): Promise<unknown> {
    let response = first;
    let lastEventId: string | undefined;
    let retryMs = 1000;
    let empty = 0;
    for (;;) {
      if (!response.body) throw new Error(`${method} returned an empty event stream.`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      let received = 0;
      let anything = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          const events = done ? parser.flush() : parser.push(decoder.decode(value, { stream: true }));
          if (!done) {
            received += value.byteLength;
            if (received > MAX_MCP_RESPONSE_BYTES) throw new Error("MCP response exceeded the 10 MiB limit.");
          }
          for (const event of events) {
            if (event.id) { anything ||= event.id !== lastEventId; lastEventId = event.id; }
            if (event.retry !== undefined) retryMs = Math.min(event.retry, 30_000);
            if (!event.data || event.data === "[DONE]") continue;
            const parsed = jsonParseOrNull(event.data);
            if (parsed === null) continue;
            for (const frame of flattenFrames(parsed)) {
              if (isResponseFor(frame, id)) return resultOrThrow(frame, method);
              if (isServerRequest(frame)) void answerServerRequest(this, this._server, frame).then((answer) => this._tell(answer));
              else if (isNotification(frame)) handleServerNotification(this, this._server, frame);
            }
          }
          if (done) break;
        }
      } finally {
        try { await reader.cancel(); } catch { /* best effort */ }
      }
      empty = anything ? 0 : empty + 1;
      if (this._modern || !lastEventId || empty > MAX_STREAM_RESUMES) throw new Error(`${method} stream closed before a response arrived.`);
      await pause(retryMs, signal);
      response = await this._send("GET", signal, undefined, { "Last-Event-ID": lastEventId });
      if (!response.ok) throw await httpFailure(response, `Resuming ${method}`);
    }
  }

  private _send(verb: "GET" | "POST", signal: AbortSignal, message?: OutgoingMessage, headers?: Record<string, string>): Promise<Response> {
    const extra: Record<string, string> = {};
    if (this._sessionId) extra["Mcp-Session-Id"] = this._sessionId;
    // Required from 2025-06-18 on, and harmless to older servers, which ignore it.
    if (this._protocolVersion) extra["MCP-Protocol-Version"] = this._protocolVersion;
    if (message && "method" in message && this._protocolVersion === LATEST_PROTOCOL_VERSION) {
      extra["Mcp-Method"] = message.method;
      const params = message.params && typeof message.params === "object" ? message.params as Record<string, unknown> : {};
      const name = params["name"] ?? params["uri"];
      if (typeof name === "string" && ["tools/call", "resources/read", "prompts/get"].includes(message.method)) {
        extra["Mcp-Name"] = encodeMcpHeaderValue(name);
      }
    }
    if (verb === "GET") extra["Accept"] = "text/event-stream";
    return fetchMcp(this._endpoint, {
      method: verb,
      headers: buildHttpHeaders(this._server, { ...extra, ...headers }),
      ...(message ? { body: JSON.stringify(message) } : {}),
      signal,
    });
  }
}

// ── Legacy HTTP+SSE transport (2024-11-05) ────────────────────────────────────

/**
 * The original two-channel transport: a GET stream that stays open for every response, and
 * POSTs to whatever endpoint its first `endpoint` event names.
 *
 * Still worth carrying — a large share of deployed servers, including several hosted ones,
 * never moved off it, and to a user "my server does not work" is the same complaint either
 * way.
 */
class LegacySseConnection implements McpConnection {
  readonly requests = new OpenRequests();
  private readonly _pending = new PendingRegistry(this.requests);
  private _postUrl: string | undefined;
  private _reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  private _controller: AbortController | undefined;
  private _alive = false;
  info!: McpInitializeResult;

  constructor(private readonly _server: NormalizedServer) {}

  get alive(): boolean { return this._alive; }

  async connect(): Promise<void> {
    const base = new URL(this._server.target);
    this._controller = new AbortController();
    const response = await fetchMcp(this._server.target, {
      method: "GET",
      headers: { ...buildHttpHeaders(this._server), Accept: "text/event-stream" },
      signal: this._controller.signal,
    });
    if (!response.ok) throw await httpFailure(response, "SSE handshake");
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/event-stream") || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Server did not open an event stream.");
    }

    this._reader = response.body.getReader();
    const endpointReady = this._pump(base);
    // The race below is what reports a stream failure; this keeps the loser of that race
    // from surfacing as an unhandled rejection.
    endpointReady.catch(() => undefined);
    this._alive = true;

    // The POST endpoint has to arrive before anything can be sent, and a server that never
    // sends it is broken in a way worth reporting quickly rather than hanging on.
    let endpointTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      endpointTimer = setTimeout(() => reject(new Error("Server never announced its message endpoint.")), this._server.startupTimeoutMs);
    });
    timeout.catch(() => undefined);
    try {
      await Promise.race([endpointReady, timeout]);
    } finally {
      if (endpointTimer) clearTimeout(endpointTimer);
    }

    const raw = await this._request("initialize", buildInitializeParams(this._server.client, undefined, !!elicitationHandler), this._server.startupTimeoutMs);
    this.info = parseInitializeResult(raw);
    await this._send(buildNotification("notifications/initialized")).catch(() => undefined);
  }

  request(method: string, params: unknown, timeoutMs: number, options?: RequestOptions): Promise<unknown> {
    return this._request(method, params, timeoutMs, options);
  }

  close(): void {
    this._alive = false;
    this._pending.rejectAll(new Error("MCP connection closed."));
    try { this._controller?.abort(); } catch { /* best effort */ }
    void this._reader?.cancel().catch(() => undefined);
    this._reader = undefined;
    this._controller = undefined;
  }

  private async _request(method: string, params: unknown, timeoutMs: number, { signal, onProgress }: RequestOptions = {}): Promise<unknown> {
    if (!this._alive) throw new Error("MCP connection is closed.");
    if (signal?.aborted) throw new Error("MCP request cancelled.");
    const id = nextRequestId();
    const cancelled = (reason: string): void => {
      void this._send(buildNotification("notifications/cancelled", { requestId: id, reason })).catch(() => undefined);
    };
    const waiter = this._pending.add(id, timeoutMs, () => cancelled("The request timed out"), onProgress);
    // Sending can fail first, and then nobody is left to hear this one.
    waiter.catch(() => undefined);
    const onAbort = (): void => {
      cancelled("User requested cancellation");
      this._pending.cancel(id, new Error("MCP request cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    try {
      await this._send(buildRequest(id, method, withProgressToken(method, params, id)));
      return resultOrThrow(await waiter, method);
    } catch (error) {
      this._pending.cancel(id, error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private async _send(message: OutgoingMessage): Promise<void> {
    if (!this._postUrl) throw new Error("MCP message endpoint is not available.");
    const response = await fetchMcp(this._postUrl, {
      method: "POST",
      headers: buildHttpHeaders(this._server),
      body: JSON.stringify(message),
      signal: this._controller?.signal,
    });
    // 202 is the expected answer; the real reply comes back on the GET stream.
    if (!response.ok) throw await httpFailure(response, "MCP POST");
    await response.body?.cancel().catch(() => undefined);
  }

  /** Consume the event stream for the connection's lifetime. Resolves as soon as the POST
   *  endpoint is known; keeps running afterwards to route responses. */
  private _pump(base: URL): Promise<void> {
    return new Promise<void>((resolveEndpoint, rejectEndpoint) => {
      const parser = new SseParser();
      const decoder = new TextDecoder();
      const loop = async (): Promise<void> => {
        const reader = this._reader;
        if (!reader) return;
        for (;;) {
          const { done, value } = await reader.read();
          const events = done ? parser.flush() : parser.push(decoder.decode(value, { stream: true }));
          if (parser.bufferedLength > MAX_MCP_RESPONSE_BYTES) {
            throw new Error("MCP response exceeded the 10 MiB limit.");
          }
          for (const event of events) {
            if (event.event === "endpoint") {
              const endpoint = new URL(event.data.trim(), base);
              // A redirected message endpoint would send this connection's credentials to
              // another host; the same-origin check is what stops that.
              if (endpoint.origin !== base.origin) {
                rejectEndpoint(new Error(`MCP endpoint origin mismatch: ${endpoint.origin}`));
                return;
              }
              this._postUrl = endpoint.href;
              resolveEndpoint();
              continue;
            }
            if (!event.data || event.data === "[DONE]") continue;
            const parsed = jsonParseOrNull(event.data);
            if (parsed === null) continue;
            for (const frame of flattenFrames(parsed)) {
              if (isServerRequest(frame)) {
                void answerServerRequest(this, this._server, frame).then((answer) => this._send(answer)).catch(() => undefined);
              } else if (isNotification(frame)) {
                handleServerNotification(this, this._server, frame);
              } else if (frame && typeof frame === "object" && ("result" in frame || "error" in frame)) {
                this._pending.settle(frame as JsonRpcResponseMessage);
              }
            }
          }
          if (done) break;
        }
        this._alive = false;
        this._pending.rejectAll(new Error("MCP event stream closed."));
      };
      loop().catch((error: unknown) => {
        const wrapped = error instanceof Error ? error : new Error(String(error));
        this._alive = false;
        this._pending.rejectAll(wrapped);
        rejectEndpoint(wrapped);
      });
    });
  }
}

// ── Connection pool ───────────────────────────────────────────────────────────

let requestCounter = 0;
function nextRequestId(): number {
  requestCounter += 1;
  return requestCounter;
}

interface PoolEntry {
  connection: McpConnection;
  keepAlive: boolean;
  fingerprint: string;
  timer: ReturnType<typeof setTimeout>;
}

const pool = new Map<string, PoolEntry>();
/** Connections under construction, so two concurrent tool calls to a cold server share one
 *  handshake instead of racing to spawn two processes. */
const connecting = new Map<string, { fingerprint: string; promise: Promise<McpConnection>; generation: number }>();
let poolGeneration = 0;

/** Credentials and launch parameters are part of a connection's identity: when the user
 *  re-authorizes or edits an env var, the cached connection is stale and must be replaced
 *  rather than silently reused with the old token. */
function connectionFingerprint(server: NormalizedServer): string {
  return JSON.stringify([
    server.target, server.args, server.apiKey, server.headers, server.env, server.cwd, server.transport,
    server.roots, server.client,
  ]);
}

function poolKey(server: McpServer, normalized: NormalizedServer): string {
  return server.id ? `id:${server.id}` : `target:${normalized.target}`;
}

function touch(key: string, entry: PoolEntry): void {
  clearTimeout(entry.timer);
  if (entry.keepAlive) return;
  entry.timer = setTimeout(() => {
    // A call that has been running all this time is the opposite of idle.
    if (entry.connection.requests.busy) { touch(key, entry); return; }
    pool.delete(key);
    entry.connection.close();
  }, IDLE_CONNECTION_MS);
  // An idle sweep should never hold the host process alive on its own.
  (entry.timer as unknown as { unref?: () => void }).unref?.();
}

/** Connect, trying once more when the host has since found where the missing command lives. */
async function openConnection(server: NormalizedServer): Promise<McpConnection> {
  try {
    return await openOnce(server);
  } catch (error) {
    if (!(error instanceof McpMissingCommandError) || !await server.onCommandMissing?.().catch(() => false)) throw error;
    return openOnce(server);
  }
}

async function openOnce(server: NormalizedServer): Promise<McpConnection> {
  if (!server.isHttp) {
    const connection = new StdioConnection(server);
    // A handshake that fails after the spawn leaves a live child process behind unless the
    // failure path tears it down explicitly.
    try { await connection.connect(); } catch (error) { connection.close(); throw error; }
    return connection;
  }
  if (server.transport === "sse") {
    const legacy = new LegacySseConnection(server);
    try { await legacy.connect(); } catch (error) { legacy.close(); throw error; }
    return legacy;
  }

  const streamable = new StreamableHttpConnection(server);
  try {
    await streamable.connect();
    return streamable;
  } catch (error) {
    streamable.close();
    // An explicit transport choice is honoured, and an auth challenge means the transport was
    // right and the credentials were not — retrying on the legacy pair would only produce a
    // second, more confusing 401.
    if (server.transport === "http" || error instanceof McpAuthError) throw error;
    const retryable = error instanceof TransportMismatchError
      || (error instanceof Error && /HTTP (404|405|501)/.test(error.message));
    if (!retryable) throw error;
    const legacy = new LegacySseConnection(server);
    try {
      await legacy.connect();
      return legacy;
    } catch (legacyError) {
      legacy.close();
      // Report the Streamable HTTP failure: it is the transport the user's server almost
      // certainly meant to speak, so its error is the one worth acting on.
      throw legacyError instanceof McpAuthError ? legacyError : error;
    }
  }
}

async function acquire(server: McpServer): Promise<{ connection: McpConnection; normalized: NormalizedServer }> {
  const normalized = normalizeServer(server);
  if (!normalized.target) throw new Error("Missing MCP URL or command.");
  const key = poolKey(server, normalized);
  const fingerprint = connectionFingerprint(normalized);

  const existing = pool.get(key);
  if (existing) {
    if (existing.connection.alive && existing.fingerprint === fingerprint) {
      existing.keepAlive = normalized.keepAlive;
      touch(key, existing);
      return { connection: existing.connection, normalized };
    }
    clearTimeout(existing.timer);
    pool.delete(key);
    existing.connection.close();
  }

  const inFlight = connecting.get(key);
  if (inFlight) {
    try { await inFlight.promise; } catch { /* the fresh attempt below reports its own result */ }
    // Configuration may have changed while the old target/credential was handshaking. Never
    // hand that connection to the new descriptor; re-enter through the fingerprint check.
    return acquire(server);
  }

  const attempt = openConnection(normalized);
  const generation = poolGeneration;
  const pending = { fingerprint, promise: attempt, generation };
  connecting.set(key, pending);
  try {
    let connection: McpConnection;
    try {
      connection = await attempt;
    } catch (error) {
      logMcp(normalized, "error", `Could not connect: ${error instanceof Error ? error.message : String(error)}`.slice(0, 800));
      throw error;
    }
    const transport = connection instanceof StdioConnection ? "stdio"
      : connection instanceof LegacySseConnection ? "HTTP+SSE (2024-11-05)" : "Streamable HTTP";
    const identity = connection.info.serverInfo.name ? `, server ${connection.info.serverInfo.name}${connection.info.serverInfo.version ? ` ${connection.info.serverInfo.version}` : ""}` : "";
    logMcp(normalized, "info", `Connected over ${transport}, protocol ${connection.info.protocolVersion}${identity}.`);
    if (generation !== poolGeneration) {
      connection.close();
      throw new Error("MCP connection was closed while it was opening.");
    }
    const entry: PoolEntry = { connection, keepAlive: normalized.keepAlive, fingerprint, timer: setTimeout(() => undefined, 0) };
    pool.set(key, entry);
    touch(key, entry);
    return { connection, normalized };
  } finally {
    if (connecting.get(key) === pending) connecting.delete(key);
  }
}

/** Drop a connection after a failure so the next call reconnects instead of reusing a
 *  half-dead session. */
function evict(server: McpServer): void {
  const normalized = normalizeServer(server);
  const key = poolKey(server, normalized);
  const entry = pool.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  pool.delete(key);
  entry.connection.close();
}

/** Close every pooled connection — extension deactivation, and after settings changes that
 *  invalidate the whole set. */
export function closeMcpConnections(): void {
  poolGeneration += 1;
  for (const [, entry] of pool) {
    clearTimeout(entry.timer);
    entry.connection.close();
  }
  pool.clear();
}

// ── Result shaping ────────────────────────────────────────────────────────────

export interface McpFailure {
  ok: false;
  error: string;
  /** Set when the failure was a 401/403: the host uses it to start (or re-run) the OAuth
   *  flow rather than reporting an unrecoverable error. */
  authRequired?: boolean;
  authChallenge?: { resourceMetadataUrl?: string; wwwAuthenticate?: string; status: number };
}

/** Run one operation, renewing a refused token once. A 401 means the server did nothing, so the
 *  operation is safe to repeat. */
async function withConnection<T>(server: McpServer, work: (connection: McpConnection, normalized: NormalizedServer) => Promise<T>): Promise<T> {
  const attempt = async (descriptor: McpServer): Promise<T> => {
    const { connection, normalized } = await acquire(descriptor);
    return work(connection, normalized);
  };
  try {
    return await attempt(server);
  } catch (error) {
    if (!(error instanceof McpAuthError)) throw error;
    const token = error.status === 401 ? await server.refreshAuth?.().catch(() => undefined) : undefined;
    if (token && token !== server.apiKey) {
      try { return await attempt({ ...server, apiKey: token }); }
      catch (again) {
        if (again instanceof McpAuthError) server.onAuthRequired?.();
        throw again;
      }
    }
    server.onAuthRequired?.();
    throw error;
  }
}

/**
 * Send a request and settle whatever the server needs from the user before it answers.
 *
 * Servers of the current protocol answer with a list of what is missing, and expect the same
 * request again with it filled in. One of the previous revision fails with a code of its own when a
 * page has to be visited first. (Older servers ask while the request is open; see answerServerRequest.)
 */
async function requestAnswered(
  connection: McpConnection, server: NormalizedServer, method: string, params: Record<string, unknown>, timeoutMs: number, options: RequestOptions = {},
): Promise<unknown> {
  let extra: Record<string, unknown> = {};
  for (let round = 0; round < MAX_INPUT_ROUNDS; round++) {
    let raw: unknown;
    try {
      raw = await connection.request(method, { ...params, ...extra }, timeoutMs, options);
    } catch (error) {
      const pages = error instanceof McpRpcError && error.code === URL_ELICITATION_REQUIRED ? (error.data as { elicitations?: unknown } | undefined)?.elicitations : undefined;
      if (!elicitationHandler || !Array.isArray(pages) || !pages.length) throw error;
      for (const page of pages) {
        const answer = await askUser(server, { ...(page as object), mode: "url" }, options.signal ?? new AbortController().signal);
        if (answer.action !== "accept") throw new Error("The server needs the user to visit a page first, and they did not.");
      }
      continue;
    }
    const result = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    if (result["resultType"] !== "input_required") return raw;
    const responses: Record<string, unknown> = {};
    for (const [key, value] of Object.entries((result["inputRequests"] ?? {}) as Record<string, { method?: unknown; params?: unknown }>)) {
      if (value?.method === "elicitation/create" && elicitationHandler) {
        responses[key] = await askUser(server, value.params, options.signal ?? new AbortController().signal);
      } else {
        const answer = await answerServerRequest(connection, server, { jsonrpc: "2.0", id: key, method: String(value?.method) });
        if (answer.error) throw new Error(`The server asked for "${String(value?.method)}", which Blacksite does not support.`);
        responses[key] = answer.result;
      }
    }
    if (options.signal?.aborted) throw new Error("MCP request cancelled.");
    const asked = Object.keys(responses).length > 0;
    // With nothing to fill in, the server is only asking to be tried again later.
    if (!asked) await pause(Math.min(1000 * 2 ** round, 10_000), options.signal);
    extra = {
      ...(asked ? { inputResponses: responses } : {}),
      ...(typeof result["requestState"] === "string" ? { requestState: result["requestState"] } : {}),
    };
  }
  throw new Error(`The server kept asking for more input to ${method}.`);
}

function failure(error: unknown, server?: McpServer): McpFailure {
  if (error instanceof McpAuthError) {
    return {
      ok: false,
      error: error.message,
      authRequired: true,
      authChallenge: {
        resourceMetadataUrl: error.resourceMetadataUrl,
        wwwAuthenticate: error.wwwAuthenticate,
        status: error.status,
      },
    };
  }
  return { ok: false, error: maskSecrets(error instanceof Error ? error.message : String(error), server?.secrets) };
}

/**
 * Replace oversized inline base64 with a description of what was there.
 *
 * A screenshot tool answering with a 3 MB data URL would otherwise land verbatim in the
 * conversation, costing an enormous number of tokens to convey nothing the model can read.
 * The surrounding structure is preserved so the model still learns an image came back.
 */
function redactLargeBlobs(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((entry) => redactLargeBlobs(entry, depth + 1));
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    if ((key === "data" || key === "blob") && typeof entry === "string" && entry.length > MAX_INLINE_BLOB_CHARS) {
      const kind = typeof source["mimeType"] === "string" ? source["mimeType"] : "binary";
      out[key] = `[${kind} payload omitted — ${Math.round(entry.length / 1024)} KB]`;
      continue;
    }
    out[key] = redactLargeBlobs(entry, depth + 1);
  }
  return out;
}

export interface McpImage { mimeType: string; data: string }
/** Any other file a result carried: a sound, a video, a 3D model. */
export interface McpFile { mimeType: string; data: string }

/**
 * Files in a result, taken out before redaction: pictures for the host to show the model, and the
 * rest for it to save, since a model can do nothing with their bytes and everything with a path.
 *
 * Redaction alone left a screenshot or design server effectively blind: the model saw only
 * "[image/png payload omitted]". Images are carried beside the redacted content instead, and the
 * host turns them into real vision blocks (or a fallback description) the way it does for
 * browser screenshots. Covers plain image blocks and embedded image resources.
 */
function collectFiles(content: unknown): { images?: McpImage[]; files?: McpFile[] } {
  if (!Array.isArray(content)) return {};
  const images: McpImage[] = [];
  const files: McpFile[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    const source = b["type"] === "image" || b["type"] === "audio" ? b
      : (b["type"] === "resource" && b["resource"] && typeof b["resource"] === "object") ? b["resource"] as Record<string, unknown>
        : typeof b["blob"] === "string" ? b
          : undefined;
    if (!source) continue;
    const mimeType = typeof source["mimeType"] === "string" ? source["mimeType"] : "";
    const data = typeof source["data"] === "string" ? source["data"] : typeof source["blob"] === "string" ? source["blob"] : "";
    if (!mimeType || !data) continue;
    if (/^image\//i.test(mimeType)) {
      if (images.length < MAX_RESULT_IMAGES && data.length <= MAX_RESULT_IMAGE_CHARS) images.push({ mimeType, data });
    } else if (files.length < MAX_RESULT_FILES && data.length <= MAX_RESULT_FILE_CHARS) files.push({ mimeType, data });
  }
  return { ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
}

/** Flatten `content` blocks into the text an agent can actually reason over. */
function summarizeContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b["type"] === "text" && typeof b["text"] === "string") parts.push(b["text"]);
    else if (b["type"] === "resource_link" && typeof b["uri"] === "string") parts.push(`[resource] ${b["uri"]}`);
    else if (typeof b["type"] === "string") parts.push(`[${b["type"]}]`);
  }
  return parts.join("\n").trim();
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface McpServerSummary {
  name: string;
  version?: string;
  protocolVersion: string;
  /** False when the server named a protocol revision this client does not implement. It
   *  still works; the panel surfaces it so an odd failure has an explanation. */
  protocolSupported: boolean;
  capabilities: string[];
  instructions?: string;
}

export interface McpToolListResult {
  ok: true;
  server: McpServerSummary;
  tools: McpToolDescriptor[];
}

function summarize(info: McpInitializeResult): McpServerSummary {
  return {
    name: info.serverInfo.title || info.serverInfo.name || "MCP server",
    version: info.serverInfo.version,
    protocolVersion: info.protocolVersion,
    protocolSupported: info.protocolVersionKnown,
    capabilities: Object.keys(info.capabilities ?? {}),
    instructions: info.instructions,
  };
}

const connectionToolCatalogs = new WeakMap<McpConnection, Map<string, McpToolDescriptor>>();

async function fetchAllTools(connection: McpConnection, timeoutMs: number): Promise<McpToolDescriptor[]> {
  const tools: McpToolDescriptor[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const raw = await connection.request("tools/list", cursor ? { cursor } : {}, timeoutMs);
    const parsed = parseToolsPage(raw);
    for (const tool of parsed.tools) {
      if (connection.acceptsTool && !connection.acceptsTool(tool)) continue;
      // A server that returns the same cursor twice would otherwise duplicate its catalog.
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      tools.push(tool);
    }
    if (!parsed.nextCursor || parsed.nextCursor === cursor) break;
    cursor = parsed.nextCursor;
  }
  connectionToolCatalogs.set(connection, new Map(tools.map((tool) => [tool.name, tool])));
  return tools;
}

/**
 * The full, unfiltered inventory — for the MCP panel's tool list only.
 *
 * The person configuring a server has to see every tool it offers to decide which ones the
 * agent may have. This is deliberately a separate entry point from listMcpTools so that the
 * agent-facing path cannot reach an unfiltered listing by passing a flag.
 */
export async function discoverMcpTools(server: McpServer): Promise<McpToolListResult | McpFailure> {
  try {
    return await withConnection(server, async (connection, normalized) => {
      const tools = await fetchAllTools(connection, normalized.startupTimeoutMs);
      return { ok: true as const, server: summarize(connection.info), tools };
    });
  } catch (error) {
    if (!connectionSurvives(error)) evict(server);
    return failure(error, server);
  }
}

/** Handshake only — the panel's "test connection" affordance. */
export async function pingMcpServer(server: McpServer): Promise<{ ok: true; server: McpServerSummary } | McpFailure> {
  try {
    return await withConnection(server, async (connection) => ({ ok: true as const, server: summarize(connection.info) }));
  } catch (error) {
    evict(server);
    return failure(error, server);
  }
}

/** Agent-facing listing: withheld tools are absent, not marked. */
export async function listMcpTools(server: McpServer): Promise<McpToolListResult | McpFailure> {
  const discovered = await discoverMcpTools(server);
  if (!discovered.ok) return discovered;
  return { ...discovered, tools: filterToolsByPolicy(discovered.tools, server.toolPolicy) };
}

export interface McpToolCallResult {
  ok: boolean;
  error?: string;
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  /** Images from the result, for the host to attach as vision input. Never sent back as text. */
  images?: McpImage[];
  files?: McpFile[];
}

export async function callMcpTool(
  server: McpServer,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  /** Called with the server's progress reports, in words. */
  onProgress?: (text: string) => void,
): Promise<McpToolCallResult | McpFailure> {
  // Checked before the connection is opened: a withheld tool must not produce so much as a
  // timing difference that distinguishes it from a name the server never had.
  if (!isToolAllowed(toolName, server.toolPolicy)) return unknownToolError(toolName);

  const started = Date.now();
  const normalized = normalizeServer(server);
  try {
    const raw = await withConnection(server, async (connection) => {
      let tool: McpToolDescriptor | undefined;
      if (connection.requiresToolCatalog) {
        let catalog = connectionToolCatalogs.get(connection);
        if (!catalog) {
          await fetchAllTools(connection, normalized.startupTimeoutMs);
          catalog = connectionToolCatalogs.get(connection);
        }
        tool = catalog?.get(toolName);
        if (!tool) return undefined;
      }
      return await requestAnswered(connection, normalized, "tools/call", { name: toolName, arguments: args }, normalized.timeoutMs ?? TOOL_CALL_TIMEOUT_MS, {
        signal, onProgress, headers: tool && connection.toolCallHeaders ? connection.toolCallHeaders(tool, args) : undefined,
      }) ?? {};
    });
    if (raw === undefined) return unknownToolError(toolName);
    const result = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const attached = collectFiles(result["content"]);
    const { images = [] } = attached;
    const content = redactLargeBlobs(result["content"]);
    const isError = result["isError"] === true;
    const text = summarizeContent(content);
    logMcp(normalized, isError ? "warn" : "info", `tools/call ${toolName} → ${isError ? "tool error" : "ok"} in ${Date.now() - started} ms${images.length ? `, ${images.length} image${images.length === 1 ? "" : "s"}` : ""}`);
    if (isError) {
      return { ok: false, isError: true, error: text || "The MCP tool reported an error.", content };
    }
    return {
      ok: true,
      content,
      structuredContent: result["structuredContent"] !== undefined ? redactLargeBlobs(result["structuredContent"]) : undefined,
      ...attached,
    };
  } catch (error) {
    logMcp(normalized, signal?.aborted ? "info" : "error", `tools/call ${toolName} → ${signal?.aborted ? "cancelled" : `failed after ${Date.now() - started} ms: ${error instanceof Error ? error.message : String(error)}`}`.slice(0, 800));
    // Cancelling, running out of time and an error the server itself reported all leave a healthy
    // connection. Dropping it restarted the server, and with it an open browser page or session.
    if (!signal?.aborted && !connectionSurvives(error)) evict(server);
    const failed = failure(error, server);
    return error instanceof McpTimeoutError
      ? { ...failed, error: `${failed.error} If this tool needs longer, the user can raise the server's time limit in Blacksite: Manage MCP Servers.` }
      : failed;
  }
}

// ── Resources and prompts ─────────────────────────────────────────────────────

export interface McpResourceDescriptor {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

export interface McpResourceTemplate {
  uriTemplate: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptDescriptor {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function supportsCapability(connection: McpConnection, capability: string): boolean {
  return Object.prototype.hasOwnProperty.call(connection.info.capabilities ?? {}, capability);
}

/** Every page of a cursor-paginated list, bounded like tools/list. */
async function fetchAllPages<T>(
  connection: McpConnection,
  method: string,
  key: string,
  normalize: (raw: unknown) => T | null,
  timeoutMs: number,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const raw = await connection.request(method, cursor ? { cursor } : {}, timeoutMs);
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    for (const entry of Array.isArray(r[key]) ? r[key] as unknown[] : []) {
      const item = normalize(entry);
      if (item) items.push(item);
    }
    const next = typeof r["nextCursor"] === "string" && r["nextCursor"] ? r["nextCursor"] : undefined;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return items;
}

function normalizeResource(raw: unknown): McpResourceDescriptor | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const uri = optionalString(r["uri"]);
  if (!uri) return null;
  return {
    uri,
    name: optionalString(r["name"]),
    title: optionalString(r["title"]),
    description: optionalString(r["description"]),
    mimeType: optionalString(r["mimeType"]),
    size: typeof r["size"] === "number" ? r["size"] : undefined,
  };
}

function normalizeTemplate(raw: unknown): McpResourceTemplate | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const uriTemplate = optionalString(r["uriTemplate"]);
  if (!uriTemplate) return null;
  return {
    uriTemplate,
    name: optionalString(r["name"]),
    title: optionalString(r["title"]),
    description: optionalString(r["description"]),
    mimeType: optionalString(r["mimeType"]),
  };
}

function normalizePrompt(raw: unknown): McpPromptDescriptor | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const name = optionalString(p["name"]);
  if (!name) return null;
  const args = Array.isArray(p["arguments"])
    ? (p["arguments"] as unknown[]).flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const a = entry as Record<string, unknown>;
      const argName = optionalString(a["name"]);
      return argName ? [{ name: argName, description: optionalString(a["description"]), required: a["required"] === true }] : [];
    })
    : undefined;
  return { name, title: optionalString(p["title"]), description: optionalString(p["description"]), arguments: args };
}

export interface McpResourceListResult {
  ok: true;
  /** False when the server does not offer resources at all. */
  supported: boolean;
  resources: McpResourceDescriptor[];
  templates: McpResourceTemplate[];
}

/** Resources a server publishes, with its URI templates. Templates are optional in the spec,
 *  so a server that answers them with an error still lists its resources. */
export async function listMcpResources(server: McpServer): Promise<McpResourceListResult | McpFailure> {
  try {
    return await withConnection<McpResourceListResult>(server, async (connection, { startupTimeoutMs }) => {
      if (!supportsCapability(connection, "resources")) return { ok: true, supported: false, resources: [], templates: [] };
      const resources = await fetchAllPages(connection, "resources/list", "resources", normalizeResource, startupTimeoutMs);
      const templates = await fetchAllPages(connection, "resources/templates/list", "resourceTemplates", normalizeTemplate, startupTimeoutMs)
        .catch(() => [] as McpResourceTemplate[]);
      return { ok: true, supported: true, resources, templates };
    });
  } catch (error) {
    if (!connectionSurvives(error)) evict(server);
    return failure(error, server);
  }
}

export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  /** Set instead of `text` for binary content, which is never returned inline. */
  binary?: string;
}

export interface McpResourceReadResult {
  ok: true;
  contents: McpResourceContent[];
  images?: McpImage[];
  files?: McpFile[];
}

/** Read one resource. Text is returned as-is (the host caps it); binary content is described,
 *  except files, which travel beside it like a tool result's. */
export async function readMcpResource(server: McpServer, uri: string, signal?: AbortSignal): Promise<McpResourceReadResult | McpFailure> {
  const started = Date.now();
  const normalized = normalizeServer(server);
  try {
    const raw = await withConnection(server, (connection) =>
      requestAnswered(connection, normalized, "resources/read", { uri }, normalized.timeoutMs ?? TOOL_CALL_TIMEOUT_MS, { signal }));
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const list = Array.isArray(r["contents"]) ? r["contents"] as unknown[] : [];
    const attached = collectFiles(list);
    const contents: McpResourceContent[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const c = entry as Record<string, unknown>;
      const item: McpResourceContent = { uri: optionalString(c["uri"]) ?? uri, mimeType: optionalString(c["mimeType"]) };
      if (typeof c["text"] === "string") item.text = c["text"];
      else if (typeof c["blob"] === "string") item.binary = `[${item.mimeType ?? "binary"} content — ${Math.round(c["blob"].length * 0.75 / 1024)} KB]`;
      contents.push(item);
    }
    logMcp(normalized, "info", `resources/read ${uri.slice(0, 200)} → ok in ${Date.now() - started} ms`);
    return { ok: true, contents, ...attached };
  } catch (error) {
    logMcp(normalized, "error", `resources/read ${uri.slice(0, 200)} failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 800));
    if (!signal?.aborted && !connectionSurvives(error)) evict(server);
    return failure(error, server);
  }
}

export interface McpPromptListResult { ok: true; supported: boolean; prompts: McpPromptDescriptor[] }

export async function listMcpPrompts(server: McpServer): Promise<McpPromptListResult | McpFailure> {
  try {
    return await withConnection<McpPromptListResult>(server, async (connection, { startupTimeoutMs }) => {
      if (!supportsCapability(connection, "prompts")) return { ok: true, supported: false, prompts: [] };
      return { ok: true, supported: true, prompts: await fetchAllPages(connection, "prompts/list", "prompts", normalizePrompt, startupTimeoutMs) };
    });
  } catch (error) {
    if (!connectionSurvives(error)) evict(server);
    return failure(error, server);
  }
}

export interface McpPromptMessage { role: "user" | "assistant"; text: string }
export interface McpPromptResult { ok: true; description?: string; messages: McpPromptMessage[] }

/** Expand a prompt into its messages, flattened to text. An embedded text resource becomes its
 *  text; anything else is named in brackets so the reader knows something was there. */
export async function getMcpPrompt(server: McpServer, name: string, args: Record<string, string>): Promise<McpPromptResult | McpFailure> {
  try {
    const raw = await withConnection(server, (connection, normalized) =>
      requestAnswered(connection, normalized, "prompts/get", { name, arguments: args }, normalized.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const messages: McpPromptMessage[] = [];
    for (const entry of Array.isArray(r["messages"]) ? r["messages"] as unknown[] : []) {
      if (!entry || typeof entry !== "object") continue;
      const m = entry as Record<string, unknown>;
      const role = m["role"] === "assistant" ? "assistant" : "user";
      const blocks = Array.isArray(m["content"]) ? m["content"] as unknown[] : [m["content"]];
      const parts: string[] = [];
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b["type"] === "text" && typeof b["text"] === "string") parts.push(b["text"]);
        else if (b["type"] === "resource" && b["resource"] && typeof b["resource"] === "object") {
          const resource = b["resource"] as Record<string, unknown>;
          parts.push(typeof resource["text"] === "string" ? resource["text"] : `[resource ${String(resource["uri"] ?? "")}]`);
        } else if (typeof b["type"] === "string") parts.push(`[${b["type"]}]`);
      }
      const text = parts.join("\n").trim();
      if (text) messages.push({ role, text });
    }
    return { ok: true, description: optionalString(r["description"]), messages };
  } catch (error) {
    if (!connectionSurvives(error)) evict(server);
    return failure(error, server);
  }
}
