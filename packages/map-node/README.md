# @blacksite-agent/map-node

Node.js implementations of `@blacksite-agent/map-core`'s ports: the filesystem, git through the
git CLI, a `worker_threads` job runner, and caches as files in a directory under the first root.

Status: private, version 0.1.0, built and bundled inside this repository. See
`docs/map-sdk-implementation-plan.md`. License: Apache-2.0 (see LICENSE and NOTICE).

## Contents

| Export | What it is |
| --- | --- |
| `nodeIndexerPorts({ roots, cacheDirName, workerScript })` | Files, git, storage, jobs and yield for `GraphIndexer` |
| `nodeFileReader`, `nodeGit`, `directoryStorage` | The individual ports |
| `GraphWorkerClient` | The job runner: a fresh worker per job, inline when no worker script is available |
| `collectGitHistory`, `listRepoFiles`, `ignoredPaths`, `gitToplevel` | The git runners |
| `createFsJobIO` | The file IO jobs read through |

The worker entry is `src/worker/graph-worker.ts` (built to `dist/worker/graph-worker.js`). It is
not exported, because loading it starts the worker loop; hosts that bundle it point
`workerScript` at their own build of it.
