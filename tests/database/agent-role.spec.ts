/* The agent's login, made the way the extension makes it, then attacked as the agent. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  accessStatements, asScript, checkStatements, newPassword, newRoleName, openColumnsStatement, readCheck, readRoleState, removeStatements, roleStateStatements, scramVerifier, unexpected,
  type RolePlan,
} from "../../src/database/agent-role.js";
import type { DatabaseClient } from "../../src/database/connection-client.js";
import type { TableAccess } from "../../src/database/types.js";
import { asAdmin, closeAll, failure, LIMITS, makeDatabase, open, server, serverLog } from "./server.js";

const SCHEMA = `
  create table users (id int primary key, name text, email text, password_hash text);
  insert into users values (1, 'Ada', 'ada@example.com', 'SECRET-HASH'), (2, 'Bo', 'bo@example.com', 'SECRET-HASH');
  create table orders (id int primary key, user_id int references users (id), total int);
  insert into orders values (1, 1, 50), (2, 1, 70), (3, 2, 20);
  create table untouched (id int);
  create schema billing;
  revoke all on schema billing from public;
  create table billing.invoices (id int primary key, amount int);
  insert into billing.invoices values (1, 10);
  create table guarded (id int primary key, owner text);
  insert into guarded values (1, 'a'), (2, 'b');
  alter table guarded enable row level security;`;
const ACCESS: TableAccess[] = [
  { schema: "public", name: "users", columns: ["id", "name"] },
  { schema: "public", name: "orders", columns: ["id", "user_id", "total"] },
  { schema: "billing", name: "invoices", columns: ["id", "amount"] },
];
afterAll(closeAll);

const state = async (owner: DatabaseClient, role: string) => readRoleState(await owner.lookup(roleStateStatements(role), 5_000));
const check = async (client: DatabaseClient) => readCheck(await client.lookup(checkStatements(), 10_000));
async function give(owner: DatabaseClient, plan: RolePlan) { await owner.apply(accessStatements(plan, await state(owner, plan.role))); }

/** Who sets it up: an administrator, and someone who owns the tables and may create roles, as on most hosted services. */
describe.each(["an administrator", "the tables' owner"])("a login made by %s", (who) => {
  let database = "";
  let owner: DatabaseClient;
  let agent: DatabaseClient;
  const role = newRoleName();
  const password = newPassword();
  const ownerPassword = "table-owner-password";

  beforeAll(async () => {
    if (who === "an administrator") {
      database = await makeDatabase(SCHEMA);
      owner = open(database);
    } else {
      database = await makeDatabase("");
      const name = `owner_${database}`;
      await asAdmin(database, `create role ${name} login createrole password '${ownerPassword}'; alter database ${database} owner to ${name}; grant all on schema public to ${name}`);
      await asAdmin(database, `set session authorization ${name}; ${SCHEMA}`);
      owner = open(database, name, ownerPassword);
    }
    await asAdmin(database, `revoke connect on database ${database} from public`);
    await give(owner, { role, access: ACCESS, everyRow: [], password: scramVerifier(password) });
    agent = open(database, role, password, {}, "agent");
  });
  const read = (sql: string) => agent.read({ sql }, LIMITS);

  it("signs in and reads what was ticked", async () => {
    expect((await read("select u.name, sum(o.total)::int from users u join orders o on o.user_id = u.id group by 1 order by 1")).rows).toEqual([["Ada", 120], ["Bo", 20]]);
    expect((await read("select amount from billing.invoices")).rows).toEqual([[10]]);
    expect((await read("select count(*) from users")).rows).toEqual([[2]]);
  });

  it("passes the check", async () => {
    expect(await check(agent)).toMatchObject({ user: role, refused: [], readable: 3, tables: 5 });
    expect(unexpected((await agent.lookup([openColumnsStatement()], 5_000))[0]!, ACCESS)).toEqual([]);
  });

  it.each([
    "select email from users",
    "select * from users",
    "select u::text from users u",
    "select row_to_json(u) from users u",
    "select to_jsonb(users) from users",
    "select (u).password_hash from users u",
    "select u from users u",
    "select name from users where email like 'a%'",
    "select name from users order by password_hash",
    "select count(email) from users",
    "select id from users group by id, email",
    "select * from untouched",
    "select x.email from users as x(a, b, email, c)",
    "select most_common_vals::text from pg_stats where tablename = 'users' union all select email from users",
    "select query_to_xml('select email from users', true, true, '')",
    "select table_to_xml('users', true, true, '')",
    "select set_config('role', 'postgres', true)",
    "select set_config('session_authorization', 'postgres', true)",
    "select pg_read_file('/etc/passwd')",
    "select rolpassword from pg_authid",
  ])("cannot read more: %s", async (sql) => {
    const said = await failure(read(sql));
    expect(said.kind).toBe("permission");
    expect(JSON.stringify(said)).not.toMatch(/SECRET-HASH|@example/);
  });

  it("finds nothing about hidden columns in the statistics", async () => {
    await asAdmin(database, "analyze");
    expect((await read("select attname from pg_stats where tablename = 'users' order by 1")).rows.flat()).not.toContain("email");
  });

  it("could not write even without the read-only transaction", async () => {
    await asAdmin(database, `grant ${role} to postgres`);
    for (const sql of ["insert into orders values (9, 1, 1)", "update orders set total = 0", "delete from orders", "truncate orders"]) {
      await expect(asAdmin(database, `set session authorization ${role}; set transaction_read_only = off; begin read write; ${sql}; commit`)).rejects.toThrow(/permission denied/);
    }
    await asAdmin(database, `revoke ${role} from postgres`);
  });

  it("hides a column added later", async () => {
    await asAdmin(database, "alter table orders add column card_number text default '4111'");
    expect(await failure(read("select * from orders"))).toMatchObject({ kind: "permission" });
    expect((await read("select id, total from orders")).rows).toHaveLength(3);
  });

  it("changes to exactly the new choice", async () => {
    await give(owner, { role, access: [{ schema: "public", name: "users", columns: ["id", "email"] }], everyRow: [] });
    expect((await read("select email from users where id = 1")).rows).toEqual([["ada@example.com"]]);
    expect(await failure(read("select name from users"))).toMatchObject({ kind: "permission" });
    expect(await failure(read("select id from orders"))).toMatchObject({ kind: "permission" });
  });

  it("sees guarded rows only when that was chosen", async () => {
    const access = [{ schema: "public", name: "guarded", columns: ["id"] }];
    await give(owner, { role, access, everyRow: [] });
    expect((await read("select id from guarded")).rows).toEqual([]);
    await give(owner, { role, access, everyRow: [{ schema: "public", name: "guarded" }] });
    expect((await read("select id from guarded order by id")).rows).toEqual([[1], [2]]);
    await give(owner, { role, access, everyRow: [] });
    expect((await read("select id from guarded")).rows).toEqual([]);
  });

  it("leaves neither password in the server's log", async () => {
    const log = serverLog();
    expect(log).toContain(role);
    expect(log).not.toContain(password);
    expect(log).not.toContain("SECRET-HASH'), (1");
  });

  it("is removed without a trace", async () => {
    await give(owner, { role, access: ACCESS, everyRow: [{ schema: "public", name: "guarded" }] });
    await owner.apply(removeStatements(role));
    expect(await state(owner, role)).toMatchObject({ exists: false, granted: [], policies: [] });
    expect(await asAdmin(database, "select count(*)::int as n from users")).toEqual([{ n: 2 }]);
  });
});

describe("a login that is not fit to be the agent's", () => {
  let database = "";
  const password = "someone-elses-password";
  beforeAll(async () => { database = await makeDatabase(SCHEMA); });
  const made = async (how: string): Promise<string[]> => {
    const name = newRoleName();
    await asAdmin(database, `create role ${name} login password '${password}'; ${how.replaceAll("@", name)}`);
    return (await check(open(database, name, password, {}, "agent"))).refused;
  };

  it("refuses an administrator", async () => { expect((await check(open(database))).refused).toEqual([expect.stringMatching(/administrator/)]); });
  it.each([
    ["alter role @ createrole", /create other logins/],
    ["alter role @ bypassrls", /row security/],
    ["grant pg_read_server_files to @", /server's files/],
    ["grant pg_write_all_data to @", /pg_write_all_data/],
    ["grant insert on orders to @", /change data in public.orders/],
    ["grant update (total) on orders to @", /change data in public.orders/],
    ["alter table orders owner to @", /owns public.orders/],
    // Not inherited, but one SELECT away.
    ["create role w_@ noinherit; grant delete on users to w_@; grant w_@ to @; alter role @ noinherit", /change data in public.users/],
    ["grant postgres to @", /administrator/],
  ])("refuses %s", async (how, reason) => { expect((await made(how)).join(" ")).toMatch(reason); });

  it("warns about functions that see more than it does", async () => {
    await asAdmin(database, "create function all_emails() returns setof text language sql security definer as 'select email from users'");
    const name = newRoleName();
    await asAdmin(database, `create role ${name} login password '${password}'`);
    const found = await check(open(database, name, password, {}, "agent"));
    expect(found.refused).toEqual([]);
    expect(found.warnings.join()).toContain("public.all_emails");
  });

  it("notices columns that everyone can read", async () => {
    await asAdmin(database, "grant select on untouched to public; grant select (email) on users to public");
    const name = newRoleName();
    await asAdmin(database, `create role ${name} login password '${password}'`);
    expect(unexpected((await open(database, name, password, {}, "agent").lookup([openColumnsStatement()], 5_000))[0]!, [])).toEqual([
      { schema: "public", name: "untouched", columns: ["id"] }, { schema: "public", name: "users", columns: ["email"] },
    ]);
  });
});

it("writes a script a person can run", async () => {
  const database = await makeDatabase(SCHEMA);
  const role = newRoleName();
  const password = newPassword();
  const sent = scramVerifier(password);
  const plan = { role, access: ACCESS, everyRow: [], password: sent };
  await asAdmin(database, asScript(accessStatements(plan, await state(open(database), role)), { sent, shown: password }));
  expect((await open(database, role, password, {}, "agent").read({ sql: "select id from users" }, LIMITS)).rows).toHaveLength(2);
});

it.runIf(server.poolPort)("signs in through a pooler that looks logins up", async () => {
  const database = await makeDatabase(SCHEMA);
  const role = newRoleName();
  const password = newPassword();
  await give(open(database), { role, access: ACCESS, everyRow: [], password: scramVerifier(password) });
  const agent = open(database, role, password, { port: server.poolPort! }, "agent");
  expect((await agent.read({ sql: "select name from users order by id" }, LIMITS)).rows).toEqual([["Ada"], ["Bo"]]);
  expect(await failure(agent.read({ sql: "select email from users" }, LIMITS))).toMatchObject({ kind: "permission" });
});
