/* openMapEngine(dir): the whole Map over one or more folders on disk, with Node's ports — git-aware
   discovery with a walker for the rest, a recursive watcher, the background worker, caches and
   notes in a directory under the first folder. */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import {
  buildWorkspaceRoots,
  createMapEngine,
  defaultMapConfig,
  type GraphConfig,
  type MapEngine,
  type QueryWording,
} from "@blacksite-agent/map-core";
import { nodeIndexerPorts } from "./node-ports.js";
import { nodeFileEnumerator } from "./walker.js";
import { nodeFileWatcher } from "./watcher.js";
import { fileNoteStorage } from "./notes-storage.js";
import { defaultDeclarationsFile, fileProjectDeclarationStorage } from "./project-storage.js";

/** Where caches and notes live under the first folder, unless the host names its own. */
export const DEFAULT_CACHE_DIR = ".blacksite-map";
export const NOTES_FILE = "notes.json";

export interface OpenMapEngineOptions {
  /** Directory under the first folder for caches and notes. Never indexed. */
  cacheDir?: string;
  /** The worker script for heavy jobs. Default: this package's built worker when present;
      null runs jobs inline on the calling thread. */
  workerScript?: string | null;
  /** Watch the folders for changes (default true). Without it, call flush() or rebuild(). */
  watch?: boolean;
  /** Where project declarations are kept. Default: the user's own file, shared with every host
      (defaultDeclarationsFile()); null keeps them in memory. */
  declarationsFile?: string | null;
  /** Settings on top of the defaults. */
  config?: Partial<GraphConfig>;
  /** Replacements for the sentences query results carry. */
  wording?: Partial<QueryWording>;
}

/** This package's built worker (dist/worker/graph-worker.js), or null when running from source or
    from a bundle that does not ship it. */
export function defaultWorkerScript(): string | null {
  try {
    const file = fileURLToPath(new URL("./worker/graph-worker.js", import.meta.url));
    return fs.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

export async function openMapEngine(dirs: string | readonly string[], options: OpenMapEngineOptions = {}): Promise<MapEngine> {
  const folders = (typeof dirs === "string" ? [dirs] : [...dirs]).map((dir) => {
    const absolute = path.resolve(dir);
    return { name: path.basename(absolute) || absolute, path: absolute };
  });
  if (folders.length === 0) throw new Error("openMapEngine needs at least one folder.");
  const roots = buildWorkspaceRoots(folders);
  const getRoots = () => roots;
  const cacheDir = options.cacheDir ?? DEFAULT_CACHE_DIR;
  const config = defaultMapConfig({ ...options.config, neverIndex: [cacheDir, ...(options.config?.neverIndex ?? [])] });
  const workerScript = options.workerScript === undefined ? defaultWorkerScript() : options.workerScript;
  const ports = {
    ...nodeIndexerPorts({ roots: getRoots, cacheDirName: cacheDir, workerScript, ignoreCacheInGit: true }),
    enumerate: nodeFileEnumerator,
    ...(options.watch === false ? {} : { watcher: nodeFileWatcher(getRoots) }),
  };
  const notesPath = path.join(roots[0]!.path, cacheDir, NOTES_FILE);
  const declarationsFile = options.declarationsFile === undefined ? defaultDeclarationsFile() : options.declarationsFile;
  return createMapEngine({
    roots: getRoots,
    ports,
    config: () => config,
    notes: fileNoteStorage(() => notesPath, true),
    ...(declarationsFile === null ? {} : { declarations: fileProjectDeclarationStorage(getRoots, () => declarationsFile) }),
    fileExists: (absolutePath) => fs.existsSync(absolutePath),
    wording: options.wording,
  });
}
