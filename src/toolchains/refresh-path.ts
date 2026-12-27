import path from "node:path";
import { readTerminalPath } from "@blacksite-agent/llm/node";

/** `current` with the directories only `terminal` has put first, where a new terminal looks first. */
export function withTerminalPath(current: string, terminal: string, platform: NodeJS.Platform = process.platform): string {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const same = (dir: string): string => {
    const plain = dir.replace(/[\\/]+$/, "");
    return platform === "linux" ? plain : plain.toLowerCase();
  };
  const known = new Set(current.split(paths.delimiter).map(same));
  const added = terminal.split(paths.delimiter).filter((dir) => {
    if (!paths.isAbsolute(dir) || known.has(same(dir))) return false;
    known.add(same(dir));
    return true;
  });
  return [...added, ...(current ? [current] : [])].join(paths.delimiter);
}

/**
 * Bring this window's PATH up to date with what a new terminal has. VS Code reads it once, when it
 * starts, so without this a toolchain installed since is not found until VS Code is restarted.
 */
export async function refreshPath(): Promise<void> {
  const terminal = await readTerminalPath();
  if (terminal) process.env["PATH"] = withTerminalPath(process.env["PATH"] ?? "", terminal);
}
