import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAppServer, locateCodex, type CodexLocateSystem } from "@blacksite-agent/llm/node";
import { markedPath, thisSystem } from "../src/node/codex-locate.js";

/** A Mac whose editor was opened from the Dock, with only `files` on it. */
function mac(files: string[], extra: Partial<CodexLocateSystem> = {}): CodexLocateSystem {
  return {
    platform: "darwin", arch: "arm64", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, home: "/Users/a",
    isExecutable: (file) => files.includes(file.replaceAll("\\", "/")),
    realPath: (file) => file,
    resolveModule: () => undefined,
    shellPath: vi.fn(() => Promise.resolve(undefined)),
    ...extra,
  };
}

describe("finding Codex", () => {
  it.each([
    "/Users/a/.local/bin/codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex", "/Users/a/.npm-global/bin/codex", "/Users/a/.bun/bin/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex", "/Users/a/Applications/Codex.app/Contents/Resources/codex",
  ])("finds %s on a Mac without it being on the PATH, and without starting a shell", async (file) => {
    const system = mac([file]);
    expect(await locateCodex({}, system)).toEqual({ executable: file });
    expect(system.shellPath).not.toHaveBeenCalled();
  });

  it.each([
    "C:\\Users\\a\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe", "C:\\Users\\a\\AppData\\Local\\Microsoft\\WinGet\\Links\\codex.exe",
    "C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js", "D:\\tools\\codex.exe",
  ])("finds %s on Windows when it was installed after the editor started", async (file) => {
    const system = mac([], { platform: "win32", home: "C:\\Users\\a", env: { Path: "C:\\Windows" }, isExecutable: (at) => at === file, shellPath: () => Promise.resolve("C:\\Windows;D:\\tools") });
    expect((await locateCodex({}, system))?.executable).toBe(file);
  });

  it("prefers the extension's copy, then the PATH, then the usual places", async () => {
    const files = ["/ext/codex", "/custom/codex", "/opt/homebrew/bin/codex"];
    const env = { PATH: "/usr/bin:relative:/custom" };
    expect(await locateCodex({ preferred: ["/ext/codex"] }, mac(files, { env }))).toEqual({ executable: "/ext/codex" });
    expect(await locateCodex({ preferred: ["/gone/codex"] }, mac(files, { env }))).toEqual({ executable: "/custom/codex" });
    expect(await locateCodex({}, mac(files))).toEqual({ executable: "/opt/homebrew/bin/codex" });
  });

  it("asks the user's shell last, and keeps its PATH for the launch", async () => {
    const shellPath = "/Users/a/.nvm/versions/node/v24.1.0/bin:/usr/bin";
    const system = mac(["/Users/a/.nvm/versions/node/v24.1.0/bin/codex"], { shellPath: () => Promise.resolve(shellPath) });
    expect(await locateCodex({}, system)).toEqual({ executable: "/Users/a/.nvm/versions/node/v24.1.0/bin/codex", path: shellPath });
    expect(await locateCodex({}, mac([]))).toBeUndefined();
  });

  it("runs the program inside npm's package, so that node need not be on the PATH", async () => {
    const link = "/opt/homebrew/bin/codex";
    const script = "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js";
    const root = "/opt/homebrew/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64";
    const native = `${root}/vendor/aarch64-apple-darwin/bin/codex`;
    const npm: Partial<CodexLocateSystem> = {
      realPath: (file) => file === link ? script : file,
      resolveModule: (from, request) => from === script && request === "@openai/codex-darwin-arm64/package.json" ? `${root}/package.json` : undefined,
    };
    const run = async (system: CodexLocateSystem, configured?: string) => (await locateCodex({ configured }, system))?.executable.replaceAll("\\", "/");
    expect(await run(mac([link, native], npm))).toBe(native);
    expect(await run(mac([link, native], { ...npm, arch: "x64" }))).toBe(native);
    expect(await run(mac([link, native], npm), link)).toBe(native);
    // Nothing beside it: the script itself, which the transport runs with its own Node.
    expect(await run(mac([link], npm))).toBe(script);
  });

  it("uses a configured path and nothing else, and understands ~", async () => {
    const system = mac(["/opt/homebrew/bin/codex"]);
    expect(await locateCodex({ configured: "  /my/codex " }, system)).toEqual({ executable: "/my/codex" });
    expect((await locateCodex({ configured: "~/bin/codex" }, system))?.executable.replaceAll("\\", "/")).toBe("/Users/a/bin/codex");
  });

  it("keeps to npm's launcher and codex.exe on Windows", async () => {
    const launcher = "C:/npm/node_modules/@openai/codex/bin/codex.js";
    const windows = (files: string[]) => mac(files, { platform: "win32", arch: "x64", env: { Path: "D:\\bin;C:\\npm" } });
    expect(await locateCodex({}, windows([launcher, "D:/bin/codex.exe"]))).toEqual({ executable: launcher.replaceAll("/", "\\") });
    expect(await locateCodex({}, windows(["D:/bin/codex.exe"]))).toEqual({ executable: "D:\\bin\\codex.exe" });
    expect(await locateCodex({}, windows([]))).toBeUndefined();
  });

  it("reads the PATH from among what the shell's startup files print", () => {
    expect(markedPath("Welcome!\n__BLACKSITE_PATH__/a:/b__BLACKSITE_PATH__\nbye")).toBe("/a:/b");
    expect(markedPath("__BLACKSITE_PATH__/a:/b")).toBeUndefined();
    expect(markedPath("__BLACKSITE_PATH____BLACKSITE_PATH__")).toBeUndefined();
  });
});

describe("a Codex that cannot run", () => {
  it("says so when there is none, and looks again on the next start", async () => {
    const locate = vi.fn(() => Promise.resolve(undefined));
    const rpc = new CodexAppServer(locate, os.tmpdir());
    await expect(rpc.start()).rejects.toThrow("Codex was not found on this computer");
    await expect(rpc.start()).rejects.toThrow("Codex was not found on this computer");
    expect(locate).toHaveBeenCalledTimes(2);
  });

  it("starts nothing when it is disposed during the search", async () => {
    let found!: (value: { executable: string }) => void;
    const rpc = new CodexAppServer(() => new Promise((resolve) => { found = resolve; }), os.tmpdir());
    const starting = rpc.start();
    rpc.dispose();
    found({ executable: process.execPath });
    await expect(starting).rejects.toThrow("disposed");
  });

  it("names a path with nothing at it", async () => {
    const file = path.join(os.tmpdir(), "no-codex-here", "codex");
    await expect(new CodexAppServer(file, os.tmpdir()).start()).rejects.toThrow(`Codex could not start (${file}): there is no such program`);
  });

  it("passes on what it said before it exited", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "codex-start-"));
    try {
      const script = path.join(dir, "codex.js");
      writeFileSync(script, "console.error('starting');console.error('Error: Missing optional dependency');console.error('Node.js v24');process.exit(1);");
      await expect(new CodexAppServer(script, dir).start()).rejects.toThrow("Error: Missing optional dependency");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe.skipIf(process.platform === "win32")("with real files, links and a real shell", () => {
  const dirs: string[] = [];
  afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  /** Answers the handshake, as Codex does. */
  const FAKE = "#!/bin/sh\nread line\necho '{\"id\":1,\"result\":{\"userAgent\":\"codex/0.180.0 (x)\"}}'\nread line\nsleep 5\n";
  function install(file: string, body: string): string {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
    chmodSync(file, 0o755);
    return file;
  }
  function home(): string {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codex-home-")));
    dirs.push(dir);
    return dir;
  }
  async function starts(system: CodexLocateSystem, dir: string): Promise<void> {
    const rpc = new CodexAppServer(() => locateCodex({}, system), dir);
    try { await rpc.start(); expect(rpc.version).toEqual([0, 180]); } finally { rpc.dispose(); }
  }

  const shells = [
    { name: "bash", startup: ".bash_profile", body: (bin: string) => `echo hello\nexport PATH="${bin}:$PATH"\n` },
    { name: "zsh", startup: ".zshrc", body: (bin: string) => `echo hello\nexport PATH="${bin}:$PATH"\n` },
    { name: "fish", startup: ".config/fish/config.fish", body: (bin: string) => `echo hello\nset -gx PATH ${bin} $PATH\n` },
  ].map((shell) => ({ ...shell, program: ["/bin", "/usr/bin", "/opt/homebrew/bin"].map((dir) => `${dir}/${shell.name}`).find((file) => existsSync(file)) }));

  for (const { name, program, startup, body } of shells) {
    it.skipIf(!program)(`finds one that only ${name}'s startup file puts on the PATH, and runs it`, async () => {
      const dir = home();
      const bin = path.join(dir, "versions/bin");
      install(path.join(bin, "codex"), FAKE);
      install(path.join(dir, startup), body(bin));
      vi.stubEnv("HOME", dir);
      vi.stubEnv("SHELL", program!);
      const real = thisSystem();
      // Only this home, as below.
      const system: CodexLocateSystem = { ...real, home: dir, env: { PATH: "/nowhere" }, isExecutable: (file) => file.startsWith(dir) && real.isExecutable(file) };
      expect(await locateCodex({}, system)).toMatchObject({ executable: path.join(bin, "codex"), path: expect.stringContaining(`${bin}:`) });
      await starts(system, dir);
    }, 30_000);
  }

  it("runs an npm install when there is no node on the PATH", async () => {
    const dir = home();
    const pkg = path.join(dir, "lib/node_modules/@openai/codex");
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const native = path.join(pkg, `node_modules/@openai/codex-${process.platform}-${arch}`);
    const triple = `${arch === "arm64" ? "aarch64" : "x86_64"}-${process.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl"}`;
    install(path.join(pkg, "bin/codex.js"), "#!/usr/bin/env node\nprocess.exit(1);\n");
    install(path.join(native, "vendor", triple, "bin/codex"), FAKE);
    writeFileSync(path.join(native, "package.json"), "{}");
    mkdirSync(path.join(dir, ".npm-global/bin"), { recursive: true });
    symlinkSync(path.join(pkg, "bin/codex.js"), path.join(dir, ".npm-global/bin/codex"));
    // Only this home: whatever Codex the machine really has must not answer instead.
    const real = thisSystem();
    await starts({ ...real, home: dir, env: { PATH: "/nowhere" }, isExecutable: (file) => file.startsWith(dir) && real.isExecutable(file), shellPath: () => Promise.resolve(undefined) }, dir);
  });
});
