# @blacksite-agent/map-core

The runtime-neutral core of the Codebase Map. It indexes a workspace into files, imports, service
relationships, git history and structure, and answers questions about it: an overview, file
search, relationships, change impact, connection paths, and durable notes. It has no Node
built-ins and no editor API, so it runs in Node, a browser, a worker or any other host. Everything
outside the engine reaches it through ports.

Status: private, version 0.1.0, built and bundled inside this repository. License: Apache-2.0
(see LICENSE and NOTICE). Plan and history: `docs/map-sdk-implementation-plan.md`.

## Ways to use it

| You have | Use |
| --- | --- |
| An MCP client (Claude Code, Codex, Cursor, …) | `blacksite-map mcp` from `@blacksite-agent/map-cli` |
| A Node app | `openMapEngine(dir)` from `@blacksite-agent/map-node` |
| An editor or tool in another language | `blacksite-map serve --stdio`: JSON-RPC, [protocol](../../docs/map-sdk/protocol.md) |
| A browser, worker or remote source | `createMapEngine({ roots, ports })` from this package, with ports over your file source |
| Your own agent framework | `MAP_TOOLS` and `callMapTool(engine, name, args)` |
| A tool that only reads the graph | `blacksite-map export`: [map-graph/v1](../../docs/map-sdk/export-format.md) |

```ts
import { createMapEngine } from "@blacksite-agent/map-core";
import { MemoryFiles, memoryPorts, rootsOf } from "@blacksite-agent/map-core/testing";

const files = new MemoryFiles({ "/ws/src/a.ts": 'import { b } from "./b";\n', "/ws/src/b.ts": "export const b = 1;\n" });
const engine = createMapEngine({ roots: rootsOf("/ws"), ports: memoryPorts(files) });
await engine.ready();
const impact = await engine.query.impact({ path: "src/b.ts" }); // { ok: true, files: [{ path: "src/a.ts", … }] }
```

## Ports

`createMapEngine` and `GraphIndexer` take a `GraphIndexerPorts` object:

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

## Entry points

| Import | Contents |
| --- | --- |
| `@blacksite-agent/map-core` | The engine, model, every language's facts and resolution, topology, hierarchy, structure, co-change, service relationships, layout, jobs, `MapQueryService`, notes, `MAP_TOOLS`, the protocol and `exportGraph` |
| `@blacksite-agent/map-core/testing` | In-memory ports: files in a `Map`, inline jobs, `Map` storage, a hand-fired watcher |

What each language resolves: [languages](../../docs/map-sdk/languages.md).
