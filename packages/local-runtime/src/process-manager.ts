import { spawn, type ChildProcess } from "child_process";
import { killProcessTree, killProcessTreesNow, OWN_PROCESS_GROUP } from "./kill-tree.js";
import { chooseWindow, type WindowState } from "./program-window.js";
import type { ProcessOutputEntry, ProcessOutputPage, ProcessSummary } from "./types.js";
import { resolveWorkspaceCwd } from "./path-policy.js";
import { validateArgs, planSpawn, resolveCommandForSpawn, type CommandPolicy } from "./security.js";
import { buildCommandEnv } from "./process-env.js";
import { kindRunBy } from "./project-kinds/index.js";
import { resolveProjectPythonTool } from "./project-interpreter.js";

const OUTPUT_MAX_ENTRIES = 400;
const OUTPUT_MAX_CHARS = 200_000;
const FINISHED_LIMIT = 24;
const PROBLEMS_MAX = 12;

interface ProcessRecord {
  handleId: string;
  command: string;
  args: string[];
  cwd: string;
  displayCommand: string;
  allowStdin: boolean;
  status: "running" | "completed" | "failed" | "cancelled";
  exitCode: number | null;
  startedAt: string;
  startedAtMs: number;
  finishedAt: string | null;
  finishedAtMs: number | null;
  cancelRequested: boolean;
  nextCursor: number;
  outputEntries: ProcessOutputEntry[];
  outputTruncated: boolean;
  window: WindowState;
  /** It was started for the user to use, so closing VS Code does not end it. */
  forUser: boolean;
  problems: Set<string>;
  child: ChildProcess;
}

function nowIso(): string {
  return new Date().toISOString();
}

function randomId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function totalChars(entries: ProcessOutputEntry[]): number {
  return entries.reduce((sum, e) => sum + e.text.length, 0);
}

export class ProcessManager {
  private processes = new Map<string, ProcessRecord>();
  constructor(private readonly workspaceRoot: string, private policy: CommandPolicy = {}) {}

  setPolicy(policy: CommandPolicy): void {
    this.policy = policy;
  }

  resolveCwd(requested?: string): { ok: true; cwd: string } | { ok: false; error: string } {
    try {
      const cwd = resolveWorkspaceCwd(this.workspaceRoot, requested);
      return { ok: true, cwd };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  launch(options: { command: string; args: string[]; cwd: string; allowStdin?: boolean; visible?: boolean }): ProcessRecord {
    const { command, args, cwd, allowStdin = false } = options;
    validateArgs(command, args, { policy: this.policy });
    const env = buildCommandEnv(command, args);
    // Same rule as shell_run: a Python tool runs from the project's own environment when it has one.
    const resolvedCommand = resolveProjectPythonTool(command, args, cwd, this.workspaceRoot)?.executable
      ?? resolveCommandForSpawn(command, cwd, this.workspaceRoot, env);
    const plan = planSpawn(resolvedCommand, args);
    const { window, windowsHide } = chooseWindow(plan, options.visible, env);
    const child = spawn(plan.command, plan.args, {
      cwd, env, shell: plan.shell,
      stdio: ["pipe", "pipe", "pipe"], windowsHide, ...OWN_PROCESS_GROUP,
    });

    const record: ProcessRecord = {
      handleId: randomId("proc"), command, args, cwd,
      displayCommand: [command, ...args].join(" "),
      allowStdin, status: "running", exitCode: null,
      startedAt: nowIso(), startedAtMs: Date.now(),
      finishedAt: null, finishedAtMs: null, cancelRequested: false,
      nextCursor: 0, outputEntries: [], outputTruncated: false, window, child,
      forUser: window === "shown" && (options.visible ?? process.platform === "win32"),
      problems: new Set(),
    };
    this.processes.set(record.handleId, record);

    const kind = kindRunBy(command, args)?.kind;
    const unread = { stdout: "", stderr: "" };
    /** Read as it comes: a program that runs for an hour pushes its first errors out of the kept output. */
    const scan = (stream: "stdout" | "stderr", text: string): void => {
      if (!kind || record.problems.size >= PROBLEMS_MAX) return;
      const seen = unread[stream] + text;
      const end = seen.lastIndexOf("\n") + 1;
      // The last whole line waits for the one after it, which says where the error was.
      const from = seen.lastIndexOf("\n", end - 2) + 1;
      unread[stream] = seen.slice(from).slice(-8_000);
      for (const problem of kind.problems(seen.slice(0, from))) if (record.problems.size < PROBLEMS_MAX) record.problems.add(problem);
    };
    const append = (stream: "stdout" | "stderr", text: string) => {
      scan(stream, text);
      record.outputEntries.push({ cursor: record.nextCursor++, stream, text, timestamp: nowIso() });
      while (record.outputEntries.length > OUTPUT_MAX_ENTRIES || totalChars(record.outputEntries) > OUTPUT_MAX_CHARS) {
        record.outputEntries.shift();
        record.outputTruncated = true;
      }
    };

    const finish = (code: number | null) => {
      if (record.status !== "running") return;
      record.exitCode = code;
      record.status = record.cancelRequested ? "cancelled" : code === 0 ? "completed" : "failed";
      record.finishedAt = nowIso();
      record.finishedAtMs = Date.now();
      this.pruneFinished();
    };

    child.stdout?.on("data", (chunk: Buffer) => append("stdout", chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => append("stderr", chunk.toString("utf8")));
    child.on("error", (err: Error) => { append("stderr", err.message); finish(null); });
    child.on("exit", (code: number | null) => finish(code));
    child.on("close", () => { scan("stdout", "\n\n"); scan("stderr", "\n\n"); });

    return record;
  }

  get(handleId: string): ProcessRecord | null {
    return this.processes.get(handleId) ?? null;
  }

  /** Waits up to `ms` for a process that may end at once: a port in use, a missing file. */
  async settle(handleId: string, ms: number): Promise<void> {
    const child = this.get(handleId)?.child;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const done = (): void => { clearTimeout(timer); child.off("close", done).off("error", done); resolve(); };
      const timer = setTimeout(done, ms);
      child.on("close", done).on("error", done);
    });
  }

  running(): ProcessSummary[] {
    return [...this.processes.values()].filter((record) => record.status === "running").map((record) => this.serialize(record.handleId)!);
  }

  /**
   * For when this window closes. A process nobody can see is stopped, or it would run on with no
   * way to find it. A program started for the user stays: they may be using it, and can close it.
   * Outside Windows nothing tells the two apart unless the agent did, so the rest is stopped.
   */
  stopHidden(): void {
    const hidden = [...this.processes.values()].filter((record) => record.status === "running" && !record.forUser);
    for (const record of hidden) record.cancelRequested = true;
    killProcessTreesNow(hidden.map((record) => record.child));
  }

  kill(handleId: string): boolean {
    const record = this.get(handleId);
    if (!record || record.status !== "running") return false;
    record.cancelRequested = true;
    try { killProcessTree(record.child, false); } catch { return false; }
    setTimeout(() => {
      if (record.status !== "running") return;
      try { killProcessTree(record.child, true); } catch { /* best effort */ }
    }, 1500);
    return true;
  }

  sendInput(handleId: string, input: string): { ok: boolean; error?: string } {
    const record = this.get(handleId);
    if (!record) return { ok: false, error: `Unknown process: ${handleId}` };
    if (record.status !== "running") return { ok: false, error: "Process is not running." };
    if (!record.allowStdin) return { ok: false, error: "Process does not accept stdin." };
    try {
      record.child.stdin?.write(input);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  readOutput(handleId: string, cursor?: number, limit?: number): ProcessOutputPage | null {
    const record = this.get(handleId);
    if (!record) return null;
    const safeLimit = Math.min(Math.max(Number(limit ?? 40), 1), 200);
    const requestedCursor = Math.max(0, Number(cursor ?? 0));
    const availableFrom = record.outputEntries[0]?.cursor ?? record.nextCursor;
    const sliceStart = Math.max(0, requestedCursor - availableFrom);
    const entries = record.outputEntries.slice(sliceStart, sliceStart + safeLimit);
    const nextCursor = entries.length
      ? (entries[entries.length - 1]!.cursor + 1)
      : Math.max(requestedCursor, availableFrom);
    return {
      availableFrom, entries, nextCursor,
      truncated: record.outputTruncated && requestedCursor < availableFrom,
    };
  }

  serialize(handleId: string): ProcessSummary | null {
    const record = this.get(handleId);
    if (!record) return null;
    return {
      handleId: record.handleId, command: record.command,
      args: [...record.args], cwd: record.cwd,
      displayCommand: record.displayCommand, status: record.status,
      exitCode: record.exitCode, startedAt: record.startedAt,
      finishedAt: record.finishedAt ?? undefined,
      allowStdin: record.allowStdin, cancelled: record.cancelRequested, window: record.window,
      ...(record.problems.size ? { problems: [...record.problems] } : {}),
    };
  }

  private pruneFinished(): void {
    const finished = Array.from(this.processes.values())
      .filter((r) => r.status !== "running")
      .sort((a, b) => (a.finishedAtMs ?? 0) - (b.finishedAtMs ?? 0));
    for (const r of finished.slice(0, Math.max(0, finished.length - FINISHED_LIMIT))) {
      this.processes.delete(r.handleId);
    }
  }
}
