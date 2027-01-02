/* Central webview store. Holds all UI + conversation state, dispatches incoming
   host messages into the chat model, and exposes typed actions that post back.
   Subscribed via useSyncExternalStore over a monotonic version counter. */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { normalizeCommunication, type Communication } from "../../../shared/communication";
import { useRef, useSyncExternalStore } from "react";
import { post as rawPost, onMessage } from "./bridge";
import { countLabel, readNum, readStr } from "./format";
import {
  type ChatGptState,
  defaultBedrockModel,
} from "@blacksite-agent/llm";
import type {
  AntigravityState, ApprovalDecision, ApprovalMode, ClaudeEffort, ExtendedSettings, HistorySession, IncomingMessage, KeyStatus, LogStats,
  MemoryStats, ModelInfo, OpenRouterConfig, OutgoingMessage, ProviderName, QuestionAnswer, ReasoningEffort,
  ReferenceAttachmentInfo, ServiceTier, SubagentProfile, SubagentSettings, TranscriptDocumentData,
  RequestMode, SamplingKey, ProjectSetupState, AttentionItem, PlanRunCharterInput, PlanRunView, PreflightReport,
} from "./protocol";
import { toAnswer } from "../../../shared/questions";

/** Typed post — narrows to the chat webview's outbound protocol. */
function post(message: OutgoingMessage): void {
  rawPost(message);
}
import {
  addQuestionCard, answerQuestionCard, appendText, appendThinking, applyApprovalPending, applyTurnError,
  applyApprovalResult, applyApprovalReview, truncateTurnsFrom, applyDiagnostic, applyProviderActivity, applyToolResult, applyToolOutput, chooseApprovalDecision, createChatState, createUserTurn,
  checkpointLiveResponse, currentRoundHasText, deliverSteers, ensureLaneTurn, ensureParentLiveTurn, ensureToolCall,
  expireApproval, expireOpenGates, expireQuestionCard, finalizeThinking, finalizeTurn, lastUserRequest,
  pendingSeqClock, removeSteers, resetConversation, resetLiveResponse, resolveStreamTurn, restoreConversation, resumePendingSeq, setQuestionDraft, setSteerState, type ChatState,
} from "./chat-model";
import { decodePageState, encodePageState } from "./page-state";
import { resolveSlashCommand } from "./slash-commands";
import { noteArmed, setQuarantine } from "./render-guard";
import { emptyCost, emptyUsage, type CostTotals, type UsageTotals } from "./tokens";
import { findModelByQuery } from "../components/settings/helpers";
import type { SectionId as SettingsSection } from "../components/settings/search";

export type ViewName = "chat" | "history" | "settings";

export interface Lightbox {
  dataUrl: string;
  label: string;
}

/** Where the reader was in the transcript, held by a turn so that nothing added below moves it. */
export interface ReadingPlace {
  turnId: string;
  /** How far the turn's top edge was below the top of the view, in pixels. */
  offset: number;
  /** How many turns were mounted. */
  shown: number;
}

export interface Store {
  chatgpt: ChatGptState;
  antigravity: AntigravityState;
  /** The host has sent what this page starts from. Until then an empty chat may just be loading. */
  restored: boolean;
  /** Changes when the page takes over another page's state, so views start again from it. */
  pageKey: number;
  /** What is typed in the composer and the files picked for it, kept while another view is up. */
  composer: { text: string; mentions: string[] };
  /** Null while following the latest message. */
  readingPlace: ReadingPlace | null;
  view: ViewName;
  /** The files and session details above the status line are open. */
  detailsOpen: boolean;
  chat: ChatState;
  settings: ExtendedSettings;
  keyStatus: KeyStatus;
  allModels: ModelInfo[];
  modelsLoading: boolean;
  modelsError: string | null;
  /** Live listing succeeded but is incomplete (e.g. Bedrock hid models the account cannot
      invoke on-demand). Not an error — the list on screen is real, not a fallback. */
  modelsNotice: string | null;
  /** Per-provider model cache — populated whenever any provider's models are fetched. */
  providerModels: Partial<Record<ProviderName, ModelInfo[]>>;
  /** Per-provider loading state for independent fetches. */
  providerModelsLoading: Partial<Record<ProviderName, boolean>>;
  /** When each provider's models last arrived — drives refreshModels' short TTL. */
  providerModelsFetchedAt: Partial<Record<ProviderName, number>>;
  memoryStats: MemoryStats | null;
  logStats: LogStats | null;
  history: HistorySession[];
  pendingCtx: { text?: string; label?: string } | null;
  mentionItems: string[];
  mentionQuery: string;
  lightbox: Lightbox | null;
  /** A tool call to expand and scroll to (the live-action strip asks for its own call), cleared once shown. */
  revealToolCallId: string | null;
  /** The project's compiled stylesheet, pushed once by the host so question-card previews render
   *  against the real design system instead of hand-written CSS. Empty until it arrives, and
   *  empty for good on an install with no stylesheet — previews then fall back to the bridged
   *  theme variables alone. See src/preview-assets.ts. */
  previewProjectCss: string;
  focusNonce: number;
  /** A follow-up message typed while the agent is running; auto-sent when the turn ends. */
  queuedMessage: string | null;
  /** Profile captured with the queued message so changing the composer cannot reroute it. */
  queuedRequestMode: RequestMode | null;
  /** Profile selected for the next request; Auto resolves conservatively in the host. */
  requestMode: RequestMode;
  /** How approvals are handled, as the host last reported it. */
  approvalMode: ApprovalMode;
  /** Settings changed mid-run and are waiting for it to end. */
  settingsDeferred: boolean;
  /** Assistant turns the host can rewind to (before). */
  rewindableTurnIds: string[];
  /** Text to put in the composer, applied once per nonce (after a conversation rewind). */
  composerFill: { text: string; nonce: number } | null;
  /** Whether the slash-command help panel is pinned open. */
  slashHelpOpen: boolean;
  /** Aggregate token usage accumulated from provider usage events this session. */
  sessionUsage: UsageTotals;
  /** Aggregate estimated spend accumulated from provider usage events this session (see
      estimateUsageCostUsd in model-fetcher.ts — computed host-side, per event). */
  sessionCost: CostTotals;
  /** Files already ingested into permanent per-conversation storage, staged for the next send. */
  pendingAttachments: ReferenceAttachmentInfo[];
  /** Set while a picked/pasted file is being copied + extracted host-side. */
  attaching: boolean;
  attachError: string | null;
  /** Full text is fetched only after a document card expands. */
  transcriptDocuments: Record<string, TranscriptDocumentData>;
  /** Settings › Project setup, as the host last reported it. */
  projectSetup: ProjectSetupState | null;
  /** Bumped for every change that is not a targeted stream event, so memoised turns re-render. A
   *  streamed token bumps only the turn it belongs to; anything else could affect any turn. */
  renderRev: number;
  /** A request to show one Settings section (from the host), applied once per nonce. */
  settingsTarget: { section: SettingsSection; nonce: number; focus?: { toolchain?: string; project?: string } } | null;
  /** The plan run in progress (or the last one to finish, until it is dismissed). */
  planRun: PlanRunView | null;
  /** When `planRun` arrived, so its clock can keep ticking between updates. */
  planRunAt: number;
  /** Everything waiting on the user, most pressing first. */
  attention: AttentionItem[];
  /** The preflight card for a run about to start, or null. */
  runPreflight: PreflightReport | null;
  /** The last thing the host said about a run that the user should see, shown once. */
  runNotice: { level: "info" | "error"; message: string; nonce: number } | null;
  /** The step timeline is open. */
  timelineOpen: boolean;
  /** The run's queued decisions are open. */
  decisionsOpen: boolean;
  /** A run that ended and has been dismissed from the bar. */
  dismissedRunId: string | null;
}

const defaultSettings: ExtendedSettings = {
  provider: "anthropic",
  providerSettings: {},
  maxIterations: 40,
  disabledTools: [],
  compression: null,
};

export const store: Store = {
  restored: false,
  pageKey: 0,
  composer: { text: "", mentions: [] },
  readingPlace: null,
  view: "chat",
  detailsOpen: false,
  chat: createChatState(),
  settings: defaultSettings,
  keyStatus: {},
  chatgpt: { status: "disconnected", limits: [] },
  antigravity: { status: "unknown" },
  allModels: [],
  modelsLoading: false,
  modelsError: null,
  modelsNotice: null,
  providerModels: {},
  providerModelsLoading: {},
  providerModelsFetchedAt: {},
  memoryStats: null,
  logStats: null,
  history: [],
  pendingCtx: null,
  mentionItems: [],
  mentionQuery: "",
  lightbox: null,
  revealToolCallId: null,
  previewProjectCss: "",
  focusNonce: 0,
  queuedMessage: null,
  queuedRequestMode: null,
  requestMode: "auto",
  approvalMode: "ask",
  settingsDeferred: false,
  rewindableTurnIds: [],
  composerFill: null,
  slashHelpOpen: false,
  sessionUsage: emptyUsage(),
  sessionCost: emptyCost(),
  pendingAttachments: [],
  attaching: false,
  attachError: null,
  transcriptDocuments: {},
  projectSetup: null,
  renderRev: 0,
  settingsTarget: null,
  planRun: null,
  planRunAt: 0,
  attention: [],
  runPreflight: null,
  runNotice: null,
  timelineOpen: false,
  decisionsOpen: false,
  dismissedRunId: null,
};

let version = 0;
const listeners = new Set<() => void>();
let bumpScheduled = false;
/** Set when anything other than a targeted stream event changed, so every turn must re-render. */
let invalidateAll = false;

/**
 * Tell subscribers the store changed. With `targets`, only those turns are marked changed — the
 * streaming path, where a token can only have touched the turn it belongs to. Without, every turn
 * is invalidated, which is the safe default for the many things that can reach any of them
 * (approvals, settings, rewind, an expanded row).
 */
function bump(targets?: ReadonlyArray<ChatState["turns"][number] | undefined>): void {
  markChanged(targets);
  // Host streams can deliver many token events in one frame. Coalesce store
  // notifications so React renders at most roughly once per animation-sized
  // slice instead of once per token.
  if (bumpScheduled) return;
  bumpScheduled = true;
  setTimeout(() => {
    bumpScheduled = false;
    notify();
  }, 16);
}

/**
 * Tell subscribers now, inside the event being handled. Anything the user types into must use this.
 * A controlled input whose value has not changed by the end of its own event is put back to the old
 * one, so with bump() the next letter lands in the old text, and Enter submits the old answer.
 */
function bumpNow(targets?: ReadonlyArray<ChatState["turns"][number] | undefined>): void {
  markChanged(targets);
  notify();
}

function markChanged(targets?: ReadonlyArray<ChatState["turns"][number] | undefined>): void {
  if (!targets) { invalidateAll = true; return; }
  for (const turn of targets) {
    if (turn) turn.rev = (turn.rev ?? 0) + 1;
  }
}

function notify(): void {
  version += 1;
  if (invalidateAll) store.renderRev += 1;
  invalidateAll = false;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): number {
  return version;
}

/** Subscribe a component to all store changes. Returns the live store object. */
export function useStore(): Store {
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return store;
}

/**
 * Subscribe to one derived value. The component renders again only when the value changes, which
 * is what lets a settled turn ignore the stream of updates that a live one is producing — a
 * component that calls useStore() is re-rendered by every one of them.
 */
export function useStoreSelector<T>(select: (state: Store) => T, equal: (a: T, b: T) => boolean = Object.is): T {
  const cache = useRef<{ version: number; value: T } | null>(null);
  const read = (): T => {
    const cached = cache.current;
    if (cached && cached.version === version) return cached.value;
    const next = select(store);
    if (cached && equal(cached.value, next)) {
      cached.version = version;
      return cached.value;
    }
    cache.current = { version, value: next };
    return next;
  };
  return useSyncExternalStore(subscribe, read, read);
}

/** Streamed events whose effect is confined to the turn they name (and the live turn that holds a
 *  lane). Everything else may reach any turn and invalidates them all. */
const TARGETED_STREAM_EVENTS: ReadonlySet<string> = new Set([
  "stream_delta", "stream_thinking", "stream_tool_output", "stream_tool_background", "stream_provider_activity",
  "stream_iteration", "stream_tool_call", "stream_tool_result", "stream_usage",
]);

/* ── Handing the page over (src/chat/page-handoff.ts) ─────────────────── */

/** Left out of what the next page gets: it is sent again on load, asked for again when needed, or
 *  only makes sense on the page that was showing it. */
const NOT_HANDED_OVER = [
  "restored", "pageKey", "previewProjectCss", "history", "mentionItems", "mentionQuery", "lightbox",
  "revealToolCallId", "composerFill", "renderRev",
] as const satisfies ReadonlyArray<keyof Store>;

/** Run just before the state is read, by a view that only knows some of it from the page itself. */
const beforeHandover = new Set<() => void>();
export function onHandover(capture: () => void): () => void {
  beforeHandover.add(capture);
  return () => { beforeHandover.delete(capture); };
}

function handOver(): string {
  for (const capture of beforeHandover) capture();
  const saved: Partial<Store> = { ...store };
  for (const key of NOT_HANDED_OVER) delete saved[key];
  return encodePageState({ store: saved, pendingSeq: pendingSeqClock() });
}

function takeOver(state: string): void {
  const saved = decodePageState(state) as { store?: Partial<Store>; pendingSeq?: number } | undefined;
  if (!saved?.store?.chat) return;
  Object.assign(store, saved.store);
  for (const turn of store.chat.turns) turn.returning = true;
  resumePendingSeq(saved.pendingSeq ?? 0);
  store.pageKey += 1;
  if (store.view === "history") post({ type: "get_history" });
}

/** Fill the composer once. The number only has to differ from the last one a composer acted on. */
let fillSeq = 0;
function fillComposer(text: string): void {
  fillSeq += 1;
  store.composerFill = { text, nonce: fillSeq };
}

/* ── Incoming host messages ───────────────────────────────────────────── */

function handleIncoming(msg: IncomingMessage): void {
  const chat = store.chat;
  switch (msg.type) {
    case "page_park":
      post({ type: "page_state", state: handOver() });
      return; // nothing changed, and nothing needs drawing again

    case "page_resume":
      if (msg.state) takeOver(msg.state);
      break;

    case "page_restored":
      store.restored = true;
      break;

    case "history_restored":
      store.sessionUsage = emptyUsage();
      store.sessionCost = emptyCost();
      store.transcriptDocuments = {};
      store.readingPlace = null;
      if (msg.messages?.length) restoreConversation(chat, msg.messages);
      else { resetConversation(chat); chat.running = false; }
      break;

    case "render_quarantine":
      setQuarantine(msg.keys);
      break;

    case "render_guard_armed":
      noteArmed(msg.keys);
      break;

    case "inject_context":
      store.pendingCtx = { text: msg.text, label: msg.label };
      store.focusNonce += 1;
      break;

    case "stream_start": {
      chat.running = true;
      const live = chat.currentLiveTurnId ? chat.byId.get(chat.currentLiveTurnId) : undefined;
      const turn = live ?? ensureParentLiveTurn(chat, msg.id);
      // Only a turn the user did not start has anything to explain. A turn the user began already
      // has their message above it.
      if (!live && msg.origin && msg.origin !== "user" && msg.origin !== "steer") {
        turn.origin = msg.origin;
        if (msg.seam) turn.seam = msg.seam;
      }
      break;
    }

    case "plan_run_state":
      store.planRun = msg.run;
      store.planRunAt = Date.now();
      // A new run, or one that came back to life, brings the bar back.
      if (msg.run && store.dismissedRunId && msg.run.id !== store.dismissedRunId) store.dismissedRunId = null;
      if (!msg.run) { store.timelineOpen = false; store.decisionsOpen = false; }
      break;

    case "plan_run_notice":
      store.runNotice = { level: msg.level === "error" ? "error" : "info", message: String(msg.message ?? ""), nonce: (store.runNotice?.nonce ?? 0) + 1 };
      break;

    case "plan_run_preflight":
      store.runPreflight = msg.report;
      break;

    case "attention_state":
      store.attention = Array.isArray(msg.items) ? msg.items : [];
      break;

    case "run_handoff": {
      const turn = chat.byId.get(String(msg.id));
      if (turn && msg.text) turn.handoff = { reason: String(msg.reason ?? ""), text: String(msg.text) };
      break;
    }

    case "stream_subagent_lane_start":
      ensureLaneTurn(chat, msg);
      break;

    case "stream_iteration": {
      const turn = resolveStreamTurn(chat, msg);
      if (turn) {
        checkpointLiveResponse(turn);
        turn.iterations = Math.max(turn.iterations, readNum(msg.iteration) || 0);
      }
      break;
    }

    case "stream_thinking": {
      const turn = resolveStreamTurn(chat, msg);
      if (turn) appendThinking(turn, String(msg.text || ""));
      break;
    }

    case "stream_usage": {
      const it = readNum(msg.inputTokens) ?? 0;
      const cr = readNum(msg.cacheReadTokens) ?? 0;
      const cw = readNum(msg.cacheWriteTokens) ?? 0;
      const out = readNum(msg.outputTokens) ?? 0;
      const totalInput = it + cr + cw;
      const cl = readNum(msg.contextLength) ?? 0;
      if (cl > 0) chat.sessionContextLength = cl;
      // A delegated lane's prompt is its own, not this conversation's: letting it through moved the
      // context meter to the size of a subagent's prompt until the next turn of the chat itself.
      if (totalInput > 0 && !readStr(msg.laneId)) chat.lastInputTokens = totalInput;
      // Accumulate authoritative per-call usage into the live session total.
      const u = store.sessionUsage;
      store.sessionUsage = { input: u.input + it, output: u.output + out, cacheRead: u.cacheRead + cr, cacheWrite: u.cacheWrite + cw };
      // Cost is computed host-side per event (the only place that knows which model was active
      // for this exact call — see estimateUsageCostUsd). A billed event with no costUsd at all
      // means the model had no known pricing whatsoever, which also makes the running total partial.
      const billedTokens = it + out + cr + cw > 0;
      // A ChatGPT plan call has no dollar price to be missing; its credits arrive with the runtime.
      const priced = msg.costUsd != null || msg.subscription === true;
      store.sessionCost = {
        usd: store.sessionCost.usd + (readNum(msg.costUsd) ?? 0),
        partial: store.sessionCost.partial || !!msg.costPartial || (billedTokens && !priced),
      };
      break;
    }

    case "session_runtime": {
      const runtime = msg.runtime || null;
      chat.sessionRuntime = runtime;
      // Restore the persisted composer selection when opening a settled session. During a
      // live send, the host posts one pre-run snapshot before AgentSession applies the new
      // request mode; accepting that stale value would make the selected chip briefly jump.
      if (runtime?.requestMode && !chat.running) store.requestMode = runtime.requestMode;
      const ctxLen = readNum(runtime?.contextLength);
      const inputTokens = readNum(runtime?.lastInputTokens);
      if (ctxLen != null && ctxLen > 0) chat.sessionContextLength = ctxLen;
      if (inputTokens != null && inputTokens >= 0) chat.lastInputTokens = inputTokens;
      const spentUsd = readNum(runtime?.spentUsd);
      if (spentUsd != null && spentUsd >= 0) {
        store.sessionCost = { usd: spentUsd, partial: runtime?.spendPartial === true };
      }
      // The host's count is the one that survives a reload, so a reopened conversation shows the
      // tokens behind its cost. Live, it only confirms what the usage events already added up to.
      const totals = runtime?.tokenTotals;
      if (totals) {
        const count = (value: unknown): number => Math.max(0, readNum(value) ?? 0);
        store.sessionUsage = { input: count(totals.input), output: count(totals.output), cacheRead: count(totals.cacheRead), cacheWrite: count(totals.cacheWrite) };
      }
      break;
    }

    case "stream_provider_activity": {
      const turn = resolveStreamTurn(chat, msg);
      if (turn) applyProviderActivity(turn, readStr(msg.phase) || "idle", readStr(msg.message) || "Waiting for the provider");
      break;
    }

    case "stream_diagnostic": {
      const turn = readStr(msg.laneId) ? ensureLaneTurn(chat, msg) : store.chat.byId.get(chat.currentLiveTurnId || "") || null;
      if (turn) applyDiagnostic(turn, readStr(msg.level) || "info", readStr(msg.message) || "");
      break;
    }

    case "stream_delta": {
      const turn = resolveStreamTurn(chat, msg);
      if (turn) appendText(turn, String(msg.text || ""));
      break;
    }

    case "stream_reset": {
      const turn = resolveStreamTurn(chat, msg);
      if (turn) {
        resetLiveResponse(turn);
        // The retry notice itself arrives separately as a stream_diagnostic from the provider
        // layer, so the user sees *why* the answer restarted rather than it silently vanishing.
      }
      break;
    }

    case "stream_tool_call": {
      const turn = resolveStreamTurn(chat, msg);
      if (turn) ensureToolCall(chat, turn, { toolCallId: msg.toolCallId, toolName: msg.toolName, input: msg.input || {}, inputPreview: msg.inputPreview || "" });
      break;
    }

    case "stream_tool_output": {
      const turn = resolveStreamTurn(chat, msg);
      const call = turn && msg.toolCallId ? turn.toolCalls.get(msg.toolCallId) : undefined;
      if (call) applyToolOutput(call, Array.isArray(msg.chunks) ? msg.chunks : [], msg.capped === true);
      break;
    }

    case "stream_tool_background": {
      const turn = resolveStreamTurn(chat, msg);
      const call = turn?.toolCalls.get(readStr(msg.toolCallId));
      if (call) call.background = { purpose: readStr(msg.purpose) };
      break;
    }

    case "stream_tool_result": {
      const turn = resolveStreamTurn(chat, msg);
      if (turn) {
        const call = ensureToolCall(chat, turn, { toolCallId: msg.toolCallId, toolName: msg.toolName, input: {} });
        applyToolResult(turn, call, msg.result, msg.elapsedMs, msg.diffs);
      }
      break;
    }

    case "stream_approval_pending": {
      const turn = resolveStreamTurn(chat, msg);
      // An open gate means a run is blocked on the user, so the composer must show as busy.
      // Normally that's already true; it matters on the replay a reconnecting webview gets,
      // where this is the first evidence the webview has that a run is still in flight.
      chat.running = true;
      if (turn) {
        applyApprovalPending(
          chat,
          turn,
          msg.toolCallId || `approval_${Date.now()}`,
          String(msg.description || "Approval required"),
          String(msg.tier || ""),
          !!msg.unrecognizedCommand,
          String(msg.rationale || ""),
          String(msg.browserProposalId || ""),
          Array.isArray(msg.previews) ? msg.previews : [],
          { irreversible: msg.irreversible === true, similar: String(msg.similar || ""), rule: String(msg.rule || ""), only: String(msg.only || "") },
        );
      }
      break;
    }

    case "stream_approval_result": {
      const turn = readStr(msg.laneId) ? ensureLaneTurn(chat, msg) : store.chat.byId.get(chat.currentLiveTurnId || "") || null;
      if (turn) {
        applyApprovalResult(
          turn,
          msg.toolCallId || "",
          !!msg.granted,
          (msg.decision as ApprovalDecision | undefined) ?? (msg.granted ? "allow" : "deny"),
        );
      }
      break;
    }

    case "stream_approval_review": {
      const turn = readStr(msg.laneId) ? ensureLaneTurn(chat, msg) : store.chat.byId.get(chat.currentLiveTurnId || "") || null;
      if (turn && msg.toolCallId && (msg.verdict === "allowed" || msg.verdict === "escalated" || msg.verdict === "bypassed")) {
        applyApprovalReview(chat, turn, msg.toolCallId, msg.verdict, String(msg.reason || ""));
      }
      break;
    }

    case "rewind_points": {
      store.rewindableTurnIds = Array.isArray(msg.turnIds) ? msg.turnIds.map(String) : [];
      break;
    }

    case "rewind_applied": {
      if (msg.conversation && msg.turnId) {
        const typed = truncateTurnsFrom(chat, msg.turnId);
        const text = typeof msg.text === "string" ? msg.text : typed ?? "";
        fillComposer(text);
      }
      break;
    }

    case "approval_mode": {
      store.approvalMode = msg.mode === "auto" || msg.mode === "bypass" ? msg.mode : "ask";
      break;
    }

    case "settings_deferred": {
      store.settingsDeferred = msg.waiting === true;
      break;
    }

    case "preview_assets": {
      store.previewProjectCss = String(msg.projectCss ?? "");
      break;
    }

    case "stream_question_card": {
      const turn = resolveStreamTurn(chat, msg);
      chat.running = true; // see stream_approval_pending
      if (turn) addQuestionCard(chat, turn, String(msg.toolCallId || ""), Array.isArray(msg.questions) ? msg.questions : []);
      break;
    }

    case "stream_question_card_resolved": {
      const toolCallId = String(msg.toolCallId || "");
      const answers = Array.isArray(msg.answers) ? msg.answers : [];
      if (toolCallId) {
        for (const turn of chat.byId.values()) {
          const card = turn.questionCards.find((candidate) => candidate.toolCallId === toolCallId);
          if (!card) continue;
          answers.forEach((answer, questionIndex) => answerQuestionCard(turn, toolCallId, questionIndex, toAnswer(answer)));
          break;
        }
      }
      break;
    }

    // The host stopped waiting on a gate before the user answered it — cancelled run, cleared
    // conversation, or a host that restarted underneath the webview. Close the card here so it
    // stops soliciting an answer that could no longer reach the agent.
    case "stream_gate_expired": {
      const toolCallId = String(msg.toolCallId || "");
      if (!toolCallId) break;
      const reason = String(msg.reason || "This request is no longer waiting for a response.");
      for (const turn of chat.byId.values()) {
        const closed = msg.kind === "approval"
          ? expireApproval(turn, toolCallId, reason)
          : expireQuestionCard(turn, toolCallId, reason);
        if (closed) {
          applyDiagnostic(turn, "warn", reason);
          break;
        }
      }
      break;
    }

    case "stream_end": {
      const laneId = readStr(msg.laneId);
      const turn = laneId ? ensureLaneTurn(chat, msg) : store.chat.byId.get(chat.currentLiveTurnId || "") || null;
      if (turn) {
        finalizeThinking(turn);
        // A turn cannot end while the agent is still blocked on a gate, so anything still open
        // here belongs to a run that died (host restart, extension reload). Close it rather than
        // leaving a card in the action bar whose answer would go nowhere.
        expireOpenGates(turn, "The run ended before this was answered.");
        finalizeTurn(turn, { status: "complete", stopReason: String(msg.stopReason || ""), iterations: readNum(msg.iterations) ?? undefined });
      }
      if (!laneId) { chat.currentLiveTurnId = null; chat.running = false; flushQueuedMessage(); }
      break;
    }

    case "project_setup_state":
      store.projectSetup = msg.state;
      break;

    case "open_project_setup":
      store.view = "settings";
      store.settingsTarget = { section: "setup", nonce: (store.settingsTarget?.nonce ?? 0) + 1, focus: msg.focus };
      break;

    case "steer_state": {
      const ids = Array.isArray(msg.ids) ? msg.ids.map(String) : [];
      if (msg.state === "delivered") deliverSteers(chat, ids);
      else if (msg.state === "returned") {
        // The run was stopped before reading these: give the words back to the composer.
        const text = removeSteers(chat, ids).map((turn) => turn.text ?? "").filter(Boolean).join("\n\n");
        if (text) fillComposer(text);
      } else setSteerState(chat, ids, msg.state);
      break;
    }

    case "stream_subagent_lane_end": {
      const lane = ensureLaneTurn(chat, msg);
      if (lane) {
        if (readStr(msg.label)) lane.label = readStr(msg.label);
        if (readStr(msg.error)) lane.errorMessage = readStr(msg.error);
        // Scoped to the current round, not the whole lane: a follow-up's answer must still land
        // even though the lane has been talking since its original task.
        if (!currentRoundHasText(lane) && readStr(msg.answer)) appendText(lane, String(msg.answer));
        if (lane.status === "streaming") finalizeTurn(lane, { status: msg.ok === false ? "error" : "complete", stopReason: String(msg.stopReason || "") });
      }
      break;
    }

    case "stream_error": {
      const laneId = readStr(msg.laneId);
      if (laneId) {
        const turn = ensureLaneTurn(chat, msg);
        if (turn) {
          finalizeThinking(turn);
          // Rendered as its own callout under the turn (see ErrorCallout in Turn.tsx), not
          // appended to the reply as markdown, so it can't be mistaken for the agent's words.
          applyTurnError(turn, String(msg.message || "Unknown error"), msg.problem);
          expireOpenGates(turn, "The run failed before this was answered.");
          finalizeTurn(turn, { status: "error" });
        }
      } else {
        chat.lastConversationError = String(msg.message || "Unknown error");
        const live = store.chat.byId.get(chat.currentLiveTurnId || "") || null;
        if (live) {
          finalizeThinking(live);
          applyTurnError(live, chat.lastConversationError, msg.problem);
          expireOpenGates(live, "The run failed before this was answered.");
          finalizeTurn(live, { status: "error" });
          chat.currentLiveTurnId = null;
        } else {
          chat.problem = msg.problem ?? { kind: "unknown", title: "The run stopped", detail: chat.lastConversationError, actions: [] };
        }
        chat.running = false;
      }
      break;
    }

    case "clear":
      chat.sessionContextLength = 0;
      chat.lastInputTokens = 0;
      chat.sessionRuntime = null;
      resetConversation(chat);
      chat.running = false;
      store.view = "chat";
      store.readingPlace = null;
      store.queuedMessage = null;
      store.queuedRequestMode = null;
      store.requestMode = "auto";
      store.slashHelpOpen = false;
      store.sessionUsage = emptyUsage();
      store.sessionCost = emptyCost();
      store.transcriptDocuments = {};
      break;

    case "chatgpt_state":
      store.chatgpt = msg.state;
      break;
    case "antigravity_state":
      store.antigravity = msg.state;
      break;
    case "settings_data":
      if (msg.settings) store.settings = msg.settings;
      store.keyStatus = msg.keyStatus || {};
      store.allModels = msg.models || [];
      if (msg.settings?.provider && msg.models) {
        store.providerModels = { ...store.providerModels, [msg.settings.provider]: msg.models };
      }
      store.memoryStats = msg.memoryStats || null;
      store.logStats = msg.logStats || null;
      store.modelsError = null;
      store.modelsNotice = null;
      store.modelsLoading = false;
      break;

    case "memory_stats":
      store.memoryStats = msg.stats || null;
      break;

    case "models_loading":
      if (msg.provider) {
        store.providerModelsLoading = { ...store.providerModelsLoading, [msg.provider]: true };
      }
      store.modelsLoading = true;
      store.modelsError = null;
      store.modelsNotice = null;
      break;

    case "models_data": {
      const p = msg.provider;
      if (p) {
        store.providerModelsLoading = { ...store.providerModelsLoading, [p]: false };
        if (msg.models) store.providerModels = { ...store.providerModels, [p]: msg.models };
        // Only a real API listing counts as "fresh" — a fallback (no key, fetch error)
        // must not suppress the next open's retry via the TTL.
        if (msg.source === "api") store.providerModelsFetchedAt = { ...store.providerModelsFetchedAt, [p]: Date.now() };
      }
      store.modelsLoading = false;
      if (p === store.settings.provider) {
        store.allModels = msg.models || [];
        store.modelsError = msg.error || null;
        store.modelsNotice = msg.notice || null;
      }
      break;
    }

    case "history_data":
      store.history = msg.sessions || [];
      break;

    case "key_status_update":
      store.keyStatus = msg.keyStatus || {};
      break;

    case "files_data":
      store.mentionItems = Array.isArray(msg.files) ? msg.files : [];
      store.mentionQuery = typeof msg.query === "string" ? msg.query : "";
      break;

    case "attachments_added":
      store.attaching = false;
      store.attachError = null;
      if (msg.attachments?.length) {
        const existing = new Set(store.pendingAttachments.map((a) => a.id));
        store.pendingAttachments = [
          ...store.pendingAttachments,
          ...msg.attachments.filter((a) => !existing.has(a.id)),
        ];
      }
      break;

    case "attach_error":
      store.attaching = false;
      store.attachError = msg.message || "Failed to attach file.";
      break;

    case "transcript_document_data":
      store.transcriptDocuments = {
        ...store.transcriptDocuments,
        [msg.documentId]: { documentId: msg.documentId, markdown: msg.markdown, error: msg.error },
      };
      break;
  }
  if (TARGETED_STREAM_EVENTS.has(msg.type)) {
    const named = msg as { id?: string; laneId?: string };
    bump([
      named.laneId ? chat.byId.get(named.laneId) : undefined,
      named.id ? chat.byId.get(named.id) : undefined,
      // A lane is drawn inside the turn that spawned it.
      chat.currentLiveTurnId ? chat.byId.get(chat.currentLiveTurnId) : undefined,
    ]);
  } else {
    bump();
  }
}

/* ── Actions (webview → host) ─────────────────────────────────────────── */

export const actions = {
  /** Ask the host to read a plan and report what a run of it would involve. */
  requestRunPreflight(planId: string): void {
    post({ type: "plan_run_preflight", planId });
  },
  closeRunPreflight(): void {
    store.runPreflight = null;
    bump();
  },
  startPlanRun(planId: string, charter: PlanRunCharterInput): void {
    store.runPreflight = null;
    store.dismissedRunId = null;
    post({ type: "plan_run_start", planId, charter });
    bump();
  },
  pausePlanRun(): void { post({ type: "plan_run_pause" }); },
  restoreToStep(phaseId: string, stepId: string): void { post({ type: "plan_run_restore_step", phaseId, stepId }); },
  openRunReport(): void { post({ type: "plan_run_report" }); },
  showRunOnMap(): void { post({ type: "plan_run_show_map" }); },
  reviewChanges(scope: "run" | "conversation"): void { post({ type: "plan_run_review_changes", scope }); },
  /** Answer a decision the run queued while the user was away. */
  answerRunDecision(id: string, outcome: "approve" | "decline" | "answer", answers?: QuestionAnswer[]): void {
    post({ type: "plan_run_decision", id, outcome, ...(answers ? { answers } : {}) });
  },
  /** List the isolated copies of this repository, to open or remove one. */
  openRunCopies(): void { post({ type: "plan_run_open_copy" }); },
  toggleDecisions(open?: boolean): void {
    store.decisionsOpen = open ?? !store.decisionsOpen;
    bump();
  },
  /** Scroll the transcript to a turn, e.g. the one that finished a step. */
  revealTurn(turnId: string): void {
    store.view = "chat";
    bump();
    // The element only exists once the chat view has rendered.
    setTimeout(() => {
      const target = document.getElementById(`turn-${turnId}`);
      if (target) target.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 40);
  },
  /** Open Settings at one section. */
  openSettingsSection(section: SettingsSection): void {
    store.view = "settings";
    store.settingsTarget = { section, nonce: (store.settingsTarget?.nonce ?? 0) + 1 };
    bump();
  },
  openProjectSetup(): void { actions.openSettingsSection("setup"); },
  /** Carry on after a failed run. The conversation, with the work done so far, is already saved. */
  continueRun(): void {
    if (!store.chat.running) actions.sendMessage("Continue where you left off.", []);
  },
  resumePlanRun(): void { post({ type: "plan_run_resume" }); },
  stopPlanRun(): void { post({ type: "plan_run_stop" }); },
  retryProviderNow(): void { post({ type: "plan_run_retry_provider" }); },
  toggleTimeline(open?: boolean): void {
    store.timelineOpen = open ?? !store.timelineOpen;
    bump();
  },
  /** Hide the bar for a run that has ended and been read. */
  dismissRun(): void {
    store.dismissedRunId = store.planRun?.id ?? null;
    store.timelineOpen = false;
    bump();
  },
  setView(view: ViewName): void {
    store.view = view;
    if (view === "settings") post({ type: "get_settings" });
    if (view === "history") post({ type: "get_history" });
    bump();
  },
  toggleDetails(): void {
    store.detailsOpen = !store.detailsOpen;
    bump();
  },
  setPendingCtx(ctx: { text?: string; label?: string } | null): void {
    store.pendingCtx = ctx;
    bump();
  },
  /** Same effect as the host's "inject_context" message (blacksite.explainSelection and
   *  friends) — used for webview-originated injections like "Explain this diff", which need no
   *  host round-trip since the composer state already lives here. */
  injectContext(text: string, label: string): void {
    store.pendingCtx = { text, label };
    store.focusNonce += 1;
    bump();
  },
  sendMessage(text: string, mentions: string[], requestMode: RequestMode = store.requestMode): void {
    const trimmed = text.trim();
    const attachments = store.pendingAttachments.map((a) => a.id);
    if ((!trimmed && attachments.length === 0) || store.chat.running) return;
    const ctx = store.pendingCtx;
    store.pendingCtx = null;
    store.pendingAttachments = [];
    store.chat.lastConversationError = "";
    store.chat.problem = null;
    store.chat.running = true;
    const labelParts = [
      requestMode !== "auto" ? `${requestMode[0]!.toUpperCase()}${requestMode.slice(1)} mode` : null,
      ctx?.label,
      mentions.length ? countLabel(mentions.length, "file") : null,
      attachments.length ? countLabel(attachments.length, "attachment") : null,
    ].filter(Boolean);
    createUserTurn(store.chat, trimmed, labelParts.length ? labelParts.join(", ") : null, false, mentions);
    store.chat.currentLiveTurnId = null;
    bump();
    post({ type: "send_message", payload: { content: trimmed, context: ctx, mentions, attachments, requestMode } });
  },
  /**
   * Send a message while the agent is working. It goes to the agent at its next step — after the
   * tool it is running, or before it finishes its answer — rather than waiting for the run to end,
   * and keeps its @-mentions, attachments and selection context like any other message.
   */
  steerMessage(text: string, mentions: string[]): void {
    const trimmed = text.trim();
    const attachments = store.pendingAttachments.map((a) => a.id);
    if (!trimmed && attachments.length === 0) return;
    if (!store.chat.running) { actions.sendMessage(text, mentions); return; }
    const ctx = store.pendingCtx;
    store.pendingCtx = null;
    store.pendingAttachments = [];
    steerSeq += 1;
    const steerId = `steer_${Date.now()}_${steerSeq}`;
    const labelParts = [
      ctx?.label,
      mentions.length ? countLabel(mentions.length, "file") : null,
      attachments.length ? countLabel(attachments.length, "attachment") : null,
    ].filter(Boolean);
    const turn = createUserTurn(store.chat, trimmed, labelParts.length ? labelParts.join(", ") : null, false, mentions);
    turn.steer = { id: steerId, state: "sending" };
    bump();
    post({ type: "steer_message", payload: { steerId, content: trimmed, context: ctx, mentions, attachments, requestMode: store.requestMode } });
  },
  /** Scan the workspace and machine for the setup panel. `ifIdle`: only when nothing is known yet. */
  scanProjectSetup(options: { ifIdle?: boolean; focus?: { toolchain?: string; project?: string } } = {}): void {
    post({ type: "project_setup_scan", ifIdle: options.ifIdle, focus: options.focus });
  },
  previewProjectSetup(ids: string[]): void { post({ type: "project_setup_preview", ids }); },
  applyProjectSetup(ids: string[]): void { post({ type: "project_setup_apply", ids }); },
  dismissProjectSetupRun(): void { post({ type: "project_setup_dismiss" }); },
  setRequestMode(requestMode: RequestMode): void { store.requestMode = requestMode; bump(); },
  /** Ask the host to rewind to before this assistant turn; the host confirms what will change. */
  rewindTo(turnId: string): void { post({ type: "rewind_request", turnId }); },
  /** Optimistic: the host confirms (or corrects) with approval_mode once the choice is stored. Bypass
   *  is not, because the host asks first: it shows as on only when it is. */
  setApprovalMode(mode: ApprovalMode): void {
    if (mode !== "bypass") { store.approvalMode = mode; bump(); }
    post({ type: "set_approval_mode", mode });
  },
  cancel(): void { post({ type: "cancel_current" }); },
  newChat(): void { post({ type: "new_chat" }); },
  compact(): void { post({ type: "compact_conversation" }); },
  openSkillsPanel(): void { post({ type: "open_skills_panel" }); },
  /**
   * `/skill <name>` composes the request rather than loading the skill behind the agent's
   * back. Loading is the agent's own tool call, and a skill that arrives in its context
   * without a corresponding decision reads as context it did not ask for. Sending an
   * explicit instruction keeps the transcript honest about why the skill is loaded.
   */
  loadSkill(name: string): void {
    const target = name.trim();
    if (!target) { actions.openSkillsPanel(); return; }
    actions.injectContext(`Load the \`${target}\` skill with skill_read and follow it for this work.`, `skill: ${target}`);
  },
  requestFiles(query: string): void { post({ type: "request_files", query }); },

  /** Trigger the host's native file picker to attach files to the current conversation. */
  requestAttachFiles(): void {
    store.attaching = true;
    store.attachError = null;
    bump();
    post({ type: "request_attach_files" });
  },
  /** Attach a pasted/dropped file (e.g. a clipboard image) not already on disk. */
  attachPastedFile(name: string, mimeType: string, base64: string): void {
    store.attaching = true;
    store.attachError = null;
    bump();
    post({ type: "attach_pasted_file", payload: { name, mimeType, base64 } });
  },
  /** Attach a paste/drop batch atomically from the webview's point of view, so one slow file
   * cannot clear the activity state while the rest are still crossing the bridge. */
  attachPastedFiles(files: Array<{ name: string; mimeType: string; base64: string }>): void {
    if (files.length === 0) return;
    store.attaching = true;
    store.attachError = null;
    bump();
    post({ type: "attach_pasted_files", payload: { files } });
  },
  setAttachError(message: string | null): void {
    store.attaching = false;
    store.attachError = message;
    bump();
  },
  /** Un-stage a pending attachment from the next send. The permanently-stored copy is untouched. */
  removeAttachment(id: string): void {
    store.pendingAttachments = store.pendingAttachments.filter((a) => a.id !== id);
    bump();
    post({ type: "remove_attachment", id });
  },
  clearAttachError(): void { store.attachError = null; bump(); },
  loadTranscriptDocument(documentId: string): void { post({ type: "load_transcript_document", documentId }); },
  openTranscriptDocument(documentId: string): void { post({ type: "open_transcript_document", documentId }); },

  /** Queue a follow-up while a run is in flight; flushed automatically when the turn ends. */
  queueMessage(text: string, requestMode: RequestMode = store.requestMode): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    store.queuedMessage = trimmed;
    store.queuedRequestMode = requestMode;
    bump();
  },
  clearQueuedMessage(): void { store.queuedMessage = null; store.queuedRequestMode = null; bump(); },
  /** Send a queued message immediately (used when a run ends in error and won't auto-flush). */
  flushQueuedNow(): void { flushQueuedMessage(); },
  /** Resend the most recent user prompt. */
  retryLast(): void {
    if (store.chat.running) return;
    /* Resend the request that failed, mentions included — retrying with the
       text alone quietly drops the @-mentioned files and asks a different
       question than the one that went wrong. */
    const request = lastUserRequest(store.chat);
    if (request) actions.sendMessage(request.text, request.mentions);
  },
  toggleSlashHelp(open?: boolean): void {
    store.slashHelpOpen = open ?? !store.slashHelpOpen;
    bump();
  },
  /** Put text in the composer for the user to finish and send (a command picked from /help). */
  fillComposer(text: string): void {
    fillComposer(text);
    store.slashHelpOpen = false;
    bump();
  },
  /** Switch the active model from a free-text query (e.g. `/model sonnet`). */
  switchModelByQuery(query: string): void {
    const q = query.trim();
    if (!q) { actions.setView("settings"); return; }
    const match = findModelByQuery(store.allModels, q);
    actions.setModel(store.settings.provider, match?.id ?? q);
  },
  /** Dispatch a parsed slash command to its action. */
  runSlashCommand(name: string, arg: string): void {
    const def = resolveSlashCommand(name);
    if (!def) return;
    switch (def.name) {
      case "clear": actions.newChat(); break;
      case "compact": actions.compact(); break;
      case "model": actions.switchModelByQuery(arg); break;
      case "retry": actions.retryLast(); break;
      case "settings": actions.setView("settings"); break;
      case "history": actions.setView("history"); break;
      case "skills": actions.openSkillsPanel(); break;
      case "skill": actions.loadSkill(arg); break;
      case "help": actions.toggleSlashHelp(true); break;
    }
  },
  loadSession(sessionId: string): void { post({ type: "load_session", sessionId }); store.view = "chat"; bump(); },
  deleteSession(sessionId: string): void { post({ type: "delete_session", sessionId }); },
  setQuestionDraft(turnId: string, toolCallId: string, questionIndex: number, draft: QuestionAnswer): void {
    const turn = store.chat.byId.get(turnId);
    if (!turn) return;
    if (turn.questionCards.find((card) => card.toolCallId === toolCallId)?.expiredReason) return;
    setQuestionDraft(turn, toolCallId, questionIndex, draft);
    bumpNow([turn]);
  },
  /** Send a card's answers, one per question. */
  submitQuestionCard(turnId: string, toolCallId: string, answers: QuestionAnswer[]): void {
    const turn = store.chat.byId.get(turnId);
    const card = turn?.questionCards.find((questionCard) => questionCard.toolCallId === toolCallId);
    // An expired card's gate is gone host-side: submitting would mark the answer done locally
    // while the agent never receives it. Refuse rather than lie about where the answer went.
    if (!turn || !card || card.expiredReason || answers.length !== card.items.length) return;
    const open = card.items.flatMap((item, index) => (item.answer == null ? [index] : []));
    if (!open.length) return;
    // Marked answered before anything is posted, so a second click finds nothing left to send.
    for (const index of open) answerQuestionCard(turn, toolCallId, index, answers[index]!);
    bump();
    for (const index of open) post({ type: "question_card_answer", toolCallId, questionIndex: index, answer: answers[index]! });
  },
  /** Leave every open question on the card to the agent. */
  declineQuestionCard(turnId: string, toolCallId: string): void {
    const card = store.chat.byId.get(turnId)?.questionCards.find((questionCard) => questionCard.toolCallId === toolCallId);
    if (card) actions.submitQuestionCard(turnId, toolCallId, card.items.map(() => ({ keys: [], declined: true })));
  },
  reportPreviewProblem(toolCallId: string, questionIndex: number, optionKey: string | undefined, message: string): void {
    post({ type: "question_preview_problem", toolCallId, questionIndex, ...(optionKey ? { optionKey } : {}), message });
  },
  /** Show the question in the editor, carrying over what has been put in so far. */
  openQuestionComparison(toolCallId: string, drafts: Array<QuestionAnswer | null>): void { post({ type: "open_question_comparison", toolCallId, drafts }); },
  answerApproval(turnId: string, toolCallId: string, decision: ApprovalDecision, command?: string, scope?: "workspace" | "global"): void {
    const turn = store.chat.byId.get(turnId);
    // Same reasoning as submitQuestionCard: an expired gate can't receive the decision.
    if (turn && turn.toolCalls.get(toolCallId)?.approvalState === "expired") return;
    if (turn) { chooseApprovalDecision(turn, toolCallId, decision); bump(); }
    post({ type: "approval_decision", toolCallId, decision, command, scope });
  },
  stopBackground(toolCallId: string): void { post({ type: "stop_background", toolCallId }); },
  openLightbox(dataUrl: string, label: string): void { store.lightbox = { dataUrl, label }; bump(); },
  revealToolCall(id: string | null): void { store.revealToolCallId = id; bump(); },
  closeLightbox(): void { store.lightbox = null; bump(); },
  openFile(filePath: string, line?: number): void { post({ type: "open_file", path: filePath, line }); },
  /** Reopen what one tool call did to one file as a side-by-side diff in the editor. */
  openToolDiff(toolCallId: string, filePath?: string): void { post({ type: "open_tool_diff", toolCallId, path: filePath }); },
  /** Open every file one tool call changed, for reviewing a multi-file edit as a set. */
  openAllToolDiffs(toolCallId: string): void { post({ type: "open_tool_diff", toolCallId, all: true }); },
  // Settings
  setProvider(provider: ProviderName): void { post({ type: "set_active_provider", provider }); },
  setModel(provider: ProviderName, model: string): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), model } } };
    bump();
    post({ type: "set_provider_model", provider, model });
  },
  setTemperature(provider: ProviderName, temperature: number): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), temperature } } };
    bump();
    post({ type: "set_temperature", provider, temperature });
  },
  setMaxTokens(provider: ProviderName, maxTokens: number): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), maxTokens } } };
    bumpNow();
    post({ type: "set_max_tokens", provider, maxTokens });
  },
  /** Set one sampling control, or clear it (null) back to the model's own default. */
  setSampling(provider: ProviderName, key: SamplingKey, value: number | null): void {
    const current = curProvider(provider);
    const sampling = { ...current.sampling };
    if (value == null) delete sampling[key];
    else sampling[key] = value;
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...current, sampling } } };
    bump();
    post({ type: "set_sampling", provider, key, value });
  },
  setMaxTokensUnlimited(provider: ProviderName, unlimited: boolean): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), maxTokensUnlimited: unlimited } } };
    bump();
    post({ type: "set_max_tokens_unlimited", provider, unlimited });
  },
  setThinking(provider: ProviderName, enabled: boolean, budgetTokens: number, effort?: ClaudeEffort): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), thinking: { enabled, budgetTokens, effort } } } };
    bump();
    post({ type: "set_thinking", provider, enabled, budgetTokens, effort });
  },
  setReasoningEffort(provider: ProviderName, effort: ReasoningEffort): void {
    // Under ChatGPT sign-in the depth is its own setting; the API-key one stays as it was.
    const subscription = provider === "openai" && curProvider(provider).authMode === "chatgpt";
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), ...(subscription ? { subscriptionReasoningEffort: effort } : { reasoningEffort: effort }) } } };
    bump();
    post({ type: "set_reasoning_effort", provider, effort });
  },
  setServiceTier(provider: ProviderName, tier: ServiceTier): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), serviceTier: tier } } };
    bump();
    post({ type: "set_service_tier", provider, tier });
  },
  setReasoningMode(provider: ProviderName, mode: "standard" | "pro"): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), reasoningMode: mode } } };
    bump();
    post({ type: "set_reasoning_mode", provider, mode });
  },
  setBaseUrl(provider: ProviderName, baseUrl: string): void {
    const trimmed = baseUrl.trim();
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), baseUrl: trimmed || undefined } } };
    bump();
    post({ type: "set_base_url", provider, baseUrl: trimmed });
  },
  setCacheTtl(provider: ProviderName, ttl: "5m" | "1h"): void {
    // Store the explicit choice as-is (not `undefined` for "5m") — the default is now "1h"
    // (PROVIDER_DEFAULTS in chat-provider.ts), so collapsing an explicit "5m" to undefined would
    // resolve back to the new default instead of the value the user just picked.
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), cacheTtl: ttl } } };
    bump();
    post({ type: "set_cache_ttl", provider, ttl });
  },
  setFastMode(provider: ProviderName, enabled: boolean): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), fastMode: enabled } } };
    bump();
    post({ type: "set_fast_mode", provider, enabled });
  },
  setTaskBudget(provider: ProviderName, tokens: number): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), taskBudgetTokens: tokens || undefined } } };
    bump();
    post({ type: "set_task_budget", provider, tokens });
  },
  setContextEditing(provider: ProviderName, enabled: boolean): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), contextEditingEnabled: enabled } } };
    bump();
    post({ type: "set_context_editing", provider, enabled });
  },
  setRefusalFallback(provider: ProviderName, enabled: boolean): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), refusalFallbackEnabled: enabled } } };
    bump();
    post({ type: "set_refusal_fallback", provider, enabled });
  },
  setCompaction(provider: ProviderName, tokens: number): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), compactionTriggerTokens: tokens || undefined } } };
    bump();
    post({ type: "set_compaction", provider, tokens });
  },
  setResponsesApi(provider: ProviderName, enabled: boolean): void {
    store.settings = { ...store.settings, providerSettings: { ...store.settings.providerSettings, [provider]: { ...curProvider(provider), useResponsesApi: enabled } } };
    bump();
    post({ type: "set_responses_api", provider, enabled });
  },
  setMaxIterations(maxIterations: number): void {
    store.settings = { ...store.settings, maxIterations };
    bumpNow();
    post({ type: "set_max_iterations", maxIterations });
  },
  setCommunication(change: Partial<Communication>): void {
    store.settings = { ...store.settings, communication: { ...normalizeCommunication(store.settings.communication), ...change } };
    bump();
    post({ type: "set_communication", communication: change });
  },
  setCostGuardrails(sessionMaxUsd: number | undefined, warningPct: number, hardStop: boolean): void {
    store.settings = {
      ...store.settings,
      costGuardrails: { sessionMaxUsd, warningPct, hardStop },
    };
    bump();
    post({ type: "set_cost_guardrails", sessionMaxUsd, warningPct, hardStop });
  },
  toggleTool(toolName: string, enabled: boolean): void {
    const disabled = new Set(store.settings.disabledTools);
    if (enabled) disabled.delete(toolName); else disabled.add(toolName);
    store.settings = { ...store.settings, disabledTools: [...disabled] };
    bump();
    post({ type: "toggle_tool", toolName, enabled });
  },
  toggleAllTools(allToolNames: string[], enabled: boolean): void {
    store.settings = { ...store.settings, disabledTools: enabled ? [] : [...allToolNames] };
    bump();
    for (const toolName of allToolNames) post({ type: "toggle_tool", toolName, enabled });
  },
  setCompression(opts: { mode?: "background" | "paused"; enabled: boolean; triggerPct: number; keepRecent: number; provider?: ProviderName; model?: string }): void {
    post({ type: "set_compression", ...opts });
  },
  setMemoryIndex(enabled: boolean): void { post({ type: "set_memory_index", enabled }); },
  setEmbedding(opts: { provider?: ProviderName | "voyage"; model?: string; dims?: number }): void {
    post({ type: "set_embedding", ...opts });
  },
  rebuildEmbeddings(): void { post({ type: "rebuild_embeddings" }); },
  setVisionFallback(opts: { provider?: ProviderName; model?: string }): void {
    post({ type: "set_vision_fallback", ...opts });
  },
  clearVisionFallback(): void { post({ type: "set_vision_fallback" }); },
  setAudioTranscription(opts: { enabled?: boolean; model?: string; language?: string }): void {
    const current = store.settings.audioTranscription ?? {};
    store.settings = { ...store.settings, audioTranscription: { ...current, ...opts } };
    bump();
    post({ type: "set_audio_transcription", ...opts });
  },
  fetchModels(provider: ProviderName): void { post({ type: "fetch_models", provider }); },
  fetchModelsForProvider(provider: ProviderName): void {
    store.providerModelsLoading = { ...store.providerModelsLoading, [provider]: true };
    bump();
    post({ type: "fetch_models", provider });
  },
  /**
   * Keep a rendered model list live: called whenever a view containing one opens.
   * Always refetches from the provider API unless a fetch is already in flight or
   * one landed within the last 30s (rapid open/close/open shouldn't hammer the API).
   * Stale-while-revalidate — the cached list stays rendered while the refresh runs.
   * Pass force for explicit Refresh buttons, which should always hit the API.
   */
  refreshModels(provider: ProviderName, opts: { force?: boolean } = {}): void {
    if (store.providerModelsLoading[provider]) return;
    const fetchedAt = store.providerModelsFetchedAt[provider] ?? 0;
    if (!opts.force && Date.now() - fetchedAt < 30_000) return;
    store.providerModelsLoading = { ...store.providerModelsLoading, [provider]: true };
    bump();
    post({ type: "fetch_models", provider });
  },
  setApiKey(provider: string): void { post({ type: "set_api_key", provider }); },
  setOpenAIAuthMode(mode: "apiKey" | "chatgpt"): void {
    store.providerModelsFetchedAt.openai = 0;
    store.providerModelsLoading.openai = false;
    store.providerModels.openai = [];
    post({ type: "set_openai_auth_mode", mode });
  },
  chatGptAccount(action: "login" | "logout" | "cancel" | "refresh"): void { post({ type: "chatgpt_account", action }); },
  setGeminiAuthMode(mode: "apiKey" | "google"): void {
    store.providerModelsFetchedAt.gemini = 0;
    store.providerModelsLoading.gemini = false;
    store.providerModels.gemini = [];
    post({ type: "set_gemini_auth_mode", mode });
  },
  antigravityAccount(action: "login" | "logout" | "cancel" | "refresh" | "install"): void { post({ type: "antigravity_account", action }); },
  clearApiKey(provider: string): void { post({ type: "clear_api_key", provider }); },
  showLogs(): void { post({ type: "show_logs" }); },
  exportLogs(): void { post({ type: "export_logs" }); },
  exportSupportLogs(): void { post({ type: "export_support_logs" }); },
  openSettings(query?: string): void { post({ type: "open_settings", query }); },

  // ── Bedrock API mode ────────────────────────────────────────────────────────
  setBedrockApi(api: "converse" | "mantle"): void {
    store.settings = { ...store.settings, bedrockApi: api };
    bump();
    post({ type: "set_bedrock_api", api });
  },

  // ── OpenRouter config ───────────────────────────────────────────────────────
  setOpenRouterConfig(cfg: OpenRouterConfig): void {
    store.settings = { ...store.settings, openrouterConfig: { ...store.settings.openrouterConfig, ...cfg } };
    bump();
    post({ type: "set_openrouter_config", ...Object.fromEntries(Object.entries(cfg).map(([key, value]) => [key, value ?? null])) });
  },

  // ── Subagent settings ───────────────────────────────────────────────────────
  setSubagentProvider(provider: ProviderName | undefined, model: string | undefined): void {
    const cur = store.settings.subagent ?? { profiles: [] };
    store.settings = { ...store.settings, subagent: { ...cur, provider, model } };
    bump();
    post({ type: "set_subagent_provider", provider, model });
  },
  setSubagentMaxConcurrent(maxConcurrent: number): void {
    const cur = store.settings.subagent ?? { profiles: [] };
    store.settings = { ...store.settings, subagent: { ...cur, maxConcurrent } };
    bump();
    post({ type: "set_subagent_max_concurrent", maxConcurrent });
  },
  upsertSubagentProfile(profile: SubagentProfile): void {
    const cur: SubagentSettings = store.settings.subagent ?? { profiles: [] };
    const existing = cur.profiles.findIndex((p) => p.id === profile.id);
    const profiles = existing >= 0
      ? cur.profiles.map((p) => p.id === profile.id ? profile : p)
      : [...cur.profiles, profile];
    store.settings = { ...store.settings, subagent: { ...cur, profiles } };
    bump();
    post({ type: "upsert_subagent_profile", profile });
  },
  deleteSubagentProfile(profileId: string): void {
    const cur: SubagentSettings = store.settings.subagent ?? { profiles: [] };
    store.settings = { ...store.settings, subagent: { ...cur, profiles: cur.profiles.filter((p) => p.id !== profileId) } };
    bump();
    post({ type: "delete_subagent_profile", profileId });
  },
};

let steerSeq = 0;

/** Send the queued follow-up once the run has settled. No-op if empty or still running. */
function flushQueuedMessage(): void {
  const text = store.queuedMessage;
  if (!text || store.chat.running) return;
  const requestMode = store.queuedRequestMode ?? store.requestMode;
  store.queuedMessage = null;
  store.queuedRequestMode = null;
  actions.sendMessage(text, [], requestMode);
}

function baseProviderSettings(provider: ProviderName) {
  switch (provider) {
    case "anthropic":
      return { model: "claude-sonnet-4-6", temperature: 1, maxTokens: 8192, thinking: { enabled: false, budgetTokens: 10000, effort: "high" } };
    case "openrouter":
      return { model: "anthropic/claude-sonnet-4-6", temperature: 1, maxTokens: 8192 };
    case "openai":
      return { model: "gpt-4o", temperature: 1, maxTokens: 8192, reasoningEffort: "medium" as const };
    case "bedrock":
      return { model: defaultBedrockModel(store.settings.bedrockApi, { latest: store.settings.bedrockLatestDefaultModel !== false }), temperature: 1, maxTokens: 8192, thinking: { enabled: false, budgetTokens: 10000, effort: "high" } };
    case "gemini":
      return { model: "gemini-helium", temperature: 1, maxTokens: 8192 };
  }
}

export function curProvider(provider: ProviderName) {
  const base = baseProviderSettings(provider);
  const merged = { ...base, ...(store.settings.providerSettings[provider] || {}) };
  if (!merged.model?.trim()) merged.model = base.model;
  return merged;
}

let started = false;
/** Wire the message listener and announce readiness. Idempotent. */
export function initStore(): void {
  if (started) return;
  started = true;
  onMessage(handleIncoming);
  post({ type: "ready" });
  post({ type: "get_settings" });
  // The host answers "ready" within a frame or two. If it is slow, an empty chat is better shown.
  setTimeout(() => {
    if (store.restored) return;
    store.restored = true;
    bump();
  }, 500);
}

export function contextMeter(): { show: boolean; pct: number; tone: "" | "warn" | "danger" } {
  const runtime = store.chat.sessionRuntime;
  const ctxLen = (runtime?.contextLength || store.chat.sessionContextLength) || 0;
  const input = (runtime?.lastInputTokens || store.chat.lastInputTokens) || 0;
  if (!ctxLen || !input) return { show: false, pct: 0, tone: "" };
  const pct = Math.round(Math.min(input / ctxLen, 1) * 100);
  const tone = pct >= 85 ? "danger" : pct >= 60 ? "warn" : "";
  return { show: true, pct, tone };
}
