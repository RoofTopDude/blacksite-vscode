import { spawn } from "child_process";
import { buildSanitizedProcessEnv } from "./process-env.js";
import type { SpawnPlan } from "./security.js";

export const STDOUT_MAX = 128 * 1024;
export const STDERR_MAX = 32 * 1024;

export interface OutputLimits {
  /** Characters of each stream to keep. What arrives past the limit is dropped, not an error. */
  stdout?: number;
  stderr?: number;
}

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  /** Set when the program could not be started at all (ENOENT, EACCES); nothing ran. */
  spawnError?: NodeJS.ErrnoException;
}

/** Receives a command's output as it is produced, already decoded (a multi-byte
 *  character split across two pipe reads arrives whole). Unlike the captured
 *  result, which stops growing at its cap, the listener sees every chunk — the
 *  caller decides how much of a long stream to keep. */
export type OutputListener = (stream: "stdout" | "stderr", text: string) => void;

/**
 * Run a one-shot command asynchronously and collect its output, mirroring the shape
 * `spawnSync` used to return. This is what keeps `handleShell` from blocking the extension
 * host: `spawnSync` runs entirely on the calling thread, so any shell_run tool call — a
 * completely routine agent action (npm install, a test run, a build) — froze the ENTIRE
 * VS Code UI for up to the command's timeout (as long as 10 minutes), not just this
 * extension. VS Code surfaces that as "Extension host is not responding," which reads to a
 * user as the extension crashing. `spawn` runs the child out-of-process; only I/O
 * event handling stays on this thread, which is cheap.
 *
 * Output is capped by truncating growth (not by killing the process on overflow, unlike
 * spawnSync's `maxBuffer`) — a verbose-but-harmless command still completes normally instead
 * of being killed for talking too much. Listens on "close" rather than "exit" so all
 * buffered stdout/stderr data has actually arrived before resolving (a listener on "exit"
 * can fire before the stdio pipes finish draining, which would silently truncate the tail
 * of the output).
 */
export function runShellCommand(
  plan: SpawnPlan,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = buildSanitizedProcessEnv(),
  onOutput?: OutputListener,
  limits: OutputLimits = {},
): Promise<ProcessResult> {
  const stdoutMax = limits.stdout ?? STDOUT_MAX;
  const stderrMax = limits.stderr ?? STDERR_MAX;
  if (signal?.aborted) {
    return Promise.resolve({ stdout: "", stderr: "", exitCode: null, timedOut: false, cancelled: true });
  }

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let spawnError: NodeJS.ErrnoException | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(plan.command, plan.args, {
        cwd, env, shell: plan.shell, windowsHide: true,
        // Stdin explicitly closed: nothing ever supplies input, and leaving it open as an
        // unclosed pipe risks a command that waits on stdin EOF hanging until the timeout.
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      // Most start failures arrive as an "error" event; a few (EINVAL, a bad cwd type) are thrown.
      const failure = error as NodeJS.ErrnoException;
      resolve({ stdout: "", stderr: failure.message, exitCode: null, timedOut: false, cancelled: false, spawnError: failure });
      return;
    }

    const killChild = (force: boolean) => {
      // On Windows every command is routed through cmd.exe (see planSpawn). Killing only
      // that wrapper leaves the real command running and the stdio pipes open, so the tool
      // promise does not settle until the orphan exits naturally. taskkill /T closes the
      // complete wrapper tree and makes cancellation/timeout prompt and deterministic.
      if (process.platform === "win32" && child.pid) {
        try {
          const killer = spawn(
            "taskkill",
            ["/pid", String(child.pid), "/t", ...(force ? ["/f"] : [])],
            { windowsHide: true, stdio: "ignore" },
          );
          killer.on("error", () => {
            try { child.kill(force ? "SIGKILL" : undefined); } catch { /* best effort */ }
          });
          return;
        } catch { /* fall through to ChildProcess.kill */ }
      }
      try { child.kill(force ? "SIGKILL" : undefined); } catch { /* best effort */ }
    };
    const terminate = () => {
      killChild(process.platform === "win32");
      // Escalate to SIGKILL if the process ignores the polite signal, mirroring
      // ProcessManager.kill's escalation for long-running background processes.
      killTimer = setTimeout(() => {
        if (settled) return;
        killChild(true);
      }, 1500);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    const onAbort = () => {
      cancelled = true;
      terminate();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, exitCode, timedOut, cancelled, ...(spawnError ? { spawnError } : {}) });
    };

    // setEncoding decodes through a StringDecoder, so a UTF-8 character split across two
    // reads is held back until it is complete instead of becoming two replacement marks.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (text: string) => {
      if (stdout.length < stdoutMax) stdout += text;
      onOutput?.("stdout", text);
    });
    child.stderr?.on("data", (text: string) => {
      if (stderr.length < stderrMax) stderr += text;
      onOutput?.("stderr", text);
    });
    // A ChildProcess is an EventEmitter; an "error" (e.g. ENOENT — command not found) with
    // no listener is an unhandled 'error' event, which Node treats as an uncaught exception
    // and would crash the whole extension host. This listener is what prevents that.
    child.on("error", (err: Error) => {
      spawnError = err;
      stderr += (stderr ? "\n" : "") + err.message;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}
