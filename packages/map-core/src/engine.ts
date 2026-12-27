/* One call that wires the whole Map the way the extension does: the indexer behind its ports,
   the relationship / structural / hierarchy snapshots, durable notes, and the query service. Hosts
   that only need the engine call this (or @blacksite-agent/map-node's openMapEngine, which supplies
   Node ports); hosts with their own wiring — the extension — can still assemble the pieces. */

import { defaultMapConfig, type GraphConfig } from "./config.js";
import type { Disposable, Event } from "./events.js";
import type { GraphEdge, GraphSnapshot } from "./graph-model.js";
import { GraphIndexer, type IndexingProgress } from "./graph-indexer.js";
import { HierarchySnapshot } from "./hierarchy-snapshot.js";
import type { GraphIndexerPorts } from "./indexer-ports.js";
import { MapQueryService, type QueryWording } from "./map-query-service.js";
import { NoteBook, type GraphAnnotationDocument, type NoteStorage } from "./notes.js";
import { ProjectBook, type ProjectDeclarationDocument, type ProjectDeclarationStorage } from "./project-declarations.js";
import { RelationshipSnapshot } from "./relationship-snapshot.js";
import { StructuralSnapshot } from "./structural-snapshot.js";
import type { WorkspaceRoot } from "./workspace-roots.js";

export interface MapEngineOptions {
  roots: () => WorkspaceRoot[];
  ports: GraphIndexerPorts;
  /** Settings. Default: defaultMapConfig(). */
  config?: () => GraphConfig;
  /** Where notes persist. Default: in memory, lost on dispose. */
  notes?: NoteStorage;
  /** Where project declarations persist. Default: in memory. */
  declarations?: ProjectDeclarationStorage;
  /** Whether a file exists, for notes on files the index has not seen yet. */
  fileExists?(absolutePath: string): boolean;
  /** Symbol-layer edges (call/reference/supertype), when the host has a symbol source. */
  symbolEdges?: () => readonly GraphEdge[];
  /** Replacements for the sentences query results carry. */
  wording?: Partial<QueryWording>;
}

export interface MapEngineStatus {
  indexing: boolean;
  /** Generation of the current snapshot; bumps on every rebuild and incremental pass. */
  seq: number | null;
  indexedAt: string | null;
  indexedFiles: number;
  renderedNodes: number;
  importEdges: number;
  truncated: boolean;
  gitignoreApplied: boolean;
  usesWorker: boolean;
}

export interface MapEngine extends Disposable {
  readonly roots: () => WorkspaceRoot[];
  readonly index: GraphIndexer;
  readonly relationships: RelationshipSnapshot;
  readonly structure: StructuralSnapshot;
  readonly hierarchy: HierarchySnapshot;
  readonly notes: NoteBook;
  readonly projects: ProjectBook;
  readonly query: MapQueryService;
  /** A new snapshot: after a rebuild, or an incremental pass (then `delta` is set). */
  readonly onDidChange: Event<GraphSnapshot>;
  readonly onProgress: Event<IndexingProgress>;
  readonly onIndexingChanged: Event<boolean>;
  /** Watch the workspace and reconcile with it (a cached snapshot answers until then). */
  start(): void;
  /** Resolves once an index exists and no build is running. Starts a build if none is running
      and nothing is indexed yet. */
  ready(): Promise<void>;
  /** A full rebuild. Resolves when it is done (or queued behind the one running). */
  rebuild(): Promise<void>;
  /** Apply waiting file changes now instead of after the watcher's debounce. */
  flush(): Promise<number>;
  status(): MapEngineStatus;
}

function memoryDeclarationStorage(): ProjectDeclarationStorage {
  let stored: ProjectDeclarationDocument | null = null;
  return {
    read: () => stored,
    write: (document) => { stored = document; },
  };
}

function memoryNoteStorage(): NoteStorage {
  let stored: GraphAnnotationDocument | null = null;
  return {
    read: () => stored,
    write: (document) => { stored = document; },
  };
}

export function createMapEngine(options: MapEngineOptions): MapEngine {
  const roots = options.roots;
  const config = options.config ?? (() => defaultMapConfig());
  const projects: ProjectBook = new ProjectBook({
    roots,
    storage: options.declarations ?? memoryDeclarationStorage(),
    /* Only asked when a declaration is set, by which time the indexer exists. */
    files: () => index.indexedFiles(),
  });
  const index: GraphIndexer = new GraphIndexer(roots, config, { ...options.ports, declarations: () => projects.list() });
  const relationships = new RelationshipSnapshot(
    index,
    (input) => index.runRelationshipJob(input.files, input.topology).promise,
    config,
  );
  const structure = new StructuralSnapshot(index);
  const hierarchy = new HierarchySnapshot(index, relationships, roots);
  const notes = new NoteBook({ roots, storage: options.notes ?? memoryNoteStorage(), exists: options.fileExists });
  notes.setNodeLookup(() => {
    const files = index.indexedFiles();
    return files.length > 0 ? new Set(files) : null;
  });
  const redeclared = projects.onDidChange(() => void index.rebuild());
  const query = new MapQueryService({
    index,
    relationships,
    roots,
    notes,
    symbolEdges: options.symbolEdges,
    structure,
    hierarchy,
    wording: options.wording,
  });

  let started = false;
  return {
    roots,
    index,
    relationships,
    structure,
    hierarchy,
    notes,
    projects,
    query,
    onDidChange: index.onDidChange,
    onProgress: index.onProgress,
    onIndexingChanged: index.onIndexingChanged,
    start() {
      if (started) return;
      started = true;
      index.start();
    },
    ready() {
      if (!index.isIndexing() && index.snapshot() && (started || index.indexedFiles().length > 0)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const subscription = index.onIndexingChanged((indexing) => {
          if (indexing || !index.snapshot()) return;
          /* A rebuild queued behind this one starts right after this event; wait for that too. */
          queueMicrotask(() => {
            if (index.isIndexing()) return;
            subscription.dispose();
            resolve();
          });
        });
        if (!index.isIndexing()) void index.rebuild();
      });
    },
    rebuild: () => index.rebuild(),
    flush: () => index.flushPending(),
    status() {
      const snapshot = index.snapshot();
      return {
        indexing: index.isIndexing(),
        seq: snapshot?.seq ?? null,
        indexedAt: snapshot?.indexedAt ?? null,
        indexedFiles: snapshot?.indexedFileCount ?? snapshot?.nodes.length ?? 0,
        renderedNodes: snapshot?.renderedNodeCount ?? snapshot?.nodes.length ?? 0,
        importEdges: snapshot?.indexedImportEdgeCount ?? 0,
        truncated: snapshot?.truncated === true,
        gitignoreApplied: snapshot?.gitignoreApplied === true,
        usesWorker: index.usesWorker(),
      };
    },
    dispose() {
      index.dispose();
      notes.dispose();
      redeclared.dispose();
      projects.dispose();
    },
  };
}
