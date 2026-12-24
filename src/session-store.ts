import type * as vscode from "vscode";
import type { PersistedSessionState, SessionMessage } from "./session-state.js";
import {
  docId, historyEntryFor, MAX_FULL_SESSIONS, MAX_SESSIONS, sessionDocsFor, type HistoryIndexEntry, type SessionDocs,
} from "./session-docs.js";

export type StoredMessage = SessionMessage;

export interface StoredSession {
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  model: string;
  workspaceRoot: string;
  messages: StoredMessage[];
  state?: PersistedSessionState;
}

export type SessionSummary = HistoryIndexEntry;

const MAX_STORED_MSGS  = 100;
const HISTORY_MSG_TRIM = 100; // messages kept per archived session

/**
 * The active conversation, the archive of earlier ones, and each one's full transcript.
 *
 * Every piece is its own document (see session-docs.ts): the active session, one file per archived
 * session plus a small index the history list reads, and one file per full transcript plus the
 * order they are kept in. Saving the active session writes that document and nothing else.
 */
export class SessionStore {
  constructor(private readonly ctx: Pick<vscode.ExtensionContext, "workspaceState"> & { storageUri?: vscode.Uri }) {}

  private get docs(): SessionDocs {
    return sessionDocsFor(this.ctx);
  }

  /** Whether saves land on disk from the extension host (true whenever a folder is open). */
  get durable(): boolean {
    return this.docs.durable;
  }

  // ── Active session ─────────────────────────────────────────────────────────

  loadActive(): StoredSession | undefined {
    return this.docs.get<StoredSession>("active");
  }

  saveActive(session: StoredSession): void {
    const trimmed: StoredSession = { ...session, messages: session.messages.slice(-MAX_STORED_MSGS) };
    this.docs.set("active", trimmed);
  }

  clearActive(): void {
    this.docs.set("active", undefined);
  }

  newSessionId(): string {
    return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  // ── History ────────────────────────────────────────────────────────────────

  /** Archive the current active session into history before starting a new one. */
  archiveActive(): void {
    const active = this.loadActive();
    if (active) this.archive(active);
  }

  /** Put a session at the front of history, replacing any earlier copy of it. */
  archive(active: StoredSession): void {
    if (active.messages.length === 0) return;

    const archived: StoredSession = {
      ...active,
      createdAt: this._historyIndex().find((entry) => entry.sessionId === active.sessionId)?.createdAt || active.createdAt,
      messages: active.messages.slice(-HISTORY_MSG_TRIM),
    };
    this.docs.set(`history/${docId(active.sessionId)}`, archived);

    // Most recent first, this session moved to the front, then capped.
    const index = this._historyIndex().filter((entry) => entry.sessionId !== active.sessionId);
    index.unshift(historyEntryFor(archived));
    for (const dropped of index.splice(MAX_SESSIONS)) this.docs.set(`history/${docId(dropped.sessionId)}`, undefined);
    this.docs.set("history/index", index);
  }

  loadHistory(): SessionSummary[] {
    return this._historyIndex().map((entry) => ({ ...entry }));
  }

  loadSessionFromHistory(sessionId: string): StoredSession | undefined {
    if (!this._historyIndex().some((entry) => entry.sessionId === sessionId)) return undefined;
    return this.docs.get<StoredSession>(`history/${docId(sessionId)}`);
  }

  deleteSessionFromHistory(sessionId: string): void {
    const index = this._historyIndex();
    const kept = index.filter((entry) => entry.sessionId !== sessionId);
    if (kept.length === index.length) return;
    this.docs.set(`history/${docId(sessionId)}`, undefined);
    this.docs.set("history/index", kept);
  }

  // ── Full history (untruncated, for transcript_read tool) ───────────────────

  saveFullHistory(sessionId: string, messages: StoredMessage[]): void {
    this.docs.set(`full/${docId(sessionId)}`, { sessionId, messages });
    const order = this._fullIndex();
    if (order[0] === sessionId) return;
    const next = [sessionId, ...order.filter((id) => id !== sessionId)];
    for (const dropped of next.splice(MAX_FULL_SESSIONS)) this.docs.set(`full/${docId(dropped)}`, undefined);
    this.docs.set("full/index", next);
  }

  loadFullHistory(sessionId: string): StoredMessage[] | undefined {
    if (!this._fullIndex().includes(sessionId)) return undefined;
    const doc = this.docs.get<{ sessionId: string; messages: StoredMessage[] }>(`full/${docId(sessionId)}`);
    return doc?.sessionId === sessionId ? doc.messages : undefined;
  }

  private _historyIndex(): HistoryIndexEntry[] {
    const index = this.docs.get<HistoryIndexEntry[]>("history/index");
    return Array.isArray(index) ? [...index] : [];
  }

  private _fullIndex(): string[] {
    const index = this.docs.get<string[]>("full/index");
    return Array.isArray(index) ? [...index] : [];
  }
}
