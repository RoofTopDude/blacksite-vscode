import { XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { actions } from "@/lib/store";
import type { RunProblem, RunProblemAction } from "@/lib/protocol";

/** `resumable`: the failed turn already did some work, so carrying on beats asking again. */
function actionFor(action: RunProblemAction, resumable: boolean): { label: string; run: () => void } {
  switch (action) {
    case "api_key": return { label: "Update key", run: () => actions.openSettingsSection("model") };
    case "sign_in": return { label: "Sign in", run: () => actions.openSettingsSection("model") };
    case "set_up": return { label: "Set up", run: () => actions.openSettingsSection("model") };
    case "model": return { label: "Change model", run: () => actions.openSettingsSection("model") };
    case "spend_limit": return { label: "Change limit", run: () => actions.openSettingsSection("agent") };
    case "new_chat": return { label: "New chat", run: () => actions.newChat() };
    case "continue": return resumable
      ? { label: "Continue", run: () => actions.continueRun() }
      : { label: "Try again", run: () => actions.retryLast() };
  }
}

/**
 * Why the run stopped and what to do about it, set apart from the reply. The one place a failure
 * is reported: the provider's own text stays behind Details.
 */
export function ErrorCard({ problem, resumable, interactive = true }: { problem: RunProblem; resumable: boolean; interactive?: boolean }) {
  return (
    <div role="alert" className="turn-error-callout">
      <XCircle className="mt-px size-3.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold">{problem.title}</div>
        <div className="mt-0.5 whitespace-pre-wrap text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]">{problem.detail}</div>
        {interactive && problem.actions.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {problem.actions.map((action, index) => {
              const { label, run } = actionFor(action, resumable);
              return <Button key={action} type="button" size="xs" variant={index === 0 ? "default" : "outline"} onClick={run}>{label}</Button>;
            })}
          </div>
        )}
        {problem.raw && (
          <details className="mt-1.5 text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none hover:text-foreground">Details</summary>
            <div className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap font-mono text-2xs leading-relaxed [overflow-wrap:anywhere]">{problem.raw}</div>
          </details>
        )}
      </div>
    </div>
  );
}
