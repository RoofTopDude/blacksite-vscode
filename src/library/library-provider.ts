/* The Assets page: what the library holds, for the person whose choices it records.
 *
 * The agent keeps previews, models, sounds and modules in `.blacksite/library` (library.ts) and
 * finds them again by name. This page shows the same items as pictures, plays the live version of
 * one on request, says what was decided about it, and hands it to the chat. */
import * as path from "node:path";
import * as vscode from "vscode";
import type { BrowserRunner } from "../chromium-runner.js";
import { renderWebviewHtml } from "../webview-html.js";
import { bindWorkspaceUi } from "../workspace-ui-host.js";
import { Library, LIBRARY_DIR, type LibraryItem } from "./library.js";
import { libraryPageItem, libraryResourceRoots, showLibraryItem } from "./library-page.js";

interface LibraryPageDeps {
  projectCss: () => string;
  runner?: BrowserRunner;
  injectChatContext: (text: string, label: string) => void;
}

export class LibraryProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private _view?: vscode.WebviewView;
  private readonly _viewSubscriptions: vscode.Disposable[] = [];
  private readonly _watcher?: vscode.FileSystemWatcher;
  private readonly _library: Library;
  private _due?: NodeJS.Timeout;

  constructor(
    private readonly _context: vscode.ExtensionContext,
    private readonly _workspaceRoot: string,
    private readonly _deps: LibraryPageDeps,
  ) {
    this._library = new Library(_workspaceRoot);
    if (!_workspaceRoot) return;
    this._watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(_workspaceRoot, `${LIBRARY_DIR}/**`));
    // Keeping one question's options writes a few files each, so a change waits for the rest.
    const changed = (): void => { clearTimeout(this._due); this._due = setTimeout(() => this._postState(), 250); };
    this._watcher.onDidChange(changed);
    this._watcher.onDidCreate(changed);
    this._watcher.onDidDelete(changed);
  }

  dispose(): void {
    clearTimeout(this._due);
    this._watcher?.dispose();
    this._leave();
  }

  private _leave(): void {
    for (const subscription of this._viewSubscriptions.splice(0)) subscription.dispose();
    this._view = undefined;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this._leave();
    this._view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this._context.extensionUri, "out"),
        ...libraryResourceRoots(this._workspaceRoot),
      ],
    };
    view.webview.html = renderWebviewHtml(view.webview, this._context.extensionUri, "library.js");
    this._viewSubscriptions.push(
      bindWorkspaceUi(view.webview, this._context),
      view.webview.onDidReceiveMessage((message: Record<string, unknown>) => void this._onMessage(message)),
      view.onDidChangeVisibility(() => { if (view.visible) this._postState(); }),
      view.onDidDispose(() => { if (this._view === view) this._leave(); }),
    );
    this._postState();
  }

  private _postState(): void {
    const webview = this._view?.webview;
    if (!webview) return;
    const items = this._library.list().map((item) => libraryPageItem(webview, this._workspaceRoot, item));
    void webview.postMessage({ type: "library_state", items, workspace: !!this._workspaceRoot });
  }

  private async _onMessage(message: Record<string, unknown>): Promise<void> {
    if (message.type === "ready") return this._postState();
    const item = typeof message.name === "string" ? this._library.read(message.name) : undefined;
    if (!item) return;
    switch (message.type) {
      case "library_show": return showLibraryItem(this._view?.webview, this._workspaceRoot, item.name, this._deps.projectCss(), this._deps.runner);
      case "library_present": await vscode.commands.executeCommand("blacksite.openPresentation", { library: item.name }); return;
      case "library_use": {
        this._deps.injectChatContext(useText(item), item.title);
        await vscode.commands.executeCommand("blacksite.chat.focus");
        return;
      }
      case "library_open": return this._open(item);
      case "library_remove": return this._remove(item);
    }
  }

  private async _open(item: LibraryItem): Promise<void> {
    const file = item.source ?? item.files[0]?.path;
    if (!file) return;
    const uri = vscode.Uri.file(path.resolve(this._workspaceRoot, file));
    // A model or a sound has no editor of its own, so it is pointed out instead.
    if (item.source) await vscode.window.showTextDocument(uri, { preview: true });
    else await vscode.commands.executeCommand("revealInExplorer", uri);
  }

  private async _remove(item: LibraryItem): Promise<void> {
    const outside = item.files.filter((file) => !file.path.startsWith(`${item.path}/`)).length;
    const answer = await vscode.window.showWarningMessage(
      `Remove "${item.title}" from the library?`,
      { modal: true, detail: `${item.path} goes to the trash.${outside ? " The project files it shows stay where they are." : ""}` },
      "Remove",
    );
    if (answer !== "Remove") return;
    await vscode.workspace.fs.delete(vscode.Uri.file(path.resolve(this._workspaceRoot, item.path)), { recursive: true, useTrash: true });
    this._postState();
  }
}

/** What is put in the chat box for the user to finish. */
export function useText(item: LibraryItem): string {
  const from = item.kind === "kit" ? "module" : item.kind;
  return `Use the ${from} "${item.title}" from the library (library/${item.name}) `;
}
