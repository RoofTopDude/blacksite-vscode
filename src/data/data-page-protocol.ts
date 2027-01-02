/* What the Data page and the extension say to each other. Types only, so the page can use them. */
import type { TableDetail, TableSummary } from "../database/catalog.js";
import type { AskAbout, RowsPage, TableRef } from "../database/protocol.js";
import type { RowFilter, RowSort, RowsRequest } from "../database/rows.js";
import type { ReadResult, SavedQuery } from "../database/types.js";

export type StoreTable = TableSummary & { label?: string; group: string };

export interface DataOverview {
  /** Why there is nothing to show. */
  unavailable?: string;
  /** Where the store is, and how big. */
  file: string;
  size: number;
  chats: number;
  messages: number;
  files: number;
  notes: number;
  /** Passages that can be searched. */
  passages: number;
  recent: { id: string; title: string; messages: number; at: string }[];
  /** Work on the index that did not finish. */
  failed: { id: string; what: string; error: string; at: string }[];
  running: number;
  canDraft: boolean;
  pageSize: number;
}

export interface SearchHit {
  id: string;
  title: string;
  text: string;
  /** Its page, in a PDF. */
  page?: number;
  /** A file in the project to open. */
  file?: string;
  at?: string;
  /** From 0 to 1. Only when matched by meaning. */
  score?: number;
}

export interface SearchAnswer {
  hits: SearchHit[];
  by: "meaning" | "words";
  /** Why it was not by meaning. */
  note?: string;
}

/** Each takes its input and a signal that says the page no longer wants the answer. */
export interface DataPageApi {
  overview(input: undefined): DataOverview;
  tables(input: undefined): StoreTable[];
  detail(input: { table: TableRef }): TableDetail;
  rows(input: { table: TableRef; request: RowsRequest }): RowsPage;
  count(input: { table: TableRef; filters: RowFilter[] }): { rows: number; exact: boolean };
  row(input: { table: TableRef; match: { column: string; value: string }[] }): ReadResult;
  names(input: undefined): Record<string, string[]>;
  query(input: { sql: string }): ReadResult;
  queries(input: undefined): { saved: SavedQuery[]; recent: string[] };
  saveQuery(input: { id?: string; name: string; sql: string }): SavedQuery;
  deleteQuery(input: { id: string }): void;
  draft(input: { question: string; sql: string }): { sql: string; note: string };
  saveFile(input: { name: string; from: { sql: string } | { table: TableRef; filters: RowFilter[]; sort?: RowSort } }): { rows: number; more: boolean } | undefined;
  search(input: { text: string }): SearchAnswer;
  openFile(input: { file: string }): void;
  ask(input: { about: AskAbout }): void;
}

export const DATA_PAGE_OPS = [
  "overview", "tables", "detail", "rows", "count", "row", "names", "query", "queries", "saveQuery", "deleteQuery", "draft", "saveFile", "search", "openFile", "ask",
] as const satisfies readonly (keyof DataPageApi)[];

export type DataPageOp = keyof DataPageApi;
export type DataInput<K extends DataPageOp> = Parameters<DataPageApi[K]>[0];
export type DataOutput<K extends DataPageOp> = ReturnType<DataPageApi[K]>;
