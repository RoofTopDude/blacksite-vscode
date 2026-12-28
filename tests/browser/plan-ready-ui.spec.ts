import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";

describe("plans ready for review, message settings and Google usage", () => {
  let browser: Browser;
  let server: http.Server;
  let base: string;
  const root = path.resolve("out/webview");
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fixture");
      if (url.pathname === "/") {
        res.setHeader("content-type", "text/html");
        res.end(fs.readFileSync(path.join(root, "shell.html"), "utf8").replaceAll("{{cspSource}}", "'self'").replaceAll("{{nonce}}", "testnonce").replaceAll("{{fontsBase}}", "/fonts").replaceAll("{{scriptUri}}", `/${url.searchParams.get("app") ?? "webview"}.js`));
        return;
      }
      const target = path.resolve(root, `.${url.pathname}`);
      if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) { res.writeHead(404); res.end(); return; }
      res.setHeader("content-type", target.endsWith(".js") ? "text/javascript" : "application/octet-stream");
      res.end(fs.readFileSync(target));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const executablePath = process.platform === "win32" ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync) : undefined;
    browser = await chromium.launch({ headless: true, executablePath });
  });
  afterAll(async () => { await browser?.close(); await new Promise<void>((resolve) => server?.close(() => resolve())); });

  async function open(app = "webview", width = 380): Promise<Page> {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(8_000);
    await page.addInitScript(() => {
      const win = window as unknown as { acquireVsCodeApi: () => unknown; messages: unknown[] };
      win.messages = [];
      win.acquireVsCodeApi = () => ({ postMessage: (message: unknown) => win.messages.push(message), getState: () => ({}), setState: () => undefined });
    });
    await page.goto(`${base}/?app=${app}`);
    await page.getByRole("button", { name: "Switch workspace view" }).waitFor();
    return page;
  }
  const post = (page: Page, message: unknown) => page.evaluate((value) => window.postMessage(value, "*"), message);
  const sent = (page: Page) => page.evaluate(() => (window as unknown as { messages: unknown[] }).messages);
  const shot = async (page: Page, name: string): Promise<void> => { if (process.env["UI_SHOTS"]) await page.screenshot({ path: path.join(process.env["UI_SHOTS"], `${name}.png`) }); };

  it("says a plan is ready, what is still open, and who checked it", async () => {
    const page = await open("planning", 420);
    const plan = (ready?: unknown) => post(page, { type: "planning_state", focusPlanId: "p", document: { plans: [{
      id: "p", title: "Save slots for the test game", status: "active", executionApproved: false, ready, createdAt: "", updatedAt: "", blocks: [], docs: [], notes: [],
      phases: [{ id: "ph", title: "Storage", status: "pending", steps: [{ id: "s", title: "Write the save file", status: "pending" }] }],
    }], todoRuns: [] } });
    await plan();
    await page.getByText("Awaiting your go-ahead").waitFor();
    await plan({ at: "2026-12-27T12:00:00Z", checkedBy: "reviewer", summary: "Adds three save slots, with a migration for the old single save.", open: ["What happens when a slot is **corrupt**"], ideas: ["A thumbnail for each slot"], of: "x" });
    await page.getByText("Ready for your review").waitFor();
    await page.getByText("Ready for review", { exact: true }).waitFor();
    await page.getByText("Still open").waitFor();
    await page.getByText("A thumbnail for each slot").waitFor();
    await page.getByText("Checked against your messages by a separate reviewer.").waitFor();
    await page.waitForTimeout(process.env["UI_SHOTS"] ? 800 : 0);
    await shot(page, "plan-ready");
    await plan({ at: "2026-12-27T12:00:00Z", checkedBy: "agent", summary: "Adds three save slots.", open: [], ideas: [], of: "x" });
    await page.getByText(/No separate reviewer was available/).waitFor();
    expect(await page.getByText("Still open").count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole("button", { name: "Approve execution" }).click();
    expect(await sent(page)).toContainEqual({ type: "set_plan_execution_approval", planId: "p", approved: true });
    await page.close();
  });

  it("lets the user say how literally to be taken and written to", async () => {
    const page = await open();
    await post(page, { type: "settings_data", settings: { provider: "openai", providerSettings: { openai: { model: "m", temperature: 1, maxTokens: 8192 } }, maxIterations: 40, disabledTools: [] }, models: [] });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("searchbox", { name: "Search settings" }).fill("literal");
    await page.getByRole("button", { name: /How to take my messages/ }).first().click();
    const field = page.locator('[data-setting="how-to-take-my-messages"]');
    await field.waitFor();
    await page.waitForTimeout(process.env["UI_SHOTS"] ? 800 : 0);
    await shot(page, "messages");
    await field.getByText("Go further", { exact: true }).click();
    await page.locator('[data-setting="how-to-write-to-me"]').getByText("With meaning", { exact: true }).click();
    const asked = (await sent(page)).filter((message) => (message as { type: string }).type === "set_communication");
    expect(JSON.stringify(asked)).toContain("beyond");
    expect(JSON.stringify(asked)).toContain("explained");
    await page.close();
  });

  it("shows what is left of a Google plan in Settings and beside the chat", async () => {
    const page = await open();
    await post(page, { type: "settings_data", settings: { provider: "gemini", providerSettings: { gemini: { authMode: "google", model: "gemini-pro", temperature: 1, maxTokens: 8192 } }, maxIterations: 40, disabledTools: [] }, models: [] });
    await post(page, { type: "models_data", provider: "gemini", source: "subscription", models: [{ id: "gemini-pro", name: "Gemini Pro", source: "api" }] });
    await post(page, { type: "antigravity_state", state: { status: "connected", version: "1.6.4", limitsAt: Date.now(), limits: [
      { name: "Gemini models", models: "Models within this group: Gemini Pro, Gemini Flash", limits: [{ window: "weekly", percentLeft: 96, resetsAt: Date.now() + 5e8 }, { window: "5h", percentLeft: 91.2, resetsAt: Date.now() + 9e6 }] },
      { name: "Other models", models: "Models within this group: Something Else", limits: [{ window: "weekly", percentLeft: 0.4 }] },
    ] } });
    // A chat that has only planned so far has touched no file. How full its context is brings the details up.
    await post(page, { type: "session_runtime", runtime: { sessionId: "s", requestMode: "plan", contextLength: 1048576, lastInputTokens: 21137 } });
    await post(page, { type: "stream_usage", subscription: true, inputTokens: 28063, outputTokens: 549, cacheReadTokens: 0, cacheWriteTokens: 0, provider: "gemini", model: "gemini-pro" });
    await page.getByRole("button", { name: "Files and session details" }).click();
    await page.getByText("91% of 5-hour · 96% of weekly").waitFor();
    await page.waitForTimeout(process.env["UI_SHOTS"] ? 800 : 0);
    await shot(page, "plan-left");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByText("91% remaining").waitFor();
    expect(await page.locator("meter").count()).toBe(3);
    await page.getByText("1% remaining", { exact: true }).waitFor();
    await page.locator("meter").first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(process.env["UI_SHOTS"] ? 800 : 0);
    await shot(page, "google-usage");
    await page.close();
  });
});
