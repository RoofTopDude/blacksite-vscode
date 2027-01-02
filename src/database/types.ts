/* What the extension, the connection process, the page and the agent's tools say to each other about
   an outside database. No imports, so the page can use it too. */

export type Environment = "development" | "staging" | "production";

/** `auto` is for a database on this computer: plain first, then encrypted if the server insists, which
 *  is what a tunnel to a hosted database does. Everything else is the user's explicit choice. */
export type Encryption = "auto" | "verify" | "unverified" | "off";

export interface Endpoint {
  host: string;
  port: number;
  database: string;
  user: string;
  encryption: Encryption;
  /** A certificate authority to trust, in PEM. */
  ca?: string;
  /** Server options from the connection string, such as `-c search_path=app`. */
  options?: string;
}

/** Whose login a process holds. Only the owner's can be asked to change anything, and only to set up
 *  the agent's. */
export type Login = "owner" | "agent";

export type Cell = string | number | boolean | null;

export interface ResultColumn {
  name: string;
  type: string;
}

export interface ReadResult {
  columns: ResultColumn[];
  rows: Cell[][];
  /** Why there may be more than was returned. */
  stopped?: "rows" | "size";
  /** Values that were too long to send whole: row, column, full length in characters. */
  cut?: [row: number, column: number, length: number][];
  ms: number;
}

/** What the agent ran and got, whole, for as long as the window is open. It is never written anywhere. */
export interface LiveResult { connection: string; name: string; sql: string; result?: ReadResult }

export interface ReadLimits {
  rows: number;
  /** Characters across the whole result. */
  size: number;
  /** Characters in one value. */
  cell: number;
  ms: number;
}

export interface Statement {
  sql: string;
  params?: readonly unknown[];
}

export interface ServerInfo {
  version: string;
  versionNumber: number;
  user: string;
  database: string;
  encryption: "verified" | "unverified" | "none";
}

export type FailureKind =
  | "password" | "database" | "unreachable" | "certificate" | "no-encryption" | "needs-encryption" | "refused"
  | "lost" | "stopped" | "timeout" | "busy" | "permission" | "statement" | "other";

export interface Failure {
  kind: FailureKind;
  /** What happened, in our words. */
  message: string;
  /** What Postgres or the network said. */
  detail?: string;
  code?: string;
  hint?: string;
  /** Where in the statement, counted from 1. */
  position?: number;
}

export type ProcessRequest =
  | { op: "connect" }
  /** Statements someone wrote. Checked, then run one at a time. */
  | { op: "read"; statement: Statement; limits: ReadLimits }
  /** Statements Blacksite wrote, together in one read-only transaction. */
  | { op: "lookup"; statements: Statement[]; ms: number; cell?: number }
  /** Setting up the agent's login. Refused by a process that holds the agent's. */
  | { op: "apply"; statements: Statement[] };

export type ProcessMessage =
  | { type: "open"; endpoint: Endpoint; password: string; login: Login }
  | { type: "request"; id: number; request: ProcessRequest }
  | { type: "stop"; id: number };

export interface ProcessReply {
  id: number;
  result?: unknown;
  failure?: Failure;
}

/** What the agent may read: always column by column. */
export interface TableAccess { schema: string; name: string; columns: string[] }

export interface AgentLogin {
  user: string;
  /** The role Blacksite made, or undefined for a login the user was given. */
  role?: string;
  access: TableAccess[];
  everyRow: { schema: string; name: string }[];
  warnings: string[];
  readable: number;
  tables: number;
  checkedAt: number;
}

export interface SavedQuery { id: string; name: string; sql: string; by: "you" | "agent"; at: number }

export interface ActivityEntry {
  at: number;
  who: "you" | "agent";
  /** The statement with its values taken out, or what was opened. */
  what: string;
  /** False for something that is not SQL, such as opening a table. */
  sql: boolean;
  chat?: string;
  rows?: number;
  ms?: number;
  /** Set when it did not run. */
  problem?: string;
  refused?: boolean;
  approved?: string;
}

export class DatabaseError extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message);
    this.name = "DatabaseError";
  }
}
