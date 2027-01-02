/* The extension's end of a database process: starts it when it is first needed, and again after it has
   gone. */
import { fork, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DatabaseError, type Endpoint, type Login, type ProcessMessage, type ProcessReply, type ProcessRequest, type ReadLimits, type ReadResult,
  type ServerInfo, type Statement,
} from "./types.js";

/** How long a stopped query has to end before its process is ended instead. */
const STOP_MS = 4_000;
const IDLE_MS = 5 * 60_000;

interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void }

/** Nothing of the user's own Postgres setup: pg fills whatever it is not told from these. */
export function processEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(?:PG|DATABASE_URL|POSTGRES|NODE_OPTIONS|NODE_TLS_REJECT)/i.test(name)));
  return { ...kept, PGPASSFILE: path.join(os.tmpdir(), "blacksite-no-pgpass"), ...(process.versions["electron"] ? { ELECTRON_RUN_AS_NODE: "1" } : {}) };
}

export class DatabaseClient {
  private _child: ChildProcess | undefined;
  private readonly _pending = new Map<number, Pending>();
  private _next = 1;
  private _idle: NodeJS.Timeout | undefined;
  private _disposed = false;

  constructor(
    private readonly _script: string,
    private readonly _endpoint: Endpoint,
    private readonly _password: string,
    private readonly _login: Login,
  ) {}

  connect(signal?: AbortSignal): Promise<ServerInfo> { return this._ask({ op: "connect" }, signal); }
  read(statement: Statement, limits: ReadLimits, signal?: AbortSignal): Promise<ReadResult> { return this._ask({ op: "read", statement, limits }, signal); }
  lookup(statements: Statement[], ms: number, signal?: AbortSignal, cell?: number): Promise<ReadResult[]> {
    return this._ask({ op: "lookup", statements, ms, ...(cell ? { cell } : {}) }, signal);
  }
  async apply(statements: Statement[]): Promise<void> { await this._ask({ op: "apply", statements }); }

  dispose(): void {
    this._disposed = true;
    this._end(new DatabaseError({ kind: "stopped", message: "The connection was closed." }));
  }

  private _ask<T>(request: ProcessRequest, signal?: AbortSignal): Promise<T> {
    const stopped = (): DatabaseError => new DatabaseError({ kind: "stopped", message: "The query was stopped." });
    if (signal?.aborted) return Promise.reject(stopped());
    if (this._disposed) return Promise.reject(new DatabaseError({ kind: "lost", message: "The connection was closed." }));
    const id = this._next++;
    clearTimeout(this._idle);
    return new Promise<T>((resolve, reject) => {
      const child = this._start();
      let giveUp: NodeJS.Timeout | undefined;
      const onAbort = (): void => {
        this._send(child, { type: "stop", id });
        giveUp = setTimeout(() => this._end(stopped()), STOP_MS);
      };
      const done = (): void => {
        clearTimeout(giveUp);
        signal?.removeEventListener("abort", onAbort);
        this._pending.delete(id);
        if (!this._pending.size && !this._disposed) {
          this._idle = setTimeout(() => this._end(), IDLE_MS);
          this._idle.unref?.();
        }
      };
      this._pending.set(id, {
        resolve: (value) => { done(); resolve(value as T); },
        reject: (error) => { done(); reject(error); },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this._send(child, { type: "request", id, request });
    });
  }

  private _send(child: ChildProcess, message: ProcessMessage): void {
    child.send(message, (error) => { if (error && this._child === child) this._end(); });
  }

  private _start(): ChildProcess {
    if (this._child) return this._child;
    if (!fs.existsSync(this._script)) throw new DatabaseError({ kind: "other", message: "Part of Blacksite is missing. Reinstall the extension." });
    const child = fork(this._script, [], {
      execArgv: ["--max-old-space-size=512"],
      env: processEnvironment(process.env),
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    this._child = child;
    child.on("message", (raw) => {
      const reply = raw as ProcessReply;
      const pending = this._pending.get(reply.id);
      if (reply.failure) pending?.reject(new DatabaseError(reply.failure));
      else pending?.resolve(reply.result);
    });
    const ended = (): void => { if (this._child === child) this._end(); };
    child.on("error", ended);
    child.on("exit", ended);
    this._send(child, { type: "open", endpoint: this._endpoint, password: this._password, login: this._login });
    return child;
  }

  private _end(reason = new DatabaseError({ kind: "lost", message: "The connection to the database was lost. Try again." })): void {
    clearTimeout(this._idle);
    const child = this._child;
    this._child = undefined;
    for (const pending of [...this._pending.values()]) pending.reject(reason);
    if (!child) return;
    child.removeAllListeners();
    child.on("error", () => undefined);
    // Disconnecting lets it say goodbye to the server; it ends itself a moment later.
    if (child.connected) child.disconnect();
    setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
  }
}
