import { defaultClientConditions, defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";
import cssInjectedByJsPlugin from "vite-plugin-css-injected-by-js";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { mkdirSync, writeFileSync } from "fs";

const rootDir = dirname(fileURLToPath(import.meta.url));

/**
 * Re-emits the compiled webview CSS as a standalone `preview-tokens.css`.
 *
 * Question-card previews run in sandboxed blob iframes that inherit nothing from the surface
 * that made them, so without this they had no access to the project's own design system —
 * theme.css, the shadcn token bridge, and every Tailwind utility. An agent proposing a change
 * to a component had to first rebuild that component from memory in hand-written CSS, which is
 * why previews came back as loose sketches rather than prototypes. Shipping the real stylesheet
 * lets a preview use the real class names and be pixel-accurate for free.
 *
 * Ordered *before* cssInjectedByJsPlugin in `plugins` on purpose: that plugin folds CSS assets
 * into the JS bundles and deletes them during generateBundle, and hooks run in plugin order, so
 * capturing here is the last point at which the assets still exist.
 *
 * The captured CSS is then written straight to disk in closeBundle rather than re-emitted as a
 * bundle asset, because the injector deletes *every* `.css` asset it finds — including one this
 * plugin adds. Going around the bundle is what makes the output survive.
 */
function emitPreviewStylesheet() {
  let captured = "";
  return {
    name: "blacksite-preview-stylesheet",
    generateBundle(_options, bundle) {
      const sheets = Object.values(bundle).filter(
        (chunk) => chunk.type === "asset" && chunk.fileName.endsWith(".css"),
      );
      // `bridge` carries theme.css and the Tailwind utilities, so it defines the tokens the
      // per-app sheets build on; keep it first and order the rest deterministically.
      sheets.sort((a, b) => {
        const rank = (name) => (name.startsWith("bridge") ? 0 : 1);
        return rank(a.fileName) - rank(b.fileName) || a.fileName.localeCompare(b.fileName);
      });
      captured = sheets.map((chunk) => String(chunk.source)).join("\n");
    },
    closeBundle() {
      if (!captured.trim()) return;
      const outFile = resolve(rootDir, "out/webview/preview-tokens.css");
      mkdirSync(dirname(outFile), { recursive: true });
      writeFileSync(outFile, captured, "utf8");
    },
  };
}

// Builds the VS Code webview React entry bundles under out/webview with CSS
// injected by JS. Shared chunks are emitted beside the entry files and remain
// loadable under the webview CSP via {{cspSource}}. The extension-host bundle is
// built separately by esbuild.mjs; this config never touches it.
export default defineConfig(({ mode }) => ({
  root: rootDir,
  resolve: {
    // @blacksite-agent/llm is a workspace package; its "source" condition points at its TypeScript,
    // so the webview bundles the package source exactly like the extension host does.
    conditions: ["source", ...defaultClientConditions],
    alias: {
      "@": resolve(rootDir, "src/webview/react"),
    },
  },
  // Transform .tsx with the automatic JSX runtime regardless of tsconfig lookup.
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "react",
  },
  build: {
    outDir: resolve(rootDir, "out/webview"),
    // esbuild.mjs runs after this to copy shell.html into the freshly-cleaned dir.
    emptyOutDir: true,
    sourcemap: mode === "development",
    minify: "esbuild",
    target: "es2024",
    rollupOptions: {
      // One React entry per webview surface. Each provider loads its own bundle
      // via renderWebviewHtml (src/webview-html.ts).
      input: {
        webview: resolve(rootDir, "src/webview/react/main.tsx"),
        planning: resolve(rootDir, "src/webview/react/apps/planning/main.tsx"),
        "base-context": resolve(rootDir, "src/webview/react/apps/base-context/main.tsx"),
        data: resolve(rootDir, "src/webview/react/apps/data/main.tsx"),
        graph: resolve(rootDir, "src/webview/react/apps/graph/main.tsx"),
        notes: resolve(rootDir, "src/webview/react/apps/notes/main.tsx"),
        tickets: resolve(rootDir, "src/webview/react/apps/tickets/main.tsx"),
        skills: resolve(rootDir, "src/webview/react/apps/skills/main.tsx"),
        library: resolve(rootDir, "src/webview/react/apps/library/main.tsx"),
        board: resolve(rootDir, "src/webview/react/apps/board/main.tsx"),
        runs: resolve(rootDir, "src/webview/react/apps/runs/main.tsx"),
        loops: resolve(rootDir, "src/webview/react/apps/loops/main.tsx"),
        "run-theater": resolve(rootDir, "src/webview/react/apps/run-theater/main.tsx"),
        pau: resolve(rootDir, "src/webview/react/apps/pau/main.tsx"),
        diagram: resolve(rootDir, "src/webview/react/apps/diagram/main.tsx"),
        hooks: resolve(rootDir, "src/webview/react/apps/hooks/main.tsx"),
        question: resolve(rootDir, "src/webview/react/apps/question/main.tsx"),
      },
      output: {
        format: "es",
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
  plugins: [
    tailwindcss(),
    // Must stay ahead of cssInjectedByJsPlugin — see emitPreviewStylesheet.
    emitPreviewStylesheet(),
    cssInjectedByJsPlugin({
      jsAssetsFilterFunction(outputChunk) {
        return ["webview.js", "planning.js", "base-context.js", "data.js", "graph.js", "notes.js", "tickets.js", "skills.js", "library.js", "board.js", "runs.js", "loops.js", "run-theater.js", "pau.js", "diagram.js", "hooks.js", "question.js"].includes(outputChunk.fileName);
      },
    }),
  ],
}));
