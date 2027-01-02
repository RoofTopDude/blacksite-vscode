/* The statements behind Browse. Names are always quoted and values always sent apart from the
   statement, so nothing a user types becomes SQL. */
import type { TableColumn, TableDetail } from "./catalog.js";
import type { Statement } from "./types.js";

export type FilterOperator = "is" | "is not" | "contains" | "starts with" | ">" | ">=" | "<" | "<=" | "is null" | "is not null";
export interface RowFilter { column: string; operator: FilterOperator; value?: string }
export interface RowSort { column: string; descending: boolean }

export interface RowsRequest {
  filters: RowFilter[];
  sort?: RowSort;
  limit: number;
  /** Where the page before this one ended (`RowsPlan.keys`), or how many rows to pass over. */
  after?: { keys: (string | null)[] } | { skip: number };
  /** Every value as it is, for saving to a file. */
  whole?: boolean;
}

export interface RowsPlan {
  statement: Statement;
  /** How many of the first result columns are the page's position instead of data. */
  keys: number;
}

/** Longer values are cut by the server, so a page of documents is not sent whole. */
export const PREVIEW = 1_000;
/** More is never counted: counting a large live table is real work for the server. */
export const COUNT_LIMIT = 100_000;

export const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;
export const quoteTable = (table: { schema: string; name: string }): string => `${quote(table.schema)}.${quote(table.name)}`;

const column = (table: TableDetail, name: string): TableColumn => {
  const found = table.columns.find((entry) => entry.name === name);
  if (!found) throw new Error(`There is no column named ${name}.`);
  return found;
};

/** Types whose values are never long, sent as they are. */
const SHORT = /^(?:smallint|integer|bigint|real|double precision|boolean|date|uuid|oid|money|inet|cidr|macaddr8?|(?:time|timestamp)\b.*|interval\b.*|numeric\(.*|"char"|name)$/;
/** Types Postgres cannot compare. */
const WITHOUT_EQUALITY = /^(?:json|xml|point|polygon|path|box|line|lseg|circle)$/;

function condition(table: TableDetail, filter: RowFilter, params: unknown[]): string {
  const target = column(table, filter.column);
  const name = quote(target.name);
  if (filter.operator === "is null" || filter.operator === "is not null") return `${name} ${filter.operator}`;
  const value = filter.value ?? "";
  const bind = (given: string): string => { params.push(given); return `$${params.length}`; };
  const like = (pattern: string): string => `${name}::text ilike ${bind(pattern)}`;
  const literal = value.replace(/[\\%_]/g, "\\$&");
  if (filter.operator === "contains") return like(`%${literal}%`);
  if (filter.operator === "starts with") return like(`${literal}%`);
  const text = WITHOUT_EQUALITY.test(target.type);
  const left = text ? `${name}::text` : name;
  const right = text ? `${bind(value)}::text` : `${bind(value)}::text::${target.type}`;
  if (filter.operator === "is") return `${left} = ${right}`;
  if (filter.operator === "is not") return `${left} is distinct from ${right}`;
  return `${left} ${filter.operator} ${right}`;
}

const where = (conditions: readonly string[]): string => conditions.length ? ` where ${conditions.join(" and ")}` : "";

/** The columns a page can be continued from: the sorted one and then the key, when none can be empty. */
function keysetColumns(table: TableDetail, sort: RowSort | undefined): string[] | undefined {
  const key = [...new Set([...(sort ? [sort.column] : []), ...table.primaryKey])];
  const usable = table.primaryKey.length > 0 && key.every((name) => { const found = column(table, name); return found.readable && !found.nullable; });
  return usable ? key : undefined;
}

export function rowsStatement(table: TableDetail, request: RowsRequest): RowsPlan {
  const params: unknown[] = [];
  const shown = table.columns.filter((entry) => entry.readable);
  if (!shown.length) throw new Error("This login cannot read any column of this table.");
  const conditions = request.filters.map((filter) => condition(table, filter, params));
  const direction = request.sort?.descending ? "desc" : "asc";
  if (request.sort) column(table, request.sort.column);
  const keys = keysetColumns(table, request.sort);
  const after = request.after;
  if (keys && after && "keys" in after) {
    const values = after.keys.map((value, index) => { params.push(value); return `$${params.length}::text::${column(table, keys[index]!).type}`; });
    conditions.push(`(${keys.map(quote).join(", ")}) ${direction === "desc" ? "<" : ">"} (${values.join(", ")})`);
  }
  const order = keys
    ? keys.map((name) => `${quote(name)} ${direction}`)
    : request.sort ? [`${quote(request.sort.column)} ${direction} nulls last`, ...table.primaryKey.filter((name) => name !== request.sort!.column && column(table, name).readable).map(quote)] : [];
  const fields = [
    ...(request.whole ? [] : keys ?? []).map((name, index) => `${quote(name)}::text as "key ${index}"`),
    ...shown.map((entry) => request.whole || SHORT.test(entry.type) ? quote(entry.name) : `left(${quote(entry.name)}::text, ${PREVIEW + 1}) as ${quote(entry.name)}`),
  ];
  const skip = after && "skip" in after ? Math.max(0, Math.floor(after.skip)) : 0;
  return {
    statement: {
      sql: `select ${fields.join(", ")} from ${quoteTable(table)}${where(conditions)}${order.length ? ` order by ${order.join(", ")}` : ""} limit ${Math.floor(request.limit) + 1}${skip ? ` offset ${skip}` : ""}`,
      params,
    },
    keys: request.whole ? 0 : keys?.length ?? 0,
  };
}

/** How many rows match, up to COUNT_LIMIT. */
export function countStatement(table: TableDetail, filters: readonly RowFilter[]): Statement {
  const params: unknown[] = [];
  return { sql: `select count(*)::int from (select 1 from ${quoteTable(table)}${where(filters.map((filter) => condition(table, filter, params)))} limit ${COUNT_LIMIT + 1}) counted`, params };
}

/** One row by its key, with every value whole. Undefined when nothing identifies a row. */
export function rowStatement(table: TableDetail, match: readonly { column: string; value: string }[]): Statement {
  const params: unknown[] = [];
  const conditions = match.map(({ column: name, value }) => condition(table, { column: name, operator: "is", value }, params));
  if (!conditions.length) throw new Error("Nothing says which row this is.");
  return { sql: `select ${table.columns.filter((entry) => entry.readable).map((entry) => quote(entry.name)).join(", ")} from ${quoteTable(table)}${where(conditions)} limit 1`, params };
}
