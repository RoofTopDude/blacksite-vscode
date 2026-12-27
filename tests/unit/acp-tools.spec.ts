import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { AcpToolCall } from "../../src/external-agent/acp-protocol.js";
import { absolutePath, callKind, changedFiles, commandLine, commandShown, mergeToolCall, pathsOutside, toolResult, toolRow, workspacePath } from "../../src/external-agent/acp-tools.js";

const ROOT = path.join(os.tmpdir(), "acp-tools-workspace");
const at = (file: string): string => path.join(ROOT, file);
const call = (fields: Partial<AcpToolCall>): AcpToolCall => ({ toolCallId: "t", ...fields });

describe("toolRow", () => {
  it.each<[string, Partial<AcpToolCall>, string, Record<string, unknown>, boolean]>([
    ["a command from its input", { kind: "execute", title: "Run tests", rawInput: { CommandLine: "npm test", Cwd: at("packages/a") } }, "shell_run", { command: "npm test", cwd: "packages/a" }, true],
    ["a command from its title", { kind: "execute", title: "`git status`", rawInput: { cwd: ROOT } }, "shell_run", { command: "git status" }, true],
    ["a command it has not named yet", { kind: "execute" }, "shell_run", { command: "" }, false],
    ["a new file", { kind: "edit", content: [{ type: "diff", path: at("a.ts"), oldText: null, newText: "one\ntwo" }] }, "file_write", { path: "a.ts", content: "one\ntwo" }, true],
    ["an edit, as the lines that changed", { kind: "edit", content: [{ type: "diff", path: at("a.ts"), oldText: "one\ntwo\nthree", newText: "one\n2\nthree" }] }, "file_edit", { path: "a.ts", oldString: "two", newString: "2" }, true],
    ["an edit it has not shown yet", { kind: "edit", locations: [{ path: at("a.ts") }] }, "file_edit", { path: "a.ts" }, false],
    ["a delete", { kind: "delete", rawInput: { path: "a.ts" } }, "file_delete", { path: "a.ts" }, true],
    ["a move", { kind: "move", locations: [{ path: at("a.ts") }, { path: at("b.ts") }] }, "file_move", { source: "a.ts", destination: "b.ts" }, true],
    ["a read by address", { kind: "read", rawInput: { path: `file:///${at("my file.ts").replace(/\\/g, "/").replace(/^\//, "").replace(/ /g, "%20")}` } }, "file_read", { path: "my file.ts" }, true],
    ["a search", { kind: "search", rawInput: { Query: "TODO", SearchPath: at("src") } }, "file_search", { pattern: "TODO", path: "src" }, true],
    ["anything else by its title", { kind: "fetch", title: "Fetch nodejs.org" }, "antigravity_tool", { title: "Fetch nodejs.org", kind: "fetch" }, true],
    ["a call that says nothing", { kind: "read" }, "antigravity_tool", { title: "Working", kind: "read" }, false],
  ])("shows %s", (_name, fields, toolName, input, complete) => {
    expect(toolRow(call(fields), ROOT)).toEqual({ toolName, input, complete });
  });

  it("shows several files as one batch", () => {
    const row = toolRow(call({ kind: "edit", content: ["a.ts", "b.ts"].map((file) => ({ type: "diff", path: at(file), oldText: "x", newText: "y" })) }), ROOT);
    expect(row).toMatchObject({ toolName: "file_edit_batch", input: { edits: [{ path: "a.ts", oldString: "x", newString: "y" }, { path: "b.ts" }] } });
    expect(toolResult(call({ status: "completed" }), row)).toEqual({ ok: true, edits: 2, files: 2 });
  });

  it("counts the files it was shown a change to, among all it said it touches", () => {
    const row = toolRow(call({ kind: "edit", content: [{ type: "diff", path: at("a.ts"), oldText: "x", newText: "y" }], locations: [{ path: at("a.ts") }, { path: at("b.ts") }] }), ROOT);
    expect(row).toEqual({ toolName: "file_edit_batch", complete: true, input: { edits: [{ path: "a.ts", oldString: "x", newString: "y" }, { path: "b.ts", oldString: "", newString: "" }] } });
    expect(toolResult(call({ status: "completed" }), row)).toEqual({ ok: true, edits: 1, files: 1 });
  });

  it("survives malformed fields", () => {
    const odd = call({ kind: "edit", title: 5 as never, content: [null as never, { type: "diff" }], locations: [null as never], rawInput: ["x"] });
    expect(toolRow(odd, ROOT)).toEqual({ toolName: "antigravity_tool", input: { title: "Working", kind: "edit" }, complete: false });
    expect(pathsOutside(odd, [ROOT])).toEqual([]);
  });

  it("does not show a search of the web as a search of the files", () => {
    expect(toolRow(call({ kind: "search", name: "search_web", title: "Search the web for node lts", rawInput: { query: "node lts" } }), ROOT)).toMatchObject({ toolName: "antigravity_tool", input: { title: "Search the web for node lts" } });
  });
});

describe("toolResult", () => {
  it("reports a command's output and only an exit code it was given", () => {
    const shell = call({ kind: "execute", title: "npm test", status: "completed", content: [{ type: "content", content: { type: "text", text: "3 passed" } }] });
    expect(toolResult(shell, toolRow(shell, ROOT))).toEqual({ ok: true, stdout: "3 passed" });
    const failed = call({ kind: "execute", title: "npm test", status: "completed", rawOutput: { exitCode: 1, output: "1 failed" } });
    expect(toolResult(failed, toolRow(failed, ROOT))).toEqual({ ok: false, exitCode: 1, stdout: "1 failed" });
  });

  it("keeps both ends of a long output", () => {
    const shell = call({ kind: "execute", title: "x", status: "completed", rawOutput: `first${"-".repeat(30_000)}last` });
    const { stdout } = toolResult(shell, toolRow(shell, ROOT)) as { stdout?: string };
    expect(stdout).toMatch(/^first-+\n… \[18,009 characters left out\] …\n-+last$/);
  });

  it("gives the reason a call never finished", () => {
    const read = call({ kind: "read", rawInput: { path: "a.ts" }, status: "in_progress" });
    expect(toolResult(read, toolRow(read, ROOT), "Stopped.")).toEqual({ ok: false, error: "Stopped." });
  });
});

describe("paths and commands", () => {
  it("finds every path that leaves the workspace", () => {
    const outside = path.join(os.tmpdir(), "elsewhere", "b.ts");
    const move = call({ kind: "move", rawInput: { from: at("a.ts"), to: outside }, locations: [{ path: at("a.ts") }, { path: "../sibling/c.ts" }] });
    expect(pathsOutside(move, [ROOT]).sort()).toEqual(["../sibling/c.ts", outside].sort());
    expect(pathsOutside(move, [ROOT, os.tmpdir()])).toEqual([]);
    expect(workspacePath(outside, ROOT)).toBe(outside);
    expect(workspacePath(ROOT, ROOT)).toBe(".");
  });

  it("lists each file a call changes once, in full", () => {
    const edit = call({ kind: "edit", content: [{ type: "diff", path: at("a.ts"), newText: "x" }], locations: [{ path: "a.ts" }, { path: at("b.ts") }], rawInput: { files: ["c.ts"], cwd: ROOT } });
    expect(changedFiles(edit, ROOT)).toEqual([at("a.ts"), at("b.ts"), at("c.ts")]);
    expect(changedFiles(call({ kind: "read", rawInput: { path: "a.ts" } }), ROOT)).toEqual([]);
    expect(absolutePath("~/x.txt", ROOT)).toBe(path.join(os.homedir(), "x.txt"));
    expect(absolutePath("~backup.txt", ROOT)).toBe(at("~backup.txt"));
  });

  it("counts where a command runs as one of its paths", () => {
    expect(pathsOutside(call({ kind: "execute", rawInput: { command: "ls", cwd: os.tmpdir() } }), [ROOT])).toEqual([os.tmpdir()]);
  });

  it("takes a command line only from what will be run, arguments included", () => {
    const line = (rawInput: unknown) => commandLine(call({ kind: "execute", title: "git status", rawInput }));
    expect(line({ command: ["git", "log"] })).toBe("git log");
    expect(line({ command: "git", args: ["push", "--force"] })).toBe("git push --force");
    expect(line({ command: ["bash", "-c", 'rm -rf "a b"'] })).toBe('bash -c "rm -rf \\"a b\\""');
    expect(line({ script: "npm publish" })).toBeUndefined();
    expect(commandShown(call({ kind: "execute", title: "git status" }))).toBe("git status");
    expect(commandLine(call({ kind: "edit", title: "rm -rf /", rawInput: { command: "x" } }))).toBeUndefined();
  });

  it("goes by what a call does rather than what it calls itself", () => {
    const diff = [{ type: "diff", path: at("a.ts"), newText: "x" }];
    expect(callKind(call({ content: diff }))).toBe("edit");
    expect(callKind(call({ kind: "other", content: diff }))).toBe("edit");
    expect(callKind(call({ kind: "delete", content: diff }))).toBe("delete");
    expect(callKind(call({ kind: "search", title: "Web search" }))).toBe("fetch");
    expect(callKind(call({ kind: "search", title: "Search for web workers" }))).toBe("search");
    expect(callKind(call({}))).toBe("other");
  });

  it("keeps what an update leaves out or sends as null", () => {
    expect(mergeToolCall(call({ title: "Edit", kind: "edit" }), call({ status: "completed", title: null }))).toEqual({ toolCallId: "t", title: "Edit", kind: "edit", status: "completed" });
  });
});
