import type { ProcessResult } from "../run-process.js";

/** A project of some kind, found in a folder. */
export interface ProjectInfo {
  /** Absolute. */
  folder: string;
  title?: string;
  /** Of the engine or toolchain the project asks for. */
  version?: string;
}

/** What running a kind's own program looked at. */
export interface RunScope {
  /** Files it looked at, relative to the project; without them it was the whole project. */
  files?: string[];
}

/** What a whole-project check found. */
export interface KindCheck {
  checked: number;
  failures: Array<{ test: string; message: string; location?: string }>;
  /** What passing does and does not show. */
  note: string;
}

/** Runs a program for a check, with the caller's limits on time and output. */
export type KindRunner = (program: string, args: string[]) => Promise<ProcessResult>;

/**
 * What Blacksite knows about one kind of project that its tools cannot work out for themselves: how
 * to recognise it, run it, check it, record it, and tell a failed run from a good one. Add a kind by
 * writing one of these and listing it in index.ts.
 */
export interface ProjectKind {
  readonly id: string;
  readonly label: string;
  recognise(folder: string): ProjectInfo | undefined;
  /** Whether a command, by its first word, is this kind's own program. */
  isProgram(command: string): boolean;
  /** The project folder a command of this kind names, relative to where it ran. */
  folderOf(args: readonly string[]): string | undefined;
  /** What a run with these arguments checked, or undefined when it was not a check. */
  checks(args: readonly string[]): RunScope | undefined;
  /** Failures a run printed. Some programs print them and still report success. */
  problems(output: string): string[];
  /** Why these failures say nothing about the code, when they do not. */
  doubt?(args: readonly string[], problems: readonly string[], folder: string): string | undefined;
  /** Where the program usually is on this machine, in the order to try. */
  programs(): string[];
  /** Checks a whole project. `run` starts the program. */
  check?(info: ProjectInfo, program: string, run: KindRunner, filter?: string): Promise<{ result: ProcessResult; report?: KindCheck }>;
  /** Facts for the agent about working on such a project here, one line each. */
  guide(info: ProjectInfo, program: string | undefined): string[];
}
