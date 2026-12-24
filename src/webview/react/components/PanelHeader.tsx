import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { cn } from "@/lib/utils";
import { BarSlot } from "./WorkspaceBar";

interface PanelStatus { label: string; tone?: "idle" | "live" | "ok" | "warn"; pulse?: boolean; title?: string }

function PanelPresence({ status }: { status: PanelStatus }) {
  return (
    <span className={cn("panel-presence", `is-${status.tone ?? "idle"}`)} title={status.title}>
      <span className={cn("panel-presence-dot", status.pulse && "signal-pulse")} aria-hidden="true" />
      {status.label}
    </span>
  );
}

/** A page's status and buttons. The tab already names the page, so they sit beside it in the bar. */
export function PageActions({ status, children }: { status?: PanelStatus; children?: ReactNode }) {
  return <BarSlot>{status && <PanelPresence status={status} />}{children}</BarSlot>;
}

/** The top of a view that covers the chat (History, Settings): the way back, and which one it is. */
export function PanelHeader({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className="flex shrink-0 items-center gap-1 px-2 pt-2">
      <button type="button" className="workspace-action" aria-label="Back to chat" title="Back to the conversation" onClick={onBack}><ArrowLeft /></button>
      <h1 className="text-sm font-semibold text-foreground">{title}</h1>
    </div>
  );
}
