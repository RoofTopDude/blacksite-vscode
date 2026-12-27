/* A presentation in an editor tab: shown slide by slide, with notes and an overview, saved from there
 * as PowerPoint, PDF, a web page or a video, and drawn again whenever its file changes.
 *
 * The page is the same one a deck is saved as (outputs.ts); here it also gets the buttons that need
 * VS Code. Every way in (the file's title bar, the Explorer, a card in the chat, the Library page)
 * goes through one command, so a deck has one tab however it was opened. */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { isPhysicallyWithinWorkspace } from "@blacksite/local-runtime";
import type { BrowserRunner } from "../chromium-runner.js";
import { Library } from "../library/library.js";
import { savePreview } from "../preview-save.js";
import { createWebviewNonce } from "../webview-html.js";
import { MAX_EMBEDDED_BYTES, presenterPage, writeHtml } from "./outputs.js";
import { dataUrl, deckBytes, loadDeck, readDeckSource, readyDeck, type LoadedDeck } from "./prepare.js";

export const DECK_VIEW_TYPE = "blacksite.presentation";
export const OPEN_PRESENTATION_COMMAND = "blacksite.openPresentation";
const PLAYED_FROM = ".blacksite/cache/presentations";
const FORMATS = { pptx: "PowerPoint", pdf: "PDF", html: "Web page", mp4: "Video" } as const;
type Format = keyof typeof FORMATS;

export interface OpenPresentationArgs { file?: unknown; library?: unknown; at?: unknown }
interface Open { panel: vscode.WebviewPanel; file: string; at: number; loaded?: LoadedDeck; work?: AbortController; watcher?: vscode.FileSystemWatcher; due?: NodeJS.Timeout }

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const escaped = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");

export class DeckViewer implements vscode.Disposable {
  private readonly _open = new Map<string, Open>();
  private readonly _registered: vscode.Disposable[] = [];

  constructor(private readonly _workspaceRoot: string, private readonly _runner: BrowserRunner, private readonly _projectCss: () => string) {}

  register(): this {
    this._registered.push(
      vscode.commands.registerCommand(OPEN_PRESENTATION_COMMAND, (given?: vscode.Uri | OpenPresentationArgs) => this._fromCommand(given)),
      vscode.window.registerWebviewPanelSerializer(DECK_VIEW_TYPE, {
        deserializeWebviewPanel: async (panel, state: unknown) => {
          const kept = state as { deck?: unknown; at?: unknown } | undefined;
          const file = typeof kept?.deck === "string" ? path.resolve(this._workspaceRoot, kept.deck) : "";
          if (!file || !this._workspaceRoot || !isPhysicallyWithinWorkspace(this._workspaceRoot, file) || !fs.existsSync(file)) { panel.dispose(); return; }
          this._attach(panel, file, Number(kept!.at) || 0);
        },
      }),
    );
    return this;
  }

  dispose(): void {
    for (const { panel } of [...this._open.values()]) panel.dispose();
    for (const each of this._registered.splice(0)) each.dispose();
  }

  private _fromCommand(given?: vscode.Uri | OpenPresentationArgs): void {
    const asked = given && !(given instanceof vscode.Uri) ? given : {};
    let file = given instanceof vscode.Uri ? given.fsPath : typeof asked.file === "string" ? path.resolve(this._workspaceRoot, asked.file) : undefined;
    if (typeof asked.library === "string") {
      const item = new Library(this._workspaceRoot).read(asked.library);
      const source = item?.kind === "deck" ? item.source ?? item.files[0]?.path : undefined;
      if (!source) { void vscode.window.showWarningMessage(`Blacksite: there is no presentation called "${asked.library}" in the library.`); return; }
      file = path.resolve(this._workspaceRoot, source);
    }
    file ??= vscode.window.activeTextEditor?.document.uri.fsPath;
    if (!file || !/\.(?:md|markdown)$/i.test(file)) { void vscode.window.showInformationMessage("Blacksite: open a presentation (a file ending in .deck.md) first."); return; }
    if (!this._workspaceRoot || !isPhysicallyWithinWorkspace(this._workspaceRoot, file)) { void vscode.window.showWarningMessage("Blacksite: a presentation has to be in the open workspace folder."); return; }
    this.show(file, Number(asked.at) || 0);
  }

  show(file: string, at = 0): void {
    const already = this._open.get(path.resolve(file));
    if (already) { already.panel.reveal(already.panel.viewColumn, false); return; }
    this._attach(vscode.window.createWebviewPanel(DECK_VIEW_TYPE, path.basename(file).replace(/(?:\.deck)?\.(?:md|markdown)$/i, ""), vscode.ViewColumn.Active, { retainContextWhenHidden: true }), file, at);
  }

  private _attach(panel: vscode.WebviewPanel, given: string, at: number): void {
    const file = path.resolve(given);
    const entry: Open = { panel, file, at };
    this._open.set(file, entry);
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.file(this._workspaceRoot)] };
    panel.iconPath = new vscode.ThemeIcon("preview");
    const receive = panel.webview.onDidReceiveMessage((said: Record<string, unknown>) => {
      if (typeof said?.["at"] === "number") entry.at = said["at"];
      void this._heard(entry, said).catch((error: unknown) => { void vscode.window.showErrorMessage(`Blacksite: ${message(error)}`); });
    });
    // The pictures and clips a deck shows change too, but mostly by the hand that is changing the deck.
    entry.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(path.dirname(file), path.basename(file)));
    const again = (): void => { clearTimeout(entry.due); entry.due = setTimeout(() => void this._draw(entry), 200); };
    entry.watcher.onDidChange(again);
    entry.watcher.onDidCreate(again);
    panel.onDidDispose(() => {
      receive.dispose();
      entry.watcher?.dispose();
      clearTimeout(entry.due);
      entry.work?.abort();
      if (this._open.get(file) === entry) this._open.delete(file);
    });
    void this._draw(entry);
  }

  /** Get the slides ready and put them up. The slides that are up stay until the new ones are done. */
  private async _draw(entry: Open): Promise<void> {
    entry.work?.abort();
    const work = entry.work = new AbortController();
    const { webview } = entry.panel;
    const relative = path.relative(this._workspaceRoot, entry.file).split(path.sep).join("/");
    if (!entry.loaded) webview.html = plainPage("Getting the slides ready");
    const say = (text: string): void => { if (!entry.loaded && !work.signal.aborted) webview.html = plainPage(text); else void webview.postMessage({ type: "said", text }); };
    try {
      const source = readDeckSource(this._workspaceRoot, relative);
      if ("error" in source) throw new Error(source.error);
      const made = await loadDeck(source, { workspaceRoot: this._workspaceRoot, runner: this._runner, projectCss: this._projectCss(), signal: work.signal, onProgress: say });
      if (work.signal.aborted) return;
      if (!made.ok) throw new Error(made.error);
      entry.loaded = made.deck;
      entry.panel.title = made.deck.deck.title;
      const nonce = createWebviewNonce();
      // Inside the page where they fit: a video at an address is not always one that can be moved through.
      const inside = deckBytes(made.deck) <= MAX_EMBEDDED_BYTES;
      const page = await presenterPage(readyDeck(made.deck, (file, mime) => (inside ? dataUrl(file, mime) : webview.asWebviewUri(vscode.Uri.file(file)).toString())), {
        nonce, start: entry.at, deck: relative,
        policy: `default-src 'none'; img-src data: ${webview.cspSource}; media-src data: blob: ${webview.cspSource}; font-src data: ${webview.cspSource}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'`,
      });
      if (!work.signal.aborted) webview.html = page;
    } catch (error) {
      if (work.signal.aborted) return;
      // While it is being written a deck is broken now and then. What was up stays up.
      if (entry.loaded) void webview.postMessage({ type: "said", text: message(error) });
      else webview.html = plainPage(message(error));
    }
  }

  private async _heard(entry: Open, said: Record<string, unknown>): Promise<void> {
    switch (said["type"]) {
      case "edit": {
        const line = entry.loaded?.slides[entry.at]?.slide.line ?? 1;
        const place = new vscode.Position(Math.max(0, line - 1), 0);
        const editor = await vscode.window.showTextDocument(vscode.Uri.file(entry.file), { viewColumn: vscode.ViewColumn.Beside, preview: false, selection: new vscode.Range(place, place) });
        editor.revealRange(new vscode.Range(place, place), vscode.TextEditorRevealType.AtTop);
        return;
      }
      case "open_browser": {
        if (!entry.loaded) return;
        const folder = path.join(this._workspaceRoot, PLAYED_FROM);
        const page = path.join(folder, `${createHash("sha256").update(entry.file).digest("hex").slice(0, 12)}.html`);
        await fs.promises.mkdir(folder, { recursive: true });
        await fs.promises.writeFile(path.join(folder, ".gitignore"), "# Presentations opened in the browser.\n*\n").catch(() => undefined);
        await writeHtml(this._runner, entry.loaded, page, { workspaceRoot: this._workspaceRoot });
        await vscode.env.openExternal(vscode.Uri.file(page).with({ fragment: String(entry.at + 1) }));
        return;
      }
      case "save": if (typeof said["format"] === "string" && said["format"] in FORMATS) await this._save(entry, said["format"] as Format);
    }
  }

  private async _save(entry: Open, format: Format): Promise<void> {
    const stem = path.basename(entry.file).replace(/(?:\.deck)?\.(?:md|markdown)$/i, "");
    const chosen = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(path.dirname(entry.file), `${stem}.${format}`)), filters: { [FORMATS[format]]: [format] }, title: "Save the presentation" });
    if (!chosen) return;
    const relative = path.relative(this._workspaceRoot, entry.file).split(path.sep).join("/");
    const saved = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Saving ${path.basename(chosen.fsPath)}`, cancellable: true }, (progress, cancelled) => {
      const work = new AbortController();
      cancelled.onCancellationRequested(() => work.abort());
      return savePreview(this._runner, { type: "deck", content: relative }, { file: chosen.fsPath }, { workspaceRoot: this._workspaceRoot, projectCss: this._projectCss(), signal: work.signal, onProgress: (text) => progress.report({ message: text }) });
    });
    if (!saved.ok) { if (saved.error !== "Cancelled.") void vscode.window.showErrorMessage(`Blacksite: it was not saved. ${saved.error}`); return; }
    const folder = process.platform === "darwin" ? "Show in Finder" : "Show in Folder";
    const answer = await vscode.window.showInformationMessage(`Saved ${path.basename(chosen.fsPath)}.${saved.note ? ` ${saved.note}` : ""}`, "Open", folder);
    if (answer === "Open") await vscode.env.openExternal(chosen);
    else if (answer === folder) await vscode.commands.executeCommand("revealFileInOS", chosen);
  }
}

/** What the tab says before there are slides, or instead of them. */
const plainPage = (text: string): string => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>body{display:flex;align-items:center;justify-content:center;height:100vh;margin:0;padding:0 32px;box-sizing:border-box;background:#0b0b0d;color:#a1a1aa;font:13px/1.5 var(--vscode-font-family,sans-serif);text-align:center}</style></head><body><p role="status">${escaped(text)}</p></body></html>`;
