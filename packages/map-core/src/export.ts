/* map-graph/v1: the Map as one JSON document, the supported way for a tool in any language to read
   the graph without running the engine. The caches on disk are private and change between
   releases; this format is versioned and documented (docs/map-sdk/export-format.md, with a JSON
   Schema next to it). */

import type { MapEngine } from "./engine.js";
import type { EdgeKind, EdgeProvenance, GraphEdge } from "./graph-model.js";
import type { WorkspaceHierarchy } from "./hierarchy.js";
import type { ProjectTopology } from "./project-topology.js";

export const MAP_GRAPH_FORMAT = "map-graph/v1";

export interface MapGraphNode {
  id: string;
  /** The adaptive folder group the file is drawn in. */
  area: string;
  codebase?: string;
  lang: string;
  sizeBytes: number;
  inDegree: number;
  outDegree: number;
  /** Commits in the recent window that touched the file, when git history is available. */
  churn?: number;
  /** Epoch seconds of the most recent commit, when git history is available. */
  lastCommitAt?: number;
  x?: number;
  y?: number;
}

export interface MapGraphEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  provenance: EdgeProvenance;
  label?: string;
  detail?: string;
  confidence?: number;
  evidence?: string[];
  occurrenceCount?: number;
  sourcePath?: string;
  targetPath?: string;
  serviceFrom?: string;
  serviceTo?: string;
}

export interface MapGraphExport {
  format: typeof MAP_GRAPH_FORMAT;
  generatedAt: string;
  indexedAt: string | null;
  roots: Array<{ name: string }>;
  coverage: { indexedFiles: number; importEdges: number; serviceEdges: number; cochangeEdges: number; truncated: boolean };
  nodes: MapGraphNode[];
  edges: MapGraphEdge[];
  topology: ProjectTopology | null;
  hierarchy: WorkspaceHierarchy;
  notes: Array<{ id: string; from: string; to?: string; title?: string; category?: string; relationKind?: string; note: string; updatedAt: string }>;
}

function edgeOut(edge: GraphEdge, provenance: EdgeProvenance): MapGraphEdge {
  return {
    id: edge.id,
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    provenance: edge.provenance ?? provenance,
    ...(edge.label ? { label: edge.label } : {}),
    ...(edge.detail ? { detail: edge.detail } : {}),
    ...(edge.confidence !== undefined ? { confidence: edge.confidence } : {}),
    ...(edge.evidence?.length ? { evidence: edge.evidence } : {}),
    ...(edge.occurrenceCount !== undefined ? { occurrenceCount: edge.occurrenceCount } : {}),
    ...(edge.sourcePath ? { sourcePath: edge.sourcePath } : {}),
    ...(edge.targetPath ? { targetPath: edge.targetPath } : {}),
    ...(edge.serviceFrom ? { serviceFrom: edge.serviceFrom } : {}),
    ...(edge.serviceTo ? { serviceTo: edge.serviceTo } : {}),
  };
}

/** The current index as a map-graph/v1 document. Waits for the relationship pass of the current
    generation. `layout` includes each file's position on the map. The document is returned exactly
    as a JSON reader would see it (no undefined fields, no negative zero). */
export async function exportGraph(engine: MapEngine, options: { layout?: boolean } = {}): Promise<MapGraphExport> {
  return JSON.parse(JSON.stringify(await buildExport(engine, options))) as MapGraphExport;
}

async function buildExport(engine: MapEngine, options: { layout?: boolean }): Promise<MapGraphExport> {
  const snapshot = engine.index.snapshot();
  const imports = engine.index.importEdges();
  const services = await engine.relationships.fullAsync();
  const cochange = engine.index.cochangeEdges();
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return {
    format: MAP_GRAPH_FORMAT,
    generatedAt: new Date().toISOString(),
    indexedAt: snapshot?.indexedAt ?? null,
    roots: engine.roots().map((root) => ({ name: root.name })),
    coverage: {
      indexedFiles: snapshot?.indexedFileCount ?? engine.index.indexedFiles().length,
      importEdges: imports.length,
      serviceEdges: services.length,
      cochangeEdges: cochange.length,
      truncated: snapshot?.indexedTruncated === true || snapshot?.truncated === true,
    },
    nodes: [...engine.index.nodeIndex()].sort(byId).map((node) => ({
      id: node.id,
      area: node.dir,
      ...(node.codebase ? { codebase: node.codebase } : {}),
      lang: node.lang,
      sizeBytes: node.sizeBytes,
      inDegree: node.inDegree,
      outDegree: node.outDegree,
      ...(node.churn !== undefined ? { churn: node.churn } : {}),
      ...(node.lastCommitAt !== undefined ? { lastCommitAt: node.lastCommitAt } : {}),
      ...(options.layout ? { x: node.x, y: node.y } : {}),
    })),
    edges: [
      ...imports.map((edge) => edgeOut(edge, "import")),
      ...services.map((edge) => edgeOut(edge, "service")),
      ...cochange.map((edge) => edgeOut(edge, "history")),
    ].sort(byId),
    topology: engine.index.topology(),
    hierarchy: engine.hierarchy.get(),
    notes: engine.notes.list().map((note) => ({
      id: note.id,
      from: note.from,
      ...(note.to ? { to: note.to } : {}),
      ...(note.title ? { title: note.title } : {}),
      ...(note.category ? { category: note.category } : {}),
      ...(note.relationKind ? { relationKind: note.relationKind } : {}),
      note: note.note,
      updatedAt: note.updatedAt,
    })),
  };
}
