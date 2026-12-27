/* The `diagram` fence: an architecture drawing as data, laid out for the space it is given.
 *
 * Mermaid draws many kinds of diagram and has no say in how wide they come out: thirty boxes are 1,900
 * pixels across, whether the chat is 400 wide or a slide is 1,280. This is for the one drawing asked
 * for most, "what are the parts and how do they talk", which is also the one that grows. Parts sit in
 * bands, and a band that is too full for the width takes another row, so the text stays its own size.
 *
 * Read leniently, reported by name. A model that writes `edges`, `source` or "api -> db: SQL" is
 * understood; a link to a part that does not exist is an error that lists the parts there are.
 * Pure parsing, no DOM and no vscode, like chart-spec.ts.
 */

export const DIAGRAM_KINDS = [
  "service", "browser", "mobile", "person", "database", "cache", "queue", "storage", "cloud", "function", "model", "file", "security", "schedule", "external", "tool",
] as const;
export type DiagramKind = (typeof DIAGRAM_KINDS)[number];

export const MAX_DIAGRAM_NODES = 60;
export const MAX_DIAGRAM_LINKS = 120;

export interface DiagramNode { id: string; label: string; detail?: string; kind?: DiagramKind; group?: string; highlight: boolean }
export interface DiagramLink { from: string; to: string; label?: string; dashed: boolean; both: boolean; step?: number; highlight: boolean }
export interface DiagramGroup { id: string; label: string }
export type DiagramDirection = "down" | "right" | "auto";

export interface DiagramSpec {
  title?: string;
  subtitle?: string;
  direction: DiagramDirection;
  groups: DiagramGroup[];
  nodes: DiagramNode[];
  links: DiagramLink[];
}

export type DiagramParse = { ok: true; spec: DiagramSpec; warnings: string[] } | { ok: false; error: string };

/** What models call the kinds, and the products they name instead of one. */
const ALSO: ReadonlyArray<readonly [DiagramKind, RegExp]> = [
  ["database", /^(db|sql|rdbms|datastore|data|postgres(ql)?|mysql|sqlite|mongo(db)?|dynamo(db)?|warehouse|index|vector)/],
  ["cache", /^(redis|memcache|cdn|memory)/],
  ["queue", /^(kafka|rabbit|sqs|topic|bus|broker|stream|events?|pubsub|message)/],
  ["storage", /^(s3|bucket|blob|disk|volume|object|files)/],
  ["person", /^(user|actor|people|customer|admin|team|human)/],
  ["browser", /^(web|frontend|front-end|ui|client|page|site|spa)/],
  ["mobile", /^(phone|ios|android|app$)/],
  ["function", /^(lambda|serverless|worker|script|code)/],
  ["model", /^(llm|ai|ml|agent|embedding)/],
  ["security", /^(auth|identity|iam|firewall|gateway-auth|secret|vault|lock)/],
  ["schedule", /^(cron|timer|scheduler|job|clock)/],
  ["external", /^(third|vendor|api-external|saas|partner|internet)/],
  ["cloud", /^(aws|gcp|azure|network|vpc)/],
  ["file", /^(document|doc|config|report)/],
  ["tool", /^(cli|command|terminal|build)/],
  ["service", /^(api|server|backend|microservice|gateway|process|module|component|package|container|pod|system)/],
];

function kindOf(value: unknown): DiagramKind | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim().toLowerCase();
  return DIAGRAM_KINDS.find((kind) => kind === name) ?? ALSO.find(([, also]) => also.test(name))?.[0];
}

const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined);
const words = (value: unknown, max: number): string | undefined => (typeof value === "string" && value.trim() ? value.trim().replace(/\s+/g, " ").slice(0, max) : typeof value === "number" ? String(value) : undefined);

function first(input: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) if (input[name] !== undefined && input[name] !== null) return input[name];
  return undefined;
}

/** Whether a source is this kind of diagram and not Mermaid, which never starts with a brace. */
export const isDiagramSpec = (source: string): boolean => source.trimStart().startsWith("{");

const WRITTEN_LINK = /^\s*(.+?)\s*(<->|<-->|-\.->|-->|->|=>|→)\s*(.+?)\s*(?::\s*(.+))?$/;

function readLink(value: unknown): { from: string; to: string; more: Record<string, unknown> } | undefined {
  if (typeof value === "string") {
    const parts = WRITTEN_LINK.exec(value);
    return parts ? { from: parts[1]!, to: parts[3]!, more: { label: parts[4], both: parts[2]!.startsWith("<"), dashed: parts[2] === "-.->" } } : undefined;
  }
  if (Array.isArray(value)) {
    const [from, to, label] = value;
    return words(from, 200) && words(to, 200) ? { from: words(from, 200)!, to: words(to, 200)!, more: { label } } : undefined;
  }
  const given = record(value);
  const from = given && words(first(given, "from", "source", "start"), 200);
  const to = given && words(first(given, "to", "target", "end"), 200);
  return given && from && to ? { from, to, more: given } : undefined;
}

const FIELDS = new Set(["title", "subtitle", "direction", "groups", "layers", "bands", "nodes", "parts", "boxes", "components", "links", "edges", "connections", "arrows", "type"]);

/** Parse the text of a ```diagram block. */
export function parseDiagramSpec(source: string): DiagramParse {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    return { ok: false, error: `A diagram block must be JSON (double-quoted keys and strings, no comments or trailing commas): ${error instanceof Error ? error.message : String(error)}` };
  }
  const input = record(raw);
  if (!input) return { ok: false, error: "A diagram block must be one JSON object with `nodes` and `links`." };
  const warnings = Object.keys(input).filter((key) => !FIELDS.has(key)).slice(0, 5).map((key) => `\`${key}\` is not a diagram field and was ignored.`);

  const groups: DiagramGroup[] = [];
  const addGroup = (id: string, label = id): void => { if (!groups.some((group) => group.id === id)) groups.push({ id, label }); };
  const nodes: DiagramNode[] = [];
  const addNode = (value: unknown, inside?: string): string | undefined => {
    const given = typeof value === "string" ? { label: value } : record(value);
    const label = given && words(first(given, "label", "name", "title", "id"), 80);
    if (!given || !label) return "Every node needs a `label`.";
    const id = words(first(given, "id", "key"), 80) ?? label;
    if (nodes.some((node) => node.id === id)) return `Two nodes are called "${id}". Give each its own \`id\`.`;
    const wanted = first(given, "kind", "type", "icon");
    const kind = kindOf(wanted);
    if (wanted !== undefined && !kind) warnings.push(`"${String(wanted)}" is not a kind of node, so "${label}" has no icon. The kinds are: ${DIAGRAM_KINDS.join(", ")}.`);
    const detail = words(first(given, "detail", "description", "note", "tech", "subtitle"), 120);
    const group = inside ?? words(first(given, "group", "layer", "band"), 80);
    nodes.push({ id, label, ...(detail ? { detail } : {}), ...(kind ? { kind } : {}), ...(group ? { group } : {}), highlight: given["highlight"] === true || given["emphasis"] === true });
    return undefined;
  };

  for (const value of (first(input, "groups", "layers", "bands") as unknown[] | undefined) ?? []) {
    const given = typeof value === "string" ? { label: value } : record(value);
    const label = given && words(first(given, "label", "name", "title", "id"), 80);
    if (!given || !label) return { ok: false, error: "Every group needs a `label`." };
    const id = words(given["id"], 80) ?? label;
    addGroup(id, label);
    // Written the other way round: the parts inside their group.
    for (const node of Array.isArray(given["nodes"]) ? given["nodes"] : []) {
      if (typeof node === "string" && Array.isArray(input["nodes"])) continue;
      const problem = addNode(node, id);
      if (problem) return { ok: false, error: problem };
    }
  }
  const listed = first(input, "nodes", "parts", "boxes", "components");
  if (listed !== undefined && !Array.isArray(listed)) return { ok: false, error: "`nodes` must be a list." };
  for (const value of (listed as unknown[] | undefined) ?? []) {
    const problem = addNode(value);
    if (problem) return { ok: false, error: problem };
  }
  if (!nodes.length) return { ok: false, error: "The diagram has no `nodes`. Give each an `id`, a `label` and, where it helps, a `kind` and `group`." };
  if (nodes.length > MAX_DIAGRAM_NODES) return { ok: false, error: `${nodes.length} nodes is more than ${MAX_DIAGRAM_NODES}: nobody reads that as one picture. Draw an overview with one node per subsystem, and a diagram per subsystem.` };
  for (const node of nodes) {
    if (!node.group) continue;
    const known = groups.find((group) => group.id === node.group || group.label === node.group);
    if (known) node.group = known.id; else addGroup(node.group);
  }

  const find = (name: string): string | undefined => (nodes.find((node) => node.id === name) ?? nodes.find((node) => node.label.toLowerCase() === name.toLowerCase() || node.id.toLowerCase() === name.toLowerCase()))?.id;
  const links: DiagramLink[] = [];
  for (const [index, value] of ((first(input, "links", "edges", "connections", "arrows") as unknown[] | undefined) ?? []).entries()) {
    const read = readLink(value);
    if (!read) return { ok: false, error: `Link ${index + 1} needs \`from\` and \`to\`: {"from": "api", "to": "db", "label": "SQL"}.` };
    const [from, to] = [find(read.from), find(read.to)];
    if (!from || !to) return { ok: false, error: `Link ${index + 1} names "${from ? read.to : read.from}", which is not a node. The nodes are: ${nodes.map((node) => node.id).join(", ")}.` };
    if (from === to) { warnings.push(`The link from "${from}" to itself was left out. Say it in the node's \`detail\`.`); continue; }
    const { more } = read;
    const label = words(first(more, "label", "text", "name"), 60);
    const how = String(first(more, "kind", "style", "type") ?? "").toLowerCase();
    const step = Number(more["step"]);
    links.push({
      from, to, ...(label ? { label } : {}),
      dashed: more["dashed"] === true || more["async"] === true || /async|event|dash|dotted|optional/.test(how),
      both: more["both"] === true || more["bidirectional"] === true,
      ...(Number.isInteger(step) && step > 0 && step < 100 ? { step } : {}),
      highlight: more["highlight"] === true,
    });
  }
  if (links.length > MAX_DIAGRAM_LINKS) return { ok: false, error: `${links.length} links is more than ${MAX_DIAGRAM_LINKS}. Keep the ones that explain the design.` };
  const alone = nodes.filter((node) => !links.some((link) => link.from === node.id || link.to === node.id));
  if (links.length && alone.length) warnings.push(`${alone.length === 1 ? "Nothing links to" : `${alone.length} nodes have no links, such as`} "${alone[0]!.label}".`);
  if (nodes.length > 6 && links.length > nodes.length * 2) warnings.push(`${links.length} links between ${nodes.length} nodes will look tangled. Keep the ones that carry the point, or link groups through one node.`);

  const direction = String(input["direction"] ?? "auto").toLowerCase();
  const title = words(input["title"], 200);
  const subtitle = words(input["subtitle"], 200);
  return {
    ok: true, warnings,
    spec: {
      ...(title ? { title } : {}), ...(subtitle ? { subtitle } : {}),
      direction: /^(right|lr|left-right|horizontal)/.test(direction) ? "right" : /^(down|tb|td|top|vertical)/.test(direction) ? "down" : "auto",
      groups: groups.filter((group) => nodes.some((node) => node.group === group.id)), nodes, links,
    },
  };
}

/** What a diagram is, in a sentence, for its accessible label and for a tool result. */
export function describeDiagram({ title, nodes, links, groups }: DiagramSpec): string {
  const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;
  return [title ? `Diagram: ${title}` : "Diagram", count(nodes.length, "part"), count(links.length, "link"), ...(groups.length ? [count(groups.length, "group")] : [])].join(", ");
}
