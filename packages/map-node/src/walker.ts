/* A zero-dependency file enumerator for roots git doesn't cover (a folder outside any repository,
   or .gitignore not honoured). It walks breadth-first, prunes the directory names the exclude glob
   lists, never follows a symbolic link (so a link loop cannot trap it), and stops at the cap. The
   exclusion policy itself is still applied by the indexer after enumeration; pruning here only
   saves the walk. */

import * as fs from "fs";
import * as path from "path";
import type { FileEnumerator } from "@blacksite-agent/map-core";

/** The directory names in an exclude glob of the shape exclusions.ts builds: `**\/{a,b,c}/**`.
    Anything else prunes nothing. */
export function prunedDirectoryNames(excludeGlob: string): Set<string> {
  const match = /^\*\*\/\{([^}]*)\}\/\*\*$/.exec(excludeGlob.trim());
  if (!match) return new Set();
  return new Set(match[1]!.split(",").map((name) => name.trim()).filter(Boolean));
}

export const nodeFileEnumerator: FileEnumerator = async (rootPath, excludeGlob, maxResults) => {
  const pruned = prunedDirectoryNames(excludeGlob);
  const out: string[] = [];
  const queue: string[] = [rootPath];
  while (queue.length > 0 && out.length < maxResults) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable or vanished: skip, as a best-effort walk should
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!pruned.has(entry.name)) queue.push(full);
      } else if (entry.isFile()) {
        out.push(full);
        if (out.length >= maxResults) break;
      }
    }
  }
  return out;
};
