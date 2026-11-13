# map-graph/v1

One JSON document holding the whole Map. It's the supported way for a tool in any language to
read the graph without running the engine. Produce it with:

- `blacksite-map export [folder…] [--layout] [--out file]`
- the `graph/export` request (see [protocol](protocol.md))
- `exportGraph(engine)` from `@blacksite-agent/map-core`

The JSON Schema is [`map-graph-v1.schema.json`](map-graph-v1.schema.json).

The caches under `.blacksite-map/` (or the host's own state folder) are private. They change
shape between releases. This format doesn't: a breaking change would get a new `format` value.

## Top level

| Field | Type | Meaning |
| --- | --- | --- |
| `format` | `"map-graph/v1"` | The format and its version |
| `generatedAt` | ISO 8601 string | When this document was written |
| `indexedAt` | ISO 8601 string or null | When the index it describes was built |
| `roots` | `[{ name }]` | The workspace roots. With more than one, node ids start with the root's name. |
| `coverage` | object | `indexedFiles`, `importEdges`, `serviceEdges`, `cochangeEdges`, and `truncated` (true when a capacity cap left files out) |
| `nodes` | array | One per indexed file, sorted by `id` |
| `edges` | array | Imports, service relationships and co-change, sorted by `id` |
| `topology` | object or null | `projects` (root, name, kind, manifests) and `references` (manifest-declared dependencies) |
| `hierarchy` | object | Root → codebase → project → area groups, with their relationships and dependency findings |
| `notes` | array | Durable notes on files and relations |

## Nodes

| Field | Meaning |
| --- | --- |
| `id` | Workspace-relative path with forward slashes |
| `area` | The folder group the file is drawn in |
| `codebase` | The codebase (project or territory) the file belongs to |
| `lang` | Language bucket: the extension, lower-cased |
| `sizeBytes`, `inDegree`, `outDegree` | Size, and import edges in and out across the whole index |
| `churn`, `lastCommitAt` | Recent commits touching the file, and the epoch seconds of the latest one. Present only with git history. |
| `x`, `y` | Position on the map. Present only with `--layout` / `layout: true`. |

## Edges

| Field | Meaning |
| --- | --- |
| `id`, `from`, `to` | Endpoints are node ids. For service edges, `from`/`to` are services; the files are in `sourcePath`/`targetPath`. |
| `kind` | `import`, `api`, `event`, `data`, `config`, `call`, `reference`, `supertype`, `project_ref`, `cochange`, … |
| `provenance` | Where it came from: `import`, `service`, `symbol`, `topology` or `history` |
| `label`, `detail` | For example the route (`POST /api/orders`) and how it was matched |
| `confidence` | 0–1, for detected service relationships and co-change |
| `evidence` | Short snippets that support a service relationship |
| `occurrenceCount` | Matches summarized by the edge (co-change: shared commits) |
| `serviceFrom`, `serviceTo` | The services a service edge connects |

Edge direction: `A -> B` means A depends on B (A imports B, A calls B's API). Co-change is
undirected.
