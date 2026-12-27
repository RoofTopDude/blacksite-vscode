import type { CSSProperties } from "react";
import { post } from "@/lib/bridge";
import { shortcutLabel } from "@/lib/shortcut";
import { WORKSPACE_ICONS } from "@/components/workspace-icons";
import { OPEN_LAUNCHER_EVENT } from "@/components/WorkspaceBar";
import { StarterPrompts, type StarterPrompt } from "./StarterPrompts";
import { WORKSPACE_DESTINATIONS, type WorkspaceDestination } from "../../../../shared/workspace-navigation";

/* The surfaces a new user is most likely to want next. The full list is one click away in the
   launcher ("All views"), which reads the same table. */
const FEATURED: readonly WorkspaceDestination[] = ["map", "plans", "tickets", "runs", "skills", "mcp"];

/** The empty transcript: what to type, what to start, and what else Blacksite has. */
export function Welcome({ onStarter, entrance }: { onStarter: (prompt: StarterPrompt) => void; entrance: boolean }) {
  const featured = FEATURED.map((id) => WORKSPACE_DESTINATIONS.find((entry) => entry.id === id)!);
  return (
    <div className={entrance ? "welcome stagger" : "welcome"}>
      <div style={{ "--i": 0 } as CSSProperties}>
        <h1 className="welcome-title"><span className="brand-text" aria-hidden="true">◈</span> Blacksite</h1>
        <p className="welcome-lede">Ask about your code, or start with one of these.</p>
      </div>
      <section style={{ "--i": 1 } as CSSProperties} aria-label="Start a task">
        <StarterPrompts onChoose={onStarter} />
      </section>
      <section style={{ "--i": 2 } as CSSProperties} aria-labelledby="welcome-explore">
        <div className="flex items-baseline justify-between gap-2 pb-1">
          <h2 className="text-xs text-muted-foreground" id="welcome-explore">Views</h2>
          <button type="button" className="text-action" onClick={() => window.dispatchEvent(new CustomEvent(OPEN_LAUNCHER_EVENT))} title="Every Blacksite view, with what each is for">
            All views
          </button>
        </div>
        <div className="grid grid-cols-2 gap-x-2">
          {featured.map((entry) => {
            const Icon = WORKSPACE_ICONS[entry.id];
            return (
              <button key={entry.id} type="button" className="list-row" title={entry.description} onClick={() => post({ type: "workspace_navigate", source: "chat", destination: entry.id })}>
                <Icon aria-hidden="true" /><span className="min-w-0 truncate">{entry.label}</span>
              </button>
            );
          })}
        </div>
      </section>
      <div className="welcome-keys" style={{ "--i": 3 } as CSSProperties}>
        <span><kbd>@</kbd> attach a file</span>
        <span><kbd>/</kbd> commands</span>
        <span><kbd>↑</kbd> recall</span>
        <span><kbd>{shortcutLabel("Mod+Shift+E")}</kbd> explain a selection</span>
      </div>
    </div>
  );
}
