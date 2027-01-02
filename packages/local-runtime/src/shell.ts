import fs from "fs";
import path from "path";
import type { ConfirmationRequired, ShellPayload, ShellResult } from "./types.js";
import {
  inspectCommand, validateArgs, planSpawn, resolveCommandForSpawn, resolveShellConfirmation,
  type CommandConfirmation, type CommandPolicy,
} from "./security.js";
import { describeMissingCommand, detectMissingCommand, missingCommandAsTyped, findInstalledAlternative, installHintFor, type InstallHint } from "./missing-command.js";
import { ProcessManager } from "./process-manager.js";
import { printedProblems } from "./project-kinds/index.js";
import { resolveWorkspaceCwd } from "./path-policy.js";
import { buildCommandEnv, buildSanitizedProcessEnv } from "./process-env.js";
import { resolveProjectPythonTool } from "./project-interpreter.js";
import { runShellCommand, STDERR_MAX, STDOUT_MAX, type OutputListener } from "./run-process.js";

const SHELL_TIMEOUT_MS = 60_000;
const SHELL_TIMEOUT_MAX_MS = 10 * 60_000;
const LONG_TIMEOUT_MS = 60 * 60_000;
const LONG_TIMEOUT_MAX_MS = 6 * 60 * 60_000;

const buildEnv = buildSanitizedProcessEnv;

/** Where an installed program is, by the same PATH lookup a spawn uses, or undefined. Windows'
 *  Store aliases for Python are not an installation: they only offer to install one. */
function locateInstalled(name: string, cwd: string, workspaceRoot: string, env: NodeJS.ProcessEnv): string | undefined {
  const found = resolveCommandForSpawn(name, cwd, workspaceRoot, env);
  if (!path.isAbsolute(found) || found === name) return undefined;
  if (process.platform === "win32" && /[\\/]WindowsApps[\\/]/i.test(found) && /^python/i.test(name)) return undefined;
  return found;
}

/** Workspace-relative with forward slashes, for a path inside the workspace. */
function toDisplayPath(workspaceRoot: string, absolute: string): string {
  const relative = path.relative(workspaceRoot, absolute);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : absolute;
}

/**
 * True for the exit codes that specifically mean "there was no such command".
 *
 * Deliberately narrow. Matching *any* failure whose output mentions "command not found"
 * would hijack a genuine build failure that happens to echo that phrase from an optional
 * probe (`command -v foo || echo "foo: command not found"`), replacing the real error the
 * agent needs with an install hint for a tool it never required. A false negative here just
 * means the status quo — the failure is reported normally, with its output intact.
 *
 *   null — the spawn itself failed (POSIX ENOENT); nothing ever started.
 *   127  — the POSIX shell convention for "command not found".
 *   9009 — cmd.exe's equivalent, which is what every Windows command routes through
 *          (see planSpawn).
 */
function isCommandNotFoundExit(exitCode: number | null): boolean {
  return exitCode === null || exitCode === 127 || exitCode === 9009;
}

/** What is at a path that could not be started. */
function whyNotStarted(typed: string, cwd: string): string {
  const stat = fs.statSync(path.resolve(cwd, typed), { throwIfNoEntry: false });
  if (!stat) return `There is no file at ${typed}, so nothing ran. The program may be installed somewhere else.`;
  if (stat.isDirectory()) return `${typed} is a folder, not a program, so nothing ran. List it to find the executable inside.`;
  const permission = process.platform !== "win32" && (stat.mode & 0o111) === 0 ? " It is not marked as executable: run it with its interpreter, or use chmod +x." : "";
  return `${typed} exists but could not be started as a program, so nothing ran.${permission}`;
}

/** The runtime's "ask first" reply for a command that needs an answer. */
export function confirmationReply(outcome: CommandConfirmation, description = outcome.description): ConfirmationRequired {
  const { tier, unrecognizedCommand, level, family, rule } = outcome;
  return { ok: true, requiresConfirmation: true, tier, description, unrecognizedCommand, level, ...(family ? { family } : {}), ...(rule ? { rule } : {}) };
}

type ShellFailure = { ok: false; error: string; missingCommand?: InstallHint; cancelled?: boolean; stdout?: string; stderr?: string };

export interface ShellToolchains { readableRoots?: readonly string[]; executableDirs?: readonly string[] }

/** Everything decided about a command before it runs: refused, needing an answer, or ready. */
export function prepareShell(
  payload: ShellPayload,
  workspaceRoot: string,
  policy: CommandPolicy = {},
  toolchains: ShellToolchains = {},
): { reply: ShellFailure | ConfirmationRequired } | {
  command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; resolvedCommand: string; tier: ShellResult["tier"]; projectEnvironment?: string;
} {
  const command = String(payload.command || "").trim();
  const args = Array.isArray(payload.args) ? payload.args.map((a) => String(a)).filter(Boolean) : [];
  const confirmed = payload.confirmed === true;
  const refuse = (error: string): { reply: ShellFailure } => ({ reply: { ok: false, error } });

  if (!command) return refuse("Missing command.");

  // `command` is the executable, not a shell line: it's spawned directly, so shell operators
  // (&&, ||, |, ;, >, <, $(…), backticks) in it are never interpreted. Models frequently
  // cram a whole command line into `command` and get a confusing ENOENT. Detect that and
  // return actionable guidance instead — but only when the operators are in `command`
  // itself, so an explicit `bash -lc "a && b"` (operators live in args) still runs.
  if (/(&&|\|\||[|;<>`]|\$\()/.test(command)) {
    return refuse(
        "`command` is the executable name only — shell operators (&&, ||, |, ;, >, <, $(…)) in it are not interpreted. " +
        "Either issue separate shell_run calls, or invoke a shell explicitly: command \"bash\" with args [\"-lc\", \"<full command line>\"] " +
        "(or command \"cmd\" with args [\"/c\", \"<line>\"] on Windows).",
    );
  }

  let cwd: string;
  try {
    cwd = resolveWorkspaceCwd(workspaceRoot, payload.cwd);
    validateArgs(command, args, { policy });
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }

  // A path argument outside the workspace no longer fails the command: it is named in the
  // approval prompt, and a read-only look into an installed toolchain needs none.
  const env = buildCommandEnv(command, args);
  // A Python tool runs from the project's own environment when it has one (see project-interpreter.ts).
  const projectTool = resolveProjectPythonTool(command, args, cwd, workspaceRoot);
  const resolvedCommand = projectTool?.executable ?? resolveCommandForSpawn(command, cwd, workspaceRoot, env);
  const projectEnvironment = projectTool ? toDisplayPath(workspaceRoot, projectTool.venv) : undefined;
  const outcome = resolveShellConfirmation(command, args, confirmed, payload.allowedBinaries, policy, inspectCommand(command, args, {
    workspaceRoot, cwd, readableRoots: toolchains.readableRoots, executableDirs: toolchains.executableDirs, resolvedCommand, env,
  }));
  if (outcome.kind === "denied") return refuse(outcome.error);
  if (outcome.kind === "confirm") {
    return { reply: confirmationReply(outcome, projectEnvironment ? `${outcome.description} (runs ${command} from the project environment ${projectEnvironment})` : outcome.description) };
  }
  return { command, args, cwd, env, resolvedCommand, tier: outcome.tier, ...(projectEnvironment ? { projectEnvironment } : {}) };
}

export async function handleShell(
  payload: ShellPayload,
  workspaceRoot: string,
  policy: CommandPolicy = {},
  signal?: AbortSignal,
  /** Installed toolchains (see toolchain-roots.ts): readable outside the workspace, and the
   *  PATH directories whose executables are identified by name. */
  toolchains: ShellToolchains = {},
  /** Live output while the command runs, for a caller showing it as it happens. */
  onOutput?: OutputListener,
): Promise<ShellResult | ShellFailure | ConfirmationRequired> {
  const prepared = prepareShell(payload, workspaceRoot, policy, toolchains);
  if ("reply" in prepared) return prepared.reply;
  const { command, args, cwd, env, resolvedCommand, projectEnvironment } = prepared;
  const [usual, most] = payload.longRunning === true ? [LONG_TIMEOUT_MS, LONG_TIMEOUT_MAX_MS] : [SHELL_TIMEOUT_MS, SHELL_TIMEOUT_MAX_MS];
  const timeoutMs = Math.min(Math.max(Number(payload.timeout) || usual, 1000), most);

  const plan = planSpawn(resolvedCommand, args);
  const result = await runShellCommand(plan, cwd, timeoutMs, signal, env, onOutput);

  if (result.cancelled) {
    return {
      ok: false,
      error: "Command cancelled.",
      cancelled: true,
      stdout: result.stdout.slice(0, STDOUT_MAX),
      stderr: result.stderr.slice(0, STDERR_MAX),
    };
  }

  /* The executable does not exist, so nothing ran. Reported as an ordinary result that is
     near-indistinguishable from a command that ran and printed nothing, and the agent
     re-issues it — and whatever it was a prerequisite for — until the iteration cap ends
     the turn. Fail it explicitly instead, and carry the install hint so the editor can
     offer the user a one-click fix.

     The reported name is preferred over the spawned one because the miss is usually nested
     (cmd.exe on Windows, or an explicit `bash -lc`), where the spawned binary is the shell,
     rather than the tool that is actually absent. */
  const named = missingCommandAsTyped(result.stderr);
  // cmd.exe exits 1, not 9009, when it is the quoted program itself that could not be started.
  const itself = named !== null && result.exitCode !== 0 && path.resolve(cwd, named) === path.resolve(cwd, resolvedCommand);
  const missing = !result.timedOut && (itself || isCommandNotFoundExit(result.exitCode))
    ? detectMissingCommand(result.stderr)
    : null;
  if (missing) {
    // A path that is wrong says nothing about whether the program is installed.
    const typed = named!;
    if (/[\\/]/.test(typed)) return { ok: false, error: whyNotStarted(typed, cwd) };
    const base = installHintFor(missing);
    // Often nothing is missing at all, just named differently here: `python` on a Mac that only
    // has `python3`, or on Windows where `py` is the launcher.
    const alternative = findInstalledAlternative(base, (name) => locateInstalled(name, cwd, workspaceRoot, env));
    const hint = alternative ? { ...base, alternative } : base;
    return { ok: false, error: describeMissingCommand(hint), missingCommand: hint };
  }
  // macOS and Linux refuse a folder, or a file that is not marked as a program, without running anything.
  if (result.spawnError) {
    return { ok: false, error: /[\\/]/.test(command) ? whyNotStarted(command, cwd) : `${command} could not be started, so nothing ran: ${result.spawnError.message}` };
  }

  return {
    ok: true,
    exitCode: result.exitCode,
    stdout: result.stdout.slice(0, STDOUT_MAX),
    stderr: result.stderr.slice(0, STDERR_MAX),
    timedOut: result.timedOut,
    tier: prepared.tier,
    cwd,
    ...printedProblems(command, args, cwd, `${result.stdout}\n${result.stderr}`),
    ...(projectEnvironment ? { projectEnvironment } : {}),
  };
}

export { ProcessManager, buildEnv, runShellCommand, type OutputListener };
