import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PanelLeft, SquareArrowOutUpRight } from "lucide-react";
import { Popover } from "radix-ui";
import { Button } from "@/components/ui/button";
import { onMessage, post, readUiState, writeUiState } from "@/lib/bridge";
import { installTooltipLayer } from "@/lib/tooltip-layer";
import { cn } from "@/lib/utils";
import { WORKSPACE_ICONS } from "./workspace-icons";
import {
  WORKSPACE_DESTINATIONS, WORKSPACE_GROUPS, isWorkspaceDestination, workspaceGroupOf, workspacePageFor, workspaceTabs,
  type ChatStatus, type InterfaceDensity, type WorkspaceDestination, type WorkspaceGroup,
} from "../../../shared/workspace-navigation";

const label = (id: WorkspaceDestination) => WORKSPACE_DESTINATIONS.find((entry) => entry.id === id)!.label;

/** Dispatched on window by anything in the panel that offers "all views" (the chat's empty state). */
export const OPEN_LAUNCHER_EVENT = "blacksite:open-launcher";

/** Dispatched on window when the Chat tab is clicked while the chat is already the page on screen,
 *  which is how you get back to the conversation from Settings or History. */
export const CHAT_TAB_EVENT = "blacksite:chat-tab";

const GROUP_ICONS: Record<WorkspaceGroup, WorkspaceDestination> = { chat: "chat", map: "map", work: "tickets", library: "context" };

/** The launcher's headings. Chat and Map are a page each, so they share one. */
const LAUNCHER_SECTIONS: readonly { id: string; label: string; groups: readonly WorkspaceGroup[] }[] = [
  { id: "start", label: "Start", groups: ["chat", "map"] },
  ...WORKSPACE_GROUPS.filter((group) => group.id === "work" || group.id === "library").map((group) => ({ id: group.id, label: group.label, groups: [group.id] })),
];

const CHAT_STATUS: Record<Exclude<ChatStatus, "idle">, string> = {
  working: "the agent is working",
  needs_you: "the agent needs you",
  error: "something went wrong",
  done: "a reply is ready",
};

const SLOT_ID = "workspace-slot";

/**
 * A page's own status and buttons, shown in the shared bar rather than in a header of their own.
 * That is what keeps every page to one place for "where am I and what can I do here".
 */
export function BarSlot({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setSlot(document.getElementById(SLOT_ID)); }, []);
  return slot && createPortal(children, slot);
}

/**
 * The bar at the top of every Blacksite page.
 *
 * In the sidebar it is a row of tabs (Chat, Map, Work, Library), and under Work and Library a second
 * row for the pages inside. In an editor tab, which VS Code already names, it is the page's name and
 * a way back to the sidebar. The ◈ mark opens the launcher everywhere: every page, with what each is
 * for, which is how most people find the ones they have not opened yet.
 *
 * `standalone` is for pages that only ever open in the editor.
 */
export function WorkspaceBar({ current, standalone = false, title }: { current: WorkspaceDestination; standalone?: boolean; title?: string }) {
  const poppedOut = document.documentElement.dataset.place === "editor";
  const inSidebar = !standalone && !poppedOut;
  const [chat, setChat] = useState<ChatStatus>("idle");
  const [open, setOpen] = useState(false);
  const [recent, setRecent] = useState<WorkspaceDestination[]>([]);
  const [density, setDensity] = useState<InterfaceDensity>(() => readUiState("interface", { density: "comfortable" as InterfaceDensity }).density);
  const [error, setError] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  /* In a narrow panel the row of pages scrolls, and the page you are on may be past its end. The
     font changes the widths when it arrives. */
  useEffect(() => {
    const show = (): void => {
      const row = tabsRef.current;
      const tab = row?.querySelector<HTMLElement>(".is-on");
      if (row && tab) row.scrollLeft = tab.offsetLeft - row.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2;
    };
    show();
    void document.fonts?.ready.then(show);
  }, [current]);
  useEffect(() => {
    // Every surface mounts this bar, so it is also where the panel's tooltips are switched on.
    installTooltipLayer();
    const off = onMessage((msg) => {
      if (msg.type === "workspace_ui_state") {
        setDensity(msg.density === "compact" ? "compact" : "comfortable");
        setRecent(Array.isArray(msg.recent) ? msg.recent.filter(isWorkspaceDestination) : []);
        setChat((msg.chat as ChatStatus | undefined) ?? "idle");
      }
      if (msg.type === "workspace_ui_error") setError(String(msg.message));
    });
    post({ type: "workspace_ui_ready" });
    const openLauncher = () => setOpen(true);
    window.addEventListener(OPEN_LAUNCHER_EVENT, openLauncher);
    return () => { off(); window.removeEventListener(OPEN_LAUNCHER_EVENT, openLauncher); };
  }, []);
  useEffect(() => {
    document.documentElement.dataset.workspace = current;
    document.documentElement.dataset.density = density;
    writeUiState("interface", { density });
  }, [density, current]);
  function navigate(destination: WorkspaceDestination) {
    setError("");
    setOpen(false);
    post({ type: "workspace_navigate", source: current, destination });
  }
  function chooseDensity(value: InterfaceDensity) {
    setDensity(value);
    post({ type: "workspace_density", density: value });
  }
  /* Arrow keys walk the destinations; Home and End jump to either end. */
  function onListKey(event: KeyboardEvent<HTMLDivElement>) {
    const items = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>(".workspace-item") ?? []);
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (event.key === "ArrowDown") next = at < 0 ? 0 : (at + 1) % items.length;
    else if (event.key === "ArrowUp") next = at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    if (next < 0) return;
    event.preventDefault();
    items[next]!.focus();
  }
  function openGroup(group: WorkspaceGroup) {
    if (group !== here) navigate(workspacePageFor(group, recent));
    else if (group === "chat") window.dispatchEvent(new CustomEvent(CHAT_TAB_EVENT));
  }
  const recentOthers = recent.filter((id) => id !== current).slice(0, 3);
  const CurrentIcon = WORKSPACE_ICONS[current];
  const here = workspaceGroupOf(current);
  const tabs = inSidebar ? workspaceTabs(current) : [];
  const slot = <div id={SLOT_ID} className="workspace-slot" />;
  let index = 0;
  return (
    <nav className="workspace-bar" aria-label="Blacksite workspace">
      <div className="workspace-row">
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button type="button" className="workspace-trigger" aria-label="Switch workspace view" title="Every Blacksite view, with what each is for">
            <span className="brand-text" aria-hidden="true">◈</span>
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            className="workspace-popover"
            align="start"
            sideOffset={6}
            collisionPadding={8}
            aria-label="Workspace views"
            onKeyDown={onListKey}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              listRef.current?.querySelector<HTMLButtonElement>(".workspace-item[aria-current]")?.focus();
            }}
          >
            {recentOthers.length > 0 && (
              <div className="workspace-recent">
                <span className="workspace-menu-heading">Recent</span>
                {recentOthers.map((id) => {
                  const Icon = WORKSPACE_ICONS[id];
                  return (
                    <button key={id} type="button" className="workspace-recent-chip" aria-label={`Recent: ${label(id)}`} onClick={() => navigate(id)}>
                      <Icon aria-hidden="true" />{label(id)}
                    </button>
                  );
                })}
              </div>
            )}
            <div ref={listRef} className="workspace-groups">
              {LAUNCHER_SECTIONS.map((section) => (
                <div key={section.id} className="workspace-group" role="group" aria-labelledby={`workspace-group-${section.id}`}>
                  <div className="workspace-menu-heading" id={`workspace-group-${section.id}`}>{section.label}</div>
                  {WORKSPACE_DESTINATIONS.filter((entry) => section.groups.includes(entry.group)).map((entry) => {
                    const Icon = WORKSPACE_ICONS[entry.id];
                    const isHere = entry.id === current;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        className={cn("workspace-item", isHere && "is-current")}
                        style={{ "--i": index++ } as CSSProperties}
                        aria-label={entry.label}
                        aria-describedby={`workspace-desc-${entry.id}`}
                        aria-current={isHere ? "page" : undefined}
                        onClick={() => navigate(entry.id)}
                      >
                        <span className="workspace-item-icon" aria-hidden="true"><Icon /></span>
                        <span className="workspace-item-text">
                          <span className="workspace-item-label">{entry.label}</span>
                          <span className="workspace-item-desc" id={`workspace-desc-${entry.id}`} title={entry.description}>{entry.description}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
            <div className="workspace-popover-foot">
              <span id="workspace-density-label">Text</span>
              <div className="workspace-segmented" role="radiogroup" aria-label="Interface density">
                {(["comfortable", "compact"] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={density === value}
                    className={cn(density === value && "is-on")}
                    onClick={() => chooseDensity(value)}
                    title={value === "compact" ? "Smaller text and tighter rows in every Blacksite panel" : "The default text size in every Blacksite panel"}
                  >
                    {value === "compact" ? "Compact" : "Comfortable"}
                  </button>
                ))}
              </div>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      {inSidebar ? (
        <div className="workspace-pages">
          {WORKSPACE_GROUPS.map((group) => {
            const Icon = WORKSPACE_ICONS[GROUP_ICONS[group.id]];
            const status = group.id === "chat" && current !== "chat" && chat !== "idle" ? chat : undefined;
            return (
              <button
                key={group.id}
                type="button"
                className={cn(group.id === here && "is-on")}
                aria-current={group.id === here ? "page" : undefined}
                aria-label={status ? `${group.label}, ${CHAT_STATUS[status]}` : group.label}
                title={status ? `${group.label}: ${CHAT_STATUS[status]}` : group.description}
                onClick={() => openGroup(group.id)}
              >
                <Icon aria-hidden="true" />
                <span>{group.label}</span>
                {status && <i className="workspace-status" data-status={status} aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      ) : (
        <span className="workspace-title"><CurrentIcon aria-hidden="true" /><span>{title ?? label(current)}</span></span>
      )}
      {tabs.length > 0 ? <span className="workspace-gap" /> : slot}
      {inSidebar && current !== "chat" && (
        <Button variant="ghost" size="icon-sm" className="workspace-pop" aria-label="Open in an editor tab" title="Open in an editor tab, to keep it beside the chat" onClick={() => post({ type: "workspace_open_editor", source: current })}><SquareArrowOutUpRight /></Button>
      )}
      {poppedOut && !standalone && (
        <Button variant="ghost" size="icon-sm" className="workspace-pop" aria-label="Show in the sidebar" title="Move this page back to the sidebar" onClick={() => post({ type: "workspace_dock", source: current })}><PanelLeft /></Button>
      )}
      </div>
      {tabs.length > 0 && (
        <div className="workspace-row is-sub">
          <div ref={tabsRef} className="workspace-tabs">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={cn(tab.id === current && "is-on")}
                aria-current={tab.id === current ? "page" : undefined}
                title={tab.description}
                onClick={() => { if (tab.id !== current) navigate(tab.id); }}
              >
                {tab.label}
              </button>
            ))}
          </div>
          {slot}
        </div>
      )}
      {error && <span className="workspace-error" role="alert">{error}</span>}
    </nav>
  );
}

export function RelatedWork({ destination, entityId, children }: { destination: WorkspaceDestination; entityId: string; children: React.ReactNode }) {
  return <Button variant="outline" size="sm" className="min-w-0 max-w-full" title={entityId} onClick={() => post({ type: "workspace_navigate", source: document.documentElement.dataset.workspace, destination, entityId })}><span className="truncate">{children}</span></Button>;
}
