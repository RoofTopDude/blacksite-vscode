import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";

/* What the user is asked, and what they are told when a run stops, against the built webview:
   the approval card's choices, the one failure card and its button, and the tabs that share a pane. */
describe("built webviews — approvals, failures, tabs", () => {
  let browser: Browser;
  let server: http.Server;
  let base: string;
  const root = path.resolve("out/webview");
  const shots = process.env.BLACKSITE_SHOTS;

  beforeAll(async () => {
    if (!fs.existsSync(path.join(root, "shell.html"))) throw new Error("Run npm run build before npm run test:browser.");
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fixture");
      if (url.pathname === "/") {
        res.setHeader("content-type", "text/html");
        res.end(fs.readFileSync(path.join(root, "shell.html"), "utf8").replace("<html", `<html data-place="${url.searchParams.get("place") ?? "sidebar"}"`).replaceAll("{{cspSource}}", "'self'").replaceAll("{{nonce}}", "testnonce").replaceAll("{{fontsBase}}", "/fonts").replaceAll("{{scriptUri}}", `/${url.searchParams.get("app") ?? "webview"}.js`));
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
  afterAll(async () => { await browser?.close(); if (server) await new Promise<void>((resolve) => server.close(() => resolve())); });

  async function open(app = "webview"): Promise<Page> {
    const context = await browser.newContext({ viewport: { width: 380, height: 760 } });
    const page = await context.newPage();
    await page.addInitScript(() => {
      const win = window as unknown as { acquireVsCodeApi: () => unknown; messages: unknown[] };
      win.messages = [];
      win.acquireVsCodeApi = () => ({
        postMessage: (message: unknown) => win.messages.push(message),
        getState: () => JSON.parse(sessionStorage.getItem("ui-state") ?? "{}"),
        setState: (value: unknown) => sessionStorage.setItem("ui-state", JSON.stringify(value)),
      });
    });
    await page.goto(`${base}/?app=${app}`);
    await page.getByRole("button", { name: "Switch workspace view" }).waitFor();
    return page;
  }
  const post = (page: Page, message: Record<string, unknown>) => page.evaluate((m) => window.postMessage(m, "*"), message);
  const sent = (page: Page) => page.evaluate(() => (window as unknown as { messages: Record<string, unknown>[] }).messages);
  const shot = async (page: Page, name: string) => { if (shots) { await page.waitForTimeout(900); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };

  async function ask(page: Page, command: string, extra: Record<string, unknown>): Promise<void> {
    await post(page, { type: "stream_start", id: "turn-1" });
    await post(page, { type: "stream_tool_call", toolCallId: "call-1", toolName: "shell_run", input: { command } });
    await post(page, { type: "stream_approval_pending", toolCallId: "call-1", description: `Run ${command}`, tier: "exec", ...extra });
  }

  it("offers one answer for a project's own checks", async () => {
    const page = await open();
    await ask(page, "npm test", { rule: "@project" });
    const always = page.getByRole("button", { name: "Always run this project's checks" }).first();
    await always.waitFor();
    await shot(page, "approval-project");
    await always.click();
    expect(await sent(page)).toContainEqual(expect.objectContaining({ type: "approval_decision", toolCallId: "call-1", decision: "allow_always", command: "@project", scope: "workspace" }));
    await page.context().close();
  });

  it("offers no standing permission for something that can't be undone", async () => {
    const page = await open();
    await ask(page, "git push --force", { irreversible: true });
    await page.getByRole("button", { name: "Allow once" }).first().waitFor();
    await shot(page, "approval-irreversible");
    expect(await page.getByRole("button", { name: /Always|this turn/ }).count()).toBe(0);
    await page.getByRole("button", { name: "Allow once" }).first().click();
    expect(await sent(page)).toContainEqual(expect.objectContaining({ type: "approval_decision", decision: "allow" }));
    await page.context().close();
  });

  it("covers similar commands with one answer", async () => {
    const page = await open();
    await ask(page, "docker compose up", { similar: "other docker compose commands", rule: "docker compose" });
    const similar = page.getByRole("button", { name: "Allow similar this turn" }).first();
    await similar.waitFor();
    await shot(page, "approval-similar");
    await similar.click();
    expect(await sent(page)).toContainEqual(expect.objectContaining({ type: "approval_decision", decision: "allow_all" }));
    await page.context().close();
  });

  it("reports a failure once, in words, with the button that fixes it", async () => {
    const page = await open();
    await post(page, { type: "stream_start", id: "turn-1" });
    await post(page, {
      type: "stream_error", message: '{"type":"error","error":{"type":"authentication_error"}}',
      problem: { kind: "auth", title: "Anthropic rejected the API key", detail: "Update the key, then try again.", actions: ["api_key", "continue"], raw: '{"type":"error","error":{"type":"authentication_error"}}' },
    });
    const card = page.locator(".turn-error-callout");
    await card.waitFor();
    await shot(page, "error-card");
    expect(await card.count()).toBe(1);
    expect(await card.getByText("Anthropic rejected the API key").count()).toBe(1);
    // The provider's own text is there for whoever wants it, and out of the way for everyone else.
    expect(await card.getByText("authentication_error").isVisible()).toBe(false);
    await card.getByRole("button", { name: "Update key" }).click();
    await page.getByRole("searchbox", { name: "Search settings" }).waitFor();
    await page.context().close();
  });

  it("says what the run is doing and where, and that new settings wait for it", async () => {
    const page = await open();
    const status = page.locator("[data-run-status]");
    await post(page, { type: "stream_start", id: "turn-1" });
    await post(page, { type: "stream_tool_call", toolCallId: "call-1", toolName: "file_read", input: { path: "src/auth/session.ts" } });
    await page.waitForFunction(() => document.querySelector("[data-run-status]")?.textContent?.startsWith("Readingsession.tssrc/auth"));
    await post(page, { type: "settings_deferred", waiting: true });
    await page.waitForFunction(() => document.querySelector(".status-detail")?.textContent === "New settings wait for your next message");
    await shot(page, "status-working");
    const box = await status.boundingBox();
    expect(box!.height).toBeLessThan(26);
    await ask(page, "docker compose up", { similar: "other docker compose commands" });
    await page.waitForFunction(() => document.querySelector("[data-run-status]")?.textContent?.startsWith("Needs you · one approval"));
    await page.context().close();
  });

  it("shows the whole of each composer choice", async () => {
    const page = await open();
    await post(page, { type: "approval_mode", mode: "auto" });
    const label = page.getByRole("button", { name: "Approvals", exact: true }).locator("span").first();
    await page.waitForFunction(() => [...document.querySelectorAll(".composer-controls .bls-select")].some((el) => el.textContent === "Auto-approve"));
    expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await shot(page, "composer");
    await page.context().close();
  });

  it("asks the host for bypass, and shows it as on only when the host says so", async () => {
    const page = await open();
    const approvals = page.getByRole("button", { name: "Approvals", exact: true });
    const colour = () => approvals.evaluate((el) => getComputedStyle(el).color);
    const quiet = await colour();
    await approvals.click();
    await page.getByRole("option", { name: "Bypass permissions" }).waitFor();
    await shot(page, "bypass-choices");
    await page.getByRole("option", { name: "Bypass permissions" }).click();
    expect(await sent(page)).toContainEqual({ type: "set_approval_mode", mode: "bypass" });
    // The host asks in a dialog of its own first. Declined, the choice has never moved. The wait is
    // longer than the store takes to draw a change, so a change would have shown.
    await page.waitForTimeout(200);
    expect(await approvals.textContent()).toBe("Ask first");

    await post(page, { type: "approval_mode", mode: "bypass" });
    await page.waitForFunction(() => [...document.querySelectorAll(".composer-controls .bls-select")].some((el) => el.textContent === "Bypass"));
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    expect(await colour()).not.toBe(quiet);
    await shot(page, "bypass-on");

    await approvals.click();
    await page.getByRole("option", { name: "Ask first" }).click();
    await page.waitForFunction(() => [...document.querySelectorAll(".composer-controls .bls-select")].some((el) => el.textContent === "Ask first"));
    expect(await sent(page)).toContainEqual({ type: "set_approval_mode", mode: "ask" });
    await page.context().close();
  });

  it("says in the step's details that a call ran without being asked about", async () => {
    const page = await open();
    await post(page, { type: "approval_mode", mode: "bypass" });
    await post(page, { type: "stream_start", id: "turn-1" });
    await post(page, { type: "stream_tool_call", toolCallId: "call-1", toolName: "shell_run", input: { command: "git push --force" } });
    await post(page, { type: "stream_approval_review", toolCallId: "call-1", verdict: "bypassed", reason: "Bypass permissions was on." });
    await post(page, { type: "stream_approval_result", toolCallId: "call-1", granted: true, decision: "allow" });
    expect(await page.getByRole("button", { name: /^Allow/ }).count()).toBe(0);
    await page.locator("[data-tool-call-id], .work-row, .step-row").first().waitFor({ timeout: 2_000 }).catch(() => undefined);
    await page.getByText("git push --force").first().click();
    await page.getByText("Not asked: permissions are bypassed.").first().waitFor();
    expect(await page.getByText("Auto mode allowed this").count()).toBe(0);
    await shot(page, "bypass-step");
    await page.context().close();
  });

  it("shows one row of tabs, and a second only for the pages inside Work and Library", async () => {
    const page = await open("tickets");
    const top = page.locator(".workspace-pages button");
    const inside = page.locator(".workspace-tabs button");
    expect(await top.allTextContents()).toEqual(["Chat", "Map", "Work", "Library"]);
    expect(await inside.allTextContents()).toEqual(["Plans", "Tickets", "Loops", "Runs"]);
    expect(await page.locator('.workspace-pages [aria-current="page"]').textContent()).toBe("Work");
    expect(await page.locator('.workspace-tabs [aria-current="page"]').textContent()).toBe("Tickets");
    await shot(page, "work-tabs");
    await inside.filter({ hasText: "Loops" }).click();
    expect(await sent(page)).toContainEqual({ type: "workspace_navigate", source: "tickets", destination: "loops" });
    // A tab goes back to the page last open in it, not always to its first.
    await post(page, { type: "workspace_ui_state", density: "compact", recent: ["tickets", "data"] });
    await page.waitForFunction(() => document.documentElement.dataset.density === "compact");
    await top.filter({ hasText: "Library" }).click();
    expect(await sent(page)).toContainEqual({ type: "workspace_navigate", source: "tickets", destination: "data" });
    const chat = await open();
    expect(await chat.locator(".workspace-tabs").count()).toBe(0);
    await chat.context().close();
    await page.context().close();
  });

  it("says on the Chat tab what the agent is doing while another page is up", async () => {
    const page = await open("planning");
    await post(page, { type: "workspace_ui_state", density: "comfortable", recent: [], chat: "needs_you" });
    await page.getByRole("button", { name: "Chat, the agent needs you" }).waitFor();
    await post(page, { type: "workspace_ui_state", density: "comfortable", recent: [], chat: "idle" });
    await page.getByRole("button", { name: "Chat", exact: true }).waitFor();
    expect(await page.locator(".workspace-status").count()).toBe(0);
    await page.context().close();
  });

  it("moves a page to an editor tab and back", async () => {
    const page = await open("tickets");
    await page.getByRole("button", { name: "Open in an editor tab" }).click();
    expect(await sent(page)).toContainEqual({ type: "workspace_open_editor", source: "tickets" });
    // The host marks the page it opens there, and the tab already says which page it is.
    await page.goto(`${page.url()}&place=editor`);
    await page.getByRole("button", { name: "Show in the sidebar" }).click();
    expect(await sent(page)).toContainEqual({ type: "workspace_dock", source: "tickets" });
    expect(await page.locator(".workspace-pages, .workspace-tabs").count()).toBe(0);
    // Its buttons are still there.
    await page.getByRole("button", { name: "New ticket" }).waitFor();
    await page.context().close();
  });

  it("brings a half-written ticket and skill back after the pane showed something else", async () => {
    const tickets = await open("tickets");
    await tickets.getByRole("button", { name: "New ticket", exact: true }).click();
    await tickets.locator(".ticket-form-title").fill("Login loops on expired token");
    await tickets.reload();
    await tickets.getByRole("dialog", { name: "New ticket" }).waitFor();
    expect(await tickets.locator(".ticket-form-title").inputValue()).toBe("Login loops on expired token");
    // Closing it is a decision, so the next one starts empty.
    await tickets.getByRole("button", { name: "Cancel" }).click();
    await tickets.getByRole("button", { name: "New ticket", exact: true }).click();
    expect(await tickets.locator(".ticket-form-title").inputValue()).toBe("");
    await tickets.context().close();

    const skills = await open("skills");
    await skills.locator(".workspace-slot").getByRole("button", { name: "New skill" }).click();
    const prompt = skills.getByPlaceholder(/How we cut a release here/);
    await prompt.fill("How we ship");
    await skills.reload();
    await prompt.waitFor();
    expect(await prompt.inputValue()).toBe("How we ship");
    await skills.context().close();
  });
});
