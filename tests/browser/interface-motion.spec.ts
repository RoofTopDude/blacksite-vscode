import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { WORKSPACE_DESTINATIONS } from "../../src/shared/workspace-navigation";

/* The shared interaction layer every panel gets: the launcher, the tooltip layer, animated
   disclosures, and the chat's empty state as a way into the other surfaces. */
describe("interface motion and discovery", () => {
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

  async function open(app = "webview"): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: 400, height: 800 } });
    await page.addInitScript(() => {
      const win = window as unknown as { acquireVsCodeApi: () => unknown; messages: unknown[] };
      win.messages = [];
      win.acquireVsCodeApi = () => ({
        postMessage: (message: unknown) => win.messages.push(message),
        getState: () => ({}),
        setState: () => undefined,
      });
    });
    await page.goto(`${base}/?app=${app}`);
    await page.getByRole("button", { name: "Switch workspace view" }).waitFor();
    return page;
  }
  const sent = (page: Page) => page.evaluate(() => (window as unknown as { messages: unknown[] }).messages);

  it("lists every surface with what it is for, marks the current one, and walks by keyboard", async () => {
    const page = await open("tickets");
    await page.getByRole("button", { name: "Switch workspace view" }).click();
    const launcher = page.getByRole("dialog", { name: "Workspace views" });
    for (const entry of WORKSPACE_DESTINATIONS) {
      await launcher.getByText(entry.description, { exact: true }).waitFor();
    }
    expect(await launcher.getByRole("group").count()).toBe(3); // Start, Work, Library
    const current = launcher.getByRole("button", { name: "Tickets", exact: true });
    expect(await current.getAttribute("aria-current")).toBe("page");
    // Focus starts on the current surface; arrows move between surfaces.
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Tickets");
    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("Ticket loops");
    await page.keyboard.press("Enter");
    expect(await sent(page)).toContainEqual({ type: "workspace_navigate", source: "tickets", destination: "loops" });
    await page.close();
  });

  it("shows a title as a styled tooltip, holds the native one aside, and restores it", async () => {
    const page = await open();
    const history = page.getByRole("button", { name: "Conversation history" });
    const title = await history.getAttribute("title");
    expect(title).toBeTruthy();
    await history.hover();
    const tip = page.locator("#bls-tip");
    await page.waitForFunction(() => document.getElementById("bls-tip")?.dataset.state === "open");
    expect(await tip.textContent()).toBe(title);
    expect(await history.getAttribute("title")).toBeNull();
    expect(await history.getAttribute("aria-describedby")).toContain("bls-tip");
    // The name a screen reader announces does not change while the title is held.
    expect(await history.getAttribute("aria-label")).toBe("Conversation history");
    // Onto untitled text: leaving the control releases it.
    await page.locator(".welcome-lede").hover();
    await page.waitForFunction(() => document.getElementById("bls-tip")?.dataset.state === "closed");
    expect(await history.getAttribute("title")).toBe(title);
    expect(await history.getAttribute("aria-describedby")).toBeNull();
    await page.close();
  });

  it("keeps an icon-only control named while its title is held for the tooltip", async () => {
    const page = await open();
    await page.evaluate(() => {
      const button = document.createElement("button");
      button.id = "probe";
      button.title = "Probe tooltip";
      button.style.cssText = "position:fixed;left:150px;top:300px;width:30px;height:30px";
      document.body.appendChild(button);
    });
    const probe = page.locator("#probe");
    await probe.hover();
    await page.waitForFunction(() => document.getElementById("bls-tip")?.dataset.state === "open");
    expect(await probe.getAttribute("aria-label")).toBe("Probe tooltip");
    await page.locator(".welcome-lede").hover();
    await page.waitForFunction(() => document.getElementById("probe")?.getAttribute("title") === "Probe tooltip");
    expect(await probe.getAttribute("aria-label")).toBeNull();
    await page.close();
  });

  it("unfolds a stretch of work both ways and unmounts what it folds away", async () => {
    const page = await open();
    await page.evaluate(() => window.postMessage({ type: "history_restored", messages: [
      { role: "user", content: "Where is the index job?" },
      { role: "assistant", content: [
        { type: "tool_use", id: "t1", name: "file_search", input: { pattern: "runIndexJob" } },
        { type: "tool_use", id: "t2", name: "file_read", input: { path: "src/graph/index-job.ts" } },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "t1", content: "src/graph/index-job.ts:42" },
        { type: "tool_result", tool_use_id: "t2", content: "export async function runIndexJob() {}" },
      ] },
      { role: "assistant", content: [{ type: "text", text: "It lives in src/graph/index-job.ts." }] },
    ] }, "*"));
    // The line says what was done, so opening it is for the details and not for the gist.
    const summary = page.getByRole("button", { name: "Searched runIndexJob, read index-job.ts" });
    await summary.waitFor();
    await summary.click();
    const unfold = page.locator(".activity-line + .unfold").first();
    await page.waitForFunction(() => document.querySelector(".activity-line + .unfold")?.hasAttribute("data-settled") === true);
    expect(await unfold.getAttribute("data-expanded")).toBe("true");
    expect(await unfold.getByRole("button").first().isVisible()).toBe(true);
    await summary.click();
    await page.waitForFunction(() => document.querySelector(".activity-line + .unfold") === null);
    expect(await summary.getAttribute("aria-expanded")).toBe("false");
    await page.close();
  });

  it("still opens and closes folds with reduced motion, where no transition runs", async () => {
    const page = await open();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => window.postMessage({ type: "history_restored", messages: [
      { role: "user", content: "List the files." },
      { role: "assistant", content: [
        { type: "tool_use", id: "a", name: "file_list", input: { path: "." } },
        { type: "tool_use", id: "b", name: "file_list", input: { path: "src" } },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "a", content: "src" },
        { type: "tool_result", tool_use_id: "b", content: "index.ts" },
      ] },
    ] }, "*"));
    const summary = page.getByRole("button", { name: "Listed the project root and src" });
    await summary.click();
    await page.waitForFunction(() => document.querySelector(".activity-line + .unfold")?.hasAttribute("data-settled") === true);
    expect(await page.locator(".activity-line + .unfold").evaluate((node) => getComputedStyle(node).transitionDuration.split(",").every((part) => parseFloat(part) === 0))).toBe(true);
    await summary.click();
    await page.waitForFunction(() => document.querySelector(".activity-line + .unfold") === null);
    await page.close();
  });

  it("turns chevrons by transitioning the property Tailwind's rotate utilities set", async () => {
    const page = await open();
    const transition = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.className = "disclosure rotate-90";
      document.body.appendChild(probe);
      return getComputedStyle(probe).transitionProperty;
    });
    expect(transition.split(",").map((part) => part.trim())).toContain("rotate");
    await page.close();
  });

  it("offers the other surfaces from an empty chat and opens the launcher for the rest", async () => {
    const page = await open();
    await page.getByRole("button", { name: "Codebase map" }).click();
    expect(await sent(page)).toContainEqual({ type: "workspace_navigate", source: "chat", destination: "map" });
    await page.getByRole("button", { name: "All views" }).click();
    await page.getByRole("dialog", { name: "Workspace views" }).waitFor();
    await page.close();
  });

  it("puts a command picked from /help into the composer", async () => {
    const page = await open();
    const composer = page.getByRole("combobox", { name: "Message" });
    await composer.fill("/help");
    await composer.press("Enter");
    await page.getByRole("button", { name: /\/model <name>/ }).click();
    await page.waitForFunction(() => (document.querySelector("textarea[aria-label='Message']") as HTMLTextAreaElement | null)?.value === "/model ");
    expect(await page.getByText("Slash commands").count()).toBe(0);
    await page.close();
  });
});
