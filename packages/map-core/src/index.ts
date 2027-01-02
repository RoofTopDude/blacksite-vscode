/* @blacksite-agent/map-core — the Codebase Map's runtime-neutral core. No Node built-ins and no
   DOM APIs beyond timers: everything outside the engine reaches it through ports
   (indexer-ports.ts), so the same code runs in Node, a browser, a worker or another host. */

// Model, ids and events
export * from "./graph-model.js";
export * from "./workspace-roots.js";
export * from "./project-declarations.js";
export * from "./project-summary.js";
export * from "./events.js";
export * from "./fingerprint.js";

// Settings and the exclusion policy
export * from "./config.js";
export * from "./exclusions.js";
export * from "./file-discovery.js";
export * from "./client-config.js";

// Per-file facts and import resolution, per language
export * from "./import-scan.js";
export * from "./file-facts.js";
export * from "./scan-pipeline.js";
export * from "./resolve-imports.js";
export * from "./tsconfig-paths.js";
export * from "./go-modules.js";
export * from "./workspace-packages.js";
export * from "./csharp-index.js";
export * from "./php-index.js";
export * from "./godot.js";
export * from "./python-index.js";
export * from "./python-reexports.js";
export * from "./doc-links.js";

// Projects, territories, hierarchy, structure, history
export * from "./project-topology.js";
export * from "./neighborhoods.js";
export * from "./hierarchy.js";
export * from "./structural-analysis.js";
export * from "./connectivity-stats.js";
export * from "./cochange.js";
export * from "./git-parse.js";
export * from "./corpus.js";

// Service relationships and the symbol layer's pure parts
export * from "./relationship-indexer.js";
export * from "./symbol-pass.js";
export * from "./symbol-relations.js";

// Layout
export * from "./layout.js";
export * from "./directory-pack.js";

// Jobs, ports and the engine
export * from "./jobs.js";
export * from "./index-job.js";
export * from "./relationship-job.js";
export * from "./indexer-ports.js";
export * from "./index-reader.js";
export * from "./graph-indexer.js";
export * from "./relationship-snapshot.js";
export * from "./structural-snapshot.js";
export * from "./hierarchy-snapshot.js";

// Queries and notes
export * from "./map-queries.js";
export * from "./map-query-service.js";
export * from "./notes.js";
export * from "./engine.js";

// Agent tools, the wire protocol and the export format
export * from "./tools.js";
export * from "./protocol.js";
export * from "./export.js";
