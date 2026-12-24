/* The chat page is unloaded when another page takes its place in the sidebar. These drive two real
   copies of it, handing one's state to the other the way the host does (src/chat/page-handoff.ts),
   and compare the result with a page that was never left. */
import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { PageHandoff } from "../../src/chat/page-handoff.js";

type Message = Record<string, unknown>;

describe("leaving the chat page and coming back", () => {
  let browser: Browser;
  let server: http.Server;
  let base: string;
  const root = path.resolve("out/webview");
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fixture");
      if (url.pathname === "/") {
        res.setHeader("content-type", "text/html");
        res.end(fs.readFileSync(path.join(root, "shell.html"), "utf8").replaceAll("{{cspSource}}", "'self'").replaceAll("{{nonce}}", "testnonce").replaceAll("{{fontsBase}}", "/fonts").replaceAll("{{scriptUri}}", "/webview.js"));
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

  async function open(): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: 400, height: 700 } });
    await page.addInitScript(() => {
      const win = window as unknown as { acquireVsCodeApi: () => unknown; messages: unknown[] };
      win.messages = [];
      win.acquireVsCodeApi = () => ({ postMessage: (message: unknown) => win.messages.push(message), getState: () => ({}), setState: () => undefined });
    });
    await page.goto(base);
    await page.waitForFunction(() => (window as unknown as { messages: { type: string }[] }).messages.some((message) => message.type === "ready"));
    return page;
  }
  const post = (page: Page, messages: Message[]): Promise<void> => page.evaluate((list) => { for (const message of list) window.postMessage(message, "*"); }, messages);
  const text = (page: Page): Promise<string> => page.evaluate(() => (document.querySelector("#root") as HTMLElement).innerText.replace(/\b\d+(\.\d+)?m?s\b/g, "0s"));
  const settle = (page: Page): Promise<void> => page.waitForTimeout(450);
  async function park(page: Page): Promise<string> {
    await post(page, [{ type: "page_park" }]);
    const state = await page.waitForFunction(() => (window as unknown as { messages: { type: string; state?: string }[] }).messages.find((message) => message.type === "page_state")?.state);
    return (await state.jsonValue())!;
  }

  const history: Message = { type: "history_restored", messages: Array.from({ length: 12 }, (_, i) => [
    { role: "user", content: `Question ${i}` },
    { role: "assistant", content: `Answer ${i}.\n\n${"A line of the reply that takes some room.\n\n".repeat(4)}` },
  ]).flat() };
  const before: Message[] = [
    history, { type: "page_restored" },
    { type: "stream_start", id: "turn_1", origin: "resume", seam: "Resumed from a checkpoint" },
    { type: "stream_iteration", id: "turn_1", iteration: 1 },
    { type: "stream_thinking", id: "turn_1", text: "Look at the config first." },
    { type: "stream_tool_call", id: "turn_1", toolCallId: "c1", toolName: "read_file", input: { path: "src/config.ts" } },
    { type: "stream_delta", id: "turn_1", text: "The config " },
  ];
  const after: Message[] = [
    { type: "stream_tool_result", id: "turn_1", toolCallId: "c1", toolName: "read_file", result: { ok: true, content: "export const limit = 4;" }, elapsedMs: 12 },
    { type: "stream_delta", id: "turn_1", text: "sets a limit" },
    { type: "stream_delta", id: "turn_1", text: " of four." },
    { type: "stream_usage", id: "turn_1", inputTokens: 900, outputTokens: 40, contextLength: 200_000, costUsd: 0.01 },
    { type: "stream_question_card", id: "turn_1", toolCallId: "q1", questions: [{ question: "Raise it?", options: [{ key: "y", label: "Yes" }, { key: "n", label: "No" }] }] },
  ];

  it("ends up exactly where a page that never left would be", async () => {
    const stayed = await open();
    await post(stayed, before);
    await settle(stayed);
    await post(stayed, after);
    await settle(stayed);

    const left = await open();
    await post(left, before);
    await settle(left);
    const handoff = new PageHandoff();
    handoff.accept(await park(left));
    for (const message of after) handoff.record(message);
    await left.close();
    const back = await open();
    await post(back, [...handoff.replay()!, { type: "page_restored" }]);
    await settle(back);

    const shown = await text(back);
    expect(shown).toContain("The config sets a limit of four.");
    expect(shown).toContain("Resumed from a checkpoint");
    expect(shown).toBe(await text(stayed));
    // The question can be answered, and the answer goes to the call that asked it.
    await back.getByRole("radio", { name: /Yes/ }).click();
    await back.getByRole("radio", { name: /Yes/, checked: true }).waitFor();
    await back.getByRole("button", { name: "Answer", exact: true }).click();
    const answer = await back.waitForFunction(() => (window as unknown as { messages: Message[] }).messages.find((message) => message.type === "question_card_answer"));
    expect(await answer.jsonValue()).toMatchObject({ toolCallId: "q1", answer: { keys: ["y"] } });
    await stayed.close();
    await back.close();
  });

  it("keeps an answer that was started but not sent", async () => {
    const left = await open();
    await post(left, [...before, ...after]);
    await left.getByRole("textbox", { name: "Answer in your own words" }).fill("Only for admins");
    await settle(left);
    const handoff = new PageHandoff();
    handoff.accept(await park(left));
    await left.close();

    const back = await open();
    await post(back, [...handoff.replay()!, { type: "page_restored" }]);
    expect(await back.getByRole("textbox", { name: "Answer in your own words" }).inputValue()).toBe("Only for admins");
    await back.close();
  });

  it("keeps a half-written message, and the place in the transcript while the reply grows below it", async () => {
    const left = await open();
    await post(left, before);
    await settle(left);
    await left.getByRole("combobox", { name: "Message", exact: true }).fill("and the tests?");
    const place = (page: Page): Promise<{ turn: string; top: number }> => page.evaluate(() => {
      const box = document.querySelector('[id^="turn-"]')!.closest(".overflow-y-auto")!;
      const turn = [...box.querySelectorAll('[id^="turn-"]')].find((el) => el.getBoundingClientRect().bottom > box.getBoundingClientRect().top)!;
      return { turn: (turn as HTMLElement).innerText.slice(0, 40), top: Math.round(turn.getBoundingClientRect().top - box.getBoundingClientRect().top) };
    });
    await left.evaluate(() => { const box = document.querySelector('[id^="turn-"]')!.closest(".overflow-y-auto")!; box.scrollTop = box.scrollHeight / 3; });
    await settle(left);
    const was = await place(left);
    const handoff = new PageHandoff();
    handoff.accept(await park(left));
    handoff.record({ type: "stream_delta", id: "turn_1", text: "more\n\n".repeat(60) });
    await left.close();

    const back = await open();
    await post(back, [...handoff.replay()!, { type: "page_restored" }]);
    await settle(back);
    expect(await back.getByRole("combobox", { name: "Message", exact: true }).inputValue()).toBe("and the tests?");
    const now = await place(back);
    expect(now.turn).toBe(was.turn);
    expect(Math.abs(now.top - was.top)).toBeLessThanOrEqual(2);
    await back.getByRole("button", { name: /Jump to live/ }).waitFor();
    await back.close();
  });

  it("waits for the host before calling an empty chat empty", async () => {
    const page = await open();
    expect(await page.locator(".welcome").count()).toBe(0);
    await post(page, [{ type: "page_restored" }]);
    await page.locator(".welcome").waitFor();
    await page.close();
  });
});
