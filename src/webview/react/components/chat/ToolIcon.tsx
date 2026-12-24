import {
  Bot, BookOpen, Brain, ChevronsDown, Cloud, Code2, Database, FileEdit, FilePlus2, FileSearch2, FileText, FileX2,
  FlaskConical, FolderGit2, FolderOpen, GitBranch, GitPullRequest, Globe, GraduationCap, ListTodo, MessageCircleQuestion,
  Puzzle, Search, Server, ShieldAlert, ShieldCheck, Terminal, Workflow, Wrench, type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { toolIconCategory, type ToolIconCategory } from "@/lib/tool-icons";

const CATEGORY_ICON: Record<ToolIconCategory, LucideIcon> = {
  "file-read": FileText,
  "file-write": FilePlus2,
  "file-edit": FileEdit,
  "file-delete": FileX2,
  "file-browse": FolderOpen,
  "file-search": FileSearch2,
  shell: Terminal,
  process: Server,
  git: GitBranch,
  worktree: FolderGit2,
  code: Code2,
  diagnostics: ShieldAlert,
  test: FlaskConical,
  browser: Globe,
  memory: Brain,
  skill: GraduationCap,
  plan: Workflow,
  todo: ListTodo,
  delegate: Bot,
  page: ChevronsDown,
  search: Search,
  mcp: Puzzle,
  data: Database,
  "integration-issue": GitPullRequest,
  "integration-docs": BookOpen,
  "integration-cloud": Cloud,
  question: MessageCircleQuestion,
  approval: ShieldCheck,
  default: Wrench,
};

/** What kind of thing a call is. Never its status, which is said in words beside it. */
export function ToolIcon({ toolName, className }: { toolName: string; className?: string }) {
  const Icon = CATEGORY_ICON[toolIconCategory(toolName)];
  return <Icon aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground", className)} />;
}
