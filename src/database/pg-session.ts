/* One login to one Postgres server. Runs in a process of its own (connection-process.ts).
 *
 * Every read is a transaction of its own that Postgres is told is READ ONLY and that is always rolled
 * back. Statements someone wrote go through a cursor, which uses the protocol in which the server
 * itself refuses more than one statement at a time. */
import { Client, type ClientConfig, type CustomTypesConfig, type FieldDef } from "pg";
import Cursor from "pg-cursor";
import { needsEncryption, toFailure } from "./pg-failure.js";
import { assertRead } from "./statement.js";
import { DatabaseError, type Cell, type Endpoint, type Login, type ReadLimits, type ReadResult, type ResultColumn, type ServerInfo, type Statement } from "./types.js";

const MAX_CLIENTS = 3;
const IDLE_MS = 60_000;
const CONNECT_MS = 10_000;
const LOCK_MS = 5_000;
const BATCH = 100;

/** Numbers and booleans arrive as such; everything else stays the text Postgres sent, so a date or a
 *  64-bit id is never changed on the way. */
const asNumber = (value: string): Cell => {
  const number = Number(value);
  return Number.isFinite(number) && (!Number.isInteger(number) || Number.isSafeInteger(number)) ? number : value;
};
const PARSERS: Record<number, (value: string) => Cell> = {
  16: (value) => value === "t",
  20: asNumber, 21: asNumber, 23: asNumber, 26: asNumber, 700: asNumber, 701: asNumber,
};
const types = {
  getTypeParser: (oid: number) => PARSERS[oid] ?? ((value: string): Cell => value),
} as unknown as CustomTypesConfig;

/** The common ones, to save asking the server. */
const TYPE_NAMES: Record<number, string> = {
  16: "boolean", 17: "bytea", 18: "\"char\"", 19: "name", 20: "bigint", 21: "smallint", 23: "integer", 25: "text", 26: "oid",
  114: "json", 700: "real", 701: "double precision", 1082: "date", 2950: "uuid", 3802: "jsonb", 2278: "void",
};

interface Running { stop?: (() => void) | undefined; stopped: boolean }

export class PgSession {
  private readonly _idle: { client: Client; timer: NodeJS.Timeout }[] = [];
  private _waiting: (() => void)[] = [];
  private readonly _running = new Map<number, Running>();
  private readonly _typeNames = new Map<string, string>();
  private _open = 0;
  private _encryption: ServerInfo["encryption"] | undefined;

  constructor(private readonly _endpoint: Endpoint, private readonly _password: string, private readonly _login: Login) {}

  async connect(): Promise<ServerInfo> {
    const rows = await this.lookup([{ sql: "select current_setting('server_version'), current_setting('server_version_num')::int, current_user::text, current_database()::text" }], CONNECT_MS);
    const [version, versionNumber, user, database] = rows[0]!.rows[0]! as [string, number, string, string];
    return { version: version.split(" ")[0]!, versionNumber, user, database, encryption: this._encryption ?? "none" };
  }

  /** One statement someone wrote. */
  async read(statement: Statement, limits: ReadLimits, id = 0): Promise<ReadResult> {
    await assertRead(statement.sql);
    return this._transaction(id, limits.ms, async (client) => {
      const started = Date.now();
      const cursor = client.query(new Cursor<Cell[]>(statement.sql, [...(statement.params ?? [])], { rowMode: "array", types }));
      const rows: Cell[][] = [];
      const cut: [number, number, number][] = [];
      let size = 0;
      let stopped: ReadResult["stopped"];
      let fields: FieldDef[] = [];
      reading: for (;;) {
        // One more than asked for, to know whether there are more.
        const wanted = Math.min(BATCH, limits.rows + 1 - rows.length);
        const batch = await new Promise<Cell[][]>((resolve, reject) => {
          cursor.read(wanted, (error, read, result) => {
            if (error) return reject(error);
            fields = result?.fields ?? fields;
            resolve(read);
          });
        });
        for (const row of batch) {
          if (rows.length === limits.rows) { stopped = "rows"; break reading; }
          const kept = row.map((value, column) => {
            if (typeof value !== "string" || value.length <= limits.cell) return value;
            cut.push([rows.length, column, value.length]);
            return value.slice(0, limits.cell);
          });
          const length = kept.reduce<number>((sum, value) => sum + (typeof value === "string" ? value.length : 6), 0);
          if (size + length > limits.size && rows.length) { stopped = "size"; break reading; }
          size += length;
          rows.push(kept);
        }
        if (batch.length < wanted) break;
      }
      await cursor.close();
      const ms = Date.now() - started;
      return { columns: await this._columns(client, fields), rows, ms, ...(stopped ? { stopped } : {}), ...(cut.length ? { cut } : {}) };
    }, true);
  }

  /** Statements Blacksite wrote, together in one read-only transaction. */
  lookup(statements: readonly Statement[], ms: number, id = 0, cell = Infinity): Promise<ReadResult[]> {
    return this._transaction(id, ms, async (client) => {
      const results: ReadResult[] = [];
      for (const { sql, params } of statements) {
        const started = Date.now();
        // Named for its parameters, and because it makes pg use the same one-statement protocol.
        const result = await client.query<Cell[]>({ text: sql, values: [...(params ?? [])], rowMode: "array", types, queryMode: "extended" } as never);
        const cut: [number, number, number][] = [];
        const rows = (result as unknown as { rows: Cell[][] }).rows.map((row, at) => row.map((value, column) => {
          if (typeof value !== "string" || value.length <= cell) return value;
          cut.push([at, column, value.length]);
          return value.slice(0, cell);
        }));
        results.push({
          columns: result.fields.map((field) => ({ name: field.name, type: TYPE_NAMES[field.dataTypeID] ?? "" })),
          rows, ms: Date.now() - started, ...(cut.length ? { cut } : {}),
        });
      }
      return results;
    });
  }

  /** Setting up the agent's login: all of it or none of it. */
  async apply(statements: readonly Statement[]): Promise<void> {
    if (this._login !== "owner") throw new DatabaseError({ kind: "refused", message: "The agent's login cannot change a database." });
    const client = await this._take();
    let sound = false;
    try {
      await client.query("BEGIN READ WRITE");
      await client.query(`select set_config('statement_timeout', '30000', true), set_config('lock_timeout', '${LOCK_MS}', true)`);
      for (const { sql, params } of statements) await client.query({ text: sql, values: [...(params ?? [])], queryMode: "extended" } as never);
      await client.query("COMMIT");
      sound = true;
    } catch (error) {
      sound = await client.query("ROLLBACK").then(() => true, () => false);
      throw new DatabaseError(toFailure(error, "run"));
    } finally {
      this._give(client, sound);
    }
  }

  stop(id: number): void {
    const running = this._running.get(id);
    if (!running) return;
    running.stopped = true;
    running.stop?.();
  }

  async close(): Promise<void> {
    const idle = this._idle.splice(0);
    for (const { timer } of idle) clearTimeout(timer);
    await Promise.allSettled(idle.map(({ client }) => client.end()));
  }

  private async _transaction<T>(id: number, ms: number, work: (client: Client) => Promise<T>, written = false): Promise<T> {
    const running: Running = { stopped: false };
    this._running.set(id, running);
    const stopIfAsked = (): void => {
      if (running.stopped) throw new DatabaseError({ kind: "stopped", message: "The query was stopped." });
    };
    let client: Client | undefined;
    let sound = false;
    try {
      client = await this._take(running);
      stopIfAsked();
      await client.query("BEGIN TRANSACTION READ ONLY");
      // A query first: once one has run, Postgres will not let this transaction be made writable.
      // The time it began tells this transaction from a later one on the same server process, which is
      // not always ours when a connection pooler sits in between.
      const settings = await client.query<{ pid: number; began: string }>(
        "select set_config('statement_timeout', $1, true), set_config('lock_timeout', $2, true), set_config('idle_in_transaction_session_timeout', '60000', true), pg_backend_pid() as pid, (extract(epoch from now()) * 1000000)::bigint::text as began",
        [String(ms), String(LOCK_MS)],
      );
      const { pid, began } = settings.rows[0]!;
      running.stop = () => void this._cancel(pid, began);
      stopIfAsked();
      const result = await work(client);
      await client.query("ROLLBACK");
      // A lock taken by name outlives the transaction.
      if (written) await client.query("select pg_advisory_unlock_all()").catch(() => undefined);
      sound = true;
      return result;
    } catch (error) {
      if (client && !sound) sound = await client.query("ROLLBACK").then(() => true, () => false);
      const failure = toFailure(error, "run");
      // Taking a login away or a server restart can surface as any of several errors once stopped.
      throw new DatabaseError(running.stopped ? { kind: "stopped", message: "The query was stopped." } : failure);
    } finally {
      this._running.delete(id);
      if (client) this._give(client, sound);
    }
  }

  private async _cancel(pid: number, began: string): Promise<void> {
    const client = await this._connect().catch(() => undefined);
    if (!client) return;
    try {
      await client.query(
        "select pg_cancel_backend(pid) from pg_stat_activity where pid = $1 and (extract(epoch from xact_start) * 1000000)::bigint::text = $2",
        [pid, began],
      );
    } catch { /* It may have finished by itself. The time limit still holds if it has not. */ }
    finally { void client.end().catch(() => undefined); }
  }

  private async _columns(client: Client, fields: readonly FieldDef[]): Promise<ResultColumn[]> {
    const key = (field: FieldDef): string => `${field.dataTypeID}:${field.dataTypeModifier}`;
    const known = (field: FieldDef): string | undefined => TYPE_NAMES[field.dataTypeID] ?? this._typeNames.get(key(field));
    const unknown = fields.filter((field) => known(field) === undefined);
    if (unknown.length) {
      const named = await client.query<{ name: string }>(
        "select format_type(t.id, t.mod) as name from unnest($1::oid[], $2::int[]) with ordinality as t(id, mod, place) order by place",
        [unknown.map((field) => field.dataTypeID), unknown.map((field) => field.dataTypeModifier)],
      );
      unknown.forEach((field, index) => this._typeNames.set(key(field), named.rows[index]!.name));
    }
    return fields.map((field) => ({ name: field.name, type: known(field) ?? "" }));
  }

  // ── Connections ───────────────────────────────────────────────────────────────────────────

  private async _take(running?: Running): Promise<Client> {
    for (;;) {
      if (running?.stopped) throw new DatabaseError({ kind: "stopped", message: "The query was stopped." });
      const idle = this._idle.pop();
      if (idle) { clearTimeout(idle.timer); return idle.client; }
      if (this._open < MAX_CLIENTS) break;
      await new Promise<void>((resolve) => {
        this._waiting.push(resolve);
        if (running) running.stop = () => { this._waiting = this._waiting.filter((waiting) => waiting !== resolve); resolve(); };
      });
      if (running) running.stop = undefined;
    }
    this._open++;
    try {
      const client = await this._connect();
      // An idle connection that the server closes must not be handed out again, nor end the process.
      client.on("error", () => this._forget(client));
      return client;
    } catch (error) {
      this._open--;
      this._waiting.shift()?.();
      throw new DatabaseError(toFailure(error, "connect"));
    }
  }

  private _give(client: Client, sound: boolean): void {
    if (sound) {
      const timer = setTimeout(() => { if (this._forget(client)) void client.end().catch(() => undefined); }, IDLE_MS);
      this._idle.push({ client, timer });
    } else {
      this._open--;
      void client.end().catch(() => undefined);
    }
    this._waiting.shift()?.();
  }

  private _forget(client: Client): boolean {
    const at = this._idle.findIndex((entry) => entry.client === client);
    if (at < 0) return false;
    clearTimeout(this._idle[at]!.timer);
    this._idle.splice(at, 1);
    this._open--;
    this._waiting.shift()?.();
    return true;
  }

  private async _connect(): Promise<Client> {
    const { encryption } = this._endpoint;
    if (encryption !== "auto") return this._dial(encryption === "off" ? "none" : encryption === "verify" ? "verified" : "unverified");
    try { return await this._dial(this._encryption ?? "none"); }
    catch (error) {
      if (this._encryption || !needsEncryption(error)) throw error;
      return this._dial("unverified");
    }
  }

  private async _dial(encryption: ServerInfo["encryption"]): Promise<Client> {
    const { host, port, database, user, ca, options } = this._endpoint;
    const config: ClientConfig = {
      host, port, database, user,
      // A function, because pg goes looking in the environment and pgpass for an empty one.
      password: () => this._password,
      ssl: encryption === "none" ? false : { rejectUnauthorized: encryption === "verified", ...(ca ? { ca } : {}) },
      application_name: "Blacksite",
      connectionTimeoutMillis: CONNECT_MS,
      keepAlive: true,
      ...(options ? { options } : {}),
    };
    const client = new Client(config);
    // While connecting, the error also arrives as an event once the attempt has been given up.
    const ignore = (): void => undefined;
    client.on("error", ignore);
    try {
      await client.connect();
    } catch (error) {
      void client.end().catch(ignore);
      throw error;
    }
    this._encryption = encryption;
    return client;
  }
}
