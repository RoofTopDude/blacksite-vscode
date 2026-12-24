import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { SearchHost } from "../../packages/local-runtime/src/search-host.js";
import { LocalRuntime } from "../../packages/local-runtime/src/runtime.js";

let dir: string;
let script: string;
let root: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-search-"));
  script = path.join(dir, "search-worker.js");
  await esbuild.build({
    entryPoints: [path.resolve("packages/local-runtime/src/search-worker.ts")],
    bundle: true, outfile: script, format: "cjs", platform: "node", logLevel: "silent",
  });
  root = path.join(dir, "project");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.ts"), "const needle = 1;\n");
  fs.writeFileSync(path.join(root, "trap.txt"), `${"a".repeat(60)}!\n`);
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const search = (pattern: string, options = {}) => ({ op: "search" as const, args: [root, ".", pattern, options] as [string, string, string, object] });

describe("SearchHost", () => {
  it("returns what the search returns, from the worker", async () => {
    const host = new SearchHost(script);
    try {
      expect(await host.run(search("needle"))).toMatchObject({ ok: true, results: [{ file: "a.ts", line: 1 }] });
      expect(await host.run({ op: "glob", args: [root, ".", "*.ts"] })).toMatchObject({ ok: true, results: ["a.ts"] });
      expect(await host.run(search("("))).toMatchObject({ ok: false, error: expect.stringContaining("Invalid pattern") });
    } finally { host.dispose(); }
  });

  it("ends a pattern that backtracks forever, keeps this thread free, and still serves the next search", async () => {
    const host = new SearchHost(script, 700);
    try {
      let ticks = 0;
      const timer = setInterval(() => { ticks++; }, 20);
      const result = await host.run(search("(a+)+$"));
      clearInterval(timer);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("backtracks") });
      expect(ticks).toBeGreaterThan(5);
      expect(await host.run(search("needle"))).toMatchObject({ ok: true, totalMatches: 1 });
    } finally { host.dispose(); }
  });

  it("does not make other searches wait for, or fail with, a stuck one", async () => {
    const host = new SearchHost(script, 1500);
    try {
      const stuck = host.run(search("(a+)+$"));
      const others = await Promise.all([1, 2, 3].map(() => host.run(search("needle"))));
      expect(others.every((result) => (result as { ok: boolean }).ok)).toBe(true);
      expect(await stuck).toMatchObject({ ok: false });
    } finally { host.dispose(); }
  });

  it("stops when the turn is cancelled", async () => {
    const host = new SearchHost(script);
    try {
      const controller = new AbortController();
      const running = host.run(search("(a+)+$"), controller.signal);
      setTimeout(() => controller.abort(), 200);
      expect(await running).toMatchObject({ ok: false, error: expect.stringContaining("stopped") });
    } finally { host.dispose(); }
  });

  it("searches in-process when there is no worker script", async () => {
    expect(await new SearchHost(path.join(dir, "missing.js")).run(search("needle"))).toMatchObject({ ok: true, totalMatches: 1 });
  });

  it("serves the runtime's search and glob messages", async () => {
    const runtime = new LocalRuntime(root, {}, { searchWorkerScript: script });
    try {
      expect((await runtime.handleMessage({ type: "system.search_files", payload: { path: ".", pattern: "needle" } })).result).toMatchObject({ ok: true, totalMatches: 1 });
      expect((await runtime.handleMessage({ type: "system.glob", payload: { path: ".", pattern: "*.ts" } })).result).toMatchObject({ ok: true, results: ["a.ts"] });
    } finally { runtime.dispose(); }
  });
});
