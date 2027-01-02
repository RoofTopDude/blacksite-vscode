import { randomUUID } from "node:crypto";
import * as fs from "fs";
import * as path from "path";
import { toolRoundFingerprint } from "./orchestration/tool-round-fingerprint.js";
import { ProgressMonitor, progressPrompt, type ProgressFacts } from "./orchestration/progress-monitor.js";
import type { HookInput, HookOutcome } from "./hooks.js";
import { browserTool, redactBrowserPayload } from "./browser/privacy.js";
import { databaseTool, keptInput, keptResult, summaryOf } from "./database/kept.js";
import type { ResearchContext } from "./browser/approval-types.js";
import {
  type AgentMessage,
  type AnthropicBetaExtras,
  type AnthropicBetaOptions,
  appendOpenAIWorkspaceContextTail,
  appendWorkspaceContextTail,
  assistantMessageFromTurn,
  buildAnthropicSystemBlocks,
  buildAnthropicWireTools,
  type ContentBlock,
  createModelClient,
  extractContextOverflowLimit,
  extractOutputTokenLimit,
  type HostedSearchPolicy,
  type HostedSearchRoute,
  hostedSearchSummary,
  forModelMedia,
  mediaFormat,
  mediaFormatsFor,
  modelRouteFor,
  type MediaBlock,
  isContextOverflowErrorMessage,
  isOutputTokenLimitErrorMessage,
  isRetryableError,
  type ModelClient,
  type ModelRequest,
  type ModelTransport,
  normalizeForProvider,
  openAIEffectiveSystem,
  planThinking,
  type ProviderName,
  ProviderTurnEventQueue,
  type ProviderTurnResult,
  ProviderTurnRunner,
  type ProviderTurnSink,
  type ProviderTurnStreamEvent,
  resolveAnthropicBetaExtras as resolveAnthropicBetaExtrasFor,
  resolveAnthropicNativeBlocks,
  resolveOutputCeiling,
  safeRecentStart,
  sanitizeOversizedToolInputs,
  stripUnsignedThinking,
  type ContextSection,
  subscriptionTransport,
  supportsNativeToolSearch,
  type ThinkingPlan,
  type ToolResultBlock,
  type ToolUseBlock,
  toOpenAIMessages,
  type TransportContext,
} from "@blacksite-agent/llm";
import {
  CONTEXT_TOOLS, DATABASE_TOOLS, WORKSPACE_TOOLS, MEMORY_TOOLS, DIAGNOSTICS_TOOLS, CODE_INTEL_TOOLS, GIT_TOOLS, TEST_TOOLS, WORKTREE_TOOLS, SUBAGENT_TOOLS, SERVICE_TOOLS, BROWSER_TOOLS, RESEARCH_TOOLS, SEQUENCE_TOOLS, LOOP_TOOLS, UI_TOOLS, PLANNING_TOOLS, TICKET_TOOLS, GRAPH_TOOLS, WORK_GRAPH_TOOLS, DATA_TOOLS, TRANSCRIPT_TOOLS, TRANSCRIPT_DOCUMENT_TOOLS, DIAGRAM_TOOLS, AGENT_MEMORY_TOOLS, RESULT_PAGING_TOOLS, REFERENCE_TOOLS, SKILL_TOOLS, BACKGROUND_TOOLS, FRESH_LOOK_TOOLS,
  canRunInBackground,
  withoutBackground,
  resolveToolDispatch,
  validateToolInput,
  describeExpectedToolShape,
  unknownToolArguments,
  checkAgainstSchema,
  coerceToolInput,
  suggestToolName,
  TOOL_LOADING_TOOLS,
} from "./tools/definitions.js";
// Re-exported: specs and older call sites import it from here.
export { isMutatingServiceTool } from "./tools/definitions.js";
import type { ToolDefinition, QCardOption, QCardQuestion } from "./tools/definitions.js";
import { ToolOutputStore } from "./agent/tool-output-store.js";
import {
  BACKGROUND_GRACE_MS, BackgroundJobs, backgroundResultText, backgroundSection, describeJob, interruptedText, MAX_BACKGROUND_JOBS,
  processEndedText, spellDuration, splitBackground, startedResult, type BackgroundJob, type RunningProcess,
} from "./agent/background-jobs.js";
import { isParallelSubagent, mergeAsyncGenerators, spawnLane } from "./agent/lanes.js";
import { EDIT_WRITE_SCOPE, isEventStream, toolHandlerFor } from "./agent/tool-handlers.js";
import type { BatchReview, ToolHost } from "./agent/tool-host.js";
import { isOk, runtimeResultOrError, summarizeResult } from "./agent/tool-results.js";
// Re-exported: specs and older call sites import these from here.
export { mergeAsyncGenerators } from "./agent/lanes.js";
export { recordUiPreferenceFromAnswer, uiPreferenceKeyFor, type UiPreferenceRecord } from "./agent/question-card.js";
export { summarizeResult } from "./agent/tool-results.js";
import { ContextArchive } from "./context/archive.js";
import { ContextLedger, type RequestShape } from "./context/ledger.js";
import { ContextReportAccumulator, toolResultStats } from "./context/report.js";
import { AttachedCopies, withAttachedCopies, withoutAttachedCopies, type AttachmentPlan } from "./context/attached-copies.js";
import { attachedContextSections, layoutAttachedContext, type AttachedContextPieces, type WorkspaceContextParts } from "./context/layout.js";
import { BASELINE_CONTEXT_FLAGS, contextLedgerActive, type ContextFlags } from "./context/flags.js";
import { AGING_TARGET_FRACTION, AGING_TURN_START_FRACTION, planAging, tokensFrom, type AgingCache } from "./context/policy.js";
import { buildSetAsideStub, isSetAside, type SetAsideWhy } from "./context/stubs.js";
import { CHARS_PER_TOKEN, estimateTokens } from "./context/model.js";
import { kindRunBy } from "@blacksite/local-runtime";
import { hasProjectCheck } from "./agent/project-checks.js";
import { lastingCompactionProblem } from "./context/compaction-fallback.js";
import { ContextPressure, estimateContentTokens } from "./context/pressure.js";
import type { LedgerSnapshot } from "./context/ledger.js";
import { cacheEconomicsFor } from "./pau-cache-economics.js";
import { isVerificationCommand } from "./agent/verification-commands.js";
import { failedFiles, outstandingFiles, recordCheck, recordMutation, withoutFiles, type CheckCoverage } from "./agent/verification-ledger.js";
import type { AgentMemoryIndex } from "./agent-memory-index.js";
import { capturePauReceipt, pauTraceFormatFor } from "./pau-metrics.js";
import { PauCacheObserver } from "./pau-cache-observer.js";
import {
  NO_BROWSER_FOUND,
} from "./chromium-runner.js";
import { normalizeStoredPath } from "./graph-annotation-store.js";
import { resolvePreviewProjectCss } from "./preview-assets.js";

import { LIBRARY_DIR } from "./library/library.js";
import { prepareQuestionPreviews, type PreviewProblem } from "./question-previews.js";

import { prepareVisionImage } from "./vision-image.js";
import { FileFreshnessLedger, freshnessWarning, writtenPathsFromResult } from "./file-freshness.js";
import { SHELL_TOOLS } from "./orchestration/claims/session-claims.js";
import type {
  AgentStopReason,
  CompressionTrigger,
  PendingGateState,
  PersistedSessionState,
  SessionMessage,
  SessionRestoreState,
  SessionRuntimeState,
  VerificationGateState,
} from "./session-state.js";
import {
  buildRequestModePrompt,
  resolveRequestMode,
  type ActiveRequestMode,
  type RequestMode,
} from "./request-modes.js";
import { requestApprovalWithDetails, type ApprovalDecision } from "./approval-gate.js";
import { isGateDeferred } from "./gate-deferral.js";
import {
  commandApprovalScope,
  TurnApprovalGrants,
  type ApprovalScope,
} from "./approval-scope.js";
import { PLAN_MODE_CARRY_ON, planModeMcpRefusal, planModeRefusal, planModeWithholds } from "./plan-mode-policy.js";
import { mutationTargets, outOfScope, scopeGateDescription } from "./orchestration/contract-scope.js";
import type { CheckEvidence, ObservedChange } from "./orchestration/work-receipt.js";
import { isMcpTypedToolName, type McpTypedTool } from "./mcp-tool-catalog.js";
import { buildToolRoster, firstSentence, isCoreTool, searchTools, toolSearchDescription, TOOL_SEARCH_NAME } from "./agent/tool-loading.js";
import { saveCheckpoint, clearCheckpoint } from "./checkpoint.js";
import type { Checkpoint } from "./checkpoint.js";

/* Provider wire-format and transcript-hygiene helpers were lifted out of this file; it
   re-exports them so the ~60 call sites and specs that import them from "agent-session.js"
   keep working, and so the split stays an internal file-layout change rather than an API
   break. Import them directly from their own modules in new code. */
import { saveReceived, type ReceivedFile } from "./agent/received-files.js";
import { chatFingerprint, chatTranscript, runExternalTurn, type HostToolRun } from "./agent/external-turn.js";
import type { ExternalAgent, ExternalTurn } from "./external-agent/external-agent.js";
import { offeredTools } from "./external-agent/offered-tools.js";
import { sanitizePendingGateForPersistence, stripMediaForPersistence, PAGE_NOT_KEPT, withoutPattern, wrapAttachedContext, wrapHeldContext, wrapStableAttachedContext } from "./agent/transcript-hygiene.js";


export { stripMediaForPersistence };
import type { ProviderTurnSession } from "./agent-loop-contract.js";
import type {
  ApprovalChoices,
  SteerMessage,
  SessionRewindSnapshot,
  ApprovalReviewVerdict,
  ApprovalBatchCandidate,
  AgentEvent,
  McpServerResolution,
  AgentSessionOptions,
  CompressionProvider,
  TurnOrigin,
  SendOptions,
} from "./agent/contracts.js";

export type * from "./agent/contracts.js";

const DEFAULT_MAX_TOKENS = 32768;
const DEFAULT_MAX_ITER   = 40;
/**
 * Conservative context-window assumed when a model's real window is unknown (not in the
 * static table, absent from the live model catalog, and the catalog fetch failed). Its
 * only job is to keep the compaction and emergency-shedding safety nets engaged — without
 * it, an unrecognized model (exactly the "bring any model" case) ran with *no* context
 * management at all until it hit a hard provider context-overflow 400, which then recurred
 * every send. 128k is low enough to trigger compaction before most modern models overflow,
 * and compaction shrinking history is harmless even if the true window is larger.
 */
const ASSUMED_CONTEXT_LENGTH = 128_000;
/**
 * Above this percentage of the (real or assumed) context window, a compaction pass blocks
 * the turn — headroom must be freed before the next send or the request risks a hard
 * over-length 400. At or below it there is slack to spare, so the pass runs in the
 * background and its summariser round-trip overlaps ongoing work instead of stalling the
 * loop. This is the crux of keeping compaction off the hot path: it's normally triggered at
 * the soft threshold (~60%), lands in the background, and is done well before this ceiling.
 */
const COMPACTION_CRITICAL_PCT = 82;
/** How full the context is left when old output is dropped on a plan (see _shedTargetChars). */
const SHED_TO_FRACTION = 0.45;
/**
 * Consecutive compaction failures (see _consecutiveCompressionFailures) before the circuit
 * breaker opens. Each attempt already survives its own intra-call retry (_compressWithRetry),
 * so tripping this requires several fully-failed provider round-trips with zero successes
 * interleaved — a strong signal of persistent misconfiguration (bad model id, wrong key, ...)
 * rather than a blip, since a single success anywhere resets the counter to 0.
 */
const COMPACTION_CIRCUIT_BREAKER_THRESHOLD = 3;
/**
 * Hard ceiling on how long a *blocking* (critical-path) compaction may stall the turn,
 * regardless of the summariser's internal retries, before the loop falls back to emergency
 * tool-output shedding. The pass keeps running in the background past this — its result
 * still lands for a later turn — the deadline only bounds how long the turn waits on it.
 */
const BLOCKING_COMPACTION_DEADLINE_MS = 75_000;
/**
 * Outcome of a single compaction attempt, distinguishing a genuine failure from a legitimate
 * no-op. `_compressHistory` no-ops (returns "skipped", not "failed") when there isn't enough
 * history yet, or when the compressible prefix can't be cut without splitting a tool_use from
 * its tool_result — neither is an error, and treating them as one previously caused a stale
 * `_lastCompressionError` (left over from an earlier, unrelated real failure) to be
 * misreported as "compression just failed" on a run that never attempted anything this pass.
 */
type CompactionOutcome = "compressed" | "skipped" | "failed";
/**
 * Names of the always-on, non-toggleable UI tools (currently just question_card) — mirrors
 * the carve-out in `_getTools()`, which appends UI_TOOLS after the disabled-tool filter so
 * they can never be hidden. The dispatch-time disabled-tool gate (`_toolValidationError`)
 * checks against this too, so a stale or malformed disabledTools entry can never block one
 * of these: advertised-always must mean dispatchable-always, or the two would disagree.
 */
const UI_TOOL_NAMES = new Set(UI_TOOLS.map((t) => t.name));

/** Tools whose result carries a picture, and what to ask of it when the model cannot see. */
const RESULT_IMAGES: Readonly<Record<string, { field: string; describe: string; optional?: boolean }>> = {
  reference_zoom_image: {
    field: "mediaDataUrl",
    describe: "Describe this cropped/zoomed image region in detail — visible text, UI elements, colors, and anything relevant to why it was zoomed in on.",
  },
  sequence_inspect: {
    field: "mediaDataUrl",
    optional: true,
    describe: "Inspect this retained run artifact as evidence. Describe the visible state precisely, and distinguish observations from conclusions.",
  },
  // An image file comes back as a data URL rather than text, so the model gets the real picture.
  file_read: {
    field: "mediaDataUrl",
    optional: true,
    describe: "Describe this image file in detail — visible text, layout, UI elements, colors, and anything relevant to why it was opened.",
  },
  browser_screenshot: {
    field: "dataUrl",
    describe: "Describe this browser screenshot in detail — visible text, layout, UI elements, colors, and anything relevant to verifying the page rendered correctly.",
  },
  // Only when the user framed a shot or moved a slider themselves.
  question_card: {
    field: "dataUrl",
    optional: true,
    describe: "This is a scene as the user framed it by hand. Describe the framing exactly: where the subject sits, how much of it is seen, the height and angle of the camera, and what is in front of and behind it.",
  },
  diagram_check: {
    field: "dataUrl",
    optional: true,
    describe: "Review this chart or diagram as the user will see it in the chat. Say what it shows, then name anything wrong: text that is cut off, tiny, faint or overlapping, lines that cross labels, colours that cannot be told apart, a shape that does not fit the data.",
  },
  video_clip: {
    field: "dataUrl",
    optional: true,
    describe: "These are the first and last picture of each clip that was cut, labelled. Say what each shows, and whether a clip starts or ends in the middle of something: a fade, a blur, the previous or the next scene.",
  },
  // The whole point of this tool is that the agent *looks* at its own preview before the user does,
  // so the screenshot has to arrive as a real vision block.
  ui_preview_render: {
    field: "dataUrl",
    // A preview that is only a sound may have no picture to give.
    optional: true,
    describe: "Review this rendered UI preview as the user will see it. When it is several labelled pictures they are moments of one scene, in order, and any waveform and spectrogram below them are its sound. Judge layout, spacing, hierarchy, typography, "
      + "state treatment and whether it reads as a finished piece of the product — and name specifically what to fix.",
  },
};

/** The one line a finished call shows in the transcript. */
function describeOutcome(result: unknown, ok: boolean): string {
  return ok ? summarizeResult(result) : String((result as Record<string, unknown> | undefined)?.["error"] ?? "Failed");
}

function missingCommandNotice(result: unknown): AgentEvent {
  const hint = (result as { missingCommand?: { command?: string; alternative?: { command?: string; certain?: boolean } } }).missingCommand;
  return hint?.alternative?.certain
    ? { type: "execution_diagnostic", level: "info", message: `\`${hint.command}\` is not on PATH here, but \`${hint.alternative.command}\` is installed; the agent will use that instead.` }
    : { type: "execution_diagnostic", level: "warn", message: `\`${hint?.command}\` is not installed on this machine. The agent will avoid it for the rest of this turn — install it to unblock commands that need it.` };
}

/** Bounds on the recorded user prompts: enough history for a reviewer to judge intent, never a
 *  second copy of a long conversation. */
const MAX_RECORDED_PROMPTS = 50;
const MAX_RECORDED_PROMPT_CHARS = 8_000;
/** The largest sound a tool may put in front of the model. Every later request carries it again. */
const MAX_CLIP_BYTES = 10 * 1024 * 1024;

/**
 * Tool results that must never be shed from context, because nothing can regenerate them.
 *
 * Every other tool result is reproducible: re-read the file, re-run the command, re-query the
 * map. A question_card result is not — it holds a decision the *user* made, and the only way
 * to recover it is to interrupt them and ask again. Left unprotected, a long session silently
 * drops the answers it was given and the agent proceeds as if it had never asked, which is
 * indistinguishable (from the user's seat) from the answer never having been delivered.
 *
 * Used both by the server-side context-editing config below and by the local emergency
 * truncation path, so the guarantee holds whichever mechanism fires.
 */
export const UNSHEDDABLE_TOOL_NAMES: readonly string[] = ["question_card"];


/** How often a long wait for a background call says that it is still waiting. */
const WAITING_REPEAT_MS = 60_000;
const MAX_INTERNAL_AUTO_CONTINUE_TURNS = 3;
/**
 * Forced end-of-turn continuations allowed to prompt for a Codebase Map note
 * on a file the session edited, before the requirement fails open. Separate
 * from MAX_INTERNAL_AUTO_CONTINUE_TURNS (which recovers from truncated/
 * malformed tool calls — a different failure mode) so the two counters can't
 * compound into a longer stall than either was designed for. Deliberately
 * small and fail-open: this is a nudge toward the harness's preferred
 * behavior, not a hard gate that could strand a long-running session.
 */
const MAX_NOTE_ENFORCEMENT_CONTINUATIONS = 2;
/** Verification is a completion gate, but remains bounded so a broken project cannot trap a run. */
const MAX_VERIFICATION_ENFORCEMENT_CONTINUATIONS = 2;
/**
 * A prompt is only useful when the agent is demonstrably stuck, not merely investigating.
 * Three *identical* tool rounds (same calls, arguments, and returned results) have supplied
 * no new evidence and are a reliable loop signal; six arbitrary read-only calls are not.
 */
const DUPLICATE_TOOL_ROUND_THRESHOLD = 3;
/** How long a finished tool call waits for its similar-calls hint before going on without it. */
const SIMILAR_CALLS_GRACE_MS = 150;
/** Capped so a model that ignores a recovery prompt still reaches its normal turn limit. */
const MAX_DUPLICATE_TOOL_ROUND_NUDGES = 3;
/** Safe fallback when neither the live model catalog nor family metadata exposes an output cap. */
const MAX_ESCALATED_OUTPUT_TOKENS = 65_536;
/**
 * Maximum characters for the accumulated compressed-history summary before
 * a re-condensation pass collapses it back to a single block. Keeps the
 * uncached system-prompt summary block bounded so it doesn't become the new
 * unbounded-context vector across a long-horizon (e.g. 1000-iteration) run.
 * ~30k chars ≈ 7-8k tokens at typical English density.
 */
const MAX_SUMMARY_CHARS = 30_000;
/**
 * Persist the full uncompressed `_fullHistory` only every N checkpoint writes.
 * On the iterations between, only the active (compressed) message window is
 * serialised — bounded by `keepRecent`, so O(1) rather than O(n) per iteration.
 * Full history is always written on the first checkpoint and on terminal states
 * (error / cancelled) so resume fidelity is never compromised.
 */
const FULL_HISTORY_CHECKPOINT_CADENCE = 10;
/**
 * The Anthropic beta extras for this session. Context editing must never clear the tools whose
 * results cannot be re-derived (see UNSHEDDABLE_TOOL_NAMES), so the session supplies those names.
 */
export function resolveAnthropicBetaExtras(
  model: string,
  opts: Omit<AnthropicBetaOptions, "contextEditingExcludeTools">,
  isMantle: boolean,
): AnthropicBetaExtras {
  return resolveAnthropicBetaExtrasFor(model, { ...pickBetaOptions(opts), contextEditingExcludeTools: UNSHEDDABLE_TOOL_NAMES }, isMantle);
}

function pickBetaOptions(opts: Omit<AnthropicBetaOptions, "contextEditingExcludeTools">): Omit<AnthropicBetaOptions, "contextEditingExcludeTools"> {
  return {
    fastMode: opts.fastMode,
    taskBudgetTokens: opts.taskBudgetTokens,
    contextEditingEnabled: opts.contextEditingEnabled,
    compactionTriggerTokens: opts.compactionTriggerTokens,
    refusalFallbackEnabled: opts.refusalFallbackEnabled,
  };
}

/** How many times in one run a Stop hook may send the agent back to work. A hook that never
 *  says "done" would otherwise keep a run going until the iteration limit. */
const MAX_STOP_HOOK_RESUMES = 2;

/** Text a PostToolUse hook wants the model to see, carried on the tool result itself. Only a
 *  plain object result can carry it; the model reads it next to the result it belongs to. */
function withHookFeedback(result: unknown, context: readonly string[] | undefined): unknown {
  if (!context?.length || !result || typeof result !== "object" || Array.isArray(result)) return result;
  return { ...(result as object), hook_feedback: context.join("\n\n") };
}

/* The usual reason for a reply with no visible text is that the model considers the work done.
   The prompt therefore gives that case an explicit exit — write the final answer — instead of
   only saying "do not stop yet", which pushed a finished model into work nobody asked for. */
const INTERNAL_AUTO_CONTINUE_PROMPT = [
  "[Internal continuation]",
  "Your last response had no visible text.",
  "If the task is complete, write your final answer now.",
  "Otherwise, take the next step based on the latest tool result.",
].join("\n");

/** Shown with every completion reminder. The lists are the harness's own bookkeeping, and the agent
 *  is the one who notices when it has fallen behind what is on disk. */
const DELETED_PATH_HINT = "A path marked (deleted) no longer exists: check what depended on it (its importers, or the tests that covered it), not the path itself.";
const WORKSPACE_REFRESH_HINT = "If an entry looks out of date (a scratch file you already removed, a change made outside your tools), call workspace_refresh to re-sync these lists and the diagnostics with the disk before checking anything.";

/**
 * The end-of-turn completion reminder: outstanding Codebase Map notes, outstanding verification,
 * or both, in one message.
 *
 * It fires after the model has already written its closing summary, and the transcript renders
 * only the text after a turn's last tool call as the reply (earlier stretches become progress
 * steps). Without the final instruction below, the reminder's tool calls demoted that summary and
 * a one-line "Added the note." became the answer — and a delegated lane, whose answer is its last
 * assistant text, handed that line to its parent instead of its synthesis.
 */
function completionReminderPrompt(
  notePaths: string[] | undefined,
  verification: { paths: string[]; failedDetail?: string; openDetail?: string } | undefined,
  debtHint: string,
  unasked: ReadonlyArray<{ title: string; questions: string[] }> = [],
): string {
  const lines = ["[Internal continuation]", "Before you finish:"];
  if (notePaths?.length) {
    lines.push(
      `- You edited the following file(s) without leaving a Codebase Map note: ${notePaths.join(", ")}. `
      + "Recording a note is required after an edit. Call map_note_add for each file (or map_note_update, if map_note_list shows a related note already worth refining instead) — a short sentence on what changed and why is enough.",
    );
  }
  if (verification?.paths.length) {
    lines.push(
      `- The edit set is not verified yet: ${verification.paths.join("; ")}. `
      + (verification.failedDetail ? `The last verification failed: ${verification.failedDetail} `
        : verification.openDetail ? `The last check settled nothing: ${verification.openDetail} Use another one. ` : "Run the smallest relevant verification now. ")
      + "Prefer a targeted test or the project's own checker, run with `cwd` inside the project it covers. If no applicable test exists, one code_diagnostics call with `paths` checks several files; for interactive UI, retained browser evidence also qualifies. Fix failures when they are caused by these edits.",
    );
  }
  for (const { title, questions } of unasked) {
    lines.push(
      `- The work of "${title}" is done and only the user can judge the rest, but nobody has asked them. If this reply does not show the result yet, put it in front of them (the build, page or recording, open); do not show it a second time. Then ask with one question_card, word for word: ${questions.map((question) => `"${question}"`).join(" ")}`,
    );
  }
  if (notePaths?.length || verification?.paths.length) lines.push(debtHint);
  lines.push("Then write your complete final answer again, even if you already gave one: only the text you write after these tool calls is treated as your reply.");
  if (verification?.paths.length) {
    lines.push("If verification is impossible because the project lacks a runnable check, say so in that answer after attempting the best available check.");
  }
  return lines.join("\n");
}

/** At most this many paths are named in the per-turn completion checklist; the rest are counted. */
const MAX_CHECKLIST_PATHS = 8;

function checklistPaths(paths: string[]): string {
  const shown = paths.slice(0, MAX_CHECKLIST_PATHS).join(", ");
  return paths.length > MAX_CHECKLIST_PATHS ? `${shown} (+${paths.length - MAX_CHECKLIST_PATHS} more)` : shown;
}

function verificationPaths(toolName: string, input: Record<string, unknown>, result: Record<string, unknown>): string[] {
  const target = input.target && typeof input.target === "object" ? input.target as Record<string, unknown> : {};
  const values: unknown[] = [
    result.relativePath, result.path, result.source, result.destination,
    input.path, input.source, input.destination, target.path,
  ];
  if (toolName === "file_move") values.push(result.source, result.destination, input.source, input.destination);
  const resultRows = Array.isArray(result.results) ? result.results : [];
  const inputRows = Array.isArray(input.edits) ? input.edits : [];
  for (const value of [...resultRows, ...inputRows]) {
    if (value && typeof value === "object") {
      const row = value as Record<string, unknown>;
      values.push(row.relativePath, row.path, row.destination);
    }
  }
  if (Array.isArray(result.changedFiles)) values.push(...result.changedFiles);
  return values.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

function verificationMethod(toolName: string, input: Record<string, unknown>): string | undefined {
  if (toolName === "test_run") return "tests";
  if (toolName === "code_diagnostics") return "diagnostics";
  if (toolName === "sequence_execute") return "execution evidence";
  if (toolName === "ui_preview_render") return "rendered preview";
  if (toolName === "shell_run") {
    const command = String(input.command ?? input.cmd ?? "");
    const args = Array.isArray(input.args) ? input.args.map((arg) => String(arg)) : [];
    if (isVerificationCommand(command, args)) return "verification command";
    const run = kindRunBy(command, args);
    if (run?.kind.checks(run.args)) return "verification command";
  }
  return undefined;
}

/** Where the agent keeps throwaway scripts. Gitignored, never on the map, and never owed a note
 *  or a check — so writing a snippet to a file instead of passing it inline costs nothing. */
export const SCRATCH_DIR = ".blacksite/scratch";

/** Keep the scratch folder out of git, so a throwaway script never shows up as a change to commit. */
function ensureScratchIgnored(workspaceRoot: string): void {
  const marker = path.join(workspaceRoot, SCRATCH_DIR, ".gitignore");
  try {
    if (fs.existsSync(marker)) return;
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, "# Throwaway scripts the Blacksite agent writes and runs. Not part of the project.\n*\n");
  } catch { /* best effort: a read-only checkout just shows the files */ }
}

function isScratchPath(file: string): boolean {
  const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "");
  return normalized === SCRATCH_DIR || normalized.startsWith(`${SCRATCH_DIR}/`) || normalized.includes(`/${SCRATCH_DIR}/`);
}

/** The library is Blacksite's own folder: always writable, and never owed a project check. A module
 *  in it is checked by the previews that import it. */
function isOwnPath(file: string): boolean {
  const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "");
  return isScratchPath(file) || normalized.startsWith(`${LIBRARY_DIR}/`) || normalized.includes(`/${LIBRARY_DIR}/`);
}

/** Files with nothing to run a check against: prose, pictures, sound and models. A change to one is reviewed by
 *  reading it, so the verification gate never asks for a test or diagnostics pass. */
const UNCHECKABLE_EXTENSIONS = new Set([
  ".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp",
  ".mp4", ".webm", ".mov", ".wav", ".mp3", ".ogg", ".flac", ".m4a", ".glb", ".gltf", ".fbx", ".obj", ".stl", ".ply",
]);

function owesVerification(file: string): boolean {
  if (isOwnPath(file)) return false;
  return !UNCHECKABLE_EXTENSIONS.has(path.extname(file).toLowerCase());
}

function verificationPassed(toolName: string, result: Record<string, unknown>, ok: boolean): boolean {
  if (!ok) return false;
  if (toolName === "code_diagnostics") {
    const counts = result.counts && typeof result.counts === "object" ? result.counts as Record<string, unknown> : {};
    const errors = Number(result.errors ?? counts.error ?? 0);
    return result.status === "ready" && Number.isFinite(errors) && errors === 0;
  }
  if (toolName === "test_run") return result.ok === true && Number(result.passed ?? 0) > 0 && Number(result.failed ?? 0) === 0;
  if (toolName === "sequence_execute") return result.requiresConfirmation !== true && result.status === "succeeded";
  if (toolName === "shell_run") return result.exitCode === 0 && result.timedOut !== true && result.cancelled !== true && !result.problems;
  return true;
}

/** A check that could not look at the code, and so says nothing about it either way. */
function checkedNothing(toolName: string, result: Record<string, unknown>): string | undefined {
  if (toolName === "test_run") {
    if (result.framework === "unknown") return "No tests were found, so nothing was checked.";
    if (result.ok === true && Number(result.passed ?? 0) === 0 && Number(result.failed ?? 0) === 0) return "No tests ran, so nothing was checked.";
  }
  if (toolName === "shell_run" && typeof result.doubt === "string") return result.doubt;
  return undefined;
}

function verificationDetail(toolName: string, result: Record<string, unknown>, passed: boolean): string {
  if (toolName === "test_run") {
    const passedCount = Number(result.passed ?? 0);
    const failedCount = Number(result.failed ?? 0);
    if (result.framework === "godot" && (passed || failedCount)) return `${passedCount} of ${passedCount + failedCount} project files loaded without an error.`;
    if (passed) return `${passedCount} test${passedCount === 1 ? "" : "s"} passed.`;
    return failedCount ? `${failedCount} test${failedCount === 1 ? "" : "s"} failed.` : "The test run did not complete successfully.";
  }
  if (toolName === "code_diagnostics") {
    const counts = result.counts && typeof result.counts === "object" ? result.counts as Record<string, unknown> : {};
    const errors = Number(result.errors ?? counts.error ?? 0);
    const status = typeof result.status === "string" ? result.status : "unknown";
    if (Number.isFinite(errors) && errors > 0) return `${errors} diagnostic error${errors === 1 ? "" : "s"} remain${errors === 1 ? "s" : ""}.`;
    if (status === "no_checker") return "No language server or linter covers these files, so diagnostics cannot check them.";
    if (status === "timed_out") return "The language server had not caught up with the latest content; run the project's own checker (tests, type checker, linter) or try diagnostics again shortly.";
    if (status !== "ready") return `Diagnostics returned '${status}', not a complete post-edit check.`;
    return passed ? "No errors reported by code diagnostics." : `${errors || "One or more"} diagnostic errors remain.`;
  }
  if (toolName === "shell_run" && !passed && Array.isArray(result.problems)) return `The command printed ${result.problems.length} error${result.problems.length === 1 ? "" : "s"}, whatever its exit code says: ${String(result.problems[0]).slice(0, 200)}`;
  return passed ? `${toolName} completed successfully.` : `${toolName} did not complete successfully.`;
}

/**
 * A focused progress check for a verified duplicate-work loop. This is deliberately a
 * plain reminder, not a forced continuation: the model still controls whether to act,
 * explain a blocker, or finish after it has considered the evidence already gathered.
 */
function duplicateToolRoundPrompt(rounds: number, tools: string): string {
  return [
    "[Internal progress check]",
    `The last ${rounds} tool rounds repeated the same work (${tools}) and returned the same results.`,
    "That has not produced new evidence. Use the results already available to take a decisive next step, or explain the concrete blocker to the user. Only call another tool when it will gather different information or perform the next action.",
  ].join("\n");
}

/** Frames a steer so the model reads it as the user speaking mid-run, not as a new request that
 *  replaces the task. */
export const STEER_PREFIX = "[Message from the user during the run]";

export function steerPrompt(text: string): string {
  return `${STEER_PREFIX}\n${text}\n\nTake this into account from your next step. It adds to the current task unless it says otherwise.`;
}

export type { QCardOption, QCardQuestion };

/** Adds model-facing guidance only when deterministic run inspection requires review. */
export function withSequenceEvidenceGuidance(value: Record<string, unknown>): Record<string, unknown> {
  const attention = value["attention"] as Record<string, unknown> | undefined;
  if (attention?.["reviewRequired"] !== true) return value;
  const reasons = Array.isArray(attention["reasons"])
    ? attention["reasons"] as Array<Record<string, unknown>>
    : [];
  const first = reasons[0];
  const cursor = first?.["sequenceNumber"] !== undefined
    ? ` Suggested cursor: sequence ${String(first["sequenceNumber"])}.`
    : "";
  return {
    ...value,
    _evidence_guidance: `Retained evidence requires review${first?.["label"] ? `: ${String(first["label"])}` : "."}${cursor} Inspect the stable evidence cursor before concluding; compare the declared baseline for regression work.`,
  };
}

/** The pseudo tool name an "Always allow" for reading a server's resources is stored under. */
export const MCP_RESOURCES_APPROVAL = "@resources";

/**
 * Arguments that do not fit an MCP tool's discovered schema, as a tool error naming what is
 * wrong and the shape that works. Undefined when they fit, or when the schema is not known.
 *
 * Checked before the approval prompt: a call with a guessed argument name used to be approved
 * by the user, sent, and rejected by the server, and the next session guessed the same way.
 */
function mcpArgumentError(resolution: McpServerResolution | undefined, payload: Record<string, unknown>): string | undefined {
  if (!resolution?.ok || !resolution.toolSchema) return undefined;
  const toolName = String(payload["toolName"] ?? "");
  const schema = resolution.toolSchema(toolName);
  if (!schema || typeof schema !== "object") return undefined;
  const args = payload["args"] && typeof payload["args"] === "object" ? payload["args"] : {};
  const { issues, shape } = checkAgainstSchema(args, schema);
  if (issues.length === 0) return undefined;
  return `Invalid arguments for MCP tool '${toolName}': ${issues.map((issue) => issue.message).join(" ")} `
    + `Expected args: ${shape}. Correct the arguments and call mcp_call_tool again.`;
}

/** Nobody is held up by a background call, so it is given hours where it would have had minutes. */
function withLongerLimits(runtimeType: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (runtimeType === "system.shell") return { ...payload, longRunning: true };
  if (runtimeType === "test.run" && payload["timeoutMs"] === undefined) return { ...payload, timeoutMs: 60 * 60_000 };
  return payload;
}

/** Origins that continue the request they follow instead of starting a new one. */
export function continuesRequest(origin: TurnOrigin | undefined): boolean {
  return origin === "conductor" || origin === "resume" || origin === "stop_hook";
}

// ── AgentSession ───────────────────────────────────────────────────────────────

export class AgentSession {
  sessionId: string;
  private messages: AgentMessage[] = [];
  private _iteration = 0;
  /** Session-scoped prefix tracker for the observed cache layer. One per session, including each
   *  delegated lane, since a lane runs its own prefix against its own model. */
  private readonly _pauCacheObserver = new PauCacheObserver();
  private readonly provider: ProviderName;
  /**
   * The abort signal is mutable because the owning BackgroundRunner creates its
   * AbortController only when a run actually starts — after this session has been
   * constructed. Reading opts.signal directly would capture `undefined` and break
   * cancellation, so the runner calls attachSignal() right before iterating.
   */
  private _signal?: AbortSignal;
  /** The built-in client for this session's provider; holds what the routes learn about the
   *  endpoint, and is what PAU measures the wire against. */
  private readonly _modelClient: ModelClient;
  /** What actually streams the turns: `opts.modelTransport` when given, else the built-in client. */
  private readonly _modelTransport: ModelTransport;
  /** Retries a turn and owns the outage wait "Retry now" ends. */
  private readonly _turnRunner = new ProviderTurnRunner();
  /**
   * "Allow All" answers given during the current request, keyed by what they approved (category
   * and tier). Cleared when a user message starts a new request (and when the owning plan run
   * ends), so one answer never outlives the run it was given in, and approving all edits never
   * approves a command. Turns the harness starts to continue the same request keep them.
   * See approval-scope.ts.
   */
  private readonly _approvalGrants: TurnApprovalGrants;
  /** Tools tool_search has loaded this session (on-demand loading). Sticky: a loaded tool is never
   *  unloaded, because re-listing it later would cost another cache miss on client-side routes. */
  private _loadedTools = new Set<string>();
  /** The user's own words, one entry per user message, oldest first. See send(). */
  private _userPrompts: string[] = [];
  /**
   * Kinds of untrusted outside content this conversation has read (web, browser, mcp, service).
   * It stays for the life of the session: compaction summarizes such content, it does not remove
   * its influence. The approval reviewers read it, and an unattended run stops letting a model
   * approve network operations once it is set.
   */
  private _untrustedSources = new Set<string>();
  /** Searches run as requests of their own since the last usage report, which bills them. */
  private _separateSearches = 0;
  /** A plan run asked for the turn to end at its next tool-round boundary. See requestPause. */
  private _pauseRequested = false;
  /** The harness's note about where the previous request stopped, waiting for the next turn. */
  private _pendingRunNotice?: string;
  /** The note being shown to the model during the current turn only. */
  private _activeRunNotice?: string;
  /** Messages the user sent mid-run, waiting for the run's next step. See enqueueSteer. */
  private _steers: SteerMessage[] = [];
  /** Calls going on while the agent does something else. Empty between turns: see _settleJobs. */
  private readonly _jobs = new BackgroundJobs();
  /** What the last turn left to say about its background calls, for the start of the next one. */
  private _jobNotes: string[] = [];
  /** Processes started with process_start that have not ended, as far as the agent knows. */
  private readonly _processes = new Map<string, RunningProcess>();
  /** When each file was last edited, as a running count, so that a check can be held to the files as
   *  they were when it started. */
  private readonly _editedAt = new Map<string, number>();
  private _editSeq = 0;
  /** The background call whose edits are being recorded, while they are. */
  private _editingJob: BackgroundJob | undefined;
  /** Where the edit count stood when a lane's call started, by the call's input. */
  private readonly _laneCallSeq = new WeakMap<object, number>();
  /** The running turn of an agent with its own loop, and the conversation it left behind. */
  private _externalTurn?: ExternalTurn;
  private _externalSession?: { id: string; upTo: string };
  /** tool_search results, by tool_use id, whose content a native Anthropic request replaces with
   *  `tool_reference` blocks. Stored apart from the message so history stays provider-neutral. */
  private _toolReferenceResults = new Map<string, string[]>();
  /** Accumulated JSON summary from model-based compression of older history. */
  private _compressedSummary = "";
  /** Number of compressions applied this session. */
  private _compressionCount = 0;
  /** Total input token count from the most recent API response (including cache tokens). */
  /** How full the context is, between provider reports as well as at them. See pressure.ts. */
  private readonly _pressure = new ContextPressure();
  private get _lastInputTokens(): number { return this._pressure.reported; }
  /** Whether "not enough history to compress" has been said since the context last crossed the trigger. */
  private _saidNothingToCompress = false;
  /** Whether a compression pass is currently running. */
  private _isCompacting = false;
  /**
   * In-flight background compaction, if any. Guards against starting overlapping passes and
   * lets a later critical trigger await the pass already running rather than duplicating it.
   */
  private _compactionInFlight?: Promise<CompactionOutcome>;
  /**
   * Diagnostics produced by a background compaction that finished between yields. A
   * background task can't yield into the event stream itself, so it queues its completion
   * message here and the loop surfaces it at the next iteration boundary.
   */
  private _pendingCompactionNotices: Array<{ level: "info" | "warn" | "error"; message: string }> = [];
  /**
   * Consecutive compaction failures (reset to 0 on any success). A persistently broken
   * compression config — bad model id, wrong key, unsupported param — otherwise gets retried
   * on nearly every subsequent qualifying tool round for the rest of the session, hammering a
   * doomed call every 20-60s. See _compactionCircuitOpen.
   */
  private _consecutiveCompressionFailures = 0;
  /**
   * Set once _consecutiveCompressionFailures reaches COMPACTION_CIRCUIT_BREAKER_THRESHOLD.
   * While open, automatic (background/critical) compaction triggers skip straight to shedding
   * old tool output instead of attempting another provider call. Transient failures retry
   * after a cooldown; persistent configuration failures remain disabled until a successful
   * manual compaction. An explicit manual attempt always bypasses the breaker.
   */
  private _compactionCircuitOpenUntil = 0;
  private get _compactionCircuitOpen(): boolean {
    return Date.now() < this._compactionCircuitOpenUntil;
  }
  /** Automatic compaction would not help right now: it keeps failing, or the last pass showed that
   *  older history is not what fills the context. */
  private get _compactionSuspended(): boolean {
    return this._compactionCircuitOpen || this._pressure.futile(this._compactionThresholdTokens());
  }
  private get _compactionSuspensionReason(): string {
    if (!this._compactionCircuitOpen) return "compacting older history again would free almost nothing";
    return Number.isFinite(this._compactionCircuitOpenUntil)
      ? "automatic compaction is cooling down after repeated failures"
      : "automatic compaction is disabled after repeated failures";
  }
  /** Timestamp of the most recent successful compression pass. */
  private _lastCompressedAt: number | undefined;
  /** Number of messages compacted during the most recent successful pass. */
  private _lastCompressedMessageCount: number | undefined;
  /** Last compression failure message, if any. */
  private _lastCompressionError = "";
  /** Whether the most recent compression was automatic or manual. */
  private _lastCompressionTrigger: CompressionTrigger | undefined;
  /** Last normalized terminal reason observed for this session. */
  private _lastStopReason: AgentStopReason | undefined;
  /** Number of internal auto-continue prompts issued in the current session. */
  private _autoContinueCount = 0;
  /** Workspace-relative paths edited this session with no qualifying
      Codebase Map note recorded since (see _trackToolResultForNotes and the
      end-of-turn check in _run()). */
  private _dirtyMapFiles = new Set<string>();
  /** Entries of _dirtyMapFiles that were on disk when the debt was taken on. One that is gone
      later was deleted after the edit, so the note it owes can never be written. */
  private readonly _noteDebtSeenOnDisk = new Set<string>();
  /** Which files this session has read and which it has changed since, so an
      edit built on an out-of-date copy of a file gets told so rather than
      failing on an anchor mismatch with no explanation — or, for a whole-file
      write, silently discarding the session's own earlier change. See
      file-freshness.ts for why only some tools are worth warning about. */
  private readonly _freshness: FileFreshnessLedger;
  /** Warnings from claims (the main session writing where a lane works), attached to that call's result. */
  private readonly _claimWarnings = new Map<string, string>();
  /** Shell calls whose working tree was captured before they ran, so the diff runs after. */
  private readonly _shellCaptured = new Set<string>();
  /** Forced end-of-turn continuations issued so far for the current
      unresolved batch of dirty files — resets to 0 once _dirtyMapFiles empties,
      so a later, unrelated editing episode gets its own fresh budget rather
      than a single lifetime cap for the whole session. */
  private _noteEnforcementCount = 0;
  /** Phases whose questions for the user have been pointed out at the end of a turn. */
  private readonly _remindedToAsk = new Set<string>();
  /** Files changed since the last explicit test/diagnostic/evidence check. */
  private _verification: VerificationGateState = { status: "idle", files: [] };
  /** Edited files that no language server or linter reports on, as of their last edit. */
  private readonly _unwatchedFiles = new Set<string>();
  /** What the last check said when it neither passed nor failed anything. */
  private _inconclusiveCheck: string | undefined;
  /** What a contracted lane changed and checked, for its receipt. Only kept with a workContract. */
  private readonly _contractChanges = new Map<string, ObservedChange["change"]>();
  private readonly _contractChecks: CheckEvidence[] = [];
  private _verificationEnforcementCount = 0;
  /** The verification state an editing episode started from, so that when every file in it turns
   *  out to be a scratch file the session created and deleted, the gate goes back to where it was
   *  rather than to idle. Not persisted: after a restore the fallback is idle. */
  private _verificationBeforeEdits: VerificationGateState | undefined;
  /** Workspace-relative paths this session created with file_write. A created file that is gone
   *  again nets out to no change, so it owes no verification and no map note. */
  private _createdFiles = new Set<string>();
  /** Whether this turn has already told the user that images are being kept from the model. Once
   *  per turn: a screenshot-heavy run would otherwise repeat it for every capture. */
  private _visionNoticeIssued = false;
  /** Images a tool round produced that the model did not see, and whether the vision fallback
   *  described them instead. Drained into one diagnostic after the round. */
  private _withheldToolImages: Array<{ toolName: string; described: boolean }> = [];
  /** Last complete tool round, ignoring ephemeral tool-call ids. Used only to detect an
      exact no-new-evidence loop; legitimate multi-step investigation never trips it. */
  private _lastToolRoundFingerprint = "";
  private _duplicateToolRoundCount = 0;
  /** Executables the runtime reported as not installed. Later calls to them are refused
      without spawning — see _missingCommandError. */
  private readonly _missingCommands = new Set<string>();
  /** For a missing executable with an installed stand-in (`python` → `python3`), what to use. */
  private readonly _missingCommandAlternatives = new Map<string, string>();
  private _duplicateToolRoundNudgeCount = 0;
  /** #20 false-progress detection, when enabled. Lives as long as the session. */
  private readonly _progress?: ProgressMonitor;
  /** Signals raised since the host last collected them (see {@link takeProgressSignals}). */
  private _uncollectedProgress: Array<{ kind: string; detail: string }> = [];
  /** Set after the missing-contextLength diagnostic has been emitted once. */
  private _contextLengthWarned = false;
  /** Current pending user gate, if the loop is waiting on approval or an answer. */
  private _pendingGate: PendingGateState | undefined;
  /** Timestamp when the first checkpoint was saved for this session; preserved across updates. */
  private _checkpointCreatedAt: number | undefined;
  /** How many times _saveCheckpoint has been called; used to throttle full-history writes. */
  private _checkpointCount = 0;
  /** Immutable transcript: every message ever appended, never trimmed by compression. */
  private _fullHistory: AgentMessage[] = [];
  /** Per-turn output-token budget override; escalates on truncation recovery, resets on success. */
  private _maxTokensOverride?: number;
  /** Provider corrections survive repeated model switches but never bleed across models. */
  private _learnedOutputCeilings: Record<string, number> = {};
  private _learnedContextLengths: Record<string, number> = {};
  /** Set once a browser call reports the runtime missing; stops re-advertising browser tools. */
  private _browserUnavailable = false;
  /** The last question was sent back because its previews did not work. */
  private _previewsRejected = false;
  /** Live "Current workspace state" block, refreshed before each provider turn and injected at the message tail. */
  private _workspaceContext: WorkspaceContextParts = { combined: "", stable: "", live: "" };
  /** Per-user-request behavior layer. Kept out of the static system prompt so mode changes do
      not invalidate provider prompt caches and remain current across tool continuations. */
  private _requestMode: RequestMode = "auto";
  private _activeRequestMode: ActiveRequestMode = "general";
  /** Calls of the current round that plan mode refused. */
  private _planRefusals = 0;
  private _requestModePrompt = "";
  /**
   * Skill bodies the agent has loaded this session, in load order.
   *
   * Injected at the message tail with the workspace block rather than returned as the
   * skill_read tool result, for two reasons. A tool result is a fixed point in the
   * transcript — it is exactly what compaction drops, so a long run would lose the
   * procedure it is following partway through. And returning it in both places would put
   * two full copies in context for no gain. Living at the tail means one copy, refreshed
   * every turn, that survives compaction and rides in exportState across a checkpoint resume.
   *
   * Insertion-ordered: a skill loaded later reads as a later refinement, and the order is
   * stable between turns so the block does not churn the provider's view of the tail.
   */
  private _loadedSkills = new Map<string, string>();
  /**
   * Retains the full text of tool results too large to send in one piece, keyed by the
   * tool_call id the model already has from its own tool_use block — so resuming a read
   * needs no new id scheme, just the offset from the truncation notice. See ToolOutputStore.
   */
  private _toolOutput!: ToolOutputStore;
  /** What each request carries, for reports and (later) aging. See src/context/ledger.ts. */
  private readonly _contextLedger = new ContextLedger({
    unsheddableTools: UNSHEDDABLE_TOOL_NAMES,
    isArchived: (id) => this._toolOutput.archive.has(id),
  });
  private readonly _contextReport = new ContextReportAccumulator();
  /** The request most recently handed to the transport: what the next usage_update describes. */
  private _lastModelRequest?: ModelRequest;
  /** What the model has been told of the attached context, where it keeps every copy. */
  private _attachedCopies = new AttachedCopies();
  /** The ledger's view of that request, taken when its usage arrived. Feeds the status line. */
  private _lastContextSnapshot?: LedgerSnapshot;
  /** Phase 4.3: the agent's note for the next compaction, kept verbatim ahead of the summary. */
  private _carryForwardNote = "";
  /** Provider-turn session driving the next model turn. */
  private readonly _providerTurnSession: ProviderTurnSession;
  /**
   * Live copy of the disabled-tool set, seeded from opts.disabledTools but mutable via
   * {@link updateDisabledTools} — unlike the rest of `opts` (frozen for the session's
   * lifetime), this one needs to react to a mid-conversation settings change. The
   * subagent-delegation toggle in particular exists specifically so a user can cut off
   * further token spend on an *already-running* conversation, not just the next one — so
   * "disable subagents" has to take effect on the live session, not just future sessions.
   */
  private _disabledTools: Set<string>;

  constructor(private readonly opts: AgentSessionOptions) {
    this._approvalGrants = opts.approvalGrants ?? new TurnApprovalGrants();
    this.sessionId = `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    this.provider = opts.provider ?? "anthropic";
    if (opts.progressSignals) this._progress = new ProgressMonitor(opts.progressSignals.thresholds);
    this._modelClient = createModelClient({
      provider: this.provider,
      apiKey: opts.apiKey,
      baseUrl: opts.baseUrl,
      bedrock: opts.bedrock,
      bedrockApi: opts.bedrockApi,
      bedrockExtendedStopReasons: opts.bedrockExtendedStopReasons,
      useResponsesApi: opts.useResponsesApi,
      reasoningMode: opts.reasoningMode,
      modelReasoningEfforts: opts.modelReasoningEfforts,
      cacheTtl: opts.cacheTtl,
      retryPolicy: opts.retryPolicy,
      serviceTier: opts.serviceTier,
      reasoningEffort: opts.reasoningEffort,
      sampling: opts.sampling,
      modelSupportedParameters: opts.modelSupportedParameters,
      httpReferer: opts.httpReferer,
      xTitle: opts.xTitle,
      openrouterProvider: opts.openrouterProvider,
      openrouterFallbackModels: opts.openrouterFallbackModels,
    });
    this._modelTransport = opts.modelTransport
      ?? (opts.subscriptionStream
        ? subscriptionTransport(opts.subscriptionStream, { reasoningEffort: opts.reasoningEffort, serviceTier: opts.serviceTier })
        : this._modelClient);
    this._signal = opts.signal;
    this._disabledTools = new Set(opts.disabledTools ?? []);
    /* Assigned here rather than as a field initializer: `opts` is a constructor
       parameter property, and under ES2022 class-field semantics initializers
       can run before it is assigned. */
    this._freshness = new FileFreshnessLedger(opts.workspaceRoot);
    this._toolOutput = this._openToolOutputStore();
    this._providerTurnSession = opts.providerTurnSessionFactory
      ? opts.providerTurnSessionFactory(this)
      : this._createBuiltinProviderTurnSession();
  }

  /** What stops the run under way. A lane's follow-up attaches a new one. */
  get signal(): AbortSignal | undefined { return this._signal; }

  /** Attach (or replace) the abort signal used to cancel in-flight requests and tool calls. */
  attachSignal(signal: AbortSignal): void {
    this._signal = signal;
  }

  /** The tool-output store over this session id's archive: on disk under `contextArchiveRoot`
   *  when the host gave one, so results survive memory eviction and a window reload. */
  private _openToolOutputStore(): ToolOutputStore {
    const root = this.opts.contextArchiveRoot;
    const inlineLimit = (): number => this._contextFlags().inlineResultChars;
    if (!root) return new ToolOutputStore(new ContextArchive(), inlineLimit);
    const dir = path.join(root, this.sessionId.replace(/[^A-Za-z0-9_-]/g, "_"));
    try { ContextArchive.pruneStale(root, path.basename(dir)); } catch { /* best effort */ }
    return new ToolOutputStore(new ContextArchive({ dir }), inlineLimit);
  }

  private _contextFlags(): ContextFlags {
    try {
      // Merged over the baselines: a host or test that passes only some settings must leave the
      // rest at today's behaviour, not undefined (which reads as "not off" and half-enables them).
      const given = this.opts.contextFlags?.();
      return given ? { ...BASELINE_CONTEXT_FLAGS, ...given } : BASELINE_CONTEXT_FLAGS;
    } catch {
      return BASELINE_CONTEXT_FLAGS;
    }
  }

  /**
   * Refresh best-effort: a transient git/index/filesystem failure must not block
   * the run, and retaining the last known-good block is safer than replacing it
   * with an empty snapshot. Called at model-turn granularity so edits, diagnostics,
   * plans, memory, and architectural knowledge from the previous tool round are
   * visible when the agent decides what to do next.
   */
  private async _refreshWorkspaceContext(): Promise<void> {
    if (!this.opts.workspaceContextProvider) return;
    try {
      const block = await this.opts.workspaceContextProvider();
      this._workspaceContext = typeof block === "string" ? { combined: block, stable: "", live: block } : block;
    } catch { /* keep the last-known workspace block */ }
  }

  /** Names of the skills currently in the working context, in load order. */
  get loadedSkills(): string[] { return [...this._loadedSkills.keys()]; }

  /** What the user typed this session, oldest first (see send). Empty for sessions persisted
   *  before prompts were recorded; callers fall back to reading the history. */
  get userPrompts(): string[] { return [...this._userPrompts]; }

  /** #20: what the progress monitor saw over the session, for receipts and reports. */
  progressFacts(): ProgressFacts | undefined { return this._progress?.facts(); }

  /** #20: signals raised since the last call, for the host to forward (a plan run's reassessments). */
  takeProgressSignals(): Array<{ kind: string; detail: string }> {
    const taken = this._uncollectedProgress;
    this._uncollectedProgress = [];
    return taken;
  }

  /** Kinds of untrusted outside content this conversation has read. See _untrustedSources. */
  get untrustedContentSources(): string[] { return [...this._untrustedSources]; }

  /** Results from these runtimes are written by someone other than the user or the agent. */
  private _noteUntrustedContent(runtimeType: string): void {
    const source = runtimeType.startsWith("research.") && runtimeType !== "research.request_access" ? "web"
      : runtimeType.startsWith("browser.") ? "browser"
        : runtimeType.startsWith("mcp.") ? "mcp"
          : runtimeType.startsWith("service.") ? "service"
            : runtimeType === "database.schema" || runtimeType === "database.query" ? "database"
              : undefined;
    if (source) this._untrustedSources.add(source);
  }

  /**
   * Everything needed to put the conversation back to this moment (see rewindTo). Taken at the
   * start of a turn. Cheap: message objects are shared — the full history already keeps every one
   * alive — and only the arrays and the small persisted state are copied.
   */
  captureRewindSnapshot(): SessionRewindSnapshot {
    return { messages: [...this.messages], fullHistory: [...this._fullHistory], state: this.exportState(false) };
  }

  /**
   * Return the conversation to a snapshot, discarding every turn after it. Run-scoped state goes
   * too: approval grants, a pending gate, and the file-freshness ledger, whose reads belong to
   * turns the model no longer remembers.
   */
  rewindTo(snapshot: SessionRewindSnapshot): void {
    this.restoreState({
      ...snapshot.state,
      sessionId: this.sessionId,
      messages: snapshot.messages,
      fullHistory: snapshot.fullHistory,
    });
    // It was there for the turns being discarded, and cannot be told to forget them.
    this._externalSession = undefined;
    this._approvalGrants.clear();
    this._pendingGate = undefined;
    this._freshness.clear();
    // Calls after the rewind point are gone from history; a superseded mark that pointed at one
    // would be wrong. Calls still in history lose their records, which only makes them look
    // unsuperseded and unrecoverable by re-read: the conservative direction.
    this._contextLedger.forgetToolCalls();
    this._lastToolRoundFingerprint = "";
    this._duplicateToolRoundCount = 0;
  }

  /**
   * End the current turn at the next tool-round boundary, as `paused`, instead of mid-tool. The
   * turn finishes whatever call is running, checkpoints, and stops cleanly — which is what makes a
   * pause something a user can trust, where a cancel can leave a half-run command.
   */
  requestPause(): void {
    this._pauseRequested = true;
    this._jobs.wake();
  }

  /** Drop a pause that was requested but not yet taken. */
  clearPause(): void {
    this._pauseRequested = false;
  }

  /** This turn's "allow similar" answers, for a lane that works on the same request. */
  get approvalGrants(): TurnApprovalGrants {
    return this._approvalGrants;
  }

  /** Forget every "Allow all" answer. A plan run calls this when it ends; a user message does it anyway. */
  clearApprovalGrants(): void {
    this._approvalGrants.clear();
  }

  /**
   * Leave a note for the next turn about where the previous request stopped. Shown once, in the
   * per-turn tail (never the cached prefix), and dropped when that turn ends.
   */
  setRunNotice(text: string | undefined): void {
    this._pendingRunNotice = text?.trim() ? text : undefined;
  }

  /** Files that changed without this session doing it (a rewind restoring them). An edit built on
   *  the session's older copy then gets the stale-file warning instead of an anchor mismatch. */
  noteExternalFileChanges(paths: readonly string[], by: string): void {
    this._freshness.recordExternalWrites(paths, by);
  }

  /**
   * The active skills block. Ordered after the request-mode profile and before the
   * workspace state deliberately: the mode is the broader posture a skill specializes,
   * and the workspace state is evidence rather than instruction, so it reads last.
   */
  private _skillContext(): string {
    if (this._loadedSkills.size === 0) return "";
    const sections = [...this._loadedSkills.entries()].map(
      ([name, body]) => `## Skill: ${name}\n\n${body}`,
    );
    return [
      "# Active skills",
      "(Procedures you loaded with skill_read. They specialize the core contract for work they cover, and never override the user's explicit scope, repository instruction files, approval gates, or the tools you actually have. Already in context — do not re-read them.)",
      "",
      ...sections,
    ].join("\n");
  }

  /**
   * The attached context, as the request carries it. With stable caching off, `stable` is empty
   * and `live` is the single block every request has always carried. With it on, the parts that
   * change rarely move into `stable`, which the wire sends behind a cache boundary.
   */
  private _attachedPieces(): AttachedContextPieces {
    return {
      requestProfile: this._requestGuidance(),
      skills: this._skillContext(),
      workspace: this._workspaceContext,
      runNotice: this._activeRunNotice ?? "",
      contextStatus: this._contextStatusLine(),
      background: backgroundSection(this._jobs.running, [...this._processes.values()], undefined,
        this.opts.runningProcesses?.().filter((process) => !this._processes.has(process.handleId))),
      checklist: this._completionChecklist(),
    };
  }

  /** What to attach to the newest message, on a route whose history must not change once sent.
   *  Undefined on every other route, which is sent {@link _attachedContext} instead. */
  private _attachmentPlan(): AttachmentPlan | undefined {
    if (!this._modelTransport.keepsPrefix?.(this.opts.model)) return undefined;
    const pieces = this._attachedPieces();
    return this._attachedCopies.plan(this.messages, attachedContextSections(pieces), wrapHeldContext(layoutAttachedContext(pieces, false).live));
  }

  private _attachedContext(): { stable: string; live: string; sections?: ContextSection[] } {
    const pieces = this._attachedPieces();
    const { stable, live } = layoutAttachedContext(pieces, this._contextFlags().stableCaching);
    return {
      stable: wrapStableAttachedContext(stable),
      live: wrapAttachedContext(live),
      ...(this.opts.subscriptionStream ? { sections: attachedContextSections(pieces) } : {}),
    };
  }

  /** The tail block: everything attached, or with stable caching on, the live part only. Not used
   *  inside the class any more (the request builder takes both parts at once); specs read it. */
  protected _dynamicContext(): string {
    return this._attachedContext().live;
  }

  /**
   * The completion work this session still owes, shown *before* the model writes its final answer.
   *
   * The end-of-turn reminders only fire after the model has summarized, so meeting them always cost
   * another round trip and pushed the summary out of the reply slot. Listing the same debt here lets
   * the model clear it first and finish with the answer. Placed last in the tail, nearest the point
   * of decision; empty (and so absent) whenever nothing is owed, and it rides in the uncached tail,
   * so it never disturbs the prompt cache.
   */
  private _completionChecklist(): string {
    const items: string[] = [];
    if (this._dirtyMapFiles.size > 0 && this._mapNoteToolUsable()) {
      const notePaths = checklistPaths(this._describeDebtPaths([...this._dirtyMapFiles]));
      const mode = this._mapNotesMode();
      if (mode === "require") {
        items.push(`- A Codebase Map note (map_note_add) for each edited file: ${notePaths}`);
      } else if (mode === "suggest") {
        items.push(`- Optional: if you learned something non-obvious about ${notePaths} (a constraint, a gotcha, why it is built this way), record it with map_note_add — one note can cover several files. What changed is recorded on the map automatically, so skip the note when there is nothing beyond that.`);
      }
    }
    const uncheckable = this._uncheckableFiles();
    if (uncheckable.length > 0) {
      items.push(`- Nothing here can check ${checklistPaths(this._describeDebtPaths(uncheckable))}: no language server reports on ${uncheckable.length === 1 ? "it" : "them"} and the project has no tests or build. Run what you changed if it can be run; otherwise say once, in your answer, that it was not checked.`);
    }
    const owedChecks = this._outstandingVerificationFiles().filter((file) => !uncheckable.includes(file));
    if (owedChecks.length > 0 && this._verificationToolUsable()) {
      const failed = this._verification.status === "failed" ? " (the last check failed)" : "";
      items.push(`- A verification check after your last edit — a targeted test or the project's checker run in that project, code_diagnostics with \`paths\` for several files at once, or UI evidence — covering: ${checklistPaths(this._groupDebtByProject(this._describeDebtPaths(owedChecks)))}${failed}`);
    }
    if (items.length === 0) return "";
    const onlyOptional = items.every((item) => item.startsWith("- Optional:"));
    return [
      "# Before your final answer",
      onlyOptional
        ? "Nothing is owed from your edits. If it applies, do this after your last edit and before you write your final answer:"
        : "Still outstanding from your edits. Do these after your last edit and before you write your final answer, so that the answer is the last thing you write:",
      ...items,
      ...(onlyOptional ? [] : [this._debtHint()]),
    ].join("\n");
  }

  /**
   * Live-update which tools are hidden from the model and blocked at dispatch. Takes effect
   * immediately — the very next tool-list build (every iteration) stops advertising a newly
   * disabled tool, and any call to it (including one already in flight when the model decided
   * to make it, or a stale/hallucinated call to a name the model still remembers from earlier
   * in the transcript) is rejected at dispatch. Deliberately does not touch the cached system
   * prompt: the prompt is a static, cache-eligible block that may reference delegation, and
   * regenerating it per toggle would invalidate the Anthropic/Bedrock prompt cache on every
   * settings change — a hint the model can no longer act on is harmless, since the tool is
   * simply unavailable if it tries.
   */
  updateDisabledTools(disabledTools: string[]): void {
    this._disabledTools = new Set(disabledTools);
  }

  get iteration(): number { return this._iteration; }
  get history(): SessionMessage[] { return [...this.messages]; }
  /** Full uncompressed transcript — every message since session start, never trimmed. */
  get fullHistory(): SessionMessage[] { return [...this._fullHistory]; }
  get runtimeState(): SessionRuntimeState { return this._buildRuntimeState(); }
  /** Whether this session's model can see image content blocks. Callers building image
   *  payloads must consult THIS (not a fresh capability resolve) so the text note and the
   *  actual blocks can never disagree about what the model receives. */
  get supportsVision(): boolean {
    const value = this.opts.supportsVision;
    return (typeof value === "function" ? value() : value) === true;
  }

  /** Whether a clip can go to this session's model as sound or video: the model takes it, and the
   *  provider's API carries the format. Callers building messages must consult this, for the same
   *  reason they consult {@link supportsVision}. */
  takes(kind: "audio" | "video", mediaType: string): boolean {
    const format = mediaFormat(kind, mediaType);
    const responses = !this.opts.subscriptionStream && modelRouteFor(this._modelClient.config, this.opts.model) === "openai-responses";
    return !!format && !!this.opts.mediaSupport?.()[kind] && !!mediaFormatsFor(this.provider, this.opts.bedrockApi, responses)[kind]?.has(format);
  }

  private _receivable(media: MediaBlock[] | undefined): MediaBlock[] | undefined {
    const kept = media?.filter((block) => (block.type === "image" ? this.supportsVision : this.takes(block.type, block.source.media_type)));
    return kept?.length ? kept : undefined;
  }

  /** The user-facing notice for images the model did not receive, or null once already given
   *  this turn. `what` is the subject of the sentence ("2 attached images were"). */
  private _visionWithheldNotice(what: string, described: boolean): string | null {
    if (this._visionNoticeIssued) return null;
    this._visionNoticeIssued = true;
    const reason = `${this.opts.model} is not recognised as a vision model`;
    if (described) return `${what} not shown to the model: ${reason}, so the configured vision fallback described the content in text instead.`;
    const remedy = this.opts.visionFallbackProvider
      ? "The configured vision fallback could not describe the content either."
      : "Pick a vision-capable model, or set an Image fallback model in Settings > Media & system so images are at least described.";
    return `${what} not shown to the model: ${reason}. ${remedy}`;
  }

  private _modelStateKey(): string {
    return `${this.provider}:${this.opts.model.trim().toLowerCase()}`;
  }

  exportState(includeFullHistory = false): PersistedSessionState {
    const state: PersistedSessionState = {
      activeProvider: this.provider,
      activeModel: this.opts.model,
      requestMode: this._requestMode,
      activeRequestMode: this._activeRequestMode,
      // Bodies, not just names: a checkpoint must resume with the same procedure the run
      // was following, and re-reading by name would silently substitute whatever the file
      // says now — including nothing at all, if the skill was renamed or removed meanwhile.
      loadedSkills: this._loadedSkills.size
        ? [...this._loadedSkills.entries()].map(([name, markdown]) => ({ name, markdown }))
        : undefined,
      loadedTools: this._loadedTools.size ? [...this._loadedTools] : undefined,
      userPrompts: this._userPrompts.length ? [...this._userPrompts] : undefined,
      untrustedSources: this._untrustedSources.size ? [...this._untrustedSources] : undefined,
      toolReferenceResults: this._toolReferenceResults.size
        ? [...this._toolReferenceResults.entries()].map(([toolUseId, names]) => ({ toolUseId, names: [...names] }))
        : undefined,
      compressedSummary: this._compressedSummary || undefined,
      carryForwardNote: this._carryForwardNote || undefined,
      compressionCount: this._compressionCount || undefined,
      lastInputTokens: this._lastInputTokens || undefined,
      lastCompressedAt: this._lastCompressedAt,
      lastCompressedMessageCount: this._lastCompressedMessageCount,
      lastCompressionError: this._lastCompressionError || undefined,
      lastCompressionTrigger: this._lastCompressionTrigger,
      contextLength: this.opts.contextLength,
      learnedContextLengths: Object.keys(this._learnedContextLengths).length > 0 ? { ...this._learnedContextLengths } : undefined,
      learnedOutputCeilings: Object.keys(this._learnedOutputCeilings).length > 0 ? { ...this._learnedOutputCeilings } : undefined,
      lastStopReason: this._lastStopReason,
      autoContinueCount: this._autoContinueCount || undefined,
      pendingGate: sanitizePendingGateForPersistence(this._pendingGate),
      providerState: this._providerTurnSession.exportState?.(),
      externalSession: this._externalSession,
      dirtyMapFiles: this._dirtyMapFiles.size > 0 ? [...this._dirtyMapFiles] : undefined,
      noteEnforcementCount: this._noteEnforcementCount || undefined,
      verification: this._verification.status !== "idle" ? { ...this._verification, files: [...this._verification.files] } : undefined,
      verificationEnforcementCount: this._verificationEnforcementCount || undefined,
      createdFiles: this._createdFiles.size > 0 ? [...this._createdFiles] : undefined,
      backgroundNotes: this._outstandingJobNotes(),
    };
    if (includeFullHistory) state.fullHistory = stripMediaForPersistence(this._fullHistory);
    return state;
  }

  restoreState(state: SessionRestoreState): void {
    if (state.sessionId && state.sessionId !== this.sessionId) {
      this.sessionId = state.sessionId;
      // The restored conversation's results were archived under its own id.
      this._toolOutput = this._openToolOutputStore();
    }
    this.messages = sanitizeOversizedToolInputs([...state.messages as AgentMessage[]]);
    this._fullHistory = sanitizeOversizedToolInputs([...(state.fullHistory ?? state.messages) as AgentMessage[]]);
    this._compressedSummary = state.compressedSummary ?? "";
    this._carryForwardNote = state.carryForwardNote ?? "";
    this._requestMode = state.requestMode ?? "auto";
    this._activeRequestMode = state.activeRequestMode
      ?? (this._requestMode === "auto" ? "general" : this._requestMode);
    this._requestModePrompt = buildRequestModePrompt(this._activeRequestMode);
    this._loadedSkills = new Map(
      (state.loadedSkills ?? [])
        .filter((entry) => entry?.name && entry?.markdown)
        .map((entry) => [entry.name, entry.markdown]),
    );
    this._loadedTools = new Set((state.loadedTools ?? []).filter((name) => typeof name === "string"));
    this._userPrompts = (state.userPrompts ?? []).filter((prompt) => typeof prompt === "string");
    this._untrustedSources = new Set((state.untrustedSources ?? []).filter((source) => typeof source === "string"));
    this._toolReferenceResults = new Map(
      (state.toolReferenceResults ?? [])
        .filter((entry) => entry && typeof entry.toolUseId === "string" && Array.isArray(entry.names))
        .map((entry) => [entry.toolUseId, entry.names.map(String)]),
    );
    this._compressionCount = state.compressionCount ?? 0;
    this._pressure.reset(state.lastInputTokens ?? 0);
    this._lastCompressedAt = state.lastCompressedAt;
    this._lastCompressedMessageCount = state.lastCompressedMessageCount;
    this._learnedContextLengths = { ...(state.learnedContextLengths ?? {}) };
    this._learnedOutputCeilings = { ...(state.learnedOutputCeilings ?? {}) };
    const sameModel = state.activeProvider === this.provider
      && state.activeModel?.trim().toLowerCase() === this.opts.model.trim().toLowerCase();
    // Older checkpoints have no model identity. Retain their correction only when no new model
    // metadata was resolved; otherwise a model switch must not inherit the previous model's cap.
    const learnedContext = this._learnedContextLengths[this._modelStateKey()];
    if (learnedContext) this.opts.contextLength = learnedContext;
    else if ((sameModel || (!state.activeModel && !this.opts.contextLength)) && state.contextLength) {
      this.opts.contextLength = state.contextLength;
    }
    this._lastCompressionError = state.lastCompressionError ?? "";
    this._lastCompressionTrigger = state.lastCompressionTrigger;
    this._lastStopReason = state.lastStopReason;
    this._autoContinueCount = state.autoContinueCount ?? 0;
    this._pendingGate = sanitizePendingGateForPersistence(state.pendingGate);
    this._dirtyMapFiles = new Set(state.dirtyMapFiles ?? []);
    this._noteEnforcementCount = state.noteEnforcementCount ?? 0;
    this._verification = state.verification
      ? { ...state.verification, files: [...state.verification.files] }
      : { status: "idle", files: [] };
    this._verificationEnforcementCount = state.verificationEnforcementCount ?? 0;
    this._verificationBeforeEdits = undefined;
    this._createdFiles = new Set((state.createdFiles ?? []).filter((entry) => typeof entry === "string"));
    this._jobNotes = (state.backgroundNotes ?? []).filter((entry) => typeof entry === "string");
    this._isCompacting = false;
    this._externalSession = state.externalSession;
    if (sameModel) this._providerTurnSession.importState?.(state.providerState);
  }

  /** Feeds the note-enforcement tracker from any tool
      result — a direct call in the sequential dispatch loop, or a subagent lane's relayed
      tool_call_result (a subagent's edits are still this session's responsibility to leave
      a note for). Keyed on the public tool name (tc.name), not the internal runtime type,
      since that's the shape both call sites already have on hand. Best-effort path matching
      (see normalizeStoredPath — shared with GraphAnnotationStore so a path recorded here and
      a path recorded in a note always agree) — this only ever nudges via forced
      continuations, capped and fail-open, so an occasional missed match degrades to "no
      reminder" rather than a stuck session. */
  /** Whether the map-note tools are actually reachable this session — the note
   *  reminder is only worth issuing when the agent can act on it. Mirrors
   *  `_getTools()`: GRAPH_TOOLS need a graph provider and survive the
   *  disabled-tool filter. */
  private _mapNoteToolUsable(): boolean {
    return !!this.opts.graphProvider && !this._disabledTools.has("map_note_add");
  }

  /**
   * Keeps the agent honest about its own edits within one execution.
   *
   * Reads the ledger *before* folding this call into it, so the question asked
   * is "did I already change this file and not look at it since?" rather than
   * "did I just change it" (which is true of every edit and would say nothing).
   * Returns the result with a warning attached when there is one; otherwise the
   * result is passed through untouched, because a notice on every edit is a
   * notice nobody reads. See file-freshness.ts.
   */
  private _annotateFileFreshness(toolName: string, input: unknown, result: unknown, ok: boolean, toolCallId?: string): unknown {
    const callInput = input && typeof input === "object" ? input as Record<string, unknown> : undefined;
    const stale = this._freshness.staleTargets(toolName, callInput);
    this._freshness.record(toolName, callInput, ok);
    if (toolCallId) {
      try {
        this._contextLedger.recordToolCall(toolCallId, toolName, callInput, this._freshness.touchedPaths(toolName, callInput), ok);
        this._contextReport.noteToolCall(toolName);
      } catch { /* bookkeeping must never fail a tool call */ }
    }
    if (stale.length === 0 || !result || typeof result !== "object") return result;
    const errorText = String((result as Record<string, unknown>).error ?? "");
    const warning = freshnessWarning(toolName, callInput, ok, stale, errorText);
    return warning ? { ...(result as object), staleFileWarning: warning } : result;
  }

  private _trackToolResultForNotes(toolName: string, result: unknown): void {
    if (!result || typeof result !== "object") return;
    const r = result as Record<string, unknown>;
    if (r.ok !== true) return;

    /* Prefer `relativePath`: file_write reports an ABSOLUTE `path` (plus the
       relative one), while file_edit reports the relative path it was handed
       and map notes are keyed by relative node id. Taking `path` blindly filed
       file_write's debt under an absolute key that map_note_add could never
       clear, so writing the requested note left the entry in place and the
       session spent its whole continuation budget asking again. */
    const dirtyPath = (row: Record<string, unknown>): string | undefined => {
      const relative = row.relativePath;
      if (typeof relative === "string" && relative) return relative;
      return typeof row.path === "string" && row.path ? row.path : undefined;
    };
    /* Only a file that can carry a note owes one. A scratch script, or anything under a directory
       the map never indexes (a dot directory, a virtualenv, node_modules), would hold a reminder
       nothing could satisfy. */
    const owesNote = (target: string): boolean => {
      const file = normalizeStoredPath(target);
      if (isScratchPath(this._canonicalPath(file))) return false;
      const indexable = this.opts.graphProvider?.isMapIndexable;
      return typeof indexable === "function" ? indexable.call(this.opts.graphProvider, file) : true;
    };
    if (toolName === "file_edit" || toolName === "file_write" || toolName === "code_insert" || toolName === "code_replace" || toolName === "json_edit") {
      const target = dirtyPath(r);
      if (target && owesNote(target)) this._addNoteDebt(target);
      return;
    }
    if (toolName === "file_edit_batch" || toolName === "code_replace_batch") {
      const edits = Array.isArray(r.results) ? r.results as Array<Record<string, unknown>> : [];
      for (const edit of edits) {
        const target = dirtyPath(edit);
        if (target && owesNote(target)) this._addNoteDebt(target);
      }
      return;
    }
    /* A deleted file can never be annotated (map_note_add refuses a path that is not on the map),
       so asking for a note on one only burns reminders. A move leaves nothing at the source. */
    if (toolName === "file_delete" || toolName === "file_move") {
      const gone = toolName === "file_delete" ? [r.path, r.relativePath] : [r.source];
      for (const value of gone) {
        if (typeof value !== "string" || !value) continue;
        this._dirtyMapFiles.delete(normalizeStoredPath(value));
        this._dirtyMapFiles.delete(this._canonicalPath(value));
      }
      if (this._dirtyMapFiles.size === 0) this._noteEnforcementCount = 0;
      return;
    }
    if (toolName === "map_note_add" || toolName === "map_note_update" || toolName === "map_link") {
      const note = r.note as { from?: unknown; to?: unknown } | undefined;
      if (note && typeof note === "object") {
        if (typeof note.from === "string") this._dirtyMapFiles.delete(normalizeStoredPath(note.from));
        if (typeof note.to === "string") this._dirtyMapFiles.delete(normalizeStoredPath(note.to));
      }
      if (this._dirtyMapFiles.size === 0) this._noteEnforcementCount = 0;
    }
  }

  private _addNoteDebt(target: string): void {
    const entry = normalizeStoredPath(target);
    this._dirtyMapFiles.add(entry);
    if (this._pathExists(entry)) this._noteDebtSeenOnDisk.add(entry);
  }

  /**
   * Fold a delegated lane's tool events into this session's own completion tracking.
   *
   * A lane's edits and notes are this session's responsibility, so they land in the same trackers
   * as a direct call. Its checks count too: a lane that ran the project's tests after its edit has
   * verified them, and the parent should not be asked to repeat it. The input comes from the
   * lane's matching start event, since a relayed result carries none — without it a lane's
   * `shell_run pytest` was indistinguishable from any other command.
   */
  private _relayLaneToolEvent(event: AgentEvent, inputs: Map<string, Record<string, unknown>>): void {
    if (event.type === "tool_call_start") {
      inputs.set(event.toolCallId, event.input);
      this._laneCallSeq.set(event.input, this._editSeq);
      return;
    }
    if (event.type !== "tool_call_result") return;
    const input = inputs.get(event.toolCallId) ?? {};
    inputs.delete(event.toolCallId);
    this._trackToolResultForNotes(event.toolName, event.result);
    this._trackVerification(event.toolName, input, event.result, event.ok, this._laneCallSeq.get(input));
    this._rememberCommand(event.toolName, input, event.result, event.ok);
    // A lane's edit makes this session's copy of the file stale just as its own would.
    this._freshness.recordWriteFromResult(event.toolName, event.result);
  }

  private _noteEdits(files: readonly string[]): void {
    for (const file of files) {
      this._editedAt.set(file, ++this._editSeq);
      this._editingJob?.files.add(file);
    }
  }

  /** Files edited since the count stood at `seq`, other than by `job` itself. */
  private _editsSince(seq: number, job?: BackgroundJob): string[] {
    return [...this._editedAt].filter(([file, at]) => at > seq && !job?.files.has(file)).map(([file]) => file);
  }

  /** Fold mutations and explicit checks into one user-visible completion gate. `startedAt` is the
   *  edit count when the call began: a check says nothing about an edit made while it ran. */
  private _trackVerification(toolName: string, input: unknown, result: unknown, ok: boolean, startedAt = this._editSeq): unknown {
    if (!result || typeof result !== "object") return result;
    const row = result as Record<string, unknown>;
    const call = input && typeof input === "object" ? input as Record<string, unknown> : {};
    const mutationTools = new Set([
      "file_edit", "file_edit_batch", "file_write", "file_move", "file_delete", "json_edit",
      "code_insert", "code_replace", "code_replace_batch", "code_rename",
    ]);

    if (ok && mutationTools.has(toolName)) {
      const outstanding = this._outstandingVerificationFiles();
      if (outstanding.length === 0) this._verificationBeforeEdits = { ...this._verification, files: [...this._verification.files] };
      // Canonical, so the absolute path a tool reports and the relative one it was given are one file.
      let added = this._canonicalPaths(verificationPaths(toolName, call, row));
      let removed: string[] = [];
      if (toolName === "file_write" && row.created === true) for (const file of added) this._createdFiles.add(file);
      if (toolName === "file_delete") {
        /* Deleting a file this session created nets out to no change: it owes no check. The
           deletion of a file that existed before is a real change, and stays pending. */
        removed = added;
        added = added.filter((file) => !this._createdFiles.delete(file));
      } else if (toolName === "file_move") {
        // Nothing is left at the source to check; the destination carries the change.
        removed = this._canonicalPaths([row.source, call.source]);
        const destinations = this._canonicalPaths([row.destination, call.destination]);
        if (removed.some((file) => this._createdFiles.delete(file))) for (const file of destinations) this._createdFiles.add(file);
        added = destinations;
      }
      this._noteEdits([...added, ...removed]);
      this._inconclusiveCheck = undefined;
      if (added.some((file) => isScratchPath(file))) ensureScratchIgnored(this.opts.workspaceRoot);
      if (this.opts.workContract) this._observeContractChange(toolName, added, removed, row);
      // Prose, images and scratch scripts have no check to run, so they are never owed one.
      added = added.filter((file) => owesVerification(file));
      const next = recordMutation(this._verification, added, removed, Date.now());
      if (!next) {
        this._settleVerification();
        return { ...row, verification: this._verification };
      }
      this._verification = next;
      this._verificationEnforcementCount = 0;
      return { ...row, verification: this._verification };
    }

    // A check aimed at a file that no longer exists checked nothing, so it neither passes nor fails.
    if (row.code === "file_missing") return result;
    const method = verificationMethod(toolName, call);
    const outstanding = this._outstandingVerificationFiles();
    if (!method || outstanding.length === 0) return result;
    const nothing = checkedNothing(toolName, row);
    this._inconclusiveCheck = nothing;
    if (nothing) return { ...row, verificationNote: `${nothing} Still owing a check: ${checklistPaths(outstanding)}.` };
    const passed = verificationPassed(toolName, row, ok);
    const detail = verificationDetail(toolName, row, passed);
    const since = new Set(this._editsSince(startedAt));
    const seen = outstanding.filter((file) => !since.has(file));
    if (seen.length === 0) {
      return { ...row, verificationNote: `This check started before the last edit to every file still owing one (${checklistPaths(outstanding)}), so it does not count for them. Run it again.` };
    }
    const coverage = this._checkCoverage(toolName, call, row, passed, seen);
    const next = recordCheck(this._verification, coverage, method, detail, Date.now());
    if (next && this.opts.workContract) {
      this._contractChecks.push({ kind: "check", method, passed: [...coverage.passed], failed: [...coverage.failed], at: new Date().toISOString() });
      if (this._contractChecks.length > 40) this._contractChecks.splice(0, this._contractChecks.length - 40);
    }
    if (!next) {
      if (toolName === "code_diagnostics" && !passed) this._inconclusiveCheck = detail;
      return { ...row, verificationNote: toolName === "code_diagnostics" && !passed
        ? `${detail} That is neither a pass nor a failure for ${checklistPaths(outstanding)}.`
        : `This check covered none of the files still owing one (${checklistPaths(outstanding)}).` };
    }
    this._verification = next;
    if (next.status === "passed" || next.status === "skipped") this._verificationEnforcementCount = 0;
    return { ...row, verification: this._verification };
  }

  /**
   * workspace_refresh: bring the harness's own bookkeeping back in line with the disk, on the
   * agent's request. The same reconciliation also runs before every iteration; here the map index
   * and diagnostics are re-read too rather than waited for.
   *
   * Deliberately not a verification method. Fresh diagnostics for the pending files come back as
   * information; a check still has to be run on purpose, so this can never quietly clear the gate.
   */
  private async _handleWorkspaceRefresh(): Promise<Record<string, unknown>> {
    const dropped = this._reconcileEditDebtWithDisk({ includeUnseen: true });
    let mapIndex: { appliedChanges: number } | undefined;
    try { mapIndex = await this.opts.graphProvider?.syncIndex?.(); } catch { /* the map is an enrichment */ }
    // Something may have been installed since a command was found missing.
    if (this.opts.refreshToolchains) {
      this.forgetMissingCommands();
      try { await this.opts.refreshToolchains(); } catch { /* the inventory is an enrichment */ }
    }
    await this._refreshWorkspaceContext();

    const pending = this._outstandingVerificationFiles();
    const onDisk = pending.filter((file) => this._pathExists(file));
    let diagnostics: unknown;
    if (onDisk.length > 0 && this.opts.mutationDiagnosticsProvider) {
      try { diagnostics = await this.opts.mutationDiagnosticsProvider(onDisk); } catch { /* reported as absent */ }
    }
    let staleDiagnostics: string[] | undefined;
    try { staleDiagnostics = this.opts.staleDiagnosticFiles?.(); } catch { /* optional */ }

    const outstanding: string[] = [];
    if (pending.length > 0) {
      outstanding.push(`verification (${this._verification.status}): ${this._describeDebtPaths(pending).join(", ")}`);
    }
    if (this._dirtyMapFiles.size > 0 && this._mapNoteToolUsable()) {
      outstanding.push(`map notes: ${[...this._dirtyMapFiles].join(", ")}`);
    }
    return {
      ok: true,
      droppedReminders: dropped,
      outstanding,
      ...(mapIndex ? { mapIndex } : {}),
      ...(staleDiagnostics?.length ? { staleDiagnosticsFor: staleDiagnostics } : {}),
      ...(diagnostics !== undefined ? { diagnostics } : {}),
      note: outstanding.length === 0
        ? "Nothing is outstanding. The workspace state in your next turn reflects the disk."
        : "Still outstanding as listed. Diagnostics for deleted files are stale and already excluded from the workspace state; run a check for what remains.",
    };
  }

  private _debtHint(): string {
    return this._disabledTools.has("workspace_refresh") ? DELETED_PATH_HINT : `${DELETED_PATH_HINT} ${WORKSPACE_REFRESH_HINT}`;
  }

  private _outstandingVerificationFiles(): string[] {
    return outstandingFiles(this._verification);
  }

  /** Remembers, from the diagnostics that come back with an edit, which files nothing watches. */
  private _noteCheckers(result: unknown): void {
    const diagnostics = result && typeof result === "object" ? (result as Record<string, unknown>).diagnostics : undefined;
    const files = (diagnostics as { freshness?: { files?: Record<string, unknown> } } | undefined)?.freshness?.files;
    for (const [key, state] of Object.entries(files ?? {})) {
      const file = this._canonicalPath(key.replace(/^[^:]*:/, ""));
      if (state === "no_checker") this._unwatchedFiles.add(file); else this._unwatchedFiles.delete(file);
    }
  }

  /**
   * Files owing a check that nothing here could carry out: no language server reports on them, and
   * neither their project nor the workspace has a build or tests. One that a check did fail stays owed.
   */
  private _uncheckableFiles(): string[] {
    const failing = new Set(failedFiles(this._verification));
    const checkable = new Map<string, boolean>();
    const canCheck = (folder: string): boolean => {
      if (!checkable.has(folder)) checkable.set(folder, hasProjectCheck(folder));
      return checkable.get(folder)!;
    };
    return this._outstandingVerificationFiles().filter((file) => {
      if (failing.has(file) || !this._unwatchedFiles.has(file)) return false;
      const project = this.opts.graphProvider?.projectRootOf?.(file);
      return !canCheck(this.opts.workspaceRoot) && !(project && canCheck(path.resolve(this.opts.workspaceRoot, project)));
    });
  }

  private _mapNotesMode(): "suggest" | "require" | "off" {
    const mode = typeof this.opts.mapNotes === "function" ? this.opts.mapNotes() : this.opts.mapNotes;
    return mode ?? "suggest";
  }

  /**
   * Debt paths grouped by the project that owns them, when they span more than one: in a
   * workspace holding many codebases, "services/billing: a.py, b.py" says where to run the check.
   * Unchanged (one path per entry) when there is no Map or everything sits in one project.
   */
  private _groupDebtByProject(paths: readonly string[]): string[] {
    const provider = this.opts.graphProvider;
    if (!provider || typeof provider.projectRootOf !== "function" || paths.length < 2) return [...paths];
    const groups = new Map<string, string[]>();
    for (const entry of paths) {
      const file = entry.replace(/ \(deleted\)$/, "");
      const project = provider.projectRootOf(file);
      const label = project && project !== "." ? project : "";
      groups.set(label, [...(groups.get(label) ?? []), entry]);
    }
    if (groups.size < 2) return [...paths];
    return [...groups.entries()].map(([project, files]) => `${project || "(workspace root)"}: ${files.join(", ")}`);
  }

  /**
   * Which outstanding files a check actually covered, and with what verdict.
   *
   * code_diagnostics covers the files it was asked about, each with its own result: a file no
   * checker covers is set aside rather than failed, and one whose language server has not caught
   * up is neither, and stays owed. A test or a shell check covers the project it ran in, so in
   * a workspace holding many codebases a test in one does not verify edits in another. A check run
   * at the workspace root, or without a Map to say where projects are, covers everything — as
   * before.
   */
  private _checkCoverage(
    toolName: string,
    call: Record<string, unknown>,
    row: Record<string, unknown>,
    passed: boolean,
    outstanding: readonly string[],
  ): CheckCoverage {
    if (toolName === "code_diagnostics") {
      const requested = new Set(this._canonicalPaths([call.path, ...(Array.isArray(call.paths) ? call.paths : [])]));
      if (requested.size === 0 && passed) return { passed: outstanding, failed: [], unchecked: [] };
      const freshness = row.freshness && typeof row.freshness === "object" ? row.freshness as { files?: Record<string, unknown> } : {};
      const states = new Map<string, string>();
      for (const [key, state] of Object.entries(freshness.files ?? {})) {
        states.set(this._canonicalPath(key.replace(/^[^:]*:/, "")), String(state));
      }
      const problems = Array.isArray(row.problems) ? row.problems as Array<Record<string, unknown>> : [];
      const errorRows = problems.filter((problem) => problem.severity === "error" && typeof problem.path === "string");
      const withErrors = new Set(errorRows.map((problem) => this._canonicalPath(String(problem.path))));
      const counts = row.counts && typeof row.counts === "object" ? row.counts as Record<string, unknown> : {};
      const totalErrors = Number(row.errors ?? counts.error ?? 0);
      // A truncated list may hold errors it could not name: then a file without a listed error is not proven clean.
      const unattributed = Number.isFinite(totalErrors) && totalErrors > errorRows.length;
      const overall = typeof row.status === "string" ? row.status : "unknown";
      const coverage = { passed: [] as string[], failed: [] as string[], unchecked: [] as string[] };
      // A look across the workspace names problems but cannot clear a file, and nor can one the
      // language server had not caught up for. Only an error is a failure; the rest stays owed.
      for (const file of outstanding) {
        if (requested.size > 0 && !requested.has(file)) continue;
        const state = requested.size > 0 ? states.get(file) ?? overall : "partial";
        if (withErrors.has(file)) coverage.failed.push(file);
        else if (state === "no_checker") coverage.unchecked.push(file);
        else if (state === "ready" && !unattributed) coverage.passed.push(file);
      }
      return coverage;
    }
    const covered = outstanding.filter(this._checkScope(toolName, call));
    return passed ? { passed: covered, failed: [], unchecked: [] } : { passed: [], failed: covered, unchecked: [] };
  }

  /** The files a test or shell check speaks for: those in the project its working directory (or,
   *  from the workspace root, its first path argument) belongs to. */
  private _checkScope(toolName: string, call: Record<string, unknown>): (file: string) => boolean {
    const everything = (): boolean => true;
    if (toolName !== "test_run" && toolName !== "shell_run") return everything;
    const run = toolName === "shell_run" ? kindRunBy(String(call.command ?? ""), Array.isArray(call.args) ? call.args.map(String) : []) : undefined;
    const only = run?.kind.checks(run.args)?.files;
    if (only) {
      const folder = path.join(String(call.cwd ?? ""), run.kind.folderOf(run.args) ?? "");
      const files = new Set(only.map((file) => this._canonicalPath(path.isAbsolute(folder) ? path.join(folder, file) : path.join(this.opts.workspaceRoot, folder, file))));
      return (file) => files.has(file);
    }
    const provider = this.opts.graphProvider;
    if (!provider || typeof provider.projectRootOf !== "function") return everything;
    const projectOf = (value: string): string | undefined => provider.projectRootOf!(value);
    const isWorkspaceWide = (project: string | undefined): boolean => project === undefined || project === "" || project === ".";

    let project: string | undefined;
    const cwd = [call.cwd, call.root].find((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (cwd) {
      const canonical = this._canonicalPath(cwd);
      if (canonical && canonical !== ".") project = projectOf(canonical);
    }
    if (isWorkspaceWide(project) && Array.isArray(call.args)) {
      for (const arg of call.args) {
        if (typeof arg !== "string" || arg.startsWith("-")) continue;
        const candidate = this._canonicalPath(arg);
        if (!this._pathExists(candidate)) continue;
        const owner = projectOf(candidate);
        if (!isWorkspaceWide(owner)) { project = owner; break; }
      }
    }
    if (isWorkspaceWide(project)) return everything;
    return (file) => projectOf(file) === project;
  }

  private _observeContractChange(toolName: string, added: readonly string[], removed: readonly string[], row: Record<string, unknown>): void {
    for (const file of removed) {
      if (isScratchPath(file)) continue;
      // A file this lane created and then removed nets out to nothing.
      if (this._contractChanges.get(file) === "A") this._contractChanges.delete(file);
      else this._contractChanges.set(file, "D");
    }
    for (const file of added) {
      if (isScratchPath(file)) continue;
      const previous = this._contractChanges.get(file);
      const change: ObservedChange["change"] = toolName === "file_move" ? "R"
        : previous === "A" || (toolName === "file_write" && row.created === true) ? "A" : "M";
      this._contractChanges.set(file, change);
    }
  }

  /**
   * What this session changed and checked under its work contract, as the host recorded it: the
   * facts a receipt is derived from. Never includes anything the model said about its own work.
   */
  contractObservation(): {
    filesChanged: ObservedChange[];
    checks: CheckEvidence[];
    uncovered: string[];
    failedFiles: string[];
    owesVerification: boolean;
    granted: string[];
    refused: Array<{ toolName: string; reason: string }>;
    observedOutOfScope: string[];
  } {
    const active = this.opts.workContract;
    const filesChanged = [...this._contractChanges].map(([file, change]) => ({ path: file, change }));
    const failing = failedFiles(this._verification);
    const pending = outstandingFiles(this._verification).filter((file) => !failing.includes(file));
    const unchecked = this._verification.uncheckedFiles ?? [];
    return {
      filesChanged,
      checks: [...this._contractChecks],
      uncovered: [...new Set([...pending, ...unchecked])],
      failedFiles: failing,
      owesVerification: filesChanged.some((entry) => entry.change !== "D" && owesVerification(entry.path)),
      granted: active ? [...active.granted] : [],
      refused: active ? [...active.refused] : [],
      observedOutOfScope: active ? [...active.observedOutOfScope] : [],
    };
  }

  /**
   * The host half of a work contract: a call whose named targets fall outside the territory is
   * put to this session's approver before it runs. Approved paths are remembered for the rest of
   * the lane; a refusal comes back to the model as an ordinary tool error. Observe mode only
   * records. Shell commands are not checked here: their targets are not knowable in advance.
   */
  private async *_contractScopeGate(tc: ToolUseBlock, payload: Record<string, unknown>): AsyncGenerator<AgentEvent, { ok: false; error: string } | null> {
    const active = this.opts.workContract;
    if (!active) return null;
    const targets = mutationTargets(tc.name, payload);
    if (!targets || targets.length === 0) return null;
    const context = {
      toRelative: (file: string) => {
        const canonical = this._canonicalPath(file);
        return path.isAbsolute(canonical) || /^[a-zA-Z]:/.test(canonical) ? null : canonical;
      },
      isScratch: isOwnPath,
    };
    const out = outOfScope(active.contract, targets, active.granted, context);
    if (out.length === 0) return null;
    if (active.contract.enforcement === "observe") {
      for (const file of out) active.observedOutOfScope.add(file);
      return null;
    }
    const { granted, deferredMessage } = yield* this._approvalGate(
      tc,
      { category: "scope", tier: "scope" },
      scopeGateDescription(out, active.contract.objective),
      undefined,
      payload,
    );
    if (granted) {
      for (const file of out) active.granted.add(file);
      return null;
    }
    const error = deferredMessage
      ?? `Not run: ${out.slice(0, 8).join(", ")} ${out.length === 1 ? "is" : "are"} outside this lane's work contract and the write was not approved. `
        + "Keep the change inside the contract's files, or report what else needs to change.";
    active.refused.push({ toolName: tc.name, reason: error });
    return { ok: false, error };
  }

  /**
   * Concurrency claims, right before a write runs: the paths this call names are claimed for this
   * session. Another lane holding one (or having changed a file this call would overwrite since it
   * was read) refuses the call under `enforce`; the main session is only ever warned. Every tool
   * call keeps the session's claims alive.
   */
  private _claimGate(tc: ToolUseBlock, payload: Record<string, unknown>): { ok: false; error: string } | null {
    const claims = this.opts.claims;
    if (!claims) return null;
    claims.touch();
    const targets = mutationTargets(tc.name, payload);
    if (!targets || targets.length === 0) return null;
    const checked = claims.beforeWrite(tc.name, targets.map((target) => this._canonicalPath(target)), {
      prefix: tc.name === "file_delete" || tc.name === "file_move",
    });
    if (!checked.ok) return { ok: false, error: checked.error };
    if (checked.warning) this._claimWarnings.set(tc.id, checked.warning);
    return null;
  }

  /** After a call: what it read and wrote, for claims; the shell diff; any warning for the result. */
  private async _settleClaims(tc: ToolUseBlock, result: unknown, ok: boolean): Promise<unknown> {
    const claims = this.opts.claims;
    if (!claims) return result;
    if (this._shellCaptured.delete(tc.id)) {
      try { await claims.afterShell?.(); } catch { /* the command ran; its diff is bookkeeping */ }
    }
    if (ok) {
      const input = tc.input && typeof tc.input === "object" ? tc.input as Record<string, unknown> : undefined;
      const touched = this._freshness.touchedPaths(tc.name, input);
      const writes = [...new Set([...touched.writes, ...writtenPathsFromResult(tc.name, result)])].map((file) => this._canonicalPath(file));
      if (writes.length) claims.afterWrite(writes);
      if (touched.reads.length) claims.noteRead(touched.reads.map((file) => this._canonicalPath(file)));
    }
    const warning = this._claimWarnings.get(tc.id);
    this._claimWarnings.delete(tc.id);
    if (!warning || !result || typeof result !== "object" || Array.isArray(result)) return result;
    return { ...(result as object), claimWarning: warning };
  }

  /** Nothing is left to verify: every file the episode changed was a scratch file the session
   *  created and removed again. Back to the state the episode started from. */
  private _settleVerification(): void {
    this._verification = this._verificationBeforeEdits ?? { status: "idle", files: [] };
    this._verificationBeforeEdits = undefined;
    this._verificationEnforcementCount = 0;
  }

  /** Workspace-relative with forward slashes when the path is inside the workspace. */
  private _canonicalPath(value: string): string {
    const normalized = normalizeStoredPath(value);
    if (!path.isAbsolute(normalized)) return normalized;
    const relative = path.relative(this.opts.workspaceRoot, normalized);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? normalizeStoredPath(relative) : normalized;
  }

  private _canonicalPaths(values: unknown[]): string[] {
    return [...new Set(values
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map((value) => this._canonicalPath(value))
      .filter(Boolean))];
  }

  /** Whether a tracked path is on disk, in any workspace folder. An error reads as present: debt
   *  is only ever dropped on positive evidence that the file is gone. */
  private _pathExists(value: string): boolean {
    try {
      if (path.isAbsolute(value)) return fs.existsSync(value);
      const roots = [this.opts.workspaceRoot, ...(this.opts.workspaceRoots?.() ?? [])];
      if (roots.some((root) => fs.existsSync(path.join(root, value)))) return true;
      // Multi-root map ids lead with the folder's name.
      const [head, ...rest] = value.split("/");
      return rest.length > 0 && roots.some((root) => path.basename(root) === head && fs.existsSync(path.join(root, ...rest)));
    } catch {
      return true;
    }
  }

  /**
   * Drop completion debt for files that are gone from disk, and return what was dropped.
   *
   * The gates used to learn about a file only through the tool that touched it. A scratch script
   * the agent wrote to check something and then removed — with `rm`, `git clean`, or even
   * file_delete, which counted as one more edit — stayed on the list, and the closing reminders
   * asked for a test or a map note for a file that no longer existed. Neither could succeed
   * (map_note_add refuses a missing file, code_diagnostics had nothing to open), so the session
   * spent its whole reminder budget on it.
   *
   * Verification: only files this session created are dropped, since they net out to no change.
   * A file that existed before and was deleted is a real change, so its check stays pending.
   *
   * Map notes: dropped for any file that is gone, whoever created it. A missing file cannot carry
   * a note, so the reminder could never be met — a scratch script left over from an earlier
   * session, rewritten and then removed, used to cost its full reminder budget every time.
   */
  private _reconcileEditDebtWithDisk(options: { includeUnseen?: boolean } = {}): string[] {
    const dropped = new Set<string>();
    const outstanding = this._outstandingVerificationFiles();
    const vanishedCreations = outstanding.filter((file) => this._createdFiles.has(file) && !this._pathExists(file));
    if (vanishedCreations.length > 0) {
      for (const file of vanishedCreations) dropped.add(file);
      const next = withoutFiles(this._verification, vanishedCreations, Date.now());
      if (outstandingFiles(next).length === 0) this._settleVerification();
      else this._verification = next;
    }
    /* Positive evidence only: a file this session created, or one that was on disk when it was
       edited and is gone now. workspace_refresh (the agent saying the lists look wrong) drops any
       missing entry, including debt restored from a checkpoint that predates the record. */
    for (const entry of [...this._dirtyMapFiles]) {
      const file = this._canonicalPath(entry);
      const knownToHaveExisted = this._createdFiles.has(file) || this._noteDebtSeenOnDisk.has(entry);
      if ((options.includeUnseen || knownToHaveExisted) && !this._pathExists(entry)) {
        this._dirtyMapFiles.delete(entry);
        this._noteDebtSeenOnDisk.delete(entry);
        dropped.add(file);
      }
    }
    if (this._dirtyMapFiles.size === 0) this._noteEnforcementCount = 0;
    for (const file of dropped) this._createdFiles.delete(file);
    return [...dropped];
  }

  /** Paths for a reminder, with the ones no longer on disk marked so the agent checks what
   *  depended on them rather than trying to open them. */
  private _describeDebtPaths(paths: readonly string[]): string[] {
    return paths.map((file) => this._pathExists(file) ? file : `${file} (deleted)`);
  }

  private _verificationToolUsable(): boolean {
    return ["test_run", "code_diagnostics", "sequence_execute", "ui_preview_render", "shell_run"]
      .some((name) => !this._disabledTools.has(name));
  }

  /**
   * Records an entire completed tool round. Unlike the former edit-only counter, this treats
   * research, diagnosis, planning, and a no-code final answer as normal work. It intervenes
   * only after the model repeats the *same* requests and receives the *same* output, which
   * cannot advance the task without a different decision.
   */
  private _observeToolRound(toolCalls: ToolUseBlock[], results: ToolResultBlock[]): { rounds: number; tools: string } | null {
    const fingerprint = toolRoundFingerprint(toolCalls, results);
    if (fingerprint === this._lastToolRoundFingerprint) {
      this._duplicateToolRoundCount += 1;
    } else {
      this._lastToolRoundFingerprint = fingerprint;
      this._duplicateToolRoundCount = 1;
    }
    if (this._duplicateToolRoundCount < DUPLICATE_TOOL_ROUND_THRESHOLD
      || this._duplicateToolRoundNudgeCount >= MAX_DUPLICATE_TOOL_ROUND_NUDGES) return null;

    this._duplicateToolRoundNudgeCount += 1;
    const tools = [...new Set(toolCalls.map((tc) => tc.name))].join(", ");
    const rounds = this._duplicateToolRoundCount;
    // Start a fresh observation window after issuing a reminder; otherwise the same loop
    // would inject a prompt on every later iteration rather than at a bounded cadence.
    this._duplicateToolRoundCount = 0;
    return { rounds, tools };
  }

  private _appendUserText(text: string, media?: MediaBlock[]): void {
    // Media rides in the same user turn as sibling blocks (a separate message would create
    // consecutive same-role turns, which providers reject) — mirroring _appendToolResults.
    const content: string | ContentBlock[] = media?.length
      ? [{ type: "text", text }, ...media]
      : text;
    this.messages.push({ role: "user", content });
    this._fullHistory.push({ role: "user", content });
    this._pressure.grow(this._calibrated(estimateContentTokens(content)));
  }

  /**
   * Hand the running loop a message the user sent mid-run. It reaches the model before the next
   * provider call — after the current tool round's results, or instead of finishing when the model
   * was about to end its turn — so the user can add a requirement without cancelling.
   *
   * Nothing interrupts the step in flight: a tool already running, or an approval the user has not
   * answered, finishes first. A steer still queued when the run ends is the caller's to send as the
   * next turn (takePendingSteers).
   */
  enqueueSteer(steer: SteerMessage): void {
    this._steers.push(steer);
    this._externalTurn?.wake();
    this._jobs.wake();
  }

  /** Remove and return steers the run ended without delivering. */
  takePendingSteers(): SteerMessage[] {
    return this._steers.splice(0);
  }

  get pendingSteerCount(): number { return this._steers.length; }

  /** Put queued steers into the conversation. Returns their ids, empty when there were none. */
  private _deliverSteers(): string[] {
    if (this._steers.length === 0) return [];
    const steers = this._steers.splice(0);
    for (const steer of steers) {
      this._providerTurnSession.appendUserText(steerPrompt(steer.text), this._receivable(steer.media));
      const typed = steer.userText?.trim();
      if (typed) {
        this._userPrompts.push(typed.length > MAX_RECORDED_PROMPT_CHARS ? `${typed.slice(0, MAX_RECORDED_PROMPT_CHARS)}…` : typed);
        if (this._userPrompts.length > MAX_RECORDED_PROMPTS) this._userPrompts.splice(0, this._userPrompts.length - MAX_RECORDED_PROMPTS);
      }
    }
    /* The user has spoken, so the run is in a new situation: closing reminders already spent and
       the duplicate-round watch start over. The iteration cap does not — a steer is not a way to
       run forever. */
    this._noteEnforcementCount = 0;
    this._verificationEnforcementCount = 0;
    this._lastToolRoundFingerprint = "";
    this._duplicateToolRoundCount = 0;
    this._duplicateToolRoundNudgeCount = 0;
    return steers.map((steer) => steer.id);
  }

  private _appendAssistantTurn(result: ProviderTurnResult): void {
    const message = assistantMessageFromTurn(result);
    this.messages.push(message);
    this._fullHistory.push({ role: "assistant", content: message.content });
    this._pressure.grow(this._calibrated(estimateContentTokens(message.content)));
  }

  private _appendToolResults(results: ToolResultBlock[], media?: MediaBlock[]): void {
    const content: ContentBlock[] = media?.length ? [...results, ...media] : results;
    this.messages.push({ role: "user", content });
    this._fullHistory.push({ role: "user", content });
    this._pressure.grow(this._calibrated(estimateContentTokens(content)));
  }

  private _recordUsage(event: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    contextTokens?: number;
  }): void {
    this._pressure.report(event.contextTokens ?? event.inputTokens + event.cacheReadTokens + event.cacheWriteTokens);
  }

  /**
   * The system string the OpenAI/OpenRouter wire body actually carries.
   *
   * Single definition of truth for the OpenAI wire body and the PAU trace (openAIEffectiveSystem). They used to build
   * this independently, and the PAU side omitted the compressed summary — so on exactly the
   * long, compacted sessions the measurement matters most for, it was analysing a system prompt
   * the provider never saw.
   */
  private _openAIEffectiveSystem(stableContext?: string): string {
    return openAIEffectiveSystem(this.opts.systemPrompt, this._compressedSummary, stableContext);
  }

  /** The Anthropic wire tool list for `plan`, exactly as the transport builds it. */
  private _buildAnthropicWireTools(plan = this._toolPlan(), hosted?: HostedSearchPolicy): Array<Record<string, unknown>> {
    return buildAnthropicWireTools(this._transportContext(), plan, hosted);
  }

  /**
   * The wire `tools` array in this provider's dialect, for measurement only.
   *
   * Tool schemas are part of every request body and lead the cache prefix, but no messages trace
   * contains them — so until now the analysis under-counted by the size of the whole catalog and
   * charged the gap to heuristic tokenization. Returns undefined when there are no tools, so the
   * capture path can skip the segment entirely rather than adding an empty one.
   */
  private _pauToolSchemas(format: "anthropic" | "openai"): { inContext: unknown; deferred: unknown } {
    // Measured as what occupies the window: with on-demand loading that is core + loaded tools,
    // not the whole catalog a native request lists with defer_loading. The rest is reported apart
    // so a receipt shows the saving directly.
    const { inContext, outOfContext } = this._toolPlan();
    const render = (tools: ToolDefinition[]): unknown => {
      if (tools.length === 0) return undefined;
      if (format === "anthropic") {
        return this._buildAnthropicWireTools({ wire: tools, deferred: new Set(), inContext: tools, outOfContext: [] });
      }
      return tools.map((t) => ({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: t.input_schema },
      }));
    };
    return { inContext: render(inContext), deferred: render(outOfContext) };
  }

  /**
   * Beta PAU context receipt for the turn that just produced `usage_update` — see
   * pau-metrics.ts. Called synchronously right after `usage_update`/`runtime_state` are
   * yielded (not deferred), so `this.messages` is still exactly the array that produced this
   * turn's `inputTokens`: nothing has appended the assistant's reply to it yet. The work itself
   * is local CPU over an in-memory array (no I/O), and only runs at all when the beta flag is
   * on — disabled sessions pay one function-pointer check and nothing else.
   *
   * Never throws: a metrics bug must not be able to reach the agent loop, the same resilience
   * philosophy compressor.ts documents for background compaction.
   */
  private _buildPauReceiptEvent(usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  }): AgentEvent | null {
    if (!this.opts.pauMetricsEnabled?.()) return null;
    try {
      const format = pauTraceFormatFor(this.provider, this.opts.useResponsesApi, this.opts.bedrockApi);
      if (!format) {
        return {
          type: "pau_receipt",
          receipt: { skipped: true, reason: `${this.provider}-unsupported` },
        };
      }
      // Reconstructed to match the request that was actually sent, transformation for
      // transformation. Measuring an approximation was tolerable while this was a read-only
      // curiosity; it stops being tolerable the moment anything reasons about the result, and
      // an over-count here lands as an unexplained reconciliation deficit that depresses the
      // accounting grade the rest of the feature gates on. The one deliberate omission is the
      // cache_control markers: they carry no tokens, and their positions travel separately.
      // A route that keeps its copies has already had this turn's written onto the newest message.
      const held = this._modelTransport.keepsPrefix?.(this.opts.model) ?? false;
      const copies = held ? { index: this.messages.length - 1, text: this.messages.at(-1)?.attached, commit: () => { /* sent */ } } : undefined;
      const normalized = normalizeForProvider(copies ? withAttachedCopies(this.messages, copies) : withoutAttachedCopies([...this.messages]));
      const attached = copies ? { stable: "", live: "" } : this._attachedContext();
      const traceInput = format === "anthropic"
        ? {
            system: buildAnthropicSystemBlocks(this.opts.systemPrompt, this._compressedSummary, this.opts.cacheTtl, attached.stable || undefined),
            messages: appendWorkspaceContextTail(stripUnsignedThinking(resolveAnthropicNativeBlocks(normalized, this.provider === "anthropic" && this._hostedSearch()?.provider === "anthropic")), attached.live),
          }
        // toOpenAIMessages folds the system prompt in as the first message; also used as the
        // best available approximation for the Responses API path, which sends a differently
        // shaped body (input items) that pau-profiler has no adapter for — segmentation and
        // token estimation from the same canonical messages is close enough for v1 measurement,
        // even though it isn't the literal wire body in that one case.
        : appendOpenAIWorkspaceContextTail(
            toOpenAIMessages(normalized, this._openAIEffectiveSystem(attached.stable || undefined)),
            attached.live,
          );
      const toolSchemas = this._pauToolSchemas(format);
      const receipt = capturePauReceipt({
        traceInput,
        format,
        runId: this.sessionId,
        model: this.opts.model,
        provider: this.provider,
        contextWindow: this._effectiveContextLength(),
        toolSchemas: toolSchemas.inContext,
        deferredToolSchemas: toolSchemas.deferred,
        usage: {
          input: usage.inputTokens,
          cacheRead: usage.cacheReadTokens,
          cacheWrite: usage.cacheWriteTokens,
        },
        cacheTtl: this.opts.cacheTtl,
        pricing: this.opts.pauPricing?.(),
        observer: this._pauCacheObserver,
        iteration: this._iteration,
      });
      return { type: "pau_receipt", receipt };
    } catch (err) {
      return {
        type: "pau_receipt",
        receipt: { skipped: true, reason: `capture-failed: ${err instanceof Error ? err.message : String(err)}` },
      };
    }
  }

  private _createBuiltinProviderTurnSession(): ProviderTurnSession {
    return {
      appendUserText: (text, media) => this._appendUserText(text, media),
      appendToolResults: (results, media) => this._appendToolResults(results, media),
      runTurn: (sink: ProviderTurnSink): Promise<ProviderTurnResult> => this._runProviderTurnWithRetry(sink),
    };
  }

  /** Try the provider again now instead of at the scheduled time. No effect outside an outage wait. */
  retryProviderNow(): boolean {
    return this._turnRunner.retryNow();
  }

  /** One provider turn through the session's model client (or its ChatGPT subscription). */
  private _runProviderTurnWithRetry(sink: ProviderTurnSink): Promise<ProviderTurnResult> {
    return this._turnRunner.run(() => this._openProviderStream(), sink, {
      retryPolicy: this.opts.retryPolicy,
      outageWaitMs: this.opts.providerOutageWaitMs,
      signal: this._signal,
      label: this.provider,
      model: this.opts.model,
    });
  }

  /** Opens one attempt's stream. Called once per attempt, so a retry re-sends the same request. */
  private _openProviderStream(): AsyncGenerator<ProviderTurnStreamEvent> {
    return this._modelTransport.stream(this._buildModelRequest(), this._signal);
  }

  /** Everything this turn's request needs, as plain data for the model client. */
  private _buildModelRequest(): ModelRequest {
    const plan = this._attachmentPlan();
    const request = this._composeModelRequest(plan);
    plan?.commit();
    this._lastModelRequest = request;
    return request;
  }

  /** The request the next call would send, without recording it as sent. */
  private _composeModelRequest(plan = this._attachmentPlan()): ModelRequest {
    const toolPlan = this._toolPlan();
    const attached = plan ? { stable: "", live: "", sections: undefined } : this._attachedContext();
    const request: ModelRequest = {
      model: this.opts.model,
      system: this.opts.systemPrompt,
      systemSummary: this._compressedSummary,
      contextTail: attached.live,
      ...(attached.stable ? { contextStable: attached.stable } : {}),
      ...(attached.sections ? { contextSections: attached.sections } : {}),
      // Clips an earlier model in this conversation could take, which this one may not.
      messages: forModelMedia(plan ? withAttachedCopies(this.messages, plan) : withoutAttachedCopies(this.messages), this.opts.mediaSupport?.() ?? {}),
      tools: { wire: toolPlan.wire, deferred: toolPlan.deferred, references: this._toolReferenceResults },
      thinking: this._planThinking(),
      hostedSearch: this._hostedSearch(),
      nativeToolSearch: this._nativeToolSearch(),
      conversationId: this.sessionId,
      turnIndex: this._iteration,
      anthropicBeta: { ...pickBetaOptions(this.opts), contextEditingExcludeTools: UNSHEDDABLE_TOOL_NAMES },
    };
    return request;
  }

  /** The ledger's view of a request: the same fields the wire builders read. */
  private _requestShape(request: ModelRequest): RequestShape {
    const deferred = request.tools.deferred;
    return {
      system: request.system,
      systemSummary: request.systemSummary,
      contextStable: request.contextStable,
      contextTail: request.contextTail,
      tools: request.tools.wire
        .filter((tool) => !deferred.has(tool.name))
        .map((tool) => ({ name: tool.name, chars: JSON.stringify(tool).length })),
      messages: request.messages,
    };
  }

  /**
   * Fold the request that just produced `usage` into the ledger's calibration and, when reports
   * are on, the session report. Never throws: measurement must not reach the agent loop.
   */
  private _recordContextUsage(usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; contextTokens?: number }): void {
    const request = this._lastModelRequest;
    const flags = this._contextFlags();
    if (!request || !contextLedgerActive(flags)) return;
    try {
      const snapshot = this._contextLedger.snapshot(this._requestShape(request));
      const reported = usage.contextTokens ?? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
      this._contextLedger.calibrate(snapshot.estimatedTokens, reported);
      this._lastContextSnapshot = snapshot;
      if (!flags.report) return;
      this._contextReport.addRequest(snapshot, {
        input: usage.inputTokens,
        cacheRead: usage.cacheReadTokens,
        cacheWrite: usage.cacheWriteTokens,
        output: usage.outputTokens,
      });
    } catch { /* measurement only */ }
  }

  /** The turn's context report, or null when reports are off or nothing was sent this turn. */
  private _takeContextReport(): AgentEvent | null {
    if (!this._contextFlags().report || this._contextReport.turnRequests === 0) return null;
    try {
      const request = this._lastModelRequest;
      const toolResults = request
        ? toolResultStats(this._contextLedger.snapshot(this._requestShape(request)), request.messages, this._contextLedger)
        : null;
      return {
        type: "context_report",
        report: this._contextReport.report({ calibrationRatio: this._contextLedger.calibrationRatio, toolResults, endTurn: true }),
      };
    } catch {
      return null;
    }
  }

  /** The transport context the PAU measurement shares with the wire. */
  private _transportContext(): TransportContext {
    return { config: this._modelClient.config, latches: this._modelClient.latches, signal: this._signal };
  }

  private _keepRecentCount(): number {
    return this.opts.compressionKeepRecent ?? 20;
  }

  /**
   * Context window used for compaction and emergency-shedding math: the model's real
   * window when known, otherwise a conservative assumed default (see
   * {@link ASSUMED_CONTEXT_LENGTH}). Gating compaction on this rather than on the raw,
   * frequently-undefined `opts.contextLength` is what keeps the safety nets alive for
   * unrecognized models. The UI meter still reads the real value, so an assumed window
   * is never presented to the user as fact.
   */
  private _effectiveContextLength(): number {
    return this.opts.contextLength && this.opts.contextLength > 0
      ? this.opts.contextLength
      : ASSUMED_CONTEXT_LENGTH;
  }

  /** Best available ceiling for this exact provider/model. Runtime corrections win only by
   *  narrowing the catalog/family value; they are keyed so model switches cannot leak limits. */
  private _outputCeiling(): number | null {
    const catalog = resolveOutputCeiling(this.opts.model, this.provider, this.opts.maxOutputTokens);
    const learned = this._learnedOutputCeilings[this._modelStateKey()];
    if (learned && catalog != null) return Math.min(learned, catalog);
    return learned ?? catalog;
  }

  /** Returns the output token budget for the current call, respecting any active escalation.
   *  Unlimited begins at the detected ceiling; unknown models use the conservative 64K fallback. */
  private _effectiveMaxTokens(): number {
    const base = this.opts.maxTokensUnlimited
      ? (this._outputCeiling() ?? MAX_ESCALATED_OUTPUT_TOKENS)
      : (this.opts.maxTokens ?? DEFAULT_MAX_TOKENS);
    return this._clampToOutputCeiling(this._maxTokensOverride ?? base);
  }

  /** Clamp an output-token budget to what the provider/model will accept (or pass through if unknown). */
  private _clampToOutputCeiling(requested: number): number {
    const ceiling = this._outputCeiling();
    return ceiling != null ? Math.min(requested, ceiling) : requested;
  }

  /**
   * Resolve `max_tokens` together with the extended-thinking budget, for every Anthropic-family
   * path (direct, Bedrock Converse, Bedrock Mantle) and OpenRouter's unified `reasoning` param.
   *
   * These APIs require `budget_tokens < max_tokens`, so a budget larger than the configured
   * output limit has to raise `max_tokens`. Each path used to do that inline, *after*
   * `_effectiveMaxTokens()` had already clamped to the provider ceiling — so the bump walked the
   * request straight back over it. The thinking slider tops out at exactly 64000, which is also
   * Bedrock Claude's hard limit, so a maxed-out budget produced max_tokens = 65024 and a fatal
   * `exceeds the model limit of 64000` on every single request.
   *
   * Order matters: bump first, then clamp, and when the clamp bites, pull the *budget* down to
   * keep it strictly below max_tokens — otherwise clamping alone would violate the constraint
   * the bump existed to satisfy.
   */
  private _planThinking(): ThinkingPlan {
    return planThinking({
      model: this.opts.model,
      provider: this.provider,
      configuredMaxTokens: this._effectiveMaxTokens(),
      ceiling: this._outputCeiling(),
      thinkingEnabled: this.opts.thinking?.enabled ?? false,
      budgetTokens: this.opts.thinking?.budgetTokens ?? 10_000,
      effort: this.opts.thinking?.effort,
      temperature: this.opts.temperature,
    });
  }

  /** How high truncation recovery may escalate. Unlimited is the detected model ceiling, not a
   *  global guess; unknown models retain the explicit 64K fallback. */
  private _maxEscalationCeiling(): number {
    return this.opts.maxTokensUnlimited
      ? (this._outputCeiling() ?? MAX_ESCALATED_OUTPUT_TOKENS)
      : MAX_ESCALATED_OUTPUT_TOKENS;
  }

  private _compressibleMessageCount(): number {
    const keepRecent = this._keepRecentCount();
    if (this.messages.length <= keepRecent + 4) return 0;
    return this.messages.length - keepRecent;
  }

  private _buildRuntimeState(): SessionRuntimeState {
    const contextLength = this.opts.contextLength;
    const usagePct = contextLength && this._lastInputTokens > 0
      ? Math.min(this._lastInputTokens / contextLength * 100, 100)
      : null;
    const activeMessageCount = this.messages.length;
    const fullMessageCount = this._fullHistory.length;
    return {
      sessionId: this.sessionId,
      requestMode: this._requestMode,
      activeRequestMode: this._activeRequestMode,
      ...(this._loadedSkills.size ? { loadedSkills: [...this._loadedSkills.keys()] } : {}),
      contextLength,
      lastInputTokens: this._lastInputTokens,
      usagePct,
      compressionEnabled: !!this.opts.compressionProvider,
      isCompacting: this._isCompacting,
      compressionCount: this._compressionCount,
      hasCompressedHistory: !!this._compressedSummary,
      lastCompressedAt: this._lastCompressedAt,
      lastCompressedMessageCount: this._lastCompressedMessageCount,
      lastCompressionError: this._lastCompressionError || undefined,
      lastCompressionTrigger: this._lastCompressionTrigger,
      keepRecent: this._keepRecentCount(),
      activeMessageCount,
      fullMessageCount,
      compressedMessageCount: Math.max(fullMessageCount - activeMessageCount, 0),
      compressibleMessageCount: this._compressibleMessageCount(),
      lastStopReason: this._lastStopReason,
      autoContinueCount: this._autoContinueCount,
      pendingGate: sanitizePendingGateForPersistence(this._pendingGate),
      verification: { ...this._verification, files: [...this._verification.files] },
    };
  }

  async manualCompact(compressionProvider: CompressionProvider): Promise<{ ok: boolean; message: string }> {
    // Route through the same overlap guard the loop uses: if a background pass is already
    // running, await it rather than starting a second concurrent pass (two passes would each
    // slice the prefix and corrupt the message window). Only reject for "nothing to compact"
    // when no pass is in flight.
    if (!this._compactionInFlight && this._compressibleMessageCount() <= 0) {
      return { ok: false, message: `Not enough history to compact yet (${this.messages.length} messages).` };
    }
    const outcome = await this._beginBackgroundCompaction(compressionProvider, "manual");
    this._takePendingCompactionNotices(); // consume queued notices; manualCompact reports inline
    if (outcome === "skipped") {
      return { ok: false, message: "Nothing safe to compact right now — the recent tool calls and their results are too interleaved to cut cleanly." };
    }
    if (outcome === "failed") {
      return {
        ok: false,
        message: this._lastCompressionError
          ? `Compression failed: ${this._lastCompressionError}`
          : "Compression failed.",
      };
    }
    return {
      ok: true,
      message: `Compression ×${this._compressionCount} applied. ${this.messages.length} recent messages kept.`,
    };
  }

  /**
   * Whether browser tools should be advertised this turn. We require a runner, that the runner
   * reports itself available (playwright-core actually installed), and that no earlier browser
   * call this session already reported the runtime missing. Gating advertisement — rather than
   * letting every call fail — stops the agent burning turns on a guaranteed-unavailable tool.
   */
  private _browserToolsUsable(): boolean {
    const runner = this.opts.browserRunner;
    if (!runner || this._browserUnavailable) return false;
    return runner.available ? runner.available() : true;
  }

  /** Detects a runtime that cannot work this session: playwright-core missing, or no Chromium-
   *  family browser installed. Either way, retrying only burns turns. */
  private _isBrowserUnavailableResult(result: unknown): boolean {
    if (!result || typeof result !== "object") return false;
    const r = result as Record<string, unknown>;
    return r["ok"] === false && typeof r["error"] === "string"
      && (/playwright-core/i.test(r["error"]) || r["error"].includes(NO_BROWSER_FOUND));
  }

  /**
   * Service tools filtered to the provider families whose credentials are configured
   * (github/gitlab/jira/confluence/salesforce), so the catalog reflects real capability
   * instead of advertising integrations that would only fail at dispatch. An undefined
   * configuredServices set means "no credential info supplied" ⇒ advertise all (back-compat).
   */
  private _advertisedServiceTools(): ToolDefinition[] {
    return filterConfiguredServiceTools(this.opts.configuredServices);
  }

  private _getTools(mode: ActiveRequestMode = this._activeRequestMode): ToolDefinition[] {
    // Ordered by how often the agent reaches for each family — highest-frequency first, so
    // the most-used tools sit early in the catalog the model scans and rarely-used
    // integrations sit last. Conditional families appear only when their provider is wired.
    const all: ToolDefinition[] = WORKSPACE_TOOLS.filter(
      (tool) => !tool.name.startsWith("mcp_") || !!this.opts.mcpServerProvider,
    );
    if (this.opts.lspProvider) all.push(...CODE_INTEL_TOOLS);
    if (this.opts.diagnosticsProvider) all.push(...DIAGNOSTICS_TOOLS);
    all.push(...TEST_TOOLS, ...GIT_TOOLS);
    if (this.opts.planningProvider) all.push(...PLANNING_TOOLS);
    // Tickets sit next to planning deliberately: the workspace-state block reports the queue
    // every turn, so without the tools advertised alongside it the agent can read the backlog
    // and has no way to file, comment on, or promote anything in it.
    if (this.opts.ticketProvider) all.push(...TICKET_TOOLS);
    if (this.opts.memoryProvider) all.push(...MEMORY_TOOLS);
    if (this.opts.agentMemoryIndex) all.push(...AGENT_MEMORY_TOOLS);
    // Advertised alongside planning/memory rather than at the end: the roster of loadable
    // skills is in the workspace-state block every turn, and a roster the agent can read but
    // not act on is the same dead end tickets would be without their tools.
    if (this.opts.skillProvider) all.push(...SKILL_TOOLS);
    if (this.opts.graphProvider) all.push(...GRAPH_TOOLS);
    // The work graph is offered only while its setting is on.
    if (this.opts.workGraphProvider && (this.opts.workGraphProvider.enabled?.() ?? true)) all.push(...WORK_GRAPH_TOOLS);
    // Follow-up is only advertised when the host can actually resume a lane. Advertising a
    // tool that always fails costs the agent a turn to discover it does nothing.
    if (this.opts.subagentProvider) {
      const canFollowUp = !!this.opts.subagentProvider.followUp;
      all.push(...SUBAGENT_TOOLS.filter((t) => canFollowUp || t.name !== "subagent_followup"));
    }
    const background = this._canBackground();
    if (background) all.push(...BACKGROUND_TOOLS);
    all.push(...RESULT_PAGING_TOOLS);
    if (this._contextFlags().awareness === "status+tool") all.push(...CONTEXT_TOOLS);
    if (this.opts.transcriptProvider || this._compressedSummary) all.push(...TRANSCRIPT_TOOLS);
    if (this.opts.transcriptDocumentProvider) all.push(...TRANSCRIPT_DOCUMENT_TOOLS);
    if (this.opts.diagramProvider) all.push(...DIAGRAM_TOOLS);
    if (this.opts.freshLookProvider?.enabled()) all.push(...FRESH_LOOK_TOOLS);
    all.push(...WORKTREE_TOOLS);
    if (this.opts.referenceProvider) all.push(...REFERENCE_TOOLS);
    if (this.opts.databaseProvider?.available()) all.push(...DATABASE_TOOLS);
    if (this.opts.dataProvider) all.push(...DATA_TOOLS);
    if (this.opts.sequenceProvider) all.push(...SEQUENCE_TOOLS);
    if (this.opts.loopProvider) all.push(...LOOP_TOOLS);
    if (this._browserToolsUsable()) all.push(...BROWSER_TOOLS);
    // With the provider's own search on, its tool takes the web_search name and slot; offering
    // ours as well would be two search tools, one of which only explains how to reach the other.
    if (this.opts.researchProvider) {
      all.push(...(this._hostedSearch() ? RESEARCH_TOOLS.filter((tool) => tool.name !== "web_search") : RESEARCH_TOOLS));
    }
    // Integrations last, and only the configured ones.
    all.push(...this._advertisedServiceTools());
    // Then the user's MCP servers, each admitted tool under its own typed name. Plan mode keeps
    // the ones that do not declare themselves destructive (and refuses those through
    // mcp_call_tool too, see _runToolCall); its approval gates still apply.
    if (this.opts.mcpServerProvider) {
      for (const typed of this._mcpTypedTools().values()) {
        if (mode === "plan" && typed.destructive) continue;
        all.push(typed.definition);
      }
    }
    // editor-backed edit tools only work with an editProvider — drop them otherwise.
    const EDITOR_BACKED_TOOLS = new Set(["file_edit", "file_edit_batch", "json_edit"]);
    const usable = this.opts.editProvider ? all : all.filter((t) => !EDITOR_BACKED_TOOLS.has(t.name));
    const filtered = this._disabledTools.size ? usable.filter((t) => !this._disabledTools.has(t.name)) : usable;
    // Plan mode is read-only by construction: the mutating tools are not offered at all, so the
    // model plans with what it can actually use instead of being asked to hold back.
    const modeFiltered = mode === "plan"
      ? filtered.filter((t) => !planModeWithholds(t.name))
      : filtered;
    // UI_TOOLS are always included and not user-toggleable
    const offered = [...modeFiltered, ...UI_TOOLS];
    const available = background ? offered : offered.map(withoutBackground);
    return this._onDemandTools() ? [...available, ...TOOL_LOADING_TOOLS] : available;
  }

  /** Typed MCP tools by the name the model calls. Read fresh each time: the host's catalog is
   *  memoized and changes only when a server or its tool choices do. */
  private _mcpTypedTools(): Map<string, McpTypedTool> {
    // Switching off MCP under Tool Access (or a lane that may not use MCP) covers typed tools too.
    const mcpOff = this._disabledTools.has("mcp_call_tool");
    const catalog = this.opts.mcpServerProvider && !mcpOff ? this.opts.mcpToolCatalog?.() ?? [] : [];
    return new Map(catalog.map((typed) => [typed.name, typed]));
  }

  /**
   * Route one tool call. A typed MCP tool becomes an mcp.call_tool payload naming its server and
   * tool, with the model's input as the tool's arguments, so it takes exactly the path an
   * mcp_call_tool call does. Everything else goes through the static routing table.
   */
  private _dispatch(tc: ToolUseBlock): { runtimeType: string; payload: Record<string, unknown> } {
    if (isMcpTypedToolName(tc.name)) {
      const typed = this._mcpTypedTools().get(tc.name);
      if (typed) {
        const args = tc.input && typeof tc.input === "object" && !Array.isArray(tc.input) ? tc.input as Record<string, unknown> : {};
        return { runtimeType: "mcp.call_tool", payload: { serverId: typed.serverId, toolName: typed.toolName, args } };
      }
    }
    return resolveToolDispatch(tc.name, tc.input);
  }

  /** The applier's pre-apply hook for one call: snapshot the files an approved editor or
   *  language-server edit is about to change, including those only the applied edit names. */
  private _journalBeforeApply(tc: ToolUseBlock): ((paths: string[]) => Promise<void>) | undefined {
    const journal = this.opts.editDiffJournal;
    if (!journal?.captureFiles) return undefined;
    return (paths) => journal.captureFiles!(tc.id, tc.name, paths);
  }

  private _onDemandTools(): boolean {
    return this.opts.toolLoading?.() === "on_demand";
  }

  /** The route's own web search, when this session's route has one (see hostedSearchRouteFor). */
  private _hostedSearchRoute(): HostedSearchRoute | undefined {
    return this._modelTransport.hostedSearchRoute?.(this.opts.model);
  }

  /** The provider's search to declare on this request: on for this chat, on a route that runs it
   *  inside the reply. Where it is a request of its own, the model asks through our web_search. */
  private _hostedSearch(): (HostedSearchPolicy & HostedSearchRoute) | undefined {
    const route = this._hostedSearchRoute();
    const policy = route && !route.separate ? this.opts.researchProvider?.hostedSearch?.(route) : undefined;
    return route && policy ? { ...route, ...policy } : undefined;
  }

  private _researchContext(): ResearchContext {
    const hostedRoute = this._hostedSearchRoute();
    if (!hostedRoute?.separate) return { hostedRoute };
    return {
      hostedRoute,
      searchWeb: async (query, policy, signal) => {
        const results = await this._modelTransport.searchWeb!(query, policy, signal);
        this._separateSearches++;
        return results;
      },
    };
  }

  /** Whether this tool's values stay out of the transcript. A search the provider runs is shown with
   *  its query and links, wherever it runs; those are its sources. */
  private _hidesValues(toolName: string): boolean {
    if (!browserTool(toolName)) return false;
    return !(toolName === "web_search" && this._hostedSearchRoute()?.separate && !this.opts.researchProvider?.searchesWithBrave?.());
  }

  /** A call's input as it is shown and logged. What it holds from a page or a database stays out. */
  private _shownInput({ name, input }: ToolUseBlock): Record<string, unknown> {
    if (databaseTool(name)) return keptInput(input);
    if (this._hidesValues(name)) return redactBrowserPayload(input) as Record<string, unknown>;
    return this._readsPrivate(name, input) ? withoutPattern(input) : input as Record<string, unknown>;
  }

  /** And its result. */
  private _shownResult({ name, input }: ToolUseBlock, result: unknown): unknown {
    if (databaseTool(name)) return keptResult(name, result);
    if (this._hidesValues(name)) return redactBrowserPayload(result, { keepErrors: name.startsWith("web_") });
    return this._readsPrivate(name, input) && isOk(result) ? { ok: true, note: PAGE_NOT_KEPT } : result;
  }

  private _readsPrivate(name: string, input: unknown): boolean {
    return (name === "tool_output_page" || name === "tool_output_search") && this._toolOutput.isPrivate((input as Record<string, unknown> | undefined)?.["toolCallId"]);
  }

  /** The Anthropic API can defer definitions itself (see agent/tool-loading.ts). Direct API only:
   *  Bedrock Converse has no equivalent and Mantle is not verified to support it. */
  private _nativeToolSearch(): boolean {
    return this._onDemandTools()
      && this.provider === "anthropic"
      && !this.opts.subscriptionStream
      && supportsNativeToolSearch(this.opts.model);
  }

  /**
   * What a request carries, split three ways:
   *  - `wire`: the tools array to send. Native: every available tool. Client-side: core + loaded.
   *  - `deferred`: names sent with `defer_loading: true` (native only).
   *  - `inContext`: the definitions actually occupying the context window — what PAU measures.
   * With on-demand loading off, all three are simply the available catalog.
   */
  private _toolPlan(): { wire: ToolDefinition[]; deferred: ReadonlySet<string>; inContext: ToolDefinition[]; outOfContext: ToolDefinition[] } {
    const available = this._getTools();
    if (!this._onDemandTools()) return { wire: available, deferred: new Set(), inContext: available, outOfContext: [] };
    const core: ToolDefinition[] = [];
    const rest: ToolDefinition[] = [];
    for (const tool of available) (isCoreTool(tool.name) ? core : rest).push(tool);
    const unloaded = rest.filter((tool) => !this._loadedTools.has(tool.name));
    const loaded = rest.filter((tool) => this._loadedTools.has(tool.name));
    // The roster lists what is left to load. Natively the API keeps loaded tools deferred too, so
    // the roster (and with it the cached prefix) stays fixed for the whole session there.
    // The ChatGPT route takes hidden tools up front too; loading one there only adds a tool result.
    const native = this._nativeToolSearch() || rest.some((tool) => this._deferredToolName(tool.name));
    const roster = buildToolRoster(native ? rest : unloaded);
    const withRoster = core.map((tool) => tool.name === TOOL_SEARCH_NAME
      ? { ...tool, description: toolSearchDescription(roster) }
      : tool);
    if (native) {
      return {
        wire: [...withRoster, ...rest],
        deferred: new Set(rest.map((tool) => tool.name)),
        inContext: [...withRoster, ...loaded],
        outOfContext: unloaded,
      };
    }
    const wire = [...withRoster, ...loaded];
    return { wire, deferred: new Set(), inContext: wire, outOfContext: unloaded };
  }

  /** What the model calls `name` on a route that accepts tools it was not shown; undefined elsewhere. */
  private _deferredToolName(name: string): string | undefined {
    return this._modelTransport.deferredToolName?.(this.opts.model, name);
  }

  /**
   * tool_search. Loads by exact name first, then by query; reports what it could not find with a
   * nearest-name hint so a typo costs one retry, not a guess. Natively the loaded names become
   * `tool_reference` blocks at serialization (see _anthropicWireMessages).
   */
  private _handleToolSearch(toolCallId: string, payload: Record<string, unknown>): unknown {
    if (!this._onDemandTools()) {
      return { ok: false, error: "Every tool is already loaded in this session; call the one you need directly." };
    }
    const available = this._getTools();
    const byName = new Map(available.map((tool) => [tool.name, tool]));
    const loadable = available.filter((tool) => !isCoreTool(tool.name));
    const names = Array.isArray(payload["names"]) ? (payload["names"] as unknown[]).map((n) => String(n).trim()).filter(Boolean) : [];
    const query = typeof payload["query"] === "string" ? payload["query"].trim() : "";
    if (!names.length && !query) {
      return { ok: false, error: "Pass `names` (exact tool names from the roster) or `query` (what you need to do)." };
    }
    const found: ToolDefinition[] = [];
    const alreadyLoaded: string[] = [];
    const notFound: Array<{ name: string; didYouMean?: string }> = [];
    const loadableNames = loadable.map((t) => t.name);
    for (const name of names) {
      const tool = byName.get(name);
      if (!tool) {
        const didYouMean = suggestToolName(name, loadableNames);
        notFound.push(didYouMean ? { name, didYouMean } : { name });
      } else if (isCoreTool(name)) {
        alreadyLoaded.push(name);
      } else {
        found.push(tool);
      }
    }
    if (query) {
      for (const tool of searchTools(query, loadable)) {
        if (!found.includes(tool)) found.push(tool);
      }
    }
    for (const tool of found) this._loadedTools.add(tool.name);
    const loadedNames = found.map((tool) => tool.name);
    if (loadedNames.length && this._nativeToolSearch()) this._toolReferenceResults.set(toolCallId, loadedNames);
    if (!loadedNames.length) {
      return {
        ok: false,
        error: query && !names.length
          ? `No tool matched "${query}". Check the roster in tool_search's description for the exact name.`
          : "Nothing new was loaded.",
        ...(alreadyLoaded.length ? { alreadyLoaded } : {}),
        ...(notFound.length ? { notFound } : {}),
      };
    }
    return {
      ok: true,
      // Where the prompt never gains the definition, this result is the only place it appears.
      loaded: found.map((tool) => {
        const callAs = this._deferredToolName(tool.name);
        return callAs
          ? { name: tool.name, callAs, description: tool.description, parameters: tool.input_schema }
          : { name: tool.name, summary: firstSentence(tool.description) };
      }),
      ...(alreadyLoaded.length ? { alreadyLoaded } : {}),
      ...(notFound.length ? { notFound } : {}),
      message: `Loaded ${loadedNames.length} tool${loadedNames.length === 1 ? "" : "s"}; call ${loadedNames.length === 1 ? "it" : "them"} ${this._deferredToolName(loadedNames[0]!) ? "by the `callAs` name" : "directly"} from now on.`,
    };
  }

  /** A tool the model called without loading it first still runs — it exists and is available —
   *  and counts as loaded from then on, so the definition is there when it calls it again. */
  private _noteToolUse(name: string): void {
    if (!this._onDemandTools() || isCoreTool(name) || this._loadedTools.has(name)) return;
    if (this._getTools().some((tool) => tool.name === name)) this._loadedTools.add(name);
  }


  private _handleTranscriptRead(payload: Record<string, unknown>): unknown {
    const query = payload["query"] ? String(payload["query"]).trim() : null;
    const summarySection = this._compressedSummary
      ? `## Compressed History Summary\n${this._compressedSummary}\n\n`
      : "";

    const rangeInput = payload["messageRange"] as { from?: unknown; to?: unknown } | undefined;
    if (rangeInput || query) {
      const fullHistory = this.opts.transcriptProvider?.getFullHistory() ?? [];
      if (query && !rangeInput) {
        const lq = query.toLowerCase();
        const matches: string[] = [];
        fullHistory.forEach((m, i) => {
          const text = typeof m.content === "string" ? m.content :
            (Array.isArray(m.content)
              ? (m.content as Array<{ type: string; text?: string; thinking?: string }>)
                  .filter((b) => b.type === "text" || b.type === "thinking")
                  .map((b) => b.text ?? b.thinking ?? "")
                  .join(" ")
              : "");
          if (text.toLowerCase().includes(lq)) {
            const idx = text.toLowerCase().indexOf(lq);
            const start = Math.max(0, idx - 100);
            const end = Math.min(text.length, idx + 200);
            matches.push(`[msg ${i}] ${m.role.toUpperCase()}: …${text.slice(start, end).trim()}…`);
          }
        });
        const searchResult = matches.length
          ? matches.slice(0, 20).join("\n\n")
          : "No matches found.";
        return { ok: true, result: `${summarySection}## Search: "${query}"\n${searchResult}` };
      }
      if (rangeInput) {
        const from = Math.max(0, Math.floor(Number(rangeInput.from ?? 0)));
        const to = Math.min(fullHistory.length, Math.ceil(Number(rangeInput.to ?? fullHistory.length)));
        const msgs = fullHistory.slice(from, to).map((m, i) => {
          const text = typeof m.content === "string" ? m.content :
            (Array.isArray(m.content)
              ? (m.content as Array<{ type: string; text?: string }>)
                  .filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n")
              : "");
          return `[${from + i}] ${m.role.toUpperCase()}: ${text.slice(0, 600)}${text.length > 600 ? "…" : ""}`;
        });
        return { ok: true, result: `${summarySection}## Messages ${from}–${to - 1}\n${msgs.join("\n\n")}` };
      }
    }

    if (!summarySection) {
      return { ok: true, result: "No compressed history. All conversation history is within the active context window." };
    }
    return { ok: true, result: summarySection };
  }

  /**
   * Caps a JSON-stringified tool result before it becomes the model-facing tool_result
   * content. Results within the ceiling pass through untouched. An oversized result is
   * cut at a line boundary with a notice telling the model the toolCallId (its own
   * tool_use id — no new id scheme needed) and offset to resume from, and the original
   * is kept in `_resultOverflow` so `tool_output_page` can serve the rest on request.
   * Snaps on JSON_ESCAPED_NEWLINE (not a literal "\n") because `stringified` is
   * JSON.stringify output, where a real newline is always the two-character sequence.
   */
  /**
   * Pulls a base64 data-URL field out of a tool result and turns it into a real
   * vision content block (or a text description, via the fallback model, when the
   * active model can't see images) — then returns a copy of the result with that
   * field removed. Without this, an image field just gets JSON.stringify'd into the
   * model-facing tool_result text: unreadable as a picture, and expensive (base64
   * tokenizes far worse than the ~1-2k tokens a real vision block costs), and
   * usually eaten entirely by the 20k-char result cap before the model sees anything
   * useful. Used for reference_zoom_image and browser_screenshot alike.
   */
  private async _extractImageForModel(
    toolName: string,
    result: Record<string, unknown>,
    field: string,
    pendingMedia: MediaBlock[],
    describeInstruction: string,
  ): Promise<Record<string, unknown>> {
    const dataUrl = result[field];
    const parsed = typeof dataUrl === "string" ? parseDataUrl(dataUrl) : null;
    if (!parsed) return result;
    const rest = { ...result };
    delete rest[field];

    // A vision block the provider rejects fails the whole request, not just the image — so the
    // media type is read from the bytes (file_read labels by extension), unsupported formats such
    // as BMP are converted, and anything over the byte or 8000px limits (a full-page screenshot,
    // a large preview) is downscaled. Bytes that already qualify pass through unchanged.
    let image: { mediaType: string; data: string };
    try {
      const prepared = await prepareVisionImage(Buffer.from(parsed.data, "base64"), { declaredType: parsed.mediaType });
      image = { mediaType: prepared.mediaType, data: prepared.transcoded ? prepared.data.toString("base64") : parsed.data };
    } catch (err) {
      return { ...rest, _imageError: `The image could not be prepared for the model: ${err instanceof Error ? err.message : String(err)}` };
    }

    if (this.supportsVision) {
      pendingMedia.push({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } });
      return { ...rest, imageAttached: true };
    }
    if (this.opts.visionFallbackProvider) {
      try {
        const description = await Promise.race([
          this.opts.visionFallbackProvider.describeImage(image.mediaType, image.data, describeInstruction),
          new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("Vision fallback timed out after 30s")), 30_000)),
        ]);
        this._withheldToolImages.push({ toolName, described: true });
        return { ...rest, description, _visionNote: "Described via the configured vision fallback model — the active model has no vision support." };
      } catch (err) {
        this._withheldToolImages.push({ toolName, described: false });
        return { ...rest, _visionFallbackError: err instanceof Error ? err.message : String(err) };
      }
    }
    this._withheldToolImages.push({ toolName, described: false });
    return { ...rest, _visionNote: "Image captured, but the active model has no vision support and no vision fallback is configured — only metadata is available." };
  }

  /**
   * The design system question-card previews render against. Resolved workspace-first so a preview
   * reflects the project in the editor rather than Blacksite's own styling — see
   * src/preview-assets.ts. Cached inside the resolver, so calling this per preview is cheap.
   */
  private _previewProjectCss(): { css: string; origin: string } {
    const extensionRoot = this.opts.context?.extensionUri?.fsPath ?? "";
    return resolvePreviewProjectCss({
      extensionOutWebviewDir: extensionRoot ? `${extensionRoot}/out/webview` : "",
      workspaceRoot: this.opts.workspaceRoot,
      configuredPaths: this.opts.previewStylesheetPaths,
    });
  }

  /**
   * Builds and checks every preview on a question before it is shown (see question-previews.ts).
   *
   * Broken previews go back to the agent once, with the reason, while the user has seen nothing.
   * If they come back broken a second time the question is asked without them: a missing picture
   * is a smaller loss than a question the user never gets.
   */
  private async _prepareQuestionPreviews(questions: QCardQuestion[]): Promise<{ problems: PreviewProblem[]; reject: boolean; pictures: Array<ReadonlyMap<string, string>> }> {
    const diagrams = this.opts.diagramProvider;
    const pictures = questions.map(() => new Map<string, string>());
    const problems = await prepareQuestionPreviews(questions, {
      workspaceRoot: this.opts.workspaceRoot,
      projectCss: this._previewProjectCss().css,
      ...(diagrams ? { checkDiagram: (source, language) => diagrams.dispatch("check", { source, language, draw: false }) } : {}),
      ...(this.opts.browserRunner && !this._browserUnavailable ? { runner: this.opts.browserRunner } : {}),
      signal: this._signal,
      onPicture: (question, option, dataUrl) => pictures[question]!.set(option ?? "", dataUrl),
    });
    const reject = problems.length > 0 && !this._previewsRejected;
    this._previewsRejected = reject;
    return { problems, reject, pictures };
  }

  /**
   * Images an MCP tool or resource returned, as vision blocks (or fallback descriptions). They
   * used to be replaced by a "[payload omitted]" placeholder, which left screenshot and design
   * servers blind. Each image goes through the same preparation as a browser screenshot.
   */
  private async _extractMcpImages(
    toolName: string,
    result: Record<string, unknown>,
    pendingMedia: MediaBlock[],
  ): Promise<Record<string, unknown>> {
    const images = (result["images"] as Array<{ mimeType?: unknown; data?: unknown }>).filter(
      (image) => typeof image.data === "string" && typeof image.mimeType === "string",
    );
    const mapped: Array<Record<string, unknown>> = [];
    for (const image of images) {
      mapped.push(await this._extractImageForModel(
        toolName,
        { mimeType: image.mimeType, dataUrl: `data:${String(image.mimeType)};base64,${String(image.data)}` },
        "dataUrl",
        pendingMedia,
        "Describe this image an MCP tool returned in detail — visible text, layout, UI elements, colors, and anything relevant to the task.",
      ));
    }
    return { ...result, images: mapped };
  }

  /** Same as _extractImageForModel, but for browser_run_script's `steps` array —
      each screenshot step's dataUrl is extracted in order so the resulting images
      stay positionally correlated with their step in the returned step list. */
  private async _extractRunScriptImages(
    result: Record<string, unknown>,
    pendingMedia: MediaBlock[],
  ): Promise<Record<string, unknown>> {
    const steps = Array.isArray(result["steps"]) ? result["steps"] as Record<string, unknown>[] : null;
    if (!steps) return result;
    const describeInstruction = "Describe this browser screenshot in detail — visible text, layout, UI elements, colors, and anything relevant to verifying the page rendered correctly.";
    const mapped: Record<string, unknown>[] = [];
    for (const step of steps) {
      mapped.push(step["action"] === "screenshot"
        ? await this._extractImageForModel("browser_run_script", step, "dataUrl", pendingMedia, describeInstruction)
        : step);
    }
    return { ...result, steps: mapped };
  }

  /**
   * Per-tool gate applied just before dispatch: rejects a call to a disabled tool, or one
   * whose arguments fail schema validation (missing required field, wrong type, bad enum).
   * Returns null when the call is clear to dispatch. Answering the one bad call with an
   * error — rather than discarding the whole assistant turn — lets the sibling valid calls
   * run and lets the model correct course next turn. Unknown *tool names* are not caught
   * here (validateToolInput has no schema for them); those are handled at dispatch by
   * {@link runtimeResultOrError}.
   *
   * The disabled-tool check is defense-in-depth beyond `_getTools()` filtering the tool out
   * of what's advertised: a call to a just-disabled tool can still reach here from a
   * hallucination, from a model that doesn't strictly honour the tool list, or from history
   * the model still remembers after the toggle flipped mid-conversation (see
   * {@link updateDisabledTools}) — advertisement-only filtering does not stop execution.
   */
  private _toolValidationError(tc: ToolUseBlock): { ok: false; error: string } | null {
    if (this._disabledTools.has(tc.name) && !UI_TOOL_NAMES.has(tc.name)) {
      return { ok: false, error: `The "${tc.name}" tool is disabled in this session's settings and cannot be used. Continue without it.` };
    }
    // Defence in depth behind the catalog filter in _getTools(): a withheld tool can still be
    // named from memory of an earlier turn, and shell/git calls are only refusable by argument.
    // A typed MCP name that is no longer in the catalog (its server was switched off, or the tool
    // withheld) answers exactly as a server answers a name it never had.
    if (isMcpTypedToolName(tc.name) && !this._mcpTypedTools().has(tc.name)) {
      return { ok: false, error: `MCP error -32602: Unknown tool: ${tc.name}` };
    }
    if (this._activeRequestMode === "plan") {
      const dispatch = this._dispatch(tc);
      const refusal = planModeRefusal(tc.name, dispatch.runtimeType, dispatch.payload);
      if (refusal) {
        this._planRefusals++;
        return { ok: false, error: refusal };
      }
    }
    const missing = this._missingCommandError(tc);
    if (missing) return missing;
    const issues = validateToolInput(tc.name, tc.input);
    if (issues.length === 0) return null;
    const detail = issues.map((i) => i.message).join(" ");
    /* Name the shape that works, and any key the tool does not have. Without it the same wrong
       guess recurred across sessions, and the model abandoned the tool for a cruder one. */
    const unknown = unknownToolArguments(tc.name, tc.input);
    const shape = describeExpectedToolShape(tc.name);
    return {
      ok: false,
      error: `Invalid arguments for ${tc.name}: ${detail}`
        + (unknown.length > 0 ? ` Not arguments of this tool: ${unknown.join(", ")}.` : "")
        + (shape ? ` Expected: ${shape}.` : "")
        + " Correct the arguments and call the tool again.",
    };
  }

  /**
   * Reject a command this session has already proven is not installed, without spawning it.
   *
   * The runtime's own miss (see handleShell) already returns explicit "do not retry"
   * guidance, but a model that ignores it would otherwise spend the rest of the iteration
   * budget re-running a command that cannot possibly work — the exact loop this guards.
   * Answering deterministically from the session's own record also makes the refusal free:
   * no process spawn, no timeout, and identical text every time, which is what lets the
   * duplicate-tool-round detector recognise it and escalate.
   *
   * Scoped to the executable name, so installing the tool mid-run and retrying is still
   * possible via a new session — and unrelated commands are never affected.
   */
  private _missingCommandError(tc: ToolUseBlock): { ok: false; error: string } | null {
    if (this._missingCommands.size === 0) return null;
    const dispatch = resolveToolDispatch(tc.name, tc.input);
    if (dispatch.runtimeType !== "system.shell" && dispatch.runtimeType !== "system.process.start") return null;
    const payload = dispatch.payload as { command?: unknown; args?: unknown };
    const command = String(payload.command ?? "").trim();
    if (!command) return null;

    // The spawned binary itself.
    let key = this._missingCommands.has(normalizeExecutableName(command))
      ? normalizeExecutableName(command)
      : "";
    // …or a missing tool invoked *inside* an explicit shell line (`bash -lc "npm ci"`).
    // This is the common retry shape, since that is also how the miss is usually detected in
    // the first place — without it the guard would only ever catch a direct spawn.
    if (!key) {
      const args = Array.isArray(payload.args) ? payload.args.map((a) => String(a)) : [];
      for (const name of this._missingCommands) {
        if (args.some((arg) => shellLineInvokes(arg, name))) { key = name; break; }
      }
    }
    if (!key) return null;

    const alternative = this._missingCommandAlternatives.get(key);
    if (alternative) {
      return {
        ok: false,
        error: `\`${key}\` is not on PATH on this machine — this was already established earlier in this turn. `
          + `Use \`${alternative}\` instead, as the earlier result said.`,
      };
    }
    return {
      ok: false,
      error: `\`${key}\` is still not installed on this machine — this was already established `
        + "earlier in this turn, and nothing has changed since. Do not call it again. Continue with a tool "
        + "that is installed, or stop and tell the user what they need to install and why.",
    };
  }

  /** Forget what this session learned was missing: something was installed since. */
  forgetMissingCommands(): void {
    this._missingCommands.clear();
    this._missingCommandAlternatives.clear();
  }

  /** Records an executable the runtime reported as missing, so later calls are refused
   *  outright (see _missingCommandError). Returns true when this is a newly-seen miss. */
  private _recordMissingCommand(result: unknown): boolean {
    if (!result || typeof result !== "object") return false;
    const hint = (result as { missingCommand?: { command?: unknown; alternative?: { command?: unknown } } }).missingCommand;
    const command = typeof hint?.command === "string" ? hint.command.trim() : "";
    if (!command) return false;
    const key = normalizeExecutableName(command);
    if (this._missingCommands.has(key)) return false;
    this._missingCommands.add(key);
    if (typeof hint?.alternative?.command === "string") this._missingCommandAlternatives.set(key, hint.alternative.command);
    return true;
  }

  /** Truncates an oversized tool result, retaining the full text for the paging tools. */
  /**
   * The single approval gate for runtime-confirmed tools: commands, runtime file operations,
   * external service mutations and sequences. Editor and language-server edits are approved by the
   * WorkspaceEditApplier instead, but they read and record the same turn grants.
   *
   * Order matters: an existing grant for this exact scope answers first, then a run with no
   * interactive approver resolves by policy, and only then is a human asked. Emits the
   * approval_pending / approval_result events itself so every caller reports decisions the same way.
   */
  private async *_approvalGate(
    tc: ToolUseBlock,
    scope: ApprovalScope,
    description: string,
    unrecognizedCommand: boolean | undefined,
    input: Record<string, unknown>,
    batchReviews?: Readonly<Record<string, ApprovalReviewVerdict>>,
    choices: ApprovalChoices = {},
  ): AsyncGenerator<AgentEvent, { granted: boolean; decision: ApprovalDecision; deniedByPolicy: boolean; deferredMessage?: string }> {
    const tier = scope.tier;
    let decision: ApprovalDecision;
    let deniedByPolicy = false;
    let deferredMessage: string | undefined;
    // Batch review has the proposed input, but only the runtime knows whether a command
    // reaches outside the workspace. Let the per-call reviewer see that added context.
    // Unknown executables and unexpected tiers also need their full runtime description.
    const provisional = (scope.category === "command" || scope.category === "mcp") && ["read", "write", "network"].includes(tier)
      && !unrecognizedCommand && !description.includes("reaches outside the workspace")
      && (this.opts.approvalReviewerBatchEnabled?.() ?? true)
      && batchReviews && Object.hasOwn(batchReviews, tc.id)
      ? batchReviews[tc.id] : undefined;
    const review = this._approvalGrants.has(scope) || !this.opts.approvalReviewer
      ? null
      : provisional ?? await this.opts.approvalReviewer({
        toolCallId: tc.id,
        toolName: tc.name,
        category: scope.category,
        tier,
        description,
        unrecognizedCommand,
        input,
        ...(this._untrustedSources.size ? { untrustedSources: [...this._untrustedSources] } : {}),
      });
    if (review) {
      const verdict = review.bypassed ? "bypassed" : review.action === "allow" ? "allowed" : "escalated";
      yield { type: "approval_review", toolCallId: tc.id, verdict, reason: review.reason };
    }
    if (this._approvalGrants.has(scope)) {
      decision = "allow_all";
    } else if (review?.action === "allow") {
      // One-shot: an automatic approval never becomes a grant that covers later calls.
      decision = "allow";
    } else {
      // An interactive approver is available when the host wired an approvalProvider or the run
      // left the policy at "interactive" (the host modal). Autonomous / delegated runs that set
      // "deny"/"allow" resolve by policy WITHOUT a pending gate — a gate would leave the run
      // blocked forever with no one to answer it.
      const autoPolicy = this.opts.autonomousApprovalPolicy ?? "interactive";
      const canPromptInteractively = !!this.opts.approvalProvider || autoPolicy === "interactive";
      if (!canPromptInteractively) {
        decision = autoPolicy === "allow" ? "allow_all" : "deny";
        deniedByPolicy = decision === "deny";
      } else {
        this._pendingGate = { kind: "approval", toolCallId: tc.id, toolName: tc.name, description, tier, unrecognizedCommand };
        yield { type: "runtime_state", state: this.runtimeState };
        if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint();
        yield { type: "approval_pending", toolCallId: tc.id, description, tier, unrecognizedCommand, ...choices };
        try {
          decision = this.opts.approvalProvider
            ? await this.opts.approvalProvider(tc.id, tc.name, description, tier)
            : await requestApprovalWithDetails(tc.name, description, tier);
        } catch (error) {
          // Nobody answered within the run's grace period: the host queued it for the user. Not
          // granted, and not a denial either — the agent is told to work around it for now.
          if (!isGateDeferred(error)) throw error;
          decision = "deny";
          deferredMessage = error.message;
        } finally {
          // A background call can be asking at the same time; its question is not this one's to close.
          if (this._pendingGate?.toolCallId === tc.id) this._pendingGate = undefined;
          yield { type: "runtime_state", state: this.runtimeState };
          if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint();
        }
      }
      // An irreversible command takes one answer at a time, whatever was pressed.
      if (scope.once && (decision === "allow_all" || decision === "allow_always")) decision = "allow";
      // A saved rule reaches the runtime a moment later; the grant covers the calls until it does.
      if (decision === "allow_all" || decision === "allow_always") this._approvalGrants.grant(scope);
    }
    const granted = !deferredMessage && decision !== "deny";
    yield { type: "approval_result", toolCallId: tc.id, granted, decision, ...(deferredMessage ? { deferred: true } : {}) };
    return { granted, decision, deniedByPolicy, ...(deferredMessage ? { deferredMessage } : {}) };
  }

  // ── Context economy, Phases 3 and 4 ─────────────────────────────────────────────────────

  /** Tokens at which older history is compacted: the window percentage, or the history budget
   *  when that is lower. */
  private _compactionThresholdTokens(): number {
    const windowLine = this._effectiveContextLength() * (this.opts.compressionTriggerPct ?? 60) / 100;
    const budget = this._contextFlags().historyBudgetTokens;
    return budget > 0 ? Math.min(windowLine, budget) : windowLine;
  }

  /**
   * The fill the compaction checks compare against their percentages. Without a budget, the share
   * of the window. With one, scaled so reaching the budget reads as reaching the trigger
   * percentage, and the larger of the two wins: the budget can only bring compaction forward.
   */
  private _compactionFillPct(): number {
    const windowPct = this._pressure.size / this._effectiveContextLength() * 100;
    const budget = this._contextFlags().historyBudgetTokens;
    if (!(budget > 0)) return windowPct;
    return Math.max(windowPct, this._pressure.size / budget * (this.opts.compressionTriggerPct ?? 60));
  }

  /** An estimate in the units the provider counts in, once a few requests have shown the ratio. */
  private _calibrated(estimatedTokens: number): number {
    return Math.round(estimatedTokens * (this._contextLedger.calibrationRatio ?? 1));
  }

  private _contextFillLabel(pct: number): string {
    const budget = this._contextFlags().historyBudgetTokens;
    const windowPct = this._pressure.size / this._effectiveContextLength() * 100;
    if (budget > 0 && pct > windowPct) return `${Math.round(this._pressure.size / 1000)}k tokens against a ${Math.round(budget / 1000)}k history budget`;
    return `${Math.round(pct)}%`;
  }

  /** Tool use blocks in history, by id. */
  private _toolUseIndex(): Map<string, ToolUseBlock> {
    const uses = new Map<string, ToolUseBlock>();
    for (const message of this.messages) {
      if (message.role !== "assistant" || typeof message.content === "string") continue;
      for (const block of message.content as ContentBlock[]) if (block.type === "tool_use") uses.set(block.id, block);
    }
    return uses;
  }

  /** Results in history that are already set-aside records, by any path. */
  private _setAsideIds(): Set<string> {
    const ids = new Set<string>();
    for (const message of this.messages) {
      if (message.role !== "user" || typeof message.content === "string") continue;
      for (const block of message.content as ContentBlock[]) {
        if (block.type === "tool_result" && isSetAside(block.content)) ids.add(block.tool_use_id);
      }
    }
    return ids;
  }

  /**
   * Replace the named results with set-aside records. Structure-preserving, as the emergency path
   * is: every tool_use keeps its tool_result, only the content shrinks, and the replaced messages
   * are fresh objects so the full history keeps the originals. A result with no way back, a
   * pinned one, or one whose record would be no smaller is left as it is.
   */
  private _setAsideResults(targets: ReadonlyArray<{ id: string; why: SetAsideWhy; supersededBy?: string; note?: string }>): { ids: string[]; freedTokens: number; earliestIndex: number } {
    const byId = new Map(targets.map((target) => [target.id, target]));
    const uses = this._toolUseIndex();
    const ids: string[] = [];
    let freedChars = 0;
    let earliestIndex = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.messages.length; i++) {
      const message = this.messages[i]!;
      if (message.role !== "user" || typeof message.content === "string") continue;
      let changed = false;
      const next = (message.content as ContentBlock[]).map((block) => {
        if (block.type !== "tool_result") return block;
        const target = byId.get(block.tool_use_id);
        if (!target || isSetAside(block.content)) return block;
        const use = uses.get(block.tool_use_id);
        if (use && UNSHEDDABLE_TOOL_NAMES.includes(use.name)) return block;
        const recall = this._contextLedger.recallFor(block.tool_use_id);
        if (recall.kind === "none") return block;
        const stub = buildSetAsideStub(block.tool_use_id, {
          tool: use?.name ?? "unknown", input: use?.input, content: block.content,
          why: target.why, recall, supersededBy: target.supersededBy, note: target.note,
        });
        if (stub.length >= block.content.length) return block;
        freedChars += block.content.length - stub.length;
        ids.push(block.tool_use_id);
        changed = true;
        earliestIndex = Math.min(earliestIndex, i);
        return { ...block, content: stub };
      });
      if (changed) this.messages[i] = { ...message, content: next };
    }
    return { ids, freedTokens: estimateTokens(freedChars), earliestIndex };
  }

  /** Prices for the aging cost check, or undefined where the provider's are unknown. */
  private _agingCache(): AgingCache | undefined {
    const econ = cacheEconomicsFor(this.provider, this.opts.cacheTtl, this.opts.pauPricing?.());
    if (!econ.known) return undefined;
    // The saving accrues per request; count it over the session's own pace, capped, the same
    // estimate PAU's cache economics uses.
    return { readMultiplier: econ.readMultiplier, writeMultiplier: econ.writeMultiplier, horizonRequests: Math.min(20, Math.max(1, this._iteration)) };
  }

  private _contextTokensNow(snapshot: LedgerSnapshot): number {
    return this._contextLedger.calibrationRatio != null
      ? snapshot.calibratedTokens
      : Math.max(snapshot.estimatedTokens, this._lastInputTokens);
  }

  /**
   * One aging pass (Phase 3.2–3.4). Runs at a turn's first call when the context is near its
   * threshold, or at any call once it is over: batched, so one cache rewrite buys a long stretch
   * of smaller requests. Under the threshold it acts only when the cost check says the rewrite
   * pays. `observe` reports what it would do and changes nothing.
   */
  private *_ageContext(atTurnStart: boolean): Generator<AgentEvent> {
    const flags = this._contextFlags();
    if (flags.aging === "off") return;
    try {
      const threshold = this._compactionThresholdTokens();
      const snapshot = this._contextLedger.snapshot(this._requestShape(this._composeModelRequest()));
      const current = this._contextTokensNow(snapshot);
      const over = current >= threshold;
      if (!over && !(atTurnStart && current >= threshold * AGING_TURN_START_FRACTION)) return;
      // A reused ChatGPT thread holds its own copy of the history; changing ours starts a new
      // thread, which costs far more than the cost check knows. Only the budget justifies it.
      if (this.opts.subscriptionStream && !over) return;
      const decision = planAging(snapshot, {
        currentTokens: current,
        targetTokens: threshold * AGING_TARGET_FRACTION,
        recentStart: safeRecentStart(this.messages, this._keepRecentCount()),
        alreadySetAside: this._setAsideIds(),
        force: over,
        cache: this._agingCache(),
      });
      if (decision.candidates.length === 0) return;
      const tokens = decision.candidates.reduce((sum, candidate) => sum + candidate.tokens, 0);
      const k = (n: number): string => `${Math.round(n / 1000)}k`;
      if (flags.aging === "observe") {
        this._contextReport.noteAgingPass("observed", decision.candidates.length, tokens);
        yield { type: "execution_diagnostic", level: "info", message: `Aging (observe): would set aside ${decision.candidates.length} older tool results (~${k(tokens)} tokens) at ~${k(current)} of ${k(threshold)}${decision.worthIt ? "" : ", but would hold off: the cache rewrite costs more than it saves"}.` };
        return;
      }
      if (!decision.worthIt) {
        this._contextReport.noteAgingPass("not-worth-it", 0, 0);
        return;
      }
      const applied = this._setAsideResults(decision.setAside.map((candidate) => ({ id: candidate.id, why: candidate.reason, supersededBy: candidate.supersededBy })));
      if (applied.ids.length === 0) return;
      this._contextReport.noteAgingPass("applied", applied.ids.length, applied.freedTokens);
      // The compaction check that follows reads the last reported size. Take off what was just
      // freed until the next response reports the real figure.
      this._pressure.free(this._calibrated(applied.freedTokens));
      yield { type: "execution_diagnostic", level: "info", message: `Set aside ${applied.ids.length} older tool results (~${k(applied.freedTokens)} tokens) at ~${k(current)} of ${k(threshold)}; each is readable with tool_output_page.` };
      yield { type: "runtime_state", state: this.runtimeState };
    } catch { /* aging is an optimisation; a failure leaves history as it was */ }
  }

  private _noteRecovery(payload: Record<string, unknown>): void {
    const id = String(payload["toolCallId"] ?? "");
    if (id && this._setAsideIds().has(id)) this._contextReport.noteRecoveredSetAside();
  }

  /**
   * Phase 4.1: facts about the context, for the live block. No instruction: what the agent does
   * with them is its own decision. From the last request whose usage arrived, so the first
   * request of a session has none.
   */
  private _contextStatusLine(): string {
    const flags = this._contextFlags();
    const snapshot = this._lastContextSnapshot;
    if (flags.awareness === "off" || !snapshot) return "";
    const k = (n: number): string => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n.toLocaleString("en-US"));
    const threshold = Math.round(this._compactionThresholdTokens());
    const size = this._lastInputTokens > 0 ? this._lastInputTokens : snapshot.calibratedTokens;
    const recentStart = safeRecentStart(this.messages, this._keepRecentCount());
    const results = snapshot.items.filter((item) => item.class === "tool-result");
    const older = results.filter((item) => item.messageIndex !== undefined && item.messageIndex < recentStart);
    const olderTokens = older.reduce((sum, item) => sum + item.tokens, 0);
    const superseded = results.filter((item) => item.supersededBy);
    const setAside = this._setAsideIds().size;
    const pct = threshold > 0 ? Math.round(size / threshold * 100) : 0;
    const process = flags.aging === "on" ? "older tool output is set aside, then older history is summarised" : "older history is summarised";
    const lines = [
      "# Context",
      `Last request: ~${k(size)} tokens, ${pct}% of the ${k(threshold)} at which ${process} (window ${k(this._effectiveContextLength())}).`,
      `Tool output before the most recent ${this._keepRecentCount()} messages: ~${k(olderTokens)} tokens in ${older.length} results.`
        + (superseded.length ? ` ${superseded.length} results were superseded by later reads of the same thing.` : "")
        + ` ${setAside} ${setAside === 1 ? "result is" : "results are"} set aside; tool_output_page reads any result back by toolCallId.`,
    ];
    if (this._carryForwardNote) lines.push(`A carry-forward note (${k(this._carryForwardNote.length)} characters) is stored for the next compaction.`);
    if (flags.awareness === "status+tool") lines.push("The context tool lists what is held and can set results aside or store a carry-forward note.");
    return lines.join("\n");
  }

  /** Phase 4.2: the context tool. */
  private _handleContextTool(payload: Record<string, unknown>): unknown {
    if (this._contextFlags().awareness !== "status+tool") {
      return { ok: false, error: "The context tool is off in this session (blacksite.context.awareness)." };
    }
    const action = String(payload["action"] ?? "");
    try {
      if (action === "review") return this._contextReview();
      if (action === "set_aside") return this._contextSetAside(payload);
      if (action === "carry_forward") {
        const note = String(payload["note"] ?? "").trim();
        if (!note) return { ok: false, error: "carry_forward needs a note." };
        const MAX_NOTE = 8_000;
        const replaced = !!this._carryForwardNote;
        this._carryForwardNote = note.length > MAX_NOTE ? note.slice(0, MAX_NOTE) : note;
        return {
          ok: true,
          stored: this._carryForwardNote.length,
          ...(note.length > MAX_NOTE ? { truncatedTo: MAX_NOTE } : {}),
          replacedEarlierNote: replaced,
          next: `Kept verbatim ahead of the summary the next time older history is summarised, at ~${Math.round(this._compactionThresholdTokens() / 1000)}k tokens.`,
        };
      }
      return { ok: false, error: `Unknown action "${action}". Use review, set_aside or carry_forward.` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private _contextReview(): unknown {
    const snapshot = this._contextLedger.snapshot(this._requestShape(this._composeModelRequest()));
    const uses = this._toolUseIndex();
    const setAside = this._setAsideIds();
    const last = this.messages.length;
    const results = snapshot.items
      .filter((item) => item.class === "tool-result")
      .map((item) => {
        const use = uses.get(item.id);
        const input = use ? JSON.stringify(use.input) : "";
        return {
          toolCallId: item.id,
          tool: item.label ?? use?.name ?? "unknown",
          ...(input ? { input: input.length > 120 ? `${input.slice(0, 119)}…` : input } : {}),
          tokens: item.tokens,
          messagesAgo: item.messageIndex === undefined ? undefined : last - item.messageIndex,
          ...(item.supersededBy ? { supersededBy: item.supersededBy } : {}),
          ...(setAside.has(item.id) ? { setAside: true } : {}),
          ...(item.pinned ? { pinned: true } : {}),
        };
      });
    const LIMIT = 60;
    const shown = [...results].sort((a, b) => b.tokens - a.tokens).slice(0, LIMIT);
    return {
      ok: true,
      tokens: this._contextTokensNow(snapshot),
      estimate: this._contextLedger.calibrationRatio == null ? "characters ÷ 3.6, not yet checked against the provider's count" : "calibrated against the provider's count",
      compactionAtTokens: Math.round(this._compactionThresholdTokens()),
      windowTokens: this._effectiveContextLength(),
      byClass: Object.fromEntries(Object.entries(snapshot.byClass).filter(([, total]) => total.tokens > 0).map(([cls, total]) => [cls, total.tokens])),
      toolResults: shown,
      ...(results.length > LIMIT ? { notShown: `${results.length - LIMIT} smaller results` } : {}),
      setAsideCount: setAside.size,
      carryForwardNote: this._carryForwardNote ? `${this._carryForwardNote.length} characters stored` : "none",
    };
  }

  private _contextSetAside(payload: Record<string, unknown>): unknown {
    const ids = Array.isArray(payload["ids"]) ? (payload["ids"] as unknown[]).map(String) : [];
    const through = typeof payload["through"] === "string" ? payload["through"] : "";
    const note = typeof payload["note"] === "string" && payload["note"].trim() ? payload["note"].trim().slice(0, 2_000) : undefined;
    const snapshot = this._contextLedger.snapshot(this._requestShape(this._composeModelRequest()));
    const results = snapshot.items.filter((item) => item.class === "tool-result");
    const byId = new Map(results.map((item) => [item.id, item]));
    const wanted = new Set(ids);
    if (through) {
      const end = byId.get(through);
      if (!end) return { ok: false, error: `No tool result "${through}" in the current context.` };
      for (const item of results) if ((item.messageIndex ?? Infinity) <= end.messageIndex!) wanted.add(item.id);
    }
    if (wanted.size === 0) return { ok: false, error: "Name results with ids, or a range with through." };
    const already = this._setAsideIds();
    const skipped: Array<{ toolCallId: string; reason: string }> = [];
    const targets: Array<{ id: string; why: SetAsideWhy; note?: string }> = [];
    for (const id of wanted) {
      const item = byId.get(id);
      if (!item) skipped.push({ toolCallId: id, reason: "not in the current context" });
      else if (already.has(id)) skipped.push({ toolCallId: id, reason: "already set aside" });
      else if (item.pinned) skipped.push({ toolCallId: id, reason: "kept: re-running it would ask the user again" });
      else if (item.recall.kind === "none") skipped.push({ toolCallId: id, reason: "no copy to read it back from" });
      else targets.push({ id, why: "agent", ...(note ? { note } : {}) });
    }
    const applied = this._setAsideResults(targets);
    const done = new Set(applied.ids);
    for (const target of targets) if (!done.has(target.id)) skipped.push({ toolCallId: target.id, reason: "its record would be no smaller" });
    if (applied.ids.length) this._contextReport.noteSetAside("agent", applied.ids.length, applied.freedTokens);
    const rewrite = applied.ids.length && Number.isFinite(applied.earliestIndex)
      ? this._contextLedger.snapshot(this._requestShape(this._composeModelRequest()))
      : undefined;
    return {
      ok: true,
      setAside: applied.ids,
      ...(skipped.length ? { skipped } : {}),
      freedTokensPerRequest: applied.freedTokens,
      ...(rewrite ? { recachedOnceTokens: tokensFrom(rewrite, applied.earliestIndex) } : {}),
      recover: "tool_output_page with a toolCallId returns the full text.",
    };
  }

  private _capToolResult(toolCallId: string, stringified: string, toolName?: string, readBack?: unknown): string {
    return this._toolOutput.cap(toolCallId, stringified, toolName, readBack);
  }

  private async _compressHistory(
    compressionProvider: CompressionProvider,
    trigger: CompressionTrigger,
  ): Promise<CompactionOutcome> {
    const keepRecent = this._keepRecentCount();
    if (this.messages.length <= keepRecent + 4) return "skipped";

    // Never split an assistant tool_use from its tool_result, or the recent window opens with
    // an orphaned result and the next provider request 400s. Boundary may shift earlier.
    const recentStart = safeRecentStart(this.messages, keepRecent);
    if (recentStart <= 0) return "skipped";
    const toCompress = this.messages.slice(0, recentStart);
    try {
      // Compression is itself a provider call and can fail transiently (rate limit,
      // network blip). Retry with a short backoff before giving up — a single
      // transient failure used to leave the session at full context, compounding
      // toward a fatal over-length provider 400.
      const generated = await this._compressWithRetry(compressionProvider, toCompress);
      // Phase 4.3: the agent's own carry-forward note leads, in its words; the summariser's
      // reading of the same history follows.
      const carried = this._carryForwardNote;
      const summary = carried
        ? `[Carried forward by the agent before this compaction, verbatim]\n${carried}\n\n[Summary of the compacted history]\n${generated}`
        : generated;

      // Index the compressed chunk in the vector store for semantic retrieval.
      // The ref appears in the summary header so the agent can query it later.
      let chunkRef = "";
      if (this.opts.agentMemoryIndex) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        chunkRef = await this.opts.agentMemoryIndex.indexTranscriptChunk(this.sessionId, toCompress as any, this._compressionCount, summary);
      }

      const passLabel = chunkRef
        ? `[Compression pass ${this._compressionCount + 1} — search ref:"${chunkRef}" via memory_search to retrieve full detail]`
        : `[Compression pass ${this._compressionCount + 1}]`;

      const newAccumulated = this._compressedSummary
        ? `${this._compressedSummary}\n\n---\n\n${passLabel}\n${summary}`
        : `${passLabel}\n${summary}`;

      // If the accumulated summary has grown past the cap, re-condense it into a
      // single replacement block so the uncached system-prompt content stays bounded
      // across many compression passes (the core "preserve the head" invariant).
      let nextSummary = newAccumulated;
      if (newAccumulated.length > MAX_SUMMARY_CHARS) {
        try {
          const recondenseMessages: AgentMessage[] = [{
            role: "user",
            content: `The following is an accumulated multi-pass summary of earlier conversation history that has grown large. Condense it into a single comprehensive summary that preserves all key decisions, facts, tool results, file changes, and context, while eliminating redundancy between passes.\n\n${newAccumulated}`,
          }];
          const recondensed = await this._compressWithRetry(compressionProvider, recondenseMessages, 1);
          nextSummary = `[Recondensed after ${this._compressionCount + 1} passes]\n${recondensed}`;
        } catch {
          // Re-condensation failed — fall back to the naive concatenation so at least
          // the new pass's content is recorded. Next compression attempt will retry.
        }
      }
      // The history this pass summarised may have been replaced while it ran — a rewind or a
      // restore put a different conversation in place. Applying the result then would slice the
      // wrong messages and attach a summary of a conversation that no longer exists.
      if (toCompress.some((message, index) => this.messages[index] !== message)) return "skipped";
      // The size that started this pass was reported before it; take off what the pass removed, or
      // every check until the next report still sees a full context and starts another.
      const freed = this._calibrated(Math.max(0, toCompress.reduce((sum, message) => sum + estimateContentTokens(message.content), 0)
        - estimateTokens(Math.max(0, nextSummary.length - this._compressedSummary.length))));
      this._pressure.free(freed);
      this._pressure.passFinished(freed, this._compactionThresholdTokens());
      this._compressedSummary = nextSummary;
      // Used once: a note written now is about the history it was written alongside.
      if (carried && this._carryForwardNote === carried) this._carryForwardNote = "";
      // Remove exactly the summarised prefix rather than replacing the whole array. When
      // compaction runs in the background, messages may have been appended while the
      // summariser ran; slicing off only the first `toCompress.length` preserves them.
      this.messages = this.messages.slice(toCompress.length);
      this._compressionCount++;
      this._lastCompressedAt = Date.now();
      this._lastCompressedMessageCount = toCompress.length;
      this._lastCompressionError = "";
      this._lastCompressionTrigger = trigger;
      // A single success — even after prior failures — fully re-closes the breaker. Only
      // consecutive, uninterrupted failures should ever trip it.
      this._consecutiveCompressionFailures = 0;
      this._compactionCircuitOpenUntil = 0;
      return "compressed";
    } catch (err) {
      this._lastCompressionError = err instanceof Error ? err.message : String(err);
      this._consecutiveCompressionFailures++;
      if (this._consecutiveCompressionFailures >= COMPACTION_CIRCUIT_BREAKER_THRESHOLD) {
        this._compactionCircuitOpenUntil = isRetryableError(err) || (err instanceof Error && err.name === "TimeoutError")
          ? Date.now() + 60_000 : Infinity;
      }
      return "failed";
    }
  }

  /** Run the compression provider call with a bounded backoff retry. */
  private async _compressWithRetry(
    provider: CompressionProvider,
    toCompress: AgentMessage[],
    attempts = 2,
  ): Promise<string> {
    if (provider.handlesRetries) attempts = 1;
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        const summary = await provider.compress(toCompress);
        if (!summary.trim()) throw new Error("Provider returned an empty summary; history was preserved.");
        return summary;
      } catch (err) {
        lastErr = err;
        if (i < attempts - 1 && !this._signal?.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 250 * (i + 1)));
        }
      }
    }
    throw lastErr;
  }

  /**
   * Start a compaction pass in the background (or return the one already running). The
   * summariser round-trip overlaps the rest of the turn instead of blocking it. The pass
   * summarises a stable snapshot of the compressible prefix and, on completion, removes
   * exactly that prefix (see _compressHistory), so messages appended while it ran are
   * preserved. Completion diagnostics are queued for the loop to surface, since a
   * background task cannot yield into the event stream itself.
   */
  private _beginBackgroundCompaction(provider: CompressionProvider, trigger: CompressionTrigger): Promise<CompactionOutcome> {
    if (this._compactionInFlight) return this._compactionInFlight;
    this._isCompacting = true;
    const pass = this._compressHistory(provider, trigger)
      .then((outcome) => {
        if (outcome === "compressed") {
          this._pendingCompactionNotices.push({ level: "info", message: `Compression ×${this._compressionCount} applied${this.opts.compressionMode === "paused" ? "" : " in the background"} — ${this.messages.length} recent messages kept.` });
        } else if (outcome === "failed") {
          // Once the circuit breaker trips, escalate from a routine warn (easy to miss across
          // dozens of turns) to an error-level note fired exactly once at the trip point — the
          // subsequent silence is the point, not a gap: further automatic attempts are skipped
          // (see the circuit-open checks at the trigger sites) rather than repeating this note.
          this._pendingCompactionNotices.push(
            this._compactionCircuitOpen
              ? {
                  level: "warn",
                  message: `Background compression has failed ${this._consecutiveCompressionFailures} times in a row (${this._lastCompressionError}) — ${Number.isFinite(this._compactionCircuitOpenUntil) ? "automatic compaction will retry after a 60-second cooldown" : "automatic compaction is disabled for the rest of this session"}. Context will be managed by shedding old tool output instead. Check the compression provider/model/API key in settings, or trigger a manual compaction to retry.`,
                }
              : { level: lastingCompactionProblem(this._lastCompressionError, { provider: this.provider, model: this.opts.model }) ? "warn" : "info", message: `Background compression failed: ${this._lastCompressionError} — session continues at full context.` },
          );
        }
        // "skipped": a legitimate no-op (not enough history yet, or the compressible prefix
        // can't be cut without splitting a tool_use from its result) — nothing to report,
        // and _lastCompressionError is deliberately left untouched (see CompactionOutcome).
        return outcome;
      })
      .catch((err) => {
        // _compressHistory swallows its own errors, but guard anyway so a background
        // rejection can never surface as an unhandled promise. Mirror its own failure-counting
        // so the circuit breaker's accounting can't drift out of sync with this backstop path.
        this._lastCompressionError = err instanceof Error ? err.message : String(err);
        this._consecutiveCompressionFailures++;
        if (this._consecutiveCompressionFailures >= COMPACTION_CIRCUIT_BREAKER_THRESHOLD) {
          this._compactionCircuitOpenUntil = isRetryableError(err) || (err instanceof Error && err.name === "TimeoutError")
            ? Date.now() + 60_000 : Infinity;
        }
        return "failed" as const;
      })
      .finally(() => {
        this._isCompacting = false;
        this._compactionInFlight = undefined;
      });
    this._compactionInFlight = pass;
    return pass;
  }

  /**
   * Await compaction on the critical path. Background mode never stalls the turn past
   * {@link BLOCKING_COMPACTION_DEADLINE_MS}; paused mode waits for the summariser to settle —
   * and never let it stall a cancellation either: if the run's abort signal fires while this
   * is waiting, the wait ends immediately just like a timeout (the background pass itself
   * keeps running; only the foreground wait gives up), so hitting Stop stays responsive even
   * mid-compaction. On early exit for either reason the caller falls through to whatever
   * relief the trigger site applies next (emergency shedding, or simply proceeding).
   */
  private _awaitCompactionBounded(provider: CompressionProvider): Promise<CompactionOutcome | "timed_out"> {
    const pass = this._beginBackgroundCompaction(provider, "auto");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    const guard = new Promise<"timed_out">((resolve) => {
      if (this.opts.compressionMode !== "paused") {
        timer = setTimeout(() => resolve("timed_out"), BLOCKING_COMPACTION_DEADLINE_MS);
      }
      if (this._signal) {
        if (this._signal.aborted) { resolve("timed_out"); return; }
        abortListener = () => resolve("timed_out");
        this._signal.addEventListener("abort", abortListener, { once: true });
      }
    });
    return Promise.race([pass, guard]).finally(() => {
      if (timer) clearTimeout(timer);
      if (abortListener) this._signal?.removeEventListener("abort", abortListener);
    });
  }

  /** Something about compaction the user should see, shown at the loop's next step. */
  noteCompaction(note: { level: "info" | "warn"; message: string }): void {
    this._pendingCompactionNotices.push(note);
  }

  /**
   * How much old output to drop, in characters. On a plan that keeps the conversation at the
   * provider, any change to earlier messages sends the whole chat again, so one drop goes far
   * enough down to make the next one unlikely rather than freeing a little every few steps.
   */
  private _shedTargetChars(): number {
    const window = this._effectiveContextLength();
    const usual = Math.floor(window * 0.8);
    if (!this.opts.subscriptionStream) return usual;
    return Math.max(usual, Math.floor((this._lastInputTokens - window * SHED_TO_FRACTION) * CHARS_PER_TOKEN));
  }

  /** Drain the queue of background-compaction completion diagnostics for the loop to yield. */
  private _takePendingCompactionNotices(): Array<{ level: "info" | "warn" | "error"; message: string }> {
    return this._pendingCompactionNotices.splice(0);
  }

  /**
   * Shared recovery for "the request is bigger than the model will accept" — used both by the
   * normalized context_window_exceeded stop reason (the provider returned a result, but it's
   * unusable) and by a hard rejection thrown before any response streamed (see
   * isContextOverflowErrorMessage in the outer catch below). Awaits compaction — skipped
   * outright when the circuit breaker is open, since a call already known to be doomed isn't
   * worth the bounded wait — and falls back to shedding the oldest large tool results in
   * place. Yields its own progress diagnostics; returns whether anything was freed.
   */
  private async *_recoverContextOverflow(): AsyncGenerator<AgentEvent, boolean> {
    let freedByCompaction = false;
    if (this.opts.compressionProvider && !this._compactionCircuitOpen) {
      const outcome = await this._awaitCompactionBounded(this.opts.compressionProvider);
      for (const note of this._takePendingCompactionNotices()) {
        yield { type: "execution_diagnostic", level: note.level, message: note.message };
      }
      freedByCompaction = outcome === "compressed";
    }
    if (freedByCompaction) return true;
    // No compression provider, it couldn't cut anything, or the circuit breaker is open —
    // shed the oldest large tool outputs in place. Without this a retry would replay the
    // same oversized prompt verbatim and immediately re-provoke the same overflow.
    const freed = this._emergencyTruncateOldestToolResults(this._shedTargetChars());
    yield freed > 0
      ? { type: "execution_diagnostic", level: "info", message: `Compaction could not free enough — shed ~${Math.round(freed / 1000)}k chars of old tool output to fit the context window.` }
      : { type: "execution_diagnostic", level: "error", message: "Context window exceeded and there is nothing left to compact or shed." };
    return freed > 0;
  }

  /**
   * Last-resort context relief when summarisation keeps failing: shrink the
   * oldest large tool-result payloads (file reads, command output) to a stub so
   * the conversation can't grow into a fatal over-length provider 400.
   *
   * Structure-preserving by construction — it keeps every message and every
   * tool_result block (only the `content` string shrinks), so a tool_use can
   * never be orphaned from its result. Replaces messages with fresh objects
   * rather than mutating in place so `_fullHistory` (checkpoints, replay,
   * memory index) keeps the originals.
   *
   * @returns characters freed from the active message window.
   */
  private _emergencyTruncateOldestToolResults(targetChars: number): number {
    if (targetChars <= 0) return 0;
    const boundary = safeRecentStart(this.messages, this._keepRecentCount());
    const MIN_PAYLOAD = 2000; // only worth stubbing sizeable results
    // Results whose stub would tell the model to "re-run the tool" when re-running means
    // re-interrupting the user (see UNSHEDDABLE_TOOL_NAMES). Resolved from the assistant
    // tool_use blocks, since a tool_result block carries only the id.
    const protectedIds = new Set<string>();
    const uses = this._toolUseIndex();
    for (const [id, use] of uses) if (UNSHEDDABLE_TOOL_NAMES.includes(use.name)) protectedIds.add(id);
    let freed = 0;
    let stubbed = 0;
    for (let i = 0; i < boundary && freed < targetChars; i++) {
      const msg = this.messages[i];
      if (!msg || msg.role !== "user" || typeof msg.content === "string") continue;
      const blocks = msg.content as ContentBlock[];
      let changed = false;
      const nextBlocks = blocks.map((block) => {
        if (block.type !== "tool_result") return block;
        if (protectedIds.has(block.tool_use_id)) return block;
        const len = block.content?.length ?? 0;
        if (len <= MIN_PAYLOAD || isSetAside(block.content)) return block;
        // With a way back (the archive, or an unchanged file), say so; only without one is
        // re-running the tool the advice.
        const recall = this._contextLedger.recallFor(block.tool_use_id);
        const use = uses.get(block.tool_use_id);
        const stub = recall.kind === "none"
          ? JSON.stringify({
              _elided: `tool result (${len} chars) dropped to free context after compression failed — re-run the tool if you still need this output`,
            })
          : buildSetAsideStub(block.tool_use_id, { tool: use?.name ?? "unknown", input: use?.input, content: block.content, why: "emergency", recall });
        if (stub.length >= len) return block;
        stubbed += 1;
        freed += len - stub.length;
        changed = true;
        return { ...block, content: stub };
      });
      if (changed) this.messages[i] = { ...msg, content: nextBlocks };
    }
    if (stubbed > 0) {
      this._contextReport.noteSetAside("emergency", stubbed, estimateTokens(freed));
      this._pressure.free(this._calibrated(estimateTokens(freed)));
    }
    return freed;
  }

  private async _enrichServicePayload(
    runtimeType: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.opts.serviceKeyProvider) return input;
    const service = runtimeType.split(".")[1] ?? "";
    const raw = await this.opts.serviceKeyProvider(service);
    if (!raw) return { ...input, _serviceError: `No API key configured for ${service}. Add it in Blacksite Settings.` };
    let enriched = { ...input };
    if (service !== "github") {
      const endpoint = (await this.opts.serviceEndpointProvider?.(service))?.trim();
      if (!endpoint) {
        return {
          ...input,
          _serviceError: `No trusted endpoint is configured for ${service}. Set blacksite.integrations.${service === "salesforce" ? "salesforceInstanceUrl" : `${service}Host`} in Settings.`,
        };
      }
      // The destination always comes from application-scoped user configuration. Any model
      // supplied host-like field is overwritten so stored credentials cannot be redirected.
      enriched = service === "salesforce"
        ? { ...enriched, instanceUrl: endpoint }
        : { ...enriched, host: endpoint };
    }
    if (service === "jira" || service === "confluence") {
      const sep = raw.indexOf(":");
      if (sep > 0) {
        return { ...enriched, _email: raw.slice(0, sep), _token: raw.slice(sep + 1) };
      }
    }
    return { ...enriched, _token: raw };
  }

  private _handleMemory(op: string, payload: Record<string, unknown>): unknown {
    const provider = this.opts.memoryProvider;
    if (!provider) return { ok: false, error: "Memory is not available in this context." };
    if (op === "append") {
      const note = String(payload["note"] ?? "").trim();
      if (!note) return { ok: false, error: "note is required." };
      const command = String(payload["command"] ?? "").trim();
      if (command) {
        return this.opts.commandMemory?.correct(command, note)
          ? { ok: true, corrected: command }
          : { ok: false, error: "That command is not among the remembered ones; give it exactly as the workspace state lists it." };
      }
      provider.append(note);
      // Also index the note in the semantic memory index when available
      if (this.opts.agentMemoryIndex) {
        void this.opts.agentMemoryIndex.indexMemory(note);
      }
      return { ok: true, saved: note.length > 80 ? `${note.slice(0, 80)}…` : note };
    }
    if (op === "read") {
      return { ok: true, memory: provider.readMemory(), context: provider.readContext() };
    }
    return { ok: false, error: `Unknown memory operation: ${op}` };
  }

  private async _handleMemorySemanticSearch(payload: Record<string, unknown>): Promise<unknown> {
    const idx = this.opts.agentMemoryIndex;
    if (!idx) return { ok: false, error: "Agent memory index is not enabled. Enable it in Settings → Agent Memory." };

    const query = String(payload["query"] ?? "").trim();
    if (!query) return { ok: false, error: "query is required." };

    const rawCols = Array.isArray(payload["collections"]) ? (payload["collections"] as string[]) : [];
    const collections = (rawCols.length > 0 ? rawCols : ["tool_calls", "transcript", "memories"]) as (
      "tool_calls" | "transcript" | "memories"
    )[];
    const topK = Math.min(20, Math.max(1, Number(payload["topK"] ?? 5)));

    const results = await idx.semanticSearch(query, collections, topK);
    if (!results.length) return { ok: true, results: [], message: "No matching entries found in the memory index." };

    return {
      ok: true,
      results: results.map((r) => ({
        collection: r.collection,
        content: r.content,
        ref: r.ref,
        relevance: Math.round(r.score * 100) / 100,
      })),
    };
  }

  /**
   * Persist a checkpoint. On the hot path (each iteration) we only serialize the
   * active compressed message window — O(keepRecent) rather than O(totalHistory).
   * The full uncompressed _fullHistory is written every FULL_HISTORY_CHECKPOINT_CADENCE
   * iterations and always on terminal states (force=true) so resume fidelity is kept.
   */
  private _saveCheckpoint(force = false): void {
    const now = Date.now();
    if (!this._checkpointCreatedAt) this._checkpointCreatedAt = now;
    this._checkpointCount++;
    const includeFullHistory = force
      || this._checkpointCount === 1
      || this._checkpointCount % FULL_HISTORY_CHECKPOINT_CADENCE === 0;
    const cp: Checkpoint = {
      sessionId: this.sessionId,
      iteration: this._iteration,
      model: this.opts.model,
      workspaceRoot: this.opts.workspaceRoot,
      messages: stripMediaForPersistence(this.messages),
      state: this.exportState(includeFullHistory),
      createdAt: this._checkpointCreatedAt,
      updatedAt: now,
    };
    saveCheckpoint(this.opts.context, cp);
  }

  /**
   * `userText` is what the user actually typed, when this turn answers a user message — before
   * @-mention bodies, selection context and attachment notes are folded into `userContent`, and
   * absent for harness turns (plan continuation, checkpoint resume). It is kept apart because the
   * reviewers that judge intent (auto mode, loop approvals, the plan conductor) must see the
   * user's words, not the context that rode along with them or the harness talking to itself.
   */
  async *send(userContent: string, sendOpts?: SendOptions): AsyncGenerator<AgentEvent> {
    let stopReason = "cancelled";
    try {
      // Harness continuations and delegated instructions are not user submissions.
      if (sendOpts?.userText !== undefined) {
        const outcome = await this._runHook({ event: "UserPromptSubmit", prompt: sendOpts.userText });
        if (outcome.blocked) {
          stopReason = "error";
          this._lastStopReason = "error";
          yield { type: "error", message: outcome.blocked };
          const stopped = await this._runHook({ event: "Stop", stopReason });
          stopReason = "";
          for (const message of stopped.warnings ?? []) yield { type: "execution_diagnostic", level: "warn", message };
          yield { type: "turn_complete", stopReason: "error", iterations: 0 };
          return;
        }
        // Context a hook added travels with the prompt; the words the user typed stay as typed.
        if (outcome.context?.length) userContent = `${userContent}\n\n[Context from a UserPromptSubmit hook]\n${outcome.context.join("\n\n")}`;
      }
      let content = userContent;
      let options = sendOpts;
      for (let resumes = 0; ; resumes++) {
        let resume: string | undefined;
        // The note about the previous stop belongs to this turn only.
        this._activeRunNotice = this._pendingRunNotice;
        this._pendingRunNotice = undefined;
        this._pauseRequested = false;
        for await (const event of this._withJobEvents(this._sendCore(content, options))) {
          if (event.type === "turn_complete") {
            yield* this._settleJobs();
            const contextReport = this._takeContextReport();
            if (contextReport) yield contextReport;
            const outcome = await this._runHook({ event: "Stop", stopReason: event.stopReason, ...(resumes ? { stopHookActive: true } : {}) });
            stopReason = "";
            for (const message of outcome.warnings ?? []) yield { type: "execution_diagnostic", level: "warn", message };
            // Only a run that finished on its own can be asked to keep going: an error, a cancel or a
            // cut-off is not "done", and resuming it would fight whatever stopped it. The turn's end
            // is held back so the consumer sees one continuous run.
            if (outcome.resume && event.stopReason === "end_turn" && resumes < MAX_STOP_HOOK_RESUMES && !this._signal?.aborted) {
              resume = outcome.resume;
              continue;
            }
          } else if (event.type === "approval_pending") {
            // Fire and forget: a notification script must never hold up the approval card.
            void this._runHook({ event: "Notification", notificationType: "approval", toolCallId: event.toolCallId, message: event.description });
          } else if (event.type === "question_card_pending") {
            void this._runHook({ event: "Notification", notificationType: "question", toolCallId: event.toolCallId, message: "The agent is waiting for your answer." });
          }
          yield event;
        }
        this._activeRunNotice = undefined;
        if (!resume) break;
        yield { type: "execution_diagnostic", level: "info", message: `A Stop hook asked the agent to keep going (${resumes + 1}/${MAX_STOP_HOOK_RESUMES}): ${resume.length > 300 ? `${resume.slice(0, 300)}…` : resume}` };
        stopReason = "cancelled";
        content = `[Internal continuation]\nA Stop hook asked you to keep working before you finish:\n${resume}`;
        options = { preserveRequestMode: true, origin: "stop_hook" };
      }
    } catch (error) {
      if (stopReason) stopReason = "error";
      throw error;
    } finally {
      this._abandonJobs();
      // Also notify on thrown failures or a consumer closing the stream early.
      // Do not yield from finally: a closed consumer would leave the generator suspended.
      if (stopReason) await this._runHook({ event: "Stop", stopReason });
    }
  }

  private async _runHook(input: Omit<HookInput, "sessionId" | "workspaceRoot">): Promise<HookOutcome> {
    try {
      return await this.opts.hookProvider?.({ ...input, sessionId: this.sessionId, workspaceRoot: this.opts.workspaceRoot },
        // Stop hooks must still run after cancellation, under their own timeout.
        input.event === "Stop" ? undefined : this._signal) ?? {};
    } catch (error) {
      const message = `${input.event} hook failed: ${error instanceof Error ? error.message : String(error)}`;
      return input.event === "PreToolUse" || input.event === "UserPromptSubmit" ? { blocked: message } : { warnings: [message] };
    }
  }

  private async _preToolError(tc: ToolUseBlock): Promise<{ ok: false; error: string } | null> {
    const outcome = await this._runHook({ event: "PreToolUse", toolCallId: tc.id, toolName: tc.name, toolInput: tc.input });
    return outcome.blocked ? { ok: false, error: outcome.blocked } : null;
  }

  // ── Running tools ───────────────────────────────────────────────────────────────────────

  private _toolHostView: ToolHost | undefined;
  /** What tool handlers may use of this session (agent/tool-host.ts). */
  private get _toolHost(): ToolHost {
    if (this._toolHostView) return this._toolHostView;
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the getters below need the session
    const session = this;
    return this._toolHostView = {
      opts: this.opts,
      get sessionId() { return session.sessionId; },
      get signal() { return session._signal; },
      get requestMode() { return session._activeRequestMode; },
      get runtimeState() { return session.runtimeState; },
      get toolOutput() { return session._toolOutput; },
      chatTitle: () => session._userPrompts[0]?.replace(/\s+/g, " ").trim().slice(0, 80) || undefined,
      editsAllowed: () => this._approvalGrants.has(EDIT_WRITE_SCOPE),
      allowEdits: () => this._approvalGrants.grant(EDIT_WRITE_SCOPE),
      approve: (...args) => this._approvalGate(...args),
      setPendingGate: (gate) => {
        this._pendingGate = gate;
        return { type: "runtime_state", state: this.runtimeState };
      },
      saveCheckpoint: () => { if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint(); },
      journalBeforeApply: (tc) => this._journalBeforeApply(tc),
      projectCss: () => this._previewProjectCss(),
      prepareQuestionPreviews: (questions) => this._prepareQuestionPreviews(questions),
      // Stops the agent retrying a guaranteed failure, so it pivots (starts a local server and hands
      // the user the URL, per the system prompt).
      takes: (kind, mediaType) => this.takes(kind, mediaType),
      noteBrowserResult: (result) => { if (this._isBrowserUnavailableResult(result)) this._browserUnavailable = true; },
      browserUnavailable: () => this._browserUnavailable,
      researchContext: () => this._researchContext(),
      searchTools: (toolCallId, payload) => this._handleToolSearch(toolCallId, payload),
      readTranscript: (payload) => this._handleTranscriptRead(payload),
      memory: (op, payload) => this._handleMemory(op, payload),
      searchMemory: (payload) => this._handleMemorySemanticSearch(payload),
      refreshWorkspace: () => this._handleWorkspaceRefresh(),
      contextTool: (payload) => this._handleContextTool(payload),
      backgroundTool: (payload) => this._handleBackgroundTool(payload),
      noteRecovery: (payload) => this._noteRecovery(payload),
      loadedSkills: () => this.loadedSkills,
      keepSkill: (name, markdown) => { this._loadedSkills.set(name, markdown); },
      withServiceCredentials: (runtimeType, payload) => this._enrichServicePayload(runtimeType, payload),
      relayLaneEvent: (event, inputs) => this._relayLaneToolEvent(event, inputs),
      advertisedToolNames: () => this._getTools().map((tool) => tool.name),
    };
  }

  /**
   * Reviews the model's submitted batch before sequential execution reaches its first gate.
   * Only these runtime types can reach the command reviewer. Never pre-dispatch a tool just to
   * discover whether it needs approval.
   */
  private async _reviewBatch(toolCalls: ToolUseBlock[]): Promise<BatchReview> {
    const descriptions = new Map<string, string>();
    if (!this.opts.approvalReviewerBatch || toolCalls.length < 2 || !(this.opts.approvalReviewerBatchEnabled?.() ?? true)) return { descriptions };
    const candidates: ApprovalBatchCandidate[] = [];
    const servers = new Map<string, Promise<McpServerResolution | undefined>>();
    for (const tc of toolCalls) {
      const { runtimeType, payload } = this._dispatch(tc);
      if (!["system.shell", "system.process.start", "test.run", "mcp.call_tool", "mcp.list_tools"].includes(runtimeType)) continue;
      // Most commands never ask, and one the user already allowed this turn will not either.
      // Reviewing them would spend a model call on a question nobody raises.
      if (!runtimeType.startsWith("mcp.") && this.opts.runtime.confirmationFor) {
        const ask = this.opts.runtime.confirmationFor({ type: runtimeType, payload });
        if (!ask || ask.level === "irreversible" || ask.tier === "destructive") continue;
        if (this._approvalGrants.has(commandApprovalScope(tc.name, runtimeType, ask.tier, payload, ask.unrecognizedCommand, ask))) continue;
      }
      const input = JSON.stringify(payload);
      // Large inputs are left to the ordinary per-call review; truncating an approval proposal
      // could hide the part that changes its meaning.
      if (!input || input.length > 4_000) continue;
      const candidate: ApprovalBatchCandidate = { toolCallId: tc.id, toolName: tc.name, input: payload };
      if (runtimeType.startsWith("mcp.")) {
        const serverId = String(payload["serverId"] ?? "").trim();
        let server = servers.get(serverId);
        if (!server) {
          server = Promise.resolve().then(() => this.opts.mcpServerProvider?.(serverId)).catch(() => undefined);
          servers.set(serverId, server);
        }
        const resolution = await server;
        if (!resolution?.ok) continue;
        // A call that will be refused for its arguments must not reach a review either.
        if (runtimeType === "mcp.call_tool" && mcpArgumentError(resolution, payload)) continue;
        const url = resolution.server.url;
        const remote = /^https?:\/\//i.test(url);
        const destination = remote ? (() => { try { return new URL(url).origin; } catch { return url; } })() : url;
        const action = runtimeType === "mcp.list_tools" ? "list its tools" : `call the tool '${String(payload["toolName"] ?? "")}'`;
        candidate.description = remote
          ? `Connect to the configured MCP server at ${destination} and ${action}`
          : `Launch the configured local MCP process \`${destination}\` and ${action}`;
        descriptions.set(tc.id, candidate.description);
      }
      candidates.push(candidate);
    }
    if (candidates.length < 2) return { descriptions };
    try {
      return { descriptions, verdicts: await this.opts.approvalReviewerBatch(candidates, { untrustedSources: [...this._untrustedSources] }) };
    } catch {
      // A failed batch falls back to the ordinary per-call reviewer at each gate.
      return { descriptions };
    }
  }

  /** Runs one round of the model's calls and returns their results in the order it made them.
   *  Neighbouring lanes marked parallel overlap; everything else runs one at a time. */
  private async *_runToolCalls(toolCalls: ToolUseBlock[], pendingMedia: MediaBlock[]): AsyncGenerator<AgentEvent, ToolResultBlock[]> {
    if (this._signal?.aborted) {
      yield { type: "execution_diagnostic", level: "info", message: "Cancelled before batch review." };
      throw new Error("Cancelled.");
    }
    const purposes = new Map<string, string>();
    toolCalls = toolCalls.map((tc) => {
      if (!canRunInBackground(tc.name)) return tc;
      const { input, purpose } = splitBackground(tc.input as Record<string, unknown>);
      if (input === tc.input) return tc;
      if (purpose !== undefined && this._canBackground()) purposes.set(tc.id, purpose);
      return { ...tc, input };
    });
    const batch = await this._reviewBatch(toolCalls);
    const results: ToolResultBlock[] = [];
    for (let at = 0; at < toolCalls.length;) {
      if (this._signal?.aborted) {
        yield { type: "execution_diagnostic", level: "info", message: "Cancelled before tool execution." };
        throw new Error("Cancelled.");
      }
      const purpose = purposes.get(toolCalls[at]!.id);
      const before = pendingMedia.length;
      // A provider that answers each call separately has to know whose picture this is.
      const claimMedia = (id: string): void => { for (const block of pendingMedia.slice(before)) block.toolUseId = id; };
      if (purpose !== undefined) {
        results.push(yield* this._runInBackground(toolCalls[at]!, purpose, batch, pendingMedia));
        claimMedia(toolCalls[at]!.id);
        at++;
        continue;
      }
      let end = at;
      while (end < toolCalls.length && !purposes.has(toolCalls[end]!.id) && isParallelSubagent(toolCalls[end]!)) end++;
      if (end > at) {
        results.push(...yield* this._runLanes(toolCalls.slice(at, end)));
        at = end;
      } else {
        results.push(yield* this._runToolCall(toolCalls[at]!, batch, pendingMedia));
        claimMedia(toolCalls[at]!.id);
        at++;
      }
    }
    return results;
  }

  // ── Background calls ────────────────────────────────────────────────────────────────────

  /** A lane reports back in one go, and an agent with its own loop has its own way of doing this. */
  private _canBackground(): boolean {
    return !this.opts.delegatedLane && !this.opts.externalAgent && !this._disabledTools.has("background_jobs");
  }

  /** Starts a call and goes on without it, unless it ends (or fails) straight away. A question it
   *  raises is settled first: the agent does not move on from a call the user may still refuse. */
  private async *_runInBackground(tc: ToolUseBlock, purpose: string, batch: BatchReview, pendingMedia: MediaBlock[]): AsyncGenerator<AgentEvent, ToolResultBlock> {
    const input = tc.input as Record<string, unknown>;
    const lane = tc.name.startsWith("subagent_");
    const key = tc.name === "subagent_followup" ? `followup ${String(input["subRequestId"] ?? "")}` : `${tc.name} ${JSON.stringify(input)}`;
    const same = this._jobs.sameAs(key);
    const lanes = this._jobs.running.filter((job) => job.spec.toolName.startsWith("subagent_")).length;
    const laneLimit = Math.max(1, this.opts.subagentMaxConcurrent ?? 4);
    const refused = same
      ? `This is already running as ${same.id}, started ${spellDuration(same.elapsedMs())} ago. Its result reaches you when it is there.`
      : this._jobs.running.length >= MAX_BACKGROUND_JOBS || (lane && lanes >= laneLimit)
        ? `${lane && lanes >= laneLimit ? `${lanes} subagents are` : `${MAX_BACKGROUND_JOBS} calls are`} already running in the background, which is the most at once. Wait for one with background_jobs, or stop one you no longer need.`
        : undefined;
    if (refused) return yield* this._refuseCall(tc, { ok: false, error: refused }, Date.now());

    const media: MediaBlock[] = [];
    const { job, early } = this._jobs.start({
      toolCallId: tc.id, toolName: tc.name, what: describeJob(tc.name, input), purpose, key,
      editsAtStart: this._editSeq, media, signal: this._signal,
      run: (started) => this._runToolCall(tc, batch, media, started),
    });
    // A lane has nothing to say in its first second except that it could not start.
    let left = Math.min(this.opts.backgroundGraceMs ?? BACKGROUND_GRACE_MS, lane ? 300 : Infinity);
    for (;;) {
      while (early.length) yield early.shift()!;
      if (!job.running || (left <= 0 && !job.asking)) break;
      const since = Date.now();
      const asking = job.asking > 0;
      await this._jobs.changed(asking ? undefined : left);
      if (!asking) left -= Math.max(1, Date.now() - since);
    }
    if (job.outcome) {
      this._jobs.forget(job);
      pendingMedia.push(...media);
      return job.outcome.block;
    }
    job.detached = true;
    yield { type: "background_started", toolCallId: tc.id, purpose };
    return { type: "tool_result", tool_use_id: tc.id, content: JSON.stringify(startedResult(job)) };
  }

  /** The tool host as a background call sees it: stopped on its own, and its output kept. */
  private _jobHost(job: BackgroundJob): ToolHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the generator below needs the session
    const session = this;
    const own: Pick<ToolHost, "signal" | "keepOutput" | "approve" | "relayLaneEvent"> = {
      signal: job.abort.signal,
      keepOutput: (text) => job.addOutput(text),
      approve: async function* (...args) {
        job.asking++;
        try {
          return yield* session._approvalGate(...args);
        } finally {
          job.asking--;
          session._jobs.wake();
        }
      },
      relayLaneEvent: (event, inputs) => this._asJob(job, () => this._relayLaneToolEvent(event, inputs)),
    };
    return Object.create(this._toolHost, Object.getOwnPropertyDescriptors(own)) as ToolHost;
  }

  private _asJob<T>(job: BackgroundJob | undefined, record: () => T): T {
    this._editingJob = job;
    try { return record(); } finally { this._editingJob = undefined; }
  }

  /** The user ends a background call from its row. False when it is not running any more. */
  stopBackground(toolCallId: string): boolean {
    const job = this._jobs.find(toolCallId);
    if (!job?.running) return false;
    void this._jobs.stop(job, "The user stopped it.");
    return true;
  }

  private async *_handleBackgroundTool(payload: Record<string, unknown>): AsyncGenerator<AgentEvent, unknown> {
    const named = (Array.isArray(payload["jobs"]) ? payload["jobs"] : []).map(String);
    const jobs = named.map((id) => this._jobs.find(id));
    const describe = (job: BackgroundJob) => ({
      job: job.id, what: job.spec.what, ...(job.spec.purpose ? { startedFor: job.spec.purpose } : {}),
      status: job.running ? "running" : "ended, its result follows", elapsed: spellDuration(job.elapsedMs()),
    });
    const unknown = named.filter((_, index) => !jobs[index]?.detached);
    if (unknown.length) {
      const running = this._jobs.running.map((job) => job.id);
      return { ok: false, error: `No background job ${unknown.join(", ")}. A job whose result you have received is gone. Running: ${running.join(", ") || "none"}.` };
    }
    const chosen = jobs as BackgroundJob[];
    switch (payload["op"]) {
      case "list":
        return { ok: true, jobs: this._jobs.open.map(describe), processes: [...this._processes.values()].map(({ handleId, what }) => ({ handleId, what })) };
      case "look":
        if (!chosen.length) return { ok: false, error: "Name the job to look at in `jobs`." };
        return { ok: true, jobs: chosen.map((job) => ({ ...describe(job), ...(job.lastStep ? { lastStep: job.lastStep } : {}), output: job.tail.slice(-4_000) || "Nothing printed so far." })) };
      case "stop": {
        if (!chosen.length) return { ok: false, error: "Name the job to stop in `jobs`." };
        await Promise.all(chosen.map((job) => this._jobs.stop(job, "You stopped it.")));
        return {
          ok: true,
          stopped: chosen.map((job) => {
            this._jobs.forget(job);
            const { content } = job.outcome!.block;
            return { job: job.id, what: job.spec.what, output: job.tail.slice(-4_000), result: typeof content === "string" ? content : JSON.stringify(content) };
          }),
        };
      }
      default: {
        const waited = chosen.length ? chosen : this._jobs.open;
        if (!waited.length) return { ok: true, note: "Nothing is running in the background." };
        const seconds = Math.min(Math.max(Number(payload["timeoutSeconds"]) || 600, 1), 3_600);
        const deadline = Date.now() + seconds * 1000;
        const enough = (): boolean => payload["until"] === "all" ? waited.every((job) => !job.running) : waited.some((job) => !job.running);
        yield* this._waitForJobs(waited, () => enough() || this._steers.length > 0 || this._pauseRequested, deadline);
        const ended = waited.filter((job) => !job.running).map((job) => job.id);
        const running = this._jobs.running.map((job) => job.id);
        return {
          ok: true, ended, running,
          note: enough() ? "The results follow as messages."
            : this._steers.length > 0 ? "The user sent a message, which follows. What is running carries on."
              : this._pauseRequested ? "The run is being paused." : `Still running after ${spellDuration(seconds * 1000)}. Wait again, look at its output, or stop it.`,
        };
      }
    }
  }

  /** Waits without calling the model, and says so to whoever is watching. */
  private async *_waitForJobs(jobs: readonly BackgroundJob[], done: () => boolean, deadline = Infinity): AsyncGenerator<AgentEvent> {
    const signal = this._signal;
    const wake = (): void => this._jobs.wake();
    signal?.addEventListener("abort", wake, { once: true });
    let said = 0;
    let told = "";
    try {
      while (!done() && !signal?.aborted && Date.now() < deadline) {
        const names = jobs.filter((job) => job.running).map((job) => job.spec.what);
        const message = `Waiting for ${names[0] ?? "a background call"}${names.length > 1 ? ` and ${names.length - 1} more` : ""}`;
        // Said again now and then, so that a long wait does not look like a run that has died.
        if (message !== told || Date.now() - said >= WAITING_REPEAT_MS) {
          told = message;
          said = Date.now();
          yield { type: "provider_activity", phase: "waiting", background: true, message };
          continue;
        }
        await this._jobs.changed(Math.min(WAITING_REPEAT_MS, deadline - Date.now()));
      }
    } finally {
      signal?.removeEventListener("abort", wake);
    }
    if (told) yield { type: "provider_activity", phase: "idle", message: "" };
  }

  /** Puts finished background results into the conversation, with what each was wanted for. */
  private *_deliverJobs(): Generator<AgentEvent> {
    const finished = this._jobs.finished;
    if (finished.length === 0) return;
    for (const job of finished) {
      this._jobs.forget(job);
      const media = this._receivable(job.spec.media);
      this._providerTurnSession.appendUserText(backgroundResultText(job, this._editsSince(job.spec.editsAtStart, job)), media?.length ? media : undefined);
    }
    // There is something new to go on, so what looked like going round in circles starts over.
    this._lastToolRoundFingerprint = "";
    this._duplicateToolRoundCount = 0;
    yield { type: "runtime_state", state: this.runtimeState };
  }

  /** Lets everything that is running end, and delivers it: for a turn that stops but is to go on. */
  private async *_finishJobs(): AsyncGenerator<AgentEvent> {
    const open = this._jobs.open;
    if (open.length) yield* this._waitForJobs(open, () => open.every((job) => !job.running));
    if (!this._signal?.aborted) yield* this._deliverJobs();
  }

  /** Tells the agent about a process of its own that has ended since it last looked. */
  private async *_checkProcesses(): AsyncGenerator<AgentEvent> {
    for (const process of [...this._processes.values()]) {
      const ask = (type: string, more: Record<string, unknown> = {}): Promise<Record<string, unknown> | undefined> =>
        this.opts.runtime.handleMessage({ type, payload: { handleId: process.handleId, ...more } })
          .then((reply) => runtimeResultOrError(reply, "process_status") as Record<string, unknown>, () => undefined);
      const reply = await ask("system.process.status");
      const state = (reply?.["process"] ?? {}) as { status?: string; exitCode?: number | null };
      if (reply?.["ok"] === true && state.status === "running") continue;
      this._processes.delete(process.handleId);
      if (reply?.["ok"] !== true || state.status === "cancelled") continue;
      const page = await ask("system.process.read_output", { cursor: 0, limit: 200 });
      const entries = ((page?.["output"] as { entries?: Array<{ text?: string }> } | undefined)?.entries ?? []).map((entry) => entry.text ?? "").join("");
      this._providerTurnSession.appendUserText(processEndedText(process, state.exitCode ?? null, entries));
      yield { type: "execution_diagnostic", level: "info", message: `A process the agent left running has ended: ${process.what}` };
    }
  }

  /** The turn's own events with those of its background calls in between, as they happen. */
  private async *_withJobEvents(core: AsyncGenerator<AgentEvent>): AsyncGenerator<AgentEvent> {
    let next: Promise<IteratorResult<AgentEvent>> | undefined;
    let changed: Promise<"changed"> | undefined;
    try {
      for (;;) {
        for (const event of this._jobs.takeEvents()) yield event;
        if (!next) {
          next = core.next();
          // It can fail while a background event is being handled; the failure surfaces below.
          next.catch(() => undefined);
        }
        if (this._jobs.active) {
          changed ??= this._jobs.changed().then(() => "changed");
          if (await Promise.race([next, changed]) === "changed") { changed = undefined; continue; }
        }
        const step = await next;
        next = undefined;
        if (step.done) return;
        yield step.value;
      }
    } finally {
      // Not awaited: a step that is still under way ends when its signal does.
      void core.return(undefined).catch(() => undefined);
    }
  }

  /** The turn is over, so nothing may go on behind it. What came of it opens the next turn. */
  private async *_settleJobs(): AsyncGenerator<AgentEvent> {
    const open = this._jobs.open;
    if (open.length === 0) return;
    const why = this._signal?.aborted ? "It was stopped with the rest of the turn." : "The turn ended before it was done.";
    await Promise.all(open.map((job) => this._jobs.stop(job, why)));
    yield* this._jobs.takeEvents();
    // Ended by the turn's own signal, some before they were asked here.
    if (this._signal?.aborted) for (const job of open) if (!job.outcome?.ok) job.stopped ??= why;
    this._jobNotes.push(...open.map((job) => this._jobNote(job)));
    for (const job of open) this._jobs.forget(job);
    if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint(true);
  }

  /** The same for a stream that was dropped or threw: there is nobody to wait with. */
  private _abandonJobs(): void {
    for (const job of this._jobs.open) {
      job.abort.abort();
      this._jobNotes.push(job.running ? interruptedText(job, "The turn ended while it ran.") : this._jobNote(job));
      this._jobs.forget(job);
    }
  }

  private _jobNote(job: BackgroundJob): string {
    return backgroundResultText(job, this._editsSince(job.spec.editsAtStart, job));
  }

  /** What a window closed right now would leave to say. */
  private _outstandingJobNotes(): string[] | undefined {
    const notes = [
      ...this._jobNotes,
      ...this._jobs.open.map((job) => job.running ? interruptedText(job, "The editor closed while it ran, so whatever it had done by then is all there is.") : this._jobNote(job)),
    ];
    return notes.length ? notes : undefined;
  }

  /** Delegated lanes side by side, no more than the configured number at once. */
  private async *_runLanes(toolCalls: ToolUseBlock[]): AsyncGenerator<AgentEvent, ToolResultBlock[]> {
    const results: ToolResultBlock[] = new Array(toolCalls.length);
    const lanes: AsyncGenerator<AgentEvent>[] = [];
    for (const [index, tc] of toolCalls.entries()) {
      const refused = this._toolValidationError(tc) ?? await this._preToolError(tc);
      const startedAt = Date.now();
      const session = this._runLane.bind(this);
      lanes.push((async function* () { results[index] = yield* session(tc, refused, startedAt); })());
    }
    const maxConcurrent = Math.max(1, this.opts.subagentMaxConcurrent ?? 4);
    for (let i = 0; i < lanes.length; i += maxConcurrent) yield* mergeAsyncGenerators(lanes.slice(i, i + maxConcurrent));
    return results;
  }

  private async *_runLane(tc: ToolUseBlock, refused: { ok: false; error: string } | null, startedAt: number): AsyncGenerator<AgentEvent, ToolResultBlock> {
    if (refused) return yield* this._refuseCall(tc, refused, startedAt);
    let result = yield* spawnLane(this._toolHost, { tc, payload: resolveToolDispatch(tc.name, tc.input).payload });
    const elapsedMs = Math.max(Date.now() - startedAt, 0);
    const ok = isOk(result);
    const hookOutcome = await this._runHook({ event: "PostToolUse", toolCallId: tc.id, toolName: tc.name, toolInput: tc.input, result, ok });
    for (const message of hookOutcome.warnings ?? []) yield { type: "execution_diagnostic", level: "warn", message };
    result = withHookFeedback(result, hookOutcome.context);
    const block = this._resultBlock(tc, result);
    yield { type: "tool_call_result", toolCallId: tc.id, toolName: tc.name, ok, summary: describeOutcome(result, ok), result, elapsedMs };
    return block;
  }

  private _resultBlock(tc: ToolUseBlock, result: unknown): ToolResultBlock {
    return { type: "tool_result", tool_use_id: tc.id, content: this._capToolResult(tc.id, JSON.stringify(result), tc.name, this._readsPrivate(tc.name, tc.input) ? tc.input["toolCallId"] : undefined) };
  }

  /** A call that never ran: the model and the transcript are both told why. */
  private *_refuseCall(tc: ToolUseBlock, reason: { ok: false; error: string }, startedAt: number): Generator<AgentEvent, ToolResultBlock> {
    const block = this._resultBlock(tc, reason);
    yield {
      type: "tool_call_result", toolCallId: tc.id, toolName: tc.name, ok: false,
      summary: reason.error, result: reason, elapsedMs: Math.max(Date.now() - startedAt, 0),
    };
    return block;
  }

  /** Turns the server id the model named into the host's own descriptor, or says why it cannot. */
  private async _resolveMcpCall(runtimeType: string, payload: Record<string, unknown>): Promise<{ payload: Record<string, unknown>; destructive: boolean } | { ok: false; error: string }> {
    const serverId = String(payload["serverId"] ?? "").trim();
    const resolution = await this.opts.mcpServerProvider?.(serverId);
    if (!resolution?.ok) {
      return { ok: false, error: resolution?.message ?? `MCP server '${serverId || "(missing)"}' is not configured and enabled.` };
    }
    const argumentError = runtimeType === "mcp.call_tool" ? mcpArgumentError(resolution, payload) : undefined;
    if (argumentError) return { ok: false, error: argumentError };
    // The model-supplied id is dropped rather than forwarded: what reaches the runtime is the
    // host's own descriptor, credentials and tool policy included.
    const { serverId: _modelServerId, ...modelPayload } = payload;
    // Listing a server's tools or resources sends nothing but the request, to a server the user
    // configured and enabled (background discovery lists it anyway), so it is not gated. A call is
    // pre-approved only by the user's own "Always allow" for that tool, or a server set to run its
    // read-only tools unasked.
    const mcpTool = String(payload["toolName"] ?? "");
    const preApproved = runtimeType === "mcp.list_tools" || runtimeType === "mcp.list_resources"
      || (runtimeType === "mcp.call_tool" && !!resolution.autoApproval?.(mcpTool))
      || (runtimeType === "mcp.read_resource" && resolution.autoApproval?.(MCP_RESOURCES_APPROVAL) === "always");
    return {
      payload: { ...modelPayload, server: resolution.server, ...(preApproved ? { confirmed: true } : {}) },
      destructive: runtimeType === "mcp.call_tool" && !!resolution.destructive?.(mcpTool),
    };
  }

  /** One call from start to finish: the checks before it, the tool itself, and what follows. */
  private async *_runToolCall(tc: ToolUseBlock, batch: BatchReview, pendingMedia: MediaBlock[], job?: BackgroundJob): AsyncGenerator<AgentEvent, ToolResultBlock> {
    const { runtimeType, payload: requested } = this._dispatch(tc);
    let payload = job ? withLongerLimits(runtimeType, requested) : requested;
    const startedAt = Date.now();
    const editsAtStart = this._editSeq;

    const refused = this._toolValidationError(tc) ?? await this._preToolError(tc)
      ?? (yield* this._contractScopeGate(tc, payload)) ?? this._claimGate(tc, payload);
    if (refused) return yield* this._refuseCall(tc, refused, startedAt);

    this._noteToolUse(tc.name);
    // A database's values are not for the index, which is a file, or for whoever makes its embeddings.
    const similarCalls = databaseTool(tc.name) ? undefined : this.opts.agentMemoryIndex?.similarToolCalls(tc.name, tc.input, this.sessionId).catch(() => []);

    let mcpDestructive = false;
    if (runtimeType.startsWith("mcp.")) {
      const mcp = await this._resolveMcpCall(runtimeType, payload);
      if ("error" in mcp) return yield* this._refuseCall(tc, mcp, startedAt);
      if (mcp.destructive && this._activeRequestMode === "plan") {
        this._planRefusals++;
        return yield* this._refuseCall(tc, { ok: false, error: planModeMcpRefusal(String(payload["toolName"] ?? "")) }, startedAt);
      }
      payload = mcp.payload;
      mcpDestructive = mcp.destructive;
    }

    // Last moment at which the files this call is about to rewrite still hold their previous
    // content. Must stay ahead of the handler below, and must never throw.
    await this.opts.editDiffJournal?.captureBefore(tc.id, tc.name, payload);
    // A shell command's writes cannot be known before it runs: capture the working tree so the
    // claims can see afterwards what it changed (claims on, delegated lanes only).
    if (this.opts.claims?.beforeShell && SHELL_TOOLS.has(tc.name)) {
      try {
        await this.opts.claims.beforeShell();
        this._shellCaptured.add(tc.id);
      } catch { /* without a "before" there is nothing to diff; the command still runs */ }
    }

    let result: unknown;
    try {
      const outcome = toolHandlerFor(runtimeType)(job ? this._jobHost(job) : this._toolHost, { tc, runtimeType, payload, mcpDestructive, batch });
      result = isEventStream(outcome) ? yield* outcome : await outcome;
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    // Defence-in-depth: JSON.stringify(undefined) would crash _capToolResult and take down the turn.
    if (result === undefined) result = { ok: false, error: "Tool returned no result." };

    // Formatters finish before diagnostics and the journal's after-snapshot.
    // Send the original model input, never the credential-enriched dispatch payload.
    const hookOutcome = await this._runHook({ event: "PostToolUse", toolCallId: tc.id,
      toolName: tc.name, toolInput: tc.input, result, ok: isOk(result) });
    for (const message of hookOutcome.warnings ?? []) yield { type: "execution_diagnostic", level: "warn", message };
    result = withHookFeedback(result, hookOutcome.context);
    result = await this._withSimilarCalls(tc, result, similarCalls);

    const ok = isOk(result);
    result = this._annotateFileFreshness(tc.name, tc.input, result, ok, tc.id);
    result = await this._settleClaims(tc, result, ok);
    this._trackToolResultForNotes(tc.name, result);
    result = this._asJob(job, () => this._trackVerification(tc.name, tc.input, result, ok, editsAtStart));
    this._trackProcess(runtimeType, tc.input as Record<string, unknown>, result, ok);
    this._rememberCommand(tc.name, tc.input as Record<string, unknown>, result, ok);
    if (ok && tc.name === "file_write") result = await this._withWriteDiagnostics(result);
    if (ok) this._noteCheckers(result);

    const forModel = await this._modelCopy(tc, runtimeType, result, ok, pendingMedia);
    result = forModel.shown;
    const searched = !this._hidesValues(tc.name) && tc.name === "web_search" ? result as { hosted?: string; results?: unknown[] } | undefined : undefined;
    const summary = searched?.hosted
      ? hostedSearchSummary(searched.hosted, searched.results?.length ?? 0)
      : databaseTool(tc.name)
      ? summaryOf(tc.name, result, ok)
      : browserTool(tc.name)
      ? `${tc.name}: ${ok ? "completed" : String((result as Record<string, unknown> | undefined)?.["code"] ?? "failed")}`
      : describeOutcome(ok && this._readsPrivate(tc.name, tc.input) ? this._shownResult(tc, result) : result, ok);
    const block = this._resultBlock(tc, forModel.model);

    // Pair the before-snapshots with the files' current bytes. Reports the files whose content
    // genuinely differs, so a rejected approval or a failed match contributes nothing rather than
    // an empty diff.
    const diffs = this.opts.editDiffJournal ? await this.opts.editDiffJournal.captureAfter(tc.id, ok) : [];
    yield {
      type: "tool_call_result",
      toolCallId: tc.id,
      toolName: tc.name,
      ok,
      summary,
      result: this._shownResult(tc, result),
      elapsedMs: Math.max(Date.now() - startedAt, 0),
      ...(diffs.length ? { diffs } : {}),
    };
    if (ok) this._noteUntrustedContent(runtimeType);

    // Remember a missing executable so later calls are refused without spawning, and say so once in
    // the transcript: the user has to install it for the run to make progress, which is not
    // something to leave buried in a failed tool card.
    if (this._recordMissingCommand(result)) yield missingCommandNotice(result);
    return block;
  }

  /** What a command turned out to do is worth knowing in the next chat too (project-commands.ts). */
  private _rememberCommand(toolName: string, input: Record<string, unknown>, result: unknown, ok: boolean): void {
    const memory = this.opts.commandMemory;
    if (!memory || (toolName !== "shell_run" && toolName !== "process_start") || !input.command) return;
    const row = (result ?? {}) as Record<string, unknown>;
    // Refused by the user or a rule: nothing was learnt about the command.
    if (!ok && !row.missingCommand) return;
    const process = row.process as { status?: string; exitCode?: number | null; problems?: string[] } | undefined;
    try {
      memory.record({
        command: String(input.command), args: Array.isArray(input.args) ? input.args.map(String) : [],
        ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
        ...(toolName === "process_start" ? { process: true } : {}),
        exitCode: (process ? process.exitCode : row.exitCode) as number | null | undefined,
        failed: !!row.missingCommand || row.timedOut === true || row.cancelled === true || process?.status === "failed",
        problems: (process?.problems ?? row.problems) as string[] | undefined,
      });
    } catch { /* a hint for later, never a reason to fail the call */ }
  }

  /** Keeps the list of processes the agent left running, as its own calls change it. */
  private _trackProcess(runtimeType: string, input: Record<string, unknown>, result: unknown, ok: boolean): void {
    if (!ok || !runtimeType.startsWith("system.process.")) return;
    const process = (result as { process?: { handleId?: string; displayCommand?: string; status?: string } }).process;
    const handleId = process?.handleId ?? String(input["handleId"] ?? "");
    if (!handleId) return;
    if (runtimeType === "system.process.stop" || (process?.status && process.status !== "running")) this._processes.delete(handleId);
    else if (runtimeType === "system.process.start") this._processes.set(handleId, { handleId, what: `\`${process?.displayCommand ?? "a process"}\``, startedAt: Date.now() });
  }

  /** Adds similar past calls to a successful result. The lookup started with the call, and a result
   *  never waits for it beyond this moment: it is a hint, not part of the answer. */
  private async _withSimilarCalls(tc: ToolUseBlock, result: unknown, lookup: ReturnType<AgentMemoryIndex["similarToolCalls"]> | undefined): Promise<unknown> {
    const index = this.opts.agentMemoryIndex;
    if (!index || !isOk(result) || databaseTool(tc.name) || this._readsPrivate(tc.name, tc.input)) return result;
    void index.indexToolCall(this.sessionId, tc.name, tc.input, result, this._iteration);
    const similar = await Promise.race([
      lookup ?? [],
      new Promise<never[]>((res) => setTimeout(() => res([]), SIMILAR_CALLS_GRACE_MS)),
    ]);
    if (similar.length === 0 || typeof result !== "object" || result === null || Array.isArray(result)) return result;
    return {
      ...result,
      _related: similar.map((s) => `${s.toolName} ${s.inputSummary} → "${s.resultSummary}" [ref:${s.sessionId.slice(-6)}:t${s.turnIndex}]`),
    };
  }

  /** Attaches post-write diagnostics so file_write reports its fallout in the same turn, matching
   *  the `diagnostics` field file_edit and the mutating code_* tools already carry. */
  private async _withWriteDiagnostics(result: unknown): Promise<unknown> {
    const writtenPath = (result as Record<string, unknown>)["path"];
    if (!this.opts.mutationDiagnosticsProvider || typeof writtenPath !== "string" || !writtenPath) return result;
    try {
      const diagnostics = await this.opts.mutationDiagnosticsProvider([writtenPath]);
      return diagnostics === undefined ? result : { ...(result as object), diagnostics };
    } catch { return result; /* the write succeeded; diagnostics are an enrichment */ }
  }

  /**
   * The model-facing copy of a result: image fields are pulled out into real vision blocks (or
   * described by the fallback model) instead of being JSON.stringify'd as unreadable, cap-eating
   * base64. `shown` is what the transcript gets, which needs the raw data URL to draw a thumbnail.
   */
  /**
   * Takes the sounds a tool returned out of its result and plays them to a model that can hear.
   * For one that cannot, what the tool measured is already in the result.
   */
  private _extractClips(value: Record<string, unknown>, pendingMedia: MediaBlock[]): Record<string, unknown> {
    const { clips, ...rest } = value;
    if (!Array.isArray(clips)) return value;
    const names: string[] = [];
    for (const { name, mediaType, data } of clips as Array<{ name: string; mediaType: string; data: string }>) {
      if (!this.takes("audio", mediaType)) continue;
      pendingMedia.push({ type: "audio", source: { type: "base64", media_type: mediaType, data }, name });
      names.push(name);
    }
    return names.length ? { ...rest, soundAttached: names } : rest;
  }

  /** Files an MCP result carried, written to the scratch folder and named by path. */
  private _keepReceivedFiles(toolName: string, value: Record<string, unknown>, pendingMedia: MediaBlock[]): Record<string, unknown> {
    const { files, ...rest } = value;
    if (!Array.isArray(files) || !files.length) return value;
    try {
      const saved = saveReceived(this.opts.workspaceRoot, toolName, files as ReceivedFile[]);
      saved.forEach((file, index) => {
        const kind = file.mimeType.startsWith("audio/") ? "audio" as const : undefined;
        if (!kind || file.bytes > MAX_CLIP_BYTES || !this.takes(kind, file.mimeType)) return;
        pendingMedia.push({ type: kind, source: { type: "base64", media_type: file.mimeType, data: (files[index] as ReceivedFile).data }, name: path.basename(file.path) });
      });
      return { ...rest, savedFiles: saved };
    } catch (error) {
      return { ...rest, filesError: `The files in this result could not be saved: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private async _modelCopy(tc: ToolUseBlock, runtimeType: string, result: unknown, ok: boolean, pendingMedia: MediaBlock[]): Promise<{ model: unknown; shown: unknown }> {
    const value = result as Record<string, unknown>;
    if (tc.name === "browser_run_script") return { model: await this._extractRunScriptImages(value, pendingMedia), shown: result };
    if ((runtimeType === "mcp.call_tool" || runtimeType === "mcp.read_resource") && Array.isArray(value?.["files"])) {
      const kept = this._keepReceivedFiles(tc.name, value, pendingMedia);
      return this._modelCopy(tc, runtimeType, kept, ok, pendingMedia);
    }
    if (Array.isArray(value?.["clips"])) {
      const { clips: _clips, ...shown } = value;
      const { model } = await this._modelCopy(tc, runtimeType, this._extractClips(value, pendingMedia), ok, pendingMedia);
      return { model, shown };
    }
    if ((runtimeType === "mcp.call_tool" || runtimeType === "mcp.read_resource") && Array.isArray(value?.["images"])) {
      const model = await this._extractMcpImages(tc.name, value, pendingMedia);
      // The transcript keeps a note of each image, not megabytes of base64.
      const images = (value["images"] as Array<{ mimeType?: string }>).map((image) => ({ mimeType: image.mimeType, omitted: true }));
      return { model, shown: { ...value, images } };
    }
    if (!ok) return { model: result, shown: result };
    const image = RESULT_IMAGES[tc.name];
    if (image && (!image.optional || typeof value[image.field] === "string")) {
      return { model: await this._extractImageForModel(tc.name, value, image.field, pendingMedia, image.describe), shown: result };
    }
    // Clean retained evidence adds no prompt overhead. Only a result that the host's deterministic
    // inspection classified as review-required gets this compact nudge.
    if (tc.name === "sequence_execute") return { model: withSequenceEvidenceGuidance(value), shown: result };
    return { model: result, shown: result };
  }

  /**
   * A turn carried out by an agent with its own loop. Blacksite's reminders, compaction and
   * automatic continuations are for the loop below and have no part in it; what the session still
   * does is offer its tools, show the work, gate it, and keep the history another model could
   * continue from.
   */
  private async *_sendExternal(agent: ExternalAgent, before: AgentMessage[], text: string, media: MediaBlock[] | undefined): AsyncGenerator<AgentEvent> {
    const checkpoints = this.opts.checkpointingEnabled !== false;
    // Where this turn's own messages begin. They are written again as they grow.
    let start = this.messages.length;
    let fullStart = this._fullHistory.length;
    const known = this._externalSession?.upTo === chatFingerprint(before) ? this._externalSession.id : undefined;
    this._iteration++;
    yield { type: "iteration_start", iteration: 1 };
    if (checkpoints) this._saveCheckpoint(true);
    const end = yield* runExternalTurn({
      agent,
      runtime: this.opts.runtime,
      workspaceRoot: this.opts.workspaceRoot,
      workspaceRoots: this.opts.workspaceRoots?.() ?? [this.opts.workspaceRoot],
      planMode: this._activeRequestMode === "plan",
      signal: this._signal,
      journal: this.opts.editDiffJournal,
      approve: (...args) => this._approvalGate(...args),
      beforeTool: async (tc) => (await this._preToolError(tc))?.error,
      afterTool: async (tc, result, ok) => {
        const outcome = await this._runHook({ event: "PostToolUse", toolCallId: tc.id, toolName: tc.name, toolInput: tc.input, result, ok });
        return [...(outcome.warnings ?? []), ...(outcome.context ?? [])];
      },
      runTool: (name, input) => this._runForExternal(name, input),
      describe: describeOutcome,
      record: (messages) => {
        this.messages.splice(start, Infinity, ...messages);
        this._fullHistory.splice(fullStart, Infinity, ...messages);
        if (checkpoints) this._saveCheckpoint();
      },
      steersWaiting: () => this._steers.length > 0,
      takeSteers: () => {
        const prompts = this._steers.map((steer) => ({ text: steer.text, media: this._receivable(steer.media) }));
        const ids = this._deliverSteers();
        start = this.messages.length;
        fullStart = this._fullHistory.length;
        return { ids, prompts };
      },
      contextReported: (used, size) => {
        this._pressure.report(used);
        this.opts.contextLength = size;
        return { type: "runtime_state", state: this.runtimeState };
      },
      spent: ({ input, output, cacheRead, cacheWrite }) => ({
        type: "usage_update", inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
        provider: this.provider, model: this.opts.model,
      }),
      readUntrusted: (source) => { this._untrustedSources.add(source); },
      running: (turn) => { this._externalTurn = turn; },
    }, {
      sessionId: known,
      transcript: () => chatTranscript(before, this._compressedSummary),
      text, media, model: this.opts.model,
      planMode: this._activeRequestMode === "plan",
      // The same in every mode, because a conversation is given them once; what a mode rules out is
      // refused when it is called.
      tools: offeredTools(this._getTools("general")),
      guidance: this._requestGuidance(),
    });
    this._externalSession = end.sessionId ? { id: end.sessionId, upTo: chatFingerprint(this.messages) } : undefined;
    this._lastStopReason = end.stopReason;
    if (end.error) yield { type: "error", message: end.error };
    yield { type: "runtime_state", state: this.runtimeState };
    const finished = end.stopReason === "end_turn";
    if (checkpoints && !finished) this._saveCheckpoint(true);
    // Cleared only once the host has handled the end of the turn: see the end of _sendCore.
    try {
      yield { type: "turn_complete", stopReason: end.stopReason, iterations: 1 };
    } finally {
      if (checkpoints && finished) clearCheckpoint(this.opts.context);
    }
  }

  /** The mode's instructions for this request, and the user's own wishes about wording. */
  private _requestGuidance(): string {
    return [this._requestModePrompt, this.opts.communicationPrompt?.() ?? ""].filter(Boolean).join("\n\n");
  }

  /** One of Blacksite's own tools, called by an agent with its own loop. */
  private async *_runForExternal(name: string, input: Record<string, unknown>): AsyncGenerator<AgentEvent, HostToolRun> {
    const tc: ToolUseBlock = { type: "tool_use", id: `ext_${randomUUID().replace(/-/g, "").slice(0, 20)}`, name, input: coerceToolInput(name, input) };
    yield this._toolCallStart(tc);
    const media: MediaBlock[] = [];
    const steps = this._runToolCall(tc, { descriptions: new Map() }, media);
    let ok = false;
    for (;;) {
      const step = await steps.next();
      if (step.done) return { tc, block: step.value, ok, media: this._receivable(media) ?? [] };
      if (step.value.type === "tool_call_result") ok = step.value.ok;
      yield step.value;
    }
  }

  private _toolCallStart(tc: ToolUseBlock): AgentEvent {
    const { id, name } = tc;
    const input = this._shownInput(tc);
    const hidden = this._hidesValues(name);
    return {
      type: "tool_call_start", toolCallId: id, toolName: name,
      inputPreview: hidden ? "Browser/research parameters (exact values shown only during review)" : JSON.stringify(input).slice(0, 120),
      input,
    };
  }

  private async *_sendCore(userContent: string, sendOpts?: SendOptions): AsyncGenerator<AgentEvent> {
    const typed = sendOpts?.userText?.trim();
    if (typed) {
      this._userPrompts.push(typed.length > MAX_RECORDED_PROMPT_CHARS ? `${typed.slice(0, MAX_RECORDED_PROMPT_CHARS)}…` : typed);
      if (this._userPrompts.length > MAX_RECORDED_PROMPTS) this._userPrompts.splice(0, this._userPrompts.length - MAX_RECORDED_PROMPTS);
    }
    if (!sendOpts?.preserveRequestMode) {
      this._requestMode = sendOpts?.requestMode ?? "auto";
      this._activeRequestMode = resolveRequestMode(this._requestMode, userContent);
      this._requestModePrompt = buildRequestModePrompt(this._activeRequestMode);
    }
    // User-attached images become real vision blocks in the user turn when the model can see
    // them. A non-vision model gets the text only — the caller substitutes a text note and the
    // reference_* tools (with the vision fallback) remain the inspection path.
    const supportsVision = this.supportsVision;
    this._visionNoticeIssued = false;
    this._withheldToolImages = [];
    const withheldAttachments = (sendOpts?.withheldImages ?? 0) + (supportsVision ? 0 : sendOpts?.media?.filter((block) => block.type === "image").length ?? 0);
    const attachmentNotice = withheldAttachments > 0
      ? this._visionWithheldNotice(
        `${withheldAttachments} attached image${withheldAttachments === 1 ? " was" : "s were"}`,
        !!this.opts.visionFallbackProvider,
      )
      : null;
    const chatBefore = this.opts.externalAgent ? [...this.messages] : [];
    if (!this.opts.externalAgent) for (const note of this._jobNotes.splice(0)) this._providerTurnSession.appendUserText(note);
    this._providerTurnSession.appendUserText(userContent, this._receivable(sendOpts?.media));
    this._lastStopReason = undefined;
    this._pendingGate = undefined;
    this._autoContinueCount = 0;
    // A new request starts with no standing approvals. "Allow All" is an answer about the run it was
    // given in; carrying it into a later request would approve work the user has not seen yet.
    // A turn the harness starts to carry the same request on (the plan conductor, a Stop hook, a
    // resume) is that run, not a later one — clearing there made unattended work stop at the first
    // gated operation of every automatic turn.
    if (!continuesRequest(sendOpts?.origin) && !this.opts.approvalGrants) this._approvalGrants.clear();
    yield { type: "runtime_state", state: this.runtimeState };
    if (attachmentNotice) yield { type: "execution_diagnostic", level: "warn", message: attachmentNotice };
    if (this.opts.externalAgent) {
      yield* this._sendExternal(this.opts.externalAgent, chatBefore, userContent, this._receivable(sendOpts?.media));
      return;
    }
    if (!this.opts.contextLength && !this._contextLengthWarned) {
      this._contextLengthWarned = true;
      yield {
        type: "execution_diagnostic",
        level: "info",
        message: `Context window metadata is unavailable for model "${this.opts.model}". The percentage meter may read unknown, but compaction and emergency shedding stay active against a conservative assumed ${ASSUMED_CONTEXT_LENGTH.toLocaleString()}-token window so the session can't grow unbounded into a context-overflow error.`,
      };
    }
    const maxIter = this.opts.maxIterations ?? DEFAULT_MAX_ITER;
    const turnStartIteration = this._iteration;
    let autoContinueCount = 0;
    let awaitingPostToolContinuation = false;
    let toldToCarryOnPlanning = false;
    this._planRefusals = 0;
    this._lastToolRoundFingerprint = "";
    this._duplicateToolRoundCount = 0;
    this._duplicateToolRoundNudgeCount = 0;

    while (this._iteration - turnStartIteration < maxIter) {
      if (this._signal?.aborted) {
        this._lastStopReason = "cancelled";
        yield { type: "execution_diagnostic", level: "info", message: "Run cancelled before the next iteration started." };
        yield { type: "runtime_state", state: this.runtimeState };
        if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint(true);
        yield { type: "turn_complete", stopReason: "cancelled", iterations: this._iteration - turnStartIteration };
        return;
      }

      if (this._pauseRequested && this._iteration > turnStartIteration) {
        yield* this._finishJobs();
        if (this._signal?.aborted) continue;
        this._pauseRequested = false;
        this._lastStopReason = "paused";
        yield { type: "execution_diagnostic", level: "info", message: "Paused after the last tool round finished. Resume the run to continue from here." };
        yield { type: "runtime_state", state: this.runtimeState };
        if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint(true);
        yield { type: "turn_complete", stopReason: "paused", iterations: this._iteration - turnStartIteration };
        return;
      }

      this._iteration++;
      yield { type: "iteration_start", iteration: this._iteration };

      // A model turn is the decision boundary that needs fresh situational state.
      // Refresh again after every tool round, not only after a new user message, so
      // the agent never plans its next edit against pre-edit diagnostics or topology.
      await this._refreshWorkspaceContext();
      // Before the model sees its checklist: a scratch file it created and has since removed (by any
      // means, shell included) no longer owes a check or a note.
      const reconciled = this._reconcileEditDebtWithDisk();
      if (reconciled.length > 0) {
        yield {
          type: "execution_diagnostic",
          level: "info",
          message: `Dropped completion reminders for files that are no longer on disk: ${reconciled.join(", ")}.`,
        };
      }

      // Surface any diagnostics from a background compaction that finished since the last
      // iteration (a background task can't yield into the stream itself).
      for (const note of this._takePendingCompactionNotices()) {
        yield { type: "execution_diagnostic", level: note.level, message: note.message };
        yield { type: "runtime_state", state: this.runtimeState };
      }

      // Proactive compression before the send. Below the critical line there is slack, so
      // compaction runs in the background and its round-trip overlaps this turn rather than
      // stalling it; at or above the critical line we must free headroom before sending, so
      // we block (bounded) — awaiting a pass already running if there is one.
      // Phase 3: set older tool output aside before compaction is considered, at the turn's first
      // call or once the budget is crossed. Usually it makes compaction unnecessary.
      yield* this._ageContext(this._iteration === turnStartIteration + 1);

      if (this.opts.compressionProvider && this._lastInputTokens > 0) {
        const preTurnPct = this._compactionFillPct();
        const threshold = this.opts.compressionTriggerPct ?? 60;
        const compressible = this._compressibleMessageCount();
        if ((preTurnPct >= COMPACTION_CRITICAL_PCT || (this.opts.compressionMode === "paused" && preTurnPct >= threshold && !this._compactionSuspended)) && (this._compactionInFlight || compressible > 4)) {
          if (this._compactionSuspended && !this._compactionInFlight) {
            // Compaction is failing or not helping — don't waste the bounded wait on
            // another doomed call. Shed old tool output directly instead.
            const freed = this._emergencyTruncateOldestToolResults(this._shedTargetChars());
            yield {
              type: "execution_diagnostic",
              level: "info",
              message: freed > 0
                ? `Context at ${this._contextFillLabel(preTurnPct)} — ${this._compactionSuspensionReason}; shed ~${Math.round(freed / 1000)}k chars of old tool output instead.`
                : `Context at ${this._contextFillLabel(preTurnPct)} and ${this._compactionSuspensionReason} — nothing left to shed either.`,
            };
          } else {
            yield {
              type: "execution_diagnostic",
              level: "info",
              message: `Context at ${this._contextFillLabel(preTurnPct)} before model call — compacting to free headroom before sending…`,
            };
            const compaction = this._awaitCompactionBounded(this.opts.compressionProvider);
            yield { type: "runtime_state", state: this.runtimeState };
            await compaction;
            for (const note of this._takePendingCompactionNotices()) {
              yield { type: "execution_diagnostic", level: note.level, message: note.message };
            }
          }
          yield { type: "runtime_state", state: this.runtimeState };
        } else if (preTurnPct >= threshold && compressible > 4 && !this._compactionInFlight && !this._compactionSuspended) {
          yield {
            type: "execution_diagnostic",
            level: "info",
            message: `Context at ${this._contextFillLabel(preTurnPct)} — compacting ${compressible} older messages in the background…`,
          };
          void this._beginBackgroundCompaction(this.opts.compressionProvider, "auto");
          yield { type: "runtime_state", state: this.runtimeState };
        }
      }

      if (this._signal?.aborted) {
        this._lastStopReason = "cancelled";
        if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint(true);
        yield { type: "turn_complete", stopReason: "cancelled", iterations: this._iteration - turnStartIteration };
        return;
      }

      // What the user typed while the last step ran goes in now, after that step's tool results.
      const steered = this._deliverSteers();
      if (steered.length > 0) {
        yield { type: "steer_delivered", ids: steered };
        yield { type: "runtime_state", state: this.runtimeState };
      }
      yield* this._checkProcesses();
      yield* this._deliverJobs();

      let turnResult: ProviderTurnResult;
      /** Searches the provider has started inside this reply, by id: when, for how long they took. */
      const openSearches = new Map<string, { query: string; startedAt: number }>();
      /** Closes the rows of searches that will report nothing more, because their reply is over. */
      const closeSearches = (): AgentEvent[] => {
        const label = this._hostedSearchRoute()?.label ?? this.provider;
        const closed = [...openSearches].map(([toolCallId, { query, startedAt }]): AgentEvent => ({
          type: "tool_call_result", toolCallId, toolName: "web_search", ok: false,
          summary: `${label} searched for "${query}": the reply ended first`,
          result: { ok: false, hosted: label, query, error: "The reply ended before the search finished." },
          elapsedMs: Date.now() - startedAt,
        }));
        openSearches.clear();
        return closed;
      };

      try {
        const streamEvents = new ProviderTurnEventQueue<ProviderTurnStreamEvent>();
        this._pressure.requestStarted();
        const turnPromise = this._providerTurnSession.runTurn({
          emit: (event) => streamEvents.push(event),
        }).then((result) => {
          streamEvents.close();
          return result;
        }).catch((err) => {
          streamEvents.fail(err);
          throw err;
        });
        // A provider failure reaches us through the queue: fail() rejects the pending waiter, so
        // the for-await below throws and the catch handles it — which means the error path never
        // reaches `await turnPromise`, leaving that rejection unobserved. Node reports an
        // unobserved rejection as an unhandledRejection, and the extension host has no handler
        // for it, so what should have been a reported turn error crashed the host instead. Mark
        // it handled here; the real error still surfaces via streamEvents.
        void turnPromise.catch(() => { /* surfaced through streamEvents.fail() */ });

        for await (const ev of streamEvents) {
          if (ev.type === "text_delta") {
            yield { type: "text_delta", text: ev.text };
          } else if (ev.type === "thinking_delta") {
            yield { type: "thinking_delta", text: ev.text };
          } else if (ev.type === "provider_activity") {
            yield ev;
          } else if (ev.type === "turn_reset") {
            // The partial answer the user has been watching belongs to a generation that died.
            // Tell the webview to drop it so the retry's output replaces it rather than being
            // appended to it.
            yield* closeSearches();
            yield { type: "turn_reset", reason: ev.reason };
          } else if (ev.type === "notice") {
            // Out-of-band operational message from the provider layer (e.g. a retry
            // notice) — surface it as a diagnostic so the run stays observable.
            yield { type: "execution_diagnostic", level: ev.level, message: ev.message };
          } else if (ev.type === "tool_use_block") {
            yield this._toolCallStart(ev.block);
          } else if (ev.type === "hosted_search") {
            const label = this._hostedSearchRoute()?.label ?? this.provider;
            const input = { query: ev.query };
            const startedAt = openSearches.get(ev.id)?.startedAt;
            if (startedAt === undefined) yield { type: "tool_call_start", toolCallId: ev.id, toolName: "web_search", inputPreview: JSON.stringify(input).slice(0, 120), input };
            if (ev.pending) { openSearches.set(ev.id, { query: ev.query, startedAt: startedAt ?? Date.now() }); continue; }
            openSearches.delete(ev.id);
            // The reply was written from what the search found, whether or not its sources are listed.
            if (!ev.error) this._untrustedSources.add("web");
            yield {
              type: "tool_call_result",
              toolCallId: ev.id,
              toolName: "web_search",
              ok: !ev.error,
              summary: hostedSearchSummary(label, ev.results.length, ev.error),
              result: ev.error
                ? { ok: false, hosted: label, query: ev.query, error: ev.error }
                : { ok: true, hosted: label, query: ev.query, results: ev.results, ...(ev.suggestionsHtml ? { suggestionsHtml: ev.suggestionsHtml } : {}) },
              elapsedMs: startedAt === undefined ? 0 : Date.now() - startedAt,
            };
          } else if (ev.type === "usage_update") {
            this._recordUsage(ev);
            this._recordContextUsage(ev);
            const searches = (ev.webSearchRequests ?? 0) + this._separateSearches;
            this._separateSearches = 0;
            yield {
              type: "usage_update", inputTokens: ev.inputTokens, outputTokens: ev.outputTokens,
              cacheReadTokens: ev.cacheReadTokens, cacheWriteTokens: ev.cacheWriteTokens, serviceTier: ev.serviceTier,
              // Billing detail only the response knows; without it the cost estimate has to guess.
              ...(ev.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: ev.cacheWrite1hTokens } : {}),
              ...(searches ? { webSearchRequests: searches } : {}),
              ...(ev.costUsd !== undefined ? { costUsd: ev.costUsd } : {}),
              provider: this.provider, model: this.opts.model,
            };
            yield { type: "runtime_state", state: this.runtimeState };
            const pauEvent = this._buildPauReceiptEvent(ev);
            if (pauEvent) yield pauEvent;
          }
        }
        turnResult = await turnPromise;
        yield* closeSearches();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        yield* closeSearches();

        // Catalogs can lag a newly released model or advertise the broadest upstream route while
        // this request lands on a narrower one. Learn an explicit provider correction, scoped to
        // this provider/model, then rebuild the request once at the accepted ceiling. Switching
        // models later restores the matching correction rather than carrying this value globally.
        const observedOutputLimit = extractOutputTokenLimit(message);
        if (!this._signal?.aborted
          && isOutputTokenLimitErrorMessage(message)
          && observedOutputLimit
          && observedOutputLimit < this._effectiveMaxTokens()
          && autoContinueCount < MAX_INTERNAL_AUTO_CONTINUE_TURNS) {
          autoContinueCount++;
          this._autoContinueCount = autoContinueCount;
          this._learnedOutputCeilings[this._modelStateKey()] = observedOutputLimit;
          this._maxTokensOverride = observedOutputLimit;
          yield {
            type: "execution_diagnostic",
            level: "info",
            message: `Provider reported a ${observedOutputLimit}-token output ceiling for ${this.opts.model}. Applying it and retrying (${autoContinueCount}/${MAX_INTERNAL_AUTO_CONTINUE_TURNS})…`,
          };
          yield { type: "runtime_state", state: this.runtimeState };
          continue;
        }

        // The provider rejected the request outright — before any response streamed — because
        // it's bigger than it will accept (e.g. OpenRouter's "Prompt tokens limit exceeded: X
        // > Y", which can fire even when the model's *catalog* context length is much larger:
        // the catalog can report the max across several backing upstreams while this request
        // routed to one with a smaller real limit). This is the same failure the normalized
        // context_window_exceeded branch below recovers from — compact/shed, then retry — but
        // reaches here instead because it never got far enough to produce a turnResult at all.
        // Unlike that branch, nothing was appended to this.messages/_fullHistory for this
        // attempt (_appendAssistantTurn only runs after this catch block), so there's nothing
        // to pop before retrying.
        if (!this._signal?.aborted && isContextOverflowErrorMessage(message) && autoContinueCount < MAX_INTERNAL_AUTO_CONTINUE_TURNS) {
          autoContinueCount++;
          this._autoContinueCount = autoContinueCount;
          const observedLimit = extractContextOverflowLimit(message);
          if (observedLimit && (!this.opts.contextLength || observedLimit < this.opts.contextLength)) {
            // The catalog overpromised — correct downward for the rest of the session so the
            // proactive compaction trigger actually fires before this happens again.
            this.opts.contextLength = observedLimit;
            this._learnedContextLengths[this._modelStateKey()] = observedLimit;
          }
          yield {
            type: "execution_diagnostic",
            level: "info",
            message: `Provider turn failed: ${message} — compacting history and retrying (${autoContinueCount}/${MAX_INTERNAL_AUTO_CONTINUE_TURNS})…`,
          };
          const freed = yield* this._recoverContextOverflow();
          if (!freed) {
            this._lastStopReason = "context_window_exceeded";
            yield { type: "error", message: "Prompt exceeds the model's context window and cannot be reduced further. Start a new session, or choose a model with a larger context window." };
            yield { type: "runtime_state", state: this.runtimeState };
            if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint(true);
            yield { type: "turn_complete", stopReason: "context_window_exceeded", iterations: this._iteration - turnStartIteration };
            return;
          }
          yield { type: "runtime_state", state: this.runtimeState };
          continue;
        }

        const stopReason: AgentStopReason = this._signal?.aborted ? "cancelled" : "error";
        this._lastStopReason = stopReason;
        // One report per failure: the error event is the one the user sees, with what to do about it.
        yield stopReason === "cancelled"
          ? { type: "execution_diagnostic", level: "info", message: "Cancelled during provider turn." }
          : { type: "error", message };
        yield { type: "runtime_state", state: this.runtimeState };
        if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint(true);
        yield { type: "turn_complete", stopReason, iterations: this._iteration - turnStartIteration };
        return;
      }

      // Repair near-miss arguments (numeric strings, stringified JSON arrays, wrong-case
      // enums) before the turn is recorded, so recoverable slop executes instead of
      // bouncing back as a validation error that costs a whole model turn. Deliberately
      // done BEFORE _appendAssistantTurn: history and dispatch then agree by construction
      // (what the transcript replays is what actually ran), instead of relying on the
      // recorded blocks sharing object identity with turnResult.toolCalls.
      for (const tc of turnResult.toolCalls) {
        tc.input = coerceToolInput(tc.name, tc.input);
      }

      this._appendAssistantTurn(turnResult);
      this._lastStopReason = turnResult.stopReason;

      if (turnResult.stopReason === "protocol_violation") {
        // Reported once, by the error event below.
      } else if (turnResult.stopReason === "max_tokens") {
        // Recovered below while retries last; only the cut-off that stands is worth a warning.
        yield { type: "execution_diagnostic", level: autoContinueCount < MAX_INTERNAL_AUTO_CONTINUE_TURNS ? "info" : "warn", message: "Output token limit reached - the model response was cut off. Increase max tokens or enable compression to avoid this." };
      } else if (turnResult.stopReason === "refusal") {
        // Reported as what it is. It is deliberately NOT part of _truncatedTurn below: a refusal
        // is a completed response, so the truncation-recovery path would revert it and re-ask
        // with a doubled output budget, spending turns to be refused again.
        yield { type: "execution_diagnostic", level: "warn", message: "The provider declined to complete this response (content filter or guardrail). Rephrasing the request is more likely to help than retrying it." };
      } else if (turnResult.stopReason !== "end_turn" && turnResult.stopReason !== "tool_use") {
        yield { type: "execution_diagnostic", level: "warn", message: `Agent stopped early: ${turnResult.stopReason.replace(/_/g, " ")}` };
      }

      /* The prompt overflowed the model's context window. This is the mirror image of a max_tokens
         cut-off and needs the opposite response: shrink the *input*. It is deliberately handled
         before the truncation-recovery branch below, which reacts to a cut-off turn by doubling the
         output budget — on a context overflow that grows the very request that just overflowed and
         re-provokes the same error until the auto-continue allowance is spent.

         Revert the (unusable) turn, compact, and shed the oldest large tool results if compaction
         couldn't free enough, then retry the same request against the smaller history. */
      if (turnResult.stopReason === "context_window_exceeded" && autoContinueCount < MAX_INTERNAL_AUTO_CONTINUE_TURNS) {
        this.messages.pop();
        this._fullHistory.pop();
        autoContinueCount++;
        this._autoContinueCount = autoContinueCount;
        yield {
          type: "execution_diagnostic",
          level: "info",
          message: `The prompt exceeded the model's context window. Compacting history and retrying (${autoContinueCount}/${MAX_INTERNAL_AUTO_CONTINUE_TURNS})…`,
        };

        const freed = yield* this._recoverContextOverflow();
        if (!freed) {
          this._lastStopReason = "context_window_exceeded";
          yield { type: "error", message: "Prompt exceeds the model's context window and cannot be reduced further. Start a new session, or choose a model with a larger context window." };
          yield { type: "runtime_state", state: this.runtimeState };
          if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint(true);
          yield { type: "turn_complete", stopReason: "context_window_exceeded", iterations: this._iteration - turnStartIteration };
          return;
        }
        yield { type: "runtime_state", state: this.runtimeState };
        continue;
      }

      // Tool calls that stopped cleanly (end_turn/tool_use) but fail schema validation are
      // NOT handled here by discarding the whole turn. That threw away the model's valid
      // tool calls alongside the bad one and, after a few imperfect turns, killed the run.
      // Instead each malformed call is answered per-tool with a precise error result during
      // execution below (see the validateToolInput gate), so the valid calls still run and
      // the model can correct just the offending call on its next turn — the modern,
      // non-fatal contract. Truncated turns (empty args from a max_tokens/protocol_violation
      // cut-off) are a different failure mode and are still recovered by reverting +
      // escalating in the branch just below.

      // Auto-recover from truncated tool calls: when the model hits the output token limit
      // mid tool-call, the arguments arrive empty. A complete-but-empty tool call is normal
      // for no-arg tools (memory_read, plan_list defaults) and arrives with stopReason
      // "tool_use" — NOT a truncation. A truncated partial tool call instead surfaces as a
      // terminal "max_tokens" (no block completed) or, once normalized, "protocol_violation"
      // (a partial block was emitted with non-tool_use stop). Only those two signals, paired
      // with an empty input, indicate truncation — otherwise the empty call would be executed
      // blind. Revert the malformed turn, compress/escalate, and retry with a recovery prompt.
      const _truncatedTurn = turnResult.stopReason === "max_tokens" || turnResult.stopReason === "protocol_violation";
      const _malformedCalls = _truncatedTurn
        ? turnResult.toolCalls.filter(
            (tc) => !tc.input || Object.keys(tc.input as Record<string, unknown>).length === 0,
          )
        : [];
      if (_malformedCalls.length > 0 && autoContinueCount < MAX_INTERNAL_AUTO_CONTINUE_TURNS) {
        this.messages.pop();
        this._fullHistory.pop();
        autoContinueCount++;
        this._autoContinueCount = autoContinueCount;
        const callNames = _malformedCalls.map((tc) => tc.name).join(", ");
        // Escalate the output token budget so the retry has more headroom.
        const previousMaxTokens = this._effectiveMaxTokens();
        this._maxTokensOverride = this._clampToOutputCeiling(Math.min(previousMaxTokens * 2, this._maxEscalationCeiling()));
        const budgetMessage = this._maxTokensOverride > previousMaxTokens
          ? `Escalating output budget to ${this._maxTokensOverride} tokens`
          : `Already at the detected ${this._maxTokensOverride}-token model ceiling; retrying in a fresh turn`;
        yield {
          type: "execution_diagnostic",
          level: "info",
          message: `Truncated tool call(s) [${callNames}] — response cut off before arguments were populated. ${budgetMessage} (${autoContinueCount}/${MAX_INTERNAL_AUTO_CONTINUE_TURNS})…`,
        };
        if (this.opts.compressionProvider && (this._compactionInFlight || this._compressibleMessageCount() > 4)) {
          yield { type: "runtime_state", state: this.runtimeState };
          await this._awaitCompactionBounded(this.opts.compressionProvider);
          for (const note of this._takePendingCompactionNotices()) {
            yield { type: "execution_diagnostic", level: note.level, message: note.message };
          }
          yield { type: "runtime_state", state: this.runtimeState };
        }
        this._providerTurnSession.appendUserText(
          `Your last response was cut off by the output token limit before the tool arguments for [${callNames}] were populated. ` +
          `Please retry. If writing large files, split the content into smaller sections across multiple tool calls.`,
        );
        yield { type: "runtime_state", state: this.runtimeState };
        continue;
      }

      // Plain-text truncation (no tool call at all — just prose/reasoning cut off mid-stream):
      // unlike the malformed-tool-call case above, there is nothing invalid to revert, so the
      // truncated text stays in history and the model is asked to pick up where it left off,
      // with more headroom. Previously this fell straight through to the terminal return below
      // and silently ended the turn with a cut-off answer as "the response" — see the
      // execution logs this was diagnosed from.
      if (_truncatedTurn && turnResult.toolCalls.length === 0 && autoContinueCount < MAX_INTERNAL_AUTO_CONTINUE_TURNS) {
        autoContinueCount++;
        this._autoContinueCount = autoContinueCount;
        const previousMaxTokens = this._effectiveMaxTokens();
        this._maxTokensOverride = this._clampToOutputCeiling(Math.min(previousMaxTokens * 2, this._maxEscalationCeiling()));
        const budgetMessage = this._maxTokensOverride > previousMaxTokens
          ? `Escalating output budget to ${this._maxTokensOverride} tokens`
          : `Already at the detected ${this._maxTokensOverride}-token model ceiling; continuing in a fresh turn`;
        yield {
          type: "execution_diagnostic",
          level: "info",
          message: `Response cut off by the output token limit. ${budgetMessage} (${autoContinueCount}/${MAX_INTERNAL_AUTO_CONTINUE_TURNS})…`,
        };
        if (this.opts.compressionProvider && (this._compactionInFlight || this._compressibleMessageCount() > 4)) {
          yield { type: "runtime_state", state: this.runtimeState };
          await this._awaitCompactionBounded(this.opts.compressionProvider);
          for (const note of this._takePendingCompactionNotices()) {
            yield { type: "execution_diagnostic", level: note.level, message: note.message };
          }
          yield { type: "runtime_state", state: this.runtimeState };
        }
        this._providerTurnSession.appendUserText(
          "Your last response was cut off by the output token limit. Continue exactly where you left off — do not repeat what you already wrote.",
        );
        yield { type: "runtime_state", state: this.runtimeState };
        continue;
      }

      if (turnResult.toolCalls.length === 0) {
        /* The model meant to finish, but the user said something while it was answering. Answer
           that in the same run rather than ending and making them wait for a new one; it also
           comes ahead of any closing reminder, which the next end_turn will raise if still due. */
        if (turnResult.stopReason === "end_turn" && this._steers.length > 0) {
          awaitingPostToolContinuation = false;
          const ids = this._deliverSteers();
          yield { type: "steer_delivered", ids };
          yield { type: "runtime_state", state: this.runtimeState };
          continue;
        }

        /* It has nothing left to do without what is still running. That is waited for here, at no
           cost, and handed over at the top of the loop: ending the turn would leave the work it
           started unused, and asking the model again would only have it say it is waiting. */
        if (turnResult.stopReason === "end_turn" && this._jobs.open.length > 0) {
          awaitingPostToolContinuation = false;
          yield* this._waitForJobs(this._jobs.open, () => this._jobs.finished.length > 0 || this._steers.length > 0 || this._pauseRequested);
          continue;
        }

        const shouldAutoContinue = awaitingPostToolContinuation
          && turnResult.stopReason === "end_turn"
          && turnResult.empty
          && autoContinueCount < MAX_INTERNAL_AUTO_CONTINUE_TURNS;

        if (shouldAutoContinue) {
          autoContinueCount += 1;
          this._autoContinueCount = autoContinueCount;
          yield {
            type: "execution_diagnostic",
            level: "info",
            message: `Post-tool response had no visible text - issuing internal continuation ${autoContinueCount}/${MAX_INTERNAL_AUTO_CONTINUE_TURNS}.`,
          };
          this._providerTurnSession.appendUserText(INTERNAL_AUTO_CONTINUE_PROMPT);
          yield { type: "runtime_state", state: this.runtimeState };
          continue;
        }

        /* A refusal is a rule of the mode, but some models take it for the user's "no" and stop
           there. Once per request: a plan that was finished anyway costs one line. */
        if (turnResult.stopReason === "end_turn" && this._planRefusals > 0 && !toldToCarryOnPlanning) {
          toldToCarryOnPlanning = true;
          this._planRefusals = 0;
          yield { type: "execution_diagnostic", level: "info", message: "The model stopped at a call plan mode refused. It was told to carry on with the plan." };
          this._providerTurnSession.appendUserText(PLAN_MODE_CARRY_ON);
          yield { type: "runtime_state", state: this.runtimeState };
          continue;
        }

        /* Completion gates. Harness-level nudges, not hard gates: a genuine end_turn that
           left edited files without a Codebase Map note, or without an explicit check against
           the post-edit state, gets a bounded number of forced continuations per gate before
           failing open — see MAX_NOTE_ENFORCEMENT_CONTINUATIONS and
           MAX_VERIFICATION_ENFORCEMENT_CONTINUATIONS. Both are nested under
           stopReason === "end_turn" so an error/cancelled/protocol_violation termination
           neither claims reminders it never issued nor clears the debt — that state should
           survive into a resumed session, not be silently forgotten because the turn ended
           abnormally.

           Whatever is outstanding goes out as ONE reminder. They used to be two sequential
           continuations, each costing a round trip and each ending in another closing line. */
        let noteReminderPaths: string[] | undefined;
        let verificationReminder: { paths: string[]; failedDetail?: string; openDetail?: string } | undefined;
        /* A delegated lane never spends its small budget on closing reminders: its edits and checks
           are relayed into the parent's own tracking, and the parent clears them once for the
           combined work. The lane still sees the checklist, so it can do them when they are cheap. */
        const forceCompletion = this.opts.delegatedLane !== true;

        if (turnResult.stopReason === "end_turn" && this._dirtyMapFiles.size > 0) {
          /* Never nag for a tool this session doesn't have. Without a graph
             provider GRAPH_TOOLS are never advertised, and the user can disable
             the note tools from settings — in either case the reminder asks for
             something impossible and burns the full continuation budget doing
             it. Drop the debt instead of spending turns on it.

             Outside "require" mode a note is a suggestion: it was listed in the checklist while
             the turn ran, and the turn ends without a forced continuation for it. What changed
             is recorded on the map automatically either way. */
          if (!this._mapNoteToolUsable() || this._mapNotesMode() !== "require" || !forceCompletion) {
            this._dirtyMapFiles.clear();
            this._noteEnforcementCount = 0;
          } else if (this._noteEnforcementCount < MAX_NOTE_ENFORCEMENT_CONTINUATIONS) {
            this._noteEnforcementCount += 1;
            noteReminderPaths = this._describeDebtPaths([...this._dirtyMapFiles]);
            yield {
              type: "execution_diagnostic",
              level: "info",
              message: `Edited without a Codebase Map note: ${noteReminderPaths.join(", ")} — issuing internal continuation ${this._noteEnforcementCount}/${MAX_NOTE_ENFORCEMENT_CONTINUATIONS}.`,
            };
          } else {
            // Cap exhausted — fail open rather than stall the session indefinitely.
            yield {
              type: "execution_diagnostic",
              level: "warn",
              message: `Finishing without a Codebase Map note for: ${[...this._dirtyMapFiles].join(", ")} after ${MAX_NOTE_ENFORCEMENT_CONTINUATIONS} reminder(s).`,
            };
            this._dirtyMapFiles.clear();
            this._noteEnforcementCount = 0;
          }
        }

        /* A response that changed files is not complete until it has run an explicit check
           against the post-edit state. Immediate diagnostics attached to mutation results do
           not count: the agent must deliberately choose the smallest relevant
           test/diagnostic/evidence pass after its final edit. */
        // A file nothing can check is settled as unchecked, which the checklist has said. Another
        // step could not add anything.
        const uncheckable = turnResult.stopReason === "end_turn" ? this._uncheckableFiles() : [];
        if (uncheckable.length > 0) {
          this._verification = recordCheck(this._verification, { passed: [], failed: [], unchecked: uncheckable }, "none available", `Nothing here can check ${uncheckable.join(", ")}.`, Date.now()) ?? this._verification;
          yield { type: "execution_diagnostic", level: "info", message: `Nothing here can check ${uncheckable.join(", ")}, so it is recorded as unchecked.` };
        }
        const owedChecks = this._outstandingVerificationFiles();
        if (turnResult.stopReason === "end_turn" && owedChecks.length > 0 && forceCompletion) {
          if (!this._verificationToolUsable()) {
            this._verification = {
              ...this._verification,
              status: "skipped",
              detail: "No verification tool is enabled in this session.",
              updatedAt: Date.now(),
            };
          } else if (this._verificationEnforcementCount < MAX_VERIFICATION_ENFORCEMENT_CONTINUATIONS) {
            this._verificationEnforcementCount += 1;
            verificationReminder = {
              paths: this._groupDebtByProject(this._describeDebtPaths(owedChecks)),
              failedDetail: this._verification.status === "failed" ? this._verification.detail : undefined,
              openDetail: this._inconclusiveCheck,
            };
            yield {
              type: "execution_diagnostic",
              level: "info",
              message: `Edit verification ${this._verification.status} for ${owedChecks.join(", ")} — issuing internal continuation ${this._verificationEnforcementCount}/${MAX_VERIFICATION_ENFORCEMENT_CONTINUATIONS}.`,
            };
          } else {
            this._verification = {
              ...this._verification,
              status: "skipped",
              detail: `Verification remained ${this._verification.status} after ${MAX_VERIFICATION_ENFORCEMENT_CONTINUATIONS} completion reminders.`,
              updatedAt: Date.now(),
            };
            yield {
              type: "execution_diagnostic",
              level: "warn",
              message: `Finishing with unverified edits: ${owedChecks.join(", ")}.`,
            };
          }
        }

        /* Once for each phase: an agent that ends its turn twice without asking has a reason to. */
        const unasked = turnResult.stopReason === "end_turn" && forceCompletion && this.opts.questionCardProvider
          ? (this.opts.planningProvider?.unaskedQuestions?.(this.sessionId) ?? []).filter(({ key }) => !this._remindedToAsk.has(key))
          : [];
        for (const { key } of unasked) this._remindedToAsk.add(key);

        if (noteReminderPaths || verificationReminder || unasked.length) {
          this._providerTurnSession.appendUserText(completionReminderPrompt(noteReminderPaths, verificationReminder, this._debtHint(), unasked));
          yield { type: "runtime_state", state: this.runtimeState };
          continue;
        }

        awaitingPostToolContinuation = false;
        this._autoContinueCount = autoContinueCount;
        // ProviderTurnResult carries no error-detail field alongside stopReason — this fires
        // when some gateway's raw finish_reason/stop_reason is literally the word "error" with
        // no accompanying error payload (if there were one, the stream-error path earlier in
        // the turn would already have thrown it as a ProviderStreamError instead of reaching
        // here). Name what's known at this call site since there's nothing more specific to say.
        if (turnResult.stopReason === "error") yield { type: "error", message: `Provider reported an error terminal state (${this.provider}/${this.opts.model} returned finish_reason "error" with no further detail).` };
        if (turnResult.stopReason === "protocol_violation") yield { type: "error", message: "Provider turn ended without a valid terminal event." };
        yield { type: "runtime_state", state: this.runtimeState };
        const clearAfterHandoff = this.opts.checkpointingEnabled !== false && turnResult.stopReason === "end_turn";
        if (this.opts.checkpointingEnabled !== false && !clearAfterHandoff) this._saveCheckpoint();
        /* A finished turn's checkpoint is cleared only after turn_complete has been handled. The
           host saves the conversation when it sees turn_complete, before the webview is told to
           draw the final reply; clearing first left a moment where neither the checkpoint nor the
           saved session held this turn, and a window that died drawing the reply lost all of it.
           `finally` so a consumer that stops iterating at turn_complete still clears it. */
        try {
          yield { type: "turn_complete", stopReason: turnResult.stopReason, iterations: this._iteration - turnStartIteration };
        } finally {
          if (clearAfterHandoff) clearCheckpoint(this.opts.context);
        }
        return;
      }

      autoContinueCount = 0;
      this._autoContinueCount = 0;
      this._maxTokensOverride = undefined; // successful tool use — reset any truncation escalation
      awaitingPostToolContinuation = true;
      // Everything from here to the end of the iteration (tool execution, history push,
      // compression, checkpoint) runs outside the streaming try/catch above. Wrap it
      // so that any uncaught exception produces a visible error event rather than
      // silently killing the generator and leaving the UI stuck in "streaming" state.
      try {

      // Pictures and sounds a tool returned, appended as sibling content in the same tool-result turn.
      const pendingMedia: MediaBlock[] = [];
      this._planRefusals = 0;
      const toolResults = yield* this._runToolCalls(turnResult.toolCalls, pendingMedia);

      if (this._withheldToolImages.length) {
        const withheld = this._withheldToolImages;
        this._withheldToolImages = [];
        const tools = [...new Set(withheld.map((entry) => entry.toolName))].join(", ");
        const notice = this._visionWithheldNotice(
          `${withheld.length} image${withheld.length === 1 ? "" : "s"} from ${tools} ${withheld.length === 1 ? "was" : "were"}`,
          withheld.every((entry) => entry.described),
        );
        if (notice) yield { type: "execution_diagnostic", level: "warn", message: notice };
      }
      this._providerTurnSession.appendToolResults(toolResults, pendingMedia.length ? pendingMedia : undefined);
      yield { type: "runtime_state", state: this.runtimeState };

      // Trigger compression when the context window is getting full. Below the critical
      // line, compact in the background so the summariser round-trip overlaps the next turn
      // instead of blocking here; at or above it, block (bounded) and shed as a last resort.
      if (this.opts.compressionProvider && this._lastInputTokens > 0) {
        const usedPct = this._compactionFillPct();
        const threshold = this.opts.compressionTriggerPct ?? 60;
        const compressible = this._compressibleMessageCount();
        if (usedPct >= threshold && compressible > 4) {
          if (usedPct >= COMPACTION_CRITICAL_PCT && this._compactionSuspended && !this._compactionInFlight) {
            // Compaction is failing or not helping — skip the wait and shed directly.
            const freed = this._emergencyTruncateOldestToolResults(this._shedTargetChars());
            yield freed > 0
              ? { type: "execution_diagnostic", level: "info", message: `Context at ${this._contextFillLabel(usedPct)} — ${this._compactionSuspensionReason}; shed ~${Math.round(freed / 1000)}k chars of old tool output instead.` }
              : { type: "execution_diagnostic", level: "warn", message: `Context at ${this._contextFillLabel(usedPct)} and ${this._compactionSuspensionReason} — nothing left to shed either.` };
            yield { type: "runtime_state", state: this.runtimeState };
          } else if (usedPct >= COMPACTION_CRITICAL_PCT || (this.opts.compressionMode === "paused" && !this._compactionSuspended)) {
            yield { type: "execution_diagnostic", level: "info", message: `Context at ${this._contextFillLabel(usedPct)} — compacting ${compressible} older messages before continuing…` };
            const compaction = this._awaitCompactionBounded(this.opts.compressionProvider);
            yield { type: "runtime_state", state: this.runtimeState };
            const outcome = await compaction;
            for (const note of this._takePendingCompactionNotices()) {
              yield { type: "execution_diagnostic", level: note.level, message: note.message };
            }
            if (outcome !== "compressed" && this._signal?.aborted) {
              // The wait ended because the user hit Stop, not because compaction failed.
              // Do NOT shed history: emergency truncation is irreversible, the run is
              // ending anyway, and the still-running background pass will summarise the
              // same prefix cleanly for a resumed session.
              yield { type: "execution_diagnostic", level: "info", message: "Cancelled while waiting for compaction — leaving history untouched." };
            } else if (outcome !== "compressed") {
              // Compaction didn't free headroom in time (skipped, failed, or still running past
              // the deadline): shed the oldest large tool-result payloads in place so context
              // can't grow into a 400.
              const detail = outcome === "failed" && this._lastCompressionError
                ? `: ${this._lastCompressionError}`
                : outcome === "timed_out"
                ? " (still running in the background)"
                : "";
              const freed = this._emergencyTruncateOldestToolResults(this._shedTargetChars());
              yield freed > 0
                ? { type: "execution_diagnostic", level: "info", message: `Compaction did not free enough${detail}. Shed ~${Math.round(freed / 1000)}k chars of old tool output to stay under the context limit.` }
                : { type: "execution_diagnostic", level: "info", message: `Compaction did not complete in time${detail} — session continues at full context.` };
            }
            yield { type: "runtime_state", state: this.runtimeState };
          } else if (!this._compactionInFlight && !this._compactionSuspended) {
            yield { type: "execution_diagnostic", level: "info", message: `Context at ${this._contextFillLabel(usedPct)} — compacting ${compressible} older messages in the background…` };
            void this._beginBackgroundCompaction(this.opts.compressionProvider, "auto");
            yield { type: "runtime_state", state: this.runtimeState };
          }
          // else: a background pass is already running, or the circuit is open and below the
          // critical line — nothing to do until either the pass lands or the line is crossed.
        } else if (usedPct >= threshold && !this._saidNothingToCompress) {
          // Once per crossing. This check runs after every tool round, and nothing changes between them.
          this._saidNothingToCompress = true;
          yield { type: "execution_diagnostic", level: "info", message: `Context at ${this._contextFillLabel(usedPct)} — not enough history to compress yet (${this.messages.length} messages).` };
        } else if (usedPct < threshold) {
          this._saidNothingToCompress = false;
        }
      }

      const duplicateRound = this._observeToolRound(turnResult.toolCalls, toolResults);
      if (duplicateRound) {
        yield {
          type: "execution_diagnostic",
          level: "info",
          message: `${duplicateRound.rounds} identical tool rounds (${duplicateRound.tools}) returned no new evidence — asking the agent to choose a different next step (${this._duplicateToolRoundNudgeCount}/${MAX_DUPLICATE_TOOL_ROUND_NUDGES}).`,
        };
        this._providerTurnSession.appendUserText(duplicateToolRoundPrompt(duplicateRound.rounds, duplicateRound.tools));
      }

      // #20: rounds that differ on the surface but bring the task no closer. Reported with their
      // evidence; in nudge mode the agent is also asked to change approach.
      for (const signal of this._progress?.observe(turnResult.toolCalls, toolResults) ?? []) {
        this._uncollectedProgress.push({ kind: signal.kind, detail: signal.detail });
        if (this._uncollectedProgress.length > 20) this._uncollectedProgress.shift();
        yield {
          type: "execution_diagnostic",
          level: "info",
          message: `Progress check (${signal.kind.replace(/_/g, " ")}): ${signal.detail} ${signal.falsePositive}`,
        };
        if (this.opts.progressSignals?.mode === "nudge") this._providerTurnSession.appendUserText(progressPrompt(signal));
      }

      if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint();

      } catch (toolErr) {
        // A tool or post-tool step threw unexpectedly. Emit a visible error event so
        // the webview can recover (setRunning(false)) instead of staying frozen.
        const msg = toolErr instanceof Error ? toolErr.message : String(toolErr);
        const stopReason: AgentStopReason = this._signal?.aborted ? "cancelled" : "error";
        this._lastStopReason = stopReason;
        yield stopReason === "cancelled"
          ? { type: "execution_diagnostic", level: "info", message: "Cancelled during tool execution." }
          : { type: "error", message: `Unexpected error during tool execution: ${msg}` };
        yield { type: "runtime_state", state: this.runtimeState };
        if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint(true);
        yield { type: "turn_complete", stopReason, iterations: this._iteration - turnStartIteration };
        return;
      }
    }

    yield* this._finishJobs();
    this._lastStopReason = "max_iterations";
    yield {
      type: "execution_diagnostic",
      level: "warn",
      message: this.opts.checkpointingEnabled === false
        ? `Reached the configured ${maxIter}-iteration limit before the agent produced a terminal response. Continue the conversation to resume from the current workspace state.`
        : `Reached the configured ${maxIter}-iteration limit before the agent produced a terminal response. Progress has been checkpointed; continue the conversation to resume from the current workspace state.`,
    };
    yield { type: "runtime_state", state: this.runtimeState };
    if (this.opts.checkpointingEnabled !== false) this._saveCheckpoint(true);
    yield { type: "turn_complete", stopReason: "max_iterations", iterations: this._iteration - turnStartIteration };
  }


}

// ── Anthropic → OpenAI message conversion ─────────────────────────────────────

/**
 * Guarantee referential integrity between tool_use and tool_result blocks before the
 * history is handed to any provider. A pair can lose one side when a compression
 * boundary falls between an assistant tool_use and its result (the result is kept while
 * its call is summarised away), or when a run is cancelled after the assistant tool_use
 * is recorded but before its results are appended. Every provider — OpenAI/OpenRouter,
 * Bedrock, and Anthropic — rejects such orphans with a 400 (e.g. OpenRouter's
 * "No tool call found for function call output with call_id …").
 *
 * - Drops tool_result blocks whose tool_use_id has no preceding tool_use.
 * - Synthesises a placeholder result for any tool_use that never received one, so an
 *   interrupted/trailing tool_use cannot strand an unanswered assistant tool_calls
 *   message.
 *
 * Applied at each send site rather than inside the converters so the converters stay
 * pure 1:1 mappers.
 */
/**
 * Filters SERVICE_TOOLS to the provider families whose credentials are configured
 * (github/gitlab/jira/confluence/salesforce), so the advertised catalog reflects real
 * capability. An undefined set means "no credential info supplied" ⇒ advertise all
 * (back-compat for callers that don't resolve credentials up front).
 */
export function filterConfiguredServiceTools(configured: ReadonlySet<string> | undefined): ToolDefinition[] {
  if (!configured) return SERVICE_TOOLS;
  return SERVICE_TOOLS.filter((t) => configured.has(t.name.split("_")[0] ?? ""));
}

/**
 * OpenAI-format twin of appendWorkspaceContextTail: append the live workspace block as a
 * trailing user message AFTER any cache breakpoints were placed, so the stable
 * conversation prefix stays cache-eligible and only this per-turn block rides uncached.
 * A separate trailing user message (rather than fusing into the previous user text) keeps
 * the marked blocks byte-stable across tool rounds; OpenAI accepts consecutive same-role
 * messages and OpenRouter/Anthropic merge them into one turn. Never mutates the input.
 */

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Reduce a spawned command to the bare executable name used to key missing-command state:
 *  drops any directory part and the Windows extension/shim suffix, so "npm", "npm.cmd" and
 *  "C:\\Program Files\\nodejs\\npm.cmd" are all one identity. Mirrors the runtime's own
 *  normalization (missing-command.ts) so both sides agree on what "the same tool" means. */
function normalizeExecutableName(command: string): string {
  const base = command.trim().replace(/\\/g, "/").split("/").pop() ?? command.trim();
  return base.replace(/\.(exe|cmd|bat|ps1|com)$/i, "").toLowerCase();
}

/**
 * True when a shell line actually *invokes* `name`, rather than merely mentioning it.
 *
 * Anchored to the positions a command can start from — the beginning of the line, or right
 * after a separator (`&&`, `||`, `;`, `|`, a newline, or a subshell paren). Matching the
 * bare name anywhere would block legitimate work that only refers to the tool in passing
 * (`grep npm package.json`, `echo "install npm first"`), which is a worse failure than
 * missing a retry: the guard exists to stop a doomed loop, not to police vocabulary.
 */
export function shellLineInvokes(line: string, name: string): boolean {
  if (!line.includes(name)) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Optional leading path and an optional Windows shim suffix, so "./npm" and "npm.cmd"
  // are recognised the same way normalizeExecutableName would.
  return new RegExp(
    String.raw`(?:^|[;|&\n(]|\|\||&&)\s*(?:[^\s;|&]*[/\\])?${escaped}(?:\.(?:exe|cmd|bat|ps1|com))?(?=\s|$|[;|&])`,
    "i",
  ).test(line);
}

/** An AbortError, thrown when a retry loop notices the run was cancelled between attempts. */
/** Parses a "data:<mediaType>;base64,<data>" URL, as produced by reference_zoom_image. */
function parseDataUrl(dataUrl: string): { mediaType: string; data: string } | null {
  const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(dataUrl);
  return match ? { mediaType: match[1]!, data: match[2]! } : null;
}
