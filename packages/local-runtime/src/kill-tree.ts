import { spawn, spawnSync, type ChildProcess } from "node:child_process";

/**
 * Spawn option for anything stopped with `killProcessTree`. On macOS and Linux it gives the child a
 * process group of its own, which is what lets the whole tree be signalled; Windows finds the tree
 * by process id and would open a console window instead.
 */
export const OWN_PROCESS_GROUP = { detached: process.platform !== "win32" } as const;

/**
 * Stop a child and everything it started. A tool often runs behind a wrapper (cmd.exe for a Windows
 * shim, npm or `bash -lc` anywhere), and stopping only the wrapper leaves the real program running
 * and holding the output pipes open.
 */
export function killProcessTree(child: ChildProcess, force: boolean): void {
  const signal = force ? "SIGKILL" : "SIGTERM";
  const direct = (): void => { try { child.kill(signal); } catch { /* already gone */ } };
  if (!child.pid) return direct();
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", ...(force ? ["/f"] : [])], { windowsHide: true, stdio: "ignore" });
      killer.on("error", direct);
    } catch { direct(); }
    return;
  }
  try { process.kill(-child.pid, signal); } catch { direct(); }
}

/** Stop several children and all they started before returning, for when this process is ending. */
export function killProcessTreesNow(children: ChildProcess[]): void {
  const running = children.filter((child) => child.pid);
  if (!running.length) return;
  if (process.platform !== "win32") {
    for (const child of running) killProcessTree(child, true);
    return;
  }
  try {
    spawnSync("taskkill", [...running.flatMap((child) => ["/pid", String(child.pid)]), "/t", "/f"], { windowsHide: true, stdio: "ignore", timeout: 3000 });
  } catch { /* closing anyway */ }
}
