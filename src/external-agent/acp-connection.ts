/**
 * A JSON-RPC connection to an ACP agent running as a child process: one JSON object per line, over
 * its stdin and stdout. Payloads are never logged; they hold the conversation, and sign-in links.
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { AcpMessage } from "./acp-protocol.js";

export class AcpError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
    this.name = "AcpError";
  }
}

/** The agent's process ended, or could not be started. */
export class AcpClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpClosedError";
  }
}

export interface AcpConnectionHandlers {
  onNotification: (method: string, params: Record<string, unknown>) => void;
  /** Answers a request the agent makes. Throwing an {@link AcpError} sends it back as the error. */
  onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  onClosed: (error: AcpClosedError) => void;
}

const DEFAULT_TIMEOUT_MS = 60_000;
/** Characters of the agent's stderr kept, for the reason it gives when it dies. */
const STDERR_TAIL = 2_000;
/** How long the agent gets to end on its own once its input closes. */
const EXIT_GRACE_MS = 1_500;
/** How long its last output gets to arrive once the agent has ended. */
const DRAIN_MS = 1_000;

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class AcpConnection {
  private readonly _pending = new Map<number, Pending>();
  private _sequence = 0;
  private _closed: AcpClosedError | undefined;
  private _stderr = "";
  private _partial = "";

  /** @param name What the agent is called in an error message. */
  constructor(
    private readonly _child: ChildProcessWithoutNullStreams,
    private readonly _name: string,
    private readonly _handlers: AcpConnectionHandlers,
  ) {
    // Not readline, which also ends a line at U+2028 and U+2029. JSON leaves both as they are, so a
    // message with one in it (minified code often has them) would arrive as two broken halves.
    const decoder = new StringDecoder("utf8");
    _child.stdout.on("data", (chunk: Buffer) => this._read(decoder.write(chunk)));
    _child.stderr.on("data", (chunk: Buffer | string) => { this._stderr = (this._stderr + String(chunk)).slice(-STDERR_TAIL); });
    _child.stdin.on("error", () => this._close(`The connection to ${_name} closed.`));
    _child.on("error", (error: NodeJS.ErrnoException) => this._close(
      error.code === "ENOENT" ? `${_name} is not installed, or its path is wrong.` : `${_name} could not start: ${error.message}`,
    ));
    // "close" comes once the output still in the pipe has been read. It does not come at all while
    // something the agent started holds that pipe, so "exit" ends the connection a little later.
    _child.on("close", (code) => this._close(this._exitMessage(code)));
    _child.on("exit", (code) => { setTimeout(() => this._close(this._exitMessage(code)), DRAIN_MS).unref(); });
  }

  get closed(): boolean { return !!this._closed; }

  /** @param timeoutMs 0 waits for as long as the agent takes: a turn, or a person signing in. */
  request<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    if (this._closed) return Promise.reject(this._closed);
    const id = ++this._sequence;
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = { method, resolve: (value) => resolve(value as T), reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this._pending.delete(id);
          reject(new AcpError(`${this._name} did not answer in time (${method}).`));
        }, timeoutMs);
      }
      this._pending.set(id, entry);
      this._write({ id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this._write({ method, params });
  }

  /** Ends the agent: closing its input asks it to stop, which lets it stop what it started. */
  dispose(): void {
    if (this._closed) return;
    this._child.stdin.end();
    this._close(`The connection to ${this._name} was closed.`, EXIT_GRACE_MS);
  }

  private _write(message: AcpMessage): void {
    if (this._closed) return;
    this._child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private _read(text: string): void {
    const [first, ...rest] = text.split("\n");
    this._partial += first;
    for (const next of rest) {
      const line = this._partial;
      this._partial = next;
      this._receive(line);
    }
  }

  private _receive(line: string): void {
    if (this._closed || !line.trim()) return;
    let message: AcpMessage;
    try {
      message = JSON.parse(line) as AcpMessage;
    } catch {
      return; // A stray print from the agent or something it started. The protocol carries on.
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    if (typeof message.method === "string") {
      const params = message.params && typeof message.params === "object" ? message.params : {};
      if (message.id === undefined || message.id === null) this._handlers.onNotification(message.method, params);
      else void this._answer(message.id, message.method, params);
      return;
    }
    const entry = typeof message.id === "number" ? this._pending.get(message.id) : undefined;
    if (!entry) return;
    this._pending.delete(message.id as number);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new AcpError(errorText(message.error, this._name), message.error.code));
    else entry.resolve(message.result);
  }

  private async _answer(id: number | string, method: string, params: Record<string, unknown>): Promise<void> {
    try {
      this._write({ id, result: (await this._handlers.onRequest(method, params)) ?? {} });
    } catch (error) {
      this._write({ id, error: { code: error instanceof AcpError && error.code ? error.code : -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  private _exitMessage(code: number | null): string {
    const last = this._stderr.trim().split(/\r?\n/).filter(Boolean).pop();
    return `${this._name} stopped${code ? ` (exit code ${code})` : ""}${code && last ? `: ${last.slice(0, 300)}` : ". Send your message again to restart it."}`;
  }

  private _close(message: string, graceMs = 0): void {
    if (this._closed) return;
    const error = this._closed = new AcpClosedError(message);
    for (const entry of this._pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    this._pending.clear();
    if (graceMs) setTimeout(() => this._child.kill(), graceMs).unref();
    else this._child.kill();
    this._handlers.onClosed(error);
  }
}

/** The agent's own message, with the detail it put beside it when that says more. */
function errorText(error: NonNullable<AcpMessage["error"]>, name: string): string {
  const message = typeof error.message === "string" ? error.message.trim() : "";
  const data = error.data as { message?: unknown; details?: unknown } | string | undefined;
  const detail = typeof data === "string" ? data : typeof data?.message === "string" ? data.message : typeof data?.details === "string" ? data.details : "";
  if (!detail || message.includes(detail)) return message || `${name} reported an error.`;
  return message && !/^internal error$/i.test(message) ? `${message}: ${detail}` : detail;
}
