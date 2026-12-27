/* Draws a parsed `chart` spec (chart-spec.ts) as SVG markup.
 *
 * A string in, a string out: no DOM, no libraries, nothing that needs a build step beyond this
 * file, so the same code draws in the chat, on a slide, in tests, and anywhere else that wants a
 * picture of a spec. Everything that reaches the markup from the data is escaped.
 *
 * The drawing rules come from the dataviz skill the palette was validated with: thin marks,
 * a 2px surface gap between neighbouring fills, quiet gridlines, one axis (never two), a legend
 * whenever there are two or more series and direct labels for up to four, and hover text on
 * every mark (native <title> elements, which need no script and survive the webview's CSP).
 * Axes, targets and notes are in chart-frame.ts; the arithmetic of an axis is in chart-axis.ts.
 */

import { dateAxis, finenessOf, formatDate, formatNumber, linearAxis, logAxis, markLabel, toDate, withUnit, type Axis } from "./chart-axis.js";
import {
  TEXT, alongFor, alongRange, axisLabelWidth, categoryColour, categoryTicks, drawBands, drawHeader, drawLines, drawNotes, drawValueAxisY,
  esc, hit, legendItems, newFrame, placedTicks, plotHeight, rim, round, seriesColour, seriesLabel, taken, takenAlong, textWidth, truncate, valueAxis, wrap,
  type Frame, type LegendItem, type Plot,
} from "./chart-frame.js";
import { CATEGORICAL, INK, categorical, mix, readableInk, type DiagramInk, type DiagramTheme } from "./diagram-theme.js";
import {
  chartCategories, chartSeriesNames, chartXLabel, describeChart, distinct, toNumber, xPosition,
  type ChartRow, type ChartSpec,
} from "./chart-spec.js";

export { formatNumber, withUnit } from "./chart-axis.js";

export interface ChartRenderOptions {
  theme?: DiagramTheme;
  /** Drawn width in px. The chart is laid out for this width, so text stays a fixed size. */
  width?: number;
  /** A height to fill, for a chart that has been given a space. Otherwise it takes what it needs. */
  height?: number;
  /** Inks of the page it stands on, where that is not the chat. */
  ink?: Partial<DiagramInk>;
}

const MIN_WIDTH = 260;
const MAX_WIDTH = 900;
const CHAR = 0.6;
/** Points closer together than this share one place to point at. */
const HOVER_PITCH = 3;

let gradientCounter = 0;

const linear = (domain: [number, number], range: [number, number]) => (value: number): number =>
  domain[1] === domain[0] ? range[0] : range[0] + ((value - domain[0]) / (domain[1] - domain[0])) * (range[1] - range[0]);

/** The step nearest `raw` among 1, 2, 5 and 10 times a power of ten, for choosing bin widths. */
function roundStep(raw: number): number {
  const power = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / power;
  return (fraction < 1.5 ? 1 : fraction < 3.5 ? 2 : fraction < 7.5 ? 5 : 10) * power;
}

// ── series data ────────────────────────────────────────────────────────────────────────────

export interface SeriesData { name: string; label: string; colour: string; values: Map<string, number> }

/** Per-series values by x category, summing rows that share one. */
export function seriesData(spec: ChartSpec, theme: DiagramTheme, ink: DiagramInk, names = chartSeriesNames(spec), from = 0): SeriesData[] {
  const x = spec.x!;
  return names.map((name, index) => {
    const values = new Map<string, number>();
    const add = (key: string, value: number | undefined): void => {
      if (value !== undefined) values.set(key, (values.get(key) ?? 0) + value);
    };
    for (const row of spec.rows) {
      const key = row[x] === undefined || row[x] === null ? "" : String(row[x]);
      if (spec.series && from === 0) {
        if (String(row[spec.series]) === name) add(key, toNumber(row[spec.y[0]!]));
      } else {
        add(key, toNumber(row[name]));
      }
    }
    return { name, label: seriesLabel(spec, name), colour: seriesColour(spec, name, index + from, theme, ink), values };
  });
}

// ── bar ────────────────────────────────────────────────────────────────────────────────────

function drawBar(frame: Frame, spec: ChartSpec): void {
  const { ink, parts, width, theme } = frame;
  const categories = chartCategories(spec);
  const series = seriesData(spec, theme, ink);
  const over = seriesData(spec, theme, ink, spec.lineSeries, series.length);
  const stacked = spec.stack !== false && series.length > 1;
  const percent = spec.stack === "percent" && stacked;
  const unit = percent ? "%" : spec.unit;

  const totals = categories.map((category) => series.reduce((sum, s) => sum + (s.values.get(category) ?? 0), 0));
  const value = (s: SeriesData, category: string, index: number): number => {
    const raw = s.values.get(category) ?? 0;
    return percent ? (totals[index]! === 0 ? 0 : (raw / totals[index]!) * 100) : raw;
  };
  let lo = 0;
  let hi = 0;
  for (const [index, category] of categories.entries()) {
    if (stacked) {
      let up = 0;
      let down = 0;
      for (const s of series) { const v = value(s, category, index); if (v >= 0) up += v; else down += v; }
      hi = Math.max(hi, up); lo = Math.min(lo, down);
    } else {
      for (const s of series) { const v = value(s, category, index); hi = Math.max(hi, v); lo = Math.min(lo, v); }
    }
    if (!spec.horizontal) for (const s of over) { const v = s.values.get(category) ?? 0; hi = Math.max(hi, v); lo = Math.min(lo, v); }
  }
  const axis = valueAxis(frame, spec, lo, hi, { fromZero: true, percent });

  if (spec.horizontal) { drawBarHorizontal(frame, spec, categories, series, stacked, percent, axis, value); return; }

  const legend: LegendItem[] = [...legendItems(spec, series.map((s) => s.name), theme, ink), ...over.map((s) => ({ label: s.label, colour: s.colour, line: true }))];
  const header = drawHeader(frame, spec, legend);
  const below = spec.xLabel ? 44 : 28;
  const plot: Plot = { left: axisLabelWidth(axis, unit), top: header + (spec.yLabel ? 14 : 4), width: 0, height: 0 };
  plot.width = width - plot.left - 8;
  plot.height = plotHeight(frame, plot.top, below, 230);
  const bottom = plot.top + plot.height;
  const y = axis.to([bottom, plot.top]);
  frame.height = bottom + below;

  drawValueAxisY(frame, plot, axis, y, unit, spec.yLabel);
  const slot = plot.width / categories.length;
  const inner = Math.min(slot * 0.74, stacked ? 72 : 36 * series.length + 4 * (series.length - 1));
  const barWidth = stacked ? inner : (inner - 3 * (series.length - 1)) / series.length;
  const centre = (index: number): number => plot.left + slot * (index + 0.5);
  const labelled = spec.labels && !stacked && categories.length * series.length <= 18;
  const summed = spec.labels && stacked && !percent && categories.length <= 12 && !frame.small && !over.length;
  const along = alongFor(spec, categories, centre, undefined, slot);
  drawBands(frame, plot, spec, y, along);

  const tops: number[] = [];
  for (const [index, category] of categories.entries()) {
    let up = 0;
    let down = 0;
    let top = y(0);
    for (const [seriesIndex, s] of series.entries()) {
      const v = value(s, category, index);
      if (!s.values.has(category)) continue;
      const tip = `${category} · ${s.label}: ${withUnit(formatNumber(s.values.get(category)!), spec.unit)}${percent ? ` (${formatNumber(v)}%)` : ""}`;
      let x0: number;
      let y0: number;
      let y1: number;
      if (stacked) {
        x0 = centre(index) - inner / 2;
        if (v >= 0) { y0 = y(up + v); y1 = y(up); up += v; } else { y0 = y(down); y1 = y(down + v); down += v; }
      } else {
        x0 = centre(index) - inner / 2 + seriesIndex * (barWidth + 3);
        y0 = v >= 0 ? y(v) : y(0);
        y1 = v >= 0 ? y(0) : y(v);
      }
      top = Math.min(top, y0);
      taken(frame, x0, y0, barWidth, y1 - y0);
      const h = Math.max(1, y1 - y0);
      // Fills are separated by a surface-coloured stroke, which also rounds nothing off the
      // baseline: only the free end of a bar is rounded.
      parts.push(`<rect x="${round(x0)}" y="${round(y0)}" width="${round(barWidth)}" height="${round(h)}" rx="${stacked ? 0 : 2}" fill="${categoryColour(spec, categories, category, s.colour, ink)}" stroke="${ink.surface}" stroke-width="${stacked ? 1.5 : 0}"><title>${esc(tip)}</title></rect>`);
      if (labelled) {
        const text = markLabel(v, unit);
        const at = v >= 0 ? y0 - 4 : y1 + 12;
        taken(frame, x0 + barWidth / 2 - textWidth(text) / 2, at - TEXT, textWidth(text), TEXT + 2);
        parts.push(`<text x="${round(x0 + barWidth / 2)}" y="${round(at)}" font-size="${TEXT}" fill="${ink.secondary}" text-anchor="middle">${esc(text)}</text>`);
      }
    }
    if (summed) {
      taken(frame, centre(index) - 20, top - 4 - TEXT, 40, TEXT + 2);
      parts.push(`<text x="${round(centre(index))}" y="${round(top - 4)}" font-size="${TEXT}" fill="${ink.secondary}" text-anchor="middle">${esc(markLabel(totals[index]!, unit))}</text>`);
    }
    tops.push(labelled || summed ? top - 14 : top);
  }
  for (const s of over) {
    const points = categories.map((category, index) => ({ v: s.values.get(category), index, category })).filter((p): p is typeof p & { v: number } => p.v !== undefined);
    parts.push(`<path d="${points.map((p, i) => `${i ? "L" : "M"}${round(centre(p.index))} ${round(y(p.v))}`).join(" ")}" fill="none" stroke="${s.colour}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
    for (const p of points) {
      parts.push(`<circle cx="${round(centre(p.index))}" cy="${round(y(p.v))}" r="4" fill="${s.colour}" stroke="${ink.surface}" stroke-width="2"><title>${esc(`${p.category} · ${s.label}: ${withUnit(formatNumber(p.v), spec.unit)}`)}</title></circle>`);
    }
  }
  drawLines(frame, plot, spec, y, along);
  drawNotes(frame, plot, spec, y, along, (x) => tops[categories.indexOf(String(x))]);
  categoryTicks(frame, plot, categories, centre, bottom, spec.xLabel);
}

function drawBarHorizontal(
  frame: Frame, spec: ChartSpec, categories: string[], series: SeriesData[], stacked: boolean, percent: boolean,
  axis: Axis, value: (s: SeriesData, category: string, index: number) => number,
): void {
  const { ink, parts, width, theme } = frame;
  const unit = percent ? "%" : spec.unit;
  const header = drawHeader(frame, spec, legendItems(spec, series.map((s) => s.name), theme, ink));
  const labelWidth = Math.min(width * 0.36, Math.max(...categories.map((c) => textWidth(truncate(c, 26)))) + 12);
  const below = spec.xLabel ? 44 : 28;
  const targets = spec.lines.filter((line) => line.axis === "y");
  const plot: Plot = { left: labelWidth, top: header + (spec.yLabel || targets.some((line) => line.label) ? 14 : 4), width: width - labelWidth - 44, height: 0 };
  const per = stacked ? 1 : series.length;
  const natural = Math.max(24, per * 14 + 10);
  const band = frame.tall ? Math.max(18, Math.min(72, (frame.tall - plot.top - below) / categories.length)) : natural;
  plot.height = categories.length * band;
  const bottom = plot.top + plot.height;
  const xs = axis.to([plot.left, plot.left + plot.width]);
  frame.height = bottom + below;

  if (spec.yLabel) parts.push(`<text x="0" y="${round(plot.top - 8)}" font-size="${TEXT}" fill="${ink.secondary}">${esc(spec.yLabel)}</text>`);
  for (const line of axis.ticks) {
    const px = round(xs(line));
    parts.push(`<line x1="${px}" x2="${px}" y1="${round(plot.top)}" y2="${round(bottom)}" stroke="${line === 0 ? ink.axis : ink.grid}" stroke-width="1"/>`);
  }
  for (const target of targets) {
    const px = round(xs(Number(target.at)));
    const name = `${target.label ? `${target.label} ` : ""}${withUnit(formatNumber(Number(target.at)), spec.unit)}`;
    if (target.label && !frame.small) parts.push(`<text x="${round(Math.min(px, width - textWidth(name) / 2))}" y="${round(plot.top - 6)}" font-size="${TEXT}" fill="${ink.secondary}" text-anchor="middle">${esc(name)}</text>`);
    parts.push(`<line x1="${px}" x2="${px}" y1="${round(plot.top - 2)}" y2="${round(bottom)}" stroke="${ink.secondary}" stroke-width="1.5" stroke-dasharray="5 4"><title>${esc(`${target.label ? `${target.label}: ` : ""}${withUnit(formatNumber(Number(target.at)), spec.unit)}`)}</title></line>`);
  }
  placedTicks(frame, plot, axis.ticks.map((tick, index) => ({ x: xs(tick), label: index === axis.ticks.length - 1 || !unit || /^[$€£%°]/.test(unit) ? withUnit(formatNumber(tick), unit) : formatNumber(tick) })), bottom, { ...(spec.xLabel ? { label: spec.xLabel } : {}) });

  const thickness = Math.min(26, stacked ? band * 0.62 : (band * 0.66) / per);
  const labelled = spec.labels && !stacked;
  for (const [index, category] of categories.entries()) {
    const centreY = plot.top + band * (index + 0.5);
    parts.push(`<text x="${round(plot.left - 8)}" y="${round(centreY + 3.5)}" font-size="${TEXT}" fill="${ink.secondary}" text-anchor="end">${esc(truncate(category, Math.floor(labelWidth / (TEXT * CHAR))))}<title>${esc(category)}</title></text>`);
    let acc = 0;
    for (const [seriesIndex, s] of series.entries()) {
      if (!s.values.has(category)) continue;
      const v = value(s, category, index);
      const from = stacked ? acc : 0;
      const x0 = xs(Math.min(from, from + v));
      const x1 = xs(Math.max(from, from + v));
      acc += v;
      const yTop = stacked ? centreY - thickness / 2 : centreY - (per * thickness + (per - 1) * 3) / 2 + seriesIndex * (thickness + 3);
      const tip = `${category} · ${s.label}: ${withUnit(formatNumber(s.values.get(category)!), spec.unit)}`;
      parts.push(`<rect x="${round(x0)}" y="${round(yTop)}" width="${round(Math.max(1, x1 - x0))}" height="${round(thickness)}" rx="${stacked ? 0 : 2}" fill="${categoryColour(spec, categories, category, s.colour, ink)}" stroke="${ink.surface}" stroke-width="${stacked ? 1.5 : 0}"><title>${esc(tip)}</title></rect>`);
      if (labelled) parts.push(`<text x="${round(x1 + 5)}" y="${round(yTop + thickness / 2 + 3.5)}" font-size="${TEXT}" fill="${ink.secondary}" ${rim(ink)}>${esc(markLabel(v, unit))}</text>`);
    }
  }
}

// ── waterfall ──────────────────────────────────────────────────────────────────────────────

/** How a total came to be: each step hangs from where the last one ended. */
function drawWaterfall(frame: Frame, spec: ChartSpec): void {
  const { ink, parts, width, theme } = frame;
  const names = chartCategories(spec);
  const values = new Map(names.map((name) => [name, spec.rows.filter((row) => String(row[spec.x!]) === name).map((row) => toNumber(row[spec.y[0]!])).find((v) => v !== undefined)]));
  let running = 0;
  const steps = names.map((name, index) => {
    const given = values.get(name);
    const total = spec.totals.includes(name) || (index === 0 && !spec.totals.length);
    const from = total ? 0 : running;
    running = total ? given ?? running : running + (given ?? 0);
    return { name, total, from, to: running, change: total ? running : given ?? 0 };
  });
  const axis = valueAxis(frame, spec, Math.min(0, ...steps.map((s) => s.to)), Math.max(0, ...steps.map((s) => s.to)), { fromZero: true });
  // Up and down differ in place as well as colour: one hangs from the line before it, the other stands on it.
  const [stand, up, down] = [categorical(theme, 0), categorical(theme, 2), categorical(theme, 7)];
  const header = drawHeader(frame, spec, steps.some((s) => !s.total) ? [
    ...(steps.some((s) => s.total) ? [{ label: "Total", colour: stand }] : []),
    ...(steps.some((s) => !s.total && s.change >= 0) ? [{ label: "Increase", colour: up }] : []),
    ...(steps.some((s) => !s.total && s.change < 0) ? [{ label: "Decrease", colour: down }] : []),
  ] : []);
  const below = spec.xLabel ? 44 : 28;
  const plot: Plot = { left: axisLabelWidth(axis, spec.unit), top: header + (spec.yLabel ? 14 : 10), width: 0, height: 0 };
  plot.width = width - plot.left - 8;
  plot.height = plotHeight(frame, plot.top, below, 230);
  const bottom = plot.top + plot.height;
  const y = axis.to([bottom, plot.top]);
  frame.height = bottom + below;
  drawValueAxisY(frame, plot, axis, y, spec.unit, spec.yLabel);
  const slot = plot.width / steps.length;
  const bar = Math.min(72, slot * 0.68);
  const centre = (index: number): number => plot.left + slot * (index + 0.5);
  const along = alongFor(spec, names, centre, undefined, slot);
  drawBands(frame, plot, spec, y, along);
  for (const [index, step] of steps.entries()) {
    const [high, low] = [y(Math.max(step.from, step.to)), y(Math.min(step.from, step.to))];
    const text = `${step.total ? "" : step.change > 0 ? "+" : ""}${markLabel(step.change, spec.unit)}`;
    const colour = categoryColour(spec, names, step.name, step.total ? stand : step.change >= 0 ? up : down, ink);
    parts.push(`<rect x="${round(centre(index) - bar / 2)}" y="${round(high)}" width="${round(bar)}" height="${round(Math.max(1, low - high))}" rx="2" fill="${colour}"><title>${esc(`${step.name}: ${step.change > 0 && !step.total ? "+" : ""}${withUnit(formatNumber(step.change), spec.unit)}${step.total ? "" : `\nRunning total: ${withUnit(formatNumber(step.to), spec.unit)}`}`)}</title></rect>`);
    if (index < steps.length - 1) parts.push(`<line x1="${round(centre(index) + bar / 2)}" x2="${round(centre(index + 1) - bar / 2)}" y1="${round(y(step.to))}" y2="${round(y(step.to))}" stroke="${ink.axis}" stroke-width="1"/>`);
    if (spec.labels && textWidth(text) <= slot) {
      taken(frame, centre(index) - textWidth(text) / 2, high - 4 - TEXT, textWidth(text), TEXT + 2);
      parts.push(`<text x="${round(centre(index))}" y="${round(high - 4)}" font-size="${TEXT}" fill="${ink.secondary}" text-anchor="middle">${esc(text)}</text>`);
    }
  }
  drawLines(frame, plot, spec, y, along);
  drawNotes(frame, plot, spec, y, along, (x) => { const step = steps[names.indexOf(String(x))]; return step && y(Math.max(step.from, step.to)) - 14; });
  categoryTicks(frame, plot, names, centre, bottom, spec.xLabel);
}

// ── line and area ──────────────────────────────────────────────────────────────────────────

/** Four whole digits from 1500 to 2199 along a bottom axis are years, which are not written "2,026". */
const areYears = (values: readonly number[]): boolean => values.every((value) => Number.isInteger(value) && value >= 1500 && value < 2200);

/** Marks along a numeric or date axis: the data's own values when there are few, round ones otherwise. */
function alongTicks(spec: ChartSpec, places: readonly number[], range: [number, number], plot: Plot, x: (value: number) => number): Array<{ x: number; label: string }> {
  const room = Math.max(2, Math.floor(plot.width / 74));
  if (spec.xKind === "date") {
    const apart = places.every((place, index) => index === 0 || x(place) - x(places[index - 1]!) > 56);
    if (places.length <= Math.min(8, room) && apart) {
      const fine = finenessOf(places);
      const oneYear = new Set(places.map((at) => new Date(at).getUTCFullYear())).size === 1;
      return places.map((at) => ({ x: x(at), label: fine === "day" && oneYear ? formatDate(at).replace(/ \d{4}$/, "") : formatDate(at, fine) }));
    }
    const axis = dateAxis(range[0], range[1], room);
    return axis.ticks.map((tick, index) => ({ x: x(tick), label: axis.labels[index]! }));
  }
  const years = areYears(places);
  const label = (value: number): string => (years ? String(value) : formatNumber(value));
  const ticks = places.length <= Math.min(10, room) ? places : linearAxis(range[0], range[1], { target: room, exact: true }).ticks.filter((tick) => !years || Number.isInteger(tick));
  return ticks.map((tick) => ({ x: x(tick), label: label(tick) }));
}

function drawLine(frame: Frame, spec: ChartSpec): void {
  const { ink, parts, width, theme } = frame;
  const isArea = spec.type === "area";
  const categories = chartCategories(spec);
  const series = seriesData(spec, theme, ink);
  const stacked = isArea && spec.stack !== false && series.length > 1;
  const percent = stacked && spec.stack === "percent";
  const unit = percent ? "%" : spec.unit;
  const n = categories.length;
  const places = spec.xKind === "category" ? [] : categories.map((category) => xPosition(spec, category)!);

  const totals = categories.map((category) => series.reduce((sum, s) => sum + (s.values.get(category) ?? 0), 0));
  const logged = spec.log && !isArea;
  const at = (s: SeriesData, category: string, index: number): number | undefined => {
    const raw = s.values.get(category);
    if (raw === undefined || (logged && raw <= 0)) return undefined;
    return percent ? (totals[index]! === 0 ? 0 : (raw / totals[index]!) * 100) : raw;
  };

  let lo = isArea ? 0 : Infinity;
  let hi = isArea ? 0 : -Infinity;
  for (const [index, category] of categories.entries()) {
    let sum = 0;
    for (const s of series) {
      const v = at(s, category, index);
      if (v === undefined) continue;
      if (stacked) { sum += v; hi = Math.max(hi, sum); lo = Math.min(lo, 0); }
      else { hi = Math.max(hi, v); lo = Math.min(lo, v); }
    }
  }
  if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
  const axis = valueAxis(frame, spec, lo, hi, { fromZero: isArea, percent });

  const direct = series.length >= 2 && series.length <= 4 && !stacked && !frame.small;
  const directWidth = direct ? Math.min(96, Math.max(...series.map((s) => textWidth(truncate(s.label, 14))))) + 14 : frame.small ? 6 : 12;
  const header = drawHeader(frame, spec, legendItems(spec, series.map((s) => s.name), theme, ink));
  const below = spec.xLabel ? 44 : 28;
  const plot: Plot = { left: axisLabelWidth(axis, unit), top: header + (spec.yLabel ? 14 : 4), width: 0, height: 0 };
  plot.width = width - plot.left - directWidth;
  plot.height = plotHeight(frame, plot.top, below, 230);
  const bottom = plot.top + plot.height;
  const y = axis.to([bottom, plot.top]);
  frame.height = bottom + below;
  drawValueAxisY(frame, plot, axis, y, unit, spec.yLabel);

  const slot = plot.width / Math.max(1, n);
  let px = (index: number): number => plot.left + slot * (index + 0.5);
  let continuous: ((value: number) => number) | undefined;
  let range: [number, number] = [0, 0];
  if (places.length) {
    range = alongRange(frame, places[0]!, places.at(-1)!);
    const pad = 6;
    continuous = range[0] === range[1] ? () => plot.left + plot.width / 2 : linear(range, [plot.left + pad, plot.left + plot.width - pad]);
    px = (index) => continuous!(places[index]!);
  }
  const along = alongFor(spec, categories, px, continuous, slot);
  drawBands(frame, plot, spec, y, along);

  const base = y(0 < axis.min ? axis.min : 0);
  const under = new Array<number>(n).fill(0);
  const tops = new Array<number>(n).fill(Infinity);
  const quiet = new Set(spec.highlight.length ? series.filter((s, index) => s.colour !== categorical(theme, index)).map((s) => s.name) : []);
  // What is singled out lies on top of what is not.
  const order = stacked ? series : [...series].sort((a, b) => Number(quiet.has(b.name)) - Number(quiet.has(a.name)));
  for (const s of order) {
    // Segments break at a missing value rather than drawing a line through it.
    const segments: Array<Array<{ x: number; top: number; bottom: number; index: number; v: number }>> = [[]];
    for (const [index, category] of categories.entries()) {
      const v = at(s, category, index);
      if (v === undefined) {
        // On a continuous axis another series having a value here is not this one missing any.
        if (segments[segments.length - 1]!.length && !(continuous && !stacked && !s.values.has(category))) segments.push([]);
        continue;
      }
      const lowerValue = stacked ? under[index]! : 0;
      const upperValue = lowerValue + v;
      const top = y(stacked ? upperValue : v);
      segments[segments.length - 1]!.push({ x: px(index), top, bottom: stacked ? y(lowerValue) : base, index, v });
      tops[index] = Math.min(tops[index]!, top);
      if (n <= 400) taken(frame, px(index) - 2, top - 2, 4, 4);
      if (stacked) under[index] = upperValue;
    }
    for (const segment of segments) {
      if (segment.length === 0) continue;
      if (n <= 400 && (spec.notes.length || spec.lines.length)) takenAlong(frame, segment);
      const line = segment.map((p, i) => `${i === 0 ? "M" : "L"}${round(p.x)} ${round(p.top)}`).join(" ");
      if (isArea) {
        const back = [...segment].reverse().map((p) => `L${round(p.x)} ${round(p.bottom)}`).join(" ");
        parts.push(`<path d="${line} ${back} Z" fill="${s.colour}" fill-opacity="${stacked ? 0.78 : 0.2}" stroke="${stacked ? ink.surface : "none"}" stroke-width="1"/>`);
      }
      if (!stacked) parts.push(`<path d="${line}" fill="none" stroke="${s.colour}" stroke-width="${quiet.has(s.name) ? 1.5 : 2}" stroke-linejoin="round" stroke-linecap="round"/>`);
      if (!stacked && (n <= 30 || segment.length === 1)) {
        for (const p of segment) parts.push(`<circle cx="${round(p.x)}" cy="${round(p.top)}" r="${frame.small ? 2 : 3}" fill="${s.colour}" stroke="${ink.surface}" stroke-width="${frame.small ? 1 : 2}"/>`);
      }
    }
  }

  if (direct) {
    const ends = series.map((s) => {
      for (let index = n - 1; index >= 0; index -= 1) {
        const v = at(s, categories[index]!, index);
        if (v !== undefined) return { s, x: px(index), y: y(v) };
      }
      return undefined;
    }).filter((end): end is { s: SeriesData; x: number; y: number } => end !== undefined).sort((a, b) => a.y - b.y);
    let last = -Infinity;
    for (const end of ends) {
      const ty = Math.max(end.y, last + 13);
      last = ty;
      parts.push(`<text x="${round(Math.max(end.x, plot.left + plot.width - 8) + 8)}" y="${round(ty + 3.5)}" font-size="${TEXT}" fill="${quiet.has(end.s.name) ? ink.muted : ink.secondary}">${esc(truncate(end.s.label, 14))}</text>`);
    }
  }
  drawLines(frame, plot, spec, y, along);
  drawNotes(frame, plot, spec, y, along, (x) => {
    const place = continuous && along.at(x);
    if (place === undefined) return tops[categories.indexOf(String(x))];
    // The nearest point the data has: a note may name a day between two of them.
    let best = 0;
    for (let index = 1; index < n; index++) if (Math.abs(px(index) - place) < Math.abs(px(best) - place)) best = index;
    return Number.isFinite(tops[best]!) ? tops[best] : undefined;
  });

  // One hover column per x position, listing every series at that point.
  let reached = plot.left;
  for (const [index, category] of categories.entries()) {
    const left = continuous ? reached : px(index) - slot / 2;
    const right = continuous ? (index === n - 1 ? plot.left + plot.width : (px(index) + px(index + 1)) / 2) : px(index) + slot / 2;
    if (continuous && right - left < HOVER_PITCH && index < n - 1) continue;
    reached = right;
    const lines = series.map((s) => (at(s, category, index) === undefined ? undefined : `${s.label}: ${withUnit(formatNumber(s.values.get(category)!), spec.unit)}`)).filter(Boolean);
    parts.push(hit(left, plot.top, right - left, plot.height, `${chartXLabel(spec, category, places)}\n${lines.join("\n")}`));
  }
  if (continuous) placedTicks(frame, plot, alongTicks(spec, places, range, plot, continuous), bottom, { ...(spec.xLabel ? { label: spec.xLabel } : {}) });
  else categoryTicks(frame, plot, categories, px, bottom, spec.xLabel);
}

// ── scatter ────────────────────────────────────────────────────────────────────────────────

function drawScatter(frame: Frame, spec: ChartSpec): void {
  const { ink, parts, width, theme } = frame;
  const xField = spec.x!;
  const yField = spec.y[0]!;
  const dated = spec.xKind === "date";
  const names = chartSeriesNames(spec);
  const points = spec.rows.map((row) => ({
    row, x: dated ? toDate(row[xField]) : toNumber(row[xField]), y: toNumber(row[yField]),
    size: spec.size ? toNumber(row[spec.size]) : undefined,
    series: spec.series ? String(row[spec.series] ?? "") : "",
  })).filter((p): p is typeof p & { x: number; y: number } => p.x !== undefined && p.y !== undefined && !(spec.xLog && p.x <= 0) && !(spec.log && p.y <= 0));

  const xs = points.length ? points.map((p) => p.x) : [0, 1];
  const ys = points.length ? points.map((p) => p.y) : [0, 1];
  const [xLow, xHigh] = alongRange(frame, Math.min(...xs), Math.max(...xs));
  const xAxis = dated ? dateAxis(xLow, xHigh === xLow ? xLow + 1 : xHigh, Math.max(2, Math.floor(width / 90))) : spec.xLog && xLow > 0 ? logAxis(xLow, xHigh) : linearAxis(xLow, xHigh);
  const yAxis = valueAxis(frame, spec, Math.min(...ys), Math.max(...ys));
  const header = drawHeader(frame, spec, legendItems(spec, names, theme, ink));
  const below = spec.xLabel ? 44 : 28;
  const plot: Plot = { left: axisLabelWidth(yAxis, spec.unit), top: header + (spec.yLabel ? 14 : 4), width: 0, height: 0 };
  plot.width = width - plot.left - 12;
  plot.height = plotHeight(frame, plot.top, below, 280);
  const bottom = plot.top + plot.height;
  const px = xAxis.to([plot.left, plot.left + plot.width]);
  const py = yAxis.to([bottom, plot.top]);
  frame.height = bottom + below;

  drawValueAxisY(frame, plot, yAxis, py, spec.unit, spec.yLabel);
  const years = !dated && areYears(xs);
  placedTicks(frame, plot, xAxis.ticks.map((tick, index) => ({ x: px(tick), label: dated ? (xAxis as { labels?: string[] }).labels![index]! : years ? String(tick) : formatNumber(tick) })), bottom, { grid: true, ...(spec.xLabel ? { label: spec.xLabel } : {}) });
  const along = { half: 0, at: (value: string | number) => { const place = dated ? (typeof value === "number" ? value : toDate(value)) : toNumber(value); return place === undefined ? undefined : px(place); } };
  drawBands(frame, plot, spec, py, along);

  const sizes = points.map((p) => p.size).filter((s): s is number => s !== undefined);
  const sizeMax = sizes.length ? Math.max(...sizes) : 0;
  const radius = (size: number | undefined): number => (size === undefined || sizeMax <= 0 ? (frame.small ? 3 : 4.5) : 3 + Math.sqrt(Math.max(0, size) / sizeMax) * 13);
  // Big points first, so a small one is never buried under a large one.
  for (const p of [...points].sort((a, b) => (b.size ?? 0) - (a.size ?? 0))) {
    const index = Math.max(0, names.indexOf(p.series));
    const colour = spec.series ? seriesColour(spec, p.series, index, theme, ink) : categorical(theme, 0);
    const tip = [
      spec.series ? `${p.series}` : "",
      `${spec.xLabel ?? xField}: ${dated ? formatDate(p.x) : years ? p.x : formatNumber(p.x)}`,
      `${spec.yLabel ?? yField}: ${withUnit(formatNumber(p.y), spec.unit)}`,
      spec.size && p.size !== undefined ? `${spec.size}: ${formatNumber(p.size)}` : "",
    ].filter(Boolean).join("\n");
    parts.push(`<circle cx="${round(px(p.x))}" cy="${round(py(p.y))}" r="${round(radius(p.size))}" fill="${colour}" fill-opacity="${spec.size ? 0.72 : 0.9}" stroke="${ink.surface}" stroke-width="1.5"><title>${esc(tip)}</title></circle>`);
  }
  drawLines(frame, plot, spec, py, along);
  drawNotes(frame, plot, spec, py, along, (x) => {
    const place = along.at(x);
    const near = place === undefined ? undefined : points.map((p) => ({ p, off: Math.abs(px(p.x) - place) })).sort((a, b) => a.off - b.off || b.p.y - a.p.y)[0];
    return near && py(near.p.y);
  });
}

// ── histogram ──────────────────────────────────────────────────────────────────────────────

function drawHistogram(frame: Frame, spec: ChartSpec): void {
  const { parts, width, theme } = frame;
  const values = spec.rows.map((row) => toNumber(row[spec.value!])).filter((v): v is number => v !== undefined);
  const [min, max] = alongRange(frame, Math.min(...values), Math.max(...values));
  const wanted = spec.bins ?? Math.min(30, Math.max(6, Math.ceil(Math.log2(values.length)) + 1));
  const step = roundStep((max - min || 1) / wanted);
  const start = Math.floor(min / step + 1e-9) * step;
  const count = Math.max(1, Math.ceil((max - start) / step + 1e-9));
  const bins = new Array<number>(count).fill(0);
  for (const v of values) bins[Math.min(count - 1, Math.floor((v - start) / step + 1e-9))]! += 1;

  const counted = { ...spec, lines: spec.lines.filter((line) => line.axis === "x"), bands: spec.bands.filter((band) => band.axis === "x"), notes: [], xKind: "number" as const };
  const yAxis = valueAxis(frame, counted, 0, Math.max(...bins), { fromZero: true });
  const header = drawHeader(frame, spec, []);
  const plot: Plot = { left: axisLabelWidth(yAxis, undefined), top: header + 14, width: 0, height: 0 };
  plot.width = width - plot.left - 12;
  plot.height = plotHeight(frame, plot.top, 44, 230);
  const bottom = plot.top + plot.height;
  const py = yAxis.to([bottom, plot.top]);
  const px = linear([start, start + step * count], [plot.left, plot.left + plot.width]);

  drawValueAxisY(frame, plot, yAxis, py, undefined, spec.yLabel ?? "Count");
  const along = alongFor(counted, [], px, px, 0);
  drawBands(frame, plot, counted, py, along);
  for (const [index, n] of bins.entries()) {
    const x0 = px(start + index * step);
    const x1 = px(start + (index + 1) * step);
    const lo = formatNumber(start + index * step);
    const hi = formatNumber(start + (index + 1) * step);
    parts.push(`<rect x="${round(x0 + 0.5)}" y="${round(py(n))}" width="${round(Math.max(1, x1 - x0 - 1))}" height="${round(bottom - py(n))}" rx="1.5" fill="${categorical(theme, 0)}"><title>${esc(`${withUnit(lo, spec.unit)} – ${withUnit(hi, spec.unit)}: ${n}`)}</title></rect>`);
  }
  drawLines(frame, plot, counted, py, along);
  const every = Math.max(1, Math.ceil((textWidth(formatNumber(start + step * count)) + 10) / (plot.width / count)));
  const ticks = Array.from({ length: Math.floor(count / every) + 1 }, (_, index) => start + index * every * step);
  placedTicks(frame, plot, ticks.map((tick) => ({ x: px(tick), label: formatNumber(tick) })), bottom, {
    label: spec.xLabel ?? withUnit(spec.value!, spec.unit && !/^[$€£%]/.test(spec.unit) ? `(${spec.unit})` : undefined),
  });
  frame.height = bottom + 44;
}

// ── heatmap ────────────────────────────────────────────────────────────────────────────────

function drawHeatmap(frame: Frame, spec: ChartSpec): void {
  const { ink, parts, width, theme } = frame;
  const xs = distinct(spec.rows, spec.x!);
  const ys = distinct(spec.rows, spec.y[0]!);
  const cells = new Map<string, number>();
  for (const row of spec.rows) {
    const v = toNumber(row[spec.value!]);
    if (v !== undefined) cells.set(`${row[spec.x!]}\u0000${row[spec.y[0]!]}`, v);
  }
  const all = [...cells.values()];
  const min = Math.min(...all);
  const max = Math.max(...all);
  const header = drawHeader(frame, spec, []);
  const labelWidth = Math.min(130, Math.max(...ys.map((v) => textWidth(truncate(v, 18)))) + 12);
  const plot: Plot = { left: labelWidth, top: header + 4, width: width - labelWidth - 8, height: 0 };
  const cellH = frame.tall ? Math.min(72, Math.max(14, (frame.tall - plot.top - 50) / ys.length)) : Math.min(34, Math.max(18, 300 / ys.length));
  plot.height = ys.length * cellH;
  const cellW = plot.width / xs.length;
  const bottom = plot.top + plot.height;
  const base = categorical(theme, 0);
  const surface = ink.surface;
  const fillFor = (v: number): string => mix(base, surface, 0.1 + 0.9 * (max === min ? 1 : (v - min) / (max - min)));
  const labelled = spec.labels && cellW >= 34 && cellH >= 18 && xs.length * ys.length <= 150;

  for (const [row, yv] of ys.entries()) {
    parts.push(`<text x="${round(plot.left - 8)}" y="${round(plot.top + cellH * (row + 0.5) + 3.5)}" font-size="${TEXT}" fill="${ink.secondary}" text-anchor="end">${esc(truncate(yv, 18))}<title>${esc(yv)}</title></text>`);
    for (const [col, xv] of xs.entries()) {
      const v = cells.get(`${xv}\u0000${yv}`);
      const x0 = plot.left + cellW * col;
      const y0 = plot.top + cellH * row;
      if (v === undefined) {
        parts.push(`<rect x="${round(x0 + 1)}" y="${round(y0 + 1)}" width="${round(Math.max(1, cellW - 2))}" height="${round(cellH - 2)}" rx="2" fill="none" stroke="${ink.grid}" stroke-width="1"><title>${esc(`${xv} · ${yv}: no data`)}</title></rect>`);
        continue;
      }
      const fill = fillFor(v);
      parts.push(`<rect x="${round(x0 + 1)}" y="${round(y0 + 1)}" width="${round(Math.max(1, cellW - 2))}" height="${round(cellH - 2)}" rx="2" fill="${fill}"><title>${esc(`${xv} · ${yv}: ${withUnit(formatNumber(v), spec.unit)}`)}</title></rect>`);
      if (labelled) parts.push(`<text x="${round(x0 + cellW / 2)}" y="${round(y0 + cellH / 2 + 3.5)}" font-size="${TEXT}" fill="${readableInk(fill)}" text-anchor="middle">${esc(formatNumber(v))}</text>`);
    }
  }
  const every = Math.max(1, Math.ceil((Math.max(...xs.map((v) => Math.min(v.length, 12))) * TEXT * CHAR + 6) / cellW));
  for (const [col, xv] of xs.entries()) {
    if (col % every !== 0) continue;
    parts.push(`<text x="${round(plot.left + cellW * (col + 0.5))}" y="${round(bottom + 15)}" font-size="${TEXT}" fill="${ink.muted}" text-anchor="middle">${esc(truncate(xv, 12))}<title>${esc(xv)}</title></text>`);
  }

  // The colour scale: a one-hue ramp from the surface to the full colour.
  const id = `hm${++gradientCounter}`;
  const legendY = bottom + 30;
  const legendW = Math.min(160, plot.width);
  parts.push(`<defs><linearGradient id="${id}" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="${fillFor(min)}"/><stop offset="1" stop-color="${fillFor(max)}"/></linearGradient></defs>`);
  parts.push(`<text x="${round(plot.left)}" y="${round(legendY + 8)}" font-size="${TEXT}" fill="${ink.muted}">${esc(withUnit(formatNumber(min), spec.unit))}</text>`);
  const gx = plot.left + textWidth(withUnit(formatNumber(min), spec.unit)) + 8;
  parts.push(`<rect x="${round(gx)}" y="${round(legendY)}" width="${round(legendW)}" height="9" rx="2" fill="url(#${id})"/>`);
  parts.push(`<text x="${round(gx + legendW + 8)}" y="${round(legendY + 8)}" font-size="${TEXT}" fill="${ink.muted}">${esc(withUnit(formatNumber(max), spec.unit))}</text>`);
  frame.height = legendY + 20;
}

// ── donut ──────────────────────────────────────────────────────────────────────────────────

/** The slices of a ring, the small ones past the eighth taken together. */
export function donutSlices(spec: ChartSpec): Array<{ name: string; value: number }> {
  const totals = new Map<string, number>();
  for (const row of spec.rows) {
    const v = toNumber(row[spec.value!]);
    if (v !== undefined && v > 0) totals.set(String(row[spec.category!]), (totals.get(String(row[spec.category!])) ?? 0) + v);
  }
  const slices = [...totals.entries()].map(([name, value]) => ({ name, value }));
  if (slices.length <= 8) return slices;
  slices.sort((a, b) => b.value - a.value);
  return [...slices.slice(0, 7), { name: "Other", value: slices.slice(7).reduce((sum, s) => sum + s.value, 0) }];
}

function drawDonut(frame: Frame, spec: ChartSpec): void {
  const { ink, parts, width, theme } = frame;
  const slices = donutSlices(spec);
  const total = slices.reduce((sum, s) => sum + s.value, 0);
  const header = drawHeader(frame, spec, []);
  const side = width >= 440;
  const size = Math.min(frame.tall ? Math.max(120, frame.tall - header - 12) : 190, side ? width * 0.55 : width - 20);
  const cx = side ? size / 2 + 4 : width / 2;
  const cy = header + size / 2;
  const outer = size / 2 - 2;
  const inner = outer * 0.62;
  const point = (angle: number, r: number): [number, number] => [cx + Math.sin(angle) * r, cy - Math.cos(angle) * r];

  let angle = 0;
  for (const [index, s] of slices.entries()) {
    const sweep = (s.value / total) * Math.PI * 2;
    const colour = categoryColour(spec, slices.map((slice) => slice.name), s.name, categorical(theme, index), ink);
    const tip = `${s.name}: ${withUnit(formatNumber(s.value), spec.unit)} (${formatNumber((s.value / total) * 100)}%)`;
    if (slices.length === 1 || sweep >= Math.PI * 2 - 1e-6) {
      parts.push(`<path d="M${round(cx)} ${round(cy - outer)} A${round(outer)} ${round(outer)} 0 1 1 ${round(cx - 0.01)} ${round(cy - outer)} L${round(cx - 0.01)} ${round(cy - inner)} A${round(inner)} ${round(inner)} 0 1 0 ${round(cx)} ${round(cy - inner)} Z" fill="${colour}" fill-rule="evenodd"><title>${esc(tip)}</title></path>`);
    } else {
      const [x0, y0] = point(angle, outer);
      const [x1, y1] = point(angle + sweep, outer);
      const [x2, y2] = point(angle + sweep, inner);
      const [x3, y3] = point(angle, inner);
      const large = sweep > Math.PI ? 1 : 0;
      parts.push(`<path d="M${round(x0)} ${round(y0)} A${round(outer)} ${round(outer)} 0 ${large} 1 ${round(x1)} ${round(y1)} L${round(x2)} ${round(y2)} A${round(inner)} ${round(inner)} 0 ${large} 0 ${round(x3)} ${round(y3)} Z" fill="${colour}" stroke="${ink.surface}" stroke-width="2"><title>${esc(tip)}</title></path>`);
    }
    angle += sweep;
  }
  parts.push(`<text x="${round(cx)}" y="${round(cy + 2)}" font-size="20" font-weight="600" fill="${ink.text}" text-anchor="middle">${esc(withUnit(formatNumber(total), spec.unit))}</text>`);
  parts.push(`<text x="${round(cx)}" y="${round(cy + 18)}" font-size="${TEXT}" fill="${ink.muted}" text-anchor="middle">total</text>`);

  // Legend rows carry the numbers, so the slices need no labels of their own.
  const lx = side ? size + 28 : 0;
  // Numbers far from their names are hard to match, so a wide chart does not push them to its edge.
  const end = Math.min(width, lx + 300);
  let ly = side ? cy - (slices.length * 20) / 2 + 8 : cy + size / 2 + 22;
  for (const [index, s] of slices.entries()) {
    parts.push(`<rect x="${round(lx)}" y="${round(ly - 9)}" width="10" height="10" rx="2" fill="${categoryColour(spec, slices.map((slice) => slice.name), s.name, categorical(theme, index), ink)}"/>`);
    parts.push(`<text x="${round(lx + 16)}" y="${round(ly)}" font-size="12" fill="${ink.secondary}">${esc(truncate(s.name, side ? 24 : 30))}</text>`);
    parts.push(`<text x="${round(end)}" y="${round(ly)}" font-size="12" fill="${ink.text}" text-anchor="end">${esc(formatNumber((s.value / total) * 100))}%</text>`);
    ly += 20;
  }
  frame.height = Math.max(cy + size / 2 + 10, side ? 0 : ly - 6);
}

// ── box plot ───────────────────────────────────────────────────────────────────────────────

function quantile(sorted: number[], q: number): number {
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower);
}

function drawBox(frame: Frame, spec: ChartSpec): void {
  const { ink, parts, width, theme } = frame;
  const groups = distinct(spec.rows, spec.category!);
  const stats = groups.map((group) => {
    const values = spec.rows
      .filter((row: ChartRow) => String(row[spec.category!]) === group)
      .map((row: ChartRow) => toNumber(row[spec.value!]))
      .filter((v): v is number => v !== undefined)
      .sort((a, b) => a - b);
    const q1 = quantile(values, 0.25);
    const median = quantile(values, 0.5);
    const q3 = quantile(values, 0.75);
    const fence = 1.5 * (q3 - q1);
    const inside = values.filter((v) => v >= q1 - fence && v <= q3 + fence);
    return { group, n: values.length, q1, median, q3, low: inside[0] ?? values[0]!, high: inside[inside.length - 1] ?? values[values.length - 1]!, outliers: values.filter((v) => v < q1 - fence || v > q3 + fence) };
  }).filter((s) => s.n > 0);

  const all = stats.flatMap((s) => [s.low, s.high, ...s.outliers]);
  const scale = valueAxis(frame, spec, Math.min(...all), Math.max(...all));
  const header = drawHeader(frame, spec, []);
  const plot: Plot = { left: axisLabelWidth(scale, spec.unit), top: header + (spec.yLabel ? 14 : 4), width: 0, height: 0 };
  plot.width = width - plot.left - 12;
  plot.height = plotHeight(frame, plot.top, spec.xLabel ? 44 : 28, 250);
  const bottom = plot.top + plot.height;
  const y = scale.to([bottom, plot.top]);
  frame.height = bottom + (spec.xLabel ? 44 : 28);
  drawValueAxisY(frame, plot, scale, y, spec.unit, spec.yLabel);

  const slot = plot.width / stats.length;
  const boxW = Math.min(52, slot * 0.5);
  const centre = (index: number): number => plot.left + slot * (index + 0.5);
  const along = alongFor(spec, groups, centre, undefined, slot);
  drawBands(frame, plot, spec, y, along);
  for (const [index, s] of stats.entries()) {
    const cx = centre(index);
    const colour = categoryColour(spec, groups, s.group, categorical(theme, 0), ink);
    const tip = `${s.group} (n=${s.n})\nmedian ${withUnit(formatNumber(s.median), spec.unit)}\nQ1–Q3 ${formatNumber(s.q1)} – ${formatNumber(s.q3)}\nrange ${formatNumber(s.low)} – ${formatNumber(s.high)}${s.outliers.length ? `\n${s.outliers.length} outlier${s.outliers.length === 1 ? "" : "s"}` : ""}`;
    parts.push(`<line x1="${round(cx)}" x2="${round(cx)}" y1="${round(y(s.high))}" y2="${round(y(s.low))}" stroke="${colour}" stroke-width="1.5"/>`);
    for (const end of [s.low, s.high]) parts.push(`<line x1="${round(cx - boxW / 4)}" x2="${round(cx + boxW / 4)}" y1="${round(y(end))}" y2="${round(y(end))}" stroke="${colour}" stroke-width="1.5"/>`);
    parts.push(`<rect x="${round(cx - boxW / 2)}" y="${round(y(s.q3))}" width="${round(boxW)}" height="${round(Math.max(1, y(s.q1) - y(s.q3)))}" rx="2" fill="${mix(colour, ink.surface, 0.4)}" stroke="${colour}" stroke-width="1.5"><title>${esc(tip)}</title></rect>`);
    parts.push(`<line x1="${round(cx - boxW / 2)}" x2="${round(cx + boxW / 2)}" y1="${round(y(s.median))}" y2="${round(y(s.median))}" stroke="${ink.text}" stroke-width="2"/>`);
    for (const o of s.outliers) parts.push(`<circle cx="${round(cx)}" cy="${round(y(o))}" r="3" fill="none" stroke="${colour}" stroke-width="1.5"><title>${esc(`${s.group}: ${formatNumber(o)}`)}</title></circle>`);
  }
  drawLines(frame, plot, spec, y, along);
  drawNotes(frame, plot, spec, y, along, (x) => { const s = stats.find((each) => each.group === String(x)); return s && y(s.high); });
  categoryTicks(frame, plot, stats.map((s) => s.group), centre, bottom, spec.xLabel);
}

// ── small multiples ────────────────────────────────────────────────────────────────────────

const FACET_GAP = 22;
const FACET_TITLE = 18;

function facetColumns(count: number, width: number): number {
  // Three side by side may be a little narrower, rather than two and one left over.
  const least = count === 3 ? 150 : 200;
  const fit = Math.max(1, Math.min(count, 4, Math.floor((width + FACET_GAP) / (least + FACET_GAP))));
  // Four in a row of three and one reads as a mistake; two rows of two does not.
  return count === 4 && fit === 3 ? 2 : fit;
}

/** One small chart per value of `facet`, on axes that cover them all, so heights compare across them. */
function drawFacets(frame: Frame, spec: ChartSpec): void {
  const { ink, parts, width, theme } = frame;
  const names = distinct(spec.rows, spec.facet!);
  const order = { series: chartSeriesNames(spec), categories: chartCategories({ ...spec, sort: undefined }) };
  const header = drawHeader(frame, { ...spec }, spec.type === "histogram" ? [] : [
    ...legendItems(spec, order.series, theme, ink),
    ...spec.lineSeries.map((name, index) => ({ label: seriesLabel(spec, name), colour: categorical(theme, order.series.length + index), line: true })),
  ]);
  const columns = facetColumns(names.length, width);
  const rows = Math.ceil(names.length / columns);
  const cell = (width - FACET_GAP * (columns - 1)) / columns;
  const tall = frame.tall ? (frame.tall - header - 14 * (rows - 1)) / rows - FACET_TITLE : undefined;
  const { facet: _facet, title: _title, subtitle: _subtitle, ...rest } = spec;
  const cells = names.map((name) => ({ ...rest, order, rows: spec.rows.filter((row) => String(row[spec.facet!]) === name) }));
  const draw = (one: ChartSpec, shared?: Frame["shared"]): Frame => {
    const small = newFrame(theme, ink, cell, { small: true, ...(tall ? { tall } : {}), ...(shared ? { shared } : {}) });
    drawShape(small, one);
    return small;
  };
  // Drawn once to learn how far each reaches, and again on what covers them all.
  const reach = cells.map((one) => draw(one).needs);
  const cover = (axis: "x" | "y"): [number, number] | undefined => {
    const all = reach.map((needs) => needs[axis]).filter((range): range is [number, number] => range !== undefined);
    return all.length ? [Math.min(...all.map((range) => range[0])), Math.max(...all.map((range) => range[1]))] : undefined;
  };
  const [x, y] = [cover("x"), cover("y")];
  const shared = { ...(x ? { x } : {}), ...(y ? { y } : {}) };
  let top = header;
  for (let row = 0; row < rows; row++) {
    let lowest = 0;
    for (let column = 0; column < columns; column++) {
      const index = row * columns + column;
      if (index >= cells.length) break;
      const small = draw(cells[index]!, shared);
      const left = column * (cell + FACET_GAP);
      parts.push(`<text x="${round(left)}" y="${round(top + 11)}" font-size="12" font-weight="600" fill="${ink.secondary}">${esc(truncate(names[index]!, Math.floor(cell / 7)))}</text>`);
      parts.push(`<g transform="translate(${round(left)} ${round(top + FACET_TITLE)})">${small.parts.join("")}</g>`);
      lowest = Math.max(lowest, small.height);
    }
    top += FACET_TITLE + lowest + (row < rows - 1 ? 14 : 0);
  }
  frame.height = top;
}

// ── entry ──────────────────────────────────────────────────────────────────────────────────

function drawShape(frame: Frame, spec: ChartSpec): void {
  switch (spec.type) {
    case "bar": drawBar(frame, spec); break;
    case "line":
    case "area": drawLine(frame, spec); break;
    case "scatter": drawScatter(frame, spec); break;
    case "histogram": drawHistogram(frame, spec); break;
    case "heatmap": drawHeatmap(frame, spec); break;
    case "donut": drawDonut(frame, spec); break;
    case "box": drawBox(frame, spec); break;
    case "waterfall": drawWaterfall(frame, spec); break;
  }
}

/** The chart as an SVG document string. */
export function renderChartSvg(spec: ChartSpec, options: ChartRenderOptions = {}): string {
  const theme = options.theme ?? "dark";
  const width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(options.width ?? 560)));
  const frame = newFrame(theme, { ...INK[theme], ...options.ink }, width, options.height ? { tall: Math.max(120, Math.round(options.height)) } : {});
  if (spec.facet) drawFacets(frame, spec);
  else drawShape(frame, spec);
  return wrap(frame, describeChart(spec));
}

/** The palette a chart draws with, for tests and documentation. */
export const CHART_COLOURS = CATEGORICAL;
