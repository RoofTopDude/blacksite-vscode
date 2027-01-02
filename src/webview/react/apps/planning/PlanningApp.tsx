import { RelatedWork } from "@/components/WorkspaceBar";
import { useEffect, useState } from "react";
import { AlertTriangle, ChevronDown, Plus, RefreshCw, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageActions } from "@/components/PanelHeader";
import { StatusBadge } from "@/components/ui/status-badge";
import { Markdown } from "@/components/ui/markdown";
import { TerritoryChips } from "@/components/ui/territory-chips";
import { post, onMessage, readUiState, writeUiState } from "@/lib/bridge";
import {
  readPlanningDocument,
  type Block,
  type Doc,
  type Phase,
  type PhaseRunEvidence,
  type Plan,
  type PlanningCounts as Counts,
  type PlanningDocument as PlanningDoc,
  type PlanReadiness,
  type Step,
  type TodoRun,
} from "./types";
import { LibraryItemsContext, LibraryStrip } from "@/components/library/LibraryItems";
import { Unfold } from "@/components/ui/unfold";
import type { LibraryPageItem } from "../../../../shared/library-item";

/** Plan documents run to 50,000 characters. The panel expansion is a preview; the "Edit"
 *  button opens the real file in an editor tab, which is where a document that long is
 *  meant to be read. */
const DOC_PREVIEW_CHARS = 8_000;

/** Plan text is model-authored Markdown — every multi-line field is normalized with the
 *  store's `cleanParagraph`, which preserves newlines precisely so structure survives. In a
 *  side panel it renders compact. File links open in the editor; the Plans panel has no
 *  lightbox, so images fall back to the renderer's placeholder chip. */
function PlanMarkdown(
  { raw, className, variant = "block" }: { raw: string; className?: string; variant?: "block" | "inline" },
) {
  return (
    <Markdown
      raw={raw}
      variant={variant}
      density="compact"
      className={className}
      onOpenFile={(path) => post({ type: "open_phase_file", path })}
    />
  );
}

/** A step nobody has reached yet is not waiting on anyone, which is what "pending" means elsewhere. */
function shownStatus(status: string | undefined): string {
  return !status || status === "pending" ? "not_started" : status;
}

/** What the agent has asked, or is about to ask, about a phase whose work is done. */
function waitingQuestions(phase: Phase): string[] {
  return phase.status === "completed" ? (phase.userChecks ?? []).filter((question) => !phase.criteriaResults?.some((result) => result.criterion === question)) : [];
}

type DocContentState = { status: "loading" | "loaded" | "error"; body?: string };

/** From here on a run is offered in words and not only as a button. */
const LONG_PLAN_STEPS = 8;

const EMPTY: PlanningDoc = { plans: [], todoRuns: [] };

function Empty({ children }: { children: string }) {
  return <div className="planning-empty fade-in chat-surface border-dashed p-4 text-sm leading-relaxed text-muted-foreground">{children}</div>;
}

function NoteList({ label = "Activity", notes }: { label?: string; notes?: string[] }) {
  if (!notes?.length) return null;
  return (
    <div className="planning-notes">
      <div className="planning-notes-label">{label}</div>
      <ul>
        {notes.map((note, index) => <li key={`${index}-${note}`}><PlanMarkdown raw={note} /></li>)}
      </ul>
    </div>
  );
}

/** "7m 12s" / "1h 05m" between two ISO stamps, or "" when either is missing or out of order. */
function stepDuration(startedAt?: string, completedAt?: string): string {
  if (!startedAt || !completedAt) return "";
  const ms = Date.parse(completedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

function StepRow(
  { idLabel, primary, detail, acceptanceCriteria, status, maxIterations, notes, startedAt, completedAt, evidence }: {
    idLabel: string; primary: string; detail?: string; acceptanceCriteria?: string; status: string; maxIterations?: number; notes?: string[];
    startedAt?: string; completedAt?: string; evidence?: Step["evidence"];
  },
) {
  const took = status === "completed" ? stepDuration(startedAt, completedAt) : "";
  const checked = evidence?.checks?.length ?? 0;
  const unverified = evidence?.unverified?.length ?? 0;
  return (
    <div className="flex items-start justify-between gap-3 py-0.5">
      <div className="min-w-0">
        <div className="text-sm text-foreground" title={idLabel}>{primary}</div>
        {detail && <PlanMarkdown raw={detail} className="mt-0.5 text-xs text-muted-foreground" />}
        {acceptanceCriteria && (
          <div className="mt-0.5 text-xs text-muted-foreground">
            Done when:
            <PlanMarkdown raw={acceptanceCriteria} className="text-xs" />
          </div>
        )}
        <NoteList label="Latest updates" notes={notes} />
        {status === "completed" && (took || checked > 0 || unverified > 0) && (
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-2xs text-muted-foreground">
            {took && <span title="From the first time the step started to when it finished.">took {took}</span>}
            {checked > 0 && <span className="text-[color:var(--s-ok)]" title={`Cleared by: ${evidence?.checks?.join(", ")}`}>checked · {evidence?.checks?.[0]}</span>}
            {unverified > 0 && <span className="text-[color:var(--s-warn)]" title={`Changed and not checked:\n${evidence?.unverified?.join("\n")}`}>{unverified} unverified</span>}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {!!maxIterations && (
          <span className="inline-flex items-center gap-0.5 rounded-[4px] bg-white/10 px-1.5 py-px font-mono text-xs text-muted-foreground" title={`Worth iterating on — up to ${maxIterations} self-review passes`}>
            <RotateCw className="size-2.5" aria-hidden="true" />×{maxIterations}
          </span>
        )}
        <StatusBadge status={shownStatus(status)} />
      </div>
    </div>
  );
}

function titleCaseKind(kind: string): string {
  return kind.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function formatBytes(n: number): string {
  if (!n || n < 1024) return `${n || 0} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Modular plan/phase content blocks (findings, options considered, deliverables, ...) — see
 *  PlanBlock in planning-store.ts. Renders nothing when there are none. */
function BlockList({ blocks }: { blocks?: Block[] }) {
  if (!blocks?.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      {blocks.map((block) => (
        <div key={block.id}>
          <div className="text-xs font-semibold text-muted-foreground">{block.label || titleCaseKind(block.kind)}</div>
          {block.body && <PlanMarkdown raw={block.body} className="mt-0.5 text-sm text-foreground" />}
          {!!block.library?.length && <LibraryStrip names={block.library} />}
        </div>
      ))}
    </div>
  );
}

/** A button that arms on first click ("Remove" → "Confirm?") and only fires on the second,
 *  auto-disarming after a few seconds so it never gets stuck in a scary state. Shared by
 *  doc removal and permanent plan deletion — anything destructive enough to want a guard
 *  without a heavier native confirm() dialog (unreliable inside some webview hosts). */
function ConfirmButton(
  { label, confirmLabel, onConfirm, variant = "ghost" }: { label: string; confirmLabel: string; onConfirm: () => void; variant?: "ghost" | "outline" },
) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <Button
      size="xs"
      variant={variant}
      onClick={() => { if (armed) { onConfirm(); setArmed(false); } else setArmed(true); }}
    >
      {armed ? confirmLabel : label}
    </Button>
  );
}

/**
 * Documentation attached to a plan or one phase — research writeups, decisions, specs, notes,
 * or a copied file reference (see PlanDocMeta in planning-store.ts). Persists in the project
 * under .blacksite/plans/ until removed here, independent of the plan's own lifecycle.
 * Markdown docs expand inline (plain text — full rendering lives in the real editor via
 * "Edit", which opens the underlying .md file); file attachments always just open/reveal.
 */
function DocRow(
  { planId, doc, content, onRequestContent }: {
    planId: string; doc: Doc; content?: DocContentState; onRequestContent: (planId: string, docId: string) => void;
  },
) {
  const [expanded, setExpanded] = useState(false);
  const isFile = !!doc.attachmentFilename;

  function toggle(): void {
    if (isFile) { post({ type: "open_plan_doc", planId, docId: doc.id }); return; }
    if (!expanded && content?.status !== "loaded") onRequestContent(planId, doc.id);
    setExpanded((v) => !v);
  }

  return (
    <div className="rounded-md bg-white/[0.03] px-2 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <button type="button" onClick={toggle} className="chat-interactive flex min-w-0 flex-1 items-center gap-1.5 text-left">
          <span className="shrink-0 rounded-[4px] bg-white/10 px-1.5 py-px font-mono text-2xs text-muted-foreground">{titleCaseKind(doc.kind)}</span>
          <span className="truncate text-sm text-foreground">{doc.title}</span>
          <span className="shrink-0 text-2xs text-muted-foreground">{formatBytes(doc.byteSize)}</span>
          {doc.source === "agent" && <span className="shrink-0 text-2xs text-muted-foreground opacity-60">· agent</span>}
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant="ghost" onClick={() => post({ type: "open_plan_doc", planId, docId: doc.id })}>
            {isFile ? "Open" : "Edit"}
          </Button>
          <ConfirmButton label="Remove" confirmLabel="Confirm?" onConfirm={() => post({ type: "delete_plan_doc", planId, docId: doc.id })} />
        </div>
      </div>
      {expanded && !isFile && (
        <div className="mt-1.5 max-h-[320px] overflow-y-auto rounded-md border border-border bg-black/20 p-2 text-xs leading-snug text-muted-foreground">
          {(!content || content.status === "loading") && <span>Loading…</span>}
          {content?.status === "error" && <span className="text-[color:var(--s-err)]">Could not load this doc.</span>}
          {content?.status === "loaded" && (
            content.body
              ? (
                <Markdown
                  raw={content.body}
                  density="compact"
                  previewChars={DOC_PREVIEW_CHARS}
                  onOpenFile={(path) => post({ type: "open_phase_file", path })}
                />
              )
              : <span>(Empty.)</span>
          )}
        </div>
      )}
    </div>
  );
}

function DocList(
  { planId, docs, content, onRequestContent }: {
    planId: string; docs?: Doc[]; content: Record<string, DocContentState>; onRequestContent: (planId: string, docId: string) => void;
  },
) {
  if (!docs?.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      {docs.map((doc) => (
        <DocRow key={doc.id} planId={planId} doc={doc} content={content[doc.id]} onRequestContent={onRequestContent} />
      ))}
    </div>
  );
}

/** "＋ New note" / "＋ Add reference" — the user's own direct path to attaching documentation,
 *  independent of asking the agent to via plan_doc_write. New note opens the fresh (nearly
 *  empty) file straight in the editor; Add reference hands off to a native file picker. */
function DocAddRow({ planId, phaseId }: { planId: string; phaseId?: string }) {
  return (
    <div className="-ml-2 flex gap-1">
      <Button size="xs" variant="ghost" onClick={() => post({ type: "new_plan_doc", planId, phaseId, kind: "notes", title: "New note" })}>
        <Plus aria-hidden="true" />New note
      </Button>
      <Button size="xs" variant="ghost" onClick={() => post({ type: "add_plan_doc_file", planId, phaseId })}>
        <Plus aria-hidden="true" />Add reference
      </Button>
    </div>
  );
}

/** Phase-level extras (rationale / risks / dependencies / acceptance criteria / complexity) —
 *  every field here is optional, so this renders nothing extra for plans that don't use them. */
function PhaseExtras({ phase }: { phase: Phase }) {
  const hasAny = phase.rationale || phase.risks || phase.complexity
    || phase.dependsOn?.length || phase.acceptanceCriteria?.length || phase.userChecks?.length || phase.files?.length;
  if (!hasAny) return null;
  return (
    <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5">
      {phase.rationale && (
        <div className="text-sm text-muted-foreground">
          <span className="opacity-70">Why:</span>
          <PlanMarkdown raw={phase.rationale} />
        </div>
      )}
      {(phase.risks || phase.complexity) && (
        <div className="flex items-start gap-1.5 text-xs text-muted-foreground">
          {phase.complexity && <StatusBadge status={phase.complexity} />}
          {phase.risks && (
            <span className="min-w-0 flex-1"><AlertTriangle className="mr-1 inline size-3 align-[-1px]" style={{ color: "var(--s-warn)" }} aria-label="Risk" /><PlanMarkdown raw={phase.risks} variant="inline" /></span>
          )}
        </div>
      )}
      {!!phase.dependsOn?.length && (
        <div className="flex flex-wrap items-center gap-1 text-sm text-muted-foreground">
          <span className="opacity-70">Depends on:</span>
          {phase.dependsOn.map((id) => <span key={id} className="rounded-[4px] bg-white/10 px-1.5 py-px font-mono">{id}</span>)}
        </div>
      )}
      {!!phase.files?.length && (
        <TerritoryChips
          files={phase.files}
          label="Map territory:"
          onOpenFile={(path) => post({ type: "open_phase_file", path })}
          onRevealOnMap={(path) => post({ type: "show_phase_file_on_map", path })}
        />
      )}
      {/* Phase-level criteria are normalized with the store's cleanText (one collapsed
          line each), so they get the inline renderer — no block structure to honour. */}
      <CriteriaList phase={phase} title="Checked by the agent" criteria={phase.acceptanceCriteria} />
      <CriteriaList phase={phase} title="For you to judge" criteria={phase.userChecks} />
    </div>
  );
}

function CriteriaList({ phase, title, criteria }: { phase: Phase; title: string; criteria?: string[] }) {
  if (!criteria?.length) return null;
  return (
    <div className="text-xs text-muted-foreground">
      <span className="opacity-70">{title}:</span>
      <ul className="list-disc pl-4">
        {criteria.map((line) => {
          const result = phase.criteriaResults?.find((entry) => entry.criterion === line);
          return (
            <li key={line}>
              <PlanMarkdown raw={line} variant="inline" />
              {result && <span className={result.met ? "text-[color:var(--s-ok)]" : "text-[color:var(--s-err)]"}> {result.by === "user" ? "You:" : result.met ? "Met:" : "Not met:"} {result.evidence}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Evidence links use the same workspace navigation contract as tickets and runs. */
function PhaseExecutionEvidence({ evidence }: { evidence?: PhaseRunEvidence }) {
  if (!evidence) return null;
  const runIds = evidence.runIds ?? [];
  const recentRunIds = runIds.slice(-6).reverse();
  const hiddenRuns = Math.max(0, runIds.length - recentRunIds.length);
  const accepted = evidence.acceptedObservationIds?.length ?? 0;
  const anomalies = evidence.unresolvedAnomalyIds?.length ?? 0;
  const hasReferences = recentRunIds.length > 0
    || evidence.latestRunId
    || evidence.baselineRunId
    || evidence.latestSuccessfulRunId
    || accepted > 0
    || anomalies > 0;
  if (!hasReferences) return null;

  const reference = (label: string, runId: string | undefined) => runId ? (
    <RelatedWork key={label} destination="runs" entityId={runId}>{label}: {runId}</RelatedWork>
  ) : null;

  return (
    <section className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-black/10 px-2 py-1.5" aria-label="Execution evidence">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs font-semibold text-muted-foreground">Execution evidence</span>
        {runIds.length > 0 && <span className="text-2xs text-muted-foreground">{runIds.length} linked run{runIds.length === 1 ? "" : "s"}</span>}
        <span className="text-2xs text-[color:var(--s-ok)]">{accepted} accepted observation{accepted === 1 ? "" : "s"}</span>
        <span className={`text-2xs ${anomalies > 0 ? "text-[color:var(--s-warn)]" : "text-muted-foreground"}`}>
          {anomalies} unresolved anomal{anomalies === 1 ? "y" : "ies"}
        </span>
      </div>
      <div className="flex flex-wrap gap-1">
        {reference("Latest", evidence.latestRunId)}
        {reference("Baseline", evidence.baselineRunId)}
        {reference("Latest success", evidence.latestSuccessfulRunId)}
      </div>
      {recentRunIds.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-1" aria-label="Linked run IDs">
          {recentRunIds.map((runId) => <RelatedWork key={runId} destination="runs" entityId={runId}>{runId}</RelatedWork>)}
          {hiddenRuns > 0 && <span className="text-2xs text-muted-foreground">+{hiddenRuns} older</span>}
        </div>
      )}
    </section>
  );
}

/** Work a phase turns up but shouldn't absorb. Filing it is the alternative to letting the
 * phase swell — the same choice the agent faces mid-task, offered to the user here. The
 * phase's declared territory seeds the ticket, since that's usually where the work lives. */
function FileTicketButton({ phaseTitle, files }: { phaseTitle: string; files: string[] }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");

  function submit(): void {
    const trimmed = title.trim();
    if (!trimmed) return;
    post({ type: "file_ticket_from_phase", title: trimmed, phaseTitle, files });
    setTitle("");
    setOpen(false);
  }

  if (!open) {
    return (
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)} title="File work this phase turned up but shouldn't absorb">
        <Plus aria-hidden="true" />File as ticket
      </Button>
    );
  }
  return (
    <div className="flex w-full items-center gap-1.5">
      <input
        autoFocus
        className="h-7 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring"
        placeholder="What should be true, once it's done?"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") submit();
          if (event.key === "Escape") { setOpen(false); setTitle(""); }
        }}
      />
      <Button size="xs" disabled={!title.trim()} onClick={submit}>File</Button>
      <Button size="xs" variant="ghost" onClick={() => { setOpen(false); setTitle(""); }}>Cancel</Button>
    </div>
  );
}

function todoStatus(run: TodoRun): string {
  if (run.completedAt) return run.steps.some((s) => s.status === "failed") ? "failed" : "completed";
  return run.steps.some((s) => s.status === "running") ? "running" : "pending";
}

function isComplete(status: string | undefined): boolean {
  return status === "done" || status === "completed";
}

function isBlocked(status: string | undefined): boolean {
  return status === "blocked" || status === "failed";
}

function isTerminalPlan(status: string | undefined): boolean {
  return status === "completed" || status === "cancelled" || status === "archived";
}

function stepProgress(steps: Step[]): { done: number; blocked: number; total: number } {
  return {
    done: steps.filter((step) => isComplete(step.status)).length,
    blocked: steps.filter((step) => isBlocked(step.status)).length,
    total: steps.length,
  };
}

function findCurrentStep(phase: Phase): Step | undefined {
  return phase.steps.find((step) => step.status === "in_progress" || step.status === "running")
    ?? phase.steps.find((step) => !isComplete(step.status) && !isBlocked(step.status))
    ?? phase.steps.find((step) => isBlocked(step.status));
}

function findActivePhase(plan: Plan): Phase | undefined {
  return plan.phases.find((phase) => phase.id === plan.activePhaseId)
    ?? plan.phases.find((phase) => phase.status === "active" || phase.status === "in_progress" || findCurrentStep(phase));
}

/** User controls to hold / resume / cancel / reopen / archive / permanently delete a plan.
 *  Archiving (below) is a status change, not a deletion — it just freezes the plan out of the
 *  active view. Everything the plan and its docs contain stays on disk until "Delete" is
 *  explicitly confirmed. */
function PlanControls({ status, planId }: { status: string; planId: string }) {
  const setStatus = (s: string) => post({ type: "set_plan_status", planId, status: s });
  const terminal = status === "completed" || status === "cancelled" || status === "archived";
  return (
    <div className="planning-plan-actions flex shrink-0 flex-wrap justify-end gap-1">
      {status === "on_hold" ? (
        <Button size="xs" variant="outline" onClick={() => setStatus("active")}>Resume</Button>
      ) : !terminal ? (
        <Button size="xs" variant="outline" onClick={() => setStatus("on_hold")}>Hold</Button>
      ) : null}
      {!terminal && (
        <Button size="xs" variant="ghost" onClick={() => setStatus("cancelled")}>Cancel</Button>
      )}
      {terminal && (
        <>
          <Button size="xs" variant="ghost" onClick={() => setStatus("active")}>Reopen</Button>
          {status !== "archived" && (
            <Button size="xs" variant="ghost" onClick={() => setStatus("archived")}>Archive</Button>
          )}
          <ConfirmButton label="Delete" confirmLabel="Delete for good?" onConfirm={() => post({ type: "delete_plan", planId })} />
        </>
      )}
    </div>
  );
}

/** Toggle for whether the agent may archive THIS plan itself (agentCanArchive) — the agent
 *  can only ever set this true because the user said so in conversation; this switch is the
 *  user's own always-available way to grant or take that back without going through the agent. */
function AgentArchiveToggle({ planId, allowed }: { planId: string; allowed: boolean }) {
  return (
    <button
      type="button"
      title={allowed
        ? "The agent may archive this plan itself once it's done. Click to take that back."
        : "Archiving is a manual, user-only action for this plan. Click to let the agent archive it itself once finished."}
      onClick={() => post({ type: "set_plan_archive_permission", planId, allow: !allowed })}
      className="plan-switch"
    >
      <i data-tone={allowed ? "ok" : undefined} aria-hidden="true" />
      {allowed ? "Agent may archive" : "Only you archive"}
    </button>
  );
}

/**
 * The prominent execution-approval call-to-action. Rendered only while a plan is still
 * awaiting the user's go-ahead (and isn't terminal): until it's approved the agent keeps
 * planning, researching, writing docs, and asking questions, but plan_update won't let it
 * advance any step/phase. Approving lifts the gate. Once approved, this disappears and the
 * compact ExecutionToggle chip in the header carries the pause/resume control instead.
 */
function ExecutionGate({ planId, approved, status, ready, steps }: { planId: string; approved: boolean; status: string; ready?: PlanReadiness; steps: number }) {
  const terminal = status === "completed" || status === "cancelled" || status === "archived";
  if (approved || terminal) return null;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="text-sm font-semibold text-foreground">{ready ? "Ready for your review" : "Awaiting your go-ahead"}</div>
        {ready ? <Readiness ready={ready} /> : (
          <div className="mt-0.5 text-xs leading-snug text-muted-foreground">
            The agent will keep planning, researching, and asking questions — but won&apos;t start implementing until you approve.
          </div>
        )}
        {steps >= LONG_PLAN_STEPS && (
          <div className="mt-1 text-xs leading-snug text-muted-foreground">
            With {steps} steps, this is longer than one turn usually gets through. Run plan keeps going until it is done, with a restore point for each step, and ends with a report.
          </div>
        )}
      </div>
      <div className="flex shrink-0 gap-1.5">
        <Button
          size="sm"
          variant="outline"
          onClick={() => post({ type: "set_plan_execution_approval", planId, approved: true })}
          title="Let the agent start implementing, without starting a run. You stay in the loop turn by turn."
        >
          Approve execution
        </Button>
        <Button
          size="sm"
          onClick={() => post({ type: "start_plan_run", planId })}
          title="Read the plan for gaps, choose limits, then let the agent work through it unattended."
        >
          Run plan…
        </Button>
      </div>
    </div>
  );
}

function Readiness({ ready }: { ready: PlanReadiness }) {
  const list = (title: string, entries: string[]) => entries.length > 0 && (
    <div>
      <div className="font-medium text-foreground">{title}</div>
      <ul className="ml-4 list-disc">{entries.map((entry) => <li key={entry}><PlanMarkdown raw={entry} variant="inline" /></li>)}</ul>
    </div>
  );
  return (
    <div className="mt-1 flex flex-col gap-1.5 text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]">
      {ready.summary && <div><PlanMarkdown raw={ready.summary} variant="inline" /></div>}
      {list("Still open", ready.open)}
      {list("Worth considering, not in the plan", ready.ideas)}
      <div>{ready.checkedBy === "reviewer" ? "Checked against your messages by a separate reviewer." : "Checked against your messages by the agent that wrote it. No separate reviewer was available."}</div>
    </div>
  );
}

/** Compact header chip mirroring AgentArchiveToggle: the always-available, low-profile
 *  execution approve/pause control. The big ExecutionGate banner is the attention-grabbing
 *  CTA while approval is pending; this chip is how the user flips it back and forth after. */
function ExecutionToggle({ planId, approved }: { planId: string; approved: boolean }) {
  return (
    <button
      type="button"
      title={approved
        ? "Execution approved — the agent may implement this plan. Click to pause execution."
        : "Execution is paused — the agent won't implement this plan yet. Click to approve."}
      onClick={() => post({ type: "set_plan_execution_approval", planId, approved: !approved })}
      className="plan-switch"
    >
      <i data-tone={approved ? "ok" : "warn"} aria-hidden="true" />
      {approved ? "Execution on" : "Execution paused"}
    </button>
  );
}

function ProgressMeter({ value, total, tone = "primary" }: { value: number; total: number; tone?: "primary" | "warn" | "error" }) {
  const percent = total > 0 ? Math.round((value / total) * 100) : 0;
  const color = tone === "error" ? "var(--s-err)" : tone === "warn" ? "var(--s-warn)" : "var(--primary)";
  return (
    <div className="flex items-center gap-2" aria-label={total > 0 ? `${value} of ${total} steps complete` : "No steps"}>
      <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-white/10">
        <div className="h-full rounded-full transition-[width] duration-300 ease-out" style={{ width: `${percent}%`, background: color }} />
      </div>
      <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{total > 0 ? `${value}/${total}` : "No steps"}</span>
    </div>
  );
}

function PhaseCard(
  { planId, phase, index, active, docContent, onRequestDocContent }: {
    planId: string; phase: Phase; index: number; active: boolean;
    docContent: Record<string, DocContentState>; onRequestDocContent: (planId: string, docId: string) => void;
  },
) {
  const [open, setOpen] = useState(() => readUiState(`planning.phase.${planId}.${phase.id}`, { open: active || phase.status === "in_progress" }).open);
  useEffect(() => { writeUiState(`planning.phase.${planId}.${phase.id}`, { open }); }, [open, planId, phase.id]);
  useEffect(() => {
    if (active || phase.status === "in_progress") setOpen(true);
  }, [active, phase.status]);
  const progress = stepProgress(phase.steps);
  const current = findCurrentStep(phase);
  const bodyId = `plan-phase-${phase.id}`;

  return (
    <section className="plan-phase">
      <button
        type="button"
        className="plan-phase-summary"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="plan-phase-index">{index + 1}</span>
        <span className="min-w-0 flex-1 text-left">
          <span className="line-clamp-2 text-sm font-medium leading-snug text-foreground [overflow-wrap:anywhere]" title={phase.id}>{phase.title || phase.id}</span>
          {phase.objective && <span className={open ? "block text-xs text-muted-foreground" : "line-clamp-1 text-xs text-muted-foreground"}>{phase.objective}</span>}
        </span>
        <span className="plan-phase-status">
          <StatusBadge status={waitingQuestions(phase).length ? "waiting_for_you" : shownStatus(phase.status)} />
          {progress.total > 0 && <span aria-label={`${progress.done} of ${progress.total} steps complete`}>{progress.done}/{progress.total}</span>}
          {progress.blocked > 0 && <span className="text-[color:var(--s-err)]">{progress.blocked} blocked</span>}
        </span>
        <ChevronDown className={`plan-phase-chevron ${open ? "is-open" : ""}`} aria-hidden="true" />
      </button>
      {!open && active && current && <div className="truncate pb-2.5 pl-[22px] text-xs text-muted-foreground">Next: {current.title || current.label || "Untitled step"}</div>}
      <Unfold open={open}>
        <div id={bodyId} className="plan-phase-body">
          <PhaseExtras phase={phase} />
          <PhaseExecutionEvidence evidence={phase.runEvidence} />
          <BlockList blocks={phase.blocks} />
          <NoteList notes={phase.notes} />
          <DocList planId={planId} docs={phase.docs} content={docContent} onRequestContent={onRequestDocContent} />
          <div className="flex flex-col gap-1.5">
            {phase.steps.map((step) => (
              <StepRow
                key={step.id}
                idLabel={step.id}
                primary={step.title || step.label || "Untitled step"}
                detail={step.detail || step.result}
                acceptanceCriteria={step.acceptanceCriteria}
                status={step.status || "pending"}
                maxIterations={step.maxIterations}
                notes={step.notes}
                startedAt={step.startedAt}
                completedAt={step.completedAt}
                evidence={step.evidence}
              />
            ))}
          </div>
          <div className="flex flex-wrap gap-1.5">
            <DocAddRow planId={planId} phaseId={phase.id} />
            <FileTicketButton phaseTitle={phase.title} files={phase.files ?? []} />
          </div>
        </div>
      </Unfold>
    </section>
  );
}

function PlanCard(
  { plan, docContent, onRequestDocContent }: {
    plan: Plan; docContent: Record<string, DocContentState>; onRequestDocContent: (planId: string, docId: string) => void;
  },
) {
  const phases = plan.phases;
  const steps = phases.flatMap((phase) => phase.steps);
  const progress = stepProgress(steps);
  const activePhase = findActivePhase(plan);
  const tone = progress.blocked > 0 ? "error" : plan.status === "on_hold" ? "warn" : "primary";
  // Grandfathered/older plans arrive without the field; treat only an explicit false as unapproved.
  const approved = plan.executionApproved !== false;
  const terminal = isTerminalPlan(plan.status);

  return (
    <article tabIndex={-1} data-plan-id={plan.id} onFocus={() => writeUiState("planning.focus", { id: plan.id })} className={`plan-card turn-in ${!approved && !terminal ? "is-awaiting-approval" : ""} ${plan.status === "on_hold" ? "is-on-hold" : ""}`}>
      <div className="plan-card-head flex items-start justify-between gap-2 pb-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-1.5">
            <span className="min-w-0 line-clamp-2 text-base font-semibold leading-snug text-foreground [overflow-wrap:anywhere]" title={plan.id}>{plan.title || plan.id}</span>
            <StatusBadge status={plan.status || "active"} className="mt-0.5" />
          </div>
          {/* A clamped teaser: the inline renderer keeps emphasis and code spans without
              introducing block elements that line-clamp cannot measure. */}
          {plan.summary && <div className="mt-0.5 line-clamp-2 text-sm leading-snug text-muted-foreground"><PlanMarkdown raw={plan.summary} variant="inline" /></div>}
          <div className="mt-2">
            <ProgressMeter value={progress.done} total={progress.total} tone={tone} />
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {progress.blocked > 0 && <span className="text-[color:var(--s-err)]">{progress.blocked} blocked</span>}
            {!terminal && !approved && plan.ready && <span className="text-[color:var(--s-ok)]">Ready for review</span>}
            {!terminal && <ExecutionToggle planId={plan.id} approved={approved} />}
            <AgentArchiveToggle planId={plan.id} allowed={!!plan.agentCanArchive} />
          </div>
          <div className="mt-2 flex items-center gap-2 text-xs">
            <span className="text-muted-foreground">Spend</span>
            <Input
              key={plan.budget?.maxUsd ?? "none"}
              type="number"
              min={0}
              step="0.25"
              defaultValue={plan.budget?.maxUsd ?? ""}
              placeholder="No ceiling"
              title="Plan spend ceiling in USD; blur the field to save, clear it for no ceiling"
              onBlur={(event) => post({ type: "set_plan_budget", planId: plan.id, maxUsd: event.target.value })}
              className="h-6 max-w-28 text-xs"
            />
            <span className={`whitespace-nowrap tabular-nums ${plan.budget?.exceeded ? "text-[color:var(--s-err)]" : plan.budget?.warned ? "text-[color:var(--s-warn)]" : "text-muted-foreground"}`}>
              {plan.budget?.partial ? "~" : ""}${(plan.budget?.spentUsd ?? 0).toFixed(2)}
              {plan.budget?.maxUsd ? ` / $${plan.budget.maxUsd.toFixed(2)}` : ""}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {!terminal && approved && plan.status !== "on_hold" && progress.done < progress.total && (
            <Button size="xs" onClick={() => post({ type: "start_plan_run", planId: plan.id })} title="Read the plan for gaps, choose limits, then let the agent work through it unattended.">Run plan…</Button>
          )}
          <PlanControls status={plan.status} planId={plan.id} />
        </div>
      </div>
      {!approved && !terminal && (
        <div className="pb-3">
          <ExecutionGate planId={plan.id} approved={approved} status={plan.status} ready={plan.ready} steps={progress.total - progress.done} />
        </div>
      )}
      <div className="flex flex-col gap-2 pb-3">
        <BlockList blocks={plan.blocks} />
        <NoteList notes={plan.notes} />
        <DocList planId={plan.id} docs={plan.docs} content={docContent} onRequestContent={onRequestDocContent} />
        <DocAddRow planId={plan.id} />
      </div>
      <div className="flex flex-col">
        {phases.map((phase, index) => (
          <PhaseCard
            key={phase.id}
            planId={plan.id}
            phase={phase}
            index={index}
            active={phase.id === activePhase?.id}
            docContent={docContent}
            onRequestDocContent={onRequestDocContent}
          />
        ))}
      </div>
    </article>
  );
}

function ExecutionFocus({ plans, runs }: { plans: Plan[]; runs: TodoRun[] }) {
  const activePlan = plans.find((plan) => plan.status === "active" || plan.status === "in_progress")
    ?? plans.find((plan) => !isTerminalPlan(plan.status) && plan.status !== "on_hold");
  const activeRun = runs.find((run) => !run.completedAt);
  if (!activePlan && !activeRun) return null;
  const activePhase = activePlan ? findActivePhase(activePlan) : undefined;
  const current = activePhase ? findCurrentStep(activePhase) : undefined;

  return (
    <section className="plan-focus" aria-label="Current execution focus">
      <div className="plan-focus-kicker">Now</div>
      <div className="plan-focus-title">{current?.title || current?.label || activeRun?.name || activePlan?.title || "No active step"}</div>
      <div className="plan-focus-copy">
        {activePlan && activePhase ? `${activePlan.title} · ${activePhase.title}` : activeRun ? `${activeRun.steps.length} task items in this run` : "Choose a plan to continue."}
      </div>
    </section>
  );
}

export function PlanningApp() {
  const [doc, setDoc] = useState<PlanningDoc>(EMPTY);
  const [focusId, setFocusId] = useState(() => readUiState("planning.focus", { id: "" }).id);
  useEffect(() => {
    if (!focusId || !doc.plans.length) return;
    const frame = requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(`[data-plan-id="${CSS.escape(focusId)}"]`);
      card?.scrollIntoView({ block: "start" });
      card?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusId, doc.plans.length]);
  const [counts, setCounts] = useState<Counts>({ activePlans: 0, activeTodos: 0, totalPlans: 0, totalTodos: 0 });
  const [docContent, setDocContent] = useState<Record<string, DocContentState>>({});
  const [library, setLibrary] = useState<Record<string, LibraryPageItem>>({});

  useEffect(() => {
    const off = onMessage((msg) => {
      if (msg.type === "planning_state") {
        setDoc(readPlanningDocument(msg.document));
        if (typeof msg.focusPlanId === "string" && msg.focusPlanId) {
          setFocusId(msg.focusPlanId);
          writeUiState("planning.focus", { id: msg.focusPlanId });
          post({ type: "plan_focus_received", planId: msg.focusPlanId });
        }
        if (msg.counts) setCounts(msg.counts);
        setLibrary((msg.library as Record<string, LibraryPageItem> | undefined) ?? {});
      } else if (msg.type === "plan_doc_content") {
        const docId = String(msg.docId ?? "");
        if (!docId) return;
        setDocContent((prev) => ({
          ...prev,
          [docId]: msg.ok ? { status: "loaded", body: String(msg.body ?? "") } : { status: "error" },
        }));
      }
    });
    post({ type: "ready" });
    return off;
  }, []);

  function requestDocContent(planId: string, docId: string): void {
    setDocContent((prev) => ({ ...prev, [docId]: { status: "loading" } }));
    post({ type: "read_plan_doc", planId, docId });
  }

  const activePlans = doc.plans.filter((plan) => !isTerminalPlan(plan.status));
  const historicalPlans = doc.plans.filter((plan) => isTerminalPlan(plan.status));

  const active = counts.activePlans + counts.activeTodos;
  const finishedRuns = doc.todoRuns.some((run) => run.completedAt);
  // Beside whichever finished work comes first, since that is what it clears.
  const clearCompleted = <ConfirmButton label="Clear completed" confirmLabel="Confirm clear?" onConfirm={() => post({ type: "clear_completed" })} />;

  return (
    <div className="planning-root flex flex-1 flex-col overflow-hidden">
      <PageActions status={active ? { label: `${active} active`, tone: "ok", title: `${counts.activePlans} active plans and ${counts.activeTodos} active checklists, of ${counts.totalPlans} plans` } : undefined}>
        <button type="button" className="workspace-action" title="Read the plans again from disk" aria-label="Refresh plans" onClick={() => post({ type: "refresh" })}><RefreshCw /></button>
      </PageActions>

      <LibraryItemsContext.Provider value={library}>
      <main className="planning-content flex-1 overflow-y-auto px-3 py-3">
        <div className="flex flex-col gap-4">
          <ExecutionFocus plans={activePlans} runs={doc.todoRuns} />
          <section className="planning-section flex flex-col gap-2">
            <div className="planning-section-header"><div className="eyebrow">Active plans</div><span>{activePlans.length}</span></div>
            {activePlans.length === 0 ? (
              <Empty>No active plans. Multi-stage work will appear here with its decisions, acceptance criteria, and progress.</Empty>
            ) : activePlans.map((plan) => (
              <PlanCard key={plan.id} plan={plan} docContent={docContent} onRequestDocContent={requestDocContent} />
            ))}
          </section>

          {historicalPlans.length > 0 && (
            <section className="planning-section flex flex-col gap-2">
              <div className="planning-section-header"><div className="eyebrow">Plan history</div><span>{historicalPlans.length}</span>{clearCompleted}</div>
              {historicalPlans.map((plan) => (
                <PlanCard key={plan.id} plan={plan} docContent={docContent} onRequestDocContent={requestDocContent} />
              ))}
            </section>
          )}

          <section className="planning-section flex flex-col gap-2">
            <div className="planning-section-header"><div className="eyebrow">Task items</div><span>{doc.todoRuns.length}</span>{finishedRuns && historicalPlans.length === 0 && clearCompleted}</div>
            {doc.todoRuns.length === 0 ? (
              <Empty>No task-item runs yet. Tactical checklists appear here while the agent works through a larger step.</Empty>
            ) : doc.todoRuns.map((run) => {
              const progress = stepProgress(run.steps);
              return (
                <article key={run.id} className="planning-todo-card turn-in">
                  <div className="flex items-start justify-between gap-2 pb-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm font-medium text-foreground" title={run.id}>{run.name || run.id}</span>
                        <StatusBadge status={todoStatus(run)} />
                      </div>
                      <div className="mt-0.5 flex flex-wrap gap-2 text-xs tabular-nums text-muted-foreground">
                        <span>{progress.done}/{run.steps.length} done{progress.blocked ? `, ${progress.blocked} failed` : ""}</span>
                        {run.phaseId && <span>for {run.phaseId}</span>}
                      </div>
                    </div>
                    {run.completedAt && <Button size="xs" variant="ghost" onClick={() => post({ type: "archive_todo", todoId: run.id })}>Archive</Button>}
                  </div>
                  <div className="flex flex-col gap-1">
                    {run.steps.map((step) => (
                      <StepRow key={step.id} idLabel={step.id} primary={step.label || ""} detail={step.result} status={step.status} />
                    ))}
                  </div>
                </article>
              );
            })}
          </section>
        </div>
      </main>
      </LibraryItemsContext.Provider>
    </div>
  );
}
