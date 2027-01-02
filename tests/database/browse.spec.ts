import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detailStatements, readDetail, readTables, tablesStatement, type TableDetail } from "../../src/database/catalog.js";
import { countStatement, PREVIEW, rowsStatement, rowStatement, type RowFilter, type RowsRequest } from "../../src/database/rows.js";
import type { DatabaseClient } from "../../src/database/connection-client.js";
import { closeAll, makeDatabase, open } from "./server.js";

let db: DatabaseClient;
beforeAll(async () => {
  const database = await makeDatabase(`
    create type mood as enum ('calm', 'busy');
    create domain short_text as text check (length(value) < 50);
    create table customers (id bigint generated always as identity primary key, name text not null, mood mood, code char(4), tags text[], about jsonb, raw json, place point, joined timestamptz not null default now(), balance numeric(12,2), note short_text);
    comment on table customers is 'People who buy things';
    comment on column customers.mood is 'How they are';
    insert into customers (name, mood, code, tags, about, raw, place, joined, balance) select 'Customer ' || n, case when n % 3 = 0 then null when n % 2 = 0 then 'calm' else 'busy' end::mood, 'c' || (n % 7), array['a', 'b' || n], jsonb_build_object('n', n), '{"a": 1}', point(n, n), timestamptz '2026-01-01' + n * interval '1 hour 1 microsecond', n * 1.5 from generate_series(1, 230) n;
    create table orders (shop int, number int, customer bigint references customers (id), total numeric, primary key (shop, number));
    insert into orders select n % 3, n, n, n from generate_series(1, 100) n;
    create view busy as select id, name from customers where mood = 'busy';
    create schema "Odd Names";
    create table "Odd Names"."a ""quoted"" table" ("select" int primary key, "per cent %" text, "drop table x; --" text);
    insert into "Odd Names"."a ""quoted"" table" values (1, '100%', 'a_b'), (2, '100', 'a\\b'), (3, null, '');
    create table nothing (id int);
    create table loose (body text);
    insert into loose select repeat('y', 5000) from generate_series(1, 3);
    create table million (id int primary key, body text, n int not null);
    insert into million select n, 'row ' || n, n % 1000 from generate_series(1, 1000000) n;
    create index on million (n, id);
    analyze;
  `);
  db = open(database);
});
afterAll(closeAll);

const detail = async (name: string, schema = "public"): Promise<TableDetail> => readDetail(schema, name, await db.lookup(detailStatements(schema, name), 5_000))!;
async function page(table: TableDetail, request: Partial<RowsRequest> = {}) {
  const plan = rowsStatement(table, { filters: [], limit: 50, ...request });
  const [result] = await db.lookup([plan.statement], 5_000);
  return { ...result!, keys: result!.rows.map((row) => row.slice(0, plan.keys) as (string | null)[]), rows: result!.rows.map((row) => row.slice(plan.keys)), names: result!.columns.slice(plan.keys).map((column) => column.name) };
}
async function count(table: TableDetail, filters: RowFilter[]) { return (await db.lookup([countStatement(table, filters)], 5_000))[0]!.rows[0]![0]; }

describe("what is in a database", () => {
  it("lists tables with estimates, not counts", async () => {
    const tables = readTables((await db.lookup([tablesStatement()], 5_000))[0]!);
    expect(tables.map((table) => `${table.schema}.${table.name}`)).toEqual(["public.busy", "public.customers", "public.loose", "public.million", "public.nothing", "public.orders", "Odd Names.a \"quoted\" table"]);
    const named = (name: string) => tables.find((table) => table.name === name);
    expect(named("million")!.rows).toBeGreaterThan(900_000);
    expect(named("customers")).toMatchObject({ kind: "table", comment: "People who buy things", readable: true, rowSecurity: false });
    expect(named("busy")).toMatchObject({ kind: "view" });
    expect(named("busy")!.rows).toBeUndefined();
  });

  it("describes one", async () => {
    const customers = await detail("customers");
    expect(customers.primaryKey).toEqual(["id"]);
    expect(customers.columns.find((column) => column.name === "mood")).toMatchObject({ type: "mood", category: "E", nullable: true, comment: "How they are", values: ["calm", "busy"] });
    expect(customers.columns.find((column) => column.name === "id")).toMatchObject({ type: "bigint", generated: true, nullable: false });
    expect(customers.referencedBy).toEqual([{ name: "orders_customer_fkey", columns: ["customer"], schema: "public", table: "orders", references: ["id"] }]);
    expect((await detail("orders")).foreignKeys[0]).toMatchObject({ columns: ["customer"], table: "customers", references: ["id"] });
    expect((await detail("orders")).primaryKey).toEqual(["shop", "number"]);
    expect(await detail("nope")).toBeUndefined();
  });
});

describe("pages of rows", () => {
  const sorts: [string, RowsRequest["sort"]][] = [
    ["by key", undefined], ["by key, backwards", { column: "id", descending: true }], ["by a date", { column: "joined", descending: true }],
    ["by a name that can repeat", { column: "name", descending: false }], ["by a column with gaps", { column: "mood", descending: false }],
  ];
  it.each(sorts)("visit every row once, %s", async (_name, sort) => {
    const table = await detail("customers");
    const seen: unknown[] = [];
    let after: RowsRequest["after"];
    for (let turn = 0; turn < 10; turn++) {
      const result = await page(table, { ...(sort ? { sort } : {}), ...(after ? { after } : {}) });
      const rows = result.rows.slice(0, 50);
      seen.push(...rows.map((row) => row[0]));
      if (result.rows.length <= 50) break;
      after = result.keys[0]!.length ? { keys: result.keys[49]! } : { skip: seen.length };
    }
    expect(seen).toHaveLength(230);
    expect(new Set(seen).size).toBe(230);
  });

  it("uses every part of a key", async () => {
    const table = await detail("orders");
    const first = await page(table, { limit: 40 });
    const second = await page(table, { limit: 60, after: { keys: first.keys[39]! } });
    expect([...first.rows.slice(0, 40), ...second.rows]).toHaveLength(100);
  });

  it("is as quick far into a large table as at its start", async () => {
    const table = await detail("million");
    for (const sort of [undefined, { column: "n", descending: false }]) {
      const started = Date.now();
      const result = await page(table, { ...(sort ? { sort } : {}), after: { keys: sort ? ["900", "500000"] : ["900000"] } });
      expect(result.rows).toHaveLength(51);
      expect(Date.now() - started).toBeLessThan(500);
    }
  });

  it("stops counting", async () => {
    expect(await count(await detail("million"), [])).toBe(100_001);
    expect(await count(await detail("customers"), [])).toBe(230);
  });

  it("sends only the start of a long value, and the whole of it for one row", async () => {
    const loose = await page(await detail("loose"));
    expect(loose.rows.map((row) => String(row[0]).length)).toEqual([PREVIEW + 1, PREVIEW + 1, PREVIEW + 1]);
    const [row] = await db.lookup([rowStatement(await detail("orders"), [{ column: "shop", value: "1" }, { column: "number", value: "4" }])], 1_000);
    expect(row!.rows).toEqual([[1, 4, 4, "4"]]);
  });

  it("copes with any name", async () => {
    const table = await detail("a \"quoted\" table", "Odd Names");
    expect((await page(table)).names).toEqual(["select", "per cent %", "drop table x; --"]);
    expect((await page(table, { filters: [{ column: "drop table x; --", operator: "is", value: "'; drop table customers; --" }] })).rows).toEqual([]);
    expect(await count(table, [{ column: "per cent %", operator: "contains", value: "%" }])).toBe(1);
    expect(await count(table, [{ column: "drop table x; --", operator: "contains", value: "_" }])).toBe(1);
    expect(await count(table, [{ column: "drop table x; --", operator: "contains", value: "\\" }])).toBe(1);
  });
});

describe("filters", () => {
  it.each<[RowFilter, number]>([
    [{ column: "id", operator: "is", value: "7" }, 1],
    [{ column: "id", operator: ">", value: "200" }, 30],
    [{ column: "id", operator: "contains", value: "23" }, 4],
    [{ column: "name", operator: "starts with", value: "customer 22" }, 11],
    [{ column: "mood", operator: "is", value: "calm" }, 77],
    [{ column: "mood", operator: "is not", value: "calm" }, 153],
    [{ column: "mood", operator: "is null" }, 76],
    [{ column: "mood", operator: "is not null" }, 154],
    [{ column: "code", operator: "is", value: "c1" }, 33],
    [{ column: "joined", operator: "<", value: "2026-01-02" }, 23],
    [{ column: "balance", operator: "<=", value: "15" }, 10],
    [{ column: "about", operator: "contains", value: "\"n\": 12" }, 11],
    [{ column: "about", operator: "is", value: "{\"n\":5}" }, 1],
    [{ column: "raw", operator: "is", value: "{\"a\": 1}" }, 230],
    [{ column: "place", operator: "is", value: "(3,3)" }, 1],
    [{ column: "tags", operator: "contains", value: "b17" }, 11],
    [{ column: "note", operator: "is null" }, 230],
  ])("%o", async (filter, expected) => { expect(await count(await detail("customers"), [filter])).toBe(expected); });

  it("say when a value does not fit", async () => {
    await expect(count(await detail("customers"), [{ column: "id", operator: "is", value: "abc" }])).rejects.toThrow(/invalid input syntax for type bigint/);
    await expect(count(await detail("customers"), [{ column: "id\" or 1=1 --", operator: "is", value: "1" }])).rejects.toThrow(/no column/);
  });
});
