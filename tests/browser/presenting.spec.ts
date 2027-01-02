import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { isEventStream, toolHandlerFor } from "../../src/agent/tool-handlers.js";
import type { ToolHost } from "../../src/agent/tool-host.js";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { presenterPage } from "../../src/deck/outputs.js";
import { dataUrl, loadDeck, readDeckSource, readyDeck } from "../../src/deck/prepare.js";
import { libraryCard, libraryPreview } from "../../src/library/library-page.js";
import { renderPreview } from "../../src/preview-render.js";
import { resolveToolDispatch } from "../../src/tools/definitions.js";
import { SCENE, writeSample } from "./helpers/sample-deck.js";

/* What the user gets to see: the card in a reply for something the agent made, and the tab a
   presentation is shown in. Both are the real pages, under the rules VS Code runs them by. */

interface FixtureWindow extends Window { __messages: Array<{ type?: string; [key: string]: unknown }>; __state: unknown; __violations: string[] }
type Result = Record<string, any>;

const workspace = path.resolve(`.tmp-presenting-${process.pid}`);
const runner = new ChromiumRunner();
const keep = process.env["KEEP_PREVIEWS"];
const root = path.resolve("out/webview");
const chrome = process.platform === "win32"
  ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync)
  : undefined;
let browser: Browser;
let server: http.Server;
let shownPage = "";

const host = {
  opts: { workspaceRoot: workspace, browserRunner: runner },
  signal: undefined, takes: () => false, editsAllowed: () => true,
  projectCss: () => ({ css: "", origin: "none" }), noteBrowserResult: () => undefined, browserUnavailable: () => false,
  journalBeforeApply: () => undefined, saveCheckpoint: () => undefined, setPendingGate: () => ({ type: "gate" }),
} as unknown as ToolHost;
async function show(input: Result): Promise<Result> {
  const { runtimeType } = resolveToolDispatch("ui_show")!;
  const value = await toolHandlerFor(runtimeType)(host, { tc: { type: "tool_use", id: "t", name: "ui_show", input }, runtimeType, payload: input, mcpDestructive: false, batch: { descriptions: new Map() } });
  if (!isEventStream(value)) return value as Result;
  for (;;) { const next = await value.next(); if (next.done) return next.value as Result; }
}

async function open(address: string, size: { width: number; height: number }): Promise<Page> {
  const page = await browser.newPage({ viewport: size });
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    const win = window as unknown as FixtureWindow & { acquireVsCodeApi: unknown };
    win.__messages = [];
    win.__violations = [];
    document.addEventListener("securitypolicyviolation", (event) => { win.__violations.push(`${event.effectiveDirective} ${event.blockedURI}`); });
    win.acquireVsCodeApi = () => ({ postMessage: (m: { type?: string }) => win.__messages.push(m), getState: () => win.__state ?? {}, setState: (state: unknown) => { win.__state = state; } });
  });
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/${address}`);
  return page;
}
const sent = (page: Page, type: string) => page.evaluate((wanted) => (window as unknown as FixtureWindow).__messages.filter((message) => message.type === wanted), type);
const violations = (page: Page) => page.evaluate(() => (window as unknown as FixtureWindow).__violations);
const post = (page: Page, message: Record<string, unknown>) => page.evaluate((m) => window.postMessage(m, "*"), message);
const picture = async (page: Page, name: string): Promise<void> => { if (keep) await page.screenshot({ path: path.join(keep, `${name}.png`) }); };

beforeAll(async () => {
  fs.mkdirSync(workspace, { recursive: true });
  if (keep) fs.mkdirSync(keep, { recursive: true });
  writeSample(workspace);
  fs.writeFileSync(path.join(workspace, "free.deck.md"), "# Free\n\n---\n\n## Drawn by hand\n\n```html\n<style>.dial{width:220px;height:220px;border-radius:50%;background:var(--accent)}</style><div class=\"dial\" id=\"dial\"></div>\n```\n");
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    if (url.pathname === "/deck") { res.setHeader("content-type", "text/html"); res.end(shownPage); return; }
    if (url.pathname === "/") {
      res.setHeader("content-type", "text/html");
      res.end(fs.readFileSync(path.join(root, "shell.html"), "utf8").replaceAll("{{cspSource}}", "'self'").replaceAll("{{nonce}}", "testnonce").replaceAll("{{fontsBase}}", "/fonts").replaceAll("{{scriptUri}}", "/webview.js"));
      return;
    }
    const target = path.resolve(root, `.${url.pathname}`);
    if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) { res.writeHead(404); res.end(); return; }
    res.setHeader("content-type", url.pathname.endsWith(".js") ? "text/javascript" : url.pathname.endsWith(".css") ? "text/css" : "application/octet-stream");
    res.end(fs.readFileSync(target));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  browser = await chromium.launch({ headless: true, executablePath: chrome });
});
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await runner.dispose();
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("something the agent made, in its reply", () => {
  // The library outlives a failed attempt, so each one keeps its piece under a name of its own.
  let attempts = 0;

  it("is there to use: a chart at once, a deck and a scene when they are asked for", async () => {
    const chart = await show({ type: "chart", title: "Weekly signups", content: JSON.stringify({ type: "bar", x: "week", y: "n", labels: true, data: [{ week: "W1", n: 12 }, { week: "W2", n: 19 }, { week: "W3", n: 31 }] }) });
    const deck = await show({ type: "deck", title: "Moving search", content: "review.deck.md", about: "Ten slides for the platform review" });
    const scene = await show({ type: "script", title: "Cluster fly-over", content: SCENE });
    for (const each of [chart, deck, scene]) expect(each).toMatchObject({ ok: true, shown: true });
    expect([chart.kind, deck.kind, scene.kind]).toEqual(["diagram", "deck", "scene"]);

    const page = await open("", { width: 420, height: 1_400 });
    await page.getByRole("button", { name: "Settings", exact: true }).waitFor();
    // The host's side of it, as chat-provider.ts answers.
    let answering = true;
    const answered = new Set<string>();
    const answer = (async () => {
      while (answering) {
        const asked = (await Promise.all(["library_card", "library_show"].map((type) => sent(page, type)))).flat();
        for (const { type, name } of asked) {
          if (answered.has(`${type}${name}`)) continue;
          answered.add(`${type}${name}`);
          await post(page, type === "library_card" ? { type, ...libraryCard(workspace, String(name)) } : { type: "library_preview", ...await libraryPreview(workspace, String(name), runner), projectCss: "" });
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    })();
    await post(page, { type: "stream_start", id: "turn" });
    for (const [index, result] of [chart, deck, scene].entries()) {
      await post(page, { type: "stream_tool_call", id: "turn", toolCallId: `show-${index}`, toolName: "ui_show", input: { title: result.title } });
      await post(page, { type: "stream_tool_result", id: "turn", toolCallId: `show-${index}`, toolName: "ui_show", ok: true, result });
    }
    await post(page, { type: "stream_end", id: "turn" });

    const card = (name: string) => page.locator(`.shown-card[data-shown="${name}"]`);
    await card(chart.library).locator("svg").filter({ hasText: "W3" }).first().waitFor();
    await card(deck.library).locator(".shown-picture > img").waitFor();
    expect(await card(deck.library).locator("iframe").count()).toBe(0);
    await picture(page, "cards");

    await card(deck.library).getByRole("button", { name: "Present" }).click();
    expect(await sent(page, "library_present")).toEqual([{ type: "library_present", name: deck.library }]);
    await card(deck.library).getByRole("button", { name: /^Open .* live$/ }).click();
    await card(deck.library).getByText("1 / 10").waitFor({ timeout: 25_000 });
    await card(deck.library).getByRole("button", { name: /^Next slide/ }).click();
    await card(deck.library).getByRole("button", { name: /^Next slide/ }).click();
    await card(deck.library).getByText("3 / 10").waitFor();
    // One card going live leaves the others as they were.
    expect(await card(chart.library).locator("svg").filter({ hasText: "W3" }).count()).toBeGreaterThan(0);
    await page.waitForTimeout(400);
    await picture(page, "cards-live");
    await card(deck.library).getByRole("button", { name: /^Comment on this slide/ }).click();
    await page.getByText("Moving search, slide 3. Latency fell in two steps").waitFor();
    await card(scene.library).getByRole("button", { name: /^Open .* live$/ }).click();
    await card(scene.library).getByRole("button", { name: /^(Play|Pause)/ }).waitFor({ timeout: 25_000 });

    await page.setViewportSize({ width: 298, height: 1_400 });
    await page.waitForTimeout(300);
    await picture(page, "cards-298");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(298);
    expect(await page.locator(".shown-card").evaluateAll((cards) => cards.every((each) => each.scrollWidth <= each.clientWidth + 1))).toBe(true);
    answering = false;
    await answer;
    await page.close();
  }, 120_000);

  it("has one card however often it is shown, and a new version takes its place while it is open", async () => {
    const walk = (color: string) => `${SCENE.replace("#0c1220", color)}\ndocument.body.dataset.version = "${color}";\n`;
    const name = `town-walk-${(attempts += 1)}`;
    const first = await show({ type: "script", name, title: "Town walk", content: walk("#204060") });
    const again = await show({ library: name });
    for (const each of [first, again]) expect(each).toMatchObject({ ok: true, shown: true, library: name });

    const page = await open("", { width: 420, height: 1_000 });
    await page.getByRole("button", { name: "Settings", exact: true }).waitFor();
    let answering = true;
    let handled = 0;
    const answer = (async () => {
      while (answering) {
        const asked = await page.evaluate(() => (window as unknown as FixtureWindow).__messages);
        for (const { type, name } of asked.slice(handled)) {
          if (type === "library_card") await post(page, { type, ...libraryCard(workspace, String(name)) });
          if (type === "library_show") await post(page, { type: "library_preview", ...await libraryPreview(workspace, String(name), runner), projectCss: "" });
        }
        handled = asked.length;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    })();
    const showing = async (id: string, result: Result): Promise<void> => {
      await post(page, { type: "stream_tool_call", id: "turn", toolCallId: id, toolName: "ui_show", input: { title: "Town walk" } });
      await post(page, { type: "stream_tool_result", id: "turn", toolCallId: id, toolName: "ui_show", ok: true, result });
    };
    const cards = page.locator(".shown-card");
    // A card can give up on a scene, and then it says why.
    const version = async (color: string): Promise<void> => {
      await cards.frameLocator("iframe").locator(`body[data-version="${color}"]`).waitFor({ state: "attached", timeout: 50_000 })
        .catch(async (error: unknown) => { throw new Error(`No ${color} in the card, which says: ${await cards.innerText()}`, { cause: error }); });
    };

    try {
      await post(page, { type: "stream_start", id: "turn" });
      await showing("show-1", first);
      await cards.getByRole("button", { name: "Open Town walk live" }).click();
      await version("#204060");
      // Without a graphics card a scene that goes on playing leaves next to no time for the one that replaces it.
      await cards.getByRole("button", { name: /^Pause/ }).click({ timeout: 25_000 });
      await cards.locator("iframe").evaluate((frame) => { (frame as HTMLElement).dataset.same = "yes"; });

      await showing("show-2", again);
      await page.waitForTimeout(600);
      expect(await cards.count()).toBe(1);
      // Nothing changed, so what the user has open is left alone.
      expect(await cards.locator('iframe[data-same="yes"]').count()).toBe(1);
      await picture(page, "card-once");

      await showing("show-3", await show({ type: "script", name, title: "Town walk, fitted", content: walk("#604020"), replace: true }));
      await version("#604020");
      expect(await cards.count()).toBe(1);
      expect(await cards.getAttribute("aria-label")).toBe("Town walk, fitted");
    } finally {
      answering = false;
      await answer.catch(() => undefined);
      await page.close();
    }
  }, 180_000);
});

async function present(name: string): Promise<Page> {
  const source = readDeckSource(workspace, name);
  if ("error" in source) throw new Error(source.error);
  const made = await loadDeck(source, { workspaceRoot: workspace, runner });
  if (!made.ok) throw new Error(made.error);
  shownPage = await presenterPage(readyDeck(made.deck, dataUrl), { nonce: "n", deck: name, policy: "default-src 'none'; img-src data:; media-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src 'nonce-n'" });
  return open("deck", { width: 1_000, height: 680 });
}

describe("a presentation in its tab", () => {
  it("is gone through by keys and clicks, with notes, an overview and ways to save it", async () => {
    const page = await present("review.deck.md");
    const at = () => page.locator(".bar .at").textContent();
    expect(await at()).toBe("1 / 10");
    await picture(page, "present-1");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("n");
    await page.getByRole("note").filter({ hasText: "includes the new cache" }).waitFor();
    await page.keyboard.press("PageDown");
    await picture(page, "present-notes");
    await page.keyboard.press("n");
    await page.locator("#deck").click({ position: { x: 700, y: 300 } });
    expect(await at()).toBe("4 / 10");
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => page.locator(".slide.on video").evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(0.2);
    await page.keyboard.press("o");
    await picture(page, "present-overview");
    await page.getByRole("button", { name: /^Slide 8:/ }).click();
    expect(await at()).toBe("8 / 10");
    await page.getByRole("button", { name: "Save as…" }).click();
    await picture(page, "present-save");
    await page.getByRole("button", { name: "PowerPoint", exact: true }).click();
    expect(await sent(page, "save")).toEqual([{ type: "save", at: 7, format: "pptx" }]);
    await page.getByRole("button", { name: "Edit the slides as text" }).click();
    expect(await sent(page, "edit")).toEqual([{ type: "edit", at: 7 }]);
    expect(await page.evaluate(() => (window as unknown as FixtureWindow).__state)).toEqual({ at: 7, notes: false, deck: "review.deck.md" });
    await post(page, { type: "said", text: "Saved" });
    await page.getByRole("status").filter({ hasText: "Saved" }).waitFor();
    expect(await violations(page)).toEqual([]);
    await page.close();
  }, 60_000);

  it("shows a slide written as HTML, in the tab and to the agent", async () => {
    const page = await present("free.deck.md");
    await page.keyboard.press("ArrowRight");
    expect(await page.locator(".slide.on #dial").evaluate((dial) => [dial.clientWidth, getComputedStyle(dial).borderRadius])).toEqual([220, "50%"]);
    await page.close();
    const seen = await renderPreview(runner, { type: "deck", content: "free.deck.md", moments: ["2"] }, { workspaceRoot: workspace });
    expect(seen.error).toBeUndefined();
    if (keep) fs.writeFileSync(path.join(keep, "free.jpg"), Buffer.from(seen.dataUrl!.split(",")[1]!, "base64"));
  }, 60_000);
});
