import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough } from "node:stream";
import { AcpError } from "../../../src/external-agent/acp-connection.js";
import type { AcpMessage } from "../../../src/external-agent/acp-protocol.js";

type Params = Record<string, unknown>;
type Handler = (params: Params, agent: FakeAcpAgent) => unknown;

/** What Antigravity CLI 1.6 answers, for an account with two models. */
export const defaultHandlers: Record<string, Handler> = {
  initialize: () => ({ protocolVersion: 1, agentInfo: { name: "antigravity", version: "1.6.2" }, authMethods: [{ id: "oauth-personal" }] }),
  "session/new": (_params, agent) => ({
    sessionId: `session-${++agent.opened}`,
    models: { currentModelId: "gemini-pro", availableModels: [{ modelId: "gemini-flash", name: "Gemini Flash" }, { modelId: "gemini-pro", name: "Gemini Pro" }] },
  }),
  "session/resume": () => ({}),
  "session/set_model": () => ({}),
  "session/set_mode": () => ({}),
  "session/close": () => ({}),
  authenticate: () => ({}),
  logout: () => ({}),
  "session/prompt": () => ({ stopReason: "end_turn" }),
};

/** An ACP agent on the far end of a child process's pipes, without the process. */
export class FakeAcpAgent {
  readonly received: AcpMessage[] = [];
  readonly child: ChildProcessWithoutNullStreams;
  opened = 0;
  killed = false;
  handlers: Record<string, Handler>;
  private readonly _emitter = new EventEmitter();
  private readonly _stdout = new PassThrough();
  private readonly _stderr = new PassThrough();
  private readonly _answers = new Map<number, (message: AcpMessage) => void>();
  private _sequence = 1000;

  constructor(handlers: Record<string, Handler> = {}) {
    this.handlers = { ...defaultHandlers, ...handlers };
    const stdin = new PassThrough();
    let buffer = "";
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) if (line) void this._receive(JSON.parse(line) as AcpMessage);
    });
    this.child = Object.assign(this._emitter, {
      stdin, stdout: this._stdout, stderr: this._stderr,
      kill: () => { this.killed = true; return true; },
    }) as unknown as ChildProcessWithoutNullStreams;
  }

  requests(method: string): Params[] {
    return this.received.filter((message) => message.method === method).map((message) => message.params ?? {});
  }

  update(sessionId: string, sessionUpdate: string, fields: Params = {}): void {
    this.write({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
  }

  say(sessionId: string, text: string): void {
    this.update(sessionId, "agent_message_chunk", { content: { type: "text", text } });
  }

  /** Asks to go ahead with a tool call, and gives back what the client answered. */
  async askPermission(sessionId: string, toolCall: Params, options: Params[] = [
    { optionId: "always", kind: "allow_always" }, { optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" },
  ]): Promise<unknown> {
    const answer = await this.request("session/request_permission", { sessionId, toolCall, options });
    return (answer.result as { outcome?: unknown } | undefined)?.outcome ?? answer.error;
  }

  request(method: string, params: Params): Promise<AcpMessage> {
    const id = ++this._sequence;
    return new Promise((resolve) => {
      this._answers.set(id, resolve);
      this.write({ id, method, params });
    });
  }

  write(message: AcpMessage): void { this._stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
  writeRaw(text: string | Uint8Array): void { this._stdout.write(text); }

  /** @param held Something it started keeps its output open, so only the end of the program shows. */
  exit(code: number | null, stderr = "", held = false): void {
    if (stderr) this._stderr.write(stderr);
    setImmediate(() => {
      this._emitter.emit("exit", code);
      if (!held) this._emitter.emit("close", code);
    });
  }

  failToStart(error: NodeJS.ErrnoException): void { this._emitter.emit("error", error); }

  private async _receive(message: AcpMessage): Promise<void> {
    this.received.push(message);
    if (!message.method) { this._answers.get(message.id as number)?.(message); return; }
    const handler = this.handlers[message.method];
    if (message.id === undefined) { void handler?.(message.params ?? {}, this); return; }
    try {
      if (!handler) throw new AcpError(`Unknown method ${message.method}`, -32601);
      this.write({ id: message.id, result: await handler(message.params ?? {}, this) });
    } catch (error) {
      this.write({ id: message.id, error: { code: error instanceof AcpError ? error.code : -32603, message: (error as Error).message } });
    }
  }
}

/** Waits until `check` holds, without a clock. */
export async function until(check: () => boolean): Promise<void> {
  for (let turn = 0; turn < 500; turn++) {
    if (check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("The condition never held.");
}
