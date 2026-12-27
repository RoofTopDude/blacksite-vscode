# Map protocol (version 1)

`blacksite-map serve --stdio` (or `serveStdio()` from `@blacksite-agent/map-node`) answers
JSON-RPC 2.0 over stdin and stdout. Messages are framed the way the Language Server Protocol
frames them, so any editor's existing JSON-RPC client can talk to it:

```text
Content-Length: <bytes of the UTF-8 body>\r\n
\r\n
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"1"}}
```

The method and type definitions live in `packages/map-core/src/protocol.ts`.

## Lifecycle

1. The client sends `initialize`. The server opens the workspace (the `roots` it was given, else
   the folders the server was started with, else its working directory) and starts indexing. Any
   other request before `initialize` gets error `-32002`. Requests sent before the `initialize`
   answer arrives wait for it.
2. Optionally, the client sends the `initialized` notification. It is ignored.
3. Requests and notifications flow both ways.
4. The client sends `shutdown`. The server disposes the engine and answers `null`; any later
   request gets `-32600`.
5. The client sends the `exit` notification, and the server stops. End of input also stops it.

## Requests

| Method | Params | Result |
| --- | --- | --- |
| `initialize` | `{ protocolVersion?: "1", roots?: string[] }` | `{ protocolVersion, serverInfo: { name, version }, capabilities: { methods, notifications } }` |
| `shutdown` | — | `null` |
| `index/status` | — | `{ indexing, seq, indexedAt, indexedFiles, renderedNodes, importEdges, truncated, gitignoreApplied, usesWorker }` |
| `index/rebuild` | — | the status, after a full rebuild |
| `index/flush` | — | `{ appliedChanges }`: file changes applied now instead of after the watcher's debounce |
| `query/overview` | `{ limit?, project? }` | the workspace overview; with `project` (a folder or name), that project: what it depends on, what depends on it, key files and notes |
| `query/find` | `{ area?, codebase?, contains?, glob?, langs?, minDegree?, minChurn?, sortBy?, limit? }` | matching files with counts |
| `query/relationships` | `{ path? , paths?, limit? }` | one hop out, per file and layer |
| `query/impact` | `{ path?, paths?, direction?, depth?, layers?, limit? }` | the transitive blast radius, with the chain back to each seed |
| `query/routes` | `{ from, to, maxHops?, maxRoutes?, layers?, directedOnly? }` | the shortest connection chains |
| `notes/list` | `{ path?, category? }` | `{ ok, notes }` |
| `notes/add` | `{ from, to?, note, title?, category?, relationKind? }` | `{ ok, note }` |
| `notes/update` | `{ id, note, title?, category?, relationKind? }` | `{ ok, note }` |
| `notes/remove` | `{ id }` | `{ ok, removed }` |
| `context/workspace` | — | `{ text }`: the overview as the prose block an agent reads first |
| `context/local` | `{ paths: string[] }` | `{ text }`: the neighbourhood of a few open files |
| `graph/export` | `{ format?: "map-graph/v1", layout?: boolean }` | the [map-graph/v1](export-format.md) document |

The `query/*` methods first apply waiting file changes, so a client that just wrote a file sees
it. Their results carry `ok: true`. A question the index cannot answer is still a successful
response, with `ok: false`, a `code` and a `message`:

- `not_indexed`: no index yet;
- `bad_request`: a required path is missing, or two paths are the same;
- `unresolved`: no given path is inside the workspace.

Paths are workspace-relative. With several roots, a path starts with the root's folder name.

## Notifications from the server

| Method | Params |
| --- | --- |
| `index/didChange` | `{ seq, indexedAt, changedNodes?, changedEdges? }`. The counts are present for an incremental pass. |
| `index/progress` | `{ phase: "discover" \| "scan" \| "resolve" \| "layout", fraction }` |
| `notes/didChange` | `{ count }` |

## Errors

| Code | When |
| --- | --- |
| `-32700` | The body is not JSON, or the `Content-Length` header is missing |
| `-32600` | Not a JSON-RPC 2.0 request; `initialize` sent twice; a request after `shutdown` |
| `-32601` | Unknown method |
| `-32602` | Invalid parameters (for example `context/local` without `paths`, an unknown export format) |
| `-32603` | Internal error, including a workspace that could not be opened |
| `-32002` | A request before `initialize` |
