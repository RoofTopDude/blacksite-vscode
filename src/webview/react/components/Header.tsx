import { useEffect, type ReactNode } from "react";
import { History, Settings, SquarePen } from "lucide-react";
import { cn } from "@/lib/utils";
import { actions, useStore } from "@/lib/store";
import { AttentionPill } from "./run/AttentionPill";
import { BarSlot, CHAT_TAB_EVENT } from "./WorkspaceBar";

function BarButton({ label, title, on, onClick, children }: { label: string; title: string; on?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className={cn("workspace-action", on && "is-on")} aria-label={label} aria-pressed={on} title={title} onClick={onClick}>
      {children}
    </button>
  );
}

/** The chat's buttons, beside the tabs. History and Settings open in place and close the same way. */
export function Header() {
  const store = useStore();
  const toggle = (view: "history" | "settings") => () => actions.setView(store.view === view ? "chat" : view);
  useEffect(() => {
    const back = (): void => actions.setView("chat");
    window.addEventListener(CHAT_TAB_EVENT, back);
    return () => window.removeEventListener(CHAT_TAB_EVENT, back);
  }, []);
  return (
    <BarSlot>
      {store.view !== "chat" && <AttentionPill />}
      <BarButton label="Conversation history" title="History: resume or delete a past conversation" on={store.view === "history"} onClick={toggle("history")}><History /></BarButton>
      <BarButton label="New conversation" title="Start a new conversation. This one stays in History." onClick={() => actions.newChat()}><SquarePen /></BarButton>
      <BarButton label="Settings" title="Settings: model, tools, context, and project setup" on={store.view === "settings"} onClick={toggle("settings")}><Settings /></BarButton>
    </BarSlot>
  );
}
