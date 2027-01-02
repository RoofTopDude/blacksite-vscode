import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { kindRunBy, PROJECT_KINDS, projectKindOf, runTests } from "@blacksite/local-runtime";
import { printedProblems } from "../../packages/local-runtime/src/project-kinds/index.js";

const godot = PROJECT_KINDS.find((kind) => kind.id === "godot")!;
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "blacksite-kind-"));
  fs.writeFileSync(path.join(root, "project.godot"), "config_version=5\n[application]\nconfig/name=\"Probe\"\nrun/main_scene=\"res://main.tscn\"\nconfig/features=PackedStringArray(\"4.8\", \"Forward Plus\")\n[autoload]\nBus=\"*res://bus.gd\"\n");
  fs.writeFileSync(path.join(root, "bus.gd"), "extends Node\nsignal hit\n");
  fs.writeFileSync(path.join(root, "main.tscn"), "[gd_scene load_steps=2 format=3]\n[ext_resource type=\"Script\" path=\"res://main.gd\" id=\"1\"]\n[node name=\"Main\" type=\"Node2D\"]\nscript = ExtResource(\"1\")\n");
  fs.writeFileSync(path.join(root, "thing.gd"), "class_name Thing extends Node\n");
  fs.writeFileSync(path.join(root, "main.gd"), "extends Node2D\nvar t: Thing\nfunc _ready() -> void:\n\tBus.hit.emit()\n");
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

/** What Godot 4.8 printed, and exited 0 after. */
const RUNTIME_ERROR = `Godot Engine v4.8.stable.official.6b1d9928d - https://godotengine.org

SCRIPT ERROR: Cannot call method 'queue_free' on a null value.
   at: _ready (res://main.gd:4)
   GDScript backtrace (most recent call first):
       [0] _ready (res://main.gd:4)
ERROR: 7 RID allocations of type '23NavMeshGeometryParser2D' were leaked at exit.
WARNING: A Thread object is being destroyed without its completion having been realized.
`;

describe("the Godot project kind", () => {
  it("recognises a project, its name and version", () => {
    expect(projectKindOf(root)).toMatchObject({ kind: { id: "godot" }, info: { title: "Probe", version: "4.8" } });
    expect(projectKindOf(os.tmpdir())).toBeUndefined();
  });

  it("finds its program in a command, and through a shell", () => {
    expect(kindRunBy("C:\\Tools\\Godot_v4.8-stable_win64_console.exe", ["--headless"])?.args).toEqual(["--headless"]);
    expect(kindRunBy("powershell", ["-NoProfile", "-Command", "cd game; & 'C:\\My Tools\\godot.exe' --path . --headless"])?.args).toEqual(["--path", ".", "--headless"]);
    expect(kindRunBy("node", ["godot.js"])).toBeUndefined();
  });

  it("reads failures from a run that exits 0, and leaves the engine's own notes out", () => {
    expect(godot.problems(RUNTIME_ERROR)).toEqual(["SCRIPT ERROR: Cannot call method 'queue_free' on a null value. (res://main.gd:4)"]);
    expect(godot.problems("Godot Engine v4.8\nERROR: BUG: Unreferenced static string to 0: servers\nfine\n")).toEqual([]);
  });

  it("knows which runs are checks, and of what", () => {
    expect(godot.checks(["--headless", "--check-only", "--script", "res://a/b.gd"])).toEqual({ files: ["a/b.gd"] });
    expect(godot.checks(["--headless", "--path", ".", "--quit-after", "60"])).toEqual({});
    for (const args of [["--path", "."], ["--headless", "--import"], ["--headless", "--export-release", "Web", "out"], ["--headless", "--doctool", "docs"]]) expect(godot.checks(args)).toBeUndefined();
  });

  it("does not blame a script for an autoload that --check-only never loads", () => {
    const output = (name: string): string => `SCRIPT ERROR: Compile Error: Identifier not found: ${name}\n   at: GDScript::reload (res://main.gd:4)\nERROR: Failed to load script "res://main.gd" with error "Compilation failed".\n`;
    const args = ["--headless", "--path", ".", "--check-only", "--script", "res://main.gd"];
    expect(printedProblems("godot", args, root, output("Bus")).doubt).toContain("Bus");
    expect(printedProblems("godot", args, root, output("Bsu")).doubt).toBeUndefined();
  });
});

/* The engine itself: GODOT=path/to/godot npx vitest run tests/unit/project-kinds.spec.ts */
describe.skipIf(!process.env["GODOT"])("with the real engine", () => {
  it("passes a project whose scripts use autoloads and class names, from a fresh checkout", async () => {
    const result = await runTests(root);
    expect(result).toMatchObject({ ok: true, framework: "godot", passed: 4, failed: 0 });
    expect(fs.readdirSync(path.join(root, ".godot")).filter((name) => name.startsWith("blacksite"))).toEqual([]);
  }, 60_000);

  it("names each broken script and scene", async () => {
    fs.writeFileSync(path.join(root, "broken.gd"), "extends Node\nfunc a() -> void:\n\tundefined_thing()\n");
    fs.writeFileSync(path.join(root, "lost.tscn"), "[gd_scene load_steps=2 format=3]\n[ext_resource type=\"Script\" path=\"res://gone.gd\" id=\"1\"]\n[node name=\"X\" type=\"Node\"]\nscript = ExtResource(\"1\")\n");
    const result = await runTests(root);
    expect(result).toMatchObject({ ok: false, passed: 4, failed: 2 });
    expect(result.failures.map((failure) => failure.test).sort()).toEqual(["res://broken.gd", "res://lost.tscn"]);
    expect(result.failures.find((failure) => failure.test === "res://broken.gd")).toMatchObject({ location: "res://broken.gd:3" });
    expect(await runTests(root, { filter: "main" })).toMatchObject({ ok: true, passed: 2 });
  }, 60_000);
});
