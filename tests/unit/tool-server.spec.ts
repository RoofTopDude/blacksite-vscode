import { afterEach, describe, expect, it } from "vitest";
import { TOOL_SERVER, ToolServer, type OfferedResult, type ToolDesk } from "../../src/external-agent/tool-server.js";

let server: ToolServer;
afterEach(() => server.dispose());

const said = (text: string): OfferedResult => ({ content: [{ type: "text", text }] });
const desk = (name: string, call: ToolDesk["call"] = async (tool, input) => said(`${name} ${tool} ${JSON.stringify(input)}`)): ToolDesk => ({
  tools: () => [{ name: "plan_create", description: "Makes a plan", inputSchema: { type: "object" }, upfront: true }, { name: "ticket_list", description: "Lists", inputSchema: { type: "object" } }],
  call,
});

interface Entry { url: string; headers: Array<{ name: string; value: string }> }
const headersOf = (entry: Entry) => Object.fromEntries(entry.headers.map(({ name, value }) => [name, value]));
async function open(toolDesk: ToolDesk) {
  const { entry, close } = await server.open(toolDesk);
  return { entry: entry as unknown as Entry, close };
}
const post = (entry: Entry, body: unknown, init: RequestInit = {}): Promise<Response> =>
  fetch(entry.url, { method: "POST", body: typeof body === "string" ? body : JSON.stringify({ jsonrpc: "2.0", ...(body as object) }), ...init, headers: { ...headersOf(entry), ...(init.headers as Record<string, string>) } });

describe("the server that offers Blacksite's tools to another agent", () => {
  it("introduces itself, lists the tools and runs one", async () => {
    server = new ToolServer("1.2.3");
    const { entry } = await open(desk("a"));
    expect(entry).toMatchObject({ type: "http", name: TOOL_SERVER, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/) });
    expect(await (await post(entry, { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json())
      .toMatchObject({ id: 1, result: { protocolVersion: "2025-06-18", serverInfo: { name: "blacksite", version: "1.2.3" }, capabilities: { tools: {} } } });
    expect((await post(entry, { method: "notifications/initialized" })).status).toBe(202);
    const { result } = await (await post(entry, { id: 2, method: "tools/list" })).json() as { result: { tools: unknown[] } };
    expect(result.tools).toEqual([
      { name: "plan_create", description: "Makes a plan", inputSchema: { type: "object" }, _meta: { "antigravity/alwaysLoad": true } },
      { name: "ticket_list", description: "Lists", inputSchema: { type: "object" } },
    ]);
    expect(await (await post(entry, { id: 3, method: "tools/call", params: { name: "plan_create", arguments: { goal: "x" } } })).json())
      .toEqual({ jsonrpc: "2.0", id: 3, result: said('a plan_create {"goal":"x"}') });
  });

  it("answers what it does not know in the protocol's terms, and carries on", async () => {
    server = new ToolServer("1");
    const { entry } = await open(desk("a", async () => { throw new Error("broke"); }));
    expect(await (await post(entry, { id: 1, method: "server/discover" })).json()).toMatchObject({ error: { code: -32601 } });
    expect(await (await post(entry, { id: 2, method: "tools/call", params: { name: "file_write", arguments: {} } })).json()).toMatchObject({ error: { code: -32602 } });
    expect((await post(entry, "{oops")).status).toBe(400);
    expect((await post(entry, { id: 3, method: "tools/call", params: { name: "plan_create" } })).status).toBe(500);
    expect((await fetch(entry.url, { headers: headersOf(entry) })).status).toBe(405);
    expect(await (await post(entry, { id: 4, method: "ping" })).json()).toEqual({ jsonrpc: "2.0", id: 4, result: {} });
  });

  it("lets nobody in without a conversation's own token, nor any web page", async () => {
    server = new ToolServer("1");
    const first = await open(desk("first"));
    const second = await open(desk("second"));
    const call = { id: 1, method: "tools/call", params: { name: "plan_create", arguments: {} } };
    expect(headersOf(first.entry)).not.toEqual(headersOf(second.entry));
    expect(JSON.stringify(await (await post(second.entry, call)).json())).toContain("second plan_create");
    expect((await post({ ...first.entry, headers: [] }, call)).status).toBe(401);
    expect((await post({ ...first.entry, headers: [{ name: "Authorization", value: "Bearer wrong" }] }, call)).status).toBe(401);
    expect((await post(first.entry, call, { headers: { Origin: "http://127.0.0.1" } })).status).toBe(403);
    first.close();
    expect((await post(first.entry, call)).status).toBe(401);
    expect((await post(second.entry, call)).status).toBe(200);
  });

  it("notices when the agent stops waiting", async () => {
    server = new ToolServer("1");
    let hungUp!: () => void;
    const gone = new Promise<void>((resolve) => { hungUp = resolve; });
    const stop = new AbortController();
    const { entry } = await open(desk("a", (_name, _input, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => { hungUp(); resolve(said("late")); });
      stop.abort();
    })));
    await expect(post(entry, { id: 1, method: "tools/call", params: { name: "plan_create" } }, { signal: stop.signal })).rejects.toThrow();
    await gone;
  });
});
