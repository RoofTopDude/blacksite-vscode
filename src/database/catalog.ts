/* What is in a database: its tables, and everything about one of them. */
import type { Cell, ReadResult, Statement } from "./types.js";

export type TableKind = "table" | "view" | "materialized view" | "foreign table";

export interface TableSummary {
  schema: string;
  name: string;
  kind: TableKind;
  /** Postgres's own estimate, or undefined when it has none. */
  rows?: number;
  comment?: string;
  readable: boolean;
  /** Policies decide which rows a login sees. */
  rowSecurity: boolean;
}

export interface TableColumn {
  name: string;
  type: string;
  /** Postgres's type category: N number, S text, D date, B yes or no, E enum, A array, and so on. */
  category: string;
  nullable: boolean;
  default?: string;
  generated: boolean;
  comment?: string;
  readable: boolean;
  values?: string[];
}

export interface ForeignKey { name: string; columns: string[]; schema: string; table: string; references: string[] }

export interface TableDetail extends Omit<TableSummary, "readable"> {
  columns: TableColumn[];
  primaryKey: string[];
  unique: string[][];
  foreignKeys: ForeignKey[];
  /** Tables whose foreign keys point here. `columns` are theirs and `references` are this table's. */
  referencedBy: ForeignKey[];
  indexes: { name: string; definition: string }[];
}

export const MAX_TABLES = 10_000;

const KINDS = "case c.relkind when 'v' then 'view' when 'm' then 'materialized view' when 'f' then 'foreign table' else 'table' end";
const OURS = "c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp)'";
const ROWS = "case when c.relkind in ('r', 'p', 'm') and c.reltuples >= 0 and (c.reltuples > 0 or c.relpages > 0) then c.reltuples::float8 end";

export const tablesStatement = (): Statement => ({
  sql: `select n.nspname, c.relname, ${KINDS}, ${ROWS}, obj_description(c.oid, 'pg_class'),
    has_schema_privilege(n.oid, 'USAGE') and has_any_column_privilege(c.oid, 'SELECT'), c.relrowsecurity
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where ${OURS} and not c.relispartition
    order by (n.nspname <> 'public'), n.nspname, c.relname limit ${MAX_TABLES}`,
});

const row = <T>(value: unknown): T => value as T;
const list = (value: Cell): string[] => value === null ? [] : JSON.parse(String(value)) as string[];

export function readTables(result: ReadResult): TableSummary[] {
  return result.rows.map((cells) => {
    const [schema, name, kind, rows, comment, readable, rowSecurity] = row<[string, string, TableKind, number | null, string | null, boolean, boolean]>(cells);
    return { schema, name, kind, readable, rowSecurity, ...(rows === null ? {} : { rows }), ...(comment ? { comment } : {}) };
  });
}

/** Names in the order a key lists them. */
const names = (table: string, keys: string): string =>
  `(select json_agg(a.attname order by place.at)::text from unnest(${keys}) with ordinality place(num, at) join pg_attribute a on a.attrelid = ${table} and a.attnum = place.num)`;

export function detailStatements(schema: string, name: string): Statement[] {
  const params = [schema, name];
  const target = "(select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2)";
  return [
    {
      sql: `select ${KINDS}, ${ROWS}, obj_description(c.oid, 'pg_class'), c.relrowsecurity
        from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2 and ${OURS}`,
      params,
    },
    {
      sql: `select a.attname, format_type(a.atttypid, a.atttypmod), t.typcategory::text, not a.attnotnull, pg_get_expr(d.adbin, d.adrelid),
        a.attidentity <> '' or a.attgenerated <> '', col_description(a.attrelid, a.attnum), has_column_privilege(a.attrelid, a.attnum, 'SELECT'),
        (select json_agg(e.enumlabel order by e.enumsortorder)::text from pg_enum e where e.enumtypid = coalesce(nullif(t.typbasetype, 0), t.oid))
        from pg_attribute a join pg_type t on t.oid = a.atttypid left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
        where a.attrelid = ${target} and a.attnum > 0 and not a.attisdropped order by a.attnum`,
      params,
    },
    {
      sql: `select k.contype::text, k.conname, ${names("k.conrelid", "k.conkey")}, fn.nspname, f.relname, ${names("k.confrelid", "k.confkey")}
        from pg_constraint k left join pg_class f on f.oid = k.confrelid left join pg_namespace fn on fn.oid = f.relnamespace
        where k.conrelid = ${target} and k.contype in ('p', 'u', 'f') order by k.conname`,
      params,
    },
    {
      sql: `select k.conname, ${names("k.conrelid", "k.conkey")}, n.nspname, c.relname, ${names("k.confrelid", "k.confkey")}
        from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
        where k.confrelid = ${target} and k.contype = 'f' and not c.relispartition order by n.nspname, c.relname limit 100`,
      params,
    },
    {
      sql: `select c.relname, pg_get_indexdef(i.indexrelid) from pg_index i join pg_class c on c.oid = i.indexrelid
        where i.indrelid = ${target} order by not i.indisprimary, c.relname limit 100`,
      params,
    },
  ];
}

/** Undefined when there is no such table. */
export function readDetail(schema: string, name: string, results: readonly ReadResult[]): TableDetail | undefined {
  const [about, columns, keys, incoming, indexes] = results;
  const first = about?.rows[0];
  if (!first) return undefined;
  const [kind, rows, comment, rowSecurity] = row<[TableKind, number | null, string | null, boolean]>(first);
  const ofKind = (kindOfKey: string): Cell[][] => keys!.rows.filter((cells) => cells[0] === kindOfKey);
  return {
    schema, name, kind, rowSecurity, ...(rows === null ? {} : { rows }), ...(comment ? { comment } : {}),
    columns: columns!.rows.map((cells) => {
      const [column, type, category, nullable, fallback, generated, note, readable, values] = row<[string, string, string, boolean, string | null, boolean, string | null, boolean, string | null]>(cells);
      return {
        name: column, type, category, nullable, generated, readable,
        ...(fallback === null ? {} : { default: fallback }), ...(note ? { comment: note } : {}), ...(values ? { values: list(values) } : {}),
      };
    }),
    primaryKey: list(ofKind("p")[0]?.[2] ?? null),
    unique: ofKind("u").map((cells) => list(cells[2]!)),
    foreignKeys: ofKind("f").map((cells) => ({ name: String(cells[1]), columns: list(cells[2]!), schema: String(cells[3]), table: String(cells[4]), references: list(cells[5]!) })),
    referencedBy: incoming!.rows.map((cells) => ({ name: String(cells[0]), columns: list(cells[1]!), schema: String(cells[2]), table: String(cells[3]), references: list(cells[4]!) })),
    indexes: indexes!.rows.map((cells) => ({ name: String(cells[0]), definition: String(cells[1]) })),
  };
}

/** Every table with its columns, for choosing what the agent may read. */
export const choicesStatement = (): Statement => ({
  sql: `select n.nspname, c.relname, ${KINDS}, c.relrowsecurity, json_agg(json_build_array(a.attname, format_type(a.atttypid, a.atttypmod)) order by a.attnum)::text
    from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where ${OURS} and not c.relispartition group by 1, 2, 3, 4 order by (n.nspname <> 'public'), 1, 2 limit ${MAX_TABLES}`,
});

export interface TableChoice { schema: string; name: string; kind: TableKind; rowSecurity: boolean; columns: { name: string; type: string }[] }

export const readChoices = (result: ReadResult): TableChoice[] => result.rows.map((cells) => ({
  schema: String(cells[0]), name: String(cells[1]), kind: cells[2] as TableKind, rowSecurity: cells[3] === true,
  columns: (JSON.parse(String(cells[4])) as [string, string][]).map(([name, type]) => ({ name, type })),
}));
