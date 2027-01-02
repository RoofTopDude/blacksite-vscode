/**
 * What an agent session needs from its host and what it reports back: the events it yields, the
 * providers behind its tools, and the options it is built with. Types only, so any module can speak
 * this language without pulling in the session.
 */

import type { FreshLookProvider } from "./fresh-look.js";
import type { RunningProcess } from "./background-jobs.js";
import type * as vscode from "vscode";
import type { AgentSession } from "../agent-session.js";
import type { ProgressThresholds } from "../orchestration/progress-monitor.js";
import type { HookProvider } from "../hooks.js";
import type { AgentMessage, BedrockCredentials, CacheTtl, HostedSearchPolicy, HostedSearchRoute, MediaBlock, MediaSupport, ModelPricing, ModelTransport, OpenAIReasoningEffort, OpenAIServiceTier, OpenRouterProviderPreferences, ProviderActivityEvent, ProviderName, RetryPolicy, SamplingKey, SubscriptionStream, ThinkingConfig } from "@blacksite-agent/llm";
import type { LocalRuntime, McpServer } from "@blacksite/local-runtime";
import type { ResearchContext } from "../browser/approval-types.js";
import type { QCardQuestion, QuestionAnswer } from "../shared/questions.js";
import type { PreviewProblem } from "../question-previews.js";
import type { UiPreferenceRecord } from "./question-card.js";
import type { DatabaseToolProvider } from "../database/agent-tools.js";
import type { ContextReport } from "../context/report.js";
import type { WorkspaceContextParts } from "../context/layout.js";
import type { ContextFlags } from "../context/flags.js";
import type { AgentMemoryIndex } from "../agent-memory-index.js";
import type { PauReceipt } from "../pau-metrics.js";
import type { BrowserRunner } from "../chromium-runner.js";
import type { SequenceToolProvider } from "../sequences/sequence-service.js";
import type { LoopToolProvider } from "../loops/loop-tool-provider.js";
import type { EditProvider } from "../diff-edit-service.js";
import type { ToolDiffSummary } from "../edit-diff-stats.js";
import type { DiagnosticsProvider } from "../diagnostics-publisher.js";
import type { LspProvider } from "../lsp-service.js";
import type { PlanningProvider } from "../planning-store.js";
import type { TicketToolProvider } from "../ticket-store.js";
import type { GraphAnnotationProvider } from "../graph-annotation-store.js";
import type { SessionClaims } from "../orchestration/claims/session-claims.js";
import type { AgentStopReason, PersistedSessionState, SessionMessage, SessionRuntimeState } from "../session-state.js";
import type { ActiveRequestMode, RequestMode } from "../request-modes.js";
import type { ApprovalDecision } from "../approval-gate.js";
import type { TurnApprovalGrants, ApprovalCategory } from "../approval-scope.js";
import type { ActiveWorkContract } from "../orchestration/active-contract.js";
import type { ReceiptSummary } from "../orchestration/work-receipt.js";
import type { WorkContract } from "../orchestration/work-contract.js";
import type { McpTypedTool } from "../mcp-tool-catalog.js";
import type { ProviderTurnSession } from "../agent-loop-contract.js";
import type { ExternalAgent } from "../external-agent/external-agent.js";
import type { CommandRun } from "../project-commands.js";

// ── Provider config ────────────────────────────────────────────────────────────


// ── Public event types ─────────────────────────────────────────────────────────

export type BaseAgentEvent =
  /** `background`: the wait is for a call of the agent's own, not for the provider. */
  | (ProviderActivityEvent & { background?: boolean })
  | { type: "iteration_start"; iteration: number }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  /** A retryable failure killed the in-flight generation. Every text/thinking delta emitted
   *  since the last turn boundary is void — discard the live assistant bubble; the retry's
   *  output follows and replaces it. */
  | { type: "turn_reset"; reason: string }
  /** `serviceTier` is the processing tier that actually served the request, read back from
   *  OpenAI's echoed `service_tier` — not the one that was requested, which OpenAI may decline
   *  to honour. Undefined on providers that have no such concept. Cost estimation scales the
   *  per-model rates by it, so a flex turn is billed at half and a fast turn at double.
   *  `provider` and `model` name the session that made the call. Cost is priced from them, not
   *  from settings, because a delegated lane can run on a different provider or model than the
   *  one configured, and the settings can change while a call is in flight. */
  | { type: "usage_update"; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; cacheWrite1hTokens?: number; webSearchRequests?: number; costUsd?: number; serviceTier?: string; provider?: ProviderName; model?: string }
  /** Beta, opt-in (`AgentSessionOptions.pauMetricsEnabled`). Read-only context-utilization
   *  measurement for the turn that just produced `usage_update` — see pau-metrics.ts. Absent
   *  entirely when the flag is off; never affects what was already sent to the provider. */
  | { type: "pau_receipt"; receipt: PauReceipt }
  /** Opt-in (`blacksite.context.report`). What the turn's requests carried and what the session
   *  has paid for so far, from the context ledger. Emitted once per turn, before turn_complete.
   *  Measurement only. */
  | { type: "context_report"; report: ContextReport }
  | { type: "runtime_state"; state: SessionRuntimeState }
  | { type: "execution_diagnostic"; level: "info" | "warn" | "error"; message: string }
  | { type: "tool_call_start"; toolCallId: string; toolName: string; inputPreview: string; input: Record<string, unknown> }
  /** `diffs` lists the files this call actually changed, each reopenable as a real diff from
   *  the transcript row. Present only when an editDiffJournal is wired and the call left bytes
   *  behind — absent is the normal state for every read-only tool. */
  | {
      type: "tool_call_result"; toolCallId: string; toolName: string; ok: boolean; summary: string; result: unknown; elapsedMs: number; diffs?: ToolDiffSummary[];
      /** What it changed that no diff was kept of, so a rewind has to say it stays. */
      untracked?: string;
    }
  /** The call goes on while the agent does something else. Its `tool_call_result` still follows. */
  | { type: "background_started"; toolCallId: string; purpose: string }
  | ({ type: "approval_pending"; toolCallId: string; description: string; tier: string; unrecognizedCommand?: boolean } & ApprovalChoices)
  | { type: "approval_result"; toolCallId: string; granted: boolean; decision: ApprovalDecision; deferred?: boolean }
  /** The approval mode's decision on a gated call, before (or instead of) asking the user. "allowed"
   *  runs the call once; "escalated" means the user is asked next, with this reason; "bypassed" ran
   *  it because the user has permissions bypassed. */
  | { type: "approval_review"; toolCallId: string; verdict: "allowed" | "escalated" | "bypassed"; reason: string }
  | { type: "question_card_pending"; toolCallId: string; questions: QCardQuestion[] }
  /** `described` is each answer in words, with option labels in place of keys. */
  | { type: "question_card_result"; toolCallId: string; answers: QuestionAnswer[]; described: string[] }
  /** Messages the user sent while the run was going, now in the model's context (see enqueueSteer). */
  | { type: "steer_delivered"; ids: string[] }
  | { type: "turn_complete"; stopReason: AgentStopReason; iterations: number }
  /** The run ended because of this. The host explains it to the user (run-problem.ts). */
  | { type: "error"; message: string };

/** Which answers an approval offers, beyond Allow and Deny. */
export interface ApprovalChoices {
  /** Cannot be undone: only this one call can be allowed. */
  irreversible?: boolean;
  /** What "allow similar this turn" covers, in words. */
  similar?: string;
  /** The rule "always allow" saves. */
  rule?: string;
  /** The one answer besides Deny, in words, when it covers neither this call alone nor the turn. */
  only?: string;
}

/** One piece of a running command's output, for AgentSessionOptions.onToolOutput. */
export interface ToolOutputEvent {
  toolCallId: string;
  toolName: string;
  stream: "stdout" | "stderr";
  text: string;
}

/** A message the user sent while a run was in progress, delivered at the run's next step. */
export interface SteerMessage {
  id: string;
  /** The full content as it should reach the model: mentions, context and attachment notes folded in. */
  text: string;
  media?: MediaBlock[];
  /** Only the words the user typed, for the reviewers that judge intent. */
  userText?: string;
}

export type SubagentComplexity = "auto" | "standard" | "complex" | "deep";

export interface SubagentSpawnInput {
  task: string;
  context?: string;
  complexity?: SubagentComplexity;
  label?: string;
  parallel?: boolean;
  profileId?: string;
  /** Optional link to one step of a tracked plan (see plan_create/plan_update) — when all three
   *  are set, the linked step is synced automatically as this lane runs (see
   *  AgentSession._syncSubagentStepStart/_syncSubagentStepEnd). */
  planId?: string;
  phaseId?: string;
  stepId?: string;
  /** Optional narrowing of the lane's work contract, proposed by the model. Validated strictly by
   *  the host against what the lane may be given; anything wider refuses the spawn. Ignored while
   *  orchestration contracts are off. */
  contract?: unknown;
}

export interface SubagentBudgetSummary {
  complexity: Exclude<SubagentComplexity, "auto">;
  /** No-progress window. The lane is killed only after this long with nothing at all coming
   *  out of the child — not after this long of running. A lane that is still streaming, still
   *  running tools, or still waiting on a human keeps going. */
  idleTimeoutSeconds: number;
  /** Absolute ceiling on lane wall-clock time, excluding any stretch spent blocked on a human
   *  decision. Bounds a lane that stays busy forever without converging. */
  maxRuntimeSeconds: number;
  maxToolRounds: number;
}

export interface SubagentSpawnToolResult {
  ok: true;
  subRequestId: string;
  answer: string;
  toolRounds: number;
  usage: null;
  scratchFiles: [];
  budget: SubagentBudgetSummary;
  nextStep?: string;
  /** What the host observed, when the lane ran under a work contract. */
  receipt?: ReceiptSummary;
}

/** Why a lane ended without a usable answer. Drives the parent's retry-or-continue call:
 *  a timeout is worth respawning with more budget, a no_answer usually is not. */
export type SubagentFailureKind = "timeout" | "cancelled" | "no_answer" | "error";

/** One tool the delegated lane executed. */
export interface SubagentTraceEntry {
  tool: string;
  ok: boolean;
  summary: string;
}

/**
 * What a failed lane hands back.
 *
 * A bare error string forces the parent to choose blindly between respawning (paying the
 * full cost again, possibly to fail the same way) and giving up. The lane usually did real
 * work before it died — files read, findings established, sometimes a near-complete answer
 * cut off by the timeout — and that work is recoverable if the parent can see it. So a
 * failure returns the same evidence a success would, plus enough forensics to judge
 * whether the remaining gap is worth another lane.
 */
export interface SubagentSpawnFailureResult {
  ok: false;
  subRequestId: string;
  error: string;
  failureKind: SubagentFailureKind;
  budget: SubagentBudgetSummary;
  toolRounds: number;
  elapsedMs: number;
  stopReason: string;
  /** Whatever the lane produced before failing — on a timeout this is often complete
   *  enough to use as-is, which is the single most valuable field here. */
  partialAnswer: string;
  /** Tools the lane actually ran, oldest first, capped at SUBAGENT_TRACE_LIMIT. */
  executionTrace: SubagentTraceEntry[];
  /** Whether executionTrace dropped earlier entries to stay within the cap. */
  executionTraceTruncated: boolean;
  /** Distinct workspace paths the lane touched, so the parent can tell coverage from silence. */
  filesTouched: string[];
  /** Explicit retry-or-continue guidance, tailored to failureKind. */
  nextStep: string;
  /** What the host observed, when the lane ran under a work contract. */
  receipt?: ReceiptSummary;
}

export type SubagentProviderMessage =
  | {
    type: "subagent_lane_start";
    parentToolCallId: string;
    laneId: string;
    subRequestId: string;
    label: string;
    task: string;
    /** True when this reopens a lane that already ran, rather than starting a new one. The
     *  laneId is deliberately the original's, so without this flag the transcript cannot tell
     *  a resumed lane from a redundant start for one it is already showing. */
    isFollowUp?: boolean;
    /** What the lane may use, so a view of many lanes can show how much of each is spent. */
    budget?: SubagentBudgetSummary;
  }
  | {
    type: "subagent_lane_event";
    parentToolCallId: string;
    laneId: string;
    event: BaseAgentEvent;
  }
  | {
    type: "subagent_lane_complete";
    parentToolCallId: string;
    laneId: string;
    subRequestId: string;
    label: string;
    ok: boolean;
    answer: string;
    error?: string;
    elapsedMs: number;
    stopReason: string;
    toolRounds: number;
    budget: SubagentBudgetSummary;
  }
  | {
    type: "subagent_tool_result";
    result: SubagentSpawnFailureResult | SubagentSpawnToolResult;
  };

/** A conversation at one moment, for rewind. See AgentSession.captureRewindSnapshot. */
export interface SessionRewindSnapshot {
  messages: SessionMessage[];
  fullHistory: SessionMessage[];
  state: PersistedSessionState;
}

export interface ApprovalReviewRequest {
  toolCallId: string;
  toolName: string;
  category: ApprovalCategory;
  tier: string;
  description: string;
  unrecognizedCommand?: boolean;
  /** The call's arguments, for rules that depend on them (which file an edit targets). */
  input: Record<string, unknown>;
  /** Kinds of untrusted outside content this session has read: "web", "browser", "mcp", "service". */
  untrustedSources?: string[];
}

/** What the batch reviewer is told about the session the calls come from. */
export interface ApprovalBatchContext {
  untrustedSources: string[];
}

/** `bypassed`: nothing was reviewed, because the user has permissions bypassed. */
export type ApprovalReviewVerdict = { action: "allow" | "escalate"; reason: string; bypassed?: true };

export interface ApprovalBatchCandidate {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** Resolved destination for an MCP call, without credentials. */
  description?: string;
}

export interface SubagentSpawnRequest {
  parentSessionId: string;
  parentToolCallId: string;
  input: SubagentSpawnInput;
  signal?: AbortSignal;
  /** The parent's active request mode. A lane spawned while the parent plans is itself in plan
   *  mode — otherwise delegation would be a way around the read-only restriction. */
  requestMode?: ActiveRequestMode;
  /** A contract the host issued for this lane (a loop ticket). Never set from model input. */
  contract?: WorkContract;
}

export interface SubagentFollowUpInput {
  subRequestId: string;
  message: string;
  complexity?: SubagentComplexity;
}

export interface SubagentFollowUpRequest {
  parentSessionId: string;
  parentToolCallId: string;
  input: SubagentFollowUpInput;
  signal?: AbortSignal;
  /** See SubagentSpawnRequest.requestMode. */
  requestMode?: ActiveRequestMode;
}

export interface SubagentProvider {
  spawn(request: SubagentSpawnRequest): AsyncGenerator<SubagentProviderMessage>;
  /**
   * Resume a finished lane with a new message, keeping its accumulated context.
   *
   * Optional so a host can supply spawn-only delegation; AgentSession reports the
   * capability as unavailable rather than failing when this is absent.
   */
  followUp?(request: SubagentFollowUpRequest): AsyncGenerator<SubagentProviderMessage>;
}

export type AgentEvent = BaseAgentEvent
  | Exclude<SubagentProviderMessage, { type: "subagent_tool_result" }>;

/** Outcome of turning a model-visible MCP server id into something the runtime can contact.
 *  The failure carries prose because the agent's best next move depends on which failure it
 *  was — retry later, ask the user to authorize, or stop reaching for that server. */
export type McpServerResolution =
  | {
    ok: true;
    server: McpServer;
    /** The cached input schema of one of the server's tools, when it has been discovered. Lets a
     *  call with the wrong arguments fail before the user is asked to approve it. */
    toolSchema?: (toolName: string) => Record<string, unknown> | undefined;
    /** Set when the user chose to run this tool without asking: "always" (Always allow) or
     *  "read_only" (the server runs its read-only tools unasked). */
    autoApproval?: (toolName: string) => "always" | "read_only" | undefined;
    /** True for a tool the server marks destructive: it is gated as a destructive operation,
     *  which auto mode never approves on its own. */
    destructive?: (toolName: string) => boolean;
  }
  | { ok: false; message: string };

/** What the user said to a question card. A bare key list is the older form of an answer. */
export type QuestionCardReply =
  | Array<QuestionAnswer | string[]>
  | {
    answers: Array<QuestionAnswer | string[]>;
    /** Previews that failed on the user's screen after passing, or missing, the check beforehand. */
    previewProblems?: PreviewProblem[];
  };

export interface AgentSessionOptions {
  hookProvider?: HookProvider;
  /** Subscription-backed model calls; credentials never enter the API transports. */
  subscriptionStream?: SubscriptionStream;
  /** Set: messages go to this agent, which runs its own loop with its own tools. The session shows
   *  its work, gates what it asks permission for, and keeps the history. */
  externalAgent?: ExternalAgent;
  /** How the user wants their messages taken and the replies written. Read for every request. */
  communicationPrompt?: () => string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  workspaceRoot: string;
  runtime: LocalRuntime;
  /** Output of a shell command while it is still running. A side channel rather than an
   *  AgentEvent: the run loop is suspended awaiting the command, so it cannot yield until the
   *  command ends — by which point the live view would only be the final result again. */
  onToolOutput?: (event: ToolOutputEvent) => void;
  context: vscode.ExtensionContext;
  provider?: ProviderName;
  baseUrl?: string;
  /** AWS region + credentials for the Bedrock provider (provider === "bedrock"). */
  bedrock?: BedrockCredentials;
  /** Selects the Bedrock API path: "converse" (default) or "mantle" (Messages API). */
  bedrockApi?: "converse" | "mantle";
  /** Beta PAU context-metrics flag, read live rather than captured at session construction — a
   *  plain settings toggle for `blacksite.pau.enabled` doesn't flow through the message-handler
   *  paths that rebuild AgentSession on provider-setting changes, so a frozen boolean here could
   *  silently ignore a live toggle. AgentSession only imports `vscode` as a type (see the import
   *  at the top of this file), so the host supplies and owns this closure rather than a config
   *  read happening inside the class. */
  pauMetricsEnabled?: () => boolean;
  /** Rates for this lane's own provider/model, supplied the same way and for the same reason as
   *  `pauMetricsEnabled`: cache economics needs prices, AgentSession has no business owning a
   *  rate table, and the host already resolves one per provider/model. Undefined means unpriced,
   *  which the receipt reports as such rather than papering over with a default. */
  pauPricing?: () => ModelPricing | undefined;
  /** "on_demand" loads a small core of tools up front and the rest through tool_search (see
   *  agent/tool-loading.ts); "all" sends the whole catalog every request. Read live, like the PAU
   *  flag, so the setting takes effect on a running conversation. Absent means "all". */
  toolLoading?: () => "on_demand" | "all";
  /** Context-economy settings (src/context/flags.ts), read live like the PAU flag. Absent means
   *  every setting at its baseline: today's behaviour. */
  contextFlags?: () => ContextFlags;
  /** Directory under which this session's tool-result archive lives (one subdirectory per
   *  session id). Absent: results are archived in memory only. */
  contextArchiveRoot?: string;
  /** Chat's approval mode (see auto-approval-policy.ts). Consulted by the approval gate before anyone is
   *  prompted: "allow" runs the call once, "escalate" asks the user with the reason, null (ask
   *  mode) leaves the ordinary path in charge. Never consulted for a covered "Allow all" grant. */
  approvalReviewer?: (request: ApprovalReviewRequest) => Promise<ApprovalReviewVerdict | null>;
  /** The chat's own grants, for a lane delegated from it: "allow similar this turn" is an answer
   *  about the request, whichever agent carries it out. Only the chat clears them. */
  approvalGrants?: TurnApprovalGrants;
  /** Provisional, per-call decisions for one model tool batch. The runtime gate still checks each call. */
  approvalReviewerBatch?: (calls: ApprovalBatchCandidate[], context?: ApprovalBatchContext) => Promise<Record<string, ApprovalReviewVerdict>>;
  approvalReviewerBatchEnabled?: () => boolean;
  signal?: AbortSignal;
  maxIterations?: number;
  temperature?: number;
  maxTokens?: number;
  /** Provider/model output ceiling resolved from live catalog metadata or family metadata. */
  maxOutputTokens?: number;
  /** When true, ignore `maxTokens` and request the detected provider/model ceiling. Unknown
   *  models use the conservative MAX_ESCALATED_OUTPUT_TOKENS fallback. */
  maxTokensUnlimited?: boolean;
  /** Extended thinking for Claude models that support it (claude-3-7+, claude-4+). */
  thinking?: ThinkingConfig;
  /**
   * Reasoning depth for OpenAI reasoning models (o-series, gpt-5+). Accepts the full
   * ladder incl. the newer "none"/"minimal"/"xhigh" rungs; clamped per model family at
   * request time (see {@link resolveReasoningEffort}).
   */
  reasoningEffort?: OpenAIReasoningEffort;
  /**
   * Processing tier, on the routes that have one (see `serviceTiersFor`). "flex" runs at reduced
   * rates with queued, capacity-dependent latency — the request falls back to the standard tier if
   * there is no flex capacity.
   */
  serviceTier?: OpenAIServiceTier;
  /**
   * Use the OpenAI Responses API instead of Chat Completions for this session's turns.
   * Only takes effect for `provider: "openai"` on a reasoning model (o-series, gpt-5+) — a
   * no-op everywhere else (OpenRouter, non-reasoning OpenAI models). The benefit is reasoning
   * continuity across a tool-call round trip: the model's encrypted reasoning state from one
   * turn is replayed into the next, instead of Chat Completions' every-turn-from-scratch
   * reasoning. See {@link isOpenAIReasoningModel}.
   */
  useResponsesApi?: boolean;
  /** OpenAI's Pro mode, on the models that have it. */
  reasoningMode?: "standard" | "pro";
  /** Reasoning depths the provider's catalog lists for the model, where it lists them. */
  modelReasoningEfforts?: string[];
  /** Tool names to suppress — these are not passed to the model. */
  disabledTools?: string[];
  /**
   * Service families (github/gitlab/jira/confluence/salesforce) whose credentials are
   * configured. Only these are advertised to the model; the rest are withheld so the
   * catalog reflects real capability. Omit (undefined) to advertise all service tools —
   * back-compat for callers that don't resolve credentials up front.
   */
  configuredServices?: ReadonlySet<string>;
  /**
   * Supplies the live "Current workspace state" block, refreshed before every provider
   * turn (including internal post-tool continuations).
   * Injected at the message tail so it stays current without invalidating the cached
   * static system prompt. Omit to send no live workspace block.
   */
  workspaceContextProvider?: () => Promise<string | WorkspaceContextParts>;
  /** Provides service-layer credentials for github/gitlab/jira/confluence/salesforce calls. */
  serviceKeyProvider?: (service: string) => Promise<string | undefined>;
  /** Provides the user-configured credential destination for non-GitHub integrations.
   *  Service tool schemas intentionally do not expose these origins to the model. */
  serviceEndpointProvider?: (service: string) => Promise<string | undefined> | string | undefined;
  /** Resolves a model-visible server ID to a user-configured MCP destination. The model never
   *  receives or supplies raw process commands, URLs, headers, or credentials — and the
   *  resolved descriptor carries the tool policy that decides which of the server's tools it
   *  is allowed to see at all. Async because resolution refreshes OAuth tokens.
   *
   *  A failure returns its own message: "not configured", "requires authorization", and
   *  "rejected because the URL is not HTTPS" call for very different responses from the
   *  agent, and collapsing them into one string costs it a turn guessing which happened. */
  mcpServerProvider?: (serverId: string) => Promise<McpServerResolution> | McpServerResolution;
  /** The admitted tools of enabled MCP servers as typed definitions (mcp__<server>__<tool>).
   *  Each dispatches through mcp.call_tool, so it is resolved and gated like mcp_call_tool. */
  mcpToolCatalog?: () => readonly McpTypedTool[];
  /** Chromium runner — enables browser_* tools via local Playwright instance. */
  browserRunner?: BrowserRunner;
  /** Backs the web_* research tools. `anchor` identifies the tool call on whose behalf the work
   *  runs, so an approval it raises is shown as that call's own gate in the transcript.
   *  `context` carries facts only the session knows (which provider route is running). */
  researchProvider?: {
    dispatch(action: string, payload: Record<string, unknown>, signal?: AbortSignal, anchor?: { toolCallId: string; toolName: string }, context?: ResearchContext): Promise<unknown>;
    /** The model provider's own web search, when it is on for this chat. */
    hostedSearch?(route: HostedSearchRoute): HostedSearchPolicy | undefined;
    /** Whether searches go to Brave, whose queries stay out of the transcript. */
    searchesWithBrave?(): boolean;
  };
  /** Retained execution-run coordinator backing the sequence_* tool family. */
  sequenceProvider?: SequenceToolProvider;
  /** Parent-only supervised ticket-loop proposal and control surface. */
  loopProvider?: LoopToolProvider;
  /** Resolves question_card tool calls by presenting the questions to the user and returning an
   *  answer for each, index-aligned with the input array. */
  questionCardProvider?: (toolCallId: string, questions: QCardQuestion[]) => Promise<QuestionCardReply>;
  /** Workspace-relative stylesheet paths from `blacksite.preview.projectStylesheet`. Passed in
   *  rather than read here because this module imports vscode as a type only. */
  previewStylesheetPaths?: string[];
  /** Resolves approval-gated tool calls through the extension UI instead of a modal host prompt. */
  approvalProvider?: (toolCallId: string, toolName: string, description: string, tier: string) => Promise<ApprovalDecision>;
  /** Backs the memory_* tools with persistent project memory/context storage. */
  memoryProvider?: MemoryProvider;
  /** Backs the plan_* and todo_* tools with persistent workspace planning state. */
  planningProvider?: PlanningProvider;
  /** Backs the ticket_* tools with the project's durable local work queue. */
  ticketProvider?: TicketToolProvider;
  /** Backs the map_note_* tools with persistent Codebase Map working memory. */
  graphProvider?: GraphAnnotationProvider;
  /**
   * How hard to push for a Codebase Map note after an edit (`blacksite.graph.agentNotes`).
   * "suggest" (the default) lists it in the closing checklist as optional; "require" also forces
   * up to MAX_NOTE_ENFORCEMENT_CONTINUATIONS extra turns; "off" never mentions it. What changed is
   * recorded on the map automatically in every mode, so a note is for what is not obvious.
   */
  mapNotes?: "suggest" | "require" | "off" | (() => "suggest" | "require" | "off");
  /**
   * True for a delegated subagent lane. Its edits and checks are relayed into the parent's own
   * completion tracking, so the lane lists what is outstanding but is never forced to spend its
   * small iteration budget clearing it — the parent does that once, for the combined work.
   */
  delegatedLane?: boolean;
  /**
   * #20: watch for false progress (the same failure despite edits, edits that are undone and
   * redone, reads that return nothing new). `observe` reports each signal as a diagnostic;
   * `nudge` also asks the agent to change approach. Absent: nothing is watched.
   */
  progressSignals?: { mode: "observe" | "nudge"; thresholds?: Partial<ProgressThresholds> };
  /**
   * The work contract this session runs under (a delegated lane with orchestration contracts on).
   * Writes its tools name outside the contract's territory go through an approval first, and the
   * session records what it changed and checked for the lane's receipt. See src/orchestration.
   */
  workContract?: ActiveWorkContract;
  /**
   * Concurrency claims (blacksite.orchestration.claims): checked right before each write this
   * session makes, so two lanes cannot silently write one file at once. A lane's claims can refuse
   * a write; the main chat session's only warn. Shell commands are diffed afterwards.
   */
  claims?: SessionClaims;
  /** Backs the read-only work_graph tool ("work.*" runtime types). Absent: the tool is not offered. */
  workGraphProvider?: { enabled?(): boolean; dispatch(op: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> };
  /** Probe installed toolchains again (workspace_refresh): something may have been installed since. */
  refreshToolchains?: () => Promise<void>;
  /** Backs the db_* tools with the embedded database surface (read-only + classify). */
  dataProvider?: DataToolProvider;
  /** Databases outside the project that the user shared with the agent (src/database). */
  databaseProvider?: DatabaseToolProvider;
  /** Backs the reference_* tools with permanent per-conversation attachment storage. */
  referenceProvider?: ReferenceToolProvider;
  /** Backs the skill_* tools with the workspace/user/bundled skill catalog. */
  skillProvider?: SkillToolProvider;
  /** True when the active model can see image content blocks directly. A function is read on every
   *  use, so capability metadata that arrives after the session was built (a live model catalog)
   *  still applies to it. */
  supportsVision?: boolean | (() => boolean);
  /** Whether the active model takes sound and video, read on every use like {@link supportsVision}. */
  mediaSupport?: () => MediaSupport;
  /** Describes an image via a secondary model, for reference_zoom_image when supportsVision is false. */
  visionFallbackProvider?: VisionFallbackProvider;
  /** Asks a model that took no part what is weakest about something that was made. */
  freshLookProvider?: FreshLookProvider;
  /** Backs the file_edit tool with a diff-preview-and-apply flow in the editor. */
  editProvider?: EditProvider;
  /**
   * Collects language-server diagnostics for freshly mutated files (host-side, needs
   * vscode). When present, a successful file_write result gains the same `diagnostics`
   * field file_edit and the mutating code_* tools already attach — every mutation then
   * reports its fallout in the same turn, instead of file_write alone needing a
   * follow-up code_diagnostics round.
   */
  mutationDiagnosticsProvider?: (paths: string[]) => Promise<unknown | undefined>;
  /** Workspace-relative paths VS Code still holds diagnostics for that are gone from disk. Backs
   *  workspace_refresh's report of which diagnostics are stale. */
  staleDiagnosticFiles?: () => string[];
  /** Every open workspace folder. Tracked paths from language-server edits are relative to their
   *  own folder, and map ids lead with its name, so "is this file still on disk" needs them all. */
  workspaceRoots?: () => string[];
  /**
   * Snapshots the files each tool call is about to write so the change can be reopened as a
   * VS Code diff later (host-side, needs vscode — see edit-diff-journal.ts). Purely
   * observational: both hooks swallow their own failures, and the summaries they return only
   * ever add a `diffs` field to the tool-result event.
   */
  editDiffJournal?: {
    captureBefore(toolCallId: string, toolName: string, input: Record<string, unknown> | undefined): Promise<void>;
    captureAfter(toolCallId: string, ok: boolean): Promise<ToolDiffSummary[]>;
    /** Snapshot files a call changes that its input did not name (see EditDiffJournal.captureFiles). */
    captureFiles?(toolCallId: string, toolName: string, relPaths: readonly string[]): Promise<void>;
  };
  /** Backs the report_problems tool with VS Code's Problems panel. */
  diagnosticsProvider?: DiagnosticsProvider;
  /** Backs the code_* tools with VS Code's language-server intelligence. */
  lspProvider?: LspProvider;
  /** HTTP-Referer header for OpenRouter requests. Defaults to "https://blacksite.dev". */
  httpReferer?: string;
  /** X-Title header for OpenRouter requests. Defaults to "Blacksite". */
  xTitle?: string;
  /** OpenRouter provider-routing preferences (order, fallback policy, ZDR, sort). */
  openrouterProvider?: OpenRouterProviderPreferences;
  /** OpenRouter model fallback list — sent as the top-level `models` field alongside
   *  `model`; OpenRouter tries them in order if the primary is rate-limited/unavailable. */
  openrouterFallbackModels?: string[];
  /** Sampling controls beyond temperature (top_p, top_k, penalties, seed …). Only the
   *  subset {@link modelSupportedParameters} says the routed model accepts is sent. */
  sampling?: Partial<Record<SamplingKey, number | undefined>>;
  /** Request parameters the active model accepts, from the provider catalog
   *  (ModelInfo.supportedParameters). Undefined falls back to the OpenAI-compatible core. */
  modelSupportedParameters?: string[];
  /** Prompt-cache breakpoint TTL for every provider path that marks `cache_control`
   *  (Anthropic, Bedrock Mantle, OpenRouter). Omit for the "5m" default. */
  cacheTtl?: CacheTtl;
  /** Bedrock Converse: map `model_context_window_exceeded` to a context overflow (compaction)
   *  rather than a protocol violation. Read per turn so the setting applies without a restart;
   *  absent means on (`blacksite.bedrock.extendedStopReasons`). */
  bedrockExtendedStopReasons?: () => boolean;
  /**
   * Anthropic fast mode (beta fast-mode-2026-02-01, Opus 4.8/4.7 only, first-party API).
   * Runs the same model at up to 2.5x higher output tokens/sec at premium pricing. No-op on
   * an ineligible model or a non-Anthropic provider — see {@link supportsFastMode}.
   */
  fastMode?: boolean;
  /**
   * Task budget (beta task-budgets-2026-03-13) in tokens — gives the model a self-paced
   * ceiling for an agentic loop instead of an enforced per-response cut-off. Minimum 20,000
   * (clamped up). Anthropic-direct only (not available on Bedrock/Vertex/Foundry); no-op on
   * an ineligible model — see {@link supportsTaskBudget}.
   */
  taskBudgetTokens?: number;
  /**
   * Context editing (beta context-management-2025-06-27) — clears stale tool_use/tool_result
   * content server-side before the model sees it, keeping the effective prompt lean without
   * summarizing. Available on Anthropic-direct and Bedrock Mantle.
   */
  contextEditingEnabled?: boolean;
  /**
   * Server-side compaction (beta compact-2026-01-12) in input tokens — when the conversation's
   * input reaches this size, the API summarizes earlier history into a `compaction` content
   * block server-side before generating, and automatically drops everything before that block
   * on future requests. Minimum 50,000 (clamped up). Undefined/0 disables it. Available on
   * Anthropic-direct and Bedrock Mantle. When set, the session skips its own client-side
   * auto-compaction trigger for this provider — running both would double-summarize and waste
   * a full extra model call for no benefit.
   */
  compactionTriggerTokens?: number;
  /**
   * Server-side refusal fallback (beta server-side-fallback-2026-06-01) for Claude Fable 5 /
   * Mythos 5 — retries a policy-declined turn on claude-opus-4-8 within the same request.
   * Anthropic recommends opting in by default; set `false` to disable. No-op on non-Fable
   * models or on Bedrock Mantle (the server-side param isn't available there — see the
   * skill's refusal-fallback docs for the client-side-middleware alternative this session
   * does not implement).
   */
  refusalFallbackEnabled?: boolean;
  /** Maximum number of concurrent parallel subagent lanes per turn. Default: 4. */
  subagentMaxConcurrent?: number;
  /** How long a background call is given to end or fail on the spot. Tests shorten it. */
  backgroundGraceMs?: number;
  /** Spawns delegated child sessions that stream into nested transcript lanes. */
  subagentProvider?: SubagentProvider;
  /** Persist checkpoints for resume; disable for delegated child sessions. */
  checkpointingEnabled?: boolean;
  /** Maximum context window for the current model (tokens). Used for the context usage meter. */
  contextLength?: number;
  /**
   * Transient-failure retry policy for provider calls (429 / 529 / 5xx / dropped sockets).
   * Omit for {@link DEFAULT_RETRY_POLICY}. Set `{ maxAttempts: 1, … }` to disable retrying.
   */
  retryPolicy?: RetryPolicy;
  /**
   * How long to keep waiting out a provider outage once the fast retries are used up, in ms. Read
   * on every failure so a plan run can start or end mid-session. Zero or absent fails the turn as
   * before. Only a plan run sets this: an unattended run should survive a few minutes of outage,
   * where a typed message is better answered quickly with an error.
   */
  providerOutageWaitMs?: () => number;
  /**
   * How a confirm-tier (write/network/destructive) tool call is resolved when no
   * interactive approver is wired — i.e. autonomous/headless runs and delegated
   * subagents. "interactive" (default) prompts via the host modal and can block
   * indefinitely; "deny" refuses with an actionable error so the model can adapt;
   * "allow" auto-confirms. Ignored when an approvalProvider is supplied.
   */
  autonomousApprovalPolicy?: "interactive" | "deny" | "allow";
  /** When set, enables model-based compression of older history once the context fills up. */
  compressionProvider?: CompressionProvider;
  /** Every long-running process in this window, whichever chat started it. */
  runningProcesses?: () => RunningProcess[];
  /** Learns from commands that ran, and is told when one did not do what it was for. */
  commandMemory?: { record(run: CommandRun): void; correct(command: string, why: string): boolean };
  /** Percentage of contextLength (0–100) that triggers compression. Default: 60. */
  compressionTriggerPct?: number;
  /** Wait for automatic compaction before continuing; defaults to background. */
  compressionMode?: "background" | "paused";
  /** Number of most-recent messages to keep verbatim after compression. Default: 20. */
  compressionKeepRecent?: number;
  /** Provides the agent's transcript_read tool with access to the full uncompressed history. */
  transcriptProvider?: TranscriptProvider;
  /** Creates long-form Markdown deliverables as conversation-scoped attachments. */
  transcriptDocumentProvider?: TranscriptDocumentProvider;
  /** Checks, saves, and edits the diagrams kept with the project. Enables the diagram_* tools. */
  diagramProvider?: DiagramProvider;
  /** Semantic memory index — enables tool-call similarity injection and rolling transcript chunk search. */
  agentMemoryIndex?: AgentMemoryIndex;
  providerTurnSessionFactory?: (session: AgentSession) => ProviderTurnSession;
  /** Streams the model turns instead of the built-in client for `provider` (a gateway that holds the
   *  credentials, a recorded transport in tests). Requests are built exactly as for the built-in one. */
  modelTransport?: ModelTransport;
}

export interface MemoryProvider {
  append(note: string): void;
  readMemory(): string;
  readContext(): string;
  /** Persist a settled UI/visual decision to .blacksite/ui-preferences.json. Optional so a host
   *  without preference storage still satisfies the contract; see {@link recordUiPreferenceFromAnswer}
   *  for why this is captured by the harness rather than left to the agent to remember. */
  recordUiPreference?(entry: UiPreferenceRecord): void;
}

/** Routes db_* tool calls to the embedded database surface. Writes are never executed. */
export interface DataToolProvider {
  dispatch(op: string, payload: Record<string, unknown>, ctx?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
}

/** Routes reference_* tool calls to permanent per-conversation attachment storage, scoped by sessionId. */
export interface ReferenceToolProvider {
  dispatch(op: string, payload: Record<string, unknown>, ctx: { sessionId: string; signal?: AbortSignal }): Promise<Record<string, unknown>>;
}

/** Structurally matches src/skills/skill-tools.ts's SkillToolProvider; declared here so the
 *  session keeps its no-vscode, no-store dependency shape like every other provider port. */
export interface SkillToolProvider {
  dispatch(
    op: string,
    payload: Record<string, unknown>,
    ctx: { sessionId: string; loaded: readonly string[] },
  ): Promise<Record<string, unknown> & { loadedBody?: { name: string; markdown: string } }>;
}

/** Describes an image via a configured secondary model, for models with no vision support. */
export type { FreshLookProvider };
export interface VisionFallbackProvider {
  describeImage(mediaType: string, base64Data: string, instruction: string): Promise<string>;
}

export interface CompressionProvider {
  /** The built-in compressor owns retries and a total deadline; do not retry it again. */
  handlesRetries?: boolean;
  compress(messages: AgentMessage[]): Promise<string>;
}

export interface TranscriptProvider {
  getFullHistory(): AgentMessage[];
}

/** Routes transcript_document to durable storage tied to the current conversation. */
export interface TranscriptDocumentProvider {
  dispatch(op: string, payload: Record<string, unknown>, ctx: { sessionId: string }): Promise<Record<string, unknown>>;
}

/** Routes the diagram tools to the project's saved diagrams and the diagram checker. */
export interface DiagramProvider {
  dispatch(op: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/** Options for {@link AgentSession.send}. */
/**
 * Who started a turn. A turn the user typed starts with no standing approvals; a turn the harness
 * starts on the user's behalf (the plan conductor, a Stop hook, a resume) is the same request
 * carrying on, so it keeps the "Allow all" answers already given for it.
 */
export type TurnOrigin = "user" | "run" | "conductor" | "resume" | "stop_hook" | "steer";

export interface SendOptions {
  /** Pictures, sounds and videos to put in the turn. What the model cannot take is left out. */
  media?: MediaBlock[];
  requestMode?: RequestMode;
  preserveRequestMode?: boolean;
  /** Who started this turn. Absent means a user message. */
  origin?: TurnOrigin;
  userText?: string;
  /** Image attachments the caller left out because the model is not vision-capable, so the turn
   *  can say so where the user will see it rather than only in a note to the model. */
  withheldImages?: number;
}
