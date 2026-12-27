/*
 * What the user (or an agent, on their behalf) says counts as a project.
 *
 * Detection reads manifests, which is right most of the time and wrong in two ways: a folder that
 * is plainly its own thing has no manifest, or a manifest sits somewhere nobody thinks of as a
 * project (a test fixture). A declaration settles either, and always wins over detection.
 *
 * Like notes, declarations are kept apart from the regenerable index, behind a storage port. The
 * host decides where they live; they are not written into the repositories they describe.
 */

import { Emitter, type Disposable, type Event } from "./events.js";
import { normalizeGraphPath } from "./graph-model.js";
import type { ProjectNode, ProjectTopology } from "./project-topology.js";
import { resolveToNodeId, type WorkspaceRoot } from "./workspace-roots.js";

export const PROJECT_DECLARATIONS_VERSION = 1;
const MAX_DECLARATIONS = 500;
const MAX_NAME_CHARS = 80;

export interface ProjectDeclaration {
  /** The folder, as a node id (`services/billing`, or `.` for the workspace root). */
  path: string;
  /** True: this folder is a project. False: it is not one, whatever its manifests say. */
  isProject: boolean;
  /** What to call it. Absent: the manifest's name, or the folder's. */
  name?: string;
}

export interface ProjectDeclarationDocument {
  schemaVersion: number;
  declarations: ProjectDeclaration[];
}

/** Where declarations persist. read() returns whatever was stored (anything unreadable counts as
    empty); write() receives an already-normalized document. */
export interface ProjectDeclarationStorage {
  read(): unknown;
  write(document: ProjectDeclarationDocument): void;
}

function folderPath(value: string): string {
  return normalizeGraphPath(value.trim().replace(/\\/g, "/")).replace(/^\.\/+/, "").replace(/\/+$/, "") || ".";
}

export function normalizeProjectDeclarations(value: unknown): ProjectDeclaration[] {
  const rows = value && typeof value === "object" ? (value as { declarations?: unknown }).declarations : undefined;
  if (!Array.isArray(rows)) return [];
  const byPath = new Map<string, ProjectDeclaration>();
  for (const row of rows as unknown[]) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    if (typeof record.path !== "string" || !record.path.trim() || typeof record.isProject !== "boolean") continue;
    const path = folderPath(record.path);
    const name = typeof record.name === "string" ? record.name.trim().slice(0, MAX_NAME_CHARS) : "";
    byPath.set(path, { path, isProject: record.isProject, ...(record.isProject && name ? { name } : {}) });
  }
  return [...byPath.values()].slice(0, MAX_DECLARATIONS).sort((a, b) => a.path.localeCompare(b.path));
}

/** The detected topology with the declarations laid over it. */
export function applyProjectDeclarations(
  topology: ProjectTopology,
  declarations: readonly ProjectDeclaration[] | undefined,
): ProjectTopology {
  if (!declarations || declarations.length === 0) return topology;
  const projects = new Map<string, ProjectNode>(topology.projects.map((project) => [project.root, project]));
  const removed = new Set<string>();
  for (const declaration of declarations) {
    const root = folderPath(declaration.path);
    if (!declaration.isProject) {
      if (projects.delete(root)) removed.add(root);
      continue;
    }
    const detected = projects.get(root);
    const folder = root === "." ? "workspace" : root.slice(root.lastIndexOf("/") + 1);
    projects.set(root, detected
      ? { ...detected, name: declaration.name ?? detected.name, declared: true }
      : { id: root, root, name: declaration.name ?? folder, kind: "declared", manifestFiles: [], declared: true });
  }
  return {
    projects: [...projects.values()].sort((a, b) => a.root.localeCompare(b.root)),
    references: topology.references.filter((ref) => !removed.has(ref.from) && !removed.has(ref.to)),
  };
}

export interface ProjectBookOptions {
  roots: () => readonly WorkspaceRoot[];
  storage: ProjectDeclarationStorage;
  /** The indexed files. With them, a folder holding none is refused: a declaration on an empty
      or misspelled path would do nothing and look as if it had worked. */
  files?(): readonly string[];
}

export class ProjectBook implements Disposable {
  private readonly _emitter = new Emitter<readonly ProjectDeclaration[]>();
  /** Fires after a change; the host rebuilds the index so it takes effect. */
  readonly onDidChange: Event<readonly ProjectDeclaration[]> = this._emitter.event;

  constructor(private readonly _options: ProjectBookOptions) {}

  dispose(): void {
    this._emitter.dispose();
  }

  list(): ProjectDeclaration[] {
    return normalizeProjectDeclarations(this._options.storage.read());
  }

  /** Say that a folder is, or is not, a project. Replaces what was said about it before. */
  set(path: string, value: { isProject: boolean; name?: string }): ProjectDeclaration {
    const id = this._resolve(path);
    const files = this._options.files?.() ?? [];
    if (id !== "." && files.length > 0 && !files.some((file) => file.startsWith(`${id}/`))) {
      throw new Error(`Not a folder in the index: ${id}`);
    }
    const others = this.list().filter((entry) => entry.path !== id);
    if (others.length >= MAX_DECLARATIONS) throw new Error(`The map supports up to ${MAX_DECLARATIONS} project declarations.`);
    const name = value.name?.trim().slice(0, MAX_NAME_CHARS);
    const declaration: ProjectDeclaration = { path: id, isProject: value.isProject, ...(value.isProject && name ? { name } : {}) };
    this._write([...others, declaration]);
    return declaration;
  }

  /** Forget what was said about a folder, so detection decides again. */
  reset(path: string): boolean {
    const id = this._resolve(path);
    const all = this.list();
    const rest = all.filter((entry) => entry.path !== id);
    if (rest.length === all.length) return false;
    this._write(rest);
    return true;
  }

  /* The same forms note paths take: absolute, relative to the first folder, or root-qualified. */
  private _resolve(value: string): string {
    const path = folderPath(value);
    if (!value.trim()) throw new Error("A folder path is required.");
    const roots = this._options.roots();
    const first = roots[0];
    if (!first) throw new Error("No workspace folder is open.");
    if (path === ".") {
      if (roots.length > 1) throw new Error("Name one of the workspace folders; there are several.");
      return ".";
    }
    /* A whole workspace folder, by name or by location. */
    const root = roots.find((entry) => entry.path.toLowerCase() === path.toLowerCase() || (roots.length > 1 && entry.name === path));
    if (root) return roots.length > 1 ? root.name : ".";
    const id = resolveToNodeId(roots, path);
    if (!id) throw new Error(`Only workspace folders can be declared: ${value}`);
    return id;
  }

  private _write(declarations: ProjectDeclaration[]): void {
    const document: ProjectDeclarationDocument = {
      schemaVersion: PROJECT_DECLARATIONS_VERSION,
      declarations: normalizeProjectDeclarations({ declarations }),
    };
    this._options.storage.write(document);
    this._emitter.fire(document.declarations);
  }
}

/** One request to change what counts as a project, from an agent or a protocol client:
    `{ path, state: "project" | "not_project" | "detected", name? }`. `settled` resolves once the
    index reflects the change, so the answer is not given while the old projects still stand. */
export async function applyProjectSetting(
  book: ProjectBook,
  args: Record<string, unknown>,
  settled: () => Promise<void>,
): Promise<Record<string, unknown>> {
  const fail = (message: string) => ({ ok: false, code: "bad_request", message, error: message });
  const path = typeof args.path === "string" ? args.path : "";
  const state = args.state;
  if (state !== "project" && state !== "not_project" && state !== "detected") return fail("`state` is one of project, not_project, detected.");
  try {
    const changed = state === "detected"
      ? book.reset(path)
      : Boolean(book.set(path, { isProject: state === "project", ...(typeof args.name === "string" ? { name: args.name } : {}) }));
    if (changed) await settled();
    return { ok: true, declarations: book.list() };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
