/* The host side of the pages that show library items: what each is given, and what its buttons do. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

const executed: unknown[][] = [];
const deleted: Array<{ file: string; options: unknown }> = [];
let answer: string | undefined;
vi.mock("vscode", async (original) => {
  const actual = await original<Record<string, any>>();
  return {
    ...actual,
    RelativePattern: class { constructor(readonly base: string, readonly pattern: string) {} },
    window: { ...actual.window, showWarningMessage: async () => answer, showTextDocument: async (uri: { fsPath: string }) => { executed.push(["open", path.basename(uri.fsPath)]); } },
    workspace: {
      ...actual.workspace,
      createFileSystemWatcher: () => ({ onDidChange: () => undefined, onDidCreate: () => undefined, onDidDelete: () => undefined, dispose: () => undefined }),
      fs: { delete: async (uri: { fsPath: string }, options: unknown) => { deleted.push({ file: uri.fsPath, options }); fs.rmSync(uri.fsPath, { recursive: true }); } },
    },
    commands: { ...actual.commands, executeCommand: async (...args: unknown[]) => { executed.push(args); } },
  };
});
const { Library, LIBRARY_DIR } = await import("../../src/library/library.js");
const { LibraryProvider } = await import("../../src/library/library-provider.js");
const { PlanningProvider } = await import("../../src/planning-provider.js");
const { PlanningStore } = await import("../../src/planning-store.js");

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "blacksite-library-pages-"));
const context = { extensionUri: vscode.Uri.file(path.resolve(".")), workspaceState: { get: (_key: string, fallback: unknown) => fallback, update: async () => undefined }, subscriptions: [] } as unknown as vscode.ExtensionContext;
const PIXEL = `data:image/png;base64,${Buffer.from("not really a picture").toString("base64")}`;
type Posted = Record<string, any>;

function open(provider: { resolveWebviewView(view: vscode.WebviewView, context: never, token: never): void }) {
  const messages = new vscode.EventEmitter<unknown>();
  const quiet = new vscode.EventEmitter<void>();
  const posted: Posted[] = [];
  const webview = { html: "", options: {} as vscode.WebviewOptions, cspSource: "csp", onDidReceiveMessage: messages.event, asWebviewUri: (uri: vscode.Uri) => ({ toString: () => `webview:${uri.fsPath}` }), postMessage: async (message: Posted) => { posted.push(message); return true; } };
  provider.resolveWebviewView({ visible: true, webview, onDidChangeVisibility: quiet.event, onDidDispose: quiet.event } as unknown as vscode.WebviewView, undefined as never, undefined as never);
  return { posted, webview, send: (message: Posted) => messages.fire(message), of: (type: string) => posted.filter((message) => message.type === type) };
}

beforeAll(() => {
  const library = new Library(workspace);
  expect(library.save({ name: "card", title: "Order card", preview: { type: "html", content: "<b>Card</b>" }, picture: PIXEL })).toMatchObject({ ok: true });
  fs.writeFileSync(path.join(workspace, LIBRARY_DIR, "rig.ts"), "/** Camera moves. */\nexport const orbit = 1;\n");
});
beforeEach(() => { executed.length = 0; deleted.length = 0; answer = undefined; });
afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe("the Assets page", () => {
  const injected: string[][] = [];
  const provider = () => new LibraryProvider(context, workspace, { projectCss: () => ".x{}", injectChatContext: (text, label) => injected.push([text, label]) });

  it("is given every item, with a picture it is allowed to load", () => {
    const page = open(provider());
    const items = page.of("library_state")[0]!.items as Posted[];
    expect(items.map((item) => item.name).sort()).toEqual(["card", "rig"]);
    const picture = path.join(workspace, LIBRARY_DIR, "card", "picture.png");
    expect(items.find((item) => item.name === "card")!.pictureUri).toMatch(/^webview:.*picture\.png\?v=\d+$/);
    const roots = page.webview.options.localResourceRoots!.map((root) => root.fsPath);
    expect(roots.some((root) => vscode.Uri.file(picture).fsPath.startsWith(root + path.sep))).toBe(true);
  });

  it("builds the live version when an item is opened, and shows a module as its code", async () => {
    const page = open(provider());
    page.send({ type: "library_show", name: "card" });
    page.send({ type: "library_show", name: "rig" });
    await expect.poll(() => page.of("library_preview").length).toBe(2);
    const shown = Object.fromEntries(page.of("library_preview").map((message) => [message.name, message]));
    expect(shown["card"]).toMatchObject({ projectCss: ".x{}", preview: { type: "html", html: expect.stringContaining("<b>Card</b>") } });
    expect(shown["rig"]).toMatchObject({ preview: { type: "code", language: "ts", content: expect.stringContaining("orbit") } });
  });

  it("starts a message about an item, naming what to import", async () => {
    const page = open(provider());
    page.send({ type: "library_use", name: "card" });
    await expect.poll(() => executed).toContainEqual(["blacksite.chat.focus"]);
    expect(injected.at(-1)).toEqual([expect.stringContaining("library/card"), "Order card"]);
  });

  it("removes an item only once that is confirmed, and to the trash", async () => {
    new Library(workspace).save({ name: "spare", preview: { type: "html", content: "<i>Spare</i>" } });
    const page = open(provider());
    page.send({ type: "library_remove", name: "spare" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deleted).toEqual([]);
    answer = "Remove";
    page.send({ type: "library_remove", name: "spare" });
    await expect.poll(() => deleted.length).toBe(1);
    expect(deleted[0]!.options).toEqual({ recursive: true, useTrash: true });
    expect(new Library(workspace).read("spare")).toBeUndefined();
    // A name that is not an item reaches nothing.
    page.send({ type: "library_remove", name: "../.." });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deleted).toHaveLength(1);
  });
});

describe("a plan that shows library items", () => {
  const store = new PlanningStore(workspace);
  const ctx = { sessionId: "s" };

  it("keeps the names on the block, in prompts too, and says which do not exist", async () => {
    const made = await store.dispatch("create", { title: "Opening", phases: [{ title: "Shot 1", steps: [{ title: "Block it" }], blocks: [{ kind: "storyboard", body: "Wide.", library: ["library/card", "ghost"] }] }] }, ctx);
    expect(made).toMatchObject({ ok: true, libraryNotice: expect.stringContaining("ghost") });
    expect(String(made["libraryNotice"])).not.toContain("card,");
    expect(store.read().plans[0]!.phases[0]!.blocks).toMatchObject([{ kind: "storyboard", library: ["card", "ghost"] }]);
    const planId = String(made["planId"]);
    const phaseId = (made["phaseIds"] as string[])[0];
    expect(await store.dispatch("update", { planId, phaseId, phaseBlocks: [{ kind: "storyboard", library: "card" }] }, ctx)).not.toHaveProperty("libraryNotice");
    expect(new PlanningStore(workspace).read().plans[0]!.phases[0]!.blocks).toMatchObject([{ body: "", library: ["card"] }]);
  });

  it("gives the Plans page those items, and builds one when it is opened", async () => {
    const provider = new PlanningProvider(context, store, workspace);
    provider.setPreviewCss(() => ".plan{}");
    const page = open(provider);
    expect(Object.keys(page.of("planning_state")[0]!.library)).toEqual(["card"]);
    page.send({ type: "library_show", name: "card" });
    await expect.poll(() => page.of("library_preview").length).toBe(1);
    expect(page.of("library_preview")[0]).toMatchObject({ name: "card", projectCss: ".plan{}", preview: { type: "html" } });
  });
});
