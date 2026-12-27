import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";

describe("built Browser & Research webview", () => {
  let browser: Browser;
  let page: Page;
  let server: http.Server;
  const root = path.resolve("out/webview");
  const policy = { allowedDomains: ["example.com"], deniedDomains: [], unknownDomainPolicy: "ask", searchProvider: "none" };
  beforeAll(async () => {
    if (!fs.existsSync(path.join(root, "webview.js"))) throw new Error("Run npm run build:webview before npm run test:browser.");
    server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://fixture").pathname;
      if (pathname === "/") {
        res.setHeader("content-type", "text/html");
        res.end(fs.readFileSync(path.join(root, "shell.html"), "utf8").replaceAll("{{cspSource}}", "'self'").replaceAll("{{nonce}}", "testnonce").replaceAll("{{fontsBase}}", "/fonts").replaceAll("{{scriptUri}}", "/webview.js"));
        return;
      }
      const target = path.resolve(root, `.${pathname}`);
      if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) { res.writeHead(404); res.end(); return; }
      res.setHeader("content-type", pathname.endsWith(".js") ? "text/javascript" : "application/octet-stream");
      res.end(fs.readFileSync(target));
    });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    const executablePath = process.platform === "win32" ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync) : undefined;
    browser = await chromium.launch({ headless: true, executablePath });
    page = await browser.newPage({ viewport: { width: 680, height: 960 } });
    await page.addInitScript(() => {
      const win = window as any;
      win.__messages = [];
      win.__persisted = {};
      win.acquireVsCodeApi = () => ({ postMessage: (m: unknown) => win.__messages.push(m), getState: () => ({}), setState: (state: unknown) => { win.__persisted = state; } });
    });
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    await page.getByRole("button", { name: "Settings", exact: true }).waitFor();
  });
  afterAll(async () => { await browser?.close(); await new Promise<void>(r => server?.close(() => r())); });
  it("shows complete escaped values, sends human edits and never persists proposals", async () => {
    const original = "first\nsecond\u200b" + "x".repeat(20_000) + "END-OF-EXACT-VALUE";
    await page.evaluate(({ policy, original }) => window.postMessage({ type: "research_state", state: { policy, configured: policy, keyConfigured: false, audits: [], pending: [{ id: "proposal-ui", digest: "digest", session: "session", version: 1, expiresAt: Date.now() + 300_000, kind: "input", operation: "fill", origin: "https://example.com", url: "https://example.com/form", title: "Fixture", document: "doc-ui", purpose: "Entry exposes these values to the page.", fields: [{ target: "ref", label: "Query", type: "text", mode: "replace", value: original }] }] } }, "*"), { policy, original });
    const field = page.getByLabel("Query (text, replace)", { exact: true });
    await field.waitFor();
    expect(await field.inputValue()).toBe(original);
    const escaped = await page.getByLabel("Exact escaped value for Query").textContent();
    expect(escaped).toContain("\\n"); expect(escaped).toContain("\\u200b"); expect(escaped).toContain("END-OF-EXACT-VALUE");
    expect(await page.evaluate(() => JSON.stringify((window as any).__persisted))).not.toContain("END-OF-EXACT-VALUE");
    await field.fill("human correction\nsecond line");
    await page.getByRole("button", { name: "Approve exact values", exact: true }).click();
    const decisions = await page.evaluate(() => (window as any).__messages.filter((m: any) => m.type === "browser_decision"));
    expect(decisions).toEqual([{ type: "browser_decision", decision: { id: "proposal-ui", decision: "edit", values: ["human correction\nsecond line"] } }]);
    expect(await page.getByRole("button", { name: "Approve exact values", exact: true }).isDisabled()).toBe(true);
  });
  it("queues a domain grant in the docked action bar with the shared approval vocabulary", async () => {
    const proposal = { id: "proposal-domain", digest: "digest", session: "session", version: 1, expiresAt: Date.now() + 300_000, kind: "domain", operation: "read", origin: "https://en.wikipedia.org", url: "https://en.wikipedia.org/wiki/A", urls: ["https://en.wikipedia.org/wiki/A", "https://commons.wikimedia.org/wiki/B"], domains: ["wikipedia.org", "wikimedia.org"], title: "2 domains", document: "", purpose: "Compare two sources", fields: [] };
    await page.evaluate(({ policy, proposal }) => window.postMessage({ type: "research_state", state: { policy, configured: policy, keyConfigured: false, audits: [], pending: [proposal] } }, "*"), { policy, proposal });
    await page.getByText("Allow research access to 2 domains").waitFor();
    // The docked bar labels it the same way it labels every other blocking decision.
    await page.getByText("Web access", { exact: true }).waitFor();
    for (const label of ["Allow this session", "Just this page", "This project", "All projects", "Deny"]) {
      expect(await page.getByRole("button", { name: label, exact: true }).isVisible()).toBe(true);
    }
    // The card names the registrable domains it would grant, not the subdomains in the URLs.
    expect(await page.getByText("wikipedia.org", { exact: true }).isVisible()).toBe(true);
    expect(await page.getByText("Always allow these 2 domains").isVisible()).toBe(true);
    expect(await page.getByText("https://commons.wikimedia.org/wiki/B").isVisible()).toBe(true);
    await page.getByRole("button", { name: "Allow this session", exact: true }).click();
    const decisions = await page.evaluate(() => (window as any).__messages.filter((m: any) => m.decision?.id === "proposal-domain"));
    expect(decisions).toEqual([{ type: "browser_decision", decision: { id: "proposal-domain", decision: "session" } }]);
  });

  it("asks once to turn on the model provider's search, with nothing to review but the cost", async () => {
    const proposal = { id: "proposal-search", digest: "digest", session: "session", version: 1, expiresAt: Date.now() + 300_000, kind: "search", operation: "hosted_search", origin: "", url: "[invalid URL]", title: "Claude", document: "", purpose: "Claude can search the web from inside its reply. Searches run on Anthropic's servers and are billed to your Anthropic account: $10 per 1,000 searches, plus the result tokens.", fields: [] };
    await page.evaluate(({ policy, proposal }) => window.postMessage({ type: "research_state", state: { policy, configured: policy, keyConfigured: false, audits: [], pending: [proposal] } }, "*"), { policy, proposal });
    await page.getByText("Let Claude search the web").first().waitFor();
    expect(await page.getByText(/\$10 per 1,000 searches/).first().isVisible()).toBe(true);
    for (const label of ["Allow this session", "Always allow", "Deny"]) {
      expect(await page.getByRole("button", { name: label, exact: true }).isVisible()).toBe(true);
    }
    // A consent card carries no values: no per-page scope and no value review.
    expect(await page.getByRole("button", { name: "Just this page", exact: true }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "Approve exact values", exact: true }).count()).toBe(0);
    await page.getByRole("button", { name: "Always allow", exact: true }).click();
    const decisions = await page.evaluate(() => (window as any).__messages.filter((m: any) => m.decision?.id === "proposal-search"));
    expect(decisions).toEqual([{ type: "browser_decision", decision: { id: "proposal-search", decision: "global" } }]);
    await page.evaluate(policy => window.postMessage({ type: "research_state", state: { policy, configured: policy, keyConfigured: false, audits: [], pending: [] } }, "*"), policy);
  });

  it("escalates back to the chat when a web approval opens on another view", async () => {
    await page.evaluate(policy => window.postMessage({ type: "research_state", state: { policy, configured: policy, keyConfigured: false, audits: [], pending: [] } }, "*"), policy);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const proposal = { id: "proposal-offview", digest: "digest", session: "session", version: 1, expiresAt: Date.now() + 300_000, kind: "domain", operation: "read", origin: "https://docs.c.com", url: "https://docs.c.com/1", domains: ["c.com"], title: "c.com", document: "", purpose: "Read source page", fields: [] };
    await page.evaluate(({ policy, proposal }) => window.postMessage({ type: "research_state", state: { policy, configured: policy, keyConfigured: false, audits: [], pending: [proposal] } }, "*"), { policy, proposal });
    const jump = page.getByRole("button", { name: /A web access request is waiting for you/ });
    await jump.waitFor();
    await jump.click();
    await page.getByText("Allow research access to c.com").waitFor();
    await page.getByRole("button", { name: "Deny", exact: true }).click();
    await page.evaluate(policy => window.postMessage({ type: "research_state", state: { policy, configured: policy, keyConfigured: false, audits: [], pending: [] } }, "*"), policy);
  });
  it("shows an answer's web sources and Google's own suggestions, which can run nothing", async () => {
    const chips = `<style>.chip{color:rgb(1, 2, 3)}</style><div class="chip" onclick="window.__ran = 1"><a href="https://www.google.com/search?q=node">node lts</a><img src="x" onerror="window.__ran = 1"><script>window.__ran = 1</script></div>`;
    const results = Array.from({ length: 8 }, (_, index) => ({ title: `Page ${index}`, url: `https://site${index}.example.com/page`, snippet: "About it" }));
    await page.evaluate(({ chips, results }) => {
      const post = (message: unknown) => window.postMessage(message, "*");
      post({ type: "stream_start", id: "turn-search" });
      post({ type: "stream_tool_call", id: "turn-search", toolCallId: "search-1", toolName: "web_search", input: { query: "node lts" } });
      post({ type: "stream_tool_result", id: "turn-search", toolCallId: "search-1", toolName: "web_search", elapsedMs: 5, result: { ok: true, hosted: "Google", query: "node lts", results, suggestionsHtml: chips } });
      post({ type: "stream_delta", id: "turn-search", text: "Node 24 is the LTS." });
      post({ type: "stream_end", id: "turn-search", stopReason: "end_turn" });
    }, { chips, results });
    const sources = page.locator(".turn-sources");
    await sources.getByText("Web sources").waitFor();
    expect(await sources.getByRole("link", { name: /^site\d/ }).count()).toBe(6);
    await sources.getByRole("button", { name: "2 more" }).click();
    expect(await sources.getByRole("link", { name: /^site\d/ }).count()).toBe(8);
    const suggestion = sources.getByRole("link", { name: "node lts" });
    expect(await suggestion.getAttribute("href")).toBe("https://www.google.com/search?q=node");
    // Their style applies to them, and to nothing outside their box.
    expect(await page.locator(".search-suggestions .chip").evaluate((element) => getComputedStyle(element).color)).toBe("rgb(1, 2, 3)");
    await page.locator(".search-suggestions .chip").click({ position: { x: 1, y: 1 } });
    expect(await page.evaluate(() => (window as any).__ran)).toBeUndefined();
  });
  it("exposes effective domain settings, provider credentials and explicit delegation controls", async () => {
    await page.evaluate(policy => window.postMessage({ type: "research_state", state: { policy, configured: policy, keyConfigured: false, audits: [], pending: [] } }, "*"), policy);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Agent & delegation", exact: true }).click();
    await page.getByRole("button", { name: /Browser & Research/ }).click();
    expect(await page.getByLabel("Allowed research domains").inputValue()).toBe("example.com");
    // Built-in search needs no key, so the Brave key field only appears once Brave is chosen.
    expect(await page.getByLabel("Brave API key").count()).toBe(0);
    expect(await page.getByLabel("Search results from").count()).toBe(1);
    await page.evaluate(policy => window.postMessage({ type: "research_state", state: { policy, configured: { ...policy, searchProvider: "brave" }, keyConfigured: false, audits: [], pending: [] } }, "*"), policy);
    expect(await page.getByLabel("Brave API key").getAttribute("type")).toBe("password");
    expect(await page.getByRole("button", { name: "Delegate review for this session", exact: true }).isDisabled()).toBe(true);
    await page.getByLabel("Your original task").fill("Find public documentation");
    await page.getByLabel("Delegated domains").fill("api.search.brave.com");
    await page.getByLabel("Reviewer model ID").fill("test-reviewer");
    await page.getByRole("button", { name: "Delegate review for this session", exact: true }).click();
    expect(await page.evaluate(() => (window as any).__messages.find((m: any) => m.type === "research_delegate"))).toMatchObject({ delegation: { intent: "Find public documentation", domains: ["api.search.brave.com"], operations: ["search"], model: "test-reviewer" } });
  });
});
