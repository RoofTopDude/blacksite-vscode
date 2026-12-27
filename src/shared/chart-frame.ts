/* The parts every chart shares: the sheet it is drawn on, its title and legend, its axes, and what is
 * written over the data (targets, shaded stretches, notes).
 *
 * chart-render.ts draws the shapes. Words that sit among them go through `write`, which moves a text
 * out of the way of one already there, since two labels on top of each other say nothing.
 */
import { axisLabels, formatNumber, linearAxis, logAxis, withUnit, type Axis } from "./chart-axis.js";
import { alongValue } from "./chart-extras.js";
import { categorical, mix, type DiagramInk, type DiagramTheme } from "./diagram-theme.js";
import type { ChartSpec } from "./chart-spec.js";

export const TEXT = 11;
const CHAR = 0.6;

export const esc = (value: unknown): string =>
  String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
export const textWidth = (value: string, size = TEXT): number => value.length * size * CHAR;
export const round = (value: number): number => Math.round(value * 100) / 100;

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(1, max - 1))}…` : value;
}

export type Range = [number, number];
interface Box { x: number; y: number; w: number; h: number }

export interface Frame {
  theme: DiagramTheme;
  ink: DiagramInk;
  width: number;
  parts: string[];
  height: number;
  /** The height the whole chart has to fill, when it is given a space instead of choosing one. */
  tall?: number;
  /** One of several small charts: no title, legend or names at the ends of lines. */
  small?: boolean;
  /** What this chart needs its axes to cover, for charts that are read against each other. */
  needs: { x?: Range; y?: Range };
  /** What the axes cover when that was settled for several charts together. */
  shared?: { x?: Range; y?: Range };
  written: Box[];
}

export interface Plot { left: number; top: number; width: number; height: number }

export const newFrame = (theme: DiagramTheme, ink: DiagramInk, width: number, more: Partial<Frame> = {}): Frame =>
  ({ theme, ink, width, parts: [], height: 300, needs: {}, written: [], ...more });

/** How tall the plot is: what is left of the space, or the height that suits a chat. */
export function plotHeight(frame: Frame, above: number, below: number, natural: number): number {
  return frame.tall ? Math.max(90, frame.tall - above - below) : frame.small ? Math.min(natural, 130) : natural;
}

// ── title and legend ───────────────────────────────────────────────────────────────────────

export interface LegendItem { label: string; colour: string; line?: boolean }

export const seriesLabel = (spec: ChartSpec, name: string): string => spec.names[name] ?? name;

export function legendItems(spec: ChartSpec, names: string[], theme: DiagramTheme, ink: DiagramInk): LegendItem[] {
  return names.map((name, index) => ({ label: seriesLabel(spec, name), colour: seriesColour(spec, name, index, theme, ink) }));
}

/** Title, subtitle and legend; returns the y where the plot may begin. */
export function drawHeader(frame: Frame, spec: ChartSpec, legend: LegendItem[]): number {
  if (frame.small) return 4;
  const { ink, width, parts } = frame;
  let y = 6;
  if (spec.title) {
    y += 14;
    parts.push(`<text x="0" y="${y}" font-size="14" font-weight="600" fill="${ink.text}">${esc(truncate(spec.title, Math.floor(width / 7.5)))}</text>`);
  }
  if (spec.subtitle) {
    y += 17;
    parts.push(`<text x="0" y="${y}" font-size="12" fill="${ink.muted}">${esc(truncate(spec.subtitle, Math.floor(width / 6.6)))}</text>`);
  }
  if (legend.length >= 2) {
    y += spec.title || spec.subtitle ? 21 : 14;
    let x = 0;
    for (const item of legend) {
      const label = truncate(item.label, 26);
      const itemWidth = 16 + textWidth(label, 12) + 14;
      if (x > 0 && x + itemWidth > width) { x = 0; y += 18; }
      parts.push(item.line
        ? `<rect x="${round(x)}" y="${y - 5}" width="10" height="2.5" rx="1" fill="${item.colour}"/>`
        : `<rect x="${round(x)}" y="${y - 9}" width="10" height="10" rx="2" fill="${item.colour}"/>`);
      parts.push(`<text x="${round(x + 15)}" y="${y}" font-size="12" fill="${ink.secondary}">${esc(label)}</text>`);
      x += itemWidth;
    }
    y += 6;
  }
  return y + 10;
}

export function wrap(frame: Frame, label: string): string {
  const { width, height, parts } = frame;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${round(width)} ${round(height)}" width="${round(width)}" height="${round(height)}" role="img" aria-label="${esc(label)}" font-family="inherit" font-size="${TEXT}">${parts.join("")}</svg>`;
}

/** A transparent hit area carrying hover text. */
export const hit = (x: number, y: number, w: number, h: number, tip: string): string =>
  `<rect x="${round(x)}" y="${round(y)}" width="${round(Math.max(0, w))}" height="${round(Math.max(0, h))}" fill="transparent"><title>${esc(tip)}</title></rect>`;

// ── which marks stand out ──────────────────────────────────────────────────────────────────

const quiet = (ink: DiagramInk): string => mix(ink.axis, ink.surface, 0.72);

function namesSeries(spec: ChartSpec, name: string): boolean {
  return spec.highlight.includes(name) || spec.highlight.includes(seriesLabel(spec, name));
}

/** A series' colour, or a quiet grey when the chart singles out others. */
export function seriesColour(spec: ChartSpec, name: string, index: number, theme: DiagramTheme, ink: DiagramInk): string {
  const alone = !spec.series && spec.y.length + spec.lineSeries.length <= 1;
  const own = alone && ink.accent ? ink.accent : categorical(theme, index);
  if (!spec.highlight.length) return own;
  const all = [...(spec.order?.series ?? (spec.series ? spec.rows.map((row) => String(row[spec.series!] ?? "")) : [...spec.y, ...spec.lineSeries]))];
  return !all.some((each) => namesSeries(spec, each)) || namesSeries(spec, name) ? own : quiet(ink);
}

/** The colour of one bar, slice or box, by the category it stands for. */
export function categoryColour(spec: ChartSpec, categories: readonly string[], category: string, colour: string, ink: DiagramInk): string {
  if (!spec.highlight.some((name) => categories.includes(name))) return colour;
  return spec.highlight.includes(category) ? colour : quiet(ink);
}

// ── axes ───────────────────────────────────────────────────────────────────────────────────

const joined = (a: Range | undefined, b: Range): Range => (a ? [Math.min(a[0], b[0]), Math.max(a[1], b[1])] : b);

/** The value axis for data between `lo` and `hi`, with room for every target and placed note. */
export function valueAxis(frame: Frame, spec: ChartSpec, lo: number, hi: number, { fromZero = false, percent = false }: { fromZero?: boolean; percent?: boolean } = {}): Axis {
  if (percent) return linearAxis(0, 100);
  const levels = [
    ...spec.lines.filter((line) => line.axis === "y").map((line) => Number(line.at)),
    ...spec.bands.filter((band) => band.axis === "y").flatMap((band) => [Number(band.from), Number(band.to)]),
    ...spec.notes.map((note) => note.y).filter((y): y is number => y !== undefined),
    ...(spec.yMax !== undefined ? [spec.yMax] : []),
    ...(spec.yMin !== undefined && !fromZero ? [spec.yMin] : []),
  ];
  let range: Range = [Math.min(lo, ...levels), Math.max(hi, ...levels)];
  frame.needs.y = joined(frame.needs.y, range);
  range = frame.shared?.y ?? range;
  if (spec.log && !fromZero && range[1] > 0) return logAxis(range[0] > 0 ? range[0] : Math.min(1, range[1] / 10), range[1]);
  return linearAxis(range[0], range[1]);
}

export function alongRange(frame: Frame, lo: number, hi: number): Range {
  frame.needs.x = joined(frame.needs.x, [lo, hi]);
  return frame.shared?.x ?? [lo, hi];
}

export const axisLabelWidth = (axis: Axis, unit: string | undefined): number => Math.max(...axisLabels(axis, unit).map((label) => textWidth(label))) + 12;

export function drawValueAxisY(frame: Frame, plot: Plot, axis: Axis, y: (value: number) => number, unit: string | undefined, label: string | undefined): void {
  const { ink, parts } = frame;
  if (label) parts.push(`<text x="${round(plot.left - 4)}" y="${round(plot.top - 8)}" font-size="${TEXT}" fill="${ink.secondary}" text-anchor="start">${esc(label)}</text>`);
  const labels = axisLabels(axis, unit);
  for (const [index, tick] of axis.ticks.entries()) {
    const py = round(y(tick));
    parts.push(`<line x1="${round(plot.left)}" x2="${round(plot.left + plot.width)}" y1="${py}" y2="${py}" stroke="${tick === 0 ? ink.axis : ink.grid}" stroke-width="1"/>`);
    parts.push(`<text x="${round(plot.left - 6)}" y="${round(py + 3.5)}" font-size="${TEXT}" fill="${ink.muted}" text-anchor="end">${esc(labels[index]!)}</text>`);
  }
}

function axisTitle(frame: Frame, plot: Plot, baseline: number, label: string | undefined): void {
  if (label) frame.parts.push(`<text x="${round(plot.left + plot.width / 2)}" y="${round(baseline + 31)}" font-size="${TEXT}" fill="${frame.ink.secondary}" text-anchor="middle">${esc(label)}</text>`);
}

/** Names under a row of categories, as many as fit. */
export function categoryTicks(frame: Frame, plot: Plot, names: string[], centre: (index: number) => number, baseline: number, label?: string): void {
  const { ink, parts } = frame;
  const slot = plot.width / Math.max(1, names.length);
  const longest = Math.max(...names.map((name) => Math.min(name.length, 16))) * TEXT * CHAR + 6;
  const every = Math.max(1, Math.ceil(longest / slot));
  const max = Math.max(3, Math.floor((slot * every) / (TEXT * CHAR)) - 1);
  for (const [index, name] of names.entries()) {
    if (index % every !== 0) continue;
    parts.push(`<text x="${round(centre(index))}" y="${round(baseline + 15)}" font-size="${TEXT}" fill="${ink.muted}" text-anchor="middle">${esc(truncate(name, Math.min(16, max)))}<title>${esc(name)}</title></text>`);
  }
  axisTitle(frame, plot, baseline, label);
}

/** Labels at places along a continuous axis. One that would touch the last is left out. */
export function placedTicks(frame: Frame, plot: Plot, ticks: ReadonlyArray<{ x: number; label: string }>, baseline: number, { label, grid = false }: { label?: string; grid?: boolean } = {}): void {
  const { ink, parts, width } = frame;
  let free = -Infinity;
  for (const tick of ticks) {
    const x = round(tick.x);
    if (grid) parts.push(`<line x1="${x}" x2="${x}" y1="${round(plot.top)}" y2="${round(baseline)}" stroke="${ink.grid}" stroke-width="1"/>`);
    const half = textWidth(tick.label) / 2;
    const middle = Math.max(half, Math.min(width - half, x));
    if (middle - half < free + 8) continue;
    free = middle + half;
    if (!grid) parts.push(`<line x1="${x}" x2="${x}" y1="${round(baseline)}" y2="${round(baseline + 4)}" stroke="${ink.axis}" stroke-width="1"/>`);
    parts.push(`<text x="${round(middle)}" y="${round(baseline + 15)}" font-size="${TEXT}" fill="${ink.muted}" text-anchor="middle">${esc(tick.label)}</text>`);
  }
  axisTitle(frame, plot, baseline, label);
}

// ── over the data ──────────────────────────────────────────────────────────────────────────

const touching = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Marks a place as taken, so that nothing is written over it. */
export function taken(frame: Frame, x: number, y: number, w: number, h: number): void {
  frame.written.push({ x, y, w, h });
}

/**
 * Writes a text near `x`, `y` (its baseline), inside the plot and clear of everything written so far.
 * A rim in the colour of the surface keeps it readable where it crosses a line. Returns its baseline.
 */
export function write(frame: Frame, plot: Plot, text: string, x: number, y: number, { anchor = "middle", fill = frame.ink.secondary, size = TEXT, step = -1, orLeft = false }: { anchor?: "start" | "middle" | "end"; fill?: string; size?: number; step?: 1 | -1; orLeft?: boolean } = {}): number {
  const w = textWidth(text, size);
  const [low, high] = [plot.left + 2, Math.max(plot.left + 2, plot.left + plot.width - w - 2)];
  let left = Math.max(low, Math.min(high, anchor === "start" ? x : anchor === "end" ? x - w : x - w / 2));
  const boxAt = (baseline: number): Box => ({ x: left - 3, y: baseline - size, w: w + 6, h: size + 4 });
  const inside = (baseline: number): boolean => baseline - size >= plot.top - 6 && baseline <= plot.top + plot.height - 2;
  const free = (baseline: number): boolean => inside(baseline) && !frame.written.some((box) => touching(box, boxAt(baseline)));
  let at = Math.max(plot.top + size - 4, Math.min(plot.top + plot.height - 4, y));
  // The name of a level belongs on its line, so it moves along it before it moves off it.
  if (orLeft && !free(at)) {
    const given = left;
    const places = Array.from({ length: 24 }, (_, index) => high - ((high - low) * index) / 23);
    left = places.find((place) => { left = place; return free(at); }) ?? given;
  }
  for (let tries = 0; tries <= 12 && !free(at); tries++) {
    const off = Math.ceil((tries + 1) / 2) * (size + 4) * (tries % 2 ? -step : step);
    if (free(y + off)) { at = y + off; break; }
  }
  frame.written.push(boxAt(at));
  frame.parts.push(`<text x="${round(left)}" y="${round(at)}" font-size="${size}" fill="${fill}" ${rim(frame.ink)}>${esc(text)}</text>`);
  return at;
}

/** A rim in the colour of the surface, for a text that something may cross. */
export const rim = (ink: DiagramInk): string => `stroke="${ink.surface}" stroke-width="3" stroke-linejoin="round" paint-order="stroke"`;

/** Where things along the bottom are, for whatever kind of axis is there. */
export interface Along {
  /** The pixel of a value written in the spec, or undefined when it is not on the axis. */
  at: (value: string | number) => number | undefined;
  /** Half the width of a category, for a stretch that has to cover the bars at both of its ends. */
  half: number;
}

export function alongFor(spec: ChartSpec, categories: readonly string[], px: (index: number) => number, continuous: ((value: number) => number) | undefined, slot: number): Along {
  return {
    half: continuous ? 0 : slot / 2,
    at: (value) => {
      if (continuous) {
        const place = alongValue(value, spec.xKind);
        return place === undefined ? undefined : continuous(place);
      }
      const index = categories.indexOf(String(value));
      return index < 0 ? undefined : px(index);
    },
  };
}

/** Shaded stretches, drawn before the data so that they lie under it. */
export function drawBands(frame: Frame, plot: Plot, spec: ChartSpec, y: (value: number) => number, along?: Along): void {
  const clamp = (value: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, value));
  const { left, top, width, height } = plot;
  for (const band of spec.bands) {
    let box: Box | undefined;
    if (band.axis === "y") {
      const [a, b] = [y(Number(band.from)), y(Number(band.to))].map((value) => clamp(value, top, top + height)).sort((p, q) => p - q);
      box = { x: left, y: a!, w: width, h: b! - a! };
    } else if (along) {
      const [from, to] = [along.at(band.from), along.at(band.to)];
      if (from === undefined || to === undefined) continue;
      const [a, b] = [Math.min(from, to) - along.half, Math.max(from, to) + along.half].map((value) => clamp(value, left, left + width));
      box = { x: a!, y: top, w: b! - a!, h: height };
    }
    if (!box || box.w <= 0 || box.h <= 0) continue;
    frame.parts.push(`<rect x="${round(box.x)}" y="${round(box.y)}" width="${round(box.w)}" height="${round(box.h)}" fill="${frame.ink.muted}" fill-opacity="0.14">${band.label ? `<title>${esc(band.label)}</title>` : ""}</rect>`);
    if (band.label && !frame.small) {
      write(frame, plot, band.label, band.axis === "y" ? box.x + 6 : box.x + box.w / 2, box.y + 12, { anchor: band.axis === "y" ? "start" : "middle", fill: frame.ink.muted, step: 1 });
    }
  }
}

/** Targets and moments: a dashed line with its name, drawn over the data. */
export function drawLines(frame: Frame, plot: Plot, spec: ChartSpec, y: (value: number) => number, along?: Along): void {
  const { ink, parts } = frame;
  const { left, top, width, height } = plot;
  const dashed = `stroke="${ink.secondary}" stroke-width="1.5" stroke-dasharray="5 4"`;
  for (const line of spec.lines) {
    if (line.axis === "y") {
      const level = Number(line.at);
      const at = round(y(level));
      const value = withUnit(formatNumber(level), spec.unit);
      parts.push(`<line x1="${round(left)}" x2="${round(left + width)}" y1="${at}" y2="${at}" ${dashed}><title>${esc(`${line.label ? `${line.label}: ` : ""}${value}`)}</title></line>`);
      if (!frame.small) write(frame, plot, line.label ? `${line.label} ${value}` : value, left + width - 4, at - 5, { anchor: "end", orLeft: true });
      taken(frame, left, at - 1, width, 2);
      continue;
    }
    const at = along?.at(line.at);
    if (at === undefined || at < left - 1 || at > left + width + 1) continue;
    parts.push(`<line x1="${round(at)}" x2="${round(at)}" y1="${round(top)}" y2="${round(top + height)}" ${dashed}><title>${esc(line.label ?? line.at)}</title></line>`);
    const right = at < left + width * 0.7;
    if (line.label && !frame.small) write(frame, plot, line.label, right ? at + 5 : at - 5, top + 8, { anchor: right ? "start" : "end", step: 1 });
    taken(frame, at - 1, top, 2, height);
  }
}

/** Marks a drawn line as taken all along it, and not only at its points. */
export function takenAlong(frame: Frame, points: ReadonlyArray<{ x: number; top: number }>): void {
  for (const [index, to] of points.entries()) {
    const from = points[index - 1];
    if (!from) continue;
    const steps = Math.ceil(Math.hypot(to.x - from.x, to.top - from.top) / 7);
    for (let step = 1; step < steps; step++) taken(frame, from.x + ((to.x - from.x) * step) / steps - 1.5, from.top + ((to.top - from.top) * step) / steps - 1.5, 3, 3);
  }
}

/** Notes beside points, each tied to its point. `topAt` is where the data is at a place along x. */
export function drawNotes(frame: Frame, plot: Plot, spec: ChartSpec, y: (value: number) => number, along: Along, topAt: (value: string | number) => number | undefined): void {
  const { ink, parts } = frame;
  for (const note of frame.small ? [] : spec.notes) {
    const x = along.at(note.x);
    if (x === undefined || x < plot.left - 1 || x > plot.left + plot.width + 1) continue;
    const point = note.y !== undefined ? y(note.y) : topAt(note.x);
    if (point === undefined) continue;
    parts.push(`<circle cx="${round(x)}" cy="${round(point)}" r="4.5" fill="none" stroke="${ink.text}" stroke-width="1.5"/>`);
    const free = besidePoint(frame, plot, note.text, x, point);
    if (!free) { write(frame, plot, note.text, x, point - 14, { fill: ink.text }); continue; }
    frame.written.push(free.box);
    parts.push(`<text x="${round(free.left)}" y="${round(free.baseline)}" font-size="${TEXT}" fill="${ink.text}" ${rim(ink)}>${esc(note.text)}</text>`);
    if (free.side === 0 || free.baseline !== free.level) {
      const above = free.baseline < point;
      parts.push(`<line x1="${round(x + free.side * 3.2)}" x2="${round(x + free.side * 8)}" y1="${round(point + (above ? -1 : 1) * (free.side ? 3.2 : 4.5))}" y2="${round(above ? free.baseline + 4 : free.baseline - TEXT)}" stroke="${ink.muted}" stroke-width="1"/>`);
    }
  }
}

/** The nearest place for a note that nothing else is in: over its point, beside it, or under it. */
function besidePoint(frame: Frame, plot: Plot, text: string, x: number, point: number): { left: number; baseline: number; level: number; side: -1 | 0 | 1; box: Box } | undefined {
  const w = textWidth(text, TEXT);
  const level = point + 4;
  for (let far = 0; far < 7; far++) {
    const [over, under] = [point - 14 - far * 14, point + 12 + TEXT + far * 14];
    for (const [baseline, side] of [[over, 0], [over, 1], [over, -1], ...(far ? [] : [[level, 1], [level, -1]]), [under, 0], [under, 1], [under, -1]] as Array<[number, -1 | 0 | 1]>) {
      const left = side === 0 ? x - w / 2 : side === 1 ? x + 10 : x - 10 - w;
      const box = { x: left - 3, y: baseline - TEXT, w: w + 6, h: TEXT + 4 };
      if (left < plot.left + 2 || left + w > plot.left + plot.width + 2 || box.y < plot.top - 6 || baseline > plot.top + plot.height - 2) continue;
      if (!frame.written.some((other) => touching(other, box))) return { left, baseline, level, side, box };
    }
  }
  return undefined;
}
