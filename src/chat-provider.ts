import { bindWorkspaceUi, publishChatStatus } from "./workspace-ui-host.js";
import { configuredHooks } from "./hook-settings.js";
import { ResearchHost, type BrowserGateEvent } from "./browser/research-host.js";
import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import * as path from "path";
import * as crypto from "crypto";
import type { LocalRuntime, InstallHint } from "@blacksite/local-runtime";
import { AgentSession, stripMediaForPersistence, type SteerMessage, type TurnOrigin } from "./agent-session.js";
import {
  type AgentMessage,
  BEDROCK_MANTLE_MODELS,
  bedrockModelsToModelInfo,
  bedrockSupportsCacheTtl1h,
  type CacheTtl,
  completeText,
  estimateChatGptCredits,
  type CompletionUsage,
  compressHistory,
  defaultBedrockModel,
  estimateUsageCostUsd,
  hostedSearchUsd,
  fetchModels,
  getContextLength,
  getFallbackModels,
  getMaxOutputTokens,
  getModelPricing,
  getMediaSupport,
  getVisionSupport,
  type MediaBlock,
  type MediaSupport,
  listAvailableBedrockModels,
  type ModelInfo,
  type ModelPricing,
  normalizeBedrockApi,
  type OpenAIReasoningEffort,
  type OpenRouterProviderPreferences,
  type ProviderName,
} from "@blacksite-agent/llm";
import { resolvePreviewProjectCss } from "./preview-assets.js";
import type { FreshLookProvider } from "./agent/fresh-look.js";
import type { AgentEvent, ApprovalReviewRequest, ApprovalReviewVerdict, ApprovalBatchCandidate, ApprovalBatchContext, BaseAgentEvent, McpServerResolution, SubagentFollowUpRequest, SubagentProvider, SubagentProviderMessage, SubagentSpawnRequest, CompressionProvider, TranscriptProvider, TranscriptDocumentProvider, DiagramProvider, DataToolProvider, ReferenceToolProvider, SkillToolProvider, VisionFallbackProvider, ToolOutputEvent } from "./agent-session.js";
import { BackgroundRunner } from "./background-runner.js";
import { ChromiumRunner } from "./chromium-runner.js";
import type { ContinuationModel } from "./continuation/continuation-model.js";
import type { PlanContinuationService } from "./plans/plan-continuation-service.js";
import type { PlanRunService } from "./plans/plan-run-service.js";
import type { DiffPreview } from "./diff-preview.js";
import { settleRunGate, untrustedNetworkFloor } from "./plans/run-gate.js";
import {
  approvalFingerprint,
  armGateDeferral,
  deferredApprovalMessage,
  deferredEditMessage,
  deferredQuestionMessage,
  GateDeferredError,
  isGateDeferred,
  queuedGateNotice,
} from "./gate-deferral.js";
import { normalizeCommandRule, PROJECT_ROUTINE_RULE } from "@blacksite/local-runtime";
import { SessionSlot } from "./chat/session-slot.js";
import { PageHandoff } from "./chat/page-handoff.js";
import type { ChatStatus } from "./shared/workspace-navigation.js";
import type { SequenceToolProvider } from "./sequences/sequence-service.js";
import type { LoopToolProvider } from "./loops/loop-tool-provider.js";
import { createLoopEditProvider, createLoopLspProvider, stopLaneOnApprovalDenial } from "./loops/loop-approval-routing.js";
import { DiffEditService, type EditProvider } from "./diff-edit-service.js";
import { collectForUris, staleDiagnosticFiles } from "./post-edit-diagnostics.js";
import { LspService, type LspProvider } from "./lsp-service.js";
import { WorkspaceEditApplier, type EditApprovalRequest } from "./workspace-edit-applier.js";
import {
  createAutoModeEditProvider,
  createAutoModeLspProvider,
  type AutoModeEditDeps,
  triageAutoApproval,
  type ApprovalMode,
} from "./auto-approval-policy.js";
import { reviewChatApproval, reviewChatApprovalGroups } from "./continuation/approval-review.js";
import { describeRewind, RewindRegistry, rewindNote, untrackedEffect, type RewindScope } from "./rewind.js";
import { EditDiffJournal } from "./edit-diff-journal.js";
import { ANTIGRAVITY_DOCS, installCommand, locateAntigravity, spawnAntigravity } from "./external-agent/antigravity-cli.js";
import { answersIn, PlanReview } from "./plans/plan-review.js";
import { communicationPrompt, normalizeCommunication } from "./shared/communication.js";
import { AntigravityService } from "./external-agent/antigravity-service.js";
import { readAntigravityUsage } from "./external-agent/antigravity-usage.js";
import type { ToolDiffSummary } from "./edit-diff-stats.js";
import type { ChangeLog } from "./graph/change-log.js";
import { ToolchainInventoryCache, environmentsInPlay, formatLocalToolchains, formatToolchainSummary, localToolchainsInPlay } from "./toolchains/inventory.js";
import { requirementSummary } from "./toolchains/advisor.js";
import { needsForFiles } from "./toolchains/project-needs.js";
import { ToolchainSetupController, toolchainForCommand } from "./toolchains/setup-controller.js";
import { SecretStore } from "./secret-store.js";
import { SessionStore, type StoredSession } from "./session-store.js";
import { sessionDocsRoot } from "./session-docs.js";
import { RenderGuardStore } from "./render-guard-store.js";
import { MemoryStore } from "./memory-store.js";
import { ReferenceStore } from "./reference-store.js";
import { TranscriptDocumentService } from "./transcript-document.js";
import { DiagramChecker } from "./diagrams/diagram-checker.js";
import { DiagramStore } from "./diagrams/diagram-store.js";
import { DiagramToolService } from "./diagrams/diagram-tools.js";
import { lookAtDrawing } from "./visuals/drawing.js";
import { OPEN_DIAGRAM_COMMAND } from "./diagrams/diagram-viewer.js";
import { showMarkdownPreview } from "./markdown-preview.js";
import { AgentActivityBus } from "./agent-activity-bus.js";
import type { PauReceiptBus } from "./pau-receipt-bus.js";
import type { GraphAnnotationProvider } from "./graph-annotation-store.js";
import { ReferenceToolService, type ReferenceRagSupport } from "./reference-tools.js";
import { DatabaseManager } from "./data/database-manager.js";
import type { DiagnosticsProvider } from "./diagnostics-publisher.js";
import { gatherWorkspaceSnapshot, buildWorkspaceContextParts } from "./workspace-context.js";
import { buildStaticSystemPrompt } from "./agent/system-prompt.js";
import type { WorkspaceContextParts } from "./context/layout.js";
import { readContextFlags, staticPromptOptions } from "./context/flags.js";
import type { McpServerInfo } from "./workspace-context.js";
import { McpRegistry, toolIsDestructive } from "./mcp-registry.js";
import { buildMcpToolCatalog, type McpTypedTool } from "./mcp-tool-catalog.js";
import { BYPASS_CONTEXT_NOTE, BYPASS_REASON, bypassEnabled, confirmBypass, setBypass } from "./bypass-permissions.js";
import { confirmProjectAutoApprove, readCommandPolicy, setProjectTrusted } from "./command-policy.js";
import { describeRunProblem } from "./run-problem.js";
import { withOwnModelFallback } from "./context/compaction-fallback.js";
import { clearCheckpoint } from "./checkpoint.js";
import type { Checkpoint } from "./checkpoint.js";
import { restorePersistedMedia } from "./agent/transcript-hygiene.js";
import { findSubagentProfile, mergeBuiltinSubagentProfiles } from "./builtin-subagent-profiles.js";
import { SkillStore, buildSkillRoster } from "./skills/skill-store.js";
import { SkillToolProvider as SkillToolService } from "./skills/skill-tools.js";
import { ChatGptService, DEFAULT_CHATGPT_OPTIONS } from "@blacksite-agent/llm/node";
import { CodexAppServer, locateCodex } from "@blacksite-agent/llm/node";
import { PlanningStore, type PlanningProvider } from "./planning-store.js";
import type { TicketToolProvider } from "./ticket-store.js";
import { EmbeddingService } from "./embedding-service.js";
import { AgentMemoryIndex, openMemoryStore } from "./agent-memory-index.js";
import { ExecutionLogger, type LogEnvironment } from "./execution-logger.js";
import { createSupportRedactor, exportLogs, logFilesFor } from "./log-export.js";
import { describeKinds, knownProjects, ProjectCommands, type ProjectCommand } from "./project-commands.js";
import { nearestProject } from "./agent/project-checks.js";
import type { LogStats } from "./execution-logger.js";
import { readChatGptChatUsage, readSessionTokenTotals } from "./session-state.js";
import type { ChatGptChatUsage, PersistedSessionState, SessionMessage, SessionRestoreState, SessionRuntimeState, SessionTokenTotals } from "./session-state.js";
import { pickRestoreState } from "./session-restore.js";
import { draftQuery } from "./database/draft-prompt.js";
import type { DataSurfaceProvider } from "./data/data-surface-provider.js";
import { renderWebviewHtml } from "./webview-html.js";
import { serveCalls } from "./webview-calls.js";
import type { AgentDatabaseTools, DatabaseToolProvider } from "./database/agent-tools.js";
import type { ApprovalDecision } from "./approval-gate.js";
import { resolveExistingWorkspaceFile } from "./workspace-paths.js";
import { QuestionPanel } from "./question-panel.js";
import { Library } from "./library/library.js";
import { libraryCard, showLibraryItem } from "./library/library-page.js";
import { readAnswer, type QCardQuestion, type QuestionAnswer } from "./shared/questions.js";
import type { QuestionCardReply } from "./agent/contracts.js";
import type { PreviewProblem } from "./question-previews.js";
import { isRequestMode, type RequestMode } from "./request-modes.js";

/* Delegated-lane policy and attachment handling were lifted into their own modules; this file
   re-exports them so existing call sites and specs that import them from "chat-provider.js"
   keep working. Import them directly from ./chat/* in new code. */
import {
  DELEGATED_TOOL_NAMES,
  LANE_RUNTIME_CAP_REASON,
  LANE_STALL_REASON,
  MAX_RESUMABLE_LANES,
  SUBAGENT_PARTIAL_ANSWER_LIMIT,
  buildDelegatedSystemPrompt,
  classifyLaneFailure,
  collectTouchedPath,
  createLaneWatchdog,
  delegatedLanePrompt,
  extractLatestAssistantText,
  followUpLanePrompt,
  laneRequestMode,
  isLaneTimeoutReason,
  laneFailureNextStep,
  laneTimeoutDetail,
  laneUnavailableFailure,
  LANE_SPEND_CAP_REASON,
  makeLaneId,
  newLaneOutcome,
  streamLaneRun,
  normalizeDelegatedComplexity,
  resolveSubagentBudget,
} from "./chat/subagent-lanes.js";
import type {
  LaneWatchdog,
  LaneWatchdogClock,
  HeadlessApprovalPolicy,
  ResolvedSubagentBudget,
  RetainedLane,
} from "./chat/subagent-lanes.js";
import {
  classifyAttachment,
} from "./chat/attachments.js";
import { AttachmentIntake } from "./chat/attachment-intake.js";
import { PlanRunController, type TurnSummary } from "./chat/plan-run-controller.js";
import { PROVIDER_SETTING_UPDATES, RejectedSetting, type SettingUpdate } from "./chat/setting-updates.js";
import { normalizeCostGuardrails, PROVIDER_DEFAULTS } from "./chat/settings-schema.js";
import type { ProviderSettings, OpenRouterConfig, SubagentProfile, ExtendedSettings } from "./chat/settings-schema.js";
import { readOrchestrationFlags, type ClaimsMode, type WorkContractsMode } from "./orchestration/flags.js";
import { resolveProgressThresholds, type ProgressThresholds } from "./orchestration/progress-monitor.js";
import { ReceiptStore } from "./orchestration/receipt-store.js";
import { LaneContracts, LaneMeter, type LaneEndFacts } from "./orchestration/lane-contracts.js";
import type { ExchangeHost } from "./orchestration/artifact-exchange/host.js";
import {
  createContractEditProvider,
  createContractLspProvider,
  type ActiveWorkContract,
  type ScopeGate,
} from "./orchestration/active-contract.js";
import { summarizeReceipt, type ReceiptSummary } from "./orchestration/work-receipt.js";
import type { WorkGraphService } from "./orchestration/work-graph/service.js";
import type { SignalService } from "./orchestration/signals/service.js";
import { ClaimRegistry } from "./orchestration/claims/registry.js";
import { LaneClaims, MainSessionClaims, type WorkingTreeState } from "./orchestration/claims/session-claims.js";
import { createClaimEditProvider, createClaimLspProvider } from "./orchestration/claims/edit-claims.js";
import { gitWorkingTree } from "./orchestration/claims/working-tree.js";
import { NULL_SINK, type SignalSink } from "./orchestration/signals/model.js";
import type { LaneEnd } from "./orchestration/work-receipt.js";

export {
  LANE_RUNTIME_CAP_REASON,
  LANE_STALL_REASON,
  classifyLaneFailure,
  collectTouchedPath,
  createLaneWatchdog,
  isLaneTimeoutReason,
  laneFailureNextStep,
  normalizeDelegatedComplexity,
  resolveSubagentBudget,
};
export type { HeadlessApprovalPolicy, LaneWatchdog, LaneWatchdogClock, ResolvedSubagentBudget };
export { classifyAttachment };
export type * from "./chat/settings-schema.js";

/** Stands in for a credential where the chat runs on the user's Google account. Never sent. */
const ANTIGRAVITY_ACCOUNT = "google-account";
const ANTIGRAVITY_CHAT_ONLY = "Gemini with a Google account runs Google's own agent, Antigravity, which works in the chat only. Choose another provider for this, or switch Gemini to an API key in Settings > Model.";
export { probePngDimensions } from "./chat/attachments.js";

const SETTINGS_KEY = "blacksite.settings.v2";
/** How long shell output is held before it is posted, so one message carries many pipe reads. */
const TOOL_OUTPUT_FLUSH_MS = 80;
/** Characters of one command's output streamed live. A runaway log stops streaming here; the
 *  final result still carries the command's (separately capped) stdout and stderr. */
const TOOL_OUTPUT_LIVE_CAP = 2_000_000;

/** User-role messages the harness writes itself. None of them is something the user said. */
const HARNESS_MESSAGE_PREFIXES = [
  "[tool_result", "[Automatic plan continuation]", "[Internal", "[Resumed from checkpoint]", "[Plan run", "[Decision ",
  "Your last response was cut off",
];

/** `blacksite.tools.loadOnDemand`, read on every request so a toggle applies to the running chat. */
function readToolLoading(): "on_demand" | "all" {
  return vscode.workspace.getConfiguration("blacksite.tools").get<boolean>("loadOnDemand", true) ? "on_demand" : "all";
}

function normalizeModelIdForLookup(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  const slashIndex = trimmed.lastIndexOf("/");
  const colonIndex = trimmed.lastIndexOf(":");
  return colonIndex > slashIndex ? trimmed.slice(0, colonIndex) : trimmed;
}

/** The open workspace folders on disk, for AgentSession's multi-root path checks. */
function workspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
}

function modelIdsMatch(left: string, right: string): boolean {
  const a = normalizeModelIdForLookup(left);
  const b = normalizeModelIdForLookup(right);
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}


/** How long leaving the chat waits for its page to hand its state over. Usually that takes tens of
 *  milliseconds; a page that never answers is rebuilt from the conversation on return. */
const PARK_TIMEOUT_MS = 1500;

/** Requests to the chat that arrive before it has ever been opened, and must be there when it is. */
const KEEP_FOR_FIRST_PAGE: ReadonlySet<unknown> = new Set(["inject_context", "open_project_setup", "plan_run_notice"]);

export class ChatProvider implements vscode.WebviewViewProvider {
  private _view?: vscode.WebviewView;
  /** What the chat page left behind when another page took its place, until it is back. */
  private _handoff: PageHandoff | undefined;
  private _beforeFirstPage: unknown[] = [];
  /** A reply finished while another page was on screen. */
  private _finishedUnseen = false;
  private _badgeSink: ((badge: vscode.ViewBadge | undefined) => void) | undefined;
  /** Scoped to one resolved view, not to the extension — see resolveWebviewView. */
  private readonly _viewSubscriptions: vscode.Disposable[] = [];
  /** Owns the live session. Settings changes go through `invalidate()`, never a direct drop: see
   *  session-slot.ts. Created lazily because field initializers run before `_runner` is assigned. */
  private _sessionSlot: SessionSlot<AgentSession> | undefined;
  private get _sessions(): SessionSlot<AgentSession> {
    this._sessionSlot ??= new SessionSlot<AgentSession>(
      () => !!this._liveTurn || !!this._runner?.busy,
      (waiting) => this._post({ type: "settings_deferred", waiting }),
    );
    return this._sessionSlot;
  }
  private get _session(): AgentSession | null { return this._sessions.current; }
  private set _session(session: AgentSession) { this._sessions.adopt(session); }
  /** A session being built, so two callers that arrive together share one. */
  private _sessionOpening: Promise<AgentSession | null> | undefined;
  /** The turn in progress: whose session it is, and when it has fully wound down. */
  private _liveTurn: { session: AgentSession; done: Promise<void> } | undefined;
  private _chatgpt?: ChatGptService;
  private _chatGptPrimed = false;
  private _antigravity?: AntigravityService;
  private _antigravityPrimed = false;

  private _usesChatGpt(provider: ProviderName, settings = this._readSettings()): boolean {
    return provider === "openai" && settings.providerSettings.openai?.authMode === "chatgpt";
  }

  /** Gemini on the user's Google account, which is Google's own agent rather than a model to call. */
  private _usesAntigravity(provider: ProviderName, settings?: ExtendedSettings): boolean {
    return provider === "gemini" && (settings ?? this._readSettings()).providerSettings.gemini?.authMode === "google";
  }

  /** Signed in to a plan rather than using a key: the account has its own list of models, and
   *  nothing is priced per token. */
  private _usesPlan(provider: ProviderName, settings?: ExtendedSettings): boolean {
    return this._usesChatGpt(provider, settings) || this._usesAntigravity(provider, settings);
  }

  private _antigravityService(): AntigravityService {
    if (this._antigravity) return this._antigravity;
    const service = new AntigravityService({
      locate: () => locateAntigravity(vscode.workspace.getConfiguration("blacksite.gemini").get<string>("antigravityPath", ""), os.homedir()),
      spawn: (executable) => spawnAntigravity(executable, this._workspaceRoot, { telemetry: vscode.env.isTelemetryEnabled }),
      usage: (executable) => readAntigravityUsage(executable, this._workspaceRoot, { telemetry: vscode.env.isTelemetryEnabled }),
      workspaceRoot: this._workspaceRoot,
      workspaceRoots: () => this._workspaceRoots(),
      clientVersion: String(this._context.extension?.packageJSON?.version ?? "0.0.0"),
      onState: (state) => this._post({ type: "antigravity_state", state }),
    });
    this._antigravity = service;
    this._context.subscriptions.push(service);
    return service;
  }

  /** Google's installer, typed into a terminal and left for the user to run. */
  private _installAntigravity(): void {
    const { command, shell } = installCommand(process.platform);
    const terminal = vscode.window.createTerminal({ name: "Install Antigravity CLI", ...(shell ? { shellPath: shell } : {}) });
    terminal.show();
    terminal.sendText(command, false);
    void vscode.window.showInformationMessage(
      "Press Enter in the terminal to run Google's installer for Antigravity CLI. When it finishes, choose Check again in Settings > Model.",
      "About Antigravity CLI",
    ).then((choice) => { if (choice) void vscode.env.openExternal(vscode.Uri.parse(ANTIGRAVITY_DOCS)); });
  }

  private _chatGptService(): ChatGptService {
    if (this._chatgpt) return this._chatgpt;
    const platform = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
    const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
    // Asked each time Codex is started, so one installed since the window opened is found.
    const locate = () => {
      const extension = vscode.extensions.getExtension("openai.chatgpt");
      return locateCodex({
        configured: vscode.workspace.getConfiguration("blacksite.chatgpt").get<string>("codexPath", ""),
        preferred: extension ? [path.join(extension.extensionPath, "bin", `${platform}-${arch}`, process.platform === "win32" ? "codex.exe" : "codex")] : [],
      });
    };
    const home = path.join(this._context.globalStorageUri.fsPath, "chatgpt");
    const service = new ChatGptService(new CodexAppServer(locate, home), home,
      (state) => this._post({ type: "chatgpt_state", state }),
      async (url) => vscode.env.openExternal(vscode.Uri.parse(url)),
      // Read on every request, so a change to any of these applies to the next turn.
      () => {
        const config = vscode.workspace.getConfiguration("blacksite.chatgpt");
        const summary = config.get<string>("reasoningSummary", DEFAULT_CHATGPT_OPTIONS.reasoningSummary);
        const verbosity = config.get<string>("verbosity", DEFAULT_CHATGPT_OPTIONS.verbosity);
        return {
          reasoningSummary: summary === "auto" || summary === "concise" || summary === "none" ? summary : "detailed",
          extendedContext: config.get<boolean>("extendedContext", false),
          reuseConversation: config.get<boolean>("reuseConversation", true),
          verbosity: verbosity === "default" || verbosity === "low" || verbosity === "high" ? verbosity : "medium",
        };
      });
    service.onScript = (source) => this._logger.logScript(source);
    this._chatgpt = service;
    this._context.subscriptions.push(service);
    return service;
  }

  private _subscriptionStream(provider: ProviderName, settings = this._readSettings()) {
    return this._usesChatGpt(provider, settings)
      ? this._chatGptService().subscriptionStream() : undefined;
  }

  /** The marker is only used by existing session readiness checks. Every subscription
   * model call is routed to app-server before any HTTP/API-key transport is selected. */
  private async _modelCredential(provider: ProviderName, prompt = true): Promise<string | undefined> {
    // Everything that asks for a credential means to call a model with it. The chat does not; it
    // hands Antigravity the whole request, and goes through _chatCredential.
    if (this._usesAntigravity(provider)) throw new Error(ANTIGRAVITY_CHAT_ONLY);
    if (this._usesChatGpt(provider)) {
      await this._chatGptService().requireAccount();
      return "chatgpt-subscription";
    }
    return prompt ? this._secrets.getOrPromptApiKey(provider) : this._secrets.getApiKey(provider);
  }

  /** What the chat session is opened with. Antigravity checks its own sign-in when a turn starts. */
  private async _chatCredential(provider: ProviderName): Promise<string | undefined> {
    return this._usesAntigravity(provider) ? ANTIGRAVITY_ACCOUNT : this._modelCredential(provider);
  }
  private _planContinuation?: PlanContinuationService;
  /** Wired after the loop supervisor is created; only parent sessions receive this provider. */
  private _loopTools?: LoopToolProvider;
  private _databases?: { tools: AgentDatabaseTools; open: (target: { connection: string; sql?: string }) => Promise<void> };
  /**
   * Live delegated subagent sessions, so a mid-run tool toggle reaches lanes already in
   * flight — the whole point of live updates is cutting off token spend NOW, and a parent
   * that stops while two in-flight subagents keep calling the disabled tool defeats it.
   */
  private readonly _liveSubagentSessions = new Set<AgentSession>();
  /** Finished lanes that subagent_followup can resume, newest last. See _retainLane. */
  private readonly _retainedLanes = new Map<string, RetainedLane>();
  /** Work contracts and receipts for delegated lanes (blacksite.orchestration.workContracts). */
  private _laneContractService: LaneContracts | undefined;
  private _workGraph: WorkGraphService | undefined;
  /** Concurrency claims (#19): one registry per window, shared by every lane and the main session. */
  private readonly _claimRegistry = new ClaimRegistry();
  /** Each lane's claims, by lane id, so a resumed lane releases them when it ends too. */
  private readonly _laneClaims = new Map<string, LaneClaims>();
  private _mainSessionClaims: MainSessionClaims | undefined;
  private _workingTreeReader: (() => Promise<WorkingTreeState | undefined>) | undefined;
  /** Orchestration signals (#14). The null sink until the extension sets the real one. */
  private _signals: SignalSink = NULL_SINK;
  private _signalService: SignalService | undefined;
  private _restoredSessionState: SessionRestoreState | null = null;
  /** MCP configuration, credentials, and tool policy. Shared with the MCP panel so a change
   *  made there is live for the next tool call without a reload. */
  private readonly _mcp: McpRegistry;
  /** Servers this session has already prompted the user to authorize — see _promptMcpSignIn. */
  private readonly _mcpSignInPrompted = new Set<string>();
  private _runner: BackgroundRunner;
  private _chromium: ChromiumRunner;
  private _research: ResearchHost;
  private _browserReviewerProvider?: ProviderName;
  private _applier: WorkspaceEditApplier;
  private _editService: DiffEditService;
  private _lspService: LspService;
  /** The same services behind chat auto mode (see auto-approval-policy.ts). They behave exactly
   *  like the plain ones in ask mode, so chat sessions always use these. A chat lane has its own
   *  pair, which stops with the lane. */
  private _autoEditDeps: AutoModeEditDeps;
  private _autoEditService: EditProvider;
  private _autoLspService: LspProvider;
  /** A rewind point per turn of the active conversation (see rewind.ts). */
  private readonly _rewind = new RewindRegistry();
  /** Transcript pieces whose drawing never finished — the window died or hung drawing them —
   *  and which the webview therefore shows as plain text. See render-guard-store.ts. Created
   *  lazily: the extension context is not assigned yet when field initializers run. */
  private _renderGuardStore: RenderGuardStore | undefined;
  private get _renderGuard(): RenderGuardStore {
    this._renderGuardStore ??= new RenderGuardStore(sessionDocsRoot(this._context));
    return this._renderGuardStore;
  }
  /** Told to the model with the next message after a code-only or conversation-only rewind. */
  private _pendingRewindNote = "";
  /** The composed content of each mid-run message not yet delivered, logged when the agent reads it. */
  private readonly _steerLog = new Map<string, string>();
  /** Before/after snapshots per tool call, so any edit the agent made can be reopened as a
   *  real VS Code diff from the transcript row that reported it. */
  private _editDiffs: EditDiffJournal;
  // Cache of fetched model lists keyed by provider
  private _modelCache = new Map<ProviderName, ModelInfo[]>();
  /** The transcript last written to the session store, images intact. The store keeps none, and
   *  most settings changes rebuild the session from it; this is where a rebuild in the same window
   *  gets the pictures back (see restorePersistedMedia). Shares the live session's message
   *  objects, so it costs nothing while that session is alive. */
  private _liveTranscript: { sessionId: string; messages: SessionMessage[]; fullHistory: SessionMessage[] } | null = null;
  private _modelFetchInFlight = new Map<ProviderName, Promise<ModelInfo[]>>();
  // Pending question cards. The questions are kept so an answer from either place it can be given
  // (the chat or the editor) is checked against what was actually asked.
  private _pendingQuestionCards = new Map<string, {
    resolve: (reply: QuestionCardReply) => void;
    answers: (QuestionAnswer | null)[];
    questions: QCardQuestion[];
    previewProblems: PreviewProblem[];
  }>();
  private _questionPanel: QuestionPanel;
  private _pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>();
  // The exact webview payload of every gate (question card or approval) still waiting on the
  // user, keyed by the toolCallId the webview answers with — already lane-namespaced, since
  // that is what _postStreamEvent sends and what comes back. A webview that reloads mid-run
  // (panel moved, window reloaded, view re-resolved) loses its copy of the transcript; without
  // this replay the run would wait forever on a card the user can no longer see. Entries are
  // dropped as soon as the gate resolves or expires.
  private _liveGates = new Map<string, { kind: "question" | "approval"; payload: Record<string, unknown> }>();
  // Live turn id for out-of-band approvals (e.g. file-edit apply) routed to the webview.
  private _liveTurnId: string | undefined;
  // Shell output still waiting to be posted, per running tool call (lane-qualified). Coalesced
  // into one webview message per flush window so a chatty build does not post a message per
  // pipe read; see _queueToolOutput.
  private readonly _toolOutput = new Map<string, {
    turnId: string;
    toolCallId: string;
    lane?: { laneId: string; parentToolCallId: string };
    chunks: Array<{ stream: "stdout" | "stderr"; text: string }>;
    sent: number;
    capped: boolean;
    cappedPosted: boolean;
  }>();
  private _toolOutputTimer: ReturnType<typeof setTimeout> | undefined;
  // Executables already offered for install this session — see _offerMissingCommandInstall.
  private readonly _offeredInstalls = new Set<string>();
  private _editApprovalSeq = 0;
  // Semantic memory index (on unless the user turns it off)
  private _memoryIndex: AgentMemoryIndex | null = null;
  // Execution logger — always active; writes to OutputChannel + .blacksite/logs
  private _logger: ExecutionLogger;
  private readonly _projectCommands: ProjectCommands;
  private _diagramChecker?: DiagramChecker;
  private _diagramService?: DiagramToolService;
  /** What the chat does for a plan run: see plan-run-controller.ts. */
  private _runController: PlanRunController | undefined;
  get runs(): PlanRunController {
    // Functions rather than values wherever the answer changes over the life of the window.
    this._runController ??= new PlanRunController({
      context: this._context,
      workspaceRoot: this._workspaceRoot,
      planning: this._planning,
      graphAnnotations: this._graphAnnotations,
      steerLog: this._steerLog,
      runner: () => this._runner,
      editDiffs: () => this._editDiffs,
      toolchains: () => this._toolchains,
      view: () => this._view,
      viewReady: () => this._viewReady,
      setBadge: (badge) => this._badgeSink?.(badge),
      session: () => this._session,
      liveTurnId: () => this._liveTurnId,
      endTurn: () => { this._liveTurnId = undefined; },
      post: (message) => this._post(message),
      settings: () => this._readSettings(),
      providerSettings: (provider, settings) => this._providerSettings(provider, settings),
      workspaceRoots: () => this._workspaceRoots(),
      approvalMode: () => this._approvalMode(),
      laneContracts: () => this._laneContracts(),
      spendCeilingMessage: () => this._spendCeilingMessage(),
      postRunError: (message, where) => this._postRunError(message, where),
      postSessionState: () => this._postSessionRuntimeState(),
      modelCredential: (provider) => this._modelCredential(provider),
      unavailable: () => (this._usesAntigravity(this._readSettings().provider) ? `Plan runs need Blacksite's own agent. ${ANTIGRAVITY_CHAT_ONLY}` : undefined),
      ensureSession: () => this._ensureSession(),
      startSession: (apiKey) => this._startSession(apiKey),
      restoreSession: (session, messages, state, sessionId) => this._restoreSessionFromState(session, messages, state, sessionId),
      send: (content, meta, media, request) => this._continueSend(content, meta, media, request),
    });
    return this._runController;
  }
  /** Files waiting to be sent, and everything that turns them into message content. */
  private _attachmentIntake: AttachmentIntake | undefined;
  private get _attachments(): AttachmentIntake {
    this._attachmentIntake ??= new AttachmentIntake({
      workspaceRoot: this._workspaceRoot,
      secrets: this._secrets,
      referenceStore: this._referenceStore,
      database: this._database,
      settings: () => this._readSettings(),
      ensureSession: () => this._ensureSession(),
      conversationId: () => this._currentConversationId(),
      post: (message) => this._post(message),
      visionFallback: () => this._buildVisionFallbackProvider(),
      embeddings: (settings) => this._buildEmbeddingService(settings),
      takeRewindNote: () => {
        const note = this._pendingRewindNote;
        this._pendingRewindNote = "";
        return note;
      },
    });
    return this._attachmentIntake;
  }
  /** Host-priced spend state keyed by conversation, not by webview lifetime. */
  private readonly _sessionSpend = new Map<string, { usd: number; partial: boolean; warned: boolean; exceeded: boolean }>();
  /** Billed tokens per conversation, kept beside the spend for the same reason. */
  private readonly _sessionTokens = new Map<string, SessionTokenTotals>();
  private readonly _sessionChatGpt = new Map<string, ChatGptChatUsage>();

  constructor(
    private readonly _context: vscode.ExtensionContext,
    private readonly _runtime: LocalRuntime,
    private readonly _secrets: SecretStore,
    private readonly _sessionStore: SessionStore,
    private readonly _workspaceRoot: string,
    private readonly _memory: MemoryStore,
    private readonly _diagnostics: DiagnosticsProvider,
    private readonly _planning: PlanningStore,
    private readonly _dataSurface?: DataSurfaceProvider,
    private readonly _database?: DatabaseManager | null,
    private readonly _referenceStore?: ReferenceStore,
    private readonly _activityBus?: AgentActivityBus,
    private readonly _graphAnnotations?: GraphAnnotationProvider,
    /** Backs the ticket_* tools with the project's durable local work queue. */
    private readonly _tickets?: TicketToolProvider,
    /** Backs sequence_* tools with retained execution runs shared by chat and explorer surfaces. */
    private readonly _sequences?: SequenceToolProvider,
    browserRunner?: ChromiumRunner,
    mcpRegistry?: McpRegistry,
    private readonly _pauReceiptBus?: PauReceiptBus,
    /** Workspace/user/bundled skill catalog backing the skill_* tools and the roster. */
    private readonly _skills?: SkillStore,
  ) {
    // Falls back to its own registry so a host that does not wire one (tests, embedded uses)
    // still resolves MCP servers — the state all lives in the extension context either way.
    this._mcp = mcpRegistry ?? new McpRegistry(_context, () => [_workspaceRoot]);
    this._mcp.onDidChange(() => { this._mcpCatalogCache = undefined; });
    this._runner  = new BackgroundRunner();
    this._chromium = browserRunner ?? new ChromiumRunner();
    this._research = new ResearchHost(_context, _workspaceRoot, message => this._post(message), () => !!this._view?.visible, {
      decide: async (system, user) => {
        const provider = this._browserReviewerProvider;
        if (!provider) throw new Error("Explicit reviewer delegation is required.");
        if (!await this._modelCredential(provider, false)) throw new Error("Configure reviewer provider credentials first.");
        return this._generateAssistantText(system, user, { providerOverride: provider, modelOverride: this._research.reviewerModel });
      },
    }, () => { void this._chromium.dispose(); }, (event) => this._onBrowserGate(event), () => this._approvalMode() === "bypass");
    this._chromium.setApprovalCoordinator(() => this._research.coordinator);
    this._context.subscriptions.push({ dispose: () => this._research.dispose() });
    this._context.subscriptions.push({ dispose: () => this._diagramChecker?.dispose() });
    this._applier = new WorkspaceEditApplier(_workspaceRoot);
    // Route edit apply/reject through the chat webview instead of a native modal.
    this._applier.setApprovalProvider((req) => this._requestEditApproval(req));
    this._editService = new DiffEditService(_workspaceRoot, this._applier);
    this._lspService = new LspService(_workspaceRoot, this._applier, () => this._runtime.toolchainRoots().readable);
    this._autoEditDeps = {
      mode: () => this._approvalMode(),
      signal: () => this._runner.signal,
      escalate: (request: EditApprovalRequest) => this._requestEditApproval(request),
      onBypassed: (request: EditApprovalRequest) => this.runs.service?.noteAutoAllowed({
        by: "bypass", toolName: "file_edit", description: request.summary, reason: BYPASS_REASON,
      }),
    };
    this._autoEditService = createAutoModeEditProvider(this._editService, this._autoEditDeps);
    this._autoLspService = createAutoModeLspProvider(this._lspService, this._autoEditDeps);
    this._editDiffs = new EditDiffJournal(_workspaceRoot);
    this._logger = new ExecutionLogger(_workspaceRoot, _context, () => this._logEnvironment());
    this._projectCommands = new ProjectCommands(_workspaceRoot, {
      read: () => _context.workspaceState.get<ProjectCommand[]>("blacksite.projectCommands") ?? [],
      write: (commands) => void _context.workspaceState.update("blacksite.projectCommands", commands),
    });
    _runtime.knownProgram = (kind) => this._projectCommands.program(kind);
    this._questionPanel = new QuestionPanel(_context, {
      onAnswer: (toolCallId, answers) => this._answerFromPanel(toolCallId, answers),
      onPreviewProblem: (toolCallId, message) => this._notePreviewProblem(toolCallId, message),
      openFile: (file) => void this._onMessage({ type: "open_file", path: file }),
    });
    this._context.subscriptions.push({ dispose: () => this._disposeViewSubscriptions() });
    this._context.subscriptions.push({ dispose: () => this._runner.dispose() });
    this._context.subscriptions.push({ dispose: () => void this._chromium.dispose() });
    this._context.subscriptions.push({ dispose: () => this._applier.dispose() });
    this._context.subscriptions.push({ dispose: () => this._editDiffs.dispose() });
    // The Bedrock default-model switch changes what the settings panel shows as the default, so
    // the webview is re-sent settings rather than left on the old value until a reload.
    this._context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("blacksite.bedrock")) void this._sendSettingsToWebview();
      if (event.affectsConfiguration("blacksite.permissions.approvalMode")) this._postApprovalMode();
      if (event.affectsConfiguration("blacksite.chatgpt.extendedContext")) {
        // The context window sizes compaction and the usage meter, and both are fixed when a
        // session is built, so the catalog and the session are rebuilt around the new value.
        this._modelCache.delete("openai");
        this._modelFetchInFlight.delete("openai");
        this._sessions.invalidate();
        void this._sendSettingsToWebview();
      }
    }));
    this._context.subscriptions.push({ dispose: () => this._memoryIndex?.dispose() });
    this._context.subscriptions.push(this._questionPanel);

    if (this._readSettings().agentMemory?.enabled) {
      this._initMemoryIndex();
    }
  }

  private _initMemoryIndex(): void {
    // With no folder open the root is wherever the editor was started from: nothing to index there.
    if (!vscode.workspace.workspaceFolders?.length) return;
    try {
      const settings = this._readSettings();
      const store = openMemoryStore(this._workspaceRoot);
      const embedding = this._buildEmbeddingService(settings);
      const idx = new AgentMemoryIndex(store, embedding);
      idx.init();
      this._memoryIndex = idx;
    } catch { /* non-fatal — extension still works without memory index */ }
  }

  private _disposeMemoryIndex(): void {
    this._memoryIndex?.dispose();
    this._memoryIndex = null;
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _ctx: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    // resolveWebviewView can be called more than once for the same provider — this view does
    // not set retainContextWhenHidden, so VS Code disposes it when its container is hidden and
    // calls back here when it is shown again, and re-resolves after a window reload or if the
    // view is dragged to another container. Registering into context.subscriptions would strand
    // one dead listener — and the dead webview it holds — per cycle, for the life of the
    // window, so subscriptions are torn down here instead.
    this._disposeViewSubscriptions();
    this._view = webviewView;
    this._viewReady = false;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._context.extensionUri, "out")],
    };
    webviewView.webview.html = this._loadHtml(webviewView.webview);
    this._viewSubscriptions.push(
      bindWorkspaceUi(webviewView.webview, this._context),
      serveCalls(webviewView.webview, {
        database_result: async ({ toolCallId }: { toolCallId: string }) => this._databases?.tools.live(toolCallId) ?? null,
        database_open: async (target: { connection: string; sql?: string }) => this._databases?.open(target),
      }),
      webviewView.webview.onDidReceiveMessage((msg: Record<string, unknown>) => {
        this._onMessage(msg).catch((err) => {
          // Top-level guard: prevents silent rejection swallow from `void` pattern.
          console.error("[Blacksite] _onMessage unhandled rejection:", err instanceof Error ? err.message : String(err));
        });
      }),
      webviewView.onDidDispose(() => {
        if (this._view === webviewView) {
          this._view = undefined;
          this._viewReady = false;
        }
        // The page never answered, so there is nothing to add missed messages to.
        if (this._handoff && !this._handoff.usable) this._handoff = undefined;
        // The view was closed, not crashed: whatever it was drawing was interrupted on purpose.
        this._renderGuard.clearPending();
      }),
    );
  }

  /** Another page is about to take the chat's place: have this one hand over what only it knows. */
  async park(): Promise<void> {
    // Left again before it had finished loading: what it was about to resume from still stands.
    if (!this._view || !this._viewReady) return;
    this._post({ type: "page_park" });
    // From here on the page's account is fixed, so everything newer is kept for the next one.
    const handoff = this._handoff = new PageHandoff();
    await handoff.wait(PARK_TIMEOUT_MS);
  }

  setBadgeSink(sink: (badge: vscode.ViewBadge | undefined) => void): void {
    this._badgeSink = sink;
    this.runs.applyAttentionBadge();
  }

  private _status(): ChatStatus {
    if (this._liveGates.size > 0) return "needs_you";
    const attention = this._runController?.attention?.list() ?? [];
    if (attention.some((item) => item.severity === "needs_you")) return "needs_you";
    if (attention.some((item) => item.severity === "error")) return "error";
    if (this._liveTurnId) return "working";
    return this._finishedUnseen ? "done" : "idle";
  }

  /** The window is closing or reloading normally; nothing pending was cut short by a crash. */
  noteCleanShutdown(): void {
    this._renderGuardStore?.clearPending();
  }

  private _disposeViewSubscriptions(): void {
    for (const subscription of this._viewSubscriptions.splice(0)) subscription.dispose();
  }

  clearMessages(): void {
    this._research.reset();
    // Mirrors the "new_chat" webview message — see the reasoning there.
    this._runner.cancel();
    this._expireAllGates("The conversation was cleared before this was answered.");
    this._sessionStore.archiveActive();
    this._sessions.abandon();
    // Retained lanes belong to the conversation that spawned them — their subRequestIds are
    // meaningless to the next one, and each holds a full child history worth releasing.
    this._retainedLanes.clear();
    this._restoredSessionState = null;
    this._sessionStore.clearActive();
    clearCheckpoint(this._context);
    this._post({ type: "clear" });
  }

  cancelCurrentRun(): void {
    this._runner.cancel();
  }

  /** Whether the chat view is on screen right now. */
  isVisible(): boolean {
    return this._view?.visible === true;
  }
  /** The webview has said ready since it was last (re)resolved. */
  private _viewReady = false;

  /** The user has looked at how the last plan run ended. */
  acknowledgeRun(): void {
    this._runner.acknowledgeRun();
  }

  /** What someone reading this project's logs asks first: what was running, and with which settings. */
  private _logEnvironment(): LogEnvironment {
    const settings = this._readSettings();
    const compaction = this._compressionProviderName(settings);
    const extension = this._context.extension as { packageJSON?: { version?: unknown } } | undefined;
    return {
      blacksite: String(extension?.packageJSON?.version ?? "unknown"),
      editor: `${vscode.env.appName} ${vscode.version}`,
      ...(vscode.env.remoteName ? { remote: vscode.env.remoteName } : {}),
      system: `${os.platform()} ${os.release()} ${os.arch()}`,
      ...(this._usesChatGpt(settings.provider, settings) ? { signIn: "ChatGPT", codex: this._chatgpt?.codexVersion ?? "not started" } : {}),
      compaction: settings.compression?.enabled ? `${compaction}/${settings.compression.model?.trim() || this._providerSettings(compaction, settings).model}` : "off",
      approvals: this._approvalMode(),
    };
  }

  /**
   * Saves the logs to a zip the user can send, with their name, computer and email taken out. One
   * chat by default: a report about one should not carry every other.
   */
  async exportLogsForSupport(): Promise<void> {
    const { folder, sessionId } = this._logger.source;
    const all = logFilesFor(folder);
    if (!all.length) { void vscode.window.showInformationMessage("No execution logs yet. Run a task first."); return; }
    const current = sessionId ? logFilesFor(folder, sessionId) : [];
    let files = current.length ? current : all;
    if (current.length && current.length < all.length) {
      const chats = new Set(all.map((entry) => entry.chat)).size;
      const picked = await vscode.window.showQuickPick([
        { label: "This chat", description: "What it did, its tool calls and errors", files: current },
        { label: "Every chat in this project", description: `${chats} chats`, files: all },
      ], { title: "Export logs for support", placeHolder: "Which logs should the file hold?" });
      if (!picked) return;
      files = picked.files;
    }
    const target = await vscode.window.showSaveDialog({
      title: "Export logs for support", filters: { Zip: ["zip"] },
      defaultUri: vscode.Uri.file(path.join(os.homedir(), `blacksite-logs-${new Date().toISOString().slice(0, 10)}.zip`)),
    });
    if (!target) return;
    const git = async (key: string): Promise<string | undefined> => {
      try { return (await promisify(execFile)("git", ["config", "--get", key], { cwd: this._workspaceRoot, windowsHide: true, timeout: 5000 })).stdout.trim() || undefined; } catch { return undefined; }
    };
    try {
      const [gitName, gitEmail] = await Promise.all([git("user.name"), git("user.email")]);
      const redact = createSupportRedactor({ userName: os.userInfo().username, computer: os.hostname(), gitName, gitEmail });
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Exporting logs", cancellable: true }, async (_progress, token) => {
        const stop = new AbortController();
        token.onCancellationRequested(() => stop.abort());
        await exportLogs({ folder, files, target: target.fsPath, redact, signal: stop.signal });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== "Cancelled.") void vscode.window.showErrorMessage(`Blacksite: the logs could not be exported. ${message}`);
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      "Logs exported. Your user name, computer name, git identity and email addresses were replaced. Your prompts, commands and file paths are still in it, so look through it before sending.",
      "Show File",
    );
    if (choice) await vscode.commands.executeCommand("revealFileInOS", target);
  }

  /** Open the VS Code Output panel to the Blacksite Agent log channel. */
  showLogs(): void {
    this._logger.show();
  }

  async closeBrowser(): Promise<void> {
    await this._chromium.dispose();
  }

  /** Drafts a query for the Data and External Data pages. The user runs it, or not. */
  createQueryDraft(engine: "PostgreSQL" | "SQLite"): (question: string, schema: string, sql: string) => Promise<{ sql: string; note: string }> {
    return (question, schema, sql) => draftQuery((system, user) => this._generateAssistantText(system, user), engine, question, schema, sql);
  }

  /**
   * Builds an EmbeddingService from the current embedding settings. OpenAI, OpenRouter and
   * Gemini embed via their API key; Bedrock embeds via SigV4-signed Titan/Cohere InvokeModel
   * calls using the stored AWS credentials; anthropic has no embeddings endpoint and
   * falls back to an openai/openrouter key or the local sparse vector. An explicit
   * embedding-provider override wins over the main chat provider.
   */
  private _buildEmbeddingService(settings: ExtendedSettings): EmbeddingService {
    const embedProvider = settings.embedding?.provider ?? settings.provider;
    return new EmbeddingService(
      embedProvider,
      (p) => this._secrets.getApiKey(p),
      undefined,
      { model: settings.embedding?.model, dims: settings.embedding?.dims },
      () => this._secrets.getBedrockConfig(),
    );
  }

  /**
   * Returns a text→vector embedder for the Data workbench, honoring the unified
   * embedding-model setting. Reads settings fresh on each call so model changes take
   * effect without re-wiring. Falls back to the local sparse vector if the API path
   * fails (no key, network error), matching prior behavior.
   */
  createEmbedder(): (text: string) => Promise<number[]> {
    return (text: string) => this._buildEmbeddingService(this._readSettings()).embed(text);
  }

  /**
   * The conductor's model. Deliberately the parent's own — judging whether work has drifted
   * from what was asked is not a job to hand to a cheaper model than the one doing the work.
   */
  createContinuationModel(): ContinuationModel {
    return { decide: (system, user) => this._generateAssistantText(system, user) };
  }

  /** The plan tools, with a finished plan held against the user's own words first. */
  private _planningWithReview(): PlanningProvider {
    const planning = this.runs.planning();
    const review = new PlanReview({
      store: this._planning,
      model: () => this.createContinuationModel(),
      requests: () => this.userPromptsThisSession(),
      answers: () => answersIn(this._session?.fullHistory ?? []),
      reading: () => normalizeCommunication(this._readSettings().communication).reading,
    });
    return {
      dispatch: (op, payload, ctx) => (op === "ready" ? review.ready(payload, ctx) : planning.dispatch(op, payload, ctx)),
      noteQuestions: (asked) => this._planning.noteQuestions(asked),
      unaskedQuestions: (sessionId) => this._planning.unaskedQuestions(sessionId),
    };
  }

  /** Which turns of the active conversation can be rewound, for the rewind control on each
   *  user message. Empty while a run is live: rewinding under a running turn is refused. */
  private _postRewindPoints(): void {
    const sessionId = this._session?.sessionId;
    this._post({ type: "rewind_points", turnIds: sessionId && !this._liveTurnId ? this._rewind.turnIds(sessionId) : [] });
  }

  /**
   * Rewind to before a turn. Shows exactly what will change first — files restored or removed,
   * files that changed since and lose those changes, files that cannot be restored, and effects
   * outside the edit history that nothing can undo — then does what the user picks.
   */
  private async _handleRewindRequest(turnId: string): Promise<void> {
    if (this._runner.busy || this._liveTurnId) {
      void vscode.window.showInformationMessage("Stop the current run before rewinding.");
      return;
    }
    const session = this._session;
    const point = this._rewind.get(turnId);
    if (!session || !point || point.sessionId !== session.sessionId) {
      void vscode.window.showInformationMessage("That message can no longer be rewound. Rewind covers messages sent since this window opened.");
      this._postRewindPoints();
      return;
    }
    const untracked = this._rewind.from(turnId).flatMap((later) => later.untracked);
    const plan = await this._editDiffs.planRestore(point.journalSeq);
    const both = "Restore code and conversation";
    const conversationOnly = "Restore conversation only";
    const codeOnly = "Restore code only";
    const choices = plan.files.length ? [both, conversationOnly, codeOnly] : [conversationOnly];
    const picked = await vscode.window.showWarningMessage(
      "Rewind to before this message?",
      { modal: true, detail: describeRewind(plan, untracked) },
      ...choices,
    );
    const scope: RewindScope | null = picked === both ? "both" : picked === conversationOnly ? "conversation" : picked === codeOnly ? "code" : null;
    if (!scope) return;
    // The run may have started while the dialog was open.
    if (this._runner.busy || this._liveTurnId || this._session !== session) return;

    const changedPaths = plan.files.map((file) => file.path);
    let summary = "";
    if (scope !== "conversation" && plan.files.length) {
      const outcome = await this._editDiffs.applyRestore(plan);
      const parts = [
        outcome.restored.length ? `restored ${outcome.restored.length} file${outcome.restored.length === 1 ? "" : "s"}` : "",
        outcome.deleted.length ? `removed ${outcome.deleted.length}` : "",
        outcome.failed.length ? `could not restore ${outcome.failed.map((f) => `${f.path} (${f.error})`).join(", ")}` : "",
      ].filter(Boolean);
      summary = parts.join("; ");
      if (outcome.failed.length) void vscode.window.showWarningMessage(`Rewind: ${summary}.`);
    }
    if (scope === "code") {
      session.noteExternalFileChanges(changedPaths, "rewind");
      this._pendingRewindNote = rewindNote("code", changedPaths);
      this._post({ type: "rewind_applied", turnId, conversation: false, summary });
      return;
    }
    session.rewindTo(point.snapshot);
    this._rewind.truncateFrom(turnId);
    // A crash-resume checkpoint from an interrupted later turn would bring the removed turns back.
    clearCheckpoint(this._context);
    this._pendingRewindNote = scope === "conversation" ? rewindNote("conversation", changedPaths) : "";
    this._persistSession(session);
    this._post({ type: "rewind_applied", turnId, conversation: true, text: point.userText, summary });
    this._postSessionRuntimeState();
    this._postRewindPoints();
  }

  private _postApprovalMode(): void {
    this._post({ type: "approval_mode", mode: this._approvalMode() });
  }

  /**
   * Bypass when the user has it on for this project, and otherwise
   * `blacksite.permissions.approvalMode` from user settings only. A repository's workspace settings
   * must not be able to switch a user into auto mode, so any workspace value is ignored.
   */
  private _approvalMode(): ApprovalMode {
    if (bypassEnabled(this._context.workspaceState)) return "bypass";
    const inspected = vscode.workspace.getConfiguration("blacksite.permissions").inspect<string>("approvalMode");
    return inspected?.globalValue === "auto" ? "auto" : "ask";
  }

  /** Change how approvals are handled. Any other choice turns bypass off before anything else. */
  private async _setApprovalMode(requested: unknown): Promise<void> {
    const state = this._context.workspaceState;
    if (requested === "bypass") {
      if (!bypassEnabled(state) && await confirmBypass(this._pendingApprovals.size + this._research.waiting + this.runs.queuedApprovals().length)) {
        await setBypass(state, true);
        this._allowWaitingApprovals();
      }
    } else {
      await setBypass(state, false);
      try {
        // User settings only (see _approvalMode).
        await vscode.workspace.getConfiguration("blacksite.permissions")
          .update("approvalMode", requested === "auto" ? "auto" : "ask", vscode.ConfigurationTarget.Global);
      } catch (err) {
        void vscode.window.showWarningMessage(`Blacksite: could not change the approval mode. ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Always: the choice may have been declined, or have changed nothing in settings.
    this._postApprovalMode();
    await this._research.send();
  }

  /** Bypass was just turned on: everything already waiting is answered, as its dialog said. */
  private _allowWaitingApprovals(): void {
    for (const [toolCallId, resolve] of [...this._pendingApprovals]) {
      this._pendingApprovals.delete(toolCallId);
      this._liveGates.delete(toolCallId);
      resolve("allow");
    }
    this._research.allowWaiting();
    this.runs.approveQueued();
  }

  /**
   * The approval mode's decision for a runtime-confirmed call. Bypass allows it. Auto mode (see
   * auto-approval-policy.ts) applies the fixed rules first and the model reviewer only for what they
   * leave open. Null in ask mode, which leaves the ordinary approval path in charge. Read per call,
   * so switching modes applies at once.
   */
  private _approvalReviewer(): (request: ApprovalReviewRequest) => Promise<ApprovalReviewVerdict | null> {
    return async (request) => {
      // A working plan run settles some gates before the approval mode is even read: an answer
      // the user already gave to the same queued call, then the permissions they ticked when they
      // started it. Both are the user's own decisions, made where they could see them.
      const run = this.runs.gateContext();
      if (run) {
        const settled = settleRunGate(request, { allow: run.charter.allow, runBranch: run.runBranch, takePreapproval: (fingerprint) => this.runs.takePreapproval(fingerprint) });
        if (settled) {
          this.runs.service?.noteAutoAllowed({ by: settled.by, toolName: request.toolName, description: request.description, reason: settled.record });
          return { action: "allow", reason: settled.reason };
        }
      }
      const mode = this._approvalMode();
      if (mode === "ask") return null;
      const triage = triageAutoApproval(request, this._workspaceRoot);
      if (mode === "bypass") {
        // The run's report lists what somebody would otherwise have looked at.
        if (triage.action !== "allow") {
          this.runs.service?.noteAutoAllowed({ by: "bypass", toolName: request.toolName, description: request.description, reason: BYPASS_REASON });
        }
        return { action: "allow", reason: BYPASS_REASON, bypassed: true };
      }
      if (triage.action !== "review") return triage;
      const untrusted = request.untrustedSources ?? [];
      // Unattended, after reading content someone else wrote: a model does not get to approve
      // anything that reaches the network. Only the user's own charter (above) or the user can.
      const floor = run ? untrustedNetworkFloor(request) : undefined;
      if (floor) return floor;
      const verdict = await reviewChatApproval(this.createContinuationModel(), {
        userPrompts: this.userPromptsThisSession(),
        toolName: request.toolName,
        tier: request.tier,
        description: request.description,
        unrecognizedCommand: request.unrecognizedCommand,
        ...(run ? { run: run.review() } : {}),
        ...(untrusted.length ? { untrustedSources: untrusted } : {}),
      });
      if (run && verdict.action === "allow") {
        this.runs.service?.noteAutoAllowed({ by: "reviewer", toolName: request.toolName, description: request.description, reason: verdict.reason });
      }
      return verdict;
    };
  }

  private _approvalReviewerBatch(): (calls: ApprovalBatchCandidate[], context?: ApprovalBatchContext) => Promise<Record<string, ApprovalReviewVerdict>> {
    return async (calls, context) => {
      if (this._approvalMode() !== "auto" || this.runs.gateContext()) return {};
      return reviewChatApprovalGroups(() => this.createContinuationModel(), this.userPromptsThisSession(), calls, {
        untrustedSources: context?.untrustedSources ?? [],
      });
    };
  }

  /**
   * Price a delegated lane's usage with the same catalog and fallback tables as the chat
   * transcript. LoopDispatcher accumulates these per-turn estimates into the active execution.
   */
  estimateSubagentUsageCostUsd(
    usage: Extract<BaseAgentEvent, { type: "usage_update" }>,
  ): number | undefined {
    return this._priceUsage(usage, "subagent")?.costUsd;
  }

  /** The model a delegated lane runs on: the configured subagent model, else that provider's own. */
  private _subagentModel(settings: ExtendedSettings, provider: ProviderName): string {
    return settings.subagent?.model || this._providerSettings(provider, settings).model;
  }

  /**
   * Price one usage event under the provider and model that made the call. Every AgentSession
   * turn names them on the event; settings are only the fallback for an event that does not. The
   * settings-based guess used to price lanes at the configured subagent model even when the lane
   * ran another one, and an unset subagent model (an empty string) priced nothing at all.
   */
  private _priceUsage(
    usage: Pick<Extract<BaseAgentEvent, { type: "usage_update" }>, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "cacheWrite1hTokens" | "webSearchRequests" | "costUsd" | "serviceTier" | "provider" | "model">,
    fallback: "chat" | "subagent",
  ): ReturnType<typeof estimateUsageCostUsd> {
    const settings = this._readSettings();
    const provider = usage.provider
      ?? (fallback === "subagent" ? (settings.subagent?.provider ?? settings.provider) : settings.provider);
    const providerSettings = this._providerSettings(provider, settings);
    const model = usage.model
      || (fallback === "subagent" ? this._subagentModel(settings, provider) : providerSettings.model);
    return estimateUsageCostUsd(this._cachedPricing(provider, model), {
      input: usage.inputTokens,
      output: usage.outputTokens,
      cacheRead: usage.cacheReadTokens,
      cacheWrite: usage.cacheWriteTokens,
      serviceTier: usage.serviceTier,
      // What the response said about its own cache writes, when it said anything. Exact where the
      // setting below is a guess: a request can mix TTLs, and Bedrock can fall back to 5 minutes.
      cacheWrite1h: usage.cacheWrite1hTokens,
      webSearchRequests: usage.webSearchRequests,
      webSearchUsd: hostedSearchUsd(provider),
      reportedUsd: usage.costUsd,
      provider,
      model,
      // The fallback for a route that reports no split: the session's own setting. Sessions are
      // rebuilt whenever a provider setting changes, so it cannot drift from what was requested.
      cacheTtl: this._billedCacheTtl(provider, model, providerSettings.cacheTtl, settings),
    });
  }

  /** Attach the parent-only Ticket Loop proposal/control surface during activation. */
  setLoopToolProvider(provider: LoopToolProvider): void {
    this._loopTools = provider;
  }

  /** Attach the databases the user shares with the agent, and the page that shows them. */
  setDatabases(tools: AgentDatabaseTools, open: (target: { connection: string; sql?: string }) => Promise<void>): void {
    this._databases = { tools, open };
  }

  /** Looked up on each call: a session can be made before the databases are attached. */
  private _databaseTools(): DatabaseToolProvider {
    return {
      available: () => this._databases?.tools.available() ?? false,
      asks: (op, payload, chat) => this._databases?.tools.asks(op, payload, chat),
      // With permissions bypassed nobody was asked, so there is no answer to remember.
      allowed: (connection, chat) => { if (this._approvalMode() !== "bypass") this._databases?.tools.allowed(connection, chat); },
      refused: (connection, payload, call) => this._databases?.tools.refused(connection, payload, call),
      dispatch: async (op, payload, call) => this._databases?.tools.dispatch(op, payload, call) ?? { ok: false, error: "No database is connected." },
    };
  }

  /**
   * The user's own prompts this session, oldest first.
   *
   * Read from the live session's history rather than a summary, because "verbatim" is the whole
   * point: a paraphrase of the original request cannot catch a plan that has drifted from it.
   */
  userPromptsThisSession(): string[] {
    // Recorded at send time, before mentions and context were folded in: exactly what was typed.
    const recorded = this._session?.userPrompts ?? [];
    if (recorded.length) return recorded;
    // Sessions persisted before prompts were recorded: read the uncompacted history instead, and
    // leave out everything the harness wrote into user-role messages itself.
    const history = (this._session?.fullHistory ?? []) as Array<{ role: string; content: unknown }>;
    const prompts: string[] = [];
    for (const message of history) {
      if (message.role !== "user") continue;
      const text = typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content
            .filter((block): block is { type: string; text?: string } => !!block && typeof block === "object")
            .filter((block) => block.type === "text" && typeof block.text === "string")
            .map((block) => block.text ?? "")
            .join("\n")
          : "";
      const trimmed = text.trim();
      // Tool results ride in user-role messages on every provider here; they are not things
      // the user said, and feeding them to the conductor as "the original request" would bury
      // the actual request under transcript noise.
      if (trimmed && !HARNESS_MESSAGE_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) prompts.push(trimmed);
    }
    return prompts;
  }

  /** Set by the extension once the continuation service exists. */
  setPlanContinuation(service: PlanContinuationService): void {
    this._planContinuation = service;
  }

  /** The artifact exchange (#17): records lane handoffs and gives lanes prior work by reference. */
  private _exchange?: ExchangeHost;
  setExchangeHost(host: ExchangeHost): void {
    this._exchange = host;
  }

  /**
   * What a delegated lane should know about prior work on the same ticket, its blockers, or the
   * same plan step, as a bounded packet of references. Undefined while the exchange is off.
   */
  private _priorWorkPacket(active: ActiveWorkContract | undefined): string | undefined {
    if (!this._exchange || !active) return undefined;
    const origin = active.contract.origin;
    const relevant = [
      origin.ticketId,
      ...active.contract.dependencies.filter((dependency) => dependency.kind === "ticket").map((dependency) => dependency.id),
      origin.planId,
      origin.planId && origin.phaseId && origin.stepId ? `${origin.planId}/${origin.phaseId}/${origin.stepId}` : undefined,
    ].filter((id): id is string => !!id);
    return this._exchange.packetFor(relevant);
  }

  /** The read-only work graph behind the work_graph tool (blacksite.orchestration.workGraph). */
  setWorkGraph(service: WorkGraphService): void {
    this._workGraph = service;
  }

  /** Orchestration signals (blacksite.orchestration.signals): where lanes report what they observed. */
  setSignals(service: SignalService): void {
    this._signals = service;
    this._signalService = service;
  }

  /** Where lane contracts and receipts are kept, shared so every reader sees the same index. */
  receiptStore(): ReceiptStore {
    return this._laneContracts().store;
  }

  /** The plan run in progress, or the last one. Undefined until the extension wires the service. */
  get planRuns(): PlanRunService | undefined {
    return this.runs.service;
  }

  /**
   * Why a turn must not start because the session has already spent its ceiling. Checked by every
   * path that starts one — typed messages, the conductor, a resume, a steer sent as a turn — so
   * an unattended turn cannot spend past a limit that only a typed message used to respect.
   */
  private _spendCeilingMessage(): string | undefined {
    // By conversation, not by live session: between a settings change and the next turn there is no
    // session, and the ceiling still applies.
    const conversationId = this._currentConversationId();
    if (!conversationId) return undefined;
    const configured = normalizeCostGuardrails(this._readSettings().costGuardrails);
    const currentSpend = this._sessionSpend.get(conversationId)?.usd ?? 0;
    if (configured.hardStop && configured.sessionMaxUsd && currentSpend >= configured.sessionMaxUsd) {
      return `Session spend is $${currentSpend.toFixed(2)}, at or above the $${configured.sessionMaxUsd.toFixed(2)} ceiling. Raise or disable the ceiling in Settings to continue.`;
    }
    return undefined;
  }

  /**
   * Run one conductor-authored turn.
   *
   * Routed through the same send path a typed message uses, so the continuation is an ordinary
   * turn in the transcript rather than a hidden one — a user scrolling back must be able to see
   * that the agent was told to keep going, and by what.
   *
   * The rationale is posted first and separately: it is the conductor talking *about* the run,
   * and folding it into the message would put it in front of the executor as an instruction.
   */
  async continuePlanTurn(message: string, rationale: string): Promise<void> {
    if (this._liveTurnId) return; // a turn is already running; the gate should have caught this
    // A settings change since the last turn leaves no session until one is asked for.
    if (!await this._ensureSession()) return;
    const blocked = this._spendCeilingMessage();
    if (blocked) {
      this.reportPlanContinuation("halt", blocked);
      this.runs.service?.conductorContext().stopped("budget", blocked);
      return;
    }
    const continuationMessage = `${this.runs.takeDecisionNotes()}[Automatic plan continuation]\n${message}`;
    await this._continueSend(
      continuationMessage,
      {
        inputChars: continuationMessage.length,
        promptPreview: continuationMessage.slice(0, 200),
        mentionCount: 0,
        contextLabel: "plan continuation",
      },
      undefined,
      // The plan was being executed under some request mode; a continuation is the same work
      // carrying on, so it inherits rather than resetting to the default. The seam tells the
      // transcript why a turn began without the user having said anything.
      { preserveRequestMode: true, origin: "conductor", seam: rationale ? `Continued — ${rationale}` : "Continued the plan" },
    );
  }

  /** Surface a conductor decision in the transcript. Never routed to the model. */
  reportPlanContinuation(kind: "halt" | "ask" | "trace", message: string): void {
    this._post({
      type: "stream_diagnostic",
      id: this._liveTurnId ?? "plan-continuation",
      level: kind === "halt" ? "error" : kind === "ask" ? "warn" : "info",
      message: kind === "trace" ? message : `Plan continuation — ${message}`,
    });
  }

  async compactConversation(): Promise<void> {
    if (this._runner.busy) {
      void vscode.window.showInformationMessage("Blacksite is still running. Wait for the current turn to finish before compacting.");
      return;
    }

    const stored = this._sessionStore.loadActive();
    if (!this._session && !this._restoredSessionState && !stored?.messages.length) {
      void vscode.window.showInformationMessage("No conversation history is available to compact yet.");
      return;
    }

    const settings = this._readSettings();
    const pSettings = this._providerSettings(settings.provider, settings);
    if (this._usesAntigravity(settings.provider, settings)) {
      void vscode.window.showInformationMessage("Antigravity manages its own context, so there is nothing to compact here.");
      return;
    }
    const apiKey = await this._modelCredential(this._compressionProviderName(settings));
    if (!apiKey) return;

    if (!this._session) {
      // The chat's own key: the one above may belong to another provider.
      const chatKey = await this._chatCredential(settings.provider);
      if (!chatKey) return;
      const session = await this._startSession(chatKey);
      const restore = pickRestoreState(this._restoredSessionState, stored);
      if (restore) {
        this._restoreSessionFromState(session, restore.messages, restore, restore.sessionId);
        this._restoredSessionState = null;
      }
    }

    const compressionProvider = this._buildCompressionProvider(apiKey, settings, pSettings, { forceEnabled: true });
    if (!compressionProvider || !this._session) {
      void vscode.window.showWarningMessage("Compression is not available for the current session.");
      return;
    }

    const pending = this._session.manualCompact(compressionProvider);
    this._postSessionRuntimeState();
    const result = await pending;
    this._persistSession(this._session);
    this._postSessionRuntimeState();
    if (result.ok) void vscode.window.showInformationMessage(result.message);
    else void vscode.window.showWarningMessage(result.message);
  }

  async offerCheckpointResume(cp: Checkpoint): Promise<void> {
    // Stopping a run on purpose leaves a checkpoint too. Offering to resume it after a reload
    // would second-guess the user who just told it to stop.
    if (cp.state?.lastStopReason === "cancelled") {
      clearCheckpoint(this._context);
      return;
    }
    // An interrupted plan run has its own bar and its own Resume, which also restores the
    // conversation. One prompt for it, here, in place of the generic one.
    const run = this.runs.service?.active;
    if (run && run.status === "interrupted" && run.sessionId === cp.sessionId) {
      const view = this.runs.service?.view();
      const where = view && view.stepsTotal ? ` at step ${view.stepPosition}/${view.stepsTotal}` : "";
      const choice = await vscode.window.showInformationMessage(
        `Blacksite: the plan run "${run.planTitle}" was interrupted${where}. Resume it?`,
        "Resume",
        "Not now",
      );
      if (choice === "Resume") {
        const outcome = this.runs.service?.resume();
        if (outcome && !outcome.ok) void vscode.window.showWarningMessage(`Blacksite: ${outcome.error ?? "The run could not be resumed."}`);
      }
      return;
    }
    const blockedBySpend = this._spendCeilingMessage();
    if (blockedBySpend) {
      void vscode.window.showWarningMessage(`Blacksite: ${blockedBySpend}`);
      return;
    }
    const action = await vscode.window.showInformationMessage(
      `Blacksite: Unfinished run detected (${cp.iteration} iteration(s)). Resume?`,
      "Resume",
      "Discard",
    );
    if (action === "Resume") {
      const apiKey = await this._chatCredential(this._readSettings().provider);
      if (!apiKey) return;
      const session = await this._startSession(apiKey);
      this._restoreSessionFromState(session, cp.messages, cp.state, cp.sessionId);
      this._post({ type: "history_restored", messages: session.history });
      this._postSessionRuntimeState();
      // A resumed run starts outside the normal webview request/await chain. Keep a final
      // catch here so an unexpected failure before _continueSend's own runner guard cannot
      // become an unhandled rejection and take down the extension host.
      void this._continueSend("[Resumed from checkpoint]", undefined, undefined, { preserveRequestMode: true, origin: "resume", seam: "Resumed from a checkpoint" }).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this._postRunError(message, { id: this._liveTurnId ?? `resume_${Date.now()}` });
        this._liveTurnId = undefined;
      });
    } else {
      clearCheckpoint(this._context);
    }
  }

  /** Service families that can be capability-gated when their credentials are configured. */
  private static readonly SERVICE_FAMILIES = ["github", "gitlab", "jira", "confluence", "salesforce"] as const;

  /** Resolve an application-scoped credential destination and reduce it to an HTTPS origin. */
  private _serviceEndpoint(service: string): string | undefined {
    const setting = {
      gitlab: "gitlabHost",
      jira: "jiraHost",
      confluence: "confluenceHost",
      salesforce: "salesforceInstanceUrl",
    }[service];
    if (!setting) return undefined;
    const raw = vscode.workspace.getConfiguration("blacksite.integrations").get<string>(setting, "").trim();
    if (!raw) return undefined;
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:" || url.username || url.password) return undefined;
      return url.origin;
    } catch {
      return undefined;
    }
  }

  /**
   * Resolves which service families have credentials configured, so the session only
   * advertises integration tools it can actually use. Failures resolve as "unconfigured".
   */
  private async _resolveConfiguredServices(): Promise<Set<string>> {
    const configured = new Set<string>();
    await Promise.all(
      ChatProvider.SERVICE_FAMILIES.map(async (svc) => {
        try {
          const endpointReady = svc === "github" || !!this._serviceEndpoint(svc);
          if (endpointReady && await this._secrets.getApiKey(svc)) configured.add(svc);
        } catch { /* treat as unconfigured */ }
      }),
    );
    return configured;
  }

  /**
   * Gathers a fresh workspace snapshot and renders the live "Current workspace state" block.
   * The session's workspaceContextProvider calls this before every provider turn, so edits,
   * git/diagnostics, plans, instructions, and architecture are current without invalidating
   * the cached static prompt.
   */
  /** `chatApprovals`: false for a lane whose gates have a reviewer of their own, not the chat's. */
  private async _buildWorkspaceContextBlock(chatApprovals = true): Promise<WorkspaceContextParts> {
    const [snapshot, architectureSummary] = await Promise.all([
      gatherWorkspaceSnapshot(this._workspaceRoot, this._runtime),
      this._graphAnnotations?.workspaceOverview?.() ?? Promise.resolve(""),
    ]);
    snapshot.architectureSummary = architectureSummary;
    /* Needs the snapshot's active/open files, so it can't join the Promise.all
       above — it reads the already-built index in memory and doesn't schedule
       work, so the extra await costs nothing meaningful per turn. The active
       file leads: it's the one "fix this" most often refers to. */
    const focusFiles = [...new Set([snapshot.activeFile, ...snapshot.openFiles].filter((p): p is string => !!p))];
    snapshot.localMapContext = await (this._graphAnnotations?.localOverview?.(focusFiles) ?? Promise.resolve(""));
    snapshot.mcpServers = this._enabledMcpServers();
    snapshot.skillRoster = this._buildSkillRoster(focusFiles);
    snapshot.toolchainSummary = this._buildToolchainSummary(focusFiles);
    const parts = buildWorkspaceContextParts(snapshot);
    const runSummary = this._sequences?.buildWorkspaceContextSummary?.() ?? "";
    // Runs change as they progress and the user can turn bypass off at any moment, so both belong to
    // the live half.
    const commands = this._projectCommands.describe(this._projectsInPlay(focusFiles));
    const added = [
      ...(commands ? [{ key: "projectCommands", text: `How this has been run before (kept from results; use these before looking for another way):\n${commands}` }] : []),
      ...(runSummary ? [{ key: "executionRuns", text: `Execution Runs (up to three context-relevant retained runs; inspect by run ID instead of rerunning):\n${runSummary}` }] : []),
      ...(chatApprovals && this._approvalMode() === "bypass" ? [{ key: "approvals", text: BYPASS_CONTEXT_NOTE }] : []),
    ];
    if (!added.length) return parts;
    const text = added.map((section) => section.text).join("\n\n");
    return {
      sections: [...(parts.sections ?? []), ...added],
      combined: parts.combined ? `${parts.combined}\n\n${text}` : text,
      stable: parts.stable,
      live: parts.live ? `${parts.live}\n\n${text}` : text,
    };
  }

  /** The toolchains section of the workspace block: the machine inventory as of its last probe
   *  (never waited for — a stale one refreshes in the background) and the environments of the
   *  projects the open files belong to. Fail-soft. */
  private _buildToolchainSummary(focusFiles: string[]): string {
    try {
      const inventory = this._toolchains.current();
      const summary = formatToolchainSummary(inventory, environmentsInPlay(this._workspaceRoot, focusFiles));
      const folders = (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === "file").map((folder) => folder.uri.fsPath);
      const absolute = focusFiles.map((file) => path.resolve(this._workspaceRoot, file));
      const requirements = requirementSummary(needsForFiles(folders.length > 0 ? folders : [this._workspaceRoot], absolute), inventory);
      const locals = formatLocalToolchains(localToolchainsInPlay(this._workspaceRoot, focusFiles));
      const kinds = describeKinds(knownProjects(this._workspaceRoot, this._projectsInPlay(focusFiles)), (kind) => this._projectCommands.program(kind));
      return [summary, ...locals, ...requirements, kinds].filter(Boolean).join("\n");
    } catch {
      return "";
    }
  }

  /** The projects the open files belong to, and the workspace's own folder. */
  private _projectsInPlay(focusFiles: string[]): string[] {
    return [...new Set(["", ...focusFiles.map((file) => nearestProject(this._workspaceRoot, path.dirname(path.resolve(this._workspaceRoot, file)))), ...this._projectCommands.recentProjects()])];
  }

  /** Probe installed toolchains again now (after an install, say) and clear what sessions
   *  remembered as missing. */
  async refreshToolchains(): Promise<void> {
    await this._toolchains.refresh();
    this._session?.forgetMissingCommands();
  }

  /**
   * The roster section of the workspace block. Fail-soft like every other section: a
   * skills directory that is unreadable this turn drops the roster rather than taking the
   * whole context refresh down with it.
   *
   * Skills the session has already loaded are still listed, marked as loaded — the agent
   * needs to see that it has them so it does not re-read one, and dropping the row would
   * read as the skill having disappeared.
   */
  private _buildSkillRoster(focusFiles: string[]): string {
    if (!this._skills) return "";
    try {
      return buildSkillRoster(this._skills.list(), {
        capabilities: this._skillCapabilities(this._lastConfiguredServices),
        loaded: this._session?.loadedSkills ?? [],
        focusFiles,
      });
    } catch {
      return "";
    }
  }

  /** Backs AgentSession.mutationDiagnosticsProvider: language-server fallout for freshly
      written files, so file_write results carry the same `diagnostics` field file_edit does. */
  private _collectMutationDiagnostics(paths: string[]): Promise<unknown> {
    const uris = paths.map((p) => vscode.Uri.file(path.isAbsolute(p) ? p : path.join(this._workspaceRoot, p)));
    return collectForUris(uris, this._workspaceRoot);
  }

  /** The cached half of the system prompt. `delegation` is false for a lane, which cannot spawn. */
  private _staticPrompt(delegation: boolean, background = delegation): string {
    const flags = readContextFlags((key) => vscode.workspace.getConfiguration().get(key));
    return buildStaticSystemPrompt({ ...staticPromptOptions(flags), delegation, background });
  }

  /**
   * Build a fresh AgentSession wired with the current settings, workspace context, and providers,
   * and register it with the execution logger.
   *
   * The logger registration lives here rather than at the call sites because an unregistered
   * session writes every row of the execution log with no sessionId, provider, or model — and the
   * path that forgot it was checkpoint resume, i.e. the one that runs right after a crash, when the
   * log is the only postmortem artifact there is. Constructing the session and attributing it are
   * one operation; keeping them together is what makes a third call site unable to get it wrong.
   */
  private async _createSession(apiKey: string): Promise<AgentSession> {
    const settings  = this._readSettings();
    const pSettings = this._providerSettings(settings.provider, settings);
    const delegationEnabled = !settings.disabledTools.includes("subagent_spawn");

    // Static, cacheable system prompt only. The live workspace state (diagnostics, git,
    // open files, memory, plans) is supplied per-turn via workspaceContextProvider and
    // injected at the message tail, so the model always sees current state without
    // invalidating this cached prefix.
    const systemPrompt = this._staticPrompt(delegationEnabled, !settings.disabledTools.includes("background_jobs"));
    const configuredServices = await this._resolveConfiguredServices();
    // Cached for the per-turn skill roster, which is rebuilt far too often to pay for the
    // SecretStorage reads this resolve costs. See _lastConfiguredServices.
    this._lastConfiguredServices = configuredServices;
    const [ctxLen, maxOutputTokens] = await Promise.all([
      this._resolveContextLength(settings.provider, pSettings.model, apiKey),
      this._resolveMaxOutputTokens(settings.provider, pSettings.model, apiKey),
    ]);
    // A cold window has no live catalog until a model picker opens; fetch it now so capabilities
    // stop leaning on the static tables. The session reads vision support live, so this corrects
    // it whenever it lands.
    this._warmModelCatalog(settings.provider, apiKey);
    const compressionProvider = this._buildCompressionProvider(apiKey, settings, pSettings);
    const transcriptProvider  = this._buildTranscriptProvider();
    const transcriptDocumentProvider = this._buildTranscriptDocumentProvider();
    const bedrock = settings.provider === "bedrock" ? await this._secrets.getBedrockConfig() : undefined;

    const session = new AgentSession({
      progressSignals: this._progressSignalsOption(),
      hookProvider: configuredHooks,
      subscriptionStream: this._subscriptionStream(settings.provider, settings),
      ...(this._usesAntigravity(settings.provider, settings) ? { externalAgent: this._antigravityService() } : {}),
      apiKey,
      model: pSettings.model,
      systemPrompt,
      workspaceRoot: this._workspaceRoot,
      runtime: this._runtime,
      commandMemory: this._projectCommands,
      runningProcesses: () => this._runtime.processes.running().map((process) => ({ handleId: process.handleId, what: `\`${process.displayCommand}\``, startedAt: Date.parse(process.startedAt) })),
      onToolOutput: (event) => this._queueToolOutput(event),
      context: this._context,
      previewStylesheetPaths: this._previewStylesheetPaths(),
      provider: settings.provider,
      bedrock,
      bedrockApi: settings.bedrockApi,
      baseUrl: pSettings.baseUrl?.trim() || undefined,
      temperature: pSettings.temperature,
      maxTokens: pSettings.maxTokens,
      maxOutputTokens,
      maxTokensUnlimited: pSettings.maxTokensUnlimited,
      thinking: pSettings.thinking,
      reasoningEffort: this._reasoningEffortFor(settings.provider, settings, pSettings),
      serviceTier: pSettings.serviceTier,
      maxIterations: settings.maxIterations,
      disabledTools: settings.disabledTools,
      configuredServices,
      workspaceContextProvider: () => this._buildWorkspaceContextBlock(),
      contextLength: ctxLen,
      // Live-read rather than captured once: a plain settings toggle doesn't flow through the
      // handlers that null out this._session on a provider-setting change, so a frozen boolean
      // here could ignore a live flip until something unrelated happens to rebuild the session.
      pauMetricsEnabled: () => vscode.workspace.getConfiguration("blacksite.pau").get<boolean>("enabled", false),
      toolLoading: () => readToolLoading(),
      contextFlags: () => readContextFlags((key) => vscode.workspace.getConfiguration().get(key)),
      // Workspace-scoped storage: the archive holds file contents, so it stays with the workspace
      // the way checkpoints do.
      contextArchiveRoot: path.join(this._context.storageUri?.fsPath ?? this._context.globalStorageUri.fsPath, "context-archive"),
      // Cache economics needs rates; the session must not own a rate table. Resolved live for
      // the same reason as the flag above — a model switch must not leave stale prices behind.
      pauPricing: () => this._cachedPricing(settings.provider, pSettings.model),
      // Server-side compaction supersedes client-side auto-compression — but only on the
      // surfaces that actually send it (Anthropic-direct, Bedrock Mantle; see
      // resolveAnthropicBetaExtras' callers). `compactionTriggerTokens` is stored per-provider
      // and survives a Mantle→Converse switch (set_bedrock_api only resets the model), so
      // gating on the setting alone would silently leave Converse with neither mechanism.
      compressionProvider: (pSettings.compactionTriggerTokens && this._sendsServerSideCompaction(settings))
        ? undefined
        : compressionProvider,
      compressionTriggerPct: settings.compression?.triggerPct,
      compressionMode: settings.compression?.mode,
      compressionKeepRecent: settings.compression?.keepRecent,
      transcriptProvider,
      transcriptDocumentProvider,
      diagramProvider: this._diagramProvider(),
      httpReferer: settings.openrouterConfig?.httpReferer,
      xTitle: settings.openrouterConfig?.xTitle,
      openrouterProvider: this._openrouterProviderPreferences(settings),
      openrouterFallbackModels: settings.openrouterConfig?.fallbackModels,
      sampling: pSettings.sampling,
      modelSupportedParameters: this._cachedSupportedParameters(settings.provider, pSettings.model),
      cacheTtl: pSettings.cacheTtl,
      bedrockExtendedStopReasons: () => this._readCfgBedrockExtendedStopReasons(),
      mapNotes: () => this._readCfgAgentNotes(),
      refreshToolchains: async () => { await this._toolchains.refresh(); },
      fastMode: pSettings.fastMode,
      taskBudgetTokens: pSettings.taskBudgetTokens,
      contextEditingEnabled: pSettings.contextEditingEnabled,
      compactionTriggerTokens: pSettings.compactionTriggerTokens,
      refusalFallbackEnabled: pSettings.refusalFallbackEnabled,
      useResponsesApi: pSettings.useResponsesApi,
      reasoningMode: pSettings.reasoningMode,
      modelReasoningEfforts: this._cachedReasoningEfforts(settings.provider, pSettings.model),
      serviceKeyProvider: (svc) => this._secrets.getApiKey(svc),
      serviceEndpointProvider: (svc) => this._serviceEndpoint(svc),
      mcpServerProvider: (serverId) => this._resolveMcpServer(serverId),
      mcpToolCatalog: () => this._mcpCatalog(),
      browserRunner: this._chromium,
      researchProvider: this._research,
      sequenceProvider: this._sequences,
      loopProvider: this._loopTools,
      editProvider: this._autoEditService,
      diagnosticsProvider: this._diagnostics,
      lspProvider: this._autoLspService,
      approvalReviewer: this._approvalReviewer(),
      approvalReviewerBatch: this._approvalReviewerBatch(),
      // A plan run reviews each call on its own, with the plan in front of the reviewer and its
      // charter and untrusted-content rules applied first; the batch shortcut would skip both.
      approvalReviewerBatchEnabled: () => this._approvalMode() === "auto" && !this.runs.gateContext(),
      mutationDiagnosticsProvider: (paths) => this._collectMutationDiagnostics(paths),
      staleDiagnosticFiles: () => staleDiagnosticFiles(this._workspaceRoot),
      workspaceRoots: workspaceFolderPaths,
      editDiffJournal: this._editDiffs,
      questionCardProvider: (toolCallId, questions) => this._createQuestionCardPromise(toolCallId, questions),
      approvalProvider: (toolCallId, toolName, description, tier) => this._createApprovalPromise(toolCallId, toolName, description, tier),
      subagentProvider: this._createSubagentProvider(apiKey, settings, pSettings),
      subagentMaxConcurrent: settings.subagent?.maxConcurrent,
      memoryProvider: {
        append: (note) => this._memory.appendMemory(note),
        readMemory: () => this._memory.readMemory(),
        readContext: () => this._memory.readContext(),
        recordUiPreference: (entry) => this._memory.upsertUiPreference(entry),
      },
      planningProvider: this._planningWithReview(),
      communicationPrompt: () => communicationPrompt(normalizeCommunication(this._readSettings().communication)),
      ticketProvider: this._tickets,
      graphProvider: this._graphAnnotations,
      ...(this._workGraph ? { workGraphProvider: this._workGraph } : {}),
      claims: this._mainClaims(),
      databaseProvider: this._databaseTools(),
      dataProvider: this._buildDataToolProvider(),
      referenceProvider: this._buildReferenceToolProvider(),
      skillProvider: this._buildSkillToolProvider(),
      agentMemoryIndex: this._memoryIndex ?? undefined,
      supportsVision: () => this._resolveSupportsVision(settings.provider, pSettings.model),
      mediaSupport: () => this._resolveMediaSupport(settings.provider, pSettings.model),
      visionFallbackProvider: this._buildVisionFallbackProvider(),
      freshLookProvider: this._freshLookProvider(),
      providerOutageWaitMs: () => this.runs.service?.providerOutageWaitMs() ?? 0,
    });

    this._logger.sessionStart(session.sessionId, pSettings.model, settings.provider);
    return session;
  }

  /**
   * Whether the model can see images: a live catalog row when one says, otherwise the static tables
   * matched on the normalized id, otherwise the model family (see getVisionSupport).
   *
   * Sessions call this on every use rather than capturing it once. It used to be resolved at
   * session creation from the exact-id static table whenever no picker had loaded the catalog yet —
   * true after most window reloads — so any model missing from that table (a dated snapshot, a
   * regional Bedrock profile, every ChatGPT-subscription model) was treated as blind for the life
   * of the session and every image it produced was withheld.
   */
  private _resolveSupportsVision(provider: ProviderName, modelId: string): boolean {
    // Antigravity takes pictures, sound and video itself, whichever model it runs.
    if (this._usesAntigravity(provider)) return true;
    const cached = this._lookupModelInfo(modelId, this._modelCache.get(provider));
    if (typeof cached?.supportsVision === "boolean") return cached.supportsVision;
    return getVisionSupport(provider, modelId) ?? false;
  }

  /** Whether the model takes sound and video, from the same sources in the same order. */
  private _resolveMediaSupport(provider: ProviderName, modelId: string): MediaSupport {
    if (this._usesAntigravity(provider)) return { audio: true, video: true };
    const cached = this._lookupModelInfo(modelId, this._modelCache.get(provider));
    const known = getMediaSupport(provider, modelId);
    return { audio: cached?.supportsAudio ?? known.audio, video: cached?.supportsVideo ?? known.video };
  }

  /** Load the provider's live catalog in the background when nothing has this window. Bedrock is
   *  left out: its live listing needs two signed AWS calls, and the Converse catalog's only
   *  offline stand-in is the static table the lookups already consult. */
  private _warmModelCatalog(provider: ProviderName, apiKey: string): void {
    if (provider === "bedrock" || this._modelCache.has(provider)) return;
    void this._fetchModelCatalog(provider, apiKey).catch(() => undefined);
  }

  /** Backs reference_zoom_image's fallback path for models with no vision support — describes the image via a configured secondary model instead. */
  private _buildVisionFallbackProvider(): VisionFallbackProvider | undefined {
    const settings = this._readSettings();
    const provider = settings.visionFallback?.provider;
    const model = settings.visionFallback?.model;
    if (!provider || !model) return undefined;
    return {
      describeImage: (mediaType, data, instruction) =>
        this._generateAssistantText(
          "You describe images for an AI coding agent that cannot see images directly. Be specific and factual — call out exact text, UI element positions, colors, and any details relevant to the instruction.",
          instruction,
          { image: { mediaType, data }, providerOverride: provider, modelOverride: model },
        ),
    };
  }

  /**
   * Expose the embedded database to the agent as read-only / classify-only db_* tools.
   * Writes are never executed here: run_read_query rejects non-reads and
   * preview_write_query only classifies, preserving the "no silent writes" rule.
   */
  private _buildDataToolProvider(): DataToolProvider | undefined {
    const surface = this._dataSurface;
    if (!surface) return undefined;
    return {
      dispatch: async (op, payload, ctx) => {
        try {
          switch (op) {
            case "list_objects":
              return { ok: true, catalog: surface.getCatalog() };
            case "describe_object":
              return { ok: true, description: surface.describeObject(String(payload["name"] ?? "")) };
            case "preview_rows":
              return {
                ok: true,
                result: surface.previewRows(String(payload["name"] ?? ""), {
                  limit: typeof payload["limit"] === "number" ? payload["limit"] : 50,
                  offset: typeof payload["offset"] === "number" ? payload["offset"] : 0,
                  filter: typeof payload["filter"] === "string" ? payload["filter"] : undefined,
                }),
              };
            case "run_read_query": {
              const result = await surface.runQuery(String(payload["sql"] ?? ""), {
                confirmed: false,
                maxRows: typeof payload["maxRows"] === "number" ? payload["maxRows"] : 200,
                signal: ctx?.signal ?? new AbortController().signal,
              });
              if (!result.ok) {
                return { ok: false, error: result.message, classification: result.classification };
              }
              return { ...result };
            }
            case "preview_write_query":
              return { ok: true, ...surface.previewQuery(String(payload["sql"] ?? "")) };
            case "vector_search": {
              const raw = payload["vector"];
              const text = typeof payload["text"] === "string" ? payload["text"] : "";
              if (!Array.isArray(raw) && !text.trim()) {
                return { ok: false, error: "vector_search requires either a 'vector' array or a non-empty 'text' field." };
              }
              const collection = typeof payload["collection"] === "string" && payload["collection"] ? payload["collection"] : undefined;
              // Embedded the way the index was, or matched by words when that is no longer possible.
              if (!Array.isArray(raw)) return { ok: true, ...await surface.searchFiles(text, typeof payload["topK"] === "number" ? payload["topK"] : 10, collection) };
              const vector = raw.map((x) => Number(x));
              const hits = await surface.vectorSearch({
                vector,
                topK: typeof payload["topK"] === "number" ? payload["topK"] : 10,
                collection,
              });
              return { ok: true, hits };
            }
            case "list_saved_queries":
              return { ok: true, savedQueries: surface.listSavedQueries() };
            default:
              return { ok: false, error: `Unknown data operation: ${op}` };
          }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    };
  }

  /**
   * Backs reference_* tools with permanent per-conversation attachment storage
   * (.blacksite/reference/<sessionId>/). Constructed fresh each time (not cached) so a
   * settings change (e.g. configuring an embedding model) takes effect on the vector
   * search path without needing separate cache-invalidation bookkeeping.
   */
  private _buildReferenceToolProvider(sessionIdOverride?: string): ReferenceToolProvider | undefined {
    if (!this._referenceStore) return undefined;
    const rag: ReferenceRagSupport | undefined = this._database
      ? { database: this._database, buildEmbeddingService: () => this._buildEmbeddingService(this._readSettings()) }
      : undefined;
    const service = new ReferenceToolService(this._referenceStore, rag, this._workspaceRoots());
    if (!sessionIdOverride) return service;
    return {
      dispatch: (op, payload, ctx) => service.dispatch(op, payload, { sessionId: sessionIdOverride, signal: ctx.signal }),
    };
  }

  /**
   * The capability tokens a skill's `requires:` is checked against.
   *
   * Resolved from the same facts that decide whether a tool family is advertised at all, so
   * a skill can never be listed as loadable while the tools its procedure depends on are
   * absent. `configuredServices` is passed in rather than re-resolved because it costs a
   * SecretStorage read per family and the caller has already paid for it this turn.
   */
  /** The capability set as of the last session build, for the Skills panel. */
  skillCapabilities(): ReadonlySet<string> {
    return this._skillCapabilities(this._lastConfiguredServices);
  }

  private _skillCapabilities(configuredServices: ReadonlySet<string>): Set<string> {
    const capabilities = new Set<string>(["lsp"]);
    if (this._database) capabilities.add("db");
    if (this._dataSurface) capabilities.add("data");
    if (this._chromium) capabilities.add("browser");
    for (const service of configuredServices) capabilities.add(`service:${service}`);
    for (const server of this._mcp.enabledEntries()) capabilities.add(`mcp:${server.id.toLowerCase()}`);
    return capabilities;
  }

  private _buildSkillToolProvider(): SkillToolProvider | undefined {
    if (!this._skills) return undefined;
    return new SkillToolService(
      this._skills,
      () => this._skillCapabilities(this._lastConfiguredServices),
      () => this._onSkillsChanged?.(),
    );
  }

  /** Create long documents as durable attachment files, not large chat entries. */
  /** The diagram tools' backing: saved diagrams under .blacksite/context/diagrams and the parser worker. */
  private _diagramProvider(): DiagramProvider {
    this._diagramChecker ??= new DiagramChecker(
      vscode.Uri.joinPath(this._context.extensionUri, "out", "diagram-check-worker.js").fsPath,
      vscode.Uri.joinPath(this._context.extensionUri, "out", "markdown-preview", "mermaid.min.js").fsPath,
    );
    this._diagramService ??= new DiagramToolService({
      store: new DiagramStore(this._workspaceRoot),
      checker: this._diagramChecker,
      workspaceRoot: this._workspaceRoot,
      draw: async (type, source) => (this._chromium.available() ? lookAtDrawing(this._chromium, type, source, { workspaceRoot: this._workspaceRoot, signal: this._runner.signal }) : undefined),
      openInViewer: (file) => { void vscode.commands.executeCommand(OPEN_DIAGRAM_COMMAND, { file }); },
    });
    const service = this._diagramService;
    return { dispatch: (op, payload) => service.dispatch(op, payload) };
  }

  private _buildTranscriptDocumentProvider(sessionIdOverride?: string): TranscriptDocumentProvider | undefined {
    if (!this._referenceStore) return undefined;
    const service = new TranscriptDocumentService(this._referenceStore);
    return {
      dispatch: async (op, payload, ctx) => {
        if (op !== "document") return { ok: false, error: `Unknown transcript document operation: ${op}` };
        const created = service.create(payload, sessionIdOverride ?? ctx.sessionId);
        return created.ok ? { ok: true, ...created.document } : created;
      },
    };
  }

  /**
   * One-shot, non-streaming assistant call, used by the Data workbench's query planner
   * and (with an image attached) the vision-fallback path for models that can't see
   * images themselves. `providerOverride`/`modelOverride` let the vision fallback use a
   * different provider/model than the active chat session without touching its settings.
   */
  private async _generateAssistantText(
    systemPrompt: string,
    userPrompt: string,
    opts?: { image?: { mediaType: string; data: string }; providerOverride?: ProviderName; modelOverride?: string; onCost?: (cost: string) => void },
  ): Promise<string> {
    const settings = this._readSettings();
    const provider = opts?.providerOverride ?? settings.provider;
    const pSettings = this._providerSettings(provider, settings);
    const model = opts?.modelOverride ?? pSettings.model;
    const maxTokens = Math.min(pSettings.maxTokens ?? 4096, 4096);
    if (this._usesChatGpt(provider, settings)) {
      const content: AgentMessage["content"] = opts?.image
        ? [{ type: "text", text: userPrompt }, { type: "image", source: { type: "base64", media_type: opts.image.mediaType, data: opts.image.data } }]
        : userPrompt;
      return this._chatGptService().text(model, systemPrompt, [{ role: "user", content }], undefined, (usage) => { this._recordAuxiliaryUsage(provider, model, usage); opts?.onCost?.(this._costInWords(provider, model, usage)); });
    }
    const apiKey = await this._modelCredential(provider);
    if (!apiKey) throw new Error(`No API key configured for ${provider}.`);
    return completeText({
      provider,
      model,
      maxTokens,
      systemPrompt,
      userPrompt,
      image: opts?.image,
      apiKey,
      baseUrl: pSettings.baseUrl,
      bedrock: provider === "bedrock" ? await this._secrets.getBedrockConfig() : undefined,
      bedrockApi: settings.bedrockApi === "mantle" ? "mantle" : "converse",
      reasoningEffort: pSettings.reasoningEffort,
      httpReferer: settings.openrouterConfig?.httpReferer,
      xTitle: settings.openrouterConfig?.xTitle,
      onUsage: (usage) => { this._recordAuxiliaryUsage(provider, model, usage); opts?.onCost?.(this._costInWords(provider, model, usage)); },
    });
  }

  /** What one call outside the conversation cost, for whoever asked for it. */
  private _costInWords(provider: ProviderName, model: string, usage: CompletionUsage): string {
    if (this._usesChatGpt(provider)) {
      const credits = estimateChatGptCredits(model, usage);
      return credits === undefined ? "counted against the ChatGPT allowance" : `about ${Number(credits.toFixed(2))} ChatGPT credits`;
    }
    const usd = this._priceUsage({ ...usage, provider, model }, "chat")?.costUsd;
    return usd === undefined ? `${usage.inputTokens + usage.outputTokens} tokens` : `about $${usd.toFixed(usd < 0.1 ? 4 : 2)}`;
  }

  /** The fresh look asks the chat's own model when it can see, and the one set for pictures otherwise. */
  private _freshLookProvider(): FreshLookProvider {
    return {
      enabled: () => vscode.workspace.getConfiguration("blacksite").get<boolean>("review.freshLook") === true,
      requests: () => this.userPromptsThisSession(),
      look: async (system, prompt, image) => {
        const settings = this._readSettings();
        const { provider, model } = settings.visionFallback ?? {};
        const own = this._resolveSupportsVision(settings.provider, this._providerSettings(settings.provider, settings).model);
        if (!own && !(provider && model)) throw new Error("This chat's model cannot see pictures, and no other is set for them.");
        let cost: string | undefined;
        const text = await this._generateAssistantText(system, prompt, { image, ...(own ? {} : { providerOverride: provider, modelOverride: model }), onCost: (said) => { cost = said; } });
        return { text, ...(cost ? { cost } : {}) };
      },
    };
  }

  /**
   * Bill a model call made outside a turn's own stream: the conductor, the auto-mode reviewer,
   * research review, query planning, image description and history compaction. They cost the same
   * as any turn, but used to reach neither session spend, the plan budget nor a run's spend
   * ceiling, so a long unattended run under-reported what it had spent.
   *
   * Only the spend is recorded. Posting their tokens as stream usage would move the context meter,
   * which describes the conversation's own prompt, not these side calls.
   */
  private _recordAuxiliaryUsage(provider: ProviderName, model: string, usage: CompletionUsage): void {
    if (this._usesChatGpt(provider)) { // billed by subscription, not per token
      this._recordChatGptUsage(estimateChatGptCredits(model, usage));
      return;
    }
    this._recordSessionSpend(this._liveTurnId ?? "", this._priceUsage({ ...usage, provider, model }, "chat"));
  }

  private _restoreSessionFromState(
    session: AgentSession,
    messages: SessionRestoreState["messages"],
    state?: PersistedSessionState,
    sessionId?: string,
  ): void {
    const storedFullHistory = state?.fullHistory ?? (sessionId ? this._sessionStore.loadFullHistory(sessionId) : undefined);
    const live = sessionId && this._liveTranscript?.sessionId === sessionId ? this._liveTranscript : null;
    session.restoreState({
      sessionId,
      messages: live ? restorePersistedMedia(messages as AgentMessage[], live.messages as AgentMessage[]) : messages,
      ...(state ?? {}),
      fullHistory: live && storedFullHistory
        ? restorePersistedMedia(storedFullHistory as AgentMessage[], live.fullHistory as AgentMessage[])
        : storedFullHistory,
    });
    if (sessionId) {
      this._sessionSpend.set(sessionId, {
        usd: Math.max(0, state?.spentUsd ?? 0),
        partial: state?.spendPartial === true,
        warned: state?.budgetWarningIssued === true,
        exceeded: state?.budgetExceeded === true,
      });
      const tokens = readSessionTokenTotals(state?.tokenTotals);
      if (tokens) this._sessionTokens.set(sessionId, tokens);
      const chatgpt = readChatGptChatUsage(state?.chatgptUsage);
      if (chatgpt) this._sessionChatGpt.set(sessionId, chatgpt);
    }
  }

  private _buildRuntimeFromStoredSession(
    sessionId: string,
    messages: SessionRestoreState["messages"],
    state?: PersistedSessionState,
  ): SessionRuntimeState {
    const keepRecent = this._readSettings().compression?.keepRecent ?? 20;
    const fullHistory = state?.fullHistory ?? this._sessionStore.loadFullHistory(sessionId) ?? messages;
    const lastInputTokens = state?.lastInputTokens ?? 0;
    const contextLength = state?.contextLength;
    const usagePct = contextLength && lastInputTokens > 0
      ? Math.min(lastInputTokens / contextLength * 100, 100)
      : null;
    return {
      sessionId,
      requestMode: state?.requestMode ?? "auto",
      activeRequestMode: state?.activeRequestMode
        ?? (state?.requestMode && state.requestMode !== "auto" ? state.requestMode : "general"),
      contextLength,
      lastInputTokens,
      usagePct,
      compressionEnabled: !!this._readSettings().compression?.enabled,
      isCompacting: false,
      compressionCount: state?.compressionCount ?? 0,
      hasCompressedHistory: !!state?.compressedSummary,
      lastCompressedAt: state?.lastCompressedAt,
      lastCompressedMessageCount: state?.lastCompressedMessageCount,
      lastCompressionError: state?.lastCompressionError,
      lastCompressionTrigger: state?.lastCompressionTrigger,
      keepRecent,
      activeMessageCount: messages.length,
      fullMessageCount: fullHistory.length,
      compressedMessageCount: Math.max(fullHistory.length - messages.length, 0),
      compressibleMessageCount: messages.length > keepRecent + 4 ? messages.length - keepRecent : 0,
      lastStopReason: state?.lastStopReason,
      autoContinueCount: state?.autoContinueCount ?? 0,
      pendingGate: state?.pendingGate,
      verification: state?.verification ?? { status: "idle", files: [] },
      spentUsd: state?.spentUsd,
      spendPartial: state?.spendPartial,
      tokenTotals: readSessionTokenTotals(state?.tokenTotals),
      chatgptUsage: readChatGptChatUsage(state?.chatgptUsage),
      costBudget: this._runtimeCostBudget(state),
    };
  }

  private _postSessionRuntimeState(runtime?: SessionRuntimeState): void {
    const next = runtime ?? this._session?.runtimeState;
    if (!next) return;
    const spend = this._sessionSpend.get(next.sessionId);
    this._post({
      type: "session_runtime",
      runtime: {
        ...next,
        spentUsd: spend?.usd ?? next.spentUsd,
        spendPartial: spend?.partial ?? next.spendPartial,
        tokenTotals: this._sessionTokens.get(next.sessionId) ?? next.tokenTotals,
        chatgptUsage: this._sessionChatGpt.get(next.sessionId) ?? next.chatgptUsage,
        costBudget: this._runtimeCostBudget(undefined, spend),
      },
    });
  }

  /** {@link _persistSession} for the event path: a failure is reported, never thrown into the run. */
  private _persistSessionSafely(session: AgentSession, turnId: string): boolean {
    try {
      this._persistSession(session);
      return true;
    } catch (err) {
      this._post({ type: "stream_diagnostic", id: turnId, level: "warn", message: `Could not save the conversation: ${err instanceof Error ? err.message : String(err)}` });
      return false;
    }
  }

  private _persistSession(session: AgentSession): void {
    const settings = this._readSettings();
    const pSettings = this._providerSettings(settings.provider, settings);
    const stored = this._sessionStore.loadActive();
    const spend = this._sessionSpend.get(session.sessionId);
    const state = session.exportState(false);
    if (spend) {
      state.spentUsd = spend.usd;
      state.spendPartial = spend.partial || undefined;
      state.budgetWarningIssued = spend.warned || undefined;
      state.budgetExceeded = spend.exceeded || undefined;
    }
    const tokens = this._sessionTokens.get(session.sessionId);
    if (tokens) state.tokenTotals = { ...tokens };
    const chatgpt = this._sessionChatGpt.get(session.sessionId);
    if (chatgpt) state.chatgptUsage = { ...chatgpt };
    const record: StoredSession = {
      sessionId: session.sessionId,
      createdAt: stored?.sessionId === session.sessionId ? stored.createdAt : Date.now(),
      updatedAt: Date.now(),
      model: pSettings.model,
      workspaceRoot: this._workspaceRoot,
      // Same stripping the checkpoint path applies: multi-MB base64 image blocks would bloat
      // every save. A rebuild in this window restores them from _liveTranscript; after a reload
      // they are gone.
      messages: stripMediaForPersistence(session.history),
      state,
    };
    if (this._sessions.isAbandoned(session)) {
      // The user started another chat while this run was going. Its last words belong in history;
      // saving it as the active conversation would bring the old chat back under the new one.
      if (stored?.sessionId !== session.sessionId) {
        this._sessionStore.archive(record);
        this._sessionStore.saveFullHistory(session.sessionId, stripMediaForPersistence(session.fullHistory));
      }
      return;
    }
    this._sessionStore.saveActive(record);
    this._sessionStore.saveFullHistory(session.sessionId, stripMediaForPersistence(session.fullHistory));
    this._liveTranscript = { sessionId: session.sessionId, messages: session.history, fullHistory: session.fullHistory };
  }

  private _runtimeCostBudget(
    state?: PersistedSessionState,
    live?: { warned: boolean; exceeded: boolean },
  ): SessionRuntimeState["costBudget"] {
    const configured = normalizeCostGuardrails(this._readSettings().costGuardrails);
    return {
      maxUsd: configured.sessionMaxUsd,
      warningPct: configured.warningPct,
      hardStop: configured.hardStop,
      warned: live?.warned ?? state?.budgetWarningIssued,
      exceeded: live?.exceeded ?? state?.budgetExceeded,
    };
  }

  /** Add one call's tokens to the conversation's running total: its own turns and its lanes'. */
  private _recordSessionTokens(usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }): void {
    const session = this._session;
    if (!session) return;
    const count = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);
    const totals = this._sessionTokens.get(session.sessionId) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    this._sessionTokens.set(session.sessionId, {
      input: totals.input + count(usage.inputTokens),
      output: totals.output + count(usage.outputTokens),
      cacheRead: totals.cacheRead + count(usage.cacheReadTokens),
      cacheWrite: totals.cacheWrite + count(usage.cacheWriteTokens),
    });
  }

  /** Add one ChatGPT-plan call to the conversation's running estimate. Plans and runs still learn
   *  that something without a dollar price was spent, because their ceilings are in dollars. */
  private _recordChatGptUsage(credits: number | undefined): void {
    const session = this._session;
    if (!session) return;
    const used = this._sessionChatGpt.get(session.sessionId) ?? { credits: 0, partial: false };
    this._sessionChatGpt.set(session.sessionId, { credits: used.credits + (credits ?? 0), partial: used.partial || credits === undefined });
    this._planning.recordSpendForSession(session.sessionId, undefined, true);
    this.runs.service?.noteSpend(undefined, true);
    this._postSessionRuntimeState();
  }

  private _recordSessionSpend(
    turnId: string,
    cost: ReturnType<typeof estimateUsageCostUsd>,
  ): void {
    const session = this._session;
    if (!session) return;
    const spend = this._sessionSpend.get(session.sessionId) ?? { usd: 0, partial: false, warned: false, exceeded: false };
    if (!cost) {
      spend.partial = true;
      this._sessionSpend.set(session.sessionId, spend);
      this._planning.recordSpendForSession(session.sessionId, undefined, true);
      this.runs.service?.noteSpend(undefined, true);
      this._postSessionRuntimeState();
      return;
    }
    if (!Number.isFinite(cost.costUsd)) {
      spend.partial = true;
      this._sessionSpend.set(session.sessionId, spend);
      this._planning.recordSpendForSession(session.sessionId, undefined, true);
      this.runs.service?.noteSpend(undefined, true);
      this._postSessionRuntimeState();
      return;
    }
    spend.usd += Math.max(0, cost.costUsd);
    this.runs.service?.noteSpend(cost.costUsd, cost.partial);
    spend.partial ||= cost.partial;

    const guard = normalizeCostGuardrails(this._readSettings().costGuardrails);
    const max = guard.sessionMaxUsd;
    const warningPct = guard.warningPct;
    if (max && !spend.warned && spend.usd >= max * warningPct / 100) {
      spend.warned = true;
      this._post({
        type: "stream_diagnostic",
        id: turnId,
        level: "warn",
        message: `Session spend reached $${spend.usd.toFixed(2)} (${Math.min(Math.round(spend.usd / max * 100), 999)}% of the $${max.toFixed(2)} ceiling).`,
      });
    }
    const nowExceeded = !!max && spend.usd >= max;
    if (max && nowExceeded && !spend.exceeded) {
      this._post({
        type: "stream_diagnostic",
        id: turnId,
        level: "warn",
        message: guard.hardStop === false
          ? `Session spend passed the $${max.toFixed(2)} advisory ceiling; hard stop is disabled.`
          : `Session spend reached the $${max.toFixed(2)} ceiling. Stopping before another tool/model round.`,
      });
    }
    // Recomputed on every event, not latched: a user who raises the ceiling and then crosses the
    // new one must be stopped again, and a turn that is already over the line is stopped every time.
    spend.exceeded = nowExceeded;
    if (nowExceeded && guard.hardStop) this._runner.cancel();
    const planBudget = this._planning.recordSpendForSession(
      session.sessionId,
      cost.costUsd,
      cost.partial,
      warningPct,
    );
    if (planBudget.warningReached && planBudget.maxUsd) {
      this._post({
        type: "stream_diagnostic",
        id: turnId,
        level: "warn",
        message: `Plan ${planBudget.planId} spend reached $${planBudget.spentUsd?.toFixed(2)} of its $${planBudget.maxUsd.toFixed(2)} ceiling.`,
      });
    }
    if (planBudget.exceededNow && planBudget.maxUsd) {
      this._post({
        type: "stream_diagnostic",
        id: turnId,
        level: "warn",
        message: `Plan ${planBudget.planId} reached its $${planBudget.maxUsd.toFixed(2)} ceiling and was put on hold. Stopping the run.`,
      });
      this._runner.cancel();
    }
    this._sessionSpend.set(session.sessionId, spend);
    this._postSessionRuntimeState();
  }

  // ── SQLite conversation log ─────────────────────────────────────────────────
  // Additive to the workspaceState-based history above, never a replacement for it —
  // the live transcript is still restored from SessionStore. This activates the
  // core_agent_sessions table in the embedded
  // database and adds core_messages/core_message_attachments (schema v2) so
  // conversation logs reference which files were attached and where they live on disk.

  private _nextTurnIndex(sessionId: string): number {
    if (!this._database) return 0;
    try {
      const row = this._database.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM core_messages WHERE session_id = ?",
        [sessionId],
      );
      return typeof row?.n === "number" ? row.n : 0;
    } catch {
      return 0;
    }
  }

  private _persistConversationLog(
    session: AgentSession,
    role: "user" | "assistant",
    content: string,
    opts?: { title?: string; attachmentDocumentIds?: string[]; provider?: ProviderName; model?: string; stopReason?: string },
  ): void {
    const db = this._database;
    if (!db) return;
    try {
      const sessionId = session.sessionId;
      const messageId = crypto.randomUUID();
      const turnIndex = this._nextTurnIndex(sessionId);
      const attachmentIds = opts?.attachmentDocumentIds ?? [];
      const provider = opts?.provider ?? null;
      const model = opts?.model ?? null;
      void db.enqueueWrite((driver) => {
        driver.transaction(() => {
          driver.run(
            `INSERT INTO core_agent_sessions (id, title, provider, model, status, message_count, started_at)
             VALUES (?, ?, ?, ?, 'active', 0, datetime('now'))
             ON CONFLICT(id) DO UPDATE SET title = COALESCE(title, excluded.title)`,
            [sessionId, opts?.title?.replace(/\s+/g, " ").trim().slice(0, 80) || null, provider, model],
          );
          driver.run(
            `UPDATE core_agent_sessions
             SET provider = COALESCE(?, provider), model = COALESCE(?, model),
                 message_count = message_count + 1, ended_at = datetime('now')
             WHERE id = ?`,
            [provider, model, sessionId],
          );
          driver.run(
            `INSERT INTO core_messages (id, session_id, turn_index, role, content, provider, model, stop_reason)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [messageId, sessionId, turnIndex, role, content, provider, model, opts?.stopReason ?? null],
          );
          for (const documentId of attachmentIds) {
            driver.run(
              `INSERT INTO core_message_attachments (id, message_id, document_id) VALUES (?, ?, ?)`,
              [crypto.randomUUID(), messageId, documentId],
            );
          }
        });
      }).catch(() => { /* non-fatal — conversation log is additive, never blocks live chat */ });
    } catch {
      /* non-fatal — conversation log is additive, never blocks live chat */
    }
  }

  /** The provider that writes summaries: the one chosen for it, unless that one cannot. */
  private _compressionProviderName(settings: ExtendedSettings): ProviderName {
    const chosen = settings.compression?.provider;
    return chosen && !this._usesAntigravity(chosen, settings) ? chosen : settings.provider;
  }

  private _buildCompressionProvider(
    apiKey: string,
    settings: ExtendedSettings,
    pSettings: ProviderSettings,
    options?: { forceEnabled?: boolean },
  ): CompressionProvider | undefined {
    if (!options?.forceEnabled && !settings.compression?.enabled) return undefined;
    const provider = this._compressionProviderName(settings);
    if (this._usesAntigravity(provider, settings)) return undefined;
    const chosen = settings.compression;
    const model = ((chosen?.provider ?? settings.provider) === provider && chosen?.model?.trim()) || (provider === settings.provider
      ? pSettings.model : this._providerSettings(provider, settings).model);
    const helper = this._summariser(provider, model, apiKey, settings);
    // The chat's own model can stand in for a helper it does not share an account with, and for a
    // summary model of its own provider that turns out not to be available.
    if ((provider === settings.provider && model === pSettings.model) || this._usesAntigravity(settings.provider, settings)) return helper;
    return withOwnModelFallback(
      { provider, model, compression: helper },
      this._summariser(settings.provider, pSettings.model, "", settings),
      (reason) => this._announceCompactionFallback(reason, model, pSettings.model),
    );
  }

  /** Said once per session: every later pass goes straight to the chat's own model. */
  private _announceCompactionFallback(reason: string, helperModel: string, chatModel: string): void {
    const message = `Compaction switched to this chat's own model (${chatModel}) because ${helperModel} could not write the summary: ${reason}. To change which model does this, open Settings > Context & memory.`;
    this._session?.noteCompaction({ level: "warn", message });
    void vscode.window.showWarningMessage(`Blacksite: ${message}`);
  }

  private _summariser(provider: ProviderName, model: string, apiKey: string, settings: ExtendedSettings): CompressionProvider {
    const secrets  = this._secrets;
    return {
      handlesRetries: true,
      compress: async (messages) => {
        if (this._usesChatGpt(provider, settings)) {
          return compressHistory({ apiKey: "", model, provider,
            generateText: (system, transcript, signal) => this._chatGptService().text(model, system, [{ role: "user", content: transcript }], signal, (usage) => this._recordAuxiliaryUsage(provider, model, usage)),
          }, messages);
        }
        // Resolve the live key on every pass: a key replaced during a long session
        // must not leave background compression using the captured, expired key.
        let cmpKey = provider === "bedrock" ? "" : await secrets.getApiKey(provider);
        // Bedrock authenticates via AWS credentials (below), not an API key string, so it's
        // exempt here — compressHistory's callBedrock already throws its own clear error
        // ("Bedrock compression requires AWS credentials.") if that config is missing.
        if (provider !== settings.provider && provider !== "bedrock") {
          if (!cmpKey) {
            // Previously fell back to `apiKey` (the main provider's key) here, silently sending
            // a mismatched-format key (e.g. an OpenRouter key to api.openai.com) and surfacing as
            // a confusing "Incorrect API key" 401 instead of the real, actionable problem.
            throw new Error(
              `No API key configured for compression provider "${provider}" (main provider is "${settings.provider}"). ` +
              `Add an API key for ${provider} in settings, or set the compression provider back to match the main provider.`,
            );
          }
        }
        cmpKey ??= apiKey;
        if (!cmpKey && provider !== "bedrock") throw new Error(`No API key configured for ${provider}.`);
        const bedrock = provider === "bedrock" ? await secrets.getBedrockConfig() : undefined;
        const bedrockApi = provider === "bedrock" ? settings.bedrockApi : undefined;
        // The compression provider may differ from the main provider — resolve the endpoint
        // override from ITS settings record, not the session's.
        const baseUrl = this._providerSettings(provider, settings).baseUrl?.trim() || undefined;
        return compressHistory({
          apiKey: cmpKey, model, provider, bedrock, bedrockApi, baseUrl,
          onUsage: (usage) => this._recordAuxiliaryUsage(provider, model, usage),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }, messages as any);
      },
    };
  }

  private _buildTranscriptProvider(): TranscriptProvider {
    // Return the live session's full (uncompressed) history so the agent always
    // sees every message, even those removed from the active context by compression.
    return {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getFullHistory: (): any[] => this._session?.fullHistory ?? [],
    };
  }

  /**
   * The MCP servers named in the workspace-state block each turn.
   *
   * Tool names come from the cached inventory, filtered to what the user admitted, so the
   * agent can reach for a specific capability without spending a turn on discovery. A server
   * whose every tool is withheld is omitted entirely: listing it would advertise a capability
   * surface that no longer exists, and prompt the agent to go looking for it.
   */
  /**
   * Configured integration families as of the last session build. Cached rather than
   * re-resolved because each family costs a SecretStorage read and the workspace block is
   * rebuilt before every model turn, not once per user request. Service credentials are a
   * settings-level fact, and a settings change rebuilds the session anyway.
   */
  private _lastConfiguredServices: ReadonlySet<string> = new Set();
  private _onSkillsChanged?: () => void;
  private _changeLog?: ChangeLog;
  private _toolchainCache?: ToolchainInventoryCache;
  /** What is installed on this machine, for the agent's per-turn context (see toolchains/inventory.ts). */
  private get _toolchains(): ToolchainInventoryCache {
    this._toolchainCache ??= new ToolchainInventoryCache(this._context.globalState);
    return this._toolchainCache;
  }

  private _setupController?: ToolchainSetupController;
  /** Set when the setup panel was asked for before the webview was ready to show it. */
  private _pendingSetupFocus?: { toolchain?: string; project?: string };
  /** The guided toolchain setup behind Settings › Project setup (see toolchains/setup-controller.ts). */
  private get _setup(): ToolchainSetupController {
    this._setupController ??= new ToolchainSetupController({
      storageDir: this._context.globalStorageUri.fsPath,
      inventory: this._toolchains,
      post: (state) => this._post({ type: "project_setup_state", state }),
      inPlayFiles: () => [
        ...new Set(vscode.workspace.textDocuments.filter((doc) => doc.uri.scheme === "file" && !doc.isUntitled).map((doc) => doc.uri.fsPath)),
      ],
      onInstalled: () => { this._session?.forgetMissingCommands(); },
    });
    return this._setupController;
  }

  /** Open Settings › Project setup, optionally focused on one toolchain or project. */
  async openProjectSetup(focus?: { toolchain?: string; project?: string }): Promise<void> {
    await vscode.commands.executeCommand("blacksite.chat.focus");
    if (this._view) this._post({ type: "open_project_setup", focus });
    else this._pendingSetupFocus = focus ?? {};
    void this._setup.scan(focus);
  }

  /** Lets the Skills panel refresh after the agent writes a skill with skill_write. */
  setSkillsChangedListener(listener: () => void): void { this._onSkillsChanged = listener; }

  /** Where each finished turn records the files it changed, for the Codebase Map's Activity tab. */
  setChangeLog(log: ChangeLog): void { this._changeLog = log; }

  private _enabledMcpServers(): McpServerInfo[] {
    // A turn is a good moment to notice a server nobody has discovered yet (added in settings,
    // by a plugin, or by import). Background, once per server per window.
    this._mcp.ensureDiscovered();
    const catalog = this._mcpCatalog();
    return this._mcp.enabledEntries()
      .map((entry) => {
        const cache = this._mcp.cacheEntry(entry.id);
        const typed = catalog.filter((tool) => tool.serverId === entry.id);
        return {
          id: entry.id,
          name: entry.name,
          transport: entry.transport,
          target: (entry.transport === "http" ? entry.url : entry.command) ?? "",
          tools: this._mcp.enabledToolNames(entry.id),
          typedPrefix: typed[0] ? /^(mcp__.+?__)/.exec(typed[0].name)?.[1] : undefined,
          typedCount: typed.length,
          resources: !!cache?.capabilities?.includes("resources"),
          instructions: cache?.instructions,
          discovered: !!cache,
        };
      })
      .filter((server) => server.target && (!server.discovered || server.tools.length > 0 || server.resources));
  }

  private _mcpCatalogCache?: McpTypedTool[];

  /** Typed definitions for every admitted tool of every enabled server. Rebuilt only when the
   *  registry changes, since the session asks for its tool list many times per turn. */
  private _mcpCatalog(): McpTypedTool[] {
    this._mcpCatalogCache ??= buildMcpToolCatalog(this._mcp.agentTools());
    return this._mcpCatalogCache;
  }

  /** The server and tool an MCP "Always allow" answer names, or undefined for a shell binary. */
  private _mcpAlwaysAllowTarget(command: string): { serverId: string; toolName: string } | undefined {
    const proxy = /^mcp:([^/]+)\/(.+)$/.exec(command);
    if (proxy) return this._mcp.getEntry(proxy[1]!) ? { serverId: proxy[1]!, toolName: proxy[2]! } : undefined;
    const typed = this._mcpCatalog().find((tool) => tool.name === command);
    return typed ? { serverId: typed.serverId, toolName: typed.toolName } : undefined;
  }

  /**
   * Resolve a model-named server id into a credential-bearing destination.
   *
   * Everything the model is not entitled to reach fails inside the registry — a disabled
   * entry, a cleartext remote URL, a repository-contributed server. An unauthorized server
   * returns a message telling the agent a person has to sign in, and prompts that person once
   * per session rather than on every retry.
   */
  private async _resolveMcpServer(serverId: string): Promise<McpServerResolution> {
    const resolution = await this._mcp.resolveForAgent(serverId);
    if (resolution.ok) {
      resolution.server.onAuthRequired = () => {
        const name = resolution.server.label ?? serverId;
        this._promptMcpSignIn(serverId, `The MCP server '${name}' refused its credentials. Sign in again, or replace its token, in Blacksite: Manage MCP Servers.`);
      };
      return {
        ok: true,
        server: resolution.server,
        toolSchema: (toolName) => this._mcp.cachedTools(serverId).find((tool) => tool.name === toolName)?.inputSchema,
        autoApproval: (toolName) => this._mcp.autoApproval(serverId, toolName),
        destructive: (toolName) => toolIsDestructive(this._mcp.cachedTools(serverId).find((tool) => tool.name === toolName)),
      };
    }
    if (resolution.reason === "auth_required") this._promptMcpSignIn(serverId, resolution.message);
    return { ok: false, message: resolution.message };
  }

  /** One prompt per server per session: the agent may retry a tool call several times, and a
   *  notification storm would make the fix harder to find, not easier. */
  private _promptMcpSignIn(serverId: string, message: string): void {
    if (this._mcpSignInPrompted.has(serverId)) return;
    this._mcpSignInPrompted.add(serverId);
    void vscode.window.showWarningMessage(message, "Manage MCP Servers").then((choice) => {
      if (choice) void vscode.commands.executeCommand("blacksite.manageMcp");
    });
  }

  private _createSubagentProvider(
    apiKey: string,
    settings: ExtendedSettings,
    pSettings: ProviderSettings,
  ): SubagentProvider {
    return {
      spawn: (request) => this._runDelegatedLane(apiKey, settings, pSettings, request),
      followUp: (request) => this._resumeDelegatedLane(settings, request),
    };
  }

  /**
   * A delegation surface for callers that have no chat turn — currently ticket loops.
   *
   * Unlike the provider handed to an AgentSession, this one resolves the key and settings at
   * *spawn* time rather than capturing them when the session was built. A loop can run for
   * hours across model and provider changes, and a lane dispatched in hour three should use
   * what is configured then, not what was configured when the window opened.
   *
   * Lanes spawned here render in the transcript like any other, which is deliberate: a loop
   * working unattended should be as visible as one the user started by hand.
   */
  createHeadlessSubagentProvider(policy?: HeadlessApprovalPolicy): SubagentProvider {
    return {
      spawn: (request) => this._spawnHeadlessLane(request, policy),
      // No policy argument: a resumed lane reuses its retained AgentSession, which was built
      // with this policy already baked in at spawn. Passing it again would be redundant, and
      // the absence is what keeps an interactively-spawned lane interactive on resume.
      followUp: (request) => this._resumeDelegatedLane(this._readSettings(), request),
    };
  }

  private async *_spawnHeadlessLane(
    request: SubagentSpawnRequest,
    policy?: HeadlessApprovalPolicy,
  ): AsyncGenerator<SubagentProviderMessage> {
    const settings = this._readSettings();
    // Antigravity cannot carry a lane, but a lane can still run on the provider chosen for lanes.
    const apiKey = this._usesAntigravity(settings.provider, settings) ? ANTIGRAVITY_ACCOUNT : await this._modelCredential(settings.provider, false);
    if (!apiKey) {
      // Surfaced in the shape the caller already handles rather than thrown: a loop that loses
      // its credentials should record a failed iteration, not crash its supervisor.
      yield {
        type: "subagent_tool_result",
        result: laneUnavailableFailure(
          "",
          `No API key is configured for ${settings.provider}, so the lane could not start.`,
        ),
      };
      return;
    }
    yield* this._runDelegatedLane(
      apiKey,
      settings,
      this._providerSettings(settings.provider, settings),
      request,
      policy,
    );
  }

  /**
   * Resume a finished lane with a new message.
   *
   * The child AgentSession is reused rather than rebuilt, which is the entire point: it
   * still holds the files it read, the commands it ran and the reasoning behind its answer,
   * so a follow-up costs one message instead of re-establishing all of that in a blank lane.
   *
   * The retained session's original AbortSignal is already spent (the spawn either completed
   * or timed out against it), so a fresh controller is attached for this continuation — see
   * AgentSession.attachSignal. Events are emitted under the ORIGINAL laneId so the transcript
   * appends to the existing lane instead of opening a second one for the same subagent.
   */
  private async *_resumeDelegatedLane(
    settings: ExtendedSettings,
    request: SubagentFollowUpRequest,
  ): AsyncGenerator<SubagentProviderMessage> {
    const { subRequestId, message } = request.input;
    const retained = subRequestId ? this._retainedLanes.get(subRequestId) : undefined;
    if (!retained) {
      yield {
        type: "subagent_tool_result",
        result: laneUnavailableFailure(
          subRequestId,
          this._retainedLanes.size
            ? `No resumable lane with subRequestId "${subRequestId}". Resumable ids: ${[...this._retainedLanes.keys()].join(", ")}.`
            : `No resumable lane with subRequestId "${subRequestId}". No lanes are currently resumable.`,
        ),
      };
      return;
    }
    if (!message.trim()) {
      yield { type: "subagent_tool_result", result: laneUnavailableFailure(subRequestId, "A follow-up needs a message.") };
      return;
    }

    // Re-fetched from the *current* settings so a follow-up honours a concurrency or budget
    // change the user made since the original spawn.
    const tierBudget = resolveSubagentBudget(
      { task: message, complexity: request.input.complexity },
      settings.maxIterations,
    );
    const { laneId, label, session } = retained;
    const activeContract = retained.contract;
    // A follow-up continues under the lane's contract. Asking for more than it allows is refused,
    // not quietly trimmed, so the model learns the bound rather than working around it.
    if (activeContract && tierBudget.maxToolRounds > activeContract.contract.budget.maxToolRounds && request.input.complexity && request.input.complexity !== "auto") {
      yield {
        type: "subagent_tool_result",
        result: laneUnavailableFailure(
          subRequestId,
          `The follow-up was not run: "${request.input.complexity}" asks for more tool rounds (${tierBudget.maxToolRounds}) than this lane's work contract allows (${activeContract.contract.budget.maxToolRounds}). Ask with a smaller complexity.`,
        ),
      };
      return;
    }
    const budget = activeContract ? boundBudgetFor(tierBudget, activeContract) : tierBudget;
    const startedAt = Date.now();

    const controller = new AbortController();
    const forwardAbort = (): void => {
      if (!controller.signal.aborted) controller.abort(request.signal?.reason ?? "Parent run cancelled.");
    };
    if (request.signal) {
      if (request.signal.aborted) forwardAbort();
      else request.signal.addEventListener("abort", forwardAbort, { once: true });
    }
    const watchdog = createLaneWatchdog(budget, (reason) => {
      if (reason === LANE_STALL_REASON) this._signalLaneStalled(laneId, label, activeContract);
      if (!controller.signal.aborted) controller.abort(reason);
    });
    const meter = activeContract
      ? new LaneMeter(
        activeContract.contract.budget.maxUsd,
        (usage) => this.estimateSubagentUsageCostUsd(usage as unknown as Extract<BaseAgentEvent, { type: "usage_update" }>),
        (reason) => { if (!controller.signal.aborted) controller.abort(reason); },
      )
      : undefined;

    session.attachSignal(controller.signal);
    this._liveSubagentSessions.add(session);
    try {
      yield {
        type: "subagent_lane_start",
        parentToolCallId: request.parentToolCallId,
        laneId,
        subRequestId,
        label,
        task: message,
        isFollowUp: true,
        budget: budget,
      };

      const outcome = newLaneOutcome();
      const followUpEvents = session.send(followUpLanePrompt(message), laneRequestMode(request.requestMode));
      yield* streamLaneRun(
        meter ? meter.watch(followUpEvents) : followUpEvents,
        request.parentToolCallId,
        laneId,
        outcome,
        watchdog,
      );

      const answer = extractLatestAssistantText(session.history as unknown as Array<{ role: string; content: unknown }>);
      const timedOut = controller.signal.aborted && isLaneTimeoutReason(controller.signal.reason);
      const cancelled = controller.signal.aborted && !timedOut;
      let errorMessage = outcome.errorMessage;
      if (timedOut) errorMessage = `Follow-up ${laneTimeoutDetail(controller.signal.reason, budget)}`;
      else if (cancelled && !errorMessage) errorMessage = "Cancelled.";
      else if (!errorMessage && !answer) errorMessage = "Follow-up returned no answer.";

      const ok = !errorMessage && !!answer;
      const elapsedMs = Math.max(Date.now() - startedAt, 0);
      // Counted for this continuation only — session.iteration is cumulative across the
      // original spawn and every follow-up, so it would over-report the work done here.
      const toolRounds = outcome.toolCallCount;

      yield {
        type: "subagent_lane_complete",
        parentToolCallId: request.parentToolCallId,
        laneId,
        subRequestId,
        label,
        ok,
        answer,
        ...(errorMessage ? { error: errorMessage } : {}),
        elapsedMs,
        stopReason: outcome.stopReason,
        toolRounds,
        budget,
      };

      const failureKind = classifyLaneFailure(timedOut, cancelled, answer);
      const resumedClaims = this._laneClaims.get(laneId);
      const receipt = this._laneReceipt(activeContract, meter, {
        session, controller, ok, answer, errorMessage, timedOut, cancelled,
        filesTouched: outcome.filesTouched, toolRounds, elapsedMs, laneId, subRequestId,
        ...(resumedClaims ? { claims: resumedClaims } : {}),
      });
      yield {
        type: "subagent_tool_result",
        result: ok
          ? {
            ok: true,
            subRequestId,
            answer,
            toolRounds,
            usage: null,
            scratchFiles: [],
            budget,
            nextStep: "Review the follow-up and continue synthesis. This lane stays resumable.",
            ...(receipt ? { receipt } : {}),
          }
          : {
            ok: false,
            subRequestId,
            error: errorMessage || "Follow-up failed.",
            failureKind,
            budget,
            toolRounds,
            elapsedMs,
            stopReason: outcome.stopReason,
            partialAnswer: answer.slice(0, SUBAGENT_PARTIAL_ANSWER_LIMIT),
            executionTrace: outcome.executionTrace,
            executionTraceTruncated: outcome.executionTraceTruncated,
            filesTouched: [...outcome.filesTouched],
            nextStep: laneFailureNextStep(failureKind, budget, !!answer),
            ...(receipt ? { receipt } : {}),
          },
      };
    } finally {
      this._liveSubagentSessions.delete(session);
      this._laneClaims.get(laneId)?.release();
      watchdog.stop();
      request.signal?.removeEventListener("abort", forwardAbort);
    }
  }

  private _laneContracts(): LaneContracts {
    this._laneContractService ??= new LaneContracts({
      store: new ReceiptStore(this._workspaceRoot),
      workspaceRoot: this._workspaceRoot,
      mode: () => readOrchestrationFlags((key) => vscode.workspace.getConfiguration().get(key)).workContracts,
      planning: () => {
        try { return this._planning.read(); } catch { return undefined; }
      },
      onIssued: (contract, live) => this._signalService?.observeContractIssued(contract, live),
    });
    return this._laneContractService;
  }

  /** A lane's watchdog ended it for making no progress: the host saw that, so it is a signal. */
  private _signalLaneStalled(laneId: string, label: string, active: ActiveWorkContract | undefined): void {
    const ticketId = active?.contract.origin.ticketId;
    this._signals.emit({
      kind: "progress_stalled",
      taskId: ticketId ? `ticket:${ticketId}` : `lane:${laneId}`,
      causeId: `watchdog:${laneId}`,
      provenance: { source: "host", observer: "watchdog" },
      scope: {
        laneId,
        ...(active ? { contractId: active.contract.id } : {}),
        ...(active?.contract.origin.loopId ? { loopId: active.contract.origin.loopId } : {}),
      },
      detail: `${label} stopped making progress and was ended by its watchdog.`,
    });
  }

  /** The concurrency-claims setting as it reads now. */
  claimsMode(): ClaimsMode {
    return readOrchestrationFlags((key) => vscode.workspace.getConfiguration().get(key)).claims;
  }

  /** The window's claim registry: what lanes hold right now, for loop scheduling (#15). */
  claimRegistry(): ClaimRegistry {
    return this._claimRegistry;
  }

  private _workspaceRelative(file: string): string | null {
    if (!path.isAbsolute(file)) return file.split(path.sep).join("/");
    const relative = path.relative(this._workspaceRoot, file).split(path.sep).join("/");
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : null;
  }

  /** The main chat session's claims: never refused, warned when it writes where a lane works (D8). */
  private _mainClaims(): MainSessionClaims {
    this._mainSessionClaims ??= new MainSessionClaims(this._claimRegistry, () => this.claimsMode(), (file) => this._workspaceRelative(file));
    return this._mainSessionClaims;
  }

  /** Claims for a lane about to start, when claims are on. */
  private _claimsForLane(laneId: string, label: string, active: ActiveWorkContract | undefined): LaneClaims | undefined {
    if (this.claimsMode() === "off") return undefined;
    this._workingTreeReader ??= gitWorkingTree(this._workspaceRoot);
    const origin = active?.contract.origin;
    const claims = new LaneClaims({
      registry: this._claimRegistry,
      holder: {
        id: laneId,
        laneId,
        label,
        ...(active ? { contractId: active.contract.id } : {}),
        ...(origin?.loopId ? { loopId: origin.loopId } : {}),
        ...(origin?.ticketId ? { ticketId: origin.ticketId } : {}),
      },
      mode: () => this.claimsMode(),
      sink: this._signals,
      toRelative: (file) => this._workspaceRelative(file),
      workingTree: this._workingTreeReader,
    });
    this._laneClaims.set(laneId, claims);
    return claims;
  }

  /** The work-contracts setting as it reads now, for the loop dispatcher. */
  workContractsMode(): WorkContractsMode {
    return this._laneContracts().mode;
  }

  /** A loop lane under a contract was lost to a host restart: write its receipt. */
  recordAbandonedLaneContract(contractId: string, subject: { loopId: string; ticketId: string; iterationSeq: number }): void {
    this._laneContracts().recordAbandoned(contractId, subject);
  }

  /** The receipt for a lane that ran under a contract, from what the host observed of it. */
  private _laneReceipt(
    active: ActiveWorkContract | undefined,
    meter: LaneMeter | undefined,
    context: {
      session: AgentSession;
      controller: AbortController;
      ok: boolean;
      answer: string;
      errorMessage: string;
      timedOut: boolean;
      cancelled: boolean;
      filesTouched: Iterable<string>;
      toolRounds: number;
      elapsedMs: number;
      laneId: string;
      subRequestId: string;
      claims?: LaneClaims;
    },
  ): ReceiptSummary | undefined {
    // A lane going in circles inside a plan run is worth the conductor's attention too (#20).
    this._forwardProgressSignals(context.session);
    if (!active) return undefined;
    const reason = context.controller.signal.aborted ? String(context.controller.signal.reason ?? "") : "";
    // A lane the approval path stopped did not fail at its work: it is blocked on a decision.
    const stoppedByGate = context.cancelled
      && (reason === "Blocked by automated continuation review." || reason.startsWith("Browser input requires"));
    const ended: LaneEnd = stoppedByGate ? "error"
      : context.timedOut ? "timeout"
        : context.cancelled ? "cancelled"
          : context.ok ? "ok"
            : context.answer ? "error" : "no_answer";
    const budgetHit: LaneEndFacts["budgetHit"] = reason === LANE_SPEND_CAP_REASON ? "usd"
      : reason === LANE_RUNTIME_CAP_REASON ? "runtime"
        : reason === LANE_STALL_REASON ? "idle" : undefined;
    const origin = active.contract.origin;
    const receipt = this._laneContracts().complete(active, {
      ended,
      ...(context.errorMessage ? { endDetail: context.errorMessage } : {}),
      ...(stoppedByGate ? { gate: meter?.lastRefusal ?? { gate: "approval", detail: reason } } : {}),
      observation: context.session.contractObservation(),
      filesTouched: [...context.filesTouched],
      ...(context.claims ? {
        claims: {
          shellChanged: [...context.claims.shellChanged],
          shellCovered: context.claims.shellCovered,
          conflicts: [...context.claims.conflicts],
          unattributed: [...context.claims.unattributed],
        },
      } : {}),
      answer: context.answer,
      toolRounds: context.toolRounds,
      elapsedMs: context.elapsedMs,
      ...(context.session.progressFacts() ? { progress: context.session.progressFacts()! } : {}),
      ...(meter?.spendTracked ? { usd: meter.usd } : {}),
      spendTracked: meter?.spendTracked ?? false,
      ...(budgetHit ? { budgetHit } : {}),
      subject: {
        laneId: context.laneId,
        subRequestId: context.subRequestId,
        ...(origin.ticketId ? { ticketId: origin.ticketId } : {}),
        ...(origin.loopId ? { loopId: origin.loopId } : {}),
        ...(origin.planId ? { planId: origin.planId } : {}),
        ...(origin.phaseId ? { phaseId: origin.phaseId } : {}),
        ...(origin.stepId ? { stepId: origin.stepId } : {}),
      },
    });
    if (receipt) this._exchange?.recordLaneReceipt(receipt);
    return receipt ? summarizeReceipt(receipt) : undefined;
  }

  /**
   * Retain a finished lane so subagent_followup can resume it.
   *
   * Bounded: each retained lane holds a full conversation history that is never otherwise
   * reclaimed, so only the most recent lanes stay resumable and the oldest is evicted first
   * (Map preserves insertion order). The follow-up tool tells the agent this can happen.
   */
  private _retainLane(subRequestId: string, lane: RetainedLane): void {
    this._retainedLanes.set(subRequestId, lane);
    while (this._retainedLanes.size > MAX_RESUMABLE_LANES) {
      const oldest = this._retainedLanes.keys().next();
      if (oldest.done) break;
      this._retainedLanes.delete(oldest.value);
    }
  }

  /** The key of a provider that only the lanes use. Never the chat's in its place: that one belongs
   *  to another provider, and the request would hand it over. */
  private async _laneCredential(provider: ProviderName): Promise<string | undefined> {
    const key = await this._modelCredential(provider, false);
    // Bedrock signs with AWS credentials, which need not be stored here. This only says they exist.
    return key ?? (provider === "bedrock" && await this._secrets.getBedrockConfig() ? "aws-credentials" : undefined);
  }

  private async *_runDelegatedLane(
    apiKey: string,
    settings: ExtendedSettings,
    pSettings: ProviderSettings,
    request: Parameters<SubagentProvider["spawn"]>[0],
    approvalPolicy?: HeadlessApprovalPolicy,
  ): AsyncGenerator<SubagentProviderMessage> {
    if (this._usesAntigravity(settings.subagent?.provider ?? settings.provider, settings)) {
      yield { type: "subagent_tool_result", result: laneUnavailableFailure("", ANTIGRAVITY_CHAT_ONLY) };
      return;
    }
    // Resolve subagent provider/model — may differ from parent if configured
    const subProvider = settings.subagent?.provider ?? settings.provider;
    const subApiKey = subProvider === settings.provider ? apiKey : await this._laneCredential(subProvider);
    if (!subApiKey) {
      yield { type: "subagent_tool_result", result: laneUnavailableFailure("", `No API key for ${subProvider}, the provider chosen for subagents. Set it in Settings, or choose another there.`) };
      return;
    }
    const laneId = makeLaneId("lane");
    const subRequestId = makeLaneId("sub");
    const label = request.input.label?.trim() || "Delegated lane";
    const tierBudget = resolveSubagentBudget(request.input, settings.maxIterations);
    // The lane's work contract, when contracts are on. A model-proposed contract that asks for
    // more than this lane may have refuses the spawn here, before anything runs.
    const issued = this._laneContracts().issue({
      task: request.input.task,
      ...(request.input.contract !== undefined ? { proposal: request.input.contract } : {}),
      ...(request.contract ? { hostContract: request.contract } : {}),
      ...(request.input.planId && request.input.phaseId && request.input.stepId
        ? { planLink: { planId: request.input.planId, phaseId: request.input.phaseId, stepId: request.input.stepId } }
        : {}),
      budget: tierBudget,
    });
    if (!issued.ok) {
      yield { type: "subagent_tool_result", result: laneUnavailableFailure("", issued.error) };
      return;
    }
    const activeContract = issued.active;
    const budget = { ...tierBudget, ...issued.budget };
    const laneStartedAt = Date.now();

    // Resolve profile (builtin + user-defined), apply its system prompt addition
    const profile = request.input.profileId
      ? findSubagentProfile(settings.subagent?.profiles, request.input.profileId)
      : null;

    const subPSettings = subProvider !== settings.provider
      ? this._providerSettings(subProvider, settings)
      : pSettings;
    // An unset subagent model means that provider's own model. It used to fall back to the
    // parent's model id even when the subagent ran on another provider, which sent (say) an
    // Anthropic id to Bedrock, and priced the lane at a model it never ran.
    const resolvedSubModel = this._subagentModel(settings, subProvider);
    const subBedrock = subProvider === "bedrock" ? await this._secrets.getBedrockConfig() : undefined;
    const [subContextLength, subMaxOutputTokens] = await Promise.all([
      this._resolveContextLength(subProvider, resolvedSubModel, subApiKey),
      this._resolveMaxOutputTokens(subProvider, resolvedSubModel, subApiKey),
    ]);
    const referenceProvider = this._buildReferenceToolProvider(request.parentSessionId);
    const transcriptDocumentProvider = this._buildTranscriptDocumentProvider(request.parentSessionId);
    const childChromium = new ChromiumRunner();
    // Nobody answers a lane's browser cards, so without a coordinator it stops at the first input.
    // With permissions bypassed there is no card, and it can carry on.
    childChromium.setApprovalCoordinator(() => (!approvalPolicy && this._approvalMode() === "bypass" ? this._research.coordinator : undefined));

    const controller = new AbortController();
    const forwardAbort = (): void => {
      if (!controller.signal.aborted) controller.abort(request.signal?.reason ?? "Parent run cancelled.");
    };
    if (request.signal) {
      if (request.signal.aborted) forwardAbort();
      else request.signal.addEventListener("abort", forwardAbort, { once: true });
    }
    const watchdog = createLaneWatchdog(budget, (reason) => {
      if (reason === LANE_STALL_REASON) this._signalLaneStalled(laneId, label, activeContract);
      if (!controller.signal.aborted) controller.abort(reason);
    });
    const meter = activeContract
      ? new LaneMeter(
        activeContract.contract.budget.maxUsd,
        (usage) => this.estimateSubagentUsageCostUsd(usage as unknown as Extract<BaseAgentEvent, { type: "usage_update" }>),
        (reason) => { if (!controller.signal.aborted) controller.abort(reason); },
      )
      : undefined;
    const laneApprovalPolicy: HeadlessApprovalPolicy | undefined = approvalPolicy
      ? stopLaneOnApprovalDenial(approvalPolicy, (reason) => {
          // Ending the lane now frees the worker slot so the supervisor can advance another
          // ticket immediately instead of waiting for the executor to retry a denied action.
          if (!controller.signal.aborted) controller.abort(reason);
        })
      : undefined;
    // Runtime confirmations already flow through approvalProvider below. Editor/LSP mutations
    // use WorkspaceEditApplier directly, so bind those shared services to this lane's reviewer
    // as well; otherwise they fall back to a native VS Code modal with nobody present.
    // Hoisted so the finally below can always unregister it from the live-session set,
    // even when the lane exits via an exception mid-run.
    let liveChild: AgentSession | null = null;
    // A follow-up gives the session a signal of its own, and this lane's may have been aborted by
    // then: what the lane is asked for belongs to whichever run is under way.
    const laneSignal = (): AbortSignal => (liveChild as AgentSession | null)?.signal ?? controller.signal;
    const laneEditDeps: AutoModeEditDeps = { ...this._autoEditDeps, signal: laneSignal };
    const laneEditProvider = laneApprovalPolicy
      ? createLoopEditProvider(this._editService, laneApprovalPolicy)
      : createAutoModeEditProvider(this._editService, laneEditDeps);
    const reviewedLspProvider = laneApprovalPolicy
      ? createLoopLspProvider(this._lspService, laneApprovalPolicy)
      : createAutoModeLspProvider(this._lspService, laneEditDeps);
    // Edits under a contract: the files an edit actually touches are checked against the
    // territory, and anything outside it goes to this lane's approver like any other gate.
    const scopeGate: ScopeGate = async (toolName, description) => {
      const decided = await laneApprovalPolicy?.("scope", toolName, description);
      const decision = decided ?? await this._createApprovalPromise(
        `${laneId}:scope:${Date.now().toString(36)}`,
        toolName,
        description,
        "scope",
        laneSignal(),
      );
      return decision !== "deny";
    };
    const scopeContext = {
      toRelative: (file: string) => {
        if (!path.isAbsolute(file)) return file.replace(/\\/g, "/");
        const relative = path.relative(this._workspaceRoot, file).replace(/\\/g, "/");
        return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : null;
      },
      isScratch: (file: string) => file.startsWith(".blacksite/"),
    };
    const contractEditProvider = activeContract && laneEditProvider
      ? createContractEditProvider(laneEditProvider, activeContract, scopeContext, scopeGate)
      : laneEditProvider;
    const contractLspProvider = activeContract && reviewedLspProvider
      ? createContractLspProvider(reviewedLspProvider, activeContract, scopeContext, scopeGate)
      : reviewedLspProvider;
    // Claims wrap outside the contract: scope is settled first, then the claim on the real paths.
    const laneClaims = this._claimsForLane(laneId, label, activeContract);
    const claimedEditProvider = laneClaims && contractEditProvider ? createClaimEditProvider(contractEditProvider, laneClaims) : contractEditProvider;
    const laneLspProvider = laneClaims && contractLspProvider ? createClaimLspProvider(contractLspProvider, laneClaims) : contractLspProvider;

    try {
      const childSession = new AgentSession({
        progressSignals: this._progressSignalsOption(),
        hookProvider: configuredHooks,
        subscriptionStream: this._subscriptionStream(subProvider, settings),
        apiKey: subApiKey,
        model: resolvedSubModel,
        systemPrompt: buildDelegatedSystemPrompt(this._staticPrompt(false), budget, profile?.systemPromptAddition),
        workspaceRoot: this._workspaceRoot,
        runtime: this._runtime,
        onToolOutput: (event) => this._queueToolOutput(event, { laneId, parentToolCallId: request.parentToolCallId }),
        context: this._context,
        previewStylesheetPaths: this._previewStylesheetPaths(),
        provider: subProvider,
        bedrock: subBedrock,
        bedrockApi: subProvider === "bedrock" ? settings.bedrockApi : undefined,
        baseUrl: subPSettings.baseUrl?.trim() || undefined,
        signal: controller.signal,
        temperature: subPSettings.temperature,
        maxTokens: subPSettings.maxTokens,
        maxOutputTokens: subMaxOutputTokens,
        maxTokensUnlimited: subPSettings.maxTokensUnlimited,
        // OpenRouter maps the thinking budget through its unified `reasoning` param.
        thinking: (subProvider === "anthropic" || subProvider === "bedrock" || subProvider === "openrouter") ? subPSettings.thinking : undefined,
        reasoningEffort: this._reasoningEffortFor(subProvider, settings, subPSettings),
        serviceTier: subPSettings.serviceTier,
        httpReferer: settings.openrouterConfig?.httpReferer,
        xTitle: settings.openrouterConfig?.xTitle,
        openrouterProvider: this._openrouterProviderPreferences(settings),
        openrouterFallbackModels: settings.openrouterConfig?.fallbackModels,
        pauMetricsEnabled: () => vscode.workspace.getConfiguration("blacksite.pau").get<boolean>("enabled", false),
        toolLoading: () => readToolLoading(),
        // No archive root: a lane is short-lived, and its results are archived in memory.
        contextFlags: () => readContextFlags((key) => vscode.workspace.getConfiguration().get(key)),
        // Priced against the lane's own provider/model, not the parent's — a lane delegated to a
        // cheaper model would otherwise have its cache economics computed at the wrong rates.
        pauPricing: () => this._cachedPricing(subProvider, subPSettings.model),
        // The lane's own provider/model, which may differ from the parent's.
        sampling: subPSettings.sampling,
        modelSupportedParameters: this._cachedSupportedParameters(subProvider, subPSettings.model),
        cacheTtl: subPSettings.cacheTtl,
        bedrockExtendedStopReasons: () => this._readCfgBedrockExtendedStopReasons(),
        mapNotes: () => this._readCfgAgentNotes(),
        delegatedLane: true,
        ...(activeContract ? { workContract: activeContract } : {}),
        ...(laneClaims ? { claims: laneClaims } : {}),
        fastMode: subPSettings.fastMode,
        taskBudgetTokens: subPSettings.taskBudgetTokens,
        contextEditingEnabled: subPSettings.contextEditingEnabled,
        compactionTriggerTokens: subPSettings.compactionTriggerTokens,
        refusalFallbackEnabled: subPSettings.refusalFallbackEnabled,
        useResponsesApi: subPSettings.useResponsesApi,
        reasoningMode: subPSettings.reasoningMode,
        modelReasoningEfforts: this._cachedReasoningEfforts(subProvider, subPSettings.model),
        maxIterations: budget.maxIterations,
        disabledTools: Array.from(new Set([...(settings.disabledTools ?? []), ...DELEGATED_TOOL_NAMES])),
        configuredServices: new Set(),
        workspaceContextProvider: () => this._buildWorkspaceContextBlock(!laneApprovalPolicy),
        contextLength: subContextLength,
        browserRunner: {
          managedApprovals: true,
          available: () => childChromium.available(),
          dispose: () => childChromium.dispose(),
          dispatch: async (action, payload, signal, scope) => {
            const result = await childChromium.dispatch(action, payload, signal, scope) as Record<string, unknown>;
            if (result.code === "approval_required" && !controller.signal.aborted) controller.abort("Browser input requires explicit human approval or task-scoped delegation; this lane is blocked.");
            return result;
          },
          // Preview rendering needs no approver, so a lane can check its own previews. Without
          // this the lane fell back to the approval-gated dispatch path, and the first preview
          // render aborted the whole lane as "blocked on human approval".
          withDocument: (request, use, signal) => childChromium.withDocument(request, use, signal),
        },
        editProvider: claimedEditProvider,
        diagnosticsProvider: this._diagnostics,
        lspProvider: laneLspProvider,
        // A loop lane is reviewed by its own policy; a chat lane follows the chat's approval mode.
        approvalReviewer: laneApprovalPolicy ? undefined : this._approvalReviewer(),
        approvalGrants: laneApprovalPolicy ? undefined : this._session?.approvalGrants,
        approvalReviewerBatch: laneApprovalPolicy ? undefined : this._approvalReviewerBatch(),
        approvalReviewerBatchEnabled: () => this._approvalMode() === "auto" && !this.runs.gateContext(),
        mutationDiagnosticsProvider: (paths) => this._collectMutationDiagnostics(paths),
        staleDiagnosticFiles: () => staleDiagnosticFiles(this._workspaceRoot),
        workspaceRoots: workspaceFolderPaths,
        // A delegated lane edits the same workspace, so its rows get the same reviewable diffs.
        editDiffJournal: this._editDiffs,
        questionCardProvider: laneApprovalPolicy
          ? async (_toolCallId, questions) => questions.map(() => [
            "This unattended lane cannot ask the user. Stop and report the missing decision so the loop can block only this ticket.",
          ])
          : (toolCallId, questions) => this._createQuestionCardPromise(
            `${laneId}:${toolCallId}`,
            questions,
            laneSignal(),
          ),
        approvalProvider: async (toolCallId, toolName, description, tier) => {
          // An unattended lane must never raise a modal nobody is there to answer. The policy
          // decides, and a denial is what the loop reads back as a park.
          const decided = await laneApprovalPolicy?.(tier, toolName, description);
          if (decided) return decided;
          return this._createApprovalPromise(
            `${laneId}:${toolCallId}`,
            toolName,
            description,
            tier,
            laneSignal(),
          );
        },
        memoryProvider: {
          append: (note) => this._memory.appendMemory(note),
          readMemory: () => this._memory.readMemory(),
          readContext: () => this._memory.readContext(),
          recordUiPreference: (entry) => this._memory.upsertUiPreference(entry),
        },
        planningProvider: this._planning,
        ticketProvider: this._tickets,
        graphProvider: this._graphAnnotations,
        ...(this._workGraph ? { workGraphProvider: this._workGraph } : {}),
        referenceProvider,
        transcriptDocumentProvider,
        diagramProvider: this._diagramProvider(),
        supportsVision: () => this._resolveSupportsVision(subProvider, resolvedSubModel),
        mediaSupport: () => this._resolveMediaSupport(subProvider, resolvedSubModel),
        visionFallbackProvider: this._buildVisionFallbackProvider(),
        checkpointingEnabled: false,
      });
      liveChild = childSession;
      this._liveSubagentSessions.add(childSession);

      yield {
        type: "subagent_lane_start",
        parentToolCallId: request.parentToolCallId,
        laneId,
        subRequestId,
        label,
        task: request.input.task,
        budget: budget,
      };

      const outcome = newLaneOutcome();
      // #17: prior work on the same ticket or plan, by reference and bounded. Nothing is added
      // while the exchange is off, or when there is nothing relevant.
      const priorWork = this._priorWorkPacket(activeContract);
      const laneContext = priorWork ? [request.input.context, priorWork].filter(Boolean).join("\n\n") : request.input.context;
      const laneEvents = childSession.send(delegatedLanePrompt(request.input.task, laneContext), laneRequestMode(request.requestMode));
      yield* streamLaneRun(
        meter ? meter.watch(laneEvents) : laneEvents,
        request.parentToolCallId,
        laneId,
        outcome,
        watchdog,
      );
      const { stopReason, executionTrace, filesTouched } = outcome;
      let errorMessage = outcome.errorMessage;

      const answer = extractLatestAssistantText(childSession.history as unknown as Array<{ role: string; content: unknown }>);
      const toolRounds = Math.max(childSession.iteration - 1, 0);
      const timedOut = controller.signal.aborted && isLaneTimeoutReason(controller.signal.reason);
      const cancelled = controller.signal.aborted && !timedOut;
      if (timedOut) {
        errorMessage = `Lane ${laneTimeoutDetail(controller.signal.reason, budget)}`;
      } else if (cancelled && !errorMessage) {
        errorMessage = "Cancelled.";
      } else if (!errorMessage && !answer) {
        errorMessage = "Delegated lane returned no final answer.";
      }
      const ok = !errorMessage && !!answer;
      const elapsedMs = Math.max(Date.now() - laneStartedAt, 0);
      yield {
        type: "subagent_lane_complete",
        parentToolCallId: request.parentToolCallId,
        laneId,
        subRequestId,
        label,
        ok,
        answer,
        ...(errorMessage ? { error: errorMessage } : {}),
        elapsedMs,
        stopReason,
        toolRounds,
        budget,
      };
      const failureKind = classifyLaneFailure(timedOut, cancelled, answer);
      const receipt = this._laneReceipt(activeContract, meter, {
        session: childSession, controller, ok, answer, errorMessage, timedOut, cancelled,
        filesTouched, toolRounds, elapsedMs, laneId, subRequestId,
        ...(laneClaims ? { claims: laneClaims } : {}),
      });
      yield {
        type: "subagent_tool_result",
        result: ok
          ? {
            ok: true,
            subRequestId,
            answer,
            toolRounds,
            usage: null,
            scratchFiles: [],
            budget,
            nextStep: "Review the delegated lane output and continue synthesis.",
            ...(receipt ? { receipt } : {}),
          }
          : {
            ok: false,
            subRequestId,
            error: errorMessage || "Delegated lane failed.",
            failureKind,
            budget,
            toolRounds,
            elapsedMs,
            stopReason,
            partialAnswer: answer.slice(0, SUBAGENT_PARTIAL_ANSWER_LIMIT),
            executionTrace,
            executionTraceTruncated: outcome.executionTraceTruncated,
            filesTouched: [...filesTouched],
            nextStep: laneFailureNextStep(failureKind, budget, !!answer),
            ...(receipt ? { receipt } : {}),
          },
      };

      // Retained whether or not it succeeded: a timed-out lane is exactly the case where
      // resuming beats respawning, since its context is what the retry would have to rebuild.
      this._retainLane(subRequestId, { laneId, label, session: childSession, ...(activeContract ? { contract: activeContract } : {}) });
    } finally {
      if (liveChild) this._liveSubagentSessions.delete(liveChild);
      // Claims end with the lane, however it ended. A resumed lane takes them again as it writes.
      laneClaims?.release();
      watchdog.stop();
      request.signal?.removeEventListener("abort", forwardAbort);
      // Safe to dispose even though the session may be retained for follow-up: the runner
      // relaunches on next use (see ChromiumRunner._ensurePage), so a resumed lane that
      // needs the browser gets a fresh one rather than a dead handle. Holding a headless
      // browser open per retained lane would be the worse trade.
      await childChromium.dispose();
    }
  }

  injectContext(text: string, label: string): void {
    this._post({ type: "inject_context", text, label });
  }

  /** Attach a file from the Explorer or an editor's context menu. */
  attachFileFromCommand(uri?: vscode.Uri): Promise<void> {
    return this._attachments.attachFromCommand(uri);
  }

  // ── Message dispatch ─────────────────────────────────────────────────────────

  private async _onMessage(msg: Record<string, unknown>): Promise<void> {
    const type = String(msg.type ?? "");

    if (["research_get", "research_save", "research_mode", "research_delegate", "research_revoke", "browser_decision"].includes(type)) {
      if (type === "research_delegate") this._browserReviewerProvider = this._readSettings().provider;
      await this._research.handle(msg);
      return;
    }
    /* Settings and credential messages are handled in their own methods; each returns true
       when it owned the message. Checked before the switch below, which keeps the remaining
       conversational cases readable in one screen. */
    if (await this._onSettingsMessage(type, msg)) return;
    if (await this._onCredentialMessage(type, msg)) return;
    switch (type) {
      case "ready":
        if (this._sessions.stale) this._post({ type: "settings_deferred", waiting: true });
        await this._research.send();
        this._postPreviewAssets();
        this._postApprovalMode();
        this._postRewindPoints();
        // Before the transcript: a reply whose drawing took the last webview down must arrive
        // already marked, or restoring the conversation draws it, and crashes, again.
        this._renderGuard.promotePending();
        this._viewReady = true;
        this._finishedUnseen = false;
        this._resumePage();
        this.runs.replayState();
        this.runs.applyAttentionBadge();
        this._runner.acknowledgeRun();
        await this.runs.flushPendingPreflight();
        if (this._pendingSetupFocus) {
          this._post({ type: "open_project_setup", focus: this._pendingSetupFocus });
          this._pendingSetupFocus = undefined;
        }
        break;

      case "page_state":
        this._handoff?.accept(msg.state);
        break;

      case "send_message": {
        const p = msg.payload as { content?: string; context?: { text?: string; label?: string }; mentions?: unknown; attachments?: unknown; requestMode?: unknown } | undefined;
        const content = String(p?.content ?? "").trim();
        const mentions = Array.isArray(p?.mentions) ? p!.mentions.map((m) => String(m)) : [];
        const attachments = Array.isArray(p?.attachments) ? p!.attachments.map((a) => String(a)) : [];
        const requestMode = isRequestMode(p?.requestMode) ? p.requestMode : "auto";
        if (content || attachments.length) await this._handleSend(content, p?.context, mentions, attachments, requestMode);
        break;
      }

      case "project_setup_scan": {
        const focus = msg.focus && typeof msg.focus === "object" ? msg.focus as { toolchain?: string; project?: string } : undefined;
        if (msg.ifIdle === true && this._setup.state.status !== "idle") this._setup.publish();
        else await this._setup.scan(focus);
        break;
      }

      case "project_setup_apply": {
        const ids = Array.isArray(msg.ids) ? msg.ids.filter((id): id is string => typeof id === "string") : [];
        await this._setup.apply(ids);
        break;
      }

      case "project_setup_preview": {
        const ids = Array.isArray(msg.ids) ? msg.ids.filter((id): id is string => typeof id === "string") : [];
        await this._setup.preview(ids);
        break;
      }

      case "project_setup_dismiss":
        this._setup.dismissRun();
        break;

      case "stop_background":
        if (typeof msg.toolCallId === "string") this._session?.stopBackground(msg.toolCallId);
        break;

      case "steer_message": {
        const p = msg.payload as { steerId?: unknown; content?: string; context?: { text?: string; label?: string }; mentions?: unknown; attachments?: unknown; requestMode?: unknown } | undefined;
        const steerId = typeof p?.steerId === "string" && p.steerId ? p.steerId : `steer_${Date.now()}`;
        const content = String(p?.content ?? "").trim();
        const mentions = Array.isArray(p?.mentions) ? p!.mentions.map((m) => String(m)) : [];
        const attachments = Array.isArray(p?.attachments) ? p!.attachments.map((a) => String(a)) : [];
        const requestMode = isRequestMode(p?.requestMode) ? p.requestMode : "auto";
        if (content || attachments.length) await this._handleSteer(steerId, content, p?.context, mentions, attachments, requestMode);
        break;
      }

      case "set_approval_mode":
        await this._setApprovalMode(msg.mode);
        break;

      case "request_files": {
        const query = String(msg.query ?? "");
        const files = await this._attachments.searchFiles(query);
        this._post({ type: "files_data", query, files });
        break;
      }

      case "request_attach_files":
        await this._attachments.pick();
        break;

      case "attach_pasted_file": {
        const p = msg.payload as { name?: string; mimeType?: string; base64?: string } | undefined;
        await this._attachments.paste(String(p?.name ?? "pasted-file"), String(p?.mimeType ?? ""), String(p?.base64 ?? ""));
        break;
      }

      case "attach_pasted_files": {
        const payload = msg.payload as { files?: Array<{ name?: unknown; mimeType?: unknown; base64?: unknown }> } | undefined;
        const files = Array.isArray(payload?.files)
          ? payload!.files.map((file) => ({
              name: String(file?.name ?? "pasted-file"),
              mimeType: String(file?.mimeType ?? ""),
              base64: String(file?.base64 ?? ""),
            }))
          : [];
        await this._attachments.pasteAll(files);
        break;
      }

      case "library_card":
        this._post({ type: "library_card", ...libraryCard(this._workspaceRoot, String(msg.name ?? "")) });
        break;
      case "library_show":
        void showLibraryItem(this._view?.webview, this._workspaceRoot, String(msg.name ?? ""), this.previewProjectCss(), this._chromium);
        break;
      case "library_present":
        await vscode.commands.executeCommand("blacksite.openPresentation", { library: String(msg.name ?? "") });
        break;
      case "library_open": {
        const item = new Library(this._workspaceRoot).read(String(msg.name ?? ""));
        const file = item?.source ?? item?.files[0]?.path;
        if (!file) break;
        const uri = vscode.Uri.file(path.resolve(this._workspaceRoot, file));
        if (item!.source || item!.kind === "deck") await vscode.window.showTextDocument(uri, { preview: true });
        else await vscode.commands.executeCommand("revealInExplorer", uri);
        break;
      }

      case "load_transcript_document": {
        const documentId = String(msg.documentId ?? "").trim();
        const sessionId = this._currentConversationId();
        if (!documentId || !sessionId || !this._referenceStore) {
          this._post({ type: "transcript_document_data", documentId, error: "Transcript document is unavailable." });
          break;
        }
        const document = new TranscriptDocumentService(this._referenceStore).read(documentId, sessionId);
        this._post(document.ok
          ? { type: "transcript_document_data", documentId, markdown: document.markdown }
          : { type: "transcript_document_data", documentId, error: document.error });
        break;
      }

      case "open_transcript_document": {
        const documentId = String(msg.documentId ?? "").trim();
        const sessionId = this._currentConversationId();
        const filePath = documentId && sessionId ? this._referenceStore?.attachmentPath(sessionId, documentId) : undefined;
        if (!filePath) {
          void vscode.window.showWarningMessage("Blacksite: Transcript document is unavailable for this conversation.");
          break;
        }
        await showMarkdownPreview(vscode.Uri.file(filePath));
        break;
      }

      case "remove_attachment": {
        const id = String(msg.id ?? "").trim();
        if (id) this._attachments.remove(id);
        break;
      }

      case "cancel_current":
        this._runner.cancel();
        break;

      case "plan_run_preflight":
        await this.runs.preflight(typeof msg.planId === "string" ? msg.planId : "");
        break;

      case "plan_run_start":
        await this.runs.start(typeof msg.planId === "string" ? msg.planId : "", msg.charter);
        break;

      case "plan_run_pause":
        this.runs.service?.pause();
        break;

      case "plan_run_resume": {
        const outcome = this.runs.service?.resume();
        if (outcome && !outcome.ok) this._post({ type: "plan_run_notice", level: "error", message: outcome.error ?? "The run could not be resumed." });
        break;
      }

      case "plan_run_stop":
        this.runs.service?.stop();
        break;

      case "plan_run_retry_provider":
        this.runs.service?.retryProvider();
        break;

      case "plan_run_report":
        await this.runs.openReport();
        break;

      case "plan_run_show_map":
        this.runs.showOnMap();
        break;

      case "plan_run_restore_step":
        await this.runs.restoreStep(typeof msg.phaseId === "string" ? msg.phaseId : "", typeof msg.stepId === "string" ? msg.stepId : "");
        break;

      case "plan_run_review_changes":
        await this.runs.reviewChanges(msg.scope === "run" ? "run" : "conversation");
        break;

      case "plan_run_decision":
        await this.runs.decide(
          typeof msg.id === "string" ? msg.id : "",
          msg.outcome === "approve" || msg.outcome === "decline" || msg.outcome === "answer" ? msg.outcome : undefined,
          Array.isArray(msg.answers) ? msg.answers : [],
        );
        break;

      case "plan_run_open_copy":
        await this.runs.openCopies();
        break;

      case "compact_conversation":
        await this.compactConversation();
        break;

      case "open_skills_panel":
        await vscode.commands.executeCommand("blacksite.skills.focus");
        break;

      case "new_chat":
        this._research.reset();
        // Starting a new chat abandons the conversation the current run is writing into, so
        // stop that run rather than leaving it streaming into a session that no longer exists
        // — and close its gates, which nothing would ever consume.
        this._runner.cancel();
        this._expireAllGates("The conversation was cleared before this was answered.");
        this._sessionStore.archiveActive();
        this._sessions.abandon();
        this._restoredSessionState = null;
        this._liveTranscript = null;
        this._sessionStore.clearActive();
        this._attachments.clear();
        // The rows those diffs belonged to are gone from the transcript, so holding their
        // before/after content is pure retained memory.
        this._editDiffs.clear();
        this._rewind.clear();
        this._pendingRewindNote = "";
        clearCheckpoint(this._context);
        this._post({ type: "clear" });
        this._postRewindPoints();
        break;

      // ── History ───────────────────────────────────────────────────────────────
      case "get_history":
        this._post({ type: "history_data", sessions: this._sessionStore.loadHistory() });
        break;

      case "load_session": {
        const sessionId = String(msg.sessionId ?? "");
        if (!sessionId) break;
        this._sessionStore.archiveActive();
        const stored = this._sessionStore.loadSessionFromHistory(sessionId);
        if (!stored) break;
        this._runner.cancel();
        this._research.reset();
        this._sessions.abandon();
        this._rewind.clear();
        this._pendingRewindNote = "";
        this._restoredSessionState = { sessionId: stored.sessionId, messages: stored.messages, ...(stored.state ?? {}) };
        this._sessionStore.saveActive(stored);
        this._post({ type: "clear" });
        const display = stored.messages.filter((m) => m.role === "user" || m.role === "assistant");
        this._post({ type: "history_restored", messages: display });
        this._postRewindPoints();
        if (stored.state?.contextLength || stored.state?.compressionCount || stored.state?.lastInputTokens
          || stored.state?.spentUsd || stored.state?.verification) {
          this._post({
            type: "session_runtime",
            runtime: this._buildRuntimeFromStoredSession(stored.sessionId, stored.messages, stored.state),
          });
        }
        break;
      }

      case "rewind_request": {
        const turnId = String(msg.turnId ?? "").trim();
        if (turnId) await this._handleRewindRequest(turnId);
        break;
      }

      case "delete_session": {
        const sessionId = String(msg.sessionId ?? "");
        if (!sessionId) break;
        this._sessionStore.deleteSessionFromHistory(sessionId);
        this._post({ type: "history_data", sessions: this._sessionStore.loadHistory() });
        break;
      }

      /* Open the change one tool call made to one file as a real VS Code diff. The webview
         only offers this for paths the host reported a diff for, so a miss here means the
         journal evicted the snapshot (a very long session) — fall back to the file itself
         rather than leaving the click dead. */
      case "open_tool_diff": {
        const toolCallId = String(msg.toolCallId ?? "").trim();
        if (!toolCallId) break;
        const diffPath = msg.path != null ? String(msg.path).trim() : "";
        if (msg.all === true) {
          if (await this._editDiffs.openAllDiffs(toolCallId)) break;
        } else if (await this._editDiffs.openDiff(toolCallId, diffPath || undefined)) {
          break;
        }
        if (diffPath) {
          const resolved = resolveExistingWorkspaceFile(diffPath, this._workspaceRoots());
          if (resolved) {
            await vscode.window.showTextDocument(vscode.Uri.file(resolved));
            break;
          }
        }
        void vscode.window.showInformationMessage(
          "Blacksite: this change's before/after snapshot is no longer held in memory, so it cannot be shown as a diff.",
        );
        break;
      }

      // ── Settings ──────────────────────────────────────────────────────────────
      case "open_file": {
        const filePath = String(msg.path ?? "").trim();
        if (!filePath) break;
        // Canonicalizing resolver, not the lexical one: a symlink inside the workspace
        // pointing outside it would otherwise pass containment and open the linked file.
        const resolved = resolveExistingWorkspaceFile(filePath, this._workspaceRoots());
        if (!resolved) {
          void vscode.window.showWarningMessage(`Blacksite: ${filePath} is outside the workspace or no longer exists.`);
          break;
        }
        const uri = vscode.Uri.file(resolved);
        const lineNum = msg.line ? Number(msg.line) : undefined;
        const showOpts: vscode.TextDocumentShowOptions = {};
        if (lineNum && lineNum > 0) {
          const position = new vscode.Position(lineNum - 1, 0);
          showOpts.selection = new vscode.Range(position, position);
        }
        await vscode.window.showTextDocument(uri, showOpts);
        break;
      }

      case "open_settings": {
        await this._openSettings(typeof msg.query === "string" ? msg.query : undefined);
        break;
      }

      case "show_logs":
        this._logger.show();
        break;

      case "export_logs": {
        const logPath = this._logger.getLogPath();
        if (fs.statSync(logPath, { throwIfNoEntry: false })?.isFile()) {
          await vscode.window.showTextDocument(vscode.Uri.file(logPath), { preview: false });
        } else {
          void vscode.window.showInformationMessage("No execution logs yet — run a task first.");
        }
        break;
      }

      case "export_support_logs":
        await this.exportLogsForSupport();
        break;

      case "question_card_answer": {
        const toolCallId = String(msg.toolCallId ?? "");
        const questionIndex = Number(msg.questionIndex ?? -1);
        if (!toolCallId || questionIndex < 0) break;
        const outcome = this._recordQuestionCardAnswer(toolCallId, questionIndex, msg.answer);
        // An answer we cannot route is the one case the user must hear about: the card looks
        // answered on their screen while the agent gets nothing. Say so and close the card.
        if (outcome.status === "unknown" || outcome.status === "rejected") {
          const reason = outcome.status === "unknown"
            ? "This question is no longer waiting for an answer — the run that asked it has ended. Send your answer as a message instead."
            : "That answer did not fit the question that was asked, so it was not recorded.";
          this._logger.logEvent({
            type: "execution_diagnostic",
            level: "warn",
            message: `Question answer for ${toolCallId} could not be delivered (${outcome.status}).`,
          });
          this._expireGate(toolCallId, "question", reason);
        }
        break;
      }

      case "question_preview_problem":
        this._notePreviewProblem(String(msg.toolCallId ?? ""), msg);
        break;

      case "open_question_comparison": {
        const toolCallId = String(msg.toolCallId ?? "");
        const entry = this._pendingQuestionCards.get(toolCallId);
        if (!entry) {
          // The chat is offering to open a card the host has forgotten.
          this._expireGate(toolCallId, "question", "This question is no longer waiting for an answer — the run that asked it has ended.");
          break;
        }
        this._questionPanel.open(toolCallId, entry.questions, this.previewProjectCss(), Array.isArray(msg.drafts) ? msg.drafts : []);
        break;
      }

      case "approval_decision": {
        const toolCallId = String(msg.toolCallId ?? "");
        const decision = String(msg.decision ?? "") as ApprovalDecision;
        if (!toolCallId || (decision !== "allow" && decision !== "allow_all" && decision !== "allow_always" && decision !== "deny")) break;
        if (decision === "allow_always") {
          const command = String(msg.command ?? "").trim();
          const scope = msg.scope === "workspace" || msg.scope === "global" ? msg.scope : undefined;
          // An MCP tool's "Always allow" is stored with that server's tool choices, not as a
          // command rule: "mcp:<serverId>/<tool>" from mcp_call_tool, or a typed tool name.
          const mcpTarget = this._mcpAlwaysAllowTarget(command);
          // What a command's rule covers is the runtime's to say, so it comes from the request that
          // is open, never from the answer.
          const rule = this._liveGates.get(toolCallId)?.payload["rule"];
          if (mcpTarget) void this._mcp.setToolAutoApprove(mcpTarget.serverId, mcpTarget.toolName, true);
          else if (typeof rule === "string" && rule) void this._persistAutoApprove(rule, scope);
        }
        const resolve = this._pendingApprovals.get(toolCallId);
        if (!resolve) {
          // Same failure as an orphaned question answer: the decision has nowhere to go, and
          // silently discarding it leaves the user believing they approved something.
          this._logger.logEvent({
            type: "execution_diagnostic",
            level: "warn",
            message: `Approval decision for ${toolCallId} could not be delivered (no pending approval).`,
          });
          this._expireGate(toolCallId, "approval", "This approval is no longer pending — the run that requested it has ended.");
          break;
        }
        this._pendingApprovals.delete(toolCallId);
        this._liveGates.delete(toolCallId);
        resolve(decision);
        break;
      }

      case "fetch_models": {
        const provider = (msg.provider as ProviderName | undefined) ?? this._readSettings().provider;
        await this._fetchAndSendModels(provider);
        break;
      }

      // ── API keys ──────────────────────────────────────────────────────────────
    }
  }

  /**
   * Settings and configuration messages from the webview: provider/model selection, sampling,
   * thinking and reasoning controls, tool toggles, compression, embeddings and memory index.
   *
   * Split out of _onMessage, which had grown past 800 lines across 60 cases. Returns true when
   * the message was recognized and handled, so _onMessage can fall through to the remaining
   * cases. Each case ends in `return true` where it previously ended in `break` — nothing ran
   * after the original switch, so the two are equivalent.
   */
  private async _onSettingsMessage(type: string, msg: Record<string, unknown>): Promise<boolean> {
    const update = Object.hasOwn(PROVIDER_SETTING_UPDATES, type) ? PROVIDER_SETTING_UPDATES[type] : undefined;
    if (update) {
      await this._applyProviderSetting(update, msg);
      return true;
    }
    switch (type) {
      case "render_guard_arm": {
        // Written to disk before the reply goes out: the webview starts drawing on this answer.
        const keys = this._renderGuard.arm(msg.keys);
        this._post({ type: "render_guard_armed", keys });
        break;
      }

      case "render_guard_release":
        this._renderGuard.release(msg.keys);
        break;

      case "render_guard_unquarantine":
        this._renderGuard.unquarantine(msg.key);
        break;

      case "get_settings":
        await this._sendSettingsToWebview();
        return true;

      case "set_active_provider": {
          const provider = msg.provider as ProviderName | undefined;
          if (!this._isValidProvider(provider)) break;
          // Persist the current model's learned limits/provider state before rebuilding. The new
          // session restores portable history plus keyed corrections, but not incompatible native
          // continuation state from the prior provider/model.
          if (this._session) this._persistSession(this._session);
          const s = this._readSettings();
          s.provider = provider;
          this._writeSettings(s);
          // Before any await, so no new turn can reach the previous provider.
          this._sessions.invalidate();
          await this._syncVisibleSettingsToConfig(s);
          await this._sendSettingsToWebview();
          return true;
        }

      case "set_provider_model": {
        const provider = msg.provider as ProviderName | undefined;
        const model    = String(msg.model ?? "").trim();
          if (!this._isValidProvider(provider) || !model) break;
          if (provider === this._readSettings().provider && this._session) this._persistSession(this._session);
          const s = this._readSettings();
          s.providerSettings[provider] = { ...this._providerSettings(provider, s), model };
          this._writeSettings(s);
          this._sessions.invalidate();
          if (provider === s.provider) {
            await this._syncVisibleSettingsToConfig(s);
          }
          return true;
        }

      case "set_max_iterations": {
        const n = Number(msg.maxIterations);
        if (isNaN(n) || n < 1) break;
        const s = this._readSettings();
        s.maxIterations = n;
        this._writeSettings(s);
        return true;
      }

      case "set_communication": {
        const s = this._readSettings();
        s.communication = normalizeCommunication({ ...s.communication, ...(msg.communication as object | undefined) });
        this._writeSettings(s);
        return true;
      }

      case "set_cost_guardrails": {
        const rawMax = Number(msg.sessionMaxUsd);
        const rawWarning = Number(msg.warningPct);
        const s = this._readSettings();
        s.costGuardrails = {
          sessionMaxUsd: Number.isFinite(rawMax) && rawMax > 0 ? Math.min(rawMax, 100_000) : undefined,
          warningPct: Number.isFinite(rawWarning) ? Math.min(Math.max(Math.round(rawWarning), 1), 100) : 80,
          hardStop: msg.hardStop !== false,
        };
        this._writeSettings(s);
        if (this._session) {
          const spend = this._sessionSpend.get(this._session.sessionId);
          if (spend) {
            spend.exceeded = !!s.costGuardrails.sessionMaxUsd && spend.usd >= s.costGuardrails.sessionMaxUsd;
            spend.warned = !!s.costGuardrails.sessionMaxUsd
              && spend.usd >= s.costGuardrails.sessionMaxUsd * s.costGuardrails.warningPct / 100;
          }
          this._postSessionRuntimeState();
          this._persistSession(this._session);
        }
        return true;
      }

      case "toggle_tool": {
        const toolName = String(msg.toolName ?? "");
        const enabled  = Boolean(msg.enabled);
        if (!toolName) break;
        const s = this._readSettings();
        if (enabled) {
          s.disabledTools = s.disabledTools.filter((t) => t !== toolName);
        } else {
          if (!s.disabledTools.includes(toolName)) s.disabledTools.push(toolName);
        }
        this._writeSettings(s);
        // Apply immediately to the live, already-running session — not just the next one
        // this._createSession builds. This is what makes "disable subagents" (and any other
        // tool toggle) actually stop the *current* conversation from using it, rather than
        // only taking effect after the user starts a new one.
        this._session?.updateDisabledTools(s.disabledTools);
        // Delegated lanes already running get the same update (plus their always-on
        // delegation carve-out), so an in-flight subagent can't keep spending on a tool
        // the user just cut off.
        for (const sub of this._liveSubagentSessions) {
          sub.updateDisabledTools(Array.from(new Set([...s.disabledTools, ...DELEGATED_TOOL_NAMES])));
        }
        return true;
      }

      case "set_compression": {
        const s = this._readSettings();
        const enabled    = Boolean(msg.enabled);
        const triggerPct = Number(msg.triggerPct);
        const keepRecent = Number(msg.keepRecent);
        const provider   = (msg.provider as ProviderName | undefined) ?? undefined;
        const model      = msg.model ? String(msg.model) : undefined;
        s.compression = {
          mode: msg.mode === "paused" ? "paused" : msg.mode === "background" ? "background" : s.compression?.mode ?? "background",
          enabled,
          triggerPct: isNaN(triggerPct) ? 60 : Math.max(10, Math.min(90, triggerPct)),
          keepRecent: isNaN(keepRecent) ? 20 : Math.max(4, Math.min(80, keepRecent)),
          provider,
          model,
        };
        this._writeSettings(s);
        this._sessions.invalidate();
        await this._sendSettingsToWebview();
        return true;
      }

      case "set_embedding": {
        const s = this._readSettings();
        // "voyage" is an embeddings-only provider (not a chat ProviderName), so it needs its
        // own branch alongside the generic chat-provider validity check.
        const provider = msg.provider === "voyage" ? "voyage" as const
          : this._isValidProvider(msg.provider) ? msg.provider : undefined;
        const model    = msg.model ? String(msg.model) : undefined;
        const dimsNum  = Number(msg.dims);
        const dims     = isFinite(dimsNum) && dimsNum > 0 ? Math.floor(dimsNum) : undefined;
        s.embedding = { provider, model, dims };
        this._writeSettings(s);
        // Re-init the memory index so it picks up the new model. Existing vectors were
        // embedded under the old model/dims and are no longer comparable; the webview
        // surfaces a stale warning and a Rebuild action rather than auto-clearing here.
        if (this._memoryIndex) {
          this._disposeMemoryIndex();
          this._initMemoryIndex();
        }
        this._sessions.invalidate();
        await this._sendSettingsToWebview();
        return true;
      }

      case "set_vision_fallback": {
        const s = this._readSettings();
        const provider = this._isValidProvider(msg.provider) ? msg.provider : undefined;
        const model    = msg.model ? String(msg.model) : undefined;
        s.visionFallback = provider && model ? { provider, model } : undefined;
        this._writeSettings(s);
        this._sessions.invalidate();
        await this._sendSettingsToWebview();
        return true;
      }

      case "set_audio_transcription": {
        const s = this._readSettings();
        const model = typeof msg.model === "string" ? msg.model.trim() : undefined;
        const language = typeof msg.language === "string" ? msg.language.trim().slice(0, 16) : undefined;
        const enabled = typeof msg.enabled === "boolean" ? msg.enabled : undefined;
        s.audioTranscription = {
          ...(s.audioTranscription ?? {}),
          ...(enabled === undefined ? {} : { enabled }),
          ...(model === undefined ? {} : { model: model || undefined }),
          ...(language === undefined ? {} : { language: language || undefined }),
        };
        this._writeSettings(s);
        await this._sendSettingsToWebview();
        return true;
      }

      case "rebuild_embeddings": {
        // Clears dimension-mismatched vectors so search stays correct after a model
        // change. The agent-memory index self-heals as new content is embedded.
        try {
          this._memoryIndex?.clear();
          void vscode.window.showInformationMessage(
            "Embedding index cleared. New content will be embedded with the selected model as the agent works.",
          );
        } catch (err) {
          void vscode.window.showWarningMessage(`Rebuild failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        await this._sendSettingsToWebview();
        return true;
      }

      case "set_memory_index": {
        const enabled = Boolean(msg.enabled);
        const s = this._readSettings();
        s.agentMemory = { ...s.agentMemory, enabled };
        this._writeSettings(s);
        if (enabled && !this._memoryIndex) {
          const choice = await vscode.window.showInformationMessage(
            `Agent Memory Index will create a local vector database in .blacksite/memory-index/ ` +
            `to enable semantic search over past agent actions and conversation history. ` +
            `Embedding API calls will be made using your configured provider key.`,
            "Enable",
            "Cancel",
          );
          if (choice !== "Enable") {
            s.agentMemory = { ...s.agentMemory, enabled: false };
            this._writeSettings(s);
            await this._sendSettingsToWebview();
            return true;
          }
          this._initMemoryIndex();
        } else if (!enabled) {
          this._disposeMemoryIndex();
        }
        this._sessions.invalidate();
        await this._sendSettingsToWebview();
        return true;
      }

      case "get_memory_stats": {
        const stats = this._memoryIndex?.stats ?? { toolCalls: 0, chunks: 0, memories: 0, total: 0 };
        this._post({ type: "memory_stats", stats });
        return true;
      }

    }
    // Not a message this handler owns — let the caller keep looking.
    return false;
  }

  /** Write one provider setting. A change made during a run takes effect when the run ends. */
  private async _applyProviderSetting(update: SettingUpdate, msg: Record<string, unknown>): Promise<void> {
    const provider = msg.provider as ProviderName | undefined;
    if (!this._isValidProvider(provider)) return;
    const settings = this._readSettings();
    const current = this._providerSettings(provider, settings);
    const change = update(msg, { current, subscription: this._usesPlan(provider, settings) });
    if (!change) return;
    if (change instanceof RejectedSetting) {
      // The webview has already shown the value as saved, so send back what is really stored.
      void vscode.window.showWarningMessage(`Blacksite: ${change.message}`);
      await this._sendSettingsToWebview();
      return;
    }
    settings.providerSettings[provider] = { ...current, ...change };
    this._writeSettings(settings);
    this._sessions.invalidate();
  }

  /** Changes how a provider is paid for. False when nothing changed. */
  private async _setAuthMode(provider: "openai" | "gemini", mode: "apiKey" | "chatgpt" | "google"): Promise<boolean> {
    if (this._runner.busy) {
      void vscode.window.showInformationMessage("Stop the active request before changing how you sign in.");
      return false;
    }
    const settings = this._readSettings();
    const previous = this._providerSettings(provider, settings);
    if ((previous.authMode ?? "apiKey") === mode) return false;
    // The two sign-in modes have separate catalogs, so the API-key model is set aside while a plan
    // is active and restored on the way back — resetting it to the default could silently move
    // someone onto a materially pricier model.
    settings.providerSettings[provider] = mode === "apiKey"
      ? { ...previous, authMode: mode, apiKeyModel: undefined, model: previous.apiKeyModel?.trim() || PROVIDER_DEFAULTS[provider].model }
      : { ...previous, authMode: mode, apiKeyModel: previous.model, model: "" };
    this._writeSettings(settings);
    this._modelCache.delete(provider);
    this._modelFetchInFlight.delete(provider);
    this._sessions.invalidate();
    await this._sendSettingsToWebview();
    return true;
  }

  /**
   * Credential and subagent-configuration messages: API keys per provider, the Bedrock and
   * OpenRouter connection settings, and the delegated-subagent provider/profile roster.
   *
   * Kept apart from _onSettingsMessage because these write to SecretStorage rather than the
   * settings document, and that boundary is worth being able to see in one screen.
   */
  private async _onCredentialMessage(type: string, msg: Record<string, unknown>): Promise<boolean> {
    switch (type) {
      case "set_openai_auth_mode":
        if (msg.mode !== "apiKey" && msg.mode !== "chatgpt") return true;
        if (await this._setAuthMode("openai", msg.mode) && msg.mode === "chatgpt") await this._chatGptService().refresh();
        return true;
      case "set_gemini_auth_mode":
        if (msg.mode !== "apiKey" && msg.mode !== "google") return true;
        if (await this._setAuthMode("gemini", msg.mode) && msg.mode === "google") await this._antigravityService().refresh();
        return true;
      case "antigravity_account": {
        const service = this._antigravityService();
        if (msg.action === "login") await service.signIn();
        else if (msg.action === "cancel") service.cancelSignIn();
        else if (msg.action === "refresh") await service.refresh();
        else if (msg.action === "install") this._installAntigravity();
        else if (msg.action === "logout") {
          const choice = await vscode.window.showWarningMessage(
            "Sign Antigravity out of your Google account?",
            { modal: true, detail: "Blacksite uses Antigravity's own sign-in, so this also signs out Antigravity CLI on this computer." },
            "Sign out",
          );
          if (choice !== "Sign out") return true;
          if (service.busy) this._runner.cancel();
          await service.signOut();
          this._modelCache.delete("gemini");
        }
        return true;
      }
      case "chatgpt_account": {
        const service = this._chatGptService();
        try {
          if (msg.action === "login") await service.login();
          else if (msg.action === "cancel") await service.cancelLogin();
          else if (msg.action === "logout") {
            this._runner.cancel();
            await service.logout();
            this._sessions.invalidate();
            this._modelCache.delete("openai");
          } else if (msg.action === "refresh") await service.refresh();
        } catch (error) {
          this._post({ type: "chatgpt_state", state: { ...service.state, error: error instanceof Error ? error.message : String(error) } });
        }
        return true;
      }
      case "set_api_key": {
        const provider = String(msg.provider ?? "");
        if (!provider) break;
        const key = await this._secrets.promptForApiKey(provider);
        if (key) {
          const keyStatus = await this._secrets.getProviderStatus();
          this._post({ type: "key_status_update", keyStatus });
          // Auto-fetch models for this provider now that we have a key
          if (this._isValidProvider(provider as ProviderName)) {
            void this._fetchAndSendModels(provider as ProviderName, key);
          }
        }
        return true;
      }

      case "clear_api_key": {
        const provider = String(msg.provider ?? "");
        if (!provider) break;
        await this._secrets.deleteApiKey(provider);
        this._modelCache.delete(provider as ProviderName);
        const keyStatus = await this._secrets.getProviderStatus();
        this._post({ type: "key_status_update", keyStatus });
        return true;
      }

      // ── Bedrock API mode toggle ───────────────────────────────────────────────
      case "set_bedrock_api": {
        const api = msg.api as "converse" | "mantle" | undefined;
        if (api !== "converse" && api !== "mantle") break;
        const s = this._readSettings();
        // The segmented control fires for the option that is already selected too; re-applying
        // it would throw away an explicitly picked model for the mode's default.
        if (normalizeBedrockApi(s.bedrockApi) === api) return true;
        s.bedrockApi = api;
        // Reset the bedrock model to the appropriate default for the selected mode
        const currentBedrock = this._providerSettings("bedrock", s);
        s.providerSettings["bedrock"] = { ...currentBedrock, model: defaultBedrockModel(api, { latest: s.bedrockLatestDefaultModel !== false }) };
        this._writeSettings(s);
        this._sessions.invalidate();
        await this._syncVisibleSettingsToConfig(s);
        // Re-fetch model list for the newly selected mode
        void this._fetchAndSendModels("bedrock");
        await this._sendSettingsToWebview();
        return true;
      }

      // ── OpenRouter config ─────────────────────────────────────────────────────
      case "set_openrouter_config": {
        const s = this._readSettings();
        const parseStringArray = (v: unknown): string[] | undefined => {
          if (!Array.isArray(v)) return undefined;
          const arr = v.map((x) => String(x).trim()).filter(Boolean);
          return arr.length > 0 ? arr : undefined;
        };
        const VALID_SORTS: ReadonlySet<string> = new Set(["price", "throughput", "latency"]);
        const VALID_DATA_COLLECTION: ReadonlySet<string> = new Set(["allow", "deny"]);
        const next: OpenRouterConfig = { ...s.openrouterConfig };
        // Null clears a field. The message channel drops one that is undefined.
        if (msg.httpReferer !== undefined) next.httpReferer = String(msg.httpReferer ?? "").trim() || undefined;
        if (msg.xTitle !== undefined) next.xTitle = String(msg.xTitle ?? "").trim() || undefined;
        if (msg.fallbackModels !== undefined) next.fallbackModels = parseStringArray(msg.fallbackModels);
        if (msg.providerOrder !== undefined) next.providerOrder = parseStringArray(msg.providerOrder);
        if (msg.allowFallbacks !== undefined) next.allowFallbacks = Boolean(msg.allowFallbacks);
        if (msg.dataCollection !== undefined) {
          next.dataCollection = typeof msg.dataCollection === "string" && VALID_DATA_COLLECTION.has(msg.dataCollection)
            ? (msg.dataCollection as "allow" | "deny") : undefined;
        }
        if (msg.zdr !== undefined) next.zdr = msg.zdr === true || undefined;
        if (msg.sort !== undefined) {
          next.sort = typeof msg.sort === "string" && VALID_SORTS.has(msg.sort)
            ? (msg.sort as "price" | "throughput" | "latency") : undefined;
        }
        s.openrouterConfig = next;
        this._writeSettings(s);
        this._sessions.invalidate();
        return true;
      }

      // ── Subagent settings ─────────────────────────────────────────────────────
      case "set_subagent_provider": {
        const s = this._readSettings();
        const sp = msg.provider as ProviderName | undefined;
        const sm = msg.model != null ? String(msg.model).trim() || undefined : undefined;
        s.subagent = { ...s.subagent, profiles: s.subagent?.profiles ?? [], provider: sp, model: sm };
        this._writeSettings(s);
        this._sessions.invalidate();
        return true;
      }

      case "set_subagent_max_concurrent": {
        const n = Number(msg.maxConcurrent);
        if (isNaN(n) || n < 1) break;
        const s = this._readSettings();
        s.subagent = { ...s.subagent, profiles: s.subagent?.profiles ?? [], maxConcurrent: Math.min(Math.max(1, n), 8) };
        this._writeSettings(s);
        return true;
      }

      case "upsert_subagent_profile": {
        const profile = msg.profile as SubagentProfile | undefined;
        if (!profile?.id || !profile.name) break;
        if (profile.builtin) break; // cannot overwrite builtins via this path
        const s = this._readSettings();
        const existing = (s.subagent?.profiles ?? []).findIndex((p) => p.id === profile.id);
        const now = new Date().toISOString();
        const updated: SubagentProfile = { ...profile, updatedAt: now, createdAt: profile.createdAt ?? now };
        if (existing >= 0) {
          const profiles = [...(s.subagent?.profiles ?? [])];
          profiles[existing] = updated;
          s.subagent = { ...s.subagent, profiles, provider: s.subagent?.provider, model: s.subagent?.model };
        } else {
          s.subagent = { ...s.subagent, profiles: [...(s.subagent?.profiles ?? []), updated], provider: s.subagent?.provider, model: s.subagent?.model };
        }
        this._writeSettings(s);
        await this._sendSettingsToWebview();
        return true;
      }

      case "delete_subagent_profile": {
        const profileId = String(msg.profileId ?? "").trim();
        if (!profileId) break;
        const s = this._readSettings();
        // Guard: never delete builtins
        const profiles = mergeBuiltinSubagentProfiles(s.subagent?.profiles);
        const target = profiles.find((p) => p.id === profileId);
        if (!target || target.builtin) break;
        s.subagent = { ...s.subagent, profiles: (s.subagent?.profiles ?? []).filter((p) => p.id !== profileId), provider: s.subagent?.provider, model: s.subagent?.model };
        this._writeSettings(s);
        await this._sendSettingsToWebview();
        return true;
      }
    }
    // Not a message this handler owns — let the caller keep looking.
    return false;
  }

  // ── Agent send ────────────────────────────────────────────────────────────────

  /**
   * Resolve the current AgentSession, creating (and resuming, if applicable) one if
   * none exists yet. Shared by _handleSend and the attach-file handlers, so a file
   * attached before the first message and a message sent first both land in the same
   * session/sessionId — there is only one code path that mints/resumes a session.
   */
  /** The session lanes started outside a chat turn are attributed to. Falls back to the last
   *  active session so a loop started before the user has sent anything still lands somewhere
   *  coherent rather than inventing an id nothing else knows. */
  currentSessionId(): string | undefined {
    return this._currentConversationId();
  }

  /** A historical conversation can be staged before an AgentSession exists. */
  private _currentConversationId(): string | undefined {
    return this._session?.sessionId
      ?? this._restoredSessionState?.sessionId
      ?? this._sessionStore.loadActive()?.sessionId;
  }

  private async _ensureSession(): Promise<AgentSession | null> {
    if (this._session) return this._session;
    this._sessionOpening ??= this._openSession().finally(() => { this._sessionOpening = undefined; });
    return this._sessionOpening;
  }

  /** Build a session from the current settings and make it the live one. */
  private async _startSession(apiKey: string): Promise<AgentSession> {
    const generation = this._sessions.generation;
    return this._sessions.adopt(await this._createSession(apiKey), generation);
  }

  private async _openSession(): Promise<AgentSession | null> {
    let session: AgentSession | null = null;
    try {
      // Again if settings changed while it was being built, so a turn never starts on settings the
      // user has already replaced. Bounded: the last build is used as it is.
      for (let attempt = 0; attempt < 3 && (!session || this._sessions.stale); attempt++) {
        const settings = this._readSettings();
        const apiKey = await this._chatCredential(settings.provider);
        if (!apiKey) {
          this._postRunError(`No API key for ${settings.provider}. Set it in Settings.`);
          return null;
        }
        session = await this._startSession(apiKey);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this._postRunError(message);
      return null;
    }
    if (!session) return null;
    // Restore from the queued state, or fall back to the persisted active session so a
    // settings change mid-conversation (which rebuilds the session) never loses context.
    const restore = pickRestoreState(this._restoredSessionState, this._sessionStore.loadActive());
    if (restore) {
      this._restoreSessionFromState(session, restore.messages, restore, restore.sessionId);
      this._restoredSessionState = null;
      this._postSessionRuntimeState();
    }
    return session;
  }

  /** Every user message resets the plan-continuation budget: it is the only unambiguous
   *  evidence that a human is still engaged, which is exactly what the budget requires. */
  private _notePlanContinuationUserTurn(): void {
    this._planContinuation?.noteUserMessage();
  }

  private async _handleSend(
    content: string,
    context?: { text?: string; label?: string },
    mentions: string[] = [],
    attachmentIds: string[] = [],
    requestMode: RequestMode = "auto",
  ): Promise<void> {
    const session = await this._ensureSession();
    if (!session) return;

    const spendBlock = this._spendCeilingMessage();
    if (spendBlock) {
      this._postRunError(spendBlock);
      this._postSessionRuntimeState();
      return;
    }

    this._notePlanContinuationUserTurn();

    const settings  = this._readSettings();
    const pSettings = this._providerSettings(settings.provider, settings);
    const { fullContent, media, withheld, attachmentDocumentIds, attachmentNames } = await this._attachments.compose(session, content, context, mentions, attachmentIds);

    this._persistConversationLog(session, "user", fullContent, {
      title: content.trim() || attachmentNames.join(", "),
      provider: settings.provider,
      model: pSettings.model,
      attachmentDocumentIds,
    });

    await this._continueSend(fullContent, {
      inputChars: fullContent.length,
      promptPreview: content,
      mentionCount: mentions.length,
      contextLabel: context?.label,
    }, media, {
      requestMode,
      // The words the user typed, apart from the mentions, context and attachment notes folded in
      // above — the reviewers that judge intent read these (see AgentSession.send).
      userText: content.trim() || (attachmentNames.length ? `(sent attachments: ${attachmentNames.join(", ")})` : ""),
      withheldImages: withheld || undefined,
    });
  }

  /**
   * A message sent while a run is going: delivered to the agent at its next step instead of
   * waiting for the run to end (AgentSession.enqueueSteer). It carries the same mentions,
   * attachments and context a normal send does. With no run in progress it is a normal send.
   */
  private async _handleSteer(
    steerId: string,
    content: string,
    context: { text?: string; label?: string } | undefined,
    mentions: string[],
    attachmentIds: string[],
    requestMode: RequestMode,
  ): Promise<void> {
    const session = this._session;
    if (!session || !this._liveTurnId) {
      this._post({ type: "steer_state", ids: [steerId], state: "sent_as_turn" });
      await this._handleSend(content, context, mentions, attachmentIds, requestMode);
      return;
    }
    const { fullContent, media, attachmentNames } = await this._attachments.compose(session, content, context, mentions, attachmentIds);
    // Composing can await (attachments, transcription); the run may have ended meanwhile.
    if (!this._liveTurnId || this._session !== session) {
      this._post({ type: "steer_state", ids: [steerId], state: "sent_as_turn" });
      await this._continueSteersAsTurn(session, [{ id: steerId, text: fullContent, media, userText: content.trim() }]);
      return;
    }
    const userText = content.trim() || (attachmentNames.length ? `(sent attachments: ${attachmentNames.join(", ")})` : "");
    this._steerLog.set(steerId, fullContent);
    session.enqueueSteer({ id: steerId, text: fullContent, media, userText });
    this._post({ type: "steer_state", ids: [steerId], state: "queued" });
  }

  /** Steers the agent has now read: record them in the conversation log and tell the webview. */
  private _onSteersDelivered(ids: string[]): void {
    const session = this._session;
    if (session) {
      const settings = this._readSettings();
      const model = this._providerSettings(settings.provider, settings).model;
      for (const id of ids) {
        const text = this._steerLog.get(id);
        if (text) this._persistConversationLog(session, "user", text, { provider: settings.provider, model });
      }
    }
    for (const id of ids) this._steerLog.delete(id);
    this._post({ type: "steer_state", ids, state: "delivered" });
  }

  /** Send steers the run ended without reading as one new turn, so nothing the user typed is lost. */
  private async _continueSteersAsTurn(session: AgentSession, steers: SteerMessage[]): Promise<void> {
    // The user left this conversation (new chat, another one opened): its messages end with it.
    if (steers.length === 0 || this._sessions.isAbandoned(session)) return;
    const spendBlock = this._spendCeilingMessage();
    if (spendBlock) {
      for (const steer of steers) this._steerLog.delete(steer.id);
      this._post({ type: "steer_state", ids: steers.map((steer) => steer.id), state: "returned" });
      this._postRunError(spendBlock);
      return;
    }
    const settings = this._readSettings();
    const model = this._providerSettings(settings.provider, settings).model;
    const text = steers.map((steer) => steer.text).join("\n\n");
    const media = steers.flatMap((steer) => steer.media ?? []);
    for (const steer of steers) this._steerLog.delete(steer.id);
    this._persistConversationLog(session, "user", text, { provider: settings.provider, model });
    const typed = steers.map((steer) => steer.userText ?? "").filter(Boolean).join("\n\n");
    await this._continueSend(text, { inputChars: text.length, promptPreview: typed || text, mentionCount: 0 }, media.length ? media : undefined, { userText: typed });
  }

  private async _continueSend(
    content: string,
    meta?: { inputChars: number; promptPreview: string; mentionCount: number; contextLabel?: string },
    media?: MediaBlock[],
    request?: { requestMode?: RequestMode; preserveRequestMode?: boolean; userText?: string; withheldImages?: number; origin?: TurnOrigin; seam?: string },
  ): Promise<void> {
    const session = await this._ensureSession();
    if (!session) return;
    for (let live = this._liveTurn; live; live = this._liveTurn) {
      if (live.session === session) {
        this._joinLiveTurn(session, content, media, request);
        return;
      }
      // The run belongs to a conversation the user has left, and leaving it cancelled it. Wait for
      // it to wind down rather than refusing the first message of the new one.
      await live.done;
    }
    let wound!: () => void;
    this._liveTurn = { session, done: new Promise<void>((resolve) => { wound = resolve; }) };
    let next: (() => void) | undefined;
    try {
      next = await this._runTurn(session, content, meta, media, request);
    } finally {
      this._liveTurn = undefined;
      this._sessions.settle();
      wound();
    }
    // Whatever comes next starts a turn of its own, so only once this one no longer counts as live.
    next?.();
  }

  /** A turn was asked for while this conversation's run is still going. What the user said joins
   *  the run; a turn the harness wanted to start is not needed, because one is already running. */
  private _joinLiveTurn(
    session: AgentSession,
    content: string,
    media: MediaBlock[] | undefined,
    request: { userText?: string; origin?: TurnOrigin } | undefined,
  ): void {
    if (request?.userText === undefined && (request?.origin ?? "user") !== "user") {
      console.warn(`[Blacksite] ignored a ${request?.origin} turn: a run is already in progress`);
      return;
    }
    const id = `join_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this._steerLog.set(id, content);
    session.enqueueSteer({ id, text: content, media, userText: request?.userText ?? "" });
  }

  /** Run one turn to its end. Returns what should follow it, for the caller to start once the turn
   *  has been closed. */
  private async _runTurn(
    session: AgentSession,
    content: string,
    meta?: { inputChars: number; promptPreview: string; mentionCount: number; contextLabel?: string },
    media?: MediaBlock[],
    request?: { requestMode?: RequestMode; preserveRequestMode?: boolean; userText?: string; withheldImages?: number; origin?: TurnOrigin; seam?: string },
  ): Promise<(() => void) | undefined> {
    const origin: TurnOrigin = request?.origin ?? "user";
    const turnId = `turn_${Date.now()}`;
    const summary: TurnSummary = {
      stopReason: "",
      text: "",
      toolCalls: 0,
      approvalPending: false,
      questionPending: false,
      errored: false,
      iterations: 0,
    };

    // Before anything in this turn runs: the journal position and the conversation as they are now.
    this._rewind.add({
      turnId,
      sessionId: session.sessionId,
      journalSeq: this._editDiffs.sequence,
      snapshot: session.captureRewindSnapshot(),
      userText: meta?.promptPreview ?? content,
      createdAt: Date.now(),
      untracked: [],
    });
    // `origin` and `seam` let the transcript show why a turn began when the user did not start it.
    this._post({ type: "stream_start", id: turnId, origin, ...(request?.seam ? { seam: request.seam } : {}) });
    this._postSessionRuntimeState();
    this._logger.turnStart(turnId, meta);
    this._liveTurnId = turnId;
    this.runs.service?.noteTurnStart(turnId, origin);

    let turnError: string | undefined;
    // Files this turn changed, with line counts, for the map's change log (see change-log.ts).
    const changed = new Map<string, { additions: number; deletions: number }>();
    const noteChanges = (diffs: readonly ToolDiffSummary[] | undefined): void => {
      for (const diff of diffs ?? []) {
        const entry = changed.get(diff.path) ?? { additions: 0, deletions: 0 };
        entry.additions += diff.additions;
        entry.deletions += diff.deletions;
        changed.set(diff.path, entry);
      }
    };
    let persistedAtEnd = false;
    try {
      await this._runner.runWithProgress(
        session,
        content,
        (event: AgentEvent) => {
          if (event.type === "tool_call_result" && event.ok) noteChanges(event.diffs);
          else if (event.type === "subagent_lane_event" && event.event.type === "tool_call_result" && event.event.ok) noteChanges(event.event.diffs);
          if (event.type === "text_delta") summary.text += event.text;
          // The deltas accumulated so far came from a generation that failed and is being
          // retried — drop them, or the summary reports the dead partial concatenated with the
          // successful retry.
          else if (event.type === "turn_reset") summary.text = "";
          else if (event.type === "tool_call_start") summary.toolCalls += 1;
          else if (event.type === "approval_pending") summary.approvalPending = true;
          else if (event.type === "question_card_pending") summary.questionPending = true;
          else if (event.type === "turn_complete") { summary.stopReason = event.stopReason; summary.iterations = event.iterations; }
          else if (event.type === "error") summary.errored = true;
          if (event.type === "tool_call_result" && !event.ok) summary.lastFailure = { tool: event.toolName, error: event.summary };
          /* Save the conversation, final reply included, before the webview is told the turn has
             ended. Drawing the finished reply is the heaviest thing the panel does, and if the
             window dies doing it, this save is what the next window restores from. */
          if (event.type === "turn_complete") persistedAtEnd = this._persistSessionSafely(session, turnId);
          this.runs.observe(event);
          this._handleAgentEvent(event, turnId);
        },
        { media, requestMode: request?.requestMode, preserveRequestMode: request?.preserveRequestMode, userText: request?.userText, withheldImages: request?.withheldImages, origin },
      );
    } catch (err) {
      // Safety net: covers (a) isRunning guard throw, (b) any unhandled rejection
      // that escaped send()'s own try/catch. Without this the webview stays frozen.
      const message = err instanceof Error ? err.message : String(err);
      turnError = message;
      summary.errored = true;
      this._postRunError(message, { id: turnId });
    }

    // A gate still open here belongs to a run that ended while waiting. Read before the bookkeeping
    // below expires it, because "was something ever pending" is not "is something still pending".
    const gatesOpenAtEnd = this._liveGates.size > 0;

    if (!turnError && !summary.stopReason) {
      turnError = "Agent exited without a terminal turn_complete event.";
      this._postRunError(turnError, { id: turnId });
    } else if (!turnError && (summary.stopReason === "error" || summary.stopReason === "protocol_violation" || summary.stopReason === "cancelled")) {
      turnError = `Terminal stop: ${summary.stopReason}`;
    }

    // Best-effort bookkeeping only from here on (logging, session/history persistence) — none
    // of it should be able to leave the turn "stuck." Previously this ran outside any try/catch,
    // so a persistence failure (a Memento/fs write throwing on disk-full, a permission error, a
    // circular-ref in JSON.stringify) rejected `_continueSend`'s own promise. The awaited caller
    // (_handleSend) propagates that safely, but the checkpoint-resume path calls this via a bare
    // `void this._continueSend(...)` fired from a raw setTimeout with no .catch anywhere in the
    // chain back to it — an unhandled rejection there can crash the whole extension host, and
    // even on the awaited path `_liveTurnId` would be left set forever, freezing the send button.
    try {
      this._logger.turnEnd(turnId, !turnError, turnError);
      // Already saved at turn_complete; nothing the conversation holds changes after that.
      if (!persistedAtEnd) this._persistSession(session);
      const logSettings = this._readSettings();
      const logPSettings = this._providerSettings(logSettings.provider, logSettings);
      /* A turn that failed before writing anything still records why: an empty assistant row with
         stop_reason "error" told anyone reading the conversation log nothing about what went wrong. */
      const loggedText = summary.text.trim() || !turnError ? summary.text : `[error] ${turnError}`;
      this._persistConversationLog(session, "assistant", loggedText, {
        provider: logSettings.provider,
        model: logPSettings.model,
        stopReason: summary.stopReason || (turnError ? "error" : undefined),
      });
      if (changed.size > 0) {
        this._changeLog?.record({
          sessionId: session.sessionId,
          request: meta?.promptPreview ?? content,
          files: [...changed].map(([file, counts]) => ({ path: file, ...counts })),
        });
      }
    } catch (err) {
      this._post({ type: "stream_diagnostic", id: turnId, level: "warn", message: `Post-turn bookkeeping failed (session/log persistence): ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      this._postSessionRuntimeState();
      /* Output of a call that never reported a result (the run died mid-command). */
      this._flushToolOutput();
      this._toolOutput.clear();
      this._liveTurnId = undefined;
      this._finishedUnseen = !this._viewReady;
      this._postRewindPoints();
      // The turn is over, so nothing can consume an answer any more. Normally every gate has
      // already resolved (the agent blocks on them), but a run that died mid-gate would
      // otherwise leave an entry that replays onto every future webview reconnect.
      if (this._liveGates.size > 0) this._expireAllGates("The run ended before this was answered.");
    }

    /* The run's own account of the turn, and the note the next turn will read about where this
       one stopped. Kept apart from the bookkeeping above so a failure there cannot skip it. */
    try {
      this.runs.settleTurn(session, turnId, summary, turnError, changed);
    } catch (err) {
      console.warn("[Blacksite] plan run bookkeeping failed:", err instanceof Error ? err.message : String(err));
    }

    /* Messages typed while the run was finishing, which it ended without reading. A stopped run
       gives them back to the composer: the user stopped the agent and should decide whether to
       send them. Otherwise they become the next turn, and the plan conductor waits — the user
       has just spoken. */
    const leftover = session.takePendingSteers();
    if (leftover.length > 0) {
      if (summary.stopReason === "cancelled" || summary.errored || turnError) {
        for (const steer of leftover) this._steerLog.delete(steer.id);
        this._post({ type: "steer_state", ids: leftover.map((steer) => steer.id), state: "returned" });
      } else {
        this._post({ type: "steer_state", ids: leftover.map((steer) => steer.id), state: "sent_as_turn" });
        return () => {
          void this._continueSteersAsTurn(session, leftover).catch((err: unknown) => {
            this._postRunError(`Could not send your message: ${err instanceof Error ? err.message : String(err)}`);
          });
        };
      }
    }

    /* Deliberately not awaited by the caller: its promise resolving is what tells the webview the
       turn is done, and a continuation can take as long as a model call needs. A run in a
       conversation the user has left has nothing to continue. */
    if (this._sessions.isAbandoned(session)) return undefined;
    return () => { void this._maybeContinuePlan(session, summary, turnError, gatesOpenAtEnd); };
  }

  /** Hand a settled turn to the plan conductor, if one is configured. Never throws. */
  private async _maybeContinuePlan(
    session: AgentSession,
    summary: { text: string; stopReason: string; errored: boolean },
    turnError: string | undefined,
    awaitingUser: boolean,
  ): Promise<void> {
    // Before the conductor decides, so a run that is going in circles is flagged in its digest.
    this._forwardProgressSignals(session);
    if (!this._planContinuation) return;
    try {
      await this._planContinuation.afterTurn({
        stopReason: summary.stopReason,
        errored: summary.errored || !!turnError,
        // Still waiting on the user, not "was asked something at some point and has since answered".
        awaitingUser,
        lastMessage: summary.text,
      });
    } catch (error) {
      // A continuation failing must never disturb the turn that just finished successfully.
      console.warn("[Blacksite] plan continuation failed:", error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Offer a one-click install when a tool call failed because the executable is missing.
   *
   * The install command is *prefilled* into a terminal rather than executed: these are
   * system-wide, often privileged installs, and the user should see exactly what is about
   * to run and press Enter themselves. That is still the fast path — no hunting for the
   * right package name — while keeping the decision theirs.
   *
   * Deduped for the lifetime of the view: a run that calls npm five times must not stack
   * five identical prompts, and a user who dismissed the offer should not be re-asked.
   */
  private _offerMissingCommandInstall(result: unknown): void {
    if (!result || typeof result !== "object") return;
    const hint = (result as { missingCommand?: InstallHint }).missingCommand;
    if (!hint?.command || this._offeredInstalls.has(hint.command)) return;
    // Something installed already does the job (`python3` for `python`): nothing to install.
    if (hint.alternative?.certain) return;

    // The guided setup covers the common toolchains: it checks what is installed and what the
    // project asks for, previews everything, and runs in a terminal the user starts with Y.
    const toolchain = toolchainForCommand(hint.command);
    const actions = [...(toolchain ? ["Set up…"] : []), ...hint.options.map((option) => `Install with ${option.manager}`)];
    if (hint.docsUrl) actions.push("Open install page");
    // Nothing actionable to offer for a tool we don't recognise — a button-less toast would
    // be pure noise on top of the transcript diagnostic, which already reports the same thing
    // in the place the user is looking. Deliberately not marked as offered, so a later run
    // that *can* offer something still gets the chance.
    if (!actions.length) return;

    this._offeredInstalls.add(hint.command);

    void vscode.window.showWarningMessage(
      `Blacksite: \`${hint.command}\` is not installed, so the agent could not run it. ${hint.summary}.`,
      ...actions,
    ).then((choice) => {
      if (!choice) return;
      if (choice === "Set up…" && toolchain) {
        void this.openProjectSetup({ toolchain });
        return;
      }
      if (choice === "Open install page" && hint.docsUrl) {
        void vscode.env.openExternal(vscode.Uri.parse(hint.docsUrl));
        return;
      }
      const option = hint.options.find((candidate) => `Install with ${candidate.manager}` === choice);
      if (!option) return;
      const terminal = vscode.window.createTerminal(`Install ${hint.command}`);
      terminal.show();
      // `false` = do not append a newline: the command lands ready to run, and the user
      // presses Enter. See the method comment — consent is the point.
      terminal.sendText(option.command, false);
    });
  }

  /** Hold a running command's output for the next flush. Output arriving outside a live turn
   *  has no transcript row to land in and is dropped. */
  private _queueToolOutput(event: ToolOutputEvent, lane?: { laneId: string; parentToolCallId: string }): void {
    const turnId = this._liveTurnId;
    if (!turnId || !event.text) return;
    const key = `${lane?.laneId ?? ""}\u0000${event.toolCallId}`;
    let entry = this._toolOutput.get(key);
    if (!entry) {
      entry = { turnId, toolCallId: event.toolCallId, lane, chunks: [], sent: 0, capped: false, cappedPosted: false };
      this._toolOutput.set(key, entry);
    }
    if (entry.capped) return;
    const room = TOOL_OUTPUT_LIVE_CAP - entry.sent;
    const text = event.text.length > room ? event.text.slice(0, room) : event.text;
    entry.sent += text.length;
    if (entry.sent >= TOOL_OUTPUT_LIVE_CAP) entry.capped = true;
    const last = entry.chunks[entry.chunks.length - 1];
    if (last && last.stream === event.stream) last.text += text;
    else entry.chunks.push({ stream: event.stream, text });
    this._toolOutputTimer ??= setTimeout(() => {
      this._toolOutputTimer = undefined;
      this._flushToolOutput();
    }, TOOL_OUTPUT_FLUSH_MS);
  }

  /** Post held output. With a tool call named, flush just that call and forget it — its result
   *  is about to be posted, and the output has to land first. */
  private _flushToolOutput(only?: { toolCallId: string; laneId?: string }): void {
    for (const [key, entry] of this._toolOutput) {
      if (only && (entry.toolCallId !== only.toolCallId || (entry.lane?.laneId ?? "") !== (only.laneId ?? ""))) continue;
      const announceCap = entry.capped && !entry.cappedPosted;
      if (entry.chunks.length > 0 || announceCap) {
        this._post({
          type: "stream_tool_output",
          id: entry.turnId,
          toolCallId: entry.toolCallId,
          chunks: entry.chunks,
          ...(announceCap ? { capped: true } : {}),
          ...(entry.lane ?? {}),
        });
        entry.chunks = [];
        if (announceCap) entry.cappedPosted = true;
      }
      if (only) this._toolOutput.delete(key);
    }
  }

  private _postStreamEvent(
    turnId: string,
    event: BaseAgentEvent,
    lane?: { laneId: string; parentToolCallId: string },
  ): void {
    const laneMeta = lane ? { laneId: lane.laneId, parentToolCallId: lane.parentToolCallId } : {};
    if (event.type === "tool_call_start") this._rewind.recordUntracked(turnId, untrackedEffect(event.toolName, event.input));
    if (event.type === "tool_call_result" && event.untracked) this._rewind.recordUntracked(turnId, event.untracked);
    if (event.type === "tool_call_result") this._flushToolOutput({ toolCallId: event.toolCallId, laneId: lane?.laneId });
    switch (event.type) {
      case "provider_activity":
        this._post({
          type: "stream_provider_activity",
          id: turnId,
          phase: event.background ? "background" : event.phase,
          message: event.message,
          ...(event.outage ? { outage: true, retryAt: event.retryAt } : {}),
          ...laneMeta,
        });
        break;
      case "text_delta":
        this._post({ type: "stream_delta", id: turnId, text: event.text, ...laneMeta });
        break;
      case "thinking_delta":
        this._post({ type: "stream_thinking", id: turnId, text: event.text, ...laneMeta });
        break;
      case "turn_reset":
        // The generation behind the text streamed so far died and is being re-attempted. Clear
        // the live bubble, or the retry's output would render appended to a truncated prefix.
        this._post({ type: "stream_reset", id: turnId, reason: event.reason, ...laneMeta });
        break;
      case "usage_update": {
        const s  = this._readSettings();
        const ctxLen = lane ? undefined : (this._session?.runtimeState.contextLength ?? this._cachedContextLength(s.provider, this._providerSettings(s.provider, s).model));
        // Cost is estimated per usage event (not from an aggregate session total) because only
        // the provider/model active *at this call* is known here — the webview just accumulates
        // whatever costUsd arrives, which stays correct even if the user switches models mid-session.
        // serviceTier is the tier that actually served the turn (echoed by OpenAI), not the one
        // configured — a flex request downgraded to standard on a capacity miss must be costed
        // at standard rates, and a flex request that was honoured at half of them.
        // Priced under the provider and model that made the call: a lane may run on a different
        // provider or model than the chat, and the parent's price table would bill it wrongly.
        // A Google plan is not billed per token, and reports what is left of it by itself.
        const googlePlan = !lane && this._usesAntigravity(event.provider ?? s.provider, s);
        const cost = googlePlan ? undefined : this._priceUsage(event, lane ? "subagent" : "chat");
        const chatGpt = this._usesChatGpt(event.provider ?? s.provider, s);
        const subscription = this._usesPlan(event.provider ?? s.provider, s);
        this._post({
          type: "stream_usage", id: turnId, inputTokens: event.inputTokens, outputTokens: event.outputTokens,
          cacheReadTokens: event.cacheReadTokens, cacheWriteTokens: event.cacheWriteTokens, contextLength: ctxLen,
          costUsd: cost?.costUsd, costPartial: cost?.partial,
          ...(subscription ? { subscription } : {}), ...laneMeta,
        });
        // Post usage first: the webview accumulates this event, then the host runtime snapshot
        // confirms the same total. Reversing the order briefly double-counted the current call.
        this._recordSessionTokens(event);
        if (chatGpt) this._recordChatGptUsage(estimateChatGptCredits(event.model ?? this._providerSettings("openai", s).model, event, event.serviceTier));
        else if (!googlePlan) this._recordSessionSpend(turnId, cost);
        break;
      }
      case "runtime_state":
        if (!lane) this._postSessionRuntimeState(event.state);
        break;
      case "execution_diagnostic":
        this._post({ type: "stream_diagnostic", id: turnId, level: event.level, message: event.message, ...laneMeta });
        break;
      case "iteration_start":
        this._post({ type: "stream_iteration", id: turnId, iteration: event.iteration, ...laneMeta });
        break;
      case "tool_call_start":
        this._post({
          type: "stream_tool_call",
          id: turnId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          inputPreview: event.inputPreview,
          input: event.input,
          ...laneMeta,
        });
        break;
      case "tool_call_result":
        this._post({
          type: "stream_tool_result",
          id: turnId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          ok: event.ok,
          summary: event.summary,
          result: event.result,
          elapsedMs: event.elapsedMs,
          // Reviewable diffs for the files this call changed. The webview only renders the
          // "open the diff" affordance for paths named here, so a row can never offer a diff
          // the host cannot actually produce.
          ...(event.diffs?.length ? { diffs: event.diffs } : {}),
          ...laneMeta,
        });
        // The agent asked for a tool this machine does not have. Offer the install right
        // here rather than leaving the user to read it out of a failed tool card — this is
        // the one failure the user, not the agent, has to clear before the run can continue.
        this._offerMissingCommandInstall(event.result);
        break;
      case "background_started":
        this._post({ type: "stream_tool_background", id: turnId, toolCallId: event.toolCallId, purpose: event.purpose, ...laneMeta });
        break;
      case "approval_pending": {
        const payload = {
          type: "stream_approval_pending",
          id: turnId,
          toolCallId: event.toolCallId,
          description: event.description,
          tier: event.tier,
          unrecognizedCommand: event.unrecognizedCommand,
          ...(event.irreversible ? { irreversible: true } : {}),
          ...(event.similar ? { similar: event.similar } : {}),
          ...(event.rule ? { rule: event.rule } : {}),
          ...(event.only ? { only: event.only } : {}),
          ...laneMeta,
        };
        this._liveGates.set(event.toolCallId, { kind: "approval", payload });
        this._post(payload);
        break;
      }
      case "approval_result":
        this._liveGates.delete(event.toolCallId);
        // A queued gate's card was already closed with the reason; a "denied" on top would be false.
        if (event.deferred) break;
        this._post({
          type: "stream_approval_result",
          id: turnId,
          toolCallId: event.toolCallId,
          granted: event.granted,
          decision: event.decision,
          ...laneMeta,
        });
        break;
      case "approval_review":
        this._post({
          type: "stream_approval_review",
          id: turnId,
          toolCallId: event.toolCallId,
          verdict: event.verdict,
          reason: event.reason,
          ...laneMeta,
        });
        break;
      case "question_card_pending": {
        const payload = {
          type: "stream_question_card",
          id: turnId,
          toolCallId: event.toolCallId,
          questions: event.questions,
          ...laneMeta,
        };
        this._liveGates.set(event.toolCallId, { kind: "question", payload });
        this._post(payload);
        break;
      }
      case "question_card_result":
        this._liveGates.delete(event.toolCallId);
        this._post({
          type: "stream_tool_result",
          id: turnId,
          toolCallId: event.toolCallId,
          toolName: "question_card",
          ok: true,
          summary: event.described.length === 1 ? event.described[0]! : `${event.described.length} answers`,
          result: { ok: true, answers: event.answers.map((answer, index) => (answer.declined ? { declined: true } : { text: event.described[index] })) },
          elapsedMs: 0,
          ...laneMeta,
        });
        break;
      case "turn_complete":
        this._post({ type: "stream_end", id: turnId, stopReason: event.stopReason, iterations: event.iterations, ...laneMeta });
        break;
      case "error":
        this._postRunError(event.message, { id: turnId, ...laneMeta });
        break;
    }
  }

  /** The one way a failed run is reported to the chat: what happened, and what to do about it. */
  private _postRunError(message: string, where: { id?: string; laneId?: string; parentToolCallId?: string } = {}): void {
    const settings = this._readSettings();
    const provider = (where.laneId && settings.subagent?.provider) || settings.provider;
    const problem = describeRunProblem(message, {
      provider,
      model: where.laneId ? this._subagentModel(settings, provider) : this._providerSettings(provider, settings).model,
      subscription: this._usesPlan(provider, settings),
    });
    this._post({ type: "stream_error", ...where, message, problem });
  }

  private _handleAgentEvent(event: AgentEvent, turnId: string): void {
    this._logger.logEvent(event);
    this._activityBus?.emitFromAgentEvent(event);
    this._pauReceiptBus?.emitFromAgentEvent(event);
    switch (event.type) {
      case "subagent_lane_start":
        this._post({
          type: "stream_subagent_lane_start",
          id: turnId,
          parentToolCallId: event.parentToolCallId,
          laneId: event.laneId,
          subRequestId: event.subRequestId,
          label: event.label,
          task: event.task,
          isFollowUp: event.isFollowUp,
          ...(event.budget ? { budget: { maxToolRounds: event.budget.maxToolRounds, maxRuntimeSeconds: event.budget.maxRuntimeSeconds } } : {}),
        });
        break;
      case "subagent_lane_event":
        this._postStreamEvent(turnId, event.event, {
          laneId: event.laneId,
          parentToolCallId: event.parentToolCallId,
        });
        break;
      case "subagent_lane_complete":
        this._post({
          type: "stream_subagent_lane_end",
          id: turnId,
          parentToolCallId: event.parentToolCallId,
          laneId: event.laneId,
          subRequestId: event.subRequestId,
          label: event.label,
          ok: event.ok,
          answer: event.answer,
          error: event.error,
          elapsedMs: event.elapsedMs,
          stopReason: event.stopReason,
          toolRounds: event.toolRounds,
          budget: event.budget,
        });
        break;
      case "steer_delivered":
        this._onSteersDelivered(event.ids);
        break;
      default:
        this._postStreamEvent(turnId, event);
        break;
    }
  }

  // ── Settings helpers ──────────────────────────────────────────────────────────

  private _readSettings(): ExtendedSettings {
    const cfgProvider = this._readCfgProvider();
    const cfgBedrockApi = this._readCfgBedrockApi();
    const stored = this._context.globalState.get<ExtendedSettings>(SETTINGS_KEY);
    // Check for legacy single-key settings and migrate
    if (!stored) {
      const legacyProvider = this._context.globalState.get<string>("blacksite.provider") as ProviderName | undefined;
      const legacyModel    = this._context.globalState.get<string>("blacksite.model");
      const provider = legacyProvider ?? cfgProvider;
      const s: ExtendedSettings = {
        provider,
        providerSettings: {},
        maxIterations: 40,
        disabledTools: [],
        agentMemory: { enabled: true },
        bedrockApi: cfgBedrockApi,
        bedrockLatestDefaultModel: this._readCfgBedrockLatestDefaultModel(),
      };
      if (legacyModel?.trim()) {
        s.providerSettings[provider] = { ...this._defaultProviderSettings(provider, s), model: legacyModel.trim() };
      }
      return s;
    }
    return {
      provider: this._isValidProvider(stored.provider) ? stored.provider : cfgProvider,
      providerSettings: stored.providerSettings ?? {},
      maxIterations: typeof stored.maxIterations === "number" && isFinite(stored.maxIterations) ? stored.maxIterations : 40,
      disabledTools: Array.isArray(stored.disabledTools) ? stored.disabledTools : [],
      compression: stored.compression,
      agentMemory: { ...stored.agentMemory, enabled: stored.agentMemory?.enabled ?? true },
      embedding: stored.embedding,
      visionFallback: stored.visionFallback,
      // Every handler writes back what this returns, so a field left out here is not just
      // unread — the next unrelated settings write erases it. (Dropping this one made the
      // "transcription off" switch revert and attached audio kept going to OpenAI.)
      audioTranscription: stored.audioTranscription,
      openrouterConfig: stored.openrouterConfig,
      subagent: stored.subagent,
      bedrockApi: normalizeBedrockApi(stored.bedrockApi ?? cfgBedrockApi),
      // Derived from VS Code settings on every read, never persisted: the setting is the source.
      bedrockLatestDefaultModel: this._readCfgBedrockLatestDefaultModel(),
      costGuardrails: stored.costGuardrails,
      communication: normalizeCommunication(stored.communication),
    };
  }

  private _writeSettings(s: ExtendedSettings): void {
    void this._context.globalState.update(SETTINGS_KEY, s).then(undefined, (error) => {
      console.warn("Blacksite: settings persistence failed", error);
    });
  }

  private _defaultProviderSettings(provider: ProviderName, s: ExtendedSettings): ProviderSettings {
    if (provider !== "bedrock") return PROVIDER_DEFAULTS[provider];
    return { ...PROVIDER_DEFAULTS.bedrock, model: defaultBedrockModel(s.bedrockApi, { latest: s.bedrockLatestDefaultModel !== false }) };
  }

  private _defaultModelsForProvider(provider: ProviderName, s: ExtendedSettings): ModelInfo[] {
    if (this._usesPlan(provider, s)) return [];
    if (provider !== "bedrock") return getFallbackModels(provider);
    return normalizeBedrockApi(s.bedrockApi) === "mantle"
      ? BEDROCK_MANTLE_MODELS
      : getFallbackModels("bedrock");
  }

  private _providerSettings(provider: ProviderName, s: ExtendedSettings): ProviderSettings {
    const defaults = this._defaultProviderSettings(provider, s);
    const merged = { ...defaults, ...s.providerSettings[provider] };
    if (!merged.model.trim()) merged.model = this._usesPlan(provider, s)
      ? (this._modelCache.get(provider)?.[0]?.id ?? "") : defaults.model;
    return merged;
  }

  /** Only include fields actually set, so an all-default config sends `undefined` (nothing on
   *  the wire) rather than an empty `{}` a routed request could read as "zero providers allowed". */
  private _openrouterProviderPreferences(settings: ExtendedSettings): OpenRouterProviderPreferences | undefined {
    const cfg = settings.openrouterConfig;
    if (!cfg) return undefined;
    const prefs: OpenRouterProviderPreferences = {};
    if (cfg.providerOrder?.length) prefs.order = cfg.providerOrder;
    if (cfg.allowFallbacks !== undefined) prefs.allowFallbacks = cfg.allowFallbacks;
    if (cfg.dataCollection) prefs.dataCollection = cfg.dataCollection;
    if (cfg.sort) prefs.sort = cfg.sort;
    if (cfg.zdr) prefs.zdr = true;
    return Object.keys(prefs).length > 0 ? prefs : undefined;
  }

  private _lookupModelInfo(modelId: string, models?: ModelInfo[]): ModelInfo | undefined {
    return models?.find((model) => modelIdsMatch(model.id, modelId));
  }

  private _cachedContextLength(provider: ProviderName, modelId: string): number | undefined {
    const cached = this._lookupModelInfo(modelId, this._modelCache.get(provider));
    // The API's window is not the subscription's: gpt-5.6 is 1.05M on the API and 272K under
    // ChatGPT sign-in, so the static table would postpone compaction past the real limit. Until
    // the subscription catalog has loaded, the answer is "not known yet", not the API figure.
    if (this._usesPlan(provider)) return cached?.contextLength;
    return cached?.contextLength ?? getContextLength(provider, modelId);
  }

  /** Reasoning depth for a session. Under ChatGPT sign-in only a depth the user picked is sent,
   *  because the persisted default ("medium") is an API-key default that would otherwise override
   *  a Codex model's own — GPT-5.5 runs at x-high unless told otherwise. */
  private _reasoningEffortFor(provider: ProviderName, settings: ExtendedSettings, pSettings: ProviderSettings): OpenAIReasoningEffort | undefined {
    return this._usesChatGpt(provider, settings) ? settings.providerSettings[provider]?.subscriptionReasoningEffort : pSettings.reasoningEffort;
  }

  /** Request parameters the active model accepts, from the live catalog. Undefined when the
   *  catalog has not been fetched or the provider publishes no list — sampling-parameters.ts
   *  falls back to the OpenAI-compatible core in that case rather than assuming everything. */
  private _cachedSupportedParameters(provider: ProviderName, modelId: string): string[] | undefined {
    return this._lookupModelInfo(modelId, this._modelCache.get(provider))?.supportedParameters;
  }

  /** The reasoning depths the live catalog lists for the model, where it lists any. */
  private _cachedReasoningEfforts(provider: ProviderName, modelId: string): string[] | undefined {
    return this._usesPlan(provider) ? undefined : this._lookupModelInfo(modelId, this._modelCache.get(provider))?.reasoningEfforts;
  }

  /** Pricing for a provider/model, preferring a live-fetched catalog entry (exact, e.g. OpenRouter's
      per-model pricing) over the hardcoded fallback table used when nothing has been fetched yet. */
  private _cachedPricing(provider: ProviderName, modelId: string): ModelPricing | undefined {
    if (this._usesPlan(provider)) return undefined;
    const cached = this._lookupModelInfo(modelId, this._modelCache.get(provider));
    if (cached?.inputPricePerM != null || cached?.outputPricePerM != null) return cached;
    return getModelPricing(provider, modelId);
  }

  /**
   * Fetches and caches a provider's model catalog, coalescing concurrent callers onto one
   * in-flight request. _resolveContextLength and _resolveMaxOutputTokens run via Promise.all
   * in _createSession — without this, a cold cache would make each of them independently fire
   * its own fetchModels call instead of the second reusing the first's result, which sequential
   * awaits used to give for free.
   */
  private _fetchModelCatalog(provider: ProviderName, apiKey: string): Promise<ModelInfo[]> {
    const inFlight = this._modelFetchInFlight.get(provider);
    if (inFlight) return inFlight;
    const plan = this._usesPlan(provider);
    const request = (this._planModels(provider) ?? fetchModels(provider, apiKey))
      .then((models) => {
        if (plan === this._usesPlan(provider)) this._modelCache.set(provider, models);
        return models;
      })
      .finally(() => {
        if (this._modelFetchInFlight.get(provider) === request) this._modelFetchInFlight.delete(provider);
      });
    this._modelFetchInFlight.set(provider, request);
    return request;
  }

  /** The signed-in account's models, for a provider used through a plan. */
  private _planModels(provider: ProviderName): Promise<ModelInfo[]> | undefined {
    if (this._usesChatGpt(provider)) return this._chatGptService().models();
    return this._usesAntigravity(provider) ? this._antigravityService().models() : undefined;
  }

  private async _resolveContextLength(
    provider: ProviderName,
    modelId: string,
    apiKey?: string,
  ): Promise<number | undefined> {
    const cached = this._cachedContextLength(provider, modelId);
    // Antigravity reports its context as it goes; opening a chat need not wait to be told.
    if (cached || !apiKey || this._usesAntigravity(provider)) return cached;

    try {
      const models = await this._fetchModelCatalog(provider, apiKey);
      return this._lookupModelInfo(modelId, models)?.contextLength;
    } catch {
      return undefined;
    }
  }

  private async _resolveMaxOutputTokens(
    provider: ProviderName,
    modelId: string,
    apiKey?: string,
  ): Promise<number | undefined> {
    const cachedModel = this._lookupModelInfo(modelId, this._modelCache.get(provider));
    if (cachedModel?.maxOutputTokens) return cachedModel.maxOutputTokens;
    const fallback = getMaxOutputTokens(provider, modelId);
    // OpenAI and Bedrock listing responses do not expose output limits. Their family/platform
    // metadata is authoritative enough; avoid a network request that cannot improve it.
    if (provider === "openai" || provider === "bedrock" || !apiKey || this._usesAntigravity(provider)) return fallback;
    // Anthropic's catalog genuinely can improve on the static table for a model id it doesn't
    // recognize yet (its /v1/models response exposes a real per-model ceiling) — but when the
    // table already has a confident answer for this exact id, a live fetch can't improve on
    // that either, so skip the same way the other providers always do.
    if (fallback !== undefined) return fallback;

    try {
      const models = await this._fetchModelCatalog(provider, apiKey);
      return this._lookupModelInfo(modelId, models)?.maxOutputTokens
        ?? fallback;
    } catch {
      return fallback;
    }
  }

  /** Workspace-relative stylesheets to render question-card previews against, when the project
   *  does not put one where {@link resolvePreviewProjectCss} already looks. */
  private _previewStylesheetPaths(): string[] {
    const cfg = vscode.workspace.getConfiguration("blacksite");
    const configured = cfg.get<unknown>("preview.projectStylesheet");
    if (typeof configured === "string") return configured.trim() ? [configured.trim()] : [];
    if (!Array.isArray(configured)) return [];
    return configured.map((entry) => String(entry).trim()).filter(Boolean);
  }

  /** The project's compiled stylesheet, resolved host-side so every surface that draws a preview
   *  uses the same one. See src/preview-assets.ts. Empty when it cannot be read: previews then
   *  carry the editor's theme alone. */
  previewProjectCss(): string {
    try {
      return resolvePreviewProjectCss({
        extensionOutWebviewDir: path.join(this._context.extensionUri.fsPath, "out", "webview"),
        workspaceRoot: this._workspaceRoot,
        configuredPaths: this._previewStylesheetPaths(),
      }).css;
    } catch { return ""; }
  }

  private _postPreviewAssets(): void {
    this._post({ type: "preview_assets", projectCss: this.previewProjectCss() });
  }

  /** User-level value only. The result seeds settings that are stored for every workspace, so
   *  a repository's `.vscode/settings.json` must not get to choose which vendor receives the
   *  user's code. */
  private _readCfgProvider(): ProviderName {
    const cfg = vscode.workspace.getConfiguration("blacksite");
    const cp  = cfg.inspect<string>("provider")?.globalValue;
    return this._isValidProvider(cp) ? cp : "anthropic";
  }

  /** The TTL the provider actually bills. Bedrock Converse sends the 1-hour TTL only to models AWS
   *  lists for it and falls back to 5 minutes for the rest; pricing those writes at the 1-hour
   *  rate overstated them by 60%. */
  private _billedCacheTtl(provider: ProviderName, model: string, ttl: CacheTtl | undefined, s: ExtendedSettings): CacheTtl | undefined {
    if (ttl !== "1h" || provider !== "bedrock" || normalizeBedrockApi(s.bedrockApi) === "mantle") return ttl;
    return bedrockSupportsCacheTtl1h(model) ? "1h" : "5m";
  }

  /** `blacksite.bedrock.extendedStopReasons` — default on. */
  private _readCfgBedrockExtendedStopReasons(): boolean {
    return vscode.workspace.getConfiguration("blacksite").get<boolean>("bedrock.extendedStopReasons", true) !== false;
  }

  /** `blacksite.graph.agentNotes` — how hard the agent is pushed to leave a map note after an edit. */
  private _readCfgAgentNotes(): "suggest" | "require" | "off" {
    const value = vscode.workspace.getConfiguration("blacksite").get<string>("graph.agentNotes", "suggest");
    return value === "require" || value === "off" ? value : "suggest";
  }

  /** `blacksite.bedrock.latestDefaultModel` — default on. Governs only the default model, never
   *  one the user picked. */
  private _readCfgBedrockLatestDefaultModel(): boolean {
    return vscode.workspace.getConfiguration("blacksite").get<boolean>("bedrock.latestDefaultModel", true) !== false;
  }

  /** User-level value only, for the same reason as {@link _readCfgProvider}. */
  private _readCfgBedrockApi(): "converse" | "mantle" {
    const cfg = vscode.workspace.getConfiguration("blacksite");
    return normalizeBedrockApi(cfg.inspect<string>("bedrockApi")?.globalValue);
  }

  private _isValidProvider(p: unknown): p is ProviderName {
    return typeof p === "string" && Object.hasOwn(PROVIDER_DEFAULTS, p);
  }

  /** Mirrors GenerationPanel's `messagesApiSurface` — the only two stream paths that call
   *  `resolveAnthropicBetaExtras` and can actually send `context_management` compaction. */
  private _sendsServerSideCompaction(settings: ExtendedSettings): boolean {
    return settings.provider === "anthropic" || (settings.provider === "bedrock" && settings.bedrockApi === "mantle");
  }

  /** #20: the false-progress monitor for a new session, or undefined while it is off. */
  private _progressSignalsOption(): { mode: "observe" | "nudge"; thresholds: ProgressThresholds } | undefined {
    const config = vscode.workspace.getConfiguration();
    const mode = readOrchestrationFlags((key) => config.get(key)).progressSignals;
    if (mode === "off") return undefined;
    return { mode, thresholds: resolveProgressThresholds(config.get("blacksite.orchestration.progressThresholds")) };
  }

  /**
   * #20: hand the progress signals the session raised to the plan run it serves, as reassessments
   * the conductor reads with its digest. Outside a run they stay where they were reported: the
   * transcript.
   */
  private _forwardProgressSignals(session: AgentSession): void {
    const signals = session.takeProgressSignals();
    const run = this.runs.service?.active;
    if (!run || signals.length === 0) return;
    for (const signal of signals) {
      this.runs.service?.noteReassessment(run.id, {
        signalId: `progress:${crypto.createHash("sha256").update(`${session.sessionId}\u0000${signal.kind}\u0000${signal.detail}`).digest("hex").slice(0, 16)}`,
        kind: signal.kind,
        taskId: run.planId,
        detail: signal.detail,
        source: "host",
      });
    }
  }

  private async _sendSettingsToWebview(): Promise<void> {
    const settings    = this._readSettings();
    const keyStatus   = await this._secrets.getProviderStatus();
    const models      = this._modelCache.get(settings.provider) ?? this._defaultModelsForProvider(settings.provider, settings);
    const memoryStats = this._memoryIndex?.stats ?? null;
    const logStats: LogStats = this._logger.stats;

    this._post({
      type: "settings_data",
      settings,
      keyStatus,
      models,
      memoryStats,
      logStats,
    });
    if (this._usesChatGpt("openai", settings)) {
      const service = this._chatGptService();
      this._post({ type: "chatgpt_state", state: service.state });
      // After a reload the account is unknown until read once; without this the chat's model
      // switcher treats the subscription as signed out until Settings > Model is opened.
      if (!this._chatGptPrimed) { this._chatGptPrimed = true; void service.refresh(); }
    }
    if (this._usesAntigravity("gemini", settings)) {
      const service = this._antigravityService();
      this._post({ type: "antigravity_state", state: service.state });
      // Asked once, and only when it is what the chat uses: it means starting Antigravity.
      if (!this._antigravityPrimed && settings.provider === "gemini") { this._antigravityPrimed = true; void service.refresh(); }
    }
  }

  private async _fetchAndSendModels(provider: ProviderName, knownKey?: string): Promise<void> {
    this._post({ type: "models_loading", provider });
    const plan = this._usesPlan(provider);

    try {
      const planModels = this._planModels(provider);
      if (planModels) {
        const models = await planModels;
        if (!this._usesPlan(provider)) return;
        this._modelCache.set(provider, models);
        const settings = this._readSettings();
        if (!settings.providerSettings[provider]?.model && models[0]) {
          settings.providerSettings[provider] = { ...this._providerSettings(provider, settings), model: models[0].id };
          this._writeSettings(settings);
          await this._sendSettingsToWebview();
        }
        this._post({ type: "models_data", provider, models, source: "subscription" });
        return;
      }
      if (provider === "bedrock") {
        const s = this._readSettings();
        if (normalizeBedrockApi(s.bedrockApi) === "mantle") {
          this._modelCache.set("bedrock", BEDROCK_MANTLE_MODELS);
          this._post({ type: "models_data", provider: "bedrock", models: BEDROCK_MANTLE_MODELS, source: "fallback" });
          return;
        }
        await this._fetchAndSendBedrockModels();
        return;
      }

      const apiKey = knownKey ?? await this._secrets.getApiKey(provider);
      if (!apiKey) {
        this._post({ type: "models_data", provider, models: getFallbackModels(provider), source: "fallback", error: "No API key" });
        return;
      }
      const models = await fetchModels(provider, apiKey);
      if (plan !== this._usesPlan(provider)) return;
      this._modelCache.set(provider, models);
      this._post({ type: "models_data", provider, models, source: "api" });
    } catch (err) {
      if (plan !== this._usesPlan(provider)) return;
      const fallback = plan ? [] : getFallbackModels(provider);
      this._post({ type: "models_data", provider, models: fallback, source: "fallback", error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Live Bedrock model listing (foundation models + inference profiles), with a hardcoded fallback. */
  private async _fetchAndSendBedrockModels(): Promise<void> {
    const config = await this._secrets.getBedrockConfig();
    if (!config) {
      this._post({ type: "models_data", provider: "bedrock", models: getFallbackModels("bedrock"), source: "fallback", error: "No AWS credentials" });
      return;
    }
    const result = await listAvailableBedrockModels(config);
    if (!result.ok) {
      this._post({ type: "models_data", provider: "bedrock", models: getFallbackModels("bedrock"), source: "fallback", error: result.error });
      return;
    }
    const models = bedrockModelsToModelInfo(result.data.models);
    this._modelCache.set("bedrock", models);
    // A partial listing still succeeds: one of the two AWS calls can fail, and models the account
    // cannot invoke on-demand are filtered out. Surface that as a notice rather than dropping it —
    // otherwise a model the user expects to see is simply absent with nothing explaining why.
    const notice = result.data.warnings.length > 0 ? result.data.warnings.join(" ") : undefined;
    this._post({ type: "models_data", provider: "bedrock", models, source: "api", notice });
  }

  // ── Session restore ────────────────────────────────────────────────────────────

  /** Bring a page that has just loaded up to date: from what the last one handed over if it did,
   *  and otherwise from the conversation. */
  private _resumePage(): void {
    const missed = this._handoff?.replay();
    this._handoff = undefined;
    this._post({ type: "render_quarantine", keys: this._renderGuard.quarantined() });
    if (missed) {
      for (const message of missed) this._post(message);
      this._post({ type: "page_restored" });
      return;
    }
    this._restoreSessionToWebview();
    // The turn in progress has no saved transcript yet. Naming it lets what it does next appear,
    // and its open gates have to be shown again or an in-flight question is unanswerable.
    if (this._liveTurnId && this._session) this._post({ type: "stream_start", id: this._liveTurnId, origin: "user" });
    this._replayLiveGates();
    for (const message of this._beforeFirstPage.splice(0)) this._post(message);
    this._post({ type: "page_restored" });
  }

  private _restoreSessionToWebview(): void {
    const stored = this._sessionStore.loadActive();
    // Saved only when a turn ends, so mid-turn the live session knows more than the store does.
    const live = this._liveTurnId && this._session ? stripMediaForPersistence(this._session.history) : [];
    const messages = live.length ? live : stored?.messages ?? [];
    if (!messages.length) return;

    this._post({ type: "history_restored", messages: messages.filter((m) => m.role === "user" || m.role === "assistant") });
    if (this._session) {
      this._postSessionRuntimeState();
      return;
    }
    if (!stored) return;
    if (stored.state?.contextLength || stored.state?.compressionCount || stored.state?.lastInputTokens) {
      this._post({
        type: "session_runtime",
        runtime: this._buildRuntimeFromStoredSession(stored.sessionId, stored.messages, stored.state),
      });
    }
    this._restoredSessionState = { sessionId: stored.sessionId, messages: stored.messages, ...(stored.state ?? {}) };
  }

  // ── Gates (question cards + approvals) ────────────────────────────────────────

  /**
   * Tell the webview a gate is dead so it stops soliciting an answer for it.
   *
   * This is the honesty half of the fix for silently-dropped answers: every path that leaves
   * the host unable to consume a response — cancellation, a cleared conversation, an answer
   * for a gate we have no record of — now says so, instead of letting the card sit there
   * looking answerable while the agent waits on a promise nobody will resolve.
   */
  private _expireGate(toolCallId: string, kind: "question" | "approval", reason: string): void {
    this._liveGates.delete(toolCallId);
    this.runs.attention?.resolveWhere((item) => item.id.startsWith("gate:") && item.id.endsWith(`:${toolCallId}`));
    this._post({ type: "stream_gate_expired", kind, toolCallId, reason });
  }

  /**
   * Close every gate still waiting on the user. Called when the conversation is cleared or a
   * run is torn down: the promises behind these gates belong to work that will never consume
   * their answer, so leaving the cards live would strand the next answer the user gives.
   *
   * Resolvers are dropped rather than settled — the abort path that accompanies a teardown
   * already rejects them, and settling here would race it.
   */
  private _expireAllGates(reason: string): void {
    for (const [toolCallId, gate] of [...this._liveGates]) this._expireGate(toolCallId, gate.kind, reason);
    this._pendingQuestionCards.clear();
    this._pendingApprovals.clear();
    this._questionPanel.dispose();
  }

  /**
   * Re-send the gates still awaiting an answer after the webview reconnects.
   *
   * A webview view is rebuilt on window reload and when the chat is moved between side bars,
   * and it comes back with only the persisted transcript — which does not include the live
   * turn's pending question card. The host, meanwhile, is still awaiting that answer. Without
   * this replay the run is unanswerable and hangs until it is cancelled.
   */
  private _replayLiveGates(): void {
    for (const gate of this._liveGates.values()) this._post(gate.payload);
  }

  // ── Question card ─────────────────────────────────────────────────────────────

  /**
   * Record one answer after checking it against the question it answers.
   *
   * The outcome is reported rather than collapsed into null, because the three failure modes
   * need different handling and used to be indistinguishable: `unknown` means the host has no
   * gate for this id (the answer can never reach the agent — the user must be told), `rejected`
   * means it does not answer what this card asked, and `partial` is the ordinary case of one
   * answer in a multi-question card. Only `completed` resolves the agent's promise.
   */
  private _recordQuestionCardAnswer(
    toolCallId: string,
    questionIndex: number,
    raw: unknown,
  ): { status: "unknown" | "rejected" | "partial" } | { status: "completed"; answers: QuestionAnswer[] } {
    const entry = this._pendingQuestionCards.get(toolCallId);
    if (!entry) return { status: "unknown" };
    const question = entry.questions[questionIndex];
    const answer = question ? readAnswer(question, raw) : null;
    if (!answer) return { status: "rejected" };
    entry.answers[questionIndex] = answer;
    if (!entry.answers.every((given) => given != null)) return { status: "partial" };
    const answers = entry.answers as QuestionAnswer[];
    this._pendingQuestionCards.delete(toolCallId);
    this._liveGates.delete(toolCallId);
    this._questionPanel.close(toolCallId);
    entry.resolve({ answers, ...(entry.previewProblems.length ? { previewProblems: entry.previewProblems } : {}) });
    return { status: "completed", answers };
  }

  /** The editor view answers every question at once; the chat then shows the same answers. */
  private _answerFromPanel(toolCallId: string, answers: unknown[]): void {
    const entry = this._pendingQuestionCards.get(toolCallId);
    if (!entry || answers.length !== entry.questions.length) return;
    let completed: QuestionAnswer[] | null = null;
    for (const [index, answer] of answers.entries()) {
      const result = this._recordQuestionCardAnswer(toolCallId, index, answer);
      if (result.status === "completed") completed = result.answers;
    }
    if (completed) this._post({ type: "stream_question_card_resolved", toolCallId, answers: completed });
  }

  /** A preview came up empty on the user's screen. The agent hears about it with the answer. */
  private _notePreviewProblem(toolCallId: string, message: Record<string, unknown>): void {
    const entry = this._pendingQuestionCards.get(toolCallId);
    const question = entry?.questions[Number(message["questionIndex"] ?? -1)];
    if (!entry || !question) return;
    const option = question.options.find((candidate) => candidate.key === message["optionKey"]);
    const where = option ? `option "${option.label}"` : `question ${entry.questions.indexOf(question) + 1}`;
    if (entry.previewProblems.some((known) => known.where === where)) return;
    const problem = String(message["message"] ?? "It did not render.").slice(0, 600);
    entry.previewProblems.push({ where, problem });
    this._logger.logEvent({ type: "execution_diagnostic", level: "warn", message: `Question preview for ${where} did not render: ${problem}` });
  }

  private _createQuestionCardPromise(
    toolCallId: string,
    questions: QCardQuestion[],
    signal: AbortSignal | undefined = this._runner.signal,
  ): Promise<QuestionCardReply> {
    return new Promise<QuestionCardReply>((resolve, reject) => {
      let stopClock = (): void => undefined;
      const onAbort = (): void => {
        stopClock();
        this._pendingQuestionCards.delete(toolCallId);
        this._questionPanel.close(toolCallId);
        // Close the card in the UI too. Without this the cancelled run leaves a live-looking
        // question in the action bar, and answering it posts into a gate that no longer exists.
        this._expireGate(toolCallId, "question", "The run was cancelled before this was answered.");
        reject(new Error("Cancelled."));
      };
      // Store the resolver alongside one answer slot per question — answering normally also
      // removes the abort listener; the promise only settles once every slot is filled.
      this._pendingQuestionCards.set(toolCallId, {
        resolve: (reply) => {
          stopClock();
          signal?.removeEventListener("abort", onAbort);
          resolve(reply);
        },
        previewProblems: [],
        answers: new Array(questions.length).fill(null),
        questions,
      });
      // The question_card_pending AgentEvent already caused _handleAgentEvent to post
      // stream_question_card to the webview — this Promise just holds the resolver until
      // the user answers every question and question_card_answer messages arrive in _onMessage.
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      const grace = this.runs.service?.deferralGraceMs();
      stopClock = armGateDeferral(grace, {
        stillOpen: () => this._pendingQuestionCards.has(toolCallId),
        queue: () => this.runs.service?.deferDecision({
          kind: "question",
          toolCallId,
          toolName: "question_card",
          description: questions.map((question) => question.question).join("\n"),
          // Saved with the run, so without the previews: a built one can be megabytes.
          questions: questions.map(({ preview: _preview, ...question }) => ({
            ...question,
            options: question.options.map(({ preview: _drawn, ...option }) => option),
          })),
        }),
        deferred: (id) => {
          this._pendingQuestionCards.delete(toolCallId);
          this._questionPanel.close(toolCallId);
          signal?.removeEventListener("abort", onAbort);
          this._expireGate(toolCallId, "question", queuedGateNotice(id, grace ?? 0));
          reject(new GateDeferredError(id, deferredQuestionMessage(id)));
        },
      });
    });
  }

  // ── Util ──────────────────────────────────────────────────────────────────────

  /**
   * Ask the user to apply a file edit through the chat webview (reusing the tool-approval
   * UI) instead of a native modal. The editor diff is already open. Maps the webview's
   * allow / allow_all / deny back to the applier's apply / all / reject.
   */
  private async _requestEditApproval(req: { summary: string; fileCount: number; paths?: string[]; rationale?: string; previews?: DiffPreview[] }): Promise<"apply" | "all" | "reject" | null> {
    // Turned on after this edit was sent off to be asked about.
    if (this._approvalMode() === "bypass") return this._runner.signal?.aborted ? "reject" : "apply";
    const turnId = this._liveTurnId;
    if (!turnId) return null; // no live turn — let the applier fall back to the modal
    const approvalId = `edit_approval_${++this._editApprovalSeq}`;
    const description = `Apply changes to ${req.fileCount} file(s)\n\n${req.summary}`;
    // The same edit the user approved from the run's queue goes through once without a card.
    if (this.runs.gateContext()) {
      const earlier = this.runs.takePreapproval(approvalFingerprint("file_edit", description));
      if (earlier) {
        this.runs.service?.noteAutoAllowed({ by: "earlier_answer", toolName: "file_edit", description, reason: `You approved this as ${earlier}.` });
        return "apply";
      }
    }
    this._post({ type: "stream_approval_pending", id: turnId, toolCallId: approvalId, description, tier: "write", rationale: req.rationale, ...(req.previews?.length ? { previews: req.previews } : {}) });
    // An edit card holds the run up exactly as a command card does, so the run is told about it.
    this.runs.observe({ type: "approval_pending", toolCallId: approvalId, description, tier: "write" });
    this._logger.logEvent({ type: "approval_pending", toolCallId: approvalId, description: `Apply changes to ${req.fileCount} file(s): ${req.paths?.join(", ") || req.summary}`, tier: "write" });

    let decision: ApprovalDecision;
    try {
      decision = await this._createApprovalPromise(approvalId, "file_edit", description, "write");
    } catch (error) {
      this.runs.observe({ type: "approval_result", toolCallId: approvalId, granted: false, decision: "deny", ...(isGateDeferred(error) ? { deferred: true } : {}) });
      this._logger.logEvent({ type: "approval_result", toolCallId: approvalId, granted: false, decision: "deny" });
      // Queued for the user: the error carries what the agent should do, so let it reach the tool result.
      if (isGateDeferred(error)) throw error;
      return "reject"; // run cancelled while waiting
    }
    const granted = decision !== "deny";
    this._post({ type: "stream_approval_result", id: turnId, toolCallId: approvalId, granted, decision });
    this.runs.observe({ type: "approval_result", toolCallId: approvalId, granted, decision });
    this._logger.logEvent({ type: "approval_result", toolCallId: approvalId, granted, decision });
    return !granted ? "reject" : decision === "allow_all" ? "all" : "apply";
  }

  /**
   * Present a browser/research proposal as the blocked tool call's own approval gate.
   *
   * Web approvals used to live on a channel of their own: the tool row sat there reading
   * "running" with a ticking clock while a panel outside the transcript quietly waited for a
   * decision, and none of the shared machinery — the docked action bar, the turn's approval
   * count, the overview's "Awaiting approval", gate replay across a webview reload — knew the
   * run was blocked on a human at all. Emitting the same stream_approval_pending every other
   * gated tool emits puts web approvals into that machinery.
   *
   * Only the anchor and a fixed one-line description cross this boundary. Exact URLs, query
   * values and form values stay on the ephemeral research channel, which is never persisted
   * into the transcript, and the card reads them from there to render.
   */
  private _onBrowserGate(event: BrowserGateEvent): void {
    const turnId = this._liveTurnId;
    if (!turnId) return; // raised outside a live turn — the research panel still shows it
    const toolCallId = event.anchor.toolCallId;
    if (event.open) {
      const payload = {
        type: "stream_approval_pending",
        id: turnId,
        toolCallId,
        description: "Waiting for your decision on a web access request.",
        tier: "network",
        browserProposalId: event.proposalId,
      };
      this._liveGates.set(toolCallId, { kind: "approval", payload });
      this._post(payload);
      return;
    }
    this._liveGates.delete(toolCallId);
    // A gate that closed without a human decision — expired, revoked, or the run was
    // cancelled under it — is reported as expired, never as approved: the transcript must not
    // claim a decision nobody made. Only a real decision becomes an approval result.
    if (event.reason) this._post({ type: "stream_gate_expired", kind: "approval", toolCallId, reason: event.reason });
    else if (event.decision) this._post({ type: "stream_approval_result", id: turnId, toolCallId, granted: event.decision !== "deny", decision: event.decision === "deny" ? "deny" : "allow" });
    else this._post({ type: "stream_gate_expired", kind: "approval", toolCallId, reason: "The run was cancelled before this web access request was answered." });
  }

  private _createApprovalPromise(
    toolCallId: string,
    toolName: string,
    description: string,
    tier: string,
    signal: AbortSignal | undefined = this._runner.signal,
  ): Promise<ApprovalDecision> {
    // Everything that reaches a card comes through here, so this is what makes bypass hold for a
    // gate that has no reviewer in front of it, or that was raised just before it was turned on.
    if (!signal?.aborted && this._approvalMode() === "bypass") return Promise.resolve("allow");
    return new Promise<ApprovalDecision>((resolve, reject) => {
      let stopClock = (): void => undefined;
      const onAbort = (): void => {
        stopClock();
        this._pendingApprovals.delete(toolCallId);
        this._expireGate(toolCallId, "approval", "The run was cancelled before this was approved.");
        reject(new Error("Cancelled."));
      };
      // Store a wrapper so that approving/denying normally also removes the abort listener.
      this._pendingApprovals.set(toolCallId, (decision: ApprovalDecision) => {
        stopClock();
        signal?.removeEventListener("abort", onAbort);
        resolve(decision);
      });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      // A plan run set to "queue it and keep going": the card waits the run's grace period, and
      // then the decision moves to the run's queue so the rest of the plan is not held up by it.
      const grace = this.runs.service?.deferralGraceMs();
      const edit = toolName === "file_edit";
      stopClock = armGateDeferral(grace, {
        stillOpen: () => this._pendingApprovals.has(toolCallId),
        queue: () => this.runs.service?.deferDecision({
          kind: edit ? "edit" : "approval",
          toolCallId,
          toolName,
          description,
          tier,
          fingerprint: approvalFingerprint(toolName, description),
        }),
        deferred: (id) => {
          this._pendingApprovals.delete(toolCallId);
          signal?.removeEventListener("abort", onAbort);
          this._expireGate(toolCallId, "approval", queuedGateNotice(id, grace ?? 0));
          reject(new GateDeferredError(id, edit ? deferredEditMessage(id) : deferredApprovalMessage(id)));
        },
      });
    });
  }

  private _post(msg: unknown): void {
    // Every change to a turn, a gate or the attention list posts something straight after it.
    publishChatStatus(this._status());
    if (this._handoff) {
      this._handoff.record(msg);
      if (this._handoff.overflowed) this._handoff = undefined;
      return;
    }
    if (!this._view && KEEP_FOR_FIRST_PAGE.has((msg as { type?: unknown } | null)?.type)) this._beforeFirstPage.push(msg);
    // A disposed webview can reject postMessage. Events are ephemeral, so report
    // the failure without allowing an unhandled rejection to terminate the host.
    void this._view?.webview.postMessage(msg).then(undefined, (error) => {
      console.debug("Blacksite: webview message was not delivered", error);
    });
  }

  private _workspaceRoots(): string[] {
    return vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [this._workspaceRoot];
  }

  /** Auto-detected fallback scope, used when a caller doesn't offer the user an explicit choice. */
  private _settingsConfigTarget(): vscode.ConfigurationTarget {
    return vscode.workspace.workspaceFolders?.length
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  }

  /**
   * Save an "always allow" answer: a rule such as `git push` in blacksite.permissions.autoApprove,
   * or, for the project's own checks, trust in this project. `scope` is the user's choice of "this
   * project" or "all projects"; with no folder open there is only the second. The runtime picks a
   * settings change up through the onDidChangeConfiguration watcher in extension.ts.
   */
  private async _persistAutoApprove(command: string, scope?: "workspace" | "global"): Promise<void> {
    if (command === PROJECT_ROUTINE_RULE) {
      await setProjectTrusted(this._context.workspaceState, true);
      this._runtime.setPolicy(readCommandPolicy(this._context.workspaceState));
      return;
    }
    const rule = normalizeCommandRule(command);
    if (!rule) return;
    const target = scope === "global"
      ? vscode.ConfigurationTarget.Global
      : scope === "workspace" && vscode.workspace.workspaceFolders?.length
        ? vscode.ConfigurationTarget.Workspace
        : this._settingsConfigTarget();
    try {
      // A workspace entry takes effect only once confirmed on this machine (see
      // command-policy.ts), so record the confirmation before the settings write whose change
      // event re-reads the policy.
      if (target !== vscode.ConfigurationTarget.Global) {
        await confirmProjectAutoApprove(this._context.workspaceState, rule);
      }
      const cfg = vscode.workspace.getConfiguration("blacksite.permissions");
      // Extend the target scope's own list. The merged value would copy a repository's
      // workspace entries into user settings on an "All projects" choice.
      const inspected = cfg.inspect<string[]>("autoApprove");
      const scoped = target === vscode.ConfigurationTarget.Global ? inspected?.globalValue : inspected?.workspaceValue;
      const current = Array.isArray(scoped) ? scoped : [];
      if (current.some((entry) => normalizeCommandRule(String(entry)) === rule)) {
        // Already listed (for instance by the repository) — no settings change will fire, so
        // apply the new confirmation to the live policy directly.
        this._runtime.setPolicy(readCommandPolicy(this._context.workspaceState));
        return;
      }
      await cfg.update("autoApprove", [...current, rule], target);
    } catch (err) {
      void vscode.window.showWarningMessage(`Blacksite could not save "always allow ${rule}". ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Mirror the active selection into the visible settings so the Settings editor shows it.
   *
   * User scope, never the workspace: the selection itself is stored in globalState and applies
   * to every window, and writing it into the open folder rewrote the project's
   * `.vscode/settings.json` on every model switch — churn that got committed and then chose the
   * provider for anyone opening the repository with a fresh profile.
   *
   * Best effort, like `_writeSettings`: the selection has already been stored and applied, so a
   * settings file VS Code refuses to write (unsaved edits, a JSON error) must not abort the
   * caller halfway through the switch.
   */
  private async _syncVisibleSettingsToConfig(settings: ExtendedSettings): Promise<void> {
    const cfg = vscode.workspace.getConfiguration("blacksite");
    const activeModel = this._providerSettings(settings.provider, settings).model;
    const target = vscode.ConfigurationTarget.Global;
    try {
      await Promise.all([
        cfg.update("provider", settings.provider, target),
        cfg.update("model", activeModel, target),
        cfg.update("bedrockApi", normalizeBedrockApi(settings.bedrockApi), target),
      ]);
    } catch (error) {
      console.warn("Blacksite: could not mirror the model selection into settings", error);
    }
  }

  private async _openSettings(query?: string): Promise<void> {
    const search = query?.trim() || "@ext:blacksite";
    await vscode.commands.executeCommand("workbench.action.openSettings", search);
  }

  private _loadHtml(webview: vscode.Webview): string {
    return renderWebviewHtml(webview, this._context.extensionUri, "webview.js");
  }
}

/** A retained lane's budget, bounded by the contract it runs under. */
function boundBudgetFor(budget: ResolvedSubagentBudget, active: ActiveWorkContract): ResolvedSubagentBudget {
  const rounds = Math.min(budget.maxToolRounds, active.contract.budget.maxToolRounds);
  return {
    ...budget,
    maxToolRounds: rounds,
    maxRuntimeSeconds: Math.min(budget.maxRuntimeSeconds, active.contract.budget.maxRuntimeSeconds),
    idleTimeoutSeconds: Math.min(budget.idleTimeoutSeconds, active.contract.budget.idleTimeoutSeconds),
    maxIterations: Math.min(budget.maxIterations, rounds + 4),
  };
}
