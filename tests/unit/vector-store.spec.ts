import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VectorStore } from "../../src/vector-store.js";
import { memoryIndexPaths, openMemoryStore } from "../../src/agent-memory-index.js";

let root: string;
let filePath: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "vector-store-"));
  filePath = path.join(root, "vectors.json");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("load", () => {
  it("starts empty when no file exists yet", () => {
    const store = new VectorStore(filePath);
    store.load();
    expect(store.size).toBe(0);
  });

  it("silently discards a corrupt file and starts fresh, rather than throwing", () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "{not valid json", "utf8");
    const store = new VectorStore(filePath);
    expect(() => store.load()).not.toThrow();
    expect(store.size).toBe(0);
  });

  it("ignores a file with the wrong version tag", () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ v: 2, entries: [{ id: "a", vec: [1], payload: {}, ts: 1 }] }), "utf8");
    const store = new VectorStore(filePath);
    store.load();
    expect(store.size).toBe(0);
  });
});

describe("upsert + search", () => {
  it("normalizes vectors so search scores are cosine similarity", () => {
    const store = new VectorStore(filePath);
    store.upsert("a", [1, 0], { label: "right" });
    store.upsert("b", [0, 1], { label: "up" });
    const results = store.search([1, 0], 2);
    expect(results[0]).toMatchObject({ id: "a", payload: { label: "right" } });
    expect(results[0]?.score).toBeCloseTo(1, 5);
    expect(results[1]?.score).toBeCloseTo(0, 5);
  });

  it("overwrites an existing entry with the same id instead of duplicating it", () => {
    const store = new VectorStore(filePath);
    store.upsert("a", [1, 0], { v: 1 });
    store.upsert("a", [0, 1], { v: 2 });
    expect(store.size).toBe(1);
    expect(store.search([0, 1], 1)[0]?.payload).toEqual({ v: 2 });
  });

  it("applies the filter predicate before scoring and truncates to topK", () => {
    const store = new VectorStore(filePath);
    store.upsert("a", [1, 0], { _col: "x" });
    store.upsert("b", [1, 0], { _col: "y" });
    store.upsert("c", [1, 0], { _col: "x" });
    const results = store.search([1, 0], 10, (p) => p["_col"] === "x");
    expect(results.map((r) => r.id).sort()).toEqual(["a", "c"]);
  });

  it("excludes entries embedded at a different dimensionality instead of scoring a truncated dot product", () => {
    const store = new VectorStore(filePath);
    store.upsert("same-dims", [1, 0, 0], { label: "comparable" });
    store.upsert("fewer-dims", [1, 0], { label: "stale model" });
    const results = store.search([1, 0, 0], 10);
    expect(results.map((r) => r.id)).toEqual(["same-dims"]);
  });

  it("evicts the oldest entries once maxEntries is exceeded", () => {
    const store = new VectorStore(filePath, { maxEntries: 2 });
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    store.upsert("old", [1, 0], {});
    vi.setSystemTime(2000);
    store.upsert("mid", [1, 0], {});
    vi.setSystemTime(3000);
    store.upsert("new", [1, 0], {});
    expect(store.size).toBe(2);
    const ids = store.search([1, 0], 10).map((r) => r.id).sort();
    expect(ids).toEqual(["mid", "new"]);
  });
});

describe("delete", () => {
  it("removes an entry and reports whether it existed", () => {
    const store = new VectorStore(filePath);
    store.upsert("a", [1, 0], {});
    expect(store.delete("a")).toBe(true);
    expect(store.delete("a")).toBe(false);
    expect(store.size).toBe(0);
  });
});

describe("collectionSize", () => {
  it("counts only entries tagged with the given _col", () => {
    const store = new VectorStore(filePath);
    store.upsert("a", [1, 0], { _col: "notes" });
    store.upsert("b", [1, 0], { _col: "notes" });
    store.upsert("c", [1, 0], { _col: "code" });
    expect(store.collectionSize("notes")).toBe(2);
    expect(store.collectionSize("code")).toBe(1);
    expect(store.collectionSize("missing")).toBe(0);
  });
});

describe("clear", () => {
  it("drops every entry and persists immediately", () => {
    const store = new VectorStore(filePath);
    store.upsert("a", [1, 0], {});
    store.clear();
    expect(store.size).toBe(0);
    expect(fs.readFileSync(filePath, "utf8")).toBe('{"v":2}\n');
  });

  it("is a no-op (and doesn't write a file) when already empty", () => {
    const store = new VectorStore(filePath);
    store.clear();
    expect(fs.existsSync(filePath)).toBe(false);
  });
});

describe("persistence round-trip", () => {
  it("a fresh instance reloads what was written", () => {
    const store = new VectorStore(filePath);
    store.upsert("a", [3, 4], { label: "x" });
    store.dispose();

    const reloaded = new VectorStore(filePath);
    reloaded.load();
    expect(reloaded.size).toBe(1);
    expect(reloaded.search([1, 0], 1)[0]?.payload).toEqual({ label: "x" });
  });

  it("writes nothing until something is stored", () => {
    const store = new VectorStore(filePath);
    store.load();
    expect(store.search([1, 0], 1)).toEqual([]);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("appends one line per save and leaves the earlier ones as they were", () => {
    const store = new VectorStore(filePath);
    store.upsert("a", [1, 0], { label: "first" });
    const before = fs.readFileSync(filePath, "utf8");
    store.upsert("b", [0, 1], { label: "second\nwith a newline" });
    const after = fs.readFileSync(filePath, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length).trimEnd().split("\n")).toHaveLength(1);
  });

  it("reloads deletes and replacements", () => {
    const store = new VectorStore(filePath);
    store.upsert("a", [1, 0], { v: 1 });
    store.upsert("b", [1, 0], { v: 1 });
    store.upsert("a", [0, 1], { v: 2 });
    store.delete("b");
    const reloaded = new VectorStore(filePath);
    expect(reloaded.size).toBe(1);
    expect(reloaded.search([0, 1], 1)[0]).toMatchObject({ id: "a", payload: { v: 2 } });
  });

  it("drops a line cut off mid-write and keeps what is saved after it", () => {
    new VectorStore(filePath).upsert("a", [1, 0], {});
    fs.appendFileSync(filePath, '{"id":"b","ts":1,"payl');
    const store = new VectorStore(filePath);
    expect(store.size).toBe(1);
    store.upsert("c", [1, 0], {});
    expect(new VectorStore(filePath).size).toBe(2);
  });

  it("rewrites the file once superseded lines pile up", () => {
    const store = new VectorStore(filePath);
    for (let i = 0; i < 500; i++) store.upsert("same", [1, i], {});
    expect(fs.readFileSync(filePath, "utf8").split("\n").length).toBeLessThan(80);
  });

  it("ignores writes after dispose, so a replacement store owns the file", () => {
    const store = new VectorStore(filePath);
    store.upsert("a", [1, 0], {});
    store.dispose();
    store.upsert("b", [1, 0], {});
    expect(new VectorStore(filePath).size).toBe(1);
  });
});

describe("limits", () => {
  it("keeps vector data under the byte limit", () => {
    // Four bytes a dimension: 100 dimensions is 400 bytes an entry.
    const store = new VectorStore(filePath, { maxVectorBytes: 4_000 });
    for (let i = 0; i < 40; i++) store.upsert(`e${i}`, Array.from({ length: 100 }, (_, d) => d + i), {});
    expect(store.size).toBeLessThanOrEqual(10);
    expect(store.size).toBeGreaterThanOrEqual(9);
    expect(new VectorStore(filePath, { maxVectorBytes: 4_000 }).size).toBeLessThanOrEqual(10);
  });

  it("gives up the preferred entries first", () => {
    const store = new VectorStore(filePath, { maxEntries: 3, evictFirst: (p) => p["_col"] === "tc" });
    store.upsert("note", [1, 0], { _col: "mm" });
    for (const id of ["t1", "t2", "t3", "t4"]) store.upsert(id, [1, 0], { _col: "tc" });
    expect(store.search([1, 0], 10).map((r) => r.id).sort()).toEqual(["note", "t3", "t4"]);
  });
});

describe("the index an earlier release wrote", () => {
  const legacyEntry = (id: string, vec: number[], ts = 1, payload: Record<string, unknown> = {}) => ({ id, vec, payload, ts });
  const write = (file: string, entries: unknown[]) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ v: 1, entries }), "utf8");
  };

  it("is moved into the new file and then removed", () => {
    const legacyPath = path.join(root, "old.json");
    // Brackets, braces, quotes and non-ASCII text inside strings must not confuse the reader.
    const text = 'if (a) { b["}"] = "\\" } ] é 漢';
    write(legacyPath, [legacyEntry("a", [3, 4], 1, { text, nested: { list: [1, { x: "]" }] } }), legacyEntry("b", [0, 1])]);
    const store = new VectorStore(filePath, { legacyPath });
    expect(store.size).toBe(2);
    expect(store.search([3, 4], 1)[0]).toMatchObject({ id: "a", payload: { text, nested: { list: [1, { x: "]" }] } } });
    expect(store.search([3, 4], 1)[0]?.score).toBeCloseTo(1, 5);
    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(new VectorStore(filePath).size).toBe(2);
  });

  it("reads entries that straddle the read buffer", () => {
    const legacyPath = path.join(root, "old.json");
    const vec = Array.from({ length: 3072 }, (_, i) => Math.sin(i + 1));
    write(legacyPath, Array.from({ length: 60 }, (_, i) => legacyEntry(`e${i}`, vec, i, { text: "é".repeat(500) })));
    expect(fs.statSync(legacyPath).size).toBeGreaterThan(3 * 1024 * 1024);
    const store = new VectorStore(filePath, { legacyPath });
    expect(store.size).toBe(60);
    expect(store.search(vec, 60).every((r) => r.payload["text"] === "é".repeat(500))).toBe(true);
  });

  it("is trimmed to the limits on the way in, keeping the newest", () => {
    const legacyPath = path.join(root, "old.json");
    write(legacyPath, Array.from({ length: 50 }, (_, i) => legacyEntry(`e${i}`, [1, 0], i)));
    const store = new VectorStore(filePath, { legacyPath, maxEntries: 10 });
    expect(store.size).toBeLessThanOrEqual(10);
    expect(store.search([1, 0], 50).map((r) => r.id)).toContain("e49");
  });

  it("lives in a folder that git ignores", () => {
    const paths = memoryIndexPaths(root);
    write(paths.legacyFile, [legacyEntry("a", [1, 0])]);
    const store = openMemoryStore(root);
    expect(store.size).toBe(1);
    expect(fs.readFileSync(path.join(paths.folder, ".gitignore"), "utf8")).toMatch(/^\*$/m);
    expect(fs.existsSync(paths.file)).toBe(true);
    expect(fs.existsSync(paths.legacyFile)).toBe(false);
  });
});
