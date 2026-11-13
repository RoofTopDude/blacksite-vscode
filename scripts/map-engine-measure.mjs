#!/usr/bin/env node
/* Phase 4 measurements for openMapEngine, against the built packages (npm run build:map first).

     node scripts/map-engine-measure.mjs <folder>... [--inline] [--edit <file>] [--cold]

   One run in this process: start the engine, wait until it is ready (index built), wait for the
   relationship pass, then optionally change one file and wait until the watcher's update reaches
   the index. --cold deletes the engine's cache directory first. Prints one JSON line. */

import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_CACHE_DIR, openMapEngine } from "@blacksite-agent/map-node";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const editAt = args.indexOf("--edit");
const editFile = editAt >= 0 ? args[editAt + 1] : undefined;
const folders = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--edit");

if (flag("--cold")) fs.rmSync(path.join(path.resolve(folders[0]), DEFAULT_CACHE_DIR), { recursive: true, force: true });

const started = performance.now();
const engine = await openMapEngine(folders, { workerScript: flag("--inline") ? null : undefined, watch: Boolean(editFile) });
engine.start();
await engine.ready();
const readyMs = performance.now() - started;
const relationshipsStarted = performance.now();
await engine.relationships.fullAsync();
const relationshipsMs = performance.now() - relationshipsStarted;
const status = engine.status();
const out = {
  folders: folders.map((folder) => path.basename(path.resolve(folder))),
  worker: status.usesWorker,
  readyMs: Math.round(readyMs),
  relationshipsMs: Math.round(relationshipsMs),
  indexedFiles: status.indexedFiles,
  renderedNodes: status.renderedNodes,
  importEdges: status.importEdges,
  gitignoreApplied: status.gitignoreApplied,
};

if (editFile) {
  const absolute = path.resolve(folders[0], editFile);
  const id = path.relative(path.resolve(folders[0]), absolute).replace(/\\/g, "/");
  const seen = new Promise((resolve) => {
    const subscription = engine.onDidChange((snapshot) => {
      if (snapshot.delta?.upsertNodes.some((node) => node.id === id || node.id.endsWith(`/${id}`))) {
        subscription.dispose();
        resolve(true);
      }
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 300)); // let the watcher settle
  const editStarted = performance.now();
  fs.appendFileSync(absolute, "\nexport const touchedByMeasurement = 1;\n");
  const reached = await Promise.race([seen, new Promise((resolve) => setTimeout(() => resolve(false), 15_000))]);
  out.editToIndexMs = reached ? Math.round(performance.now() - editStarted) : null;
}

out.peakRssMb = Math.round(process.resourceUsage().maxRSS / 1024);
engine.dispose();
console.log(JSON.stringify(out));
process.exit(0);
