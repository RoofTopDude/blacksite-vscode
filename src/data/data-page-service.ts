/* Everything the Data page asks for. Free of `vscode`: the editor's part comes in as `DataPageHost`. */
import * as fs from "node:fs";
import type { ForeignKey, TableDetail } from "../database/catalog.js";
import { wordsForChat } from "../database/chat-words.js";
import { toCsv } from "../database/csv.js";
import { COUNT_LIMIT, PREVIEW, quote } from "../database/rows.js";
import { DatabaseError, type ReadResult, type SavedQuery as PageQuery } from "../database/types.js";
import type { DatabaseManager } from "./database-manager.js";
import type { DataInput, DataOverview, DataPageApi, DataPageOp, SearchAnswer, StoreTable } from "./data-page-protocol.js";
import type { DataSurfaceProvider } from "./data-surface-provider.js";
import { classifyQuery, describeForConfirmation } from "./query-guard.js";
import type { ReadRunner, SavedQuery } from "./query-service.js";
import type { SqlRow } from "./sql-driver.js";
import { STORE_GROUPS, STORE_LABELS, STORE_UNUSED_COLUMNS } from "./store-labels.js";
import { asResult, columnCategory, storeCount, storeRow, storeRows, type StoreStatement } from "./store-rows.js";

export interface DataPageHost {
  settings(): { pageSize: number; maxRows: number; canDraft: boolean };
  draft(question: string, schema: string, sql: string): Promise<{ sql: string; note: string }>;
  saveFile(name: string, text: string): Promise<boolean>;
  openFile(file: string): Promise<void>;
  /** Asks the user before a statement that changes the store. */
  confirm(message: string, sql: string): Promise<boolean>;
  attach(text: string, label: string): Promise<void>;
  recent(): string[];
  setRecent(queries: string[]): void;
}

type Api = { [K in DataPageOp]: (input: DataInput<K>, signal?: AbortSignal) => Promise<ReturnType<DataPageApi[K]>> };

const MAIN = "main";
const MAX_FILE_ROWS = 50_000;
const KEPT_RECENT = 20;
const WHOLE = { cell: 200_000, size: 50_000_000 };
const number = (row: Record<string, unknown> | undefined): number => Number(row?.["n"] ?? 0);
const time = (at: string): number => Date.parse(`${at.replace(" ", "T")}Z`) || 0;

export class DataPageService implements Api {
  constructor(
    private readonly _db: DatabaseManager,
    private readonly _surface: DataSurfaceProvider,
    private readonly _file: string,
    private readonly _read: ReadRunner | undefined,
    private readonly _host: DataPageHost,
  ) {}

  async overview(): Promise<DataOverview> {
    const count = (table: string): number => number(this._db.get(`SELECT count(*) AS n FROM ${table}`));
    const { pageSize, canDraft } = this._host.settings();
    return {
      file: this._file, size: this._size(), pageSize, canDraft,
      chats: count("core_agent_sessions"), messages: count("core_messages"), files: count("core_documents"), notes: count("core_notes"), passages: count("core_chunks"),
      recent: this._db.all<{ id: string; title: string | null; message_count: number; at: string }>(
        "SELECT id, title, message_count, COALESCE(ended_at, started_at) AS at FROM core_agent_sessions ORDER BY at DESC LIMIT 8",
      ).map((row) => ({ id: row.id, title: row.title ?? "Untitled chat", messages: Number(row.message_count), at: row.at })),
      running: number(this._db.get("SELECT count(*) AS n FROM core_jobs WHERE status IN ('queued', 'running') AND created_at > datetime('now', '-1 day')")),
      failed: this._db.all<{ id: string; kind: string; error: string | null; payload: string | null; at: string }>(
        "SELECT id, kind, error, payload, created_at AS at FROM core_jobs WHERE status = 'failed' ORDER BY created_at DESC LIMIT 5",
      ).map((row) => ({ id: row.id, what: this._titleOf(row.payload) ?? row.kind, error: row.error ?? "It did not say why.", at: row.at })),
    };
  }

  async tables(): Promise<StoreTable[]> {
    const order = new Map(Object.keys(STORE_LABELS).map((name, at) => [name, at]));
    return this._db.all<{ name: string; type: string }>("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .map(({ name, type }): StoreTable => {
        const words = STORE_LABELS[name];
        const rows = type === "table" ? number(this._db.get(`SELECT count(*) AS n FROM ${quote(name)}`)) : undefined;
        return { schema: MAIN, name, kind: type === "view" ? "view" : "table", readable: true, rowSecurity: false, group: words?.group ?? "Other tables", ...(words ? { label: words.label, comment: words.about } : {}), ...(rows === undefined ? {} : { rows }) };
      })
      .sort((a, b) => STORE_GROUPS.indexOf(a.group as never) - STORE_GROUPS.indexOf(b.group as never) || (order.get(a.name) ?? 99) - (order.get(b.name) ?? 99) || a.name.localeCompare(b.name));
  }

  async detail({ table }: DataInput<"detail">): Promise<TableDetail> { return this._detail(table.name); }

  async rows({ table, request }: DataInput<"rows">, signal?: AbortSignal) {
    const detail = this._detail(table.name);
    const limit = Math.min(1_000, Math.max(1, request.limit));
    const { rows, ms } = await this._run(storeRows(detail, { ...request, limit }), limit + 1, signal);
    const result = asResult(rows.slice(0, limit), detail.columns, ms, { rows: limit, cell: PREVIEW, size: Infinity });
    return { result, keys: [], more: rows.length > limit };
  }

  async count({ table, filters }: DataInput<"count">, signal?: AbortSignal) {
    const { rows } = await this._run(storeCount(this._detail(table.name), filters), 1, signal);
    const found = number(rows[0]);
    return { rows: Math.min(found, COUNT_LIMIT), exact: found <= COUNT_LIMIT };
  }

  async row({ table, match }: DataInput<"row">, signal?: AbortSignal): Promise<ReadResult> {
    const detail = this._detail(table.name);
    const { rows, ms } = await this._run(storeRow(detail, match), 1, signal);
    return asResult(rows, detail.columns, ms, { rows: 1, ...WHOLE });
  }

  async names(): Promise<Record<string, string[]>> {
    return Object.fromEntries((await this.tables()).map((table) => [table.name, this._detail(table.name).columns.map((column) => column.name)]));
  }

  async query({ sql }: DataInput<"query">, signal?: AbortSignal): Promise<ReadResult> {
    const kind = classifyQuery(sql);
    if (kind.multiple) throw refused("Run one statement at a time.");
    if (!sql.trim()) throw refused("There is nothing to run.");
    this._host.setRecent([sql.trim(), ...this._host.recent().filter((entry) => entry !== sql.trim())].slice(0, KEPT_RECENT));
    if (!kind.readOnly) {
      if (!await this._host.confirm(describeForConfirmation(kind), sql)) throw refused("Nothing was changed.");
      const done = await this._surface.runQuery(sql, { confirmed: true });
      if (!done.ok || done.kind !== "write") throw refused(done.ok ? "Nothing was changed." : done.message);
      return { columns: [{ name: "rows changed", type: "integer" }], rows: [[done.changes]], ms: done.elapsedMs };
    }
    const { maxRows } = this._host.settings();
    const { rows, ms } = await this._run({ sql, params: [] }, maxRows + 1, signal);
    return asResult(rows, undefined, ms, { rows: maxRows, cell: 20_000, size: 5_000_000 });
  }

  async queries() { return { saved: this._surface.listSavedQueries().map(asPageQuery), recent: this._host.recent() }; }
  async saveQuery(query: DataInput<"saveQuery">): Promise<PageQuery> { return asPageQuery(await this._surface.saveQuery(query)); }
  async deleteQuery({ id }: DataInput<"deleteQuery">): Promise<void> { await this._surface.deleteSavedQuery(id); }

  async draft({ question, sql }: DataInput<"draft">) {
    const tables = await this.tables();
    const schema = tables.map((table) => `${table.name}(${this._detail(table.name).columns.map((column) => `${column.name} ${column.type || "any"}`).join(", ")})${table.comment ? ` -- ${table.comment}` : ""}`);
    return this._host.draft(question, schema.join("\n"), sql);
  }

  async saveFile({ name, from }: DataInput<"saveFile">, signal?: AbortSignal) {
    const detail = "sql" in from ? undefined : this._detail(from.table.name);
    if ("sql" in from && !classifyQuery(from.sql).readOnly) throw refused("Only the result of a query that reads can be saved.");
    const statement = "sql" in from ? { sql: from.sql, params: [] } : storeRows(detail!, { filters: from.filters, ...(from.sort ? { sort: from.sort } : {}), limit: MAX_FILE_ROWS, whole: true });
    const { rows, ms } = await this._run(statement, MAX_FILE_ROWS + 1, signal);
    const result = asResult(rows, detail?.columns, ms, { rows: MAX_FILE_ROWS, cell: Infinity, size: 200_000_000 });
    return await this._host.saveFile(`${name.replace(/[^\w.-]+/g, "-") || "result"}.csv`, toCsv(result)) ? { rows: result.rows.length, more: result.stopped !== undefined } : undefined;
  }

  search({ text }: DataInput<"search">): Promise<SearchAnswer> { return this._surface.searchFiles(text); }
  openFile({ file }: DataInput<"openFile">): Promise<void> { return this._host.openFile(file); }

  async ask({ about }: DataInput<"ask">): Promise<void> {
    const words = wordsForChat({ name: "Blacksite's store", described: "Blacksite's own store for this project, a SQLite database", tools: "db_describe_object and db_run_read_query", table: ({ name }) => name }, about);
    await this._host.attach(words.text, words.label);
  }

  private _detail(name: string): TableDetail {
    const described = this._surface.describeObject(name);
    const unused = new Set(STORE_UNUSED_COLUMNS[name]);
    const columns = described.columns.filter((column) => !unused.has(column.name));
    const words = STORE_LABELS[name];
    return {
      schema: MAIN, name, kind: described.type === "view" ? "view" : "table", rowSecurity: false, unique: [], ...(words ? { comment: words.about } : {}),
      columns: columns.map((column) => ({
        name: column.name, type: column.type.toLowerCase(), category: columnCategory(column.name, column.type), nullable: !column.notNull && !column.primaryKey,
        ...(column.defaultValue === null ? {} : { default: column.defaultValue }), generated: false, readable: true,
      })),
      primaryKey: columns.filter((column) => column.primaryKey).map((column) => column.name),
      foreignKeys: described.type === "view" ? [] : this._links(name),
      referencedBy: described.type === "view" ? [] : this._tableNames().flatMap((other) => this._links(other).filter((link) => link.table === name).map((link) => ({ ...link, table: other }))),
      indexes: described.indexes.map((index) => ({ name: index.name, definition: `${index.unique ? "Unique index" : "Index"} on ${index.columns.join(", ")}` })),
    };
  }

  private _tableNames(): string[] {
    return this._db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((row) => row.name);
  }
  private _links(name: string): ForeignKey[] {
    return this._db.all<{ id: number; table: string; from: string; to: string | null }>(`PRAGMA foreign_key_list(${quote(name)})`)
      .map((row) => ({ name: `${name} ${row.id}`, columns: [row.from], schema: MAIN, table: row.table, references: [row.to ?? "id"] }));
  }

  /** In a process of its own, so that a heavy query holds nothing up and Stop ends it. */
  private async _run({ sql, params }: StoreStatement, limit: number, signal = new AbortController().signal): Promise<{ rows: SqlRow[]; ms: number }> {
    const started = Date.now();
    try {
      const rows = await this._read?.({ sql, params, limit }, signal) ?? this._db.allReadOnly<SqlRow>(sql, params).slice(0, limit);
      return { rows, ms: Date.now() - started };
    } catch (error) {
      if (signal.aborted) throw new DatabaseError({ kind: "stopped", message: "The query was stopped." });
      throw new DatabaseError({ kind: "statement", message: error instanceof Error ? error.message : String(error) });
    }
  }

  private _size(): number {
    return [this._file, `${this._file}-wal`].reduce((sum, file) => { try { return sum + fs.statSync(file).size; } catch { return sum; } }, 0);
  }
  private _titleOf(payload: string | null): string | undefined {
    try { const { title } = JSON.parse(payload ?? "{}") as { title?: unknown }; return typeof title === "string" ? title : undefined; } catch { return undefined; }
  }
}

const refused = (message: string): DatabaseError => new DatabaseError({ kind: "statement", message });
const asPageQuery = (query: SavedQuery): PageQuery => ({ id: query.id, name: query.name, sql: query.sql, by: "you", at: time(query.updatedAt) });
