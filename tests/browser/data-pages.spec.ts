/* The Data and External Data pages as someone uses them. The database behind External Data is made up
   here; tests/database runs the same calls against real servers. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TableDetail, TableSummary } from "../../src/database/catalog.js";
import type { ConnectionView } from "../../src/database/protocol.js";
import type { RowsRequest } from "../../src/database/rows.js";
import { DatabaseError, type Cell, type Failure } from "../../src/database/types.js";
import { DatabaseManager } from "../../src/data/database-manager.js";
import { DataPageService } from "../../src/data/data-page-service.js";
import { DataSurfaceProvider } from "../../src/data/data-surface-provider.js";
import { ExactLocalVectorProvider } from "../../src/data/exact-local-vector-provider.js";
import { overflows, PageCalls, tell, type Answer } from "./helpers/page-calls.js";

const address = (password: string): string => `postgresql://${["app", password].join(":")}@db.example.com/shop`;

let pages: PageCalls;
beforeAll(async () => { pages = await PageCalls.start(); });
afterAll(async () => { await pages?.stop(); });
beforeEach(() => { pages.problems.length = 0; });

const WIDTHS = [300, 606, 1362] as const;
const fail = (failure: Failure): never => { throw new DatabaseError(failure); };

const column = (name: string, type: string, category: string, more: Partial<TableDetail["columns"][number]> = {}) => ({ name, type, category, nullable: true, generated: false, readable: true, ...more });
const CUSTOMERS: TableDetail = {
  schema: "public", name: "customers", kind: "table", rows: 120, rowSecurity: false, unique: [], foreignKeys: [], indexes: [{ name: "customers_pkey", definition: "CREATE UNIQUE INDEX customers_pkey" }],
  primaryKey: ["id"], columns: [column("id", "bigint", "N", { nullable: false }), column("name", "text", "S"), column("email", "text", "S")],
  referencedBy: [{ name: "orders_customer", columns: ["customer_id"], schema: "public", table: "orders", references: ["id"] }],
};
const ORDERS: TableDetail = {
  schema: "public", name: "orders", kind: "table", rows: 40, rowSecurity: false, unique: [], referencedBy: [], indexes: [], primaryKey: ["id"],
  foreignKeys: [{ name: "orders_customer", columns: ["customer_id"], schema: "public", table: "customers", references: ["id"] }],
  columns: [column("id", "bigint", "N", { nullable: false }), column("customer_id", "bigint", "N"), column("status", "order_status", "E", { values: ["paid", "refunded"] })],
};
const TABLES: TableSummary[] = [
  { schema: "public", name: "api_keys", kind: "table", rows: 3, readable: true, rowSecurity: false },
  ...[CUSTOMERS, ORDERS].map(({ schema, name, kind, rows }): TableSummary => ({ schema, name, kind, rows, readable: true, rowSecurity: false })),
];

/** A server with two tables, and everything the page asked of it. */
function shop(connected = true) {
  const asked: { op: string; input: unknown }[] = [];
  const connection: ConnectionView = {
    id: "c1", name: "shop", environment: "production", host: "db.example.com", port: 5432, database: "shop", user: "app", encryption: "verify",
    here: true, agentHere: false, agentReads: "ask", version: "18.1",
  } as ConnectionView;
  const state = { connections: connected ? [connection] : [] as ConnectionView[], stopped: false, found: [] as unknown[] };
  const rowsOf = (name: string): Cell[][] => name === "customers"
    ? Array.from({ length: 120 }, (_, at) => [at + 1, `Customer ${at + 1}`, at % 4 ? `user${at + 1}@example.com` : null])
    : Array.from({ length: 40 }, (_, at) => [at + 1, (at % 7) + 1, at % 2 ? "paid" : "refunded"]);
  const matching = (name: string, filters: RowsRequest["filters"]) => {
    const names = (name === "customers" ? CUSTOMERS : ORDERS).columns.map((entry) => entry.name);
    return rowsOf(name).filter((row) => filters.every((filter) => {
      const value = row[names.indexOf(filter.column)];
      return filter.operator === "is null" ? value === null : filter.operator === "contains" ? String(value).includes(filter.value ?? "") : String(value) === filter.value;
    }));
  };
  const operations: Record<string, (input: never, signal: AbortSignal) => unknown> = {
    state: () => ({ connections: state.connections }),
    found: () => state.found,
    connect: (input: { source?: { text?: string }; name?: string }) => {
      if (JSON.stringify(input).includes("wrong")) fail({ kind: "password", message: "The user name or password was not accepted.", detail: "password authentication failed for user \"app\"" });
      state.connections = [connection];
      return { id: "c1" };
    },
    tables: () => TABLES,
    detail: ({ table }: { table: { name: string } }) => table.name === "orders" ? ORDERS : CUSTOMERS,
    rows: ({ table, request }: { table: { name: string }; request: RowsRequest }) => {
      const found = matching(table.name, request.filters);
      if (request.sort) { const at = ["id", "name"].indexOf(request.sort.column); found.sort((a, b) => (a[at]! > b[at]! ? 1 : -1) * (request.sort!.descending ? -1 : 1)); }
      const from = request.after && "keys" in request.after ? found.findIndex((row) => String(row[0]) === (request.after as { keys: string[] }).keys[0]) + 1 : 0;
      const shown = found.slice(from, from + request.limit);
      const names = (table.name === "orders" ? ORDERS : CUSTOMERS).columns;
      return { result: { columns: names.map(({ name, type }) => ({ name, type })), rows: shown, ms: 2 }, keys: shown.map((row) => [String(row[0])]), more: found.length > from + request.limit };
    },
    count: ({ table, filters }: { table: { name: string }; filters: RowsRequest["filters"] }) => ({ rows: matching(table.name, filters).length, exact: true }),
    names: () => ({ customers: ["id", "name", "email"], orders: ["id", "customer_id", "status"] }),
    queries: () => ({ saved: [], recent: [] }),
    activity: () => [{ at: Date.now(), who: "agent", what: "select * from customers where id = ?", sql: true, rows: 1, ms: 3, chat: "Refunds" }, { at: Date.now(), who: "agent", what: "delete from customers", sql: true, problem: "Only reading is allowed.", refused: true }],
    query: ({ sql }: { sql: string }, signal) => {
      if (sql.includes("nme")) fail({ kind: "statement", message: "column \"nme\" does not exist", hint: "Perhaps you meant to reference the column \"customers.name\".", position: 8 });
      if (sql.includes("pg_sleep")) return new Promise((_, reject) => signal.addEventListener("abort", () => { state.stopped = true; reject(new DatabaseError({ kind: "stopped", message: "The query was stopped." })); }));
      return { columns: [{ name: "status", type: "text" }, { name: "count", type: "bigint" }], rows: [["paid", 20], ["refunded", 20]], ms: 4 };
    },
    access: () => ({
      canCreate: true, user: "app", current: connection.agent ? { access: [{ schema: "public", name: "customers", columns: ["id", "name"] }], everyRow: [] } : undefined,
      tables: [{ schema: "public", name: "api_keys", kind: "table", rowSecurity: false, columns: [{ name: "id", type: "bigint" }] }, ...[CUSTOMERS, ORDERS].map(({ schema, name, kind, columns }) => ({ schema, name, kind, rowSecurity: false, columns: columns.map((entry) => ({ name: entry.name, type: entry.type })) }))],
    }),
    agentAccess: () => [{ schema: "public", name: "customers", columns: ["id", "name"] }],
    script: () => "create role blacksite_agent;",
    applyAccess: () => {
      Object.assign(connection, { agentHere: true, agent: { user: "blacksite_agent", role: "blacksite_agent", access: [], everyRow: [], warnings: [], readable: 1, tables: 3, checkedAt: 1 } });
      return { ok: true };
    },
  };
  const answer: Answer = (op, input, signal) => {
    asked.push({ op, input });
    const operation = operations[op];
    return operation ? operation(input, signal) : undefined;
  };
  return { answer, asked, state, operations, last: (op: string) => asked.filter((entry) => entry.op === op).at(-1)?.input as never };
}

const pickTable = async (page: Page, name: string): Promise<void> => {
  const narrow = page.locator(".dx-head .dx-narrow");
  if (await narrow.isVisible()) await narrow.click();
  await page.getByRole("navigation", { name: "Tables" }).getByRole("button", { name: new RegExp(`^${name}`) }).click();
};
const cell = (page: Page, row: number, at: number) => page.locator(`tr[data-row="${row}"] td`).nth(at);

describe("External Data", () => {
  it.each(WIDTHS)("shows rows, a row, filters, structure and queries without running off the page at %i px", async (width) => {
    const at = shop();
    const page = await pages.open("external-data", at.answer, { width });
    await page.getByText("1–50 of 120").waitFor();
    // A page left out of the build's style list shows as unstyled text.
    expect(await page.locator(".dx").evaluate((element) => getComputedStyle(element).display)).toBe("flex");
    await pickTable(page, "orders");
    await page.getByText("1–40 of 40").waitFor();
    expect(await overflows(page)).toBe(false);
    await cell(page, 1, 2).click();
    await page.getByRole("complementary", { name: "Row details" }).waitFor();
    expect(await overflows(page)).toBe(false);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    expect(await overflows(page)).toBe(false);
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Structure" }).click();
    await page.getByText("One of: paid, refunded").waitFor({ state: "attached" });
    for (const tab of ["Query", "Activity", "Agent access"]) {
      await page.getByRole("tab", { name: tab }).click();
      await page.waitForTimeout(80);
      expect(await overflows(page), tab).toBe(false);
      // The tab itself is in view, in a row that may scroll.
      expect(await page.getByRole("tab", { name: tab }).evaluate((element) => { const box = element.getBoundingClientRect(); return box.right <= window.innerWidth && box.left >= 0; }), tab).toBe(true);
    }
    expect(pages.problems).toEqual([]);
    await page.close();
  });

  it("connects from a pasted string, says what is wrong with a bad one, and takes the one in the project", async () => {
    const at = shop(false);
    at.state.found = [{ file: ".env", variable: "DATABASE_URL", host: "localhost", port: 5432, database: "shop", user: "app", name: "shop" }];
    const page = await pages.open("external-data", at.answer);
    await page.getByText(".env, DATABASE_URL").waitFor();
    await page.getByPlaceholder(/postgresql:/).fill(address("wrong"));
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("alert").getByText("The user name or password was not accepted.").waitFor();
    await page.getByPlaceholder(/postgresql:/).fill(address("right"));
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByText("1–50 of 120").waitFor();
    // What the page keeps for itself is written to disk by VS Code.
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toMatch(/right|wrong/);
    await page.close();
  });

  it("says which rows are shown, not which are on their way", async () => {
    const at = shop();
    const rows = at.operations.rows!;
    let arrive = (): void => undefined;
    at.operations.rows = async (input: never, signal) => {
      if ((input as { request: RowsRequest }).request.after) await new Promise<void>((done) => { arrive = done; });
      return rows(input, signal);
    };
    const page = await pages.open("external-data", at.answer, { width: 1362 });
    await page.getByText("1–50 of 120").waitFor();
    await page.getByRole("button", { name: "Next" }).click();
    await expect.poll(() => (at.last("rows") as { request: RowsRequest }).request.after).toBeTruthy();
    expect(await cell(page, 0, 0).textContent()).toBe("1");
    expect(await page.getByText("1–50 of 120").isVisible()).toBe(true);
    arrive();
    await page.getByText("51–100 of 120").waitFor();
    expect(await cell(page, 0, 0).textContent()).toBe("51");
    await page.close();
  });

  it("does not open on a table that looks like secrets, pages through rows and sorts", async () => {
    const at = shop();
    const page = await pages.open("external-data", at.answer, { width: 1362 });
    await page.getByRole("heading", { name: "customers" }).waitFor();
    await page.getByText("1–50 of 120").waitFor();
    await page.getByRole("button", { name: "Next" }).click();
    await page.getByText("51–100 of 120").waitFor();
    expect(await cell(page, 0, 0).textContent()).toBe("51");
    await page.getByRole("button", { name: "Next" }).click();
    await page.getByText("101–120 of 120").waitFor();
    expect(await page.getByRole("button", { name: "Next" }).isDisabled()).toBe(true);
    await page.getByRole("button", { name: "Previous" }).click();
    await page.getByText("51–100 of 120").waitFor();
    await page.getByRole("columnheader", { name: /^name/ }).getByRole("button").click();
    await page.getByText("1–50 of 120").waitFor();
    expect((at.last("rows") as { request: RowsRequest }).request).toMatchObject({ sort: { column: "name", descending: false } });
    expect((at.last("rows") as { request: RowsRequest }).request.after).toBeUndefined();
    await page.close();
  });

  it("filters, follows a link to the row it points at, and tells NULL from empty", async () => {
    const at = shop();
    const page = await pages.open("external-data", at.answer, { width: 1362 });
    await pickTable(page, "orders");
    await page.getByText("1–40 of 40").waitFor();
    await cell(page, 2, 1).getByRole("button").click();
    await page.getByText("1–1 of 1 matching").waitFor();
    expect(await page.getByRole("heading", { name: "customers" }).count()).toBe(1);
    expect(await cell(page, 0, 0).textContent()).toBe("3");
    await page.getByRole("button", { name: /^Remove filter/ }).click();
    await page.getByText("1–50 of 120").waitFor();
    expect(await cell(page, 0, 2).textContent()).toBe("NULL");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByLabel("Value").fill("3");
    await page.keyboard.press("Enter");
    await page.getByText("1–1 of 1 matching").waitFor();
    expect((at.last("rows") as { request: RowsRequest }).request.filters).toEqual([{ column: "id", operator: "is", value: "3" }]);
    await page.close();
  });

  it("moves between rows with the keyboard", async () => {
    const page = await pages.open("external-data", shop().answer, { width: 1362 });
    await page.getByText("1–50 of 120").waitFor();
    await cell(page, 0, 1).click();
    const panel = page.getByRole("complementary", { name: "Row details" });
    await panel.getByText("Customer 1", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Next row" }).click();
    await panel.getByText("Customer 2", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    await page.close();
  });

  it("runs a query, explains a mistake, and stops one that takes too long", async () => {
    const at = shop();
    const page = await pages.open("external-data", at.answer);
    await page.getByRole("tab", { name: "Query" }).click();
    const write = async (sql: string): Promise<void> => { await page.locator(".cm-content").click(); await page.keyboard.press("ControlOrMeta+A"); await page.keyboard.type(sql); };
    await write("select status, count(*) from orders group by status");
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.getByText("2 rows in 4 ms").waitFor();
    expect(await page.locator(".cm-tooltip-autocomplete").count()).toBe(0);
    await write("select nme from customers");
    await page.getByRole("button", { name: /^Run/ }).click();
    await page.getByText("column \"nme\" does not exist").waitFor();
    await write("select pg_sleep(60)");
    await page.getByRole("button", { name: /^Run/ }).click();
    await page.getByRole("button", { name: "Stop" }).click();
    await page.getByText("Stopped.").waitFor();
    expect(at.state.stopped).toBe(true);
    await page.close();
  });

  it("lets the agent in with what looks private left out, and then marks what it cannot see", async () => {
    const at = shop();
    const page = await pages.open("external-data", at.answer, { width: 1362 });
    await page.getByRole("button", { name: "Let the agent in" }).click();
    await page.getByText("2 of 3 tables").waitFor();
    await page.getByRole("button", { name: "Let the agent in" }).click();
    await page.getByText("Applied, and checked by signing in as the agent").waitFor();
    const given = (at.last("applyAccess") as { access: { name: string; columns: string[] }[] }).access;
    expect(given.map((table) => table.name)).toEqual(["customers", "orders"]);
    expect(given[0]!.columns).toEqual(["id", "name"]);
    await tell(page, { type: "external_changed" });
    await page.getByRole("switch", { name: "Let the agent read this database" }).waitFor();
    await page.getByRole("tab", { name: "Browse" }).click();
    await page.getByRole("navigation", { name: "Tables" }).getByLabel("Hidden from the agent").first().waitFor();
    await page.getByRole("button", { name: "View as agent" }).click();
    await page.getByText("This is what the agent sees, through its own login.").waitFor();
    expect(at.last("tables")).toMatchObject({ as: "agent" });
    await page.close();
  });

  it("offers a way back when the server cannot be reached or wants the password again", async () => {
    const at = shop();
    let failure: Failure | undefined = { kind: "unreachable", message: "Nothing answered at db.example.com." };
    const tables = at.operations["tables"]!;
    at.operations["tables"] = (input, signal) => failure ? fail(failure) : tables(input, signal);
    const page = await pages.open("external-data", at.answer);
    await page.getByText("Nothing answered at db.example.com.").waitFor();
    await page.getByRole("button", { name: "Change how it connects" }).waitFor();
    failure = { kind: "password", message: "The user name or password was not accepted." };
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByLabel("Password").waitFor();
    at.operations["password"] = () => { failure = undefined; return true; };
    await page.getByLabel("Password").fill("the new one");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByText("1–50 of 120").waitFor();
    await page.close();
  });

  it("opens where the chat sends it, with the query in the editor", async () => {
    const sent: unknown[] = [];
    const page = await pages.open("external-data", shop().answer, { sent });
    await page.getByText("1–50 of 120").waitFor();
    expect(sent).toContainEqual({ type: "page_ready" });
    await tell(page, { type: "external_show", connection: "c1", sql: "select 42" });
    await page.locator(".cm-content").getByText("select 42").waitFor();
    await page.close();
  });
});

describe("Data", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "blacksite-data-page-"));
  const db = new DatabaseManager(path.join(folder, "blacksite.db"));
  const attached: string[] = [];
  const confirmed: string[] = [];
  let answer: Answer;
  beforeAll(async () => {
    db.open();
    const vectors = new ExactLocalVectorProvider(db);
    for (let chat = 1; chat <= 3; chat++) {
      db.driver.run("INSERT INTO core_agent_sessions (id, title, message_count, ended_at) VALUES (?, ?, 2, datetime('now', ?))", [`s${chat}`, `Chat number ${chat}`, `-${chat} hours`]);
      for (const [at, role] of ["user", "assistant"].entries()) db.driver.run("INSERT INTO core_messages (id, session_id, turn_index, role, content) VALUES (?, ?, ?, ?, ?)", [`m${chat}${at}`, `s${chat}`, at, role, `${role} in chat ${chat}`]);
    }
    db.driver.run("INSERT INTO core_sources (id, kind, uri, title) VALUES ('src', 'file', 'docs/refunds.md', 'refunds.md')");
    db.driver.run("INSERT INTO core_documents (id, source_id, title) VALUES ('doc', 'src', 'refunds.md')");
    db.driver.run("INSERT INTO core_chunks (id, document_id, content) VALUES ('p1', 'doc', 'Refunds are issued within 14 days of purchase.')");
    const surface = new DataSurfaceProvider(db, vectors);
    let recent: string[] = [];
    const service = new DataPageService(db, surface, path.join(folder, "blacksite.db"), undefined, {
      settings: () => ({ pageSize: 50, maxRows: 500, canDraft: true }), draft: async () => ({ sql: "select 1 as one", note: "Counts nothing." }), saveFile: async () => true, openFile: async () => { throw new Error("docs/refunds.md is no longer in this project."); },
      confirm: async (_message, sql) => { confirmed.push(sql); return false; }, attach: async (text) => { attached.push(text); }, recent: () => recent, setRecent: (next) => { recent = next; },
    });
    answer = (op, input, signal) => (service[op as "query"] as (input: never, signal: AbortSignal) => unknown).call(service, input, signal);
  });
  afterAll(async () => { db.close(); await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  it.each(WIDTHS)("opens on what is kept, and a chat leads to its messages, at %i px", async (width) => {
    const page = await pages.open("data", answer, { width });
    await page.getByRole("button", { name: /^3\s*Chats/ }).waitFor();
    expect(await overflows(page)).toBe(false);
    await page.getByRole("button", { name: /Chat number 2/ }).click();
    await page.getByText("1–2 of 2 matching").waitFor();
    expect(await page.getByText("user in chat 2").count()).toBeGreaterThan(0);
    expect(await overflows(page)).toBe(false);
    expect(pages.problems).toEqual([]);
    await page.close();
  });

  it("saves a query once, however often it is saved", async () => {
    const page = await pages.open("data", answer, { width: 1362 });
    await page.getByRole("tab", { name: "Query" }).click();
    await page.getByRole("button", { name: "Longest chats" }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByPlaceholder(/name/i).fill("Mine");
    await page.keyboard.press("Enter");
    await page.getByText("Saved", { exact: true }).first().waitFor();
    await page.locator(".cm-content").click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(" -- changed");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => db.all("SELECT name, sql FROM core_saved_queries")).toEqual([{ name: "Mine", sql: expect.stringContaining("-- changed") }]);
    await page.close();
  });

  it("asks before a statement that changes the store, and shows what went wrong", async () => {
    const page = await pages.open("data", answer);
    await page.getByRole("tab", { name: "Query" }).click();
    await page.locator(".cm-content").click();
    await page.keyboard.type("delete from core_messages");
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.getByText("Nothing was changed.").waitFor();
    expect(confirmed).toEqual(["delete from core_messages"]);
    expect(db.get("SELECT count(*) AS n FROM core_messages")).toEqual({ n: 6 });
    await page.close();
  });

  it("finds passages by their words when nothing is indexed by meaning, and says so", async () => {
    const page = await pages.open("data", answer);
    await page.getByRole("tab", { name: "Search" }).click();
    await page.getByLabel("Search the files you attached").fill("refunds purchase");
    await page.keyboard.press("Enter");
    await page.getByText(/1 passage with those words/).waitFor();
    await page.getByText("Nothing is indexed by meaning yet.").waitFor();
    await page.getByRole("button", { name: "refunds.md" }).click();
    await page.getByText("docs/refunds.md is no longer in this project.").waitFor();
    await page.close();
  });

  it("takes a row to the chat", async () => {
    const page = await pages.open("data", answer, { width: 1362 });
    await page.getByRole("button", { name: /Chat number 1/ }).click();
    await page.locator("tr[data-row=\"0\"] td").nth(3).click();
    await page.getByRole("button", { name: "Ask about this row" }).click();
    await expect.poll(() => attached.at(-1)).toContain("content: user in chat 1");
    await page.close();
  });

  it("says why when the store could not be opened", async () => {
    const page = await pages.open("data", () => { throw new Error("This version of VS Code has no SQLite that Blacksite can use."); });
    await page.getByRole("alert").getByText("has no SQLite that Blacksite can use").waitFor();
    await page.close();
  });
});
