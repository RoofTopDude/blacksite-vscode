/* The `chart` fence: a JSON description of a chart, for the shapes Mermaid cannot draw.
 *
 * Mermaid covers diagrams and a few charts (pie, one bar-plus-line XY chart, Sankey, radar,
 * treemap). It has no scatter or bubble plot, stacked or grouped bars, histogram, heatmap, or
 * box plot, and no legend for its series. A ```chart block fills that gap. Unlike a drawing
 * language, a chart is data plus a few choices, so the spec is small, and every mistake in it
 * (a field that is not in the data, text where a number belongs) is reported by name.
 *
 * Pure parsing, no DOM and no vscode: the host's diagram_check, the webview's renderer, and
 * the tests all read it through here.
 */
import { finenessOf, formatDate, toDate } from "./chart-axis.js";
import { readChartExtras, unknownFieldWarnings, type ChartExtras } from "./chart-extras.js";

export const CHART_TYPES = ["bar", "line", "area", "scatter", "histogram", "heatmap", "donut", "box", "waterfall"] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export const MAX_CHART_ROWS = 2_000;
export const MAX_CHART_SERIES = 8;
export const MAX_CHART_CATEGORIES = 60;
export const MAX_CHART_FACETS = 12;
export const MAX_CHART_SOURCE_CHARS = 400_000;

export type ChartRow = Record<string, unknown>;

/** How the values along x are read: names one after another, or a place on a line of numbers or dates. */
export type XKind = "category" | "number" | "date";

export interface ChartSpec extends ChartExtras {
  type: ChartType;
  xKind: XKind;
  title?: string;
  subtitle?: string;
  /** Horizontal axis: a category or number per row. */
  x?: string;
  /** Vertical axis: one field per series (wide data), or one field with `series` (long data). */
  y: string[];
  /** A field whose distinct values become the series (long data). */
  series?: string;
  /** Scatter: a numeric field that sizes each point, making it a bubble plot. */
  size?: string;
  /** Heatmap, donut, histogram, box: the numeric field. */
  value?: string;
  /** Donut and box: the field that names each slice or group. */
  category?: string;
  rows: ChartRow[];
  /** Bar and area: true stacks series; "percent" stacks them to 100%. */
  stack: boolean | "percent";
  /** Bar: draw bars sideways, for long category names. */
  horizontal: boolean;
  /** Histogram: number of bins. Chosen from the data when omitted. */
  bins?: number;
  /** Appended to values: "ms", "%", "tokens". A leading "$", "€" or "£" is put in front instead. */
  unit?: string;
  xLabel?: string;
  yLabel?: string;
  /** Series display names, by field or value. */
  names: Record<string, string>;
  /** false hides the value labels drawn on bars, cells and slices. */
  labels: boolean;
  /** Value axis in powers of ten. */
  log: boolean;
  /** Scatter: the horizontal axis in powers of ten. */
  xLog: boolean;
  yMin?: number;
  yMax?: number;
  /** Bar: order the categories by value. */
  sort?: "asc" | "desc";
  /** Bar: fields drawn as lines over the bars, on the same axis. */
  lineSeries: string[];
  /** A field whose every value gets a small chart of its own, all on the same scales. */
  facet?: string;
  /** Waterfall: categories that stand on the ground, showing where the running total is. */
  totals: string[];
  /** The whole chart's series and categories, for one facet of it to keep the same colours and places. */
  order?: { series: string[]; categories: string[] };
}

export type ChartParse = { ok: true; spec: ChartSpec; warnings: string[] } | { ok: false; error: string };

const FIELDS = [
  "type", "title", "subtitle", "x", "y", "series", "size", "value", "category", "data", "stack", "horizontal", "bins", "unit",
  "xLabel", "yLabel", "names", "labels", "xType", "yScale", "xScale", "log", "yMin", "yMax", "sort", "lineSeries", "facet", "totals", "file",
] as const;

const MAX_TEXT = 200;

function text(value: unknown, max = MAX_TEXT): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

/** A finite number from a number, or from text like "1,200", "45%", "$3.50". */
export function toNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const cleaned = value.trim().replace(/[,\s$€£%]/g, "");
  if (!cleaned || !/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(cleaned)) return undefined;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function fieldList(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim());
  return [];
}

/** Rows from either `[{…}, {…}]` or the compact `{ "columns": […], "rows": [[…], […]] }`. */
function readRows(data: unknown): ChartRow[] | string {
  if (Array.isArray(data)) {
    const rows: ChartRow[] = [];
    for (const [index, row] of data.entries()) {
      if (!row || typeof row !== "object" || Array.isArray(row)) return `data row ${index + 1} is not an object. Use [{"field": value}, …] or {"columns": […], "rows": [[…]]}.`;
      rows.push(row as ChartRow);
    }
    return rows;
  }
  if (data && typeof data === "object") {
    const { columns, rows } = data as { columns?: unknown; rows?: unknown };
    if (!Array.isArray(columns) || !columns.every((column) => typeof column === "string") || !Array.isArray(rows)) {
      return "compact data needs a \"columns\" array of names and a \"rows\" array of arrays.";
    }
    const names = columns as string[];
    const out: ChartRow[] = [];
    for (const [index, row] of rows.entries()) {
      if (!Array.isArray(row)) return `data row ${index + 1} is not an array.`;
      out.push(Object.fromEntries(names.map((name, at) => [name, row[at]])));
    }
    return out;
  }
  return "`data` is missing. Give an array of row objects, or {\"columns\": […], \"rows\": [[…]]}.";
}

function availableFields(rows: ChartRow[]): string[] {
  const seen = new Set<string>();
  for (const row of rows.slice(0, 50)) for (const key of Object.keys(row)) seen.add(key);
  return [...seen];
}

/** Parse the text of a ```chart block. */
export function parseChartSpec(source: string): ChartParse {
  if (source.length > MAX_CHART_SOURCE_CHARS) {
    return { ok: false, error: `The chart is ${source.length.toLocaleString()} characters; the limit is ${MAX_CHART_SOURCE_CHARS.toLocaleString()}. Aggregate the data first.` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `A chart block must be JSON (double-quoted keys and strings, no comments or trailing commas): ${detail}` };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "A chart block must be one JSON object." };
  const input = raw as Record<string, unknown>;

  const type = text(input["type"])?.toLowerCase();
  if (!type || !(CHART_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: `\`type\` must be one of: ${CHART_TYPES.join(", ")}.${type ? ` Got "${type}".` : ""}` };
  }

  if (input["data"] === undefined && input["file"] !== undefined) {
    return { ok: false, error: "`file` is read when Blacksite builds the picture: in ui_show, ui_preview_render, a question card or a presentation. A chart written into a reply needs its rows in `data`." };
  }
  const rowsOrError = readRows(input["data"]);
  if (typeof rowsOrError === "string") return { ok: false, error: rowsOrError };
  const rows = rowsOrError;
  if (rows.length === 0) return { ok: false, error: "`data` has no rows." };
  if (rows.length > MAX_CHART_ROWS) {
    return { ok: false, error: `\`data\` has ${rows.length.toLocaleString()} rows; the limit is ${MAX_CHART_ROWS.toLocaleString()}. Aggregate or sample it before charting.` };
  }

  const stackInput = input["stack"];
  const { extras, warnings } = readChartExtras(input);
  warnings.push(...unknownFieldWarnings(input, FIELDS));
  const yMin = toNumber(input["yMin"]);
  const yMax = toNumber(input["yMax"]);
  const sort = input["sort"] === "asc" || input["sort"] === "ascending" ? "asc" : input["sort"] === "desc" || input["sort"] === "descending" || input["sort"] === true ? "desc" : undefined;
  const spec: ChartSpec = {
    type: type as ChartType,
    xKind: "category",
    ...extras,
    log: input["yScale"] === "log" || input["log"] === true,
    xLog: input["xScale"] === "log",
    ...(yMin !== undefined ? { yMin } : {}),
    ...(yMax !== undefined ? { yMax } : {}),
    ...(sort ? { sort } : {}),
    lineSeries: fieldList(input["lineSeries"]),
    ...(text(input["facet"]) ? { facet: text(input["facet"])! } : {}),
    totals: (Array.isArray(input["totals"]) ? input["totals"] : [input["totals"]]).filter((entry) => typeof entry === "string" || typeof entry === "number").map(String),
    ...(text(input["title"]) ? { title: text(input["title"])! } : {}),
    ...(text(input["subtitle"]) ? { subtitle: text(input["subtitle"])! } : {}),
    ...(text(input["x"]) ? { x: text(input["x"])! } : {}),
    y: fieldList(input["y"]),
    ...(text(input["series"]) ? { series: text(input["series"])! } : {}),
    ...(text(input["size"]) ? { size: text(input["size"])! } : {}),
    ...(text(input["value"]) ? { value: text(input["value"])! } : {}),
    ...(text(input["category"]) ? { category: text(input["category"])! } : {}),
    rows,
    stack: stackInput === "percent" ? "percent" : stackInput === true,
    horizontal: input["horizontal"] === true,
    ...(typeof input["bins"] === "number" && input["bins"] >= 2 ? { bins: Math.min(60, Math.round(input["bins"])) } : {}),
    ...(text(input["unit"], 24) ? { unit: text(input["unit"], 24)! } : {}),
    ...(text(input["xLabel"]) ? { xLabel: text(input["xLabel"])! } : {}),
    ...(text(input["yLabel"]) ? { yLabel: text(input["yLabel"])! } : {}),
    names: input["names"] && typeof input["names"] === "object" && !Array.isArray(input["names"])
      ? Object.fromEntries(Object.entries(input["names"] as Record<string, unknown>).filter(([, value]) => typeof value === "string").map(([key, value]) => [key, (value as string).slice(0, 60)]))
      : {},
    labels: input["labels"] !== false,
  };

  // Aliases a model reaches for: a donut or box takes `x`/`y` as its category/value, a histogram
  // takes its numbers from `x`, `y`, or `value`.
  if (spec.type === "donut" || spec.type === "box") {
    spec.category ??= spec.x;
    spec.value ??= spec.y[0];
  }
  if (spec.type === "histogram") spec.value ??= spec.x ?? spec.y[0];

  const wantedKind = input["xType"];
  spec.xKind = wantedKind === "category" ? "category" : kindOf(spec);
  if ((wantedKind === "date" || wantedKind === "number") && spec.xKind !== wantedKind) {
    warnings.push(`Not every \`${spec.x}\` can be read as a ${wantedKind}, so they are spaced evenly as categories.${wantedKind === "date" ? " Write dates as 2026-03-05." : ""}`);
  }
  const problem = checkFields(spec);
  return problem ? { ok: false, error: problem } : { ok: true, spec, warnings: [...warnings, ...readingWarnings(spec)] };
}

/** Whether every value along x is a date, or a number. Only lines and areas have distances along x. */
function kindOf(spec: ChartSpec): XKind {
  if (!spec.x || (spec.type !== "line" && spec.type !== "area" && spec.type !== "scatter")) return "category";
  const values = distinct(spec.rows, spec.x);
  if (values.length === 0) return "category";
  if (values.every((value) => toNumber(value) !== undefined)) return "number";
  return values.every((value) => toDate(value) !== undefined) ? "date" : "category";
}

/** Where a value along x lies on a continuous axis. */
export function xPosition(spec: Pick<ChartSpec, "xKind">, value: unknown): number | undefined {
  return spec.xKind === "date" ? toDate(value) : toNumber(value);
}

/** A chart that is drawn but says something the data does not, or hides something it does. */
function readingWarnings(spec: ChartSpec): string[] {
  const said: string[] = [];
  const bars = spec.type === "bar" || spec.type === "waterfall";
  if (bars && spec.x && !spec.sort) {
    const dates = distinct(spec.rows, spec.x).map(toDate);
    if (dates.length > 2 && dates.every((at) => at !== undefined)) {
      const gaps = dates.slice(1).map((at, index) => at! - dates[index]!);
      const [low, high] = [Math.min(...gaps), Math.max(...gaps)];
      if (low <= 0) said.push("The dates along x are not in order.");
      // Months differ by three days and are still evenly spaced to a reader.
      else if (high > low * 1.6) said.push("The bars are evenly spaced but their dates are not. Use a line, which puts each date where it falls.");
    }
  }
  if (spec.log && bars) said.push("Bars are measured from zero, which a log axis does not have. `yScale` was ignored; use a line or scatter chart.");
  if (bars && ((spec.yMin ?? 0) > 0)) said.push("Bars start at zero, or their lengths mislead. `yMin` was ignored.");
  if (spec.log && !bars && (spec.type === "line" || spec.type === "scatter") && spec.y.some((field) => spec.rows.some((row) => (toNumber(row[field]) ?? 1) <= 0))) {
    said.push("Values of zero or below have no place on a log axis and are left out.");
  }
  const names = [...chartSeriesNames(spec), ...spec.lineSeries];
  const categories = new Set([...chartCategories(spec), ...(spec.category ? distinct(spec.rows, spec.category) : [])]);
  for (const wanted of spec.highlight) {
    if (!names.includes(wanted) && !names.some((name) => spec.names[name] === wanted) && !categories.has(wanted)) {
      said.push(`\`highlight\` names "${wanted}", which is neither a series nor a category here.`);
    }
  }
  if (spec.lineSeries.length && spec.type === "bar") {
    const most = (fields: string[]): number => Math.max(0, ...fields.flatMap((field) => spec.rows.map((row) => Math.abs(toNumber(row[field]) ?? 0))));
    const [bar, line] = [most(spec.y), most(spec.lineSeries)];
    if (bar && line && (bar > line * 12 || line > bar * 12)) said.push("The line and the bars are on one axis but far apart in size, so one of them reads as flat. Draw two charts.");
  }
  if (!spec.title) said.push("It has no `title`. Say what the chart shows, or better what it proves.");
  return said;
}

function checkFields(spec: ChartSpec): string | undefined {
  const fields = availableFields(spec.rows);
  const where = `Fields in the data: ${fields.join(", ") || "none"}.`;
  const named = (field: string | undefined, role: string): string | undefined =>
    field && !fields.includes(field) ? `\`${role}\` names "${field}", which is not in the data. ${where}` : undefined;

  const numeric = (field: string, role: string): string | undefined => {
    const missing = named(field, role);
    if (missing) return missing;
    for (const [index, row] of spec.rows.entries()) {
      const value = row[field];
      if (value === null || value === undefined || value === "") continue;
      if (toNumber(value) === undefined) return `\`${role}\` "${field}" must be numeric, but row ${index + 1} has ${JSON.stringify(value)}.`;
    }
    return undefined;
  };
  const required = (field: string | undefined, role: string, hint: string): string | undefined =>
    field ? undefined : `A ${spec.type} chart needs \`${role}\` ${hint}.`;

  const issues: Array<string | undefined> = [];
  const series = spec.series;
  issues.push(named(series, "series"), named(spec.x, "x"));

  switch (spec.type) {
    case "bar":
    case "line":
    case "area": {
      issues.push(required(spec.x, "x", "(the category or number along the bottom)"));
      if (spec.y.length === 0) issues.push("A chart needs `y`: a numeric field, or an array of them for several series.");
      for (const field of spec.y) issues.push(numeric(field, "y"));
      if (series && spec.y.length > 1) issues.push("Use either several `y` fields or one `y` with `series`, not both.");
      if (spec.lineSeries.length && spec.type !== "bar") issues.push("`lineSeries` draws lines over bars, so it needs `type`: \"bar\".");
      for (const field of spec.lineSeries) issues.push(numeric(field, "lineSeries"));
      break;
    }
    case "waterfall": {
      issues.push(required(spec.x, "x", "(the step along the bottom)"));
      if (spec.y.length !== 1) issues.push("A waterfall chart needs exactly one `y` field: how much each step adds or takes away.");
      else issues.push(numeric(spec.y[0]!, "y"));
      break;
    }
    case "scatter": {
      issues.push(required(spec.x, "x", "(a numeric field)"));
      if (spec.x && spec.xKind !== "date") issues.push(numeric(spec.x, "x"));
      if (spec.y.length !== 1) issues.push("A scatter chart needs exactly one `y` field.");
      else issues.push(numeric(spec.y[0]!, "y"));
      if (spec.size) issues.push(numeric(spec.size, "size"));
      break;
    }
    case "histogram": {
      issues.push(required(spec.value, "value", "(the numeric field to bin)"));
      if (spec.value) issues.push(numeric(spec.value, "value"));
      break;
    }
    case "heatmap": {
      issues.push(required(spec.x, "x", "(the column category)"));
      if (spec.y.length !== 1) issues.push("A heatmap needs exactly one `y` field (the row category).");
      issues.push(required(spec.value, "value", "(the numeric field that colours each cell)"));
      if (spec.value) issues.push(numeric(spec.value, "value"));
      issues.push(named(spec.y[0], "y"));
      break;
    }
    case "donut": {
      issues.push(required(spec.category, "category", "(or `x`): the field naming each slice"));
      issues.push(required(spec.value, "value", "(or `y`): the numeric field sizing each slice"));
      if (spec.category) issues.push(named(spec.category, "category"));
      if (spec.value) issues.push(numeric(spec.value, "value"));
      break;
    }
    case "box": {
      issues.push(required(spec.category, "category", "(or `x`): the field naming each group"));
      issues.push(required(spec.value, "value", "(or `y`): the numeric field to summarise"));
      if (spec.category) issues.push(named(spec.category, "category"));
      if (spec.value) issues.push(numeric(spec.value, "value"));
      break;
    }
  }
  if (spec.facet) {
    issues.push(named(spec.facet, "facet"));
    if (spec.type === "donut" || spec.type === "heatmap" || spec.type === "box" || spec.type === "waterfall") issues.push(`\`facet\` works with bar, line, area, scatter and histogram, not ${spec.type}.`);
  }
  const first = issues.find((issue) => issue !== undefined);
  if (first) return first;

  // The limits that keep a chart legible.
  const seriesCount = chartSeriesNames(spec).length;
  if (seriesCount > MAX_CHART_SERIES) {
    return `${seriesCount} series is more than ${MAX_CHART_SERIES}: past that the colours cannot be told apart. Keep the ${MAX_CHART_SERIES - 1} that matter and fold the rest into "Other", or draw one chart per group.`;
  }
  const categories = chartCategories(spec).length;
  if ((spec.type === "bar" || spec.type === "line" || spec.type === "area" || spec.type === "waterfall") && spec.xKind === "category" && categories > MAX_CHART_CATEGORIES) {
    const dated = distinct(spec.rows, spec.x!).every((value) => toDate(value) !== undefined);
    return `${categories} categories along x is more than ${MAX_CHART_CATEGORIES}. ${dated ? "Use a line, which takes any number of dates, or aggregate to weeks or months." : `Aggregate, or show the top ${MAX_CHART_CATEGORIES}.`}`;
  }
  const facets = spec.facet ? distinct(spec.rows, spec.facet).length : 0;
  if (facets > MAX_CHART_FACETS) return `\`facet\` would make ${facets} small charts; the limit is ${MAX_CHART_FACETS}. Keep the ones that matter.`;
  return undefined;
}

/** The distinct values of `field`, in the order they first appear. */
export function distinct(rows: ChartRow[], field: string): string[] {
  const seen = new Set<string>();
  for (const row of rows) {
    const value = row[field];
    if (value !== null && value !== undefined && value !== "") seen.add(String(value));
  }
  return [...seen];
}

/** Series names in display order: the `series` field's values, or the `y` fields. */
export function chartSeriesNames(spec: ChartSpec): string[] {
  if (spec.order) return spec.order.series;
  if (spec.series && (spec.type === "bar" || spec.type === "line" || spec.type === "area" || spec.type === "scatter")) {
    return distinct(spec.rows, spec.series);
  }
  if (spec.type === "bar" || spec.type === "line" || spec.type === "area") return spec.y;
  return [];
}

/** The x values of a bar, line, or area chart: along the axis when there is one, by size when sorted,
 *  otherwise in the order they first appear. */
export function chartCategories(spec: ChartSpec): string[] {
  if (spec.order && spec.xKind === "category") return spec.order.categories;
  if (!spec.x) return [];
  const names = distinct(spec.rows, spec.x);
  if (spec.xKind !== "category") return names.sort((a, b) => xPosition(spec, a)! - xPosition(spec, b)!);
  if (!spec.sort || spec.type !== "bar") return names;
  const size = new Map(names.map((name) => [name, 0]));
  for (const row of spec.rows) for (const field of spec.y) size.set(String(row[spec.x]), (size.get(String(row[spec.x])) ?? 0) + (toNumber(row[field]) ?? 0));
  const way = spec.sort === "asc" ? 1 : -1;
  return names.sort((a, b) => way * (size.get(a)! - size.get(b)!));
}

/** A value along x as it is written under the chart. */
export function chartXLabel(spec: ChartSpec, value: string, dates?: readonly number[]): string {
  if (spec.xKind !== "date") return value;
  const at = toDate(value);
  return at === undefined ? value : formatDate(at, finenessOf(dates ?? [at]));
}

/** What a chart is, in a sentence, for its accessible label and for a tool result. */
export function describeChart(spec: ChartSpec): string {
  const names = chartSeriesNames(spec);
  const kind = spec.type === "donut" ? "Donut chart" : spec.type === "box" ? "Box plot" : `${spec.type[0]!.toUpperCase()}${spec.type.slice(1)} chart`;
  const parts = [spec.title ? `${kind}: ${spec.title}` : kind, `${spec.rows.length} rows`];
  if (spec.facet) parts.push(`one chart per ${spec.facet}`);
  if (names.length > 1) parts.push(`${names.length} series (${names.map((name) => spec.names[name] ?? name).join(", ")})`);
  return parts.join(", ");
}
