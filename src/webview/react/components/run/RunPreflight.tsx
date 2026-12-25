import { useEffect, useState } from "react";
import { AlertTriangle, Info, Play, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { actions, useStore } from "@/lib/store";
import type { PlanRunCharterInput, PreflightReport, RunPermissionValue, WhenBlocked } from "@/lib/protocol";
import { RUN_PERMISSION_LABELS, RUN_PERMISSION_VALUES } from "../../../../plans/plan-run-view";
import { Button } from "@/components/ui/button";

const field = "h-7 w-20 rounded-md border border-input bg-transparent px-2 text-right text-sm tabular-nums outline-none focus:border-ring";

/**
 * Read once, before leaving it alone for hours.
 *
 * Findings are warnings, never blockers: a plan with gaps starts exactly as readily as one
 * without, but the user has seen the gaps. The charter is what they agree to — the ceilings the
 * model cannot raise, what happens if the run needs them and they are away, and how loudly it
 * should tell them when it is done.
 */
export function RunPreflight() {
  const store = useStore();
  const report = store.runPreflight;
  useEffect(() => {
    if (!report) return;
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") actions.closeRunPreflight(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [report]);
  if (!report) return null;
  return <Dialog key={report.planId} report={report} />;
}

const APPROVAL_CHOICES = [
  { id: "ask", label: "Ask first", title: "Ask before every gated operation. A run in this mode stops at each one until you answer." },
  { id: "auto", label: "Auto-approve", title: "Routine operations are approved by a separate reviewer; the rest still ask." },
  { id: "bypass", label: "Bypass", title: "Nothing asks, including what can't be undone. You are asked to confirm this before it is turned on." },
] as const;

/** What each permission covers, in the words the tooltip uses. Matched exactly by the harness. */
const PERMISSION_HINTS: Record<RunPermissionValue, string> = {
  install_dependencies: "npm ci, pnpm install, uv sync, pip install -r requirements.txt and the like. Never adds a package by name, never a global install or another registry.",
  project_scripts: "The test, build, lint, type-check and format scripts (npm test, npm run build, cargo test, pytest…). Not deploy, release or publish.",
  git_commit: "git add and git commit in the workspace. Never amend, skip hooks, or change git's config.",
  push_run_branch: "git push origin <the run's own branch>, without force. Only an isolated copy has a branch of its own.",
};

function Dialog({ report }: { report: PreflightReport }) {
  const store = useStore();
  const [maxUsd, setMaxUsd] = useState(report.defaultMaxUsd ? String(report.defaultMaxUsd) : "");
  const [maxMinutes, setMaxMinutes] = useState("");
  const [blocked, setBlocked] = useState<WhenBlocked>("defer");
  const [blockedMinutes, setBlockedMinutes] = useState("30");
  const [deferMinutes, setDeferMinutes] = useState("2");
  const [notifications, setNotifications] = useState<"attention" | "all" | "off">("attention");
  const [isolated, setIsolated] = useState(false);
  const [allow, setAllow] = useState<RunPermissionValue[]>(["install_dependencies", "project_scripts"]);
  const [tripwires, setTripwires] = useState(true);

  function toggle(permission: RunPermissionValue): void {
    setAllow((current) => current.includes(permission) ? current.filter((entry) => entry !== permission) : [...current, permission]);
  }

  function start(): void {
    const charter: PlanRunCharterInput = { notifications, whenBlocked: blocked, tripwires };
    const usd = Number(maxUsd);
    const minutes = Number(maxMinutes);
    const away = Number(blockedMinutes);
    const grace = Number(deferMinutes);
    if (Number.isFinite(usd) && usd > 0) charter.maxUsd = usd;
    if (Number.isFinite(minutes) && minutes > 0) charter.maxMinutes = minutes;
    if (blocked === "pause" && Number.isFinite(away) && away > 0) charter.pauseWhenBlockedMinutes = away;
    if (blocked === "defer") charter.deferAfterMinutes = Number.isFinite(grace) && grace >= 0 ? grace : 2;
    // Pushing needs a branch of the run's own, which only an isolated copy has.
    // With permissions bypassed nothing was ticked, so nothing stays allowed if bypass is turned off.
    charter.allow = bypassed ? [] : allow.filter((permission) => isolated || permission !== "push_run_branch");
    if (isolated && report.isolation.available) charter.isolated = true;
    actions.startPlanRun(report.planId, charter);
  }

  const iso = report.isolation;
  const bypassed = store.approvalMode === "bypass";

  const warnings = report.findings.filter((finding) => finding.level === "warn");
  const notes = report.findings.filter((finding) => finding.level === "info");

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Start a plan run"
      onClick={(event) => { if (event.target === event.currentTarget) actions.closeRunPreflight(); }}
      className="fade-in fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-3 backdrop-blur-sm sm:p-8"
    >
      <div className="lightbox-media-in flex w-full max-w-[34rem] flex-col gap-3 rounded-xl border border-border bg-popover p-4 shadow-2xl">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="eyebrow">Plan run</div>
            <div className="truncate text-lg font-semibold" title={report.planTitle}>{report.planTitle}</div>
            <div className="text-xs text-muted-foreground">
              {report.stepsOpen} of {report.stepsTotal} steps open · {report.phaseCount} phase{report.phaseCount === 1 ? "" : "s"}
            </div>
          </div>
          <button type="button" className="chat-interactive rounded p-1 text-muted-foreground hover:text-foreground" onClick={() => actions.closeRunPreflight()} title="Close without starting" aria-label="Close">
            <X className="size-4" />
          </button>
        </div>

        {report.blocker && (
          <div role="alert" className="rounded-md border border-[color:var(--s-err)]/40 bg-[color:var(--s-err)]/10 px-3 py-2 text-sm">{report.blocker}</div>
        )}

        <section aria-label="What was found in the plan" className="flex flex-col gap-1.5">
          <div className="text-xs font-semibold text-muted-foreground">Before you leave it</div>
          {report.findings.length === 0 && <div className="text-sm text-muted-foreground">Nothing to flag. Every open step says how it will be checked.</div>}
          {[...warnings, ...notes].map((finding, index) => (
            <div key={index} className="flex gap-2 text-sm">
              {finding.level === "warn"
                ? <AlertTriangle className="mt-0.5 size-3.5 shrink-0" style={{ color: "var(--s-warn)" }} aria-hidden />
                : <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
              <div className="min-w-0 flex-1">
                <div>{finding.message}</div>
                {finding.examples && <div className="truncate text-xs text-muted-foreground" title={finding.examples.join("\n")}>e.g. {finding.examples.join(" · ")}</div>}
                {finding.fix && (
                  <button type="button" className="chat-interactive mt-0.5 text-xs text-primary hover:underline" onClick={() => { actions.closeRunPreflight(); actions.injectContext(finding.fix!, "Plan run preflight"); }} title="Put this request in the composer so you can send it to the agent.">
                    Ask the agent to fix this
                  </button>
                )}
              </div>
            </div>
          ))}
        </section>

        {report.projects.length > 0 && (
          <section aria-label="Projects this plan touches" className="flex flex-col gap-1">
            <div className="text-xs font-semibold text-muted-foreground">Projects it will touch</div>
            {report.projects.map((project) => (
              <div key={project.root} className="flex items-start gap-2 text-sm">
                <span className="mt-1.5 size-1.5 shrink-0 rounded-full" style={{ background: project.issues.length ? "var(--s-warn)" : "var(--s-ok)" }} aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="truncate" title={project.root}>{project.name}</div>
                  {project.issues.map((issue, i) => <div key={i} className="text-xs text-[color:var(--s-warn)]">{issue}</div>)}
                </div>
              </div>
            ))}
            {report.moreProjects > 0 && <div className="text-xs text-muted-foreground">and {report.moreProjects} more</div>}
            {report.projects.some((project) => project.issues.length > 0) && (
              <button type="button" className="chat-interactive self-start text-xs text-primary hover:underline" onClick={() => { actions.closeRunPreflight(); actions.setView("settings"); actions.openProjectSetup(); }} title="Open Settings › Project setup to install or point to what is missing.">
                Set up the missing tools…
              </button>
            )}
          </section>
        )}

        <section aria-label="Where it works" className="flex flex-col gap-1.5">
          <div className="text-xs font-semibold text-muted-foreground">Where it works</div>
          <div className="inline-flex self-start overflow-hidden rounded-md border border-border" role="group" aria-label="Where the run works">
            <button type="button" aria-pressed={!isolated} onClick={() => setIsolated(false)}
              className={cn("px-2.5 py-1 text-xs font-medium", !isolated ? "bg-primary/20 text-foreground" : "text-muted-foreground hover:text-foreground")}
              title="Work in this folder. Every step is a restore point, so the files can be put back.">
              Here
            </button>
            <button type="button" aria-pressed={isolated} disabled={!iso.available} onClick={() => setIsolated(true)}
              className={cn("px-2.5 py-1 text-xs font-medium disabled:opacity-40", isolated ? "bg-primary/20 text-foreground" : "text-muted-foreground hover:text-foreground")}
              title={iso.available ? "Work in a copy of the repository on a branch of its own, in a new window. Nothing here changes; you merge the branch when you are happy with it." : iso.reason}>
              Isolated copy
            </button>
          </div>
          {!iso.available && iso.reason && <div className="text-xs text-muted-foreground">{iso.reason}</div>}
          {isolated && iso.available && (
            <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
              <div>Opens a new window on a copy of {iso.branch && iso.branch !== "HEAD" ? <code>{iso.branch}</code> : "the repository"} at <code>{iso.head}</code>, on a branch of its own. This folder is not touched.</div>
              {iso.dirtyFiles > 0 && <div className="text-[color:var(--s-warn)]">{iso.dirtyFiles} uncommitted change{iso.dirtyFiles === 1 ? "" : "s"} stay here; the copy starts from the last commit. Commit first if the run needs them.</div>}
              <div>The copy has no installed dependencies yet, so the run installs them first.</div>
              {iso.notes.map((note, index) => <div key={index}>{note}</div>)}
            </div>
          )}
          {iso.available && (
            <button type="button" className="chat-interactive self-start text-xs text-primary hover:underline" onClick={() => actions.openRunCopies()}
              title="List the isolated copies earlier runs made from this repository, to open or remove one.">
              Earlier copies…
            </button>
          )}
        </section>

        <section aria-label="What you are agreeing to" className="flex flex-col gap-2 rounded-lg border border-border bg-white/[0.02] p-3">
          <div className="text-xs font-semibold text-muted-foreground">While it runs</div>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-sm">
            <span title="With Ask first and Auto-approve, destructive operations and service changes always come to you.">Approvals</span>
            <div className="inline-flex overflow-hidden rounded-md border border-border" role="group" aria-label="Approval mode">
              {APPROVAL_CHOICES.map(({ id, label, title }) => (
                <button key={id} type="button" aria-pressed={store.approvalMode === id} onClick={() => actions.setApprovalMode(id)} title={title}
                  className={cn("whitespace-nowrap px-1.5 py-1 text-xs font-medium min-[360px]:px-2.5", store.approvalMode === id ? "bg-primary/20 text-foreground" : "text-muted-foreground hover:text-foreground")}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <label className="flex items-center justify-between gap-3 text-sm" title="The run stops when it has spent this much. Leave empty for no ceiling.">
            <span>Stop at</span>
            <span className="inline-flex items-center gap-1">$<input className={field} inputMode="decimal" value={maxUsd} placeholder="none" onChange={(event) => setMaxUsd(event.target.value)} aria-label="Spend ceiling in dollars" /></span>
          </label>
          <label className="flex items-center justify-between gap-3 text-sm" title="The run stops after this long, counting time spent waiting but not time paused. Leave empty for no limit.">
            <span>Stop after</span>
            <span className="inline-flex items-center gap-1"><input className={field} inputMode="numeric" value={maxMinutes} placeholder="none" onChange={(event) => setMaxMinutes(event.target.value)} aria-label="Time limit in minutes" />min</span>
          </label>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-sm" title="What happens when the run needs an approval or an answer and you are not there. Queued decisions wait under Decisions on the run bar; nothing queued ever runs without you.">
            <span>If it needs me</span>
            <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              <select className="h-7 min-w-0 rounded-md border border-input bg-popover px-1.5 text-sm" value={blocked} onChange={(event) => setBlocked(event.target.value as WhenBlocked)} aria-label="When blocked on you">
                <option value="defer">Queue it and carry on after</option>
                <option value="pause">Pause after</option>
                <option value="wait">Keep waiting</option>
              </select>
              {blocked === "defer" && <><input className={field} inputMode="numeric" value={deferMinutes} onChange={(event) => setDeferMinutes(event.target.value)} aria-label="Minutes before queuing" />min</>}
              {blocked === "pause" && <><input className={field} inputMode="numeric" value={blockedMinutes} onChange={(event) => setBlockedMinutes(event.target.value)} aria-label="Minutes to wait" />min</>}
            </span>
          </div>
          <label className="flex items-center justify-between gap-3 text-sm" title="The harness watches what actually happens — many files deleted, work spreading outside the plan's folders, a check that passed now failing, the same failure over and over, spending speeding up — and pauses the run so you can look.">
            <span>Pause if something looks wrong</span>
            <input type="checkbox" className="size-4 accent-[color:var(--primary)]" checked={tripwires} onChange={(event) => setTripwires(event.target.checked)} aria-label="Tripwires" />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-sm" title="How loudly to tell you outside the chat. Nothing is shown while you are looking at it.">
            <span>Tell me</span>
            <select className="h-7 min-w-0 max-w-full rounded-md border border-input bg-popover px-1.5 text-sm" value={notifications} onChange={(event) => setNotifications(event.target.value as "attention" | "all" | "off")} aria-label="Notifications">
              <option value="attention">When it needs me or finishes</option>
              <option value="all">About every wait and pause</option>
              <option value="off">Never</option>
            </select>
          </div>
        </section>

        <section aria-label="What it may do without asking" className="flex flex-col gap-1.5 rounded-lg border border-border bg-white/[0.02] p-3">
          <div className="text-xs font-semibold text-muted-foreground" title="Matched exactly against each command, for this run only. Destructive operations, external services, anything outside the workspace and anything else always follow the approval mode.">It may, without asking</div>
          {bypassed && <div className="text-sm">Anything, including what can't be undone. Permissions are bypassed.</div>}
          {!bypassed && RUN_PERMISSION_VALUES.map((permission) => {
            const needsCopy = permission === "push_run_branch" && !isolated;
            return (
              <label key={permission} className={cn("flex items-start gap-2 text-sm", needsCopy && "opacity-40")} title={needsCopy ? "Only an isolated copy has a branch of its own to push." : PERMISSION_HINTS[permission]}>
                <input type="checkbox" className="mt-0.5 size-4 accent-[color:var(--primary)]" disabled={needsCopy} checked={!needsCopy && allow.includes(permission)} onChange={() => toggle(permission)} />
                <span className="first-letter:uppercase">{RUN_PERMISSION_LABELS[permission]}</span>
              </label>
            );
          })}
          <div className="text-xs text-muted-foreground">{bypassed ? "The limits above still stop it, and so do commands and sites you have blocked." : "Destructive operations, external services and anything outside the workspace always ask, whatever is ticked."}</div>
        </section>

        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => actions.closeRunPreflight()}>Cancel</Button>
          <Button size="sm" disabled={!report.canStart} onClick={start} title={report.canStart ? (isolated ? "Make the copy and start the run in a new window." : "Start working through the plan now.") : report.blocker}>
            <Play className="size-3.5" />{isolated ? "Start in a copy" : "Start run"}
          </Button>
        </div>
      </div>
    </div>
  );
}
