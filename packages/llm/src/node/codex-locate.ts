/** Finding the Codex program on this computer. */

import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

export interface CodexLaunch {
  /** The program, or npm's `codex.js`, which is run with this process's own Node. */
  executable: string;
  /** The PATH to run it with, when it is not the one this process has. */
  path?: string;
}

export interface CodexLocateOptions {
  /** A path the user chose. Nothing else is tried when it is set. */
  configured?: string;
  /** Tried before the installed CLI, such as the copy inside the Codex VS Code extension. */
  preferred?: readonly string[];
}

/** What the search touches, so that a test can describe another computer. */
export interface CodexLocateSystem {
  /** As in `process.platform`. */
  platform: string;
  arch: string;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  isExecutable(file: string): boolean;
  realPath(file: string): string;
  /** `createRequire(from).resolve(request)`, or undefined when it does not resolve. */
  resolveModule(from: string, request: string): string | undefined;
  /** The PATH the user's terminal has, or undefined when the shell does not say. */
  shellPath(): Promise<string | undefined>;
}

const SHELL_TIMEOUT_MS = 10_000;
const PATH_MARK = "__BLACKSITE_PATH__";
/** Shells that take `-ilc` and print "$PATH" separated by colons. */
const KNOWN_SHELLS = new Set(["bash", "dash", "fish", "ksh", "sh", "zsh"]);

/** The PATH in the output of a shell whose startup files may print things of their own. */
export function markedPath(output: string): string | undefined {
  const start = output.indexOf(PATH_MARK);
  const end = start < 0 ? -1 : output.indexOf(PATH_MARK, start + PATH_MARK.length);
  return end < 0 ? undefined : output.slice(start + PATH_MARK.length, end) || undefined;
}

function readShellPath(): Promise<string | undefined> {
  let shell = process.env["SHELL"];
  if (!shell) try { shell = os.userInfo().shell ?? undefined; } catch { /* no account entry */ }
  if (!shell || !KNOWN_SHELLS.has(path.basename(shell))) return Promise.resolve(undefined);
  const program = shell;
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env["ELECTRON_RUN_AS_NODE"];
    // Its own process group: an interactive shell must not take over a terminal the editor was
    // started from, and whatever its startup files launch is stopped with it.
    const child = spawn(program, ["-ilc", `printf '${PATH_MARK}%s${PATH_MARK}' "$PATH"`], { env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout.destroy();
      if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      resolve(markedPath(output));
    };
    const timer = setTimeout(finish, SHELL_TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; if (markedPath(output)) finish(); });
    child.on("error", finish);
    child.on("close", finish);
  });
}

export function thisSystem(): CodexLocateSystem {
  return {
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    home: os.homedir(),
    isExecutable: (file) => {
      try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
    },
    realPath: (file) => { try { return realpathSync(file); } catch { return file; } },
    resolveModule: (from, request) => { try { return createRequire(from).resolve(request); } catch { return undefined; } },
    shellPath: readShellPath,
  };
}

/** Where Codex's own installers, Homebrew, npm and Bun put it, then the copy in the desktop app. */
function usualPlaces({ platform, home }: CodexLocateSystem): string[] {
  if (platform === "win32") return [];
  const at = path.posix.join;
  const places = [
    at(home, ".local/bin/codex"),
    at(home, ".codex/packages/standalone/current/bin/codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    at(home, ".npm-global/bin/codex"),
    at(home, ".bun/bin/codex"),
  ];
  if (platform === "linux") places.push("/home/linuxbrew/.linuxbrew/bin/codex");
  if (platform === "darwin") {
    for (const app of ["ChatGPT.app", "Codex.app"]) {
      for (const folder of ["/Applications", at(home, "Applications")]) places.push(at(folder, app, "Contents/Resources/codex"));
    }
  }
  return places;
}

function onPath(value: string | undefined, { platform }: CodexLocateSystem): string[] {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const dirs = (value ?? "").split(paths.delimiter).filter((dir) => paths.isAbsolute(dir));
  // npm puts a .cmd shim on the PATH in Windows, which needs a shell; its launcher does not.
  return platform === "win32"
    ? [...dirs.map((dir) => paths.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js")), ...dirs.map((dir) => paths.join(dir, "codex.exe"))]
    : dirs.map((dir) => paths.join(dir, "codex"));
}

/**
 * npm's `codex` is a script that needs `node` on the PATH, which an editor opened from the Dock may
 * not have. The program it would start is in a package beside it, so that is what is used.
 */
function withoutNode(file: string, system: CodexLocateSystem): string {
  if (system.platform === "win32") return file;
  const real = system.realPath(file);
  if (!/\.[cm]?js$/i.test(real)) return file;
  const targetOs = system.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl";
  // An Intel editor on an Apple silicon Mac still finds the arm64 package.
  const archs = system.arch === "arm64" ? ["arm64", "x64"] : system.platform === "darwin" ? ["x64", "arm64"] : ["x64"];
  for (const arch of archs) {
    const manifest = system.resolveModule(real, `@openai/codex-${system.platform}-${arch}/package.json`);
    if (!manifest) continue;
    const native = path.join(path.dirname(manifest), "vendor", `${arch === "arm64" ? "aarch64" : "x86_64"}-${targetOs}`, "bin", "codex");
    if (system.isExecutable(native)) return native;
  }
  return real;
}

/**
 * The Codex to run, or undefined when there is none. An editor reads the user's PATH once, when it
 * starts, and sometimes fails to. So the usual places are tried as well, and then the user's shell
 * is asked, which also finds Codex under a Node version manager.
 */
export async function locateCodex(options: CodexLocateOptions = {}, system: CodexLocateSystem = thisSystem()): Promise<CodexLaunch | undefined> {
  const configured = options.configured?.trim();
  if (configured) {
    const file = /^~[\\/]/.test(configured) ? path.join(system.home, configured.slice(2)) : configured;
    return { executable: withoutNode(file, system) };
  }
  const found = [...options.preferred ?? [], ...onPath(system.env["PATH"] ?? system.env["Path"], system), ...usualPlaces(system)]
    .find((file) => system.isExecutable(file));
  if (found) return { executable: withoutNode(found, system) };
  if (system.platform === "win32") return undefined;
  const shellPath = await system.shellPath();
  const fromShell = onPath(shellPath, system).find((file) => system.isExecutable(file));
  return fromShell ? { executable: withoutNode(fromShell, system), path: shellPath } : undefined;
}
