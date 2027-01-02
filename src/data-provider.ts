/* The Data page's host: opens Blacksite's own store and joins it to VS Code. */
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { DATA_PAGE_OPS } from "./data/data-page-protocol.js";
import { DataPageService } from "./data/data-page-service.js";
import { DataSurfaceProvider } from "./data/data-surface-provider.js";
import { DatabaseManager, SqlDriverUnavailableError } from "./data/database-manager.js";
import { resolveStorageLocations } from "./data/database-paths.js";
import { ExactLocalVectorProvider } from "./data/exact-local-vector-provider.js";
import { applyImportRecords, collectLegacyRecords, hasImported, markImported } from "./data/legacy-import.js";
import type { ReadRunner } from "./data/query-service.js";
import { readElsewhere } from "./data/read-query-host.js";
import { PageMessages } from "./page-messages.js";
import { saveCsv } from "./save-csv.js";
import { serveCalls, type CallHandler } from "./webview-calls.js";
import { renderWebviewHtml } from "./webview-html.js";
import { resolveExistingWorkspaceFile } from "./workspace-paths.js";
import { bindWorkspaceUi } from "./workspace-ui-host.js";

const RECENT = "blacksite.data.recentQueries";

/** The project's store. Null where SQLite cannot be opened, which the page explains. */
export interface DataWorkbench {
  surface: DataSurfaceProvider | null;
  manager: DatabaseManager | null;
  file: string;
  read: ReadRunner | undefined;
  /** Why it could not be opened. */
  problem?: string;
  dispose(): void;
}

export function createDataWorkbench(context: vscode.ExtensionContext, workspaceRoot: string): DataWorkbench {
  let manager: DatabaseManager | null = null;
  try {
    const file = resolveStorageLocations({ storageFsPath: context.storageUri?.fsPath, globalStorageFsPath: context.globalStorageUri.fsPath, workspaceRoot }).databaseFile;
    manager = new DatabaseManager(file);
    manager.open();
    const opened = manager;
    const read = readElsewhere(path.join(context.extensionPath, "out", "read-query-process.js"), file);
    const surface = new DataSurfaceProvider(opened, new ExactLocalVectorProvider(opened), read);
    // Brings in `.blacksite/*` from earlier versions, once. Never a reason not to open.
    void runLegacyImport(opened).catch(() => undefined);
    return { surface, manager: opened, file, read, dispose: () => opened.close() };
  } catch (error) {
    manager?.close();
    const problem = error instanceof SqlDriverUnavailableError
      ? "This version of VS Code has no SQLite that Blacksite can use. Updating VS Code fixes it."
      : error instanceof Error ? error.message : String(error);
    return { surface: null, manager: null, file: "", read: undefined, problem, dispose: () => undefined };
  }
}

async function runLegacyImport(manager: DatabaseManager): Promise<void> {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspaceRoot || hasImported(manager)) return;
  await markImported(manager, await applyImportRecords(manager, collectLegacyRecords(workspaceRoot)));
}

export interface DataPageDependencies {
  draft: (question: string, schema: string, sql: string) => Promise<{ sql: string; note: string }>;
  attach: (text: string, label: string) => void;
}

export class DataProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly _page = new PageMessages();
  private readonly _viewSubscriptions: vscode.Disposable[] = [];
  private _dependencies: DataPageDependencies | undefined;

  constructor(private readonly _context: vscode.ExtensionContext, private readonly _workbench: DataWorkbench) {}

  /** The chat is built after this page, and it has the model. */
  connect(dependencies: DataPageDependencies): void { this._dependencies = dependencies; }

  dispose(): void { for (const subscription of this._viewSubscriptions.splice(0)) subscription.dispose(); }

  resolveWebviewView(view: vscode.WebviewView): void {
    // Called again each time the page is shown after being hidden.
    this.dispose();
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this._context.extensionUri, "out")] };
    view.webview.html = renderWebviewHtml(view.webview, this._context.extensionUri, "data.js");
    this._viewSubscriptions.push(
      bindWorkspaceUi(view.webview, this._context),
      serveCalls(view.webview, this._operations()),
      this._page.attach(view),
      view.webview.onDidReceiveMessage((message: { type?: unknown }) => {
        if (message?.type === "open_external_data") void vscode.commands.executeCommand("blacksite.externalData.focus");
      }),
    );
  }

  refresh(): void { this._page.tell({ type: "data_changed" }); }

  /** Opens the page with a statement in its editor. */
  async showQuery(query: { sql: string; id?: string; name?: string }): Promise<void> {
    await vscode.commands.executeCommand("blacksite.data.focus");
    this._page.show({ type: "data_show", ...query });
  }

  private _operations(): Record<string, CallHandler> {
    const { surface, manager, file, read, problem } = this._workbench;
    if (!surface || !manager) {
      const missing = (): Promise<never> => Promise.reject(new Error(problem ?? "Blacksite's store could not be opened."));
      return Object.fromEntries(DATA_PAGE_OPS.map((op) => [op, missing]));
    }
    const settings = vscode.workspace.getConfiguration("blacksite.data");
    const between = (key: string, fallback: number, least: number, most: number): number => Math.max(least, Math.min(most, Math.round(Number(settings.get(key, fallback)) || fallback)));
    const service = new DataPageService(manager, surface, file, read, {
      settings: () => ({ pageSize: between("previewPageSize", 50, 10, 500), maxRows: between("maxQueryRows", 500, 1, 10_000), canDraft: settings.get("enableAssistant", true) && this._dependencies !== undefined }),
      draft: (question, schema, sql) => {
        if (!this._dependencies) throw new Error("The chat is not ready yet. Try again in a moment.");
        return this._dependencies.draft(question, schema, sql);
      },
      saveFile: saveCsv,
      openFile: (target) => this._openFile(target),
      confirm: async (message) => await vscode.window.showWarningMessage("Change Blacksite's own store?", { modal: true, detail: `${message}\n\nBlacksite relies on these records. There is no undo.` }, "Run it") === "Run it",
      attach: async (text, label) => {
        await vscode.commands.executeCommand("blacksite.chat.focus");
        this._dependencies?.attach(text, label);
      },
      recent: () => this._context.workspaceState.get<string[]>(RECENT, []),
      setRecent: (queries) => void this._context.workspaceState.update(RECENT, queries),
    });
    return Object.fromEntries(DATA_PAGE_OPS.map((op) => [op, (service[op] as CallHandler).bind(service)]));
  }

  private async _openFile(file: string): Promise<void> {
    const roots = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [os.homedir()];
    const found = resolveExistingWorkspaceFile(file, roots) ?? resolveExistingWorkspaceFile(path.join(".blacksite", "reference", file), roots);
    if (!found) throw new Error(`${file} is no longer in this project.`);
    await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(found), { preview: true });
  }
}
