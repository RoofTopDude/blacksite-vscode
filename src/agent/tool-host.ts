/* What a tool handler may use of the session that runs it.
 *
 * Handlers live outside agent-session.ts, one per family (tool-handlers.ts, lanes.ts). This is the
 * whole of what they can reach: anything not listed here is the session's own business. */
import type { ToolUseBlock } from "@blacksite-agent/llm";
import type { ResearchContext } from "../browser/approval-types.js";
import type {
  AgentEvent, AgentSessionOptions, ApprovalChoices, ApprovalReviewVerdict,
} from "./contracts.js";
import type { ApprovalScope } from "../approval-scope.js";
import type { PendingGateState, SessionRuntimeState } from "../session-state.js";
import type { QCardQuestion } from "../shared/questions.js";
import type { PreviewProblem } from "../question-previews.js";
import type { ActiveRequestMode } from "../request-modes.js";
import type { ToolOutputStore } from "./tool-output-store.js";

export type Payload = Record<string, unknown>;

/** One call, resolved to the operation it asks for. */
export interface ToolCall {
  tc: ToolUseBlock;
  runtimeType: string;
  payload: Payload;
  /** The server marks this MCP tool as destructive, so it is gated as a destructive operation. */
  mcpDestructive: boolean;
  /** Verdicts and wording from reviewing the model's whole batch before running it. */
  batch: BatchReview;
}

export interface BatchReview {
  verdicts?: Readonly<Record<string, ApprovalReviewVerdict>>;
  descriptions: ReadonlyMap<string, string>;
}

export interface GateOutcome { granted: boolean; deniedByPolicy: boolean; deferredMessage?: string }

export interface ToolHost {
  readonly opts: AgentSessionOptions;
  readonly sessionId: string;
  readonly signal: AbortSignal | undefined;
  readonly requestMode: ActiveRequestMode;
  readonly runtimeState: SessionRuntimeState;
  readonly toolOutput: ToolOutputStore;
  /** What the user calls this chat: how it began. */
  chatTitle(): string | undefined;

  // Approvals and questions
  /** The turn's standing permission to edit files, given by an "allow all" on an edit. */
  editsAllowed(): boolean;
  allowEdits(): void;
  approve(
    tc: ToolUseBlock, scope: ApprovalScope, description: string, unrecognizedCommand: boolean | undefined,
    input: Payload, batchReviews?: Readonly<Record<string, ApprovalReviewVerdict>>, choices?: ApprovalChoices,
  ): AsyncGenerator<AgentEvent, GateOutcome>;
  /** Records (or clears) what the run is blocked on and saves it, so a restart can show it again. */
  setPendingGate(gate: PendingGateState | undefined): AgentEvent;
  /** Saves the session now, when this session keeps checkpoints. */
  saveCheckpoint(): void;

  // Editing
  journalBeforeApply(tc: ToolUseBlock): ((paths: string[]) => Promise<void>) | undefined;

  // Previews and the browser
  projectCss(): { css: string; origin: string };
  /** Builds and checks a question's previews in place. `reject` says the agent still has a try
   *  left to fix the broken ones before the question goes ahead without them. `pictures` holds how
   *  each looked, per question, by option key; the question's own preview is under "". */
  prepareQuestionPreviews(questions: QCardQuestion[]): Promise<{ problems: PreviewProblem[]; reject: boolean; pictures: Array<ReadonlyMap<string, string>> }>;
  /** Stops browser tools for the session once the runtime has proved to be missing. */
  noteBrowserResult(result: unknown): void;
  /** Whether the model can be played or shown a clip of this type, rather than told about it. */
  takes(kind: "audio" | "video", mediaType: string): boolean;
  browserUnavailable(): boolean;
  researchContext(): ResearchContext;

  // The session's own tools
  searchTools(toolCallId: string, payload: Payload): unknown;
  readTranscript(payload: Payload): unknown;
  memory(op: string, payload: Payload): unknown;
  searchMemory(payload: Payload): Promise<unknown>;
  refreshWorkspace(): Promise<unknown>;
  contextTool(payload: Payload): unknown;
  backgroundTool(payload: Payload): AsyncGenerator<AgentEvent, unknown>;
  /** Set for a call running in the background: keeps its output for a look at it meanwhile. */
  keepOutput?(text: string): void;
  /** A set-aside result was read back, which the context report counts. */
  noteRecovery(payload: Payload): void;
  loadedSkills(): readonly string[];
  keepSkill(name: string, markdown: string): void;

  // Services, lanes and the runtime
  withServiceCredentials(runtimeType: string, payload: Payload): Promise<Payload>;
  relayLaneEvent(event: AgentEvent, inputs: Map<string, Payload>): void;
  advertisedToolNames(): string[];
}

export type ToolHandler = (host: ToolHost, call: ToolCall) => unknown | Promise<unknown> | AsyncGenerator<AgentEvent, unknown>;
