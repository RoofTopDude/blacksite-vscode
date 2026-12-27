# @blacksite-agent/map-mcp

The Codebase Map as an MCP server, built on the official MCP SDK. License: Apache-2.0.
Status: private, version 0.1.0.

| Tools | Resource |
| --- | --- |
| `overview`, `find`, `relationships`, `impact`, `path`, `project_set`, `note_add`, `note_list`, `note_update`, `note_remove` | `map://overview` |

The tool definitions (descriptions and JSON Schemas) are `MAP_TOOLS` from
`@blacksite-agent/map-core`, so another agent framework can register exactly the same tools.

```ts
import { runMapMcpStdio } from "@blacksite-agent/map-mcp";
await runMapMcpStdio({ roots: ["/path/to/workspace"] });
```

How the server behaves:

- **Roots:** the folders you pass in. Otherwise the client's roots (MCP `roots/list`), else the
  working directory.
- **When it starts indexing:** on the first call. A call that arrives during a cold index waits
  up to `readyTimeoutMs` (default 20 s). If the index still isn't there, it gets
  `{ ok: false, code: "not_indexed" }` and can ask again.
- **Failures:** results with `ok: false` come back as tool errors (`isError: true`).

`createMapMcpServer(options)` returns the unconnected `Server`, for hosts that bring their own
transport. Pass `openEngine` to supply an engine you have already built.
