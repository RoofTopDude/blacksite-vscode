import * as path from "node:path";
import { commandWords, kindRunBy, projectKindOf, type ProjectInfo, type ProjectKind } from "@blacksite/local-runtime";
import { isVerificationCommand, programName } from "./agent/verification-commands.js";
import { nearestProject } from "./agent/project-checks.js";
import { redactSecretsInText } from "./shared/redaction.js";

/* How each project in the workspace has been run, checked and built, kept from results.
 *
 * Without it every new chat finds out again where the program is and how to start it, and repeats
 * the mistakes the last one got past. The harness writes the list, so it does not depend on the
 * agent deciding to take a note. These are facts to read: nothing here is ever run by itself. */

export type CommandPurpose = "run" | "check" | "build";

export interface ProjectCommand {
  /** Workspace-relative project folder, "" for the workspace itself. */
  project: string;
  purpose: CommandPurpose;
  /** As it was given: the program first. */
  words: string[];
  /** Folder it ran in, workspace-relative. */
  cwd: string;
  /** Kept running with process_start rather than waited for. */
  process?: boolean;
  worked: number;
  last: string;
  /** Why it is no longer believed to work. */
  broken?: string;
}

/** Somewhere to keep the list: the workspace's own storage, since programs are in different places on each machine. */
export interface CommandStore { read(): ProjectCommand[]; write(commands: ProjectCommand[]): void }

export interface CommandRun {
  command: string;
  args: string[];
  cwd?: string;
  process?: boolean;
  exitCode?: number | null;
  /** It never started, or was stopped before it finished. */
  failed?: boolean;
  problems?: string[];
}

const MAX_KEPT = 60;
const MAX_SHOWN = 8;
const MAX_LINE = 300;
const BUILD_WORD = /^(?:build|export|package|pack|bundle|dist|publish|compile|--export(?:-\w+)?|--build-solutions)(?:[:_-].*)?$/i;
/** Looking around is not how a project is used. */
const ASIDE = new Set(["ls", "dir", "cat", "type", "git", "gh", "rg", "grep", "find", "findstr", "where", "which", "echo", "cd", "pwd", "curl", "tasklist", "ps", "taskkill", "kill", "get-childitem", "get-content", "select-string", "test-path", "get-process", "stop-process", "start-sleep"]);
/** Values that change from one run to the next: a log file, a seed, a number of frames. */
const VARIES = /^(?:\d[\d.,x]*|.*\d{4,}.*)$/;

export const commandLine = (words: readonly string[]): string => words.map((word) => (/\s/.test(word) ? `"${word}"` : word)).join(" ");

function purposeOf(run: CommandRun): CommandPurpose | undefined {
  const kind = kindRunBy(run.command, run.args);
  if (kind?.kind.checks(kind.args)) return "check";
  const words = commandWords(run.command, run.args);
  if (words.every(([program = ""]) => ASIDE.has(programName(program)))) return undefined;
  if (words.some((part) => part.slice(1, 4).some((word) => BUILD_WORD.test(word)))) return "build";
  if (isVerificationCommand(run.command, run.args)) return "check";
  return run.process || kind ? "run" : undefined;
}

/** A secret in a command would otherwise be kept and sent to the model in every later chat. */
function holdsSecret(words: readonly string[]): boolean {
  const line = commandLine(words);
  return redactSecretsInText(line) !== line || words.some((word) => /(?:token|secret|passw|api[-_]?key|credential|authorization)/i.test(word));
}

const sameUse = (a: ProjectCommand, b: ProjectCommand): boolean => a.project === b.project && a.purpose === b.purpose
  && programName(a.words[0]!) === programName(b.words[0]!) && !!a.process === !!b.process;
const shape = (words: readonly string[]): string => words.slice(1).filter((word) => !VARIES.test(word)).join("\u0000");

export class ProjectCommands {
  constructor(private readonly workspaceRoot: string, private readonly store: CommandStore, private readonly now: () => Date = () => new Date()) {}

  /** Learns from a command that has run. */
  record(run: CommandRun): void {
    const purpose = purposeOf(run);
    const words = [run.command, ...run.args];
    if (!purpose || commandLine(words).length > MAX_LINE || holdsSecret(words)) return;
    const folder = path.resolve(this.workspaceRoot, run.cwd ?? "");
    const kind = kindRunBy(run.command, run.args);
    const entry: ProjectCommand = {
      project: nearestProject(this.workspaceRoot, path.resolve(folder, kind?.kind.folderOf(kind.args) ?? ".")),
      purpose, words, cwd: this.relative(folder), ...(run.process ? { process: true } : {}), worked: 1, last: this.now().toISOString(),
    };
    const kept = this.store.read();
    const known = kept.find((other) => sameUse(other, entry) && other.cwd === entry.cwd && shape(other.words) === shape(words));
    // A check that finds something wrong has still worked as a check.
    const why = run.failed ? "it did not run to its end" : purpose === "check" ? undefined
      : run.exitCode ? `it exited with code ${run.exitCode}` : run.problems?.length ? `it printed ${run.problems[0]!.slice(0, 120)}` : undefined;
    if (why) {
      if (known && !known.broken) this.store.write(kept.map((other) => (other === known ? { ...known, broken: why, last: entry.last } : other)));
      return;
    }
    // The newest spelling stands, and takes the place of ones for the same use that stopped working.
    const rest = kept.filter((other) => other !== known && !(other.broken && sameUse(other, entry)));
    this.store.write([{ ...entry, worked: (known?.worked ?? 0) + 1 }, ...rest].slice(0, MAX_KEPT));
  }

  /** Marks a command as not doing what it was for, though it seemed to. Returns whether it was known. */
  correct(command: string, why: string): boolean {
    const wanted = command.replace(/["'`]/g, "").trim();
    const kept = this.store.read();
    const found = kept.find((entry) => commandLine(entry.words).replace(/"/g, "") === wanted);
    if (!found) return false;
    this.store.write(kept.map((entry) => (entry === found ? { ...entry, broken: why.trim().slice(0, 200) || "it did not do what was wanted" } : entry)));
    return true;
  }

  /** Where a kind of project's program last ran from. */
  program(kindId: string): string | undefined {
    for (const entry of this.store.read()) {
      for (const [program = ""] of commandWords(entry.words[0]!, entry.words.slice(1))) {
        if (path.isAbsolute(program) && kindRunBy(program)?.kind.id === kindId) return program;
      }
    }
    return undefined;
  }

  /** The projects last worked on by command, so a game in a subfolder counts before any of its files is open. */
  recentProjects(): string[] {
    return [...new Set(this.store.read().slice(0, 3).map((entry) => entry.project))];
  }

  /** The list for the agent: the projects being worked on first, then the most recently used. */
  describe(projects: readonly string[]): string {
    const kept = this.store.read();
    const inPlay = new Set(["", ...projects]);
    if (!kept.some((entry) => inPlay.has(entry.project)) && kept[0]) inPlay.add(kept[0].project);
    const shown = kept.filter((entry) => inPlay.has(entry.project)).sort((a, b) => Number(!!a.broken) - Number(!!b.broken)).slice(0, MAX_SHOWN);
    return shown.map((entry) => {
      const where = entry.cwd ? ` in ${entry.cwd}` : "";
      const how = entry.process ? " (process_start)" : "";
      const state = entry.broken ? `did not work: ${entry.broken}` : `worked ${entry.worked === 1 ? "once" : `${entry.worked} times`}, last ${entry.last.slice(0, 10)}`;
      return `- ${entry.purpose}${entry.project ? ` ${entry.project}` : ""}: \`${commandLine(entry.words)}\`${where}${how}: ${state}`;
    }).join("\n");
  }

  private relative(folder: string): string {
    const inside = path.relative(this.workspaceRoot, folder).replace(/\\/g, "/");
    return inside.startsWith("..") ? folder : inside;
  }
}

/** Projects of a kind Blacksite knows more about, among these workspace-relative folders. */
export function knownProjects(workspaceRoot: string, folders: readonly string[]): Array<{ project: string; kind: ProjectKind; info: ProjectInfo }> {
  return [...new Set(folders)].flatMap((project) => {
    const found = projectKindOf(path.join(workspaceRoot, project));
    return found ? [{ project, ...found }] : [];
  });
}

/** What the agent should know about each kind of project in play, said once per kind. */
export function describeKinds(found: ReturnType<typeof knownProjects>, programOf: (kind: string) => string | undefined): string {
  return [...new Set(found.map(({ kind }) => kind))].map((kind) => {
    const projects = found.filter((entry) => entry.kind === kind);
    const names = projects.slice(0, 4).map(({ project, info }) => `${info.title ? `"${info.title}" ` : ""}in ${project || "the workspace root"}${info.version ? ` (${info.version})` : ""}`);
    return [`${kind.label} project ${names.join(", ")}:`, ...kind.guide(projects[0]!.info, programOf(kind.id)).map((line) => `  ${line}`)].join("\n");
  }).join("\n");
}
