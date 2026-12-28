import type { QCardQuestion } from "./tools/definitions.js";
import type { ActiveRequestMode, RequestMode } from "./request-modes.js";
import type { ModelStopReason } from "@blacksite-agent/llm";

export type CompressionTrigger = "auto" | "manual";
/** How an agent turn ended. One union shared with @blacksite-agent/llm, which documents which
 *  values the loop assigns rather than the provider. */
export type AgentStopReason = ModelStopReason;

export interface PendingApprovalState {
  kind: "approval";
  toolCallId: string;
  toolName: string;
  description: string;
  tier: string;
  unrecognizedCommand?: boolean;
}

export interface PendingQuestionState {
  kind: "question";
  toolCallId: string;
  questions: QCardQuestion[];
}

export type PendingGateState = PendingApprovalState | PendingQuestionState;

export interface VerificationGateState {
  status: "idle" | "pending" | "passed" | "failed" | "skipped";
  /** Every file the current editing episode changed. */
  files: string[];
  /** The files in `files` still owing a check (failed ones included). Absent in state saved before
   *  per-file tracking, where every file in `files` is outstanding while the status says so. */
  pendingFiles?: string[];
  /** Outstanding files whose last check failed. */
  failedFiles?: string[];
  /** Files no checker covers (code_diagnostics reported `no_checker`): not verified, not owed. */
  uncheckedFiles?: string[];
  method?: string;
  detail?: string;
  updatedAt?: number;
}

export interface SessionMessage {
  role: "user" | "assistant";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  content: string | any[];
}

export interface PersistedSessionState {
  /** Provider/model that produced providerState. Conversation history remains portable across
   *  model switches, but provider-native continuation state does not. */
  activeProvider?: string;
  activeModel?: string;
  /** User-selected request profile and its resolved active behavior for checkpoint/session restore. */
  requestMode?: RequestMode;
  activeRequestMode?: ActiveRequestMode;
  /** Skills loaded into the working context, with the body each was loaded with. Bodies
   *  travel with the checkpoint so a resumed run follows the procedure it was actually
   *  following, not whatever that skill file happens to say now. */
  loadedSkills?: Array<{ name: string; markdown: string }>;
  /** Tools loaded through tool_search (on-demand loading), and the tool_search results a native
   *  Anthropic request expands into tool_reference blocks. */
  loadedTools?: string[];
  toolReferenceResults?: Array<{ toolUseId: string; names: string[] }>;
  /** What the user typed, one entry per user message (see AgentSession.send). */
  userPrompts?: string[];
  /** Kinds of untrusted outside content the conversation has read (web, browser, mcp, service). */
  untrustedSources?: string[];
  compressedSummary?: string;
  /** The agent's note for the next compaction (context tool, carry_forward). */
  carryForwardNote?: string;
  compressionCount?: number;
  lastInputTokens?: number;
  lastCompressedAt?: number;
  lastCompressedMessageCount?: number;
  lastCompressionError?: string;
  lastCompressionTrigger?: CompressionTrigger;
  contextLength?: number;
  /** Runtime corrections keyed by `provider:model`, retained across repeated model switches. */
  learnedContextLengths?: Record<string, number>;
  learnedOutputCeilings?: Record<string, number>;
  lastStopReason?: AgentStopReason;
  autoContinueCount?: number;
  pendingGate?: PendingGateState;
  providerState?: Record<string, unknown>;
  /** The conversation of an agent that keeps its own (see external-agent.ts), and which state of
   *  this chat it holds. */
  externalSession?: { id: string; upTo: string };
  fullHistory?: SessionMessage[];
  /** Workspace-relative paths edited this session with no qualifying
      Codebase Map note recorded since — see AgentSession's end-of-turn
      note-enforcement check. */
  dirtyMapFiles?: string[];
  /** Forced end-of-turn continuations issued so far to prompt for a missing
      map note, for the current unresolved batch of dirty files. */
  noteEnforcementCount?: number;
  /** Files changed after the last explicit diagnostic/test/evidence check. */
  verification?: VerificationGateState;
  verificationEnforcementCount?: number;
  /** Workspace-relative paths this session created with file_write. A created file that is later
   *  deleted nets out to no change, so its completion reminders are dropped. */
  createdFiles?: string[];
  /** What the agent still has to be told about background calls, as the messages that tell it. */
  backgroundNotes?: string[];
  /** Host-priced spend survives webview reloads and model switches. */
  spentUsd?: number;
  spendPartial?: boolean;
  budgetWarningIssued?: boolean;
  budgetExceeded?: boolean;
  /** Tokens billed so far, by category. Kept beside the spend so a reopened conversation shows
   *  the tokens its cost was for, instead of a cost next to a count of zero. */
  tokenTotals?: SessionTokenTotals;
  chatgptUsage?: ChatGptChatUsage;
}

/** What a conversation has used of a ChatGPT plan, estimated from its tokens. */
export interface ChatGptChatUsage {
  credits: number;
  /** Some calls used a model or speed with no published rate, so `credits` is a lower bound. */
  partial: boolean;
}

export function readChatGptChatUsage(value: unknown): ChatGptChatUsage | undefined {
  const record = value as Partial<ChatGptChatUsage> | null | undefined;
  if (typeof record?.credits !== "number" || !Number.isFinite(record.credits) || record.credits < 0) return undefined;
  return { credits: record.credits, partial: record.partial === true };
}

/** A conversation's billed tokens: its own turns and the lanes it delegated to. */
export interface SessionTokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Stored totals, or undefined for anything that is not four non-negative numbers. */
export function readSessionTokenTotals(value: unknown): SessionTokenTotals | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const read = (key: keyof SessionTokenTotals): number | undefined => {
    const n = record[key];
    return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const input = read("input");
  const output = read("output");
  const cacheRead = read("cacheRead");
  const cacheWrite = read("cacheWrite");
  if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return undefined;
  return { input, output, cacheRead, cacheWrite };
}

export interface SessionRestoreState extends PersistedSessionState {
  sessionId?: string;
  messages: SessionMessage[];
}

export interface SessionRuntimeState {
  sessionId: string;
  requestMode: RequestMode;
  activeRequestMode: ActiveRequestMode;
  /** Names of skills in the working context, for the chat surface's status line. */
  loadedSkills?: string[];
  contextLength?: number;
  lastInputTokens: number;
  usagePct: number | null;
  compressionEnabled: boolean;
  isCompacting: boolean;
  compressionCount: number;
  hasCompressedHistory: boolean;
  lastCompressedAt?: number;
  lastCompressedMessageCount?: number;
  lastCompressionError?: string;
  lastCompressionTrigger?: CompressionTrigger;
  keepRecent: number;
  activeMessageCount: number;
  fullMessageCount: number;
  compressedMessageCount: number;
  compressibleMessageCount: number;
  lastStopReason?: AgentStopReason;
  autoContinueCount: number;
  pendingGate?: PendingGateState;
  verification: VerificationGateState;
  spentUsd?: number;
  spendPartial?: boolean;
  tokenTotals?: SessionTokenTotals;
  chatgptUsage?: ChatGptChatUsage;
  costBudget?: { maxUsd?: number; warningPct: number; hardStop: boolean; warned?: boolean; exceeded?: boolean };
}
