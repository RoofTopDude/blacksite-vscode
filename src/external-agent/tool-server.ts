/**
 * Blacksite's tools, offered to an agent that runs its own loop.
 *
 * The Agent Client Protocol lets a client hand the agent MCP servers when it opens a conversation.
 * This is one: Streamable HTTP on the loopback address, answering each request with plain JSON. A
 * conversation gets a token of its own, and the token decides whose tools a call reaches. Nothing
 * runs here; a call goes to the chat it belongs to, through the same checks as any other.
 */

import { randomBytes } from "node:crypto";
import * as http from "node:http";

/** What the server is called in the agent's list, and so in the names it gives the tools. */
export const TOOL_SERVER = "blacksite";

export interface OfferedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Its whole description is there from the start, rather than looked up when it is wanted. */
  upfront?: boolean;
}

export type OfferedContent = { type: "text"; text: string } | { type: "image" | "audio"; data: string; mimeType: string };
export interface OfferedResult { content: OfferedContent[]; isError?: boolean }

/** One conversation's side of the server. */
export interface ToolDesk {
  tools(): readonly OfferedTool[];
  /** @param gone Fires when the agent stops waiting for the answer. */
  call(name: string, input: Record<string, unknown>, gone: AbortSignal): Promise<OfferedResult>;
}

/** Newest first. An agent that asks for another gets the newest and decides for itself. */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const METHOD_NOT_FOUND = -32601;

export function toolError(text: string): OfferedResult {
  return { content: [{ type: "text", text }], isError: true };
}

interface RpcRequest { id?: string | number | null; method?: string; params?: Record<string, unknown> }

export class ToolServer {
  private readonly _desks = new Map<string, ToolDesk>();
  private _server: http.Server | undefined;
  private _address: Promise<string> | undefined;

  constructor(private readonly _version: string) {}

  /** Opens a desk, and says how an ACP `mcpServers` entry reaches it. */
  async open(desk: ToolDesk): Promise<{ entry: Record<string, unknown>; close: () => void }> {
    const url = await this._listen();
    const token = randomBytes(32).toString("base64url");
    this._desks.set(token, desk);
    return {
      entry: { type: "http", name: TOOL_SERVER, url, headers: [{ name: "Authorization", value: `Bearer ${token}` }] },
      close: () => { this._desks.delete(token); },
    };
  }

  dispose(): void {
    this._desks.clear();
    this._server?.close();
    this._server?.closeAllConnections();
    this._server = undefined;
    this._address = undefined;
  }

  private _listen(): Promise<string> {
    if (this._address) return this._address;
    const server = http.createServer((request, response) => { void this._receive(request, response); });
    this._server = server;
    const address = new Promise<string>((resolve, reject) => {
      // Kept after listening too: an "error" nobody listens for would end the extension host.
      server.on("error", (error) => {
        if (this._address === address) this._address = undefined;
        reject(error);
      });
      server.listen(0, "127.0.0.1", () => {
        const at = server.address();
        if (at && typeof at === "object") resolve(`http://127.0.0.1:${at.port}/mcp`);
        else reject(new Error("The tool server did not get a port."));
      });
    });
    return this._address = address;
  }

  private async _receive(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const end = (status: number, body?: unknown): void => {
      if (response.destroyed || response.headersSent) return;
      response.writeHead(status, { "Cache-Control": "no-store", ...(body === undefined ? {} : { "Content-Type": "application/json" }) });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    try {
      // Only a web page sends an origin, and no web page has any business here.
      if (request.headers.origin !== undefined) return end(403);
      const desk = this._desks.get(/^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "");
      if (!desk) return end(401);
      if (request.method !== "POST") return end(405);
      const message = await readJson(request);
      if (message === undefined) return end(400, failure(null, -32700, "The request is not valid JSON."));
      // A notification is only taken note of.
      if (message.id === undefined || message.id === null) return end(202);
      const gone = new AbortController();
      response.on("close", () => { if (!response.writableFinished) gone.abort(); });
      end(200, await this._answer(desk, message, gone.signal));
    } catch (error) {
      end(500, failure(null, -32603, error instanceof Error ? error.message : String(error)));
    }
  }

  private async _answer(desk: ToolDesk, { id, method, params }: RpcRequest, gone: AbortSignal): Promise<unknown> {
    const result = (value: unknown): unknown => ({ jsonrpc: "2.0", id, result: value });
    switch (method) {
      case "initialize": {
        const asked = String(params?.["protocolVersion"] ?? "");
        return result({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: TOOL_SERVER, title: "Blacksite", version: this._version },
          instructions: "The tools of the editor the user is working in.",
        });
      }
      case "ping":
        return result({});
      case "tools/list":
        return result({ tools: desk.tools().map(({ name, description, inputSchema, upfront }) => ({
          name, description, inputSchema, ...(upfront ? { _meta: { "antigravity/alwaysLoad": true } } : {}),
        })) });
      case "tools/call": {
        const name = String(params?.["name"] ?? "");
        const input = params?.["arguments"];
        if (!desk.tools().some((tool) => tool.name === name)) return failure(id, -32602, `Unknown tool: ${name}`);
        return result(await desk.call(name, input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {}, gone));
      }
      default:
        return failure(id, METHOD_NOT_FOUND, `Method not found: ${method ?? ""}`);
    }
  }
}

function failure(id: string | number | null | undefined, code: number, message: string): unknown {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

/** Undefined when it is not a JSON object, or is larger than any call has reason to be. */
async function readJson(request: http.IncomingMessage): Promise<RpcRequest | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as RpcRequest : undefined;
  } catch {
    return undefined;
  }
}
