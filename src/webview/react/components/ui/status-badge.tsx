import { type CSSProperties } from "react";
import { TONE_COLOR_VAR, toneOfStatus } from "@/lib/status-tone";

/**
 * A plan, phase, step or run status, as a word in its own colour.
 *
 * The status → tone table is shared with the chat's status pills (lib/status-tone.ts), so a word
 * means the same thing wherever it appears. It covers the plan/phase/step vocabularies and the
 * full `RunStatus` and `RunStepStatus` sets from src/runs/run-model.ts: those used to fall through
 * to the muted default, so a *succeeded* run and a *cancelled* one were the same grey.
 */
export function StatusBadge({ status, className }: { status: string; className?: string }) {
  const style: CSSProperties = { color: TONE_COLOR_VAR[toneOfStatus(status)] };
  return (
    <span
      className={`inline-block shrink-0 whitespace-nowrap text-xs font-medium first-letter:uppercase ${className || ""}`}
      style={style}
    >
      {status ? status.replace(/_/g, " ") : "—"}
    </span>
  );
}
