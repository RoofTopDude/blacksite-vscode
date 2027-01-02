#!/usr/bin/env node
/**
 * Checks how a Codex release hands tool results and pictures to the model.
 *
 *   node scripts/probe-codex.mjs [path to codex] [a model of that release that calls tools from code]
 *
 * Runs Blacksite's own ChatGPT service against the real Codex app-server, which talks to a scripted
 * model on this machine instead of OpenAI. No account, network or allowance is used. It proves what
 * the model is sent, not how a live model reacts. Run it against each new Codex release: what it
 * checks is behaviour Codex does not document.
 */
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const work = await mkdtemp(path.join(os.tmpdir(), "blacksite-codex-probe-"));
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TOOL = { name: "file_read", description: "Read a file.", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
const read = (file) => `tools.blacksite_file_read({path:${JSON.stringify(file)}})`;

/** What the scripted model does, one entry per request. A function builds it from that request. */
const CODE_STEPS = [
  { exec: `const r = await ${read("a.png")}; text(JSON.parse(r).path)` },
  { wait: true },
  { exec: `const [r, q] = await Promise.all([${read("b.png")}, ${read("c.png")}]); text(r); text(q)` },
  { wait: true },
  { exec: `const r = await ${read("d.png")}; const q = await ${read("e.txt")}; text("after both " + JSON.parse(q).content)` },
  { wait: true },
];
const DIRECT_STEPS = [{ direct: ["a.png", "b.png"] }];

const entry = path.join(work, "service.mjs");
await esbuild.build({
  entryPoints: [path.join(root, "packages/llm/src/node/index.ts")], outfile: entry, bundle: true, platform: "node", format: "esm", target: "node20",
  logLevel: "error", banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
const { ChatGptService, CodexAppServer, locateCodex } = await import(pathToFileURL(entry).href);

const executable = process.argv[2] ?? (await locateCodex())?.executable;
if (!executable) { console.error("No Codex found. Pass the path to its executable."); process.exit(2); }

let steps = [];
let requests = [];
const cellOf = (body) => /cell ID (\w+)/.exec(JSON.stringify(body.input.filter((item) => /_output$/.test(item.type)).at(-1)?.output ?? ""))?.[1];
const model = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => { raw += chunk; });
  req.on("end", () => {
    if (req.method !== "POST") { res.writeHead(404).end("{}"); return; }
    const body = JSON.parse(raw);
    const n = requests.push(body) - 1;
    const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    send({ type: "response.created", response: { id: `r${n}` } });
    let step = steps.shift();
    // The pictures can cut a script short, always when it still has a call to make and now and then
    // when it was about to end. The model then waits for the rest; otherwise there is nothing to wait for.
    while (step?.wait && !cellOf(body)) step = steps.shift();
    const items = step?.exec ? [{ type: "custom_tool_call", id: `i${n}`, call_id: `c${n}`, name: "exec", input: step.exec, status: "completed" }]
      : step?.wait ? [{ type: "function_call", id: `i${n}`, call_id: `c${n}`, name: "wait", arguments: JSON.stringify({ cell_id: cellOf(body), yield_time_ms: 5000 }), status: "completed" }]
      : step?.direct ? step.direct.map((file, i) => ({ type: "function_call", id: `i${n}${i}`, call_id: `c${n}${i}`, name: "blacksite_file_read", arguments: JSON.stringify({ path: file }), status: "completed" }))
      : [{ type: "message", role: "assistant", id: `m${n}`, content: [{ type: "output_text", text: "done" }] }];
    items.forEach((item, index) => send({ type: "response.output_item.done", output_index: index, item }));
    send({ type: "response.completed", response: { id: `r${n}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    res.end();
  });
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
await writeFile(path.join(work, "config.toml"), `[model_providers.probe]\nname = "probe"\nbase_url = "http://127.0.0.1:${model.address().port}/v1"\nwire_api = "responses"\n`);

const codex = new CodexAppServer(executable, work);
const ask = codex.request.bind(codex);
codex.request = async (method, params, ...rest) => {
  if (method === "account/read") return { account: { type: "chatgpt" } };
  if (method === "account/rateLimits/read") return {};
  if (method === "model/list") return { data: [], nextCursor: null };
  return ask(method, method === "thread/start" ? { ...params, modelProvider: "probe" } : params, ...rest);
};
const service = new ChatGptService(codex, work, () => {}, async () => true);

/** Blacksite's side of the loop: run each call, and answer as a session would. */
async function converse(modelId, script) {
  steps = [...script];
  requests = [];
  const messages = [{ role: "user", content: "go" }];
  for (let round = 0; round < 12; round++) {
    let text = "";
    const calls = [];
    for await (const event of service.stream({ model: modelId, systemPrompt: "Probe.", messages, tools: [TOOL], conversationId: `probe-${modelId}` })) {
      if (event.type === "text_delta") text += event.text;
      if (event.type === "tool_use_block") calls.push(event.block);
    }
    if (!calls.length) return requests;
    messages.push({ role: "assistant", content: [...(text ? [{ type: "text", text }] : []), ...calls] });
    messages.push({ role: "user", content: [
      ...calls.map((call) => ({ type: "tool_result", tool_use_id: call.id, content: JSON.stringify({ ok: true, path: call.input.path, ...(call.input.path.endsWith(".png") ? { imageAttached: true } : { content: "text" }) }) })),
      ...calls.filter((call) => call.input.path.endsWith(".png")).map((call) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: PNG }, toolUseId: call.id })),
    ] });
  }
  throw new Error("The conversation did not end.");
}

let failed = 0;
const check = (what, ok, detail) => { if (!ok) failed++; console.log(`${ok ? "pass" : "FAIL"}  ${what}${!ok && detail ? `\n      ${detail}` : ""}`); };
const pictures = (input) => input.flatMap((item) => (Array.isArray(item.content) ? item.content : Array.isArray(item.output) ? item.output : [])).filter((part) => part.type === "input_image").length;
const outputs = (input) => input.filter((item) => /_output$/.test(item.type)).map((item) => JSON.stringify(item.output));
const added = (bodies, n) => (bodies[n]?.input ?? []).slice(bodies[n - 1]?.input.length ?? 0);

try {
  await codex.start();
  console.log(`Codex ${codex.version?.join(".") ?? "of an unknown version"}: ${executable}\n`);

  const code = await converse(process.argv[3] ?? "gpt-6.3-astra", CODE_STEPS);
  // Newer releases list tools in the input rather than beside it, so look for the name anywhere.
  if (!JSON.stringify(code[0]).includes('"name":"exec"')) console.log("skip  this release gives this model no code mode, so pictures stay inside each result");
  else {
    const last = code.at(-1).input;
    check("the model gets every picture once", pictures(last) === 4, `got ${pictures(last)} of 4`);
    check("no result holds a picture as text", !JSON.stringify(outputs(last)).includes(PNG.slice(0, 40)));
    check("a single picture is in the next request", pictures(added(code, 1)) === 1);
    const pair = code.map((_, n) => (n ? added(code, n) : [])).find((items) => pictures(items) === 2) ?? [];
    const labels = JSON.stringify(pair.filter((item) => item.role === "user"));
    check("two read at once are both in one request, labelled", /b\.png/.test(labels) && /c\.png/.test(labels));
    check("a script reads its result with JSON.parse", outputs(last).some((text) => text.includes("a.png")), outputs(last).join(" ").slice(0, 300));
    check("work after a picture still finishes", outputs(last).some((text) => text.includes("after both text")), outputs(last).at(-1)?.slice(0, 300));
  }

  const direct = await converse("gpt-5.5", DIRECT_STEPS);
  const results = direct.at(-1).input.filter((item) => item.type === "function_call_output");
  check("a model that calls tools directly gets each picture with its own call", results.length === 2 && results.every((item) => pictures([item]) === 1), `${results.map((item) => pictures([item])).join(", ")} pictures per result`);
} catch (error) {
  failed++;
  console.error(error);
} finally {
  service.dispose();
  model.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
}
process.exit(failed ? 1 : 0);
