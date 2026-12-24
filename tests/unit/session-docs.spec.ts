import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type * as vscode from "vscode";
import {
  LEGACY_ACTIVE_KEY,
  LEGACY_CHECKPOINT_KEY,
  LEGACY_FULL_HISTORY_KEY,
  LEGACY_HISTORY_KEY,
  sessionDocsFor,
} from "../../src/session-docs.js";
import { SessionStore, type StoredSession } from "../../src/session-store.js";
import { clearCheckpoint, hasCheckpoint, loadCheckpoint, saveCheckpoint, type Checkpoint } from "../../src/checkpoint.js";

/** A workspaceState that counts writes, like the real one would re-send its whole value on each. */
function fakeMemento(initial: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>(Object.entries(initial));
  const writes: string[] = [];
  const memento = {
    keys: () => [...values.keys()],
    get: <T>(key: string, fallback?: T): T | undefined => (values.has(key) ? (values.get(key) as T) : fallback),
    update: async (key: string, value: unknown): Promise<void> => {
      writes.push(key);
      if (value === undefined) values.delete(key);
      else values.set(key, value);
    },
  } as unknown as vscode.Memento;
  return { memento, values, writes };
}

function session(id: string, messages = 2, extra: Partial<StoredSession> = {}): StoredSession {
  return {
    sessionId: id,
    createdAt: 1,
    updatedAt: 2,
    model: "m",
    workspaceRoot: "/w",
    messages: Array.from({ length: messages }, (_, i) => ({ role: i % 2 === 0 ? "user" as const : "assistant" as const, content: `${id} message ${i}` })),
    ...extra,
  };
}

function checkpoint(id: string): Checkpoint {
  return { sessionId: id, iteration: 3, model: "m", workspaceRoot: "/w", messages: [], createdAt: 1, updatedAt: 2 };
}

let dir = "";
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-docs-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function contextWithStorage(memento: vscode.Memento) {
  return { workspaceState: memento, storageUri: { fsPath: dir } as vscode.Uri };
}

describe("session documents on disk", () => {
  it("writes the active session as its own file, and nothing to workspaceState", () => {
    const { memento, writes } = fakeMemento();
    const store = new SessionStore(contextWithStorage(memento));

    store.saveActive(session("s_a"));
    store.saveFullHistory("s_a", session("s_a").messages);

    expect(store.durable).toBe(true);
    expect(writes).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "sessions", "active.json"), "utf8")).sessionId).toBe("s_a");
    expect(fs.existsSync(path.join(dir, "sessions", "full", "s_a.json"))).toBe(true);
    // A fresh store over the same directory (the next window) reads it back.
    const next = new SessionStore({ workspaceState: fakeMemento().memento, storageUri: { fsPath: dir } as vscode.Uri });
    expect(next.loadActive()?.messages).toHaveLength(2);
    expect(next.loadFullHistory("s_a")).toHaveLength(2);
  });

  it("keeps the last 100 messages of the active session", () => {
    const store = new SessionStore(contextWithStorage(fakeMemento().memento));
    store.saveActive(session("s_long", 150));
    expect(store.loadActive()?.messages).toHaveLength(100);
    expect(store.loadActive()?.messages[0]?.content).toBe("s_long message 50");
  });

  it("archives sessions into an index plus one file each, most recent first, capped at 25", () => {
    const store = new SessionStore(contextWithStorage(fakeMemento().memento));
    for (let i = 0; i < 27; i++) {
      store.saveActive(session(`s_${i}`));
      store.archiveActive();
    }
    const history = store.loadHistory();
    expect(history).toHaveLength(25);
    expect(history[0]).toMatchObject({ sessionId: "s_26", firstMessage: "s_26 message 0", messageCount: 2 });
    expect(store.loadSessionFromHistory("s_0")).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "sessions", "history", "s_0.json"))).toBe(false);
    expect(store.loadSessionFromHistory("s_5")?.sessionId).toBe("s_5");

    store.deleteSessionFromHistory("s_5");
    expect(store.loadHistory().some((entry) => entry.sessionId === "s_5")).toBe(false);
    expect(fs.existsSync(path.join(dir, "sessions", "history", "s_5.json"))).toBe(false);
  });

  it("keeps ten full transcripts and deletes the files it drops", () => {
    const store = new SessionStore(contextWithStorage(fakeMemento().memento));
    for (let i = 0; i < 12; i++) store.saveFullHistory(`s_${i}`, session(`s_${i}`).messages);
    expect(store.loadFullHistory("s_11")).toHaveLength(2);
    expect(store.loadFullHistory("s_1")).toBeUndefined();
    expect(fs.readdirSync(path.join(dir, "sessions", "full")).filter((f) => f !== "index.json")).toHaveLength(10);
  });

  it("stores checkpoints as a file and clears them", () => {
    const ctx = contextWithStorage(fakeMemento().memento);
    saveCheckpoint(ctx, checkpoint("s_cp"));
    expect(hasCheckpoint(ctx)).toBe(true);
    expect(fs.existsSync(path.join(dir, "sessions", "checkpoint.json"))).toBe(true);
    clearCheckpoint(ctx);
    expect(loadCheckpoint(ctx)).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "sessions", "checkpoint.json"))).toBe(false);
  });

  it("makes filename-safe documents from unusual session ids", () => {
    const store = new SessionStore(contextWithStorage(fakeMemento().memento));
    store.saveFullHistory("../../escape", session("x").messages);
    expect(store.loadFullHistory("../../escape")).toHaveLength(2);
    expect(fs.readdirSync(path.join(dir, "sessions", "full")).every((name) => !name.includes(".."))).toBe(true);
  });
});

describe("migration from workspaceState", () => {
  it("moves every legacy key into files, then removes the keys", () => {
    const { memento, values } = fakeMemento({
      [LEGACY_ACTIVE_KEY]: session("s_active"),
      [LEGACY_HISTORY_KEY]: [session("s_old1"), session("s_old2")],
      [LEGACY_FULL_HISTORY_KEY]: [{ sessionId: "s_active", messages: session("s_active", 6).messages }],
      [LEGACY_CHECKPOINT_KEY]: checkpoint("s_active"),
      "blacksite.unrelated": 1,
    });
    const store = new SessionStore(contextWithStorage(memento));

    expect(store.loadActive()?.sessionId).toBe("s_active");
    expect(store.loadHistory().map((entry) => entry.sessionId)).toEqual(["s_old1", "s_old2"]);
    expect(store.loadSessionFromHistory("s_old2")?.messages).toHaveLength(2);
    expect(store.loadFullHistory("s_active")).toHaveLength(6);
    expect(loadCheckpoint(contextWithStorage(memento))?.sessionId).toBe("s_active");
    for (const key of [LEGACY_ACTIVE_KEY, LEGACY_HISTORY_KEY, LEGACY_FULL_HISTORY_KEY, LEGACY_CHECKPOINT_KEY]) {
      expect(values.has(key)).toBe(false);
    }
    expect(values.get("blacksite.unrelated")).toBe(1);
  });

  it("keeps the legacy keys when a file cannot be written", () => {
    // A file where the sessions directory should be: every write under it fails.
    fs.writeFileSync(path.join(dir, "sessions"), "not a directory");
    const { memento, values } = fakeMemento({ [LEGACY_ACTIVE_KEY]: session("s_keep") });
    const docs = sessionDocsFor(contextWithStorage(memento));

    expect(values.has(LEGACY_ACTIVE_KEY)).toBe(true);
    // This window still sees the session it asked to keep.
    expect(docs.get<StoredSession>("active")?.sessionId).toBe("s_keep");
  });

  it("joins what an older version wrote after a downgrade, losing no chat", () => {
    const { memento, values } = fakeMemento({
      [LEGACY_ACTIVE_KEY]: session("s_open", 2, { updatedAt: 10 }),
      [LEGACY_HISTORY_KEY]: [session("s_first")],
      [LEGACY_FULL_HISTORY_KEY]: [{ sessionId: "s_first", messages: session("s_first", 6).messages }],
    });
    new SessionStore(contextWithStorage(memento)).loadActive();

    // Back on 1.x, which sees no chats: it opens one, archives another, and saves both its own way.
    values.set(LEGACY_ACTIVE_KEY, session("s_old_open", 2, { updatedAt: 30 }));
    values.set(LEGACY_HISTORY_KEY, [session("s_old_archived", 2, { updatedAt: 20 })]);
    values.set(LEGACY_FULL_HISTORY_KEY, [{ sessionId: "s_old_archived", messages: session("s_old_archived", 4).messages }]);

    const store = new SessionStore(contextWithStorage(memento));
    expect(store.loadActive()?.sessionId).toBe("s_old_open");
    expect(store.loadHistory().map((entry) => entry.sessionId)).toEqual(["s_old_archived", "s_open", "s_first"]);
    expect(store.loadSessionFromHistory("s_open")?.messages).toHaveLength(2);
    expect(store.loadFullHistory("s_first")).toHaveLength(6);
    expect(store.loadFullHistory("s_old_archived")).toHaveLength(4);
    expect(values.has(LEGACY_ACTIVE_KEY)).toBe(false);
  });

  it("does not put an older copy back over work done since an interrupted move", () => {
    const { memento, values } = fakeMemento({ [LEGACY_ACTIVE_KEY]: session("s_a", 2, { updatedAt: 10 }) });
    const first = new SessionStore(contextWithStorage(memento));
    first.saveActive(session("s_a", 8, { updatedAt: 50 }));
    first.saveFullHistory("s_a", session("s_a", 8).messages);
    // The old keys are still there, as they are when one file could not be written the first time.
    values.set(LEGACY_ACTIVE_KEY, session("s_a", 2, { updatedAt: 10 }));
    values.set(LEGACY_FULL_HISTORY_KEY, [{ sessionId: "s_a", messages: session("s_a", 2).messages }]);

    const store = new SessionStore(contextWithStorage(memento));
    expect(store.loadActive()?.messages).toHaveLength(8);
    expect(store.loadFullHistory("s_a")).toHaveLength(8);
    expect(store.loadHistory()).toEqual([]);
    expect(values.has(LEGACY_ACTIVE_KEY)).toBe(false);
  });

  it("keeps the list within its limit when it joins two, and removes the files it drops", () => {
    const { memento, values } = fakeMemento({
      [LEGACY_HISTORY_KEY]: Array.from({ length: 25 }, (_, i) => session(`s_new${i}`)),
    });
    new SessionStore(contextWithStorage(memento)).loadActive();
    values.set(LEGACY_HISTORY_KEY, [session("s_old")]);

    const store = new SessionStore(contextWithStorage(memento));
    const ids = store.loadHistory().map((entry) => entry.sessionId);
    expect(ids).toHaveLength(25);
    expect(ids[0]).toBe("s_old");
    expect(ids).not.toContain("s_new24");
    expect(fs.existsSync(path.join(dir, "sessions", "history", "s_new24.json"))).toBe(false);
  });

  it("falls back to workspaceState when no folder is open", () => {
    const { memento, values } = fakeMemento({ [LEGACY_ACTIVE_KEY]: session("s_nofolder") });
    const store = new SessionStore({ workspaceState: memento });
    expect(store.durable).toBe(false);
    expect(store.loadActive()?.sessionId).toBe("s_nofolder");
    expect(values.has(LEGACY_ACTIVE_KEY)).toBe(false);
    store.saveActive(session("s_next"));
    expect(store.loadActive()?.sessionId).toBe("s_next");
  });
});
