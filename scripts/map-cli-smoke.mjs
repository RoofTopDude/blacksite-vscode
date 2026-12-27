#!/usr/bin/env node
/* End-to-end check of the built blacksite-map CLI as a separate process (Map SDK, Phase 5).

     npm run build:map && node scripts/map-cli-smoke.mjs [--cli <path to cli.js>]

   Over a small temporary workspace it checks: the commands and their exit codes, JSON output,
   export, a JSON-RPC session over `serve --stdio`, and an MCP session over `mcp` driven by the
   official MCP SDK client. --cli points at another install (scripts/map-pack-check.mjs uses it to
   test the CLI installed from packed tarballs). */

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliAt = process.argv.indexOf("--cli");
const cli = cliAt >= 0 ? path.resolve(process.argv[cliAt + 1]) : path.join(repoRoot, "packages/map-cli/dist/cli.js");
if (!fs.existsSync(cli)) {
  console.error(`No CLI at ${cli}. Run npm run build:map first.`);
  process.exit(2);
}

const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "map-cli-")));
const files = {
  "package.json": JSON.stringify({ name: "smoke" }),
  "src/a.ts": "import { b } from \"./b\";\nexport const a = b;\n",
  "src/b.ts": "import { c } from \"./c\";\nexport const b = c;\n",
  "src/c.ts": "export const c = 1;\n",
};
for (const [rel, text] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
  fs.writeFileSync(path.join(ws, rel), text);
}

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 120_000 });

try {
  const help = run("--help");
  check("--help exits 0 and prints usage", help.status === 0 && help.stdout.includes("blacksite-map"));
  check("an unknown command exits 2", run("frobnicate").status === 2);

  const status = run("status", ws, "--json", "--inline");
  const statusJson = status.status === 0 ? JSON.parse(status.stdout) : null;
  check("status --json", statusJson?.indexedFiles === 4 && statusJson?.importEdges === 2, `${statusJson?.indexedFiles} files`);

  const human = run("index", ws);
  check("index prints a summary", human.status === 0 && /4 files, 2 import edges/.test(human.stdout), human.stdout.trim());

  const impact = run("query", "impact", ws, "--path", "src/c.ts", "--json");
  const impactJson = impact.status === 0 ? JSON.parse(impact.stdout) : null;
  check("query impact --json", impactJson?.ok === true && impactJson.reachedCount === 2);

  const routes = run("query", "routes", ws, "--from", "src/a.ts", "--to", "src/c.ts", "--directed");
  check("query routes (text)", routes.status === 0 && routes.stdout.includes("src/a.ts -import-> src/b.ts -import-> src/c.ts"), routes.stdout.trim());

  check("a query that cannot be answered exits 1", run("query", "impact", ws, "--path", "../outside.ts").status === 1);

  const out = path.join(os.tmpdir(), `map-cli-graph-${process.pid}.json`); // outside the workspace, or the next run indexes it
  const exported = run("export", ws, "--out", out, "--layout");
  const document = exported.status === 0 ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
  check("export --out writes map-graph/v1", document?.format === "map-graph/v1" && document.nodes.length === 4 && typeof document.nodes[0].x === "number");
  fs.rmSync(out, { force: true });

  // JSON-RPC over stdio.
  const rpc = await new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "serve", "--stdio", ws, "--inline"], { stdio: ["pipe", "pipe", "inherit"] });
    let buffer = Buffer.alloc(0);
    const replies = new Map();
    const send = (message) => {
      const body = JSON.stringify({ jsonrpc: "2.0", ...message });
      child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    };
    child.stdout.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
        if (buffer.length < end + 4 + length) return;
        const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString("utf8"));
        buffer = buffer.subarray(end + 4 + length);
        if (message.id !== undefined) replies.set(message.id, message);
        if (message.id === 1) send({ id: 2, method: "index/rebuild" });
        if (message.id === 2) send({ id: 3, method: "query/impact", params: { path: "src/c.ts" } });
        if (message.id === 3) send({ id: 4, method: "shutdown" });
        if (message.id === 4) send({ method: "exit" });
      }
    });
    child.on("exit", (code) => resolve({ code, replies }));
    setTimeout(() => child.kill(), 60_000);
    send({ id: 1, method: "initialize", params: { protocolVersion: "1" } });
  });
  check("serve --stdio: initialize", rpc.replies.get(1)?.result?.protocolVersion === "1");
  check("serve --stdio: query/impact", rpc.replies.get(3)?.result?.reachedCount === 2);
  check("serve --stdio: shutdown, exit ends the process with 0", rpc.replies.get(4)?.result === null && rpc.code === 0);

  // MCP over stdio, with the official client.
  const client = new Client({ name: "map-cli-smoke", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp", ws, "--inline"], stderr: "inherit" }));
  const { tools } = await client.listTools();
  check("mcp: lists the tools", tools.length === 10 && tools.some((tool) => tool.name === "impact"), tools.map((tool) => tool.name).join(", "));
  const call = await client.callTool({ name: "impact", arguments: { path: "src/c.ts" } });
  const impactPayload = JSON.parse(call.content[0].text);
  check("mcp: impact", call.isError === false && impactPayload.reachedCount === 2, `reached ${impactPayload.reachedCount ?? impactPayload.code}`);
  const note = await client.callTool({ name: "note_add", arguments: { from: "src/a.ts", note: "Entry point." } });
  check("mcp: note_add", JSON.parse(note.content[0].text).ok === true);
  const overview = await client.readResource({ uri: "map://overview" });
  check("mcp: map://overview", overview.contents[0].text.includes("Index: 4 files, 2 import edges"), overview.contents[0].text.split("\n")[0]);
  await client.close();
  check("mcp: notes persisted under .blacksite-map", fs.existsSync(path.join(ws, ".blacksite-map", "notes.json")));
} finally {
  fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3 });
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed.`);
process.exit(failed.length === 0 ? 0 : 1);
