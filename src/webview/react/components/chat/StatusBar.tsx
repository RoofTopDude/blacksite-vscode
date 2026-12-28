import { useMemo, type ReactNode } from "react";
import { ChevronUp, Map as MapIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { post } from "@/lib/bridge";
import { countLabel, formatClock, formatCostUsd, formatDuration, formatTokenCount, joinParts, liveElapsedMs, shortText } from "@/lib/format";
import { backgroundCallsOf, conversationStats, currentActionOf, isTerminalTool, latestAssistantTurn, pendingItemsOf, toolCallLiveElapsedMs, toolStateClass, turnIsLive, type ToolCall, type Turn } from "@/lib/chat-model";
import { callPhrase, thoughtLine } from "@/lib/activity";
import { footprintOf, whereNow, type Footprint, type FootprintFile, type FootprintFolder } from "@/lib/footprint";
import { actions, contextMeter, useStore, type Store } from "@/lib/store";
import { terminalTail } from "@/lib/terminal-output";
import { googlePlanLeft } from "@/lib/antigravity-usage";
import { chatCredits, planLeft } from "@/lib/chatgpt-usage";
import { cacheHitRatePct, usageTotal } from "@/lib/tokens";
import { useLiveClock } from "@/lib/use-live-clock";
import { Ticker } from "@/lib/use-tween";
import { Unfold } from "@/components/ui/unfold";
import { planFor, selectedModelInfo } from "@/components/settings/helpers";
import { SignalDot, type SignalTone } from "./signal";

interface Now {
  tone: SignalTone;
  /** What it is doing, or the state it stopped in. */
  title: string;
  /** What it is doing it to. */
  target: string;
  /** The folder that is in, or the rest of the sentence. */
  aside: string;
  /** One passing line: the newest output, or the thought behind this step. */
  detail: string;
  elapsedMs: number | null;
  live: boolean;
  /** The call to bring into view when the line is clicked. */
  callId: string;
  /** Calls running while it does that. */
  background: ToolCall[];
  /** Stopped for the user, who has the request itself right below. */
  waiting: boolean;
}

const RESTING: Now = { tone: "idle", title: "", target: "", aside: "", detail: "", elapsedMs: null, live: false, callId: "", background: [], waiting: false };

/** Null when there is nothing to say: a finished turn speaks for itself. */
function describeNow(store: Store, clock: number): Now | null {
  const { chat } = store;
  const live = chat.currentLiveTurnId ? chat.byId.get(chat.currentLiveTurnId) : undefined;
  const deferred = chat.running && store.settingsDeferred ? "New settings wait for your next message" : "";
  if (chat.running) {
    const pending = pendingItemsOf(chat);
    if (pending.length > 0) {
      const questions = pending.filter((item) => item.kind === "question").length;
      const what = questions === pending.length ? (questions === 1 ? "one question" : `${questions} questions`)
        : questions === 0 ? (pending.length === 1 ? "one approval" : `${pending.length} approvals`) : `${pending.length} things`;
      return { ...RESTING, tone: "warn", title: `Needs you · ${what}`, detail: deferred, live: true, waiting: true };
    }
    if (chat.sessionRuntime?.isCompacting) return { ...RESTING, tone: "info", title: "Compacting", aside: "making room by summarizing older messages", detail: deferred, live: true };
    if (!live) return { ...RESTING, tone: "info", title: "Starting", detail: deferred, live: true };
    const turnMs = liveElapsedMs(live.startedAt, live.endedAt, clock);
    const action = currentActionOf(live);
    const background = backgroundCallsOf(live);
    if (action) {
      const { verb, target } = callPhrase(action.call);
      const tail = isTerminalTool(action.call.toolName) ? terminalTail(action.call.output) : "";
      return {
        ...RESTING, tone: "info", title: verb, target, aside: action.laneLabel ?? whereNow(live),
        detail: deferred || tail || thoughtLine(live), elapsedMs: toolCallLiveElapsedMs(action.call, clock), live: true, callId: action.call.id, background,
      };
    }
    // Nothing left to do without it: the line is about the call being waited for.
    if (background.length > 0 && live.providerActivity?.phase === "background") {
      return { ...RESTING, tone: "info", title: live.providerActivity.message, detail: deferred, elapsedMs: toolCallLiveElapsedMs(background[0]!, clock), live: true, callId: background[0]!.id };
    }
    const thinking = live.thinkingActive;
    return {
      ...RESTING, tone: "info", title: live.providerActivity?.message || (thinking ? "Thinking" : live.raw ? "Writing" : "Working"),
      detail: deferred || (thinking ? thoughtLine(live) : ""), elapsedMs: turnMs, live: true, background,
    };
  }
  const latest = latestAssistantTurn(chat);
  if (chat.lastConversationError) {
    // The card at the end of the transcript says what to do about it; this only says it happened.
    const problem = chat.problem ?? latest?.problem;
    return { ...RESTING, tone: "err", title: problem?.title ?? "Stopped", aside: problem ? "" : shortText(chat.lastConversationError, 110) };
  }
  if (latest?.stopReason === "paused") return { ...RESTING, title: "Paused", aside: "resume from the run bar, or send a message to carry on" };
  if (latest?.stopReason === "max_iterations") return { ...RESTING, tone: "warn", title: "Iteration limit reached", aside: "send a message to carry on" };
  return null;
}

function NowLine({ now }: { now: Now }) {
  const body = (
    <>
      <SignalDot tone={now.tone} pulse={now.live} className="mt-px" />
      <span className="shrink-0 font-medium text-foreground">{now.title}</span>
      {now.target && <span className="min-w-0 truncate text-foreground">{now.target}</span>}
      {now.aside && <span className="min-w-0 flex-[0_2_auto] truncate text-muted-foreground">{now.aside}</span>}
      {now.elapsedMs != null && now.elapsedMs > 900 && (
        <span className="ml-auto shrink-0 pl-2 text-xs tabular-nums text-muted-foreground">{formatDuration(now.elapsedMs)}</span>
      )}
    </>
  );
  const className = "status-now";
  const [aside] = now.background;
  return (
    <div>
      {now.callId
        ? <button type="button" className={className} data-run-status={now.tone} title="Show this step in the conversation" onClick={() => actions.revealToolCall(now.callId)}>{body}</button>
        : <div className={className} data-run-status={now.tone} role="status">{body}</div>}
      {/* The height is held while it runs: this line changes many times a second, and one that came
          and went would move the transcript with it. */}
      {aside && (
        <button type="button" className="status-background" title="Show it in the conversation, where you can stop it" onClick={() => actions.revealToolCall(aside.id)}>
          In the background: {now.background.map((call) => { const { verb, target } = callPhrase(call); return target ? `${verb} ${target}` : verb; }).join(", ")}
        </button>
      )}
      {(now.detail || (now.live && !now.waiting)) && <div className="status-detail" title={now.detail || undefined}>{now.detail}</div>}
    </div>
  );
}

export function Delta({ additions, deletions, className }: { additions: number; deletions: number; className?: string }) {
  if (additions <= 0 && deletions <= 0) return null;
  return (
    <span className={cn("inline-flex shrink-0 gap-1.5 text-xs tabular-nums", className)}>
      {additions > 0 && <span className="text-[color:var(--s-ok)]">+{additions}</span>}
      {deletions > 0 && <span className="text-[color:var(--s-err)]">−{deletions}</span>}
    </span>
  );
}

/** Opens what changed in a file, or the file itself when its change can no longer be shown. */
export function openChange(file: { path: string; diffToolCallId?: string; diffPath?: string }): void {
  if (file.diffToolCallId) actions.openToolDiff(file.diffToolCallId, file.diffPath ?? file.path);
  else actions.openFile(file.path);
}

function ChangedFolder({ folder }: { folder: FootprintFolder }) {
  return (
    <div>
      <div className="footprint-dir" title={folder.dir}>{folder.dir || "Project root"}</div>
      {folder.files.map((file) => (
        <button key={file.path} type="button" className="footprint-file" title={`${file.diffToolCallId ? "Open the diff for" : "Open"} ${file.path}`} onClick={() => openChange(file)}>
          <span className={cn("min-w-0 truncate", file.live && "footprint-live")}>{file.name}</span>
          <Delta additions={file.additions} deletions={file.deletions} className="ml-auto" />
        </button>
      ))}
    </div>
  );
}

const READ_SHOWN = 12;

function ReadFolder({ folder }: { folder: FootprintFolder }) {
  const shown = folder.files.slice(0, READ_SHOWN);
  return (
    <div>
      <div className="footprint-dir" title={folder.dir}>{folder.dir || "Project root"}</div>
      <div className="flex flex-wrap gap-x-3 pb-0.5 pl-2">
        {shown.map((file: FootprintFile) => (
          <button key={file.path} type="button" className={cn("footprint-read", file.live && "footprint-live")} title={`Open ${file.path}`} onClick={() => actions.openFile(file.path)}>
            {file.name}
          </button>
        ))}
        {folder.files.length > shown.length && <span className="py-0.5 text-xs text-muted-foreground">and {folder.files.length - shown.length} more</span>}
      </div>
    </div>
  );
}

function Heading({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return <div className="flex items-center justify-between gap-2 pb-1"><h3 className="text-sm font-medium text-foreground">{children}</h3>{action}</div>;
}

const CHECK: Record<string, { label: string; tone: string }> = {
  passed: { label: "Checked", tone: "text-[color:var(--s-ok)]" },
  pending: { label: "Not checked yet", tone: "" },
  failed: { label: "Check failed", tone: "text-[color:var(--s-err)]" },
};

/** How full the context is, what it has cost, and the way to make room. */
function SessionFacts({ store }: { store: Store }) {
  const { chat, sessionUsage: usage, sessionCost: cost } = store;
  const runtime = chat.sessionRuntime;
  const stats = conversationStats(chat);
  const filled = runtime?.lastInputTokens || chat.lastInputTokens || 0;
  const room = runtime?.contextLength || chat.sessionContextLength || 0;
  const budget = runtime?.costBudget;
  const plan = runtime?.chatgptUsage;
  const left = plan ? planLeft(store.chatgpt.limits) : "";
  const googleLeft = store.settings.provider === "gemini" && planFor(store.settings, "gemini") === "google"
    ? googlePlanLeft(store.antigravity.limits ?? [], selectedModelInfo(store.settings, store.allModels)?.name ?? "") : "";
  const cached = cacheHitRatePct(usage);
  const total = usageTotal(usage);
  const canCompact = !!runtime && !runtime.isCompacting && !chat.running && (runtime.compressibleMessageCount ?? 0) > 0;
  const lastCompaction = runtime?.lastCompressedAt ? `Last compacted ${formatClock(runtime.lastCompressedAt)}, ${countLabel(runtime.lastCompressedMessageCount ?? 0, "message")}.` : "";
  const row = (label: string, value: ReactNode, title?: string) => (
    <div className="flex items-baseline justify-between gap-3 py-0.5" title={title}>
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right tabular-nums text-foreground">{value}</dd>
    </div>
  );
  return (
    <section>
      <Heading action={
        <button type="button" className="text-action" disabled={!canCompact} onClick={() => actions.compact()}
          title={joinParts([canCompact ? `Summarize ${countLabel(runtime!.compressibleMessageCount!, "older message")} to make room.` : "Nothing to compact right now.", lastCompaction])}>
          {runtime?.isCompacting ? "Compacting…" : "Compact"}
        </button>
      }>Session</Heading>
      <dl className="text-xs">
        {filled > 0 && room > 0 && row("Context", `${formatTokenCount(filled)} of ${formatTokenCount(room)}`, "How much of the model's context this conversation fills.")}
        {(cost.usd > 0 || cost.partial || budget?.maxUsd) && row("Cost",
          `${cost.usd > 0 ? `${cost.partial ? "at least " : ""}${formatCostUsd(cost.usd)}` : cost.partial ? "no price known" : formatCostUsd(0)}${budget?.maxUsd ? ` of ${formatCostUsd(budget.maxUsd)}` : ""}`,
          cost.partial ? "Some of this session's usage has no known price and isn't counted." : "Estimated from the provider's current prices.")}
        {plan && row("ChatGPT usage", chatCredits(plan),
          `Estimated from this chat's tokens and OpenAI's published credit rates, including subagents and helper calls. OpenAI does not report usage per chat.${plan.partial ? " Some calls used a model or speed with no published rate and aren't counted." : ""}`)}
        {left && row("Plan left", left, "What is left of your ChatGPT plan's Codex allowance, shared with everything else that uses it.")}
        {googleLeft && row("Plan left", googleLeft, "What is left of your Google plan's allowance for this model, shared with everything else that uses Antigravity.")}
        {total > 0 && row("Tokens", joinParts([formatTokenCount(total), cached !== null ? `${cached}% from cache` : ""]), `${formatTokenCount(usage.output)} generated.`)}
        {row("Steps", joinParts([String(stats.toolCalls), stats.approvals ? countLabel(stats.approvals, "approval") : "", stats.failures ? `${stats.failures} failed` : ""]))}
      </dl>
    </section>
  );
}

function FootprintPanel({ store, footprint }: { store: Store; footprint: Footprint }) {
  const run = !!store.planRun;
  const check = store.chat.sessionRuntime?.verification;
  return (
    <div className="footprint">
      {footprint.changedCount > 0 && (
        <section>
          <Heading action={
            <button type="button" className="text-action" onClick={() => actions.reviewChanges(run ? "run" : "conversation")}
              title={`Open every file changed ${run ? "since the plan run started" : "in this conversation"} as one review.`}>
              Review all
            </button>
          }>Changed</Heading>
          {footprint.changed.map((folder) => <ChangedFolder key={folder.dir} folder={folder} />)}
          {check && check.status !== "idle" && (check.method || check.detail) && (
            <p className="pt-1 text-xs text-muted-foreground">{joinParts([CHECK[check.status]?.label ?? "Not checked", check.method ?? "", check.detail ?? ""])}</p>
          )}
        </section>
      )}
      {footprint.readCount > 0 && (
        <section>
          <Heading>Read</Heading>
          {footprint.read.map((folder) => <ReadFolder key={folder.dir} folder={folder} />)}
        </section>
      )}
      <SessionFacts store={store} />
      <button type="button" className="text-action flex items-center gap-1.5 self-start" onClick={() => post({ type: "workspace_navigate", source: "chat", destination: "map" })}
        title="Open the Codebase Map, where the files the agent is in light up.">
        <MapIcon className="size-3.5" />Open the Map
      </button>
    </div>
  );
}

/** Changes whenever a tool call starts or settles in the live turn, and not for each streamed word. */
function workKey(turn: Turn | undefined): string {
  if (!turn) return "";
  const settled = turn.toolCallList.reduce((count, call) => count + (toolStateClass(call) === "running" ? 0 : 1), 0);
  return `${turn.toolCallList.length}.${settled}|${turn.lanes.map(workKey).join()}`;
}

/**
 * The line between the conversation and the composer: what the agent is doing, where in the code,
 * and what it has changed so far. It never scrolls away, and it opens to every file involved.
 */
export function StatusBar() {
  const store = useStore();
  const { chat } = store;
  const clock = useLiveClock(chat.running);
  const live = chat.currentLiveTurnId ? chat.byId.get(chat.currentLiveTurnId) : undefined;
  const key = workKey(live && turnIsLive(live) ? live : undefined);
  const footprint = useMemo(() => footprintOf(chat), [chat, store.renderRev, chat.turns.length, chat.running, key]);
  const now = describeNow(store, clock);
  const meter = contextMeter();
  const open = store.detailsOpen;
  const check = chat.sessionRuntime?.verification;
  const failedCompaction = chat.sessionRuntime?.lastCompressionError;
  const something = footprint.changedCount > 0 || footprint.readCount > 0 || meter.show;
  if (!now && !something) return null;

  const { changedCount, readCount } = footprint;
  const checked = changedCount > 0 && check ? CHECK[check.status] : undefined;
  return (
    <div className="status-bar">
      <Unfold open={open && something} outerClassName="min-h-0"><FootprintPanel store={store} footprint={footprint} /></Unfold>
      {now && <NowLine now={now} />}
      {something && (
        <button type="button" className="status-summary" aria-expanded={open} aria-label="Files and session details" onClick={() => actions.toggleDetails()}
          title={open ? "Hide the files and session details" : "Show every file the agent has changed or read, and what the session has used"}>
          <span className="shrink-0">
            {changedCount > 0 ? `${countLabel(changedCount, "file")} changed` : readCount > 0 ? `${countLabel(readCount, "file")} read` : "Nothing touched yet"}
          </span>
          <Delta additions={footprint.additions} deletions={footprint.deletions} />
          {checked && <span className={cn("min-w-0 truncate", checked.tone)}>{checked.label}</span>}
          {failedCompaction && <span className="min-w-0 truncate text-[color:var(--s-err)]" title={failedCompaction}>Compaction failed</span>}
          <span className="ml-auto" />
          {meter.show && (
            <span className={cn("shrink-0 tabular-nums", meter.tone === "danger" ? "text-[color:var(--s-err)]" : meter.tone === "warn" && "text-[color:var(--s-warn)]")} title={`${formatTokenCount(chat.lastInputTokens)} tokens of context in use`}>
              <Ticker value={meter.pct} />%<span className="status-unit"> context</span>
            </span>
          )}
          <ChevronUp className={cn("disclosure size-3.5 shrink-0", open && "rotate-180")} />
        </button>
      )}
    </div>
  );
}
