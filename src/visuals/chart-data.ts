/* A chart whose rows are in a file of the project: `"file": "bench/results.csv"` instead of `data`.
 *
 * Two hundred rows copied into a tool call are two hundred rows the model has to write out, pay for,
 * and may get wrong. The file is read where the picture is prepared, and what travels on from there
 * is an ordinary chart with only the columns it uses. */
import * as fs from "node:fs";
import * as path from "node:path";
import { delimiterForFileName, parseCsv } from "@blacksite/file-content";
import { isPhysicallyWithinWorkspace } from "@blacksite/local-runtime";
import { MAX_CHART_ROWS } from "../shared/chart-spec.js";

const MAX_BYTES = 12 * 1024 * 1024;
/** The fields of a chart that name columns. */
const COLUMN_FIELDS = ["x", "y", "series", "size", "value", "category", "facet", "lineSeries"] as const;

export type ChartSource = { ok: true; source: string; from?: string } | { ok: false; error: string };

type Row = Record<string, unknown>;

function readRows(file: string, text: string): Row[] | string {
  const extension = path.extname(file).toLowerCase();
  if (extension === ".csv" || extension === ".tsv") {
    return parseCsv(text, { delimiter: delimiterForFileName(file) }).rows;
  }
  try {
    const parsed: unknown = extension === ".jsonl" || extension === ".ndjson"
      ? text.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line) as unknown)
      : JSON.parse(text);
    // A report often wraps its rows: {"generated": …, "results": [ … ]}.
    const list = Array.isArray(parsed) ? parsed : Object.values((parsed ?? {}) as Row).find((value) => Array.isArray(value) && value.length > 0 && typeof value[0] === "object");
    if (!Array.isArray(list)) return "holds no list of rows. It needs a JSON array of objects.";
    return list.filter((row): row is Row => !!row && typeof row === "object" && !Array.isArray(row));
  } catch (error) {
    return `is not valid JSON: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** The chart with its rows filled in from the file it names, or as it is when it names none. */
export function withChartData(workspaceRoot: string, source: string): ChartSource {
  if (!/"file"\s*:/.test(source)) return { ok: true, source };
  let chart: Row;
  try { chart = JSON.parse(source) as Row; } catch { return { ok: true, source }; }
  const named = chart?.["file"];
  if (typeof named !== "string" || chart["data"] !== undefined) return { ok: true, source };
  if (!workspaceRoot) return { ok: false, error: "A chart with `file` needs an open workspace folder." };
  const file = path.resolve(workspaceRoot, named);
  if (!/\.(csv|tsv|json|jsonl|ndjson)$/i.test(file)) return { ok: false, error: `"${named}" is not a type a chart can read (.csv, .tsv, .json, .jsonl).` };
  if (!isPhysicallyWithinWorkspace(workspaceRoot, file)) return { ok: false, error: `"${named}" is outside the workspace.` };
  let text: string;
  try {
    const { size } = fs.statSync(file);
    if (size > MAX_BYTES) return { ok: false, error: `"${named}" is ${(size / 1024 / 1024).toFixed(1)} MB; a chart reads files up to ${MAX_BYTES / 1024 / 1024} MB. Aggregate it first.` };
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { ok: false, error: `"${named}" does not exist in the workspace.` };
  }
  const rows = readRows(file, text);
  if (typeof rows === "string") return { ok: false, error: `"${named}" ${rows}` };
  if (!rows.length) return { ok: false, error: `"${named}" has no rows.` };
  if (rows.length > MAX_CHART_ROWS) return { ok: false, error: `"${named}" has ${rows.length.toLocaleString("en-US")} rows; a chart draws up to ${MAX_CHART_ROWS.toLocaleString("en-US")}. Write a smaller file with the totals or averages to show.` };
  const there = [...new Set(rows.slice(0, 50).flatMap((row) => Object.keys(row)))];
  const wanted = [...new Set(COLUMN_FIELDS.flatMap((field) => (Array.isArray(chart[field]) ? chart[field] as unknown[] : [chart[field]])).filter((name): name is string => typeof name === "string"))];
  const missing = wanted.filter((name) => !there.includes(name));
  if (missing.length) return { ok: false, error: `"${missing[0]}" is not a column of "${named}". Its columns are: ${there.slice(0, 40).join(", ")}.` };
  const { file: _file, ...rest } = chart;
  return { ok: true, from: named, source: JSON.stringify({ ...rest, data: { columns: wanted, rows: rows.map((row) => wanted.map((name) => row[name] ?? null)) } }) };
}
