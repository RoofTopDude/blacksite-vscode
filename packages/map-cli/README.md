# @blacksite-agent/map-cli

`blacksite-map`: index a workspace and ask the Codebase Map questions from a terminal, a script,
an editor (JSON-RPC over stdio) or an MCP client.

Status: private, version 0.1.0, built in this repository (`npm run build:map`) and not yet
published. License: Apache-2.0.

```sh
blacksite-map index .                                   # build the index, print a summary
blacksite-map query overview .                          # the workspace overview
blacksite-map query overview . --project billing        # one project of it
blacksite-map query impact . --path src/api/client.ts   # what a change to this file reaches
blacksite-map query routes . --from src/a.ts --to src/b.ts
blacksite-map query find . --area src/graph --sort-by dependents
blacksite-map export . --out graph.json --layout        # map-graph/v1 for other tools
blacksite-map serve --stdio .                            # JSON-RPC server for editors
blacksite-map mcp .                                      # MCP server for agents
```

- **Output:** human-readable by default; add `--json` for JSON.
- **Exit codes:** 0 on success, 1 when a query cannot be answered, 2 for bad usage.
- **Where state lives:** caches and notes go in `.blacksite-map/` under the first folder, which
  is never indexed.

## As an MCP server

Point an MCP client at the command. From this repository's build, for example in Claude Code:

```sh
claude mcp add map -- node /path/to/blacksite-vscode/packages/map-cli/dist/cli.js mcp
```

With no folder argument, the server indexes the client's roots, or its working directory.
`scripts/map-cli-smoke.mjs` drives `serve --stdio` and `mcp` end to end;
`scripts/map-pack-check.mjs` does the same from packed tarballs installed into a clean project.
