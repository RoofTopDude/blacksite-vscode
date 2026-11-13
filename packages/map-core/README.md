# @blacksite-agent/map-core

The runtime-neutral core of the Codebase Map: it indexes a workspace into files, imports, service
relationships, git history and structure, and answers questions about it. It has no Node built-ins
and no editor API, so it runs in Node, a browser, a worker or any other host. Everything outside
the engine reaches it through ports.

Status: private, version 0.1.0, built and bundled inside this repository. See
`docs/map-sdk-implementation-plan.md`. License: Apache-2.0 (see LICENSE and NOTICE).

## Entry points

| Import | Contents |
| --- | --- |
| `@blacksite-agent/map-core` | The model, every language's facts and resolution, topology, hierarchy, structure, co-change, service relationships, layout, the index and relationship jobs, the indexer behind its ports, the snapshots, `MapQueryService` and notes |
| `@blacksite-agent/map-core/testing` | In-memory ports: files in a `Map`, inline jobs, `Map` storage, a hand-fired watcher |

For Node, `@blacksite-agent/map-node` supplies the ports (filesystem, git, worker, on-disk
caches).

## Ports

The indexer (`GraphIndexer`) takes a `GraphIndexerPorts` object:

| Port | What it does | Required |
| --- | --- | --- |
| `files` | `stat` and `read` by absolute path | yes |
| `jobs` | Runs the index and relationship jobs (inline, or in a worker) | yes |
| `yieldNow` | Cooperative yield between files of an incremental pass | yes |
| `git` | Toplevel, `ls-files`, `check-ignore`, history | no: no git means no churn or co-change |
| `enumerate` | Lists files under roots git doesn't cover | no |
| `watcher` | Reports created, changed and deleted files | no: no live updates |
| `onDidChangeRoots` | Workspace roots were added or removed | no |
| `storage` | Named caches | no: every start is a cold index |
