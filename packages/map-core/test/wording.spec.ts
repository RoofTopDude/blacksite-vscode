import { describe, expect, it } from "vitest";
import { MapQueryService, DEFAULT_QUERY_WORDING } from "../src/map-query-service.js";
import { NoteBook, type GraphAnnotationDocument } from "../src/notes.js";
import type { MapIndexReader } from "../src/index-reader.js";
import type { GraphSnapshot } from "../src/graph-model.js";
import { buildWorkspaceRoots } from "../src/workspace-roots.js";

/* Results carry neutral sentences unless the host passes its own (the extension passes its
   map_* tool wording; the Map goldens hold that text). */

const roots = buildWorkspaceRoots([{ name: "ws", path: "/repo" }]);
const snapshot: GraphSnapshot = {
  nodes: [{ id: "src/a.ts", dir: "src", lang: "ts", sizeBytes: 1, inDegree: 0, outDegree: 0, x: 0, y: 0, z: 0.5 }],
  edges: [],
  indexedAt: "2026-11-13T00:00:00.000Z",
  truncated: false,
};
const index = {
  snapshot: () => snapshot, nodeIndex: () => snapshot.nodes, indexedFiles: () => ["src/a.ts"], corpusFiles: () => ["src/a.ts"],
  importEdges: () => [], cochangeEdges: () => [], topology: () => null, isIndexing: () => false, isExcludedPath: () => false,
  flushPending: async () => 0, onDidChange: () => ({ dispose: () => undefined }),
} as MapIndexReader;
const relationships = { full: () => [], fullAsync: async () => [] };

describe("result wording", () => {
  it("is neutral by default", async () => {
    const queries = new MapQueryService({ index, relationships, roots: () => roots, notes: { list: () => [] } });
    const result = await queries.relationships({ path: "src/missing.ts" });
    expect(result.ok && result.files[0]?.warning).toBe(DEFAULT_QUERY_WORDING.notIndexed);
    for (const sentence of Object.values(DEFAULT_QUERY_WORDING)) expect(sentence).not.toMatch(/Codebase Map|map_[a-z]/);
  });

  it("uses the host's sentences when it passes them", async () => {
    const queries = new MapQueryService({ index, relationships, roots: () => roots, notes: { list: () => [] }, wording: { notIndexed: "Not on our map." } });
    const result = await queries.relationships({ path: "src/missing.ts" });
    expect(result.ok && result.files[0]?.warning).toBe("Not on our map.");
  });

  it("names an unknown note endpoint neutrally unless the host words it", async () => {
    let stored: unknown = null;
    const storage = { read: () => stored, write: (document: GraphAnnotationDocument) => { stored = document; } };
    const neutral = new NoteBook({ roots: () => roots, storage });
    neutral.setNodeLookup(() => new Set(["src/a.ts"]));
    expect(await neutral.dispatch("add", { from: "src/missing.ts", note: "x" }, { sessionId: "s" }))
      .toEqual({ ok: false, error: "Not a file in the index: src/missing.ts" });
    const worded = new NoteBook({ roots: () => roots, storage, unknownFileMessage: (id) => `Unknown here: ${id}` });
    worded.setNodeLookup(() => new Set(["src/a.ts"]));
    expect(await worded.dispatch("add", { from: "src/missing.ts", note: "x" }, { sessionId: "s" }))
      .toEqual({ ok: false, error: "Unknown here: src/missing.ts" });
  });
});
