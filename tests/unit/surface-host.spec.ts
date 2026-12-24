/* The sidebar shows one of several pages in a single view. The providers are the existing ones, so
   what matters is that each still sees a view that behaves like its own. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

const executed: unknown[][] = [];
const registered = new Map<string, () => unknown>();
const panels: ReturnType<typeof editorPanel>[] = [];
vi.mock("vscode", async (original) => {
  const actual = await original<Record<string, unknown>>();
  return {
    ...actual,
    ViewColumn: { Active: -1 },
    window: { createWebviewPanel: (viewType: string, title: string) => { const panel = editorPanel(viewType, title); panels.push(panel); return panel.panel; } },
    CancellationTokenSource: class { token = {}; },
    commands: {
      executeCommand: async (...args: unknown[]) => { executed.push(args); },
      registerCommand: (id: string, run: () => unknown) => { registered.set(id, run); return { dispose: () => registered.delete(id) }; },
    },
  };
});
const { SurfaceHost } = await import("../../src/surface-host.js");

function memento(seed: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(seed));
  return { get: (key: string) => values.get(key), update: async (key: string, value: unknown) => { values.set(key, value); }, keys: () => [...values.keys()] } as unknown as vscode.Memento;
}

function editorPanel(viewType: string, title: string) {
  const messages = new vscode.EventEmitter<unknown>();
  const state = new vscode.EventEmitter<void>();
  const disposed = new vscode.EventEmitter<void>();
  const self = { title, revealed: 0, open: true, messages, panel: {} as vscode.WebviewPanel };
  self.panel = {
    viewType, title, visible: true, reveal: () => { self.revealed += 1; },
    onDidChangeViewState: state.event, onDidDispose: disposed.event,
    dispose: () => { if (self.open) { self.open = false; disposed.fire(); } },
    webview: { html: "", options: {}, cspSource: "csp", onDidReceiveMessage: messages.event, asWebviewUri: (uri: unknown) => uri, postMessage: async () => true },
  } as unknown as vscode.WebviewPanel;
  return self;
}

function outerView() {
  const messages = new vscode.EventEmitter<unknown>();
  const visibility = new vscode.EventEmitter<void>();
  const disposed = new vscode.EventEmitter<void>();
  const posted: unknown[] = [];
  const view = {
    viewType: "blacksite.main", visible: true, badge: undefined as vscode.ViewBadge | undefined, show: () => undefined,
    onDidChangeVisibility: visibility.event, onDidDispose: disposed.event,
    webview: {
      html: "", options: {}, cspSource: "csp", onDidReceiveMessage: messages.event, asWebviewUri: (uri: unknown) => uri,
      postMessage: async (message: unknown) => { posted.push(message); return true; },
    },
  };
  return { view: view as unknown as vscode.WebviewView, posted, messages, visibility, disposed };
}

/** The shape every real provider has: keep the view, answer messages, forget it on dispose. */
function provider(name: string) {
  const seen: unknown[] = [];
  const self = {
    view: undefined as vscode.WebviewView | undefined, resolved: 0, seen, shown: 0,
    resolveWebviewView(view: vscode.WebviewView) {
      self.view = view; self.resolved += 1;
      view.webview.html = `<html>${name}`;
      view.webview.onDidReceiveMessage((message) => seen.push(message));
      view.onDidChangeVisibility(() => { if (view.visible) self.shown += 1; });
      view.onDidDispose(() => { if (self.view === view) self.view = undefined; });
    },
  };
  return self;
}

const page = (name: string, place = "sidebar"): string => `<html data-place="${place}">${name}`;

function setup(seed?: Record<string, unknown>, park?: () => Promise<void>) {
  const plans = provider("plans");
  const tickets = provider("tickets");
  const state = memento(seed);
  const host = new SurfaceHost("blacksite.main", [
    { id: "plans", label: "Plans", provider: plans, park },
    { id: "tickets", label: "Tickets", provider: tickets },
  ], state);
  return { host, plans, tickets, state, outer: outerView() };
}

beforeEach(() => { executed.length = 0; registered.clear(); panels.length = 0; });

describe("SurfaceHost", () => {
  it("draws only the page that is showing, and tells it where it is", () => {
    const { host, plans, tickets, outer } = setup();
    host.resolveWebviewView(outer.view);
    expect(outer.view.webview.html).toBe(page("plans"));
    expect([plans.resolved, tickets.resolved]).toEqual([1, 0]);
  });

  it("switches surface, telling the old provider its view is gone", async () => {
    const { host, plans, tickets, outer } = setup();
    host.resolveWebviewView(outer.view);
    const old = plans.view!;
    await host.show("tickets");
    expect(outer.view.webview.html).toBe(page("tickets"));
    expect(plans.view).toBeUndefined();
    expect(tickets.view?.visible).toBe(true);
    expect(old.visible).toBe(false);
    old.webview.html = "<late>";
    expect(outer.view.webview.html).toBe(page("tickets"));
    expect(await old.webview.postMessage({ type: "late" })).toBe(false);
    expect(outer.posted).toEqual([]);
    expect(executed).toContainEqual(["setContext", "blacksite.main.surface", "tickets"]);
    expect(executed.at(-1)).toEqual(["blacksite.main.focus"]);
  });

  it("delivers page messages to the surface on screen and to no other", async () => {
    const { host, plans, tickets, outer } = setup();
    host.resolveWebviewView(outer.view);
    outer.messages.fire({ type: "ready" });
    await host.show("tickets");
    outer.messages.fire({ type: "file_ticket" });
    expect(plans.seen).toEqual([{ type: "ready" }]);
    expect(tickets.seen).toEqual([{ type: "file_ticket" }]);
  });

  it("holds messages until the page has loaded, then sends them in order", async () => {
    const { host, tickets, outer } = setup();
    host.resolveWebviewView(outer.view);
    await host.show("tickets");
    const sent = [tickets.view!.webview.postMessage({ n: 1 }), tickets.view!.webview.postMessage({ n: 2 })];
    expect(outer.posted).toEqual([]);
    outer.messages.fire({ type: "workspace_ui_ready" });
    expect(outer.posted).toEqual([{ n: 1 }, { n: 2 }]);
    expect(await Promise.all(sent)).toEqual([true, true]);
    await tickets.view!.webview.postMessage({ n: 3 });
    expect(outer.posted).toHaveLength(3);
  });

  it("settles held messages when the surface is left before its page loaded", async () => {
    const { host, plans, outer } = setup();
    host.resolveWebviewView(outer.view);
    const held = plans.view!.webview.postMessage({ n: 1 });
    await host.show("tickets");
    expect(await held).toBe(false);
  });

  it("keeps each surface's own focus command, and does not redraw the one already showing", async () => {
    const { host, plans, tickets, outer } = setup();
    host.registerCommands();
    host.resolveWebviewView(outer.view);
    await registered.get("blacksite.plans.focus")!();
    expect(plans.resolved).toBe(1);
    await registered.get("blacksite.tickets.focus")!();
    expect(tickets.resolved).toBe(1);
  });

  it("remembers the last surface, and ignores one that no longer exists", async () => {
    const { host, state } = setup();
    await host.show("tickets"); // before VS Code has opened the pane
    const again = new SurfaceHost("blacksite.main", [
      { id: "plans", label: "Plans", provider: provider("plans") },
      { id: "tickets", label: "Tickets", provider: provider("tickets") },
    ], state);
    expect(again.active).toBe("tickets");
    expect(setup({ "blacksite.main.surface": "gone" }).host.active).toBe("plans");
  });

  it("starts again when VS Code disposes and reopens the pane", () => {
    const { host, plans, outer } = setup();
    host.resolveWebviewView(outer.view);
    outer.disposed.fire();
    expect(plans.view).toBeUndefined();
    const next = outerView();
    host.resolveWebviewView(next.view);
    expect(next.view.webview.html).toBe(page("plans"));
    next.visibility.fire();
    expect(plans.shown).toBe(1);
  });

  it("lets a page hand over before the next one takes its place, and ends on the last one asked for", async () => {
    const order: string[] = [];
    let handOver!: () => void;
    const { host, plans, tickets, outer } = setup(undefined, () => { order.push("parked"); return new Promise((resolve) => { handOver = resolve; }); });
    host.resolveWebviewView(outer.view);
    const first = host.show("tickets");
    const second = host.show("plans");
    await Promise.resolve(); await Promise.resolve();
    // Still the old page, and still able to answer: it has not finished handing over.
    expect(order).toEqual(["parked"]);
    expect(plans.view?.visible).toBe(true);
    handOver();
    await first;
    expect(tickets.resolved).toBe(1);
    await second;
    expect(host.active).toBe("plans");
    expect(outer.view.webview.html).toBe(page("plans"));
  });

  it("moves on when a page fails to hand over", async () => {
    const { host, outer } = setup(undefined, () => Promise.reject(new Error("page is gone")));
    host.resolveWebviewView(outer.view);
    await host.show("tickets");
    expect(outer.view.webview.html).toBe(page("tickets"));
  });

  it("opens a page in an editor tab with a view of its own, and sends the sidebar home", async () => {
    const { host, plans, tickets, outer } = setup({ "blacksite.main.surface": "tickets" });
    host.resolveWebviewView(outer.view);
    await host.openInEditor("tickets");
    expect(outer.view.webview.html).toBe(page("plans"));
    expect(panels.map((panel) => panel.title)).toEqual(["Blacksite: Tickets"]);
    expect(tickets.view!.webview.html).toBe(page("tickets", "editor"));
    // Leaving a sidebar page behind must not be mistaken for the editor's page closing.
    await host.show("tickets");
    expect(panels[0]!.revealed).toBe(1);
    expect(plans.view?.visible).toBe(true);
    panels[0]!.messages.fire({ type: "file_ticket" });
    expect(tickets.seen).toEqual([{ type: "file_ticket" }]);
  });

  it("brings a page back to the sidebar, and shows it there again once its tab is closed", async () => {
    const { host, tickets, outer } = setup();
    host.resolveWebviewView(outer.view);
    await host.openInEditor("tickets");
    await host.dock("tickets");
    expect(panels[0]!.open).toBe(false);
    expect(outer.view.webview.html).toBe(page("tickets"));
    expect(tickets.view?.visible).toBe(true);
    await host.openInEditor("tickets");
    panels[1]!.panel.dispose();
    expect(tickets.view).toBeUndefined();
    await host.show("tickets");
    expect(outer.view.webview.html).toBe(page("tickets"));
  });

  it("does not move the first page to the editor: the sidebar needs somewhere to go", async () => {
    const { host, outer } = setup();
    host.resolveWebviewView(outer.view);
    await host.openInEditor("plans");
    expect(panels).toEqual([]);
    expect(host.active).toBe("plans");
  });

  it("keeps the count on the icon whichever page is showing, and after the view is rebuilt", async () => {
    const { host, outer } = setup();
    const badge = { value: 2, tooltip: "Two approvals" };
    host.setBadge(badge);
    host.resolveWebviewView(outer.view);
    expect(outer.view.badge).toEqual(badge);
    await host.show("tickets");
    expect(outer.view.badge).toEqual(badge);
    outer.disposed.fire();
    const next = outerView();
    host.resolveWebviewView(next.view);
    expect(next.view.badge).toEqual(badge);
    host.setBadge(undefined);
    expect(next.view.badge).toBeUndefined();
  });
});
