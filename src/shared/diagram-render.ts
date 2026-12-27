/* Draws a parsed `diagram` (diagram-spec.ts) as SVG markup: a string in, a string out, like the charts.
 *
 * A part is a quiet box with its name, a line of detail and an icon for what it is. Colour goes on the
 * icons, by kind, and on what the author singled out; boxes in eight colours look busy before anything
 * is said. Words on links are placed where they are free of boxes and of each other.
 */
import { esc, round } from "./chart-frame.js";
import { describeDiagram, type DiagramKind, type DiagramLink, type DiagramSpec } from "./diagram-spec.js";
import { layOutDiagram, type DiagramLayout, type Point } from "./diagram-layout.js";
import { INK, categorical, mix, type DiagramInk, type DiagramTheme } from "./diagram-theme.js";

export interface DiagramRenderOptions {
  theme?: DiagramTheme;
  /** The room there is. The drawing is laid out for it, and is as tall as it needs to be. */
  width?: number;
  /** With a height too, whichever way of laying it out fills the space best is used. */
  height?: number;
  ink?: Partial<DiagramInk>;
  /** Colour of what is singled out. */
  accent?: string;
}

const MIN_WIDTH = 260;
const MAX_WIDTH = 1_400;
const NAME = 13;
const DETAIL = 11;
const NODE_MIN = 124;
const NODE_MAX = 208;
const ICON = 16;

/** Line icons on a 16 by 16 grid. */
const ICONS: Record<DiagramKind, string> = {
  service: "M8 1.8l5.4 3.1v6.2L8 14.2l-5.4-3.1V4.9zM8 8l5.4-3.1M8 8v6.2M8 8L2.6 4.9",
  browser: "M1.8 3h12.4v10H1.8zM1.8 6h12.4M4 4.5h.01M6 4.5h.01",
  mobile: "M4.5 1.5h7v13h-7zM7.2 12.4h1.6",
  person: "M8 7.6a2.8 2.8 0 100-5.6 2.8 2.8 0 000 5.6zM2.8 14c.4-2.7 2.5-4.2 5.2-4.2s4.8 1.5 5.2 4.2",
  database: "M2.8 3.9c0-1.1 2.3-2 5.2-2s5.2.9 5.2 2-2.3 2-5.2 2-5.2-.9-5.2-2zM2.8 3.9v8.2c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2V3.9M2.8 8c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2",
  cache: "M8.8 1.5L3.2 9h4.3l-.6 5.5L12.8 7H8.4z",
  queue: "M1.8 4.5h3.4v7H1.8zM6.3 4.5h3.4v7H6.3zM10.8 4.5h3.4v7h-3.4z",
  storage: "M2 3.5h12l-1.4 9.7c-.1.5-.5.8-1 .8H4.400c-.5 0-.9-.3-1-.8zM2.400 6.500h11.200",
  cloud: "M4.600 12.700a3 3 0 01-.3-6 4 4 0 017.700 1 2.600 2.600 0 01-.3 5z",
  function: "M4 13.500c2 0 2.200-1.200 2.600-3.500l1-5.500c.300-1.700 1-2.500 2.700-2.500M4.800 7h5M10.500 9.500l3 4M13.500 9.500l-3 4",
  model: "M8 1.800l1.500 4.700L14.200 8l-4.700 1.500L8 14.200l-1.500-4.700L1.800 8l4.700-1.500z",
  file: "M3.500 1.800h6l3 3v9.400h-9zM9.500 1.800v3h3M5.800 8h4.400M5.800 10.800h4.400",
  security: "M8 1.700l5.300 2v4c0 3.200-2.200 5.500-5.300 6.600C4.900 13.200 2.700 10.900 2.700 7.700v-4zM5.700 8l1.700 1.700L10.500 6.500",
  schedule: "M8 14.200A6.200 6.200 0 108 1.800a6.200 6.200 0 000 12.400zM8 4.500V8l2.400 1.600",
  external: "M8 14.200A6.200 6.200 0 108 1.800a6.200 6.200 0 000 12.400zM1.800 8h12.400M8 1.800c1.700 1.700 2.500 3.800 2.500 6.200S9.700 12.500 8 14.200C6.300 12.500 5.500 10.400 5.500 8S6.300 3.500 8 1.800z",
  tool: "M1.800 3h12.400v10H1.800zM4.300 6l2.200 2-2.200 2M8 10.300h3.500",
};

/** Which colour a kind has. Kinds that are seldom in one drawing together share. */
const HUES: Record<DiagramKind, number> = {
  service: 0, function: 0, tool: 0, database: 2, storage: 2, file: 2, cache: 3, queue: 3, schedule: 3,
  browser: 6, mobile: 6, person: 6, model: 4, security: 1, cloud: 7, external: 7,
};

const nameWidth = (text: string): number => text.length * NAME * 0.555;
const detailWidth = (text: string): number => text.length * DETAIL * 0.54;

/** A text in lines of at most `room` pixels. What does not fit in `most` lines ends in an ellipsis. */
export function wrapWords(text: string, room: number, width: (text: string) => number, most: number): string[] {
  const lines: string[] = [];
  let line = "";
  const longest = Math.max(3, Math.floor(room / width("n")));
  for (const word of text.split(" ").flatMap((each) => (width(each) <= room ? [each] : each.match(new RegExp(`.{1,${longest}}`, "g")) ?? [each]))) {
    if (line && width(`${line} ${word}`) > room) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  if (lines.length <= most) return lines;
  const last = lines[most - 1]!;
  return [...lines.slice(0, most - 1), `${last.slice(0, Math.max(1, Math.min(last.length, longest - 1)))}…`];
}

interface Written { name: string[]; detail: string[]; height: number }
interface Box { x: number; y: number; w: number; h: number }
const touching = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** A line through points with its corners rounded. */
function path(points: ReadonlyArray<{ x: number; y: number }>): string {
  const kept = points.filter((point, index) => index === 0 || Math.abs(point.x - points[index - 1]!.x) > 0.3 || Math.abs(point.y - points[index - 1]!.y) > 0.3);
  let out = `M${round(kept[0]!.x)} ${round(kept[0]!.y)}`;
  for (let index = 1; index < kept.length; index++) {
    const [before, here, after] = [kept[index - 1]!, kept[index]!, kept[index + 1]];
    if (!after) { out += ` L${round(here.x)} ${round(here.y)}`; break; }
    const [into, out_] = [Math.hypot(here.x - before.x, here.y - before.y), Math.hypot(after.x - here.x, after.y - here.y)];
    const turn = Math.min(7, into / 2, out_ / 2);
    const [p, q] = [{ x: here.x - ((here.x - before.x) / into) * turn, y: here.y - ((here.y - before.y) / into) * turn }, { x: here.x + ((after.x - here.x) / out_) * turn, y: here.y + ((after.y - here.y) / out_) * turn }];
    out += ` L${round(p.x)} ${round(p.y)} Q${round(here.x)} ${round(here.y)} ${round(q.x)} ${round(q.y)}`;
  }
  return out;
}

function arrow(from: { x: number; y: number }, tip: { x: number; y: number }, colour: string): string {
  const length = Math.hypot(tip.x - from.x, tip.y - from.y) || 1;
  const [dx, dy] = [(tip.x - from.x) / length, (tip.y - from.y) / length];
  const at = (back: number, side: number): string => `${round(tip.x - dx * back - dy * side)} ${round(tip.y - dy * back + dx * side)}`;
  return `<path d="M${at(0, 0)} L${at(8, 4.2)} L${at(8, -4.2)} Z" fill="${colour}"/>`;
}

interface Drawing { layout: DiagramLayout; right: boolean; width: number; height: number; written: Map<string, Written>; nodeWidth: number }

/** `tight` puts the parts of a drawing that reads to the right as close as their words allow. */
function arrange(spec: DiagramSpec, room: number, right: boolean, margin = 14, tight = false): Drawing {
  const longest = Math.max(...spec.nodes.map((node) => Math.max(...node.label.split(" ").map(nameWidth))));
  const icons = spec.nodes.some((node) => node.kind);
  const beside = 22 + (icons ? ICON + 8 : 0);
  const wants = Math.max(...spec.nodes.map((node) => Math.max(nameWidth(node.label), Math.min(150, detailWidth(node.detail ?? ""))))) + beside;
  const least = Math.min(NODE_MAX, Math.max(NODE_MIN, longest + beside));
  const grouped = spec.groups.length > 0;
  // Words or a number on a link between neighbours have only the gap between them to stand in.
  const wordy = spec.links.filter((link) => (link.label || link.step) && spec.nodes.find((node) => node.id === link.from)!.group === spec.nodes.find((node) => node.id === link.to)!.group && grouped);
  const gap = right ? 22 : Math.max(30, Math.min(84, ...(room < 480 ? [58] : []), Math.max(0, ...wordy.map((link) => detailWidth(link.label ?? "") + (link.step ? 34 : 14)))));
  const frame = grouped || margin > 14 ? margin * 2 : 0;
  let nodeWidth = tight ? least : Math.min(NODE_MAX, Math.max(least, wants));
  if (!right) {
    // As many beside each other as the fullest rank wants, if they fit at their least width.
    const full = Math.max(1, ...spec.groups.map((group) => spec.nodes.filter((node) => node.group === group.id).length), spec.groups.length ? 1 : Math.min(5, Math.ceil(Math.sqrt(spec.nodes.length))));
    const columns = Math.max(1, Math.min(full, Math.floor((room - frame + gap) / (least + gap))));
    nodeWidth = Math.max(Math.min(least, room - frame), Math.min(nodeWidth, (room - frame - gap * (columns - 1)) / columns));
  }
  const inner = nodeWidth - beside;
  const written = new Map(spec.nodes.map((node): [string, Written] => {
    const name = wrapWords(node.label, inner, nameWidth, 3);
    const detail = node.detail ? wrapWords(node.detail, inner, detailWidth, 3) : [];
    return [node.id, { name, detail, height: Math.max(38, 20 + name.length * 16 + detail.length * 14 + (detail.length ? 2 : 0)) }];
  }));
  const labels = spec.links.filter((link) => link.label);
  const words = Math.min(130, Math.max(0, ...labels.map((link) => detailWidth(link.label!)))) + (labels.length ? (tight ? 8 : 26) : 0);
  const tallest = Math.max(...[...written.values()].map((each) => each.height));
  const layout: DiagramLayout = layOutDiagram(spec, {
    size: (id) => (right ? { across: tallest, along: nodeWidth } : { across: nodeWidth, along: written.get(id)!.height }),
    room: right ? Infinity : room, gap,
    channel: right ? Math.max(46, words + 14) : 38,
    sides: right ? [grouped ? Math.max(28, margin + 12) : frame / 2, frame / 2] : [frame / 2, frame / 2],
    head: grouped ? (right ? 14 : 26) : 0,
    tail: grouped ? 14 : 0,
    labelled: (link) => (link.label && !right ? 17 : 0),
  });
  // Links that go round the outside need a margin to do it in.
  if (margin === 14 && layout.outer > (grouped ? 1 : 0)) return arrange(spec, room, right, Math.min(44, 12 + layout.outer * 8), tight);
  return { layout, right, width: right ? layout.along : layout.across, height: right ? layout.across : layout.along, written, nodeWidth };
}

/** How much smaller a drawing has to be made to fit. */
const fit = (drawing: Drawing, width: number, height?: number): number => Math.min(1, width / drawing.width, height ? height / drawing.height : 1);

/** The diagram as an SVG document string. */
export function renderDiagramSvg(spec: DiagramSpec, options: DiagramRenderOptions = {}): string {
  const theme = options.theme ?? "dark";
  const ink: DiagramInk = { ...INK[theme], ...options.ink };
  const accent = options.accent ?? (theme === "dark" ? "#9085e9" : "#6d4fd8");
  const width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(options.width ?? 560)));
  const parts: string[] = [];

  let top = 0;
  if (spec.title) { top += 20; parts.push(`<text x="0" y="${top}" font-size="14" font-weight="600" fill="${ink.text}">${esc(wrapWords(spec.title, width, (text) => text.length * 7.6, 1)[0]!)}</text>`); }
  if (spec.subtitle) { top += 17; parts.push(`<text x="0" y="${top}" font-size="12" fill="${ink.muted}">${esc(wrapWords(spec.subtitle, width, (text) => text.length * 6.6, 1)[0]!)}</text>`); }
  if (top) top += 14;
  const legend = spec.links.some((link) => link.dashed) && spec.links.some((link) => !link.dashed);
  const room = options.height ? options.height - top - (legend ? 24 : 0) : undefined;

  const sideways = (): Drawing => {
    const easy = arrange(spec, width, true);
    if (fit(easy, width, room) > 0.98) return easy;
    const tight = arrange(spec, width, true, 14, true);
    return fit(tight, width, room) > fit(easy, width, room) + 0.02 ? tight : easy;
  };
  let drawing: Drawing;
  if (spec.direction !== "auto") {
    drawing = spec.direction === "right" ? sideways() : arrange(spec, width, false);
    // Reading to the right was asked for, and there is no room to. Down is better than half size.
    if (drawing.right && fit(drawing, width) < 0.75) drawing = arrange(spec, width, false);
  } else {
    const [down, right] = [arrange(spec, width, false), sideways()];
    const [a, b] = [fit(down, width, room), fit(right, width, room)];
    // In a space much wider than it is tall, reading along it looks better than a column in the middle.
    const lean = options.height && width > options.height * 1.6 ? 0.12 : -0.02;
    drawing = b > a - lean || (b > 0.98 && a > 0.98 && right.height < down.height * 0.6) ? right : down;
  }
  const { layout, right, written, nodeWidth } = drawing;
  const left = Math.max(0, (width - drawing.width) / 2);
  const at = ({ across, along }: Point): { x: number; y: number } => (right ? { x: left + along, y: top + across } : { x: left + across, y: top + along });

  const areas: string[] = [];
  const area = mix(ink.axis, ink.surface, theme === "dark" ? 0.13 : 0.1);
  for (const group of layout.groups) {
    const [from, to] = [at(group.from), at(group.to)];
    const label = spec.groups.find((each) => each.id === group.id)!.label;
    parts.push(`<rect x="${round(from.x + 0.5)}" y="${round(from.y + 0.5)}" width="${round(to.x - from.x - 1)}" height="${round(to.y - from.y - 1)}" rx="8" fill="${area}" stroke="${mix(ink.axis, ink.surface, 0.42)}" stroke-width="1"/>`);
    areas.push(`<text x="${round(from.x + 12)}" y="${round(from.y + 18)}" font-size="${DETAIL}" font-weight="600" fill="${ink.muted}" stroke="${area}" stroke-width="5" stroke-linejoin="round" paint-order="stroke">${esc(label)}</text>`);
  }

  const taken: Box[] = layout.nodes.map((node) => { const { x, y } = at(node.at); return right ? { x, y, w: node.along, h: node.across } : { x, y, w: node.across, h: node.along }; });
  taken.push(...layout.groups.map((group) => { const { x, y } = at(group.from); return { x, y: y + 4, w: detailWidth(spec.groups.find((each) => each.id === group.id)!.label) + 18, h: 18 }; }));
  const lines: Array<{ link: DiagramLink; points: Array<{ x: number; y: number }> }> = [];
  for (const { link, points } of layout.links) {
    const seen = points.map(at);
    const colour = link.highlight ? accent : ink.muted;
    lines.push({ link, points: seen });
    const tip = `${spec.nodes.find((node) => node.id === link.from)!.label} ${link.both ? "↔" : "→"} ${spec.nodes.find((node) => node.id === link.to)!.label}${link.label ? `: ${link.label}` : ""}`;
    parts.push(`<path d="${path(seen)}" fill="none" stroke="${colour}" stroke-width="${link.highlight ? 2 : 1.4}"${link.dashed ? ' stroke-dasharray="5 4"' : ""}><title>${esc(tip)}</title></path>`);
    parts.push(arrow(seen.at(-2)!, seen.at(-1)!, colour));
    if (link.both) parts.push(arrow(seen[1]!, seen[0]!, colour));
  }
  // Over the links: one that comes in at the top passes behind the name.
  parts.push(...areas);

  for (const [index, placed] of layout.nodes.entries()) {
    const node = spec.nodes.find((each) => each.id === placed.id)!;
    const { x, y, w, h } = taken[index]!;
    const said = written.get(node.id)!;
    const hue = node.kind && categorical(theme, HUES[node.kind]);
    parts.push(`<g><title>${esc(node.detail ? `${node.label}\n${node.detail}` : node.label)}</title>`);
    parts.push(`<rect x="${round(x + 0.5)}" y="${round(y + 0.5)}" width="${round(w - 1)}" height="${round(h - 1)}" rx="7" fill="${node.highlight ? mix(accent, ink.surface, 0.16) : mix(ink.axis, ink.surface, theme === "dark" ? 0.28 : 0.04)}" stroke="${node.highlight ? accent : mix(ink.axis, ink.surface, 0.8)}" stroke-width="${node.highlight ? 1.6 : 1}"/>`);
    let line = y + (h - (said.name.length * 16 + said.detail.length * 14 + (said.detail.length ? 2 : 0))) / 2 + 12.5;
    if (hue) parts.push(`<path transform="translate(${round(x + 11)} ${round(line - 12.5)})" d="${ICONS[node.kind!]}" fill="none" stroke="${hue}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>`);
    const text = x + 11 + (spec.nodes.some((each) => each.kind) ? ICON + 8 : 0);
    for (const name of said.name) { parts.push(`<text x="${round(text)}" y="${round(line)}" font-size="${NAME}" font-weight="600" fill="${ink.text}">${esc(name)}</text>`); line += 16; }
    line += 1;
    for (const detail of said.detail) { parts.push(`<text x="${round(text)}" y="${round(line)}" font-size="${DETAIL}" fill="${ink.muted}">${esc(detail)}</text>`); line += 14; }
    parts.push("</g>");
  }

  // The step numbers first, since they have one place each and a word can move.
  for (const { link, points } of lines) {
    if (!link.step) continue;
    const [a, b] = [points[0]!, points[1]!];
    const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const off = Math.min(12, length / 2);
    const [x, y] = [a.x + ((b.x - a.x) / length) * off, a.y + ((b.y - a.y) / length) * off];
    taken.push({ x: x - 9, y: y - 9, w: 18, h: 18 });
    parts.push(`<circle cx="${round(x)}" cy="${round(y)}" r="8.5" fill="${link.highlight ? accent : ink.secondary}" stroke="${ink.surface}" stroke-width="2"/><text x="${round(x)}" y="${round(y + 3.6)}" font-size="${link.step > 9 ? 9 : 10.5}" font-weight="600" fill="${ink.surface}" text-anchor="middle">${link.step}</text>`);
  }
  for (const { link, points } of lines) if (link.label) parts.push(writeOn(link.label, points, taken, { ink, right, room: nodeWidth, edge: width }));

  let height = top + drawing.height;
  if (legend) {
    height += 22;
    parts.push(`<path d="M0 ${round(height - 4)} H22" stroke="${ink.muted}" stroke-width="1.4" stroke-dasharray="5 4"/><text x="29" y="${round(height)}" font-size="${DETAIL}" fill="${ink.muted}">Dashed: in the background, nothing waits for it</text>`);
    height += 4;
  }
  const wide = Math.max(width, drawing.width);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${round(wide)} ${round(height)}" width="${round(wide)}" height="${round(height)}" role="img" aria-label="${esc(describeDiagram(spec))}" font-family="inherit" font-size="${NAME}">${parts.join("")}</svg>`;
}

/** A link's words, at the first of its good places that is free. */
function writeOn(label: string, points: ReadonlyArray<{ x: number; y: number }>, taken: Box[], { ink, right, room, edge }: { ink: DiagramInk; right: boolean; room: number; edge: number }): string {
  const lines = wrapWords(label, Math.max(84, room * 0.8), detailWidth, 2);
  const w = Math.max(...lines.map(detailWidth)) + 4;
  const h = lines.length * 13;
  const stretches = points.slice(1).map((to, index) => ({ from: points[index]!, to })).map(({ from, to }) => ({ from, to, flat: Math.abs(from.y - to.y) < 0.5, length: Math.hypot(to.x - from.x, to.y - from.y) }));
  const places: Box[] = [];
  const flat = stretches.filter((each) => each.flat).sort((a, b) => b.length - a.length);
  // Nearest to where it leads, which is what tells two branches apart.
  const steep = stretches.filter((each) => !each.flat && each.length > 12).reverse();
  // On a line that runs sideways, a word sits in it (reading down) or on top of it (reading right).
  for (const { from, to, length } of flat) {
    if (length < w * (right ? 0.7 : 1) + (right ? 10 : 2)) continue;
    for (const share of [0.5, 0.35, 0.65, 0.22, 0.78]) places.push({ x: from.x + (to.x - from.x) * share - w / 2, y: right ? from.y - h - 3 : from.y - h / 2, w, h });
  }
  for (const { from, to } of steep) {
    for (const share of [0.5, 0.3, 0.7]) {
      const y = from.y + (to.y - from.y) * share - h / 2;
      places.push({ x: from.x + 7, y, w, h }, { x: from.x - w - 7, y, w, h });
    }
  }
  // The larger distance clears a step number on the same line.
  for (const off of [3, 10]) for (const { from, to } of flat) places.push({ x: (from.x + to.x) / 2 - w / 2, y: from.y - h - off, w, h }, { x: (from.x + to.x) / 2 - w / 2, y: from.y + off, w, h });
  const inside = (box: Box): boolean => box.x >= 0 && box.x + box.w <= edge;
  const box = places.find((place) => inside(place) && !taken.some((other) => touching(other, place))) ?? places.find(inside) ?? places[0]!;
  taken.push(box);
  return lines.map((line, index) => `<text x="${round(box.x + w / 2)}" y="${round(box.y + 10 + index * 13)}" font-size="${DETAIL}" fill="${ink.secondary}" text-anchor="middle" stroke="${ink.surface}" stroke-width="4" stroke-linejoin="round" paint-order="stroke">${esc(line)}</text>`).join("");
}
