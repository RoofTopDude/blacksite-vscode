/* The page's whole path and the agent's, over a real server, with everything that would be saved kept
   where it can be searched. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActivityLog } from "../../src/database/activity-log.js";
import { AgentDatabaseTools } from "../../src/database/agent-tools.js";
import { DatabaseClient } from "../../src/database/connection-client.js";
import { ConnectionStore, type Memory, type Secrets } from "../../src/database/connection-store.js";
import { DatabaseService, type ServiceHost } from "../../src/database/database-service.js";
import type { TableDetail } from "../../src/database/catalog.js";
import type { Login } from "../../src/database/types.js";
import { asAdmin, failure, makeDatabase, server } from "./server.js";

const MARKER = "MARKER-ada@example.com";
const SCHEMA = `
  create table customers (id int generated always as identity primary key, name text not null, email text, api_token text);
  insert into customers (name, email, api_token) select 'Customer ' || n, case n when 1 then '${MARKER}' else 'x' || n end, 'token' from generate_series(1, 120) n;
  create table orders (id int primary key, customer_id int references customers (id), total int);
  insert into orders select n, 1 + n % 3, n from generate_series(1, 30) n;
  create table notes (body text); insert into notes select 'n' || n from generate_series(1, 70) n;`;

class Values implements Memory {
  readonly values = new Map<string, unknown>();
  get<T>(key: string, fallback: T): T { return (this.values.get(key) as T | undefined) ?? fallback; }
  async update(key: string, value: unknown) { if (value === undefined) this.values.delete(key); else this.values.set(key, JSON.parse(JSON.stringify(value))); }
}
class Safe implements Secrets {
  readonly values = new Map<string, string>();
  async get(key: string) { return this.values.get(key); }
  async store(key: string, value: string) { this.values.set(key, value); }
  async delete(key: string) { this.values.delete(key); }
}

const url = (database: string, port = server.port) => `postgresql://postgres:${server.password}@127.0.0.1:${port}/${database}`;

function setUp(project = new Values()) {
  const everywhere = new Values();
  const secrets = new Safe();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "blacksite-activity-"));
  const opened: Login[] = [];
  const files: Record<string, string> = {};
  const host: ServiceHost & { env: { file: string; text: string }[]; drafted: string } = {
    env: [], drafted: "",
    envFiles: async () => host.env,
    readFile: async () => { throw new Error("no such file"); },
    saveFile: async (name, text) => { files[name] = text; return true; },
    draft: async (_question, schema) => { host.drafted = schema; return { sql: "select 1", note: "" }; },
    ask: async () => undefined,
  };
  const store = new ConnectionStore(everywhere, project, secrets);
  const service = new DatabaseService(store, new ActivityLog(directory), host, (endpoint, password, login) => {
    opened.push(login);
    return new DatabaseClient(server.process, endpoint, password, login);
  });
  const saved = (): string => JSON.stringify([...everywhere.values, ...project.values]) + fs.readdirSync(directory).map((file) => fs.readFileSync(path.join(directory, file), "utf8")).join("");
  return { service, store, host, secrets, files, opened, saved, project };
}

const connectTo = async (at: ReturnType<typeof setUp>, database: string) =>
  (await at.service.connect({ source: { from: "text", text: url(database) }, name: "shop", environment: "development" })).id;

describe("the user's side", () => {
  const at = setUp();
  let id = "";
  let customers: TableDetail;
  beforeAll(async () => {
    id = await connectTo(at, await makeDatabase(SCHEMA));
    customers = await at.service.detail({ id, as: "owner", table: { schema: "public", name: "customers" }, opened: true });
  });
  afterAll(() => at.service.dispose());
  const page = (request: object, table = "customers") => at.service.rows({ id, as: "owner", table: { schema: "public", name: table }, request: { filters: [], limit: 50, ...request } });

  it("goes from a connection string to rows", async () => {
    expect((await at.service.tables({ id, as: "owner" })).map((table) => table.name)).toEqual(["customers", "notes", "orders"]);
    expect(customers.primaryKey).toEqual(["id"]);
    const first = await page({});
    expect(first).toMatchObject({ more: true });
    expect(first.result.columns.map((column) => column.name)).toEqual(["id", "name", "email", "api_token"]);
    expect(first.result.rows[0]![1]).toBe("Customer 1");
    const last = await page({ after: { keys: first.keys[49]! }, limit: 80 });
    expect(last).toMatchObject({ more: false });
    expect(last.result.rows).toHaveLength(70);
  });

  it("pages a table without a key by counting", async () => {
    const first = await page({}, "notes");
    expect(first.keys).toEqual([]);
    expect((await page({ after: { skip: 50 } }, "notes")).result.rows).toHaveLength(20);
  });

  it("counts, follows a link and reads one row", async () => {
    expect(await at.service.count({ id, as: "owner", table: { schema: "public", name: "orders" }, filters: [{ column: "customer_id", operator: "is", value: "1" }] })).toEqual({ rows: 10, exact: true });
    const row = await at.service.row({ id, as: "owner", table: { schema: "public", name: "customers" }, match: [{ column: "id", value: "1" }] });
    expect(row.rows[0]).toContain(MARKER);
  });

  it("runs a query and remembers it", async () => {
    await at.service.query({ id, as: "owner", sql: `select name from customers where email = '${MARKER}'` });
    expect((await at.service.queries({ id })).recent[0]).toContain("select name");
    expect((await at.service.activity({ id }))[0]).toMatchObject({ who: "you", what: "select name from customers where email = ?", rows: 1, sql: true });
    expect((await at.service.activity({ id })).at(-1)).toMatchObject({ what: "Opened customers", sql: false });
    expect(await failure(at.service.query({ id, as: "owner", sql: "delete from orders" }))).toMatchObject({ kind: "statement" });
  });

  it("updates a saved query instead of adding another", async () => {
    const first = await at.service.saveQuery({ id, query: { name: "Names", sql: "select name from customers" } });
    await at.service.saveQuery({ id, query: { id: first.id, name: "Names", sql: "select distinct name from customers" } });
    expect((await at.service.queries({ id })).saved).toMatchObject([{ id: first.id, sql: "select distinct name from customers", by: "you" }]);
    await at.service.deleteQuery({ id, query: first.id });
    expect((await at.service.queries({ id })).saved).toEqual([]);
  });

  it("saves every matching row to a file, not one page", async () => {
    await expect(at.service.saveFile({ id, as: "owner", name: "customers", from: { table: { schema: "public", name: "customers" }, filters: [] } })).resolves.toEqual({ rows: 120, more: false });
    const lines = at.files["customers.csv"]!.trim().split("\r\n");
    expect(lines[0]).toBe("id,name,email,api_token");
    expect(lines).toHaveLength(121);
  });

  it("gives a model names and types, never rows", async () => {
    await at.service.draft({ id, question: "who buys most?", sql: "" });
    expect(at.host.drafted).toContain("customers(id integer, name text");
    expect(at.host.drafted).not.toContain(MARKER);
  });

  it("finds a database in the project, and keeps its password to itself", async () => {
    at.host.env = [{ file: ".env", text: `DATABASE_URL="${url("postgres")}"\nREDIS_URL=redis://x` }];
    const found = await at.service.found();
    expect(found).toMatchObject([{ file: ".env", variable: "DATABASE_URL", database: "postgres", user: "postgres" }]);
    expect(JSON.stringify(found)).not.toContain(server.password);
    const second = await at.service.connect({ source: { from: "env", file: ".env", variable: "DATABASE_URL" }, name: "shop", environment: "staging" });
    expect((await at.service.state()).connections.map((entry) => entry.name)).toEqual(["shop 2", "shop"]);
    await at.service.forget({ id: second.id });
  });

  it("never sends a saved password anywhere else", async () => {
    const saved = at.store.get(id)!;
    await at.store.save({ ...saved, endpoint: { ...saved.endpoint, host: "localhost" } });
    const again = new DatabaseService(at.store, new ActivityLog(os.tmpdir()), at.host, () => { throw new Error("opened"); });
    expect(await failure(again.tables({ id, as: "owner" }))).toMatchObject({ kind: "password" });
    await at.store.save(saved);
  });

  it("does not save a connection that did not work", async () => {
    await failure(at.service.connect({ source: { from: "text", text: url("postgres").replace(server.password, "wrong") }, name: "bad", environment: "development" }));
    expect((await at.service.state()).connections).toHaveLength(1);
  });
});

describe("the agent's side", () => {
  const at = setUp();
  let id = "";
  let database = "";
  const ACCESS = [{ schema: "public", name: "customers", columns: ["id", "name"] }, { schema: "public", name: "orders", columns: ["id", "customer_id", "total"] }];
  beforeAll(async () => { database = await makeDatabase(SCHEMA); id = await connectTo(at, database); });
  afterAll(() => at.service.dispose());
  const shop = () => at.service.agent.find("shop");

  it("is told of nothing until it is invited", async () => {
    expect(at.service.agent.connections()).toEqual([]);
    expect(await failure(at.service.agentHere({ id, allowed: true }))).toMatchObject({ kind: "refused" });
    expect(() => at.service.agent.find("shop")).toThrow(/No database is shared/);
  });

  it("gets a login of its own", async () => {
    expect(await at.service.access({ id })).toMatchObject({ canCreate: true, user: "postgres" });
    expect(await at.service.applyAccess({ id, access: ACCESS, everyRow: [] })).toEqual({ ok: true });
    expect((await at.service.state()).connections[0]).toMatchObject({ agentHere: true, agentReads: "always", agent: { readable: 2, tables: 3 } });
    expect(JSON.stringify(await at.service.state())).not.toMatch(/password|"access"/i);
  });

  it("answers a question that needs a join, and sees only what was ticked", async () => {
    at.opened.length = 0;
    expect((await at.service.agent.tables(shop())).map((table) => table.name)).toEqual(["customers", "orders"]);
    expect((await at.service.agent.table(shop(), "public", "customers"))!.columns.map((column) => column.name)).toEqual(["id", "name"]);
    expect(await at.service.agent.table(shop(), "public", "notes")).toBeUndefined();
    const result = await at.service.agent.query(shop(), { sql: "select c.name, sum(o.total)::int as total from customers c join orders o on o.customer_id = c.id group by 1 order by 2 desc limit $1", params: [1], chat: "Who buys most?", saveAs: "Best customer" });
    expect(result.rows).toEqual([["Customer 1", 165]]);
    expect((await at.service.queries({ id })).saved).toMatchObject([{ name: "Best customer", by: "agent" }]);
    expect(await failure(at.service.agent.query(shop(), { sql: "select email from customers" }))).toMatchObject({ kind: "permission" });
    // Nothing the agent can ask for opens the user's login.
    expect(new Set(at.opened)).toEqual(new Set(["agent"]));
    expect((await at.service.activity({ id })).slice(0, 2)).toMatchObject([{ who: "agent", refused: true, problem: "permission denied for table customers" }, { who: "agent", rows: 1, chat: "Who buys most?" }]);
  });

  it("finds its way with its tools, and corrects itself from what Postgres says", async () => {
    const tools = new AgentDatabaseTools(at.service.agent);
    const call = { chat: "chat", title: "Who buys most?", toolCallId: "t1" };
    expect(await tools.dispatch("list", {}, call)).toMatchObject({ connections: [{ name: "shop", access: "read only", sharedTables: 2, savedQueries: [{ name: "Best customer" }] }] });
    expect(await tools.dispatch("schema", {}, call)).toMatchObject({ ok: true, tables: [{ name: "customers" }, { name: "orders" }] });
    expect(await tools.dispatch("schema", { search: "ord" }, call)).toMatchObject({ tables: [{ name: "orders" }] });
    const described = await tools.dispatch("schema", { table: "public.customers" }, call);
    expect(described).toMatchObject({ table: "customers", primaryKey: ["id"], referencedBy: ["orders(customer_id) -> id"], notShared: expect.stringContaining("2 more columns are not shared") });
    expect(JSON.stringify(described)).not.toMatch(/"email"|"api_token"/);
    expect(await tools.dispatch("schema", { table: "orders" }, call)).toMatchObject({ foreignKeys: ["customer_id -> customers(id)"] });
    expect(await tools.dispatch("schema", { table: "notes" }, call)).toMatchObject({ ok: false, error: expect.stringContaining("is shared with you") });
    expect(await tools.dispatch("query", { sql: "select nmae from customers" }, call)).toMatchObject({ ok: false, code: "42703", error: expect.stringContaining("nmae"), position: 8 });
    expect(await tools.dispatch("query", { sql: "select * from customers" }, call)).toMatchObject({ ok: false, code: "42501" });
    expect(await tools.dispatch("query", { sql: "delete from orders" }, call)).toMatchObject({ ok: false });
    const result = await tools.dispatch("query", { sql: "select id, name from customers where id <= $1 order by id", params: [3], max_rows: 2 }, call);
    expect(result).toMatchObject({ ok: true, rowCount: 2, columns: ["id integer", "name text"], rows: [[1, "Customer 1"], [2, "Customer 2"]], more: expect.stringContaining("first 2 rows") });
    // The user can open exactly what was run.
    const live = tools.live("t1")!;
    expect(live).toMatchObject({ connection: id, sql: "select id, name from customers where id <= 3 order by id" });
    expect((await at.service.query({ id, as: "owner", sql: live.sql })).rows).toHaveLength(3);
  });

  it("can be looked through by the user", async () => {
    expect((await at.service.tables({ id, as: "agent" })).map((table) => table.name)).toEqual(["customers", "orders"]);
    expect((await at.service.rows({ id, as: "agent", table: { schema: "public", name: "customers" }, request: { filters: [], limit: 5 } })).result.columns.map((column) => column.name)).toEqual(["id", "name"]);
  });

  it("asks once a chat where that is chosen", async () => {
    await at.service.update({ id, agentReads: "ask" });
    expect(at.service.agent.needsApproval(shop(), "chat 1")).toBe(true);
    at.service.agent.allow(shop(), "chat 1");
    expect(at.service.agent.needsApproval(shop(), "chat 1")).toBe(false);
    expect(at.service.agent.needsApproval(shop(), "chat 2")).toBe(true);
  });

  it("has no access from another project", async () => {
    const elsewhere = new DatabaseService(new ConnectionStore((at.store as unknown as { _everywhere: Values })._everywhere, new Values(), at.secrets), new ActivityLog(os.tmpdir()), at.host, () => { throw new Error("opened"); });
    expect((await elsewhere.state()).connections).toMatchObject([{ here: false, agentHere: false }]);
    expect(elsewhere.agent.connections()).toEqual([]);
  });

  it("stops being used as soon as the role can do more", async () => {
    const role = at.store.get(id)!.agent!.role!;
    await asAdmin(database, `grant insert on orders to ${role}`);
    (at.service as unknown as { _close(id: string): void })._close(id);
    expect(await failure(at.service.agent.query(shop(), { sql: "select 1" }))).toMatchObject({ kind: "refused", message: expect.stringContaining("change data in public.orders") });
    expect(await at.service.applyAccess({ id, access: ACCESS, everyRow: [] })).toEqual({ ok: true });
    expect((await at.service.agent.query(shop(), { sql: "select 1" })).rows).toEqual([[1]]);
  });

  it("stops at columns everyone can read, and goes on when told to", async () => {
    await asAdmin(database, "grant select on notes to public");
    const refused = await at.service.applyAccess({ id, access: ACCESS, everyRow: [] });
    expect(refused).toEqual({ ok: false, reason: "open", columns: [{ schema: "public", name: "notes", columns: ["body"] }], fix: "revoke select on \"public\".\"notes\" from public;" });
    expect(at.service.agent.connections()).toEqual([]);
    expect(await at.service.applyAccess({ id, access: ACCESS, everyRow: [], acceptOpen: true })).toEqual({ ok: true });
    await asAdmin(database, "revoke select on notes from public");
  });

  it("will not take an administrator's login", async () => {
    expect(await at.service.agentLogin({ id, user: "postgres", password: server.password })).toMatchObject({ ok: false, reason: "refused", problems: [expect.stringMatching(/administrator/)] });
  });

  it("leaves no password, and no value from a row, in anything that is saved", async () => {
    await at.service.agent.query(shop(), { sql: `select name from customers where name <> '${MARKER}'` }).catch(() => undefined);
    const saved = at.saved();
    expect(saved).toContain("select name from customers");
    expect(saved).not.toContain(MARKER);
    expect(saved).not.toContain("Customer 1");
    for (const secret of at.secrets.values.values()) expect(saved).not.toContain((JSON.parse(secret) as { password: string }).password);
    expect(at.secrets.values.size).toBe(2);
  });

  it("is taken out again completely", async () => {
    const role = at.store.get(id)!.agent!.role!;
    expect(await at.service.removeAgent({ id })).toEqual({});
    expect(await asAdmin(database, `select 1 from pg_roles where rolname = '${role}'`)).toEqual([]);
    expect(at.service.agent.connections()).toEqual([]);
    expect(at.secrets.values.size).toBe(1);
    await at.service.forget({ id });
    expect(at.secrets.values.size).toBe(0);
    expect(at.saved()).not.toContain("shop");
  });
});

it("makes no login that a server will not let in, and leaves none behind", async () => {
  const at = setUp();
  const database = await makeDatabase(SCHEMA);
  await asAdmin(database, "create role cannot_create login password 'cannot-create-password'; grant select on all tables in schema public to cannot_create");
  const { id } = await at.service.connect({ source: { from: "text", text: url(database).replace(`postgres:${server.password}`, "cannot_create:cannot-create-password") }, name: "limited", environment: "production" });
  expect(await at.service.access({ id })).toMatchObject({ canCreate: false });
  expect(await at.service.applyAccess({ id, access: [{ schema: "public", name: "orders", columns: ["id"] }], everyRow: [] })).toMatchObject({ ok: false, reason: "refused" });
  const script = await at.service.script({ id, access: [{ schema: "public", name: "orders", columns: ["id"] }], everyRow: [] });
  expect(script).toContain("grant select (\"id\") on \"public\".\"orders\" to \"blacksite_agent\"");
  // The same login serves as the agent's, because it can only read.
  expect(await at.service.agentLogin({ id, user: "cannot_create", password: "cannot-create-password" })).toEqual({ ok: true });
  expect((await at.service.agent.query(at.service.agent.find(undefined), { sql: "select count(*)::int from orders" })).rows).toEqual([[30]]);
  at.service.dispose();
});
