/* Node implementations of the indexer ports (indexer-ports.ts): the filesystem, git through the
   git CLI, the background worker, and caches as files in a directory under the first root. */

import * as fs from "fs";
import * as path from "path";
import { gitToplevel, ignoredPaths, listRepoFiles } from "./git-discovery.js";
import { collectGitHistory, normalizeAbsPath } from "./git-log.js";
import { GraphWorkerClient } from "./graph-worker-client.js";
import type { FileReader, GitPort, GraphIndexerPorts, MapStorage, WorkspaceRoot } from "@blacksite-agent/map-core";

export const nodeFileReader: FileReader = {
  async stat(absolutePath) {
    try {
      const stat = await fs.promises.stat(absolutePath);
      return stat.isFile() ? { mtimeMs: Math.trunc(stat.mtimeMs), size: stat.size } : null;
    } catch {
      return null;
    }
  },
  async read(absolutePath) {
    try {
      return await fs.promises.readFile(absolutePath, "utf8");
    } catch {
      return null;
    }
  },
};

export const nodeGit: GitPort = {
  toplevel: gitToplevel,
  listFiles: listRepoFiles,
  ignored: ignoredPaths,
  history: (rootPath, maxCommits) => collectGitHistory(rootPath, maxCommits),
  normalize: normalizeAbsPath,
};

/** Keep a state folder out of git without touching the repository's own .gitignore: a
    `.gitignore` of `*` inside the folder ignores the folder and itself (the convention pytest,
    mypy and ruff caches use). An existing `.gitignore` there is left alone, so a team that wants
    to commit the folder can. */
export function ensureGitIgnoredDir(dir: string): void {
  const marker = path.join(dir, ".gitignore");
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, "# Map caches and notes, kept out of git. Delete this file to commit the folder.\n*\n", "utf8");
  } catch {
    /* A read-only checkout still indexes; it just cannot write state. */
  }
}

/** Caches as files in `dirName` under the first workspace root. They are derived data, so it is
    fine if that choice shifts across sessions when folders are reordered. With `ignoreInGit`, the
    folder is kept out of git when first created (see ensureGitIgnoredDir). */
export function directoryStorage(roots: () => readonly WorkspaceRoot[], dirName: string, ignoreInGit = false): MapStorage {
  const pathOf = (name: string): string | null => {
    const root = roots()[0];
    return root ? path.join(root.path, dirName, name) : null;
  };
  return {
    path: pathOf,
    read(name) {
      const location = pathOf(name);
      if (!location) return null;
      try {
        return fs.readFileSync(location, "utf8");
      } catch {
        return null;
      }
    },
    write(name, text) {
      const location = pathOf(name);
      if (!location) return;
      const dir = path.dirname(location);
      if (ignoreInGit) ensureGitIgnoredDir(dir);
      else if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(location, text, "utf8");
    },
  };
}

export function setImmediateYield(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface NodeIndexerPortOptions {
  roots: () => readonly WorkspaceRoot[];
  /** Directory under the first root that holds the caches: the host's own state directory. */
  cacheDirName: string;
  /** Absolute path of the bundled worker script, or null to run jobs inline. */
  workerScript: string | null;
  /** Keep the cache folder out of git (a standalone Map's own folder). A host whose state folder
      holds other things leaves this off. */
  ignoreCacheInGit?: boolean;
}

/** Filesystem, git, worker and on-disk caches. A host adds its own enumerator, watcher and
    roots-changed event (vscode-ports.ts for the extension). */
export function nodeIndexerPorts(options: NodeIndexerPortOptions): GraphIndexerPorts {
  return {
    files: nodeFileReader,
    git: nodeGit,
    storage: directoryStorage(options.roots, options.cacheDirName, options.ignoreCacheInGit === true),
    jobs: new GraphWorkerClient(options.workerScript),
    yieldNow: setImmediateYield,
  };
}
