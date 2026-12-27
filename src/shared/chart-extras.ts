/* What a chart can say about its data beyond drawing it: a target, a stretch of time that mattered,
 * a note on one point, the one series to look at.
 *
 * Read apart from the rest of the spec because each has the same trap. Models know several chart
 * libraries, so they write `annotations`, `target` or `referenceLines` for the same wish. Those are
 * all read here, and a field nobody knows is named in a warning. It used to be dropped, and the
 * chart reported as fine without the line it had been asked for.
 */
import { toDate } from "./chart-axis.js";

/** A line across the plot at one value: a target, a limit, a release. */
export interface ChartLine { axis: "x" | "y"; at: string | number; label?: string }
/** A shaded stretch between two values. */
export interface ChartBand { axis: "x" | "y"; from: string | number; to: string | number; label?: string }
/** Words beside a point. Without `y` they sit on the data there. */
export interface ChartNote { x: string | number; y?: number; text: string }

export interface ChartExtras {
  lines: ChartLine[];
  bands: ChartBand[];
  notes: ChartNote[];
  /** Series or categories that keep their colour while the rest step back. */
  highlight: string[];
}

export const MAX_CHART_LINES = 6;
export const MAX_CHART_NOTES = 8;

const TEXT_LIMIT = 80;
const words = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim().slice(0, TEXT_LIMIT) : undefined);
const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined);
const list = (value: unknown): unknown[] => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);

function first(input: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) if (input[name] !== undefined && input[name] !== null) return input[name];
  return undefined;
}

function place(value: unknown): string | number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  return words(value);
}

/** A number written as one, or as text. */
function number(value: unknown): number | undefined {
  const given = typeof value === "string" && value.trim() ? Number(value.replace(/[,\s$€£%]/g, "")) : value;
  return typeof given === "number" && Number.isFinite(given) ? given : undefined;
}

const LINE_FIELDS = ["lines", "referenceLines", "refLines", "markLines", "target", "targets", "threshold", "thresholds", "goal", "average", "limit"] as const;
const BAND_FIELDS = ["bands", "ranges", "regions", "shaded"] as const;
const NOTE_FIELDS = ["notes", "annotations", "callouts"] as const;
const HIGHLIGHT_FIELDS = ["highlight", "highlights", "emphasis", "focus"] as const;
export const EXTRA_FIELDS: readonly string[] = [...LINE_FIELDS, ...BAND_FIELDS, ...NOTE_FIELDS, ...HIGHLIGHT_FIELDS];

function readLine(entry: unknown, field: string): ChartLine | string {
  const named = /^(target|threshold|goal|average|limit)/.exec(field)?.[1];
  const label = named && `${named[0]!.toUpperCase()}${named.slice(1)}`;
  const plain = number(entry);
  if (plain !== undefined) return { axis: "y", at: plain, ...(label ? { label } : {}) };
  const given = record(entry);
  if (!given) return `\`${field}\` needs {"y": 200, "label": "Target"} for a level, or {"x": "2026-03-01", "label": "Launch"} for a point along the bottom.`;
  const said = words(first(given, "label", "text", "name", "title")) ?? label;
  const level = number(first(given, "y", "value", "at"));
  if (level !== undefined && given["axis"] !== "x") return { axis: "y", at: level, ...(said ? { label: said } : {}) };
  const along = place(first(given, "x", "value", "at"));
  return along === undefined
    ? `an entry of \`${field}\` has neither \`y\` (a level) nor \`x\` (a point along the bottom).`
    : { axis: "x", at: along, ...(said ? { label: said } : {}) };
}

function readBand(entry: unknown, field: string): ChartBand | string {
  const given = record(entry);
  const how = `\`${field}\` needs {"from": …, "to": …, "label": "…"}, with "axis": "y" for a range of values instead of a stretch along the bottom.`;
  if (!given) return how;
  const pair = (value: unknown): unknown[] | undefined => (Array.isArray(value) && value.length === 2 ? value : undefined);
  const along = pair(given["x"]);
  const level = pair(given["y"]);
  const [from, to] = along ?? level ?? [first(given, "from", "start", "min"), first(given, "to", "end", "max")];
  const label = words(first(given, "label", "text", "name"));
  const axis = level || given["axis"] === "y" ? "y" : "x";
  const ends = [from, to].map((end) => (axis === "y" ? number(end) : place(end)));
  if (ends[0] === undefined || ends[1] === undefined) return how;
  return { axis, from: ends[0], to: ends[1], ...(label ? { label } : {}) };
}

function readNote(entry: unknown, field: string): ChartNote | string {
  const given = record(entry);
  const text = given && words(first(given, "text", "label", "note", "title"));
  const x = given && place(first(given, "x", "at", "category"));
  if (!given || !text || x === undefined) return `\`${field}\` needs {"x": the point along the bottom, "text": "what happened"}, and "y" to place it at a value.`;
  const y = number(given["y"]);
  return { x, text, ...(y !== undefined ? { y } : {}) };
}

/** Lines, bands, notes and highlights, under whichever of their names they were written. */
export function readChartExtras(input: Record<string, unknown>): { extras: ChartExtras; warnings: string[] } {
  const warnings: string[] = [];
  const collect = <T>(fields: readonly string[], read: (entry: unknown, field: string) => T | string, limit: number): T[] => {
    const made: T[] = [];
    for (const field of fields) {
      for (const entry of list(input[field])) {
        const result = read(entry, field);
        if (typeof result === "string") warnings.push(result);
        else made.push(result);
      }
    }
    if (made.length > limit) warnings.push(`Only the first ${limit} of ${made.length} \`${fields[0]}\` are drawn; more would hide the data.`);
    return made.slice(0, limit);
  };
  return {
    extras: {
      lines: collect(LINE_FIELDS, readLine, MAX_CHART_LINES),
      bands: collect(BAND_FIELDS, readBand, MAX_CHART_LINES),
      notes: collect(NOTE_FIELDS, readNote, MAX_CHART_NOTES),
      highlight: HIGHLIGHT_FIELDS.flatMap((field) => list(input[field])).map((entry) => (typeof entry === "number" ? String(entry) : words(entry))).filter((entry): entry is string => entry !== undefined).slice(0, 8),
    },
    warnings,
  };
}

/** What a mistaken field was probably meant to be, for the ones other libraries use. */
const MEANT: Record<string, string> = {
  colors: "Colours are chosen to stay apart for colour-blind readers and in both themes; use `highlight` to draw attention to one series.",
  colours: "Colours are chosen to stay apart for colour-blind readers and in both themes; use `highlight` to draw attention to one series.",
  color: "Colours are chosen to stay apart; use `highlight` to draw attention to one series.",
  legend: "A legend appears by itself when there are two or more series.",
  y2: "There is one value axis. Use `facet`, or a second chart, for a measure on another scale.",
  secondaryAxis: "There is one value axis. Use `facet`, or a second chart, for a measure on another scale.",
  width: "A chart takes the width it is shown at.",
  options: "This is not a Chart.js config: put the fields at the top level.",
  datasets: "This is not a Chart.js config: give `data` as rows, and name the fields with `x` and `y`.",
  encoding: "This is not Vega-Lite: name the fields with `x`, `y` and `series` at the top level.",
  mark: "This is not Vega-Lite: use `type`.",
};

/** The known field a misspelling is one or two letters away from. */
function nearest(name: string, known: readonly string[]): string | undefined {
  const lower = name.toLowerCase().replace(/[-_]/g, "");
  const same = known.find((candidate) => candidate.toLowerCase() === lower);
  if (same) return same;
  const close = known.map((candidate) => ({ candidate, off: distance(lower, candidate.toLowerCase()) })).sort((a, b) => a.off - b.off)[0];
  return close && close.off <= Math.max(1, Math.floor(name.length / 4)) ? close.candidate : undefined;
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const above = row;
    row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(above[j]! + 1, row[j - 1]! + 1, above[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return row[b.length]!;
}

/** One warning for each field that has no meaning in a chart. */
export function unknownFieldWarnings(input: Record<string, unknown>, known: readonly string[]): string[] {
  const all = [...known, ...EXTRA_FIELDS];
  return Object.keys(input).filter((key) => !all.includes(key)).slice(0, 6).map((key) => {
    const meant = MEANT[key];
    const near = meant ? undefined : nearest(key, all);
    return `\`${key}\` is not a chart field and was ignored.${meant ? ` ${meant}` : near ? ` Did you mean \`${near}\`?` : ""}`;
  });
}

/** Where a value given for the bottom axis lies: a date or number on a continuous axis, else a category. */
export function alongValue(value: string | number, kind: "category" | "number" | "date"): number | undefined {
  if (kind === "date") return typeof value === "number" ? value : toDate(value);
  if (kind === "number") return number(value);
  return undefined;
}
