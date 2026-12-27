import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { callMapTool, type MapEngine } from "@blacksite-agent/map-core";
import { openMapEngine } from "../src/open-engine.js";
import { locateRepository, normalizeRemoteUrl } from "../src/project-storage.js";

/* Many projects in one workspace: what counts as one, notes on folders, and the detail of each.
   Real folders on disk, no git processes. */

const made: string[] = [];
const engines: MapEngine[] = [];

function folder(files: Record<string, string>): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "map-projects-")));
  made.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

/* `shop` imports `billing`; `scripts/release` has no manifest; `shop/fixtures/demo` has one and is not a project. */
const WORKSPACE = {
  "shop/package.json": JSON.stringify({ name: "shop" }),
  "shop/src/checkout.ts": "import { charge } from \"../../billing/src/charge\";\nexport const checkout = charge;\n",
  "shop/fixtures/demo/package.json": JSON.stringify({ name: "demo" }),
  "shop/fixtures/demo/index.ts": "export const demo = 1;\n",
  "billing/package.json": JSON.stringify({ name: "billing" }),
  "billing/src/charge.ts": "import { money } from \"./money\";\nexport const charge = money;\n",
  "billing/src/money.ts": "export const money = 1;\n",
  "scripts/release/run.ts": "export const run = 1;\n",
};

async function open(roots: string | string[], declarationsFile: string): Promise<MapEngine> {
  const engine = await openMapEngine(roots, { workerScript: null, watch: false, declarationsFile });
  engines.push(engine);
  engine.start();
  await engine.ready();
  return engine;
}

const declarationsFile = () => path.join(folder({}), "projects.json");
const note = { sessionId: "s" };

afterEach(async () => {
  for (const engine of engines.splice(0)) engine.dispose();
  /* Not rmSync: a read that was under way when the engine closed keeps its folder open on Windows
     until this process gets to finish it, which a blocking retry never lets it do. */
  for (const dir of made.splice(0)) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10 });
});

describe("one project in detail", () => {
  it("says what it needs, who needs it and what is written about it", async () => {
    const engine = await open(folder(WORKSPACE), declarationsFile());
    await engine.notes.dispatch("add", { from: "billing", note: "Amounts are integer cents." }, note);
    expect(await callMapTool(engine, "overview", { project: "billing" })).toMatchObject({
      ok: true,
      name: "billing",
      root: "billing",
      files: 3,
      dependsOn: [],
      usedBy: [{ name: "shop", root: "shop", imports: 1, examples: ["shop/src/checkout.ts imports billing/src/charge.ts"] }],
      keyFiles: expect.arrayContaining([{ path: "billing/src/money.ts", dependents: 1 }]),
      notes: [{ from: "billing", note: "Amounts are integer cents." }],
    });
    expect(await callMapTool(engine, "overview", { project: "shop" })).toMatchObject({
      ok: true,
      subprojects: [{ name: "demo", root: "shop/fixtures/demo" }],
      dependsOn: [{ root: "billing", imports: 1 }],
    });
  });

  it("names the projects when asked for one there is not", async () => {
    const engine = await open(folder(WORKSPACE), declarationsFile());
    const result = await callMapTool(engine, "overview", { project: "payments" });
    expect(result).toMatchObject({ ok: false });
    expect(String(result.message)).toContain("billing");
  });
});

describe("notes on folders", () => {
  it("apply to every file inside, and to none beside it", async () => {
    const engine = await open(folder(WORKSPACE), declarationsFile());
    expect(await engine.notes.dispatch("add", { from: "billing", note: "Amounts are integer cents." }, note)).toMatchObject({ ok: true });
    expect(await callMapTool(engine, "note_list", { path: "billing/src/money.ts" })).toMatchObject({ notes: [{ from: "billing" }] });
    expect(await callMapTool(engine, "note_list", { path: "shop/src/checkout.ts" })).toMatchObject({ notes: [] });
    expect(await engine.query.localOverview(["billing/src/money.ts"])).toContain("integer cents");
    expect(await engine.query.relationships({ path: "billing/src/charge.ts" })).toMatchObject({
      ok: true, files: [{ notes: [{ note: "Amounts are integer cents." }] }],
    });
  });

  it("are refused on a folder with nothing indexed in it", async () => {
    const engine = await open(folder(WORKSPACE), declarationsFile());
    expect(await callMapTool(engine, "note_add", { from: "payments", note: "x" })).toMatchObject({ ok: false, code: "unresolved" });
  });
});

describe("declaring projects", () => {
  it("adds one detection misses, drops one it should not have, and forgets on request", async () => {
    const root = folder(WORKSPACE);
    const file = declarationsFile();
    const engine = await open(root, file);
    const names = async (target: MapEngine) => {
      const overview = await target.query.overview({ limit: 30 });
      return overview.ok ? overview.projects.map((project) => project.root).sort() : [];
    };
    expect(await names(engine)).toEqual(["billing", "shop", "shop/fixtures/demo"]);

    expect(await callMapTool(engine, "project_set", { path: "scripts/release", state: "project", name: "Release tooling" })).toMatchObject({ ok: true });
    expect(await callMapTool(engine, "project_set", { path: "shop/fixtures/demo", state: "not_project" })).toMatchObject({ ok: true });
    expect(await names(engine)).toEqual(["billing", "scripts/release", "shop"]);
    expect(await callMapTool(engine, "overview", { project: "Release tooling" })).toMatchObject({ ok: true, kind: "declared", declared: true, files: 1 });

    /* Kept outside the workspace, and there for the next host that opens it. */
    expect(fs.existsSync(path.join(root, "projects.json"))).toBe(false);
    const again = await open(root, file);
    expect(await names(again)).toEqual(["billing", "scripts/release", "shop"]);

    expect(await callMapTool(again, "project_set", { path: "shop/fixtures/demo", state: "detected" })).toMatchObject({ ok: true });
    expect(await names(again)).toEqual(["billing", "scripts/release", "shop", "shop/fixtures/demo"]);
  });

  it("refuses a folder that holds nothing", async () => {
    const engine = await open(folder(WORKSPACE), declarationsFile());
    expect(await callMapTool(engine, "project_set", { path: "scripts/relase", state: "project" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(engine.projects.list()).toEqual([]);
  });

  it("follows the repository into another clone and another workspace shape", async () => {
    const config = "[remote \"origin\"]\n\turl = git@example.com:team/tools.git\n";
    const clone = () => folder({ ".git/config": config, ".git/HEAD": "ref: refs/heads/main\n", "jobs/nightly/run.ts": "export const run = 1;\n" });
    const file = declarationsFile();
    const first = await open(clone(), file);
    expect(await callMapTool(first, "project_set", { path: "jobs/nightly", state: "project" })).toMatchObject({ ok: true });

    const second = clone();
    expect((await open(second, file)).projects.list()).toEqual([{ path: "jobs/nightly", isProject: true }]);
    /* The same clone opened beside another folder: paths gain the folder's name. */
    const both = await open([second, folder({ "a.ts": "export {};\n" })], file);
    const name = path.basename(second);
    expect(both.projects.list()).toEqual([{ path: `${name}/jobs/nightly`, isProject: true }]);
    both.projects.reset(`${name}/jobs/nightly`);
    expect((await open(clone(), file)).projects.list()).toEqual([]);
  });
});

describe("repository identity", () => {
  it("is the same for every way of writing a remote, and drops credentials", () => {
    for (const url of [
      "git@Example.com:team/tools.git",
      "ssh://git@example.com/team/tools.git",
      "https://example.com/team/tools",
      "https://someone:s3cret@example.com/team/tools.git/",
    ]) expect(normalizeRemoteUrl(url), url).toBe("example.com/team/tools");
    for (const url of ["C:\\repos\\tools", "../tools", "file:///srv/tools.git"]) expect(normalizeRemoteUrl(url), url).toBeNull();
  });

  it("places a folder within its repository, worktrees included", () => {
    const main = folder({ ".git/config": "", ".git/worktrees/feature/commondir": "../..\n", "pkg/a.ts": "" });
    const linked = folder({ "pkg/a.ts": "" });
    fs.writeFileSync(path.join(linked, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "feature")}\n`);
    expect(locateRepository(path.join(main, "pkg")).prefix).toBe("pkg");
    expect(locateRepository(path.join(linked, "pkg"))).toEqual(locateRepository(path.join(main, "pkg")));
  });
});
