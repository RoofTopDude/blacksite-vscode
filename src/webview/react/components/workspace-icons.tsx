import {
  Blocks, BookOpenText, Cable, Database, GitBranchPlus, Gauge, Library, ListChecks, MessageSquare, Network, PlugZap, Repeat, Shapes, Webhook,
  type LucideIcon,
} from "lucide-react";
import type { WorkspaceDestination } from "../../../shared/workspace-navigation";

/** One icon per workspace surface, shared by the launcher and the chat's empty state so a
 *  surface looks the same wherever it is offered. */
export const WORKSPACE_ICONS: Record<WorkspaceDestination, LucideIcon> = {
  chat: MessageSquare,
  plans: GitBranchPlus,
  tickets: ListChecks,
  loops: Repeat,
  runs: Blocks,
  map: Network,
  data: Database,
  "external-data": Cable,
  context: Library,
  pau: Gauge,
  skills: BookOpenText,
  assets: Shapes,
  mcp: PlugZap,
  hooks: Webhook,
};
