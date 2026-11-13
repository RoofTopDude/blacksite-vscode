#!/usr/bin/env node
/* Index a folder with @blacksite-agent/map-node and ask the Map a few questions.

     npm run build:map
     node packages/map-node/examples/embed.mjs <folder> [<file in it>]

   Prints the workspace overview the agent would get in its context, then (when a file is given)
   what depends on it, three hops out. */

import { openMapEngine } from "@blacksite-agent/map-node";

const [folder = ".", file] = process.argv.slice(2);
const engine = await openMapEngine(folder, { watch: false });
try {
  await engine.ready();
  const status = engine.status();
  console.log(`Indexed ${status.indexedFiles} files, ${status.importEdges} import edges${status.usesWorker ? " (in a worker)" : ""}.\n`);
  console.log(await engine.query.workspaceOverview());
  if (file) {
    const impact = await engine.query.impact({ path: file, depth: 3 });
    if (!impact.ok) {
      console.log(`\n${impact.message}`);
    } else {
      console.log(`\nChanging ${file} reaches ${impact.reachedCount} file(s):`);
      for (const hit of impact.files.slice(0, 15)) console.log(`  ${"  ".repeat(hit.depth - 1)}${hit.path}`);
    }
  }
} finally {
  engine.dispose();
}
