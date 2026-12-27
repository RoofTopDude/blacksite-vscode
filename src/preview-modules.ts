/**
 * What a preview can import that its project does not have to provide.
 *
 * - `blacksite/stage`: puts a scene or sounds on a timeline (see preview-runtime/stage.ts).
 * - `blacksite/look`: film rendering, materials and forms worked out in code (preview-runtime/look.ts).
 * - `blacksite/models`: loads, measures and shows several 3D models at once (preview-runtime/models.ts).
 * - `three`: the project's own copy when it has one, otherwise the copy Blacksite ships. Most
 *   projects do not have it, and a preview of a 3D idea should not start with an install.
 * - `library/<name>`: what earlier work left in the project's library (src/library/library.ts): a
 *   camera rig, a set of materials or a synth voice the agent wrote for itself, a model, a sound.
 *   Blacksite cannot know in advance which ones a project will need, so the agent builds them.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import type { OnResolveArgs, Plugin, PluginBuild, ResolveResult } from "esbuild";
import { isPhysicallyWithinWorkspace } from "@blacksite/local-runtime";
import { Library, LIBRARY_DIR } from "./library/library.js";

const nodeRequire: NodeJS.Require =
  typeof require === "function" ? require : createRequire(path.join(process.cwd(), "index.js"));

export interface PreviewModulesUsed {
  /** The preview imports `blacksite/stage`, so it probably runs on a timeline. */
  stage: boolean;
  /** The preview imports `blacksite/look`. */
  look: boolean;
  /** three.js came from Blacksite because the workspace has none. */
  bundledThree: boolean;
  /** The version the project has, when Blacksite's was used in its place. */
  replacedThree?: string;
  /** Something the bundled three.js does not include was asked for. */
  missingThree: string[];
}

export function noModulesUsed(): PreviewModulesUsed {
  return { stage: false, look: false, bundledThree: false, missingThree: [] };
}

/** The first three are modules previews import; the others are scripts the host runs beside them. */
export type RuntimeScript = PreviewModule | "capture" | "encode" | "drawing" | "measure" | "present";
const PREVIEW_MODULES = ["stage", "models", "look", "deck"] as const;
type PreviewModule = (typeof PREVIEW_MODULES)[number];

/** How each script is built when running from source. esbuild.mjs does the same for the package. */
const RUNTIME_BUILD = {
  bundle: true, platform: "browser", target: "es2022", logLevel: "silent",
  external: ["three", "three/*", "blacksite/*"],
} as const;

const scripts = new Map<RuntimeScript, Promise<string>>();

/** A browser-side script as one file: built beside the extension bundle, or compiled from source
 *  when the extension runs unbuilt, as it does under test. */
export function runtimeScript(name: RuntimeScript): Promise<string> {
  let script = scripts.get(name);
  if (!script) {
    const built = path.join(__dirname, "preview-runtime", `${name}.js`);
    script = fs.existsSync(built)
      ? fs.promises.readFile(built, "utf8")
      : import("esbuild").then(async ({ build }) => (await build({
        ...RUNTIME_BUILD, external: [...RUNTIME_BUILD.external], write: false,
        entryPoints: [path.join(__dirname, "webview", "react", "preview-runtime", `${name}.ts`)],
        format: (PREVIEW_MODULES as readonly string[]).includes(name) ? "esm" : "iife",
      })).outputFiles[0]!.text);
    script.catch(() => scripts.delete(name));
    scripts.set(name, script);
  }
  return script;
}

function bundledThreeDir(): string | undefined {
  // By way of an addon, because the package ships without the CommonJS build that "three" is here.
  try { return path.resolve(path.dirname(nodeRequire.resolve("three/addons/loaders/GLTFLoader.js")), "../../.."); } catch { return undefined; }
}

const versionAt = (dir: string): string | undefined => {
  try { return (JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { version?: string }).version; } catch { return undefined; }
};

/**
 * The project's three.js, when it is a different release from the one `blacksite/look` is written
 * against. Its effects use parts of three.js that change from release to release, and two copies in
 * one preview do not recognise each other's objects, so such a preview runs on Blacksite's alone.
 */
function otherThree(contextDir: string): string | undefined {
  const bundled = bundledThreeDir();
  const ours = bundled && versionAt(bundled);
  if (!ours) return undefined;
  for (let dir = path.resolve(contextDir); ; dir = path.dirname(dir)) {
    const theirs = versionAt(path.join(dir, "node_modules", "three"));
    if (theirs) return theirs.split(".").slice(0, 2).join(".") === ours.split(".").slice(0, 2).join(".") ? undefined : theirs;
    if (dir === path.dirname(dir)) return undefined;
  }
}

/** Run a preview's build, and again on Blacksite's three.js if it turns out to need that one: which
 *  modules a preview uses is only known once all of it has been read. */
export async function buildWithOneThree<T>(used: PreviewModulesUsed, contextDir: string, build: () => Promise<T>): Promise<T> {
  const first = await build().then((result) => ({ result }), (error: unknown) => ({ error }));
  const theirs = used.look ? otherThree(contextDir) : undefined;
  if (theirs) {
    used.replacedThree = theirs;
    used.missingThree = [];
    return build();
  }
  if ("error" in first) throw first.error;
  return first.result;
}

const samePlace = (file: string): string => {
  const resolved = path.resolve(file);
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
};
/** A `.gltf` file keeps its geometry and textures in files beside it. A preview has no files beside
 *  it, so they are folded in, under the same rule as any other import: only from the workspace. */
function selfContainedGltf(workspaceRoot: string, file: string): string {
  const document = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Array<{ uri?: string; mimeType?: string }> | undefined>;
  for (const part of [...(document["buffers"] ?? []), ...(document["images"] ?? [])]) {
    if (!part.uri || /^data:/i.test(part.uri)) continue;
    const beside = path.resolve(path.dirname(file), decodeURIComponent(part.uri));
    if (!isPhysicallyWithinWorkspace(workspaceRoot, beside)) throw new Error(`${part.uri} is outside the workspace`);
    const ext = path.extname(beside).slice(1).toLowerCase();
    const mime = part.mimeType ?? (ext === "png" ? "image/png" : /^jpe?g$/.test(ext) ? "image/jpeg" : ext === "webp" ? "image/webp" : "application/octet-stream");
    part.uri = `data:${mime};base64,${fs.readFileSync(beside).toString("base64")}`;
  }
  return JSON.stringify(document);
}

const isUnder = (dir: string, file: string): boolean => samePlace(file).startsWith(samePlace(dir) + path.sep);

/** Marks a resolution this plugin asked for itself, so it is not asked again. */
const ASKED = { blacksitePreviewModules: true };

/** Serves the modules above. `contextDir` is where the preview's own imports resolve from. */
export function previewModulesPlugin(workspaceRoot: string, contextDir: string, used: PreviewModulesUsed): Plugin {
  const library = new Library(workspaceRoot);
  const resolveFrom = (build: PluginBuild, args: OnResolveArgs, resolveDir: string): Promise<ResolveResult> =>
    build.resolve(args.path, { kind: args.kind, importer: args.importer, namespace: args.namespace, resolveDir, pluginData: ASKED });

  return {
    name: "blacksite-preview-modules",
    setup(build) {
      build.onResolve({ filter: /^blacksite\/(?:stage|models|look|deck)$/ }, (args) => {
        const name = args.path.slice("blacksite/".length);
        used.stage = true;
        used.look ||= name === "look";
        return { path: name, namespace: "blacksite-runtime" };
      });
      build.onLoad({ filter: /.*/, namespace: "blacksite-runtime" }, async (args) => ({
        contents: await runtimeScript(args.path as PreviewModule),
        loader: "js",
      }));
      build.onLoad({ filter: /\.gltf$/i, namespace: "file" }, (args) => {
        try {
          return { contents: selfContainedGltf(workspaceRoot, args.path), loader: "dataurl" };
        } catch (error) {
          return { errors: [{ text: `${path.basename(args.path)} needs a file that could not be read: ${error instanceof Error ? error.message : String(error)}` }] };
        }
      });

      build.onResolve({ filter: /^library\// }, (args) => {
        const found = library.resolve(args.path.slice("library/".length));
        // Not in the library: a project can have a `library` package or path of its own.
        if (!found) return null;
        return "error" in found ? { errors: [{ text: found.error }] } : { path: found.file };
      });

      build.onResolve({ filter: /^three(?:$|\/)/ }, async (args) => {
        if (args.pluginData === ASKED) return null;
        const bundled = bundledThreeDir();
        // The project's own copy first, and the preview's own context before the importer's: a kit
        // that found a different three.js from the scene using it would leave two in one bundle.
        for (const dir of used.replacedThree ? [] : [contextDir, args.resolveDir]) {
          if (!dir) continue;
          const own = await resolveFrom(build, args, dir);
          if (!own.errors.length && !(bundled && isUnder(bundled, own.path))) return own;
        }
        if (!bundled) return null;
        const shipped = await resolveFrom(build, args, bundled);
        if (shipped.errors.length) {
          used.missingThree.push(args.path);
          return null;
        }
        used.bundledThree = true;
        return shipped;
      });

      // Library code sits outside every package, and was often written as a preview before it was
      // kept, so what it cannot find from where it is now resolves where the preview's imports do.
      build.onResolve({ filter: /^[^/]/ }, async (args) => {
        if (args.pluginData === ASKED || !args.importer || !isUnder(library.directory, args.importer) || path.isAbsolute(args.path)) return null;
        const own = await resolveFrom(build, args, args.resolveDir);
        if (!own.errors.length) return own;
        const shared = await resolveFrom(build, args, contextDir);
        return shared.errors.length ? null : shared;
      });
    },
  };
}

/** What the agent should know about where the preview's modules came from. */
export function previewModuleNotes(used: PreviewModulesUsed): string[] {
  if (used.replacedThree) return [`\`blacksite/look\` needs the three.js Blacksite ships, so the preview used that in place of the project's ${used.replacedThree}. Code written for it may need changes before the project can use it.`];
  return used.bundledThree
    ? ["three.js is not installed in this workspace, so the preview used the copy Blacksite ships. It is only for previews: install `three` before writing project code that imports it."]
    : [];
}

/** What to try when one of these modules could not be found. */
export function missingModuleHint(workspaceRoot: string, used: PreviewModulesUsed, unresolved: string): string | undefined {
  const name = /"library\/([^"]+)"/.exec(unresolved)?.[1];
  if (name) {
    const known = new Library(workspaceRoot).list().slice(0, 12).map((item) => item.name);
    return `There is nothing called "${name}" in ${LIBRARY_DIR}. ${known.length ? `It has: ${known.join(", ")}.` : "It is empty; write the module there first."}`;
  }
  if (used.missingThree.length) {
    return `Blacksite's copy of three.js has the core, WebGPU, TSL and the usual addons, but not ${used.missingThree.map((name) => `"${name}"`).join(", ")}. Use what it has, or install \`three\` in the workspace.`;
  }
  return undefined;
}
