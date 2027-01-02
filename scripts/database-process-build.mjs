/* The process a database login runs in (src/database/connection-process.ts), with Postgres's own
   parser beside it. Shared by the extension's build and the tests that run against a real server. */
import { cpSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const databaseProcessBuildOptions = (outDir = resolve(root, "out")) => ({
  absWorkingDir: root,
  entryPoints: [resolve(root, "src/database/connection-process.ts")],
  bundle: true,
  outfile: resolve(outDir, "database-process.js"),
  tsconfig: resolve(root, "tsconfig.json"),
  // Optional faster bindings, which pg asks for and does without.
  external: ["pg-native", "cloudflare:sockets"],
  format: "cjs",
  platform: "node",
  target: "node24",
  sourcemap: true,
  logLevel: "warning",
});

/** The parser looks for its binary beside the file it runs from. */
export function copySqlParser(outDir = resolve(root, "out")) {
  mkdirSync(outDir, { recursive: true });
  cpSync(resolve(root, "node_modules/libpg-query/wasm/libpg-query.wasm"), resolve(outDir, "libpg-query.wasm"));
}
