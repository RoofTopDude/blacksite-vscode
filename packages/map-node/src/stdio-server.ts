/* The Map's JSON-RPC 2.0 server over a pair of streams (stdin/stdout by default), with LSP-style
   `Content-Length` framing, so an editor or tool written in any language can drive it with the
   JSON-RPC client it already has. Lifecycle: `initialize` creates the engine (from the client's
   `roots`, or the host's), `shutdown` disposes it, the `exit` notification ends the server. Every
   other method goes to map-core's handleMapRequest. Protocol: docs/map-sdk/protocol.md. */

import type { Readable, Writable } from "stream";
import {
  handleMapRequest,
  MAP_ERRORS,
  MAP_METHODS,
  MAP_NOTIFICATIONS,
  MAP_PROTOCOL_VERSION,
  MAP_REQUEST_METHODS,
  MapProtocolError,
  type DidChangeParams,
  type Disposable,
  type InitializeParams,
  type InitializeResult,
  type MapEngine,
} from "@blacksite-agent/map-core";

export interface StdioServerOptions {
  input?: Readable;
  output?: Writable;
  /** Creates the engine when the client initializes. */
  createEngine(params: InitializeParams): Promise<MapEngine>;
  serverInfo?: { name: string; version: string };
}

export interface StdioServer {
  /** Resolves when the server has stopped (exit, end of input, or close()). */
  readonly closed: Promise<void>;
  close(): void;
}

type Id = string | number | null;

const HEADER_END = Buffer.from("\r\n\r\n");

export function serveStdio(options: StdioServerOptions): StdioServer {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const serverInfo = options.serverInfo ?? { name: "map", version: "0.1.0" };
  let buffer = Buffer.alloc(0);
  let engine: MapEngine | null = null;
  let initializing: Promise<void> | null = null;
  let shuttingDown = false;
  let closed = false;
  const subscriptions: Disposable[] = [];
  let resolveClosed: () => void = () => undefined;
  const closedPromise = new Promise<void>((resolve) => { resolveClosed = resolve; });

  const send = (message: Record<string, unknown>): void => {
    if (closed) return;
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    output.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
  };
  const respond = (id: Id, result: unknown): void => send({ id, result: result === undefined ? null : result });
  const fail = (id: Id, code: number, message: string): void => send({ id, error: { code, message } });
  const notify = (method: string, params: unknown): void => send({ method, params });

  const disposeEngine = (): void => {
    for (const subscription of subscriptions.splice(0)) subscription.dispose();
    engine?.dispose();
    engine = null;
  };

  const close = (): void => {
    if (closed) return;
    disposeEngine();
    closed = true;
    input.off("data", onData);
    input.off("end", close);
    resolveClosed();
  };

  const initialize = async (id: Id, params: InitializeParams): Promise<void> => {
    if (engine || initializing) return fail(id, MAP_ERRORS.invalidRequest, "The server is already initialized.");
    let finish: () => void = () => undefined;
    initializing = new Promise<void>((resolve) => { finish = resolve; });
    try {
      const created = await options.createEngine(params);
      if (closed) {
        created.dispose();
        return;
      }
      engine = created;
      subscriptions.push(
        created.onDidChange((snapshot) => {
          const delta = snapshot.delta;
          const change: DidChangeParams = {
            seq: snapshot.seq ?? null,
            indexedAt: snapshot.indexedAt,
            ...(delta ? {
              changedNodes: delta.upsertNodes.length + delta.removeNodeIds.length,
              changedEdges: delta.addEdges.length + delta.removeEdgeIds.length,
            } : {}),
          };
          notify(MAP_NOTIFICATIONS.didChange, change);
        }),
        created.onProgress((progress) => notify(MAP_NOTIFICATIONS.progress, progress)),
        created.notes.onDidChange((document) => notify(MAP_NOTIFICATIONS.notesDidChange, { count: document.annotations.length })),
      );
      created.start();
      const result: InitializeResult = {
        protocolVersion: MAP_PROTOCOL_VERSION,
        serverInfo,
        capabilities: {
          methods: [...MAP_REQUEST_METHODS],
          notifications: [MAP_NOTIFICATIONS.didChange, MAP_NOTIFICATIONS.progress, MAP_NOTIFICATIONS.notesDidChange],
        },
      };
      respond(id, result);
    } catch (error) {
      fail(id, MAP_ERRORS.internalError, `Could not open the workspace: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      initializing = null;
      finish();
    }
  };

  const handle = async (message: unknown): Promise<void> => {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return fail(null, MAP_ERRORS.invalidRequest, "A JSON-RPC message must be an object.");
    }
    const record = message as Record<string, unknown>;
    const hasId = "id" in record;
    const id = (typeof record.id === "string" || typeof record.id === "number" ? record.id : null) as Id;
    if (record.jsonrpc !== "2.0" || typeof record.method !== "string") {
      if (hasId) fail(id, MAP_ERRORS.invalidRequest, "Expected a JSON-RPC 2.0 request with a method.");
      return;
    }
    const method = record.method;
    if (!hasId) {
      if (method === MAP_NOTIFICATIONS.exit) close();
      return; // initialized and unknown notifications need no answer
    }
    if (method === MAP_METHODS.initialize) return initialize(id, (record.params ?? {}) as InitializeParams);
    /* A client that sends requests right behind initialize, without waiting for its answer, gets
       them answered once the engine exists rather than refused. */
    if (initializing) await initializing;
    if (shuttingDown) return fail(id, MAP_ERRORS.invalidRequest, "The server is shutting down.");
    if (!engine) return fail(id, MAP_ERRORS.serverNotInitialized, "Send initialize first.");
    if (method === MAP_METHODS.shutdown) {
      shuttingDown = true;
      disposeEngine();
      return respond(id, null);
    }
    try {
      respond(id, await handleMapRequest(engine, method, record.params));
    } catch (error) {
      if (error instanceof MapProtocolError) fail(id, error.code, error.message);
      else fail(id, MAP_ERRORS.internalError, error instanceof Error ? error.message : String(error));
    }
  };

  function onData(chunk: Buffer | string): void {
    buffer = Buffer.concat([buffer, typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf(HEADER_END);
      if (headerEnd < 0) return;
      const headers = buffer.subarray(0, headerEnd).toString("ascii");
      const lengthMatch = /content-length:\s*(\d+)/i.exec(headers);
      if (!lengthMatch) {
        buffer = buffer.subarray(headerEnd + HEADER_END.length);
        fail(null, MAP_ERRORS.parseError, "Missing Content-Length header.");
        continue;
      }
      const length = Number(lengthMatch[1]);
      const start = headerEnd + HEADER_END.length;
      if (buffer.length < start + length) return;
      const body = buffer.subarray(start, start + length).toString("utf8");
      buffer = buffer.subarray(start + length);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        fail(null, MAP_ERRORS.parseError, "The message body is not valid JSON.");
        continue;
      }
      void handle(parsed);
    }
  }

  input.on("data", onData);
  input.on("end", close);
  return { closed: closedPromise, close };
}
