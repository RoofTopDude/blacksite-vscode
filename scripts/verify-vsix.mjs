import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, strFromU8 } from "fflate";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceManifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const archivePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(root, `${sourceManifest.name}-${sourceManifest.version}.vsix`);

if (!fs.existsSync(archivePath)) {
  throw new Error(`VSIX not found: ${archivePath}`);
}

const entries = unzipSync(fs.readFileSync(archivePath));
const names = Object.keys(entries);
const required = [
  "extension/package.json",
  "extension/out/extension.js",
  // The Codebase Map's background worker; without it every rebuild falls back to the host thread.
  "extension/out/graph-worker.js",
  // Mermaid's parser in a worker, so the agent can check a diagram before sending it.
  "extension/out/diagram-check-worker.js",
  // The thread file searches run in; without it they run on, and can freeze, the extension host.
  "extension/out/search-worker.js",
  // The process the agent's database queries run in; without it a slow one freezes the editor.
  "extension/out/read-query-process.js",
  // The process each connection to a user's database runs in, and the parser it checks statements with.
  "extension/out/database-process.js",
  "extension/out/libpg-query.wasm",
  "extension/out/webview/data.js",
  "extension/out/webview/external-data.js",
  "extension/out/webview/shell.html",
  "extension/out/webview/diagram.js",
  // The Hooks page ("Blacksite: Manage Hooks"); its command answered "not found" before 1.32.0.
  "extension/out/webview/hooks.js",
  "extension/out/webview/question.js",
  "extension/out/webview/library.js",
  // What previews of scenes, models and sounds run on, and the 3D library they draw with.
  "extension/out/preview-runtime/stage.js",
  "extension/out/preview-runtime/models.js",
  "extension/out/preview-runtime/look.js",
  "extension/out/preview-runtime/capture.js",
  "extension/out/preview-runtime/encode.js",
  // Presentations, clips, and looking at charts and diagrams.
  "extension/out/preview-runtime/deck.js",
  "extension/out/preview-runtime/present.js",
  "extension/out/preview-runtime/drawing.js",
  "extension/out/preview-runtime/measure.js",
  "extension/out/skills/presentations/SKILL.md",
  "extension/out/skills/visuals/SKILL.md",
  "extension/out/skills/scenes-and-sound/SKILL.md",
  "extension/out/skills/interactive-work/SKILL.md",
  "extension/THIRD-PARTY-NOTICES.md",
  "extension/node_modules/three/build/three.module.js",
  "extension/node_modules/three/build/three.core.js",
  "extension/node_modules/three/build/three.webgpu.js",
  "extension/node_modules/three/build/three.tsl.js",
  "extension/node_modules/three/examples/jsm/tsl/display/GTAONode.js",
  "extension/node_modules/three/examples/jsm/loaders/GLTFLoader.js",
  "extension/node_modules/three/examples/jsm/libs/fflate.module.js",
  // The Markdown-preview Mermaid fallback: loader, its styles, and the library it loads on demand.
  "extension/out/markdown-preview/mermaid-preview.js",
  "extension/out/markdown-preview/mermaid-preview.css",
  "extension/out/markdown-preview/mermaid.min.js",
  "extension/media/diagram-view-light.svg",
  "extension/media/diagram-view-dark.svg",
  "extension/node_modules/playwright-core/package.json",
  "extension/node_modules/esbuild-wasm/lib/main.js",
  "extension/node_modules/esbuild-wasm/esbuild.wasm",
  "extension/node_modules/heic-decode/index.js",
  "extension/node_modules/libheif-js/libheif-wasm/libheif.wasm",
  "extension/node_modules/react/jsx-runtime.js",
  "extension/node_modules/react/cjs/react-jsx-runtime.development.js",
  "extension/node_modules/react-dom/client.js",
  "extension/node_modules/react-dom/cjs/react-dom-client.development.js",
  "extension/node_modules/scheduler/cjs/scheduler.development.js",
  "extension/out/webp_dec.wasm",
  "extension/out/avif_dec.wasm",
  "extension/readme.md",
  "extension/changelog.md",
];
for (const name of required) {
  if (!entries[name]) throw new Error(`VSIX is missing required entry: ${name}`);
}

// A preview is bundled on the user's machine from the shipped three.js, so a file of it that is left
// out only shows there. three.webgpu.js was once shipped without the three.nodes.js it reads.
for (const name of names) {
  if (!/^extension\/node_modules\/three\/(?:build|examples\/jsm\/tsl)\/.*\.js$/.test(name)) continue;
  for (const [, from] of strFromU8(entries[name]).matchAll(/\b(?:from|import)\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const wanted = path.posix.join(path.posix.dirname(name), from);
    if (!entries[wanted]) throw new Error(`VSIX has ${name}, but not ${wanted}, which it imports.`);
  }
}

const forbiddenPrefixes = [
  "extension/.blacksite/",
  "extension/.github/",
  "extension/.vscode/",
  "extension/coverage/",
  "extension/docs/",
  "extension/eval-results/",
  "extension/packages/",
  "extension/scripts/",
  "extension/site/",
  "extension/src/",
  "extension/tests/",
];
const forbidden = names.find((name) => forbiddenPrefixes.some((prefix) => name.startsWith(prefix))
  || name.endsWith(".js.map")
  || name.endsWith(".vsix")
  || name.endsWith(".zip"));
if (forbidden) {
  throw new Error(`VSIX contains a forbidden development artifact: ${forbidden}`);
}

const packagedManifest = JSON.parse(strFromU8(entries["extension/package.json"]));
if (packagedManifest.name !== sourceManifest.name || packagedManifest.version !== sourceManifest.version) {
  throw new Error(
    `VSIX manifest ${packagedManifest.name}@${packagedManifest.version} does not match `
    + `${sourceManifest.name}@${sourceManifest.version}.`,
  );
}

console.log(`Verified ${path.basename(archivePath)} (${names.length} entries, no development artifacts).`);
