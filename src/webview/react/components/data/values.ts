import type { TableColumn, TableDetail } from "../../../../database/catalog";
import type { FilterOperator, RowFilter } from "../../../../database/rows";
import type { Cell, ResultColumn } from "../../../../database/types";

export interface GridColumn {
  name: string;
  type: string;
  numeric?: boolean;
  /** Part of what identifies a row. */
  key?: boolean;
  choice?: boolean;
  hiddenFromAgent?: boolean;
  link?: { schema: string; table: string; column: string };
}

export const isNumeric = (type: string): boolean => /^(?:smallint|integer|bigint|real|double precision|numeric|decimal|money|oid|int|float)\b/i.test(type);

export function gridColumns(columns: readonly ResultColumn[], detail?: TableDetail, agentSees?: (column: string) => boolean): GridColumn[] {
  return columns.map(({ name, type }) => {
    const about = detail?.columns.find((column) => column.name === name);
    const foreign = detail?.foreignKeys.find((key) => key.columns.length === 1 && key.columns[0] === name);
    const key = detail?.primaryKey.includes(name) ?? false;
    const shown = about?.type ?? type;
    return {
      name, type: shown, key, numeric: isNumeric(shown) && !key && !foreign, choice: about?.category === "E",
      hiddenFromAgent: agentSees ? !agentSees(name) : false,
      ...(foreign ? { link: { schema: foreign.schema, table: foreign.table, column: foreign.references[0]! } } : {}),
    };
  });
}

const LONG = 300;
export const shortText = (value: Cell): string => { const text = String(value); return text.length > LONG ? `${text.slice(0, LONG)}…` : text; };

const TEXT_OPERATORS: readonly FilterOperator[] = ["contains", "is", "is not", "starts with", "is null", "is not null"];
const ORDERED: readonly FilterOperator[] = ["is", "is not", ">", ">=", "<", "<=", "is null", "is not null"];
const CHOICES: readonly FilterOperator[] = ["is", "is not", "is null", "is not null"];

export function operatorsFor(column: TableColumn): readonly FilterOperator[] {
  if (column.category === "E" || column.category === "B") return CHOICES;
  return isNumeric(column.type) || column.category === "D" || column.category === "T" ? ORDERED : TEXT_OPERATORS;
}

const WORDS: Partial<Record<FilterOperator, string>> = { "is null": "is NULL", "is not null": "is not NULL" };
export const operatorWords = (operator: FilterOperator): string => WORDS[operator] ?? operator;
export const needsValue = (operator: FilterOperator): boolean => operator !== "is null" && operator !== "is not null";
export const filterText = (filter: RowFilter): string => `${filter.column} ${operatorWords(filter.operator)}${needsValue(filter.operator) ? ` ${filter.value || "(empty)"}` : ""}`;

const compact = new Intl.NumberFormat("en-US");
export const count = (value: number): string => compact.format(Math.round(value));
export const plural = (value: number, word: string): string => `${count(value)} ${word}${value === 1 ? "" : "s"}`;
/** For a list: 12,480 stays, 1,318,204 becomes 1.3M. */
export const roughly = (value: number): string => value < 100_000 ? count(value) : new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);

export const asObject = (columns: readonly { name: string }[], row: readonly Cell[]): string =>
  JSON.stringify(Object.fromEntries(columns.map((column, at) => [column.name, row[at] ?? null])), null, 2);

const plainName = (name: string): string => /^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
export const sqlName = (table: { schema: string; name: string }, usual: string): string => table.schema === usual || !table.schema ? plainName(table.name) : `${plainName(table.schema)}.${plainName(table.name)}`;

/** The statement someone would write for what Browse is showing, to carry on from in Query. */
export function asQuery(table: { schema: string; name: string }, usual: string, filters: readonly RowFilter[], sort?: { column: string; descending: boolean }, dialect: "postgres" | "sqlite" = "postgres"): string {
  const text = (value: string): string => `'${value.replace(/'/g, "''")}'`;
  const conditions = filters.map(({ column, operator, value = "" }) => {
    const name = plainName(column);
    const pattern = value.replace(/[\\%_]/g, "\\$&");
    if (!needsValue(operator)) return `${name} ${operator}`;
    const like = (given: string): string => dialect === "sqlite" ? `${name} like ${text(given)}${given.includes("\\") ? " escape '\\'" : ""}` : `${name}::text ilike ${text(given)}`;
    if (operator === "contains") return like(`%${pattern}%`);
    if (operator === "starts with") return like(`${pattern}%`);
    return `${name} ${operator === "is" ? "=" : operator === "is not" ? (dialect === "sqlite" ? "is not" : "is distinct from") : operator} ${text(value)}`;
  });
  return [`select *`, `from ${sqlName(table, usual)}`, ...(conditions.length ? [`where ${conditions.join("\n  and ")}`] : []), ...(sort ? [`order by ${plainName(sort.column)}${sort.descending ? " desc" : ""}`] : []), "limit 100"].join("\n");
}
