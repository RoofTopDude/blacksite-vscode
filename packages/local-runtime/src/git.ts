import fs from "fs";
import path from "path";
import type { ConfirmationRequired, GitStatusData, GitCommit, GitDiffFile, GitBranch } from "./types.js";
import { resolveShellConfirmation, type CommandPolicy } from "./security.js";
import { assessCommand } from "./command-effects.js";
import { confirmationReply } from "./shell.js";
import { runShellCommand, type OutputListener } from "./run-process.js";

/** Reads answer from the repository alone; anything slower than this is stuck. */
const GIT_READ_TIMEOUT_MS = 30_000;
/** Writes can run the project's own hooks (a commit that lints and tests first) or talk to a remote.
 *  Killing one halfway leaves a stale lock behind, so the limit is only for a hang; the user can
 *  stop the run at any time. */
const GIT_WRITE_TIMEOUT_MS = 10 * 60_000;
/** Enough for a very large diff. The results handed to the model are clipped far below this. */
const GIT_STDOUT_MAX = 8 * 1024 * 1024;
const GIT_WRITES = new Set(["add", "restore", "commit", "checkout", "stash", "push"]);
const LOG_UNIT = "\x1f";
const LOG_RECORD = "\x1e";

/** What one git operation runs with. */
interface GitContext { cwd: string; root: string; env: NodeJS.ProcessEnv; policy: CommandPolicy; signal?: AbortSignal; onOutput?: OutputListener }

function safeStr(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function runGit(ctx: GitContext, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number | null; success: boolean }> {
  const writes = GIT_WRITES.has(args[0] ?? "") && !(args[0] === "stash" && args[1] === "list");
  // A read must not take the index lock to save its refreshed stat cache: another agent lane may be
  // committing at the same moment, and that commit would fail on the lock.
  const argv = writes ? args : ["--no-optional-locks", ...args];
  const result = await runShellCommand(
    { command: "git", args: argv, shell: false }, ctx.cwd, writes ? GIT_WRITE_TIMEOUT_MS : GIT_READ_TIMEOUT_MS,
    // There is no terminal to answer in, so a credential prompt would only hang until the timeout.
    ctx.signal, { ...ctx.env, GIT_TERMINAL_PROMPT: "0" }, writes ? ctx.onOutput : undefined, { stdout: GIT_STDOUT_MAX, stderr: 256 * 1024 },
  );
  if (result.spawnError) {
    if (result.spawnError.code === "ENOENT") throw new Error("git was not found on PATH. Install git to use git tools.");
    throw result.spawnError;
  }
  if (result.cancelled) throw new Error("Cancelled.");
  if (result.timedOut) throw new Error(`git ${args[0]} was stopped after ${Math.round((writes ? GIT_WRITE_TIMEOUT_MS : GIT_READ_TIMEOUT_MS) / 1000)} seconds without finishing.`);
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, success: result.exitCode === 0 };
}

function resolveCwd(rootPath: string, requested: string): string {
  const rel = String(requested || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const resolved = path.resolve(rootPath, rel || ".");
  const relative = path.relative(rootPath, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`cwd escapes the workspace root: ${requested}`);
  }
  return resolved;
}

// --- Parsers ---

function parseGitStatus(stdout: string): GitStatusData {
  const out: GitStatusData = { branch: "", upstream: "", ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], success: true };
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      out.branch = line.slice("# branch.head ".length).trim();
    } else if (line.startsWith("# branch.upstream ")) {
      out.upstream = line.slice("# branch.upstream ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const m = line.match(/\+(\d+)\s+-(\d+)/);
      if (m) { out.ahead = Number(m[1]) || 0; out.behind = Number(m[2]) || 0; }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const fields = line.split(" ");
      const xy = fields[1] ?? "..";
      const pathField = line.startsWith("2 ")
        ? line.split(" ").slice(9).join(" ").split("\t")[0]
        : line.split(" ").slice(8).join(" ");
      const filePath = (pathField ?? "").trim();
      if (!filePath) continue;
      if (xy[0] && xy[0] !== ".") out.staged.push({ path: filePath, status: xy[0] });
      if (xy[1] && xy[1] !== ".") out.unstaged.push({ path: filePath, status: xy[1] });
    } else if (line.startsWith("u ")) {
      const filePath = line.split(" ").slice(10).join(" ").trim();
      if (filePath) out.unstaged.push({ path: filePath, status: "U" });
    } else if (line.startsWith("? ")) {
      out.untracked.push(line.slice(2).trim());
    }
  }
  return out;
}

function parseGitLog(stdout: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of stdout.split(LOG_RECORD)) {
    const trimmed = record.replace(/^\n+/, "");
    if (!trimmed) continue;
    const [hash, shortHash, author, date, refs, message] = trimmed.split(LOG_UNIT);
    if (!hash) continue;
    commits.push({
      hash: (hash ?? "").trim(),
      shortHash: (shortHash ?? "").trim(),
      author: (author ?? "").trim(),
      date: (date ?? "").trim(),
      refs: (refs ?? "").trim(),
      message: (message ?? "").trim(),
    });
  }
  return commits;
}

function parseGitDiff(stdout: string): { files: GitDiffFile[] } {
  const files: GitDiffFile[] = [];
  let current: GitDiffFile | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (current) files.push(current);
      const m = line.match(/ b\/(.+)$/);
      current = { path: m ? m[1]! : "", additions: 0, deletions: 0, hunks: [] };
    } else if (!current) {
      continue;
    } else if (line.startsWith("@@")) {
      current.hunks.push(line.split("@@")[1] ? `@@${line.split("@@")[1]!}@@` : line);
    } else if (line.startsWith("+++") || line.startsWith("---")) {
      continue;
    } else if (line.startsWith("+")) {
      current.additions += 1;
    } else if (line.startsWith("-")) {
      current.deletions += 1;
    }
  }
  if (current) files.push(current);
  return { files };
}

// --- Operations ---

type GitOpResult = { ok: true; data: unknown } | { ok: false; code: string; message: string } | ConfirmationRequired;

/** Ask first when the same command typed in a shell would have to: these lose work or act on the
 *  remote. Null when it may go ahead. */
function gitConfirmation(ctx: GitContext, args: string[], payload: Record<string, unknown>): ConfirmationRequired | null {
  if (payload["confirmed"] === true) return null;
  const outcome = resolveShellConfirmation("git", args, false, undefined, { ...ctx.policy, trustProject: true }, { assessment: assessCommand("git", args, { cwd: ctx.cwd, workspaceRoot: ctx.root }) });
  return outcome.kind === "confirm" ? confirmationReply(outcome) : null;
}

async function gitStatus(ctx: GitContext): Promise<GitOpResult> {
  const res = await runGit(ctx, ["status", "--porcelain=v2", "--branch"]);
  if (!res.success) return { ok: false, code: "git_failed", message: res.stderr || "git status failed." };
  return { ok: true, data: parseGitStatus(res.stdout) };
}

async function gitDiff(ctx: GitContext, payload: Record<string, unknown>): Promise<GitOpResult> {
  const args = ["diff", "--no-color"];
  if (payload["staged"] === true) args.push("--cached");
  const file = safeStr(payload["path"]);
  if (file) args.push("--", file);
  const res = await runGit(ctx, args);
  if (!res.success && res.stderr) return { ok: false, code: "git_failed", message: res.stderr };
  return { ok: true, data: { ...parseGitDiff(res.stdout), raw: res.stdout.slice(0, 50_000) } };
}

async function gitLog(ctx: GitContext, payload: Record<string, unknown>): Promise<GitOpResult> {
  const limit = Math.min(Math.max(Number(payload["limit"]) || 20, 1), 200);
  const format = ["%H", "%h", "%an", "%aI", "%D", "%s"].join(LOG_UNIT) + LOG_RECORD;
  const args = ["log", `-n`, String(limit), `--format=${format}`];
  const file = safeStr(payload["path"]);
  if (file) args.push("--", file);
  const res = await runGit(ctx, args);
  if (!res.success) return { ok: false, code: "git_failed", message: res.stderr || "git log failed." };
  return { ok: true, data: { commits: parseGitLog(res.stdout) } };
}

/** One bounded snapshot for branch/PR work, including the repository's real base branch. */
async function gitContext(ctx: GitContext, payload: Record<string, unknown>): Promise<GitOpResult> {
  const status = await gitStatus(ctx);
  if (!status.ok || !("data" in status)) return status;

  const requestedRemote = safeStr(payload["remote"]) || "origin";
  const remoteResult = await runGit(ctx, ["remote", "get-url", requestedRemote]);
  const remoteUrl = remoteResult.success ? remoteResult.stdout.trim() : "";
  const remote = parseRemoteIdentity(remoteUrl);
  const requestedBase = safeStr(payload["base"]);
  const symbolic = await runGit(ctx, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${requestedRemote}/HEAD`]);
  const advertisedDefault = symbolic.success
    ? symbolic.stdout.trim().replace(new RegExp(`^${escapeRegExp(requestedRemote)}/`), "")
    : "";
  const base = requestedBase || advertisedDefault || await firstExistingRef(ctx, [
    `${requestedRemote}/main`, `${requestedRemote}/master`, "main", "master",
  ]);
  const baseRef = await resolveExistingRef(ctx, base ? [base, `${requestedRemote}/${base}`] : []);
  const mergeBase = baseRef ? await runGit(ctx, ["merge-base", "HEAD", baseRef]) : undefined;
  const committedDiff = baseRef
    ? await runGit(ctx, ["diff", "--no-color", `${baseRef}...HEAD`])
    : { success: true, stdout: "", stderr: "", exitCode: 0 };
  const worktreeDiff = await runGit(ctx, ["diff", "--no-color", "HEAD"]);
  const stagedDiff = await runGit(ctx, ["diff", "--no-color", "--cached"]);
  const commits = baseRef
    ? await gitLogRange(ctx, `${baseRef}..HEAD`, Math.min(Math.max(Number(payload["limit"]) || 50, 1), 200))
    : [];

  return {
    ok: true,
    data: {
      status: status.data,
      remote: { name: requestedRemote, url: remoteUrl, ...remote },
      base: base || undefined,
      baseRef: baseRef || undefined,
      mergeBase: mergeBase?.success ? mergeBase.stdout.trim() : undefined,
      commits,
      committed: boundedDiff(committedDiff.success ? committedDiff.stdout : ""),
      staged: boundedDiff(stagedDiff.success ? stagedDiff.stdout : ""),
      worktree: boundedDiff(worktreeDiff.success ? worktreeDiff.stdout : ""),
      pullRequestTemplate: readPullRequestTemplate(ctx.cwd),
    },
  };
}

function boundedDiff(raw: string): { files: GitDiffFile[]; raw: string; truncated: boolean } {
  const limit = 75_000;
  const clipped = raw.slice(0, limit);
  return { ...parseGitDiff(clipped), raw: clipped, truncated: raw.length > limit };
}

async function gitLogRange(ctx: GitContext, range: string, limit: number): Promise<GitCommit[]> {
  const format = ["%H", "%h", "%an", "%aI", "%D", "%s"].join(LOG_UNIT) + LOG_RECORD;
  const result = await runGit(ctx, ["log", "-n", String(limit), `--format=${format}`, range]);
  return result.success ? parseGitLog(result.stdout) : [];
}

async function resolveExistingRef(ctx: GitContext, candidates: string[]): Promise<string> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const result = await runGit(ctx, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]);
    if (result.success) return candidate;
  }
  return "";
}

async function firstExistingRef(ctx: GitContext, candidates: string[]): Promise<string> {
  const resolved = await resolveExistingRef(ctx, candidates);
  return resolved.replace(/^[^/]+\//, "");
}

function parseRemoteIdentity(remoteUrl: string): { provider?: "github" | "gitlab" | "other"; owner?: string; repo?: string; projectId?: string } {
  const normalized = remoteUrl.trim().replace(/\\/g, "/");
  const match = /(?:https?:\/\/|ssh:\/\/git@|git@)([^/:]+)(?::\d+)?[/:](.+?)(?:\.git)?$/.exec(normalized);
  if (!match) return {};
  const host = match[1]!.toLowerCase();
  const projectPath = match[2]!.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  const parts = projectPath.split("/").filter(Boolean);
  const repo = parts.at(-1);
  const owner = parts.length > 1 ? parts.slice(0, -1).join("/") : undefined;
  const provider = host === "github.com" ? "github" : host.includes("gitlab") ? "gitlab" : "other";
  return { provider, owner, repo, projectId: provider === "gitlab" ? projectPath : undefined };
}

function readPullRequestTemplate(cwd: string): { path: string; body: string } | undefined {
  const candidates = [
    ".github/pull_request_template.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
    "docs/pull_request_template.md",
    "PULL_REQUEST_TEMPLATE.md",
  ];
  const templateDirectory = path.join(cwd, ".github", "PULL_REQUEST_TEMPLATE");
  try {
    const firstTemplate = fs.readdirSync(templateDirectory)
      .filter((entry) => /\.md$/i.test(entry))
      .sort((left, right) => left.localeCompare(right))[0];
    if (firstTemplate) candidates.push(`.github/PULL_REQUEST_TEMPLATE/${firstTemplate}`);
  } catch { /* the optional conventional directory does not exist or is unreadable */ }
  for (const candidate of candidates) {
    const file = path.join(cwd, candidate);
    try {
      if (!fs.statSync(file).isFile()) continue;
      return { path: candidate, body: fs.readFileSync(file, "utf8").slice(0, 20_000) };
    } catch { /* try the next conventional location */ }
  }
  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function gitAdd(ctx: GitContext, payload: Record<string, unknown>): Promise<GitOpResult> {
  const all = payload["all"] === true;
  const file = safeStr(payload["path"]);
  if (!all && !file) return { ok: false, code: "path_missing", message: "A file path or all:true is required to stage." };
  const args = all ? ["add", "-A"] : ["add", "--", file];
  const res = await runGit(ctx, args);
  if (!res.success) return { ok: false, code: "git_failed", message: res.stderr || "git add failed." };
  return { ok: true, data: { success: true, path: file || "*", all } };
}

async function gitRestore(ctx: GitContext, payload: Record<string, unknown>): Promise<GitOpResult> {
  const file = safeStr(payload["path"]);
  if (!file) return { ok: false, code: "path_missing", message: "A file path is required." };
  const staged = payload["staged"] === true;
  const args = staged ? ["restore", "--staged", "--", file] : ["restore", "--", file];
  // Restoring a file nobody has touched since it was staged loses nothing.
  if (!staged && !(await runGit(ctx, ["diff", "--quiet", "--", file])).success) {
    const ask = gitConfirmation(ctx, args, payload);
    if (ask) return ask;
  }
  const res = await runGit(ctx, args);
  if (!res.success) return { ok: false, code: "git_failed", message: res.stderr || "git restore failed." };
  return { ok: true, data: { success: true, path: file, staged } };
}

async function gitCommit(ctx: GitContext, payload: Record<string, unknown>): Promise<GitOpResult> {
  const message = safeStr(payload["message"]);
  if (!message) return { ok: false, code: "message_missing", message: "A commit message is required." };
  const args = ["commit", "-m", message];
  if (payload["all"] === true) args.splice(1, 0, "-a");
  const author = safeStr(payload["author"]);
  if (author) args.push(`--author=${author}`);
  const res = await runGit(ctx, args);
  if (!res.success) return { ok: true, data: { success: false, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr } };
  const head = await runGit(ctx, ["rev-parse", "HEAD"]);
  return { ok: true, data: { success: true, hash: head.success ? head.stdout.trim() : "", summary: res.stdout.trim() } };
}

async function gitCheckout(ctx: GitContext, payload: Record<string, unknown>): Promise<GitOpResult> {
  const branch = safeStr(payload["branch"]);
  if (!branch) return { ok: false, code: "branch_missing", message: "A branch name is required." };
  const create = payload["create"] === true;
  // `--` keeps a file that shares the name from being checked out over, which would discard edits.
  const args = create ? ["checkout", "-b", branch] : ["checkout", branch, "--"];
  const res = await runGit(ctx, args);
  if (!res.success) return { ok: true, data: { success: false, branch, created: false, stderr: res.stderr } };
  return { ok: true, data: { success: true, branch, created: create } };
}

async function gitBranch(ctx: GitContext, payload: Record<string, unknown>): Promise<GitOpResult> {
  // Omitted action defaults to list; a *provided* but wrong one (e.g. the stash-only
  // "pop") must error rather than silently listing — an ok:true with data the caller
  // never asked for reads as success and hides that the requested operation never ran.
  const requested = safeStr(payload["action"]);
  if (requested && !(["list", "create", "delete"] as const).includes(requested as "list" | "create" | "delete")) {
    return { ok: false, code: "action_invalid", message: `Invalid branch action "${requested}" — use list, create, or delete.` };
  }
  const action = (requested || "list") as "list" | "create" | "delete";
  if (action === "create") {
    const name = safeStr(payload["name"]);
    if (!name) return { ok: false, code: "name_missing", message: "A branch name is required to create." };
    const res = await runGit(ctx, ["branch", name]);
    if (!res.success) return { ok: false, code: "git_failed", message: res.stderr || "git branch failed." };
    return { ok: true, data: { action, created: name } };
  }
  if (action === "delete") {
    const name = safeStr(payload["name"]);
    if (!name) return { ok: false, code: "name_missing", message: "A branch name is required to delete." };
    // `-d` deletes only what is merged. When git refuses, forcing it is the user's call.
    let res = await runGit(ctx, ["branch", "-d", "--", name]);
    const current = res.success ? "" : (await runGit(ctx, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    if (!res.success && current !== name && (await runGit(ctx, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`])).success) {
      const ask = gitConfirmation(ctx, ["branch", "-D", name], payload);
      if (ask) return ask;
      res = await runGit(ctx, ["branch", "-D", "--", name]);
    }
    if (!res.success) return { ok: false, code: "git_failed", message: res.stderr || "git branch -d failed." };
    return { ok: true, data: { action, deleted: name } };
  }
  const res = await runGit(ctx, [
    "branch", "--all",
    "--format=%(refname:short)%(if)%(HEAD)%(then)\t*%(end)%(if)%(upstream:short)%(then)\t%(upstream:short)%(end)",
  ]);
  if (!res.success) return { ok: false, code: "git_failed", message: res.stderr || "git branch failed." };
  const branches: GitBranch[] = [];
  for (const line of res.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [name, ...rest] = line.split("\t");
    const current = rest.includes("*");
    const upstream = rest.find((r) => r && r !== "*") ?? "";
    branches.push({ name: (name ?? "").trim(), current, upstream: upstream.trim(), remote: (name ?? "").startsWith("remotes/") });
  }
  return { ok: true, data: { action, branches } };
}

async function gitStash(ctx: GitContext, payload: Record<string, unknown>): Promise<GitOpResult> {
  // Same contract as gitBranch: default only when omitted, error on a wrong action.
  const requested = safeStr(payload["action"]);
  if (requested && !(["push", "pop", "list"] as const).includes(requested as "push" | "pop" | "list")) {
    return { ok: false, code: "action_invalid", message: `Invalid stash action "${requested}" — use push, pop, or list.` };
  }
  const action = (requested || "list") as "push" | "pop" | "list";
  if (action === "list") {
    const res = await runGit(ctx, ["stash", "list"]);
    if (!res.success) return { ok: false, code: "git_failed", message: res.stderr || "git stash list failed." };
    const stashes = res.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    return { ok: true, data: { action, stashes } };
  }
  const args = ["stash", action];
  if (action === "push") {
    const message = safeStr(payload["message"]);
    if (message) args.push("-m", message);
  }
  const res = await runGit(ctx, args);
  if (!res.success) return { ok: false, code: "git_failed", message: res.stderr || `git stash ${action} failed.` };
  return { ok: true, data: { action, success: true, summary: res.stdout.trim() } };
}

async function gitPush(ctx: GitContext, payload: Record<string, unknown>): Promise<GitOpResult> {
  const args = ["push"];
  const remote = safeStr(payload["remote"]);
  const branch = safeStr(payload["branch"]);
  if (payload["force"] === true) args.push("--force");
  if (payload["setUpstream"] === true) args.push("--set-upstream");
  if (remote) args.push(remote);
  if (branch) args.push(branch);
  const ask = gitConfirmation(ctx, args, payload);
  if (ask) return ask;
  const res = await runGit(ctx, args);
  return {
    ok: true,
    data: { success: res.success, exitCode: res.exitCode, remote: remote || "origin", branch, stdout: res.stdout.trim(), stderr: res.stderr.trim() },
  };
}

export async function handleGitOp(
  rootPath: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  onOutput?: OutputListener,
  policy: CommandPolicy = {},
): Promise<GitOpResult> {
  let cwd: string;
  try {
    cwd = resolveCwd(rootPath, safeStr(payload["cwd"]));
  } catch (error) {
    return { ok: false, code: "cwd_invalid", message: error instanceof Error ? error.message : String(error) };
  }

  const ctx: GitContext = { cwd, root: rootPath, env, policy, signal, onOutput };
  try {
    switch (payload["op"]) {
      case "status": return await gitStatus(ctx);
      case "diff": return await gitDiff(ctx, payload);
      case "log": return await gitLog(ctx, payload);
      case "context": return await gitContext(ctx, payload);
      case "add": return await gitAdd(ctx, payload);
      case "restore": return await gitRestore(ctx, payload);
      case "commit": return await gitCommit(ctx, payload);
      case "checkout": return await gitCheckout(ctx, payload);
      case "branch": return await gitBranch(ctx, payload);
      case "stash": return await gitStash(ctx, payload);
      case "push": return await gitPush(ctx, payload);
      default:
        return { ok: false, code: "git_op_unsupported", message: `Unsupported git op: ${String(payload["op"] ?? "")}` };
    }
  } catch (error) {
    return { ok: false, code: "git_error", message: error instanceof Error ? error.message : String(error) };
  }
}

export { parseGitStatus, parseGitLog, parseGitDiff };
