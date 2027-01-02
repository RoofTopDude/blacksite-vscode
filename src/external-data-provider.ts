/* The External Data page's host: joins the database service to VS Code. */
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { ActivityLog } from "./database/activity-log.js";
import { wordsForChat } from "./database/chat-words.js";
import { tableName } from "./database/agent-port.js";
import { DatabaseClient } from "./database/connection-client.js";
import { ConnectionStore } from "./database/connection-store.js";
import { DatabaseService, type EnvFile, type ServiceHost } from "./database/database-service.js";
import { EXTERNAL_DATA_OPS, type AskAbout, type ConnectionView } from "./database/protocol.js";
import { PageMessages } from "./page-messages.js";
import { saveCsv } from "./save-csv.js";
import { serveCalls, type CallHandler } from "./webview-calls.js";
import { renderWebviewHtml } from "./webview-html.js";
import { bindWorkspaceUi } from "./workspace-ui-host.js";

const ENV_FILES = "**/.env*";
const NOT_THESE = "**/{node_modules,.git,dist,build,out,vendor,venv,.venv}/**";
const MAX_ENV_SIZE = 200_000;

export interface ExternalDataDependencies {
  draft: ServiceHost["draft"];
  attach: (text: string, label: string) => void;
}

export const describeForChat = (connection: Pick<ConnectionView, "name">, about: AskAbout): { text: string; label: string } => wordsForChat({
  name: connection.name, described: `the database connection "${connection.name}"`, tools: "database_schema and database_query", table: tableName,
}, about);

export class ExternalDataProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  readonly service: DatabaseService;
  private readonly _page = new PageMessages();
  private readonly _viewSubscriptions: vscode.Disposable[] = [];

  constructor(private readonly _context: vscode.ExtensionContext, dependencies: ExternalDataDependencies) {
    const script = path.join(_context.extensionPath, "out", "database-process.js");
    this.service = new DatabaseService(
      new ConnectionStore(_context.globalState, _context.workspaceState, _context.secrets),
      new ActivityLog(path.join((_context.storageUri ?? _context.globalStorageUri).fsPath, "database-activity")),
      {
        envFiles: () => this._envFiles(),
        readFile: async (file) => Buffer.from(await vscode.workspace.fs.readFile(this._file(file))).toString("utf8"),
        saveFile: saveCsv,
        draft: dependencies.draft,
        ask: async (connection, about) => {
          const { text, label } = describeForChat(connection, about);
          await vscode.commands.executeCommand("blacksite.chat.focus");
          dependencies.attach(text, label);
        },
      },
      (endpoint, password, login) => new DatabaseClient(script, endpoint, password, login),
    );
    this.service.onChange(() => this._page.tell({ type: "external_changed" }));
  }

  dispose(): void {
    for (const subscription of this._viewSubscriptions.splice(0)) subscription.dispose();
    this.service.dispose();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    for (const subscription of this._viewSubscriptions.splice(0)) subscription.dispose();
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this._context.extensionUri, "out")] };
    view.webview.html = renderWebviewHtml(view.webview, this._context.extensionUri, "external-data.js");
    const operations = Object.fromEntries(EXTERNAL_DATA_OPS.map((op) => [op, (this.service[op] as CallHandler).bind(this.service)]));
    this._viewSubscriptions.push(
      bindWorkspaceUi(view.webview, this._context),
      serveCalls(view.webview, operations),
      view.webview.onDidReceiveMessage((message: { type?: unknown }) => { if (message?.type === "open_data") void vscode.commands.executeCommand("blacksite.data.focus"); }),
      this._page.attach(view),
    );
  }

  /** Opens the page on a connection, with a statement in its editor when there is one. */
  async show(target: { connection: string; sql?: string }): Promise<void> {
    await vscode.commands.executeCommand("blacksite.externalData.focus");
    const connection = (await this.service.state()).connections.find((entry) => entry.id === target.connection || entry.name === target.connection);
    if (connection) this._page.show({ type: "external_show", connection: connection.id, ...(target.sql ? { sql: target.sql } : {}) });
  }

  private async _envFiles(): Promise<EnvFile[]> {
    const found = await vscode.workspace.findFiles(ENV_FILES, NOT_THESE, 60);
    const files = found.filter((uri) => !/\.(?:example|sample|template|dist|defaults?)$/i.test(uri.path) && !/\.envrc$/i.test(uri.path));
    const read = await Promise.all(files.map(async (uri): Promise<EnvFile[]> => {
      try {
        if ((await vscode.workspace.fs.stat(uri)).size > MAX_ENV_SIZE) return [];
        return [{ file: vscode.workspace.asRelativePath(uri), text: Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8") }];
      } catch { return []; }
    }));
    // The one at the top of the project first.
    return read.flat().sort((a, b) => a.file.split("/").length - b.file.split("/").length || a.file.localeCompare(b.file));
  }

  private _file(file: string): vscode.Uri {
    const expanded = file.replace(/^~(?=[/\\])/, os.homedir());
    if (path.isAbsolute(expanded)) return vscode.Uri.file(expanded);
    return vscode.Uri.joinPath(vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir()), expanded);
  }
}
