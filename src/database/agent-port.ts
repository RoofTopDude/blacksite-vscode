/* The only way the agent's tools reach an outside database. It is given a way to open the agent's login
 * and no way to open the user's, so a mistake in a tool cannot become a wider one here. */
import { detailStatements, readDetail, readTables, tablesStatement, type TableDetail, type TableSummary } from "./catalog.js";
import type { DatabaseClient } from "./connection-client.js";
import { problemText, type ActivityLog } from "./activity-log.js";
import { quote } from "./rows.js";
import { DatabaseError, type Environment, type Failure, type ReadLimits, type ReadResult } from "./types.js";

export interface AgentConnection {
  id: string;
  name: string;
  environment: Environment;
  version?: string;
  asks: boolean;
  readable: number;
  tables: number;
  queries: { name: string; sql: string; by: "you" | "agent" }[];
}

export interface AgentPortOptions {
  connections: () => AgentConnection[];
  client: (id: string) => Promise<DatabaseClient>;
  activity: ActivityLog;
  saveQuery: (id: string, query: { name: string; sql: string }) => Promise<void>;
  /** Told after every query, so an open page can show it. */
  changed: () => void;
}

const LIMITS: ReadLimits = { rows: 200, size: 60_000, cell: 4_000, ms: 30_000 };
export const MAX_AGENT_ROWS = 1_000;
const LOOKUP_MS = 15_000;

export class AgentDatabasePort {
  private readonly _allowed = new Set<string>();
  constructor(private readonly _options: AgentPortOptions) {}

  connections(): AgentConnection[] { return this._options.connections(); }

  /** By name. With one connection the name may be left out. */
  find(name: string | undefined): AgentConnection {
    const all = this.connections();
    const wanted = name?.trim().toLowerCase();
    const found = wanted ? all.find((entry) => entry.name.toLowerCase() === wanted) : all.length === 1 ? all[0] : undefined;
    if (found) return found;
    if (!all.length) throw new DatabaseError({ kind: "refused", message: "No database is shared with you in this project. The user can share one in External Data, under Agent access." });
    throw new DatabaseError({ kind: "statement", message: `${wanted ? `There is no connection named "${name}".` : "Say which connection."} Yours are: ${all.map((entry) => entry.name).join(", ")}.` });
  }

  needsApproval(connection: AgentConnection, chat: string): boolean { return connection.asks && !this._allowed.has(`${chat}\n${connection.id}`); }
  allow(connection: AgentConnection, chat: string): void { this._allowed.add(`${chat}\n${connection.id}`); }
  refused(connection: AgentConnection, sql: string, chat: string | undefined): void {
    this._options.activity.add(connection.id, { who: "agent", sql, problem: "You said no.", refused: true, ...(chat ? { chat } : {}) });
    this._options.changed();
  }

  async tables(connection: AgentConnection, signal?: AbortSignal): Promise<TableSummary[]> {
    const client = await this._options.client(connection.id);
    return readTables((await client.lookup([tablesStatement()], LOOKUP_MS, signal))[0]!).filter((table) => table.readable);
  }

  /** Only the columns it may read, and how many it may not. Undefined when it may read none, or there is no such table. */
  async table(connection: AgentConnection, schema: string, name: string, signal?: AbortSignal): Promise<(TableDetail & { hidden: number }) | undefined> {
    const client = await this._options.client(connection.id);
    const detail = readDetail(schema, name, await client.lookup(detailStatements(schema, name), LOOKUP_MS, signal));
    if (!detail) return undefined;
    const columns = detail.columns.filter((column) => column.readable);
    return columns.length ? { ...detail, columns, hidden: detail.columns.length - columns.length } : undefined;
  }

  async query(
    connection: AgentConnection,
    request: { sql: string; params?: unknown[]; rows?: number; saveAs?: string; chat?: string },
    signal?: AbortSignal,
  ): Promise<ReadResult> {
    const { activity, changed, client, saveQuery } = this._options;
    const note = (outcome: { rows: number; ms: number } | { problem: string; refused: boolean }): void => {
      activity.add(connection.id, { who: "agent", sql: request.sql, ...(request.chat ? { chat: request.chat } : {}), ...outcome });
      changed();
    };
    try {
      const rows = Math.max(1, Math.min(MAX_AGENT_ROWS, Math.floor(request.rows ?? LIMITS.rows)));
      const result = await (await client(connection.id)).read({ sql: request.sql, params: request.params ?? [] }, { ...LIMITS, rows }, signal);
      note({ rows: result.rows.length, ms: result.ms });
      if (request.saveAs?.trim()) await saveQuery(connection.id, { name: request.saveAs.trim().slice(0, 120), sql: request.sql });
      return result;
    } catch (error) {
      const failure: Failure = error instanceof DatabaseError ? error.failure : { kind: "other", message: error instanceof Error ? error.message : String(error) };
      note({ problem: problemText(failure), refused: failure.kind === "permission" || failure.kind === "statement" && !failure.code });
      throw error;
    }
  }
}

export const tableName = (table: { schema: string; name: string }): string => {
  const plain = (name: string): string => /^[a-z_][a-z0-9_]*$/.test(name) ? name : quote(name);
  return table.schema === "public" ? plain(table.name) : `${plain(table.schema)}.${plain(table.name)}`;
};
