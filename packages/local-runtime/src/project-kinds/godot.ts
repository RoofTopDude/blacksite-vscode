import fs from "fs";
import path from "path";
import type { KindCheck, ProjectKind } from "./kind.js";

/* Every claim here was tried on Godot 4.8 for Windows; tests/unit/project-kinds.spec.ts holds the
   output it printed, and runs the real engine when GODOT names one. */

/** Godot's own cache folder: ignored by git and left out of the project's files, but readable by it. */
const CHECK_FILE = ".godot/blacksite-check";

/* Loads every script, scene, resource and shader inside the running project, so autoloads and class
   names are in place. `--check-only` sees neither autoloads nor scenes, and `--import` does not say
   that a script is broken. `is_abstract` is called by name because older engines do not have it. It
   reports on stderr, where the engine puts its errors, so that the two stay in order. */
const CHECK_SCRIPT = `extends Node
func _ready() -> void:
	var wanted := "".join(OS.get_cmdline_user_args())
	var failed := 0
	var seen := 0
	var folders: Array[String] = ["res://"]
	while not folders.is_empty():
		var folder: String = folders.pop_back()
		if FileAccess.file_exists(folder.path_join(".gdignore")):
			continue
		for child in DirAccess.get_directories_at(folder):
			if not child.begins_with("."):
				folders.push_back(folder.path_join(child))
		for child in DirAccess.get_files_at(folder):
			var file := folder.path_join(child)
			if not child.get_extension() in ["gd", "tscn", "tres", "gdshader"] or (wanted != "" and not wanted in file):
				continue
			seen += 1
			printerr("BLACKSITE CHECKING ", file)
			var loaded: Variant = ResourceLoader.load(file)
			var broken: bool = loaded == null
			if loaded is GDScript and not loaded.can_instantiate():
				broken = not (loaded.has_method("is_abstract") and loaded.call("is_abstract"))
			if broken:
				failed += 1
				printerr("BLACKSITE FAILED ", file)
	printerr("BLACKSITE CHECKED ", seen)
	get_tree().quit(1 if failed else 0)
`;
const CHECK_SCENE = `[gd_scene load_steps=2 format=3]
[ext_resource type="Script" path="res://${CHECK_FILE}.gd" id="1"]
[node name="Check" type="Node"]
script = ExtResource("1")
`;

// eslint-disable-next-line no-control-regex -- terminal colours are exactly what is removed.
const plain = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");

/** Errors that come from the project. The engine's own notes at exit also begin with ERROR. */
const PROBLEM = /^(?:SCRIPT ERROR: .*|USER (?:SCRIPT )?ERROR: .*|SHADER ERROR: .*|ERROR: (?:.*\bParse Error\b.*|Failed to load script .*|Failed loading resource: .*|.*referenced non-existent resource.*))$/;
const AT = /^\s+at: .*?\((res:\/\/[^)]+)\)/;

function problems(output: string): string[] {
  const lines = plain(output).split(/\r?\n/);
  const found = new Set<string>();
  for (const [index, line] of lines.entries()) {
    if (!PROBLEM.test(line)) continue;
    const at = AT.exec(lines[index + 1] ?? "")?.[1];
    found.add(at ? `${line} (${at})` : line);
  }
  return [...found];
}

const option = (args: readonly string[], ...names: string[]): string | undefined => {
  const at = args.findIndex((arg) => names.includes(arg));
  return at >= 0 ? args[at + 1] : undefined;
};

/** Names `--check-only` reports as unknown although the project declares them. */
function autoloadsOf(folder: string): Set<string> {
  try {
    const section = /^\[autoload\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(fs.readFileSync(path.join(folder, "project.godot"), "utf8"))?.[1] ?? "";
    return new Set([...section.matchAll(/^(\w+)=/gm)].map((match) => match[1]!));
  } catch { return new Set(); }
}

function report(output: string): KindCheck | undefined {
  const text = plain(output);
  const checked = /^BLACKSITE CHECKED (\d+)/m.exec(text)?.[1];
  const failures: KindCheck["failures"] = [];
  // What a file printed stands between its own line and the next one's.
  for (const [, file = "", said = ""] of text.matchAll(/^BLACKSITE CHECKING (.+?)\r?\n([\s\S]*?)(?=^BLACKSITE CHECK|(?![\s\S]))/gm)) {
    const errors = problems(said);
    if (!errors.length && !said.includes("BLACKSITE FAILED")) continue;
    failures.push({ test: file, message: errors.join("\n") || "It could not be loaded.", location: /\((res:\/\/[^)]+)\)/.exec(errors[0] ?? "")?.[1] ?? file });
  }
  if (!checked && !failures.length) return undefined;
  return {
    checked: Number(checked ?? 0), failures,
    note: "Every script, scene, resource and shader was loaded with the project's autoloads in place. That finds code that does not compile and references that lead nowhere. It does not show that the game behaves as it should.",
  };
}

export const godot: ProjectKind = {
  id: "godot",
  label: "Godot",

  recognise(folder) {
    let text: string;
    try { text = fs.readFileSync(path.join(folder, "project.godot"), "utf8"); } catch { return undefined; }
    const title = /^config\/name="((?:[^"\\\n]|\\.)+)"/m.exec(text)?.[1]?.replace(/\\(.)/g, "$1");
    const version = /^config\/features=PackedStringArray\(.*?"(\d+\.\d+)"/m.exec(text)?.[1];
    return { folder, ...(title ? { title } : {}), ...(version ? { version } : {}) };
  },

  isProgram: (command) => /^godot/i.test(command.trim().replace(/\\/g, "/").split("/").pop() ?? ""),
  folderOf: (args) => option(args, "--path"),

  checks(args) {
    const script = option(args, "--script", "-s");
    if (args.includes("--check-only")) return script ? { files: [script.replace(/^res:\/\//, "")] } : undefined;
    // A run with nobody watching was started to see whether it works.
    return args.includes("--headless") && !args.some((arg) => /^--(?:import|export|doctool|version|help|editor|e$|build-solutions|install)/.test(arg)) ? {} : undefined;
  },

  problems,

  doubt(args, found, folder) {
    if (!args.includes("--check-only")) return undefined;
    const known = autoloadsOf(folder);
    const unknown = found.filter((line) => line.startsWith("SCRIPT ERROR")).map((line) => /Identifier not found: (\w+)/.exec(line)?.[1]);
    return unknown.length && unknown.every((name) => name && known.has(name))
      ? `--check-only does not load autoloads, so it cannot judge a script that uses ${[...new Set(unknown)].join(", ")}. test_run loads every script with them in place.`
      : undefined;
  },

  programs: () => [
    ...["GODOT", "GODOT4", "GODOT_BIN"].map((name) => process.env[name]).filter((value): value is string => !!value),
    "godot", "godot4",
    ...(process.platform === "darwin" ? ["/Applications/Godot.app/Contents/MacOS/Godot"] : []),
  ],

  async check(info, program, run, filter) {
    const at = (extension: string): string => path.join(info.folder, `${CHECK_FILE}.${extension}`);
    // Class names and imported pictures and sounds are looked up in a cache this brings up to date.
    const imported = await run(program, ["--headless", "--path", info.folder, "--import"]);
    if (imported.spawnError || imported.cancelled || imported.timedOut) return { result: imported };
    fs.mkdirSync(path.dirname(at("gd")), { recursive: true });
    fs.writeFileSync(at("gd"), CHECK_SCRIPT);
    fs.writeFileSync(at("tscn"), CHECK_SCENE);
    try {
      const result = await run(program, ["--headless", "--path", info.folder, `res://${CHECK_FILE}.tscn`, ...(filter ? ["--", filter] : [])]);
      const found = report(result.stderr);
      return { result, ...(found ? { report: found } : {}) };
    } finally {
      for (const extension of ["gd", "gd.uid", "tscn"]) fs.rmSync(at(extension), { force: true });
    }
  },

  guide(info, program) {
    const name = program ? `\`${program}\`` : "the Godot program (not on PATH; its location is not known yet)";
    return [
      `Check: test_run loads every script, scene and shader with autoloads in place. Godot can print SCRIPT ERROR and still exit 0, so read what a run printed.`,
      `Run: ${name} with \`--path <project>\`. For the user to see it, use process_start. To test, add \`--headless --quit-after <frames>\`: a script that fails before it calls quit() otherwise never ends.`,
      `Record: \`--path <project> --write-movie <absolute path>.png --fixed-fps 30 --quit-after <frames>\` without --headless writes numbered pictures and a .wav. Then look at and listen to them with ui_preview_render (type "video", the folder as content).`,
      `Reference: \`--headless --doctool <folder>\` writes the class reference of the installed version as XML, offline, in seconds. Put it in .blacksite/scratch and search it before using a part of the API you are not sure of${info.version ? `; this project uses ${info.version}` : ""}.`,
    ];
  },
};
