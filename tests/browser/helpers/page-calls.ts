/* A built page in a real browser, with its calls (src/webview-calls.ts) answered by the test. */
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { asFailure } from "../../../src/webview-calls.js";

export type Answer = (op: string, input: never, signal: AbortSignal) => unknown;

export class PageCalls {
  private constructor(private readonly _browser: Browser, private readonly _server: http.Server, private readonly _base: string) {}
  readonly problems: string[] = [];

  static async start(): Promise<PageCalls> {
    const root = path.resolve("out/webview");
    const server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://fixture");
      if (url.pathname === "/") {
        response.setHeader("content-type", "text/html");
        response.end(fs.readFileSync(path.join(root, "shell.html"), "utf8").replaceAll("{{cspSource}}", "'self'").replaceAll("{{nonce}}", "testnonce").replaceAll("{{fontsBase}}", "/fonts").replaceAll("{{scriptUri}}", `/${url.searchParams.get("app")}.js`));
        return;
      }
      const target = path.resolve(root, `.${url.pathname}`);
      if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) { response.writeHead(404); response.end(); return; }
      response.setHeader("content-type", target.endsWith(".js") ? "text/javascript" : "application/octet-stream");
      response.end(fs.readFileSync(target));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const executablePath = process.platform === "win32" ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync) : undefined;
    return new PageCalls(await chromium.launch({ headless: true, executablePath }), server, `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  }

  async stop(): Promise<void> {
    await this._browser.close();
    await new Promise<void>((resolve) => this._server.close(() => resolve()));
  }

  /** `sent` collects what the page says that is not a call. */
  async open(app: string, answer: Answer, { width = 606, height = 640, sent = [] as unknown[] } = {}): Promise<Page> {
    const page = await this._browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(8_000);
    page.on("pageerror", (error) => this.problems.push(error.message));
    page.on("console", (message) => { if (["error", "warning"].includes(message.type()) && !message.text().includes("404")) this.problems.push(message.text()); });
    const running = new Map<number, AbortController>();
    const say = (message: unknown): Promise<void> => page.evaluate((value) => window.postMessage(value, "*"), message).catch(() => undefined);
    await page.exposeFunction("toHost", async (message: { type: string; call: number; op: string; input: never }) => {
      if (message.type === "workspace_ui_ready") { void say({ type: "workspace_ui_state", density: "comfortable", recent: [], chat: "idle" }); return; }
      if (message.type === "call_stop") { running.get(message.call)?.abort(); return; }
      if (message.type !== "call") { sent.push(message); return; }
      const stop = new AbortController();
      running.set(message.call, stop);
      const reply = await (async () => { try { return { output: await answer(message.op, message.input, stop.signal) }; } catch (error) { return { failure: asFailure(error) }; } })();
      void say({ type: "call_reply", call: message.call, ...reply });
    });
    await page.addInitScript(() => {
      (window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
        postMessage: (message: unknown) => (window as unknown as { toHost: (message: unknown) => void }).toHost(message),
        getState: () => JSON.parse(sessionStorage.getItem("state") ?? "{}"),
        setState: (value: unknown) => sessionStorage.setItem("state", JSON.stringify(value)),
      });
    });
    await page.goto(`${this._base}/?app=${app}`);
    return page;
  }
}

export const tell = (page: Page, message: unknown): Promise<void> => page.evaluate((value) => window.postMessage(value, "*"), message);
export const overflows = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
