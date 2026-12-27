import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";

describe("interface navigation and density", () => {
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

  /** Text size lives in the launcher's footer: open it, pick, close. */
  async function setDensity(page: Page, density: "comfortable" | "compact"): Promise<void> {
    await page.getByRole("button", { name: "Switch workspace view" }).click();
    await page.getByRole("radiogroup", { name: "Interface density" }).getByRole("radio", { name: density === "compact" ? "Compact" : "Comfortable" }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Workspace views" }).waitFor({ state: "detached" });
  }

  async function currentDensity(page: Page): Promise<string> {
    return page.evaluate(() => document.documentElement.dataset.density ?? "");
  }

  it("offers ChatGPT sign-in and displays subscription allowance and reset times", async () => {
    const page = await open();
    await page.evaluate(() => window.postMessage({ type: "settings_data", settings: {
      provider: "openai", providerSettings: { openai: { authMode: "chatgpt", model: "test-model", temperature: 1, maxTokens: 8192 } }, maxIterations: 40, disabledTools: [],
    }, models: [] }, "*"));
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Sign in with ChatGPT", exact: true }).click();
    expect(await page.evaluate(() => (window as unknown as { messages: unknown[] }).messages)).toContainEqual({ type: "chatgpt_account", action: "login" });
    await page.evaluate(() => window.postMessage({ type: "chatgpt_state", state: {
      status: "connected", email: "test@example.com", planType: "plus", updatedAt: Date.now(),
      limits: [{ primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 2000000000 }, secondary: { usedPercent: 80, windowDurationMins: 10080, resetsAt: 2000100000 } }],
    } }, "*"));
    await page.getByText("75% remaining", { exact: true }).waitFor();
    expect(await page.getByText("20% remaining", { exact: true }).count()).toBe(1);
    expect(await page.getByText("5-hour window", { exact: true }).count()).toBe(1);
    expect(await page.getByText("7-day window", { exact: true }).count()).toBe(1);
    expect(await page.locator("meter").count()).toBe(2);
    expect(await page.locator('[data-setting="endpoint"]').count()).toBe(0);
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    expect(await page.evaluate(() => (window as unknown as { messages: unknown[] }).messages)).toContainEqual({ type: "chatgpt_account", action: "logout" });
    await page.close();
  });

  it("takes Gemini on a Google account from installing Antigravity to signed in, for the chat only", async () => {
    const page = await open();
    const posted = () => page.evaluate(() => (window as unknown as { messages: unknown[] }).messages);
    const settings = (gemini: Record<string, unknown>) => page.evaluate((value) => window.postMessage({ type: "settings_data", settings: {
      provider: "gemini", providerSettings: { gemini: { temperature: 1, maxTokens: 8192, ...value } }, maxIterations: 40, disabledTools: [],
    }, models: [], keyStatus: { gemini: true } }, "*"), gemini);
    const account = (state: Record<string, unknown>) => page.evaluate((value) => window.postMessage({ type: "antigravity_state", state: value }, "*"), state);
    const shot = async (name: string): Promise<void> => { if (process.env["UI_SHOTS"]) await page.screenshot({ path: path.join(process.env["UI_SHOTS"], `${name}.png`) }); };

    await settings({ model: "gemini-helium" });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByText("Key set", { exact: true }).waitFor();
    await shot("gemini-key");
    await page.getByRole("button", { name: "Google account", exact: true }).click();
    expect(await posted()).toContainEqual({ type: "set_gemini_auth_mode", mode: "google" });

    await settings({ authMode: "google", model: "" });
    await account({ status: "missing" });
    await page.getByRole("button", { name: "Install Antigravity CLI" }).click();
    await shot("gemini-missing");
    await account({ status: "disconnected", version: "1.6.2" });
    await page.getByRole("button", { name: "Sign in with Google" }).click();
    await account({ status: "connecting", version: "1.6.2" });
    await page.getByRole("button", { name: "Cancel sign-in" }).waitFor();
    await account({ status: "connected", version: "1.6.2" });
    await page.getByText("Signed in · Antigravity CLI 1.6.2").waitFor();
    expect(await posted()).toEqual(expect.arrayContaining([{ type: "antigravity_account", action: "install" }, { type: "antigravity_account", action: "login" }]));
    expect(await page.locator('[data-setting="endpoint"]').count()).toBe(0);
    await settings({ authMode: "google", model: "gemini-pro" });
    await page.evaluate(() => window.postMessage({ type: "models_data", provider: "gemini", source: "subscription", models: [{ id: "gemini-pro", name: "Gemini Pro", source: "api" }] }, "*"));
    await page.getByText("Gemini Pro", { exact: true }).first().waitFor();
    await shot("gemini-connected");

    // Everywhere else that picks a provider says why this one will not do.
    await page.getByRole("searchbox", { name: "Search settings" }).fill("subagent provider");
    await page.getByRole("button", { name: /Subagent provider/i }).first().click();
    await page.evaluate(() => window.postMessage({ type: "settings_data", settings: {
      provider: "gemini", providerSettings: { gemini: { authMode: "google", model: "gemini-pro", temperature: 1, maxTokens: 8192 } }, subagent: { provider: "gemini" }, maxIterations: 40, disabledTools: [],
    }, models: [], keyStatus: { gemini: true } }, "*"));
    await page.getByText(/works in the chat only/).waitFor();
    await shot("gemini-delegation");
    await page.close();
  });

  it("finds a spending control by budget, focuses it, and remembers its section", async () => {
    const page = await open();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("searchbox", { name: "Search settings" }).fill("budget");
    await page.getByRole("button", { name: /Session ceiling \(USD\)/ }).click();
    const control = page.locator('[data-setting="session-ceiling-usd"] input');
    await control.waitFor();
    await page.waitForFunction(() => document.activeElement?.closest('[data-setting="session-ceiling-usd"]') !== null);
    expect(await control.evaluate((node) => node === document.activeElement)).toBe(true);
    await page.getByRole("button", { name: "Back to chat", exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    expect(await page.getByRole("tab", { name: "Agent & delegation" }).getAttribute("aria-selected")).toBe("true");
    await page.getByRole("searchbox").fill("does-not-exist");
    expect(await page.getByRole("status").textContent()).toContain("No settings match");
    await page.close();
  });

  it("keeps every digit typed into a limit in Settings", async () => {
    const page = await open();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Agent & delegation" }).click();
    const limit = page.locator('[data-setting="max-iterations"] input');
    await limit.press("End");
    // One key at a time, the way a person types.
    await page.keyboard.type("25");
    expect(await limit.inputValue()).toBe("4025");
    await page.close();
  });

  it("moves starter prompts into the conversation and keeps advanced controls in a keyboard-dismissable popover", async () => {
    const page = await open();
    await page.getByRole("button", { name: "Plan a change", exact: true }).click();
    const message = page.getByRole("combobox", { name: "Message", exact: true });
    await page.waitForFunction(() => (document.querySelector('textarea[aria-label="Message"]') as HTMLTextAreaElement)?.value.includes("Planning goal:"));
    expect(await message.inputValue()).toContain("Planning goal:");
    expect(await page.getByRole("button", { name: "Request mode" }).textContent()).toContain("Plan");
    await page.getByRole("button", { name: "Generation settings", exact: true }).click();
    await page.getByRole("dialog", { name: "Generation settings" }).waitFor();
    await page.keyboard.press("Escape");
    expect(await page.getByRole("dialog", { name: "Generation settings" }).count()).toBe(0);
    await page.close();
  });

  it("sets the effort beside the model, for whichever provider is in use", async () => {
    const page = await open();
    const posted = () => page.evaluate(() => (window as unknown as { messages: unknown[] }).messages);
    const use = (provider: string, own: Record<string, unknown>, models: unknown[] = []) => page.evaluate(({ provider, own, models }) => window.postMessage({ type: "settings_data", settings: {
      provider, providerSettings: { [provider]: { temperature: 1, maxTokens: 8192, ...own } }, maxIterations: 40, disabledTools: [],
    }, models, keyStatus: { [provider]: true } }, "*"), { provider, own, models });
    const shot = async (name: string): Promise<void> => { if (process.env["UI_SHOTS"]) await page.screenshot({ path: path.join(process.env["UI_SHOTS"], `${name}.png`) }); };
    const effort = page.getByRole("button", { name: "Effort", exact: true });
    const shows = (text: string) => page.waitForFunction((text) => (document.querySelector('.composer-controls [aria-label="Effort"], .composer-controls [aria-label="Thinking"]') as HTMLElement | null)?.innerText.trim() === text, text);

    await use("anthropic", { model: "claude-opus-5", thinking: { enabled: false, budgetTokens: 10000, effort: "medium" } });
    await shows("Medium");
    await effort.click();
    if (process.env["UI_SHOTS"]) await page.waitForTimeout(400);
    await shot("effort-open");
    await page.getByRole("option", { name: "Max", exact: true }).click();
    await shows("Max");
    expect(await posted()).toContainEqual({ type: "set_thinking", provider: "anthropic", enabled: true, budgetTokens: 10000, effort: "max" });
    // Switching thinking off keeps the effort, less what the model has only while it thinks.
    await page.getByRole("button", { name: "Generation settings", exact: true }).click();
    await page.getByRole("radiogroup", { name: "Thinking" }).getByRole("radio", { name: "Off" }).click();
    expect(await posted()).toContainEqual({ type: "set_thinking", provider: "anthropic", enabled: false, budgetTokens: 10000, effort: "max" });
    await shot("effort-thinking");
    await page.keyboard.press("Escape");
    await shows("High");

    await use("openai", { model: "gpt-6-codex", authMode: "chatgpt" }, [{ id: "gpt-6-codex", name: "GPT-6 Codex", source: "api", reasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium" }]);
    await shows("Medium");
    await effort.focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await shows("High");
    expect(await posted()).toContainEqual({ type: "set_reasoning_effort", provider: "openai", effort: "high" });

    await use("anthropic", { model: "claude-haiku-4-5" });
    await shows("Off");
    expect(await page.getByRole("button", { name: "Thinking", exact: true }).count()).toBe(1);
    await use("openai", { model: "gpt-4o" });
    await effort.waitFor({ state: "detached" });

    // Beside the widest of the other choices the model can still be read, on one line where there is
    // room and two where there is not. A wide panel names the choice.
    await use("anthropic", { model: "claude-opus-5", thinking: { enabled: true, budgetTokens: 10000, effort: "medium" } }, [{ id: "claude-opus-5", name: "Claude Opus 5", source: "api" }]);
    await page.evaluate(() => window.postMessage({ type: "approval_mode", mode: "auto" }, "*"));
    for (const [width, lines] of [[240, 2], [300, 2], [370, 2], [380, 1], [430, 1], [500, 1], [760, 1]] as const) {
      await page.setViewportSize({ width, height: 800 });
      await shows(width > 512 ? "Effort: Medium" : "Medium");
      const row = await page.locator(".composer-controls").evaluate((element) => ({
        over: element.scrollWidth - element.clientWidth,
        model: element.querySelector(".composer-choice")!.getBoundingClientRect().width,
        // By their middles, since the buttons differ in height by a pixel or two.
        lines: [...element.querySelectorAll("button")].map((button) => { const box = button.getBoundingClientRect(); return (box.top + box.bottom) / 2; }).sort((a, b) => a - b).filter((middle, index, all) => index === 0 || middle - all[index - 1]! > 8).length,
      }));
      expect([width, row.lines, row.over <= 0, row.model > 60]).toEqual([width, lines, true, true]);
      await shot(`effort-${width}`);
    }
    await page.close();
  });

  it("persists density and exposes labeled destinations with recent navigation", async () => {
    const page = await open();
    await setDensity(page, "compact");
    expect(await page.evaluate(() => (window as unknown as { messages: unknown[] }).messages)).toContainEqual({ type: "workspace_density", density: "compact" });
    await page.reload();
    await page.getByRole("button", { name: "Switch workspace view" }).waitFor();
    expect(await currentDensity(page)).toBe("compact");
    await page.evaluate(() => window.postMessage({ type: "workspace_ui_state", density: "comfortable", recent: ["chat", "plans"] }, "*"));
    await page.getByRole("button", { name: "Switch workspace view" }).click();
    await page.getByRole("button", { name: "Recent: Plans", exact: true }).waitFor();
    // The empty chat offers Tickets too; this is the launcher's entry.
    await page.getByRole("dialog", { name: "Workspace views" }).getByRole("button", { name: "Tickets", exact: true }).click();
    expect(await page.evaluate(() => (window as unknown as { messages: unknown[] }).messages)).toContainEqual({ type: "workspace_navigate", source: "chat", destination: "tickets" });
    await page.close();
  });

  it("comes back to the conversation from Settings with the half-written message still there", async () => {
    const page = await open();
    const message = page.getByRole("combobox", { name: "Message", exact: true });
    await message.fill("half a thought");
    for (const back of [
      () => page.getByRole("button", { name: "Back to chat", exact: true }).click(),
      () => page.locator(".workspace-pages").getByRole("button", { name: "Chat", exact: true }).click(),
      () => page.getByRole("button", { name: "Settings", exact: true }).click(), // the button that opened it
    ]) {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("searchbox", { name: "Search settings" }).waitFor();
      await back();
      expect(await message.inputValue()).toBe("half a thought");
    }
    await page.close();
  });

  it("restores a ticket after rebuilding the view and opens its linked plan", async () => {
    const page = await open("tickets");
    const state = { type: "tickets_state", tickets: [{ id: "BLK-1", title: "Investigate rendering", status: "backlog", statusSource: "manual", priority: "normal", assignee: "user", origin: "user", planId: "plan-1", createdAt: "2026-09-18T12:00:00Z", updatedAt: "2026-09-18T12:00:00Z" }], plans: [{ id: "plan-1", title: "Interface improvements" }] };
    await page.evaluate((message) => window.postMessage(message, "*"), state);
    await page.getByText("Investigate rendering", { exact: true }).click();
    await page.getByRole("heading", { name: "Investigate rendering" }).waitFor();
    await page.reload();
    await page.getByRole("button", { name: "Switch workspace view" }).waitFor();
    await page.evaluate((message) => window.postMessage(message, "*"), state);
    await page.getByRole("heading", { name: "Investigate rendering" }).waitFor();
    await page.getByRole("button", { name: "Interface improvements", exact: true }).click();
    expect(await page.evaluate(() => (window as unknown as { messages: unknown[] }).messages)).toContainEqual({ type: "workspace_navigate", source: "tickets", destination: "plans", entityId: "plan-1" });
    await page.close();
  });

  it("focuses a linked plan and exposes execution evidence as navigation", async () => {
    const page = await open("planning");
    await page.evaluate(() => window.postMessage({ type: "planning_state", focusPlanId: "plan-1", document: { plans: [{ id: "plan-1", title: "Interface improvements", status: "active", phases: [{ id: "phase-1", title: "Verify", status: "in_progress", steps: [], runEvidence: { runIds: ["run-1"], latestRunId: "run-1" } }] }], todoRuns: [] } }, "*"));
    await page.getByRole("button", { name: "Latest: run-1", exact: true }).click();
    expect(await page.evaluate(() => (window as unknown as { messages: unknown[] }).messages)).toContainEqual({ type: "workspace_navigate", source: "plans", destination: "runs", entityId: "run-1" });
    expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem("ui-state") ?? "{}")["planning.focus"])).toEqual({ id: "plan-1" });
    await page.close();
  });

  it("keeps primary panels within narrow and wide viewports at both densities", async () => {
    for (const width of [320, 640]) {
      for (const app of ["webview", "tickets", "planning", "data", "runs", "loops"]) {
        const page = await open(app, width);
        for (const density of ["comfortable", "compact"]) {
          await setDensity(page, density as "comfortable" | "compact");
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${app} at ${width}px / ${density}`).toBe(true);
          expect(await page.locator(".workspace-bar").evaluate((node) => node.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
        }
        if (app === "webview") {
          await page.getByRole("button", { name: "Settings", exact: true }).click();
          await page.getByRole("searchbox").waitFor();
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        }
        await page.close();
      }
    }
  });
});
