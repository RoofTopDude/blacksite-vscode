import fs from "fs";
import path from "path";
import type { OperationClassification, OperationTier } from "./types.js";
import { isWithinWorkspace, normalizeWorkspaceRoot, resolveReadPath } from "./path-policy.js";
import { isInsideDirectory } from "./toolchain-roots.js";
import {
  assessCommand, ruleCovers, suggestRule,
  type CommandAssessment, type CommandFamily, type CommandLevel, type CommandPart,
} from "./command-effects.js";
import { hasExecutablePath, normalizeCommandName } from "./command-name.js";

export { normalizeCommandName };

/**
 * Flags that run a code snippet given on the command line. These are allowed, but always shown
 * to the user in an approval prompt with the snippet, even for a binary they always allow — the
 * snippet is the code being run, and nothing else in the prompt would show it.
 *
 * They used to be refused outright. That did not stop arbitrary code (`python script.py` runs
 * without a prompt once `python` is always allowed); it only sent the agent to write a scratch
 * file and run that instead, which hid the code from the prompt and left a file behind.
 */
const EVAL_FLAGS: Record<string, string[]> = {
  // `-p`/`--print` evaluates exactly like `-e`.
  node: ["-e", "--eval", "-p", "--print"],
  deno: ["eval"],
  bun: ["-e", "--eval", "-p", "--print"],
  python: ["-c"], py: ["-c"], python3: ["-c"],
  ruby: ["-e"], perl: ["-e", "-E"], php: ["-r"],
  lua: ["-e"], rscript: ["-e"], r: ["-e"],
};

/** Arguments that make a trusted binary launch some other program, or load code from somewhere a
 *  prompt cannot show. Refused outright. */
const ARG_BLOCKLIST: Record<string, string[]> = {
  git: ["--upload-pack", "--receive-pack", "--exec-path", "--ext-diff", "--ssh-command"],
  // `--import`/`--loader` accept a `data:` URL.
  node: ["-r", "--require", "--import", "--loader", "--experimental-loader"],
  npm: ["--script-shell", "--userconfig", "--call"],
  pnpm: ["--script-shell", "--userconfig"],
  npx: ["--userconfig", "-c", "--call"],
  yarn: ["--script-shell"],
  // Both launch an arbitrary program, and both binaries skip the code-execution prompt.
  rg: ["--pre", "--hostname-bin"],
  sort: ["--compress-program"],
  find: ["-exec", "-execdir"],
};

/** Binaries whose long options go through GNU getopt_long / git parse-options, both of which
 *  accept any unambiguous prefix: `sort --compress=prog` IS `--compress-program=prog`. */
const ABBREVIATING_LONG_OPTIONS = new Set(["sort", "git"]);

/**
 * True when `arg` invokes the blocked `flag`. Beyond the exact spelling this covers the other
 * ways a command line carries the same flag: an inline `--flag=value`, a single-letter flag
 * with its value attached (`python -cprint(1)`, `perl -e'…'`), a single-letter flag ending a
 * bundled cluster (`python -Ic "…"` is `-I -c "…"`, `node -pe` is `-p -e`; a value-taking flag
 * must end its cluster), and — for getopt-style binaries — an abbreviated long option
 * (`--compress-prog=…`).
 */
function argInvokesFlag(arg: string, flag: string, abbreviates: boolean): boolean {
  if (arg === flag) return true;
  if (flag.startsWith("--")) {
    const name = arg.split("=", 1)[0]!;
    if (name === flag) return true;
    return abbreviates && name.length > 3 && name.startsWith("--") && flag.startsWith(name);
  }
  if (/^-[A-Za-z]$/.test(flag) && !arg.startsWith("--")) {
    return arg.startsWith(flag) || (/^-[A-Za-z]+$/.test(arg) && arg.endsWith(flag[1]!));
  }
  return false;
}

function looksLikeUrlOrRemote(arg: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(arg) || /^[\w.-]+@[\w.-]+:/.test(arg);
}

/**
 * An explicit executable path is normally treated as unrecognized code (a repository can ship
 * its own `git.exe`). One that sits directly in a PATH directory outside the workspace
 * (`executableDirs`, see toolchain-roots.ts) is the same installed tool its bare name would find —
 * `C:\…\Python312\python.exe` is `python` — so it is identified by that name.
 */
function isTrustedExecutablePath(command: string, executableDirs: readonly string[] | undefined): boolean {
  if (!executableDirs?.length || !hasExecutablePath(command)) return false;
  let directory: string;
  try { directory = path.dirname(fs.realpathSync.native(path.resolve(String(command).trim()))); }
  catch { return false; }
  return executableDirs.some((trusted) => isInsideDirectory(trusted, directory) && isInsideDirectory(directory, trusted));
}

/**
 * User-configurable command permissions, layered on top of the built-in safety gates.
 * Surfaced to the end user through the `blacksite.permissions.*` settings.
 *
 * - `allowedCommands` extends the built-in allowlist with extra binaries.
 * - `deniedCommands` hard-blocks binaries; it wins over every allow source.
 * - `autoApprove` runs matching commands without a prompt. An entry is a program (`docker`) or a
 *   program and its leading arguments (`git push`). It never covers an irreversible command.
 * - `trustProject` runs the project's own tests, builds, linters and local commits without a prompt.
 * - `allowEvalFlags` runs inline-eval snippets without the approval prompt they otherwise always
 *   get, and opts out of the argument blocklist (advanced, unsafe).
 * - `readToolchains` (default on) lets tools read installed toolchains outside the workspace.
 * - `readableRoots` adds directories outside the workspace that tools may read without asking.
 */
export interface CommandPolicy {
  allowedCommands?: string[];
  deniedCommands?: string[];
  autoApprove?: string[];
  trustProject?: boolean;
  allowEvalFlags?: boolean;
  readToolchains?: boolean;
  readableRoots?: string[];
}

function normalizeList(values?: string[]): string[] {
  return (values ?? []).map(normalizeCommandName).filter(Boolean);
}

/** Longest snippet shown in an approval prompt; past it the rest is counted, not shown. */
const MAX_SNIPPET_CHARS = 2_000;

/**
 * The code an inline-eval flag runs (`python -c "…"`, `node -e "…"`), or undefined when the
 * command has none. Reads the snippet from the argument after the flag, or from the flag itself
 * when its value is attached (`--eval=…`, `-cprint(1)`).
 */
export function inlineCodeSnippet(command: string, args: readonly string[]): string | undefined {
  const flags = EVAL_FLAGS[normalizeCommandName(command)];
  if (!flags) return undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    for (const flag of flags) {
      if (!argInvokesFlag(arg, flag, false)) continue;
      if (arg === flag || (/^-[A-Za-z]+$/.test(arg) && arg.endsWith(flag.slice(1)))) return String(args[index + 1] ?? "");
      if (flag.startsWith("--") && arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
      return arg.slice(flag.length);
    }
  }
  return undefined;
}

function describeInlineCode(command: string, snippet: string): string {
  const shown = snippet.length > MAX_SNIPPET_CHARS
    ? `${snippet.slice(0, MAX_SNIPPET_CHARS)}\n… (${snippet.length - MAX_SNIPPET_CHARS} more characters)`
    : snippet;
  return `Run inline ${normalizeCommandName(command)} code:\n${shown}`;
}

/**
 * Refuse the flags that make a trusted binary launch another program or load hidden code — a
 * safety floor that only the explicit `allowEvalFlags` opt-in disables. Inline-eval flags are not
 * refused here: they prompt (see {@link resolveShellConfirmation}). Where an argument *points* is
 * a separate question, answered by {@link externalPathArgs}.
 */
export function validateArgs(
  command: string,
  args: string[],
  options?: { policy?: CommandPolicy },
): void {
  const base = normalizeCommandName(command);
  const blocked = options?.policy?.allowEvalFlags ? [] : (ARG_BLOCKLIST[base] ?? []);
  const abbreviates = ABBREVIATING_LONG_OPTIONS.has(base);
  for (const rawArg of args) {
    const arg = String(rawArg);
    for (const flag of blocked) {
      if (argInvokesFlag(arg, flag, abbreviates)) {
        throw new Error(
          `Argument "${flag}" is not allowed for "${base}" for security reasons: it makes "${base}" run another program or load code the approval prompt cannot show. ` +
          `Run what you need directly instead. Do not retry this same flag.`,
        );
      }
    }
  }
}

/** Where a command reaches, and which directories hold installed executables — computed by the
 *  runtime from its workspace and PATH (see externalPathArgs and toolchain-roots.ts). */
export interface CommandAccess {
  externalPaths?: readonly ExternalPathArg[];
  executableDirs?: readonly string[];
  /** What the command does. Computed here when absent, without knowledge of the project. */
  assessment?: CommandAssessment;
}

/** A command argument that names a path outside the workspace. */
export interface ExternalPathArg {
  arg: string;
  /** Where it leads once links are followed. */
  path: string;
  /** Inside an installed toolchain (see toolchain-roots.ts) rather than arbitrary outside data. */
  toolchain: boolean;
  /** The part of a compound command that names it. */
  part?: CommandPart;
}

/** Judge a command where it will run: what it does, and every place outside the workspace it names —
 *  including those named inside a `bash -lc "…"` line. */
export function inspectCommand(
  command: string,
  args: string[],
  options: {
    workspaceRoot: string;
    cwd: string;
    readableRoots?: readonly string[];
    executableDirs?: readonly string[];
    resolvedCommand?: string;
    env?: NodeJS.ProcessEnv;
  },
): CommandAccess {
  const assessment = assessCommand(command, args, {
    cwd: options.cwd, workspaceRoot: options.workspaceRoot,
    isInstalledTool: (candidate) => isTrustedExecutablePath(candidate, options.executableDirs),
  });
  const externalPaths = assessment.parts.flatMap((part) => externalPathArgs(part.base, part.args, { ...options, cwd: part.cwd })
    .map((entry) => ({ ...entry, part })));
  return { externalPaths, executableDirs: options.executableDirs, assessment };
}

/**
 * On Windows a leading `/` also reads as a root-relative path (`/t` is `C:\t`), so switch
 * arguments were refused as paths outside the workspace: `timeout /t 5`, `cmd /c …` and
 * `where /q python` all failed. A single-segment `/word` is a switch when it carries a `:value`
 * (`/p:Configuration=Release`, `/grant:r` — never a path) or when the program is a native
 * Windows one: a cmd.exe builtin, or an executable under the Windows directory. Programs that
 * take POSIX-style paths are not given this — `rg secret /Users` really does search C:\Users.
 */
function isWindowsSwitch(arg: string, base: string, resolvedCommand: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if (!/^\/[^/\\]+$/.test(arg)) return false;
  if (arg.includes(":")) return true;
  if (base === "cmd" || WINDOWS_SHELL_BUILTINS.has(base)) return true;
  const windowsDir = String(env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? "").trim();
  if (!windowsDir || !resolvedCommand || !path.isAbsolute(resolvedCommand)) return false;
  return isInsideDirectory(windowsDir, resolvedCommand);
}

/**
 * The arguments of a command that name a path outside the workspace, judged where they
 * physically lead — a workspace link into `~/.ssh` counts as outside. These no longer fail the
 * command outright: {@link resolveShellConfirmation} runs it once the user approves, and lets a
 * read-only inspection of an installed toolchain (`cat`, `rg` over site-packages) through
 * without asking. A bare `..` counts too — it has no separator but is the most direct escape of
 * all (`rg secret ..`).
 */
export function externalPathArgs(
  command: string,
  args: string[],
  options: {
    workspaceRoot: string;
    cwd: string;
    readableRoots?: readonly string[];
    /** The executable the command resolves to, for recognizing native Windows programs. */
    resolvedCommand?: string;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
  },
): ExternalPathArg[] {
  const base = normalizeCommandName(command);
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const root = normalizeWorkspaceRoot(options.workspaceRoot);
  const cwd = path.resolve(options.cwd || root);
  const external: ExternalPathArg[] = [];
  for (const rawArg of args) {
    // `--file=/etc/passwd` names a path as plainly as `/etc/passwd` does.
    const arg = String(rawArg).replace(/^--?[\w-]+=(?=[A-Za-z]:[\\/]|[\\/]|(?:.*[\\/])?\.\.(?:[\\/]|$))/, "");
    if (!arg || arg.startsWith("-") || !(/[/\\]/.test(arg) || arg === "..") || looksLikeUrlOrRemote(arg)) continue;
    if (platform === "win32" && isWindowsSwitch(arg, base, options.resolvedCommand, env)) continue;
    const resolution = resolveReadPath(root, path.isAbsolute(arg) ? arg : path.resolve(cwd, arg), {
      readableRoots: options.readableRoots,
    });
    if (resolution.location === "workspace") continue;
    external.push({ arg, path: resolution.physical, toolchain: resolution.location === "toolchain" });
  }
  return external;
}

/** How far a command reaches, for callers that need only that (see command-effects.ts). */
export function classifyOperation(command: string, args: string[], cwd?: string, workspaceRoot?: string): OperationClassification {
  return { tier: assessCommand(command, args, { cwd, workspaceRoot }).tier };
}

function quoteArg(arg: string): string {
  return /\s/.test(arg) ? JSON.stringify(arg) : arg;
}

export function buildDescription(
  command: string,
  args: string[],
  unrecognized = false,
  access: CommandAccess = {},
  /** Shown as the command in place of `command` and `args`. */
  shown?: string,
): string {
  const list = args.map((a) => String(a));
  const displayCommand = hasExecutablePath(command) ? String(command).trim() : normalizeCommandName(command);
  const display = shown ?? [displayCommand, ...list.map(quoteArg)].join(" ");
  const assessment = access.assessment ?? assessCommand(command, list);
  const { tier } = assessment;
  let effect = assessment.effect ?? "";

  // Name every outside location, marking arbitrary data apart from installed toolchains, so the
  // prompt says exactly what the command can reach beyond the project.
  const external = [...new Map((access.externalPaths ?? []).map((entry) => [entry.path, entry])).values()];
  if (external.length > 0) {
    const shown = external.slice(0, 4).map((entry) => `${entry.path}${entry.toolchain ? " (installed toolchain)" : ""}`);
    const more = external.length > shown.length ? ` and ${external.length - shown.length} more` : "";
    effect = `${effect ? `${effect}; ` : ""}reaches outside the workspace: ${shown.join(", ")}${more}`;
  }

  // Prefix (never replace) so an unrecognized binary that also matches a known
  // destructive/network pattern (e.g. "rm", which isn't on the default allowlist)
  // still surfaces both facts instead of losing the "unrecognized" framing.
  if (unrecognized) {
    const names = [...new Set(assessment.parts.filter((part) => part.unknown && !part.projectTool).map((part) => `\`${part.base}\``))];
    const which = names.length > 1 ? `unrecognized programs ${names.slice(0, 4).join(", ")}` : names.length ? `unrecognized program ${names[0]}` : "unrecognized program";
    effect = effect ? `${which}; ${effect}` : which;
  }

  return `Run \`${display}\`${effect ? ` — ${effect}` : ""} (${tier} operation)`;
}

/** Full VS Code–tier allowed-commands set (broader than the Chrome agent lane). */
export const DEFAULT_ALLOWED_COMMANDS = new Set<string>([
  "git", "gh", "hg", "svn",
  "node", "npm", "npx", "pnpm", "yarn", "bun", "deno",
  "tsc", "tsx", "ts-node", "vite", "webpack", "rollup", "esbuild", "parcel",
  "eslint", "prettier", "jest", "vitest", "mocha", "playwright", "cypress",
  "python", "python3", "py", "pip", "pip3", "pipx", "pytest", "poetry", "uv",
  "ruff", "black", "mypy", "flake8", "isort", "tox", "hatch", "conda",
  "cargo", "rustc", "rustup", "rustfmt",
  "go", "gofmt", "golangci-lint",
  "java", "javac", "kotlin", "kotlinc", "mvn", "gradle", "gradlew",
  "dotnet", "nuget",
  "ruby", "gem", "bundle", "rake", "rails", "rspec",
  "php", "composer",
  "gcc", "g++", "clang", "clang++", "make", "cmake", "ninja",
  "swift", "swiftc", "dart", "flutter", "elixir", "mix",
  "docker", "docker-compose", "podman", "kubectl", "helm", "terraform",
  "curl", "wget", "ssh", "scp", "sftp", "rsync",
  "ls", "dir", "cat", "echo", "pwd", "mkdir", "cp", "mv", "touch",
  "find", "grep", "rg", "ag", "sed", "awk", "sort", "uniq", "head", "tail",
  "diff", "tar", "zip", "unzip", "gzip", "stat", "du", "df",
  "chmod", "ln", "which", "where", "env", "sleep", "timeout", "true", "false",
  "bash", "sh", "zsh", "cmd", "powershell", "pwsh",
  // Read-only text/inspection utilities the agent reaches for constantly. Their
  // absence produced a steady stream of "not in the allowed list" failures in the
  // execution logs (e.g. `wc -l`). All are side-effect-free.
  "wc", "cut", "tr", "nl", "tee", "xargs", "comm", "paste", "column", "fold",
  "basename", "dirname", "realpath", "readlink", "jq", "yq",
  "seq", "printf", "expr", "date", "cal", "test", "tac", "rev", "split", "csplit",
  "tree", "file",
]);

export type CommandClassification = "allowed" | "denied" | "unrecognized";

/**
 * Tri-state permission check. Distinguishes an explicit deny (hard block, never
 * prompts — wins over every allow source) from a binary that simply isn't on any
 * allowlist ("unrecognized"), which callers should route to an approval prompt
 * instead of failing instantly.
 */
export function classifyCommandPermission(
  command: string,
  extraAllowed?: string[],
  allowedSet: Set<string> = DEFAULT_ALLOWED_COMMANDS,
  policy?: CommandPolicy,
  executableDirs?: readonly string[],
): CommandClassification {
  const base = normalizeCommandName(command);
  if (normalizeList(policy?.deniedCommands).includes(base)) return "denied";
  // An allowlist entry describes a tool identity, not any workspace executable that happens to
  // share its basename. Explicit paths are executable code and need a one-shot approval —
  // except one sitting directly in a PATH directory, which is the installed tool itself.
  if (hasExecutablePath(command) && !isTrustedExecutablePath(command, executableDirs)) return "unrecognized";
  if (allowedSet.has(base)) return "allowed";
  const extras = [...(extraAllowed ?? []), ...(policy?.allowedCommands ?? [])];
  return normalizeList(extras).includes(base) ? "allowed" : "unrecognized";
}

/** Boolean facade over {@link classifyCommandPermission} for existing call sites. */
export function isAllowedCommand(
  command: string,
  extraAllowed?: string[],
  allowedSet: Set<string> = DEFAULT_ALLOWED_COMMANDS,
  policy?: CommandPolicy,
): boolean {
  return classifyCommandPermission(command, extraAllowed, allowedSet, policy) === "allowed";
}

/**
 * True only for a command that cannot change anything, whatever else is true of it. Stricter than
 * "runs without asking", which also covers file operations inside the project. Plan mode relies on it.
 */
export function isReadOnlyCommand(command: string, args: string[], cwd?: string, workspaceRoot?: string): boolean {
  return !hasExecutablePath(command) && assessCommand(command, args, { cwd, workspaceRoot }).level === "read";
}

export interface CommandConfirmation {
  kind: "confirm";
  tier: OperationTier;
  description: string;
  unrecognizedCommand: boolean;
  level: CommandLevel;
  /** What answering "allow similar" covers for the rest of the turn. Absent: nothing may. */
  family?: CommandFamily;
  /** The rule "always allow" would save. Absent: this can only be answered once at a time. */
  rule?: string;
}

export type ShellConfirmationOutcome =
  | { kind: "denied"; error: string }
  | CommandConfirmation
  | { kind: "proceed"; tier: OperationTier };

/**
 * Whether a command runs, asks, or is refused. Used by one-shot commands and background processes
 * alike, so the two cannot drift apart.
 *
 *  - A program the user denied is refused, wherever in the command it appears.
 *  - An irreversible command always asks: no rule and no earlier answer covers it.
 *  - Inline code and anything reaching data outside the workspace always asks. A rule is about a
 *    program, not about whatever snippet or path comes with it.
 *  - Reading, and plain file operations in the project, run.
 *  - The project's own checks run once the project is trusted.
 *  - Everything else asks unless a saved rule covers it.
 *
 * `extraAllowed` comes from the model, so it only makes a program recognized; it never answers.
 */
export function resolveShellConfirmation(
  command: string,
  args: string[],
  confirmed: boolean,
  extraAllowed: string[] | undefined,
  policy: CommandPolicy | undefined,
  access: CommandAccess = {},
): ShellConfirmationOutcome {
  const assessment = access.assessment ?? assessCommand(command, args, {
    isInstalledTool: (candidate) => isTrustedExecutablePath(candidate, access.executableDirs),
  });
  const { parts, tier, level } = assessment;
  const deniedList = normalizeList(policy?.deniedCommands);
  // The spellings name what the command goes through to get to a part: `npx`, `nohup`, a nested shell.
  const denied = [normalizeCommandName(command), ...parts.flatMap((part) => [part.base, ...part.spellings.map(([program = ""]) => normalizeCommandName(program))])]
    .find((name) => deniedList.includes(name));
  if (denied) {
    return {
      kind: "denied",
      error: `Command "${denied}" is explicitly denied by policy `
        + `(blacksite.permissions.deniedCommands). Use a dedicated tool instead `
        + `(file_read / file_search / file_list for inspecting files), or a different binary. `
        + `Do not retry this same command.`,
    };
  }
  if (confirmed) return { kind: "proceed", tier };

  const rules = policy?.autoApprove ?? [];
  const allowed = (part: CommandPart): boolean => ruleCovers(rules, part);
  const unrecognizedCommand = parts.some((part) => part.unknown && !part.projectTool && !allowed(part)
    && classifyCommandPermission(part.spellings[0]?.[0] ?? part.base, extraAllowed, undefined, policy, access.executableDirs) === "unrecognized");
  const external = access.externalPaths ?? [];
  // An installed toolchain asks only when the command could write into it and no rule covers it.
  const reachesOutside = external.some((entry) => !entry.toolchain || !(entry.part ? entry.part.level === "read" || allowed(entry.part) : parts.every((part) => part.level === "read" || allowed(part))));
  const inline = policy?.allowEvalFlags ? undefined
    : parts.map((part) => ({ base: part.base, snippet: inlineCodeSnippet(part.base, part.args) })).find((entry) => entry.snippet !== undefined);
  const settled = (part: CommandPart): boolean => part.level === "read" || part.level === "local"
    || (part.level === "routine" && policy?.trustProject === true) || allowed(part);

  if (level !== "irreversible" && !inline && !reachesOutside && !unrecognizedCommand && parts.every(settled)) return { kind: "proceed", tier };

  const single = inline !== undefined && parts.length === 1;
  const description = single && level !== "irreversible" ? describeInlineCode(inline.base, inline.snippet!) : buildDescription(command, args, unrecognizedCommand, access);
  const family = level === "irreversible" ? undefined
    : inline ? { id: `inline:${inline.base}`, label: `inline ${inline.base} code` }
      : reachesOutside ? { id: `${assessment.family.id}:outside`, label: `${assessment.family.label} that reach outside the project` }
        : assessment.family;
  const rule = inline || reachesOutside ? undefined : suggestRule(assessment);
  return { kind: "confirm", tier, description, unrecognizedCommand, level, ...(family ? { family } : {}), ...(rule ? { rule } : {}) };
}

/**
 * Characters that cmd.exe treats as ordinary text wherever they appear. Anything outside this
 * set gets quoted.
 *
 * This is deliberately an allowlist. The previous rule quoted only tokens containing
 * whitespace or a double quote, which let a token like `build&calc` reach the command line
 * bare — and cmd.exe reads that `&` as a command separator, so `npm run build&calc` runs
 * `npm run build` *and then* `calc`. Because the approval gate classifies the tier from the
 * named binary (`npm`, recognized and benign), the smuggled second command was never
 * classified and never prompted, which inverts the whole point of this module. An allowlist
 * fails closed: a metacharacter nobody thought of gets quoted rather than interpreted.
 */
const CMD_INERT_CHARS = /^[A-Za-z0-9_\-.:@+~/\\]+$/;

/**
 * Quote a single token for cmd.exe so that spaces, embedded quotes, and shell
 * metacharacters (`&`, `|`, `<`, `>`, `^`, `(`, `)`, …) all survive as literal argument text
 * rather than being read as syntax — both on cmd.exe's own pass over the line and on the
 * second pass a `.cmd` shim makes when it forwards `%*` (npm, npx, every node_modules/.bin
 * shim).
 *
 * Two cmd.exe rules shape this, and the C-runtime `\"` escape honours neither:
 *
 * - cmd.exe toggles its quote state on *every* `"`; it has no escape for one inside quotes.
 *   A `\"` therefore closes the quoted region, and `a"&calc&"b` quoted as `"a\"&calc&\"b"`
 *   exposes `&calc&` as a command separator — a second command that the approval gate never
 *   classified, reachable even through no-prompt builtins like `echo`. An embedded quote is
 *   written `""` instead: two toggles that leave the quote state unchanged, and which the C
 *   runtime (and so every target program) reads back as one literal `"`.
 * - `%VAR%` is expanded before operators are parsed, inside quotes or not, so an expansion is
 *   both a disclosure and a way to smuggle syntax. Each `%` becomes `%%cd:~,%`: the
 *   `%cd:~,%` part is a zero-length substring of the always-defined `cd` variable, which
 *   expands to nothing, and it separates the `%` from whatever follows so no variable name
 *   can form.
 *
 * Backslashes follow the C-runtime rule: a run that precedes a `"` (including the closing
 * one) is doubled, every other backslash is literal. This is the scheme Rust's std adopted
 * for batch files after BatBadBut (CVE-2024-24576).
 */
function quoteForCmd(value: string): string {
  const arg = String(value);
  if (arg === "") return '""';
  if (CMD_INERT_CHARS.test(arg)) return arg;
  let quoted = '"';
  let backslashes = 0;
  for (const char of arg) {
    if (char === "\\") {
      backslashes++;
      quoted += char;
      continue;
    }
    if (char === '"') quoted += `${"\\".repeat(backslashes)}""`;
    else if (char === "%") quoted += "%%cd:~,%";
    else quoted += char;
    backslashes = 0;
  }
  return `${quoted}${"\\".repeat(backslashes)}"`;
}

export interface SpawnPlan {
  command: string;
  args: string[];
  shell: boolean;
}

/**
 * Decide how to invoke spawn so Windows `.cmd`/`.bat` shims (npm, npx, vite, tsc, …)
 * actually run. Node refuses to spawn a batch shim without a shell, throwing `spawn
 * EINVAL` (the CVE-2024-27980 hardening), and bare shim names also fail to resolve
 * without PATHEXT. On Windows we therefore route non-`.exe` commands through the shell
 * with cmd-quoted arguments; explicit executables and every non-Windows platform spawn
 * directly with `shell: false`.
 *
 * Argument validation (see {@link validateArgs}) runs before this, independent of shell
 * choice, so the security blocklist is unaffected.
 */
export function planSpawn(command: string, args: string[], platform: NodeJS.Platform = process.platform): SpawnPlan {
  if (platform !== "win32") {
    return { command, args, shell: false };
  }
  if (/\.(exe|com)$/i.test(path.basename(command))) {
    return { command, args, shell: false };
  }
  // Build a single, fully-quoted command line and pass no separate args. Passing an
  // args array together with shell:true is deprecated (Node DEP0190) precisely because
  // the runtime concatenates without escaping — by quoting here and joining ourselves we
  // keep escaping authoritative and sidestep the deprecation.
  return {
    command: [command, ...args].map(quoteForCmd).join(" "),
    args: [],
    shell: true, // security-scan: allow-shell — command and every argument are cmd-quoted above.
  };
}

const WINDOWS_SHELL_BUILTINS = new Set([
  "cd", "chdir", "cls", "copy", "date", "del", "dir", "echo", "erase", "md", "mkdir",
  "move", "path", "pause", "popd", "prompt", "pushd", "rd", "ren", "rename", "rmdir",
  "set", "start", "time", "title", "type", "ver", "verify", "vol",
]);

/**
 * Resolve bare commands from trusted PATH entries before spawning them. In particular, cmd.exe
 * searches the current directory before PATH; without this step a repository-local `git.cmd`
 * silently impersonates the allowlisted system Git binary. Workspace PATH entries and relative
 * PATH entries are ignored. Explicit command paths are preserved and already force approval.
 */
export function resolveCommandForSpawn(
  command: string,
  cwd: string,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const raw = String(command ?? "").trim();
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (pathApi.isAbsolute(raw)) return pathApi.normalize(raw);
  if (/[/\\]/.test(raw)) return pathApi.resolve(cwd, raw);

  const base = normalizeCommandName(raw);
  if (platform === "win32" && WINDOWS_SHELL_BUILTINS.has(base)) return raw;

  const separator = platform === "win32" ? ";" : ":";
  const entries = String(env.PATH ?? env.Path ?? "").split(separator).filter(Boolean);
  const extensions = platform === "win32"
    ? (pathApi.extname(raw)
        ? [""]
        : String(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean))
    : [""];

  for (const entry of entries) {
    const directory = entry.replace(/^"|"$/g, "").trim();
    if (!directory || !pathApi.isAbsolute(directory)) continue;
    if (isWithinWorkspace(workspaceRoot, directory)) continue;
    for (const extension of extensions) {
      const candidate = pathApi.join(directory, `${raw}${extension}`);
      try {
        fs.accessSync(candidate, platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch { /* try the next PATH candidate */ }
    }
  }
  return raw;
}
