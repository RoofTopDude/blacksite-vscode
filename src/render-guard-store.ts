import * as path from "path";
import { atomicWriteFile, readJsonFile } from "./shared/durable-file.js";

/**
 * Remembers which pieces of the transcript were being drawn when the window died, so they are not
 * drawn the same way again.
 *
 * The chat webview runs inside the window's renderer process. If drawing a reply takes that
 * process down (memory, a diagram, the GPU), restoring the conversation draws the same reply again
 * — and a reply that crashes the window every time it is drawn makes the conversation impossible to
 * reopen. So before the webview draws a reply it considers heavy, it asks the host to note the
 * reply's key here; the note is on disk before the webview is told to go ahead. When the drawing
 * finishes the note is removed. A note still present when the extension host starts again — or
 * when a new webview loads while one was pending — means the drawing never finished: that key is
 * quarantined, and the webview shows it as plain text with a button to draw it anyway.
 *
 * A clean shutdown (the view closing, the window reloading normally) clears pending notes, so only
 * a drawing interrupted by a crash or a hang ends up quarantined.
 */

interface GuardFile {
  pending: string[];
  quarantined: Array<{ key: string; at: number }>;
}

/** Enough to cover every reply of a long session that has crashed, without growing forever. */
const MAX_QUARANTINED = 50;
const MAX_KEY_LENGTH = 64;

function cleanKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((key): key is string => typeof key === "string" && key.length > 0 && key.length <= MAX_KEY_LENGTH)
    .slice(0, 500);
}

export class RenderGuardStore {
  private readonly _pending = new Set<string>();
  private _quarantined: Array<{ key: string; at: number }> = [];
  private readonly _file: string | undefined;

  /** `dir` absent: memory only, which still protects against a webview reload within one host. */
  constructor(dir: string | undefined, private readonly _now: () => number = Date.now) {
    this._file = dir ? path.join(dir, "render-guard.json") : undefined;
    const saved = this._file ? readJsonFile(this._file) as Partial<GuardFile> | null : null;
    if (saved) {
      this._quarantined = Array.isArray(saved.quarantined)
        ? saved.quarantined.filter((entry) => entry && typeof entry.key === "string" && entry.key.length <= MAX_KEY_LENGTH)
          .map((entry) => ({ key: entry.key, at: typeof entry.at === "number" ? entry.at : 0 }))
        : [];
      // Whatever was still pending when the last host stopped never finished drawing.
      for (const key of cleanKeys(saved.pending)) this._pending.add(key);
      if (this._pending.size > 0) this.promotePending();
    }
  }

  /** Keys the webview should draw as plain text. */
  quarantined(): string[] {
    return this._quarantined.map((entry) => entry.key);
  }

  /** Note that drawing these keys is about to start. On disk when this returns. */
  arm(keys: unknown): string[] {
    const accepted = cleanKeys(keys);
    let changed = false;
    for (const key of accepted) {
      if (!this._pending.has(key)) {
        this._pending.add(key);
        changed = true;
      }
    }
    if (changed) this._save();
    return accepted;
  }

  /** Drawing these keys finished. */
  release(keys: unknown): void {
    let changed = false;
    for (const key of cleanKeys(keys)) changed = this._pending.delete(key) || changed;
    if (changed) this._save();
  }

  /** The user asked to draw a quarantined key anyway. */
  unquarantine(key: unknown): void {
    if (typeof key !== "string") return;
    const before = this._quarantined.length;
    this._quarantined = this._quarantined.filter((entry) => entry.key !== key);
    if (this._quarantined.length !== before) this._save();
  }

  /** Pending drawings that will never report back (their webview is gone) become quarantined. */
  promotePending(): void {
    if (this._pending.size === 0) return;
    const at = this._now();
    const known = new Set(this._quarantined.map((entry) => entry.key));
    for (const key of this._pending) {
      if (!known.has(key)) this._quarantined.push({ key, at });
    }
    this._pending.clear();
    if (this._quarantined.length > MAX_QUARANTINED) {
      this._quarantined = this._quarantined.slice(-MAX_QUARANTINED);
    }
    this._save();
  }

  /** A clean shutdown of the webview: what was pending was interrupted on purpose, not by a crash. */
  clearPending(): void {
    if (this._pending.size === 0) return;
    this._pending.clear();
    this._save();
  }

  get pendingCount(): number {
    return this._pending.size;
  }

  private _save(): void {
    if (!this._file) return;
    const doc: GuardFile = { pending: [...this._pending], quarantined: this._quarantined };
    try {
      atomicWriteFile(this._file, JSON.stringify(doc), { backup: false });
    } catch (error) {
      console.warn(`[Blacksite] Could not save the render guard: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
