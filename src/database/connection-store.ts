/* The databases this person has connected, and which projects may use them.
 *
 * None of it is a setting: a settings file can arrive with a repository, and the agent can write to
 * one. Passwords are only ever in VS Code's secret storage, each saved with the one destination it may
 * be sent to. */
import { randomUUID } from "node:crypto";
import type { TableAccess } from "./agent-role.js";
import { endpointKey } from "./connection-string.js";
import type { Endpoint, Environment, Login } from "./types.js";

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

export interface SavedConnection {
  id: string;
  name: string;
  environment: Environment;
  endpoint: Endpoint;
  /** What the server calls itself, from the last time it was reached. */
  version?: string;
  agent?: AgentLogin;
  /** Whether the agent asks before it first reads in a chat. */
  agentReads: "ask" | "always";
}

export interface SavedQuery { id: string; name: string; sql: string; by: "you" | "agent"; at: number }

export interface Memory { get<T>(key: string, fallback: T): T; update(key: string, value: unknown): Thenable<void> }
export interface Secrets { get(key: string): Thenable<string | undefined>; store(key: string, value: string): Thenable<void>; delete(key: string): Thenable<void> }

const CONNECTIONS = "blacksite.database.connections";
const PROJECT = "blacksite.database.project";
const queriesKey = (id: string): string => `blacksite.database.queries.${id}`;
const recentKey = (id: string): string => `blacksite.database.recent.${id}`;
const secretKey = (id: string, login: Login): string => `blacksite.database.${id}.${login}`;
const MAX_RECENT = 30;

interface Project { used: string[]; agent: string[] }

export class ConnectionStore {
  constructor(private readonly _everywhere: Memory, private readonly _project: Memory, private readonly _secrets: Secrets) {}

  all(): SavedConnection[] { return this._everywhere.get<SavedConnection[]>(CONNECTIONS, []); }
  get(id: string): SavedConnection | undefined { return this.all().find((entry) => entry.id === id); }
  newId(): string { return randomUUID(); }

  async save(connection: SavedConnection): Promise<void> {
    const others = this.all();
    const at = others.findIndex((entry) => entry.id === connection.id);
    await this._everywhere.update(CONNECTIONS, at < 0 ? [...others, connection] : others.with(at, connection));
  }

  async remove(id: string): Promise<void> {
    await this._secrets.delete(secretKey(id, "owner"));
    await this._secrets.delete(secretKey(id, "agent"));
    await this._everywhere.update(CONNECTIONS, this.all().filter((entry) => entry.id !== id));
    await this._everywhere.update(queriesKey(id), undefined);
    await this._project.update(recentKey(id), undefined);
    const project = this.project();
    await this._project.update(PROJECT, { used: project.used.filter((entry) => entry !== id), agent: project.agent.filter((entry) => entry !== id) });
  }

  // ── Passwords ─────────────────────────────────────────────────────────────────────────────

  /** Undefined when there is none, or it was saved for somewhere else. */
  async password(id: string, login: Login, endpoint: Endpoint): Promise<string | undefined> {
    const saved = await this._secrets.get(secretKey(id, login));
    if (saved === undefined) return undefined;
    const { to, password } = JSON.parse(saved) as { to: string; password: string };
    return to === endpointKey(endpoint) ? password : undefined;
  }
  async setPassword(id: string, login: Login, endpoint: Endpoint, password: string): Promise<void> {
    await this._secrets.store(secretKey(id, login), JSON.stringify({ to: endpointKey(endpoint), password }));
  }
  async clearPassword(id: string, login: Login): Promise<void> { await this._secrets.delete(secretKey(id, login)); }

  // ── This project ──────────────────────────────────────────────────────────────────────────

  project(): Project { return this._project.get<Project>(PROJECT, { used: [], agent: [] }); }

  /** `agent` is a choice of its own: using a database here does not let the agent in. */
  async useHere(id: string, choice: { agent?: boolean } = {}): Promise<void> {
    const { used, agent } = this.project();
    await this._project.update(PROJECT, {
      used: [id, ...used.filter((entry) => entry !== id)],
      agent: choice.agent === undefined ? agent : choice.agent ? [...new Set([...agent, id])] : agent.filter((entry) => entry !== id),
    });
  }

  // ── Queries ───────────────────────────────────────────────────────────────────────────────

  queries(id: string): SavedQuery[] { return this._everywhere.get<SavedQuery[]>(queriesKey(id), []); }
  async saveQuery(id: string, query: { id?: string | undefined; name: string; sql: string; by: SavedQuery["by"] }): Promise<SavedQuery> {
    const queries = this.queries(id);
    const before = queries.find((entry) => entry.id === query.id);
    const saved: SavedQuery = { id: before?.id ?? randomUUID(), name: query.name, sql: query.sql, by: before?.by ?? query.by, at: Date.now() };
    await this._everywhere.update(queriesKey(id), [saved, ...queries.filter((entry) => entry.id !== saved.id)]);
    return saved;
  }
  async deleteQuery(id: string, query: string): Promise<void> {
    await this._everywhere.update(queriesKey(id), this.queries(id).filter((entry) => entry.id !== query));
  }
  /** What the user ran here lately, newest first. */
  recent(id: string): string[] { return this._project.get<string[]>(recentKey(id), []); }
  async addRecent(id: string, sql: string): Promise<void> {
    await this._project.update(recentKey(id), [sql, ...this.recent(id).filter((entry) => entry !== sql)].slice(0, MAX_RECENT));
  }
}
