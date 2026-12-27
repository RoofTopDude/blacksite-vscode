/* Project declarations as one JSON file per user, outside the repositories they describe.

   Entries are filed under the repository a folder belongs to (its remote when it has one), with
   paths relative to that repository, so what was said about a project holds in another clone, in a
   worktree, and whether the repository is opened alone or among twenty others. */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { ProjectDeclaration, ProjectDeclarationStorage, WorkspaceRoot } from "@blacksite-agent/map-core";

/** Where the CLI, the MCP server and the editor all keep declarations unless told otherwise. */
export function defaultDeclarationsFile(): string {
  return path.join(os.homedir(), ".blacksite-map", "projects.json");
}

export interface RepositoryLocation {
  /** What the entries are filed under. */
  key: string;
  /** The folder, relative to the top of its repository; `.` at the top. */
  prefix: string;
}

/** A remote as `host/owner/repo`: the same for https and ssh, and never carrying a credential.
    Null for a remote that is a path on this machine. */
export function normalizeRemoteUrl(url: string): string | null {
  const text = url.trim();
  const clean = (value: string) => value.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    /* scp form, [user@]host:path. A host of one letter is a Windows drive. */
    const scp = /^(?:[^@/\\]+@)?([^:/\\@]{2,}):(.+)$/.exec(text);
    return scp ? `${scp[1]!.toLowerCase()}/${clean(scp[2]!)}` : null;
  }
  try {
    const parsed = new URL(text);
    if (parsed.protocol === "file:" || !parsed.host) return null;
    return `${parsed.host.toLowerCase()}/${clean(parsed.pathname)}`;
  } catch {
    return null;
  }
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/* The git directory shared by every worktree of the repository whose top is `dir`, or null. */
function gitCommonDir(dir: string): string | null {
  const dotGit = path.join(dir, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return dotGit;
  const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readText(dotGit) ?? "");
  if (!pointer) return null;
  const gitDir = path.resolve(dir, pointer[1]!);
  const common = readText(path.join(gitDir, "commondir"))?.trim();
  return common ? path.resolve(gitDir, common) : gitDir;
}

function remoteOf(commonDir: string): string | null {
  const config = readText(path.join(commonDir, "config"));
  if (!config) return null;
  let section: string | null = null;
  let first: string | null = null;
  for (const line of config.split(/\r?\n/)) {
    const header = /^\s*\[\s*([^\]\s]+)(?:\s+"([^"]*)")?\s*\]/.exec(line);
    if (header) {
      section = header[1]!.toLowerCase() === "remote" ? header[2] ?? "" : null;
      continue;
    }
    if (section === null) continue;
    const url = /^\s*url\s*=\s*(.+?)\s*$/i.exec(line);
    if (!url) continue;
    if (section === "origin") return normalizeRemoteUrl(url[1]!);
    first ??= normalizeRemoteUrl(url[1]!);
  }
  return first;
}

const comparable = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);

export function locateRepository(folder: string): RepositoryLocation {
  const absolute = path.resolve(folder);
  for (let dir = absolute; ; dir = path.dirname(dir)) {
    const common = gitCommonDir(dir);
    if (common) {
      const remote = remoteOf(common);
      return {
        key: remote ? `git:${remote}` : `gitdir:${comparable(common)}`,
        prefix: path.relative(dir, absolute).replace(/\\/g, "/") || ".",
      };
    }
    if (path.dirname(dir) === dir) return { key: `dir:${comparable(absolute)}`, prefix: "." };
  }
}

interface StoredFile {
  schemaVersion: 1;
  repositories: Record<string, ProjectDeclaration[]>;
}

function readStored(file: string): StoredFile {
  const empty: StoredFile = { schemaVersion: 1, repositories: {} };
  const text = readText(file);
  if (text === null) return empty;
  try {
    const parsed = JSON.parse(text) as Partial<StoredFile>;
    if (!parsed.repositories || typeof parsed.repositories !== "object") return empty;
    const repositories: StoredFile["repositories"] = {};
    for (const [key, rows] of Object.entries(parsed.repositories)) {
      if (Array.isArray(rows)) repositories[key] = rows.filter((row) => row && typeof row.path === "string");
    }
    return { schemaVersion: 1, repositories };
  } catch {
    return empty;
  }
}

const within = (prefix: string, target: string): string | null =>
  prefix === "." ? target
    : target === prefix ? "."
      : target.startsWith(`${prefix}/`) ? target.slice(prefix.length + 1)
        : null;

const joined = (prefix: string, relative: string): string =>
  prefix === "." ? relative : relative === "." ? prefix : `${prefix}/${relative}`;

/** Declarations for the folders currently open, in the Map's own path form. */
export function fileProjectDeclarationStorage(
  roots: () => readonly WorkspaceRoot[],
  filePath: () => string | null,
): ProjectDeclarationStorage {
  const open = () => {
    const all = roots();
    return all.map((root) => ({ name: all.length > 1 ? root.name : null, ...locateRepository(root.path) }));
  };
  const read = (stored: StoredFile, folders: ReturnType<typeof open>): ProjectDeclaration[] => {
    const out: ProjectDeclaration[] = [];
    for (const folder of folders) {
      for (const row of stored.repositories[folder.key] ?? []) {
        const relative = within(folder.prefix, row.path);
        if (relative === null) continue;
        const inWorkspace = folder.name === null ? relative : relative === "." ? folder.name : `${folder.name}/${relative}`;
        out.push({ ...row, path: inWorkspace });
      }
    }
    return out;
  };

  return {
    read() {
      const file = filePath();
      return file ? { declarations: read(readStored(file), open()) } : null;
    },
    write(document) {
      const file = filePath();
      if (!file) return;
      const stored = readStored(file);
      const folders = open();
      /* Only what changed is written back: two open folders can be the same repository, and
         entries for folders that are not open must survive. */
      const before = new Map(read(stored, folders).map((row) => [row.path, JSON.stringify(row)]));
      const after = new Map(document.declarations.map((row) => [row.path, row]));
      const apply = (workspacePath: string, row: ProjectDeclaration | null) => {
        for (const folder of folders) {
          const relative = folder.name === null ? workspacePath
            : workspacePath === folder.name ? "."
              : workspacePath.startsWith(`${folder.name}/`) ? workspacePath.slice(folder.name.length + 1)
                : null;
          if (relative === null) continue;
          const target = joined(folder.prefix, relative);
          const rows = (stored.repositories[folder.key] ?? []).filter((entry) => entry.path !== target);
          if (row) rows.push({ ...row, path: target });
          if (rows.length > 0) stored.repositories[folder.key] = rows.sort((a, b) => a.path.localeCompare(b.path));
          else delete stored.repositories[folder.key];
          return;
        }
      };
      for (const previous of before.keys()) if (!after.has(previous)) apply(previous, null);
      for (const [workspacePath, row] of after) {
        if (before.get(workspacePath) !== JSON.stringify(row)) apply(workspacePath, row);
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
      fs.renameSync(temp, file);
    },
  };
}
