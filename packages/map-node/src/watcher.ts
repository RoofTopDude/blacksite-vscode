/* A FileWatcher over Node's recursive fs.watch, one watcher per root. The indexer debounces what
   it reports, so this only forwards paths. Recursive watching needs Node 20 on Linux and has
   limits there (inotify watch counts, network drives); a root that cannot be watched is skipped
   rather than failing the engine, and explicit queries still flush, so a missed event costs
   freshness, not correctness. */

import * as fs from "fs";
import * as path from "path";
import type { Disposable, FileWatcher, WorkspaceRoot } from "@blacksite-agent/map-core";

export function nodeFileWatcher(roots: () => readonly WorkspaceRoot[]): FileWatcher {
  return {
    watch(onTouch): Disposable {
      const watchers: fs.FSWatcher[] = [];
      for (const root of roots()) {
        try {
          const watcher = fs.watch(root.path, { recursive: true }, (_event, filename) => {
            if (filename) onTouch(path.join(root.path, filename.toString()));
          });
          watcher.on("error", () => watcher.close());
          watchers.push(watcher);
        } catch {
          /* unwatchable root: no live updates for it */
        }
      }
      return {
        dispose: () => {
          for (const watcher of watchers.splice(0)) watcher.close();
        },
      };
    },
  };
}
