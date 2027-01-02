/** Blacksite's own store, as the Data page and the agent read it. */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DATA_PAGE_OPS } from "../../src/data/data-page-protocol.js";
import { DataPageService, type DataPageHost } from "../../src/data/data-page-service.js";
import { DataSurfaceProvider } from "../../src/data/data-surface-provider.js";
import { DatabaseManager, MIGRATIONS } from "../../src/data/database-manager.js";
import { ExactLocalVectorProvider } from "../../src/data/exact-local-vector-provider.js";
import { runMigrations } from "../../src/data/migration-runner.js";
import { openSqlDriver } from "../../src/data/sql-driver.js";
import { STORE_LABELS } from "../../src/data/store-labels.js";
import type { RowFilter } from "../../src/database/rows.js";

const main = (name: string) => ({ schema: "main", name });

describe("the store's migrations", () => {
  it.each(MIGRATIONS.map((migration) => [migration.version, migration.sql] as const))("has the same v%i in its .sql file", (version, sql) => {
    expect(sql.replace(/\r\n/g, "\n")).toBe(fs.readFileSync(path.resolve(`src/data/schema/v${version}.sql`), "utf8").replace(/\r\n/g, "\n"));
  });

  it("gives chats from before their titles, and keeps everything else", () => {
    const driver = openSqlDriver(":memory:");
    runMigrations(driver, MIGRATIONS.slice(0, 3));
    for (const id of ["a", "b", "c"]) driver.run("INSERT INTO core_agent_sessions (id) VALUES (?)", [id]);
    const say = (id: string, chat: string, at: number, role: string, content: string) => driver.run("INSERT INTO core_messages (id, session_id, turn_index, role, content) VALUES (?, ?, ?, ?, ?)", [id, chat, at, role, content]);
    say("1", "a", 1, "assistant", "Hello");
    say("2", "a", 2, "user", "  Fix the\nlogin page");
    say("3", "a", 3, "user", "Later");
    say("4", "b", 0, "user", "Context (app.ts):\nlong text");
    const result = runMigrations(driver, MIGRATIONS);
    expect(result.toVersion).toBe(4);
    expect(driver.all("SELECT id, title FROM core_agent_sessions ORDER BY id")).toEqual([{ id: "a", title: "Fix the login page" }, { id: "b", title: null }, { id: "c", title: null }]);
    expect(driver.get("SELECT count(*) AS n FROM core_messages")).toEqual({ n: 4 });
    expect(driver.all("SELECT name FROM sqlite_master WHERE name IN ('core_tool_events', 'core_retrieval_runs', 'v_recent_agent_activity')")).toEqual([]);
    driver.close();
  });
});

describe("the Data page's service", () => {
  let db: DatabaseManager;
  let service: DataPageService;
  let surface: DataSurfaceProvider;
  let allow: boolean;
  const files: Record<string, string> = {};
  let drafted = "";

  beforeEach(() => {
    db = new DatabaseManager(":memory:");
    db.open();
    surface = new DataSurfaceProvider(db, new ExactLocalVectorProvider(db));
    allow = false;
    let recent: string[] = [];
    const host: DataPageHost = {
      settings: () => ({ pageSize: 50, maxRows: 3, canDraft: true }), draft: async (_question, schema) => { drafted = schema; return { sql: "select 1", note: "" }; },
      saveFile: async (name, text) => { files[name] = text; return true; }, openFile: async () => undefined, confirm: async () => allow, attach: async () => undefined, recent: () => recent, setRecent: (next) => { recent = next; },
    };
    service = new DataPageService(db, surface, ":memory:", undefined, host);
    db.driver.run("INSERT INTO core_agent_sessions (id, title) VALUES ('s', 'A chat')");
    const contents = ["fifty % off", "fifty off", "under_score", "underXscore", "x".repeat(1_500)];
    contents.forEach((content, at) => db.driver.run("INSERT INTO core_messages (id, session_id, turn_index, role, content, stop_reason) VALUES (?, 's', ?, 'user', ?, ?)", [`m${at}`, at, content, at ? null : ""]));
  });
  afterEach(() => db.close());

  const ids = async (filter: RowFilter) => {
    const { result } = await service.rows({ table: main("core_messages"), request: { filters: [filter], limit: 50, sort: { column: "turn_index", descending: false } } });
    return result.rows.map((row) => row[0]);
  };

  it("has an operation for everything the page may ask", () => {
    for (const op of DATA_PAGE_OPS) expect(typeof service[op], op).toBe("function");
  });

  it("names every table it makes, in words", async () => {
    const tables = await service.tables();
    expect(tables.filter((table) => !table.label).map((table) => table.name)).toEqual([]);
    expect(Object.keys(STORE_LABELS).filter((name) => !tables.some((table) => table.name === name))).toEqual([]);
    expect(tables.find((table) => table.name === "core_messages")).toMatchObject({ label: "Messages", group: "Chats", rows: 5 });
  });

  it("filters by what was typed, whatever it contains", async () => {
    expect(await ids({ column: "content", operator: "contains", value: "%" })).toEqual(["m0"]);
    expect(await ids({ column: "content", operator: "starts with", value: "under_" })).toEqual(["m2"]);
    expect(await ids({ column: "turn_index", operator: ">=", value: "3" })).toEqual(["m3", "m4"]);
    expect(await ids({ column: "stop_reason", operator: "is", value: "" })).toEqual(["m0"]);
    expect(await ids({ column: "stop_reason", operator: "is null" })).toEqual(["m1", "m2", "m3", "m4"]);
    expect(await ids({ column: "stop_reason", operator: "is not", value: "" })).toEqual(["m1", "m2", "m3", "m4"]);
    expect(await ids({ column: "content", operator: "is", value: "x' OR '1'='1" })).toEqual([]);
    await expect(ids({ column: "content\" OR 1=1 --", operator: "is", value: "" })).rejects.toThrow("There is no column named");
  });

  it("compares a view's counts as numbers", async () => {
    db.driver.run("INSERT INTO core_documents (id, title) VALUES ('d', 'File')");
    for (let n = 0; n < 12; n++) db.driver.run("INSERT INTO core_chunks (id, document_id, content) VALUES (?, 'd', 'text')", [`c${n}`]);
    const rows = async (value: string) => (await service.rows({ table: main("v_documents_with_chunk_counts"), request: { filters: [{ column: "chunk_count", operator: ">", value }], limit: 5 } })).result.rows.length;
    expect([await rows("9"), await rows("12")]).toEqual([1, 0]);
  });

  it("pages, cuts long values, and gives the whole of one row", async () => {
    const request = { filters: [], limit: 2, sort: { column: "turn_index", descending: true } };
    const first = await service.rows({ table: main("core_messages"), request });
    expect(first.more).toBe(true);
    expect(first.result.rows.map((row) => row[0])).toEqual(["m4", "m3"]);
    expect(first.result.cut?.[0]?.slice(0, 2)).toEqual([0, 4]);
    expect(String(first.result.rows[0]![4])).toHaveLength(1_000);
    const second = await service.rows({ table: main("core_messages"), request: { ...request, after: { skip: 4 } } });
    expect([second.more, second.result.rows.length]).toEqual([false, 1]);
    const whole = await service.row({ table: main("core_messages"), match: [{ column: "id", value: "m4" }] });
    expect(String(whole.rows[0]![4])).toHaveLength(1_500);
  });

  it("links a message to its chat, both ways, and leaves out a column that never meant anything", async () => {
    expect((await service.detail({ table: main("core_messages") })).foreignKeys).toMatchObject([{ columns: ["session_id"], table: "core_agent_sessions", references: ["id"] }]);
    const chats = await service.detail({ table: main("core_agent_sessions") });
    expect(chats.referencedBy).toMatchObject([{ table: "core_messages" }]);
    expect(chats.columns.map((column) => column.name)).not.toContain("status");
  });

  it("runs a read up to the limit, and a write only when the user says so", async () => {
    const read = await service.query({ sql: "SELECT id FROM core_messages" });
    expect([read.rows.length, read.stopped]).toEqual([3, "rows"]);
    await expect(service.query({ sql: "DELETE FROM core_messages" })).rejects.toThrow("Nothing was changed.");
    await expect(service.query({ sql: "WITH x AS (SELECT 1) DELETE FROM core_messages" })).rejects.toThrow();
    await expect(service.query({ sql: "SELECT 1; DELETE FROM core_messages" })).rejects.toThrow("one statement");
    expect(db.get("SELECT count(*) AS n FROM core_messages")).toEqual({ n: 5 });
    allow = true;
    expect((await service.query({ sql: "DELETE FROM core_messages WHERE id = 'm1'" })).rows).toEqual([[1]]);
    expect((await service.queries()).recent[0]).toContain("m1");
  });

  it("saves every matching row to a file, whole", async () => {
    expect(await service.saveFile({ name: "core_messages", from: { table: main("core_messages"), filters: [] } })).toEqual({ rows: 5, more: false });
    expect(files["core_messages.csv"]).toContain("x".repeat(1_500));
    expect(files["core_messages.csv"]!.split("\r\n")[0]).toBe("id,session_id,turn_index,role,content,provider,model,stop_reason,created_at");
  });

  it("tells a model the tables and columns, and none of the contents", async () => {
    await service.draft({ question: "How many?", sql: "" });
    expect(drafted).toContain("core_messages(id text, session_id text");
    expect(drafted).not.toMatch(/fifty|under_score|A chat/);
  });

  describe("search", () => {
    beforeEach(async () => {
      db.driver.run("INSERT INTO core_documents (id, title) VALUES ('d', 'policy.pdf')");
      db.driver.run("INSERT INTO core_chunks (id, document_id, content, metadata) VALUES ('a', 'd', 'Refunds within 14 days', '{\"startPage\":3}'), ('b', 'd', 'Delivery takes a week', NULL)");
    });
    const index = () => new ExactLocalVectorProvider(db).upsertBatch([{ id: "ea", vector: [1, 0], chunkId: "a", model: "small" }, { id: "eb", vector: [0, 1], chunkId: "b", model: "small" }]);

    it("finds by meaning, and brings the passage with its page", async () => {
      await index();
      surface.setEmbedder(async () => [0.9, 0.1]);
      const answer = await service.search({ text: "money back" });
      expect(answer.by).toBe("meaning");
      expect(answer.hits[0]).toMatchObject({ title: "policy.pdf", text: "Refunds within 14 days", page: 3 });
    });

    it("falls back to words, and says why, when the index was made by another model or the service fails", async () => {
      await index();
      for (const embed of [async () => [1, 0, 0], async () => { throw new Error("no key"); }]) {
        surface.setEmbedder(embed);
        const answer = await service.search({ text: "days refunds" });
        expect(answer).toMatchObject({ by: "words", hits: [{ id: "a" }] });
        expect(answer.note).toContain("small");
      }
    });
  });
});
