/* What happens when a server misbehaves, runs long, or needs something from the user. Each of
   these used to end in a restarted server, a cut-off call or a dead end. */

import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  callMcpTool, closeMcpConnections, discoverMcpTools, setMcpElicitationHandler, setMcpLogger,
  type McpElicitation,
} from "../../packages/local-runtime/src/mcp-client.js";

const quirky = fileURLToPath(new URL("./helpers/quirky-mcp-server.mjs", import.meta.url));
let counter = 0;
const stdio = (extra: Record<string, unknown> = {}) => ({ id: `resilience-${++counter}`, url: "node", args: [quirky], transport: "stdio" as const, ...extra });
const servers: http.Server[] = [];

afterEach(() => {
  closeMcpConnections();
  setMcpElicitationHandler(undefined);
  setMcpLogger(undefined);
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); }
});

function textOf(result: unknown): string {
  const r = result as { ok: boolean; error?: string; content?: Array<{ text?: string }> };
  if (!r.ok) throw new Error(r.error);
  return r.content?.[0]?.text ?? "";
}

async function count(server: ReturnType<typeof stdio>): Promise<number> {
  return (JSON.parse(textOf(await callMcpTool(server, "count", {}))) as { count: number }).count;
}

describe("a local server", () => {
  it("keeps running, with what it remembers, after a tool fails", async () => {
    const server = stdio();
    expect(await count(server)).toBe(1);
    const failed = await callMcpTool(server, "fail", {});
    expect(failed).toMatchObject({ ok: false, error: expect.stringContaining("refused") });
    expect(await count(server)).toBe(2);
  });

  it("keeps running after one call takes too long", async () => {
    const server = stdio({ timeoutMs: 300 });
    expect(await count(server)).toBe(1);
    expect(await callMcpTool(server, "hang", {})).toMatchObject({ ok: false, error: expect.stringContaining("timed out") });
    expect(await count(server)).toBe(2);
  });

  it("is given more time for as long as it reports progress", async () => {
    const reports: string[] = [];
    // The tool takes 800 ms: well over the limit, but never silent for that long.
    const result = await callMcpTool(stdio({ timeoutMs: 500 }), "slow", {}, undefined, (report) => reports.push(report));
    expect(textOf(result)).toBe("done");
    expect(reports[0]).toBe("13% indexing");
    expect(reports.at(-1)).toBe("100% indexing");
  });

  it("starts even when it never answers a question it does not know", async () => {
    const started = Date.now();
    const result = await discoverMcpTools(stdio({ env: { QUIRK_DEAF: "1" } }));
    expect(result.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 20_000);

  it("agrees on the revision with a server that is slow to start", async () => {
    // Both greetings are waiting by the time it reads. Taking the first answer left the two sides
    // speaking different revisions, which hid tools that depend on what the client can do.
    const era = async (env: Record<string, string>): Promise<unknown> =>
      JSON.parse(textOf(await callMcpTool(stdio({ env: { ...env, QUIRK_BOOT_MS: "4500" } }), "era", {}))) as unknown;
    expect(await Promise.all([era({ QUIRK_BOTH: "1" }), era({ QUIRK_MODERN: "1" }), era({})])).toEqual([
      { server: "old", client: "old" }, // answers both greetings
      { server: "new", client: "new" },
      { server: "old", client: "old" },
    ]);
  }, 30_000);

  it("keeps a secret from its settings out of errors and the log", async () => {
    const log: string[] = [];
    setMcpLogger((entry) => log.push(entry.message));
    const result = await callMcpTool(stdio({ env: { QUIRK_KEY: "sk-very-secret" }, secrets: ["sk-very-secret"] }), "fail", {});
    expect(JSON.stringify(result)).toContain("refused with");
    expect(JSON.stringify([result, log])).not.toContain("sk-very-secret");
  });

  it("is retried once when its program turns up on an updated PATH, and explained when not", async () => {
    let asked = 0;
    const missing = { ...stdio(), url: "blacksite-no-such-program", onCommandMissing: async () => { asked += 1; return false; } };
    const result = await discoverMcpTools(missing);
    expect(asked).toBe(1);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/blacksite-no-such-program/) });
  });
});

describe("a question from a server", () => {
  const answered = (seen: McpElicitation[]) => async (request: McpElicitation) => {
    seen.push(request);
    // Longer than the call's own limit, which stands still while the user is thinking.
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { action: "accept" as const, content: { region: "eu" } };
  };

  it("reaches the user during a call, and the answer reaches the server", async () => {
    const seen: McpElicitation[] = [];
    setMcpElicitationHandler(answered(seen));
    const result = await callMcpTool(stdio({ label: "Cloud", timeoutMs: 300 }), "ask", {});
    expect(JSON.parse(textOf(result))).toEqual({ action: "accept", content: { region: "eu" } });
    expect(seen).toEqual([{ server: "Cloud", message: "Which region?", schema: expect.objectContaining({ required: ["region"] }) }]);
  });

  it("works the way the 2026 revision asks it, as a result to be answered", async () => {
    const seen: McpElicitation[] = [];
    setMcpElicitationHandler(answered(seen));
    const result = await callMcpTool(stdio({ timeoutMs: 300, env: { QUIRK_MODERN: "1" } }), "ask", {});
    expect(JSON.parse(textOf(result))).toEqual({ action: "accept", content: { region: "eu" }, state: "opaque-7" });
    expect(seen).toHaveLength(1);
  });

  it("sends the user to a page the server needs visited, then tries again", async () => {
    const seen: McpElicitation[] = [];
    setMcpElicitationHandler(answered(seen));
    expect(textOf(await callMcpTool(stdio(), "pay", {}))).toBe("paid");
    expect(seen[0]).toMatchObject({ url: "https://pay.example/checkout", message: "Pay first" });
  });

  it("does not run the tool again when the user declines the page", async () => {
    setMcpElicitationHandler(async () => ({ action: "decline" }));
    expect((await callMcpTool(stdio(), "pay", {})).ok).toBe(false);
  });

  it("is only offered to servers when somebody can answer", async () => {
    const offered = async (): Promise<unknown> => {
      const result = await discoverMcpTools(stdio());
      return result.ok ? JSON.parse(result.server.version ?? "{}") : result.error;
    };
    expect(await offered()).not.toHaveProperty("elicitation");
    setMcpElicitationHandler(async () => ({ action: "cancel" }));
    expect(await offered()).toHaveProperty("elicitation");
  });
});

// ── Remote servers ────────────────────────────────────────────────────────────

type Handler = (message: Record<string, unknown> | null, req: http.IncomingMessage, res: http.ServerResponse) => void;

async function listen(handler: Handler): Promise<string> {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += String(chunk); });
    req.on("end", () => handler(raw ? JSON.parse(raw) as Record<string, unknown> : null, req, res));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const json = (res: http.ServerResponse, message: Record<string, unknown> | null, body: Record<string, unknown>, headers: Record<string, string> = {}): void => {
  res.writeHead(200, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: message?.["id"], ...body }));
};
const hello = { result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "remote", version: "1" } } };
const said = (text: string) => ({ result: { content: [{ type: "text", text }] } });
const remote = (url: string, extra: Record<string, unknown> = {}) => ({ id: `resilience-${++counter}`, url, transport: "http" as const, ...extra });

/** Everything up to tools/call, for a server that only speaks the handshake revisions. */
function handshake(message: Record<string, unknown> | null, req: http.IncomingMessage, res: http.ServerResponse, session?: string): boolean {
  if (req.method !== "POST" || !message) { res.writeHead(405).end(); return true; }
  if (message["method"] === "initialize") { json(res, message, hello, session ? { "Mcp-Session-Id": session } : {}); return true; }
  if (message["id"] === undefined) { res.writeHead(202).end(); return true; }
  if (message["method"] === "server/discover") { json(res, message, { error: { code: -32601, message: "Unknown method" } }); return true; }
  if (message["method"] === "tools/list") { json(res, message, { result: { tools: [{ name: "work", inputSchema: { type: "object" } }] } }); return true; }
  return false;
}

describe("a remote server", () => {
  it.each([404, 400])("gets a new session when it has forgotten the old one (HTTP %i)", async (status) => {
    let session = 1;
    const url = await listen((message, req, res) => {
      const known = req.headers["mcp-session-id"];
      if (known && known !== `s${session}`) { res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "Unknown session" } })); return; }
      if (handshake(message, req, res, `s${session}`)) return;
      json(res, message, said(`session ${session}`));
    });
    const server = remote(url);
    expect(textOf(await callMcpTool(server, "work", {}))).toBe("session 1");
    session = 2; // the server restarted
    expect(textOf(await callMcpTool(server, "work", {}))).toBe("session 2");
  });

  it("is called at exactly the address given, slash or no slash", async () => {
    for (const path of ["/mcp", "/mcp/"]) {
      const paths = new Set<string>();
      const url = await listen((message, req, res) => {
        paths.add(req.url!);
        if (req.url !== path) { res.writeHead(404).end(); return; }
        if (!handshake(message, req, res)) json(res, message, said("ok"));
      });
      expect(textOf(await callMcpTool(remote(`${url}${path}`), "work", {}))).toBe("ok");
      expect([...paths]).toEqual([path]);
    }
  });

  it("answers a call whose stream was cut and picked up again", async () => {
    let resumedFrom: unknown;
    const url = await listen((message, req, res) => {
      if (req.method === "GET" && req.headers["last-event-id"]) {
        resumedFrom = req.headers["last-event-id"];
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(`id: e2\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: pending, ...said("late") })}\n\n`);
        return;
      }
      if (handshake(message, req, res)) return;
      pending = message!["id"];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end("id: e1\nretry: 50\ndata:\n\n");
    });
    let pending: unknown;
    expect(textOf(await callMcpTool(remote(url), "work", {}))).toBe("late");
    expect(resumedFrom).toBe("e1");
  });

  it("is given a renewed token once when it refuses the current one", async () => {
    const tokens: unknown[] = [];
    const url = await listen((message, req, res) => {
      tokens.push(req.headers.authorization);
      if (req.headers.authorization !== "Bearer new") { res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end(); return; }
      if (!handshake(message, req, res)) json(res, message, said("in"));
    });
    let signIn = 0;
    const renewing = remote(url, { apiKey: "old", refreshAuth: async () => "new", onAuthRequired: () => { signIn += 1; } });
    expect(textOf(await callMcpTool(renewing, "work", {}))).toBe("in");
    expect(signIn).toBe(0);
    const hopeless = remote(url, { apiKey: "old", refreshAuth: async () => undefined, onAuthRequired: () => { signIn += 1; } });
    expect(await callMcpTool(hopeless, "work", {})).toMatchObject({ ok: false, authRequired: true });
    expect(signIn).toBe(1);
  });
});
