/* Everything a server's documentation may give the reader to copy. */

import { describe, expect, it } from "vitest";
import { parsePastedServers } from "../../src/mcp-paste.js";
import { parseToml } from "../../src/mcp-toml.js";

const only = (text: string) => {
  const found = parsePastedServers(text);
  expect(found).toHaveLength(1);
  return found[0]!;
};
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64");

describe("config from documentation", () => {
  it("takes a whole file, one entry, or an entry without its braces", () => {
    const entry = { command: "npx", args: ["-y", "@acme/server-files@1.2.0", "."] };
    for (const text of [
      JSON.stringify({ mcpServers: { files: entry } }),
      JSON.stringify({ servers: { files: entry } }),
      JSON.stringify({ context_servers: { files: entry } }),
      JSON.stringify({ files: entry }),
      JSON.stringify(entry),
      `"files": ${JSON.stringify(entry)}`,
      "```json\n" + `{ // add this\n "mcpServers": { "files": ${JSON.stringify(entry)}, } }` + "\n```",
    ]) expect(only(text)).toMatchObject({ name: "files", entry: { transport: "stdio", ...entry } });
  });

  it("reads Codex's TOML", () => {
    const found = parsePastedServers(`
# servers
[mcp_servers.docs]
command = "npx"
args = [
  "-y", # yes
  'docs-mcp',
]
startup_timeout_sec = 20
tool_timeout_sec = 90.5
enabled_tools = ["search"]

[mcp_servers.docs.env]
LOG = "debug"

[mcp_servers."hosted one"]
url = "https://mcp.example.com/mcp"
bearer_token_env_var = "HOSTED_TOKEN"
`);
    expect(found[0]).toMatchObject({
      name: "docs",
      entry: { command: "npx", args: ["-y", "docs-mcp"], env: [{ name: "LOG", value: "debug" }], startupTimeoutMs: 20_000, timeoutMs: 90_500 },
      tools: { only: ["search"] },
    });
    expect(found[1]).toMatchObject({ name: "hosted one", entry: { transport: "http", headers: { Authorization: "Bearer ${env:HOSTED_TOKEN}" } }, secrets: [] });
  });

  it("asks for what the documentation leaves to the reader, and stores what is real", () => {
    const found = only(JSON.stringify({ mcpServers: { acme: { command: "acme-mcp", args: ["--api-key", "<your key>"], env: { ACME_TOKEN: "YOUR_TOKEN_HERE", ACME_SECRET: "s3cr3t-value" } } } }));
    expect(found.missingSecrets).toEqual(["ACME_TOKEN", "api-key"]);
    expect(found.secrets).toEqual([{ kind: "env", name: "ACME_SECRET", value: "s3cr3t-value" }]);
    expect(found.entry.args).toEqual(["--api-key", "${input:api-key}"]);
  });
});

describe("install links", () => {
  const config = { type: "http", url: "https://mcp.example.com/mcp" };
  it.each([
    ["VS Code", `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: "acme", ...config }))}`],
    ["VS Code Insiders", `vscode-insiders:mcp/install?${encodeURIComponent(JSON.stringify({ name: "acme", ...config }))}`],
    ["VS Code's web redirect", `https://insiders.vscode.dev/redirect/mcp/install?name=acme&config=${encodeURIComponent(JSON.stringify(config))}`],
    ["a redirect around a link", `https://vscode.dev/redirect?url=${encodeURIComponent(`vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: "acme", ...config }))}`)}`],
    ["Cursor", `cursor://anysphere.cursor-deeplink/mcp/install?name=acme&config=${b64(config)}`],
    ["Cursor on the web", `https://cursor.com/en/install-mcp?name=acme&config=${encodeURIComponent(b64(config))}`],
  ])("reads %s", (_name, link) => {
    expect(only(link)).toMatchObject({ name: "acme", entry: { transport: "http", url: config.url } });
  });

  it("asks for the inputs a link declares", () => {
    const link = `vscode:mcp/install?${encodeURIComponent(JSON.stringify({
      name: "acme", command: "npx", args: ["acme", "--region", "${input:region}"], env: { KEY: "${input:key}" },
      inputs: [{ id: "region", type: "promptString", description: "Your region", default: "eu", password: false }, { id: "key", type: "promptString", password: true }],
    }))}`;
    expect(only(link).prompts).toEqual([
      { kind: "env", name: "KEY", password: true },
      { kind: "input", name: "region", description: "Your region", default: "eu", password: false },
    ]);
  });
});

describe("commands", () => {
  it("reads claude mcp add, for a program and for an address", () => {
    expect(only("claude mcp add --transport stdio --env LOG=1 MODE=fast -s user files -- npx -y @acme/files --root .")).toMatchObject({
      name: "files",
      entry: { command: "npx", args: ["-y", "@acme/files", "--root", "."], env: [{ name: "LOG", value: "1" }, { name: "MODE", value: "fast" }] },
    });
    expect(only("$ claude mcp add --transport http acme https://mcp.example.com/mcp \\\n  --header \"Authorization: Bearer tok_12345\" --header 'X-Team: core'")).toMatchObject({
      name: "acme",
      entry: { transport: "http", url: "https://mcp.example.com/mcp", auth: { mode: "bearer" }, headers: { "X-Team": "core" } },
      secrets: [{ kind: "token", value: "tok_12345" }],
    });
    expect(only("claude mcp add acme https://mcp.example.com/mcp --client-id abc --callback-port 8080").entry.auth)
      .toEqual({ mode: "oauth", clientId: "abc", redirectUri: "http://127.0.0.1:8080/callback" });
  });

  it("reads add-json, Codex, Gemini and code --add-mcp", () => {
    expect(only(`claude mcp add-json acme '{"command":"acme","args":["--x"]}'`)).toMatchObject({ name: "acme", entry: { command: "acme", args: ["--x"] } });
    expect(only("codex mcp add acme --env KEY_FILE=a -- uvx acme-mcp")).toMatchObject({ name: "acme", entry: { command: "uvx", args: ["acme-mcp"] } });
    expect(only("codex mcp add acme --url https://mcp.example.com --bearer-token-env-var ACME")).toMatchObject({ entry: { headers: { Authorization: "Bearer ${env:ACME}" } } });
    expect(only("gemini mcp add -e TOKEN=$MY_TOKEN acme python server.py --port 1")).toMatchObject({
      entry: { command: "python", args: ["server.py", "--port", "1"], env: [{ name: "TOKEN", value: "${env:MY_TOKEN}" }] }, secrets: [],
    });
    expect(only(`code --add-mcp '{"name":"acme","command":"acme"}'`)).toMatchObject({ name: "acme" });
  });

  it.each([
    ["npx -y @modelcontextprotocol/server-filesystem .", "filesystem"],
    ["uvx mcp-server-git", "git"],
    ["docker run -i --rm -e TOKEN ghcr.io/github/github-mcp-server", "github"],
    ["https://mcp.linear.app/sse", "linear"],
    ["https://api.githubcopilot.com/mcp/", "githubcopilot"],
    ["http://localhost:3000/mcp", "localhost:3000"],
  ])("names %s", (text, name) => { expect(only(text).name).toBe(name); });

  it("finds nothing in ordinary text", () => {
    for (const text of ["", "hello there", "rm -rf /tmp/x", "git push", "{ not json", "[1, 2]", "npx a\nnpx b", '{"name":"package","version":"1.0.0"}']) {
      expect(parsePastedServers(text), text).toEqual([]);
    }
  });
});

describe("parseToml", () => {
  it("reads the forms a config uses and steps over a line it cannot", () => {
    expect(JSON.parse(JSON.stringify(parseToml([
      'a.b = "x\\ty\\u00e9"', "path = 'C:\\Users\\me'", "??? nonsense", "n = 1_000", "on = true",
      'inline = { x = 1, "y z" = [1, 2] }', "[[list]]", "v = 1", "[[list]]", "v = 2", "[t.\"d.e\"]", 'm = """', 'two', 'lines"""',
    ].join("\n"))))).toEqual({
      a: { b: "x\tyé" }, path: "C:\\Users\\me", n: 1000, on: true, inline: { x: 1, "y z": [1, 2] },
      list: [{ v: 1 }, { v: 2 }], t: { "d.e": { m: "two\nlines" } },
    });
  });

  it("does not let a key reach the prototype of every object", () => {
    parseToml("[__proto__]\npolluted = true\n[constructor.prototype]\npolluted = true");
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});
