/* Durable Codebase Map "working memory": notes the agent (and the user) attach to a single file or
   to a relation between two files, kept apart from the regenerable index so a re-index can never
   destroy one. This module is the rules — shape, normalization, caps, duplicate and revision
   handling, path validation, and the dispatch() surface behind the map_note_* tools — over a
   NoteStorage port. GraphAnnotationStore (src/graph-annotation-store.ts) is the extension's
   file-backed adapter. */

import { Emitter, type Disposable, type Event } from "./events.js";
import { fromNodeId, toNodeId, type WorkspaceRoot } from "./workspace-roots.js";

export const NOTES_SCHEMA_VERSION = 3;
const MAX_NOTE_CHARS = 1000;
const MAX_TITLE_CHARS = 80;
const MAX_ANNOTATIONS = 500;
const MAX_HISTORY = 5;

/** What kind of insight a note records — lets the agent classify *why* it's
    worth keeping, not just what it says. Purely descriptive metadata, shown
    as a colored badge on the map and in the Notes timeline. */
export const NOTE_CATEGORIES = ["architecture", "gotcha", "todo", "risk", "question"] as const;
export type NoteCategory = (typeof NOTE_CATEGORIES)[number];

/** What kind of relationship an edge-scoped note is about, when the file pair
    carries more than one (e.g. both an import and an event flow). Purely
    descriptive — not a foreign key into a specific GraphEdge.id. */
export const RELATION_KINDS = [
  "import", "api", "event", "data", "config", "call", "reference", "inheritance", "other",
] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];

/** A prior note's text, displaced by an update() merge — bounded trail kept
    so the map can show "revised N×" without unbounded growth. */
export interface GraphAnnotationRevision {
  note: string;
  sessionId?: string;
  updatedAt: string;
}

export interface GraphAnnotation {
  id: string;
  /** "edge" links two files (`to` present); "node" is a single-file note.
      Absent = "edge" (schema v1 back-compat — every v1 row has both from/to). */
  scope?: "edge" | "node";
  from: string;
  /** Required when scope is "edge"; absent for node-scoped notes. */
  to?: string;
  kind: "ai" | "user";
  author: "agent" | "user";
  /** Short scannable heading (<= MAX_TITLE_CHARS), shown above the note body. */
  title?: string;
  /** What kind of insight this is — see NOTE_CATEGORIES. */
  category?: NoteCategory;
  /** Which relationship this edge-scoped note is about, when the file pair
      carries more than one kind of edge. Only meaningful when scope is "edge". */
  relationKind?: RelationKind;
  note: string;
  createdAt: string;
  updatedAt: string;
  sessionId?: string;
  /** Prior note text, most recent first, capped at MAX_HISTORY. */
  history?: GraphAnnotationRevision[];
}

export interface GraphAnnotationDocument {
  schemaVersion: number;
  updatedAt: string | null;
  annotations: GraphAnnotation[];
}

export interface GraphAnnotationContext {
  sessionId: string;
}

/* Neutral names for the note types. The GraphAnnotation* names stay for the extension, which
   used them first; new code should prefer these. */
export type MapNote = GraphAnnotation;
export type MapNoteRevision = GraphAnnotationRevision;
export type MapNoteDocument = GraphAnnotationDocument;
export type MapNoteContext = GraphAnnotationContext;

/** Where notes persist. read() returns whatever was stored (null or anything unparseable reads
    as an empty document); write() receives an already-normalized document. */
export interface NoteStorage {
  read(): unknown;
  write(document: GraphAnnotationDocument): void;
}

export interface NoteBookOptions {
  roots: () => readonly WorkspaceRoot[];
  storage: NoteStorage;
  /** Whether a file exists on disk, for endpoints the index has not seen yet. Absent: only
      indexed files can carry a note once a node lookup is set. */
  exists?(absolutePath: string): boolean;
  /** The error for an endpoint the index does not know. Default: "Not a file in the index: <id>". */
  unknownFileMessage?(id: string): string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function newNoteId(): string {
  return `gl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function defaultNoteDocument(): GraphAnnotationDocument {
  return { schemaVersion: NOTES_SCHEMA_VERSION, updatedAt: null, annotations: [] };
}

/** Whether a note's end is this file, or a folder the file is in. */
export function noteCovers(end: string | undefined, file: string): boolean {
  return end !== undefined && (end === file || file.startsWith(`${end}/`));
}

/** The notes that apply to a file: its own first, then those on folders above it, nearest first. */
export function notesFor(notes: readonly GraphAnnotation[], file: string): GraphAnnotation[] {
  const depth = (note: GraphAnnotation): number => Math.max(
    noteCovers(note.from, file) ? note.from.length : 0,
    noteCovers(note.to, file) ? note.to!.length : 0,
  );
  return notes.filter((note) => noteCovers(note.from, file) || noteCovers(note.to, file)).sort((a, b) => depth(b) - depth(a));
}

/** Also used by agent-session.ts's note-enforcement dirty-file tracker, so a
    path recorded there and a path recorded here always normalize identically
    — the two must agree for "a note was left for this file" to match. */
export function normalizeStoredPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function normalizeRevision(value: unknown): GraphAnnotationRevision | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const note = typeof record.note === "string" ? record.note.trim().slice(0, MAX_NOTE_CHARS) : "";
  if (!note) return null;
  return {
    note,
    updatedAt: typeof record.updatedAt === "string" && record.updatedAt ? record.updatedAt : nowIso(),
    ...(typeof record.sessionId === "string" && record.sessionId ? { sessionId: record.sessionId } : {}),
  };
}

function normalizeTitle(value: unknown): string | undefined {
  const title = typeof value === "string" ? value.trim().slice(0, MAX_TITLE_CHARS) : "";
  return title || undefined;
}

export function normalizeCategory(value: unknown): NoteCategory | undefined {
  return typeof value === "string" && (NOTE_CATEGORIES as readonly string[]).includes(value)
    ? (value as NoteCategory)
    : undefined;
}

export function normalizeRelationKind(value: unknown): RelationKind | undefined {
  return typeof value === "string" && (RELATION_KINDS as readonly string[]).includes(value)
    ? (value as RelationKind)
    : undefined;
}

function normalizeAnnotation(value: unknown): GraphAnnotation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const from = typeof record.from === "string" ? normalizeStoredPath(record.from) : "";
  const note = typeof record.note === "string" ? record.note.trim().slice(0, MAX_NOTE_CHARS) : "";
  /* Schema v1 rows carry no `scope` but always have both from/to populated
     (enforced at write time) — absent scope means "edge", losslessly. */
  const scope: "edge" | "node" = record.scope === "node" ? "node" : "edge";
  const to = scope === "edge" && typeof record.to === "string" ? normalizeStoredPath(record.to) : "";
  if (!from || !note) return null;
  if (scope === "edge" && !to) return null;

  const history = Array.isArray(record.history)
    ? record.history.map(normalizeRevision).filter((r): r is GraphAnnotationRevision => r !== null).slice(0, MAX_HISTORY)
    : [];
  const title = normalizeTitle(record.title);
  const category = normalizeCategory(record.category);
  /* relationKind only makes sense on an edge-scoped note. */
  const relationKind = scope === "edge" ? normalizeRelationKind(record.relationKind) : undefined;

  return {
    id: typeof record.id === "string" && record.id.trim() ? record.id.trim() : newNoteId(),
    scope,
    from,
    ...(scope === "edge" ? { to } : {}),
    kind: record.kind === "user" ? "user" : "ai",
    author: record.author === "user" ? "user" : "agent",
    ...(title ? { title } : {}),
    ...(category ? { category } : {}),
    ...(relationKind ? { relationKind } : {}),
    note,
    createdAt: typeof record.createdAt === "string" && record.createdAt ? record.createdAt : nowIso(),
    updatedAt: typeof record.updatedAt === "string" && record.updatedAt ? record.updatedAt : nowIso(),
    ...(typeof record.sessionId === "string" && record.sessionId ? { sessionId: record.sessionId } : {}),
    ...(history.length ? { history } : {}),
  };
}

export function normalizeNoteDocument(value: unknown): GraphAnnotationDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaultNoteDocument();
  const record = value as Record<string, unknown>;
  return {
    schemaVersion: typeof record.schemaVersion === "number" ? record.schemaVersion : NOTES_SCHEMA_VERSION,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
    annotations: Array.isArray(record.annotations)
      ? record.annotations.map(normalizeAnnotation).filter((a): a is GraphAnnotation => a !== null).slice(0, MAX_ANNOTATIONS)
      : [],
  };
}

export class NoteBook implements Disposable {
  private readonly _emitter = new Emitter<GraphAnnotationDocument>();
  readonly onDidChange: Event<GraphAnnotationDocument> = this._emitter.event;

  /** Set by the host to reject links to files that aren't map nodes. */
  private _knownNodes: (() => ReadonlySet<string> | null) | null = null;

  constructor(private readonly _options: NoteBookOptions) {}

  dispose(): void {
    this._emitter.dispose();
  }

  setNodeLookup(lookup: () => ReadonlySet<string> | null): void {
    this._knownNodes = lookup;
  }

  read(): GraphAnnotationDocument {
    return normalizeNoteDocument(this._options.storage.read());
  }

  /** `to` omitted (or equal to `from`) creates a node-scoped note on a single
      file; otherwise an edge-scoped note linking two files. */
  add(input: {
    from: string;
    to?: string;
    note: string;
    kind: "ai" | "user";
    author: "agent" | "user";
    sessionId?: string;
    title?: string;
    category?: NoteCategory;
    relationKind?: RelationKind;
  }): GraphAnnotation {
    const from = this._validatePath(input.from);
    const to = input.to && input.to.trim() ? this._validatePath(input.to) : undefined;
    if (to && from === to) throw new Error("A relation must connect two different files.");
    const scope: "edge" | "node" = to ? "edge" : "node";
    const note = input.note.trim().slice(0, MAX_NOTE_CHARS);
    if (!note) throw new Error("A note needs non-empty text.");
    const title = normalizeTitle(input.title);
    const category = normalizeCategory(input.category);
    const relationKind = scope === "edge" ? normalizeRelationKind(input.relationKind) : undefined;

    const document = this.read();
    const duplicate = document.annotations.find((a) => a.scope === scope && a.from === from && (a.to ?? undefined) === to && a.note === note);
    if (duplicate) return duplicate;
    if (document.annotations.length >= MAX_ANNOTATIONS) {
      throw new Error(`The map supports up to ${MAX_ANNOTATIONS} notes.`);
    }

    const timestamp = nowIso();
    const annotation: GraphAnnotation = {
      id: newNoteId(),
      scope,
      from,
      ...(to ? { to } : {}),
      kind: input.kind,
      author: input.author,
      ...(title ? { title } : {}),
      ...(category ? { category } : {}),
      ...(relationKind ? { relationKind } : {}),
      note,
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    };
    document.annotations.push(annotation);
    this._write(document);
    return annotation;
  }

  /** Merge new text into an existing note, keeping the displaced text as a
      bounded revision so repeated agent runs read as refinement, not churn.
      title/category/relationKind are patched in place (no revision trail —
      only the note body is worth tracking refinement of). */
  update(input: {
    id: string;
    note: string;
    sessionId?: string;
    title?: string;
    category?: NoteCategory;
    relationKind?: RelationKind;
  }): GraphAnnotation {
    const id = input.id.trim();
    if (!id) throw new Error("A note id is required.");
    const note = input.note.trim().slice(0, MAX_NOTE_CHARS);
    if (!note) throw new Error("A note needs non-empty text.");

    const document = this.read();
    const existing = document.annotations.find((a) => a.id === id);
    if (!existing) throw new Error(`No map note with id ${id}.`);

    const revision: GraphAnnotationRevision = {
      note: existing.note,
      updatedAt: existing.updatedAt,
      ...(existing.sessionId ? { sessionId: existing.sessionId } : {}),
    };
    existing.history = [revision, ...(existing.history ?? [])].slice(0, MAX_HISTORY);
    existing.note = note;
    existing.updatedAt = nowIso();
    if (input.sessionId) existing.sessionId = input.sessionId;
    const title = normalizeTitle(input.title);
    if (title) existing.title = title;
    const category = normalizeCategory(input.category);
    if (category) existing.category = category;
    if (existing.scope === "edge") {
      const relationKind = normalizeRelationKind(input.relationKind);
      if (relationKind) existing.relationKind = relationKind;
    }

    this._write(document);
    return existing;
  }

  remove(id: string): boolean {
    const document = this.read();
    const before = document.annotations.length;
    document.annotations = document.annotations.filter((a) => a.id !== id.trim());
    if (document.annotations.length === before) return false;
    this._write(document);
    return true;
  }

  list(pathFilter?: string, categoryFilter?: NoteCategory): GraphAnnotation[] {
    let annotations = this.read().annotations;
    if (pathFilter) {
      /* For a file: its notes and its folders'. For a folder: everything noted inside it too. */
      const filter = normalizeStoredPath(pathFilter).replace(/\/+$/, "");
      const touches = (end: string | undefined): boolean => noteCovers(end, filter) || (end !== undefined && end.startsWith(`${filter}/`));
      annotations = annotations.filter((a) => touches(a.from) || touches(a.to));
    }
    if (categoryFilter) annotations = annotations.filter((a) => a.category === categoryFilter);
    return annotations;
  }

  /* ── Agent tool surface (map_note_add / map_note_list / map_note_update / map_note_remove) ── */

  async dispatch(op: string, payload: Record<string, unknown>, ctx: GraphAnnotationContext): Promise<Record<string, unknown>> {
    try {
      switch (op) {
        case "add":
        case "link": { // "link" kept as an alias so any in-flight sessions using the old tool name still resolve.
          const rawTo = typeof payload.to === "string" ? payload.to.trim() : "";
          const annotation = this.add({
            from: String(payload.from ?? ""),
            to: rawTo || undefined,
            note: String(payload.note ?? ""),
            kind: "ai",
            author: "agent",
            sessionId: ctx.sessionId,
            title: typeof payload.title === "string" ? payload.title : undefined,
            category: normalizeCategory(payload.category),
            relationKind: normalizeRelationKind(payload.relationKind),
          });
          return { ok: true, note: annotation };
        }
        case "update": {
          const id = String(payload.id ?? payload.linkId ?? "").trim();
          if (!id) return { ok: false, error: "id is required." };
          const annotation = this.update({
            id,
            note: String(payload.note ?? ""),
            sessionId: ctx.sessionId,
            title: typeof payload.title === "string" ? payload.title : undefined,
            category: normalizeCategory(payload.category),
            relationKind: normalizeRelationKind(payload.relationKind),
          });
          return { ok: true, note: annotation };
        }
        case "list": {
          const filter = typeof payload.path === "string" && payload.path.trim() ? payload.path : undefined;
          const categoryFilter = normalizeCategory(payload.category);
          return { ok: true, notes: this.list(filter, categoryFilter) };
        }
        case "remove": {
          const id = String(payload.id ?? payload.linkId ?? "").trim();
          if (!id) return { ok: false, error: "id is required." };
          const removed = this.remove(id);
          return removed ? { ok: true, removed: id } : { ok: false, error: `No map note with id ${id}.` };
        }
        default:
          return { ok: false, error: `Unknown map operation: ${op}` };
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Resolve an agent- or user-supplied path to a canonical node id. Accepts
      an absolute path under any open folder, a plain relative path (assumed
      to be under the first folder — the common single-root shape), or an
      already folder-qualified id ("my-app/src/foo.ts") for multi-root. */
  private _validatePath(value: string): string {
    const normalized = normalizeStoredPath(value);
    if (!normalized) throw new Error("A relation endpoint path is required.");
    const roots = this._options.roots();
    const root0 = roots[0];
    if (!root0) throw new Error("No workspace folder is open.");

    const isAbsolute = normalized.startsWith("/") || /^[a-zA-Z]:\//.test(normalized);
    let id: string | null;
    if (isAbsolute) {
      id = toNodeId(roots, normalized);
    } else {
      const asAbsolute = (roots.length > 1 ? fromNodeId(roots, normalized) : null) ?? fromNodeId([root0], normalized);
      id = asAbsolute ? toNodeId(roots, asAbsolute) : null;
    }
    if (!id) throw new Error(`Only workspace files can be linked on the map: ${value}`);

    const known = this._knownNodes?.();
    /* A folder is annotated by the files in it: any indexed file under it makes it real. */
    if (known && !known.has(id) && ![...known].some((file) => file.startsWith(`${id}/`))) {
      /* Fall back to disk existence so links still work before first index. */
      const absolute = fromNodeId(roots, id);
      if (!absolute || !this._options.exists?.(absolute)) {
        throw new Error(this._options.unknownFileMessage?.(id) ?? `Not a file in the index: ${id}`);
      }
    }
    return id;
  }

  private _write(document: GraphAnnotationDocument): void {
    const normalized = normalizeNoteDocument({
      ...document,
      schemaVersion: NOTES_SCHEMA_VERSION,
      updatedAt: nowIso(),
      annotations: document.annotations,
    });
    this._options.storage.write(normalized);
    this._emitter.fire(normalized);
  }
}
