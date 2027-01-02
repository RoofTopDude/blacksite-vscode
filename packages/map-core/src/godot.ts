/* How the files of a Godot project name each other: by `res://` path from the project's own root,
   by uid, and by the global names that `class_name` and autoloads declare. */

import { dirOf, joinPosix } from "./graph-model.js";

/** Scripts, scenes, resources, shaders and the project file itself. */
export const GODOT_LANGS: ReadonlySet<string> = new Set(["gd", "tscn", "tres", "gdshader", "gdshaderinc", "godot"]);

/** A name a file gives: to itself (""), or for an autoload to the `res://` path after it. */
export type GodotNames = Record<string, string>;

const RESOURCE = /["']\*?((?:res|uid):\/\/[^"'\n]+)["']/g;
const RELATIVE = /(?:\b(?:preload|load)\s*\(\s*|^[ \t]*extends[ \t]+|#include[ \t]+)["'](?!\w+:\/\/|\/)([^"'\n]+\.\w+)["']/gm;
/* Where GDScript writes a type, and where it reaches through a global name. */
const TYPE = /(?:\bextends[ \t]+|\b(?:as|is|is[ \t]+not)[ \t]+|->[ \t]*|:[ \t]*|[[,][ \t]*)([A-Z]\w*)|(?<![\w.$%"'])([A-Z]\w*)[ \t]*\./g;
/* A constant written in capitals reads the same as a class; the engine's own commonest names would
   otherwise be kept for every script and never lead anywhere. */
const NOT_A_FILE = /^(?:[A-Z][A-Z0-9_]*|Node(?:2D|3D)?|Vector[234]i?|Color|Input|InputEvent|String(?:Name)?|Array|Dictionary|Callable|Time|Engine|OS|Resource|PackedScene|Mathf?|Basis|Transform[23]D|Tween|Timer|Control|Label)$/;

export function collectGodotReferences(lang: string, content: string, out: Set<string>): void {
  for (const match of content.matchAll(RESOURCE)) out.add(`godot:${match[1]!.replace(/::.*$/, "")}`);
  for (const match of content.matchAll(RELATIVE)) out.add(`godot-rel:${match[1]!}`);
  if (lang !== "gd") return;
  for (const match of content.matchAll(TYPE)) {
    const name = match[1] ?? match[2]!;
    if (!NOT_A_FILE.test(name)) out.add(`godot-name:${name}`);
  }
}

export function parseGodotNames(lang: string, content: string): GodotNames | undefined {
  const names: GodotNames = {};
  if (lang === "gd") {
    const declared = /^[ \t]*(?:@\w+(?:\([^)\n]*\))?[ \t]+)*class_name[ \t]+([A-Za-z_]\w*)/m.exec(content)?.[1];
    if (declared) names[declared] = "";
  } else if (lang === "tscn" || lang === "tres") {
    const uid = /^\[gd_(?:scene|resource)\b[^\n]*\buid="(uid:\/\/\w+)"/m.exec(content)?.[1];
    if (uid) names[uid] = "";
  } else if (lang === "godot") {
    const autoloads = /^\[autoload\][ \t]*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(content)?.[1] ?? "";
    for (const match of autoloads.matchAll(/^([A-Za-z_]\w*)="\*?((?:res|uid):\/\/[^"\n]+)"/gm)) names[match[1]!] = match[2]!;
  }
  return Object.keys(names).length ? names : undefined;
}

/** The folder `res://` stands for: the nearest one above that holds a project file. */
export function godotRootOf(fromPath: string, files: ReadonlySet<string>): string {
  for (let dir = dirOf(fromPath); ; dir = dirOf(dir)) {
    const at = dir === "." ? "" : dir;
    if (files.has(at ? `${at}/project.godot` : "project.godot")) return at;
    if (!at) return "";
  }
}

/** project root -> (name -> file). Two projects in one workspace often use the same names. */
export type GodotIndex = ReadonlyMap<string, ReadonlyMap<string, string>>;

export function buildGodotIndex(entries: Iterable<{ path: string; names: GodotNames }>, files: ReadonlySet<string>): GodotIndex {
  const index = new Map<string, Map<string, string>>();
  const later: Array<() => void> = [];
  for (const { path, names } of entries) {
    const root = godotRootOf(path, files);
    let known = index.get(root);
    if (!known) index.set(root, known = new Map());
    for (const [name, target] of Object.entries(names)) {
      if (!target) known.set(name, path);
      // An autoload may point at a scene by uid, which is known once every file has been seen.
      else later.push(() => { const file = target.startsWith("uid://") ? known.get(target) : inProject(root, target); if (file) known.set(name, file); });
    }
  }
  for (const add of later) add();
  return index;
}

const inProject = (root: string, resource: string): string => {
  const path = resource.slice("res://".length);
  return root ? `${root}/${path}` : path;
};

/** One reference from a file of a Godot project to the file it means, or null. */
export function resolveGodot(fromPath: string, spec: string, files: ReadonlySet<string>, index?: GodotIndex): string | null {
  const at = spec.indexOf(":");
  const kind = spec.slice(0, at);
  const value = spec.slice(at + 1);
  const root = godotRootOf(fromPath, files);
  const target = kind === "godot-rel" ? joinPosix(dirOf(fromPath), value)
    : kind === "godot" && value.startsWith("res://") ? inProject(root, value)
      : index?.get(root)?.get(value) ?? null;
  return target && target !== fromPath && files.has(target) ? target : null;
}
