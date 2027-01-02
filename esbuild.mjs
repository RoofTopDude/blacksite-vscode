import * as esbuild from "esbuild";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { cpSync, mkdirSync } from "fs";
import { copySqlParser, databaseProcessBuildOptions } from "./scripts/database-process-build.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packages = resolve(__dirname, "packages");
const watchMode = process.argv.includes("--watch");

const buildOptions = {
  absWorkingDir: __dirname,
  entryPoints: [resolve(__dirname, "src/extension.ts")],
  bundle: true,
  outfile: resolve(__dirname, "out/extension.js"),
  tsconfig: resolve(__dirname, "tsconfig.json"),
  // playwright-core drives system Chrome/Edge and can't be bundled; the VSIX keeps
  // node_modules/playwright-core so browser and retained sequence tools work after install.
  // jq-wasm's tsup-built ESM shim (import.meta.url-based __dirname resolution) breaks when
  // esbuild re-bundles it into this CJS output — load from node_modules at runtime instead
  // (see .vscodeignore's node_modules/jq-wasm/** carve-out; jq-wasm has zero dependencies).
  // esbuild ships a platform-specific native binary and resolves it relative to its own package
  // directory, so it cannot be inlined into this bundle. Preview builds prefer a workspace-native
  // copy, then use the portable esbuild-wasm runtime packaged in the VSIX.
  // heic-decode's dependency libheif-js loads a 1.4MB libheif.wasm from a path relative to its
  // own package directory (same class of problem as jq-wasm/esbuild-wasm above) — bundling it
  // would sever that relative path, so both ship as real node_modules directories instead.
  // pdfjs-dist is external for a different reason: cost, not correctness. Bundled, esbuild
  // inlines its ~1MB ESM body at the top level of this CJS output, so it was evaluated on every
  // activation — in every window, whether or not the session ever opened a PDF — because the
  // static import chain runs extension.ts -> chat-provider -> @blacksite/file-content. A dynamic
  // import() alone does NOT fix that: with one output file and no code splitting, esbuild still
  // hoists the module body. Marking it external is what actually defers it, and file-content's
  // pdf-lib.ts then loads it on first use. Only legacy/build/pdf.mjs ships (see .vscodeignore);
  // the worker is already staged to out/pdf.worker.mjs by copyPdfWorker() below.
  external: ["vscode", "playwright-core", "jq-wasm", "esbuild", "esbuild-wasm", "heic-decode", "libheif-js", "pdfjs-dist"],
  format: "cjs",
  platform: "node",
  target: "node24",
  sourcemap: true,
  // pdfjs-dist uses `new DOMMatrix()` at module-level for canvas rendering. That API
  // doesn't exist in Node.js (the VS Code extension host). We only use pdfjs for text
  // extraction (getTextContent), which never touches the canvas path — so a minimal
  // stub that satisfies the initializer without throwing is sufficient.
  banner: {
    js: [
      `if (typeof globalThis.DOMMatrix === 'undefined') {`,
      `  globalThis.DOMMatrix = function DOMMatrix(init) {`,
      `    var m = Array.isArray(init) ? init : [];`,
      `    this.a  = m[0] !== undefined ? m[0] : 1; this.b  = m[1] !== undefined ? m[1] : 0;`,
      `    this.c  = m[2] !== undefined ? m[2] : 0; this.d  = m[3] !== undefined ? m[3] : 1;`,
      `    this.e  = m[4] !== undefined ? m[4] : 0; this.f  = m[5] !== undefined ? m[5] : 0;`,
      `    this.m11=this.a; this.m12=this.b; this.m21=this.c; this.m22=this.d; this.m41=this.e; this.m42=this.f;`,
      `    this.is2D = true; this.isIdentity = false;`,
      `  };`,
      `  globalThis.DOMMatrix.fromFloat64Array = function(a) { return new globalThis.DOMMatrix(Array.from(a)); };`,
      `  globalThis.DOMMatrix.fromMatrix = function(m) { return new globalThis.DOMMatrix([m.a,m.b,m.c,m.d,m.e,m.f]); };`,
      `  var _p = globalThis.DOMMatrix.prototype;`,
      `  _p.translate = function(x,y) { return new globalThis.DOMMatrix([this.a,this.b,this.c,this.d,this.e+(x||0),this.f+(y||0)]); };`,
      `  _p.scale = function(sx,sy) { return new globalThis.DOMMatrix([this.a*(sx||1),this.b*(sy||1),this.c*(sx||1),this.d*(sy||1),this.e,this.f]); };`,
      `  _p.multiply = _p.multiplySelf = _p.preMultiplySelf = function() { return this; };`,
      `  _p.invertSelf = _p.inverse = function() { return new globalThis.DOMMatrix(); };`,
      `  _p.transformPoint = function(p) { return p || { x:0, y:0, z:0, w:1 }; };`,
      `  _p.toFloat32Array = _p.toFloat64Array = function() { return new Float64Array([this.a,this.b,this.c,this.d,this.e,this.f]); };`,
      `}`,
    ].join("\n"),
  },
  // @blacksite-agent/llm is a real workspace package; its "source" export condition points at
  // its TypeScript, so the extension bundles the package source with no separate build step.
  conditions: ["source"],
  alias: {
    "@blacksite/local-runtime":          resolve(packages, "local-runtime/src"),
    "@blacksite/browser-bridge-protocol": resolve(packages, "browser-bridge-protocol/src"),
    "@blacksite/file-content":           resolve(packages, "file-content/src"),
  },
  logLevel: "info",
};

/* Mermaid for VS Code's own Markdown preview, where VS Code has no renderer of its own (see
   src/diagrams/markdown-preview-mermaid.ts). The preview runs contributed scripts as classic
   nonce'd <script> tags in every Markdown preview, so this is a small IIFE of its own rather
   than a Vite entry; it loads Mermaid's standalone build (copied below) only once it finds a
   diagram to draw. */
/* The Codebase Map's background worker (packages/map-node/src/worker/graph-worker.ts). A
   separate bundle because a worker_threads Worker is started from a file path;
   it contains only the pure graph pipeline, never `vscode`. */
const graphWorkerBuildOptions = {
  absWorkingDir: __dirname,
  entryPoints: [resolve(__dirname, "packages/map-node/src/worker/graph-worker.ts")],
  bundle: true,
  outfile: resolve(__dirname, "out/graph-worker.js"),
  tsconfig: resolve(__dirname, "tsconfig.json"),
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node24",
  sourcemap: true,
  // The worker lives in @blacksite-agent/map-node and imports @blacksite-agent/map-core; bundle
  // both from their TypeScript, as the extension bundle does.
  conditions: ["source"],
  logLevel: "info",
};

/* The diagram checker's worker (src/diagrams/diagram-check-worker.ts): Mermaid's parser run in
   a thread of its own under a fake DOM, so the agent can check diagram source before sending
   it. Loads out/markdown-preview/mermaid.min.js at run time rather than bundling Mermaid again. */
const diagramCheckWorkerBuildOptions = {
  absWorkingDir: __dirname,
  entryPoints: [resolve(__dirname, "src/diagrams/diagram-check-worker.ts")],
  bundle: true,
  outfile: resolve(__dirname, "out/diagram-check-worker.js"),
  tsconfig: resolve(__dirname, "tsconfig.json"),
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node24",
  sourcemap: true,
  logLevel: "info",
};

/* The thread file searches run in (packages/local-runtime/src/search-host.ts), so a repository-wide
   search or a pattern that backtracks cannot freeze the editor. */
const searchWorkerBuildOptions = {
  absWorkingDir: __dirname,
  entryPoints: [resolve(__dirname, "packages/local-runtime/src/search-worker.ts")],
  bundle: true,
  outfile: resolve(__dirname, "out/search-worker.js"),
  tsconfig: resolve(__dirname, "tsconfig.json"),
  format: "cjs",
  platform: "node",
  target: "node24",
  sourcemap: true,
  logLevel: "info",
};

/* The process the agent's database queries run in (src/data/read-query-host.ts), so a slow one can be
   stopped and does not freeze the editor. */
const readQueryProcessBuildOptions = {
  absWorkingDir: __dirname,
  entryPoints: [resolve(__dirname, "src/data/read-query-process.ts")],
  bundle: true,
  outfile: resolve(__dirname, "out/read-query-process.js"),
  tsconfig: resolve(__dirname, "tsconfig.json"),
  external: ["better-sqlite3"],
  format: "cjs",
  platform: "node",
  target: "node24",
  sourcemap: true,
  logLevel: "info",
};

/* What a question-card preview runs on (src/preview-modules.ts, which describes the same two
   shapes for running unbuilt): modules previews import, and scripts the host runs beside them. */
const previewRuntimeBuilds = [["esm", ["stage", "models", "look", "deck"]], ["iife", ["capture", "encode", "drawing", "measure", "present"]]].map(([format, names]) => ({
  absWorkingDir: __dirname,
  entryPoints: names.map((name) => resolve(__dirname, `src/webview/react/preview-runtime/${name}.ts`)),
  bundle: true,
  outdir: resolve(__dirname, "out/preview-runtime"),
  external: ["three", "three/*", "blacksite/*"],
  format,
  platform: "browser",
  target: "es2022",
  logLevel: "info",
}));

const markdownPreviewBuildOptions = {
  absWorkingDir: __dirname,
  entryPoints: [resolve(__dirname, "src/webview/react/markdown-preview/mermaid-preview.ts")],
  bundle: true,
  outfile: resolve(__dirname, "out/markdown-preview/mermaid-preview.js"),
  format: "iife",
  platform: "browser",
  target: "es2020",
  minify: true,
  logLevel: "info",
};

function copyMarkdownPreviewAssets() {
  const outDir = resolve(__dirname, "out/markdown-preview");
  mkdirSync(outDir, { recursive: true });
  cpSync(resolve(__dirname, "node_modules/mermaid/dist/mermaid.min.js"), resolve(outDir, "mermaid.min.js"));
  cpSync(resolve(__dirname, "src/webview/react/markdown-preview/mermaid-preview.css"), resolve(outDir, "mermaid-preview.css"));
}

function copyWebviewAssets() {
  // The React webview bundle (out/webview/webview.js) is produced separately by
  // vite.webview.config.mjs. Here we only stage the HTML shell that the
  // extension host loads and injects the nonce'd script URI + CSP source into,
  // plus the locally-bundled webfonts the shell's @font-face rules point at
  // (fonts must live under out/ — the webviews' only localResourceRoot).
  const outDir = resolve(__dirname, "out/webview");
  mkdirSync(outDir, { recursive: true });
  cpSync(resolve(__dirname, "src/webview/shell.html"), resolve(outDir, "shell.html"));
  cpSync(resolve(__dirname, "src/webview/fonts"), resolve(outDir, "fonts"), { recursive: true });
}

/**
 * Stage the first-party skills into out/skills so SkillStore can find them in an installed
 * VSIX. They are copied rather than bundled because a skill is read as a file at runtime —
 * SKILL.md plus whatever reference/ files it carries — and because the user can shadow any
 * of them with a workspace copy, which only works if both live on disk in the same shape.
 */
function copyBundledSkills() {
  cpSync(resolve(__dirname, "skills"), resolve(__dirname, "out/skills"), { recursive: true });
}

function copyPdfWorker() {
  cpSync(
    resolve(__dirname, "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"),
    resolve(__dirname, "out/pdf.worker.mjs"),
  );
}

// The WebP and AVIF decoders' glue is bundled, but emscripten would locate its .wasm through
// import.meta.url, which means nothing in this CJS output. src/webp-image.ts compiles the binary
// from out/ itself and hands it to the decoder, so stage it next to extension.js.
function copyImageDecoders() {
  for (const format of ["webp", "avif"]) {
    cpSync(
      resolve(__dirname, `node_modules/@jsquash/${format}/codec/dec/${format}_dec.wasm`),
      resolve(__dirname, `out/${format}_dec.wasm`),
    );
  }
}

if (watchMode) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();
  const previewCtx = await esbuild.context(markdownPreviewBuildOptions);
  await previewCtx.watch();
  const workerCtx = await esbuild.context(graphWorkerBuildOptions);
  await workerCtx.watch();
  const diagramWorkerCtx = await esbuild.context(diagramCheckWorkerBuildOptions);
  await diagramWorkerCtx.watch();
  const searchWorkerCtx = await esbuild.context(searchWorkerBuildOptions);
  await searchWorkerCtx.watch();
  const readQueryProcessCtx = await esbuild.context(readQueryProcessBuildOptions);
  await readQueryProcessCtx.watch();
  await (await esbuild.context(databaseProcessBuildOptions())).watch();
  for (const options of previewRuntimeBuilds) await (await esbuild.context(options)).watch();
  copyWebviewAssets();
  copyMarkdownPreviewAssets();
  copyBundledSkills();
  copyPdfWorker();
  copyImageDecoders();
  copySqlParser();
  console.log("Watching for changes...");
} else {
  await esbuild.build(buildOptions);
  await esbuild.build(markdownPreviewBuildOptions);
  await esbuild.build(graphWorkerBuildOptions);
  await esbuild.build(diagramCheckWorkerBuildOptions);
  await esbuild.build(searchWorkerBuildOptions);
  await esbuild.build(readQueryProcessBuildOptions);
  await esbuild.build(databaseProcessBuildOptions());
  for (const options of previewRuntimeBuilds) await esbuild.build(options);
  copyWebviewAssets();
  copyMarkdownPreviewAssets();
  copyBundledSkills();
  copyPdfWorker();
  copyImageDecoders();
  copySqlParser();
}
