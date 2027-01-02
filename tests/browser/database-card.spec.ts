import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "playwright-core";
import { overflows, PageCalls, tell } from "./helpers/page-calls.js";

/* What the agent reads from one of the user's databases, as the chat shows it: the question asked once,
   the rows from memory, and a saved chat that says plainly that it has none. */
describe("built webviews — a database query in the chat", () => {
  let pages: PageCalls;
  const shots = process.env.BLACKSITE_SHOTS;
  beforeAll(async () => { pages = await PageCalls.start(); });
  afterAll(async () => { await pages?.stop(); });

  const live = {
    connection: "c1", name: "shop", sql: "select status, count(*) from orders\nwhere total > 100\ngroup by 1 order by 2 desc",
    result: { columns: [{ name: "status", type: "text" }, { name: "count", type: "bigint" }], rows: [["paid", 1204], ["open", 88], [null, 2]], ms: 12 },
  };
  const shape = { connection: "shop", sql: "select status, count(*) from orders where total > ? group by ? order by ? desc" };

  async function chat(answer: (op: string, input: never) => unknown, sent: unknown[] = [], width = 380): Promise<Page> {
    const page = await pages.open("webview", answer, { width, height: 760, sent });
    await page.getByRole("button", { name: "Switch workspace view" }).waitFor();
    await tell(page, { type: "stream_start", id: "turn-1" });
    await tell(page, { type: "stream_tool_call", toolCallId: "q1", toolName: "database_query", input: shape });
    return page;
  }

  it("asks once for the chat, and the one answer is sent as this call's", async () => {
    const sent: unknown[] = [];
    const page = await chat(() => null, sent);
    await tell(page, { type: "stream_approval_pending", toolCallId: "q1", description: 'Read from the Production database "shop" in this chat.', tier: "read", only: "Allow in this chat" });
    const allow = page.getByRole("button", { name: "Allow in this chat" }).first();
    await allow.waitFor();
    expect(await page.getByRole("button", { name: /this turn/ }).count()).toBe(0);
    if (shots) await page.screenshot({ path: path.join(shots, "database-ask.png") });
    await allow.click();
    expect(sent).toContainEqual(expect.objectContaining({ type: "approval_decision", toolCallId: "q1", decision: "allow" }));
  });

  it.each([300, 380, 900])("shows the query and its rows at %i px, and opens it in External Data", async (width) => {
    const opened: unknown[] = [];
    const page = await chat((op, input) => { if (op === "database_open") { opened.push(input); return null; } return op === "database_result" ? live : null; }, [], width);
    await tell(page, { type: "stream_tool_result", toolCallId: "q1", toolName: "database_query", ok: true, summary: "3 rows from shop", result: { ok: true, connection: "shop", rowCount: 3, columns: ["status text", "count bigint"] }, elapsedMs: 12 });
    await page.getByText("Queried shop").first().click();
    const table = page.getByRole("table", { name: "Rows from shop" });
    await table.waitFor();
    expect(await table.getByRole("row").count()).toBe(4);
    await table.getByText("1204").waitFor();
    await page.getByText("where total > 100").waitFor();
    expect(await page.getByText("3 rows", { exact: true }).count()).toBeGreaterThan(0);
    // The grid's own styles reached this page.
    expect(await table.locator("td.is-number").first().evaluate((cell) => getComputedStyle(cell).textAlign)).toBe("right");
    expect(await overflows(page)).toBe(false);
    await page.waitForTimeout(400);
    if (shots) await page.screenshot({ path: path.join(shots, `database-card-${width}.png`) });
    await page.getByRole("button", { name: "Open in External Data" }).click();
    await expect.poll(() => opened).toEqual([{ connection: "c1", sql: live.sql }]);
  });

  it("says that the rows are not kept when the extension no longer has them", async () => {
    const page = await chat(() => null);
    await tell(page, { type: "stream_tool_result", toolCallId: "q1", toolName: "database_query", ok: true, summary: "3 rows from shop", result: { ok: true, connection: "shop", rowCount: 3, columns: [] }, elapsedMs: 12 });
    await page.getByText("Queried shop").first().click();
    await page.getByText("Rows are not kept in saved chats", { exact: false }).waitFor();
    await page.getByText("where total > ?", { exact: false }).waitFor();
    expect(await page.getByRole("button", { name: "Open in External Data" }).count()).toBe(0);
  });

  it("shows why it failed", async () => {
    const page = await chat((op) => op === "database_result" ? { ...live, result: undefined } : null);
    await tell(page, { type: "stream_tool_result", toolCallId: "q1", toolName: "database_query", ok: false, summary: "no", result: { ok: false, error: 'column "statuz" does not exist', code: "42703" }, elapsedMs: 3 });
    await page.getByText("Queried shop").first().click();
    await page.getByText('column "statuz" does not exist').first().waitFor();
  });

  it("leaves no complaint in the console", () => { expect(pages.problems).toEqual([]); });
});
