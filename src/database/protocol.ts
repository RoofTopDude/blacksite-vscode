/* What the External Data page can ask the extension to do. The page sends names and values, never the
   SQL for a change, so nothing that reaches it can ask for one. */
import type { TableChoice, TableDetail, TableSummary } from "./catalog.js";
import type { RowFilter, RowSort, RowsRequest } from "./rows.js";
import type { ActivityEntry, AgentLogin, Cell, Encryption, Endpoint, Environment, ReadResult, SavedQuery, ServerInfo, TableAccess } from "./types.js";

export interface ConnectionView {
  id: string;
  name: string;
  environment: Environment;
  host: string;
  port: number;
  database: string;
  user: string;
  encryption: Encryption;
  version?: string;
  /** In use in this project, and not only known on this computer. */
  here: boolean;
  /** The agent has a login. */
  agent?: Omit<AgentLogin, "access" | "everyRow">;
  /** The agent may use it in this project. */
  agentHere: boolean;
  agentReads: "ask" | "always";
}

export interface ExternalState { connections: ConnectionView[] }

export interface FoundConnection { file: string; variable: string; host: string; port: number; database: string; user: string; name: string }

export type ConnectSource =
  | { from: "text"; text: string }
  | { from: "env"; file: string; variable: string }
  | { from: "details"; host: string; port: number; database: string; user: string; password: string };

export interface ConnectInput {
  source: ConnectSource;
  name: string;
  environment: Environment;
  /** Chosen after an encrypted connection could not be made the safe way. */
  encryption?: Encryption;
  replace?: string;
}

export interface TableRef { schema: string; name: string }
/** `agent` looks through the agent's login: the real thing, not an imitation of it. */
export type Viewer = "owner" | "agent";

export interface RowsPage {
  result: ReadResult;
  /** Where each row is, for the next page, or empty when pages are counted instead. */
  keys: (string | null)[][];
  more: boolean;
}

export interface AccessView {
  tables: TableChoice[];
  current?: Pick<AgentLogin, "access" | "everyRow">;
  /** Whether this login may make the agent's. */
  canCreate: boolean;
  user: string;
  /** A file the agent can read that holds a login for this same database. */
  exposed?: FoundConnection;
}

export interface AccessInput { access: TableAccess[]; everyRow: TableRef[]; plainPassword?: boolean; acceptOpen?: boolean }

export type AccessResult =
  | { ok: true }
  /** Everyone can read these, so the agent could too. */
  | { ok: false; reason: "open"; columns: TableAccess[]; fix: string }
  /** The server wants to see the password itself. */
  | { ok: false; reason: "password"; message: string }
  | { ok: false; reason: "refused"; message: string; problems: string[] };

export interface ExternalDataApi {
  state(): ExternalState;
  found(): FoundConnection[];
  connect(input: ConnectInput): { id: string; info: ServerInfo };
  /** Signs in again, and says what it reached. */
  check(input: { id: string }): ServerInfo;
  password(input: { id: string; password: string }): ServerInfo;
  useHere(input: { id: string }): void;
  update(input: { id: string; name?: string; environment?: Environment; agentReads?: "ask" | "always" }): void;
  forget(input: { id: string }): { leftRole?: string; script?: string };

  tables(input: { id: string; as: Viewer }): TableSummary[];
  /** Table names with their columns, for completing what is typed. */
  names(input: { id: string; as: Viewer }): Record<string, string[]>;
  detail(input: { id: string; as: Viewer; table: TableRef; opened?: boolean }): TableDetail;
  rows(input: { id: string; as: Viewer; table: TableRef; request: RowsRequest }): RowsPage;
  count(input: { id: string; as: Viewer; table: TableRef; filters: RowFilter[] }): { rows: number; exact: boolean } | undefined;
  row(input: { id: string; as: Viewer; table: TableRef; match: { column: string; value: string }[] }): ReadResult;
  query(input: { id: string; as: Viewer; sql: string }): ReadResult;
  saveFile(input: { id: string; as: Viewer; name: string; from: { sql: string } | { table: TableRef; filters: RowFilter[]; sort?: RowSort } }): { rows: number; more: boolean } | undefined;

  queries(input: { id: string }): { saved: SavedQuery[]; recent: string[] };
  saveQuery(input: { id: string; query: { id?: string; name: string; sql: string } }): SavedQuery;
  deleteQuery(input: { id: string; query: string }): void;
  activity(input: { id: string }): ActivityEntry[];
  /** Has a model draft a statement. It is put in the editor and never run. */
  draft(input: { id: string; question: string; sql: string }): { sql: string; note: string };

  access(input: { id: string }): AccessView;
  /** What the agent was given, to mark the rest as hidden. */
  agentAccess(input: { id: string }): TableAccess[];
  script(input: { id: string; access: TableAccess[]; everyRow: TableRef[] }): string;
  applyAccess(input: { id: string } & AccessInput): AccessResult;
  agentLogin(input: { id: string; user: string; password: string }): AccessResult;
  agentHere(input: { id: string; allowed: boolean }): void;
  removeAgent(input: { id: string }): { leftRole?: string; script?: string };

  ask(input: { id: string; about: AskAbout }): void;
}

/** What goes into the chat. Rows only when the user pressed the button on them. */
export type AskAbout =
  | { kind: "table"; table: TableRef }
  | { kind: "row"; table: TableRef; columns: string[]; row: Cell[] }
  | { kind: "result"; sql: string; columns: string[]; rows: Cell[][]; total: number };

/** The only names a page can call. */
export const EXTERNAL_DATA_OPS = [
  "state", "found", "connect", "check", "password", "useHere", "update", "forget", "tables", "names", "detail", "rows", "count", "row", "query", "saveFile",
  "queries", "saveQuery", "deleteQuery", "activity", "draft", "access", "agentAccess", "script", "applyAccess", "agentLogin", "agentHere", "removeAgent", "ask",
] as const satisfies readonly (keyof ExternalDataApi)[];

export type ExternalDataOp = keyof ExternalDataApi;
export type OpInput<K extends ExternalDataOp> = Parameters<ExternalDataApi[K]>[0];
export type OpOutput<K extends ExternalDataOp> = ReturnType<ExternalDataApi[K]>;

export const sameServer = (a: Pick<Endpoint, "host" | "port" | "database">, b: Pick<Endpoint, "host" | "port" | "database">): boolean => {
  const local = (host: string): string => /^(?:localhost|127\.\d+\.\d+\.\d+|::1)$/.test(host) ? "localhost" : host.toLowerCase();
  return local(a.host) === local(b.host) && a.port === b.port && a.database === b.database;
};
