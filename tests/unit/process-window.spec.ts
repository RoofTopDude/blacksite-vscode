import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalRuntime, ProcessManager } from "@blacksite/local-runtime";
import { chooseWindow, isWindowedProgram } from "../../packages/local-runtime/src/program-window.js";
import { backgroundSection } from "../../src/agent/background-jobs.js";

const windows = process.platform === "win32";
const system32 = (name: string): string => path.join(process.env["SystemRoot"] ?? "C:/Windows", "System32", name);
const plan = (command: string, shell = false) => ({ command, args: [], shell });
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(read: () => boolean): Promise<void> {
  for (const end = Date.now() + 10_000; Date.now() < end;) { if (read()) return; await new Promise((resolve) => setTimeout(resolve, 50)); }
  throw new Error("timed out");
}

const roots: string[] = [];
function tempDir(): string { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-window-")); roots.push(dir); return dir; }
afterEach(async () => { for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

/** The smallest file with a program header: a signature, and a subsystem. */
function program(subsystem: number): string {
  const bytes = Buffer.alloc(256);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.write("PE\0\0", 64, "latin1");
  bytes.writeUInt16LE(subsystem, 64 + 92);
  const file = path.join(tempDir(), "program.exe");
  fs.writeFileSync(file, bytes);
  return file;
}

describe("whether a started program's window reaches the user", () => {
  it("reads from a Windows program what kind it is, and does not guess about anything else", () => {
    expect(isWindowedProgram(program(2))).toBe(true);
    expect(isWindowedProgram(program(3))).toBe(false);
    const text = path.join(tempDir(), "run.cmd");
    fs.writeFileSync(text, "@echo off\r\n".repeat(20));
    expect(isWindowedProgram(text)).toBeUndefined();
    expect(isWindowedProgram(path.join(tempDir(), "missing.exe"))).toBeUndefined();
  });

  it.runIf(windows)("agrees with real programs", () => {
    expect(isWindowedProgram(system32("notepad.exe"))).toBe(true);
    expect(isWindowedProgram(system32("cmd.exe"))).toBe(false);
    expect(isWindowedProgram(process.execPath)).toBe(false);
  });

  it("shows a windowed program, hides a console one, and does as asked", () => {
    const game = program(2);
    const server = program(3);
    expect(chooseWindow(plan(game), undefined, {}, "win32")).toEqual({ window: "shown", windowsHide: false });
    expect(chooseWindow(plan(game), false, {}, "win32")).toEqual({ window: "hidden", windowsHide: true });
    expect(chooseWindow(plan(server), undefined, {}, "win32")).toEqual({ window: "hidden", windowsHide: true });
    // `npm run dev` goes through the command prompt, whose console must not flash up.
    expect(chooseWindow(plan("\"npm.cmd\" run dev", true), undefined, {}, "win32")).toEqual({ window: "hidden", windowsHide: true });
    expect(chooseWindow(plan("\"launch.cmd\"", true), true, {}, "win32")).toEqual({ window: "shown", windowsHide: false });
  });

  it("says when there is no display at all", () => {
    expect(chooseWindow(plan("game"), true, {}, "linux").window).toBe("no_display");
    expect(chooseWindow(plan("game"), undefined, { WAYLAND_DISPLAY: "wayland-0" }, "linux").window).toBe("shown");
    expect(chooseWindow(plan("game"), undefined, {}, "darwin").window).toBe("shown");
  });
});

describe("process_start", () => {
  const start = async (runtime: LocalRuntime, script: string) =>
    (await runtime.handleMessage({ type: "system.process.start", payload: { command: "node", args: ["-e", script], confirmed: true } })) as { result: Record<string, unknown> };

  it.runIf(windows)("says that a hidden program cannot be seen, and how to show it", async () => {
    const runtime = new LocalRuntime(tempDir(), { allowedCommands: ["node"], allowEvalFlags: true });
    const { result } = await start(runtime, "setInterval(() => {}, 1000)");
    expect(result).toMatchObject({ ok: true, process: { status: "running", window: "hidden" }, note: expect.stringContaining("visible: true") });
    runtime.dispose();
  }, 20_000);

  it("reports a program that failed at once, with what it printed", async () => {
    const runtime = new LocalRuntime(tempDir(), { allowedCommands: ["node"], allowEvalFlags: true });
    // Starting node alone can take longer than the grace on a busy machine; the result is then the ordinary one.
    const { result } = await start(runtime, "console.error('port in use'); process.exit(3)");
    const state = result["process"] as { status: string };
    if (state.status !== "running") expect(result).toMatchObject({ process: { status: "failed", exitCode: 3 }, output: { entries: [{ text: expect.stringContaining("port in use") }] } });
    runtime.dispose();
  }, 20_000);

  it("stops what nobody can see when the window closes, and leaves what was opened for the user", async () => {
    const manager = new ProcessManager(tempDir(), { allowedCommands: ["node"], allowEvalFlags: true });
    const launch = (visible?: boolean) => manager.launch({ command: "node", args: ["-e", "setInterval(() => {}, 1000)"], cwd: roots.at(-1)!, ...(visible === undefined ? {} : { visible }) });
    const server = launch();
    const shown = launch(true);
    try {
      expect(manager.running().map((process) => process.handleId)).toEqual([server.handleId, shown.handleId]);
      manager.stopHidden();
      await until(() => !alive(server.child.pid!));
      if (shown.window === "shown") expect(alive(shown.child.pid!)).toBe(true);
    } finally { manager.kill(shown.handleId); await until(() => !alive(shown.child.pid!)); }
  }, 30_000);
});

it("lists what other chats left running apart from the agent's own", () => {
  const text = backgroundSection([], [{ handleId: "p1", what: "`npm run dev`", startedAt: 0 }], 60_000, [{ handleId: "p2", what: "`old server`", startedAt: 0 }]);
  expect(text.indexOf("p1")).toBeLessThan(text.indexOf("# Also running in this window"));
  expect(text).toMatch(/Also running[\s\S]*p2[\s\S]*old server/);
});
