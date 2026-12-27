import { describe, expect, it } from "vitest";
import { extractFileFacts } from "../src/file-facts.js";
import { buildAdjacency, findRoutes } from "../src/map-queries.js";
import { buildServiceRelationships } from "../src/relationship-indexer.js";
import { extractImports } from "../src/import-scan.js";
import { codeForImports, sourceRegions } from "../src/source-mask.js";

/** What survives masking, with runs of blanked text collapsed to make expectations readable. */
const code = (path: string, content: string): string => sourceRegions(path, content).code.replace(/ {2,}/g, " ");
const inString = (path: string, content: string, needle: string): boolean => sourceRegions(path, content).inString(content.indexOf(needle));

describe("source mask", () => {
  it("blanks comments and keeps offsets and lines", () => {
    const source = "a(); // fetch(\"/x\")\n/* app.get(\"/y\")\n*/ b();\n";
    const masked = sourceRegions("src/a.ts", source).code;
    expect(masked).toHaveLength(source.length);
    expect(masked.split("\n")).toHaveLength(source.split("\n").length);
    expect(masked).not.toMatch(/fetch|app\.get/);
    expect(masked).toContain("a();");
    expect(masked).toContain("b();");
  });

  it("does not take comment markers inside strings or regexes for comments", () => {
    expect(code("a.ts", "const u = \"http://host/x\"; next();")).toContain("next()");
    expect(code("a.ts", "const r = /\\/\\*[\"']/g; next(); // gone")).toMatch(/next\(\);/);
    expect(code("a.ts", "const r = /\\/\\*[\"']/g; next(); // gone")).not.toContain("gone");
    expect(code("a.ts", "if (x) return /https?:\\/\\//.test(u) || next();")).toContain("next()");
    expect(code("a.py", "url = \"http://host/#frag\"\ncall()  # gone")).toContain("#frag");
    expect(code("a.yml", "url: http://host/#frag # gone")).toBe("url: http://host/#frag ");
  });

  it("follows template literals and their holes", () => {
    const source = "const t = `<a> ${load(\"/a\")} fetch(/b) ${ {k: `in ${deep()}`}.k }`; tail();";
    expect(inString("a.ts", source, "load(")).toBe(false);
    expect(inString("a.ts", source, "deep(")).toBe(false);
    expect(inString("a.ts", source, "fetch(")).toBe(true);
    expect(inString("a.ts", source, "tail(")).toBe(false);
  });

  it("survives JSX, lifetimes and character literals without swallowing the file", () => {
    const jsx = "const v = <p>Don't</p>;\nreturn <A b={c} />;\nfetch(\"/x\");\n";
    expect(inString("a.tsx", jsx, "fetch(")).toBe(false);
    const rust = "fn f<'a>(x: &'a str) { let c = '\"'; client.get(\"/x\"); } // gone";
    expect(inString("a.rs", rust, "client.get")).toBe(false);
    expect(code("a.rs", rust)).not.toContain("gone");
  });

  it("keeps PHP attributes, which start like a comment", () => {
    expect(code("a.php", "#[Route(\"/x\")]\n# gone\n// gone")).toContain("Route(\"/x\")");
    expect(code("a.php", "#[Route(\"/x\")]\n# gone\n// gone")).not.toContain("gone");
  });

  it("treats strings as configuration, not program text, in config files", () => {
    expect(inString("compose.yml", "command: \"curl http://x/y\"", "curl")).toBe(false);
    expect(inString("run.sh", "ssh host \"curl http://x/y\"", "curl")).toBe(false);
  });
});

describe("relationship detection ignores what is not code", () => {
  const server = { path: "services/users/app.ts", content: "import express from \"express\";\nconst app = express();\napp.get(\"/users\", list);\n" };
  const project = (path: string) => ({ path: `${path}/package.json`, content: "{}" });
  const edges = (client: string, extra: Array<{ path: string; content: string }> = []) => buildServiceRelationships([
    project("services/users"), project("services/web"), server,
    { path: "services/web/client.ts", content: client }, ...extra,
  ]).edges.filter((edge) => edge.kind === "api");

  it("links a real call", () => {
    expect(edges("fetch(\"http://users:3000/users\");")).toHaveLength(1);
  });

  it("does not link a call that was commented out", () => {
    expect(edges("// fetch(\"http://users:3000/users\");\n/* fetch(\"http://users:3000/users\") */\n")).toHaveLength(0);
  });

  it("does not link a call held in a string literal", () => {
    expect(edges("export const sample = `\n  fetch(\"http://users:3000/users\");\n`;\n")).toHaveLength(0);
    expect(edges("throw new Error('use fetch(\"/users\") instead');\n")).toHaveLength(0);
  });

  it("does not take a route from a doc comment", () => {
    const fromComment = buildServiceRelationships([
      project("services/users"), project("services/web"),
      { path: "services/users/routes.ts", content: "/** A bare `@Get()` under `@Controller(\"users\")`, or app.get(\"/users\", x). */\nexport const x = 1;\n" },
      { path: "services/web/client.ts", content: "fetch(\"http://users:3000/users\");" },
    ]);
    expect(fromComment.edges.filter((edge) => edge.kind === "api")).toHaveLength(0);
  });
});

describe("import scanning ignores what is not code", () => {
  const imports = (path: string, content: string): string[] => extractImports(path, codeForImports(path, content));

  it("skips commented-out imports and doc links", () => {
    expect(imports("src/a.ts", "// import x from \"./old\";\n/** {@link import(\"./doc\").thing} */\nimport y from \"./real\";\n")).toEqual(["./real"]);
    expect(imports("src/a.py", "\"\"\"\nExample:\n    from pkg import sample\n\"\"\"\nimport real\n")).toEqual(["real"]);
  });

  it("keeps the comments that state a dependency", () => {
    expect(imports("src/a.js", "/** @type {import(\"./types\").Config} */\nexport const c = {};\n")).toEqual(["./types"]);
    expect(imports("run.sh", "# shellcheck source=./lib.sh\nsource \"$DIR/lib.sh\"\n")).toContain("./lib.sh");
  });

  it("keeps a module written as a template literal, which may really be bundled", () => {
    expect(imports("t.spec.ts", "const ENTRY = `\nimport { a } from \"./core\";\n`;\n")).toEqual(["./core"]);
  });
});

describe("files that only name other files", () => {
  it("takes no edges from recorded test output", () => {
    const json = JSON.stringify({ path: "src/app.ts" });
    expect(extractFileFacts("tests/__golden__/repo.json", json, 1, json.length).specs).toBeUndefined();
    expect(extractFileFacts("config/build.json", json, 1, json.length).specs).toEqual(["src/app.ts"]);
  });

  it("does not route through a file it may not pass", () => {
    const edge = (from: string, to: string) => ({ id: `${from}>${to}`, from, to, kind: "import" as const });
    const adjacency = buildAdjacency({ importEdges: [edge("docs/a.md", "x.ts"), edge("docs/a.md", "y.ts")] });
    const options = { maxHops: 4, maxRoutes: 3 };
    expect(findRoutes(adjacency, "x.ts", "y.ts", options).routes).toHaveLength(1);
    expect(findRoutes(adjacency, "x.ts", "y.ts", { ...options, passThrough: (id) => !id.endsWith(".md") }).routes).toHaveLength(0);
    expect(findRoutes(adjacency, "docs/a.md", "y.ts", { ...options, passThrough: (id) => !id.endsWith(".md") }).routes).toHaveLength(1);
  });
});
