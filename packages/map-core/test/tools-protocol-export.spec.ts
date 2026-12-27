import { afterEach, describe, expect, it } from "vitest";
import { createMapEngine, type MapEngine } from "../src/engine.js";
import { callMapTool, MAP_TOOLS } from "../src/tools.js";
import { handleMapRequest, MAP_ERRORS, MapProtocolError } from "../src/protocol.js";
import { exportGraph, MAP_GRAPH_FORMAT } from "../src/export.js";
import { MemoryFiles, memoryPorts, rootsOf } from "../src/testing/memory-ports.js";

const engines: MapEngine[] = [];
async function engine(): Promise<MapEngine> {
  const files = new MemoryFiles({
    "/ws/package.json": JSON.stringify({ name: "ws" }),
    "/ws/src/a.ts": "import { b } from \"./b\";\nexport const a = b;\n",
    "/ws/src/b.ts": "import { c } from \"./c\";\nexport const b = c;\n",
    "/ws/src/c.ts": "export const c = 1;\n",
  });
  const created = createMapEngine({ roots: rootsOf("/ws"), ports: memoryPorts(files) });
  engines.push(created);
  await created.ready();
  return created;
}
afterEach(() => { for (const created of engines.splice(0)) created.dispose(); });

describe("MAP_TOOLS", () => {
  it("are uniquely named, described, and only require properties they declare", () => {
    expect(new Set(MAP_TOOLS.map((tool) => tool.name)).size).toBe(MAP_TOOLS.length);
    for (const tool of MAP_TOOLS) {
      expect(tool.description.length, tool.name).toBeGreaterThan(15);
      expect(tool.inputSchema.type).toBe("object");
      for (const required of tool.inputSchema.required ?? []) expect(Object.keys(tool.inputSchema.properties), tool.name).toContain(required);
    }
    expect(MAP_TOOLS.filter((tool) => !tool.readOnly).map((tool) => tool.name)).toEqual(["project_set", "note_add", "note_update", "note_remove"]);
  });

  it("answer through callMapTool, notes included", async () => {
    const target = await engine();
    expect(await callMapTool(target, "impact", { path: "src/c.ts" })).toMatchObject({ ok: true, reachedCount: 2 });
    expect(await callMapTool(target, "path", { from: "src/a.ts", to: "src/c.ts", directedOnly: true })).toMatchObject({ ok: true, routeCount: 1 });
    expect(await callMapTool(target, "note_add", { from: "src/a.ts", note: "Entry point." })).toMatchObject({ ok: true });
    expect(await callMapTool(target, "note_list", {})).toMatchObject({ ok: true, notes: [{ from: "src/a.ts", note: "Entry point." }] });
    expect(await callMapTool(target, "nope", {})).toEqual({ ok: false, code: "bad_request", message: "Unknown tool: nope" });
    /* A failed note call carries code and message like every other tool, and still `error`. */
    expect(await callMapTool(target, "note_remove", { id: "missing" })).toEqual({
      ok: false, code: "unresolved", message: "No map note with id missing.", error: "No map note with id missing.",
    });
    expect(await callMapTool(target, "note_add", { from: "src/nope.ts", note: "x" })).toMatchObject({ ok: false, code: "unresolved" });
    expect(await callMapTool(target, "note_update", { note: "x" })).toMatchObject({ ok: false, code: "bad_request", message: "id is required." });
  });
});

describe("handleMapRequest", () => {
  it("answers queries, notes, context and status", async () => {
    const target = await engine();
    expect(await handleMapRequest(target, "query/impact", { path: "src/c.ts" })).toMatchObject({ ok: true, reachedCount: 2 });
    expect(await handleMapRequest(target, "index/status", undefined)).toMatchObject({ indexedFiles: 4, importEdges: 2 });
    expect(await handleMapRequest(target, "context/local", { paths: ["src/b.ts"] })).toMatchObject({ text: expect.stringContaining("src/b.ts") });
    expect(await handleMapRequest(target, "notes/add", { from: "src/b.ts", note: "Middle." })).toMatchObject({ ok: true });
  });

  it("rejects unknown methods and bad parameters with JSON-RPC codes", async () => {
    const target = await engine();
    await expect(handleMapRequest(target, "query/nope", {})).rejects.toMatchObject({ code: MAP_ERRORS.methodNotFound });
    await expect(handleMapRequest(target, "context/local", {})).rejects.toBeInstanceOf(MapProtocolError);
    await expect(handleMapRequest(target, "graph/export", { format: "other/v9" })).rejects.toMatchObject({ code: MAP_ERRORS.invalidParams });
  });
});

describe("exportGraph", () => {
  it("writes a map-graph/v1 document with sorted nodes and edges", async () => {
    const target = await engine();
    await target.notes.dispatch("add", { from: "src/a.ts", note: "Entry point." }, { sessionId: "s" });
    const document = await exportGraph(target, { layout: true });
    expect(document.format).toBe(MAP_GRAPH_FORMAT);
    expect(document.nodes.map((node) => node.id)).toEqual(["package.json", "src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(document.nodes.every((node) => typeof node.x === "number")).toBe(true);
    expect(document.edges).toEqual([
      { id: "imp:src/a.ts->src/b.ts", from: "src/a.ts", to: "src/b.ts", kind: "import", provenance: "import" },
      { id: "imp:src/b.ts->src/c.ts", from: "src/b.ts", to: "src/c.ts", kind: "import", provenance: "import" },
    ]);
    expect(document.coverage).toMatchObject({ indexedFiles: 4, importEdges: 2 });
    expect(document.notes).toMatchObject([{ from: "src/a.ts", note: "Entry point." }]);
    expect(JSON.parse(JSON.stringify(document))).toEqual(document);
    expect((await exportGraph(target)).nodes[0]).not.toHaveProperty("x");
  });
});
