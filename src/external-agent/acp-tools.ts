/**
 * An ACP agent's tool calls in Blacksite's own terms: the tool name and input a row in the
 * transcript is drawn from, and the result it ends with. Agents fill in different amounts of
 * detail, so everything falls back: to the call's title, and to a plain "Antigravity" row.
 */

import * as os from "node:os";
import * as path from "node:path";
import { isPhysicallyWithinWorkspace, isWithinWorkspace } from "@blacksite/local-runtime";
import type { AcpToolCall, AcpToolContent } from "./acp-protocol.js";

/** The row for a call with no counterpart among Blacksite's tools. */
export const EXTERNAL_TOOL = "antigravity_tool";

/** Characters of one side of a diff kept in a row. */
const MAX_DIFF_CHARS = 20_000;
/** Characters of a tool's output kept. The agent has the whole of it; this copy is for reading. */
const MAX_OUTPUT_CHARS = 12_000;

type Input = Record<string, unknown>;

export interface ExternalToolRow {
  toolName: string;
  input: Input;
  /** False while the call has not yet said what it is about. */
  complete: boolean;
}

/** The call with an update applied: an update names only what changed. */
export function mergeToolCall(call: AcpToolCall | undefined, update: AcpToolCall): AcpToolCall {
  const merged: Record<string, unknown> = { ...call };
  for (const [key, value] of Object.entries(update)) if (value !== undefined && value !== null) merged[key] = value;
  return merged as unknown as AcpToolCall;
}

export function isFinished(call: AcpToolCall): boolean {
  return call.status === "completed" || call.status === "failed";
}

/** A path as the transcript shows it: relative to the workspace when it is inside it. */
export function workspacePath(target: string, workspaceRoot: string): string {
  const absolute = absolutePath(target, workspaceRoot);
  if (!isWithinWorkspace(workspaceRoot, absolute)) return absolute;
  return path.relative(workspaceRoot, absolute).replace(/\\/g, "/") || ".";
}

/** The paths a call names that lie outside every workspace folder, links followed. */
export function pathsOutside(call: AcpToolCall, workspaceRoots: readonly string[]): string[] {
  return callPaths(call).filter((target) => !workspaceRoots.some((root) => isPhysicallyWithinWorkspace(root, absolutePath(target, workspaceRoots[0]!))));
}

const EDITS: ReadonlySet<string> = new Set(["edit", "delete", "move"]);

/** Whether a call changes files itself, as opposed to running something that might. */
export function editsFiles(call: AcpToolCall): boolean {
  return EDITS.has(callKind(call));
}

/** Every file a call says it changes, in full: with several folders open, a shorter path could mean
 *  another file. */
export function changedFiles(call: AcpToolCall, workspaceRoot: string): string[] {
  if (!editsFiles(call)) return [];
  const files = new Map<string, string>();
  for (const target of filePaths(call)) {
    const file = absolutePath(target, workspaceRoot);
    const key = process.platform === "win32" || process.platform === "darwin" ? file.toLowerCase() : file;
    if (!files.has(key)) files.set(key, file);
  }
  return [...files.values()];
}

export function absolutePath(target: string, workspaceRoot: string): string {
  let file = target;
  if (/^file:\/\//i.test(target)) {
    try { file = decodeURIComponent(new URL(target).pathname); } catch { /* use it as given */ }
  }
  // "/C:/folder", as in a file address: on Windows the slash would make it a folder named "C:".
  if (process.platform === "win32" && /^\/[A-Za-z]:/.test(file)) file = file.slice(1);
  if (/^~(?=$|[\\/])/.test(file)) file = path.join(os.homedir(), file.slice(1));
  return path.resolve(workspaceRoot, file);
}

/** Every path a call names, where it runs included. */
export function callPaths(call: AcpToolCall): string[] {
  return [...new Set([...filePaths(call), ...strings(rawInput(call), CWD_KEYS)])];
}

function filePaths(call: AcpToolCall): string[] {
  const located = (call.locations ?? []).map((location) => location?.path).filter((value): value is string => typeof value === "string" && !!value.trim());
  return [...diffs(call).map((diff) => diff.path), ...located, ...strings(rawInput(call), [...PATH_KEYS, ...SOURCE_KEYS, ...DESTINATION_KEYS])];
}

const COMMAND_KEYS = ["command", "CommandLine", "commandLine", "cmd"];
const ARGUMENT_KEYS = ["args", "arguments", "Arguments", "argv"];
const CWD_KEYS = ["cwd", "Cwd", "workingDirectory", "directory"];
const PATH_KEYS = [
  "path", "file_path", "filePath", "absolute_path", "absolutePath", "AbsolutePath", "TargetFile", "target_file", "SearchPath", "SearchDirectory", "DirectoryPath",
  "file", "filename", "fileName", "uri", "dir", "folder", "paths", "files",
];
const PATTERN_KEYS = ["pattern", "query", "Query", "Pattern", "regex"];
const SOURCE_KEYS = ["source", "from", "oldPath", "SourcePath"];
const DESTINATION_KEYS = ["destination", "to", "newPath", "DestinationPath"];

function rawInput(call: AcpToolCall): Input {
  return call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput) ? call.rawInput as Input : {};
}

function text(input: Input, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value;
    if (Array.isArray(value) && value.length && value.every((part) => typeof part === "string")) return value.map(quoted).join(" ");
  }
  return undefined;
}

/** Every string under any of these keys, in a list or not. */
function strings(input: Input, keys: readonly string[]): string[] {
  return keys.flatMap((key) => input[key]).filter((value): value is string => typeof value === "string" && !!value.trim());
}

/** One word of a command given as a list, so that a space in it does not make it two. */
function quoted(word: string): string {
  return /^[^\s"']+$/.test(word) ? word : `"${word.replace(/"/g, '\\"')}"`;
}

function diffs(call: AcpToolCall): Array<AcpToolContent & { path: string }> {
  return (call.content ?? []).filter((item): item is AcpToolContent & { path: string } => item?.type === "diff" && typeof item.path === "string" && !!item.path);
}

/** What a call says it is. Empty when it does not say. */
export function callTitle(call: AcpToolCall): string {
  return typeof call.title === "string" ? call.title.trim() : "";
}

/** What a call does, which is not always what it says: a call that carries a change to a file is an
 *  edit, and a search of the web is a request to the web. Only its name gives that one away. */
export function callKind(call: AcpToolCall): string {
  const kind = call.kind ?? "other";
  // Said to be a command, but what it runs is a tool of a server.
  if (call.name === SERVER_TOOL) return "other";
  if (kind === "search" && searchesWeb(call)) return "fetch";
  return diffs(call).length && !["delete", "move", "execute"].includes(kind) ? "edit" : kind;
}

/** The agent's one tool for calling a server's tools that it was not told about up front. */
const SERVER_TOOL = "call_mcp_tool";

/** The server and tool a call reaches, or undefined when it is not one to a server. */
function serverTool(call: AcpToolCall): { server: string; tool: string } | undefined {
  if (call.name !== SERVER_TOOL) return undefined;
  const { ServerName: server, ToolName: tool } = rawInput(call);
  return typeof server === "string" && typeof tool === "string" && tool ? { server, tool } : undefined;
}

/** Which of the tools this client itself offered under the name `server` a call is to, if any. */
export function offeredToolName(call: AcpToolCall, server: string, offered: ReadonlySet<string>): string | undefined {
  if (diffs(call).length) return undefined;
  const through = serverTool(call);
  const name = through ? (through.server === server ? through.tool : undefined)
    : new RegExp(`^mcp_+${server}_+(\\w+)$`).exec(call.name ?? "")?.[1];
  return name && offered.has(name) ? name : undefined;
}

function searchesWeb(call: AcpToolCall): boolean {
  return /\bweb[ _]?search\b|search[ _](?:the[ _])?web\b|google[ _]search/i.test(`${call.name ?? ""} ${callTitle(call)}`);
}

/** The command line a call runs, exactly, or undefined when it has not said. */
export function commandLine(call: AcpToolCall): string | undefined {
  const command = call.kind === "execute" ? text(rawInput(call), COMMAND_KEYS) : undefined;
  const rest = text(rawInput(call), ARGUMENT_KEYS);
  return command && rest ? `${command} ${rest}` : command;
}

/** The command a call shows itself as: its line, or else its title, which may be shortened. */
export function commandShown(call: AcpToolCall): string | undefined {
  if (call.kind !== "execute") return undefined;
  const named = commandLine(call);
  if (named) return named;
  const shown = callTitle(call);
  return /^`[^`]+`$/.test(shown) ? shown.slice(1, -1) : shown || undefined;
}

export function commandCwd(call: AcpToolCall): string | undefined {
  return text(rawInput(call), CWD_KEYS);
}

export function toolRow(call: AcpToolCall, workspaceRoot: string): ExternalToolRow {
  const input = rawInput(call);
  const show = (target: string): string => workspacePath(target, workspaceRoot);
  const firstPath = strings(input, PATH_KEYS)[0] ?? call.locations?.find((location) => location?.path)?.path;
  const row = (toolName: string, rowInput: Input, complete = true): ExternalToolRow => ({ toolName, input: rowInput, complete });
  const kind = callKind(call);
  switch (kind) {
    case "execute": {
      const command = commandShown(call);
      const cwd = commandCwd(call);
      if (command) return row("shell_run", { command, ...(cwd && show(cwd) !== "." ? { cwd: show(cwd) } : {}) });
      return row("shell_run", { command: "" }, false);
    }
    case "edit": {
      const changes = diffs(call).map((diff) => ({ path: show(diff.path), created: diff.oldText === null || diff.oldText === undefined, ...changedPart(diff.oldText ?? "", diff.newText ?? "") }));
      const files = changedFiles(call, workspaceRoot).map(show);
      // Files it says it touches without showing how. They are part of what is being agreed to.
      const others = files.filter((file) => !changes.some((change) => change.path === file)).map((file) => ({ path: file, oldString: "", newString: "" }));
      if (changes.length + others.length > 1) {
        return row("file_edit_batch", { edits: [...changes.map(({ path: file, oldString, newString }) => ({ path: file, oldString, newString })), ...others] }, changes.length > 0);
      }
      const [change] = changes;
      if (change?.created) return row("file_write", { path: change.path, content: change.newString });
      if (change) return row("file_edit", { path: change.path, oldString: change.oldString, newString: change.newString });
      if (files.length) return row("file_edit", { path: files[0] }, false);
      break;
    }
    case "delete": {
      const [file] = changedFiles(call, workspaceRoot);
      if (file) return row("file_delete", { path: show(file) });
      break;
    }
    case "move": {
      const source = text(input, SOURCE_KEYS) ?? call.locations?.[0]?.path;
      const destination = text(input, DESTINATION_KEYS) ?? call.locations?.[1]?.path;
      if (source && destination) return row("file_move", { source: show(source), destination: show(destination) });
      break;
    }
    case "read":
      if (firstPath) return row("file_read", { path: show(firstPath) });
      break;
    case "search": {
      const pattern = text(input, PATTERN_KEYS);
      if (pattern) return row("file_search", { pattern, ...(firstPath ? { path: show(firstPath) } : {}) });
      break;
    }
  }
  const reached = serverTool(call);
  const label = (reached && `${reached.server}: ${reached.tool}`) || callTitle(call) || (typeof call.name === "string" ? call.name : "");
  return row(EXTERNAL_TOOL, { title: label || "Working", kind }, !!label);
}

/** What a finished call produced. `reason` replaces the agent's own words when it never finished. */
export function toolResult(call: AcpToolCall, row: ExternalToolRow, reason?: string): Record<string, unknown> & { ok: boolean } {
  const ok = !reason && call.status !== "failed";
  const output = reason ?? outputText(call);
  if (row.toolName === "shell_run") {
    const exitCode = rawExitCode(call.rawOutput);
    // Without a code from the agent, none is made up: "failed" already says what is known.
    return { ok: ok && !exitCode, ...(exitCode === undefined ? {} : { exitCode }), ...(reason ? { error: reason } : { stdout: output }) };
  }
  if (!ok) return { ok, error: output || "The agent reported that this failed." };
  const { path: target, source, destination, title: named, edits, pattern } = row.input;
  if (Array.isArray(edits)) {
    const shown = (edits as Array<{ path: string; oldString: string; newString: string }>).filter((edit) => edit.oldString || edit.newString);
    const counted = shown.length ? shown : edits;
    return { ok, edits: counted.length, files: new Set(counted.map((edit: { path: string }) => edit.path)).size };
  }
  if (typeof source === "string") return { ok, source, destination };
  const changes = row.toolName === "file_edit" || row.toolName === "file_write" || row.toolName === "file_delete";
  return {
    ok,
    ...(typeof target === "string" ? { path: target } : {}),
    ...(typeof named === "string" ? { title: named } : {}),
    ...(typeof pattern === "string" ? { pattern } : {}),
    ...(output && !changes ? { content: output } : {}),
  };
}

function rawExitCode(output: unknown): number | undefined {
  if (!output || typeof output !== "object") return undefined;
  const record = output as Input;
  for (const key of ["exitCode", "exit_code", "ExitCode"]) if (typeof record[key] === "number") return record[key];
  return undefined;
}

function outputText(call: AcpToolCall): string {
  const shown = (call.content ?? [])
    .map((item) => (item?.type === "content" && typeof item.content?.text === "string" ? item.content.text : ""))
    .filter(Boolean).join("\n");
  if (shown) return clip(shown, MAX_OUTPUT_CHARS);
  const raw = call.rawOutput;
  if (typeof raw === "string") return clip(raw, MAX_OUTPUT_CHARS);
  if (!raw || typeof raw !== "object") return "";
  const record = raw as Input;
  for (const key of ["output", "stdout", "text", "error", "message"]) {
    if (typeof record[key] === "string" && record[key]) return clip(record[key], MAX_OUTPUT_CHARS);
  }
  return "";
}

/** The end is kept as well as the start: a command's last lines say how it went. */
function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  const half = Math.floor(max / 2);
  return `${value.slice(0, half)}\n… [${(value.length - max).toLocaleString("en-US")} characters left out] …\n${value.slice(-half)}`;
}

/** The lines that differ. Agents send whole files as a diff; the row counts and shows the change. */
function changedPart(before: string, after: string): { oldString: string; newString: string } {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd--; newEnd--; }
  return {
    oldString: clip(oldLines.slice(start, oldEnd).join("\n"), MAX_DIFF_CHARS),
    newString: clip(newLines.slice(start, newEnd).join("\n"), MAX_DIFF_CHARS),
  };
}
