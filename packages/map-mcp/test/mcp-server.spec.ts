import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMapEngine, type MapEngine } from "@blacksite-agent/map-core";
import { MemoryFiles, memoryPorts, rootsOf } from "@blacksite-agent/map-core/testing";
import { createMapMcpServer, MAP_MCP_INSTRUCTIONS, OVERVIEW_RESOURCE, type MapMcpServer } from "../src/index.js";

/* A real MCP client (the official SDK's) talking to the Map's MCP server in process. */

const open: Array<{ client: Client; mcp: MapMcpServer }> = [];
async function connect(options: { readyTimeoutMs?: number } = {}): Promise<{ client: Client; mcp: MapMcpServer; rootsAsked: string[][] }> {
  const rootsAsked: string[][] = [];
  const mcp = createMapMcpServer({
    roots: ["/ws"],
    readyTimeoutMs: options.readyTimeoutMs,
    openEngine: async (roots): Promise<MapEngine> => {
      rootsAsked.push(roots);
      const files = new MemoryFiles({
        "/ws/package.json": JSON.stringify({ name: "ws" }),
        "/ws/src/a.ts": "import { b } from \"./b\";\nexport const a = b;\n",
        "/ws/src/b.ts": "import { c } from \"./c\";\nexport const b = c;\n",
        "/ws/src/c.ts": "export const c = 1;\n",
      });
      return createMapEngine({ roots: rootsOf("/ws"), ports: memoryPorts(files) });
    },
  });
  const client = new Client({ name: "test-client", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.server.connect(serverTransport), client.connect(clientTransport)]);
  open.push({ client, mcp });
  return { client, mcp, rootsAsked };
}
afterEach(async () => {
  for (const { client, mcp } of open.splice(0)) {
    await client.close();
    await mcp.close();
  }
});

function payload(result: { content: unknown }): Record<string, unknown> {
  const [first] = result.content as Array<{ type: string; text: string }>;
  return JSON.parse(first!.text) as Record<string, unknown>;
}

describe("the Map's MCP server", () => {
  it("introduces itself with instructions and lists the tools", async () => {
    const { client } = await connect();
    expect(client.getInstructions()).toBe(MAP_MCP_INSTRUCTIONS);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["overview", "find", "relationships", "impact", "path", "project_set", "note_add", "note_list", "note_update", "note_remove"]);
    expect(tools.find((tool) => tool.name === "impact")?.annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.find((tool) => tool.name === "note_add")?.annotations).toMatchObject({ readOnlyHint: false });
  });

  it("opens the engine on first use and answers tool calls", async () => {
    const { client, rootsAsked } = await connect();
    expect(rootsAsked).toEqual([]);
    const impact = await client.callTool({ name: "impact", arguments: { path: "src/c.ts" } });
    expect(rootsAsked).toEqual([["/ws"]]);
    expect(impact.isError).toBe(false);
    expect(payload(impact)).toMatchObject({ ok: true, reachedCount: 2 });
    const route = await client.callTool({ name: "path", arguments: { from: "src/a.ts", to: "src/c.ts", directedOnly: true } });
    expect(payload(route)).toMatchObject({ routeCount: 1 });
  });

  it("keeps notes, and marks a call that cannot be answered as an error", async () => {
    const { client } = await connect();
    expect(payload(await client.callTool({ name: "note_add", arguments: { from: "src/a.ts", note: "Entry point." } }))).toMatchObject({ ok: true });
    expect(payload(await client.callTool({ name: "note_list", arguments: {} }))).toMatchObject({ notes: [{ note: "Entry point." }] });
    const outside = await client.callTool({ name: "impact", arguments: { path: "../outside.ts" } });
    expect(outside.isError).toBe(true);
    expect(payload(outside)).toMatchObject({ ok: false, code: "unresolved" });
  });

  it("serves the workspace overview as a resource", async () => {
    const { client } = await connect();
    const { resources } = await client.listResources();
    expect(resources.map((resource) => resource.uri)).toEqual([OVERVIEW_RESOURCE]);
    const read = await client.readResource({ uri: OVERVIEW_RESOURCE });
    expect((read.contents[0] as { text: string }).text).toContain("Index: 4 files, 2 import edges");
  });
});
