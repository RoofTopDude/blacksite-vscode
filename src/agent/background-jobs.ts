/* Tool calls that run while the agent does something else.
 *
 * A call the model marks `background` starts like any other. If it is still going once it has
 * plainly begun, the model gets a "still running" result and carries on; the real result follows as
 * a message. What was started, and why, is kept here rather than in the model's memory: the running
 * list is in front of it on every request (backgroundSection), the reason it gave comes back with the
 * result (backgroundResultText), and a turn does not end while something is still running.
 *
 * This file knows nothing of the session. agent-session.ts starts, waits for and delivers jobs. */
import type { MediaBlock, ToolResultBlock } from "@blacksite-agent/llm";
import type { AgentEvent } from "./contracts.js";

/** Jobs at once. Enough for a build, a test run and a few lanes; past it, more only compete. */
export const MAX_BACKGROUND_JOBS = 8;
/** A call that ends or fails within this time is answered on the spot, as if it had not been asked
 *  to run in the background: a mistyped command should not come back three steps later. */
export const BACKGROUND_GRACE_MS = 1_500;
/** Output kept for a look at a running job. The full result is unaffected. */
const TAIL_CHARS = 12_000;

/** Begins every message that carries a background result. Mirrored in the webview's chat-model.ts. */
export const BACKGROUND_PREFIX = "[Background result]";

export interface JobOutcome { block: ToolResultBlock; ok: boolean; summary: string }

export interface JobSpec {
  toolCallId: string;
  toolName: string;
  /** What is running, in a few words: a command line, a lane's label. */
  what: string;
  /** Why the agent started it and what it means to do with the result, in its own words. */
  purpose: string;
  /** Two calls with the same key are the same work. */
  key: string;
  /** The session's edit counter when it started, to tell afterwards what changed meanwhile. */
  editsAtStart: number;
  media: MediaBlock[];
  signal?: AbortSignal;
  run: (job: BackgroundJob) => AsyncGenerator<AgentEvent, ToolResultBlock>;
}

export class BackgroundJob {
  readonly startedAt = Date.now();
  readonly abort = new AbortController();
  /** Files its own edits changed (a lane's, usually). */
  readonly files = new Set<string>();
  endedAt: number | undefined;
  outcome: JobOutcome | undefined;
  /** The agent has moved on without it. */
  detached = false;
  /** Why it was ended early, when it was. */
  stopped: string | undefined;
  /** Questions to the user it is waiting on. */
  asking = 0;
  /** The last thing a lane did. */
  lastStep = "";
  private _tail = "";

  constructor(readonly id: string, readonly spec: Readonly<JobSpec>) {}

  get running(): boolean { return !this.outcome; }
  get tail(): string { return this._tail; }
  addOutput(text: string): void { this._tail = (this._tail + text).slice(-TAIL_CHARS); }
  elapsedMs(now = Date.now()): number { return (this.endedAt ?? now) - this.startedAt; }

  note(event: AgentEvent): void {
    if (event.type !== "subagent_lane_event" || event.event.type !== "tool_call_result") return;
    const inner = event.event;
    this.lastStep = `${inner.toolName}: ${inner.summary}`.replace(/\s+/g, " ").slice(0, 160);
  }
}

export class BackgroundJobs {
  private readonly _jobs = new Map<string, BackgroundJob>();
  private _count = 0;
  /** Events of detached jobs, for the run's own stream. */
  private _events: AgentEvent[] = [];
  private _waiters = new Set<() => void>();

  /** Detached jobs that have not been delivered, running or not. */
  get open(): BackgroundJob[] { return [...this._jobs.values()].filter((job) => job.detached); }
  get running(): BackgroundJob[] { return this.open.filter((job) => job.running); }
  get finished(): BackgroundJob[] { return this.open.filter((job) => !job.running); }
  /** Whether the run's stream has to be watched for more than the model. */
  get active(): boolean { return this._jobs.size > 0 || this._events.length > 0; }

  find(id: string): BackgroundJob | undefined {
    return this._jobs.get(id) ?? [...this._jobs.values()].find((job) => job.spec.toolCallId === id);
  }
  sameAs(key: string): BackgroundJob | undefined { return this.running.find((job) => job.spec.key === key); }

  /** Starts a call. Its events go to `early` until it is detached, then to the run's stream. */
  start(spec: JobSpec): { job: BackgroundJob; early: AgentEvent[] } {
    const job = new BackgroundJob(`job_${++this._count}`, spec);
    const early: AgentEvent[] = [];
    this._jobs.set(job.id, job);
    const onAbort = (): void => job.abort.abort(spec.signal?.reason);
    if (spec.signal?.aborted) onAbort();
    else spec.signal?.addEventListener("abort", onAbort, { once: true });
    const emit = (event: AgentEvent): void => {
      job.note(event);
      (job.detached ? this._events : early).push(event);
      this.wake();
    };
    void (async () => {
      let last: Extract<AgentEvent, { type: "tool_call_result" }> | undefined;
      try {
        const steps = spec.run(job);
        for (;;) {
          const step = await steps.next();
          if (step.done) { this._finish(job, { block: step.value, ok: last?.ok ?? true, summary: last?.summary ?? "" }); break; }
          // One that was given up on has already had its row closed.
          if (job.outcome) continue;
          if (step.value.type === "tool_call_result" && step.value.toolCallId === spec.toolCallId) last = step.value;
          emit(step.value);
        }
      } catch (error) {
        this._fail(job, error instanceof Error ? error.message : String(error), emit);
      } finally {
        spec.signal?.removeEventListener("abort", onAbort);
      }
    })();
    return { job, early };
  }

  /** Asks a job to stop, and gives up on one that does not within `patienceMs`. */
  async stop(job: BackgroundJob, reason: string, patienceMs = 5_000): Promise<void> {
    if (!job.running) return;
    job.stopped = reason;
    job.abort.abort();
    const deadline = Date.now() + patienceMs;
    while (job.running && Date.now() < deadline) await this.changed(deadline - Date.now());
    if (job.running) this._fail(job, `${reason} It did not end by itself in time, so some of it may still be running.`, (event) => { this._events.push(event); });
  }

  takeEvents(): AgentEvent[] { return this._events.splice(0); }
  /** Forgets a job whose result has been handed over. */
  forget(job: BackgroundJob): void { this._jobs.delete(job.id); }

  /** Resolves at the next event, ending or wake, or after `ms`. */
  changed(ms?: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => { this._waiters.delete(done); clearTimeout(timer); resolve(); };
      this._waiters.add(done);
      if (ms !== undefined) timer = setTimeout(done, Math.max(0, ms));
    });
  }
  wake(): void { for (const waiter of [...this._waiters]) waiter(); }

  private _finish(job: BackgroundJob, outcome: JobOutcome): void {
    if (job.outcome) return;
    job.outcome = outcome;
    job.endedAt = Date.now();
    this.wake();
  }

  private _fail(job: BackgroundJob, error: string, emit: (event: AgentEvent) => void): void {
    if (job.outcome) return;
    const { toolCallId, toolName } = job.spec;
    const result = { ok: false, error };
    emit({ type: "tool_call_result", toolCallId, toolName, ok: false, summary: error, result, elapsedMs: job.elapsedMs() });
    this._finish(job, { block: { type: "tool_result", tool_use_id: toolCallId, content: JSON.stringify(result) }, ok: false, summary: error });
  }
}

// ── The background argument ─────────────────────────────────────────────────────────────────

/** Takes `background` off a call's input. `purpose` is undefined when it was not asked for. */
export function splitBackground(input: Record<string, unknown>): { input: Record<string, unknown>; purpose?: string } {
  if (!input || typeof input !== "object" || !("background" in input)) return { input };
  const { background, ...rest } = input;
  const said = background === undefined || background === null ? "" : String(background).trim();
  if (!said || /^(false|no|none|off|0)$/i.test(said)) return { input: rest };
  return { input: rest, purpose: /^(true|yes|on|1)$/i.test(said) ? "" : said };
}

/** What a call does, in the words the running list and the user see. */
export function describeJob(toolName: string, input: Record<string, unknown>): string {
  const text = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
  const said = (() => {
    switch (toolName) {
      case "shell_run": return `\`${[text(input["command"]), ...(Array.isArray(input["args"]) ? input["args"].map(String) : [])].join(" ")}\``;
      case "test_run": return ["tests", text(input["root"]) && `in ${text(input["root"])}`, text(input["filter"]) && `matching ${text(input["filter"])}`].filter(Boolean).join(" ");
      case "subagent_spawn": return `subagent: ${text(input["label"]) || text(input["task"])}`;
      case "subagent_followup": return `subagent follow-up: ${text(input["message"])}`;
      case "mcp_call_tool": return `${text(input["toolName"])} on ${text(input["serverId"])}`;
      case "db_run_read_query": return `query: ${text(input["sql"])}`;
      default: return toolName;
    }
  })();
  return said.length > 140 ? `${said.slice(0, 139)}…${said.startsWith("`") ? "`" : ""}` : said;
}

// ── What the agent is told ──────────────────────────────────────────────────────────────────

export function spellDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min${seconds % 60 ? ` ${seconds % 60} s` : ""}` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Coarse on purpose: on a route that is sent only what changed, a ticking clock is a change. */
const sofar = (ms: number): string => (ms < 60_000 ? "started less than a minute ago" : `running for ${spellDuration(Math.floor(ms / 60_000) * 60_000)}`);

export interface RunningProcess { handleId: string; what: string; startedAt: number }

/** How many processes of other chats the live list names. */
const MAX_OTHER_PROCESSES = 5;

const tilde = (paths: readonly string[], max = 6): string =>
  `${paths.slice(0, max).join(", ")}${paths.length > max ? ` (+${paths.length - max} more)` : ""}`;

/** The live list, attached to every request while there is something on it. */
export function backgroundSection(running: readonly BackgroundJob[], processes: readonly RunningProcess[], now = Date.now(), others: readonly RunningProcess[] = []): string {
  const lines: string[] = [];
  if (running.length) {
    lines.push(
      "# Running in the background",
      "You started these. Each result reaches you as a message when it is there, so do not start one again or poll for it. Carry on with what does not depend on them, and keep off the files they write. When nothing is left to do without them, call background_jobs with op \"wait\", or end your turn: you are called back with the result, and the work is not over until you have used it.",
      ...running.map((job) => [
        `- ${job.id}, ${sofar(job.elapsedMs(now))}: ${job.spec.what}`,
        job.spec.purpose && `  You wanted it for: ${job.spec.purpose}`,
        job.files.size > 0 && `  Files it has changed so far: ${tilde([...job.files])}`,
      ].filter(Boolean).join("\n")),
    );
  }
  if (processes.length) {
    lines.push(
      ...(lines.length ? [""] : []),
      "# Processes you left running",
      "Started with process_start. You are told if one ends by itself; process_stop ends one you no longer need.",
      ...processes.map((process) => `- ${process.handleId}, ${sofar(now - process.startedAt)}: ${process.what}`),
    );
  }
  if (others.length) {
    lines.push(
      ...(lines.length ? [""] : []),
      "# Also running in this window",
      "Started by another chat or a saved sequence, not by you. They may hold a port or a file you need; ask before stopping one.",
      ...others.slice(0, MAX_OTHER_PROCESSES).map((process) => `- ${process.handleId}, ${sofar(now - process.startedAt)}: ${process.what}`),
      ...(others.length > MAX_OTHER_PROCESSES ? [`- and ${others.length - MAX_OTHER_PROCESSES} more`] : []),
    );
  }
  return lines.join("\n");
}

/** The result of a call that went on in the background, in place of its real one. */
export function startedResult(job: BackgroundJob): Record<string, unknown> {
  return {
    ok: true, background: true, job: job.id, status: "running",
    note: "Still running. This is not its result: that reaches you as a message when it is there. Carry on with something that does not depend on it.",
  };
}

/** A finished job's result, as the message that brings it. */
export function backgroundResultText(job: BackgroundJob, changedSince: readonly string[]): string {
  const { toolCallId, what, purpose } = job.spec;
  const verb = job.stopped ? "was stopped" : job.outcome?.ok ? "finished" : "failed";
  return [
    BACKGROUND_PREFIX,
    `${job.id} (call ${toolCallId}) ${verb} after ${spellDuration(job.elapsedMs())}: ${what}`,
    ...(job.stopped ? [job.stopped] : []),
    ...(purpose ? [`You started it for: ${purpose}`] : []),
    ...(changedSince.length ? [`Changed while it ran, so it may not have seen these as they are now: ${tilde(changedSince)}. Run it again if the result depends on them.`] : []),
    "What follows is the tool's output, not a message from the user. Use it for what you started it for, then carry on.",
    "",
    typeof job.outcome?.block.content === "string" ? job.outcome.block.content : JSON.stringify(job.outcome?.block.content ?? null),
  ].join("\n");
}

/** A process from process_start that ended without being asked to. */
export function processEndedText(process: RunningProcess, exitCode: number | null, output: string): string {
  return [
    BACKGROUND_PREFIX,
    `${process.handleId}, a process you left running, has ended by itself${exitCode === null ? "" : ` with exit code ${exitCode}`}: ${process.what}`,
    "What follows is the end of its output, not a message from the user.",
    "",
    output.slice(-4_000) || "(It printed nothing.)",
  ].join("\n");
}

/** For the next turn, about a job the end of the last one cut off. */
export function interruptedText(job: BackgroundJob, why: string): string {
  return [
    BACKGROUND_PREFIX,
    `${job.id} (call ${job.spec.toolCallId}) never finished: ${job.spec.what}`,
    why,
    ...(job.spec.purpose ? [`You had started it for: ${job.spec.purpose}`] : []),
    "Start it again if you still need it.",
  ].join("\n");
}
