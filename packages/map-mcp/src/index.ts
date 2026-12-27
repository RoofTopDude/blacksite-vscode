/* @blacksite-agent/map-mcp — the Codebase Map as an MCP server. It serves map-core's tool catalog
   (overview, find, relationships, impact, path, note_*) and the workspace overview as a resource.

   Roots: folders the host passes in win; otherwise the client's roots (MCP roots/list) when it
   offers them; otherwise the working directory. The engine opens on first use, starts indexing
   at once, and a call that arrives during a cold index waits up to `readyTimeoutMs` before
   answering — with `not_indexed` if the index still isn't there, so the agent can carry on and
   ask again. */

import { fileURLToPath } from "url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { callMapTool, MAP_TOOLS, type MapEngine } from "@blacksite-agent/map-core";
import { openMapEngine, type OpenMapEngineOptions } from "@blacksite-agent/map-node";

export const OVERVIEW_RESOURCE = "map://overview";

export const MAP_MCP_INSTRUCTIONS = [
  "This server indexes the workspace into a map of files, imports, cross-service calls, git history and structure, and answers questions from that index.",
  "Start with `overview` before a broad or architectural change. Use `find` to list the files in an area it names, `relationships` for the files you expect to touch, `impact` to size what a change reaches before you make it, and `path` to see how two files connect. In a workspace of many projects, `overview` with `project` describes one of them.",
  "Leave a `note_add` for what the code does not say (a constraint, a gotcha, a reason); check `note_list` first and update a related note instead of duplicating it.",
  "Paths are workspace-relative. Results are JSON; `ok: false` carries a `code` and a `message`.",
].join(" ");

export interface MapMcpServerOptions {
  /** Folders to index. When omitted: the client's roots, else the working directory. */
  roots?: string[];
  /** How the engine is opened. Default: openMapEngine with `engine` options. */
  openEngine?(roots: string[]): Promise<MapEngine>;
  engine?: OpenMapEngineOptions;
  /** How long a call waits for a cold index before answering anyway (default 20 s). */
  readyTimeoutMs?: number;
  serverInfo?: { name: string; version: string };
}

export interface MapMcpServer {
  readonly server: Server;
  /** The engine, once a call has opened it. */
  engine(): MapEngine | null;
  close(): Promise<void>;
}

export function createMapMcpServer(options: MapMcpServerOptions = {}): MapMcpServer {
  const server = new Server(
    options.serverInfo ?? { name: "map", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {} }, instructions: MAP_MCP_INSTRUCTIONS },
  );
  const readyTimeoutMs = options.readyTimeoutMs ?? 20_000;
  let opened: Promise<MapEngine> | null = null;
  let current: MapEngine | null = null;

  const resolveRoots = async (): Promise<string[]> => {
    if (options.roots && options.roots.length > 0) return options.roots;
    if (server.getClientCapabilities()?.roots) {
      try {
        const listed = await server.listRoots();
        const paths = listed.roots
          .map((root) => root.uri)
          .filter((uri) => uri.startsWith("file:"))
          .map((uri) => fileURLToPath(uri));
        if (paths.length > 0) return paths;
      } catch {
        /* a client that advertises roots but fails to list them: fall back */
      }
    }
    return [process.cwd()];
  };

  const engine = (): Promise<MapEngine> => {
    opened ??= (async () => {
      const roots = await resolveRoots();
      const created = options.openEngine ? await options.openEngine(roots) : await openMapEngine(roots, options.engine);
      created.start();
      current = created;
      return created;
    })();
    return opened;
  };

  const ready = async (target: MapEngine): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      target.ready(),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, readyTimeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MAP_TOOLS.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: { title: tool.title, readOnlyHint: tool.readOnly, openWorldHint: false },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const target = await engine();
    await ready(target);
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const result = await callMapTool(target, request.params.name, args, { sessionId: "mcp" });
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      isError: result.ok === false,
    };
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [{
      uri: OVERVIEW_RESOURCE,
      name: "Workspace overview",
      description: "Codebases, dependencies, hubs, service flows and recent notes, as the prose block an agent reads before it starts.",
      mimeType: "text/plain",
    }],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== OVERVIEW_RESOURCE) throw new Error(`Unknown resource: ${request.params.uri}`);
    const target = await engine();
    await ready(target);
    return { contents: [{ uri: OVERVIEW_RESOURCE, mimeType: "text/plain", text: await target.query.workspaceOverview() }] };
  });

  return {
    server,
    engine: () => current,
    async close() {
      current?.dispose();
      await server.close();
    },
  };
}

/** Serve the Map over MCP on stdin/stdout until the client disconnects. */
export async function runMapMcpStdio(options: MapMcpServerOptions = {}): Promise<MapMcpServer> {
  const mcp = createMapMcpServer(options);
  const transport = new StdioServerTransport();
  transport.onclose = () => { mcp.engine()?.dispose(); };
  await mcp.server.connect(transport);
  return mcp;
}
