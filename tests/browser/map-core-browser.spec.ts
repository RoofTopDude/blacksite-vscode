import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as esbuild from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";

/* @blacksite-agent/map-core promises to run without Node: lint keeps Node built-ins out of its
   source, and this proves the bundle actually runs in a browser. It builds the core for the
   browser, loads it into a blank page, and runs the real engine there over in-memory ports:
   discovery, the index job (facts, resolution, layout with d3), the relationship pass, queries,
   the context block and notes. */

const ENTRY = `
  import { GraphIndexer, HierarchySnapshot, MapQueryService, NoteBook, RelationshipSnapshot, StructuralSnapshot, defaultMapConfig } from "@blacksite-agent/map-core";
  import { MemoryFiles, memoryPorts, rootsOf } from "@blacksite-agent/map-core/testing";
  window.runMapSmoke = async () => {
    const files = new MemoryFiles({
      "/ws/package.json": JSON.stringify({ name: "ws" }),
      "/ws/src/a.ts": 'import { b } from "./b";\\nexport const a = b;\\n',
      "/ws/src/b.ts": 'import { c } from "./c";\\nexport const b = c;\\n',
      "/ws/src/c.ts": "export const c = 1;\\n",
      "/ws/docs/readme.md": "Start at [a](../src/a.ts).\\n",
    });
    const roots = rootsOf("/ws");
    const config = () => defaultMapConfig();
    const indexer = new GraphIndexer(roots, config, memoryPorts(files));
    const relationships = new RelationshipSnapshot(indexer, (input) => indexer.runRelationshipJob(input.files, input.topology).promise, config);
    const structure = new StructuralSnapshot(indexer);
    const hierarchy = new HierarchySnapshot(indexer, relationships, roots);
    let stored = null;
    const notes = new NoteBook({ roots, storage: { read: () => stored, write: (document) => { stored = document; } } });
    const queries = new MapQueryService({ index: indexer, relationships, roots, notes, structure, hierarchy });
    await indexer.rebuild();
    const impact = await queries.impact({ path: "src/c.ts", depth: 3 });
    const routes = await queries.routes({ from: "src/a.ts", to: "src/c.ts", directedOnly: true });
    const overview = await queries.overview({ limit: 5 });
    await notes.dispatch("add", { from: "src/a.ts", note: "The entry point." }, { sessionId: "s" });
    return {
      nodes: indexer.snapshot().nodes.map((node) => node.id).sort(),
      positioned: indexer.snapshot().nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y)),
      impact: impact.files.map((file) => [file.path, file.depth]),
      routeHops: routes.routes[0]?.hops,
      overviewOk: overview.ok,
      context: await queries.workspaceOverview(),
      notes: notes.list().map((note) => note.from),
      nodeGlobals: typeof globalThis.process !== "undefined" || typeof globalThis.require !== "undefined",
    };
  };
`;

describe("@blacksite-agent/map-core in a browser", () => {
  let browser: Browser;
  let page: Page;
  let server: http.Server;

  beforeAll(async () => {
    const built = await esbuild.build({
      stdin: { contents: ENTRY, resolveDir: path.resolve("."), loader: "js" },
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      conditions: ["source"],
      logLevel: "silent",
    });
    const executablePath = process.platform === "win32"
      ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync)
      : undefined;
    server = http.createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end("<!doctype html><title>map</title>"); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    browser = await chromium.launch({ headless: true, executablePath });
    page = await browser.newPage();
    const { port } = server.address() as { port: number };
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.addScriptTag({ content: built.outputFiles[0]!.text });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  it("indexes, lays out, queries and keeps notes with no Node at all", async () => {
    const result = await page.evaluate(() => (window as unknown as { runMapSmoke: () => Promise<Record<string, unknown>> }).runMapSmoke());
    expect(result.nodeGlobals).toBe(false);
    expect(result.nodes).toEqual(["docs/readme.md", "package.json", "src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(result.positioned).toBe(true);
    expect(result.impact).toEqual([["src/b.ts", 1], ["src/a.ts", 2], ["docs/readme.md", 3]]);
    expect(result.routeHops).toBe(2);
    expect(result.overviewOk).toBe(true);
    expect(result.context).toContain("Index: 5 files");
    expect(result.notes).toEqual(["src/a.ts"]);
  });
});
