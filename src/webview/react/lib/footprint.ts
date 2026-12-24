/* Where in the codebase the agent has been: the files it changed, the files it read, and the one
   it is in right now. Pure: no DOM, no React. */

import { conversationChangeLedger, currentActionOf, toolStateClass, type ChatState, type LedgerFile, type ToolCall, type Turn } from "./chat-model";

export interface FootprintFile extends LedgerFile {
  name: string;
  dir: string;
  /** The agent is in this file at this moment. */
  live: boolean;
}

export interface FootprintFolder {
  dir: string;
  files: FootprintFile[];
}

export interface Footprint {
  changed: FootprintFolder[];
  /** Read and not changed. */
  read: FootprintFolder[];
  changedCount: number;
  readCount: number;
  additions: number;
  deletions: number;
}

const READ_TOOLS = new Set(["file_read", "code_symbols", "code_hover", "code_navigate", "code_hierarchy"]);

export function normalizePath(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/{2,}/g, "/") : "";
}

export function splitPath(path: string): { name: string; dir: string } {
  const at = path.lastIndexOf("/");
  return at < 0 ? { name: path, dir: "" } : { name: path.slice(at + 1), dir: path.slice(0, at) };
}

/** The files a call is about, from what it was asked to do. Folders and patterns are not files. */
export function pathsOf(call: ToolCall): string[] {
  const input = call.input && typeof call.input === "object" ? call.input as Record<string, unknown> : {};
  const target = input.target && typeof input.target === "object" ? (input.target as Record<string, unknown>).path : undefined;
  const edits = Array.isArray(input.edits) ? input.edits.map((edit) => (edit as Record<string, unknown> | null)?.path) : [];
  const paths = [input.path, target, ...edits].map(normalizePath).filter(Boolean);
  return [...new Set(paths)];
}

const isAbsolute = (path: string): boolean => path.startsWith("/") || /^[a-z]:\//i.test(path);

/** Looks a file up whichever way it was written: a full path, or one relative to the workspace. */
function fileSet(paths: Iterable<string>): (path: string) => boolean {
  const known = new Set(paths);
  const absolute = [...known].filter(isAbsolute);
  const relative = [...known].filter((path) => !isAbsolute(path));
  return (path) => known.has(path)
    || (isAbsolute(path) ? relative.some((other) => path.endsWith(`/${other}`)) : absolute.some((other) => other.endsWith(`/${path}`)));
}

function byFolder(files: FootprintFile[]): FootprintFolder[] {
  const folders = new Map<string, FootprintFile[]>();
  for (const file of files) folders.set(file.dir, [...(folders.get(file.dir) ?? []), file]);
  return [...folders]
    .map(([dir, inside]) => ({ dir, files: inside.sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort((a, b) => a.dir.localeCompare(b.dir));
}

export function footprintOf(state: ChatState): Footprint {
  const ledger = conversationChangeLedger(state);
  const live = new Set<string>();
  const turn = state.currentLiveTurnId ? state.byId.get(state.currentLiveTurnId) : undefined;
  const mark = (owner: Turn): void => {
    for (const call of owner.toolCallList) if (toolStateClass(call) === "running") pathsOf(call).forEach((path) => live.add(path));
    owner.lanes.forEach(mark);
  };
  if (turn && turn.status === "streaming") mark(turn);
  const isLive = fileSet(live);

  const changed = ledger.files.map((file) => {
    const path = normalizePath(file.path);
    return { ...file, ...splitPath(path), live: isLive(path) };
  });

  const isChanged = fileSet(ledger.files.map((file) => normalizePath(file.path)));
  const read = new Map<string, FootprintFile>();
  const collect = (owner: Turn): void => {
    for (const call of owner.toolCallList) {
      if (!READ_TOOLS.has(call.toolName) || toolStateClass(call) === "fail") continue;
      for (const path of pathsOf(call)) {
        if (read.has(path) || isChanged(path)) continue;
        read.set(path, { path, additions: 0, deletions: 0, ...splitPath(path), live: isLive(path) });
      }
    }
    owner.lanes.forEach(collect);
  };
  state.turns.forEach(collect);

  return {
    changed: byFolder(changed),
    read: byFolder([...read.values()]),
    changedCount: changed.length,
    readCount: read.size,
    additions: ledger.additions,
    deletions: ledger.deletions,
  };
}

/** The folder of the file the running step is in, or "" when it is not about one file. */
export function whereNow(turn: Turn): string {
  const action = currentActionOf(turn);
  const paths = action ? pathsOf(action.call) : [];
  return paths.length === 1 ? splitPath(paths[0]!).dir : "";
}

/** The files one turn changed, its subagents' included, in the order they were first touched. */
export function turnChanges(turn: Turn): FootprintFile[] {
  return conversationChangeLedger({ turns: [turn] }).files.map((file) => ({ ...file, ...splitPath(normalizePath(file.path)), live: false }));
}
