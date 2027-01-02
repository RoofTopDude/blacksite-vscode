/* What a turn did, in the order it happened and in plain words. Pure: no DOM, no React. */

import {
  questionCardSettled, thinkingTickerLine, toolStateClass,
  type QuestionCard, type ThinkingSegment, type ToolCall, type Turn,
} from "./chat-model";
import { changeVerb, shortText, tailText } from "./format";
import { toolIntentPhrase } from "./tool-presentation";

/** One step inside a stretch of work: something the agent thought, or something it did. */
export type WorkStep =
  | { kind: "thought"; thought: ThinkingSegment }
  | { kind: "call"; call: ToolCall };

export type TimelineEntry =
  | { kind: "text"; key: string; text: string }
  | { kind: "work"; key: string; steps: WorkStep[] }
  | { kind: "lane"; key: string; lane: Turn }
  | { kind: "question"; key: string; card: QuestionCard };

export interface Timeline {
  /** Everything before the reply, oldest first. */
  entries: TimelineEntry[];
  /** The closing prose: what the turn has to say for itself once the work is done. */
  reply: string;
}

/** Text and thinking are both cut where a tool call interrupted them, and each piece keeps the
 *  ids of the calls that followed it, so the first of those ids says where the piece belongs.
 *  A piece nothing followed belongs before the next one that has a place, or at the end. */
function placeBefore<T extends { toolCallIds: string[] }>(pieces: readonly T[]): { before: Map<string, T[]>; tail: T[] } {
  const before = new Map<string, T[]>();
  let waiting: T[] = [];
  for (const piece of pieces) {
    waiting.push(piece);
    const anchor = piece.toolCallIds[0];
    if (!anchor) continue;
    before.set(anchor, [...(before.get(anchor) ?? []), ...waiting]);
    waiting = [];
  }
  return { before, tail: waiting };
}

/**
 * The turn as a sequence: prose, the work that followed it, prose, and so on to the reply.
 * Consecutive steps are one entry, because "read four files and edited two" is one thing to a
 * reader; the individual calls are inside it.
 */
export function timelineOf(turn: Turn): Timeline {
  const entries: TimelineEntry[] = [];
  const texts = placeBefore(turn.textSegments);
  const thoughts = placeBefore(turn.thinkingSegments);
  const lanes = new Map(turn.lanes.map((lane) => [lane.parentToolCallId ?? lane.id, lane]));
  const cards = new Map(turn.questionCards.map((card) => [card.toolCallId, card]));

  const work = (step: WorkStep): void => {
    const last = entries[entries.length - 1];
    if (last?.kind === "work") last.steps.push(step);
    else entries.push({ kind: "work", key: `work-${entries.length}`, steps: [step] });
  };
  const say = (text: string): void => {
    if (text.trim()) entries.push({ kind: "text", key: `text-${entries.length}`, text });
  };
  const think = (thought: ThinkingSegment): void => {
    if (thought.text.trim()) work({ kind: "thought", thought });
  };

  for (const call of turn.toolCallList) {
    thoughts.before.get(call.id)?.forEach(think);
    texts.before.get(call.id)?.forEach((segment) => say(segment.text));
    const lane = lanes.get(call.id);
    const card = cards.get(call.id);
    if (lane) {
      lanes.delete(call.id);
      entries.push({ kind: "lane", key: `lane-${lane.id}`, lane });
    } else if (card) {
      // An open question is asked above the composer; the transcript records it once it is over.
      cards.delete(call.id);
      if (questionCardSettled(card)) entries.push({ kind: "question", key: `question-${card.toolCallId}`, card });
    } else if (call.toolName !== "question_card") {
      work({ kind: "call", call });
    }
  }
  thoughts.tail.forEach(think);
  for (const lane of lanes.values()) entries.push({ kind: "lane", key: `lane-${lane.id}`, lane });
  for (const card of cards.values()) if (questionCardSettled(card)) entries.push({ kind: "question", key: `question-${card.toolCallId}`, card });

  // Only prose the model came back to after its last call is a reply. A stretch that was cut off
  // by a call is an update, even when nothing came after it.
  const closing = texts.tail;
  const reply = closing.length && closing[closing.length - 1]!.endedAt == null ? closing.pop()!.text : "";
  closing.forEach((segment) => say(segment.text));
  return { entries, reply };
}

export function callsIn(steps: readonly WorkStep[]): ToolCall[] {
  return steps.flatMap((step) => (step.kind === "call" ? [step.call] : []));
}

/* ── Wording ──────────────────────────────────────────────────────────────── */

const PAST: Record<string, string> = {
  Reading: "Read", Writing: "Wrote", Editing: "Edited", Deleting: "Deleted", Moving: "Moved", Copying: "Copied",
  Creating: "Created", Listing: "Listed", Searching: "Searched", Running: "Ran", Starting: "Started", Finding: "Found", Looking: "Looked",
  Scanning: "Scanned", Inspecting: "Inspected", Renaming: "Renamed", Replacing: "Replaced", Applying: "Applied",
  Formatting: "Formatted", Checking: "Checked", Mapping: "Mapped", Tracing: "Traced", Filing: "Filed", Updating: "Updated",
  Commenting: "Commented", Ranking: "Ranked", Promoting: "Promoted", Sweeping: "Swept", Reporting: "Reported",
  Refreshing: "Refreshed", Delegating: "Delegated", Following: "Followed",
  Saving: "Saved", Remembering: "Remembered", Recalling: "Recalled", Calling: "Called", Continuing: "Read more",
  Loading: "Loaded", Reviewing: "Reviewed", Setting: "Set", Noting: "Noted", Browsing: "Browsed", Executing: "Ran",
  Comparing: "Compared", Asking: "Asked", Querying: "Queried",
};
const PAST_VERBS = new Set(Object.values(PAST));

/** What three or more of them are called, once naming each would be a list. */
const PLURAL: Record<string, string> = {
  Read: "files", Wrote: "files", Edited: "files", Deleted: "files", Moved: "files", Copied: "files", Formatted: "files",
  Created: "folders", Listed: "folders", Searched: "patterns", Ran: "commands", Started: "processes", Traced: "symbols",
  Queried: "databases", Scanned: "files", Inspected: "places", Browsed: "sites", Called: "tools", Replaced: "symbols",
  "Found uses of": "symbols", "Looked up": "symbols", "Checked connections of": "files", "Traced the impact of": "files",
};

export function pastTense(verb: string): string {
  const [first = "", ...rest] = verb.split(" ");
  const past = PAST[first];
  return past ? [past, ...rest].join(" ") : verb;
}

const baseName = (path: string): string => path.replace(/\\/g, "/").split("/").pop() || path;

/** What one call did, or is doing: "Edited" + "refresh.ts". */
export function callPhrase(call: ToolCall): { verb: string; target: string } {
  const state = toolStateClass(call);
  const done = state !== "running" && state !== "pending";
  if (call.change) {
    const files = call.change.files ?? [];
    const target = files.length > 1 ? files.map((file) => baseName(file.path)).join(", ") : baseName(files[0]?.path ?? call.change.path);
    return { verb: changeVerb(call.change, done), target };
  }
  const { verb, target } = toolIntentPhrase(call.toolName, call.input);
  return { verb: done ? pastTense(verb) : verb, target };
}

/** The names a call contributes to a summary, one per file for a change to several. */
function targetsOf(call: ToolCall): string[] {
  const files = call.change?.files;
  if (files && files.length > 1) return files.map((file) => baseName(file.path));
  const { target } = callPhrase(call);
  return target ? [target] : [];
}

const lowerFirst = (text: string, verb: string): string =>
  PAST_VERBS.has(verb.split(" ")[0]!) || PAST[verb.split(" ")[0]!] ? text.charAt(0).toLowerCase() + text.slice(1) : text;

/**
 * A stretch of work in one line: "Read 4 files, edited refresh.ts and session.ts, ran npm test".
 * Calls are merged by what they did, in the order each kind first happened.
 */
export function describeWork(calls: readonly ToolCall[]): string {
  const kinds = new Map<string, { targets: Set<string>; count: number }>();
  for (const call of calls) {
    const { verb } = callPhrase(call);
    const kind = kinds.get(verb) ?? { targets: new Set<string>(), count: 0 };
    for (const target of targetsOf(call)) kind.targets.add(target);
    kind.count += 1;
    kinds.set(verb, kind);
  }
  return [...kinds].map(([verb, kind], index) => {
    const targets = [...kind.targets];
    const text = targets.length === 0
      ? kind.count > 1 ? `${verb} ×${kind.count}` : verb
      : targets.length === 1 ? `${verb} ${targets[0]}`
        : targets.length === 2 ? `${verb} ${targets[0]} and ${targets[1]}`
          : `${verb} ${targets.length} ${PLURAL[verb] ?? "items"}`;
    return index === 0 ? text : lowerFirst(text, verb);
  }).join(", ");
}

/** The last thing the agent was heard thinking, for the line under "now". */
export function thoughtLine(turn: Turn, max = 160): string {
  // A thought is Markdown; as a passing line only its words matter.
  return tailText(thinkingTickerLine(turn).replace(/[*_`#>]+/g, "").trim(), max);
}

/** How a thought opens, for its row in a list of steps. */
export function thoughtOpening(thought: ThinkingSegment, max = 140): string {
  const first = thought.text.split("\n").map((line) => line.replace(/[*_`#>]+/g, "").trim()).find(Boolean) ?? "";
  return shortText(first, max);
}
