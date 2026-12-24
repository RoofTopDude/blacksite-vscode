import fs from "fs";
import path from "path";
import { buildSanitizedProcessEnv } from "./process-env.js";
import { runShellCommand } from "./run-process.js";

export interface WorktreeInfo {
  id: string;
  worktreePath: string;
  branch: string;
  createdAt: string;
}

const WORKTREE_DIR = ".blacksite/worktrees";
/** Creating a worktree checks the whole repository out, which takes a while on a large one. */
const CHECKOUT_TIMEOUT_MS = 5 * 60_000;

async function git(cwd: string, args: string[], timeoutMs = 30_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const result = await runShellCommand({ command: "git", args, shell: false }, cwd, timeoutMs, undefined, buildSanitizedProcessEnv(), undefined, { stdout: 1024 * 1024 });
  return { ok: result.exitCode === 0 && !result.timedOut, stdout: result.stdout, stderr: result.timedOut ? `git ${args.slice(0, 2).join(" ")} timed out` : result.stderr.trim() };
}

// ── Create ─────────────────────────────────────────────────────────────────────

export async function createWorktree(repoRoot: string, taskId: string): Promise<WorktreeInfo | { ok: false; error: string }> {
  const safe = taskId.replace(/[^a-z0-9_-]/gi, "_").slice(0, 40) || "task";
  const branch = `blacksite/subagent-${safe}-${Date.now().toString(36)}`;
  const worktreePath = path.join(repoRoot, WORKTREE_DIR, safe);

  // Ensure parent dir
  fs.mkdirSync(path.join(repoRoot, WORKTREE_DIR), { recursive: true });

  // Create the worktree on a new branch based on HEAD
  const res = await git(repoRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"], CHECKOUT_TIMEOUT_MS);

  if (!res.ok) {
    return { ok: false, error: res.stderr || "git worktree add failed" };
  }

  return { id: safe, worktreePath, branch, createdAt: new Date().toISOString() };
}

// ── Remove ─────────────────────────────────────────────────────────────────────

export function resolveManagedWorktreePath(repoRoot: string, worktreePath: string): string {
  const managedRoot = path.resolve(repoRoot, WORKTREE_DIR);
  const candidate = path.resolve(repoRoot, worktreePath);
  const relative = path.relative(managedRoot, candidate);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Refusing to remove a worktree outside ${managedRoot}.`);
  }
  return candidate;
}

export async function removeWorktree(repoRoot: string, worktreePath: string): Promise<{ ok: boolean; error?: string }> {
  let managedPath: string;
  try { managedPath = resolveManagedWorktreePath(repoRoot, worktreePath); }
  catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }

  const listed = await listWorktrees(repoRoot);
  const registered = Array.isArray(listed)
    ? listed.find((entry) => path.resolve(entry.worktreePath) === managedPath)
    : undefined;
  if (!registered) return { ok: false, error: "The requested path is not a registered Blacksite worktree." };

  const res = await git(repoRoot, ["worktree", "remove", "--force", managedPath], CHECKOUT_TIMEOUT_MS);
  if (!res.ok) {
    return { ok: false, error: res.stderr || "git worktree remove failed" };
  }
  // Also try to clean up the branch that was created for this worktree
  if (registered.branch.startsWith("blacksite/subagent-")) {
    await git(repoRoot, ["branch", "-D", registered.branch]);
  }
  return { ok: true };
}

// ── List ───────────────────────────────────────────────────────────────────────

export interface WorktreeListEntry {
  worktreePath: string;
  branch: string;
  head: string;
  isMain: boolean;
}

export async function listWorktrees(repoRoot: string): Promise<WorktreeListEntry[] | { ok: false; error: string }> {
  const res = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  if (!res.ok) {
    return { ok: false, error: res.stderr || "git worktree list failed" };
  }

  const entries: WorktreeListEntry[] = [];
  let current: Partial<WorktreeListEntry> = {};
  let isFirst = true;

  for (const line of res.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current.worktreePath) entries.push(current as WorktreeListEntry);
      current = { worktreePath: line.slice(9).trim(), branch: "", head: "", isMain: isFirst };
      isFirst = false;
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice(5).trim();
    } else if (line.startsWith("branch refs/heads/")) {
      current.branch = line.slice(18).trim();
    } else if (line.trim() === "detached") {
      current.branch = "(detached)";
    }
  }
  if (current.worktreePath) entries.push(current as WorktreeListEntry);

  return entries;
}

// ── Runtime handler ────────────────────────────────────────────────────────────

export async function handleWorktreeOp(
  repoRoot: string,
  payload: Record<string, unknown>,
): Promise<WorktreeInfo | WorktreeListEntry[] | { ok: boolean; error?: string; requiresConfirmation?: true; tier?: "destructive"; description?: string }> {
  const op = String(payload["op"] ?? "");
  switch (op) {
    case "create": {
      const taskId = String(payload["taskId"] ?? `task_${Date.now()}`);
      return createWorktree(repoRoot, taskId);
    }
    case "remove": {
      const worktreePath = String(payload["path"] ?? "");
      if (!worktreePath) return { ok: false, error: "Missing path." };
      let managedPath: string;
      try { managedPath = resolveManagedWorktreePath(repoRoot, worktreePath); }
      catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
      if (payload["confirmed"] !== true) {
        return {
          ok: true,
          requiresConfirmation: true,
          tier: "destructive",
          description: `Force-remove Blacksite worktree: ${managedPath}`,
        };
      }
      return removeWorktree(repoRoot, managedPath);
    }
    case "list":
      return listWorktrees(repoRoot);
    default:
      return { ok: false, error: `Unknown worktree op: ${op}` };
  }
}
