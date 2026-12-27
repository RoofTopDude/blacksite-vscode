import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import type { CodexLaunch } from "./codex-locate.js";

export interface CodexMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

/** The start of the message when there is no Codex to run. */
export const CODEX_NOT_FOUND = "Codex was not found on this computer";
/** The start of the message when Codex was found and did not run. */
export const CODEX_NOT_STARTED = "Codex could not start";

/** How long the output of a Codex that has exited gets to arrive. */
const LAST_WORDS_MS = 250;

/** The line that says what went wrong, out of what a program printed before it gave up. */
function lastWords(output: string): string | undefined {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return (lines.find((line) => /error|not found|no such file|cannot|denied|unsupported|unexpected|missing/i.test(line)) ?? lines.at(-1))?.slice(0, 300);
}

/** Local JSONL transport. Never logs protocol payloads (including login URLs). */
export class CodexAppServer {
  private process?: ChildProcessWithoutNullStreams;
  private starting?: Promise<void>;
  private sequence = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private listeners = new Set<(message: CodexMessage) => void>();
  private failures = new Set<(error: Error) => void>();
  /** The running Codex release as [major, minor], once it has introduced itself. */
  version?: readonly [number, number];

  /** Goes up when the connection is given up, so that a search still under way starts nothing. */
  private generation = 0;

  /** @param codex The executable, or how to find it, which is asked on every start. */
  constructor(private readonly codex: string | (() => Promise<CodexLaunch | undefined>), private readonly home: string) {}

  subscribe(listener: (message: CodexMessage) => void, failure?: (error: Error) => void): () => void {
    this.listeners.add(listener);
    if (failure) this.failures.add(failure);
    return () => { this.listeners.delete(listener); if (failure) this.failures.delete(failure); };
  }

  async start(): Promise<void> {
    if (this.starting) return this.starting;
    const generation = this.generation;
    this.starting = this.launch(generation).catch((error) => { if (generation === this.generation) this.dispose(); throw error; });
    return this.starting;
  }

  private async launch(generation: number): Promise<void> {
    const found = typeof this.codex === "string" ? { executable: this.codex } as CodexLaunch : await this.codex();
    if (generation !== this.generation) throw new Error("Codex connection disposed.");
    if (!found) throw new Error(`${CODEX_NOT_FOUND}. Install the Codex CLI or the Codex VS Code extension, or set blacksite.chatgpt.codexPath to its executable, then retry.`);
    const { executable } = found;
    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: this.home };
    // Subscription mode must not inherit API billing or externally managed auth.
    for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL", "CODEX_LOGIN_TOKEN", "CODEX_WIF_PROVIDER_ID", "CODEX_WIF_TOKEN_FILE"]) delete env[key];
    const args = ["app-server", "-c", 'forced_login_method="chatgpt"'];
    if (found.path) env.PATH = found.path;
    // A launcher script may need what is installed beside it, such as a version manager's node.
    if (process.platform !== "win32" && path.isAbsolute(executable)) env.PATH = [env.PATH, path.dirname(executable)].filter(Boolean).join(path.delimiter);
    const nodeLauncher = /\.[cm]?js$/i.test(executable);
    if (nodeLauncher) env.ELECTRON_RUN_AS_NODE = "1";
    const child = spawn(nodeLauncher ? process.execPath : executable, nodeLauncher ? [executable, ...args] : args, {
      cwd: this.home, env, windowsHide: true, shell: false, stdio: "pipe",
    });
    this.process = child;
    const lines = createInterface({ input: child.stdout });
    const fail = (error: Error) => {
      if (this.process !== child) return;
      this.process = undefined;
      this.starting = undefined;
      lines.close();
      for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
      this.pending.clear();
      for (const listener of this.failures) listener(error);
      child.kill();
    };
    // What it says before it is up is only ever why it is not coming up. Nothing after that is kept.
    let ready = false;
    let startup = "";
    child.stderr.on("data", (chunk: Buffer | string) => { if (!ready && startup.length < 8_000) startup += String(chunk); });
    const notStarted = (reason?: string) => fail(new Error(`${CODEX_NOT_STARTED} (${executable})${reason ? `: ${reason}` : "."}`));
    child.on("error", (error: NodeJS.ErrnoException) => notStarted(
      error.code === "ENOENT" ? "there is no such program. Check blacksite.chatgpt.codexPath, or install the Codex CLI."
        : error.code === "EACCES" ? "it is not allowed to run. Check the file's permissions." : error.message));
    child.on("exit", (code, signal) => {
      if (ready) { fail(new Error("The Codex connection closed. Retry to reconnect.")); return; }
      const report = () => notStarted(lastWords(startup) ?? (signal ? `it was stopped by ${signal}.` : `it exited with code ${code}.`));
      child.once("close", report);
      setTimeout(report, LAST_WORDS_MS).unref();
    });
    // While it is starting, the exit that goes with this says more.
    child.stdin.on("error", () => { if (ready) fail(new Error("The Codex connection closed.")); });
    lines.on("line", (line) => {
      let message: CodexMessage;
      try { message = JSON.parse(line) as CodexMessage; } catch { fail(new Error("Codex returned an invalid protocol message.")); return; }
      if (!message || typeof message !== "object" || Array.isArray(message)) { fail(new Error("Codex returned an invalid protocol message.")); return; }
      if (message.method) {
        for (const listener of this.listeners) listener(message);
        // No server-side tools or permissions are authorized by this transport.
        if (message.id !== undefined && message.method !== "item/tool/call") {
          this.write({ id: message.id, error: { code: -32601, message: "Use Blacksite tools and approvals." } });
        }
        return;
      }
      const entry = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
      if (!entry) return;
      this.pending.delete(message.id as number);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
    });
    const hello = await this.request<{ userAgent?: unknown } | undefined>("initialize", { clientInfo: { name: "blacksite", title: "Blacksite", version: "1.0.0" }, capabilities: { experimentalApi: true } });
    ready = true;
    startup = "";
    const release = /\/(\d+)\.(\d+)\./.exec(String(hello?.userAgent ?? ""));
    this.version = release ? [Number(release[1]), Number(release[2])] : undefined;
    this.write({ method: "initialized", params: {} });
  }

  request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.process) return Promise.reject(new Error("Codex is not connected."));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex ${method} timed out.`)); }, 30_000);
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      try { this.write({ id, method, params }); } catch (error) {
        clearTimeout(timer); this.pending.delete(id); reject(error);
      }
    });
  }

  /** Answer a request the server made of us (a dynamic tool call). Throws when the connection is
   *  gone, which a caller holding a suspended turn treats as "that turn cannot be resumed". */
  respond(id: number | string, result: unknown): void {
    this.write({ id, result });
  }

  private write(message: CodexMessage): void {
    if (!this.process) throw new Error("Codex is not connected.");
    this.process.stdin.write(JSON.stringify(message) + "\n");
  }

  dispose(): void {
    this.generation++;
    const child = this.process;
    this.process = undefined;
    this.starting = undefined;
    const error = new Error("Codex connection disposed.");
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    this.pending.clear();
    for (const listener of this.failures) listener(error);
    child?.kill();
  }
}
