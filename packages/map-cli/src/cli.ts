#!/usr/bin/env node
/* blacksite-map: the Codebase Map from a terminal, a script, an editor or an MCP client.
   Exit codes: 0 success, 1 a query that could not be answered (or a runtime error), 2 bad usage. */

import * as fs from "fs";
import { createRequire } from "module";
import {
  exportGraph,
  formatWorkspaceOverview,
  type FindResult,
  type ImpactQueryResult,
  type MapEngine,
  type ProjectDetail,
  type QueryFailure,
  type RelationshipsResult,
  type RoutesResult,
} from "@blacksite-agent/map-core";
import { openMapEngine, serveStdio } from "@blacksite-agent/map-node";
import { runMapMcpStdio } from "@blacksite-agent/map-mcp";

const VERSION = (createRequire(import.meta.url)("../package.json") as { version: string }).version;
const SERVER_INFO = { name: "blacksite-map", version: VERSION };

const USAGE = `blacksite-map ${VERSION} — the Codebase Map: index a workspace and ask it questions.

Usage
  blacksite-map index   [folder...]          Build the index and print a summary
  blacksite-map status  [folder...]          Index (reusing caches) and print the status
  blacksite-map query <kind> [folder...]     kind: overview | find | relationships | impact | path
  blacksite-map export  [folder...]          Print the map-graph/v1 document (or --out <file>)
  blacksite-map serve --stdio [folder...]    JSON-RPC server on stdin/stdout (Content-Length framing)
  blacksite-map mcp     [folder...]          MCP server on stdin/stdout

Folders default to the current directory. Caches and notes live in .blacksite-map/ under the
first folder.

Query options
  --path <file>        A file (repeatable)              --from <file> --to <file>   (path)
  --depth <n>          Hops for impact                  --direction dependents|dependencies|both
  --layers <a,b>       import,service,symbol,note,history
  --area <dir>  --glob <pattern>  --contains <text>  --langs <a,b>  --codebase <name>
  --sort-by degree|dependents|dependencies|churn|recency|size|path
  --project <name>     One project in detail (overview)
  --limit <n>  --max-hops <n>  --max-routes <n>  --directed
  --params <json>      Any query parameters as JSON (merged over the flags)

Other options
  --json               Print JSON instead of text
  --layout             (export) include each file's position
  --out <file>         (export) write to a file
  --inline             Run indexing on the main thread instead of a worker
  --version, --help`;

class UsageError extends Error {}

interface Parsed {
  positional: string[];
  flags: Map<string, string[]>;
  switches: Set<string>;
}

const SWITCHES = new Set(["json", "layout", "inline", "stdio", "directed", "help", "version"]);

function parse(argv: string[]): Parsed {
  const parsed: Parsed = { positional: [], flags: new Map(), switches: new Set() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h") { parsed.switches.add("help"); continue; }
    if (!arg.startsWith("--")) { parsed.positional.push(arg); continue; }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    if (SWITCHES.has(name)) { parsed.switches.add(name); continue; }
    const value = inline ?? argv[++i];
    if (value === undefined) throw new UsageError(`--${name} needs a value.`);
    parsed.flags.set(name, [...(parsed.flags.get(name) ?? []), value]);
  }
  return parsed;
}

function one(parsed: Parsed, name: string): string | undefined {
  return parsed.flags.get(name)?.at(-1);
}

function number(parsed: Parsed, name: string): number | undefined {
  const value = one(parsed, name);
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new UsageError(`--${name} needs a number.`);
  return n;
}

function list(parsed: Parsed, name: string): string[] | undefined {
  const values = parsed.flags.get(name);
  return values ? values.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean) : undefined;
}

function queryParams(parsed: Parsed): Record<string, unknown> {
  const paths = parsed.flags.get("path") ?? [];
  const params: Record<string, unknown> = {
    ...(paths.length === 1 ? { path: paths[0] } : paths.length > 1 ? { paths } : {}),
    from: one(parsed, "from"),
    to: one(parsed, "to"),
    depth: number(parsed, "depth"),
    direction: one(parsed, "direction"),
    layers: list(parsed, "layers"),
    area: one(parsed, "area"),
    glob: one(parsed, "glob"),
    contains: one(parsed, "contains"),
    langs: list(parsed, "langs"),
    codebase: one(parsed, "codebase"),
    project: one(parsed, "project"),
    sortBy: one(parsed, "sort-by"),
    limit: number(parsed, "limit"),
    maxHops: number(parsed, "max-hops"),
    maxRoutes: number(parsed, "max-routes"),
    ...(parsed.switches.has("directed") ? { directedOnly: true } : {}),
  };
  for (const key of Object.keys(params)) if (params[key] === undefined) delete params[key];
  const raw = one(parsed, "params");
  if (raw) {
    try {
      Object.assign(params, JSON.parse(raw) as Record<string, unknown>);
    } catch {
      throw new UsageError("--params must be a JSON object.");
    }
  }
  return params;
}

async function open(folders: string[], parsed: Parsed): Promise<MapEngine> {
  const engine = await openMapEngine(folders.length > 0 ? folders : [process.cwd()], {
    watch: false,
    workerScript: parsed.switches.has("inline") ? null : undefined,
  });
  engine.start();
  await engine.ready();
  return engine;
}

function print(text: string): void {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function failureText(result: QueryFailure): string {
  return `${result.code}: ${result.message}`;
}

function formatQuery(kind: string, result: Record<string, unknown>): string {
  switch (kind) {
    case "find": {
      const found = result as unknown as FindResult;
      const rows = found.files.map((file) => `  ${file.path}  (${file.dependents} dependents, ${file.dependencies} dependencies${file.churn !== undefined ? `, ${file.churn} commits` : ""})`);
      return [`${found.matched} matched, showing ${found.returned} by ${found.sortBy}:`, ...rows].join("\n");
    }
    case "relationships": {
      const found = result as unknown as RelationshipsResult;
      return found.files.map((file) => [
        `${file.path}${file.area ? ` [${file.area}]` : ""}`,
        `  imports (${file.importCount}): ${file.imports.join(", ") || "none"}`,
        `  imported by (${file.importedByCount}): ${file.importedBy.join(", ") || "none"}`,
        ...file.serviceRelations.map((relation) => `  ${relation.direction} ${relation.kind} ${relation.label ?? ""} ↔ ${relation.peerFile ?? relation.toService ?? ""}`),
        ...(file.changedWith ?? []).map((peer) => `  changes with ${peer.peerFile} (${peer.commits} commits)`),
        ...file.notes.map((note) => `  note: ${note.note}`),
        ...(file.warning ? [`  ${file.warning}`] : []),
      ].join("\n")).join("\n\n");
    }
    case "impact": {
      const found = result as unknown as ImpactQueryResult;
      return [
        `${found.reachedCount} file(s) within ${found.depth} hop(s) (${found.direction})${found.truncated ? ", truncated" : ""}:`,
        ...found.files.map((file) => `  ${"  ".repeat(file.depth - 1)}${file.path}  [${file.area}]`),
        ...(found.linkedDocs && found.linkedDocs.length > 0 ? [`Docs that link here: ${found.linkedDocs.join(", ")}`] : []),
      ].join("\n");
    }
    case "routes": {
      const found = result as unknown as RoutesResult;
      if (found.routeCount === 0) return found.hint ?? "No route.";
      return found.routes.map((route) => `${route.hops} hop(s), ${route.relation}: ${route.path[0] ?? ""}${route.steps.map((step, i) => step.direction === "forward" ? ` -${step.kind}-> ${route.path[i + 1] ?? ""}` : ` <-${step.kind}- ${route.path[i + 1] ?? ""}`).join("")}`).join("\n");
    }
    case "project": {
      const found = result as unknown as ProjectDetail;
      const links = (title: string, rows: ProjectDetail["dependsOn"]) => rows.length === 0 ? [] : [
        title,
        ...rows.map((row) => `  ${row.name} (${row.root}): ${row.imports} import(s)${row.services ? `, ${row.services.join(", ")}` : ""}`),
      ];
      return [
        `${found.name} (${found.root}): ${found.files} files, ${found.kind}${found.declared ? ", declared" : ""}`,
        ...(found.subprojects.length > 0 ? [`Contains: ${found.subprojects.map((sub) => sub.name).join(", ")}`] : []),
        ...links("Depends on:", found.dependsOn),
        ...links("Used by:", found.usedBy),
        ...(found.keyFiles.length > 0 ? ["Most depended on:", ...found.keyFiles.map((file) => `  ${file.path} (${file.dependents})`)] : []),
        ...found.notes.map((note) => `Note on ${note.from}: ${note.note}`),
      ].join("\n");
    }
    default:
      return JSON.stringify(result, null, 2);
  }
}

async function main(argv: string[]): Promise<number> {
  const parsed = parse(argv);
  if (parsed.switches.has("version")) { print(VERSION); return 0; }
  const [command, ...rest] = parsed.positional;
  if (!command || parsed.switches.has("help")) { print(USAGE); return command || parsed.switches.has("help") ? 0 : 2; }
  const json = parsed.switches.has("json");

  switch (command) {
    case "index":
    case "status": {
      const started = Date.now();
      const engine = await open(rest, parsed);
      if (command === "index") await engine.rebuild();
      const status = engine.status();
      engine.dispose();
      if (json) print(JSON.stringify(status, null, 2));
      else print(`${status.indexedFiles} files, ${status.importEdges} import edges${status.truncated ? " (partial index)" : ""}; git ${status.gitignoreApplied ? "yes" : "no"}; ${Date.now() - started} ms${status.usesWorker ? " (worker)" : ""}.`);
      return 0;
    }
    case "query": {
      const [rawKind, ...folders] = rest;
      /* `path` is what the MCP tool calls it; `routes` is the engine query, kept as an alias. */
      const kind = rawKind === "path" ? "routes" : rawKind;
      if (!kind || !["overview", "find", "relationships", "impact", "routes"].includes(kind)) {
        throw new UsageError("query needs a kind: overview, find, relationships, impact or path.");
      }
      const params = queryParams(parsed);
      const engine = await open(folders, parsed);
      const project = kind === "overview" && typeof params.project === "string" ? params.project : null;
      const result = project !== null ? await engine.query.project({ project, limit: params.limit as number | undefined })
        : kind === "overview" ? await engine.query.overview(params)
        : kind === "find" ? await engine.query.find(params)
          : kind === "relationships" ? await engine.query.relationships(params)
            : kind === "impact" ? await engine.query.impact(params)
              : await engine.query.routes(params);
      engine.dispose();
      if (!result.ok) {
        if (json) print(JSON.stringify(result, null, 2));
        else process.stderr.write(`${failureText(result)}\n`);
        return 1;
      }
      if (json) print(JSON.stringify(result, null, 2));
      else print(kind === "overview" && project === null ? formatWorkspaceOverview(result as Parameters<typeof formatWorkspaceOverview>[0]) : formatQuery(project === null ? kind : "project", result as unknown as Record<string, unknown>));
      return 0;
    }
    case "export": {
      const engine = await open(rest, parsed);
      const document = await exportGraph(engine, { layout: parsed.switches.has("layout") });
      engine.dispose();
      const text = `${JSON.stringify(document, null, json ? 2 : 0)}\n`;
      const out = one(parsed, "out");
      if (out) {
        fs.writeFileSync(out, text, "utf8");
        process.stderr.write(`Wrote ${document.nodes.length} files and ${document.edges.length} edges to ${out}\n`);
      } else {
        process.stdout.write(text);
      }
      return 0;
    }
    case "serve": {
      if (!parsed.switches.has("stdio")) throw new UsageError("serve speaks JSON-RPC over stdio only: pass --stdio.");
      const server = serveStdio({
        serverInfo: SERVER_INFO,
        createEngine: (params) => openMapEngine(
          params.roots && params.roots.length > 0 ? params.roots : rest.length > 0 ? rest : [process.cwd()],
          { workerScript: parsed.switches.has("inline") ? null : undefined },
        ),
      });
      await server.closed;
      return 0;
    }
    case "mcp": {
      await runMapMcpStdio({
        roots: rest.length > 0 ? rest : undefined,
        engine: { workerScript: parsed.switches.has("inline") ? null : undefined },
        serverInfo: SERVER_INFO,
      });
      return await new Promise<number>(() => undefined); // runs until the client disconnects
    }
    default:
      throw new UsageError(`Unknown command: ${command}. Run blacksite-map --help.`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(2);
    }
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  },
);
