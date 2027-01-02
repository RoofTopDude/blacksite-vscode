import path from "path";
import { godot } from "./godot.js";
import type { ProjectInfo, ProjectKind } from "./kind.js";

export type { KindCheck, ProjectInfo, ProjectKind, RunScope } from "./kind.js";

export const PROJECT_KINDS: readonly ProjectKind[] = [godot];

/** The kind of project a folder is, if it is one Blacksite knows more about. */
export function projectKindOf(folder: string): { kind: ProjectKind; info: ProjectInfo } | undefined {
  for (const kind of PROJECT_KINDS) {
    const info = kind.recognise(folder);
    if (info) return { kind, info };
  }
  return undefined;
}

/** A line a shell was given, as the commands in it: words without their quotes. */
export function commandWords(command: string, args: readonly string[] = []): string[][] {
  if (!/^(?:bash|sh|zsh|cmd|pwsh|powershell)(?:\.exe)?$/i.test(command.trim().replace(/\\/g, "/").split("/").pop() ?? "")) return [[command, ...args]];
  const flag = args.findIndex((arg) => /^(?:-[a-z]*c|\/c|\/k|-command)$/i.test(arg));
  if (flag < 0) return [[command, ...args]];
  return args.slice(flag + 1).join(" ").split(/&&|\|\||[;|\n]/)
    .map((part) => (part.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map((word) => word.replace(/^(["'])(.*)\1$/, "$2")).filter((word) => word !== "&"))
    .filter((words) => words.length > 0);
}

export interface KindRun { kind: ProjectKind; args: string[] }

/** The first of a known kind's programs that a command runs, directly or through a shell. */
export function kindRunBy(command: string, args: readonly string[] = []): KindRun | undefined {
  for (const [program = "", ...rest] of commandWords(command, args)) {
    const kind = PROJECT_KINDS.find((candidate) => candidate.isProgram(program));
    if (kind) return { kind, args: rest };
  }
  return undefined;
}

/** What a run printed that means it failed, whatever it reported, and why that may not count. */
export function printedProblems(command: string, args: readonly string[], cwd: string, output: string): { problems?: string[]; doubt?: string } {
  const run = kindRunBy(command, args);
  const problems = run?.kind.problems(output) ?? [];
  if (!run || !problems.length) return {};
  const doubt = run.kind.doubt?.(run.args, problems, path.resolve(cwd, run.kind.folderOf(run.args) ?? "."));
  return { problems: problems.slice(0, 12), ...(doubt ? { doubt } : {}) };
}
