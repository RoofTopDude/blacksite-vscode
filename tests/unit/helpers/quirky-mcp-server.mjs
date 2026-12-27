/* An MCP server over stdio that does what real ones do and polite test servers do not: fail a
 * tool with a protocol error, report progress for longer than the client's patience, ask the user
 * a question in the middle of a call, or ignore a method it has never heard of.
 *
 *   QUIRK_DEAF=1     never answers server/discover (it should be told it does not exist)
 *   QUIRK_BOOT_MS=n  reads nothing for its first n milliseconds, as npx does while it downloads
 *   QUIRK_BOTH=1     answers server/discover, but an initialize commits it to the older revisions
 *   QUIRK_MODERN=1   speaks the 2026-07-28 revision, and asks questions as input_required results
 */

const both = process.env.QUIRK_BOTH === "1";
const modern = process.env.QUIRK_MODERN === "1" || both;
let era = "";
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
const waiting = new Map();
let nextId = 1000;
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ jsonrpc: "2.0", id, method, params }); });
const question = { message: "Which region?", requestedSchema: { type: "object", properties: { region: { type: "string" } }, required: ["region"] } };
let state = 0;
let paid = false;

const tools = {
  era: (_args, _token, params) => text({ server: era || "new", client: params._meta?.["io.modelcontextprotocol/protocolVersion"] ? "new" : "old" }),
  // Counts calls in memory, so a restarted process shows.
  count: () => text({ count: ++state, pid: process.pid }),
  fail: () => { throw { code: -32000, message: `refused with ${process.env.QUIRK_KEY ?? "nothing"}` }; },
  hang: () => new Promise(() => undefined),
  slow: async (_args, token) => {
    for (let i = 1; i <= 8; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: i, total: 8, message: "indexing" } });
    }
    return text("done");
  },
  ask: async (_args, _token, params) => {
    if (!modern) return text(await ask("elicitation/create", question));
    if (params.inputResponses) return text({ ...params.inputResponses.where, state: params.requestState });
    return { resultType: "input_required", requestState: "opaque-7", inputRequests: { where: { method: "elicitation/create", params: question } } };
  },
  pay: () => {
    if (paid) return text("paid");
    paid = true;
    throw { code: -32042, message: "Payment needed", data: { elicitations: [{ mode: "url", elicitationId: "e1", url: "https://pay.example/checkout", message: "Pay first" }] } };
  },
};

async function handle({ method, params }) {
  if (method === "initialize" && modern && !both) throw { code: -32601, message: "Unknown method: initialize" };
  if (method === "initialize") {
    era = "old";
    return { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "quirky", version: JSON.stringify(params.capabilities) } };
  }
  if (method === "server/discover" && modern) {
    return { supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "quirky", version: "2" } } };
  }
  if (method === "tools/list") return { tools: Object.keys(tools).map((name) => ({ name, inputSchema: { type: "object" } })) };
  if (method === "tools/call" && tools[params.name]) return tools[params.name](params.arguments, params._meta?.progressToken, params);
  throw { code: -32601, message: `Unknown method: ${method}` };
}

let buffer = "";
process.stdin.setEncoding("utf8");
setTimeout(() => process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at; (at = buffer.indexOf("\n")) !== -1;) {
    const message = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (message.id === undefined) continue;
    if (!message.method) { waiting.get(message.id)?.(message.result ?? message.error); continue; }
    if (process.env.QUIRK_DEAF === "1" && message.method === "server/discover") continue;
    handle(message).then(
      (result) => send({ jsonrpc: "2.0", id: message.id, result }),
      (error) => send({ jsonrpc: "2.0", id: message.id, error: { code: error.code ?? -32603, message: error.message ?? String(error), data: error.data } }),
    );
  }
}), Number(process.env.QUIRK_BOOT_MS ?? 0));
