import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildExcludeGlob, DEFAULT_EXCLUSION_POLICY, exclusionPolicy } from "@blacksite-agent/map-core";
import { nodeFileEnumerator, prunedDirectoryNames } from "../src/walker.js";
import { nodeFileWatcher } from "../src/watcher.js";
import { fileNoteStorage } from "../src/notes-storage.js";
import { defaultWorkerScript } from "../src/open-engine.js";

const made: string[] = [];
function tempDir(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "map-node-")));
  made.push(dir);
  return dir;
}
function write(root: string, rel: string, text = "x"): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("nodeFileEnumerator", () => {
  it("reads the names out of the exclude glob the policy builds", () => {
    const names = prunedDirectoryNames(buildExcludeGlob(exclusionPolicy({ excludeDotDirectories: true, dotDirectoryAllowlist: [], neverIndex: [".state"] })));
    expect(names.has("node_modules")).toBe(true);
    expect(names.has(".state")).toBe(true);
    expect(prunedDirectoryNames("src/**")).toEqual(new Set());
  });

  it("walks the tree, prunes excluded directories, and skips links", async () => {
    const root = tempDir();
    write(root, "src/a.ts");
    write(root, "src/deep/b.ts");
    write(root, "node_modules/pkg/index.js");
    const outside = tempDir();
    write(outside, "elsewhere.ts");
    fs.symlinkSync(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    const files = await nodeFileEnumerator(root, buildExcludeGlob(DEFAULT_EXCLUSION_POLICY), 100);
    expect(files.map((file) => path.relative(root, file).replace(/\\/g, "/")).sort()).toEqual(["src/a.ts", "src/deep/b.ts"]);
  });

  it("stops at the cap", async () => {
    const root = tempDir();
    for (let i = 0; i < 10; i += 1) write(root, `f${i}.ts`);
    expect(await nodeFileEnumerator(root, "", 4)).toHaveLength(4);
  });
});

describe("nodeFileWatcher", () => {
  it("reports a file written under a root, and stops after dispose", async () => {
    const root = tempDir();
    const touched: string[] = [];
    const watcher = nodeFileWatcher(() => [{ name: "ws", path: root }]).watch((absolute) => touched.push(absolute));
    await new Promise((resolve) => setTimeout(resolve, 100));
    write(root, "src/new.ts", "export const n = 1;\n");
    const deadline = Date.now() + 5000;
    while (!touched.some((file) => file.endsWith("new.ts")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    watcher.dispose();
    expect(touched.some((file) => path.basename(file) === "new.ts")).toBe(true);
  });

  it("skips a root it cannot watch instead of failing", () => {
    const watcher = nodeFileWatcher(() => [{ name: "gone", path: path.join(os.tmpdir(), "map-node-does-not-exist-0") }]).watch(() => undefined);
    expect(() => watcher.dispose()).not.toThrow();
  });
});

describe("fileNoteStorage", () => {
  it("round-trips a document atomically and reads a broken file as nothing", () => {
    const dir = tempDir();
    const file = path.join(dir, "state", "notes.json");
    const storage = fileNoteStorage(() => file);
    expect(storage.read()).toBeNull();
    storage.write({ schemaVersion: 3, updatedAt: null, annotations: [] });
    expect(storage.read()).toEqual({ schemaVersion: 3, updatedAt: null, annotations: [] });
    expect(fs.readdirSync(path.dirname(file))).toEqual(["notes.json"]);
    fs.writeFileSync(file, "{ broken");
    expect(storage.read()).toBeNull();
  });
});

describe("defaultWorkerScript", () => {
  it("finds no built worker when running from source", () => {
    expect(defaultWorkerScript()).toBeNull();
  });
});
