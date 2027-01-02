import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { LIBRARY_DIR } from "../../src/library/library.js";
import { exportPreview } from "../../src/preview-export.js";
import { buildSandboxPreview, renderPreview } from "../../src/preview-render.js";

/* The whole way, with the real engine: a creature sculpted, given a skeleton and animated in code,
   saved as .glb, imported by Godot, played there by name, recorded, and watched. Set GODOT to the
   engine's program to run it; nothing is installed. */

const engine = process.env["GODOT"];
const workspace = path.resolve(`.tmp-creature-${process.pid}`);
const at = (name: string): string => path.join(workspace, name);
const runner = new ChromiumRunner();
const run = promisify(execFile);
const keep = process.env["KEEP_PREVIEWS"];

const MAIN = `extends Node3D
var beast: Node3D
func _ready() -> void:
	beast = (load("res://stalker.glb") as PackedScene).instantiate()
	add_child(beast)
	var player := beast.find_child("AnimationPlayer", true, false) as AnimationPlayer
	var skeleton := beast.find_children("*", "Skeleton3D", true, false)[0] as Skeleton3D
	print("CLIPS ", player.get_animation_list())
	print("BONES ", skeleton.get_bone_count())
	print("TALL ", snappedf((beast.find_children("*", "MeshInstance3D", true, false)[0] as MeshInstance3D).get_aabb().size.y, 0.01))
	player.get_animation("Stalk").loop_mode = Animation.LOOP_LINEAR
	player.play("Stalk")
	var sun := DirectionalLight3D.new()
	sun.rotation_degrees = Vector3(-40, 35, 0)
	sun.shadow_enabled = true
	add_child(sun)
	var ground := MeshInstance3D.new()
	ground.mesh = PlaneMesh.new()
	(ground.mesh as PlaneMesh).size = Vector2(20, 20)
	add_child(ground)
	var camera := Camera3D.new()
	add_child(camera)
	camera.look_at_from_position(Vector3(3.2, 1.3, 1.5), Vector3(0, 0.9, 0.6))
func _process(delta: float) -> void:
	beast.position.z += delta * 0.6
`;

beforeAll(() => { fs.mkdirSync(at(LIBRARY_DIR), { recursive: true }); });
afterAll(async () => {
  await runner.dispose();
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe.skipIf(!engine)("a creature made here", () => {
  it("walks in the running game", async () => {
    const skill = fs.readFileSync("skills/scenes-and-sound/reference/models.md", "utf8").replaceAll("\r\n", "\n");
    const [module, show] = [...skill.slice(skill.indexOf("## A creature with a skeleton")).matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((match) => match[1]!);
    fs.writeFileSync(at(`${LIBRARY_DIR}/stalker.ts`), module!);
    const built = await buildSandboxPreview(workspace, { type: "script", content: show! });
    if (!built.ok) throw new Error(built.error);
    expect(await exportPreview(runner, built, { file: at("stalker.glb") }, {})).toMatchObject({ ok: true });

    fs.writeFileSync(at("project.godot"), `config_version=5\n[application]\nconfig/name="creature"\nrun/main_scene="res://main.tscn"\n[display]\nwindow/size/viewport_width=640\nwindow/size/viewport_height=360\n`);
    fs.writeFileSync(at("main.gd"), MAIN);
    fs.writeFileSync(at("main.tscn"), `[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Main" type="Node3D"]\nscript = ExtResource("1")\n`);
    await run(engine!, ["--headless", "--path", workspace, "--import"], { timeout: 60_000 });
    fs.mkdirSync(at("rec"));
    const { stdout, stderr } = await run(engine!, ["--path", workspace, "--write-movie", at("rec/shot.png"), "--fixed-fps", "20", "--quit-after", "70"], { timeout: 60_000 });
    expect(stderr).not.toMatch(/SCRIPT ERROR|ERROR: /);
    expect(stdout).toMatch(/CLIPS \[.*"Idle".*"Stalk".*\]/);
    expect(stdout).toContain("BONES 12");
    expect(Number(/TALL ([\d.]+)/.exec(stdout)?.[1])).toBeCloseTo(1.87, 1);

    const seen = await renderPreview(runner, { type: "video", content: "rec", moments: ["0.4-2"] }, { workspaceRoot: workspace });
    if (keep && seen.dataUrl) { fs.mkdirSync(keep, { recursive: true }); fs.writeFileSync(path.join(keep, "creature-in-engine.jpg"), Buffer.from(seen.dataUrl.split(",")[1]!, "base64")); }
    expect(seen.error).toBeUndefined();
    expect(seen.motion?.still).toEqual([]);
    expect(seen.motion!.activity.slice(1).every((share) => share > 0.002)).toBe(true);
  }, 110_000);
});
