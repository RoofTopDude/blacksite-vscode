/* Everything the External Data page can do, and the agent's port beside it. The page acts with the
   user's own login; the agent's port is handed the agent's and nothing else. */
import * as path from "node:path";
import { ActivityLog, problemText } from "./activity-log.js";
import { AgentDatabasePort, tableName, type AgentConnection } from "./agent-port.js";
import {
  accessStatements, asScript, checkStatements, newPassword, newRoleName, openColumnsStatement, readCheck, readOpenColumns, readRoleState, removeStatements, roleStateStatements, scramVerifier, unexpected,
  type RoleState,
} from "./agent-role.js";
import { choicesStatement, detailStatements, readChoices, readDetail, readTables, tablesStatement, type TableDetail } from "./catalog.js";
import { DatabaseClient } from "./connection-client.js";
import { ConnectionStore, type SavedConnection } from "./connection-store.js";
import { connectionsInEnv, parseConnectionString, type ParsedConnection } from "./connection-string.js";
import type { AccessResult, AccessView, ConnectInput, ConnectionView, ExternalDataApi, FoundConnection, RowsPage, TableRef, Viewer } from "./protocol.js";
import { sameServer } from "./protocol.js";
import { COUNT_LIMIT, countStatement, quoteTable, rowsStatement, rowStatement } from "./rows.js";
import { toCsv } from "./csv.js";
import { DatabaseError, type Endpoint, type Login, type ReadLimits, type ReadResult, type ServerInfo, type TableAccess } from "./types.js";

export interface EnvFile { file: string; text: string }

export interface ServiceHost {
  /** The project's .env files, read each time. */
  envFiles(): Promise<EnvFile[]>;
  readFile(file: string): Promise<string>;
  /** Asks where to save. False when the user changed their mind. */
  saveFile(name: string, text: string): Promise<boolean>;
  draft(question: string, schema: string, sql: string): Promise<{ sql: string; note: string }>;
  ask(connection: ConnectionView, about: Parameters<ExternalDataApi["ask"]>[0]["about"]): Promise<void>;
}

type Async<T> = { [K in keyof T]: T[K] extends (input: infer I) => infer O ? (input: I, signal?: AbortSignal) => Promise<O> : never };

const LOOKUP_MS = 15_000;
const ROWS_MS = 30_000;
const COUNT_MS = 1_500;
const QUERY: ReadLimits = { rows: 1_000, size: 8_000_000, cell: 5_000, ms: 120_000 };
const WHOLE_CELL = 2_000_000;
const FILE: ReadLimits = { rows: 100_000, size: 100_000_000, cell: 10_000_000, ms: 300_000 };

const unknown = (): DatabaseError => new DatabaseError({ kind: "other", message: "This connection is no longer saved." });
const missing = (): DatabaseError => new DatabaseError({ kind: "password", message: "Enter the password for this connection." });

export class DatabaseService implements Async<ExternalDataApi> {
  private readonly _clients = new Map<string, DatabaseClient>();
  private readonly _details = new Map<string, TableDetail>();
  private readonly _listeners = new Set<() => void>();
  readonly agent: AgentDatabasePort;

  constructor(
    private readonly _store: ConnectionStore,
    private readonly _log: ActivityLog,
    private readonly _host: ServiceHost,
    private readonly _open: (endpoint: Endpoint, password: string, login: Login) => DatabaseClient,
  ) {
    this.agent = new AgentDatabasePort({
      connections: () => this._agentConnections(),
      client: (id) => this._client(id, "agent"),
      activity: _log,
      saveQuery: async (id, query) => { await _store.saveQuery(id, { ...query, by: "agent" }); },
      changed: () => this._changed(),
    });
  }

  onChange(listener: () => void): () => void { this._listeners.add(listener); return () => this._listeners.delete(listener); }
  private _changed(): void { for (const listener of this._listeners) listener(); }

  dispose(): void {
    for (const client of this._clients.values()) client.dispose();
    this._clients.clear();
  }

  // ── Connections ───────────────────────────────────────────────────────────────────────────

  async state() { return { connections: this._views() }; }

  async found(): Promise<FoundConnection[]> {
    return (await this._env()).map(({ file, variable, connection: { endpoint } }) => ({
      file, variable, host: endpoint.host, port: endpoint.port, database: endpoint.database, user: endpoint.user, name: this._freeName(endpoint.database),
    }));
  }

  async connect(input: ConnectInput, signal?: AbortSignal): Promise<{ id: string; info: ServerInfo }> {
    const { endpoint: given, password, caFile } = await this._read(input.source);
    const endpoint: Endpoint = { ...given, ...(input.encryption ? { encryption: input.encryption } : {}) };
    if (caFile && !endpoint.ca) endpoint.ca = await this._certificate(caFile);
    const client = this._open(endpoint, password, "owner");
    let info: ServerInfo;
    try { info = await client.connect(signal); } catch (error) { client.dispose(); throw error; }
    const before = input.replace ? this._store.get(input.replace) : undefined;
    const id = before?.id ?? this._store.newId();
    this._close(id);
    // The agent's login belongs to the database it was made in.
    const agent = before?.agent && sameServer(before.endpoint, endpoint) ? before.agent : undefined;
    const { agent: _old, ...kept } = before ?? { agentReads: input.environment === "development" ? "always" as const : "ask" as const };
    await this._store.setPassword(id, "owner", endpoint, password);
    await this._store.save({ ...kept, ...(agent ? { agent } : {}), id, endpoint, environment: input.environment, name: this._freeName(input.name, id), version: info.version });
    if (before?.agent && !agent) { await this._store.clearPassword(id, "agent"); await this._store.useHere(id, { agent: false }); }
    else await this._store.useHere(id);
    this._clients.set(`${id} owner`, client);
    this._changed();
    return { id, info };
  }

  async check({ id }: { id: string }, signal?: AbortSignal): Promise<ServerInfo> {
    const info = await (await this._client(id, "owner")).connect(signal);
    const saved = this._saved(id);
    if (saved.version !== info.version) { await this._store.save({ ...saved, version: info.version }); this._changed(); }
    return info;
  }

  async password({ id, password }: { id: string; password: string }): Promise<ServerInfo> {
    const saved = this._saved(id);
    const client = this._open(saved.endpoint, password, "owner");
    try {
      const info = await client.connect();
      this._close(id, "owner");
      await this._store.setPassword(id, "owner", saved.endpoint, password);
      this._clients.set(`${id} owner`, client);
      return info;
    } catch (error) { client.dispose(); throw error; }
  }

  async useHere({ id }: { id: string }): Promise<void> { this._saved(id); await this._store.useHere(id); this._changed(); }

  async update({ id, name, environment, agentReads }: Parameters<ExternalDataApi["update"]>[0]): Promise<void> {
    const saved = this._saved(id);
    await this._store.save({
      ...saved, ...(name?.trim() ? { name: this._freeName(name, id) } : {}), ...(environment ? { environment } : {}), ...(agentReads ? { agentReads } : {}),
    });
    this._changed();
  }

  async forget({ id }: { id: string }): Promise<{ leftRole?: string; script?: string }> {
    const left = this._store.get(id)?.agent ? await this.removeAgent({ id }) : {};
    this._close(id);
    await this._store.remove(id);
    this._log.forget(id);
    this._changed();
    return left;
  }

  // ── Browsing ──────────────────────────────────────────────────────────────────────────────

  async tables({ id, as }: { id: string; as: Viewer }, signal?: AbortSignal) {
    const tables = readTables((await (await this._client(id, as)).lookup([tablesStatement()], LOOKUP_MS, signal))[0]!);
    for (const key of this._details.keys()) if (key.startsWith(`${id} `)) this._details.delete(key);
    return as === "agent" ? tables.filter((table) => table.readable) : tables;
  }

  async names({ id, as }: { id: string; as: Viewer }, signal?: AbortSignal): Promise<Record<string, string[]>> {
    if (as === "agent") return Object.fromEntries(this._access(id).map((table) => [tableName(table), table.columns]));
    const choices = readChoices((await (await this._client(id, "owner")).lookup([choicesStatement()], LOOKUP_MS, signal))[0]!);
    return Object.fromEntries(choices.slice(0, 2_000).map((table) => [table.schema === "public" ? table.name : `${table.schema}.${table.name}`, table.columns.map((column) => column.name)]));
  }

  async agentAccess({ id }: { id: string }): Promise<TableAccess[]> { return this._access(id); }
  private _access(id: string): TableAccess[] { return this._saved(id).agent?.access ?? []; }

  async detail({ id, as, table, opened }: Parameters<ExternalDataApi["detail"]>[0], signal?: AbortSignal): Promise<TableDetail> {
    const detail = await this._detail(id, as, table, signal, true);
    if (opened) { this._log.add(id, { who: "you", opened: `Opened ${tableName(table)}` }); this._changed(); }
    return detail;
  }

  async rows({ id, as, table, request }: Parameters<ExternalDataApi["rows"]>[0], signal?: AbortSignal): Promise<RowsPage> {
    const plan = plain(rowsStatement, await this._detail(id, as, table, signal), request);
    const [result] = await (await this._client(id, as)).lookup([plan.statement], ROWS_MS, signal, 1_000);
    const { rows, columns, cut, ms } = result!;
    const shown = rows.slice(0, request.limit);
    const shifted = cut?.filter(([row, column]) => row < shown.length && column >= plan.keys).map(([row, column, length]): [number, number, number] => [row, column - plan.keys, length]);
    return {
      result: { columns: columns.slice(plan.keys), rows: shown.map((row) => row.slice(plan.keys)), ms, ...(shifted?.length ? { cut: shifted } : {}) },
      keys: plan.keys ? shown.map((row) => row.slice(0, plan.keys) as (string | null)[]) : [],
      more: rows.length > request.limit,
    };
  }

  async count({ id, as, table, filters }: Parameters<ExternalDataApi["count"]>[0], signal?: AbortSignal) {
    const detail = await this._detail(id, as, table, signal);
    if (!filters.length && (detail.rows ?? 0) > COUNT_LIMIT / 2) return { rows: detail.rows!, exact: false };
    try {
      const [result] = await (await this._client(id, as)).lookup([plain(countStatement, detail, filters)], COUNT_MS, signal);
      const rows = Number(result!.rows[0]![0]);
      return rows > COUNT_LIMIT ? { rows: COUNT_LIMIT, exact: false } : { rows, exact: true };
    } catch (error) {
      // Not worth waiting for. The page then says only that there are more.
      if (error instanceof DatabaseError && error.failure.kind === "timeout") return undefined;
      throw error;
    }
  }

  async row({ id, as, table, match }: Parameters<ExternalDataApi["row"]>[0], signal?: AbortSignal): Promise<ReadResult> {
    return (await (await this._client(id, as)).lookup([rowStatement(await this._detail(id, as, table, signal), match)], ROWS_MS, signal, WHOLE_CELL))[0]!;
  }

  async query({ id, as, sql }: { id: string; as: Viewer; sql: string }, signal?: AbortSignal): Promise<ReadResult> {
    await this._store.addRecent(id, sql.trim());
    try {
      const result = await (await this._client(id, as)).read({ sql }, QUERY, signal);
      this._log.add(id, { who: "you", sql, rows: result.rows.length, ms: result.ms });
      return result;
    } catch (error) {
      if (error instanceof DatabaseError) this._log.add(id, { who: "you", sql, problem: problemText(error.failure), refused: error.failure.kind === "permission" });
      throw error;
    } finally { this._changed(); }
  }

  async saveFile({ id, as, name, from }: Parameters<ExternalDataApi["saveFile"]>[0], signal?: AbortSignal) {
    const statement = "sql" in from
      ? { sql: from.sql }
      : rowsStatement(await this._detail(id, as, from.table, signal), { filters: from.filters, ...(from.sort ? { sort: from.sort } : {}), limit: FILE.rows, whole: true }).statement;
    const result = await (await this._client(id, as)).read(statement, FILE, signal);
    const saved = await this._host.saveFile(`${name.replace(/[^\w.-]+/g, "-") || "result"}.csv`, toCsv(result));
    return saved ? { rows: result.rows.length, more: result.stopped !== undefined } : undefined;
  }

  // ── Queries and activity ──────────────────────────────────────────────────────────────────

  async queries({ id }: { id: string }) { return { saved: this._store.queries(id), recent: this._store.recent(id) }; }
  async saveQuery({ id, query }: Parameters<ExternalDataApi["saveQuery"]>[0]) {
    this._saved(id);
    return this._store.saveQuery(id, { ...query, by: "you" });
  }
  async deleteQuery({ id, query }: { id: string; query: string }): Promise<void> { await this._store.deleteQuery(id, query); }
  async activity({ id }: { id: string }) { return [...this._log.list(id)].reverse(); }

  async draft({ id, question, sql }: { id: string; question: string; sql: string }, signal?: AbortSignal) {
    // Names and types only. No row of the database goes with the question.
    const choices = readChoices((await (await this._client(id, "owner")).lookup([choicesStatement()], LOOKUP_MS, signal))[0]!);
    const lines = choices.map((table) => `${tableName(table)}(${table.columns.map((column) => `${column.name} ${column.type}`).join(", ")})`);
    let schema = "";
    for (const line of lines) { if (schema.length + line.length > 60_000) { schema += "(more tables left out)\n"; break; } schema += `${line}\n`; }
    return this._host.draft(question, schema, sql);
  }

  async ask({ id, about }: Parameters<ExternalDataApi["ask"]>[0]): Promise<void> {
    await this._host.ask(this._views().find((view) => view.id === id) ?? (() => { throw unknown(); })(), about);
  }

  // ── The agent's login ─────────────────────────────────────────────────────────────────────

  async access({ id }: { id: string }, signal?: AbortSignal): Promise<AccessView> {
    const saved = this._saved(id);
    const [choices, ...state] = await (await this._client(id, "owner")).lookup([choicesStatement(), ...roleStateStatements(saved.agent?.role ?? "")], LOOKUP_MS, signal);
    const role = readRoleState(state);
    const exposed = (await this.found()).find((entry) => sameServer(entry, saved.endpoint) && entry.user !== saved.agent?.user);
    return {
      tables: readChoices(choices!), canCreate: role.canCreateRoles, user: role.currentUser,
      ...(saved.agent ? { current: { access: saved.agent.access, everyRow: saved.agent.everyRow } } : {}),
      ...(exposed ? { exposed } : {}),
    };
  }

  async script({ id, access, everyRow }: { id: string; access: TableAccess[]; everyRow: TableRef[] }): Promise<string> {
    const saved = this._saved(id);
    const role = saved.agent?.role ?? "blacksite_agent";
    const state = await this._roleState(saved, role);
    return asScript(accessStatements({ role, access, everyRow, password: "choose-a-password" }, state));
  }

  async applyAccess({ id, access, everyRow, plainPassword, acceptOpen }: Parameters<ExternalDataApi["applyAccess"]>[0]): Promise<AccessResult> {
    const saved = this._saved(id);
    if (!access.some((table) => table.columns.length)) return { ok: false, reason: "refused", message: "Tick at least one column.", problems: [] };
    const owner = await this._client(id, "owner");
    const role = saved.agent?.role ?? newRoleName();
    const state = await this._roleState(saved, role);
    // A login through a hosted pooler is the role's name with the project's after it.
    const suffix = saved.endpoint.user.startsWith(`${state.currentUser}.`) ? saved.endpoint.user.slice(state.currentUser.length) : "";
    const endpoint: Endpoint = { ...saved.endpoint, user: role + suffix };
    const known = state.exists ? await this._store.password(id, "agent", endpoint) : undefined;
    const password = known ?? newPassword();
    try {
      await owner.apply(accessStatements({ role, access, everyRow, ...(known ? {} : { password: plainPassword ? password : scramVerifier(password) }) }, state));
    } catch (error) {
      if (!(error instanceof DatabaseError)) throw error;
      const { failure } = error;
      if (!known && !plainPassword && /password|encrypt/i.test(`${failure.detail ?? ""} ${failure.message}`)) return { ok: false, reason: "password", message: failure.detail ?? failure.message };
      return { ok: false, reason: "refused", message: "The database did not accept this. Nothing was changed.", problems: [failure.detail ?? failure.message] };
    }
    const result = await this._accept(saved, endpoint, password, access, everyRow, role, acceptOpen === true);
    if (!result.ok) {
      // A new role goes away again. One that was there is not used until it passes.
      if (!state.exists) await owner.apply(removeStatements(role)).catch(() => undefined);
      else { this._close(id, "agent"); await this._store.useHere(id, { agent: false }); this._changed(); }
    }
    return result;
  }

  async agentLogin({ id, user, password }: { id: string; user: string; password: string }): Promise<AccessResult> {
    const saved = this._saved(id);
    return this._accept(saved, { ...saved.endpoint, user: user.trim() }, password, undefined, [], undefined, true);
  }

  async agentHere({ id, allowed }: { id: string; allowed: boolean }): Promise<void> {
    const saved = this._saved(id);
    if (allowed && !saved.agent) throw new DatabaseError({ kind: "refused", message: "Choose what the agent can read first." });
    await this._store.useHere(id, { agent: allowed });
    this._changed();
  }

  async removeAgent({ id }: { id: string }): Promise<{ leftRole?: string; script?: string }> {
    const saved = this._saved(id);
    const role = saved.agent?.role;
    let left: { leftRole?: string; script?: string } = {};
    if (role) {
      try { this._close(id, "agent"); await (await this._client(id, "owner")).apply(removeStatements(role)); }
      catch { left = { leftRole: role, script: asScript(removeStatements(role)) }; }
    }
    await this._dropAgent(saved);
    return left;
  }

  private async _dropAgent(saved: SavedConnection): Promise<void> {
    this._close(saved.id, "agent");
    await this._store.clearPassword(saved.id, "agent");
    const { agent: _removed, ...rest } = saved;
    await this._store.save(rest);
    await this._store.useHere(saved.id, { agent: false });
    this._changed();
  }

  /** Signs in as the agent and looks at what that login can really do. Only then is it kept. */
  private async _accept(
    saved: SavedConnection, endpoint: Endpoint, password: string, wanted: TableAccess[] | undefined, everyRow: TableRef[], role: string | undefined, acceptOpen: boolean,
  ): Promise<AccessResult> {
    const refuse = (message: string, problems: string[] = []): AccessResult => ({ ok: false, reason: "refused", message, problems });
    const client = this._open(endpoint, password, "agent");
    try {
      const [open, ...results] = await client.lookup([openColumnsStatement(), ...checkStatements()], LOOKUP_MS);
      const check = readCheck(results);
      if (check.refused.length) return refuse("This login can do more than read, so the agent cannot have it.", check.refused);
      const readable = readOpenColumns(open!);
      if (wanted) {
        const extra = unexpected(open!, wanted);
        if (extra.length && !acceptOpen) {
          return { ok: false, reason: "open", columns: extra, fix: extra.map((table) => `revoke select on ${quoteTable(table)} from public;`).join("\n") };
        }
        const lacking = wanted.find((table) => table.columns.some((column) => !readable.some((entry) => entry.schema === table.schema && entry.name === table.name && entry.columns.includes(column))));
        if (lacking) return refuse(`The agent still cannot read ${tableName(lacking)} after this change.`);
      }
      // The check above asks Postgres what is allowed. This tries it.
      const probe = await this._tryHidden(saved, client, readable);
      if (probe) return refuse(`The agent's login could read ${probe}, which should be hidden.`);
      const access = wanted ?? readable;
      this._close(saved.id, "agent");
      await this._store.setPassword(saved.id, "agent", endpoint, password);
      await this._store.save({
        ...this._saved(saved.id),
        agent: { user: endpoint.user, ...(role ? { role } : {}), access, everyRow, warnings: check.warnings, readable: check.readable, tables: check.tables, checkedAt: Date.now() },
      });
      await this._store.useHere(saved.id, { agent: true });
      this._changed();
      return { ok: true };
    } catch (error) {
      if (!(error instanceof DatabaseError)) throw error;
      const { failure } = error;
      if (failure.kind === "password" && role) {
        return refuse("The new login was made, but it could not sign in, so it was removed again. A connection pooler in between may only know a fixed list of logins: connect to the database directly instead.", [failure.detail ?? failure.message]);
      }
      return refuse(failure.message, failure.detail ? [failure.detail] : []);
    } finally { client.dispose(); }
  }

  /** Reads one column the agent should not be able to, and names it if that works. */
  private async _tryHidden(saved: SavedConnection, agent: DatabaseClient, readable: readonly TableAccess[]): Promise<string | undefined> {
    const choices = readChoices((await (await this._client(saved.id, "owner")).lookup([choicesStatement()], LOOKUP_MS))[0]!);
    for (const table of choices) {
      const seen = readable.find((entry) => entry.schema === table.schema && entry.name === table.name)?.columns ?? [];
      const hidden = table.columns.find((column) => !seen.includes(column.name));
      if (!hidden) continue;
      try { await agent.lookup([{ sql: `select "${hidden.name.replace(/"/g, '""')}" from ${quoteTable(table)} limit 0` }], LOOKUP_MS); return `${tableName(table)}.${hidden.name}`; }
      catch (error) { if (error instanceof DatabaseError && error.failure.kind === "permission") return undefined; throw error; }
    }
    return undefined;
  }

  private async _roleState(saved: SavedConnection, role: string): Promise<RoleState> {
    return readRoleState(await (await this._client(saved.id, "owner")).lookup(roleStateStatements(role), LOOKUP_MS));
  }

  // ── Inside ────────────────────────────────────────────────────────────────────────────────

  private _saved(id: string): SavedConnection {
    const saved = this._store.get(id);
    if (!saved) throw unknown();
    return saved;
  }

  private _views(): ConnectionView[] {
    const { used, agent: shared } = this._store.project();
    const place = (id: string): number => { const at = used.indexOf(id); return at < 0 ? used.length : at; };
    return this._store.all().map(({ id, name, environment, endpoint, version, agent, agentReads }): ConnectionView => {
      const { access: _access, everyRow: _rows, ...about } = agent ?? { access: [], everyRow: [] };
      return {
        id, name, environment, host: endpoint.host, port: endpoint.port, database: endpoint.database, user: endpoint.user, encryption: endpoint.encryption,
        here: used.includes(id), agentHere: agent !== undefined && shared.includes(id), agentReads,
        ...(version ? { version } : {}), ...(agent ? { agent: about as NonNullable<ConnectionView["agent"]> } : {}),
      };
    }).sort((a, b) => place(a.id) - place(b.id) || a.name.localeCompare(b.name));
  }

  private _agentConnections(): AgentConnection[] {
    return this._views().filter((view) => view.agentHere && view.agent).map((view) => ({
      id: view.id, name: view.name, environment: view.environment, asks: view.agentReads === "ask", readable: view.agent!.readable, tables: view.agent!.tables,
      ...(view.version ? { version: view.version } : {}),
      queries: this._store.queries(view.id).map(({ name, sql, by }) => ({ name, sql, by })),
    }));
  }

  private _freeName(name: string, id?: string): string {
    const wanted = name.trim().slice(0, 60) || "database";
    const taken = new Set(this._store.all().filter((entry) => entry.id !== id).map((entry) => entry.name.toLowerCase()));
    if (!taken.has(wanted.toLowerCase())) return wanted;
    for (let n = 2; ; n++) if (!taken.has(`${wanted} ${n}`.toLowerCase())) return `${wanted} ${n}`;
  }

  private async _client(id: string, login: Login): Promise<DatabaseClient> {
    const key = `${id} ${login}`;
    const open = this._clients.get(key);
    if (open) return open;
    const saved = this._saved(id);
    if (login === "agent" && !saved.agent) throw new DatabaseError({ kind: "refused", message: "The agent has no login for this database." });
    const endpoint = login === "agent" ? { ...saved.endpoint, user: saved.agent!.user } : saved.endpoint;
    const password = await this._store.password(id, login, endpoint);
    if (password === undefined) {
      if (login === "agent") throw new DatabaseError({ kind: "password", message: "The agent's login for this database has to be set up again, under Agent access in External Data." });
      throw missing();
    }
    // Two requests can arrive here together.
    const other = this._clients.get(key);
    if (other) return other;
    const client = this._open(endpoint, password, login);
    this._clients.set(key, client);
    if (login === "agent") {
      // Somebody may have given the role more since it was last looked at.
      const { refused } = readCheck(await client.lookup(checkStatements(), LOOKUP_MS).catch((error: unknown) => { this._close(id, login); throw error; }));
      if (refused.length) {
        this._close(id, login);
        throw new DatabaseError({ kind: "refused", message: `The agent's login can now do more than read, so it was not used. ${refused.join(" ")} The user can set it up again in External Data, under Agent access.` });
      }
    }
    return client;
  }

  private _close(id: string, login?: Login): void {
    for (const each of login ? [login] : ["owner", "agent"]) {
      this._clients.get(`${id} ${each}`)?.dispose();
      this._clients.delete(`${id} ${each}`);
    }
    for (const key of this._details.keys()) if (key.startsWith(`${id} `)) this._details.delete(key);
  }

  private async _detail(id: string, as: Viewer, table: TableRef, signal?: AbortSignal, again = false): Promise<TableDetail> {
    const key = `${id} ${as} ${JSON.stringify([table.schema, table.name])}`;
    const known = this._details.get(key);
    if (known && !again) return known;
    const detail = readDetail(table.schema, table.name, await (await this._client(id, as)).lookup(detailStatements(table.schema, table.name), LOOKUP_MS, signal));
    if (!detail) throw new DatabaseError({ kind: "statement", message: "This table is no longer there." });
    this._details.set(key, detail);
    return detail;
  }

  private async _env() {
    return (await this._host.envFiles()).flatMap(({ file, text }) => connectionsInEnv(text).map((entry) => ({ file, ...entry })));
  }

  private async _read(source: ConnectInput["source"]): Promise<ParsedConnection> {
    if (source.from === "env") {
      const entry = (await this._env()).find((each) => each.file === source.file && each.variable === source.variable);
      if (!entry) throw new DatabaseError({ kind: "other", message: `${source.variable} is no longer in ${path.basename(source.file)}.` });
      return entry.connection;
    }
    const text = source.from === "text"
      ? source.text
      : `postgresql://${encodeURIComponent(source.user)}:${encodeURIComponent(source.password)}@${source.host.includes(":") ? `[${source.host}]` : source.host}:${source.port}/${encodeURIComponent(source.database)}`;
    const parsed = parseConnectionString(text);
    if (!parsed.ok) throw new DatabaseError({ kind: "other", message: parsed.reason });
    return parsed.connection;
  }

  private async _certificate(file: string): Promise<string> {
    try { return await this._host.readFile(file); }
    catch { throw new DatabaseError({ kind: "certificate", message: `The certificate file ${path.basename(file)}, which the connection string names, could not be read.` }); }
  }
}

/** A mistake in a filter is the user's to see, not a fault of the extension's. */
function plain<A extends unknown[], T>(build: (...args: A) => T, ...args: A): T {
  try { return build(...args); }
  catch (error) { throw new DatabaseError({ kind: "statement", message: error instanceof Error ? error.message : String(error) }); }
}
