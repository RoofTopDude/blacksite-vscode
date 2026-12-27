/*
 * One project of a workspace that holds many: what is in it, what it needs, who needs it, and what
 * has been written down about it. This is the question to ask before working in a project; the
 * overview answers it for the workspace as a whole.
 */

import { isDocLang, langOf, type GraphEdge, type GraphNode } from "./graph-model.js";
import { serviceEdgeDependentEnd } from "./map-queries.js";
import { noteCovers, type GraphAnnotation } from "./notes.js";
import { owningProjectForPath, type ProjectKind, type ProjectNode, type ProjectTopology } from "./project-topology.js";
import { isTestPath } from "./relationship-indexer.js";

export interface ProjectLink {
  name: string;
  root: string;
  /** Imports from one into the other. */
  imports: number;
  /** A few of them, or of the calls, events and data that link the two. */
  examples: string[];
  /** Kinds of running-system link between the two, such as api or event. */
  services?: string[];
}

export interface ProjectDetail {
  ok: true;
  name: string;
  root: string;
  kind: ProjectKind;
  declared?: true;
  /** Files of its own. Those of a project nested inside it are counted there. */
  files: number;
  languages: Array<{ lang: string; files: number }>;
  subprojects: Array<{ name: string; root: string; files: number }>;
  /** The most depended-on files in it: what a change here is most likely to reach through. */
  keyFiles: Array<{ path: string; dependents: number }>;
  /** Source files nothing imports but which import others: where execution tends to start. */
  entryPoints: string[];
  dependsOn: ProjectLink[];
  usedBy: ProjectLink[];
  /** Projects it keeps changing with in git while neither imports or calls the other. */
  changesWith: Array<{ name: string; root: string; filePairs: number }>;
  notes: Array<{ id: string; from: string; to?: string; title?: string; category?: string; note: string }>;
  omitted?: Partial<Record<"subprojects" | "dependsOn" | "usedBy" | "changesWith" | "notes", number>>;
}

export interface ProjectSummaryInput {
  topology: ProjectTopology;
  /** Every indexed file. */
  nodes: readonly GraphNode[];
  importEdges: readonly GraphEdge[];
  serviceEdges: readonly GraphEdge[];
  cochangeEdges: readonly GraphEdge[];
  notes: readonly GraphAnnotation[];
  limit: number;
}

const MAX_EXAMPLES = 3;
const MAX_NOTES = 20;
const NON_CODE = new Set(["json", "yaml", "yml", "toml", "css", "scss", "less", "html", "sql", "svg", "lock"]);

/** The project a person means by `wanted`: its folder, or a name only one project has. */
export function findProject(topology: ProjectTopology, wanted: string): { project?: ProjectNode; candidates: ProjectNode[] } {
  const text = wanted.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "") || ".";
  const byRoot = topology.projects.find((project) => project.root === text);
  if (byRoot) return { project: byRoot, candidates: [byRoot] };
  const lower = text.toLowerCase();
  const named = topology.projects.filter((project) => project.name.toLowerCase() === lower);
  const candidates = named.length > 0
    ? named
    : topology.projects.filter((project) => project.name.toLowerCase().includes(lower) || project.root.toLowerCase().includes(lower));
  return { ...(candidates.length === 1 ? { project: candidates[0] } : {}), candidates };
}

export function summarizeProject(input: ProjectSummaryInput, project: ProjectNode): ProjectDetail {
  const { topology, limit } = input;
  const owners = new Map<string, ProjectNode | null>();
  const owner = (file: string): ProjectNode | null => {
    let found = owners.get(file);
    if (found === undefined) owners.set(file, (found = owningProjectForPath(topology, file)));
    return found;
  };
  const own = input.nodes.filter((node) => owner(node.id)?.root === project.root);
  const ownIds = new Set(own.map((node) => node.id));

  const languages = new Map<string, number>();
  for (const node of own) if (node.lang) languages.set(node.lang, (languages.get(node.lang) ?? 0) + 1);

  const inside = (root: string): boolean => root !== project.root && (project.root === "." || root.startsWith(`${project.root}/`));
  const nested = new Map<string, number>();
  for (const node of input.nodes) {
    const root = owner(node.id)?.root;
    if (root !== undefined && inside(root)) nested.set(root, (nested.get(root) ?? 0) + 1);
  }
  const nameOf = new Map(topology.projects.map((entry) => [entry.root, entry.name]));

  type Links = Map<string, { imports: number; examples: Set<string>; services: Set<string> }>;
  const dependsOn: Links = new Map();
  const usedBy: Links = new Map();
  const link = (links: Links, root: string) => {
    let entry = links.get(root);
    if (!entry) links.set(root, (entry = { imports: 0, examples: new Set(), services: new Set() }));
    return entry;
  };
  const example = (entry: { examples: Set<string> }, text: string): void => {
    if (entry.examples.size < MAX_EXAMPLES) entry.examples.add(text);
  };

  const importers = new Set<string>();
  const importing = new Set<string>();
  for (const edge of input.importEdges) {
    if (isDocLang(langOf(edge.from))) continue;
    importing.add(edge.from);
    importers.add(edge.to);
    const fromOwn = ownIds.has(edge.from);
    if (fromOwn === ownIds.has(edge.to)) continue;
    const peer = owner(fromOwn ? edge.to : edge.from)?.root;
    if (peer === undefined || peer === project.root) continue;
    const entry = link(fromOwn ? dependsOn : usedBy, peer);
    entry.imports += 1;
    example(entry, `${edge.from} imports ${edge.to}`);
  }
  for (const edge of input.serviceEdges) {
    const source = edge.sourcePath;
    const target = edge.targetPath;
    if (!source || !target || ownIds.has(source) === ownIds.has(target)) continue;
    const dependent = serviceEdgeDependentEnd(edge.kind) === "source" ? source : target;
    const peer = owner(ownIds.has(source) ? target : source)?.root;
    if (peer === undefined || peer === project.root) continue;
    const entry = link(ownIds.has(dependent) ? dependsOn : usedBy, peer);
    entry.services.add(edge.kind);
    example(entry, `${edge.kind}${edge.label ? ` ${edge.label}` : ""}: ${source} -> ${target}`);
  }

  const changes = new Map<string, number>();
  for (const edge of input.cochangeEdges) {
    const fromOwn = ownIds.has(edge.from);
    if (fromOwn === ownIds.has(edge.to)) continue;
    const peer = owner(fromOwn ? edge.to : edge.from)?.root;
    if (peer === undefined || peer === project.root || inside(peer) || dependsOn.has(peer) || usedBy.has(peer)) continue;
    changes.set(peer, (changes.get(peer) ?? 0) + 1);
  }

  const omitted: NonNullable<ProjectDetail["omitted"]> = {};
  const capped = <T>(section: keyof NonNullable<ProjectDetail["omitted"]>, rows: T[], cap = limit): T[] => {
    if (rows.length > cap) omitted[section] = rows.length - cap;
    return rows.slice(0, cap);
  };
  const links = (section: "dependsOn" | "usedBy", map: Links): ProjectLink[] => capped(section, [...map]
    .map(([root, entry]): ProjectLink => ({
      name: nameOf.get(root) ?? root,
      root,
      imports: entry.imports,
      examples: [...entry.examples],
      ...(entry.services.size > 0 ? { services: [...entry.services].sort() } : {}),
    }))
    .sort((a, b) => b.imports - a.imports || a.root.localeCompare(b.root)));

  const within = (end: string | undefined): boolean => end !== undefined && (ownIds.has(end) || noteCovers(project.root, end));
  const notes = input.notes
    .filter((note) => within(note.from) || within(note.to) || (project.root === "." && !note.from.includes("/")))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const detail: ProjectDetail = {
    ok: true,
    name: project.name,
    root: project.root,
    kind: project.kind,
    ...(project.declared ? { declared: true as const } : {}),
    files: own.length,
    languages: [...languages].map(([lang, files]) => ({ lang, files })).sort((a, b) => b.files - a.files || a.lang.localeCompare(b.lang)).slice(0, 8),
    subprojects: capped("subprojects", [...nested]
      .map(([root, files]) => ({ name: nameOf.get(root) ?? root, root, files }))
      .sort((a, b) => b.files - a.files || a.root.localeCompare(b.root))),
    keyFiles: own
      .filter((node) => node.inDegree > 0 && !isDocLang(node.lang))
      .sort((a, b) => b.inDegree - a.inDegree || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((node) => ({ path: node.id, dependents: node.inDegree })),
    entryPoints: own
      .filter((node) => importing.has(node.id) && !importers.has(node.id) && !isDocLang(node.lang) && !NON_CODE.has(node.lang) && !isTestPath(node.id))
      .sort((a, b) => b.outDegree - a.outDegree || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((node) => node.id),
    dependsOn: links("dependsOn", dependsOn),
    usedBy: links("usedBy", usedBy),
    changesWith: capped("changesWith", [...changes]
      .map(([root, filePairs]) => ({ name: nameOf.get(root) ?? root, root, filePairs }))
      .sort((a, b) => b.filePairs - a.filePairs || a.root.localeCompare(b.root))),
    notes: capped("notes", notes, MAX_NOTES).map((note) => ({
      id: note.id,
      from: note.from,
      ...(note.to ? { to: note.to } : {}),
      ...(note.title ? { title: note.title } : {}),
      ...(note.category ? { category: note.category } : {}),
      note: note.note,
    })),
  };
  return Object.keys(omitted).length > 0 ? { ...detail, omitted } : detail;
}
