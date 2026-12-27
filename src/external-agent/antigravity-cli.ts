/** Finding, starting and installing Google's `agy` program. */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";

export const ANTIGRAVITY_DOCS = "https://antigravity.google/docs/getting-started";

/** Where `agy` may be: the PATH first, then where Google's installer puts it. A window opened
 *  before the install has the old PATH, and one opened from the macOS Dock never has the shell's. */
export function antigravityCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const program = platform === "win32" ? "agy.exe" : "agy";
  const onPath = (env["PATH"] ?? env["Path"] ?? "").split(paths.delimiter)
    .filter((dir) => paths.isAbsolute(dir)).map((dir) => paths.join(dir, program));
  const installed = platform === "win32"
    ? paths.join(env["LOCALAPPDATA"] || paths.join(home, "AppData", "Local"), "agy", "bin", program)
    : paths.join(home, ".local", "bin", program);
  return [...onPath, installed];
}

/** @param configured `blacksite.gemini.antigravityPath`, used as it is when set. */
export function locateAntigravity(configured: string, home: string): string | undefined {
  return configured.trim() || antigravityCandidates(process.platform, process.env, home).find((file) => existsSync(file));
}

export function spawnAntigravity(executable: string, cwd: string, options: { telemetry: boolean }): ChildProcessWithoutNullStreams {
  return spawn(executable, ["acp", ...(options.telemetry ? [] : ["--disable-telemetry"])], {
    cwd, env: antigravityEnv(process.env), windowsHide: true, stdio: "pipe",
  });
}

/**
 * The user's own environment, as a terminal would give it, less what would change whose account is
 * used: with an API key in the environment Antigravity bills that instead of the signed-in plan.
 */
export function antigravityEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...source };
  for (const key of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "ELECTRON_RUN_AS_NODE"]) delete env[key];
  return env;
}

/** Google's published install command, and the shell it is written for. */
export function installCommand(platform: NodeJS.Platform): { command: string; shell?: string } {
  return platform === "win32"
    ? { command: "irm https://antigravity.google/cli/install.ps1 | iex", shell: "powershell.exe" }
    : { command: "curl -fsSL https://antigravity.google/cli/install.sh | bash" };
}
