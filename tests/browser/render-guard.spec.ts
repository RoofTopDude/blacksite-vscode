import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";

/* The render guard and the diagram limits, against the real built chat webview.

   The host half (src/render-guard-store.ts) is unit-tested; this covers the webview half: a heavy
   reply asks the host before it is drawn and reports back once it has been, a reply the host has
   quarantined is shown as plain text with a way to draw it, and a message with many diagrams draws
   only the first few until asked. */

interface FixtureWindow extends Window {
  __messages: Array<Record<string, unknown>>;
  __autoAck: boolean;
}

const diagram = (n: number) => ["```mermaid", "flowchart TD", `  A${n}[start ${n}] --> B${n}[end ${n}]`, "```"].join("\n");
const MANY = ["Eight diagrams:", "", ...Array.from({ length: 8 }, (_, i) => diagram(i))].join("\n\n");
const LONG = `${"A long paragraph of prose that keeps going. ".repeat(400)}\n\nThe end.`;

/** Same FNV-1a key as lib/render-guard.ts, so the test can quarantine a reply in advance. */
function renderKey(raw: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(36)}-${raw.length.toString(36)}`;
}

describe("built chat webview — render guard", () => {
  let browser: Browser;
  let page: Page;
  let server: http.Server;
  const root = path.resolve("out/webview");

  async function load(): Promise<void> {
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    await page.getByRole("button", { name: "Settings", exact: true }).waitFor();
  }

  async function sendReply(turn: string, reply: string): Promise<void> {
    await page.evaluate(({ turn, reply }) => {
      window.postMessage({ type: "stream_start", id: turn }, "*");
      window.postMessage({ type: "stream_delta", id: turn, text: reply }, "*");
      window.postMessage({ type: "stream_end", id: turn, stopReason: "end_turn" }, "*");
    }, { turn, reply });
  }

  const messages = (type: string) => page.evaluate((t) => (window as unknown as FixtureWindow).__messages.filter((m) => m.type === t), type);

  beforeAll(async () => {
    if (!fs.existsSync(path.join(root, "shell.html"))) throw new Error("Run npm run build before npm run test:browser.");
    server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://fixture").pathname;
      if (pathname === "/") {
        res.setHeader("content-type", "text/html");
        res.end(fs.readFileSync(path.join(root, "shell.html"), "utf8")
          .replaceAll("{{cspSource}}", "'self'").replaceAll("{{nonce}}", "testnonce")
          .replaceAll("{{fontsBase}}", "/fonts").replaceAll("{{scriptUri}}", "/webview.js"));
        return;
      }
      const target = path.resolve(root, `.${pathname}`);
      if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) { res.writeHead(404); res.end(); return; }
      res.setHeader("content-type", pathname.endsWith(".js") ? "text/javascript" : "application/octet-stream");
      res.end(fs.readFileSync(target));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const executablePath = process.platform === "win32"
      ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync)
      : undefined;
    browser = await chromium.launch({ headless: true, executablePath });
    page = await browser.newPage({ viewport: { width: 680, height: 960 } });
    await page.addInitScript(() => {
      const win = window as unknown as FixtureWindow & { acquireVsCodeApi: unknown };
      win.__messages = [];
      win.__autoAck = true;
      win.acquireVsCodeApi = () => ({
        // A host that answers the guard the way chat-provider.ts does.
        postMessage: (message: Record<string, unknown>) => {
          win.__messages.push(message);
          if (message.type === "render_guard_arm" && win.__autoAck) {
            setTimeout(() => window.postMessage({ type: "render_guard_armed", keys: message.keys }, "*"), 0);
          }
        },
        getState: () => ({}),
        setState: () => undefined,
      });
    });
  });

  afterAll(async () => {
    await browser?.close();
    if (server) await new Promise<void>((r) => server.close(() => r()));
  });

  it("asks the host before drawing a heavy reply, and reports back once it is drawn", async () => {
    await load();
    await sendReply("turn-long", LONG);
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".md p")).some((p) => p.textContent?.includes("The end.")));
    await page.waitForFunction(() => (window as unknown as FixtureWindow).__messages.some((m) => m.type === "render_guard_release"));
    const key = renderKey(LONG);
    const armed = (await messages("render_guard_arm")).flatMap((m) => m.keys as string[]);
    const released = (await messages("render_guard_release")).flatMap((m) => m.keys as string[]);
    expect(armed).toContain(key);
    expect(released).toContain(key);
    expect(await page.locator(".md-guard-notice").count()).toBe(0);
  });

  it("leaves a short reply alone", async () => {
    await load();
    await sendReply("turn-short", "Just **a** sentence.");
    await page.locator(".md strong").waitFor();
    expect(await messages("render_guard_arm")).toEqual([]);
  });

  it("draws anyway when the host never answers", async () => {
    await load();
    await page.evaluate(() => { (window as unknown as FixtureWindow).__autoAck = false; });
    await sendReply("turn-silent", LONG);
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".md p")).some((p) => p.textContent?.includes("The end.")), undefined, { timeout: 5_000 });
  });

  it("shows a quarantined reply as plain text, and draws it on request", async () => {
    await load();
    await page.evaluate((key) => window.postMessage({ type: "render_quarantine", keys: [key] }, "*"), renderKey(LONG));
    await sendReply("turn-quarantined", LONG);
    const notice = page.locator(".md-guard-notice");
    await notice.waitFor();
    expect(await notice.textContent()).toContain("Shown as plain text");
    expect(await page.locator(".md p").count()).toBe(0);
    expect(await messages("render_guard_arm")).toEqual([]);

    await notice.getByRole("button", { name: "Draw it" }).click();
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".md p")).some((p) => p.textContent?.includes("The end.")));
    expect(await page.locator(".md-guard-notice").count()).toBe(0);
    expect(await messages("render_guard_unquarantine")).toEqual([{ type: "render_guard_unquarantine", key: renderKey(LONG) }]);
  });

  it("draws the first six diagrams of a message and holds the rest behind a Draw button", async () => {
    await load();
    await sendReply("turn-many", MANY);
    await page.waitForFunction(
      () => document.querySelectorAll(".cb-mermaid.is-rendered, .cb-mermaid.is-failed").length === 6
        && document.querySelectorAll(".cb-mermaid.is-deferred").length === 2,
      undefined,
      { timeout: 20_000 },
    );
    const held = page.locator(".cb-mermaid.is-deferred").first();
    expect(await held.locator(":scope > pre").isVisible()).toBe(true);
    await held.getByRole("button", { name: "Draw", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll(".cb-mermaid.is-rendered").length === 7, undefined, { timeout: 20_000 });
  });
});
