import { CornerDownLeft, X } from "lucide-react";
import { actions } from "@/lib/store";
import { SLASH_COMMANDS, slashUsage } from "@/lib/slash-commands";

/** Dismissable reference card listing every slash command. Opened by `/help`. Each row puts
 *  its command in the composer, ready to finish and send, so the list is a way in as well as a
 *  reference. */
export function SlashHelp() {
  return (
    <div className="menu-pop absolute inset-x-2 bottom-full z-30 mb-1.5 rounded-lg border border-border bg-popover p-1.5">
      <div className="mb-1 flex items-center justify-between px-1.5 pt-0.5">
        <span className="eyebrow">Slash commands</span>
        <button type="button" onClick={() => actions.toggleSlashHelp(false)} className="chat-interactive rounded text-muted-foreground hover:text-foreground" title="Close" aria-label="Close slash commands">
          <X className="size-3" />
        </button>
      </div>
      <div className="flex flex-col gap-0.5">
        {SLASH_COMMANDS.map((def) => (
          <button
            key={def.name}
            type="button"
            onClick={() => actions.fillComposer(def.arg && def.arg !== "none" ? `/${def.name} ` : `/${def.name}`)}
            className="chat-interactive group flex items-baseline gap-2 rounded-md px-1.5 py-1 text-left hover:bg-white/5"
            title={def.arg && def.arg !== "none" ? `Put /${def.name} in the message box; add the ${def.arg} and send.` : `Put /${def.name} in the message box; press Enter to run it.`}
          >
            <span className="shrink-0 font-mono text-sm font-medium text-primary">{slashUsage(def)}</span>
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground group-hover:text-foreground">{def.summary}</span>
            <CornerDownLeft className="size-3 shrink-0 self-center text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" aria-hidden="true" />
          </button>
        ))}
      </div>
    </div>
  );
}
