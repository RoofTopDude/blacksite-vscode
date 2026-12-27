/* The Map's wire protocol: JSON-RPC 2.0 method and notification names, their parameter and result
   shapes, error codes, and the request handler every transport shares. @blacksite-agent/map-node's
   serveStdio carries it over stdin/stdout with LSP-style Content-Length framing, so any editor
   ecosystem's JSON-RPC client can talk to it. Reference: docs/map-sdk/protocol.md. */

import type { MapEngine } from "./engine.js";
import { exportGraph } from "./export.js";
import type { GraphAnnotationContext } from "./notes.js";

export const MAP_PROTOCOL_VERSION = "1";

export const MAP_METHODS = {
  initialize: "initialize",
  shutdown: "shutdown",
  status: "index/status",
  rebuild: "index/rebuild",
  flush: "index/flush",
  overview: "query/overview",
  find: "query/find",
  relationships: "query/relationships",
  impact: "query/impact",
  routes: "query/routes",
  notesList: "notes/list",
  notesAdd: "notes/add",
  notesUpdate: "notes/update",
  notesRemove: "notes/remove",
  contextWorkspace: "context/workspace",
  contextLocal: "context/local",
  exportGraph: "graph/export",
} as const;

export const MAP_NOTIFICATIONS = {
  /** Client → server: the client finished initializing (ignored). */
  initialized: "initialized",
  /** Client → server: stop after shutdown. */
  exit: "exit",
  /** Server → client: a new index generation. */
  didChange: "index/didChange",
  /** Server → client: build progress. */
  progress: "index/progress",
  /** Server → client: the notes changed. */
  notesDidChange: "notes/didChange",
} as const;

export const MAP_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  serverNotInitialized: -32002,
} as const;

export interface InitializeParams {
  protocolVersion?: string;
  /** Folders to index. Hosts that spawn the server with folders already may omit it. */
  roots?: string[];
}

export interface InitializeResult {
  protocolVersion: string;
  serverInfo: { name: string; version: string };
  capabilities: { methods: string[]; notifications: string[] };
}

export interface DidChangeParams {
  seq: number | null;
  indexedAt: string;
  /** Present for an incremental pass. */
  changedNodes?: number;
  changedEdges?: number;
}

export class MapProtocolError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

function record(params: unknown): Record<string, unknown> {
  return params && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : {};
}

const CONTEXT: GraphAnnotationContext = { sessionId: "protocol" };

/** Answer one request against an engine. Throws MapProtocolError for an unknown method or bad
    parameters; query failures are results with `ok: false`, not errors. */
export async function handleMapRequest(engine: MapEngine, method: string, params: unknown): Promise<unknown> {
  const p = record(params);
  switch (method) {
    case MAP_METHODS.status: return engine.status();
    case MAP_METHODS.rebuild: await engine.rebuild(); return engine.status();
    case MAP_METHODS.flush: return { appliedChanges: await engine.flush() };
    case MAP_METHODS.overview: await engine.flush(); return typeof p.project === "string" && p.project.trim()
      ? engine.query.project({ project: p.project, limit: p.limit as number | undefined })
      : engine.query.overview(p, { waitForRelationships: true });
    case MAP_METHODS.find: await engine.flush(); return engine.query.find(p);
    case MAP_METHODS.relationships: await engine.flush(); return engine.query.relationships(p);
    case MAP_METHODS.impact: await engine.flush(); return engine.query.impact(p);
    case MAP_METHODS.routes: await engine.flush(); return engine.query.routes(p);
    case MAP_METHODS.notesList: return engine.notes.dispatch("list", p, CONTEXT);
    case MAP_METHODS.notesAdd: return engine.notes.dispatch("add", p, CONTEXT);
    case MAP_METHODS.notesUpdate: return engine.notes.dispatch("update", p, CONTEXT);
    case MAP_METHODS.notesRemove: return engine.notes.dispatch("remove", p, CONTEXT);
    case MAP_METHODS.contextWorkspace: return { text: await engine.query.workspaceOverview() };
    case MAP_METHODS.contextLocal: {
      const paths = Array.isArray(p.paths) ? p.paths.filter((entry): entry is string => typeof entry === "string") : null;
      if (!paths) throw new MapProtocolError(MAP_ERRORS.invalidParams, "context/local needs `paths`: an array of workspace-relative paths.");
      return { text: await engine.query.localOverview(paths) };
    }
    case MAP_METHODS.exportGraph: {
      if (p.format !== undefined && p.format !== "map-graph/v1") {
        throw new MapProtocolError(MAP_ERRORS.invalidParams, `Unsupported export format: ${String(p.format)}. Supported: map-graph/v1.`);
      }
      return exportGraph(engine, { layout: p.layout === true });
    }
    default:
      throw new MapProtocolError(MAP_ERRORS.methodNotFound, `Unknown method: ${method}`);
  }
}

/** Every request method a server answers, initialize and shutdown included. */
export const MAP_REQUEST_METHODS: readonly string[] = Object.values(MAP_METHODS);
