/* How a status looks: a word or a dot in its tone's colour. */

import { type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { TONE_COLOR_VAR, type SignalTone } from "@/lib/status-tone";

/* The tone table lives in lib/status-tone.ts, shared with the status badges the panels use. */
export { type SignalTone };

export function toneColor(tone: SignalTone): string {
  return TONE_COLOR_VAR[tone];
}

/** A state, as a word in its own colour. Callers set the text size via className. */
export function StatusPill({ tone, children, className }: { tone: SignalTone; children: ReactNode; className?: string }) {
  return (
    <span
      className={cn("inline-flex shrink-0 items-center gap-1.5 font-medium leading-tight", className)}
      style={{ color: toneColor(tone) }}
    >
      {children}
    </span>
  );
}

/** Small solid tone dot, optionally pulsing while live. */
export function SignalDot({ tone, pulse, className }: { tone: SignalTone; pulse?: boolean; className?: string }) {
  return (
    <span
      className={cn("inline-block size-1.5 shrink-0 rounded-full", pulse && "signal-pulse", className)}
      style={{ background: toneColor(tone) }}
    />
  );
}

/** A dot with a ring that spreads from it: something is running, seen from another view. */
export function LiveDot({ tone = "info", className }: { tone?: SignalTone; className?: string }) {
  const color = toneColor(tone);
  return (
    <span className={cn("relative flex size-1.5 shrink-0", className)} aria-hidden="true">
      <span className="absolute inline-flex size-full animate-ping rounded-full opacity-75" style={{ background: color }} />
      <span className="relative inline-flex size-1.5 rounded-full" style={{ background: color }} />
    </span>
  );
}
