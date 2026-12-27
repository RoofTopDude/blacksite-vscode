/* A chart of a deck as a chart of PowerPoint's own, whose numbers can be opened and changed there.
 *
 * PowerPoint draws bars, lines, areas and rings, with a line at a level and words on a point. For
 * anything else (small charts side by side, shaded stretches, scatter plots, dates an uneven time
 * apart) this gives the reason, and the slide gets a picture of ours. A chart that says something
 * else than the one on the slide would be worse than one that cannot be edited. */
import type PptxGenJS from "pptxgenjs";
import { linearAxis, logAxis } from "../shared/chart-axis.js";
import { categoryColour, textWidth } from "../shared/chart-frame.js";
import { donutSlices, seriesData, withUnit } from "../shared/chart-render.js";
import { chartCategories, chartXLabel, xPosition, type ChartSpec } from "../shared/chart-spec.js";
import type { DeckTheme } from "../shared/deck-html.js";
import type { Box } from "../shared/deck-layout.js";
import { categorical, type DiagramInk } from "../shared/diagram-theme.js";

/** Words on one point of a series, which the library that writes the file cannot say itself. */
export interface PointLabel {
  series: number; index: number; text: string; position: "t" | "b" | "l" | "r" | "outEnd"; colour: string; size: number;
  /** Moved from there by this share of the chart's height, up being negative. */
  shift?: number;
}

export interface NativeChart {
  type: "bar" | "line" | "area" | "doughnut";
  data: Array<{ name: string; labels: string[]; values: Array<number | null> }>;
  options: PptxGenJS.IChartOpts;
  labels: PointLabel[];
  /** Which series are lines at a level, drawn dashed and without marks. */
  levels: number[];
}

const HEX = (colour: string): string => colour.replace("#", "").toUpperCase();
const quoted = (text: string): string => `"${text.replace(/"/g, "'")}"`;

/** How Excel is told to write numbers like ours: with their unit, and only the decimals they have. */
export function numberFormat(values: readonly number[], unit: string | undefined): string {
  const decimals = Math.min(2, Math.max(0, ...values.slice(0, 200).map((value) => (Number.isInteger(value) ? 0 : (String(Number(value.toFixed(2))).split(".")[1] ?? "").length))));
  const number = `#,##0${decimals ? `.${"0".repeat(decimals)}` : ""}`;
  if (!unit) return number;
  return /^[$€£]/.test(unit.trim()) ? `${quoted(unit.trim())}${number}` : `${number}${quoted(/^[%°]/.test(unit.trim()) ? unit.trim() : ` ${unit.trim()}`)}`;
}

/** Whether these places along the bottom are the same distance apart, as PowerPoint will put them. */
function even(places: readonly number[]): boolean {
  const gaps = places.slice(1).map((at, index) => at - places[index]!);
  return gaps.length < 2 || Math.max(...gaps) <= Math.min(...gaps) * 1.15;
}

export function nativeChart(spec: ChartSpec, theme: DeckTheme, box: Box, font: string): NativeChart | { reason: string } {
  const { type } = spec;
  if (type !== "bar" && type !== "line" && type !== "area" && type !== "donut") return { reason: `PowerPoint has no ${type === "histogram" || type === "box" || type === "waterfall" || type === "heatmap" ? type : `${type} chart like ours`} that keeps its look` };
  if (spec.facet) return { reason: "it is several small charts" };
  if (spec.lineSeries.length) return { reason: "it has lines over its bars" };
  if (spec.bands.length) return { reason: "it has shaded stretches" };
  if (spec.lines.length && type !== "line") return { reason: "it has a line at a level" };
  if (spec.lines.some((line) => line.axis === "x")) return { reason: "it marks a moment with a line" };

  const zoom = box.w >= 700 ? 1.55 : box.w >= 460 ? 1.4 : 1.25;
  const small = Math.round(11 * zoom * 0.75);
  const ink: DiagramInk = { ...theme.ink, accent: theme.accent };
  const shared: PptxGenJS.IChartOpts = { showTitle: false, showLegend: false, legendFontFace: font, legendFontSize: small, legendColor: HEX(ink.secondary), dataLabelFontFace: font, dataLabelFontSize: small, dataLabelColor: HEX(ink.secondary) };

  if (type === "donut") {
    const slices = donutSlices(spec);
    const names = slices.map((slice) => slice.name);
    return {
      type: "doughnut", labels: [], levels: [],
      data: [{ name: spec.title ?? spec.value ?? "Share", labels: names, values: slices.map((slice) => slice.value) }],
      options: { ...shared, holeSize: 62, showLegend: true, legendPos: box.w > box.h * 1.2 ? "r" : "b", showPercent: true, showValue: false, showLabel: false, showLeaderLines: false, dataBorder: { pt: 1.5, color: HEX(ink.surface) }, dataLabelColor: "FFFFFF", chartColors: names.map((name, index) => HEX(categoryColour(spec, names, name, categorical(theme.mode, index), ink))) },
    };
  }

  const categories = chartCategories(spec);
  const places = spec.xKind === "category" ? [] : categories.map((category) => xPosition(spec, category)!);
  if (!even(places)) return { reason: "its points are not evenly spaced" };
  const series = seriesData(spec, theme.mode, ink);
  const stacked = spec.stack !== false && series.length > 1 && type !== "line";
  const percent = stacked && spec.stack === "percent";
  if (type === "area" && percent) return { reason: "it is an area chart of shares" };
  const noted = spec.notes.map((note) => ({ note, index: categories.findIndex((category) => category === String(note.x) || (spec.xKind !== "category" && xPosition(spec, category) === xPosition(spec, note.x))) }));
  if (noted.length && (type === "area" || stacked)) return { reason: "it has notes on its points" };
  if (noted.some(({ note, index }) => index < 0 || note.y !== undefined)) return { reason: "it has notes that are not on a point of the data" };

  // Dates of one year say it once, under the axis, and are short enough to stand side by side.
  const named = categories.map((category) => chartXLabel(spec, category, places));
  const year = spec.xKind === "date" ? / (\d{4})$/.exec(named[0] ?? "")?.[1] : undefined;
  const oneYear = !!year && named.every((name) => name.endsWith(` ${year}`) && name.length > 5);
  const names = oneYear ? named.map((name) => name.slice(0, -5)) : named;
  const below = spec.xLabel ?? (oneYear ? year : undefined);
  const data = series.map((each) => ({ name: each.label, labels: names, values: categories.map((category) => each.values.get(category) ?? null) }));
  const colours = series.map((each) => each.colour);
  const values = data.flatMap((each) => each.values).filter((value): value is number => value !== null);
  const labels: PointLabel[] = noted.map(({ note, index }) => {
    const on = data.reduce((best, each, at) => ((each.values[index] ?? -Infinity) > (data[best]!.values[index] ?? -Infinity) ? at : best), 0);
    return { series: on, index, text: note.text, position: type === "bar" ? "outEnd" : "t", colour: HEX(ink.text), size: small };
  });
  const levels = spec.lines.map((line) => {
    const value = Number(line.at);
    data.push({ name: line.label ?? "Level", labels: names, values: names.map(() => value) });
    colours.push(ink.secondary);
    labels.push({ series: data.length - 1, index: names.length - 1, text: line.label ? `${line.label} ${withUnit(numberText(value), spec.unit)}` : withUnit(numberText(value), spec.unit), position: "t", colour: HEX(ink.secondary), size: small });
    return data.length - 1;
  });

  const sums = categories.map((_, index) => series.reduce((sum, _each, at) => sum + Math.max(0, data[at]!.values[index] ?? 0), 0));
  const high = Math.max(...(stacked ? sums : values), ...spec.lines.map((line) => Number(line.at)), spec.yMax ?? -Infinity);
  const low = Math.min(...values, ...spec.lines.map((line) => Number(line.at)), ...(type === "line" ? [spec.yMin ?? Infinity] : [0]));
  const logged = spec.log && type === "line" && low > 0;
  const axis = percent ? undefined : logged ? logAxis(low, high) : linearAxis(low, high);
  if (type === "line" && axis && noted.length) {
    // About where PowerPoint will put the lines, so that the words can stay off them.
    const text = small / 0.75;
    const plot: Box = { x: 60, y: 10, w: Math.max(1, box.w - 75), h: Math.max(1, box.h - 40 - text * (below ? 4 : 2.2)) };
    const share = (value: number): number => (logged ? Math.log(value / axis.min) / Math.log(axis.max / axis.min) : (value - axis.min) / (axis.max - axis.min));
    const lines = data.map((each) => each.values.map((value, index) => (value === null ? undefined : { x: plot.x + ((index + 0.5) / names.length) * plot.w, y: plot.y + (1 - share(value)) * plot.h })));
    for (const label of labels.slice(0, noted.length)) {
      const point = lines[label.series]![label.index];
      if (point) Object.assign(label, clearOf(lines, plot, box.h, point, textWidth(label.text, text), text * 1.3));
    }
  }
  const format = numberFormat(axis?.ticks ?? [], percent ? "%" : spec.unit);
  // One bar per category can say its number itself.
  const written = type === "bar" && spec.labels && !stacked && categories.length * series.length <= 18 && !noted.length;
  const grid = { color: HEX(ink.grid), size: 0.75, style: "solid" as const };
  const wide = Math.max(...names.map((name) => textWidth(name, small / 0.75)));
  const every = Math.max(1, Math.ceil((names.length * (wide + 12)) / Math.max(1, box.w - 70)));
  const oneByOne = type === "bar" && series.length === 1 && spec.highlight.some((name) => categories.includes(name));
  return {
    type, data, labels, levels,
    options: {
      ...shared,
      chartColors: (oneByOne ? categories.map((category) => categoryColour(spec, categories, category, colours[0]!, ink)) : colours).map(HEX),
      ...(type === "bar" ? { barDir: spec.horizontal ? "bar" as const : "col" as const, barGrouping: percent ? "percentStacked" : stacked ? "stacked" : "clustered", barGapWidthPct: series.length > 1 && !stacked ? 45 : 40, barOverlapPct: stacked ? 100 : -6 } : {}),
      ...(type === "line" ? { lineSize: 2, lineSmooth: false, lineDataSymbol: names.length <= 30 ? "circle" as const : "none" as const, lineDataSymbolSize: 6 } : {}),
      ...(type === "area" ? { barGrouping: stacked ? "stacked" : "standard", chartColorsOpacity: stacked ? 78 : 30 } : {}),
      ...(series.length > 1 ? { showLegend: true, legendPos: "t" as const } : {}),
      showValue: written, dataLabelFormatCode: numberFormat(values, spec.unit), ...(written ? { dataLabelPosition: "outEnd" as const } : {}),
      displayBlanksAs: "gap",
      ...(axis ? { valAxisMinVal: axis.min, valAxisMaxVal: axis.max, ...(logged ? { valAxisLogScaleBase: 10 } : { valAxisMajorUnit: axis.ticks[1]! - axis.ticks[0]! }) } : {}),
      valAxisLabelFormatCode: percent ? "0%" : format, valAxisLabelColor: HEX(ink.muted), valAxisLabelFontFace: font, valAxisLabelFontSize: small, valAxisLineShow: false, valGridLine: grid,
      valAxisHidden: written && spec.horizontal,
      catAxisLabelColor: HEX(ink.muted), catAxisLabelFontFace: font, catAxisLabelFontSize: small, catAxisLineColor: HEX(ink.axis), catGridLine: { style: "none" }, catAxisLabelPos: "low",
      ...(every > 1 && !spec.horizontal ? { catAxisLabelFrequency: String(every) } : {}),
      ...(spec.horizontal ? { catAxisOrientation: "maxMin" as "minMax", valAxisLabelPos: "high" as const } : {}),
      ...(below ? { showCatAxisTitle: true, catAxisTitle: below, catAxisTitleColor: HEX(ink.muted), catAxisTitleFontFace: font, catAxisTitleFontSize: small } : {}),
      ...(spec.yLabel ? { showValAxisTitle: true, valAxisTitle: spec.yLabel, valAxisTitleColor: HEX(ink.muted), valAxisTitleFontFace: font, valAxisTitleFontSize: small } : {}),
    },
  };
}

interface Point { x: number; y: number }

/** Whether a line from one point to the other touches a rectangle. */
function touches(from: Point, to: Point, box: Box): boolean {
  let [start, end] = [0, 1];
  for (const [at, along, least, most] of [[from.x, to.x - from.x, box.x, box.x + box.w], [from.y, to.y - from.y, box.y, box.y + box.h]] as const) {
    if (along === 0) { if (at < least || at > most) return false; continue; }
    const [a, b] = [(least - at) / along, (most - at) / along];
    start = Math.max(start, Math.min(a, b));
    end = Math.min(end, Math.max(a, b));
  }
  return start <= end;
}

/** Beside, over or under its point: the first place where words lie on none of the lines. */
function clearOf(lines: ReadonlyArray<ReadonlyArray<Point | undefined>>, plot: Box, whole: number, point: Point, wide: number, tall: number): Pick<PointLabel, "position" | "shift"> {
  const [off, up] = [7, tall * 0.85];
  const places: Array<{ position: "t" | "b" | "l" | "r"; x: number; y: number; shift?: number }> = [
    { position: "t", x: point.x - wide / 2, y: point.y - off - tall },
    { position: "b", x: point.x - wide / 2, y: point.y + off },
    { position: "r", x: point.x + off, y: point.y - tall / 2 - up, shift: -up / whole },
    { position: "l", x: point.x - off - wide, y: point.y - tall / 2 + up, shift: up / whole },
    { position: "r", x: point.x + off, y: point.y - tall / 2 + up, shift: up / whole },
    { position: "l", x: point.x - off - wide, y: point.y - tall / 2 - up, shift: -up / whole },
  ];
  const free = places.find(({ x, y }) => x >= plot.x && x + wide <= plot.x + plot.w && y >= plot.y - tall && y + tall <= plot.y + plot.h
    && !lines.some((line) => line.some((to, index) => { const from = line[index - 1]; return !!from && !!to && touches(from, to, { x: x - 2, y: y - 1, w: wide + 4, h: tall + 2 }); })));
  return free ? { position: free.position, ...(free.shift ? { shift: free.shift } : {}) } : { position: "t" };
}

const numberText = (value: number): string => value.toLocaleString("en-US", { maximumFractionDigits: 2 });

const xml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Adds to a chart's XML what the library has no option for: words on a point, and dashed levels. */
export function finishChart(chart: string, { labels, levels }: Pick<NativeChart, "labels" | "levels">): string {
  let index = -1;
  // A missing number is a point that is not there; an empty one is read as damage by some programs.
  return chart.replace(/<c:pt idx="\d+"><c:v><\/c:v><\/c:pt>/g, "").replace(/<c:ser>[\s\S]*?<\/c:ser>/g, (series) => {
    index++;
    let made = series;
    const own = labels.filter((label) => label.series === index).sort((a, b) => a.index - b.index);
    if (own.length) {
      made = made.replace("<c:dLbls>", () => `<c:dLbls>${own.map((label) => `<c:dLbl><c:idx val="${label.index}"/>${label.shift ? `<c:layout><c:manualLayout><c:x val="0"/><c:y val="${label.shift.toFixed(4)}"/></c:manualLayout></c:layout>` : ""}<c:tx><c:rich><a:bodyPr wrap="none"/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="${label.size * 100}"><a:solidFill><a:srgbClr val="${label.colour}"/></a:solidFill></a:rPr><a:t>${xml(label.text)}</a:t></a:r></a:p></c:rich></c:tx><c:dLblPos val="${label.position}"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbl>`).join("")}`);
    }
    if (levels.includes(index)) made = made.replace(/<a:prstDash val="solid"\/>/, '<a:prstDash val="dash"/>').replace(/<c:symbol val="[^"]*"\/>\s*(?:<c:size val="\d+"\/>)?/, '<c:symbol val="none"/>');
    return made;
  });
}
