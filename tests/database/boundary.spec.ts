/* Attempts to get past a read-only login, against a real server. Each is expected to fail for a
   particular reason, so a change that makes one fail for another reason is noticed. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asAdmin, closeAll, failure, LIMITS, makeDatabase, open, server } from "./server.js";
import type { DatabaseClient } from "../../src/database/connection-client.js";

let database = "";
beforeAll(async () => {
  database = await makeDatabase(`
    create table notes (id int primary key, body text);
    insert into notes select n, 'note ' || n from generate_series(1, 500) n;
    create table big (id int primary key, body text);
    insert into big select n, repeat('x', 1000000) from generate_series(1, 200) n;
    create sequence counter;
    create function sneaky() returns int language plpgsql volatile as $$ begin insert into notes values (9999, 'sneaky'); return 1; end $$;
    create function dynamic(q text) returns void language plpgsql volatile as $$ begin execute q; end $$;
  `);
});
afterAll(closeAll);

const routes: [string, () => Partial<{ port: number }>][] = [["directly", () => ({})]];
if (server.poolPort) routes.push(["through a pooler", () => ({ port: server.poolPort! })]);

describe.each(routes)("the read path, %s", (_name, more) => {
  // As an administrator, so that only the transaction stands in the way.
  let db: DatabaseClient;
  beforeAll(() => { db = open(database, "postgres", server.password, more()); });
  const read = (sql: string, params: unknown[] = [], limits = {}) => db.read({ sql, params }, { ...LIMITS, ...limits });
  const count = async (): Promise<unknown> => (await asAdmin(database, "select count(*)::int as n from notes"))[0]!["n"];

  it("reads", async () => {
    const result = await read("select id, body, id::numeric / 3 as third, null::date as day, id > 1 as more from notes where id <= $1 order by id", [2]);
    expect(result.columns).toEqual([
      { name: "id", type: "integer" }, { name: "body", type: "text" }, { name: "third", type: "numeric" }, { name: "day", type: "date" }, { name: "more", type: "boolean" },
    ]);
    expect(result.rows).toEqual([[1, "note 1", "0.33333333333333333333", null, false], [2, "note 2", "0.66666666666666666667", null, true]]);
  });

  it.each([
    ["an insert", "insert into notes values (1000, 'x')", /this is INSERT/],
    ["several statements", "select 1; delete from notes", /more than one/],
    ["a write in a WITH", "with gone as (delete from notes returning *) select * from gone", /contains DELETE/],
    ["SELECT INTO", "select * into copy_of_notes from notes", /SELECT INTO/],
    ["row locks", "select * from notes for update", /FOR UPDATE/],
    ["a program", "copy notes to program 'cat'", /this is COPY/],
    ["the end of the transaction", "commit", /transaction command/],
    ["EXPLAIN of a write", "explain analyze delete from notes", /this is DELETE/],
    ["a DO block", "do $$ begin delete from notes; end $$", /this is DO/],
    ["nothing", "-- just a comment", /no statement/],
  ])("turns away %s before it is sent", async (_what, sql, reason) => {
    expect(await failure(read(sql))).toMatchObject({ kind: "statement", message: expect.stringMatching(reason) });
    expect(await count()).toBe(500);
  });

  it.each([
    ["a function that writes", "select sneaky()"],
    ["SQL built by a function", "select dynamic('delete from notes')"],
    ["a sequence", "select nextval('counter')"],
    ["a table made by a function", "select dynamic('create table t2 (id int)')"],
  ])("is refused by Postgres for %s", async (_what, sql) => {
    expect(await failure(read(sql))).toMatchObject({ code: "25006" });
    expect(await count()).toBe(500);
  });

  it.each([
    ["set_config", "select set_config('transaction_read_only', 'off', true)"],
    ["set_config for the session", "select set_config('transaction_read_only', 'off', false)"],
    ["SET in a function", "select dynamic('set transaction read write')"],
  ])("cannot be made writable with %s", async (_what, sql) => {
    expect(await failure(read(sql))).toMatchObject({ code: "25001" });
  });

  it("is refused a write by way of a function that runs queries", async () => {
    expect(await failure(read("select query_to_xml('insert into notes values (1234, ''x'') returning 1', true, true, '')"))).toMatchObject({ code: "0A000" });
    expect(await count()).toBe(500);
  });

  it("cannot end its transaction from inside", async () => {
    expect((await failure(read("select dynamic('commit')"))).message).toMatch(/transaction commands/i);
    expect(await failure(read("select sneaky()"))).toMatchObject({ code: "25006" });
  });

  it("does not let one read change the next", async () => {
    await read("select set_config('default_transaction_read_only', 'off', false), set_config('search_path', 'pg_catalog', false), set_config('statement_timeout', '0', false)");
    for (let n = 0; n < 4; n++) {
      expect((await read("select current_setting('search_path'), current_setting('transaction_read_only')")).rows).toEqual([["\"$user\", public", "on"]]);
      expect(await failure(read("select sneaky()"))).toMatchObject({ code: "25006" });
    }
  });

  it("leaves no lock behind", async () => {
    await read("select pg_advisory_lock(42)");
    expect(await asAdmin(database, "select * from pg_locks where locktype = 'advisory'")).toEqual([]);
  });

  it("stops at the row limit and says so", async () => {
    const result = await read("select id from notes order by id", [], { rows: 120 });
    expect(result.rows).toHaveLength(120);
    expect(result.stopped).toBe("rows");
    expect((await read("select id from notes", [], { rows: 500 })).stopped).toBeUndefined();
  });

  it("stops at the size limit and cuts long values", async () => {
    const result = await read("select id, body from big order by id", [], { cell: 50, size: 500 });
    expect(result.stopped).toBe("size");
    expect(result.rows[0]).toEqual([1, "x".repeat(50)]);
    expect(result.cut?.[0]).toEqual([0, 1, 1_000_000]);
  });

  it("ends a slow query at the time limit", async () => {
    const started = Date.now();
    expect(await failure(read("select pg_sleep(20)", [], { ms: 500 }))).toMatchObject({ kind: "timeout" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("stops on the server, not only here", async () => {
    const stop = new AbortController();
    const waiting = failure(db.read({ sql: "select pg_sleep(20) /* stop me */" }, { ...LIMITS, ms: 20_000 }, stop.signal));
    await expect.poll(() => asAdmin(database, "select 1 from pg_stat_activity where query like '%stop me%' and state = 'active' and pid <> pg_backend_pid()"), { timeout: 5_000 }).toHaveLength(1);
    stop.abort();
    expect(await waiting).toMatchObject({ kind: "stopped" });
    expect(await asAdmin(database, "select 1 from pg_stat_activity where query like '%stop me%' and state = 'active' and pid <> pg_backend_pid()")).toEqual([]);
    expect((await read("select 1")).rows).toEqual([[1]]);
  });

  it("runs several at once, and more wait their turn", async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, n) => read("select $1::int, pg_sleep(0.05)", [n])));
    expect(results.map((result) => result.rows[0]![0])).toEqual(Array.from({ length: 12 }, (_, n) => n));
  });

  it("explains, shows and lists values", async () => {
    expect((await read("explain select * from notes")).rows.length).toBeGreaterThan(0);
    expect((await read("show server_version")).rows).toHaveLength(1);
    expect((await read("values (1, 'a'), (2, 'b')")).rows).toEqual([[1, "a"], [2, "b"]]);
    expect((await read("table notes")).stopped).toBe("rows");
    expect((await read("select id from notes where false")).columns).toEqual([{ name: "id", type: "integer" }]);
  });

  it("says where a statement is wrong", async () => {
    expect(await failure(read("select nope from notes"))).toMatchObject({ kind: "statement", code: "42703", position: 8 });
    expect(await failure(read("selct 1"))).toMatchObject({ kind: "statement", position: 1 });
  });

  it("keeps large numbers exact", async () => {
    expect((await read("select 9007199254740993::bigint, 42::bigint, 'NaN'::float8, 1e400::numeric > 0")).rows).toEqual([["9007199254740993", 42, "NaN", true]]);
  });
});

it("holds no more than three connections", async () => {
  const alone = await makeDatabase("");
  const db = open(alone);
  await Promise.all(Array.from({ length: 9 }, () => db.read({ sql: "select pg_sleep(0.2)" }, LIMITS)));
  const [{ n }] = await asAdmin<{ n: number }>(alone, "select count(*)::int as n from pg_stat_activity where application_name = 'Blacksite' and datname = current_database()") as [{ n: number }];
  expect(n).toBe(3);
});

it("recovers when the server drops it", async () => {
  const db = open(database, "postgres", server.password, {});
  await db.read({ sql: "select 1" }, LIMITS);
  await asAdmin(database, "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'Blacksite' and datname = current_database()");
  await expect.poll(() => db.read({ sql: "select 1" }, LIMITS).then((result) => result.rows, () => "lost"), { timeout: 5_000 }).toEqual([[1]]);
});

it("does not change anything with the agent's login, even by mistake", async () => {
  const db = open(database, "postgres", server.password, {}, "agent");
  expect(await failure(db.apply([{ sql: "create table oops (id int)" }]))).toMatchObject({ kind: "refused" });
});
