/* What a command does, judged once and used everywhere: whether it asks, what one answer covers,
 * and what a standing rule may allow.
 *
 * Five levels, from the text of the command and what the project declares (package.json scripts,
 * locally installed tools, .gitignore):
 *
 *  - read          cannot change anything.
 *  - local         a plain file operation inside the project (mkdir, cp, touch).
 *  - routine       the project's own tests, builds, linters and dev servers, and local commits.
 *                  Runs project code, so it waits until the user has trusted the project.
 *  - review        everything else. Asked about, or reviewed in auto mode; can be allowed in advance.
 *  - irreversible  loses work or acts on something outside this machine that cannot be taken back.
 *                  Always asked about: no earlier answer and no saved rule covers it.
 *
 * Anything not understood is `review`, never less.
 */
import fs from "fs";
import path from "path";
import { hasExecutablePath, normalizeCommandName } from "./command-name.js";
import { isProtectedPath, isWithinWorkspace } from "./path-policy.js";
import { parseShellLine, type ShellDialect } from "./shell-line.js";
import type { OperationTier } from "./types.js";

export type CommandLevel = "read" | "local" | "routine" | "review" | "irreversible";
const LEVELS: readonly CommandLevel[] = ["read", "local", "routine", "review", "irreversible"];

export interface CommandFamily {
  /** What one "allow similar" answer is keyed by. */
  id: string;
  /** Completes "Allow … this turn". */
  label: string;
}

export interface CommandPart {
  /** The command as judged, after wrappers such as `npx` or `timeout 5` are taken off. */
  base: string;
  args: string[];
  cwd: string;
  level: CommandLevel;
  tier: OperationTier;
  family: CommandFamily;
  /** Why it needs attention, as a clause: "force-pushes, overwriting history on the remote". */
  effect?: string;
  /** Spellings a saved rule can match, most specific first (`vitest run`, `npx vitest run`). */
  spellings: string[][];
  /** Code or configuration in the command itself that a rule about the program cannot vouch for. */
  noRule?: true;
  /** An executable the project itself provides (node_modules/.bin, ./gradlew). */
  projectTool?: true;
  /** Nothing here knows this program, so its level is a default rather than a judgement. */
  unknown?: true;
}

export interface CommandAssessment {
  level: CommandLevel;
  tier: OperationTier;
  family: CommandFamily;
  effect?: string;
  parts: CommandPart[];
}

export interface AssessContext {
  cwd?: string;
  workspaceRoot?: string;
  platform?: NodeJS.Platform;
  /** Whether a path names an installed tool, which is then judged by its name. */
  isInstalledTool?: (command: string) => boolean;
}

interface Context { cwd: string; root?: string; platform: NodeJS.Platform; depth: number; installed?: (command: string) => boolean }
type Verdict = Pick<CommandPart, "level"> & Partial<Omit<CommandPart, "level">>;

/** What "always run this project's checks" is saved as; not a command. */
export const PROJECT_ROUTINE_RULE = "@project";

const FAMILY = {
  routine: { id: "routine", label: "this project's tests, builds and linters" },
  scripts: { id: "scripts", label: "programs and scripts from this project" },
  packages: { id: "packages", label: "package installs and updates" },
  git: { id: "git", label: "local git changes" },
  gitRemote: { id: "git-remote", label: "git push, pull and fetch" },
  cleanup: { id: "cleanup", label: "deleting generated files" },
  shell: { id: "shell", label: "shell scripts" },
} as const satisfies Record<string, CommandFamily>;

const programFamily = (base: string): CommandFamily => ({ id: `program:${base}`, label: `${base} commands` });

const read = (tier: OperationTier = "read"): Verdict => ({ level: "read", tier });
const routine = (tier: OperationTier = "write"): Verdict => ({ level: "routine", tier, family: FAMILY.routine });
const review = (over: Partial<CommandPart> = {}): Verdict => ({ level: "review", ...over });
const network = (effect: string, family?: CommandFamily): Verdict => ({ level: "review", tier: "network", effect, ...(family ? { family } : {}) });
const irreversible = (effect: string): Verdict => ({ level: "irreversible", tier: "destructive", effect });

const words = (text: string): Set<string> => new Set(text.split(/\s+/).filter(Boolean));

// ── Names that say what a script or target is for ────────────────────────────

const CHECK_WORDS = words("test tests unit e2e spec specs integration smoke lint lints linter format fmt prettier eslint typecheck types tsc check checks build builds compile bundle coverage verify validate ci dev start serve preview watch storybook bench benchmark vitest jest pytest mocha playwright cypress mypy ruff clippy analyze analyse assemble");
/** Names whose work leaves this machine. */
const PUBLISH_WORDS = words("deploy deploys publish release releases ship promote rollback upload submit");
/** Names that change data or state a check would not. */
const STATEFUL_WORDS = words("push migrate migration migrations seed drop reset purge destroy wipe install uninstall login");

function nameWords(name: string): string[] {
  return name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

type NamedFor = "check" | "publish" | "other";
function namedFor(name: string): NamedFor {
  const parts = nameWords(name);
  // `build:release` builds; `release:build` releases. The first word says which.
  if (PUBLISH_WORDS.has(parts[0] ?? "") || parts.some((part) => part === "deploy" || part === "publish")) return "publish";
  if (parts.some((part) => STATEFUL_WORDS.has(part))) return "other";
  return parts.some((part) => CHECK_WORDS.has(part)) ? "check" : "other";
}

const PUBLISHES = "publishes or deploys, which cannot be undone from here";

// ── Tools whose whole job is checking or building the project ────────────────

const CHECK_TOOLS = words(`
  vitest jest mocha ava tap c8 nyc eslint prettier stylelint oxlint tsc vue-tsc svelte-check tsd vite webpack rollup esbuild tsup
  parcel swc markdownlint knip depcheck size-limit attw publint
  pytest mypy ruff black isort flake8 pylint pyright tox nox bandit
  rspec rubocop phpunit phpstan psalm php-cs-fixer pint golangci-lint gofmt goimports rustfmt ktlint swiftlint swiftformat
  shellcheck hadolint actionlint yamllint ctest ninja clang-format clang-tidy`);

/** Tools that do other things too; only these first arguments are checks. */
const CHECK_SUBCOMMANDS: Record<string, Set<string>> = {
  playwright: words("test show-report"), cypress: words("run open verify"), biome: words("check lint format ci"),
  next: words("dev build lint start"), nuxt: words("dev build generate preview"), nuxi: words("dev build typecheck preview"),
  astro: words("dev build check preview"), ng: words("test build lint serve"), storybook: words("dev build"), "react-scripts": words("start build test"),
  "vue-cli-service": words("serve build lint"), remix: words("dev build"), expo: words("lint"), tsx: words(""),
  cargo: words("build b test t check c clippy fmt doc bench nextest"),
  go: words("test build vet fmt list"), dotnet: words("build test format"), swift: words("build test"), zig: words("build test fmt"),
  flutter: words("test analyze build"), dart: words("test analyze format compile"), mix: words("test compile format credo dialyzer"),
  deno: words("test lint fmt check bench"), bun: words("test"), buf: words("lint build format"), coverage: words("run report html xml json combine"),
  hatch: words("test fmt"),
};

const TARGET_RUNNERS = words("make gmake just task rake nmake");
const JVM_CHECKS = words("test check build assemble compile verify package clean lint testclasses integrationtest");
const NODE_MANAGERS = words("npm pnpm yarn bun");
const POSIX_SHELLS = words("bash sh zsh dash ksh fish");
const INTERPRETERS = words("node python python3 py tsx ts-node ruby php perl lua deno bun java rscript r");

/** Inspection programs that cannot write anywhere whatever their arguments. */
const READ_ONLY = words(`
  which where echo pwd ls dir cat type grep rg ag head tail diff stat du df wc cut tr nl comm paste column fold basename dirname
  realpath readlink jq seq printf expr cal test tac rev sleep true false hostname whoami uname
  get-childitem get-content select-string test-path get-location get-item measure-object select-object sort-object write-output
  write-host resolve-path get-command get-date gci gc sls out-string format-table format-list`);
/** Direct file utilities, and inspectors with an option that writes (`sort -o`, `yq -i`). */
const LOCAL_FILE = words("mkdir cp mv touch chmod ln copy move md new-item copy-item move-item sort uniq date tree yq file");
const NETWORK_PROGRAMS = words("curl wget ssh scp sftp rsync ftp telnet nc ncat ping invoke-webrequest invoke-restmethod iwr irm");
const DELETERS = words("rm rmdir del rd erase unlink rimraf del-cli remove-item ri");
const WRECKERS = words("dd shred truncate mkfs diskpart format shutdown reboot halt poweroff dropdb wipefs fdisk");
const PRIVILEGED = words("sudo doas su runas gsudo");

/** Directories builds and tools make again. Deleted freely only where .gitignore names them too. */
const GENERATED_DIRS = words("node_modules dist out build coverage .next .nuxt .output .turbo .cache target __pycache__ .pytest_cache .mypy_cache .ruff_cache .parcel-cache .svelte-kit .vite storybook-static playwright-report test-results .nyc_output tmp temp logs");
const SCRATCH = ".blacksite/scratch";

const DATABASE_CLIENTS = words("psql mysql mariadb sqlite3 mongosh mongo redis-cli sqlcmd duckdb clickhouse-client cockroach");
const DATA_LOSS = /\b(?:drop|truncate)\s+(?:table|database|schema|index|collection|user|role)\b|\bdelete\s+from\b|\bdropdatabase\b|\bdeletemany\b|\bflush(?:all|db)\b/i;
const CLOUD = words("aws gcloud az doctl flyctl fly heroku vercel netlify firebase wrangler railway supabase pulumi serverless sls sst cdk eas surge gh-pages amplify oc eksctl gsutil bq ibmcloud linode-cli vsce ovsx semantic-release np release-it lerna changeset twine goreleaser");
const CLOUD_READS = /^(?:describe|list|get|show|view|help|version|whoami|status|logs?$|tail$|ls$|diff|preview|synth|dev$|info|pack|package$|lint|validate|build$|test$|run$|projects$)/;
const CLOUD_WRITES = /^(?:delete|remove|rm$|create|put|update|deploy|apply|destroy|set|terminate|stop|start|reboot|mv$|cp$|sync|publish|import|promote|rollback|scale|patch|attach|detach|invoke|send|up$|down$|push|secret|release|exec|ssh)/;

/** What a line the splitter could not follow is searched for: work lost here, and work sent elsewhere. */
const RAW_LOSS = /\brm\s+-\w*[rf]|\bremove-item\b|\brmdir\s+\/s|\bdel\s+\/[sfq]|\bgit\s+(?:reset\s+--hard|clean\s+-|checkout\s+(?:--|\.)|stash\s+(?:drop|clear)|branch\s+-D)|\bmkfs|\bdd\s+if=|\b(?:drop|truncate)\s+(?:table|database)\b/i;
const RAW_PUBLISH = /\bgit\s+push\b[^\n;|&]*(?:--force|\s-f\b|--delete|--mirror)|\b(?:npm|pnpm|yarn|cargo|gem|poetry|uv|vsce)\s+publish\b|\bterraform\s+(?:apply|destroy)|\bkubectl\s+(?:delete|apply)|\bgh\s+release\s+(?:create|delete)|\b(?:deploy|semantic-release)\b/i;
const LOCAL_LOSS = "the script contains a command that deletes or overwrites";

// ── Entry point ──────────────────────────────────────────────────────────────

export function assessCommand(command: string, args: readonly string[], context: AssessContext = {}): CommandAssessment {
  const cwd = path.resolve(context.cwd ?? context.workspaceRoot ?? ".");
  return combine(assess(String(command ?? "").trim(), args.map(String), {
    cwd, platform: context.platform ?? process.platform, depth: 0,
    ...(context.workspaceRoot ? { root: path.resolve(context.workspaceRoot) } : {}),
    ...(context.isInstalledTool ? { installed: context.isInstalledTool } : {}),
  }));
}

function combine(parts: CommandPart[]): CommandAssessment {
  const rank = (part: CommandPart): number => LEVELS.indexOf(part.level);
  const top = parts.reduce((worst, part) => (rank(part) > rank(worst) ? part : worst));
  const tiers: readonly OperationTier[] = ["read", "write", "network", "destructive"];
  const tier = parts.reduce<OperationTier>((worst, part) => (tiers.indexOf(part.tier) > tiers.indexOf(worst) ? part.tier : worst), "read");
  const attention = parts.filter((part) => part.level === top.level);
  // Several kinds of work in one line: an answer covers that combination, not each kind alone.
  const families = [...new Map(attention.map((part) => [part.family.id, part.family])).values()];
  const family = families.length === 1 ? families[0]! : { id: families.map((entry) => entry.id).sort().join("+"), label: families.map((entry) => entry.label).join(", and ") };
  const effect = [...new Set(attention.map((part) => part.effect).filter(Boolean))].join("; ");
  return { level: top.level, tier, family, parts, ...(effect ? { effect } : {}) };
}

// ── One command ──────────────────────────────────────────────────────────────

function assess(command: string, args: string[], ctx: Context): CommandPart[] {
  const base = normalizeCommandName(command);
  const isPath = hasExecutablePath(command) && !ctx.installed?.(command);
  const own = isPath ? command.replace(/\\/g, "/") : base;
  const part = (verdict: Verdict, over: Partial<CommandPart> = {}): CommandPart => ({
    base, args, cwd: ctx.cwd, tier: "write", family: programFamily(own), spellings: [[own, ...args]], ...verdict, ...over,
  });
  /** Judge what this command runs, keeping the wrapper's own spelling usable in a rule. */
  const inner = (parts: CommandPart[]): CommandPart[] => parts.map((entry) => ({ ...entry, spellings: [...entry.spellings, [own, ...args]] }));
  const deeper = { ...ctx, depth: ctx.depth + 1 };

  if (ctx.depth > 6 || !command) return [part(review())];

  if (isPath) {
    const local = projectExecutable(command, ctx);
    if (!local) return [part(review({ effect: "runs a program by its path", unknown: true }))];
    return inner(assess(local, args, deeper).map((entry) => ({ ...entry, projectTool: true as const })));
  }
  if (isVersionProbe(args)) return [part({ ...read(), unknown: true })];

  // Programs that run another program.
  const wrapped = unwrap(base, args);
  if (wrapped) {
    if (!wrapped.command) return [part(wrapped.verdict ?? review())];
    let parts = assess(wrapped.command, wrapped.args, deeper);
    if (wrapped.atLeastReview) parts = parts.map((entry) => (LEVELS.indexOf(entry.level) < 3 ? { ...entry, level: "review" as const } : entry));
    if (wrapped.noRule) parts = parts.map((entry) => ({ ...entry, noRule: true as const, effect: entry.effect ?? wrapped.effect }));
    return inner(parts);
  }
  const line = shellLine(base, args);
  if (line) return inner(assessLine(line.text, line.dialect, own, args, deeper));
  if (POSIX_SHELLS.has(base) && args.length === 0) return [part(review({ effect: "runs whatever is piped into it", noRule: true }))];

  if (NODE_MANAGERS.has(base)) return assessNodeManager(base, args, ctx, part, inner);
  if (base === "npx" || base === "bunx") return assessPackageRunner(args, ctx, part, inner);

  return [part(judge(base, args, ctx))];
}

function isVersionProbe(args: readonly string[]): boolean {
  return args.length > 0 && args.every((arg) => ["--version", "-version", "-V", "-v"].includes(arg));
}

const isFlag = (arg: string): boolean => arg.startsWith("-");
const firstWord = (args: readonly string[]): string => args.find((arg) => !isFlag(arg)) ?? "";

function judge(base: string, args: string[], ctx: Context): Verdict {
  if (base === "git") return assessGit(args, ctx);
  if (base === "gh" || base === "glab") return assessGitHub(args);
  if (base === "find") {
    if (args.includes("-delete")) return irreversible("permanently deletes every file it finds");
    return args.some((arg) => /^-(?:exec|execdir|ok|okdir|fprint|fprintf|fls)$/.test(arg)) ? review({ effect: "runs a command on every file it finds" }) : read();
  }
  if (base === "sed") return args[0] === "-n" && args.length >= 2 && /^[\d,$;p\s]+$/.test(args[1]!) && !args.some((arg) => /^(?:-i|--in-place)/.test(arg)) ? read() : review({ effect: "can rewrite files" });
  if (base === "awk" || base === "gawk") return isFlag(args[0] ?? "-") || /system|getline|\||>/.test(args.join(" ")) ? review() : read();
  if (READ_ONLY.has(base)) return read();
  if (base === "timeout") return read(); // a wait; the form that runs a command is unwrapped above
  if (base === "env" || base === "printenv") return read();
  if (LOCAL_FILE.has(base)) {
    if (onlyInspects(base, args)) return read();
    const guarded = args.find((arg) => !isFlag(arg) && isGuarded(relativeTo(ctx, arg)));
    if (guarded) return review({ effect: `writes ${guarded}, which can change what runs later`, noRule: true });
    return { level: "local", tier: "write" };
  }
  if (DELETERS.has(base)) return assessDelete(args, ctx);
  if (WRECKERS.has(base)) return irreversible("can destroy data or stop the machine");
  if (base === "rsync" && args.some((arg) => arg.startsWith("--delete"))) return irreversible("deletes files at the destination");
  if (base === "robocopy" && args.some((arg) => /^\/(?:mir|purge)$/i.test(arg))) return irreversible("deletes files at the destination");
  if (NETWORK_PROGRAMS.has(base)) return network(`contacts ${args.find((arg) => /[.:/]/.test(arg) && !isFlag(arg)) ?? "the network"}`);
  if (DATABASE_CLIENTS.has(base)) return DATA_LOSS.test(args.join(" ")) ? irreversible("deletes data from a database") : review({ effect: "runs statements against a database" });
  if (base === "prisma") return /^(?:migrate\s+reset|.*--(?:accept-data-loss|force-reset))/.test(args.join(" ")) ? irreversible("resets the database") : /^(?:generate|format|validate|version)/.test(args[0] ?? "") ? routine() : review();
  if (base === "terraform" || base === "tofu") return assessTerraform(args);
  if (base === "kubectl" || base === "helm") return assessCluster(base, args);
  if (base === "docker" || base === "podman" || base === "docker-compose") return assessContainers(base, args);
  if (CLOUD.has(base)) {
    // `aws s3 ls`, `gcloud run services list`: the verb is not always first.
    const verbs = args.filter((arg) => !isFlag(arg)).slice(0, 4);
    return verbs.some((verb) => CLOUD_READS.test(verb)) && !verbs.some((verb) => CLOUD_WRITES.test(verb))
      ? network(`contacts ${base}`) : irreversible("changes something hosted outside this machine");
  }
  const packages = assessPackages(base, args);
  if (packages) return packages;
  if (CHECK_TOOLS.has(base)) return checkTool(args);
  if (CHECK_SUBCOMMANDS[base]?.has(firstWord(args)) && !isFlag(args[0] ?? "-")) return checkTool(args);
  if (base === "turbo" || base === "nx") {
    const tasks = args.filter((arg) => !isFlag(arg) && arg !== "run" && arg !== "run-many" && arg !== "affected");
    return tasks.length > 0 && tasks.every((task) => namedFor(task.split(/[:#]/).pop()!) === "check") ? routine() : scriptVerdict(tasks.join(" "));
  }
  if (TARGET_RUNNERS.has(base)) {
    const targets = args.filter((arg) => !isFlag(arg) && !arg.includes("="));
    if (targets.length === 0) return base === "rake" ? review({ family: FAMILY.scripts }) : routine();
    if (targets.some((target) => /^db:(?:drop|reset|purge|schema:load|setup)/.test(target))) return irreversible("resets the database");
    return targets.every((target) => target === "clean" || target === "all" || namedFor(target) === "check") ? routine() : scriptVerdict(targets.join(" "));
  }
  if (base === "mvn" || base === "mvnw" || base === "gradle" || base === "gradlew") {
    const goals = args.filter((arg) => !isFlag(arg));
    if (goals.some((goal) => /publish|deploy|release|upload/i.test(goal))) return irreversible(PUBLISHES);
    return goals.length > 0 && goals.every((goal) => {
      const name = goal.split(":").pop()!.toLowerCase();
      return JVM_CHECKS.has(name) || /^(?:compile|test|lint|spotless|ktlint|detekt|checkstyle|jacoco|assemble|build)/.test(name) || /test$/.test(name);
    }) ? routine() : review({ family: FAMILY.scripts });
  }
  if (base === "cmake") return args.some((arg) => arg === "--install" || arg === "-P" || arg === "-E") ? review() : routine();
  if (args[0] === "run" && ["cargo", "go", "dotnet", "swift", "flutter", "dart"].includes(base)) return review({ family: FAMILY.scripts, effect: "runs project code" });
  if (INTERPRETERS.has(base) || POSIX_SHELLS.has(base) || base === "powershell" || base === "pwsh") return assessInterpreter(base, args, ctx);
  return review({ unknown: true });
}

/** Inspectors that write only when asked to. */
function onlyInspects(base: string, args: readonly string[]): boolean {
  switch (base) {
    case "sort": case "tree": return !args.some((arg) => /^(?:-\w*o|--output)/.test(arg));
    case "uniq": return args.filter((arg) => !isFlag(arg)).length < 2;
    case "yq": return !args.some((arg) => /^(?:-\w*i|--inplace|-s|--split)/.test(arg));
    case "date": return !args.some((arg) => /^(?:-s|--set)/.test(arg)) && args.every((arg) => isFlag(arg) || arg.startsWith("+") || arg === "/t");
    case "file": return !args.includes("-C");
    default: return false;
  }
}

/** A protected path, other than the agent's own scratch folder. */
function isGuarded(relative: string): boolean {
  const normalized = relative.replace(/\\/g, "/");
  return isProtectedPath(normalized) && normalized !== SCRATCH && !normalized.startsWith(`${SCRATCH}/`);
}

/** A build or test tool, unless an option points its configuration outside the project. */
function checkTool(args: readonly string[]): Verdict {
  return args.some((arg) => /^--?[\w-]+=(?:[A-Za-z]:[\\/]|[\\/]|~|.*\.\.[\\/]|\w+:)/.test(arg)) ? review({ effect: "uses a file outside the project" }) : routine();
}

const scriptVerdict = (name: string): Verdict => (namedFor(name) === "publish" ? irreversible(PUBLISHES) : review({ family: FAMILY.scripts }));

function relativeTo(ctx: Context, arg: string): string {
  const absolute = path.resolve(ctx.cwd, arg);
  return ctx.root && isWithinWorkspace(ctx.root, absolute) ? path.relative(ctx.root, absolute) : arg;
}

// ── Wrappers and shells ──────────────────────────────────────────────────────

interface Wrapped { command?: string; args: string[]; verdict?: Verdict; atLeastReview?: true; noRule?: true; effect?: string }

/** Variables that change which code a program loads. */
const LOADER_VARIABLES = /^(?:node_options|ld_\w+|dyld_\w+|path|pythonpath|pythonstartup|perl5\w*|rubyopt|bash_env|env|git_\w+|npm_config_\w+|java_tool_options)$/i;

function unwrap(base: string, args: string[]): Wrapped | null {
  const after = (index: number, over: Partial<Wrapped> = {}): Wrapped => ({ command: args[index], args: args.slice(index + 1), ...over });
  const pastFlags = (valued: ReadonlySet<string> = new Set()): number => {
    let index = 0;
    while (index < args.length && isFlag(args[index]!)) {
      if (args[index] === "--") return index + 1;
      index += valued.has(args[index]!) ? 2 : 1;
    }
    return index;
  };
  if (PRIVILEGED.has(base)) return after(pastFlags(new Set(["-u", "-g"])), { atLeastReview: true, noRule: true, effect: "runs with elevated rights" });
  if (base === "env" || base === "cross-env") {
    let index = pastFlags(new Set(["-u", "-C", "-S"]));
    let loads = false;
    for (; index < args.length && /^[A-Za-z_]\w*=/.test(args[index]!); index += 1) loads ||= LOADER_VARIABLES.test(args[index]!.split("=", 1)[0]!);
    if (index >= args.length) return null;
    return after(index, loads ? { atLeastReview: true, noRule: true, effect: "changes which code the program loads" } : {});
  }
  if (base === "timeout") {
    if (args.every((arg) => /^(?:\/t|\/nobreak|\d+(?:\.\d+)?[smhd]?)$/i.test(arg))) return null;
    const index = pastFlags(new Set(["-s", "-k", "--signal", "--kill-after"]));
    return after(index + 1, args[index + 1] ? {} : { verdict: review() });
  }
  if (base === "xargs") return after(pastFlags(new Set(["-n", "-P", "-I", "-L", "-d", "-s"])), { atLeastReview: true });
  if (base === "command" && /^-[vV]$/.test(args[0] ?? "")) return { args: [], verdict: read() };
  if (["nice", "nohup", "time", "command", "exec", "winpty", "stdbuf", "setsid", "ionice"].includes(base)) {
    return args.length ? after(pastFlags(new Set(["-n"]))) : { args: [], verdict: review() };
  }
  if ((base === "uv" || base === "poetry" || base === "pipenv" || base === "hatch" || base === "pdm" || base === "rye") && args[0] === "run") {
    const rest = args.slice(1);
    // `uv run --with pkg` fetches code by name.
    if (rest[0] && isFlag(rest[0])) return { args: [], verdict: network("may download packages before running", FAMILY.packages) };
    return rest[0] ? { command: rest[0], args: rest.slice(1) } : { args: [], verdict: review() };
  }
  if (base === "bundle" && args[0] === "exec") return after(1);
  if (base === "dotenv") { const index = args.indexOf("--"); return index >= 0 && args[index + 1] ? after(index + 1) : null; }
  if (base === "corepack" && args[0] && NODE_MANAGERS.has(args[0])) return after(0);
  if (base === "conda" && args[0] === "run") { const at = args.indexOf("-n"); return after(at >= 0 ? at + 2 : 1); }
  return null;
}

function shellLine(base: string, args: string[]): { text: string; dialect: ShellDialect } | null {
  if (POSIX_SHELLS.has(base)) {
    const flag = args.findIndex((arg) => /^-[a-z]*c$/.test(arg));
    if (flag < 0 || args.slice(0, flag).some((arg) => !/^-[a-z]+$|^--(?:login|norc|noprofile)$|^pipefail$/.test(arg))) return null;
    return { text: args[flag + 1] ?? "", dialect: "posix" };
  }
  if (base === "cmd") {
    const flag = args.findIndex((arg) => /^\/[ck]$/i.test(arg));
    return flag < 0 ? null : { text: args.slice(flag + 1).join(" "), dialect: "cmd" };
  }
  if (base === "powershell" || base === "pwsh") {
    const flag = args.findIndex((arg) => /^-(?:c|command)$/i.test(arg));
    return flag < 0 ? null : { text: args.slice(flag + 1).join(" "), dialect: "powershell" };
  }
  return null;
}

function assessLine(text: string, dialect: ShellDialect, shell: string, args: string[], ctx: Context): CommandPart[] {
  const opaque = (effect: string, level: CommandLevel = "review"): CommandPart => ({
    base: shell, args, cwd: ctx.cwd, level, tier: level === "irreversible" ? "destructive" : "write", family: FAMILY.shell, effect, spellings: [],
  });
  const parsed = parseShellLine(text, { dialect, cwd: ctx.cwd, workspaceRoot: ctx.root, platform: ctx.platform });
  if (parsed.opaque) {
    return [RAW_PUBLISH.test(text) ? opaque(PUBLISHES, "irreversible")
      : RAW_LOSS.test(text) ? opaque(LOCAL_LOSS, "irreversible")
        : opaque("runs a shell script that may execute nested command code")];
  }
  if (parsed.commands.length === 0) return [{ ...opaque("does nothing"), level: "read", tier: "read" }];
  return parsed.commands.flatMap((command) => {
    const local: Context = { ...ctx, cwd: command.cwd };
    let parts = assess(command.words[0]!, command.words.slice(1), local);
    const least = (effect: string, noRule = false): void => {
      parts = parts.map((entry) => ({
        ...entry, level: LEVELS.indexOf(entry.level) < 3 ? "review" : entry.level, effect: entry.effect ?? effect, ...(noRule ? { noRule: true as const } : {}),
      }));
    };
    if (Object.keys(command.env).some((name) => LOADER_VARIABLES.test(name))) least("changes which code the program loads", true);
    for (const target of command.writes) {
      const relative = relativeTo(local, target).replace(/\\/g, "/");
      if (isGuarded(relative)) least(`writes ${relative}, which can change what runs later`, true);
      else if (path.isAbsolute(relative) || relative.startsWith("..") || !(/\.(?:log|out|tmp)$/i.test(relative) || relative.startsWith(`${SCRATCH}/`))) least(`writes ${relative}`);
    }
    // Paths the shell opens itself still count as places the command reaches.
    const touched = [...command.writes, ...command.reads];
    if (touched.length) parts = [...parts, { base: "cat", args: touched, cwd: command.cwd, level: "read", tier: "read", family: FAMILY.shell, spellings: [] }];
    return parts;
  });
}

function assessInterpreter(base: string, args: string[], ctx: Context): Verdict {
  if ((base === "python" || base === "python3" || base === "py") && args[0] === "-m") {
    const tool = args[1] ?? "";
    if (tool === "pip" || tool === "pip3") return assessPackages("pip", args.slice(2)) ?? review();
    if (tool === "unittest" || tool === "compileall" || tool === "doctest") return routine();
    if (CHECK_TOOLS.has(tool) || CHECK_SUBCOMMANDS[tool]) return judge(tool, args.slice(2), ctx);
    if (tool === "venv" || tool === "virtualenv") return { level: "local", tier: "write" };
    return review({ family: FAMILY.scripts });
  }
  if (base === "node" && args[0] === "--test") return checkTool(args);
  if ((base === "deno" || base === "bun") && args[0] === "run") return assessInterpreter(base, args.slice(1), ctx);
  // Its first argument that is not an option is the script, unless an option takes the code itself.
  const script = args[0] && !isFlag(args[0]) ? args[0] : /^(?:-u|-B|--no-warnings|--enable-source-maps|-X|-NoProfile|-File|-f)$/i.test(args[0] ?? "") ? args.slice(1).find((arg) => !isFlag(arg) && arg !== "Bypass") : undefined;
  if (!script) return review({ family: FAMILY.scripts, effect: "runs project code" });
  const absolute = path.resolve(ctx.cwd, script);
  const file = path.basename(script).replace(/\.\w+$/, "");
  const purpose = namedFor(file);
  if (purpose === "publish") return irreversible(PUBLISHES);
  const known = !!ctx.root && isWithinWorkspace(ctx.root, absolute) && fs.existsSync(absolute);
  return known && purpose === "check" ? routine() : review({ family: FAMILY.scripts, effect: "runs project code" });
}

/** A program the project brings with it: `node_modules/.bin/vitest`, `./gradlew`. */
function projectExecutable(command: string, ctx: Context): string | null {
  if (!ctx.root) return null;
  const absolute = path.resolve(ctx.cwd, command);
  if (!isWithinWorkspace(ctx.root, absolute)) return null;
  const base = normalizeCommandName(command);
  const inBin = path.basename(path.dirname(absolute)) === ".bin" && path.basename(path.dirname(path.dirname(absolute))) === "node_modules";
  if (!inBin && base !== "gradlew" && base !== "mvnw") return null;
  return [absolute, `${absolute}.cmd`, `${absolute}.bat`].some((file) => fs.existsSync(file)) ? base : null;
}

// ── Deleting ─────────────────────────────────────────────────────────────────

function assessDelete(args: string[], ctx: Context): Verdict {
  const targets = args.filter((arg) => !isFlag(arg) && !/^\/[a-z]$/i.test(arg));
  const inScratch = (target: string): boolean => relativeTo(ctx, target).replace(/\\/g, "/").startsWith(`${SCRATCH}/`);
  if (targets.length > 0 && targets.every(inScratch)) return { level: "local", tier: "write" };
  if (targets.length > 0 && targets.every((target) => inScratch(target) || isGenerated(target, ctx))) {
    return review({ family: FAMILY.cleanup, effect: "deletes files a build makes again" });
  }
  return irreversible("permanently deletes files");
}

function isGenerated(target: string, ctx: Context): boolean {
  if (!ctx.root) return false;
  const absolute = path.resolve(ctx.cwd, target);
  if (absolute === ctx.root || !isWithinWorkspace(ctx.root, absolute)) return false;
  const segments = path.relative(ctx.root, absolute).split(/[\\/]/);
  const name = segments.find((segment) => GENERATED_DIRS.has(segment.toLowerCase()));
  if (!name) return false;
  return [ctx.root, ctx.cwd, path.dirname(absolute)].some((dir) => {
    let text: string;
    try { text = fs.readFileSync(path.join(dir, ".gitignore"), "utf8"); } catch { return false; }
    return text.split(/\r?\n/).some((line) => line.trim().replace(/^(?:\*\*)?\//, "").replace(/\/(?:\*+)?$/, "") === name);
  });
}

// ── git and its hosts ────────────────────────────────────────────────────────

/** `-c` settings that only change how output looks or who a commit is by. */
const QUIET_CONFIG = /^(?:color\.|user\.(?:name|email)=|core\.(?:quotepath|autocrlf|pager=(?:cat)?$)|advice\.|commit\.gpgsign=false|log\.|diff\.(?:renames|mnemonicprefix|noprefix)|init\.defaultbranch)/i;
const GIT_READS = words("status log diff show blame ls-files ls-tree rev-parse describe shortlog cat-file merge-base rev-list name-rev for-each-ref show-ref count-objects check-ignore check-attr diff-tree diff-index diff-files whatchanged version help var");

function assessGit(all: string[], ctx: Context): Verdict {
  let index = 0;
  let configured = false;
  let dir = ctx.cwd;
  for (; index < all.length && isFlag(all[index]!); index += 1) {
    const flag = all[index]!;
    if (flag === "-C") { dir = path.resolve(dir, all[index + 1] ?? "."); index += 1; }
    else if (flag === "-c") { configured ||= !QUIET_CONFIG.test(all[index + 1] ?? ""); index += 1; }
    else if (flag === "--no-pager" || flag === "-P" || flag === "--no-optional-locks") continue;
    else { configured = true; if (["--git-dir", "--work-tree", "--config-env", "--namespace"].includes(flag)) index += 1; }
  }
  const sub = all[index] ?? "";
  const args = all.slice(index + 1);
  const verdict = gitSubcommand(sub, args, { ...ctx, cwd: dir });
  const spellings = [["git", sub, ...args]];
  // A setting given on the command line can name a program for git to run.
  if (configured && verdict.level !== "irreversible") {
    return { ...review({ tier: verdict.tier, family: FAMILY.git, effect: "overrides git settings, which can run other programs", noRule: true }), spellings };
  }
  return { ...verdict, family: verdict.family ?? (verdict.tier === "network" ? FAMILY.gitRemote : FAMILY.git), spellings };
}

const has = (args: readonly string[], ...flags: string[]): boolean => args.some((arg) => flags.includes(arg) || flags.some((flag) => flag.startsWith("--") && arg.startsWith(`${flag}=`)));
/** A one-letter flag, alone or inside a cluster (`-fd`). */
const letter = (args: readonly string[], ...letters: string[]): boolean => args.some((arg) => /^-[A-Za-z]+$/.test(arg) && letters.some((one) => arg.includes(one)));

function gitSubcommand(sub: string, args: string[], ctx: Context): Verdict {
  const plain = args.filter((arg) => !isFlag(arg));
  const exists = (arg: string): boolean => arg === "." || fs.existsSync(path.resolve(ctx.cwd, arg));
  switch (sub) {
    case "": return read();
    case "grep": return letter(args, "O") || has(args, "--open-files-in-pager") ? review({ noRule: true }) : read();
    case "config": return has(args, "--get", "--list", "--get-all", "--get-regexp", "--show-origin") || letter(args, "l") || args[0] === "get" || args[0] === "list" ? read() : review({ effect: "changes git settings, which can run other programs", noRule: true });
    case "push": {
      if (has(args, "--force", "--force-with-lease", "--force-if-includes", "--mirror", "--prune") || letter(args, "f") || plain.some((arg) => arg.startsWith("+"))) return irreversible("force-pushes, overwriting history on the remote");
      if (has(args, "--delete") || letter(args, "d") || plain.some((arg) => arg.startsWith(":"))) return irreversible("deletes a branch or tag on the remote");
      return network("pushes local commits to the remote");
    }
    case "fetch": return network("downloads commits from the remote");
    case "pull": return network("fetches and merges remote changes");
    case "clone": return network("clones a remote repository");
    case "ls-remote": return network("lists the remote's branches");
    case "submodule": return args[0] === "status" || !args[0] ? read() : args[0] === "deinit" ? irreversible("removes a submodule's working files") : network("downloads submodules");
    case "remote": return !args[0] || ["-v", "--verbose", "show", "get-url"].includes(args[0]) ? read() : review({ effect: "changes where git pushes and pulls" });
    case "reset": return has(args, "--hard", "--merge", "--keep") ? irreversible("discards uncommitted changes") : review();
    case "clean": return has(args, "--dry-run") || letter(args, "n") ? read() : irreversible("permanently deletes untracked files");
    case "restore": return (has(args, "--staged") || letter(args, "S")) && !has(args, "--worktree") && !letter(args, "W") ? routine() : irreversible("discards uncommitted changes");
    case "checkout":
      if (letter(args, "f") || has(args, "--force")) return irreversible("discards uncommitted changes");
      if (letter(args, "B")) return irreversible("replaces an existing branch");
      if (letter(args, "b") || has(args, "--orphan", "--track") || letter(args, "t")) return routine();
      // `git checkout <file>` throws edits away; `git checkout <branch>` refuses to.
      return args.includes("--") || plain.length !== 1 || exists(plain[0]!) ? irreversible("discards uncommitted changes") : routine();
    case "switch": return letter(args, "f", "C") || has(args, "--force", "--discard-changes", "--force-create") ? irreversible("discards uncommitted changes or replaces a branch") : routine();
    case "branch":
      if (letter(args, "D", "M", "C") || ((letter(args, "d") || has(args, "--delete")) && (letter(args, "f") || has(args, "--force")))) return irreversible("deletes or replaces a branch, including commits not merged elsewhere");
      if (letter(args, "d", "m", "c", "f", "u") || has(args, "--delete", "--move", "--copy", "--force", "--set-upstream-to", "--unset-upstream", "--edit-description")) return review();
      return plain.length === 0 || has(args, "--list", "--contains", "--no-contains", "--merged", "--no-merged", "--show-current", "--points-at") ? read() : routine();
    case "tag":
      if (letter(args, "d", "f") || has(args, "--delete", "--force")) return irreversible("deletes or moves a tag");
      return plain.length === 0 || letter(args, "l", "n") || has(args, "--list", "--contains", "--points-at") ? read() : review();
    case "stash": {
      const action = args[0] ?? "push";
      if (action === "list" || action === "show") return read();
      if (action === "drop" || action === "clear") return irreversible("permanently deletes stashed changes");
      return routine();
    }
    case "add": case "commit": return routine();
    case "worktree": return args[0] === "list" ? read() : args[0] === "remove" && (letter(args, "f") || has(args, "--force")) ? irreversible("deletes a working copy with uncommitted changes") : review();
    case "reflog": return !args[0] || args[0] === "show" ? read() : irreversible("deletes the history git uses to undo mistakes");
    case "update-ref": return irreversible("rewrites a reference directly");
    case "filter-branch": case "filter-repo": return irreversible("rewrites the repository's history");
    case "gc": return has(args, "--prune") ? irreversible("deletes commits nothing points to") : review();
    case "prune": return irreversible("deletes commits nothing points to");
    case "rm": return letter(args, "f") || has(args, "--force") ? irreversible("deletes files with uncommitted changes") : review();
    case "notes": case "bisect": return ["list", "show", "log"].includes(args[0] ?? "") ? read() : review();
    case "symbolic-ref": return plain.length === 1 ? read() : review();
    default:
      if (GIT_READS.has(sub)) return has(args, "--output", "--ext-diff") ? review({ noRule: true }) : read();
      return review();
  }
}

function assessGitHub(args: string[]): Verdict {
  const [area = "", action = ""] = args.filter((arg) => !isFlag(arg));
  const family: CommandFamily = { id: "code-host", label: "GitHub and GitLab lookups" };
  if (area === "api") {
    const method = /(?:-X|--method)[ =]?\s*(\w+)/.exec(args.join(" "))?.[1]?.toUpperCase();
    const sends = args.some((arg) => /^(?:-f|-F|--field|--raw-field|--input)/.test(arg));
    return (method && method !== "GET") || (!method && sends) ? irreversible("changes something on the code host") : network("reads from the code host", family);
  }
  if (!area || ["status", "help", "version", "search", "browse"].includes(area)) return network("reads from the code host", family);
  if (/^(?:view|list|status|diff|checks|watch|download|checkout|clone|get|show)$/.test(action)) return network("reads from the code host", family);
  if (area === "auth") return review({ noRule: true, effect: "changes how you are signed in" });
  if ((area === "pr" || area === "mr" || area === "issue") && /^(?:create|comment|edit|ready|note|update)$/.test(action)) return network("posts to the code host");
  return irreversible("changes something on the code host");
}

// ── Infrastructure ───────────────────────────────────────────────────────────

function assessTerraform(args: string[]): Verdict {
  const action = firstWord(args);
  if (["fmt", "validate"].includes(action)) return routine();
  if (["plan", "init", "show", "output", "providers", "graph", "version", "get"].includes(action)) return network("contacts your infrastructure provider");
  return irreversible("changes real infrastructure");
}

function assessCluster(base: string, args: string[]): Verdict {
  const action = firstWord(args);
  const reads = base === "helm" ? words("list ls get status history show search template lint version env") : words("get describe logs top explain version config api-resources api-versions cluster-info diff wait events");
  if (base === "helm" && (action === "lint" || action === "template")) return routine();
  if (action === "config") return /^(?:view|get-contexts|current-context)$/.test(args[args.indexOf("config") + 1] ?? "") ? read() : irreversible("changes which cluster commands act on");
  return reads.has(action) ? network("reads from the cluster") : irreversible("changes a running cluster");
}

function assessContainers(base: string, args: string[]): Verdict {
  const [first = "", second = ""] = args.filter((arg) => !isFlag(arg));
  const area = base === "docker-compose" ? "compose" : first;
  const action = area === "compose" && base === "docker-compose" ? first : second;
  if (area === "compose") {
    if (action === "down" || action === "rm") return letter(args, "v") || has(args, "--volumes", "--rmi") ? irreversible("deletes containers and their data") : review();
    if (action === "push") return irreversible(PUBLISHES);
    return ["ps", "logs", "config", "ls", "images", "top", "version"].includes(action) ? read() : review();
  }
  if (["rm", "rmi", "prune"].includes(first) || (["system", "volume", "image", "container", "network", "builder"].includes(first) && ["rm", "prune", "remove"].includes(second))) return irreversible("deletes containers, images or volumes");
  if (first === "push" || second === "push") return irreversible(PUBLISHES);
  if (["ps", "images", "logs", "inspect", "version", "info", "top", "stats", "port", "history", "diff"].includes(first) || ["ls", "inspect", "df"].includes(second)) return read();
  if (first === "pull" || first === "login" || second === "pull") return network("contacts a container registry");
  return review();
}

// ── Packages ─────────────────────────────────────────────────────────────────

const PACKAGE_COMMANDS: Record<string, { change: Set<string>; publish?: Set<string>; read?: Set<string> }> = {
  pip: { change: words("install uninstall download wheel"), read: words("list show freeze check") },
  pip3: { change: words("install uninstall download wheel"), read: words("list show freeze check") },
  pipx: { change: words("install uninstall upgrade run inject"), read: words("list") },
  poetry: { change: words("add install update remove lock sync"), publish: words("publish"), read: words("show check version env") },
  uv: { change: words("add remove sync lock pip tool venv python"), publish: words("publish"), read: words("tree version") },
  pipenv: { change: words("install uninstall update sync lock"), read: words("graph check") },
  conda: { change: words("install remove update create env"), read: words("list info") },
  cargo: { change: words("add remove install uninstall update fetch vendor"), publish: words("publish yank owner"), read: words("tree metadata search locate-project") },
  go: { change: words("get install mod work"), read: words("env version doc list") },
  dotnet: { change: words("restore add remove tool workload"), publish: words("nuget"), read: words("--info --list-sdks list") },
  gem: { change: words("install uninstall update"), publish: words("push yank owner"), read: words("list which env") },
  bundle: { change: words("install update add remove"), read: words("list show check outdated") },
  composer: { change: words("install update require remove"), read: words("show outdated validate") },
  rustup: { change: words("update install toolchain component target default"), read: words("show which") },
  brew: { change: words("install uninstall upgrade update tap"), read: words("list info") },
  apt: { change: words("install remove update upgrade") }, "apt-get": { change: words("install remove update upgrade") },
  winget: { change: words("install uninstall upgrade"), read: words("list show search") },
  choco: { change: words("install uninstall upgrade"), read: words("list") },
};

function assessPackages(base: string, args: string[]): Verdict | null {
  const table = PACKAGE_COMMANDS[base];
  if (!table) return null;
  const action = args.find((arg) => !isFlag(arg) || table.read?.has(arg)) ?? "";
  if (table.publish?.has(action)) return irreversible("publishes a package or changes the registry");
  if (table.read?.has(action)) return read();
  if (table.change.has(action) || (base === "bundle" && !action)) return network("installs or changes packages, which can run their code", FAMILY.packages);
  return null;
}

const NODE_VALUE_FLAGS = words("--prefix -C --dir --cwd -w --workspace --filter -F");
const NODE_READS = words("ls list ll la root prefix bin why explain help");
const NODE_LOOKUPS = words("view info show v outdated audit search whoami ping docs licenses");
const NODE_CHANGES = words("install i add ci in it cit update up upgrade remove rm uninstall un r dedupe rebuild link unlink prune import fetch patch patch-commit approve-builds");
const NODE_REGISTRY = words("publish unpublish deprecate undeprecate dist-tag owner access token team org hook profile star unstar adduser login logout stage");

function assessNodeManager(base: string, all: string[], ctx: Context, part: (verdict: Verdict, over?: Partial<CommandPart>) => CommandPart, inner: (parts: CommandPart[]) => CommandPart[]): CommandPart[] {
  const args: string[] = [];
  let cwd = ctx.cwd;
  let workspaces = false;
  let index = 0;
  for (; index < all.length && isFlag(all[index]!); index += 1) {
    const [flag = "", inline] = all[index]!.split("=", 2);
    if (["-r", "--recursive", "--workspaces", "-ws"].includes(flag)) workspaces = true;
    if (!NODE_VALUE_FLAGS.has(flag)) continue;
    const value = inline ?? all[index += 1] ?? "";
    if (["--prefix", "-C", "--dir", "--cwd"].includes(flag)) cwd = path.resolve(cwd, value); else workspaces = true;
  }
  args.push(...all.slice(index));
  const [first = "", ...rest] = args;
  const spell = (...own: string[]): Partial<CommandPart> => ({ spellings: [[base, ...own], [base, ...args]] });
  if (ctx.root && !isWithinWorkspace(ctx.root, cwd)) return [part(review({ effect: `works in ${cwd}, outside the project`, noRule: true }))];
  if (rest.some((arg) => /^(?:-w|--workspace|--workspaces|--filter|-ws)(?:=|$)/.test(arg))) workspaces = true;

  if (NODE_READS.has(first) || (first === "config" && rest[0] === "get") || (first === "pkg" && rest[0] === "get") || (first === "version" && rest.length === 0)) return [part(read())];
  if (first === "audit" && (rest.includes("fix") || rest.includes("--fix"))) return [part(network("installs or changes packages, which can run their code", FAMILY.packages), spell("audit", "fix"))];
  if (NODE_LOOKUPS.has(first)) return [part(routine("network"))];
  if (NODE_REGISTRY.has(first)) return [part(irreversible("publishes a package or changes the registry"))];
  if (NODE_CHANGES.has(first) || (base === "yarn" && !first) || (base === "bun" && first === "pm")) {
    return [part(network("installs or changes packages, which can run their code", FAMILY.packages), spell(first === "i" ? "install" : first))];
  }
  if (first === "init" || first === "create" || first === "dlx" || first === "x") {
    const target = rest.find((arg) => !isFlag(arg));
    return [part(target ? network(`downloads and runs the npm package ${target}`, { id: `download:${target}`, label: `the npm package ${target}` }) : review(), spell(first))];
  }
  if (first === "exec") return assessPackageRunner(rest, { ...ctx, cwd }, part, inner);

  const named = first === "run" || first === "run-script" || first === "rum" ? rest.find((arg) => !isFlag(arg))
    : ["test", "t", "tst"].includes(first) ? "test" : ["start", "stop", "restart"].includes(first) ? first : undefined;
  if (first.startsWith("run") && !named) return [part(read())]; // lists the scripts
  const scripts = workspaces ? undefined : packageScripts(cwd, ctx.root);
  if (named) return [part(assessScript(named, scripts, { ...ctx, cwd }), spell("run", named))];
  if (base !== "npm") {
    // pnpm, yarn and bun run a script by its bare name, or failing that a local tool.
    if (scripts?.[first]) return [part(assessScript(first, scripts, { ...ctx, cwd }), spell("run", first))];
    if (base === "bun" && /\.[cm]?[jt]sx?$/.test(first)) return [part(judge("node", args, { ...ctx, cwd }))];
    if (first === "test" || findLocalBin(first, cwd, ctx.root)) return inner(assess(first, rest, { ...ctx, cwd, depth: ctx.depth + 1 }));
  }
  return [part(review())];
}

function packageScripts(cwd: string, root: string | undefined): Record<string, string> | undefined {
  for (const dir of upwards(cwd, root)) {
    let text: string;
    try { text = fs.readFileSync(path.join(dir, "package.json"), "utf8"); } catch { continue; }
    try {
      const scripts = (JSON.parse(text) as { scripts?: unknown }).scripts;
      return scripts && typeof scripts === "object" ? scripts as Record<string, string> : {};
    } catch { return undefined; }
  }
  return undefined;
}

function* upwards(from: string, root: string | undefined): Generator<string> {
  if (!root) return;
  for (let dir = from; isWithinWorkspace(root, dir); dir = path.dirname(dir)) {
    yield dir;
    if (path.dirname(dir) === dir) return;
  }
}

/** A package.json script, by its name and by what it says it runs. */
function assessScript(name: string, scripts: Record<string, string> | undefined, ctx: Context): Verdict {
  const purpose = namedFor(name);
  if (purpose === "publish") return irreversible(PUBLISHES);
  const bodies = scripts ? [`pre${name}`, name, `post${name}`].map((key) => scripts[key]).filter((body): body is string => typeof body === "string") : [];
  const parts = bodies.flatMap((body) => assessLine(body, "posix", "sh", [body], { ...ctx, depth: ctx.depth + 1 }));
  // Deleting local files is the script's own business; reaching outside this machine is not.
  const leaves = parts.find((part) => part.level === "irreversible" && !DELETERS.has(part.base) && part.effect !== LOCAL_LOSS);
  if (leaves) return irreversible(leaves.effect!);
  if (purpose === "check") return routine();
  return parts.length > 0 && parts.every((part) => part.level === "read" || part.level === "local" || part.level === "routine")
    ? routine() : review({ family: FAMILY.scripts, effect: "runs a package.json script" });
}

function findLocalBin(tool: string, cwd: string, root: string | undefined): boolean {
  if (!/^[\w@.-]+(?:\/[\w.-]+)?$/.test(tool)) return false;
  for (const dir of upwards(cwd, root)) {
    const bin = path.join(dir, "node_modules", ".bin", tool);
    if (fs.existsSync(bin) || fs.existsSync(`${bin}.cmd`)) return true;
  }
  return false;
}

/** `npx <tool>`: a tool already in the project is that tool; anything else is a download. */
function assessPackageRunner(args: string[], ctx: Context, part: (verdict: Verdict, over?: Partial<CommandPart>) => CommandPart, inner: (parts: CommandPart[]) => CommandPart[]): CommandPart[] {
  let index = 0;
  let offline = false;
  let fetches: string | undefined;
  for (; index < args.length && isFlag(args[index]!); index += 1) {
    const flag = args[index]!;
    if (flag === "--") { index += 1; break; }
    if (flag === "--no-install" || flag === "--no") offline = true;
    if (flag === "-p" || flag === "--package") { index += 1; fetches = args[index]; }
    else if (flag.startsWith("--package=")) fetches = flag.slice("--package=".length);
  }
  const tool = args[index] ?? "";
  if (!tool) return [part(review())];
  const rest = args.slice(index + 1);
  if (!fetches && (offline || findLocalBin(tool, ctx.cwd, ctx.root))) return inner(assess(tool, rest, { ...ctx, depth: ctx.depth + 1 }));
  const name = fetches ?? tool;
  const known = judge(normalizeCommandName(tool.replace(/(.)@[^/]*$/, "$1")), rest, ctx);
  if (known.level === "irreversible") return [part(known)];
  return [part(network(`downloads and runs the npm package ${name}`, { id: `download:${name}`, label: `the npm package ${name}` }), { spellings: [["npx", tool, ...rest], ["npx", ...args]] })];
}

// ── Rules ────────────────────────────────────────────────────────────────────

/** Programs whose first argument is a command of its own, so a rule names both. */
const HAS_SUBCOMMANDS = words("git gh glab docker docker-compose podman kubectl helm terraform cargo go dotnet pip pip3 poetry uv pipenv conda gem bundle composer npm pnpm yarn bun make just task rake gradle gradlew mvn mvnw flutter dart mix deno npx turbo nx prisma");

/** One "always allow" entry: a program, or a program and its leading arguments (`git push`). */
export function normalizeCommandRule(rule: string): string {
  const [first = "", ...rest] = String(rule ?? "").trim().split(/\s+/);
  if (!first) return "";
  return [hasExecutablePath(first) ? first.replace(/\\/g, "/") : normalizeCommandName(first), ...rest].join(" ");
}

export function ruleCovers(rules: readonly string[], part: CommandPart): boolean {
  if (part.noRule || part.level === "irreversible") return false;
  return rules.some((entry) => {
    const rule = normalizeCommandRule(entry).split(" ").filter(Boolean);
    return rule.length > 0 && part.spellings.some((spelling) => rule.length <= spelling.length
      && rule.every((word, at) => (at === 0 ? word.toLowerCase() === spelling[0]!.toLowerCase() : word === spelling[at])));
  });
}

/** The narrowest rule worth offering for this command, or undefined when none can cover it. */
export function suggestRule(assessment: CommandAssessment): string | undefined {
  if (assessment.level === "routine") return PROJECT_ROUTINE_RULE;
  if (assessment.level !== "review") return undefined;
  const asking = assessment.parts.filter((part) => part.level === "review" || part.level === "routine");
  const part = asking[0];
  if (asking.length !== 1 || !part || part.noRule || part.spellings.length === 0) return undefined;
  const [program = "", ...rest] = part.spellings[0]!;
  const plain = (word: string | undefined): word is string => !!word && !isFlag(word) && !/\s/.test(word);
  if (NODE_MANAGERS.has(program) && rest[0] === "run" && plain(rest[1])) return `${program} run ${rest[1]}`;
  if ((program === "docker" || program === "podman") && rest[0] === "compose" && plain(rest[1])) return `${program} compose ${rest[1]}`;
  if ((INTERPRETERS.has(program) || POSIX_SHELLS.has(program) || HAS_SUBCOMMANDS.has(program)) && plain(rest[0])) return `${program} ${rest[0]}`;
  return /\s/.test(program) ? undefined : program;
}
