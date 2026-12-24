/* The one sidebar view, and the page it is showing.
 *
 * Chat, Map, Plans, Tickets and the rest each keep their own provider, written against a
 * WebviewView it believes it owns. This hands the visible one a stand-in for the real view and, on
 * a switch, tells it the view was disposed, which every provider already handles because VS Code
 * does the same thing. A page can also be opened in an editor tab, where it gets a view of its own
 * and stays until the tab is closed.
 */
import * as vscode from "vscode";

export interface Surface {
  id: string;
  label: string;
  provider: vscode.WebviewViewProvider;
  /** Settles once the page has handed over what a reload would lose. Awaited before another page
   *  takes its place. */
  park?: () => Promise<void>;
  /** For a page that already has its own way of opening in the editor. */
  editor?: { open: () => void; close: () => void };
}

/** Where a page is drawn. The page reads it from <html data-place> to choose its header. */
type Place = "sidebar" | "editor";

/** Sent once by every page when it has mounted (WorkspaceBar.tsx and each app's own first effect). */
const PAGE_READY = new Set(["ready", "workspace_ui_ready"]);

/** The part of a view one surface sees while it is on screen. */
class SurfaceView implements vscode.WebviewView {
  private readonly _disposed = new vscode.EventEmitter<void>();
  private readonly _visibility = new vscode.EventEmitter<void>();
  private readonly _messages = new vscode.EventEmitter<unknown>();
  private readonly _subscriptions: vscode.Disposable[];
  private _live = true;
  /** Messages sent before the page can hear them: a switch reloads it, and "open Data, then load
      this query" must not lose the query. */
  private _held: { message: unknown; done: (sent: boolean) => void }[] | undefined = [];
  readonly onDidDispose = this._disposed.event;
  readonly onDidChangeVisibility = this._visibility.event;
  readonly webview: vscode.Webview;
  title?: string;
  description?: string;
  badge?: vscode.ViewBadge;

  constructor(private readonly _outer: vscode.WebviewView, place: Place) {
    const outer = _outer.webview;
    const live = (): boolean => this._live;
    this._subscriptions = [
      outer.onDidReceiveMessage((message) => {
        if (PAGE_READY.has(String((message as { type?: unknown } | null)?.type))) this._release();
        this._messages.fire(message);
      }),
      _outer.onDidChangeVisibility(() => this._visibility.fire()),
    ];
    const messages = this._messages.event;
    this.webview = {
      get options() { return outer.options; },
      set options(value) { if (live()) outer.options = value; },
      get html() { return outer.html; },
      set html(value) { if (live()) outer.html = value.replace("<html", `<html data-place="${place}"`); },
      get cspSource() { return outer.cspSource; },
      onDidReceiveMessage: messages,
      // A late answer meant for a surface that is no longer on screen must not reach the next one.
      postMessage: (message: unknown) => {
        if (!live()) return Promise.resolve(false);
        const held = this._held;
        if (!held) return outer.postMessage(message);
        return new Promise<boolean>((done) => { held.push({ message, done }); });
      },
      asWebviewUri: (uri: vscode.Uri) => outer.asWebviewUri(uri),
    };
  }

  get viewType(): string { return this._outer.viewType; }
  get visible(): boolean { return this._live && this._outer.visible; }
  show(preserveFocus?: boolean): void { this._outer.show(preserveFocus); }

  private _release(): void {
    const held = this._held ?? [];
    this._held = undefined;
    for (const { message, done } of held) void this._outer.webview.postMessage(message).then(done, () => done(false));
  }

  dispose(): void {
    if (!this._live) return;
    this._live = false;
    for (const { done } of this._held ?? []) done(false);
    this._held = undefined;
    this._disposed.fire();
    for (const subscription of this._subscriptions) subscription.dispose();
    for (const emitter of [this._disposed, this._visibility, this._messages]) emitter.dispose();
  }
}

/** Stands in for a surface whose backing store could not be opened, so its tab says why. */
export function unavailableSurface(reason: string): vscode.WebviewViewProvider {
  return {
    resolveWebviewView: (view) => {
      view.webview.html = `<!DOCTYPE html><html><body style="padding:12px;color:var(--vscode-descriptionForeground)">${reason}</body></html>`;
    },
  };
}

/** An editor tab, seen as the view a provider expects. */
function panelAsView(panel: vscode.WebviewPanel): vscode.WebviewView {
  const visibility = new vscode.EventEmitter<void>();
  panel.onDidChangeViewState(() => visibility.fire());
  panel.onDidDispose(() => visibility.dispose());
  return {
    viewType: panel.viewType,
    webview: panel.webview,
    get visible() { return panel.visible; },
    onDidChangeVisibility: visibility.event,
    onDidDispose: panel.onDidDispose,
    show: (preserveFocus?: boolean) => panel.reveal(undefined, preserveFocus),
  };
}

export class SurfaceHost implements vscode.WebviewViewProvider, vscode.Disposable {
  private _outer: vscode.WebviewView | undefined;
  private _current: SurfaceView | undefined;
  private _active: string;
  private _badge: vscode.ViewBadge | undefined;
  private readonly _panels = new Map<string, vscode.WebviewPanel>();
  /** Switches run one at a time: leaving a page can take a moment, and two quick clicks must end
   *  on the second page rather than on whichever finished last. */
  private _queue: Promise<unknown> = Promise.resolve();

  constructor(
    /** The contributed view, "blacksite.main". */
    readonly viewId: string,
    /** The first is home: what the sidebar shows when the page it was on moves to the editor. */
    private readonly _surfaces: readonly Surface[],
    private readonly _state: vscode.Memento,
  ) {
    const saved = _state.get<string>(this._stateKey);
    this._active = this._find(saved)?.id ?? _surfaces[0]!.id;
    this._announce();
  }

  private get _stateKey(): string { return `${this.viewId}.surface`; }

  private _find(id: string | undefined): Surface | undefined { return this._surfaces.find((surface) => surface.id === id); }

  private _inTurn(task: () => Promise<void>): Promise<void> {
    const run = this._queue.then(task);
    this._queue = run.catch(() => undefined);
    return run;
  }

  get active(): string { return this._active; }

  /** Every page stays reachable by the command VS Code gave it when it was a view of its own. */
  registerCommands(): vscode.Disposable[] {
    return this._surfaces.map((surface) => vscode.commands.registerCommand(`blacksite.${surface.id}.focus`, () => this.show(surface.id)));
  }

  /** The count on the activity bar icon. It belongs to the view, whichever page is on screen. */
  setBadge(badge: vscode.ViewBadge | undefined): void {
    this._badge = badge;
    if (this._outer) this._outer.badge = badge;
  }

  /** Bring a page forward, where it is: in its editor tab if it has one, or else in the sidebar. */
  show(id: string): Promise<void> {
    return this._inTurn(async () => {
      if (!this._find(id)) return;
      const panel = this._panels.get(id);
      if (panel) { panel.reveal(); return; }
      await this._switchTo(id);
      await vscode.commands.executeCommand(`${this.viewId}.focus`);
    });
  }

  /** Move a page into an editor tab. The sidebar goes home, so the two can be seen together. */
  openInEditor(id: string): Promise<void> {
    return this._inTurn(async () => {
      const surface = this._find(id);
      const home = this._surfaces[0]!;
      if (!surface || surface === home) return;
      const open = this._panels.get(id);
      if (open) { open.reveal(); return; }
      if (this._active === id) await this._switchTo(home.id);
      if (surface.editor) { surface.editor.open(); return; }
      const panel = vscode.window.createWebviewPanel(`${this.viewId}.editor`, `Blacksite: ${surface.label}`, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
      this._panels.set(id, panel);
      const view = new SurfaceView(panelAsView(panel), "editor");
      panel.onDidDispose(() => {
        this._panels.delete(id);
        view.dispose();
      });
      this._resolve(surface, view);
    });
  }

  /** Bring a page back from its editor tab. */
  async dock(id: string): Promise<void> {
    this._panels.get(id)?.dispose();
    this._find(id)?.editor?.close();
    await this.show(id);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this._outer = view;
    view.badge = this._badge;
    view.onDidDispose(() => {
      if (this._outer !== view) return;
      this._outer = undefined;
      this._current?.dispose();
      this._current = undefined;
    });
    this._render();
  }

  private async _switchTo(id: string): Promise<void> {
    if (id === this._active) return;
    if (this._current) await this._find(this._active)?.park?.().catch(() => undefined);
    this._active = id;
    this._announce();
    void this._state.update(this._stateKey, id);
    this._render();
  }

  private _render(): void {
    if (!this._outer) return; // drawn when VS Code opens the sidebar
    this._current?.dispose();
    this._current = new SurfaceView(this._outer, "sidebar");
    this._resolve(this._find(this._active)!, this._current);
  }

  private _resolve(surface: Surface, view: SurfaceView): void {
    void surface.provider.resolveWebviewView(view, { state: undefined }, new vscode.CancellationTokenSource().token);
  }

  /** Lets package.json show a button only beside the page it belongs to. */
  private _announce(): void {
    void vscode.commands.executeCommand("setContext", `${this.viewId}.surface`, this._active);
  }

  dispose(): void {
    for (const panel of [...this._panels.values()]) panel.dispose();
    this._current?.dispose();
    this._current = undefined;
    this._outer = undefined;
  }
}
