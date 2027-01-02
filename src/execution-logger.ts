import * as vscode from "vscode";
import type { AgentEvent } from "./agent-session.js";
import {
  buildPromptPreview,
  createSessionStartEntry,
  createStructuredEventEntry,
  createTurnEndEntry,
  createTurnStartEntry,
  type StructuredLogEntry,
  type TurnLogMetadata,
} from "./execution-log-format.js";
import { LogCondenser } from "./log-condenser.js";
import { DEFAULT_LOG_LIMIT_MB, LogFiles } from "./log-files.js";
import { redactSecretsInText } from "./shared/redaction.js";
import { formatContextReportLine } from "./context/report.js";

// Writes what a run does to three places:
//   1. A VS Code OutputChannel ("Blacksite Agent") for live inspection.
//   2. .blacksite/logs/*.log, a compact readable audit trail.
//   3. .blacksite/logs/*.jsonl, for analysis afterwards (scripts/analyze-execution-log.mjs).
// See log-files.ts for how those are split, compressed and expired.
//
// A file says what holds for all of it once: its first line is `session_start`, and later lines
// name a provider or model only when it changed. logEvent() handles every AgentEvent type; text and
// thinking deltas are left out on purpose.

export interface LogStats {
  turnCount: number;
  logPath: string;
}

/** What a run was made with, for whoever reads the log later. Plain values only. */
export type LogEnvironment = Record<string, unknown>;

/** How much of a model's script is kept. */
const MAX_SCRIPT_CHARS = 4_000;
/** Long enough after a window opens that tidying does not compete with starting up. */
const TIDY_DELAY_MS = 20_000;

export class ExecutionLogger {
  private readonly _channel: vscode.OutputChannel;
  private readonly _files: LogFiles;
  private readonly _condenser = new LogCondenser();
  private readonly _tidyTimer: ReturnType<typeof setTimeout>;
  private _generation = 0;
  /** What the current file has already said about itself. */
  private _stated: Record<string, string> = {};
  private _lastRuntimeLine = new Map<string, string>();
  private _turnCount = 0;
  private _sessionId: string | undefined;
  private _provider: string | undefined;
  private _model: string | undefined;
  private _activeTurnId: string | undefined;
  private _turnStartedAt = new Map<string, number>();

  constructor(
    private readonly _workspaceRoot: string,
    context: vscode.ExtensionContext,
    private readonly _environment: () => LogEnvironment = () => ({}),
  ) {
    this._channel = vscode.window.createOutputChannel("Blacksite Agent");
    this._files = new LogFiles(_workspaceRoot, {
      maxTotalBytes: () => Math.max(1, vscode.workspace.getConfiguration("blacksite.logs").get<number>("maxSizeMB", DEFAULT_LOG_LIMIT_MB)) * 1024 * 1024,
    });
    this._files.adoptEarlierLogs();
    this._tidyTimer = setTimeout(() => { void this._files.tidy(); }, TIDY_DELAY_MS);
    this._tidyTimer.unref?.();
    context.subscriptions.push({ dispose: () => this.dispose() });
  }

  private _ts(): string {
    return new Date().toISOString().replace("T", " ").slice(0, 23);
  }

  private _write(line: string): void {
    const full = `[${this._ts()}] ${line}`;
    this._channel.appendLine(full);
    this._prepare();
    this._files.write("log", `${full}\n`);
  }

  private _writeStructured(entry: StructuredLogEntry): void {
    this._prepare();
    this._append(entry);
  }

  private _append(entry: StructuredLogEntry): void {
    const line: Record<string, unknown> = { ...entry };
    for (const key of ["sessionId", "provider", "model", "workspaceRoot"]) {
      const value = line[key];
      if (typeof value !== "string") continue;
      if (this._stated[key] === value) delete line[key]; else this._stated[key] = value;
    }
    this._files.write("jsonl", `${JSON.stringify(line)}\n`);
  }

  /** Every file starts by saying what it is, because any one of them may be all somebody is sent. */
  private _prepare(): void {
    this._files.prepare();
    if (this._files.generation === this._generation) return;
    this._generation = this._files.generation;
    this._stated = {};
    this._lastRuntimeLine.clear();
    this._condenser.reset();
    this._append(createSessionStartEntry(this._context(), this._describeEnvironment()));
    const bar = "═".repeat(64);
    for (const line of [bar, `SESSION  ${(this._sessionId ?? "none").slice(-8)}  |  ${this._provider ?? "?"} / ${this._model ?? "?"}`, `ROOT     ${this._workspaceRoot}`, `WITH     ${this._stated["environment"] ?? "{}"}`, bar]) {
      this._files.write("log", `[${this._ts()}] ${line}\n`);
    }
  }

  private _describeEnvironment(): LogEnvironment {
    let environment: LogEnvironment = {};
    try { environment = this._environment(); } catch { /* the log goes on without it */ }
    this._stated["environment"] = JSON.stringify(environment);
    return environment;
  }

  private _context(ts = this._ts(), turnId = this._activeTurnId): {
    ts: string;
    sessionId?: string;
    provider?: string;
    model?: string;
    workspaceRoot: string;
    turnId?: string;
    turnCount: number;
  } {
    return {
      ts,
      sessionId: this._sessionId,
      provider: this._provider,
      model: this._model,
      workspaceRoot: this._workspaceRoot,
      turnId,
      turnCount: this._turnCount,
    };
  }

  sessionStart(sessionId: string, model: string, provider: string): void {
    this._sessionId = sessionId;
    this._provider = provider;
    this._model = model;

    this._files.startChat(sessionId);
    this._write(`SESSION  ${sessionId.slice(-8)}  |  ${provider} / ${model}`);
  }

  turnStart(turnId: string, meta?: TurnLogMetadata): void {
    this._turnCount++;
    this._activeTurnId = turnId;
    this._turnStartedAt.set(turnId, Date.now());
    // Read again each turn: Codex says which release it is only once it runs, and settings change.
    this._prepare();
    const before = this._stated["environment"];
    const environment = this._describeEnvironment();
    if (this._stated["environment"] !== before) {
      this._writeStructured({ ts: this._ts(), kind: "environment", data: environment });
      this._write(`WITH     ${this._stated["environment"]}`);
    }
    this._write(`─── TURN ${this._turnCount}  (${turnId}) ─────────────────────────────`);

    if (!meta) return;

    const promptParts = [
      `chars=${meta.inputChars}`,
      `mentions=${meta.mentionCount ?? 0}`,
    ];
    if (meta.contextLabel) promptParts.push(`context=${meta.contextLabel}`);
    this._write(`PROMPT   ${promptParts.join("  ")}  ${buildPromptPreview(meta.promptPreview)}`);
    this._writeStructured(createTurnStartEntry(this._context(this._ts(), turnId), meta));
  }

  turnEnd(turnId: string, ok: boolean, error?: string): void {
    const startedAt = this._turnStartedAt.get(turnId);
    const elapsedMs = startedAt ? Math.max(Date.now() - startedAt, 0) : 0;
    this._turnStartedAt.delete(turnId);
    for (const { lane, data } of this._condenser.takeReceipts()) {
      this._writeStructured({ ...this._context(this._ts(), turnId), kind: "event", ...(lane ? { lane } : {}), eventType: "pau_receipt", data });
    }

    if (!ok && error) {
      this._write(`─── END   ${turnId}  |  ✗ ${buildPromptPreview(error, 120)}  (${elapsedMs}ms)`);
    } else {
      this._write(`─── END   ${turnId}  |  ✓ OK  (${elapsedMs}ms)`);
    }

    this._writeStructured(createTurnEndEntry(this._context(this._ts(), turnId), ok, elapsedMs, error));
    if (this._activeTurnId === turnId) this._activeTurnId = undefined;
  }

  logEvent(event: AgentEvent, lanePrefix?: string): void {
    const p = lanePrefix ? `[${lanePrefix}] ` : "";
    // Text/thinking deltas can arrive dozens of times per second. They are not
    // useful in the audit log (the final assistant message is persisted at turn
    // end), and serializing/writing every token can starve the extension host
    // precisely when the final response starts streaming.
    if (event.type !== "text_delta" && event.type !== "thinking_delta") {
      this._prepare(); // before condensing: a new file starts over on what has been said
      const entry = createStructuredEventEntry(this._context(), event, lanePrefix);
      const data = this._condenser.condense(event, entry.data, lanePrefix);
      if (data !== undefined) this._writeStructured({ ...entry, data });
    }

    switch (event.type) {
      case "iteration_start":
        this._write(`${p}▶ Iteration #${event.iteration}`);
        break;

      case "text_delta":
      case "thinking_delta":
        break;

      case "usage_update":
        this._write(
          `${p}◆ Tokens  in=${event.inputTokens}  out=${event.outputTokens}` +
          `  cacheR=${event.cacheReadTokens}  cacheW=${event.cacheWriteTokens}`,
        );
        break;

      case "pau_receipt":
        this._write(
          event.receipt.skipped
            ? `${p}◇ PAU  skipped (${event.receipt.reason})`
            : `${p}◇ PAU  tokens=${event.receipt.totalTokens}  pau=${Math.round(event.receipt.totalPAU)}` +
              `  grade=${event.receipt.tokenAccountingGrade}  hog=${event.receipt.maxHogScore.toFixed(1)}` +
              `  health=${Math.round(event.receipt.contextHealthScore)}` +
              (event.receipt.cache
                ? `  cacheHit=${Math.round(event.receipt.cache.hitRatio * 100)}%` +
                  `  prefix=${event.receipt.cache.stablePrefixRatio == null ? "n/a" : `${Math.round(event.receipt.cache.stablePrefixRatio * 100)}%`}`
                : "") +
              (event.receipt.economics?.amortized != null
                ? `  amortized=${event.receipt.economics.amortized ? "yes" : "no"}`
                : ""),
        );
        break;

      case "context_report":
        this._write(`${p}◇ Context  ${formatContextReportLine(event.report)}`);
        break;

      case "runtime_state": {
        const line = `${p}◌ Runtime  ctx=${event.state.usagePct == null ? "n/a" : `${Math.round(event.state.usagePct)}%`}` +
          `  compact=${event.state.compressionCount}` +
          `${event.state.isCompacting ? "  [compacting]" : ""}`;
        if (this._lastRuntimeLine.get(p) === line) break;
        this._lastRuntimeLine.set(p, line);
        this._write(line);
        break;
      }

      case "tool_call_start":
        this._write(
          `${p}⚙  ${event.toolName.padEnd(22)} [${event.toolCallId.slice(-6)}]` +
          `  ${buildPromptPreview(event.inputPreview, 150)}`,
        );
        break;

      case "tool_call_result": {
        const icon = event.ok ? "✓" : "✗";
        this._write(
          `${p}${icon}  ${event.toolName.padEnd(22)} [${event.toolCallId.slice(-6)}]` +
          `  (${event.elapsedMs}ms)  ${buildPromptPreview(event.summary, 100)}`,
        );
        if (!event.ok && event.result) {
          const errMsg = typeof event.result === "object" && event.result !== null &&
            "error" in event.result
            ? String((event.result as Record<string, unknown>)["error"])
            : JSON.stringify(event.result).slice(0, 200);
          this._write(`${p}    ⚠  ${buildPromptPreview(errMsg, 200)}`);
        }
        break;
      }

      case "background_started":
        this._write(`${p}◐  In the background      [${event.toolCallId.slice(-6)}]  ${buildPromptPreview(event.purpose, 150)}`);
        break;

      case "execution_diagnostic":
        this._write(`${p}[${event.level.toUpperCase().padEnd(5)}] ${event.message}`);
        break;

      case "provider_activity":
        if (event.phase !== "idle" && event.phase !== "waiting") this._write(`${p}[PROVIDER] ${event.message}`);
        break;

      case "approval_pending":
        this._write(
          `${p}⚠  Approval pending  [tier:${event.tier}]` +
          `  ${event.description.slice(0, 100)}`,
        );
        break;

      case "approval_result":
        this._write(`${p}   → ${event.granted ? "Granted" : "Denied"}  [${event.toolCallId.slice(-6)}]`);
        break;

      case "approval_review":
        this._write(event.verdict === "bypassed"
          ? `${p}   ⚖ Not asked: ${event.reason}  [${event.toolCallId.slice(-6)}]`
          : `${p}   ⚖ Auto mode ${event.verdict === "allowed" ? "approved" : "escalated to you"}: ${event.reason}  [${event.toolCallId.slice(-6)}]`);
        break;

      case "question_card_pending":
        this._write(`${p}?  Question${event.questions.length > 1 ? `s (${event.questions.length})` : ""}: ${event.questions.map((q) => q.question).join(" / ").slice(0, 100)}`);
        break;

      case "question_card_result":
        this._write(`${p}   → Answered: ${event.described.map((answer) => `"${answer}"`).join(", ")}`);
        break;

      case "steer_delivered":
        this._write(`${p}✉  User message delivered mid-run (${event.ids.length})`);
        break;

      case "turn_complete":
        this._write(`${p}■  Complete  stopReason=${event.stopReason}  iter=${event.iterations}`);
        break;

      case "error":
        this._write(`${p}✗  ERROR: ${buildPromptPreview(event.message, 200)}`);
        break;

      // A retryable failure struck mid-generation and the partial answer was discarded. Worth a
      // line of its own: the retry that follows re-streams the turn, so without this the log
      // shows a response that restarts from nothing for no visible reason.
      case "turn_reset":
        this._write(`${p}↺  Stream failed mid-response, discarding partial output: ${buildPromptPreview(event.reason, 160)}`);
        break;

      case "subagent_lane_start":
        this._write(
          `[LANE:${event.laneId.slice(-6)}] ▶ Started  "${event.label}"  ` +
          `task: ${event.task.replace(/\s+/g, " ").slice(0, 80)}`,
        );
        break;

      case "subagent_lane_event":
        this.logEvent(event.event, `LANE:${event.laneId.slice(-6)}`);
        break;

      case "subagent_lane_complete":
        this._write(
          `[LANE:${event.laneId.slice(-6)}] ${event.ok ? "✓" : "✗"}  "${event.label}"` +
          `  ${event.ok ? "OK" : (event.error ?? "failed")}` +
          `  (${event.elapsedMs}ms, ${event.toolRounds} rounds)`,
        );
        break;

      default: {
        // A new AgentEvent variant reaches the structured sink above but would vanish from the
        // readable log with no error at all — the gap only surfaces when someone is reading a log
        // to explain an outage. Fail the build instead: this assignment stops compiling the moment
        // a variant is added or renamed without a case here.
        const unhandled: never = event;
        void unhandled;
        break;
      }
    }
  }

  /** The code a model wrote to call its tools with, which the calls alone do not show. */
  logScript(source: string): void {
    this._writeStructured({ ...this._context(), kind: "script", data: { source: redactSecretsInText(source).slice(0, MAX_SCRIPT_CHARS), chars: source.length } });
    this._write(`⌘  Script  ${buildPromptPreview(source, 150)}`);
  }

  get stats(): LogStats {
    return { turnCount: this._turnCount, logPath: this.getLogPath() };
  }

  /** The folder this project's logs are in, and the chat now being logged, for an export. */
  get source(): { folder: string; sessionId: string | undefined } {
    return { folder: this._files.folder, sessionId: this._sessionId };
  }

  show(): void {
    this._channel.show(true);
  }

  /** The readable log of this chat, or the folder when nothing has been written yet. */
  getLogPath(): string {
    return this._files.pathOf("log") ?? this._files.folder;
  }

  clear(): void {
    this._channel.clear();
  }

  dispose(): void {
    clearTimeout(this._tidyTimer);
    this._files.dispose();
    this._channel.dispose();
  }
}
