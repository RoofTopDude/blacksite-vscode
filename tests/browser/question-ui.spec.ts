import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { renderPreview } from "../../src/preview-render.js";

/* Asking the user something: that a question of every kind can be answered in the chat and in the
   editor view, that its previews are really on screen, and that the check the agent gets agrees
   with what the user sees. */

interface FixtureWindow extends Window {
  __messages: Array<{ type?: string; [key: string]: unknown }>;
}

/** Reads storage, cookies and history before drawing, the way an application's entry point does. */
const READS_STORAGE = [
  "const seen = Number(localStorage.getItem('seen') || 0) + 1;",
  "localStorage.setItem('seen', String(seen));",
  "document.cookie = 'theme=dark';",
  "history.replaceState({}, '', '/start');",
  "document.body.innerHTML = '<p id=drawn>Opened ' + localStorage.seen + ' time, ' + document.cookie + '</p>';",
].join("\n");

let browser: Browser;
let page: Page;
let server: http.Server;
let turn = 0;
const root = path.resolve("out/webview");
const chrome = process.platform === "win32"
  ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync)
  : undefined;

const post = (message: Record<string, unknown>): Promise<void> => page.evaluate((m) => window.postMessage(m, "*"), message);
const sent = (type: string): Promise<FixtureWindow["__messages"]> =>
  page.evaluate((wanted) => (window as unknown as FixtureWindow).__messages.filter((message) => message.type === wanted), type);
const visible = (selector: string, hasText?: string | RegExp) => page.locator(selector, hasText ? { hasText } : undefined).first().waitFor();

async function open(app: string, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/?app=${app}`);
}

/** Put a question to the user the way a running turn does. */
async function ask(...questions: unknown[]): Promise<string> {
  const id = `turn-${++turn}`;
  const toolCallId = `question-${turn}`;
  await post({ type: "stream_start", id });
  await post({ type: "stream_tool_call", id, toolCallId, toolName: "question_card", input: { questions } });
  await post({ type: "stream_question_card", id, toolCallId, questions });
  await page.locator(".question-form").waitFor();
  return toolCallId;
}
const answers = async (toolCallId: string) => {
  await expect.poll(async () => (await sent("question_card_answer")).some((message) => message.toolCallId === toolCallId)).toBe(true);
  return (await sent("question_card_answer")).filter((message) => message.toolCallId === toolCallId).map((message) => message.answer);
};

beforeAll(async () => {
  if (!fs.existsSync(path.join(root, "shell.html"))) throw new Error("Run npm run build before npm run test:browser.");
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    if (url.pathname === "/") {
      res.setHeader("content-type", "text/html");
      res.end(fs.readFileSync(path.join(root, "shell.html"), "utf8")
        .replaceAll("{{cspSource}}", "'self'").replaceAll("{{nonce}}", "testnonce")
        .replaceAll("{{fontsBase}}", "/fonts").replaceAll("{{scriptUri}}", `/${url.searchParams.get("app") ?? "webview"}.js`));
      return;
    }
    const target = path.resolve(root, `.${url.pathname}`);
    if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) { res.writeHead(404); res.end(); return; }
    res.setHeader("content-type", url.pathname.endsWith(".js") ? "text/javascript" : url.pathname.endsWith(".css") ? "text/css" : "application/octet-stream");
    res.end(fs.readFileSync(target));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  browser = await chromium.launch({ headless: true, executablePath: chrome });
  page = await browser.newPage();
  await page.addInitScript(() => {
    const win = window as unknown as FixtureWindow & { acquireVsCodeApi: unknown };
    win.__messages = [];
    win.acquireVsCodeApi = () => ({ postMessage: (m: unknown) => win.__messages.push(m as { type?: string }), getState: () => ({}), setState: () => undefined });
  });
});

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

describe("a question in the chat", () => {
  beforeEach(async () => {
    await open("webview", 420);
    await page.getByRole("button", { name: "Settings", exact: true }).waitFor();
  });

  it("is answered with a click, and shows what was chosen afterwards", async () => {
    const id = await ask({ question: "Which store?", options: [{ key: "pg", label: "Postgres", recommended: true }, { key: "lite", label: "SQLite" }] });
    expect(await page.getByRole("button", { name: "Answer", exact: true }).isDisabled()).toBe(true);
    await page.getByRole("radio", { name: /SQLite/ }).click();
    await page.getByRole("radio", { name: /SQLite/, checked: true }).waitFor();
    await page.getByRole("button", { name: "Answer", exact: true }).click();
    expect(await answers(id)).toEqual([{ keys: ["lite"] }]);
    await page.locator(".question-form").waitFor({ state: "detached" });
    await visible(".turn", "SQLite");
  });

  it("takes the user's own words in place of an option", async () => {
    const id = await ask({ question: "Which store?", options: [{ key: "pg", label: "Postgres" }, { key: "lite", label: "SQLite" }] });
    await page.getByRole("radio", { name: /Postgres/ }).click();
    await page.getByLabel("Answer in your own words").fill("Neither, a flat file");
    await page.getByRole("radio", { name: /Postgres/, checked: false }).waitFor();
    await page.keyboard.press("Enter");
    expect(await answers(id)).toEqual([{ keys: [], text: "Neither, a flat file" }]);
  });

  it("keeps every letter typed at speed, and the caret where it was put", async () => {
    const id = await ask({ question: "Which store?", options: [{ key: "pg", label: "Postgres" }, { key: "lite", label: "SQLite" }] });
    const box = page.getByLabel("Answer in your own words");
    await box.click();
    // One key at a time: fill() sets the whole text at once and hid that letters were being lost.
    await page.keyboard.type("flat file");
    expect(await box.inputValue()).toBe("flat file");
    // Home does not move the caret on a Mac, where ⌘← does.
    await box.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home");
    await page.keyboard.type("a big ");
    expect(await box.inputValue()).toBe("a big flat file");
    await page.keyboard.press("Enter");
    expect(await answers(id)).toEqual([{ keys: [], text: "a big flat file" }]);
  });

  it("sends what is on screen when Enter follows the last letter at once", async () => {
    const id = await ask({ question: "Which store?", options: [{ key: "pg", label: "Postgres" }, { key: "lite", label: "SQLite" }] });
    await page.getByRole("radio", { name: /Postgres/ }).click();
    await page.getByRole("radio", { name: /Postgres/, checked: true }).waitFor();
    // Both in one task, so nothing can redraw in between.
    await page.getByLabel("Answer in your own words").evaluate((el: HTMLTextAreaElement) => {
      el.focus();
      document.execCommand("insertText", false, "A flat file");
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(await answers(id)).toEqual([{ keys: [], text: "A flat file" }]);
  });

  it("goes through several kinds of question one at a time and sends them together", async () => {
    const id = await ask(
      { question: "First?", options: [{ key: "a", label: "Alpha" }, { key: "b", label: "Beta" }] },
      { question: "What order?", kind: "rank", options: [{ key: "x", label: "Search" }, { key: "y", label: "Offline" }] },
      { question: "How round?", kind: "scale", options: [], scale: { min: 0, max: 20, step: 1, default: 6, unit: "px" } },
      { question: "What should it be called?", kind: "text", options: [] },
    );
    await visible(".question-form", "1 of 4");
    // A plain single choice moves on by itself.
    await page.getByRole("radio", { name: /Beta/ }).click();
    await visible(".question-form", "2 of 4");
    await page.getByRole("button", { name: "Move Offline up" }).click();
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await visible(".question-form", "3 of 4");
    await page.getByRole("slider").press("ArrowRight");
    await visible("output", "7px");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    expect(await sent("question_card_answer")).toEqual([]);
    await page.getByRole("textbox", { name: "What should it be called?" }).fill("Sift");
    await page.getByRole("button", { name: "Answer", exact: true }).click();
    await expect.poll(async () => (await answers(id)).length).toBe(4);
    expect(await answers(id)).toEqual([{ keys: ["b"] }, { keys: ["y", "x"] }, { keys: [], value: 7 }, { keys: [], text: "Sift" }]);
  });

  it("can be skipped, which the agent hears as no answer", async () => {
    const id = await ask({ question: "Which store?", options: [{ key: "pg", label: "Postgres" }] });
    await page.getByRole("button", { name: "Skip", exact: true }).click();
    expect(await answers(id)).toEqual([{ keys: [], declined: true }]);
  });

  it("draws each option's preview on the card, at the height of its content", async () => {
    await ask({
      question: "Which layout?",
      options: [
        { key: "a", label: "Rows", preview: { type: "html", html: "<div class='bs-stack'><div class='bs-card' style='height:120px'>Rows</div></div>" } },
        { key: "b", label: "Palette", preview: { type: "colors", content: "Ink: #112233\nPaper: #eeeeee" } },
        { key: "c", label: "Sample", preview: { type: "code", content: "const a = 1;", language: "ts" } },
      ],
    });
    const frame = page.frameLocator("iframe.preview-frame").first();
    expect(await frame.locator(".bs-card").textContent()).toBe("Rows");
    // 120px of card and the 14px a fragment is padded with, above and below.
    await expect.poll(async () => Math.round((await page.locator(".preview-box").first().boundingBox())!.height)).toBe(148);
    await visible(".question-option", "#112233");
    await visible(".question-option", "const a = 1;");
  });

  it("moves a preview with the slider that controls it", async () => {
    await ask({
      question: "How round?", kind: "scale", options: [], scale: { min: 0, max: 20, step: 1, default: 4, unit: "px" },
      preview: { type: "html", html: "<div id='box' style='height:60px;border:1px solid;border-radius:calc(var(--value)*1px)'><b data-value></b></div>" },
    });
    const box = page.frameLocator("iframe.preview-frame").locator("#box");
    await expect.poll(() => box.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("4px");
    await page.getByRole("slider").press("End");
    await expect.poll(() => box.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("20px");
    expect(await box.textContent()).toBe("20px");
  });

  /* The commonest way a preview used to vanish: it passed the agent's check in an ordinary page,
     then read storage in a sandbox that has none and came up blank in front of the user. */
  it("shows a preview that reads storage, cookies and history before it draws", async () => {
    await ask({ question: "Which?", options: [{ key: "a", label: "A", preview: { type: "script", code: READS_STORAGE } }] });
    await expect.poll(() => page.frameLocator("iframe.preview-frame").locator("#drawn").textContent()).toBe("Opened 1 time, theme=dark");
  });

  it("keeps the option when its preview fails on screen, and tells the host why", async () => {
    const id = await ask({ question: "Which?", options: [{ key: "a", label: "A", preview: { type: "script", code: "missingFunction()" } }, { key: "b", label: "B" }] });
    await visible(".question-option", "No preview");
    expect(await sent("question_preview_problem")).toEqual([expect.objectContaining({ toolCallId: id, questionIndex: 0, optionKey: "a", message: expect.stringContaining("missingFunction") })]);
    await page.getByRole("radio", { name: /^A/ }).click();
    await page.getByRole("button", { name: "Answer", exact: true }).click();
    expect(await answers(id)).toEqual([{ keys: ["a"] }]);
  });
});

describe("a question in the editor", () => {
  it("puts every option side by side and answers them all at once", async () => {
    await open("question", 1200);
    await expect.poll(async () => (await sent("question_ready")).length).toBe(1);
    const card = (label: string) => ({ key: label.toLowerCase(), label, preview: { type: "html", html: `<div class='bs-card'>${label}</div>` } });
    await post({
      type: "question_state", projectCss: "", drafts: [{ keys: ["sharp"] }, null],
      questions: [{ question: "Which card?", options: [card("Sharp"), card("Soft"), card("Plain")] }, { question: "Why?", kind: "text", options: [] }],
    });
    await page.locator("[data-option=plain]").waitFor();
    const tops = await page.locator("[data-option]").evaluateAll((options) => options.map((option) => Math.round(option.getBoundingClientRect().top)));
    expect(new Set(tops).size).toBe(1);
    // What was picked in the chat is still picked here.
    expect(await page.getByRole("radio", { name: /Sharp/ }).getAttribute("aria-checked")).toBe("true");
    await page.getByRole("radio", { name: /Soft/ }).click();
    await page.getByRole("textbox", { name: "Why?" }).fill("Calmer");
    await page.getByRole("button", { name: "Answer", exact: true }).click();
    await expect.poll(async () => await sent("question_submit")).toEqual([{ type: "question_submit", answers: [{ keys: ["soft"] }, { keys: [], text: "Calmer" }] }]);
  });
});

/* The agent is told a preview works, or why it does not, from this check. It has to give the same
   verdict as the card. */
describe("the check a preview gets before the user sees it", () => {
  const runner = new ChromiumRunner();
  afterAll(() => runner.dispose());
  const draw = (preview: Record<string, unknown>) => renderPreview(runner, preview, { workspaceRoot: process.cwd() });

  it("passes a preview that reads storage before it draws", async () => {
    const result = await draw({ type: "script", content: READS_STORAGE });
    expect(result).toMatchObject({ ok: true });
    expect(result.previewErrors).toBeUndefined();
    expect(result.blank).toBeUndefined();
  });

  it("reports what the user would have been shown nothing for", async () => {
    const [threw, blank, inline, remote] = await Promise.all([
      draw({ type: "script", content: "missingFunction()" }),
      draw({ type: "html", content: "<div></div>" }),
      draw({ type: "html", content: "<button onclick=\"go()\">Go</button><script>document.querySelector('button').click()</script>" }),
      draw({ type: "html", content: "<p>Logo</p><img src=\"https://example.com/logo.png\">" }),
    ]);
    expect(threw.previewErrors?.join()).toContain("missingFunction");
    expect(blank.blank).toBe(true);
    expect(inline.previewErrors?.join()).toContain("addEventListener");
    expect(remote.previewErrors?.join()).toContain("no network");
  });

  it("measures the content, so the card and the check agree on its height", async () => {
    expect((await draw({ type: "html", content: "<div class='bs-card' style='height:120px'>Rows</div>" })).contentHeight).toBe(148);
  });
});
