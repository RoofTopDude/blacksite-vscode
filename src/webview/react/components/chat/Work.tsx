import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Check, ChevronRight, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Unfold, UNFOLD_SETTLE_MS } from "@/components/ui/unfold";
import { cn } from "@/lib/utils";
import { countLabel, formatDuration, toolStateText, type ToolChange, type ToolFileChange } from "@/lib/format";
import { tokenizeJson, type JsonToken } from "@/lib/json-highlight";
import { formatDetailValue } from "@/lib/tool-presentation";
import { approvalRuleOf, isTerminalTool, toolCallLiveElapsedMs, toolDiffFor, toolStateClass, type SearchFound, type ThinkingSegment, type ToolCall } from "@/lib/chat-model";
import { callPhrase, callsIn, describeWork, thoughtOpening, type WorkStep } from "@/lib/activity";
import { useBrowserGates } from "@/lib/research-store";
import { actions, useStoreSelector } from "@/lib/store";
import { terminalTail } from "@/lib/terminal-output";
import { useLiveClock } from "@/lib/use-live-clock";
import { ApprovalButtons } from "./ApprovalButtons";
import { BrowserProposalBody, BrowserProposalPlaceholder } from "./BrowserApprovals";
import { Markdown } from "./Markdown";
import { Delta } from "./StatusBar";
import { QueryResult } from "./QueryResult";
import { TerminalPane, shellCommandLine } from "./TerminalPane";
import { ToolIcon } from "./ToolIcon";

/** True when something asked for one of these calls to be shown. Each fold on the way down to it
 *  opens itself. */
export function useRevealTarget(ids: readonly string[]): boolean {
  const revealToolCallId = useStoreSelector((state) => state.revealToolCallId);
  return revealToolCallId != null && ids.includes(revealToolCallId);
}

/** A line that opens: the one shape every record in the transcript has. */
export function ActivityLine({ open, onToggle, children, title }: { open: boolean; onToggle: () => void; children: ReactNode; title?: string }) {
  return (
    <button type="button" onClick={onToggle} aria-expanded={open} title={title} className="activity-line">
      <ChevronRight className={cn("disclosure size-3 shrink-0", open && "rotate-90")} />
      {children}
    </button>
  );
}

/* ── Details of one call ──────────────────────────────────────────────────── */

function JsonView({ tokens }: { tokens: JsonToken[] }) {
  return <>{tokens.map((token, index) => (token.cls === "ws" ? token.text : <span key={index} className={`jt-${token.cls}`}>{token.text}</span>))}</>;
}

function Detail({ title, value, empty, error }: { title: string; value: string; empty?: boolean; error?: boolean }) {
  const [copied, setCopied] = useState(false);
  // A failure stays one colour: "this failed" is what has to be read, not its JSON.
  const tokens = !empty && !error ? tokenizeJson(value) : null;
  const copyText = tokens ? tokens.map((token) => token.text).join("") : value;
  function copy(event: MouseEvent): void {
    event.stopPropagation();
    navigator.clipboard.writeText(copyText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => { /* clipboard unavailable */ });
  }
  return (
    <div className="group/detail">
      <div className="flex items-center justify-between gap-2 pb-1 text-xs text-muted-foreground">
        <span>{title}</span>
        {!empty && (
          <button type="button" onClick={copy} title="Copy" aria-label={`Copy ${title.toLowerCase()}`} className={cn("icon-button size-5 transition-opacity focus-visible:opacity-100 group-hover/detail:opacity-100", !copied && "opacity-0")}>
            {copied ? <Check className="size-3 text-[color:var(--s-ok)]" /> : <Copy className="size-3" />}
          </button>
        )}
      </div>
      <div className={cn("chat-sunken detail-pre p-2", empty && "opacity-60", error && "text-[color:var(--s-err)]")}>
        {tokens ? <JsonView tokens={tokens} /> : value}
      </div>
    </div>
  );
}

/**
 * One changed file. The whole row is the target, and its name says what the click can deliver:
 * the diff when the host still has the file from before, otherwise the file itself.
 */
function ChangedFile({ call, file }: { call: ToolCall; file: ToolFileChange }) {
  const diff = toolDiffFor(call, file.path);
  const title = diff ? `Open the diff for ${file.path}${diff.line > 0 ? ` (line ${diff.line})` : ""}` : `Open ${file.path}`;
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      className="footprint-file"
      onClick={() => (diff ? actions.openToolDiff(call.id, diff.path) : actions.openFile(file.path))}
    >
      <span className="min-w-0 truncate">{file.path}</span>
      <Delta additions={file.additions} deletions={file.deletions} className="ml-auto" />
    </button>
  );
}

/** The edits whose full before and after are still on the call, so there is something to explain. */
const EXPLAINABLE_EDIT_TOOLS = new Set(["file_edit", "file_edit_batch", "json_edit"]);

function explainDiffContext(call: ToolCall): { text: string; label: string } {
  const rationale = call.approvalRationale || call.change?.rationale;
  const parts = [
    rationale ? `Rationale given: ${rationale}` : "",
    `Tool call (${call.toolName}):\n${formatDetailValue(call.input, "No input")}`,
  ].filter(Boolean);
  return {
    text: `Walk me through this change and why it's a reasonable way to do it.\n\n${parts.join("\n\n")}`,
    label: `Diff: ${call.change?.path || call.toolName}`,
  };
}

function ExplainButton({ call }: { call: ToolCall }) {
  if (!EXPLAINABLE_EDIT_TOOLS.has(call.toolName)) return null;
  return (
    <button type="button" className="text-action" title="Ask the agent to walk you through this change"
      onClick={() => { const { text, label } = explainDiffContext(call); actions.injectContext(text, label); }}>
      Explain
    </button>
  );
}

function ChangeDetail({ call, change }: { call: ToolCall; change: ToolChange }) {
  const files = change.files?.length ? change.files : [{ path: change.path, additions: change.additions, deletions: change.deletions }];
  return (
    <div className="flex flex-col gap-1">
      {change.rationale && <p className="text-xs leading-snug text-muted-foreground">{change.rationale}</p>}
      <div>{files.map((file) => <ChangedFile key={file.path} call={call} file={file} />)}</div>
      <div className="flex gap-3 text-xs">
        {call.diffs.length >= 2 && (
          <button type="button" className="text-action" onClick={() => actions.openAllToolDiffs(call.id)}>Review {countLabel(call.diffs.length, "diff")}</button>
        )}
        <ExplainButton call={call} />
      </div>
    </div>
  );
}

/** How a gated call was let through, when that was not the user pressing Allow just now. */
function approvalOutcome(call: ToolCall): string {
  if (call.approvalState === "denied") return "You denied this.";
  if (call.approvalState !== "granted") return "";
  if (call.approvalReview?.verdict === "bypassed") return "Not asked: permissions are bypassed.";
  if (call.approvalReview?.verdict === "allowed") return `Auto mode allowed this${call.approvalReview.reason ? `: ${call.approvalReview.reason}` : "."}`;
  if (call.approvalDecision === "allow_all") return "Allowed for this turn.";
  if (call.approvalDecision === "allow_always") return "Always allowed.";
  return "You allowed this.";
}

function PendingApproval({ call }: { call: ToolCall }) {
  const gates = useBrowserGates();
  // A web approval's exact values arrive on their own channel and never enter the transcript.
  if (call.browserProposalId) {
    const proposal = gates.find((gate) => gate.proposal.id === call.browserProposalId)?.proposal;
    return proposal ? <BrowserProposalBody key={proposal.id} proposal={proposal} /> : <BrowserProposalPlaceholder />;
  }
  const review = call.approvalReview?.verdict === "escalated" ? call.approvalReview.reason : "";
  return (
    <div className="flex flex-col gap-2">
      <div className="text-xs leading-snug text-muted-foreground">
        {call.approvalDescription || "This step is waiting for your approval."}
        {call.approvalRationale && ` ${call.approvalRationale}`}
        {review && ` Auto mode asks: ${review}`}
      </div>
      <ApprovalButtons turnId={call.parentTurnId} toolCallId={call.id} rule={approvalRuleOf(call)} choices={call.approvalChoices} />
      <ExplainButton call={call} />
    </div>
  );
}

/** A search's results as links, each with the passage the model was given when there is one. */
function SearchResults({ found }: { found: SearchFound }) {
  return (
    <ul className="search-results">
      {found.sources.map((source) => (
        <li key={source.url}>
          <a href={source.url} title={source.url}>{source.title || source.url}</a>
          {source.snippet && <p className="line-clamp-2 text-xs text-muted-foreground">{source.snippet}</p>}
        </li>
      ))}
    </ul>
  );
}

function CallDetail({ call, elapsedMs, live }: { call: ToolCall; elapsedMs: number | null; live: boolean }) {
  const state = toolStateClass(call);
  const waiting = call.approvalState === "pending";
  const input = formatDetailValue(call.input, "No input");
  const result = waiting && !call.result
    ? { text: "Waiting for your approval.", empty: true }
    : formatDetailValue(call.result, call.state === "running" ? "Still running" : "No result");
  const outcome = approvalOutcome(call);
  const raw = (
    <>
      <Detail title="Input" value={input.text} empty={input.empty} />
      <Detail title="Result" value={result.text} empty={result.empty} error={state === "fail"} />
    </>
  );
  const shown = isTerminalTool(call.toolName) && !waiting;
  const query = call.toolName === "database_query";
  return (
    <div className="flex flex-col gap-2.5">
      {outcome && <p className="text-xs leading-snug text-muted-foreground">{outcome}</p>}
      {waiting && <PendingApproval call={call} />}
      {call.background && (live || call.background.purpose) && (
        <div className="flex items-start gap-3 text-xs leading-snug text-muted-foreground">
          <p className="min-w-0 flex-1">{call.background.purpose ? `In the background, for: ${call.background.purpose}` : "Running in the background."}</p>
          {live && <Button size="sm" variant="outline" title="Stop this call. The agent is told, and carries on." onClick={() => actions.stopBackground(call.id)}>Stop</Button>}
        </div>
      )}
      {call.change && <ChangeDetail call={call} change={call.change} />}
      {call.mediaDataUrl && (
        <button type="button" className="self-start" title="View full size" onClick={() => actions.openLightbox(call.mediaDataUrl, call.mediaLabel || call.label || call.displayName)}>
          <img src={call.mediaDataUrl} alt={call.mediaLabel || call.label} className="max-h-44 max-w-full rounded-md border border-border object-contain" />
        </button>
      )}
      {!!call.search?.sources.length && <SearchResults found={call.search} />}
      {shown && <TerminalPane output={call.output} input={call.input} elapsedMs={elapsedMs} live={live} />}
      {query && <QueryResult call={call} done={!waiting && call.state !== "running"} />}
      {query && state === "fail" && <Detail title="Result" value={String((call.result as { error?: unknown } | undefined)?.error ?? result.text)} error />}
      {query ? null : shown || call.change || call.search?.sources.length
        ? <details className="tool-raw"><summary>Raw input and result</summary><div className="flex flex-col gap-2.5 pt-2">{raw}</div></details>
        : raw}
    </div>
  );
}

/* ── Rows ─────────────────────────────────────────────────────────────────── */

/** One call: what it did, to what, and what came of it. `quiet`: a failure the agent saw and
 *  worked past, which is ordinary work and not an alarm. */
function CallRow({ call, parentLive, quiet, icon = true }: { call: ToolCall; parentLive: boolean; quiet: boolean; icon?: boolean }) {
  const waiting = call.approvalState === "pending";
  const [open, setOpen] = useState(waiting);
  const rootRef = useRef<HTMLDivElement>(null);
  const revealed = useRevealTarget([call.id]);
  useEffect(() => {
    if (!revealed) return;
    setOpen(true);
    /* After the folds above this row have finished opening, so the transcript is tall enough to
       scroll to where the row ends up. */
    const timer = window.setTimeout(() => {
      rootRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      actions.revealToolCall(null);
    }, UNFOLD_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [revealed]);
  const state = toolStateClass(call);
  /* Only while the turn itself is live: a restored transcript can hold a call that never got its
     result, and that one is not still running. */
  const live = parentLive && call.elapsedMs == null && (state === "running" || state === "pending");
  const now = useLiveClock(live);
  const elapsed = toolCallLiveElapsedMs(call, now);
  const { verb, target } = callPhrase(call);
  const tail = live && isTerminalTool(call.toolName) ? terminalTail(call.output) : "";
  const said = [target, call.label].join(" ").toLowerCase();
  // A change is already told by its line counts.
  const preview = tail || (call.preview && !call.change && !(live && call.background) && !said.includes(call.preview.toLowerCase()) ? call.preview : "");
  const loud = state === "warn" || (state === "fail" && !quiet) || waiting;
  return (
    <div ref={rootRef} id={`tool-${call.id}`} className="min-w-0">
      <ActivityLine open={open} onToggle={() => setOpen((value) => !value)} title={isTerminalTool(call.toolName) ? shellCommandLine(call.input) : undefined}>
        {icon && <ToolIcon toolName={call.toolName} />}
        <span className={cn("min-w-0 shrink-[1] truncate", live && "text-foreground")}>{target ? `${verb} ${target}` : verb}</span>
        {state === "fail" || loud
          ? <span className={cn("shrink-0", loud && "text-[color:var(--s-warn)]", state === "fail" && !quiet && "text-[color:var(--s-err)]")}>{toolStateText(state)}</span>
          : preview && <span className="min-w-0 flex-[1_4_0%] truncate opacity-70" title={preview}>{preview}</span>}
        <span className="ml-auto flex shrink-0 items-center gap-2 pl-1">
          {live && call.background && <span className="text-xs">in the background</span>}
          {call.change && <Delta additions={call.change.additions} deletions={call.change.deletions} />}
          {elapsed != null && (live || elapsed >= 1000) && <span className="text-xs tabular-nums">{formatDuration(elapsed)}</span>}
        </span>
      </ActivityLine>
      <Unfold open={open} className="activity-body"><CallDetail call={call} elapsedMs={elapsed} live={live} /></Unfold>
    </div>
  );
}

function thoughtLabel(thought: ThinkingSegment, live: boolean, timed: boolean): string {
  if (live && thought.endedAt == null) return "Thinking";
  const ms = timed && thought.endedAt != null ? thought.endedAt - thought.startedAt : 0;
  return ms >= 1000 ? `Thought for ${formatDuration(ms)}` : "Thought";
}

function ThoughtRow({ thought, live, timed }: { thought: ThinkingSegment; live: boolean; timed: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0">
      <ActivityLine open={open} onToggle={() => setOpen((value) => !value)}>
        <span className="shrink-0">{thoughtLabel(thought, live, timed)}</span>
        {!open && <span className="min-w-0 flex-1 truncate opacity-70">{thoughtOpening(thought)}</span>}
      </ActivityLine>
      <Unfold open={open} className="activity-body thought"><Markdown raw={thought.text} streaming={live && thought.endedAt == null} /></Unfold>
    </div>
  );
}

/**
 * A stretch of work between two things the agent said, as one line. A single step is its own line;
 * several are summed up in words and open to the steps in the order they happened.
 */
export function WorkLine({ steps, live, quiet, timed }: { steps: WorkStep[]; live: boolean; quiet: boolean; timed: boolean }) {
  const calls = callsIn(steps);
  const [open, setOpen] = useState(false);
  const revealed = useRevealTarget(calls.map((call) => call.id));
  useEffect(() => { if (revealed) setOpen(true); }, [revealed]);

  if (steps.length === 1) {
    const step = steps[0]!;
    return step.kind === "call"
      ? <CallRow key={step.call.id} call={step.call} parentLive={live} quiet={quiet} icon={false} />
      : <ThoughtRow thought={step.thought} live={live} timed={timed} />;
  }

  const running = calls.filter((call) => { const state = toolStateClass(call); return state === "running" || state === "pending"; });
  const finished = calls.filter((call) => !running.includes(call));
  const failed = calls.filter((call) => toolStateClass(call) === "fail").length;
  const thoughts = steps.flatMap((step) => (step.kind === "thought" ? [step.thought] : []));
  const text = calls.length ? describeWork(finished.length ? finished : calls) : thoughtLabel(thoughts[thoughts.length - 1]!, live, timed);
  const waiting = calls.some((call) => call.approvalState === "pending");
  const background = live ? running.filter((call) => call.background).length : 0;
  return (
    <div className="min-w-0">
      <ActivityLine open={open} onToggle={() => setOpen((value) => !value)} title={text}>
        <span className="min-w-0 truncate">{text}</span>
        {waiting && <span className="shrink-0 text-[color:var(--s-warn)]">waiting for you</span>}
        {background > 0 && <span className="shrink-0 text-foreground">{background} in the background</span>}
        {failed > 0 && <span className={cn("shrink-0", !quiet && "text-[color:var(--s-err)]")} title={quiet ? "The agent saw this and carried on." : undefined}>{failed} failed</span>}
      </ActivityLine>
      <Unfold open={open} className="activity-body activity-steps">
        {steps.map((step, index) => (step.kind === "call"
          ? <CallRow key={step.call.id} call={step.call} parentLive={live} quiet={quiet} />
          : <ThoughtRow key={`thought-${index}`} thought={step.thought} live={live} timed={timed} />))}
      </Unfold>
    </div>
  );
}

