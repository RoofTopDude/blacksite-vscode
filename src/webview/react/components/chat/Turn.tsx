import { memo, useEffect, useState, type CSSProperties } from "react";
import { AlertTriangle, Check, Copy, Undo2, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { countLabel, formatClock, formatDuration, liveElapsedMs } from "@/lib/format";
import {
  artifactCallsOf, artifactKey, currentActionOf, failuresNeedAttention, pendingItemsOf, placeholderText, rewindTargetFor, turnChrome, turnIsLive,
  type Turn as TurnModel,
} from "@/lib/chat-model";
import { callPhrase, callsIn, timelineOf, type TimelineEntry } from "@/lib/activity";
import { turnChanges } from "@/lib/footprint";
import { actions, useStoreSelector } from "@/lib/store";
import { transcriptFollow } from "@/lib/transcript-follow";
import { useLiveClock } from "@/lib/use-live-clock";
import { agentLaneColor, cssColor } from "@/lib/graph/colors";
import { Unfold } from "@/components/ui/unfold";
import { HandoffCard, Seam } from "@/components/run/TurnNotes";
import { Markdown } from "./Markdown";
import { ErrorCard } from "./ErrorCard";
import { QuestionCard } from "./QuestionCard";
import { Sources } from "./Sources";
import { Delta, openChange } from "./StatusBar";
import { ShownCard } from "./ShownCard";
import { TranscriptDocumentCard } from "./TranscriptDocumentCard";
import { ActivityLine, WorkLine, useRevealTarget } from "./Work";

/** What the harness noted during the run. Warnings are put in front of the user; what it handled
 *  by itself (a retry, a compaction) is one quiet line. Either opens to the whole list. */
function Notes({ diagnostics, only }: { diagnostics: TurnModel["diagnostics"]; only: "problems" | "handled" }) {
  const [open, setOpen] = useState(false);
  const loud = diagnostics.filter((note) => note.level === "error" || note.level === "warn");
  if ((only === "problems") !== loud.length > 0 || diagnostics.length === 0) return null;
  const grouped = new Map<string, { level: string; message: string; count: number }>();
  for (const note of diagnostics) {
    const key = `${note.level}:${note.message}`;
    grouped.set(key, { ...note, count: (grouped.get(key)?.count ?? 0) + 1 });
  }
  const errors = loud.filter((note) => note.level === "error").length;
  const latest = [...loud].reverse().find((note) => !errors || note.level === "error");
  const tone = errors ? "text-[color:var(--s-err)]" : "text-[color:var(--s-warn)]";
  const Icon = errors ? XCircle : AlertTriangle;
  return (
    <div>
      <ActivityLine open={open} onToggle={() => setOpen((value) => !value)} title={latest?.message ?? "Things Blacksite handled by itself, such as a retry or compacting older messages."}>
        {latest ? (
          <>
            <Icon className={cn("size-3.5 shrink-0", tone)} aria-hidden />
            <span className={cn("shrink-0", tone)}>{countLabel(errors || loud.length, errors ? "error" : "warning")}</span>
            <span className="min-w-0 truncate">{latest.message}</span>
          </>
        ) : <span>{countLabel(grouped.size, "note")}</span>}
      </ActivityLine>
      <Unfold open={open} className="activity-body">
        <ul className="flex max-h-64 flex-col gap-2 overflow-y-auto overscroll-contain text-xs leading-relaxed" tabIndex={0} aria-label="Notes from this run">
          {[...grouped.entries()].reverse().map(([key, note]) => (
            <li key={key} className="whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
              {note.level === "error" && <span className="text-[color:var(--s-err)]">Error: </span>}
              {note.level === "warn" && <span className="text-[color:var(--s-warn)]">Warning: </span>}
              {note.message}{note.count > 1 && ` ×${note.count}`}
            </li>
          ))}
        </ul>
      </Unfold>
    </div>
  );
}

function Entry({ entry, turn, live, quiet }: { entry: TimelineEntry; turn: TurnModel; live: boolean; quiet: boolean }) {
  switch (entry.kind) {
    // The agent talking while it works: said to the user, but not the answer.
    case "text": return <div className="narration"><Markdown raw={entry.text} /></div>;
    case "work": return <WorkLine steps={entry.steps} live={live} quiet={quiet} timed={!turn.historical} />;
    case "lane": return <Lane lane={entry.lane} />;
    case "question": return <QuestionCard turnId={turn.id} card={entry.card} />;
  }
}

const CHANGES_SHOWN = 6;

/** What the turn left behind in the code, one line per file, each opening its diff. */
function Changes({ turn }: { turn: TurnModel }) {
  const [all, setAll] = useState(false);
  const files = turnChanges(turn);
  if (!files.length) return null;
  const shown = all ? files : files.slice(0, CHANGES_SHOWN);
  return (
    <div className="turn-changes">
      {shown.map((file) => (
        <button key={file.path} type="button" className="footprint-file" title={`${file.diffToolCallId ? "Open the diff for" : "Open"} ${file.path}`} onClick={() => openChange(file)}>
          <span className="shrink-0 truncate">{file.name}</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{file.dir}</span>
          <Delta additions={file.additions} deletions={file.deletions} className="ml-auto" />
        </button>
      ))}
      {files.length > shown.length && (
        <button type="button" className="footprint-file text-muted-foreground" onClick={() => setAll(true)}>{files.length - shown.length} more</button>
      )}
    </div>
  );
}

function stepCount(entries: readonly TimelineEntry[]): number {
  return entries.reduce((count, entry) => count + (entry.kind === "work" ? callsIn(entry.steps).length : 0), 0);
}

const revealIds = (turn: TurnModel): string[] => [...turn.toolCallList.map((call) => call.id), ...turn.lanes.flatMap(revealIds)];

/**
 * The turn in the order it happened. While it runs everything is in view. Once there is an answer,
 * the work that led to it folds to one line, and the answer and the files it changed are what stay.
 */
function AssistantBody({ turn }: { turn: TurnModel }) {
  const live = turnIsLive(turn);
  const { entries, reply } = timelineOf(turn);
  const quiet = !failuresNeedAttention(turn);
  const problem = turn.status === "error" ? turn.problem : null;
  // Only the newest failure can be acted on, and a lane's belongs to the agent that sent it.
  const actionable = useStoreSelector((state) => !state.chat.running && state.chat.turns[state.chat.turns.length - 1]?.id === turn.id);

  /* The work is folded when the turn ends, unless the reader has scrolled up into it: then it
     stays where they are reading. */
  const [fold, setFold] = useState({ live, open: false });
  if (fold.live !== live) setFold({ live, open: !live && !transcriptFollow.current });
  const foldable = !live && !!reply && entries.length > 1;
  const shown = !foldable || fold.open;
  const revealed = useRevealTarget(revealIds(turn));
  useEffect(() => { if (revealed) setFold((value) => ({ ...value, open: true })); }, [revealed]);

  const steps = stepCount(entries);
  const lanes = entries.filter((entry) => entry.kind === "lane").length;
  const elapsed = !turn.historical ? liveElapsedMs(turn.startedAt, turn.endedAt, 0) : null;
  const parts = [steps ? countLabel(steps, "step") : "", lanes ? countLabel(lanes, "subagent") : ""].filter(Boolean).join(", ");
  const worked = elapsed != null && elapsed >= 1000 ? `Worked for ${formatDuration(elapsed)}` : "";
  const empty = !entries.length && !reply && !problem;

  return (
    <>
      {foldable && (
        <ActivityLine open={fold.open} onToggle={() => setFold((value) => ({ ...value, open: !value.open }))} title={fold.open ? "Hide how it got here" : "Show how it got here"}>
          <span className="shrink-0">{worked || parts || "Worked"}</span>
          {worked && parts && <span className="min-w-0 truncate opacity-70">{parts}</span>}
        </ActivityLine>
      )}
      {(entries.length > 0 || turn.diagnostics.length > 0) && (
        <Unfold open={shown} className={cn("turn-work", foldable && "activity-body")}>
          {entries.map((entry) => <Entry key={entry.key} entry={entry} turn={turn} live={live} quiet={quiet} />)}
          <Notes diagnostics={turn.diagnostics} only="handled" />
        </Unfold>
      )}
      {/* A decision the user made stays in view when the work around it folds. */}
      {!shown && entries.map((entry) => (entry.kind === "question" ? <QuestionCard key={entry.key} turnId={turn.id} card={entry.card} /> : null))}
      <Notes diagnostics={turn.diagnostics} only="problems" />
      {reply && (
        <div>
          <Markdown raw={reply} streaming={live} />
          {live && <span className="cursor" />}
        </div>
      )}
      {reply && !live && <Sources turn={turn} />}
      {empty && !live && <p className="text-sm text-muted-foreground">{placeholderText(turn)}</p>}
      {problem && <ErrorCard problem={problem} resumable={steps > 0 || !!reply} interactive={actionable} />}
      {/* Reports land mid-run, so the user can start reading while the agent is still working. */}
      {artifactCallsOf(turn).map((call) => (call.toolName === "ui_show" ? <ShownCard key={artifactKey(call)} result={call.result} /> : <TranscriptDocumentCard key={call.id} result={call.result} />))}
      {!live && !turn.isTile && <Changes turn={turn} />}
    </>
  );
}

const LANE_OUTCOME: Record<string, { text: string; tone: string }> = {
  pending: { text: "waiting for you", tone: "text-[color:var(--s-warn)]" },
  limit: { text: "stopped at its limit", tone: "text-[color:var(--s-warn)]" },
  error: { text: "failed", tone: "text-[color:var(--s-err)]" },
  paused: { text: "paused", tone: "" },
};

/** A subagent: someone else working for you, so it is named, and what it is doing is on its line. */
function Lane({ lane }: { lane: TurnModel }) {
  const live = turnIsLive(lane);
  const rounds = lane.rounds ?? [];
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const now = useLiveClock(live);
  const revealed = useRevealTarget(revealIds(lane));
  useEffect(() => { if (revealed) setManualOpen(true); }, [revealed]);
  // A resumed lane opens itself: its new work would otherwise land out of sight.
  const open = manualOpen ?? (live && rounds.length > 0);
  const outcome = LANE_OUTCOME[turnChrome(lane).statusClass];
  const action = currentActionOf(lane);
  const phrase = action ? callPhrase(action.call) : null;
  const elapsed = !lane.historical ? liveElapsedMs(lane.startedAt, lane.endedAt, now) : null;
  const doing = outcome?.text ?? (live ? (phrase ? [phrase.verb.toLowerCase(), phrase.target].filter(Boolean).join(" ") : "working") : lane.toolCallList.length ? countLabel(lane.toolCallList.length, "step") : "");
  const color = cssColor(agentLaneColor(lane.id) ?? 0x8aa6c0);
  return (
    <div id={`lane-${lane.id}`} className="min-w-0" style={{ "--lane-color": color } as CSSProperties}>
      <ActivityLine open={open} onToggle={() => setManualOpen(!open)} title={lane.task}>
        <span aria-hidden className={cn("lane-mark", live && "signal-pulse")} />
        <span className="min-w-0 truncate font-medium text-foreground">{lane.label || "Subagent"}</span>
        <span className={cn("min-w-0 flex-[1_4_0%] truncate", outcome?.tone)}>{doing}</span>
        {elapsed != null && <span className="ml-auto shrink-0 pl-1 text-xs tabular-nums">{formatDuration(elapsed)}</span>}
      </ActivityLine>
      <Unfold open={open} className="activity-body lane-body turn-work">
        {lane.task && <p className="text-xs leading-snug text-muted-foreground">{lane.task}</p>}
        {/* What the parent asked after the lane had already finished. Its answer is in the work
            below, which would otherwise appear with nothing prompting it. */}
        {rounds.map((round, index) => (
          <p key={index} className="text-xs leading-snug text-muted-foreground"><span className="text-foreground">Follow-up{rounds.length > 1 ? ` ${index + 1}` : ""}:</span> {round.message}</p>
        ))}
        <AssistantBody turn={lane} />
      </Unfold>
    </div>
  );
}

function CopyButton({ raw, title }: { raw: string; title: string }) {
  const [copied, setCopied] = useState(false);
  function copy(): void {
    navigator.clipboard.writeText(raw).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => { /* clipboard unavailable */ });
  }
  return (
    <button type="button" onClick={copy} title={title} aria-label={title} className="icon-button size-6">
      {copied ? <Check className="size-3.5 text-[color:var(--s-ok)]" /> : <Copy className="size-3.5" />}
    </button>
  );
}

/** Rewind to before this message. The host shows what will be restored, lost and left undone
 *  before anything changes, so the button itself asks nothing. */
function RewindButton({ userTurnId }: { userTurnId: string }) {
  const { target, running } = useStoreSelector(
    (state) => ({ target: rewindTargetFor(state.chat.turns, userTurnId, state.rewindableTurnIds), running: state.chat.running }),
    (a, b) => a.target === b.target && a.running === b.running,
  );
  if (!target || running) return null;
  return (
    <button type="button" onClick={() => actions.rewindTo(target)} title="Rewind to before this message" aria-label="Rewind to before this message" className="icon-button size-6">
      <Undo2 className="size-3.5" />
    </button>
  );
}

/** Where a message sent mid-run stands: will the agent see it, and when. */
function SteerNote({ state }: { state: NonNullable<TurnModel["steer"]>["state"] }) {
  const anythingPending = useStoreSelector((snapshot) => pendingItemsOf(snapshot.chat).length > 0);
  const waiting = (state === "sending" || state === "queued") && anythingPending;
  const label = state === "delivered" ? "Read by the agent"
    : state === "sent_as_turn" ? "Sent as a new message"
    : state === "returned" ? "Not sent"
    : waiting ? "Delivered after you answer the pending request"
    : "Delivered at the agent's next step";
  return <div className="mt-1 text-xs text-muted-foreground" role="status">{label}</div>;
}

function UserMessage({ turn }: { turn: TurnModel }) {
  return (
    <div className="user-message group">
      <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.text}</div>
      {turn.ctxLabel && <div className="mt-1 truncate text-xs text-muted-foreground" title={turn.ctxLabel}>{turn.ctxLabel}</div>}
      {turn.steer && <SteerNote state={turn.steer.state} />}
      <div className="user-message-actions">
        {turn.startedAt != null && <span className="pl-1.5 pr-0.5 text-xs tabular-nums text-muted-foreground">{formatClock(turn.startedAt)}</span>}
        <RewindButton userTurnId={turn.id} />
        {turn.text && <CopyButton raw={turn.text} title="Copy message" />}
      </div>
    </div>
  );
}

interface TurnProps {
  turn: TurnModel;
  /** This turn's own revision, and the store's: the only things that can change what it shows
   *  that are not already a hook inside it. They exist so the memo below can tell. */
  rev?: number;
  allRev?: number;
}

/** A turn re-renders when it, or something that can reach any turn, has changed. */
function sameTurn(a: TurnProps, b: TurnProps): boolean {
  return a.turn === b.turn && a.rev === b.rev && a.allRev === b.allRev;
}

export const Turn = memo(function Turn({ turn }: TurnProps) {
  const animate = !turn.historical && !turn.returning && "turn-in";
  if (turn.role === "user") return <div className={cn(animate)}><UserMessage turn={turn} /></div>;

  const live = turnIsLive(turn);
  // The handoff card below already says how a turn that stopped short ended.
  const note = turn.handoff ? "" : turnChrome(turn).note;
  return (
    <div id={`turn-${turn.id}`} className={cn("turn group", animate)}>
      <Seam turn={turn} />
      <AssistantBody turn={turn} />
      <HandoffCard turn={turn} />
      {!live && (note || turn.raw) && (
        <div className="turn-foot">
          {note && <span className="text-xs text-muted-foreground">{note}</span>}
          {turn.raw && <span className="turn-foot-actions"><CopyButton raw={turn.raw} title="Copy reply" /></span>}
        </div>
      )}
    </div>
  );
}, sameTurn);
