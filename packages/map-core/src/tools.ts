/* The Map as agent tools: names, descriptions and JSON Schemas, plus one dispatcher. The MCP server
   (@blacksite-agent/map-mcp) serves these as they are; any other agent framework can register them
   the same way. Arguments are validated at runtime, so tool-call arguments pass straight through.
   Explicit queries apply waiting file changes first, so an agent that just edited a file sees it. */

import { applyProjectSetting } from "./project-declarations.js";
import type { MapEngine } from "./engine.js";
import type { GraphAnnotationContext } from "./notes.js";

export interface MapToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  /** True for tools that only read. */
  readOnly: boolean;
}

const str = (description: string) => ({ type: "string", description });
const num = (description: string) => ({ type: "number", description });
const bool = (description: string) => ({ type: "boolean", description });
const strings = (description: string) => ({ type: "array", items: { type: "string" }, description });
const oneOf = (description: string, values: readonly string[]) => ({ type: "string", enum: [...values], description });

const LAYERS = "Relationship layers to walk: import, service, symbol, note, history (files that change together in git). Default import, service and symbol.";
const CATEGORIES = ["architecture", "gotcha", "todo", "risk", "question"] as const;
const RELATION_KINDS = ["import", "api", "event", "data", "config", "call", "reference", "inheritance", "other"] as const;

export const MAP_TOOLS: readonly MapToolDefinition[] = [
  {
    name: "overview",
    title: "Workspace overview",
    readOnly: true,
    description: "Orient yourself in the whole workspace from the precomputed index: the codebases and what each depends on, hidden coupling (files that change together with no import between them), projects and project references, dependency findings (declared but unused, used but undeclared), major areas, dependency hubs, cross-service flows, structural findings (cycles, orphans, pockets) and recent notes. Pass `project` to get one project in detail instead. Use it before a broad change, then `find` to list an area, `relationships` for specific files and `impact` to size a change. Ranked sections are capped by `limit`; drill in rather than assume the rest doesn't exist.",
    inputSchema: {
      type: "object",
      properties: {
        project: str("One project, by folder or name: what it holds, what it depends on, what depends on it, and its notes"),
        limit: num("Entries per ranked section (default 10, max 30)"),
      },
    },
  },
  {
    name: "find",
    title: "Find files",
    readOnly: true,
    description: "List indexed files with filters and a ranking: which files are in this area, the most-depended-on files under a folder, files of a language with no dependents, what changed most recently. Every file carries its area, language, dependent and dependency counts, size and recent commits. `matched` says how many passed the filter before `limit`.",
    inputSchema: {
      type: "object",
      properties: {
        area: str("Only files under this directory or area (e.g. 'src/graph')"),
        codebase: str("Only this codebase, by root path or by the name the overview lists"),
        contains: str("Only paths containing this text (case-insensitive)"),
        glob: str("Only paths matching this glob; ** spans directories, * and ? do not"),
        langs: strings("Only these language buckets, by file extension (e.g. ['ts','tsx'])"),
        minDegree: num("Only files with at least this many links in total"),
        minChurn: num("Only files with at least this many recent commits (needs git history)"),
        sortBy: oneOf("Ranking (default degree)", ["degree", "dependents", "dependencies", "churn", "recency", "size", "path"]),
        limit: num("Files to return (default 50, max 200)"),
      },
    },
  },
  {
    name: "relationships",
    title: "File relationships",
    readOnly: true,
    description: "How one or more files relate, one hop out: what each imports and what imports it, cross-service relationships (API calls, events, shared data, config) with the peer and the evidence, symbol relations when a symbol source runs, files that keep changing with it in git, its area, language and recent commits, and any notes on it. `direction: outbound` means the file depends on the peer. For a change's full reach use `impact`.",
    inputSchema: {
      type: "object",
      properties: {
        path: str("Workspace-relative path of one file"),
        paths: strings("Several workspace-relative paths (instead of `path`)"),
        limit: num("Entries per relationship category per file (default 50, max 200)"),
      },
    },
  },
  {
    name: "impact",
    title: "Change impact",
    readOnly: true,
    description: "The transitive blast radius of changing one or more files: every file that depends on them (or that they depend on), N hops out, each with the chain of edges back to the seed, grouped by depth and area, nearest and most-connected first. Run it before changing a shared contract, a widely imported module or a config file. `truncated: true` means the radius is larger than what was returned.",
    inputSchema: {
      type: "object",
      properties: {
        path: str("Workspace-relative path of one seed file"),
        paths: strings("Several seed files treated as one change"),
        direction: oneOf("dependents (default): what breaks if the seeds change; dependencies: what the seeds rely on; both", ["dependents", "dependencies", "both"]),
        depth: num("Hops to walk (default 3, max 6)"),
        layers: strings(LAYERS),
        limit: num("Files to reach before stopping (default 200, max 1000)"),
      },
    },
  },
  {
    name: "path",
    title: "Connection path",
    readOnly: true,
    description: "How two files are connected: the shortest concrete chains between them, one entry per hop with the edge kind and layer. Use it when you know where a behaviour starts and ends but not what sits between, or to check that two modules really are unrelated.",
    inputSchema: {
      type: "object",
      properties: {
        from: str("Workspace-relative path of the starting file"),
        to: str("Workspace-relative path of the destination file"),
        maxHops: num("Longest chain to consider (default 5, max 8)"),
        maxRoutes: num("Distinct routes to return, shortest first (default 3, max 10)"),
        layers: strings(LAYERS),
        directedOnly: bool("Follow dependency direction strictly (default false)"),
      },
      required: ["from", "to"],
    },
  },
  {
    name: "project_set",
    title: "Set what is a project",
    readOnly: false,
    description: "Say that a folder is a project, or that it is not one, when detection from manifests gets it wrong: a folder that is plainly its own thing but has no manifest, or a fixture that is mistaken for a project. Do this only when the user says so or asks you to organise the workspace. The index is rebuilt to apply it.",
    inputSchema: {
      type: "object",
      properties: {
        path: str("The folder"),
        state: oneOf("project: it is one. not_project: it is not. detected: forget what was said and go by its manifests", ["project", "not_project", "detected"]),
        name: str("What to call the project (up to 80 characters)"),
      },
      required: ["path", "state"],
    },
  },
  {
    name: "note_add",
    title: "Add a note",
    readOnly: false,
    description: "Attach a durable note to a file or folder, or (with `to`) to a relation between two of them: what you learned that the code does not say — a constraint, a gotcha, a non-obvious reason, an event flow no import shows. Notes outlive sessions and re-indexing. Check `note_list` first and update a related note instead of adding a near-duplicate.",
    inputSchema: {
      type: "object",
      properties: {
        from: str("The file or folder the note is about (or the relation's source). A folder's note applies to every file in it"),
        to: str("The relation's target file; omit for a note on one file"),
        note: str("The note: the durable, non-obvious why, in a few tight sentences (up to ~1000 characters)"),
        title: str("A short heading (up to 80 characters)"),
        category: oneOf("What kind of insight this is", CATEGORIES),
        relationKind: oneOf("For a relation note: which relationship it is about", RELATION_KINDS),
      },
      required: ["from", "note"],
    },
  },
  {
    name: "note_list",
    title: "List notes",
    readOnly: true,
    description: "List the notes, optionally only those on one file and/or of one category.",
    inputSchema: { type: "object", properties: { path: str("Only notes touching this file"), category: oneOf("Only this category", CATEGORIES) } },
  },
  {
    name: "note_update",
    title: "Update a note",
    readOnly: false,
    description: "Replace a note's text, keeping the previous text as a short revision history. Title, category and relation kind are optional patches.",
    inputSchema: {
      type: "object",
      properties: {
        id: str("The note's id"),
        note: str("The new text"),
        title: str("A new heading"),
        category: oneOf("A new category", CATEGORIES),
        relationKind: oneOf("A new relation kind (relation notes only)", RELATION_KINDS),
      },
      required: ["id", "note"],
    },
  },
  {
    name: "note_remove",
    title: "Remove a note",
    readOnly: false,
    description: "Remove a note by its id.",
    inputSchema: { type: "object", properties: { id: str("The note's id") }, required: ["id"] },
  },
];

const NOTE_OPS: Record<string, string> = { note_add: "add", note_list: "list", note_update: "update", note_remove: "remove" };

/** The note store reports a failure as `{ ok: false, error }`. Every other tool says
    `{ ok: false, code, message }`, and the server instructions promise that shape, so an
    agent reading only `code`/`message` saw nothing on a failed note call. Add them; keep
    `error` for callers that already read it. */
function withErrorShape(result: Record<string, unknown>): Record<string, unknown> {
  if (result.ok !== false || typeof result.error !== "string" || "code" in result) return result;
  const unresolved = /^(?:No map note with id|Not a file in the index)/.test(result.error);
  return { ...result, code: unresolved ? "unresolved" : "bad_request", message: result.error };
}

/** Run one Map tool. Always resolves with a result object; `ok: false` carries `code` and
    `message`, plus `error` (the same text) on note tools. */
export async function callMapTool(
  engine: MapEngine,
  name: string,
  args: Record<string, unknown> = {},
  context: GraphAnnotationContext = { sessionId: "tools" },
): Promise<Record<string, unknown>> {
  const op = NOTE_OPS[name];
  if (op) return withErrorShape(await engine.notes.dispatch(op, args, context));
  if (name === "project_set") {
    await engine.flush();
    return applyProjectSetting(engine.projects, args, () => engine.index.whenIdle());
  }
  await engine.flush();
  switch (name) {
    case "overview": return typeof args.project === "string" && args.project.trim()
      ? { ...await engine.query.project({ project: args.project, limit: args.limit as number | undefined }) }
      : { ...await engine.query.overview(args) };
    case "find": return { ...await engine.query.find(args) };
    case "relationships": return { ...await engine.query.relationships(args) };
    case "impact": return { ...await engine.query.impact(args) };
    case "path": return { ...await engine.query.routes(args) };
    default: return { ok: false, code: "bad_request", message: `Unknown tool: ${name}` };
  }
}
