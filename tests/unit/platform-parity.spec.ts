/* What works on Windows has to work on a Mac, and the other way round. Each case here was a gap. */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessManager, glob, installHintFor } from "@blacksite/local-runtime";
import { runShellCommand } from "../../packages/local-runtime/src/run-process.js";
import { killProcessTree, OWN_PROCESS_GROUP } from "../../packages/local-runtime/src/kill-tree.js";
import { withTerminalPath } from "../../src/toolchains/refresh-path.js";
import { decodeImage } from "../../src/vision-image.js";
import { shortcutLabel } from "../../src/webview/react/lib/shortcut.js";

const roots: string[] = [];
// Not the synchronous one: its retries keep this process from letting go of a handle it still holds.
afterEach(async () => { for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-parity-"));
  roots.push(dir);
  return dir;
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until<T>(read: () => T | undefined | false): Promise<T> {
  for (const end = Date.now() + 15_000; Date.now() < end;) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out");
}

/** A wrapper, as npm or `bash -lc` is one, around a program that outlives it and holds its output. */
function wrapper(dir: string): { args: string[]; started(): number | undefined } {
  const file = path.join(dir, "pid");
  const inner = "setInterval(() => {}, 1000)";
  const outer = `const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(inner)}], { stdio: "inherit" }); require("fs").writeFileSync(${JSON.stringify(file)}, String(c.pid)); setInterval(() => {}, 1000)`;
  return { args: ["-e", outer], started: () => { try { return Number(fs.readFileSync(file, "utf8")) || undefined; } catch { return undefined; } } };
}

describe("stopping a command stops what it started", () => {
  it("when a shell command is cancelled", async () => {
    const dir = tempDir();
    const { args, started } = wrapper(dir);
    const cancel = new AbortController();
    const running = runShellCommand({ command: process.execPath, args, shell: false }, dir, 60_000, cancel.signal);
    const inner = await until(started);
    cancel.abort();
    expect((await running).cancelled).toBe(true);
    await until(() => !alive(inner));
  }, 30_000);

  it("when a background process is stopped", async () => {
    const dir = tempDir();
    const { args, started } = wrapper(dir);
    const manager = new ProcessManager(dir, { allowedCommands: ["node"], allowEvalFlags: true });
    const record = manager.launch({ command: "node", args, cwd: dir });
    const inner = await until(started);
    manager.kill(record.handleId);
    await until(() => !alive(inner));
  }, 30_000);

  it("without touching anything else", async () => {
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const target = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", ...OWN_PROCESS_GROUP });
    try {
      killProcessTree(target, true);
      await until(() => target.exitCode !== null || target.signalCode !== null);
      expect(alive(bystander.pid!)).toBe(true);
    } finally { bystander.kill("SIGKILL"); }
  }, 30_000);
});

it.runIf(process.platform !== "linux")("finds files whatever the case of the pattern, as the file system does", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "ReadMe.MD"), "");
  expect(glob(dir, dir, "**/readme.md")).toMatchObject({ ok: true, results: ["ReadMe.MD"] });
});

it("decodes AVIF without help from the operating system", async () => {
  const white = "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAADybWV0YQAAAAAAAAAoaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAGxpYmF2aWYAAAAADnBpdG0AAAAAAAEAAAAeaWxvYwAAAABEAAABAAEAAAABAAABGgAAABcAAAAoaWluZgAAAAAAAQAAABppbmZlAgAAAAABAABhdjAxQ29sb3IAAAAAamlwcnAAAABLaXBjbwAAABRpc3BlAAAAAAAAAAEAAAABAAAAEHBpeGkAAAAAAwgICAAAAAxhdjFDgSAAAAAAABNjb2xybmNseAABAA0ABoAAAAAXaXBtYQAAAAAAAAABAAEEAQKDBAAAAB9tZGF0EgAKBzgABhAQ0GkyCh/wP///xAAAr3A=";
  const image = await decodeImage(Buffer.from(white, "base64"));
  expect([image.bitmap.width, image.bitmap.height, image.bitmap.data.length]).toEqual([1, 1, 4]);
  expect(Math.min(...image.bitmap.data)).toBeGreaterThan(250);
}, 30_000);

describe("the PATH after something was installed", () => {
  it("puts what only a new terminal has first, and keeps the rest as it was", () => {
    expect(withTerminalPath("/usr/bin:/custom", "/opt/homebrew/bin:/usr/bin/:relative:/opt/homebrew/bin", "darwin")).toBe("/opt/homebrew/bin:/usr/bin:/custom");
    expect(withTerminalPath("C:\\Windows;C:\\venv", "c:\\windows\\;C:\\Program Files\\nodejs\\;;", "win32")).toBe("C:\\Program Files\\nodejs\\;C:\\Windows;C:\\venv");
    expect(withTerminalPath("/usr/bin", "/usr/bin", "linux")).toBe("/usr/bin");
  });
});

it("names shortcuts as the keyboard does", () => {
  expect(["Mod+Shift+E", "Mod+Enter", "Mod+S"].map((keys) => shortcutLabel(keys, true))).toEqual(["⇧⌘E", "⌘↵", "⌘S"]);
  expect(["Mod+Shift+E", "Mod+Enter", "Mod+S"].map((keys) => shortcutLabel(keys, false))).toEqual(["Ctrl+Shift+E", "Ctrl+Enter", "Ctrl+S"]);
});

it("offers an install on both systems for every tool that exists on both", () => {
  for (const tool of ["node", "yarn", "pnpm", "bun", "git", "python", "uv", "cargo", "go", "docker", "gh", "rg", "make", "java", "dotnet"]) {
    for (const platform of ["win32", "darwin"] as const) expect(installHintFor(tool, platform).options, `${tool} on ${platform}`).not.toHaveLength(0);
  }
});
