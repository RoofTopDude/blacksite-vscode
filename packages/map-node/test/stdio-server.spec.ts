import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createMapEngine, MAP_ERRORS, type MapEngine } from "@blacksite-agent/map-core";
import { MemoryFiles, memoryPorts, rootsOf } from "@blacksite-agent/map-core/testing";
import { serveStdio, type StdioServer } from "../src/stdio-server.js";

/* JSON-RPC 2.0 conformance for serveStdio: framing, lifecycle, errors and notifications, over
   in-memory streams and an in-memory engine. */

interface Message { jsonrpc: string; id?: number | string | null; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } }

function frame(message: unknown): string {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

class Client {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly received: Message[] = [];
  private buffer = Buffer.alloc(0);
  private nextId = 1;

  constructor() {
    this.output.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (;;) {
        const end = this.buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const length = Number(/Content-Length: (\d+)/.exec(this.buffer.subarray(0, end).toString())![1]);
        if (this.buffer.length < end + 4 + length) return;
        this.received.push(JSON.parse(this.buffer.subarray(end + 4, end + 4 + length).toString("utf8")) as Message);
        this.buffer = this.buffer.subarray(end + 4 + length);
      }
    });
  }

  raw(text: string): void { this.input.write(text); }

  async request(method: string, params?: unknown): Promise<Message> {
    const id = this.nextId++;
    this.raw(frame({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }));
    return this.waitFor((message) => message.id === id);
  }

  notify(method: string, params?: unknown): void {
    this.raw(frame({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }));
  }

  async waitFor(match: (message: Message) => boolean, timeoutMs = 5000): Promise<Message> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.received.find(match);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`timed out; received ${JSON.stringify(this.received)}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

const servers: StdioServer[] = [];
let engines: MapEngine[] = [];
function start(): { client: Client; server: StdioServer } {
  const client = new Client();
  const server = serveStdio({
    input: client.input,
    output: client.output,
    serverInfo: { name: "test", version: "0" },
    createEngine: async () => {
      const files = new MemoryFiles({
        "/ws/src/a.ts": "import { b } from \"./b\";\nexport const a = b;\n",
        "/ws/src/b.ts": "export const b = 1;\n",
      });
      const engine = createMapEngine({ roots: rootsOf("/ws"), ports: memoryPorts(files) });
      engines.push(engine);
      return engine;
    },
  });
  servers.push(server);
  return { client, server };
}
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  engines = [];
});

describe("serveStdio", () => {
  it("refuses requests before initialize, then initializes once", async () => {
    const { client } = start();
    expect((await client.request("index/status")).error?.code).toBe(MAP_ERRORS.serverNotInitialized);
    const init = await client.request("initialize", { protocolVersion: "1" });
    expect(init.result).toMatchObject({ protocolVersion: "1", serverInfo: { name: "test" }, capabilities: { methods: expect.arrayContaining(["query/impact", "graph/export"]) } });
    client.notify("initialized");
    expect((await client.request("initialize")).error?.code).toBe(MAP_ERRORS.invalidRequest);
  });

  it("answers queries once the index is built, and reports the new generation", async () => {
    const { client } = start();
    await client.request("initialize");
    await client.waitFor((message) => message.method === "index/didChange");
    const impact = await client.request("query/impact", { path: "src/b.ts" });
    expect(impact.result).toMatchObject({ ok: true, reachedCount: 1, files: [{ path: "src/a.ts" }] });
    const added = await client.request("notes/add", { from: "src/a.ts", note: "Entry." });
    expect(added.result).toMatchObject({ ok: true });
    expect(await client.waitFor((message) => message.method === "notes/didChange")).toMatchObject({ params: { count: 1 } });
    expect((await client.request("graph/export")).result).toMatchObject({ format: "map-graph/v1" });
  });

  it("reads messages split across chunks and several in one chunk", async () => {
    const { client } = start();
    const text = frame({ jsonrpc: "2.0", id: 1, method: "initialize" }) + frame({ jsonrpc: "2.0", id: 2, method: "index/status" });
    for (const piece of [text.slice(0, 7), text.slice(7, 40), text.slice(40)]) client.raw(piece);
    expect((await client.waitFor((message) => message.id === 1)).result).toBeDefined();
    expect((await client.waitFor((message) => message.id === 2)).result).toMatchObject({ indexing: expect.any(Boolean) });
  });

  it("answers bad input with the JSON-RPC error codes", async () => {
    const { client } = start();
    await client.request("initialize");
    client.raw("Content-Length: 9\r\n\r\n{not json");
    expect((await client.waitFor((message) => message.error?.code === MAP_ERRORS.parseError)).id).toBeNull();
    client.raw(frame({ jsonrpc: "1.0", id: 7, method: "index/status" }));
    expect((await client.waitFor((message) => message.id === 7)).error?.code).toBe(MAP_ERRORS.invalidRequest);
    expect((await client.request("query/nope")).error?.code).toBe(MAP_ERRORS.methodNotFound);
    expect((await client.request("context/local", {})).error?.code).toBe(MAP_ERRORS.invalidParams);
  });

  it("shuts down, refuses further requests, and stops on exit", async () => {
    const { client, server } = start();
    await client.request("initialize");
    expect((await client.request("shutdown")).result).toBeNull();
    expect((await client.request("index/status")).error?.code).toBe(MAP_ERRORS.invalidRequest);
    client.notify("exit");
    await expect(server.closed).resolves.toBeUndefined();
  });
});
