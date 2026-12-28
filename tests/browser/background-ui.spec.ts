import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";

describe("work in the background", () => {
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

  it("shows what runs in the background, beside what the agent does, and stops it on request", async () => {
    const page = await open();
    const call = (toolCallId: string, toolName: string, input: unknown) => post(page, { type: "stream_tool_call", id: "t", toolCallId, toolName, input });
    await post(page, { type: "stream_start", id: "t" });
    await call("build", "shell_run", { command: "npm", args: ["run", "build"], background: "tell you whether the release compiles" });
    await post(page, { type: "stream_tool_background", id: "t", toolCallId: "build", purpose: "tell you whether the release compiles" });
    await call("read", "file_read", { path: "src/auth/refresh.ts" });

    const line = page.locator(".status-background");
    await line.waitFor();
    expect(await line.innerText()).toContain("npm run build");
    // The headline is the step the agent is on, not the older call.
    expect(await page.locator(".status-now").innerText()).toContain("refresh.ts");
    await page.waitForTimeout(process.env["UI_SHOTS"] ? 500 : 0);
    await shot(page, "background-working");

    await line.click();
    await page.getByText("In the background, for: tell you whether the release compiles").waitFor();
    await page.waitForTimeout(process.env["UI_SHOTS"] ? 500 : 0);
    await shot(page, "background-open");
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    expect(await sent(page)).toContainEqual({ type: "stop_background", toolCallId: "build" });

    await post(page, { type: "stream_tool_result", id: "t", toolCallId: "read", toolName: "file_read", ok: true, result: { ok: true, content: "x" }, elapsedMs: 5 });
    await post(page, { type: "stream_provider_activity", id: "t", phase: "background", message: "Waiting for `npm run build`" });
    await page.locator(".status-now", { hasText: "Waiting for" }).waitFor();
    expect(await line.count()).toBe(0);
    await shot(page, "background-waiting");

    await post(page, { type: "stream_tool_result", id: "t", toolCallId: "build", toolName: "shell_run", ok: true, result: { ok: true, stdout: "done", exitCode: 0 }, elapsedMs: 42_000 });
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "detached" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.close();
  });
});
