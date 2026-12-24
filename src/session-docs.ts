import * as fs from "fs";
import * as path from "path";
import type * as vscode from "vscode";
import { atomicWriteFile, readJsonFile } from "./shared/durable-file.js";

/**
 * Where conversations, their archived history and run checkpoints are kept.
 *
 * These used to live in `workspaceState`. VS Code stores all of an extension's workspace state as
 * ONE JSON value, and every `update()` — of any key, however small — re-serializes that whole
 * value and sends it through the window's renderer process to be written to SQLite. With ten full
 * histories and twenty-five archived sessions that value reached 24 MB, and it was rewritten two or
 * three times at the end of every turn (and once per tool round for checkpoints), on the same
 * process that was drawing the final reply. A write in flight when the window died was lost with
 * it, because the renderer was the thing doing the writing.
 *
 * So each document is now its own JSON file under the workspace's `storageUri`, written atomically
 * (temp file + rename) and synchronously from the extension host: a save is on disk before the
 * next statement runs, and it does not depend on the window surviving. Only the document that
 * changed is written.
 *
 * A window with no folder open has no `storageUri`; there the documents fall back to
 * `workspaceState` under their own keys, which is what tests' fake contexts use as well.
 */
export interface SessionDocs {
  /** True when documents are files the extension host writes itself (not window-backed state). */
  readonly durable: boolean;
  get<T>(name: string): T | undefined;
  /** Store `value` under `name`; `undefined` removes it. Failures are reported, never thrown. */
  set(name: string, value: unknown): void;
}

/** Document names are `[dir/]leaf`; ids embedded in them are reduced to filename-safe text. */
export function docId(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
  return safe || "_";
}

export class FileSessionDocs implements SessionDocs {
  readonly durable = true;
  /** Small, frequently read documents. Large per-session ones are read from disk on demand. */
  private readonly _cache = new Map<string, unknown>();

  constructor(readonly root: string, private readonly _onError: (message: string) => void = defaultReport) {}

  private _file(name: string): string {
    return path.join(this.root, `${name}.json`);
  }

  private _cacheable(name: string): boolean {
    return !name.includes("/") || name.endsWith("/index");
  }

  get<T>(name: string): T | undefined {
    if (this._cache.has(name)) return this._cache.get(name) as T | undefined;
    const value = readJsonFile(this._file(name));
    const result = value === null ? undefined : (value as T);
    if (this._cacheable(name)) this._cache.set(name, result);
    return result;
  }

  set(name: string, value: unknown): void {
    const file = this._file(name);
    try {
      if (value === undefined) {
        fs.rmSync(file, { force: true });
      } else {
        // Compact JSON and no .bak: these are hot-path writes of up to a few MB, and the rename
        // already rules out a torn file.
        atomicWriteFile(file, JSON.stringify(value), { backup: false });
      }
      if (this._cacheable(name)) this._cache.set(name, value);
      else this._cache.delete(name);
    } catch (error) {
      // Keep the in-memory view consistent with what the caller asked for, so this window keeps
      // working; only durability across a restart is lost, and that is what gets reported.
      if (this._cacheable(name)) this._cache.set(name, value);
      this._onError(`Could not save ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export class MementoSessionDocs implements SessionDocs {
  readonly durable = false;
  constructor(private readonly _memento: vscode.Memento) {}

  get<T>(name: string): T | undefined {
    return this._memento.get<T>(mementoKey(name));
  }

  set(name: string, value: unknown): void {
    void Promise.resolve(this._memento.update(mementoKey(name), value)).then(undefined, () => undefined);
  }
}

function mementoKey(name: string): string {
  return `blacksite.docs/${name}`;
}

function defaultReport(message: string): void {
  console.warn(`[Blacksite] ${message}`);
}

// ── Legacy workspaceState layout ─────────────────────────────────────────────

export const LEGACY_ACTIVE_KEY = "blacksite.session.active";
export const LEGACY_HISTORY_KEY = "blacksite.session.history";
export const LEGACY_FULL_HISTORY_KEY = "blacksite.session.full_history";
export const LEGACY_CHECKPOINT_KEY = "blacksite.checkpoint.active";

/** Archived sessions kept, and full uncompressed transcripts kept. */
export const MAX_SESSIONS = 25;
export const MAX_FULL_SESSIONS = 10;

interface LegacySession {
  sessionId?: unknown;
  messages?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  model?: unknown;
}

/** One archived session's listing, kept in `history/index` so the list never opens the sessions. */
export interface HistoryIndexEntry {
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  model: string;
  firstMessage: string;
  messageCount: number;
}

export function firstUserText(messages: ReadonlyArray<{ role?: unknown; content?: unknown }>): string {
  const first = messages.find((m) => m.role === "user");
  if (!first) return "(empty session)";
  const text = typeof first.content === "string"
    ? first.content
    : Array.isArray(first.content)
      ? (first.content as Array<{ type?: string; text?: string }>)
          .filter((b) => b.type === "text")
          .map((b) => b.text ?? "")
          .join("")
      : "";
  return text.slice(0, 80) + (text.length > 80 ? "…" : "");
}

export function historyEntryFor(session: LegacySession & { sessionId: string; messages: Array<{ role?: unknown; content?: unknown }> }): HistoryIndexEntry {
  return {
    sessionId: session.sessionId,
    createdAt: typeof session.createdAt === "number" ? session.createdAt : 0,
    updatedAt: typeof session.updatedAt === "number" ? session.updatedAt : 0,
    model: typeof session.model === "string" ? session.model : "",
    firstMessage: firstUserText(session.messages),
    messageCount: session.messages.length,
  };
}

type MovableSession = LegacySession & { sessionId: string; messages: Array<{ role?: unknown; content?: unknown }> };

function isLegacySession(value: unknown): value is MovableSession {
  const entry = value as LegacySession | null | undefined;
  return !!entry && typeof entry.sessionId === "string" && Array.isArray(entry.messages);
}

/** Whether `current` was saved after `candidate`. Missing or equal times say no. */
function isNewer(current: unknown, candidate: unknown): boolean {
  const at = (value: unknown): number => {
    const time = (value as { updatedAt?: unknown } | null | undefined)?.updatedAt;
    return typeof time === "number" ? time : 0;
  };
  return at(current) > at(candidate);
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : [];
}

/**
 * Move whatever an earlier version left in `workspaceState` into `docs`, then delete it there.
 *
 * Legacy keys are removed only once every document has been written; a failed write leaves them
 * in place so nothing is lost, and the next activation tries again.
 *
 * Documents may already exist: someone went back to an older build, which cannot see them, and has
 * now updated again; or an earlier move was interrupted and work went on. So the two are joined
 * and no conversation is dropped. The newer copy of a conversation wins, the newer open
 * conversation stays open and the other goes into history, and the lists keep their usual limits.
 */
export function migrateLegacySessionState(memento: vscode.Memento, docs: SessionDocs, writeOk: () => boolean): boolean {
  const active = memento.get<unknown>(LEGACY_ACTIVE_KEY);
  const history = memento.get<unknown>(LEGACY_HISTORY_KEY);
  const full = memento.get<unknown>(LEGACY_FULL_HISTORY_KEY);
  const checkpoint = memento.get<unknown>(LEGACY_CHECKPOINT_KEY);
  if (active === undefined && history === undefined && full === undefined && checkpoint === undefined) return false;

  if (checkpoint !== undefined && !isNewer(docs.get("checkpoint"), checkpoint)) docs.set("checkpoint", checkpoint);

  const archived = Array.isArray(history) ? history.filter(isLegacySession) : [];
  if (active !== undefined) {
    const current = docs.get<unknown>("active");
    const keepCurrent = isNewer(current, active);
    const displaced = keepCurrent ? active : current;
    if (!keepCurrent) docs.set("active", active);
    // The open conversation that gave way goes into history, unless it is the same one.
    const open = keepCurrent ? current : active;
    if (isLegacySession(displaced) && displaced.messages.length > 0
      && !(isLegacySession(open) && open.sessionId === displaced.sessionId)) {
      const known = archived.findIndex((entry) => entry.sessionId === displaced.sessionId);
      if (known === -1) archived.push(displaced);
      else if (isNewer(displaced, archived[known])) archived[known] = displaced;
    }
  }

  if (Array.isArray(history) || archived.length > 0) {
    const existing = asArray<HistoryIndexEntry>(docs.get("history/index"));
    const index: HistoryIndexEntry[] = [];
    for (const session of archived) {
      const saved = existing.find((entry) => entry.sessionId === session.sessionId);
      if (saved && isNewer(saved, session)) continue;
      docs.set(`history/${docId(session.sessionId)}`, session);
      index.push(historyEntryFor(session));
    }
    const moved = new Set(index.map((entry) => entry.sessionId));
    index.push(...existing.filter((entry) => !moved.has(entry.sessionId)));
    for (const dropped of index.splice(MAX_SESSIONS)) docs.set(`history/${docId(dropped.sessionId)}`, undefined);
    docs.set("history/index", index);
  }

  if (Array.isArray(full)) {
    const existing = asArray<string>(docs.get("full/index"));
    const ids: string[] = [];
    for (const entry of full.filter(isLegacySession)) {
      const name = `full/${docId(entry.sessionId)}`;
      // A transcript only grows, so the longer copy is the newer one.
      const saved = existing.includes(entry.sessionId) ? docs.get<{ messages?: unknown }>(name)?.messages : undefined;
      if (!Array.isArray(saved) || saved.length <= entry.messages.length) {
        docs.set(name, { sessionId: entry.sessionId, messages: entry.messages });
      }
      ids.push(entry.sessionId);
    }
    ids.push(...existing.filter((id) => !ids.includes(id)));
    for (const dropped of ids.splice(MAX_FULL_SESSIONS)) docs.set(`full/${docId(dropped)}`, undefined);
    docs.set("full/index", ids);
  }

  if (!writeOk()) return false;
  for (const key of [LEGACY_ACTIVE_KEY, LEGACY_HISTORY_KEY, LEGACY_FULL_HISTORY_KEY, LEGACY_CHECKPOINT_KEY]) {
    if (memento.get<unknown>(key) !== undefined) {
      void Promise.resolve(memento.update(key, undefined)).then(undefined, () => undefined);
    }
  }
  return true;
}

const resolved = new WeakMap<object, SessionDocs>();

/**
 * The session document store for an extension context, created (and migrated) on first use.
 * Keyed by the context so the test fakes, which build one context per session, stay separate.
 */
export function sessionDocsFor(ctx: Pick<vscode.ExtensionContext, "workspaceState"> & { storageUri?: vscode.Uri }): SessionDocs {
  const existing = resolved.get(ctx);
  if (existing) return existing;

  const root = ctx.storageUri?.fsPath;
  let docs: SessionDocs;
  if (root) {
    let failures = 0;
    const fileDocs = new FileSessionDocs(path.join(root, "sessions"), (message) => {
      failures += 1;
      defaultReport(message);
    });
    docs = fileDocs;
    try {
      migrateLegacySessionState(ctx.workspaceState, fileDocs, () => failures === 0);
    } catch (error) {
      defaultReport(`Session storage migration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    docs = new MementoSessionDocs(ctx.workspaceState);
    try {
      migrateLegacySessionState(ctx.workspaceState, docs, () => true);
    } catch { /* the legacy keys stay readable through a retry on the next activation */ }
  }
  resolved.set(ctx, docs);
  return docs;
}

/** Root directory for crash-recovery files that sit beside the session documents, if any. */
export function sessionDocsRoot(ctx: { storageUri?: vscode.Uri }): string | undefined {
  const root = ctx.storageUri?.fsPath;
  return root ? path.join(root, "sessions") : undefined;
}
