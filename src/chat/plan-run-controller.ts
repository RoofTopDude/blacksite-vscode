/**
 * Everything the chat does for a plan run: starting it, feeding it what the agent did, settling its
 * gates, taking and restoring snapshots, queued decisions, isolated copies, and the review and
 * report at the end.
 *
 * PlanRunService owns the run itself (its record, status and conductor) and calls back through the
 * host this class gives it. The chat provider owns the session and the turn. This class is what
 * sits between the two, and reaches the chat only through RunControllerHost.
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { buildSanitizedProcessEnv } from "@blacksite/local-runtime";
import type { ProviderName } from "@blacksite-agent/llm";
import type { AgentSession } from "../agent-session.js";
import type { AgentEvent, TurnOrigin } from "../agent/contracts.js";
import { outstandingFiles } from "../agent/verification-ledger.js";
import type { ApprovalMode } from "../auto-approval-policy.js";
import { handBypassToCopy, setBypass, takeBypassForCopy } from "../bypass-permissions.js";
import type { BackgroundRunner } from "../background-runner.js";
import type { ExtendedSettings, ProviderSettings } from "./settings-schema.js";
import { loadCheckpoint } from "../checkpoint.js";
import type { RunApprovalContext } from "../continuation/approval-review.js";
import type { EditDiffJournal } from "../edit-diff-journal.js";
import type { GraphAnnotationProvider } from "../graph-annotation-store.js";
import type { LaneContracts } from "../orchestration/lane-contracts.js";
import type { PlanningProvider, PlanningStore, StepEvidence, TaskPlan } from "../planning-store.js";
import type { DeferredDecision, PlanRun, PlanRunCharter, PlanRunIsolation, PlanRunTurnOrigin, PlanRunView } from "../plans/plan-run-model.js";
import type { PlanRunHost, PlanRunService, SnapshotOutcome } from "../plans/plan-run-service.js";
import { buildHandoff, handoffForNextTurn, type HandoffChange } from "../plans/run-handoff.js";
import {
  copyDirtyFiles,
  createIsolatedCopy,
  listRunCopies,
  probeIsolation,
  removeRunCopy,
  seedIsolatedCopy,
  takeRunHandoff,
  writeRunHandoff,
  type IsolatedRunHandoff,
} from "../plans/run-isolation.js";
import { buildPreflight, type PreflightIsolation, type PreflightProject } from "../plans/run-preflight.js";
import { buildRunReport, runReportTitle } from "../plans/run-report.js";
import type { StepChange } from "../plans/run-tripwires.js";
import { defaultGitRun, StepSnapshotter, type RestorePlan } from "../plans/step-snapshots.js";
import type { RequestMode } from "../request-modes.js";
import type { PersistedSessionState, SessionRestoreState } from "../session-state.js";
import { advise } from "../toolchains/advisor.js";
import type { ToolchainInventoryCache } from "../toolchains/inventory.js";
import { needsForFiles, projectsOwning } from "../toolchains/project-needs.js";
import type { Platform } from "../toolchains/recipes.js";
import { describeAnswer, readAnswer } from "../shared/questions.js";
import type { AttentionCenter } from "./attention.js";

/** Set in a window opened on an isolated run copy: where the copy came from. Workspace state. */
const RUN_COPY_STATE_KEY = "blacksite.planRuns.isolatedCopy";

/** What one turn did, as the stream reported it. */
export interface TurnSummary {
  stopReason: string;
  text: string;
  toolCalls: number;
  approvalPending: boolean;
  questionPending: boolean;
  errored: boolean;
  /** The last tool call that failed, for the handoff written if the run stops. */
  lastFailure?: { tool: string; error: string };
  /** Rounds the turn used, from its terminal event. */
  iterations: number;
}

/** What a plan run needs from the chat it runs in. */
export interface RunControllerHost {
  readonly context: vscode.ExtensionContext;
  readonly workspaceRoot: string;
  readonly planning: PlanningStore;
  readonly graphAnnotations: GraphAnnotationProvider | undefined;
  /** The composed content of each mid-run message not yet delivered. */
  readonly steerLog: Map<string, string>;
  runner(): BackgroundRunner;
  editDiffs(): EditDiffJournal;
  toolchains(): ToolchainInventoryCache;
  view(): vscode.WebviewView | undefined;
  /** The webview has said ready since it was last (re)resolved. */
  viewReady(): boolean;
  /** The count on Blacksite's icon, which stays up whichever page is on screen. */
  setBadge(badge: vscode.ViewBadge | undefined): void;
  session(): AgentSession | null;
  liveTurnId(): string | undefined;
  /** The turn failed before it began, so nothing is live. */
  endTurn(): void;
  post(message: Record<string, unknown>): void;
  settings(): ExtendedSettings;
  providerSettings(provider: ProviderName, settings: ExtendedSettings): ProviderSettings;
  workspaceRoots(): string[];
  approvalMode(): ApprovalMode;
  laneContracts(): LaneContracts;
  /** Why no turn may start, when the session has spent its ceiling. */
  spendCeilingMessage(): string | undefined;
  postRunError(message: string, where?: { id?: string }): void;
  postSessionState(): void;
  modelCredential(provider: ProviderName): Promise<string | undefined>;
  /** Why the chat's current provider cannot carry out a plan run, if it cannot. */
  unavailable(): string | undefined;
  ensureSession(): Promise<AgentSession | null>;
  startSession(apiKey: string): Promise<AgentSession>;
  restoreSession(session: AgentSession, messages: SessionRestoreState["messages"], state?: PersistedSessionState, sessionId?: string): void;
  /** Start a turn, waiting for one that is still winding down. */
  send(
    content: string,
    meta: { inputChars: number; promptPreview: string; mentionCount: number; contextLabel?: string },
    media: undefined,
    request: { requestMode?: RequestMode; preserveRequestMode?: boolean; userText?: string; origin?: TurnOrigin; seam?: string },
  ): Promise<void>;
}

/** The line that names what a queued decision is about. */
function decisionSummary(decision: DeferredDecision): string {
  return (decision.description.split("\n").find((line) => line.trim()) ?? decision.description).trim().slice(0, 240);
}

/** The agent's last paragraph, trimmed, for a note about where it stopped. */
function lastNarration(text: string): string | undefined {
  const paragraphs = text.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
  const last = paragraphs.at(-1);
  if (!last) return undefined;
  return last.length > 240 ? `${last.slice(0, 239)}…` : last;
}

/** Which kind of write-up a stop deserves, or undefined when the turn simply finished. */
function handoffReasonFor(stopReason: string): "max_iterations" | "cancelled" | "paused" | "error" | undefined {
  switch (stopReason) {
    case "max_iterations": return "max_iterations";
    case "cancelled": return "cancelled";
    case "paused": return "paused";
    case "error":
    case "protocol_violation":
    case "context_window_exceeded":
    case "refusal": return "error";
    default: return undefined;
  }
}

export class PlanRunController {
  constructor(private readonly _host: RunControllerHost) {}

  /** The plan run in progress, if any. Set by the extension once it exists. */
  service?: PlanRunService;
  /** Everything waiting on the user, shared with the badge, status bar and toasts. */
  attention?: AttentionCenter;
  /** Files each finished tool call changed while a plan run was active, for step evidence. */
  private readonly _fileLog: Array<{ at: number; path: string; additions: number; deletions: number }> = [];
  /** Checks that cleared files while a plan run was active, for step evidence. */
  private readonly _checkLog: Array<{ at: number; label: string }> = [];
  private _lastCheckStamp = 0;

  /** Flies the Codebase Map to a file. Set by the extension once the Map exists. */
  private _revealOnMap?: (path: string) => void;

  setMapRevealer(reveal: (path: string) => void): void {
    this._revealOnMap = reveal;
  }

  /** Show where the run is working: the last file it changed, else the first the current phase names. */
  showOnMap(): void {
    const run = this.service?.current;
    const touched = this._fileLog.at(-1)?.path;
    let target = touched;
    if (!target && run) {
      const plan = this._host.planning.read().plans.find((entry) => entry.id === run.planId);
      const view = this.service?.view();
      const phase = plan?.phases.find((entry) => entry.id === view?.currentStep?.phaseId) ?? plan?.phases.find((entry) => entry.files?.length);
      target = phase?.files?.[0];
    }
    if (!target) {
      this._host.post({ type: "plan_run_notice", level: "info", message: "The run has not touched any files yet, and its current phase names none." });
      return;
    }
    if (this._revealOnMap) this._revealOnMap(target);
    else void vscode.commands.executeCommand("blacksite.map.focus");
  }

  /** The plan whose preflight card should open as soon as the chat is on screen. */
  private _pendingPreflightPlanId?: string;

  /** Show the chat and open the preflight card for a plan, from the Plans panel or a command. */
  async openPreflight(planId: string): Promise<void> {
    this._pendingPreflightPlanId = planId;
    await vscode.commands.executeCommand("blacksite.chat.focus");
    await this.flushPendingPreflight();
  }

  async flushPendingPreflight(): Promise<void> {
    const planId = this._pendingPreflightPlanId;
    if (!planId || !this._host.viewReady()) return;
    this._pendingPreflightPlanId = undefined;
    await this.preflight(planId);
  }

  /**
   * The plan run a gate belongs to while it is working, with what its reviewer should know.
   * Undefined when no run is working (none, paused, interrupted, ended).
   */
  gateContext(): { charter: PlanRunCharter; runBranch?: string; review: () => RunApprovalContext } | undefined {
    const runs = this.service;
    const run = runs?.active;
    if (!runs || !run || (run.status !== "running" && run.status !== "waiting_user")) return undefined;
    return {
      charter: run.charter,
      runBranch: runs.runBranch(),
      review: () => {
        let plan: TaskPlan | undefined;
        try { plan = this._host.planning.read().plans.find((entry) => entry.id === run.planId); } catch { /* reviewed without the plan */ }
        const current = runs.view()?.currentStep;
        const phase = plan?.phases.find((entry) => entry.id === current?.phaseId);
        const step = phase?.steps.find((entry) => entry.id === current?.stepId);
        return {
          planTitle: plan?.title ?? run.planTitle,
          phaseTitle: phase?.title,
          stepTitle: step?.title,
          acceptanceCriteria: [...(step?.acceptanceCriteria ? [step.acceptanceCriteria] : []), ...(phase?.acceptanceCriteria ?? [])],
          territory: [...new Set((plan?.phases ?? []).flatMap((entry) => entry.files ?? []))],
        };
      },
    };
  }

  /** One-shot approvals the user gave to queued decisions, by the call they cover. Run-scoped. */
  private readonly _preapprovals = new Map<string, string>();

  takePreapproval(fingerprint: string): string | undefined {
    const id = this._preapprovals.get(fingerprint);
    if (id) this._preapprovals.delete(fingerprint);
    return id;
  }

  /** Set by the extension once the plan run service and attention center exist. */
  attach(service: PlanRunService, attention: AttentionCenter): void {
    this.service = service;
    this.attention = attention;
    attention.onChange((items) => {
      this._host.post({ type: "attention_state", items });
      this.applyAttentionBadge();
    });
  }

  // ── Plan runs ─────────────────────────────────────────────────────────────────

  /** What a plan run needs from the chat: the session, turns, and the webview. */
  serviceHost(): PlanRunHost {
    return {
      sessionInfo: () => {
        const session = this._host.session();
        if (!session) return undefined;
        const settings = this._host.settings();
        return {
          sessionId: session.sessionId,
          provider: settings.provider,
          model: this._host.providerSettings(settings.provider, settings).model,
          messageCount: session.history.length,
        };
      },
      isTurnLive: () => !!this._host.liveTurnId() || this._host.runner().busy,
      launchTurn: (message, options) => { void this._launchTurn(message, options); },
      requestPause: () => { this._host.session()?.requestPause(); },
      cancelTurn: () => { this._host.runner().cancel(); },
      retryProviderNow: () => { this._host.session()?.retryProviderNow(); },
      endGrants: () => {
        this._host.session()?.clearApprovalGrants();
        // An approval given to a queued decision belongs to the run it was queued in.
        this._preapprovals.clear();
        this._pendingDecisionNotes.length = 0;
      },
      collectEvidence: (context) => this._collectStepEvidence(context),
      recordStepReceipt: (context) => this._host.laneContracts().recordStepReceipt(context),
      captureSnapshot: ({ label, plan }) => this._captureSnapshot(label, plan),
      saveReport: (run, plan) => this._saveReport(run, plan),
      compareSnapshots: (from, to) => this._compareSnapshots(from, to),
      failingCheck: () => {
        const verification = this._host.session()?.runtimeState.verification;
        return verification?.status === "failed" ? verification.method ?? "a check" : undefined;
      },
      publish: (view) => this._publish(view),
    };
  }

  /** What changed on disk between two captured states, across every project, workspace-relative. */
  private async _compareSnapshots(from: Record<string, string>, to: Record<string, string>): Promise<StepChange[]> {
    const base = this._host.workspaceRoots()[0] ?? this._host.workspaceRoot;
    const changes: StepChange[] = [];
    for (const [root, tree] of Object.entries(to)) {
      const before = from[root];
      if (!before || before === tree) continue;
      for (const change of await this._snapshots.changedFiles(root, before, tree)) {
        const relative = path.relative(base, path.join(root, change.path)).replace(/\\/g, "/");
        changes.push({ status: change.status, path: relative });
      }
    }
    return changes;
  }

  private _publish(view: PlanRunView | null): void {
    this._host.post({ type: "plan_run_state", run: view });
    this._host.runner().setRunView(view);
    // A run that ended in front of the user needs no reminder in the status bar.
    if (view && (view.status === "completed" || view.status === "stopped" || view.status === "budget_exhausted")
      && this._host.view()?.visible && vscode.window.state.focused) this._host.runner().acknowledgeRun();
  }

  /** A webview that just connected has neither the run nor the attention list. */
  replayState(): void {
    this._host.post({ type: "plan_run_state", run: this.service?.view() ?? null });
    this._host.post({ type: "attention_state", items: this.attention?.list() ?? [] });
  }

  applyAttentionBadge(): void {
    const pressing = (this.attention?.list() ?? []).filter((item) => item.severity === "needs_you" || item.severity === "error");
    this._host.setBadge(pressing.length > 0
      ? { value: pressing.length, tooltip: pressing.slice(0, 5).map((item) => item.title).join("\n") }
      : undefined);
  }

  /**
   * The plan tool, with one addition: when a step finishes during a plan run, the answer waits
   * for the restore point to be taken. Otherwise the agent would be a tool call into the next
   * step before the files were recorded, and "restore to after step 7" would include step 8.
   */
  planning(): PlanningProvider {
    return {
      dispatch: async (op, payload, ctx) => {
        const result = await this._host.planning.dispatch(op, payload, ctx);
        if (op === "update" && this.service?.active) await this.service.settleSnapshots();
        return result;
      },
    };
  }

  /** Start a turn on behalf of a plan run: the first one, or one that picks it up after a stop. */
  private async _launchTurn(
    message: string,
    options: { origin: PlanRunTurnOrigin; userText: string; label: string },
  ): Promise<void> {
    try {
      const unavailable = this._host.unavailable();
      if (unavailable) throw new Error(unavailable);
      const run = this.service?.current;
      if (options.origin === "resume" && run && !(await this._restoreSession(run.sessionId, run.model))) {
        this.service?.pause();
        return;
      }
      const session = await this._host.ensureSession();
      if (!session) {
        this.service?.pause();
        return;
      }
      const blocked = this._host.spendCeilingMessage();
      if (blocked) {
        this._host.postRunError(blocked);
        this.service?.pause();
        return;
      }
      const starting = options.origin === "run";
      message = `${this.takeDecisionNotes()}${message}`;
      await this._host.send(
        message,
        { inputChars: message.length, promptPreview: options.userText, mentionCount: 0, contextLabel: options.label },
        undefined,
        {
          // Executing a plan is never the read-only planning profile, whatever the chat was set to.
          requestMode: starting ? "auto" : undefined,
          preserveRequestMode: !starting,
          userText: starting ? options.userText : undefined,
          origin: options.origin,
          seam: starting ? `Plan run started — ${run?.planTitle ?? "plan"}` : "Plan run resumed",
        },
      );
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this._host.postRunError(text, { id: this._host.liveTurnId() ?? `run_${Date.now()}` });
      this._host.endTurn();
      this.service?.pause();
    }
  }

  /**
   * Put the conversation back the way the interrupted run left it. Prefers the checkpoint, which
   * is written after every tool round, over the session store, which is written after each turn.
   * Returns false when the user declined a model change, so the caller leaves the run paused.
   */
  private async _restoreSession(sessionId: string, runModel?: string): Promise<boolean> {
    if (this._host.session()?.sessionId === sessionId) return true;
    const cp = loadCheckpoint(this._host.context);
    if (!cp || cp.sessionId !== sessionId) return true;
    const settings = this._host.settings();
    const current = this._host.providerSettings(settings.provider, settings).model;
    const was = runModel || cp.model;
    if (was && current && was !== current) {
      const answer = await vscode.window.showWarningMessage(
        `Blacksite: this run was using ${was}, and the chat is now set to ${current}. Continue with ${current}?`,
        { modal: false },
        "Continue",
        "Cancel",
      );
      if (answer !== "Continue") return false;
    }
    const apiKey = await this._host.modelCredential(settings.provider);
    if (!apiKey) return false;
    const session = await this._host.startSession(apiKey);
    this._host.restoreSession(session, cp.messages, cp.state, cp.sessionId);
    this._host.post({ type: "history_restored", messages: session.history });
    this._host.postSessionState();
    return true;
  }

  /** Feeds the plan run and the attention center from the same stream the transcript reads. */
  observe(event: AgentEvent): void {
    const inner = event.type === "subagent_lane_event" ? event.event : event;
    const laneId = event.type === "subagent_lane_event" ? event.laneId : undefined;
    // A lane's own runtime state describes the lane, not the run.
    if (!(laneId && inner.type === "runtime_state")) this.service?.noteAgentEvent(inner as unknown as { type: string });

    if (inner.type === "tool_call_result" && inner.ok && this.service?.active) {
      for (const diff of inner.diffs ?? []) {
        this._fileLog.push({ at: Date.now(), path: diff.path, additions: diff.additions, deletions: diff.deletions });
      }
      if (this._fileLog.length > 5000) this._fileLog.splice(0, this._fileLog.length - 5000);
    } else if (inner.type === "tool_call_result" && !inner.ok && this.service?.active) {
      // A queued gate is not a failure; the same real failure over and over is a tripwire.
      const result = inner.result as { deferred?: unknown; error?: unknown } | undefined;
      if (result?.deferred !== true) this.service.noteToolFailure(inner.toolName, typeof result?.error === "string" ? result.error : inner.summary);
    } else if (inner.type === "tool_call_start") {
      this.service?.noteProgress();
    } else if (inner.type === "runtime_state" && !laneId) {
      const verification = inner.state.verification;
      if (verification.status === "passed" && verification.updatedAt && verification.updatedAt > this._lastCheckStamp) {
        this._lastCheckStamp = verification.updatedAt;
        this._checkLog.push({ at: verification.updatedAt, label: verification.method ?? "a check" });
        if (this._checkLog.length > 500) this._checkLog.splice(0, this._checkLog.length - 500);
        this.service?.notePassedCheck(verification.method ?? "a check");
      }
    }

    const center = this.attention;
    if (!center) return;
    const id = (toolCallId: string): string => `gate:${laneId ?? ""}:${toolCallId}`;
    switch (inner.type) {
      case "approval_pending":
        center.raise({
          id: id(inner.toolCallId),
          kind: "approval",
          severity: "needs_you",
          source: laneId ? "lane" : "chat",
          title: laneId ? "Approval needed in a lane" : "Approval needed",
          detail: inner.description.slice(0, 300),
          at: Date.now(),
          ...(laneId ? { lane: laneId } : {}),
        });
        break;
      case "question_card_pending":
        center.raise({
          id: id(inner.toolCallId),
          kind: "question",
          severity: "needs_you",
          source: laneId ? "lane" : "chat",
          title: laneId ? "A lane has a question" : "The agent has a question",
          detail: inner.questions[0]?.question?.slice(0, 300),
          at: Date.now(),
          ...(laneId ? { lane: laneId } : {}),
        });
        break;
      case "approval_result":
      case "question_card_result":
        center.resolve(id(inner.toolCallId));
        break;
      default:
        break;
    }
  }

  /**
   * The harness's account of a turn that has just ended: handed to the plan run, and written up as
   * a note when the turn stopped short so the user sees where it got to and the next turn is told.
   */
  settleTurn(
    session: AgentSession,
    turnId: string,
    summary: TurnSummary,
    turnError: string | undefined,
    changed: ReadonlyMap<string, { additions: number; deletions: number }>,
  ): void {
    const stop = summary.stopReason || (turnError ? "error" : "");
    const verification = session.runtimeState.verification;
    const changes: HandoffChange[] = [...changed].map(([file, counts]) => ({ path: file, ...counts }));
    const facts = {
      changes,
      unverifiedFiles: outstandingFiles(verification),
      verificationFailed: verification.status === "failed",
      lastFailure: summary.lastFailure,
      lastNarration: lastNarration(summary.text),
      toolCalls: summary.toolCalls,
      stepMoves: [] as string[],
    };
    const maxIterations = this._host.settings().maxIterations;
    const detail = turnError && !turnError.startsWith("Terminal stop:") ? turnError : undefined;
    let handoff = this.service?.noteTurnEnd({
      turnId,
      stopReason: stop,
      iterations: summary.iterations,
      errored: summary.errored || !!turnError,
      errorMessage: detail,
      facts,
      maxIterations,
    });
    const reason = handoffReasonFor(stop);
    // Outside a plan run a bare cancel needs no write-up; one that left changes behind does.
    if (!handoff && reason && !(reason === "cancelled" && changes.length === 0)) {
      handoff = buildHandoff({
        reason,
        detail,
        changes,
        unverifiedFiles: facts.unverifiedFiles,
        verificationFailed: facts.verificationFailed,
        lastFailure: facts.lastFailure,
        lastNarration: facts.lastNarration,
        iterations: summary.iterations,
        maxIterations,
      });
    }
    if (handoff) {
      this._host.post({ type: "run_handoff", id: turnId, reason: reason ?? stop, text: handoff });
      session.setRunNotice(handoffForNextTurn(handoff));
    }
  }

  /** What a step was shown to have, from what the run saw while the step was open. */
  private _collectStepEvidence(context: { phaseId: string; stepId: string; startedAt?: number; now: number }): StepEvidence | undefined {
    const since = context.startedAt ?? 0;
    const normalize = (value: string): string => value.replace(/\\/g, "/").replace(/^\.\//, "");
    const changed = new Set<string>();
    for (const entry of this._fileLog) if (entry.at >= since) changed.add(normalize(entry.path));
    const verification = this._host.session()?.runtimeState.verification;
    const owed = new Set((verification ? outstandingFiles(verification) : []).map(normalize));
    const checks = [...new Set(this._checkLog.filter((entry) => entry.at >= since).map((entry) => entry.label))].slice(0, 8);
    return {
      checks,
      unverified: [...changed].filter((file) => owed.has(file)).slice(0, 50),
      filesChanged: [...changed].slice(0, 100),
      at: new Date(context.now).toISOString(),
    };
  }

  async preflight(planId: string): Promise<void> {
    const plan = this._host.planning.read().plans.find((entry) => entry.id === planId);
    if (!plan) {
      this._host.post({ type: "plan_run_notice", level: "error", message: "That plan no longer exists." });
      return;
    }
    const [projects, isolation] = await Promise.all([this._preflightProjects(plan), this._probeIsolation()]);
    this._host.post({
      type: "plan_run_preflight",
      report: buildPreflight({ plan, projects, approvalMode: this._host.approvalMode(), runOpen: !!this.service?.active, isolation }),
    });
  }

  /** The projects an open plan will touch, with the toolchain problems that would stall it. */
  private async _preflightProjects(plan: TaskPlan): Promise<PreflightProject[]> {
    const roots = this._host.workspaceRoots();
    const declared = new Set<string>();
    for (const phase of plan.phases) {
      if (!phase.steps.some((step) => step.status !== "completed")) continue;
      for (const file of phase.files ?? []) declared.add(file);
    }
    if (declared.size === 0 || roots.length === 0) return [];
    const absolute = [...declared].map((file) => (path.isAbsolute(file) ? file : path.join(roots[0]!, file)));
    try {
      const projects = needsForFiles(roots, absolute);
      if (projects.length === 0) return [];
      const report = advise({
        projects,
        inventory: this._host.toolchains().current(),
        platform: process.platform as Platform,
        installedExtensions: new Set(vscode.extensions.all.map((extension) => extension.id.toLowerCase())),
        inPlayFiles: absolute,
      });
      return report.projects.map((verdict) => ({
        name: verdict.display,
        root: path.relative(roots[0]!, verdict.dir) || ".",
        files: projectsOwning(projects, absolute).some((owner) => owner.dir === verdict.dir)
          ? absolute.filter((file) => !path.relative(verdict.dir, file).startsWith("..")).length
          : 0,
        issues: verdict.items
          .filter((item) => item.kind !== "ok" && item.kind !== "auto" && item.kind !== "info")
          .map((item) => item.message),
      }));
    } catch {
      // A toolchain probe failing must not stop a run from being offered.
      return [];
    }
  }

  async start(planId: string, charter: unknown, isolation?: PlanRunIsolation): Promise<void> {
    const runs = this.service;
    if (!runs) return;
    const unavailable = this._host.unavailable();
    if (unavailable) {
      this._host.post({ type: "plan_run_notice", level: "error", message: unavailable });
      return;
    }
    const record = charter && typeof charter === "object" && !Array.isArray(charter) ? charter as Record<string, unknown> : {};
    if (record.isolated === true && !isolation) {
      await this._startIsolated(planId, record);
      return;
    }
    const session = await this._host.ensureSession();
    if (!session) return;
    const blocked = this._host.spendCeilingMessage();
    if (blocked) {
      this._host.post({ type: "plan_run_notice", level: "error", message: blocked });
      return;
    }
    this._fileLog.length = 0;
    this._checkLog.length = 0;
    this._startSeq = this._host.editDiffs().sequence;
    this._preapprovals.clear();
    this._pendingDecisionNotes.length = 0;
    // A run started in a window that is itself an isolated copy is that copy's run, however it was started.
    const copy = isolation ?? this._host.context.workspaceState.get<PlanRunIsolation>(RUN_COPY_STATE_KEY);
    const result = runs.start({ planId, charter: record, ...(copy ? { isolation: copy } : {}) });
    if (!result.ok) this._host.post({ type: "plan_run_notice", level: "error", message: result.error });
  }

  // ── Plan run: isolated copies ───────────────────────────────────────────────

  private _gitCache?: ReturnType<typeof defaultGitRun>;

  private get _git(): ReturnType<typeof defaultGitRun> {
    this._gitCache ??= defaultGitRun(buildSanitizedProcessEnv());
    return this._gitCache;
  }

  /**
   * A user-level blacksite.workspaceRoot applies to every window as written, the copy's included,
   * so the run there would work on that folder instead of the copy. Isolation is refused rather
   * than quietly not isolated.
   */
  private _globalRootOverride(): string | undefined {
    return vscode.workspace.getConfiguration("blacksite").inspect<string>("workspaceRoot")?.globalValue?.trim() || undefined;
  }

  private async _probeIsolation(): Promise<PreflightIsolation> {
    const copy = this._host.context.workspaceState.get<PlanRunIsolation>(RUN_COPY_STATE_KEY);
    if (copy) return { available: false, reason: `This window is already an isolated copy, on branch ${copy.branch}.`, dirtyFiles: 0, notes: [] };
    const fixedRoot = this._globalRootOverride();
    if (fixedRoot) {
      return { available: false, reason: `Your user setting blacksite.workspaceRoot (${fixedRoot}) fixes every window to one folder, so a copy would not be isolated.`, dirtyFiles: 0, notes: [] };
    }
    try {
      const probe = await probeIsolation(this._host.workspaceRoot, this._git);
      return { available: probe.available, reason: probe.reason, branch: probe.branch, head: probe.head, dirtyFiles: probe.dirtyFiles, notes: probe.notes };
    } catch (error) {
      return { available: false, reason: `Could not check for git: ${error instanceof Error ? error.message : String(error)}`, dirtyFiles: 0, notes: [] };
    }
  }

  /**
   * Make the copy, put the plan in it, and open it in its own window, which starts the run.
   * Nothing in this window changes: no files, no branch, no run.
   */
  private async _startIsolated(planId: string, charter: Record<string, unknown>): Promise<void> {
    const notice = (message: string, level: "info" | "error" = "error"): void => { this._host.post({ type: "plan_run_notice", level, message }); };
    if (this.service?.active) return notice("A plan run is already open. Resume or stop it first.");
    const plan = this._host.planning.read().plans.find((entry) => entry.id === planId);
    if (!plan) return notice("That plan no longer exists.");
    if (this._globalRootOverride()) return notice("Your user setting blacksite.workspaceRoot fixes every window to one folder, so a copy would not be isolated. Clear it, or run here.");
    const probe = await probeIsolation(this._host.workspaceRoot, this._git);
    if (!probe.available) return notice(probe.reason ?? "An isolated copy cannot be made here.");
    notice("Making an isolated copy…", "info");
    const made = await createIsolatedCopy({ probe, planTitle: plan.title, home: os.homedir(), suffix: crypto.randomUUID().replace(/-/g, "").slice(0, 6), git: this._git });
    if (!made.ok) return notice(`The isolated copy could not be made: ${made.error}`);
    const { copy } = made;
    seedIsolatedCopy(this._host.workspaceRoot, copy.copyRoot);
    const { isolated: _isolated, ...rest } = charter;
    const handoff: IsolatedRunHandoff = {
      schema: 1,
      planId,
      charter: rest,
      createdAt: Date.now(),
      branch: copy.branch,
      base: { root: this._host.workspaceRoot, branch: copy.baseBranch, head: copy.head },
      worktreePath: copy.worktreePath,
    };
    try {
      writeRunHandoff(copy.copyRoot, handoff);
      // Bypass belongs to a project, and the copy opens as a new one. The run was started with it.
      if (this._host.approvalMode() === "bypass") await handBypassToCopy(this._host.context.globalState, copy.worktreePath);
    } catch (error) {
      return notice(`The copy was made at ${copy.worktreePath}, but the run could not be handed to it: ${error instanceof Error ? error.message : String(error)}`);
    }
    notice(`Opening the copy on branch ${copy.branch} in a new window. The run starts there; nothing here changes.`, "info");
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(copy.copyRoot), { forceNewWindow: true });
  }

  /**
   * In a window opened on an isolated copy: start the run the other window handed over. The
   * handoff is read once and deleted, so a reload does not start it twice.
   */
  async startHandedOff(): Promise<void> {
    const handoff = takeRunHandoff(this._host.workspaceRoot, Date.now());
    if (!handoff) return;
    // The whole point is that the run cannot touch the original. If this window's tools are rooted
    // anywhere but inside the copy, starting it would quietly break that promise.
    const relative = path.relative(path.resolve(handoff.worktreePath), path.resolve(this._host.workspaceRoot));
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      void vscode.window.showErrorMessage(`Blacksite: this window works in ${this._host.workspaceRoot}, not in the copy at ${handoff.worktreePath} (check the blacksite.workspaceRoot setting), so the isolated run was not started.`);
      return;
    }
    const isolation: PlanRunIsolation = {
      branch: handoff.branch,
      ...(handoff.base.branch ? { baseBranch: handoff.base.branch } : {}),
      baseHead: handoff.base.head,
      sourceRoot: handoff.base.root,
      worktreePath: handoff.worktreePath,
    };
    await this._host.context.workspaceState.update(RUN_COPY_STATE_KEY, isolation);
    await vscode.commands.executeCommand("blacksite.chat.focus");
    if (this.service?.active) {
      void vscode.window.showWarningMessage("Blacksite: this copy already has an open plan run, so the handed-over run was not started.");
      return;
    }
    if (await takeBypassForCopy(this._host.context.globalState, this._host.workspaceRoot)) {
      await setBypass(this._host.context.workspaceState, true);
      this._host.post({ type: "approval_mode", mode: "bypass" });
    }
    await this.start(handoff.planId, handoff.charter, isolation);
    if (!this.service?.active) {
      // Most often a missing API key in this window. The preflight lets the user start it by hand.
      void vscode.window.showWarningMessage(
        `Blacksite: the run could not start in this copy by itself. Start it from the plan when you are ready; it will run on branch ${handoff.branch}.`,
      );
      await this.openPreflight(handoff.planId);
    }
  }

  /** The isolated copies of this repository: open one, or remove it. */
  async openCopies(): Promise<void> {
    const copies = await listRunCopies(this._host.workspaceRoot, this._git);
    if (copies.length === 0) {
      void vscode.window.showInformationMessage("Blacksite: this repository has no isolated run copies.");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      copies.map((copy) => ({ label: copy.branch, description: copy.head, detail: copy.path, copy })),
      { title: "Isolated run copies", placeHolder: "Pick a copy to open or remove" },
    );
    if (!picked) return;
    const action = await vscode.window.showQuickPick(
      [
        { label: "Open in a new window", value: "open" as const },
        { label: "Remove the copy", description: "Its branch is kept", value: "remove" as const },
      ],
      { title: picked.copy.branch },
    );
    if (action?.value === "open") {
      await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(picked.copy.path), { forceNewWindow: true });
      return;
    }
    if (action?.value !== "remove") return;
    const dirty = await copyDirtyFiles(picked.copy.path, this._git);
    const warning = dirty
      ? `The copy has ${dirty} uncommitted change${dirty === 1 ? "" : "s"}, and they will be lost. Commits on ${picked.copy.branch} are kept.`
      : `Commits on ${picked.copy.branch} are kept; the folder is deleted.`;
    const choice = await vscode.window.showWarningMessage(`Remove the isolated copy at ${picked.copy.path}?`, { modal: true, detail: warning }, "Remove");
    if (choice !== "Remove") return;
    const removed = await removeRunCopy(this._host.workspaceRoot, picked.copy.path, this._git, !!dirty);
    if (removed.ok) void vscode.window.showInformationMessage(`Blacksite: removed the copy. Branch ${picked.copy.branch} is still there.`);
    else void vscode.window.showErrorMessage(`Blacksite: ${removed.error}`);
  }

  // ── Plan run: decisions queued while the user was away ──────────────────────

  /** Answers to queued decisions that have not reached the agent yet. */
  private readonly _pendingDecisionNotes: string[] = [];

  takeDecisionNotes(): string {
    if (this._pendingDecisionNotes.length === 0) return "";
    return `${this._pendingDecisionNotes.splice(0).join("\n\n")}\n\n`;
  }

  async decide(id: string, outcome: "approve" | "decline" | "answer" | undefined, answers: unknown[]): Promise<void> {
    const runs = this.service;
    const decision = runs?.decision(id);
    const notice = (message: string): void => { this._host.post({ type: "plan_run_notice", level: "error", message }); };
    if (!runs || !decision || !outcome) return notice("That decision is no longer waiting.");
    if (decision.status !== "open") return notice(`${id} has already been answered.`);
    const summary = decisionSummary(decision);
    let note: string;
    if (decision.kind === "question") {
      if (outcome !== "answer") {
        runs.resolveDecision(id, "declined", "Left for the agent to decide");
        note = `[Decision ${id} answered] The user left your question to you ("${summary}"). Choose what is easiest to change later, say what you chose in the step's notes, and carry on.`;
      } else {
        const asked = decision.questions ?? [];
        const given = asked.map((question, index) => readAnswer(question, answers[index]));
        if (asked.length === 0 || given.some((answer) => !answer || answer.declined)) return notice("Answer every question first.");
        const answerText = asked.map((question, index) => `${question.question} → ${describeAnswer(question, given[index]!)}`).join("; ");
        runs.resolveDecision(id, "answered", answerText);
        note = `[Decision ${id} answered] The user answered your question: ${answerText}. Carry on with the step that was waiting on it (mark it in_progress again).`;
      }
    } else if (outcome === "approve") {
      note = this._approve(runs, decision, "Approved");
    } else {
      runs.resolveDecision(id, "declined", "Declined");
      note = `[Decision ${id} answered] The user declined: ${summary}. Do not run it or reach the same result another way. Change the approach, or leave the step blocked with a note saying what it needs.`;
    }
    this._deliverDecisionNote(note);
  }

  /** Settle one queued command or edit as approved. Returns what the agent is told. */
  private _approve(runs: PlanRunService, decision: DeferredDecision, answer: string): string {
    const { id } = decision;
    const summary = decisionSummary(decision);
    if (decision.fingerprint) this._preapprovals.set(decision.fingerprint, id);
    runs.resolveDecision(id, "approved", answer);
    return decision.kind === "edit"
      ? `[Decision ${id} answered] The user approved the edit you queued (${summary}). Make the same edit again; it will apply without asking this once. Then carry on with the step that was waiting on it.`
      : `[Decision ${id} answered] The user approved: ${summary}. Run it again exactly as before; it will go through without asking this once. Then carry on with the step that was waiting on it.`;
  }

  /** The commands and edits the open run has queued. Questions are not approvals, so not those. */
  queuedApprovals(): DeferredDecision[] {
    return this.service?.active ? this.service.openDecisions().filter((decision) => decision.kind !== "question") : [];
  }

  /** Bypass was just turned on: what the run queued goes ahead. One message, so one turn at most. */
  approveQueued(): void {
    const runs = this.service;
    const notes = runs ? this.queuedApprovals().map((decision) => this._approve(runs, decision, "Approved by turning on Bypass permissions")) : [];
    if (notes.length) this._deliverDecisionNote(notes.join("\n\n"));
  }

  /**
   * Get an answer to the agent: into the turn that is running, or into the next turn the run
   * starts. A run that stopped because everything left was waiting on the user starts that turn now.
   */
  private _deliverDecisionNote(note: string): void {
    const session = this._host.session();
    if (session && this._host.liveTurnId()) {
      const steerId = `decision_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      this._host.steerLog.set(steerId, note);
      // No userText: the reviewers read typed requests as intent, and this is the harness relaying an answer.
      session.enqueueSteer({ id: steerId, text: note, userText: "" });
      return;
    }
    this._pendingDecisionNotes.push(note);
    const run = this.service?.active;
    if (run && run.status === "waiting_user" && !this._host.runner().busy) {
      void this._launchTurn("[Plan run] You have answers to decisions the run was waiting on (above). Carry on with the plan.", {
        origin: "steer",
        userText: "Answered queued decisions.",
        label: "plan run",
      });
    }
  }

  // ── Plan run: restore points, report, review ────────────────────────────────

  private _snapshotter?: StepSnapshotter;
  /** The plan run's start on the edit journal, for a review that falls back to it. */
  private _startSeq = 0;
  /** Where each project stood just before the last restore, so it can be undone. */
  private _lastRestore?: { label: string; plans: RestorePlan[] };

  private get _snapshots(): StepSnapshotter {
    if (!this._snapshotter) {
      const storage = this._host.context.storageUri?.fsPath ?? this._host.context.globalStorageUri.fsPath;
      this._snapshotter = new StepSnapshotter({ storageDir: storage }, buildSanitizedProcessEnv());
    }
    return this._snapshotter;
  }

  /** Serves the saved state of a file to the multi-file review. */
  snapshotContentProvider(): vscode.TextDocumentContentProvider {
    return {
      provideTextDocumentContent: async (uri: vscode.Uri): Promise<string> => {
        const query = new URLSearchParams(uri.query);
        const root = query.get("root");
        const tree = query.get("tree");
        if (!root || !tree) return "";
        return (await this._snapshots.fileAt(root, tree, uri.path.replace(/^\/+/, ""))) ?? "";
      },
    };
  }

  /** Remove old private repositories. Called at startup. */
  pruneSnapshots(maxAgeDays: number): void {
    try { this._snapshots.prune(maxAgeDays); } catch { /* best effort */ }
  }

  /**
   * The project folders a plan run works in: the projects its phases name, and any the run has
   * edited in since. Only these are captured, so a workspace of twenty codebases costs what the
   * two the plan touches cost.
   */
  private _snapshotRoots(plan: TaskPlan): string[] {
    const roots = this._host.workspaceRoots();
    if (roots.length === 0) return [];
    const inside = (parent: string, child: string): boolean => {
      const relative = path.relative(parent, child);
      return !relative.startsWith("..") && !path.isAbsolute(relative);
    };
    const owners = new Set<string>();
    const consider = (file: string): void => {
      const absolute = path.isAbsolute(file) ? file : path.join(roots[0]!, file);
      const containing = roots.filter((root) => inside(root, absolute)).sort((a, b) => b.length - a.length)[0] ?? roots[0]!;
      let owner = containing;
      const relative = this._host.graphAnnotations?.projectRootOf?.(absolute);
      if (relative) {
        const candidate = path.isAbsolute(relative) ? relative : path.join(containing, relative);
        try { if (fs.statSync(candidate).isDirectory() && inside(containing, candidate)) owner = candidate; } catch { /* keep the workspace folder */ }
      }
      owners.add(owner);
    };
    for (const phase of plan.phases) for (const file of phase.files ?? []) consider(file);
    for (const entry of this._fileLog) consider(entry.path);
    return owners.size ? [...owners] : roots;
  }

  private async _captureSnapshot(label: string, plan: TaskPlan): Promise<SnapshotOutcome | undefined> {
    const roots = this._snapshotRoots(plan);
    if (roots.length === 0) return { projects: {}, skipped: "no project folders to capture" };
    const outcome = await this._snapshots.capture(roots);
    void label;
    return outcome;
  }

  private async _saveReport(run: PlanRun, plan: TaskPlan | undefined): Promise<string | undefined> {
    const files = new Map<string, { additions: number; deletions: number }>();
    for (const entry of this._fileLog) {
      if (entry.at < run.startedAt) continue;
      const existing = files.get(entry.path) ?? { additions: 0, deletions: 0 };
      existing.additions += entry.additions;
      existing.deletions += entry.deletions;
      files.set(entry.path, existing);
    }
    const verification = this._host.session()?.runtimeState.verification;
    const markdown = buildRunReport(run, plan, {
      filesChanged: [...files].map(([file, counts]) => ({ path: file, ...counts })),
      unverifiedNow: verification ? outstandingFiles(verification) : [],
    });
    const result = await this._host.planning.dispatch(
      "docWrite",
      { planId: run.planId, title: runReportTitle(run), body: markdown, kind: "notes" },
      { sessionId: run.sessionId },
    );
    return result.ok === true && typeof result.docId === "string" ? result.docId : undefined;
  }

  async openReport(): Promise<void> {
    const run = this.service?.current;
    if (!run?.reportDocId) {
      this._host.post({ type: "plan_run_notice", level: "info", message: "The report is written when the run ends." });
      return;
    }
    const resolved = this._host.planning.resolveDocPath(run.planId, run.reportDocId);
    if (!resolved) {
      this._host.post({ type: "plan_run_notice", level: "error", message: "The report document is no longer in the plan." });
      return;
    }
    try {
      await vscode.commands.executeCommand("markdown.showPreview", vscode.Uri.file(resolved.path));
    } catch {
      await vscode.window.showTextDocument(vscode.Uri.file(resolved.path), { preview: true });
    }
  }

  /**
   * Put the files back to how they were after a step. Shows exactly what will change and what
   * will be removed first, replaces nothing without a yes, and keeps what it replaced so the
   * restore can be undone. The steps after the restore point are set back to pending, because
   * "completed" no longer describes the files.
   */
  async restoreStep(phaseId: string, stepId: string): Promise<void> {
    const run = this.service?.current;
    const step = run?.steps.find((entry) => entry.phaseId === phaseId && entry.stepId === stepId);
    const notice = (message: string, level: "info" | "error" = "error"): void => { this._host.post({ type: "plan_run_notice", level, message }); };
    if (!run || !step) return notice("That step is not part of this run.");
    if (!step.snapshots || Object.keys(step.snapshots).length === 0) {
      return notice(run.snapshotNote ? `No restore point was kept for this step: ${run.snapshotNote}.` : "No restore point was kept for this step.");
    }
    if (this._host.runner().busy) return notice("Pause or stop the run first. Restoring files while the agent is editing them would fight it.");

    const plans: RestorePlan[] = [];
    for (const [root, tree] of Object.entries(step.snapshots)) {
      const planned = await this._snapshots.plan(root, tree);
      if ("error" in planned) return notice(`Could not plan the restore for ${path.basename(root)}: ${planned.error}`);
      if (planned.restore.length || planned.remove.length) plans.push(planned);
    }
    if (plans.length === 0) return notice("The files already match how they were after that step.", "info");

    const changed = plans.flatMap((plan) => plan.restore.map((file) => path.join(path.basename(plan.root), file)));
    const removed = plans.flatMap((plan) => plan.remove.map((file) => path.join(path.basename(plan.root), file)));
    const list = (items: string[]): string => `${items.slice(0, 12).join("\n  ")}${items.length > 12 ? `\n  … and ${items.length - 12} more` : ""}`;
    const detail = [
      changed.length ? `These ${changed.length} file${changed.length === 1 ? "" : "s"} will be put back:\n  ${list(changed)}` : "",
      removed.length ? `These ${removed.length} file${removed.length === 1 ? "" : "s"} were created since and will be removed:\n  ${list(removed)}` : "",
      "Changes made by commands outside these folders, services and databases are not touched. Steps after this one go back to pending.",
    ].filter(Boolean).join("\n\n");
    const choice = await vscode.window.showWarningMessage(
      `Restore the files to how they were after “${step.title}”? Anything changed since will be replaced.`,
      { modal: true, detail },
      "Restore files",
    );
    if (choice !== "Restore files") return;

    for (const plan of plans) {
      const result = await this._snapshots.apply(plan);
      if (!result.ok) return notice(`Restore stopped at ${path.basename(plan.root)}: ${result.error}. Some files may already have been put back.`);
    }
    const label = `Files restored to after “${step.title}” (${run.planTitle}).`;
    this._lastRestore = { label, plans };
    this._host.planning.resetStepsAfter(run.planId, phaseId, stepId, `Reset: ${label}`);
    this.service?.noteRestored(label);
    this._host.session()?.setRunNotice(handoffForNextTurn(`${label} The steps after it were set back to pending, and the files on disk match that point. Re-read anything you rely on before continuing.`));
    const undo = await vscode.window.showInformationMessage(`Blacksite: ${label}`, "Undo restore");
    if (undo === "Undo restore") await this._undoRestore();
  }

  private async _undoRestore(): Promise<void> {
    const last = this._lastRestore;
    if (!last) return;
    this._lastRestore = undefined;
    for (const plan of last.plans) {
      const back = await this._snapshots.plan(plan.root, plan.safetyTree);
      if ("error" in back) {
        void vscode.window.showWarningMessage(`Blacksite: could not undo the restore for ${path.basename(plan.root)}: ${back.error}`);
        return;
      }
      await this._snapshots.apply(back);
    }
    void vscode.window.showInformationMessage("Blacksite: the restore was undone. The plan's steps are still reset; mark them done again if the work is.");
  }

  /** Open every change since the run (or conversation) began as one review. */
  async reviewChanges(scope: "run" | "conversation"): Promise<void> {
    const run = this.service?.current;
    if (scope === "run" && run?.baseline && Object.keys(run.baseline).length) {
      const resources: Array<[vscode.Uri, vscode.Uri, vscode.Uri]> = [];
      let truncated = false;
      for (const [root, baseTree] of Object.entries(run.baseline)) {
        const now = await this._snapshots.capture([root]);
        const nowTree = now.projects[path.resolve(root)];
        if (!nowTree) continue;
        for (const change of await this._snapshots.changedFiles(root, baseTree, nowTree)) {
          if (resources.length >= 300) { truncated = true; break; }
          const live = vscode.Uri.file(path.join(root, change.path));
          const side = (tree: string): vscode.Uri => vscode.Uri.from({
            scheme: "blacksite-snapshot",
            path: `/${change.path}`,
            query: new URLSearchParams({ root, tree }).toString(),
          });
          const empty = vscode.Uri.from({ scheme: "blacksite-snapshot", path: `/${change.path}`, query: new URLSearchParams({ root, tree: "empty" }).toString() });
          resources.push([live, change.status === "A" ? empty : side(baseTree), change.status === "D" ? empty : live]);
        }
      }
      if (resources.length === 0) return void this._host.post({ type: "plan_run_notice", level: "info", message: "Nothing has changed since the run started." });
      await vscode.commands.executeCommand("vscode.changes", `Plan run — changes since it started${truncated ? " (first 300)" : ""}`, resources);
      return;
    }
    const since = scope === "run" ? this._startSeq : 0;
    const opened = await this._host.editDiffs().openCumulative(since, scope === "run" ? "Plan run — changes since it started" : "Changes in this conversation");
    if (opened === 0) this._host.post({ type: "plan_run_notice", level: "info", message: "No recorded changes to review." });
  }
}
