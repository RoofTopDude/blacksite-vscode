import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";

/* Many projects in the built Map webview: a folder selection can carry a note and be marked as a
   project or not, and the choices made are listed where they can be undone. */

function node(id: string, codebase: string, x: number, y: number) {
  return { id, dir: id.slice(0, id.lastIndexOf("/")), codebase, lang: "ts", sizeBytes: 800, inDegree: 1, outDegree: 1, x, y, z: 0.5 };
}
const nodes = [
  ...Array.from({ length: 6 }, (_, i) => node(`billing/src/f${i}.ts`, "billing", (i % 3) * 30, Math.floor(i / 3) * 30)),
  ...Array.from({ length: 6 }, (_, i) => node(`shop/src/p${i}.ts`, "shop", 500 + (i % 3) * 30, Math.floor(i / 3) * 30)),
];
const group = (id: string, level: string, key: string, fileCount: number, projectKind?: string) => ({
  id, level, key, label: key.split("/").pop(), parent: null, fileCount, renderedCount: fileCount, langs: [["ts", fileCount]], churn: 0, lastCommitAt: 0, x: 0, y: 0, radius: 40,
  ...(projectKind ? { projectKind } : {}),
});
const hierarchy = {
  groups: [group("◈billing", "codebase", "billing", 6, "npm"), group("◈shop", "codebase", "shop", 6)],
  edges: [], roots: [], declaredUnused: [], usedUndeclared: [], fileCount: 12,
};

describe("Codebase Map with many projects", () => {
  let browser: Browser;
  let server: http.Server;
  let base: string;
  const root = path.resolve("out/webview");
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fixture");
      if (url.pathname === "/") {
        res.setHeader("content-type", "text/html");
        res.end(fs.readFileSync(path.join(root, "shell.html"), "utf8").replaceAll("{{cspSource}}", "'self'").replaceAll("{{nonce}}", "testnonce").replaceAll("{{fontsBase}}", "/fonts").replaceAll("{{scriptUri}}", "/graph.js"));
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

  async function open(width: number): Promise<{ page: Page; errors: string[] }> {
    const page = await browser.newPage({ viewport: { width, height: 820 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(() => {
      const win = window as unknown as { acquireVsCodeApi: () => unknown; messages: unknown[] };
      win.messages = [];
      win.acquireVsCodeApi = () => ({ postMessage: (message: unknown) => win.messages.push(message), getState: () => ({}), setState: () => undefined });
    });
    await page.goto(base);
    await page.evaluate(({ graphNodes, tree }) => {
      window.postMessage({
        type: "graph_state", seq: 3, nodes: graphNodes, edges: [], indexing: false, truncated: false, indexedFileCount: 12, renderedNodeCount: 12,
        indexedAt: new Date().toISOString(), gitignoreApplied: true, config: { traceFadeSeconds: 45, traceShellEvents: true, landingView: "systems" },
        annotations: [{ id: "n1", scope: "node", from: "billing", kind: "user", author: "user", note: "Amounts are integer cents.", createdAt: "", updatedAt: "" }],
      }, "*");
      window.postMessage({ type: "graph_hierarchy", hierarchy: tree }, "*");
      window.postMessage({ type: "project_declarations", declarations: [{ path: "shop/fixtures", isProject: false }] }, "*");
    }, { graphNodes: nodes, tree: hierarchy });
    return { page, errors };
  }

  const sent = (page: Page) => page.evaluate(() => (window as unknown as { messages: Array<Record<string, unknown>> }).messages);

  /* Folded groups are stars on a canvas; "Show on map" from the host is the way to select one by name. */
  async function select(page: Page, id: string): Promise<void> {
    await page.locator("canvas").first().waitFor({ state: "attached", timeout: 8000 });
    await page.waitForTimeout(1200);
    await page.evaluate((target) => window.postMessage({ type: "focus_node", path: target }, "*"), id);
    await page.locator("[data-map-region='inspector']").waitFor({ timeout: 5000 });
  }

  for (const width of [298, 1280]) {
    it(`marks projects and takes folder notes at ${width}px`, async () => {
      const { page, errors } = await open(width);
      await select(page, "billing");
      const inspector = page.locator("[data-map-region='inspector']");
      await inspector.getByRole("button", { name: "Not a project" }).waitFor({ timeout: 5000 });
      await page.screenshot({ path: path.resolve(`out/map-projects-overview-${width}.png`) });
      await inspector.getByRole("button", { name: "Not a project" }).click();
      expect(await sent(page)).toContainEqual({ type: "set_project", path: "billing", state: "not_project" });

      await inspector.getByRole("tab", { name: /Notes/ }).click();
      await inspector.getByText("Amounts are integer cents.").waitFor({ timeout: 5000 });
      await inspector.getByRole("button", { name: "Add note" }).click();
      await inspector.getByRole("textbox").fill("Never log card numbers.");
      await page.screenshot({ path: path.resolve(`out/map-projects-${width}.png`) });
      await inspector.getByRole("button", { name: "Save" }).click();
      expect(await sent(page)).toContainEqual({ type: "add_annotation", from: "billing", note: "Never log card numbers." });
      expect(errors).toEqual([]);
    });
  }

  it("lists the user's choices in the outline, where they can be undone", async () => {
    const { page, errors } = await open(1280);
    const outline = page.locator("[data-map-region='outline']");
    await outline.getByText("Your project choices · 1").click();
    await outline.getByRole("button", { name: "Undo" }).click();
    expect(await sent(page)).toContainEqual({ type: "set_project", path: "shop/fixtures", state: "detected" });
    await page.screenshot({ path: path.resolve("out/map-projects-outline.png") });
    expect(errors).toEqual([]);
  });
});
