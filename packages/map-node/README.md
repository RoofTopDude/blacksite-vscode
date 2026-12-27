# @blacksite-agent/map-node

The Codebase Map on Node.js: the filesystem, git through the git CLI, a `worker_threads` job
runner, a recursive file watcher, and caches and notes in a folder under the first root. It
provides the Node ports for `@blacksite-agent/map-core`, plus the stdio JSON-RPC server.

Status: private, version 0.1.0, built in this repository (`npm run build:map`). License: Apache-2.0.

## Quick start

```js
import { openMapEngine } from "@blacksite-agent/map-node";

const engine = await openMapEngine(["/path/to/app", "/path/to/api"]);
engine.start();                 // watch the folders and keep the index current
await engine.ready();
const impact = await engine.query.impact({ path: "app/src/api/client.ts", depth: 3 });
console.log(await engine.query.workspaceOverview());
engine.dispose();
```

`packages/map-node/examples/embed.mjs` is a runnable version.

`openMapEngine(dirs, options)` options:

| Option | Default |
| --- | --- |
| `cacheDir` | `.blacksite-map` under the first folder (never indexed) |
| `workerScript` | This package's built worker; `null` runs jobs inline |
| `watch` | `true` (recursive `fs.watch`; on Linux this needs Node 20 and enough inotify watches) |
| `config` | `defaultMapConfig()` overrides: capacity profile, exclusions, territories |
| `wording` | Replacements for the sentences query results carry |

## Pieces

| Export | What it is |
| --- | --- |
| `serveStdio({ createEngine })` | The JSON-RPC server (docs/map-sdk/protocol.md) |
| `nodeIndexerPorts`, `nodeFileReader`, `nodeGit`, `directoryStorage` | Node ports for `GraphIndexer` / `createMapEngine` |
| `nodeFileEnumerator`, `nodeFileWatcher`, `fileNoteStorage` | The walker, watcher and notes file |
| `GraphWorkerClient`, `defaultWorkerScript` | The job runner and the built worker's location |

The worker entry, `src/worker/graph-worker.ts`, is not exported, because loading it starts the
worker loop. Hosts that bundle it (the VS Code extension does) pass their own `workerScript`.

What counts as a project is detected from manifests. A user's own say (`engine.projects`, or the
`project_set` tool) is kept in `~/.blacksite-map/projects.json`, filed by repository remote, so it
holds across clones and worktrees and is never written into a repository. Pass `declarationsFile` to
`openMapEngine` to keep it elsewhere, or `null` to keep it in memory.
