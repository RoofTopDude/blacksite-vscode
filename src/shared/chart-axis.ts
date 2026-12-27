/* The axes a chart is measured against: where a value goes, and which values get a label.
 *
 * Three kinds. A linear axis starts and ends on round numbers. A log axis has its labels on powers
 * of ten, because equal distances on it are equal ratios. A date axis puts a day where it falls, so
 * a week without data is a gap a week wide and not a line drawn straight across it.
 *
 * Dates are read and written in UTC: a chart of days is the same chart in every time zone.
 * Pure arithmetic, shared by the renderer, the slides and the PowerPoint writer.
 */

/** What a value on an axis is worth in pixels, and which values are written next to it. */
export interface Axis {
  min: number;
  max: number;
  ticks: number[];
  log?: boolean;
  /** Maps the axis onto a stretch of pixels. */
  to(range: readonly [number, number]): (value: number) => number;
}

// ── numbers ────────────────────────────────────────────────────────────────────────────────

function trimZeros(value: string): string {
  return value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value;
}

export function formatNumber(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${trimZeros((value / 1e9).toFixed(2))}B`;
  if (abs >= 1e6) return `${trimZeros((value / 1e6).toFixed(2))}M`;
  if (abs >= 1e4) return `${trimZeros((value / 1e3).toFixed(1))}k`;
  if (abs >= 1000) return Math.round(value).toLocaleString("en-US");
  if (abs >= 100) return trimZeros(value.toFixed(1));
  if (abs >= 1) return trimZeros(value.toFixed(2));
  if (abs === 0) return "0";
  return trimZeros(value.toPrecision(2));
}

export function withUnit(text: string, unit: string | undefined): string {
  if (!unit) return text;
  if (/^[$€£]/.test(unit)) return text.startsWith("-") ? `-${unit}${text.slice(1)}` : `${unit}${text}`;
  return /^[%°]/.test(unit) ? `${text}${unit}` : `${text} ${unit}`;
}

/** Whether a unit is short and familiar enough to stand on every number. */
const onEveryLabel = (unit: string): boolean => /^[$€£%°]/.test(unit);

/**
 * An axis's labels with their unit. "$" and "%" go on each; anything else goes on the last one only,
 * which says it once and leaves the rest as numbers.
 */
export function axisLabels(axis: Axis, unit: string | undefined): string[] {
  return axis.ticks.map((tick, index) => {
    const text = formatNumber(tick);
    if (!unit) return text;
    return onEveryLabel(unit) || index === axis.ticks.length - 1 ? withUnit(text, unit) : text;
  });
}

/** A number written on a mark, where only a unit that takes no room belongs. */
export const markLabel = (value: number, unit: string | undefined): string => (unit && onEveryLabel(unit) ? withUnit(formatNumber(value), unit) : formatNumber(value));

// ── linear ─────────────────────────────────────────────────────────────────────────────────

function niceStep(raw: number): number {
  const power = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / power;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * power;
}

const linearMap = (min: number, max: number) => ([from, to]: readonly [number, number]) => (value: number): number =>
  max === min ? from : from + ((value - min) / (max - min)) * (to - from);

/** Round numbers around `min`–`max`. `exact` keeps the ends where they are and labels what fits between. */
export function linearAxis(min: number, max: number, { target = 5, exact = false }: { target?: number; exact?: boolean } = {}): Axis {
  let lo = min;
  let hi = max;
  if (!(hi > lo)) hi = lo + (Math.abs(lo) || 1);
  const step = niceStep((hi - lo) / target);
  const ticks: number[] = [];
  if (exact) {
    for (let index = Math.ceil(lo / step - 1e-9); index * step <= hi + step * 1e-9; index++) ticks.push(tidy(index * step));
  } else {
    lo = tidy(Math.floor(lo / step + 1e-9) * step);
    hi = tidy(Math.ceil(hi / step - 1e-9) * step);
    for (let index = Math.round(lo / step); index * step <= hi + step / 2; index++) ticks.push(tidy(index * step));
  }
  return { min: lo, max: hi, ticks, to: linearMap(lo, hi) };
}

/** 0.1 + 0.2 is 0.3 on an axis. */
const tidy = (value: number): number => (value === 0 ? 0 : Number(value.toPrecision(12)));

// ── log ────────────────────────────────────────────────────────────────────────────────────

/** Powers of ten around `min`–`max`, which must both be above zero; 2 and 5 join in when there are few. */
export function logAxis(min: number, max: number): Axis {
  let low = Math.floor(Math.log10(min) + 1e-9);
  let high = Math.ceil(Math.log10(max) - 1e-9);
  if (high <= low) { high = low + 1; }
  const wide = high - low;
  const between = wide <= 2 ? [1, 2, 5] : [1];
  const every = Math.max(1, Math.ceil(wide / 7));
  const all: number[] = [];
  for (let power = low; power <= high; power += every) for (const times of between) all.push(Number((times * 10 ** power).toPrecision(6)));
  let lo = 10 ** low;
  let hi = 10 ** high;
  if (between.length > 1) {
    // With 2 and 5 to stop at, the axis need not run to the next power of ten.
    lo = all.findLast((tick) => tick <= min * (1 + 1e-9)) ?? lo;
    hi = all.find((tick) => tick >= max * (1 - 1e-9)) ?? hi;
  }
  low = Math.log10(lo);
  high = Math.log10(hi);
  return {
    min: lo, max: hi, log: true,
    ticks: all.filter((tick) => tick >= lo * (1 - 1e-9) && tick <= hi * (1 + 1e-9)),
    to: ([from, to]) => (value) => from + ((Math.log10(Math.max(value, lo * 1e-6)) - low) / (high - low)) * (to - from),
  };
}

// ── dates ──────────────────────────────────────────────────────────────────────────────────

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const DATE = /^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?)?$/;
const NAMED = /^(?:(\d{1,2})\s+)?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?(?:\s+(\d{1,2}),)?\s+(\d{4})$/i;

/**
 * A point in time from "2026-03-05", "2026-03", "2026-03-05T14:30Z", "5 Mar 2026" or "Mar 2026".
 * Anything that could be read two ways, such as 03/04/2026, is not a date here but a category.
 */
export function toDate(value: unknown): number | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  const named = NAMED.exec(text);
  if (named) {
    const month = MONTHS.findIndex((name) => name.toLowerCase() === named[2]!.slice(0, 3).toLowerCase());
    return checked(Number(named[4]), month + 1, Number(named[1] ?? named[3] ?? 1));
  }
  const parts = DATE.exec(text);
  if (!parts) return undefined;
  const day = checked(Number(parts[1]), Number(parts[2]), Number(parts[3] ?? 1));
  if (day === undefined || parts[4] === undefined) return day;
  const [hours, minutes, seconds] = [Number(parts[4]), Number(parts[5]), Number(parts[6] ?? 0)];
  if (hours > 24 || minutes > 59 || seconds > 60) return undefined;
  const zone = parts[7] && parts[7] !== "Z" ? parts[7].replace(":", "") : "+0000";
  const offset = (zone[0] === "-" ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3, 5))) * MINUTE;
  return day + hours * HOUR + minutes * MINUTE + seconds * 1000 - offset;
}

/** The start of a day that exists: 2026-02-30 does not. */
function checked(year: number, month: number, day: number): number | undefined {
  const at = Date.UTC(year, month - 1, day);
  const back = new Date(at);
  return back.getUTCMonth() === month - 1 && back.getUTCDate() === day ? at : undefined;
}

interface Step { unit: "minute" | "hour" | "day" | "month" | "year"; by: number; ms: number }
const STEPS: readonly Step[] = [
  ...[1, 5, 15, 30].map((by): Step => ({ unit: "minute", by, ms: by * MINUTE })),
  ...[1, 3, 6, 12].map((by): Step => ({ unit: "hour", by, ms: by * HOUR })),
  ...[1, 2, 7, 14].map((by): Step => ({ unit: "day", by, ms: by * DAY })),
  ...[1, 3, 6].map((by): Step => ({ unit: "month", by, ms: by * 30.4 * DAY })),
  ...[1, 2, 5, 10, 20, 50].map((by): Step => ({ unit: "year", by, ms: by * 365.25 * DAY })),
];

/** The first round moment of `step` at or after `at`. Weeks start on a Monday. */
function firstOf({ unit, by, ms }: Step, at: number): number {
  const date = new Date(at);
  const year = date.getUTCFullYear();
  if (unit === "year") {
    const start = Date.UTC(Math.ceil(year / by) * by, 0, 1);
    return start >= at ? start : Date.UTC((Math.floor(year / by) + 1) * by, 0, 1);
  }
  if (unit === "month") {
    const month = Math.floor(date.getUTCMonth() / by) * by;
    const start = Date.UTC(year, month, 1);
    return start >= at ? start : Date.UTC(year, month + by, 1);
  }
  // The epoch was a Thursday, so Mondays are four days after it.
  const from = unit === "day" && by % 7 === 0 ? 4 * DAY : 0;
  return Math.ceil((at - from) / ms) * ms + from;
}

function next({ unit, by, ms }: Step, at: number): number {
  const date = new Date(at);
  if (unit === "year") return Date.UTC(date.getUTCFullYear() + by, 0, 1);
  if (unit === "month") return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + by, 1);
  return at + ms;
}

export interface DateAxis extends Axis { labels: string[] }

/** Round moments between `min` and `max`, about `target` of them; the ends stay where the data ends. */
export function dateAxis(min: number, max: number, target = 6): DateAxis {
  const span = Math.max(1, max - min);
  const step = STEPS.find((candidate) => span / candidate.ms <= target) ?? STEPS.at(-1)!;
  const ticks: number[] = [];
  for (let at = firstOf(step, min); at <= max && ticks.length < 60; at = next(step, at)) ticks.push(at);
  if (ticks.length === 0) ticks.push(min);
  return { min, max, ticks, labels: dateLabels(ticks, step.unit), to: linearMap(min, max) };
}

/** "Jan 2026, Feb, Mar": the part that changes, and the larger part when it does. */
function dateLabels(ticks: readonly number[], unit: Step["unit"]): string[] {
  let year: number | undefined;
  let day: string | undefined;
  return ticks.map((tick) => {
    const date = new Date(tick);
    const newYear = date.getUTCFullYear() !== year;
    year = date.getUTCFullYear();
    if (unit === "year") return String(year);
    if (unit === "month") return newYear ? `${MONTHS[date.getUTCMonth()]} ${year}` : MONTHS[date.getUTCMonth()]!;
    const today = `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
    if (unit === "day") return today;
    const newDay = today !== day;
    day = today;
    return newDay && date.getUTCHours() === 0 && date.getUTCMinutes() === 0 ? today : clock(date);
  });
}

const clock = (date: Date): string => `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;

/** A date as a label in its own right. `fine` is how close together the data gets. */
export function formatDate(at: number, fine: "month" | "day" | "time" = "day"): string {
  const date = new Date(at);
  const month = MONTHS[date.getUTCMonth()]!;
  if (fine === "month") return `${month} ${date.getUTCFullYear()}`;
  return `${date.getUTCDate()} ${month}${fine === "time" ? ` ${clock(date)}` : ` ${date.getUTCFullYear()}`}`;
}

/** How precise a set of dates is, for writing one of them. */
export function finenessOf(dates: readonly number[]): "month" | "day" | "time" {
  if (dates.some((at) => at % DAY !== 0)) return "time";
  return dates.length > 1 && dates.every((at) => new Date(at).getUTCDate() === 1) ? "month" : "day";
}
