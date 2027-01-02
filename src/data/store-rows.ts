/* Reading Blacksite's own SQLite store for the Data page. Names are always quoted and values always
   bound, so nothing a user types becomes SQL. */
import type { TableDetail } from "../database/catalog.js";
import { COUNT_LIMIT, PREVIEW, quote, type RowFilter, type RowsRequest } from "../database/rows.js";
import type { Cell, ReadResult } from "../database/types.js";
import type { SqlRow, SqlValue } from "./sql-driver.js";

export interface StoreStatement { sql: string; params: SqlValue[] }

/** SQLite has no types for dates or yes/no, so the name and the declared type have to say. */
export function columnCategory(name: string, type: string): string {
  if (/INT|REAL|FLOA|DOUB|NUM|DEC/i.test(type)) return "N";
  if (/(?:^|_)at$/.test(name)) return "D";
  return "S";
}

function condition(table: TableDetail, filter: RowFilter, params: SqlValue[]): string {
  const column = table.columns.find((entry) => entry.name === filter.column);
  if (!column) throw new Error(`There is no column named ${filter.column}.`);
  const name = quote(column.name);
  if (filter.operator === "is null" || filter.operator === "is not null") return `${name} ${filter.operator}`;
  const value = filter.value ?? "";
  const like = (pattern: string): string => { params.push(pattern); return `CAST(${name} AS TEXT) LIKE ? ESCAPE '\\'`; };
  const literal = value.replace(/[\\%_]/g, "\\$&");
  if (filter.operator === "contains") return like(`%${literal}%`);
  if (filter.operator === "starts with") return like(`${literal}%`);
  // A count in a view has no type of its own, and SQLite puts every number before every text.
  const numeric = !/CHAR|CLOB|TEXT/i.test(column.type) && /^\s*-?\d+(?:\.\d+)?\s*$/.test(value);
  params.push(numeric ? Number(value) : value);
  return `${name} ${filter.operator === "is" ? "=" : filter.operator === "is not" ? "IS NOT" : filter.operator} ?`;
}

const where = (table: TableDetail, filters: readonly RowFilter[], params: SqlValue[]): string =>
  filters.length ? ` WHERE ${filters.map((filter) => condition(table, filter, params)).join(" AND ")}` : "";

export function storeRows(table: TableDetail, request: RowsRequest): StoreStatement {
  const params: SqlValue[] = [];
  const conditions = where(table, request.filters, params);
  const sort = request.sort;
  if (sort && !table.columns.some((column) => column.name === sort.column)) throw new Error(`There is no column named ${sort.column}.`);
  // Chats and messages are read to see the latest, so that is what opens.
  const newest = ["ended_at", "updated_at", "created_at"].find((name) => table.columns.some((column) => column.name === name));
  const order = [
    ...(sort ? [`${quote(sort.column)} ${sort.descending ? "DESC" : "ASC"}`] : newest ? [`${quote(newest)} DESC`] : []),
    ...table.primaryKey.filter((name) => name !== sort?.column).map(quote),
  ];
  const fields = table.columns.map((column) => request.whole || column.category === "N" ? quote(column.name)
    : `CASE WHEN typeof(${quote(column.name)}) = 'text' THEN substr(${quote(column.name)}, 1, ${PREVIEW + 1}) ELSE ${quote(column.name)} END AS ${quote(column.name)}`);
  const skip = request.after && "skip" in request.after ? Math.max(0, Math.floor(request.after.skip)) : 0;
  return {
    sql: `SELECT ${fields.join(", ")} FROM ${quote(table.name)}${conditions}${order.length ? ` ORDER BY ${order.join(", ")}` : ""} LIMIT ${Math.floor(request.limit) + 1}${skip ? ` OFFSET ${skip}` : ""}`,
    params,
  };
}

export function storeCount(table: TableDetail, filters: readonly RowFilter[]): StoreStatement {
  const params: SqlValue[] = [];
  return { sql: `SELECT count(*) AS n FROM (SELECT 1 FROM ${quote(table.name)}${where(table, filters, params)} LIMIT ${COUNT_LIMIT + 1})`, params };
}

export function storeRow(table: TableDetail, match: readonly { column: string; value: string }[]): StoreStatement {
  if (!match.length) throw new Error("Nothing says which row this is.");
  const params: SqlValue[] = [];
  const conditions = where(table, match.map(({ column, value }) => ({ column, operator: "is" as const, value })), params);
  return { sql: `SELECT ${table.columns.map((column) => quote(column.name)).join(", ")} FROM ${quote(table.name)}${conditions} LIMIT 1`, params };
}

function asCell(value: SqlValue | undefined): Cell {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
  return value instanceof Uint8Array ? `(${value.length} bytes)` : value;
}

/** Rows as the page takes them: cut where a value or the whole result would be too much to show. */
export function asResult(rows: readonly SqlRow[], columns: readonly { name: string; type: string }[] | undefined, ms: number, limits: { rows: number; cell: number; size: number }): ReadResult {
  const named = columns ?? Object.keys(rows[0] ?? {}).map((name) => ({ name, type: rows.some((row) => typeof row[name] === "number" || typeof row[name] === "bigint") ? "integer" : "text" }));
  const cut: [number, number, number][] = [];
  const shown: Cell[][] = [];
  let size = 0;
  let stopped: ReadResult["stopped"];
  for (const row of rows) {
    if (shown.length === limits.rows) { stopped = "rows"; break; }
    if (size > limits.size) { stopped = "size"; break; }
    shown.push(named.map(({ name }, at) => {
      const cell = asCell(row[name]);
      if (typeof cell !== "string") return cell;
      const short = cell.length > limits.cell ? cell.slice(0, limits.cell) : cell;
      if (short.length < cell.length) cut.push([shown.length, at, cell.length]);
      size += short.length;
      return short;
    }));
  }
  return { columns: named.map(({ name, type }) => ({ name, type })), rows: shown, ms, ...(stopped ? { stopped } : {}), ...(cut.length ? { cut } : {}) };
}

