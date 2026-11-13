import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MapEngine } from "@blacksite-agent/map-core";
import { DEFAULT_CACHE_DIR, openMapEngine } from "../src/open-engine.js";

/* openMapEngine over real folders on disk: no git here, so discovery goes through the walker. */

const made: string[] = [];
const engines: MapEngine[] = [];
function workspace(): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "map-engine-")));
  made.push(root);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "ws" }),
    "src/a.ts": "import { b } from \"./b\";\nexport const a = b;\n",
    "src/b.ts": "import { c } from \"./c\";\nexport const b = c;\n",
    "src/c.ts": "export const c = 1;\n",
    "node_modules/dep/index.js": "module.exports = 1;\n",
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}
async function open(root: string, options: Parameters<typeof openMapEngine>[1] = {}): Promise<MapEngine> {
  const engine = await openMapEngine(root, { workerScript: null, ...options });
  engines.push(engine);
  return engine;
}
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("openMapEngine", () => {
  it("indexes a folder and answers queries once ready", async () => {
    const root = workspace();
    const engine = await open(root, { watch: false });
    await engine.ready();
    expect(engine.status()).toMatchObject({ indexing: false, indexedFiles: 4, importEdges: 2, gitignoreApplied: false, usesWorker: false });
    const impact = await engine.query.impact({ path: "src/c.ts", depth: 3 });
    expect(impact.ok && impact.files.map((file) => file.path)).toEqual(["src/b.ts", "src/a.ts"]);
    const routes = await engine.query.routes({ from: "src/a.ts", to: "src/c.ts", directedOnly: true });
    expect(routes.ok && routes.routeCount).toBe(1);
    expect(await engine.query.workspaceOverview()).toContain("Index: 4 files, 2 import edges");
  });

  it("keeps caches and notes in its own directory, which it never indexes", async () => {
    const root = workspace();
    const first = await open(root, { watch: false });
    await first.ready();
    expect(await first.notes.dispatch("add", { from: "src/a.ts", note: "Entry point." }, { sessionId: "s" })).toMatchObject({ ok: true });
    first.dispose();
    expect(fs.readdirSync(path.join(root, DEFAULT_CACHE_DIR)).sort()).toEqual(["corpus.json", "graph-cache.json", "graph-facts.json", "notes.json"]);

    const second = await open(root, { watch: false });
    expect(second.notes.list().map((note) => note.note)).toEqual(["Entry point."]);
    await second.rebuild();
    expect(second.index.snapshot()?.nodes.map((node) => node.id).sort()).toEqual(["package.json", "src/a.ts", "src/b.ts", "src/c.ts"]);
  });

  it("picks up an edit through the watcher", async () => {
    const root = workspace();
    const engine = await open(root);
    engine.start();
    await engine.ready();
    const changed = new Promise<string[]>((resolve) => {
      const subscription = engine.onDidChange((snapshot) => {
        const added = snapshot.delta?.addEdges.map((edge) => edge.id) ?? [];
        if (added.length > 0) {
          subscription.dispose();
          resolve(added);
        }
      });
    });
    const started = Date.now();
    fs.writeFileSync(path.join(root, "src", "d.ts"), "import { a } from \"./a\";\nexport const d = a;\n");
    const added = await Promise.race([changed, new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 10_000))]);
    expect(added).toEqual(["imp:src/d.ts->src/a.ts"]);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 15_000);
});
