import { describe, expect, it } from "vitest";
import { defaultMapConfig } from "../src/config.js";
import { GraphIndexer } from "../src/graph-indexer.js";
import { extractImports } from "../src/import-scan.js";
import { buildProjectTopology } from "../src/project-topology.js";
import { MemoryFiles, memoryPorts, rootsOf } from "../src/testing/memory-ports.js";

const ROOT = "/ws";

async function links(files: Record<string, string>): Promise<string[]> {
  const indexer = new GraphIndexer(rootsOf(ROOT), () => defaultMapConfig(), memoryPorts(new MemoryFiles(
    Object.fromEntries(Object.entries(files).map(([name, text]) => [`${ROOT}/${name}`, text])))));
  await indexer.rebuild();
  const edges = indexer.snapshot()!.edges.map((edge) => edge.id.replace("imp:", "")).sort();
  indexer.dispose();
  return edges;
}

const PROJECT = `config_version=5
[application]
config/name="Night \\"Shift\\""
run/main_scene="uid://main1"
[autoload]
Bus="*res://core/bus.gd"
Hud="*uid://hud1"
[input]
`;

describe("Godot projects on the Map", () => {
  it("link scenes, scripts, autoloads, class names and relative paths", async () => {
    expect(await links({
      "project.godot": PROJECT,
      "main.tscn": `[gd_scene load_steps=3 format=3 uid="uid://main1"]\n[ext_resource type="Script" uid="uid://s" path="res://player.gd" id="1"]\n[ext_resource type="PackedScene" path="res://gone.tscn" id="2"]\n`,
      "ui/hud.tscn": `[gd_scene format=3 uid="uid://hud1"]\n`,
      "core/bus.gd": "extends Node\nsignal hit\n",
      "actor.gd": "@icon(\"res://icon.svg\")\nclass_name Actor extends CharacterBody3D\n",
      "player.gd": "extends Actor\n# var w: Weapon\nconst Sub = preload(\"parts/sub.gd\")\nfunc f(s: Shot) -> void:\n\tBus.hit.emit()\n\tHud.show()\n\tif s is Shot: load(\"res://ui/hud.tscn\")\n",
      "shot.gd": "class_name Shot\n",
      "weapon.gd": "class_name Weapon\n",
      "parts/sub.gd": "extends \"../shot.gd\"\n",
      "sky.gdshader": "shader_type sky;\n#include \"lib.gdshaderinc\"\n",
      "lib.gdshaderinc": "float f() { return 1.0; }\n",
    })).toEqual([
      "main.tscn->player.gd",
      "parts/sub.gd->shot.gd",
      "player.gd->actor.gd",
      "player.gd->core/bus.gd",
      "player.gd->parts/sub.gd",
      "player.gd->shot.gd",
      "player.gd->ui/hud.tscn",
      "project.godot->core/bus.gd",
      "project.godot->main.tscn",
      "project.godot->ui/hud.tscn",
      "sky.gdshader->lib.gdshaderinc",
    ]);
  });

  it("keeps two projects that use the same names apart", async () => {
    const game = { "project.godot": "config_version=5\n", "enemy.gd": "class_name Enemy\n", "main.gd": "var e: Enemy\nvar p = preload(\"res://enemy.gd\")\n" };
    const edges = await links(Object.fromEntries(["one", "two"].flatMap((dir) => Object.entries(game).map(([name, text]) => [`${dir}/${name}`, text]))));
    expect(edges).toEqual(["one/main.gd->one/enemy.gd", "two/main.gd->two/enemy.gd"]);
  });

  it("are projects of their own, by the name they give", () => {
    expect(buildProjectTopology([{ path: "game/project.godot", content: PROJECT }, { path: "tool/project.godot", content: "" }]).projects)
      .toMatchObject([{ root: "game", name: "Night \"Shift\"", kind: "godot" }, { root: "tool", name: "tool", kind: "godot" }]);
  });

  it("does not keep the engine's own commonest names", () => {
    expect(extractImports("a.gd", "extends Node3D\nvar v: Vector3 = Vector3.ZERO\nvar t: Turret\n")).toEqual(["godot-name:Turret"]);
  });
});
