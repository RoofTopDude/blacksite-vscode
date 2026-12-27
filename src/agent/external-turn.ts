/**
 * One turn of an agent that runs its own loop (see external-agent.ts), told in the session's own
 * events: its tool calls become transcript rows, its permission requests go through the session's
 * approval gate, and its files are snapshotted so they can be reviewed and rewound.
 */

import { createHash, randomUUID } from "node:crypto";
import type { AgentMessage, ContentBlock, MediaBlock, ToolUseBlock } from "@blacksite-agent/llm";
import type { LocalRuntime } from "@blacksite/local-runtime";
import { commandApprovalScope, type ApprovalScope } from "../approval-scope.js";
import type { AcpPermissionOption, AcpStopReason, AcpToolCall } from "../external-agent/acp-protocol.js";
import {
  absolutePath, callKind, callPaths, callTitle, changedFiles, commandCwd, commandLine, commandShown, editsFiles, EXTERNAL_TOOL, isFinished, pathsOutside, toolResult, toolRow, workspacePath,
  type ExternalToolRow,
} from "../external-agent/acp-tools.js";
import type { ExternalAgent, ExternalTurn, ExternalTurnInput, PermissionAnswer } from "../external-agent/external-agent.js";
import type { AgentStopReason } from "../session-state.js";
import type { AgentEvent, AgentSessionOptions, ApprovalChoices } from "./contracts.js";
import { EDIT_WRITE_SCOPE } from "./tool-handlers.js";
import type { ToolHost } from "./tool-host.js";

export interface ExternalTurnHost {
  readonly agent: ExternalAgent;
  readonly runtime: Pick<LocalRuntime, "shellLineOutcome">;
  readonly workspaceRoot: string;
  readonly workspaceRoots: readonly string[];
  readonly planMode: boolean;
  readonly signal: AbortSignal | undefined;
  readonly journal?: AgentSessionOptions["editDiffJournal"];
  approve: ToolHost["approve"];
  /** The user's PreToolUse hooks: why a call must not go ahead, if one says so. The agent only waits
   *  for an answer about calls it asks about, so those are the ones a hook can stop. */
  beforeTool(tc: ToolUseBlock): Promise<string | undefined>;
  /** The user's PostToolUse hooks, once a call has run: what they had to say. */
  afterTool(tc: ToolUseBlock, result: unknown, ok: boolean): Promise<string[]>;
  describe(result: unknown, ok: boolean): string;
  /** What the turn has said and done since it began, or since the last message was added to it. */
  record(messages: AgentMessage[]): void;
  steersWaiting(): boolean;
  /** Messages the user sent meanwhile, now recorded as part of the chat. */
  takeSteers(): { ids: string[]; prompts: Array<{ text: string; media?: MediaBlock[] }> };
  /** The agent's own count of its context. */
  contextReported(used: number, size: number): AgentEvent;
  readUntrusted(source: string): void;
  /** The turn as it runs, so a message typed meanwhile can wake it. */
  running(turn: ExternalTurn | undefined): void;
}

export interface ExternalTurnEnd {
  stopReason: AgentStopReason;
  /** The agent conversation to carry on with, when it holds everything this turn did. */
  sessionId?: string;
  error?: string;
}

const STOP_REASONS: Readonly<Record<AcpStopReason, AgentStopReason>> = {
  end_turn: "end_turn", max_tokens: "max_tokens", max_turn_requests: "max_iterations", refusal: "refusal", cancelled: "cancelled",
};

/** Kinds of call whose results somebody other than the user wrote. "other" is mostly MCP tools. */
const UNTRUSTED: Readonly<Record<string, string>> = { fetch: "web", other: "mcp" };

interface Call {
  tc: ToolUseBlock;
  acp: AcpToolCall;
  row: ExternalToolRow;
  startedAt: number;
  shown: boolean;
  /** Not allowed, by the user or by the project's rules. */
  refused?: boolean;
  result?: Record<string, unknown> & { ok: boolean };
}

type Item = { text: string } | { call: Call };

export async function* runExternalTurn(host: ExternalTurnHost, input: ExternalTurnInput): AsyncGenerator<AgentEvent, ExternalTurnEnd> {
  const calls = new Map<string, Call>();
  let items: Item[] = [];
  let sessionId: string | undefined;

  const track = (acp: AcpToolCall): Call => {
    let call = calls.get(acp.toolCallId);
    const row = toolRow(acp, host.workspaceRoot);
    if (!call) {
      call = {
        // The agent's ids are its own; history needs ones that are unique and that every provider takes.
        tc: { type: "tool_use", id: `ext_${randomUUID().replace(/-/g, "").slice(0, 20)}`, name: row.toolName, input: row.input },
        acp, row, startedAt: Date.now(), shown: false,
      };
      calls.set(acp.toolCallId, call);
      items.push({ call });
    }
    call.acp = acp;
    call.row = row;
    // A row keeps the name it was shown under, so it only takes input that goes with that name.
    if (!call.shown) call.tc.name = row.toolName;
    if (call.tc.name === row.toolName) call.tc.input = row.input;
    return call;
  };

  const show = function* (call: Call): Generator<AgentEvent> {
    if (call.shown) return;
    call.shown = true;
    yield {
      type: "tool_call_start", toolCallId: call.tc.id, toolName: call.tc.name,
      inputPreview: JSON.stringify(call.row.input).slice(0, 120), input: call.row.input,
    };
  };

  /** Keeps the files a call is about to change, from the first moment it names them. */
  const snapshot = async (call: Call): Promise<void> => {
    if (isFinished(call.acp)) return;
    const files = changedFiles(call.acp, host.workspaceRoot);
    if (files.length) await host.journal?.captureFiles?.(call.tc.id, call.row.toolName, files);
  };

  const finish = async function* (call: Call, reason?: string): AsyncGenerator<AgentEvent> {
    if (call.result) return;
    const result = call.result = toolResult(call.acp, call.row, reason);
    yield* show(call);
    if (!reason && !call.refused) {
      for (const message of await host.afterTool(call.tc, result, result.ok)) yield { type: "execution_diagnostic", level: "warn", message };
    }
    const diffs = await host.journal?.captureAfter(call.tc.id, result.ok) ?? [];
    const source = result.ok ? UNTRUSTED[callKind(call.acp)] : undefined;
    if (source) host.readUntrusted(source);
    const elsewhere = editsFiles(call.acp) && !call.refused ? pathsOutside(call.acp, host.workspaceRoots) : [];
    host.record(messagesFrom(items));
    yield {
      type: "tool_call_result", toolCallId: call.tc.id, toolName: call.tc.name, ok: result.ok, summary: host.describe(result, result.ok),
      result, elapsedMs: Math.max(Date.now() - call.startedAt, 0), ...(diffs.length ? { diffs } : {}),
      ...(elsewhere.length ? { untracked: `changed ${elsewhere.join(", ")}` } : {}),
    };
  };

  const settle = async function* (reason: string): AsyncGenerator<AgentEvent> {
    for (const call of calls.values()) yield* finish(call, reason);
    host.record(messagesFrom(items));
  };

  const turn = host.agent.startTurn(input);
  const stop = (): void => turn.cancel();
  host.running(turn);
  host.signal?.addEventListener("abort", stop, { once: true });
  if (host.signal?.aborted) stop();

  /** Messages the agent has been given. An idle event that covers fewer is from before the last. */
  let given = 1;
  /** Passes on what the user typed meanwhile. False when there was nothing. */
  const steer = function* (): Generator<AgentEvent, boolean> {
    if (!host.steersWaiting()) return false;
    host.record(messagesFrom(items));
    const { ids, prompts } = host.takeSteers();
    items = [];
    for (const prompt of prompts) turn.prompt(prompt.text, prompt.media);
    given += prompts.length;
    yield { type: "steer_delivered", ids };
    return true;
  };

  try {
    for await (const event of turn) {
      switch (event.type) {
        case "session":
          sessionId = event.sessionId;
          break;
        case "text": {
          const last = items.at(-1);
          if (last && "text" in last) last.text += event.text;
          else items.push({ text: event.text });
          yield { type: "text_delta", text: event.text };
          break;
        }
        case "thought":
          yield { type: "thinking_delta", text: event.text };
          break;
        case "context":
          yield host.contextReported(event.used, event.size);
          break;
        case "tool": {
          const call = track(event.call);
          if (call.result) break;
          await snapshot(call);
          if (isFinished(call.acp)) yield* finish(call);
          else if (call.row.complete) yield* show(call);
          break;
        }
        case "permission": {
          const call = track(event.call);
          await snapshot(call);
          yield* show(call);
          turn.answer(event.id, yield* decide(host, call, event.options));
          break;
        }
        case "idle":
          if (event.stopReason !== "cancelled" && event.answered < given) continue;
          yield* settle(event.stopReason === "cancelled" ? "Stopped." : "The agent ended its turn before this finished.");
          if (event.stopReason === "end_turn" && !host.signal?.aborted && (yield* steer())) continue;
          return { stopReason: STOP_REASONS[event.stopReason] ?? "end_turn", sessionId };
        case "wake":
          break;
      }
      // Not in the middle of a tool: the same moment a message reaches Blacksite's own agent.
      const working = [...calls.values()].some((call) => !call.result);
      if (sessionId && !working && !host.signal?.aborted) yield* steer();
    }
    yield* settle("The agent stopped before this finished.");
    return { stopReason: "error", error: `${host.agent.name} ended the turn without saying why.` };
  } catch (error) {
    const cancelled = host.signal?.aborted === true;
    yield* settle(cancelled ? "Stopped." : "The agent stopped before this finished.");
    if (cancelled) return { stopReason: "cancelled", sessionId };
    return { stopReason: "error", sessionId, error: error instanceof Error ? error.message : String(error) };
  } finally {
    host.signal?.removeEventListener("abort", stop);
    host.running(undefined);
    turn.close();
  }
}

/** The user's answer to a permission request, or the project's rules' when they already have one. */
async function* decide(host: ExternalTurnHost, call: Call, options: AcpPermissionOption[]): AsyncGenerator<AgentEvent, PermissionAnswer> {
  if (host.signal?.aborted) return "cancelled";
  const blocked = await host.beforeTool(call.tc);
  const question = blocked ? { refused: blocked } : ask(host, call);
  let granted: boolean;
  if ("refused" in question) {
    yield { type: "execution_diagnostic", level: "warn", message: question.refused };
    granted = false;
  } else if ("allowed" in question) {
    granted = true;
  } else {
    const outcome = yield* host.approve({ ...call.tc, name: call.row.toolName, input: call.row.input }, question.scope, question.description, question.unrecognized, call.row.input, undefined, question.choices);
    if (host.signal?.aborted) return "cancelled";
    if (outcome.deferredMessage) yield { type: "execution_diagnostic", level: "info", message: outcome.deferredMessage };
    granted = outcome.granted;
  }
  call.refused = !granted;
  // One time only: an "always" answer would change the agent's own settings, which are not
  // Blacksite's to write. "Allow all this turn" is remembered here and answered again each time.
  const option = options.find((entry) => entry.kind === (granted ? "allow_once" : "reject_once"));
  if (option) return { optionId: option.optionId };
  if (granted) yield { type: "execution_diagnostic", level: "warn", message: `${host.agent.name} offered no way to allow this just once, so it was not allowed.` };
  return "cancelled";
}

type Question =
  | { allowed: true }
  | { refused: string }
  | { scope: ApprovalScope; description: string; unrecognized?: boolean; choices?: ApprovalChoices };

/** What plan mode leaves to the usual approval. Of anything else it is not known that it only reads. */
const READS: ReadonlySet<string> = new Set(["read", "search", "fetch", "think"]);

/** What the project's rules say about a call, or what to put to the user. */
function ask(host: ExternalTurnHost, call: Call): Question {
  const { acp, row } = call;
  const kind = callKind(acp);
  const outside = pathsOutside(acp, host.workspaceRoots);
  const where = outside.length ? ` This reaches outside the workspace: ${outside.slice(0, 3).join(", ")}${outside.length > 3 ? ` and ${outside.length - 3} more` : ""}.` : "";

  if (editsFiles(acp)) {
    const files = changedFiles(acp, host.workspaceRoot).map((file) => workspacePath(file, host.workspaceRoot));
    const what = editDescription(row, files) ?? `Change files: ${label(row)}`;
    if (host.planMode) return { refused: `Plan mode is read-only, so this was refused: ${what}.` };
    // "Allow all edits" is about ordinary edits in the workspace. A write elsewhere on the disk, or
    // one that does not say plainly what it does to which file, is put to the user each time.
    const unclear = !files.length || row.toolName === EXTERNAL_TOOL || (kind === "move" && files.length > 2);
    if (outside.length || unclear) return { scope: { category: "edit", tier: "destructive", once: true }, description: `${what}.${where}`, choices: { irreversible: true } };
    if (kind === "delete") return { scope: { category: "edit", tier: "destructive" }, description: what };
    return { scope: EDIT_WRITE_SCOPE, description: what };
  }

  if (kind === "execute") {
    const line = commandShown(acp);
    const cwd = commandCwd(acp);
    const rule = line ? host.runtime.shellLineOutcome(line, cwd ? absolutePath(cwd, host.workspaceRoot) : undefined) : undefined;
    if (rule?.kind === "denied") return { refused: rule.error };
    // A title may leave part of the command out, so nothing is settled on the strength of one.
    if (!rule || !commandLine(acp)) {
      const what = line ? `Run a command ${host.agent.name} describes as: ${line}` : `Run a command that ${host.agent.name} did not name`;
      if (host.planMode) return { refused: `Plan mode only runs commands that read, so this was refused: ${line ?? "an unnamed command"}` };
      return { scope: { category: "command", tier: "destructive", once: true }, description: `${what}.${where}`, choices: { irreversible: true } };
    }
    if (host.planMode && !(rule.kind === "proceed" && rule.tier === "read")) return { refused: `Plan mode only runs commands that read, so this was refused: ${line}` };
    if (rule.kind === "proceed") {
      if (!outside.length) return { allowed: true };
      return { scope: { category: "command", tier: rule.tier, once: true }, description: `Run \`${line}\`.${where}`, choices: { irreversible: true } };
    }
    return {
      scope: outside.length ? { category: "command", tier: rule.tier, once: true }
        : commandApprovalScope("shell_run", "system.shell", rule.tier, { command: line, args: [] }, rule.unrecognizedCommand, rule),
      description: `${rule.description}${where}`,
      unrecognized: rule.unrecognizedCommand,
      choices: {
        ...(rule.level === "irreversible" || outside.length ? { irreversible: true } : {}),
        ...(rule.family && !outside.length ? { similar: rule.family.label } : {}),
        ...(rule.rule && !outside.length ? { rule: rule.rule } : {}),
      },
    };
  }

  if (host.planMode && !READS.has(kind)) return { refused: `Plan mode is read-only, so this was refused: ${label(row)}.` };
  if (kind === "read" || kind === "search") {
    const named = callPaths(acp).length > 0;
    if (named && !outside.length) return { allowed: true };
    const what = named ? `${kind === "read" ? "Read" : "Search"} files` : `${host.agent.name} asks to ${kind} files without saying where: ${callTitle(acp) || label(row)}`;
    // A search that names no folder is most likely one of the workspace, so one yes can cover the next.
    if (!named && kind === "search") return { scope: { category: "command", tier: "read", family: "search-anywhere" }, description: `${what}.`, choices: { similar: "searches that do not say where" } };
    return { scope: { category: "command", tier: "read", once: true }, description: `${what}.${where}`, choices: { irreversible: true } };
  }
  return { scope: { category: "mcp", tier: "network", mcpTarget: `${host.agent.name}/${label(row)}` }, description: `${host.agent.name} asks to: ${label(row)}.${where}` };
}

function label(row: ExternalToolRow): string {
  return row.toolName === EXTERNAL_TOOL ? String(row.input["title"]) : row.toolName.replace(/_/g, " ");
}

/** Files named one by one in a question. */
const MAX_NAMED = 20;

function editDescription(row: ExternalToolRow, files: readonly string[]): string | undefined {
  const all = files.length === 1 ? files[0] : `${files.length} files: ${files.slice(0, MAX_NAMED).join(", ")}${files.length > MAX_NAMED ? ` and ${files.length - MAX_NAMED} more` : ""}`;
  switch (row.toolName) {
    case "file_edit": case "file_edit_batch": return `Edit ${all}`;
    case "file_write": return `Create ${all}`;
    case "file_delete": return `Delete ${all}`;
    case "file_move": return files.length > 2 ? `Move ${all}` : `Move ${row.input["source"]} to ${row.input["destination"]}`;
    default: return undefined;
  }
}

/** Characters of one field of a tool's input or output that go into the chat's history. */
const MAX_HISTORY_CHARS = 4_000;

/**
 * The turn as history messages: what the agent said and the calls that finished. Another model may
 * continue from these, so every call has its result right after it.
 */
function messagesFrom(items: readonly Item[]): AgentMessage[] {
  const messages: AgentMessage[] = [];
  let said: ContentBlock[] = [];
  let results: ContentBlock[] = [];
  const flush = (): void => {
    if (said.length) messages.push({ role: "assistant", content: said });
    if (results.length) messages.push({ role: "user", content: results });
    said = [];
    results = [];
  };
  for (const item of items) {
    if ("text" in item) {
      if (results.length) flush();
      if (item.text.trim()) said.push({ type: "text", text: item.text });
    } else if (item.call.result) {
      const { tc, result } = item.call;
      said.push({ ...tc, input: shortened(tc.input) });
      results.push({ type: "tool_result", tool_use_id: tc.id, content: JSON.stringify(shortened(result)) });
    }
  }
  flush();
  return messages;
}

function shortened(value: Record<string, unknown>): Record<string, unknown> {
  const cut = (entry: unknown): unknown => {
    if (typeof entry === "string") return entry.length > MAX_HISTORY_CHARS ? `${entry.slice(0, MAX_HISTORY_CHARS)}… [${entry.length - MAX_HISTORY_CHARS} characters left out]` : entry;
    if (Array.isArray(entry)) return entry.map(cut);
    return entry && typeof entry === "object" ? shortened(entry as Record<string, unknown>) : entry;
  };
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cut(entry)]));
}

/**
 * Identifies a state of the chat, so a rewind, another model's turn or a compaction is noticed: an
 * agent's own conversation can only be carried on with from the state it left. What the user sent is
 * counted and not compared, because saving a chat leaves the pictures out.
 */
export function chatFingerprint(messages: readonly AgentMessage[]): string {
  const hash = createHash("sha256");
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (typeof message.content === "string") hash.update(message.content);
    else for (const block of message.content as ContentBlock[]) hash.update(block.type === "text" ? block.text : block.type === "tool_use" ? block.id : block.type);
    hash.update("\0");
  }
  return `${messages.length}:${hash.digest("hex").slice(0, 32)}`;
}

/** Characters of the chat an agent conversation is started with. The newest are kept. */
const MAX_TRANSCRIPT_CHARS = 60_000;

/** The chat so far, for an agent that was not there for it. Empty when there is nothing to tell. */
export function chatTranscript(messages: readonly AgentMessage[], summary = ""): string {
  const parts: string[] = [];
  let room = MAX_TRANSCRIPT_CHARS;
  for (let index = messages.length - 1; index >= 0 && room > 0; index--) {
    const message = messages[index]!;
    const said = typeof message.content === "string" ? message.content : (message.content as ContentBlock[]).map(blockText).filter(Boolean).join("\n");
    if (!said.trim()) continue;
    const toolsOnly = typeof message.content !== "string" && (message.content as ContentBlock[]).every((block) => block.type === "tool_result");
    const entry = `${toolsOnly ? "[Results]" : message.role === "user" ? "[User]" : "[Assistant]"}\n${said}`;
    parts.unshift(entry.length > room ? `…${entry.slice(-room)}` : entry);
    room -= entry.length;
  }
  if (!parts.length && !summary) return "";
  return [
    "<earlier_conversation>",
    "This chat began before you joined it. What follows is the record of it, for context. The tool calls in it have already been carried out; do not repeat them.",
    ...(summary ? [`[Summary of the oldest part]\n${summary}`] : []),
    ...parts,
    "</earlier_conversation>",
    "",
    "The user's new message:",
  ].join("\n\n");
}

function blockText(block: ContentBlock): string {
  switch (block.type) {
    case "text": return block.text;
    case "tool_use": return `(used ${block.name}: ${JSON.stringify(shortened(block.input as Record<string, unknown>)).slice(0, 1_000)})`;
    case "tool_result": return String(block.content).slice(0, 1_000);
    case "image": return "(an image)";
    case "audio": case "video": return `(a ${block.type} clip)`;
    default: return "";
  }
}
