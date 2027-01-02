/** Shared identifiers keep webviews from sending arbitrary VS Code commands.
 *
 * Every page shares one sidebar view (surface-host.ts) and is reached by the tabs at its top.
 * `group` is the tab a page belongs to. Work and Library hold several pages, and `short` is the
 * label on the second row that switches between them; a page without one opens in the editor.
 * `description` is presentation: the launcher shows it under the label and the tabs show it as a
 * tooltip. All of them list the pages from this one table. */
export type WorkspaceGroup = "chat" | "map" | "work" | "library";
interface WorkspaceEntry { id: string; label: string; short?: string; command: string; group: WorkspaceGroup; description: string }
/** What the chat is doing, for the dot on its tab while another page is on screen. "done" is a reply
 *  that finished out of sight. */
export type ChatStatus = "idle" | "working" | "needs_you" | "error" | "done";

export const WORKSPACE_DESTINATIONS = [
  { id: "chat", label: "Chat", command: "blacksite.chat.focus", group: "chat", description: "Ask, plan, edit, and run tasks" },
  { id: "map", label: "Codebase map", command: "blacksite.map.focus", group: "map", description: "Folders, imports, and change impact" },
  { id: "plans", label: "Plans", short: "Plans", command: "blacksite.plans.focus", group: "work", description: "Phased plans and the work in progress" },
  { id: "tickets", label: "Tickets", short: "Tickets", command: "blacksite.tickets.focus", group: "work", description: "A work queue you share with the agent" },
  { id: "loops", label: "Ticket loops", short: "Loops", command: "blacksite.loops.focus", group: "work", description: "Tickets worked by supervised subagents" },
  { id: "runs", label: "Execution runs", short: "Runs", command: "blacksite.runs.focus", group: "work", description: "Replay every run, step by step" },
  { id: "skills", label: "Skills", short: "Skills", command: "blacksite.skills.focus", group: "library", description: "Procedures the agent loads on demand" },
  { id: "assets", label: "Assets", short: "Assets", command: "blacksite.assets.focus", group: "library", description: "Interfaces, scenes, models, and sounds kept to use again" },
  { id: "context", label: "Base context", short: "Context", command: "blacksite.baseContext.focus", group: "library", description: "Knowledge loaded into every run" },
  { id: "data", label: "Data", short: "Data", command: "blacksite.data.focus", group: "library", description: "What Blacksite keeps for this project" },
  { id: "external-data", label: "External Data", short: "External Data", command: "blacksite.externalData.focus", group: "library", description: "Browse your own Postgres databases" },
  { id: "pau", label: "PAU (Beta)", short: "PAU", command: "blacksite.pau.focus", group: "library", description: "What fills the agent's context window" },
  { id: "mcp", label: "MCP servers", command: "blacksite.manageMcp", group: "library", description: "Connect external tools and data" },
  { id: "hooks", label: "Hooks", command: "blacksite.manageHooks", group: "library", description: "Scripts run at agent lifecycle events" },
] as const satisfies readonly WorkspaceEntry[];
export type WorkspaceDestination = typeof WORKSPACE_DESTINATIONS[number]["id"];
export type InterfaceDensity = "comfortable" | "compact";

/** The tabs along the top of the sidebar, in order. */
export const WORKSPACE_GROUPS: readonly { id: WorkspaceGroup; label: string; description: string }[] = [
  { id: "chat", label: "Chat", description: "Ask, plan, edit, and run tasks" },
  { id: "map", label: "Map", description: "Folders, imports, and change impact" },
  { id: "work", label: "Work", description: "Plans, tickets, loops, and runs" },
  { id: "library", label: "Library", description: "Skills, assets, context, and data" },
];

const ENTRIES: readonly WorkspaceEntry[] = WORKSPACE_DESTINATIONS;

export function workspaceGroupOf(id: WorkspaceDestination): WorkspaceGroup {
  return ENTRIES.find((entry) => entry.id === id)!.group;
}

/** The second row of tabs: the pages that share a tab with `current`, or none when it has its own. */
export function workspaceTabs(current: WorkspaceDestination): { id: WorkspaceDestination; label: string; description: string }[] {
  const here = ENTRIES.find((entry) => entry.id === current);
  if (!here?.short) return [];
  return ENTRIES.filter((entry) => entry.group === here.group && entry.short)
    .map((entry) => ({ id: entry.id as WorkspaceDestination, label: entry.short!, description: entry.description }));
}

/** Where a tab leads: the page of that group the user was last on, or its first. */
export function workspacePageFor(group: WorkspaceGroup, recent: readonly WorkspaceDestination[]): WorkspaceDestination {
  const inside = (id: WorkspaceDestination): boolean => ENTRIES.some((entry) => entry.id === id && entry.group === group && (entry.short || group === "chat" || group === "map"));
  return recent.find(inside) ?? (ENTRIES.find((entry) => entry.group === group)!.id as WorkspaceDestination);
}

/** The name the host knows a page by (surface-host.ts): the middle of its focus command. */
export function workspaceSurfaceId(id: WorkspaceDestination): string {
  return ENTRIES.find((entry) => entry.id === id)!.command.split(".")[1]!;
}

export function isWorkspaceDestination(value: unknown): value is WorkspaceDestination {
  return WORKSPACE_DESTINATIONS.some((entry) => entry.id === value);
}
