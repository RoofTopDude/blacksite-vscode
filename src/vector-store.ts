import * as fs from "fs";
import * as path from "path";
import { StringDecoder } from "string_decoder";

// ── Types ──────────────────────────────────────────────────────────────────────

export interface VectorSearchResult {
  id: string;
  score: number;
  payload: Record<string, unknown>;
}

export interface StoredVector {
  id: string;
  vec: Float32Array;
  payload: Record<string, unknown>;
  ts: number;
}

export interface VectorStoreOptions {
  /** Most entries kept. */
  maxEntries?: number;
  /** Most vector data kept, in bytes (four per dimension). Large embeddings hit this first. */
  maxVectorBytes?: number;
  /** A `{ v: 1, entries }` file from an earlier release: read in once, then removed. */
  legacyPath?: string;
  /** Entries to give up first when over a limit; the rest go only when none of these are left. */
  evictFirst?: (payload: Record<string, unknown>) => boolean;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_VECTOR_BYTES = 32 * 1024 * 1024;
/** Superseded lines tolerated in the file, beyond a quarter of the live ones, before a rewrite. */
const MIN_DEAD_LINES = 64;
const CHUNK_BYTES = 1 << 20;
const HEADER = '{"v":2}\n';

// ── Math helpers ───────────────────────────────────────────────────────────────

function normalizeVec(v: ArrayLike<number>): Float32Array {
  const out = Float32Array.from(v);
  let s = 0;
  for (const x of out) s += x * x;
  const n = Math.sqrt(s) || 1;
  for (let i = 0; i < out.length; i++) out[i] = out[i]! / n;
  return out;
}

function dotProduct(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

// ── File format ────────────────────────────────────────────────────────────────
//
// A header line, then one JSON object per line: an entry, or `{ id, del: true }`.
// A later line for an id replaces an earlier one. Vectors are base64 float32.

function entryLine(entry: StoredVector): string {
  const vec = Buffer.from(entry.vec.buffer, entry.vec.byteOffset, entry.vec.byteLength).toString("base64");
  return `${JSON.stringify({ id: entry.id, ts: entry.ts, payload: entry.payload, vec })}\n`;
}

function decodeVector(base64: string): Float32Array {
  const bytes = Buffer.from(base64, "base64");
  const out = new Float32Array(Math.floor(bytes.length / 4));
  new Uint8Array(out.buffer).set(bytes.subarray(0, out.byteLength));
  return out;
}

function asPayload(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function readChunks(filePath: string, onChunk: (chunk: Buffer) => boolean | void): void {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0 || onChunk(buffer.subarray(0, read)) === false) return;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Replay a store file in order. A missing file, or one with another header, yields nothing.
 * Returns how many lines followed the header, and whether any of it was unreadable or cut short.
 */
export function readVectorFile(
  filePath: string,
  onEntry: (entry: StoredVector) => void,
  onDelete: (id: string) => void = () => {},
): { lines: number; damaged: boolean } {
  let lines = 0;
  let damaged = false;
  let header: boolean | undefined;
  let rest = "";
  const decoder = new StringDecoder("utf8");

  const take = (line: string): void => {
    if (header === undefined) {
      header = `${line}\n` === HEADER;
      damaged ||= !header;
      return;
    }
    if (!header || !line) return;
    lines++;
    try {
      const record = JSON.parse(line) as { id?: unknown; ts?: unknown; payload?: unknown; vec?: unknown; del?: unknown };
      if (typeof record.id !== "string") { damaged = true; return; }
      if (record.del) { onDelete(record.id); return; }
      if (typeof record.vec !== "string") { damaged = true; return; }
      onEntry({ id: record.id, ts: Number(record.ts) || 0, payload: asPayload(record.payload), vec: decodeVector(record.vec) });
    } catch {
      damaged = true;
    }
  };

  try {
    readChunks(filePath, (chunk) => {
      const parts = (rest + decoder.write(chunk)).split("\n");
      rest = parts.pop() ?? "";
      for (const line of parts) take(line);
      return header !== false;
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // A last line with no newline was cut off mid-write; appending after it would spoil the next one.
  if (rest) damaged = true;
  return { lines, damaged };
}

/**
 * Read a `{ v: 1, entries: [...] }` file one entry at a time. Releases up to 2.5.0 wrote the
 * whole index as one document of up to several hundred megabytes, which is too much to parse
 * in one piece inside the extension host.
 */
export function readLegacyVectorFile(filePath: string, onEntry: (entry: StoredVector) => void): void {
  const OPEN_BRACE = 0x7b, CLOSE_BRACE = 0x7d, OPEN_BRACKET = 0x5b, CLOSE_BRACKET = 0x5d, QUOTE = 0x22, BACKSLASH = 0x5c;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let current: Buffer[] | undefined;
  let checkedVersion = false;

  readChunks(filePath, (chunk) => {
    if (!checkedVersion) {
      checkedVersion = true;
      if (!/^\s*\{\s*"v"\s*:\s*1\s*[,}]/.test(chunk.toString("utf8", 0, 64))) return false;
    }
    let from = 0;
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (byte === BACKSLASH) escaped = true;
        else if (byte === QUOTE) inString = false;
      } else if (byte === QUOTE) {
        inString = true;
      } else if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
        // Depth 2 is inside `entries`: the root object, then the array.
        if (byte === OPEN_BRACE && depth === 2) { current = []; from = i; }
        depth++;
      } else if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) {
        depth--;
        if (byte === CLOSE_BRACE && depth === 2 && current) {
          current.push(chunk.subarray(from, i + 1));
          try {
            const record = JSON.parse(Buffer.concat(current).toString("utf8")) as { id?: unknown; ts?: unknown; payload?: unknown; vec?: unknown };
            if (typeof record.id === "string" && Array.isArray(record.vec) && record.vec.length > 0) {
              onEntry({ id: record.id, ts: Number(record.ts) || 0, payload: asPayload(record.payload), vec: Float32Array.from(record.vec, Number) });
            }
          } catch { /* one unreadable entry does not cost the rest */ }
          current = undefined;
        }
      }
    }
    // The chunk buffer is reused, so an entry that runs past it has to be copied out.
    if (current) {
      current.push(Buffer.from(chunk.subarray(from)));
    }
    return true;
  });
}

// ── VectorStore ────────────────────────────────────────────────────────────────

/**
 * A small on-disk vector index. Saving an entry appends one line, so the cost of a save does not
 * grow with the index, and what was saved is already on disk if the extension host dies. The
 * file is rewritten only once enough of it is superseded, and the limits bound how large that
 * rewrite can be. Nothing is read until the index is first used.
 */
export class VectorStore {
  /** Oldest first: a replaced entry moves to the end. */
  private entries = new Map<string, StoredVector>();
  private vectorBytes = 0;
  /** Lines in the file after the header, superseded ones included. */
  private lines = 0;
  private loaded = false;
  private closed = false;

  private readonly maxEntries: number;
  private readonly maxVectorBytes: number;

  constructor(
    private readonly filePath: string,
    private readonly options: VectorStoreOptions = {},
  ) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxVectorBytes = options.maxVectorBytes ?? DEFAULT_MAX_VECTOR_BYTES;
  }

  /** Read the index now if it has not been read yet. Every other method does this itself. */
  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    let damaged = false;
    try {
      const result = readVectorFile(this.filePath, (entry) => this._put(entry), (id) => this._remove(id));
      this.lines = result.lines;
      damaged = result.damaged;
    } catch { /* unreadable: carry on with an empty index */ }

    const legacy = this.options.legacyPath;
    if (legacy && fs.existsSync(legacy)) {
      try {
        readLegacyVectorFile(legacy, (entry) => {
          const known = this.entries.get(entry.id);
          if (known && known.ts >= entry.ts) return;
          entry.vec = normalizeVec(entry.vec);
          this._put(entry);
          // Trim as it streams in, so an oversized file is never all in memory at once.
          if (this._overLimit(1.25)) this._evict();
        });
        this._evict();
        // The old file goes only once its entries are safely in the new one.
        if (this._rewrite()) fs.rmSync(legacy, { force: true });
        return;
      } catch { /* try again next time */ }
    }

    const evicted = this._evict();
    if (damaged || evicted) this._compact(damaged);
  }

  upsert(id: string, vector: number[], payload: Record<string, unknown>): void {
    if (this.closed || vector.length === 0) return;
    this.load();
    const entry: StoredVector = { id, vec: normalizeVec(vector), payload, ts: Date.now() };
    this._put(entry);
    this._append(entryLine(entry));
    this._evict();
    this._compact();
  }

  search(
    vector: number[],
    topK: number,
    filter?: (payload: Record<string, unknown>) => boolean,
  ): VectorSearchResult[] {
    this.load();
    const q = normalizeVec(vector);
    const scored: Array<{ score: number; entry: StoredVector }> = [];
    for (const entry of this.entries.values()) {
      if (filter && !filter(entry.payload)) continue;
      // Skip rows embedded at a different dimensionality (e.g. after switching embedding
      // models) — a partial dot product would still sort alongside comparable hits.
      if (entry.vec.length !== q.length) continue;
      scored.push({ score: dotProduct(q, entry.vec), entry });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK).map(({ score, entry }) => ({
      id: entry.id,
      score,
      payload: entry.payload,
    }));
  }

  delete(id: string): boolean {
    if (this.closed) return false;
    this.load();
    if (!this._remove(id)) return false;
    this._append(`${JSON.stringify({ id, del: true })}\n`);
    this._compact();
    return true;
  }

  collectionSize(col: string): number {
    this.load();
    let count = 0;
    for (const entry of this.entries.values()) if (entry.payload["_col"] === col) count++;
    return count;
  }

  /** Drop every stored vector. Used when the embedding model/dimensions change and
      existing vectors are no longer comparable. The index self-heals as new content
      is embedded under the new model. */
  clear(): void {
    if (this.closed) return;
    this.load();
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.vectorBytes = 0;
    this._rewrite();
  }

  get size(): number {
    this.load();
    return this.entries.size;
  }

  /** Ignore further writes: a replacement store may already own the file. */
  dispose(): void {
    this.closed = true;
  }

  private _put(entry: StoredVector): void {
    this._remove(entry.id);
    this.entries.set(entry.id, entry);
    this.vectorBytes += entry.vec.byteLength;
  }

  private _remove(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    this.vectorBytes -= entry.vec.byteLength;
    return true;
  }

  private _overLimit(factor = 1): boolean {
    return this.entries.size > this.maxEntries * factor || this.vectorBytes > this.maxVectorBytes * factor;
  }

  /** Trim to a tenth under the limits, so a full index is not trimmed on every write. */
  private _evict(): boolean {
    if (!this._overLimit()) return false;
    const entryTarget = this.maxEntries - Math.floor(this.maxEntries / 10);
    const byteTarget = this.maxVectorBytes - Math.floor(this.maxVectorBytes / 10);
    const preferred = this.options.evictFirst;
    for (const first of preferred ? [preferred, undefined] : [undefined]) {
      for (const entry of this.entries.values()) {
        if (this.entries.size <= entryTarget && this.vectorBytes <= byteTarget) return true;
        if (!first || first(entry.payload)) this._remove(entry.id);
      }
    }
    return true;
  }

  private _append(line: string): void {
    try {
      if (this.lines === 0 && !fs.existsSync(this.filePath)) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.writeFileSync(this.filePath, HEADER, "utf8");
      }
      fs.appendFileSync(this.filePath, line, "utf8");
      this.lines++;
    } catch { /* non-fatal: the entry stays searchable until the window closes */ }
  }

  private _compact(force = false): void {
    const dead = this.lines - this.entries.size;
    if (force || dead > Math.max(MIN_DEAD_LINES, this.entries.size / 4)) this._rewrite();
  }

  /** Replace the file with the live entries, written in pieces to a sibling and renamed over it. */
  private _rewrite(): boolean {
    const temp = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const fd = fs.openSync(temp, "w");
      try {
        let pending = HEADER;
        for (const entry of this.entries.values()) {
          pending += entryLine(entry);
          if (pending.length >= CHUNK_BYTES) {
            fs.writeFileSync(fd, pending, "utf8");
            pending = "";
          }
        }
        fs.writeFileSync(fd, pending, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, this.filePath);
      this.lines = this.entries.size;
      return true;
    } catch {
      try { fs.rmSync(temp, { force: true }); } catch { /* left behind */ }
      return false;
    }
  }
}
