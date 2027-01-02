/* Plain-data conversation model + reducers. This is the React-friendly port of
   the legacy webview's imperative turn/tool-call DOM graph: events mutate these
   objects in place and the store bumps a version to trigger re-render. */

/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  liveElapsedMs, readNum, readStr, shortText, stopReasonLabel,
  toolDisplayName, toolChangePresentation, type ToolChange, type ToolFileChange, type ToolState,
} from "./format";
import { toolInputPreview, toolResultPresentation, parseToolResult } from "./tool-presentation";
import { readShownPiece } from "./shown-piece";
import { appendTerminalOutput, createTerminalOutput, settleTerminalOutput, terminalFromResult, type TerminalOutput } from "./terminal-output";
import type { ApprovalDecision, ApprovalVerdict, ChatMessage, DiffPreview, QCardQuestion, QuestionAnswer, RunProblem, SessionRuntime, SteerState, ToolDiffInfo } from "./protocol";
import type { BrowserProposal } from "../../../browser/approval-types";

/** "expired" means the host is no longer waiting on this gate — the run was cancelled, the
 *  conversation was cleared, or the turn ended. It is deliberately distinct from "denied":
 *  the user never decided, so the transcript must not claim they did. */
export type ApprovalState = null | "pending" | "granted" | "denied" | "expired";

/** Which answers an approval offers, beyond Allow and Deny. */
export interface ApprovalChoices {
  /** Cannot be undone, so only this one call can be allowed. */
  irreversible: boolean;
  /** What "allow similar" covers, in words. Empty for approvals that have no such family. */
  similar: string;
  /** The rule "always allow" saves. "@project" is the project's own checks. */
  rule: string;
  /** The one answer besides Deny, in words. Empty for the usual ones. */
  only?: string;
}

const NO_CHOICES: ApprovalChoices = { irreversible: false, similar: "", rule: "" };

/** The rule that stands for the project's own tests, builds and linters. */
export const PROJECT_CHECKS_RULE = "@project";

/** What a web search turned up, kept whole: the retained result is cut short when it is long. */
export interface SearchFound {
  sources: Array<{ url: string; title: string; snippet: string }>;
  /** Google's search chips, which its terms ask an app to show with the answer. */
  suggestionsHtml?: string;
}

export interface ToolCall {
  id: string;
  parentTurnId: string;
  toolName: string;
  displayName: string;
  label: string;
  preview: string;
  input: any;
  result: any;
  state: ToolState;
  approvalState: ApprovalState;
  approvalDecision: ApprovalDecision | null;
  approvalDescription: string;
  approvalTier: string;
  /** One sentence from the model on why this edit — populated only for edit tools whose call
   *  included an optional rationale; empty otherwise. */
  approvalRationale: string;
  /** What an edit approval would change, per file, so the card can show it instead of naming files. */
  approvalPreviews: DiffPreview[];
  /** True when the tool is pending because its command binary is unrecognized (not
   *  allow- or deny-listed), rather than (or in addition to) a network/destructive tier. */
  approvalUnrecognized: boolean;
  /** Which answers the approval offers, beyond Allow and Deny. */
  approvalChoices: ApprovalChoices;
  /** The approval mode's decision on this call: auto mode "allowed" it without a prompt or
   *  "escalated" it, which is why the user is being asked, or permissions were "bypassed". Null in
   *  ask mode. */
  approvalReview: { verdict: ApprovalVerdict; reason: string } | null;
  /** Set when this call's gate is a browser/research proposal. The decision buttons and the
   *  exact values it is asking about live on the ephemeral research channel, keyed by this id
   *  — never in the transcript, which is persisted. */
  browserProposalId: string;
  /** Stamped from the global ChatState.pendingSeq counter the moment this call first
   *  becomes pending — gives pendingItemsOf() a stable creation-order clock across turns
   *  and lanes, since array-push order alone doesn't compare across them. */
  pendingSeq: number;
  /** Set once the agent has gone on without waiting for this call. */
  background?: { purpose: string };
  /** When this call started — lets a running call show a live-ticking duration before elapsedMs lands. */
  startedAt: number | null;
  elapsedMs: number | null;
  change: ToolChange | null;
  search?: SearchFound;
  /**
   * Files this call changed that the host holds a before/after snapshot for, so the row can
   * offer to reopen each one as a real editor diff.
   *
   * Deliberately narrower than `change`: `change` is derived from the tool's own reported
   * output and lists every file it claims to have touched, while this lists only what the
   * host can actually show. Empty for a restored conversation — the snapshots live in the
   * host's memory for the life of the session, not in the persisted transcript — which is
   * why the UI keys the affordance off this and not off `change`.
   */
  diffs: ToolDiffInfo[];
  mediaDataUrl: string;
  mediaLabel: string;
  /** A shell command's terminal view: streamed while it runs, rebuilt from the result's
   *  stdout/stderr for a restored conversation. Null for every other tool. */
  output: TerminalOutput | null;
}

export interface QuestionItem {
  question: QCardQuestion;
  /** What the user said; null while the question is still open. */
  answer: QuestionAnswer | null;
  /** What the user has put in so far. It is not an answer until the card is submitted. */
  draft: QuestionAnswer | null;
}

export interface QuestionCard {
  toolCallId: string;
  items: QuestionItem[];
  /** See ToolCall.pendingSeq. */
  pendingSeq: number;
  /** Set when the host stopped waiting for this card before it was answered (run cancelled,
   *  conversation cleared, turn ended). An expired card must stop accepting input: answering
   *  one would post into a gate nobody is listening on, and the agent would never see it. */
  expiredReason: string | null;
}

export interface Diagnostic {
  level: string;
  message: string;
}

export type TurnRole = "user" | "assistant" | "subagent";
export type TurnStatus = "streaming" | "complete" | "error";

/**
 * One uninterrupted burst of reasoning. A turn produces one of these per tool call
 * ("think, act, think, act"), and the boundary is drawn where the model actually
 * stopped reasoning to do something — see sealThinking, called from ensureToolCall.
 *
 * Keeping the bursts apart is what stops a multi-tool turn from rendering as one
 * undifferentiated wall: the seams carry the causal story of the turn, and the
 * thought that preceded a tool call is only meaningful next to that call's name.
 */
export interface ThinkingSegment {
  text: string;
  /**
   * Tool calls that ran after this burst and before the next one — the actions this
   * particular thought actually produced. Stored as ids rather than ToolCall refs so
   * live state (running → ok/fail, elapsed) keeps flowing from the turn's toolCalls
   * map instead of being snapshotted at seal time.
   *
   * This is the one place the turn's true chronology survives: ToolLog groups calls
   * by tool *name*, which is the right shape for "what did it touch" but discards
   * the order needed for "why did it do that".
   */
  toolCallIds: string[];
  startedAt: number;
  /** Null while the burst is still open. */
  endedAt: number | null;
}

/**
 * One uninterrupted stretch of assistant prose, split at the tool calls that
 * interrupted it — the text counterpart to ThinkingSegment.
 *
 * A turn that narrates, acts, narrates, acts, then answers used to concatenate all
 * five of those into one string, so unrelated mid-run status updates ran together
 * with each other and with the final answer as a single undifferentiated block. The
 * seams are what let each update render as its own labelled step and the closing
 * stretch render as the actual reply.
 */
export interface TextSegment {
  text: string;
  /** Tool calls that ran after this stretch and before the next — same attribution
   *  rule as ThinkingSegment.toolCallIds, and stored as ids for the same reason. */
  toolCallIds: string[];
  /** Null while the model may still add to this stretch. A sealed segment is a
   *  mid-run update; the trailing unsealed one is the turn's reply. */
  endedAt: number | null;
}

export interface Turn {
  id: string;
  role: TurnRole;
  index: number;
  /** Bumped by the store whenever a streamed event changes this turn, so a view of a settled turn
   *  can tell nothing has happened to it and skip rendering. Any other change to the store
   *  invalidates every turn at once (see Store.renderRev). */
  rev?: number;
  // user turn
  text?: string;
  ctxLabel?: string | null;
  /** Files @-mentioned with this message. Kept so a retry resends the request
   *  that actually failed — `ctxLabel` only counts them for display, and
   *  rebuilding the send from text alone silently drops the attached context. */
  mentions?: string[];
  /** Set on a message sent while the agent was working: it reaches the agent at its next step. */
  steer?: { id: string; state: SteerState };
  // assistant / subagent turn
  /** Every text delta of the turn, concatenated. Remains the authoritative full text —
   *  copy-to-clipboard, persistence and history restore all read it; `textSegments` is
   *  the same content split for rendering. */
  raw: string;
  textSegments: TextSegment[];
  thinkingSegments: ThinkingSegment[];
  /** Total retained thinking chars across all segments, tracked so the append cap
   *  stays O(1) per delta instead of re-joining every segment on each one. */
  thinkingChars: number;
  thinkingOpen: boolean;
  thinkingActive: boolean;
  providerActivity?: { phase: string; message: string; startedAt: number };
  /** Boundary captured before each provider iteration. A mid-stream retry rolls back only
   *  work emitted after this point, preserving completed earlier tool-loop iterations. */
  responseCheckpoint?: {
    rawLength: number;
    textSegmentCount: number;
    thinkingSegmentCount: number;
    thinkingChars: number;
    toolCallCount: number;
    questionCardCount: number;
  };
  toolCalls: Map<string, ToolCall>;
  toolCallList: ToolCall[];
  questionCards: QuestionCard[];
  diagnostics: Diagnostic[];
  status: TurnStatus;
  iterations: number;
  stopReason: string;
  startedAt: number | null;
  endedAt: number | null;
  approvalCount: number;
  failureCount: number;
  errorMessage: string;
  /** What to tell the user about `errorMessage`, from the host. */
  problem: RunProblem | null;
  summaryExpanded: boolean;
  /** Restored from a saved conversation. */
  historical: boolean;
  /** Already on screen before the user looked at another page, so it makes no entrance now. */
  returning?: boolean;
  isTile: boolean;
  /** Who began the turn when it was not the user (the plan conductor, a resume, a plan run). */
  origin?: string;
  /** Why an automatic turn began, shown as a slim seam where a user bubble would have been. */
  seam?: string;
  /** The harness's note about where this turn stopped short and what is left. */
  handoff?: { reason: string; text: string };
  // lane meta
  label?: string;
  task?: string;
  parentToolCallId?: string;
  lanes: Turn[];
  /** What this lane may use before it is cut off: tool rounds and wall-clock seconds. */
  laneBudget?: { maxToolRounds: number; maxRuntimeSeconds: number };
  /** Follow-up rounds this lane has been resumed for, oldest first. A lane runs its original
   *  task once and can then be resumed any number of times by subagent_followup; each
   *  resumption is a round rendered inside the same lane rather than a new lane. */
  rounds?: LaneRound[];
}

export function applyProviderActivity(turn: Turn, phase: string, message: string, now = Date.now()): void {
  if (turn.status !== "streaming") return;
  turn.providerActivity = phase === "idle" ? undefined : { phase, message, startedAt: now };
}

/** One resumption of a finished lane. The original task is not a round — it is the lane. */
export interface LaneRound {
  /** The follow-up message that reopened the lane. */
  message: string;
  startedAt: number;
  /** `raw.length` when the round opened, so the round's own answer can be told apart from
   *  everything the lane had already said. Without this a follow-up's answer is discarded as
   *  "the lane already produced text". */
  rawOffset: number;
}

export function lastRoundMessage(turn: Turn): string {
  const rounds = turn.rounds;
  return rounds?.length ? rounds[rounds.length - 1]!.message : "";
}

/** Whether the lane's current round has produced any prose of its own yet. For a lane that has
 *  never been resumed this is just "has it said anything". */
export function currentRoundHasText(turn: Turn): boolean {
  const rounds = turn.rounds;
  const offset = rounds?.length ? rounds[rounds.length - 1]!.rawOffset : 0;
  return turn.raw.length > offset;
}

export interface ChatState {
  turns: Turn[];
  byId: Map<string, Turn>;
  currentLiveTurnId: string | null;
  assistantTurnCount: number;
  userTurnCount: number;
  lastConversationError: string;
  /** A failure with no turn of its own to sit under, such as a missing key. Cleared by the next message. */
  problem: RunProblem | null;
  running: boolean;
  hasMessages: boolean;
  sessionContextLength: number;
  lastInputTokens: number;
  sessionRuntime: SessionRuntime | null;
  /** Monotonic counter stamped onto ToolCall/QuestionCard.pendingSeq at creation —
   *  the single clock pendingItemsOf() uses to order pending items across turns/lanes. */
  pendingSeq: number;
}

let pendingClock = 0;

/** One monotonic clock for everything that can queue in the docked action bar — tool
 *  approvals, question cards, and browser proposals, which arrive on their own ephemeral
 *  channel rather than through the transcript. Sharing it is what lets a single queue order
 *  those three sources by true arrival instead of by which channel delivered them. */
export function nextPendingSeq(): number {
  return ++pendingClock;
}

/** Carry the clock over to a page that resumes this one, so what arrives next still sorts last. */
export function pendingSeqClock(): number { return pendingClock; }
export function resumePendingSeq(clock: number): void { pendingClock = Math.max(pendingClock, clock); }

export function createChatState(): ChatState {
  return {
    turns: [],
    byId: new Map(),
    currentLiveTurnId: null,
    assistantTurnCount: 0,
    userTurnCount: 0,
    lastConversationError: "",
    problem: null,
    running: false,
    hasMessages: false,
    sessionContextLength: 0,
    lastInputTokens: 0,
    sessionRuntime: null,
    pendingSeq: 0,
  };
}

export function resetConversation(state: ChatState): void {
  state.turns = [];
  state.byId = new Map();
  state.currentLiveTurnId = null;
  state.assistantTurnCount = 0;
  state.userTurnCount = 0;
  state.lastConversationError = "";
  state.problem = null;
  state.hasMessages = false;
}

export function toolStateClass(call: ToolCall): ToolState {
  if (call.approvalState === "pending") return "pending";
  return call.state || "running";
}

function newAssistantTurn(id: string, index: number, historical: boolean, role: TurnRole = "assistant"): Turn {
  return {
    id, role, index,
    raw: "", textSegments: [], thinkingSegments: [], thinkingChars: 0, thinkingOpen: false, thinkingActive: false,
    toolCalls: new Map(), toolCallList: [], questionCards: [], diagnostics: [],
    status: "streaming", iterations: 0, stopReason: "",
    startedAt: historical ? null : Date.now(), endedAt: null,
    approvalCount: 0, failureCount: 0, errorMessage: "", problem: null,
    summaryExpanded: false, historical, isTile: role === "subagent", lanes: [],
  };
}

export function createUserTurn(
  state: ChatState,
  text: string,
  ctxLabel: string | null,
  historical = false,
  mentions: string[] = [],
): Turn {
  state.hasMessages = true;
  state.userTurnCount += 1;
  const turn: Turn = {
    id: `user_${Date.now()}_${state.userTurnCount}`,
    role: "user", index: state.userTurnCount, text, ctxLabel, mentions,
    raw: "", textSegments: [], thinkingSegments: [], thinkingChars: 0, thinkingOpen: false, thinkingActive: false,
    toolCalls: new Map(), toolCallList: [], questionCards: [], diagnostics: [],
    // Live sends carry a wall-clock stamp so the transcript can show when the
    // user spoke; restored history has no reliable per-message time, so none.
    status: "complete", iterations: 0, stopReason: "", startedAt: historical ? null : Date.now(), endedAt: null,
    approvalCount: 0, failureCount: 0, errorMessage: "", problem: null, summaryExpanded: false,
    historical, isTile: false, lanes: [],
  };
  state.turns.push(turn);
  state.byId.set(turn.id, turn);
  return turn;
}

export function createAssistantTurn(state: ChatState, id: string, historical = false): Turn {
  state.hasMessages = true;
  state.assistantTurnCount += 1;
  const turn = newAssistantTurn(id, state.assistantTurnCount, historical);
  state.turns.push(turn);
  state.byId.set(turn.id, turn);
  return turn;
}

export function ensureParentLiveTurn(state: ChatState, id?: string): Turn {
  if (state.currentLiveTurnId) {
    const existing = state.byId.get(state.currentLiveTurnId);
    if (existing) return existing;
  }
  const turn = createAssistantTurn(state, id || `live_${Date.now()}`);
  state.currentLiveTurnId = turn.id;
  return turn;
}

/**
 * Reopen a finished lane for a follow-up round.
 *
 * A resumed lane keeps its identity — same laneId, same tile, same accumulated tool log — so
 * the follow-up reads as a continuation of that subagent rather than a second one. The lane
 * goes back to streaming, and the round marker records where in `raw` the new answer starts so
 * the lane-end handler can tell this round's answer from the text already there.
 */
export function reopenLaneForFollowUp(lane: Turn, message: string): Turn {
  sealText(lane);
  finalizeThinking(lane);
  (lane.rounds ??= []).push({ message, startedAt: Date.now(), rawOffset: lane.raw.length });
  lane.status = "streaming";
  lane.endedAt = null;
  lane.errorMessage = "";
  lane.problem = null;
  lane.stopReason = "";
  return lane;
}

export function ensureLaneTurn(state: ChatState, msg: any): Turn | null {
  const laneId = readStr(msg.laneId);
  if (!laneId) return null;
  const existing = state.byId.get(laneId);
  if (existing) {
    // Only a lane_start may reopen a lane; the follow-up's own stream events arrive under the
    // same laneId afterwards and must append to the round, not start another one.
    const followUpMessage = msg.isFollowUp ? readStr(msg.task) : "";
    if (followUpMessage && lastRoundMessage(existing) !== followUpMessage) {
      reopenLaneForFollowUp(existing, followUpMessage);
    }
    return existing;
  }

  const parentTurn = ensureParentLiveTurn(state, msg.id);
  const parentToolCallId = readStr(msg.parentToolCallId) || `subagent_${Date.now()}`;
  const call = ensureToolCall(state, parentTurn, {
    toolCallId: parentToolCallId,
    toolName: "subagent_spawn",
    input: msg.task ? { task: String(msg.task), label: readStr(msg.label) } : {},
    inputPreview: msg.task ? shortText(String(msg.task), 100) : "",
  });

  const lane = newAssistantTurn(laneId, 0, false, "subagent");
  lane.label = readStr(msg.label) || "Delegated lane";
  lane.task = readStr(msg.task);
  lane.parentToolCallId = call.id;
  const budget = msg.budget && typeof msg.budget === "object" ? msg.budget as { maxToolRounds?: unknown; maxRuntimeSeconds?: unknown } : undefined;
  if (budget && Number(budget.maxToolRounds) > 0 && Number(budget.maxRuntimeSeconds) > 0) {
    lane.laneBudget = { maxToolRounds: Number(budget.maxToolRounds), maxRuntimeSeconds: Number(budget.maxRuntimeSeconds) };
  }
  parentTurn.lanes.push(lane);
  state.byId.set(laneId, lane);
  return lane;
}

/**
 * The agent has read these mid-run messages. The live reply is split where it read them: what it
 * said before stays above the messages, and what it says next starts a new reply below them, so
 * the transcript shows the order things actually happened in.
 */
export function deliverSteers(state: ChatState, ids: readonly string[]): void {
  const steered = state.turns.filter((turn) => turn.steer && ids.includes(turn.steer.id));
  if (steered.length === 0) return;
  for (const turn of steered) turn.steer = { ...turn.steer!, state: "delivered" };
  const live = state.currentLiveTurnId ? state.byId.get(state.currentLiveTurnId) : undefined;
  if (!live) return;
  sealText(live);
  finalizeThinking(live);
  finalizeTurn(live, { status: "complete" });
  // The messages move below everything the agent produced before reading them.
  state.turns = [...state.turns.filter((turn) => !steered.includes(turn)), ...steered];
  const next = createAssistantTurn(state, `${live.id}_after_${steered[steered.length - 1]!.steer!.id}`);
  state.currentLiveTurnId = next.id;
}

/** Take a mid-run message back out of the transcript (the run was stopped before reading it). */
export function removeSteers(state: ChatState, ids: readonly string[]): Turn[] {
  const removed = state.turns.filter((turn) => turn.steer && ids.includes(turn.steer.id));
  if (removed.length === 0) return [];
  state.turns = state.turns.filter((turn) => !removed.includes(turn));
  for (const turn of removed) state.byId.delete(turn.id);
  return removed;
}

export function setSteerState(state: ChatState, ids: readonly string[], next: SteerState): void {
  for (const turn of state.turns) {
    if (turn.steer && ids.includes(turn.steer.id)) turn.steer = { ...turn.steer, state: next };
  }
}

export function resolveStreamTurn(state: ChatState, msg: any): Turn | null {
  return readStr(msg.laneId) ? ensureLaneTurn(state, msg) : ensureParentLiveTurn(state, msg.id);
}

/** Prevent a pathological model response from exhausting the retained webview heap. */
export const MAX_LIVE_TEXT_CHARS = 2_000_000;
const LIVE_TEXT_TRUNCATION = "\n\n[… live response truncated at 2,000,000 characters …]";

/** `otherChars` counts text held in sibling buffers that share the same budget — the
 *  thinking segments of a turn are capped collectively, not one cap each. */
function appendBounded(current: string, incoming: string, otherChars = 0): string {
  const used = current.length + otherChars;
  if (!incoming || used >= MAX_LIVE_TEXT_CHARS) return current;
  const room = MAX_LIVE_TEXT_CHARS - used;
  if (incoming.length <= room) return current + incoming;
  // The truncation marker is spent from the same budget, never added on top of it —
  // otherwise a buffer that fills to within a marker's length of the cap overshoots it.
  const kept = Math.max(0, room - LIVE_TEXT_TRUNCATION.length);
  return current + incoming.slice(0, kept) + LIVE_TEXT_TRUNCATION.slice(0, room - kept);
}

export function appendText(turn: Turn, text: string): void {
  const grown = appendBounded(turn.raw, text);
  // Mirror into the open segment rather than re-appending the raw delta: appendBounded may
  // have truncated or dropped it at the cap, and the segments must stay an exact partition
  // of `raw` or the rendered turn would show text the copy action doesn't (or vice versa).
  const accepted = grown.slice(turn.raw.length);
  turn.raw = grown;
  if (!accepted) return;
  const open = turn.textSegments[turn.textSegments.length - 1];
  if (open && open.endedAt == null) open.text += accepted;
  else turn.textSegments.push({ text: accepted, toolCallIds: [], endedAt: null });
}

/**
 * Close the open prose stretch, attributing the tool call that interrupted it.
 *
 * Mirrors sealThinking and is called from the same place, so a turn's text and its
 * reasoning are cut at exactly the same seams. Tolerates either order for parallel calls,
 * and never opens a segment on its own — a tool call with no preceding prose should not
 * manufacture an empty update.
 */
export function sealText(turn: Turn, toolCallId?: string): void {
  const last = turn.textSegments[turn.textSegments.length - 1];
  if (!last) return;
  if (last.endedAt == null) last.endedAt = Date.now();
  if (toolCallId && !last.toolCallIds.includes(toolCallId)) last.toolCallIds.push(toolCallId);
}

/**
 * The turn's prose split into mid-run updates and the closing reply.
 *
 * `reply` is the trailing stretch only when the model actually returned to prose after its
 * last tool call. A turn whose text was all narration between tools has no reply — its last
 * stretch is still an update, and presenting it as the answer would promote a status line
 * ("Now I'll check the tests") into the turn's conclusion.
 */
export function turnNarrative(turn: Turn): { updates: TextSegment[]; reply: string } {
  const segments = turn.textSegments;
  const last = segments[segments.length - 1];
  const trailingIsReply = !!last && last.endedAt == null;
  return {
    updates: (trailingIsReply ? segments.slice(0, -1) : segments).filter((s) => s.text.trim()),
    reply: trailingIsReply ? last.text : "",
  };
}

export function appendThinking(turn: Turn, text: string): void {
  if (!text) return;
  turn.thinkingActive = true;
  // Deliberately does NOT force thinkingOpen. Deltas arrive continuously, so
  // re-opening here would override a mid-stream collapse on the very next chunk
  // and make a live thinking block impossible to dismiss.
  const last = turn.thinkingSegments[turn.thinkingSegments.length - 1];
  const open = last && last.endedAt == null ? last : null;
  const before = open ? open.text : "";
  // Cap against the turn's whole thinking budget, not just this segment's share.
  const grown = appendBounded(before, text, turn.thinkingChars - before.length);
  if (grown === before) return;
  turn.thinkingChars += grown.length - before.length;
  if (open) open.text = grown;
  else turn.thinkingSegments.push({ text: grown, toolCallIds: [], startedAt: Date.now(), endedAt: null });
}

/**
 * Close the open burst, optionally attributing the tool call that ended it.
 *
 * Tolerates either order — a call can arrive after the burst was already sealed by a
 * previous sibling call (parallel tool use), and it still belongs to that same thought.
 */
export function sealThinking(turn: Turn, toolCallId?: string): void {
  const last = turn.thinkingSegments[turn.thinkingSegments.length - 1];
  if (!last) return;
  if (last.endedAt == null) last.endedAt = Date.now();
  if (toolCallId && !last.toolCallIds.includes(toolCallId)) last.toolCallIds.push(toolCallId);
}

export function finalizeThinking(turn: Turn): void {
  sealThinking(turn);
  turn.thinkingActive = false;
  turn.thinkingOpen = false;
}

/** Wall-clock time actually spent reasoning: the sum of the bursts, not the span from
 *  first thought to last. A turn that thinks for 2s, runs a 90s build, then thinks for
 *  3s spent 5s thinking — reporting 95s would be measuring the build. */
export function thinkingElapsedMs(turn: Turn, now: number): number {
  let total = 0;
  for (const seg of turn.thinkingSegments) total += Math.max(0, (seg.endedAt ?? now) - seg.startedAt);
  return total;
}

/** Full reasoning text of a turn, bursts rejoined. For copy-to-clipboard and tests. */
export function thinkingTextOf(turn: Turn): string {
  return turn.thinkingSegments.map((s) => s.text).join("\n\n");
}

/**
 * Trailing line of the most recent burst that produced text — the ticker shown on the
 * collapsed row so a folded thinking block reads as working rather than as stalled.
 *
 * Deliberately keeps returning the last thought after a burst seals rather than going
 * empty. A burst seals on every tool call, so an empty return there would blank the
 * collapsed row for the whole duration of the tool and then repopulate it, which reads
 * as flicker. Holding the last line is also the more useful thing to show while a tool
 * runs: it is the reasoning that chose that tool.
 *
 * Whether to show this at all is the caller's decision (see ThinkingBlock, which gates
 * on the turn still being live).
 */
export function thinkingTickerLine(turn: Turn): string {
  for (let i = turn.thinkingSegments.length - 1; i >= 0; i -= 1) {
    const lines = turn.thinkingSegments[i]!.text.split("\n").filter((line) => line.trim());
    if (lines.length) return lines[lines.length - 1]!.trim();
  }
  return "";
}

/**
 * Discard the live assistant output of a generation that failed and is being retried.
 *
 * The checkpoint is taken before each provider iteration. A retry therefore preserves tool calls
 * and narration from completed earlier iterations, but removes text, thinking, and tool-use cards
 * streamed by the failed provider attempt. Those newest tool calls were only proposed—the agent
 * executes tools after runTurn completes—so retaining them would show actions that never ran.
 */
export function checkpointLiveResponse(turn: Turn): void {
  turn.responseCheckpoint = {
    rawLength: turn.raw.length,
    textSegmentCount: turn.textSegments.length,
    thinkingSegmentCount: turn.thinkingSegments.length,
    thinkingChars: turn.thinkingChars,
    toolCallCount: turn.toolCallList.length,
    questionCardCount: turn.questionCards.length,
  };
}

export function resetLiveResponse(turn: Turn): void {
  const checkpoint = turn.responseCheckpoint;
  if (!checkpoint) {
    turn.raw = "";
    turn.textSegments = [];
    turn.thinkingSegments = [];
    turn.thinkingChars = 0;
    turn.toolCalls.clear();
    turn.toolCallList = [];
    turn.questionCards = [];
  } else {
    turn.raw = turn.raw.slice(0, checkpoint.rawLength);
    turn.textSegments = turn.textSegments.slice(0, checkpoint.textSegmentCount);
    turn.thinkingSegments = turn.thinkingSegments.slice(0, checkpoint.thinkingSegmentCount);
    turn.thinkingChars = checkpoint.thinkingChars;
    const discardedCalls = turn.toolCallList.slice(checkpoint.toolCallCount);
    for (const call of discardedCalls) turn.toolCalls.delete(call.id);
    turn.toolCallList = turn.toolCallList.slice(0, checkpoint.toolCallCount);
    turn.questionCards = turn.questionCards.slice(0, checkpoint.questionCardCount);
  }
  turn.thinkingActive = false;
  turn.thinkingOpen = false;
  turn.failureCount = turn.toolCallList.filter((call) => toolStateClass(call) === "fail").length;
}

/** Record why a turn or lane failed. An older host sends only the text. */
export function applyTurnError(turn: Turn, message: string, problem?: RunProblem): void {
  turn.errorMessage = message;
  turn.problem = problem ?? { kind: "unknown", title: "The run stopped", detail: message, actions: [] };
}

/**
 * Whether the turn's failed calls are still worth the user's attention. A failed step the agent saw
 * and worked past is ordinary work; only a run that ended on an error left something unresolved.
 */
export function failuresNeedAttention(turn: Turn): boolean {
  return turn.failureCount > 0 && turn.status === "error";
}

export function applyDiagnostic(turn: Turn, level: string, message: string): void {
  turn.diagnostics.push({ level: level || "info", message: message || "" });
}

export function ensureToolCall(_state: ChatState, turn: Turn, payload: any): ToolCall {
  const toolCallId = readStr(payload.toolCallId) || `tool_${Date.now()}_${turn.toolCallList.length + 1}`;
  const existing = turn.toolCalls.get(toolCallId);
  if (existing) return existing;

  const toolName = readStr(payload.toolName) || "approval";
  const input = payload.input && typeof payload.input === "object" ? payload.input : {};
  const call: ToolCall = {
    id: toolCallId,
    parentTurnId: turn.id,
    toolName,
    displayName: toolDisplayName(toolName),
    label: toolDisplayName(toolName),
    preview: payload.inputPreview || toolInputPreview(toolName, input),
    input,
    result: null,
    state: "running",
    approvalState: null,
    approvalDecision: null,
    approvalDescription: "",
    approvalTier: "",
    approvalRationale: "",
    approvalPreviews: [],
    approvalUnrecognized: false,
    approvalChoices: NO_CHOICES,
    approvalReview: null,
    browserProposalId: "",
    pendingSeq: 0,
    startedAt: Date.now(),
    elapsedMs: null,
    change: toolChangePresentation(toolName, input, null),
    diffs: [],
    mediaDataUrl: "",
    mediaLabel: "",
    output: null,
  };
  turn.toolCalls.set(toolCallId, call);
  turn.toolCallList.push(call);
  // A tool call is the only reliable signal that a burst of reasoning ended — the host
  // sends no "thinking done" event between bursts, only at stream_end. Attributing the
  // call here is what lets the transcript replay "thought → acted → thought" in order.
  sealThinking(turn, call.id);
  // Same seam for prose: whatever the model narrated before this call is a completed
  // mid-run update, not the beginning of its final answer.
  sealText(turn, call.id);
  return call;
}

/** Live-ticking duration for a tool call: the recorded elapsedMs once it completes,
 *  otherwise time since it started (so a long-running call's duration visibly grows
 *  instead of showing nothing until it finishes). Null when there's nothing to show. */
export function toolCallLiveElapsedMs(call: ToolCall, now: number): number | null {
  if (call.elapsedMs != null) return call.elapsedMs;
  return liveElapsedMs(call.startedAt, null, now);
}

/** Cap the size of the result retained on a ToolCall. The transcript keeps one of these
 *  per tool call for the life of the conversation, and the webview is never reclaimed
 *  (retainContextWhenHidden), so retaining *full* results — a large file read, a long shell
 *  dump, a base64 screenshot — is the main way the panel's memory grows over a long session.
 *  The label/preview/change/media are extracted up front; the raw result is only kept for the
 *  expandable detail card, which itself renders at most ~12k chars. */
export const MAX_RETAINED_RESULT_CHARS = 16000;

export function boundRetainedResult(value: any): any {
  if (typeof value === "string") {
    return value.length <= MAX_RETAINED_RESULT_CHARS
      ? value
      : `${value.slice(0, MAX_RETAINED_RESULT_CHARS)}\n… [truncated — ${value.length.toLocaleString()} chars]`;
  }
  if (value == null || typeof value !== "object") return value;
  let pretty: string;
  try { pretty = JSON.stringify(value, null, 2); } catch { return value; } // circular/unstringifiable — leave as-is (rare)
  if (pretty.length <= MAX_RETAINED_RESULT_CHARS) return value; // small enough — keep it structured
  return `${pretty.slice(0, MAX_RETAINED_RESULT_CHARS)}\n… [truncated — ${pretty.length.toLocaleString()} chars]`;
}

/** Tools whose output is a terminal stream (see AgentSessionOptions.onToolOutput). */
export function isTerminalTool(toolName: string): boolean {
  return toolName === "shell_run";
}

/** Append a running command's output to its terminal view. */
export function applyToolOutput(call: ToolCall, chunks: ReadonlyArray<{ stream?: unknown; text?: unknown }>, capped: boolean): void {
  const output = call.output ?? (call.output = createTerminalOutput());
  for (const chunk of chunks) {
    if (typeof chunk.text !== "string") continue;
    appendTerminalOutput(output, chunk.stream === "stderr" ? "stderr" : "stdout", chunk.text);
  }
  if (capped) output.capped = true;
}

function searchFound(result: any): SearchFound | undefined {
  const listed: SearchFound["sources"] = (Array.isArray(result?.results) ? result.results : [])
    .filter((item: any) => typeof item?.url === "string" && /^https?:\/\//i.test(item.url))
    .map((item: any) => ({ url: item.url, title: readStr(item.title), snippet: readStr(item.snippet) }));
  const sources = listed.filter((source, index) => listed.findIndex((other) => other.url === source.url) === index);
  const suggestionsHtml = readStr(result?.suggestionsHtml);
  return sources.length || suggestionsHtml ? { sources, ...(suggestionsHtml ? { suggestionsHtml } : {}) } : undefined;
}

/** What this turn's web searches found, oldest first. */
export function searchesOf(turn: Turn): SearchFound[] {
  return turn.toolCallList.flatMap((call) => call.search ?? []);
}

export function applyToolResult(turn: Turn, call: ToolCall, rawResult: any, elapsedMs: any, diffs?: ToolDiffInfo[]): void {
  const presentation = toolResultPresentation(call.toolName, rawResult);
  const parsed = parseToolResult(rawResult);
  // Read the terminal view out of the full result before it is bounded below: a restored
  // conversation has no stream, and a long build's stdout would otherwise survive only as a
  // truncated JSON string.
  if (isTerminalTool(call.toolName)) {
    if (call.output) settleTerminalOutput(call.output, parsed);
    else call.output = terminalFromResult(parsed);
  }
  call.state = presentation.state;
  call.label = presentation.label || call.displayName;
  call.preview = presentation.preview || "";
  call.elapsedMs = readNum(elapsedMs);
  // Derive the change from the full parsed result, THEN retain only a bounded copy so a long
  // transcript can't accumulate unbounded memory from large tool outputs.
  call.change = toolChangePresentation(call.toolName, call.input, parsed);
  if (call.toolName === "web_search") call.search = searchFound(parsed);
  // Markup for the page, not something to read.
  call.result = boundRetainedResult(call.search?.suggestionsHtml ? { ...parsed, suggestionsHtml: undefined } : parsed);
  // Only ever replaced by a non-empty list: a re-delivered result (the replay a reconnecting
  // webview receives) must not strip diffs the row is already offering.
  if (diffs?.length) call.diffs = diffs.filter((diff) => !!diff?.path);
  call.mediaDataUrl = presentation.mediaDataUrl || "";
  call.mediaLabel = presentation.mediaLabel || "";
  if (call.toolName === "question_card" || call.approvalState === "pending") {
    call.approvalState = null;
    call.approvalDecision = null;
    call.approvalDescription = "";
    call.approvalTier = "";
    call.approvalRationale = "";
    call.approvalPreviews = [];
    call.approvalUnrecognized = false;
    call.browserProposalId = "";
  }
  turn.failureCount = turn.toolCallList.filter((c) => toolStateClass(c) === "fail").length;
}

export function applyApprovalPending(
  state: ChatState, turn: Turn, toolCallId: string, description: string, tier = "", unrecognizedCommand = false, rationale = "",
  browserProposalId = "", previews: DiffPreview[] = [], choices: ApprovalChoices = NO_CHOICES,
): void {
  const call = ensureToolCall(state, turn, { toolCallId, toolName: "approval", input: {} });
  if (!call.approvalState) {
    turn.approvalCount += 1;
    state.pendingSeq = call.pendingSeq = nextPendingSeq();
  }
  call.approvalState = "pending";
  call.approvalDecision = null;
  call.approvalDescription = description;
  call.approvalTier = tier;
  call.approvalRationale = rationale;
  call.approvalPreviews = previews;
  call.approvalUnrecognized = unrecognizedCommand;
  call.approvalChoices = choices;
  call.browserProposalId = browserProposalId;
}

/**
 * The assistant turn a rewind from this user message would target: the one right after it, when
 * the host reports it rewindable. Null otherwise (restored history, a turn still running).
 */
export function rewindTargetFor(turns: readonly Turn[], userTurnId: string, rewindable: readonly string[]): string | null {
  const index = turns.findIndex((turn) => turn.id === userTurnId);
  const next = index >= 0 ? turns[index + 1] : undefined;
  return next && next.role !== "user" && rewindable.includes(next.id) ? next.id : null;
}

/**
 * Remove a rewound assistant turn, every turn after it, and the user message that started it.
 * Returns the removed user message's text, or null when the turn is not in the transcript.
 */
export function truncateTurnsFrom(state: ChatState, assistantTurnId: string): string | null {
  const index = state.turns.findIndex((turn) => turn.id === assistantTurnId);
  if (index < 0) return null;
  const start = index > 0 && state.turns[index - 1]!.role === "user" ? index - 1 : index;
  const removed = state.turns.splice(start);
  for (const turn of removed) state.byId.delete(turn.id);
  state.userTurnCount = state.turns.filter((turn) => turn.role === "user").length;
  state.hasMessages = state.turns.length > 0;
  if (state.currentLiveTurnId && !state.byId.has(state.currentLiveTurnId)) state.currentLiveTurnId = null;
  return removed[0]?.role === "user" ? removed[0].text ?? "" : null;
}

export function applyApprovalReview(
  state: ChatState, turn: Turn, toolCallId: string, verdict: ApprovalVerdict, reason: string,
): void {
  const call = ensureToolCall(state, turn, { toolCallId, toolName: "approval", input: {} });
  call.approvalReview = { verdict, reason };
}

export function applyApprovalResult(turn: Turn, toolCallId: string, granted: boolean, decision: ApprovalDecision = granted ? "allow" : "deny"): void {
  const call = turn.toolCalls.get(readStr(toolCallId));
  if (!call) return;
  call.approvalDecision = decision;
  call.approvalState = granted ? "granted" : "denied";
  if (!granted && !call.result) {
    call.result = { ok: false, error: "User denied the operation." };
    call.state = "fail";
    call.label = "Denied";
    call.preview = "User denied the operation.";
  }
  turn.failureCount = turn.toolCallList.filter((c) => toolStateClass(c) === "fail").length;
}

export function chooseApprovalDecision(turn: Turn, toolCallId: string, decision: ApprovalDecision): void {
  applyApprovalResult(turn, toolCallId, decision !== "deny", decision);
}

export function addQuestionCard(
  state: ChatState, turn: Turn, toolCallId: string, questions: QCardQuestion[],
): void {
  if (turn.questionCards.some((q) => q.toolCallId === toolCallId)) return;
  const items: QuestionItem[] = questions.map((question) => ({ question, answer: null, draft: null }));
  turn.questionCards.push({ toolCallId, items, pendingSeq: state.pendingSeq = nextPendingSeq(), expiredReason: null });
  const call = turn.toolCalls.get(readStr(toolCallId));
  if (call && !call.approvalState) {
    turn.approvalCount += 1;
    call.approvalState = "pending";
    call.approvalDescription = "Waiting for your response";
  }
}

/** Stop a still-open card from accepting input, because the host is no longer waiting on it.
 *  Answers submitted after this point are silently unreachable by the agent, so the honest
 *  thing is to close the card and say why rather than take a decision nothing will read. */
export function expireQuestionCard(turn: Turn, toolCallId: string, reason: string): boolean {
  const card = turn.questionCards.find((q) => q.toolCallId === toolCallId);
  if (!card || card.expiredReason || questionCardResolved(card)) return false;
  card.expiredReason = reason || "No longer awaiting an answer.";
  return true;
}

export function expireApproval(turn: Turn, toolCallId: string, reason: string): boolean {
  const call = turn.toolCalls.get(readStr(toolCallId));
  if (!call || call.approvalState !== "pending") return false;
  call.approvalState = "expired";
  call.approvalDescription = reason || "No longer awaiting approval.";
  return true;
}

/** Close every gate still open on a turn (and its lanes) once that turn can no longer consume
 *  an answer. Without this a finished run leaves live-looking cards in the action bar, and the
 *  next answer the user gives goes nowhere. */
export function expireOpenGates(turn: Turn, reason: string): void {
  for (const card of turn.questionCards) {
    if (!card.expiredReason && !questionCardResolved(card)) card.expiredReason = reason;
  }
  for (const call of turn.toolCallList) {
    if (call.approvalState === "pending") {
      call.approvalState = "expired";
      call.approvalDescription = reason;
    }
  }
  for (const lane of turn.lanes) expireOpenGates(lane, reason);
}

export function answerQuestionCard(turn: Turn, toolCallId: string, questionIndex: number, answer: QuestionAnswer): void {
  const card = turn.questionCards.find((q) => q.toolCallId === toolCallId);
  const item = card?.items[questionIndex];
  if (item) {
    item.answer = answer;
    item.draft = null;
  }
}

/** Pending cards live solely in the action drawer. Only a completed card belongs in the transcript. */
/**
 * Tools whose result is a finished deliverable addressed to the user rather than an
 * intermediate step. These surface as their own card in the turn body instead of inside
 * the execution drawer: a report the agent wrote *for you* is not debug output, and
 * burying it two disclosure levels down is how it ends up never being read.
 */
const ARTIFACT_TOOLS = new Set(["transcript_document", "ui_show"]);

/** What a deliverable's card is of. Showing one piece twice, or a newer version of it, is the same card. */
export function artifactKey(call: ToolCall): string {
  const piece = call.toolName === "ui_show" ? readShownPiece(call.result) : null;
  return piece ? `library/${piece.library}` : call.id;
}

/**
 * Completed artifact-producing calls, in the order they were issued. Every card of a library item
 * shows the item as it is now, so a piece shown more than once has one card: it stays where it
 * first appeared, and says what the latest call said about it.
 */
export function artifactCallsOf(turn: Turn): ToolCall[] {
  const cards = new Map<string, ToolCall>();
  for (const call of turn.toolCallList) {
    if (ARTIFACT_TOOLS.has(call.toolName) && call.result != null) cards.set(artifactKey(call), call);
  }
  return [...cards.values()];
}

export function questionCardResolved(card: QuestionCard): boolean {
  return card.items.length > 0 && card.items.every((item) => item.answer != null);
}

/** A card belongs in the transcript once it can no longer change — answered, or expired
 *  because the host stopped waiting. Both are a finished record; only the first is a decision. */
export function questionCardSettled(card: QuestionCard): boolean {
  return card.expiredReason != null || questionCardResolved(card);
}

/** Keep an in-progress selection separate from a submitted answer so both the transcript
 * and docked action bar can show honest progress without prematurely resolving the card. */
export function setQuestionDraft(turn: Turn, toolCallId: string, questionIndex: number, draft: QuestionAnswer): void {
  const card = turn.questionCards.find((q) => q.toolCallId === toolCallId);
  const item = card?.items[questionIndex];
  if (item && item.answer == null) item.draft = draft;
}

export function finalizeTurn(turn: Turn, opts: { status?: TurnStatus; stopReason?: string; iterations?: number } = {}): void {
  turn.providerActivity = undefined;
  turn.status = opts.status || turn.status || "complete";
  if (opts.stopReason) turn.stopReason = opts.stopReason;
  const iter = readNum(opts.iterations);
  if (iter != null) turn.iterations = Math.max(turn.iterations, iter);
  if (!turn.historical) turn.endedAt = Date.now();
}

export function latestAssistantTurn(state: ChatState): Turn | null {
  for (let i = state.turns.length - 1; i >= 0; i--) {
    if (state.turns[i]!.role === "assistant") return state.turns[i]!;
  }
  return null;
}

/** Text of the most recent user turn — used to resend/retry the last prompt. */
export function lastUserPrompt(state: ChatState): string | null {
  return lastUserRequest(state)?.text ?? null;
}

/** One recallable entry from the composer's prompt history. */
export interface RecalledPrompt {
  text: string;
  /** The files that were @-mentioned with it. Carried for the same reason
   *  {@link lastUserRequest} carries them: recalling a prompt and pressing
   *  Enter must resend the request that was made, not a lookalike with its
   *  attached context silently stripped. */
  mentions: string[];
}

/** Every prompt the user has sent this conversation, oldest first and with
 *  consecutive duplicates collapsed — the recall list behind the composer's
 *  Up-arrow history. Deduping adjacent repeats keeps a retried message from
 *  costing two presses to walk past. */
export function userPromptHistory(state: ChatState): RecalledPrompt[] {
  const out: RecalledPrompt[] = [];
  for (const turn of state.turns) {
    if (turn.role !== "user") continue;
    const text = turn.text?.trim();
    if (!text) continue;
    const previous = out[out.length - 1];
    if (previous && previous.text === text) {
      /* Same text sent again: keep the newer mention set, since that is what
         the user most recently meant by this prompt. */
      previous.mentions = turn.mentions ?? [];
      continue;
    }
    out.push({ text, mentions: turn.mentions ?? [] });
  }
  return out;
}

/** The last thing the user actually asked for, text *and* its @-mentioned files
 *  — everything a retry needs to reissue the same request rather than a
 *  stripped-down lookalike. */
export function lastUserRequest(state: ChatState): { text: string; mentions: string[] } | null {
  for (let i = state.turns.length - 1; i >= 0; i--) {
    const turn = state.turns[i]!;
    if (turn.role === "user" && turn.text?.trim()) {
      return { text: turn.text.trim(), mentions: turn.mentions ?? [] };
    }
  }
  return null;
}

export interface ConversationStats {
  assistantTurns: number;
  toolCalls: number;
  approvals: number;
  failures: number;
}

export function conversationStats(state: ChatState): ConversationStats {
  const assistants = state.turns.filter((t) => t.role === "assistant");
  return {
    assistantTurns: assistants.length,
    toolCalls: assistants.reduce((s, t) => s + t.toolCallList.length, 0),
    approvals: assistants.reduce((s, t) => s + t.approvalCount, 0),
    failures: assistants.reduce((s, t) => s + t.failureCount, 0),
  };
}

/** Normalize the two ways the same path reaches the UI — the tool's own spelling and the
 *  host's workspace-relative key — so a diff lookup can't miss on a separator or a case. */
function samePath(a: string, b: string): boolean {
  const norm = (value: string) => value.trim().split("\\").join("/").replace(/^\.\/+/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** The reviewable diff this call holds for `path`, if any. With no path, the call's first. */
export function toolDiffFor(call: ToolCall, path?: string): ToolDiffInfo | undefined {
  if (!call.diffs.length) return undefined;
  if (!path) return call.diffs[0];
  return call.diffs.find((diff) => samePath(diff.path, path));
}

export interface LedgerFile extends ToolFileChange {
  /** Most recent tool call that changed this file and still has a diff on record, so the
   *  conversation-level ledger can open the same review surface the tool row offers. */
  diffToolCallId?: string;
  /** The path as the host keyed the snapshot, which is what open_tool_diff must be given. */
  diffPath?: string;
}

export interface ConversationChangeLedger {
  files: LedgerFile[];
  fileCount: number;
  additions: number;
  deletions: number;
}

/** Every successfully applied file change in the current transcript, grouped by
 *  path. It deliberately includes delegated lanes so the conversation header
 *  stays an honest, durable account of the agent's total workspace impact. */
export function conversationChangeLedger(state: Pick<ChatState, "turns">): ConversationChangeLedger {
  const byPath = new Map<string, LedgerFile>();
  const collect = (turn: Turn): void => {
    for (const call of turn.toolCallList) {
      if ((call.state !== "ok" && call.state !== "warn") || !call.change) continue;
      const files = call.change.files?.length
        ? call.change.files
        : [{ path: call.change.path, additions: call.change.additions, deletions: call.change.deletions }];
      for (const file of files) {
        if (!file.path) continue;
        const diff = toolDiffFor(call, file.path);
        const current = byPath.get(file.path);
        if (current) {
          current.additions += file.additions;
          current.deletions += file.deletions;
        } else {
          byPath.set(file.path, { ...file });
        }
        // Turns are walked oldest-first, so the last writer with a live snapshot wins — which
        // is the diff a reviewer scrolling the header actually wants to see.
        if (diff) {
          const entry = byPath.get(file.path)!;
          entry.diffToolCallId = call.id;
          entry.diffPath = diff.path;
        }
      }
    }
    turn.lanes.forEach(collect);
  };
  state.turns.forEach(collect);
  const files = [...byPath.values()];
  return {
    files,
    fileCount: files.length,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
  };
}

/* ── Conversation history restore ─────────────────────────────────────── */

function extractUserMessageParts(content: any): { text: string; toolResults: any[] } {
  if (typeof content === "string") return { text: content, toolResults: [] };
  if (!Array.isArray(content)) return { text: "", toolResults: [] };
  let text = "";
  const toolResults: any[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") text += `${text ? "\n" : ""}${readStr(block.text)}`;
    else if (block.type === "tool_result") toolResults.push(block);
  }
  return { text, toolResults };
}

function extractAssistantBlocks(content: any): { text: string; toolUses: any[]; thinkingBlocks: string[] } {
  if (typeof content === "string") return { text: content, toolUses: [], thinkingBlocks: [] };
  if (!Array.isArray(content)) return { text: "", toolUses: [], thinkingBlocks: [] };
  const text = content.filter((b: any) => b?.type === "text").map((b: any) => readStr(b.text)).filter(Boolean).join("\n");
  const toolUses = content.filter((b: any) => b?.type === "tool_use");
  const thinkingBlocks = content.filter((b: any) => b?.type === "thinking").map((b: any) => readStr(b.thinking)).filter(Boolean);
  return { text, toolUses, thinkingBlocks };
}

/* Mirrors STEER_PREFIX / steerPrompt and the "[Internal continuation]" reminders in agent-session.ts. */
const STEER_PREFIX = "[Message from the user during the run]\n";
const STEER_SUFFIX = /\n\nTake this into account from your next step\.[^\n]*$/;
const HARNESS_CONTINUATION = "[Internal continuation]";
/** Mirrors BACKGROUND_PREFIX in src/agent/background-jobs.ts. */
const BACKGROUND_PREFIX = "[Background result]";
/** Messages the harness sends on the user's behalf, and the seam each one earns in a restored
 *  transcript so the user can still see why the agent went on without them saying anything. */
const HARNESS_SEAMS: Array<[string, string]> = [
  ["[Automatic plan continuation]", "Continued the plan"],
  ["[Plan run resumed]", "Plan run resumed"],
  ["[Plan run]", "Plan run started"],
  ["[Resumed from checkpoint]", "Resumed from a checkpoint"],
];

export function harnessSeamFor(text: string): string | null {
  const trimmed = text.trim();
  for (const [prefix, seam] of HARNESS_SEAMS) if (trimmed.startsWith(prefix)) return seam;
  return null;
}

/** What a stored user message shows in a restored transcript. A harness reminder is not something
 *  the user said, so it is hidden; a mid-run message shows the words without its framing. */
export function displayedUserText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith(HARNESS_CONTINUATION) || trimmed.startsWith(BACKGROUND_PREFIX)) return null;
  if (trimmed.startsWith(STEER_PREFIX)) return trimmed.slice(STEER_PREFIX.length).replace(STEER_SUFFIX, "").trim() || null;
  return text;
}

/** A background result reaches the agent as a message of its own. Here it goes to the row of the call
 *  it belongs to, which until then holds only the note that it was started. */
function applyBackgroundResult(state: ChatState, text: string): void {
  const said = text.trim();
  if (!said.startsWith(BACKGROUND_PREFIX)) return;
  const [, id, how] = /^\S+ \(call (.+?)\) (.*)$/m.exec(said) ?? [];
  const turn = id ? state.turns.find((candidate) => candidate.toolCalls.has(id)) : undefined;
  if (!id || !turn) return;
  const body = how!.startsWith("never finished") ? -1 : said.indexOf("\n\n");
  applyToolResult(turn, turn.toolCalls.get(id)!, body < 0 ? { ok: false, error: "It was cut off before it finished." } : said.slice(body + 2), null);
}

export function restoreConversation(state: ChatState, messages: ChatMessage[]): void {
  resetConversation(state);
  state.hasMessages = true;
  let activeAssistant: Turn | null = null;
  let pendingSeam: string | null = null;

  for (const message of messages || []) {
    if (message.role === "assistant") {
      if (!activeAssistant) {
        activeAssistant = createAssistantTurn(state, `history_${Date.now()}_${state.assistantTurnCount + 1}`, true);
        if (pendingSeam) { activeAssistant.seam = pendingSeam; pendingSeam = null; }
      }
      const { text, toolUses, thinkingBlocks } = extractAssistantBlocks(message.content);
      activeAssistant.iterations += 1;
      // Each persisted thinking block was its own burst — seal between them so a
      // restored transcript keeps the same seams a live one had.
      thinkingBlocks.forEach((chunk) => { appendThinking(activeAssistant!, chunk); sealThinking(activeAssistant!); });
      if (thinkingBlocks.length) finalizeThinking(activeAssistant!);
      if (text) appendText(activeAssistant, text);
      toolUses.forEach((toolUse: any) => {
        ensureToolCall(state, activeAssistant!, { toolCallId: toolUse.id, toolName: toolUse.name, input: toolUse.input || {} });
      });
      continue;
    }
    if (message.role !== "user") continue;
    const { text, toolResults } = extractUserMessageParts(message.content);
    // The harness speaking for the user is not a bubble; it is the reason the next turn exists.
    const seam = harnessSeamFor(text);
    if (seam && !toolResults.length) {
      if (activeAssistant) finalizeTurn(activeAssistant, { status: "complete" });
      activeAssistant = null;
      pendingSeam = seam;
      continue;
    }
    if (toolResults.length && activeAssistant) {
      toolResults.forEach((toolResult: any) => {
        const id = readStr(toolResult.tool_use_id);
        const existing = activeAssistant!.toolCalls.get(id);
        const call = existing || ensureToolCall(state, activeAssistant!, { toolCallId: id, toolName: "approval", input: {} });
        applyToolResult(activeAssistant!, call, toolResult.content, call.elapsedMs);
      });
    }
    applyBackgroundResult(state, text);
    const shown = displayedUserText(text);
    if (shown) {
      if (activeAssistant) finalizeTurn(activeAssistant, { status: "complete" });
      activeAssistant = null;
      createUserTurn(state, shown, null, true);
    }
  }
  if (activeAssistant) finalizeTurn(activeAssistant, { status: "complete" });
  state.running = false;
}

/* ── Derived display state ────────────────────────────────────────────── */

/** What an "always allow" answer saves: the rule the runtime offered for a command, or an MCP tool
 *  (`mcp:<server>/<tool>` for mcp_call_tool, the typed name for an mcp__ tool). Empty when nothing
 *  can be allowed for good. */
export function approvalRuleOf(call: ToolCall): string {
  if (call.toolName.startsWith("mcp__")) return call.toolName;
  if (call.toolName === "mcp_call_tool") {
    const input = (call.input ?? {}) as { serverId?: unknown; toolName?: unknown };
    return typeof input.serverId === "string" && typeof input.toolName === "string" && input.serverId && input.toolName
      ? `mcp:${input.serverId}/${input.toolName}` : "";
  }
  return call.approvalChoices.rule;
}

/** A browser/research proposal waiting on a human, paired with its place in the shared
 *  pending clock. The proposal itself is ephemeral — it is read from the research channel at
 *  render time and never stored on a Turn. */
export interface BrowserGate {
  proposal: BrowserProposal;
  pendingSeq: number;
}

export interface PendingItem {
  kind: "question" | "approval" | "browser";
  /** The Turn that actually owns this item's toolCalls/questionCards map — a subagent
   *  lane's own id when the item lives inside one, otherwise the top-level turn's id.
   *  This is what answerApproval/answerQuestion need to resolve the right Turn object;
   *  passing the parent turn's id for a lane item would silently no-op the local update
   *  since the call actually lives on the lane's own Map. */
  turnId: string;
  toolCallId: string;
  /** Equal to turnId when this item lives inside a subagent lane (null otherwise) — used
   *  for provenance labelling and because lanes render under a "lane-{id}" DOM node, not
   *  "turn-{id}". */
  laneId: string | null;
  laneLabel: string | null;
  title: string;
  tier: string;
  unrecognized: boolean;
  /** What "always allow" would save; empty when that is not on offer. */
  rule: string;
  choices: ApprovalChoices;
  /** The agent's stated reason for the gated call, when it gave one. */
  rationale: string;
  /** What an edit would change, per file. Empty for everything that is not an edit. */
  previews?: DiffPreview[];
  /** Why auto mode handed this to the user, when it did. */
  reviewNote: string;
  questions: QuestionItem[] | null;
  /** Set on a "browser" item. Null while the proposal has not reached the webview yet — the
   *  gate event and the research state arrive on different channels, so the card renders a
   *  brief "fetching the details" state rather than flickering in and out of the queue. */
  proposal: BrowserProposal | null;
  pendingSeq: number;
}

function pendingItemsInTurn(turn: Turn, laneId: string | null, laneLabel: string | null, gates: Map<string, BrowserGate>): PendingItem[] {
  const items: PendingItem[] = [];
  for (const card of turn.questionCards) {
    if (questionCardSettled(card)) continue;
    items.push({
      kind: "question", turnId: turn.id, toolCallId: card.toolCallId, laneId, laneLabel,
      title: card.items.length === 1 ? card.items[0]!.question.question : `${card.items.length} questions`,
      tier: "", unrecognized: false, rule: "", choices: NO_CHOICES, rationale: "", reviewNote: "",
      questions: card.items, proposal: null, pendingSeq: card.pendingSeq,
    });
  }
  for (const call of turn.toolCallList) {
    if (call.approvalState !== "pending" || call.toolName === "question_card") continue;
    const gate = call.browserProposalId ? gates.get(call.browserProposalId) : undefined;
    if (call.browserProposalId) gates.delete(call.browserProposalId);
    items.push({
      kind: call.browserProposalId ? "browser" : "approval", turnId: turn.id, toolCallId: call.id, laneId, laneLabel,
      title: gate ? browserGateTitle(gate.proposal) : call.approvalDescription || call.label || call.displayName,
      tier: call.approvalTier,
      unrecognized: call.approvalUnrecognized, rule: approvalRuleOf(call), choices: call.approvalChoices, rationale: call.approvalRationale,
      previews: call.approvalPreviews,
      reviewNote: call.approvalReview?.verdict === "escalated" ? call.approvalReview.reason : "",
      questions: null, proposal: gate?.proposal ?? null, pendingSeq: call.pendingSeq,
    });
  }
  return items;
}

/** Headline for a web approval, in the same register as a command approval's description. */
export function browserGateTitle(proposal: BrowserProposal): string {
  // A domain card is answered in registrable domains the host resolved; everything else is
  // about one concrete destination, so it keeps the literal hostname.
  const hosts = proposal.domains?.length ? proposal.domains : [...new Set((proposal.urls ?? [proposal.url]).map((url) => {
    try { return new URL(url).hostname; } catch { return proposal.title; }
  }))];
  if (proposal.kind === "domain") {
    return hosts.length > 1
      ? `Allow research access to ${hosts.length} domains`
      : `Allow research access to ${hosts[0] || proposal.title}`;
  }
  if (proposal.kind === "search") return `Let ${proposal.title} search the web`;
  if (proposal.kind === "script") return `Run a privileged test script on ${hosts[0] || proposal.title}`;
  if (proposal.kind === "input") return `Send ${proposal.fields.length === 1 ? "this exact value" : `these ${proposal.fields.length} exact values`} to ${hosts[0] || proposal.title}`;
  return `Approve a browser action on ${hosts[0] || proposal.title}`;
}

/** Every unanswered question and pending approval across the live transcript — including
 *  inside subagent lanes, which is where they're otherwise most buried (LaneTile defaults
 *  its accordion closed) — ordered by true creation time (pendingSeq) so a multi-item queue
 *  is stable regardless of which turn or lane an item belongs to. */
export function pendingItemsOf(state: ChatState, browserGates: readonly BrowserGate[] = []): PendingItem[] {
  const items: PendingItem[] = [];
  // Consumed as turns are walked, so a proposal anchored to a tool call is shown once, on that
  // call, and whatever is left over (a browser_* action, or a proposal raised between turns)
  // still reaches the queue instead of only existing in the research panel.
  const gates = new Map(browserGates.map((gate) => [gate.proposal.id, gate]));
  for (const turn of state.turns) {
    items.push(...pendingItemsInTurn(turn, null, null, gates));
    for (const lane of turn.lanes) {
      items.push(...pendingItemsInTurn(lane, lane.id, lane.label || "Subagent", gates));
    }
  }
  for (const gate of gates.values()) {
    items.push({
      kind: "browser", turnId: "", toolCallId: gate.proposal.id, laneId: null, laneLabel: null,
      title: browserGateTitle(gate.proposal), tier: "network", unrecognized: false, rule: "", choices: NO_CHOICES, rationale: "", reviewNote: "",
      questions: null, proposal: gate.proposal, pendingSeq: gate.pendingSeq,
    });
  }
  return items.sort((a, b) => a.pendingSeq - b.pendingSeq);
}

export interface CurrentAction {
  call: ToolCall;
  /** Present when the running call is inside a delegated subagent lane. */
  laneLabel: string | null;
  laneId: string | null;
}

/** The single most-recently-started, still-running tool call across a live turn
 *  and its lanes — the "what is the agent doing right now" signal that drives the
 *  chat's live-action line. A lane's own running tool wins over the parent
 *  subagent_spawn call (it started later), so the readout follows the deepest
 *  active edge. Null when the turn isn't streaming or nothing is running. */
export function currentActionOf(turn: Turn): CurrentAction | null {
  if (turn.status !== "streaming") return null;
  let best: CurrentAction | null = null;
  let bestAt = -1;
  const consider = (call: ToolCall, laneLabel: string | null, laneId: string | null): void => {
    // A pending (awaiting-approval) call isn't "running" work — the PendingBar owns that.
    if (toolStateClass(call) !== "running") return;
    if (call.background) return;
    const at = call.startedAt ?? 0;
    if (at >= bestAt) { bestAt = at; best = { call, laneLabel, laneId }; }
  };
  for (const call of turn.toolCallList) consider(call, null, null);
  for (const lane of turn.lanes) {
    if (lane.parentToolCallId && turn.toolCalls.get(lane.parentToolCallId)?.background) continue;
    for (const call of lane.toolCallList) consider(call, lane.label || "Subagent", lane.id);
  }
  return best;
}

/** Calls of a live turn that are running while the agent does something else. */
export function backgroundCallsOf(turn: Turn): ToolCall[] {
  return turn.status === "streaming" ? turn.toolCallList.filter((call) => call.background && toolStateClass(call) === "running") : [];
}

export function placeholderText(turn: Turn): string {
  if (turn.status === "error") return turn.errorMessage || "The assistant turn ended with an error.";
  const pendingQuestions = turn.toolCallList.filter((c) => c.approvalState === "pending" && c.toolName === "question_card").length;
  const pendingApprovals = turn.toolCallList.filter((c) => c.approvalState === "pending" && c.toolName !== "question_card").length;
  const runningTools = turn.toolCallList.filter((c) => toolStateClass(c) === "running").length;
  if (pendingQuestions > 0) return "Waiting for your response to continue.";
  if (pendingApprovals > 0) return "Waiting on approval to continue.";
  if (runningTools > 0) return "Running tools and gathering context.";
  if (turn.toolCallList.length > 0) return "Tool activity captured for this turn.";
  return turn.status === "streaming" ? "Drafting response…" : "No assistant text was returned for this turn.";
}

export interface TurnChrome {
  statusClass: "complete" | "error" | "limit" | "paused" | "pending" | "streaming";
  /** How the turn ended, in words, when it did not simply finish. */
  note: string;
}

/** True while a turn/lane is actively streaming — the signal components use to decide
 *  whether to keep a live clock ticking for it. */
export function turnIsLive(turn: Turn): boolean {
  return turn.status === "streaming";
}

/** What state a turn is in, and how it ended when that is worth saying. A failure is not named
 *  here: its card says what went wrong. */
export function turnChrome(turn: Turn): TurnChrome {
  if (turn.status === "error") return { statusClass: "error", note: "" };
  if (turn.stopReason === "max_iterations") return { statusClass: "limit", note: "Iteration limit reached" };
  if (turn.stopReason === "paused") return { statusClass: "paused", note: "Paused at the end of a step" };
  if (turn.status === "streaming") {
    const pending = turn.toolCallList.some((call) => toolStateClass(call) === "pending");
    return { statusClass: pending ? "pending" : "streaming", note: "" };
  }
  const reason = stopReasonLabel(turn.stopReason);
  return { statusClass: "complete", note: reason && reason !== "complete" ? reason.charAt(0).toUpperCase() + reason.slice(1) : "" };
}
