/* Messages to a page that may not be open yet. A page says `page_ready` once it is listening; what has
   to arrive waits until then. */
import * as vscode from "vscode";

export class PageMessages {
  private _webview: vscode.Webview | undefined;
  private _ready = false;
  private _waiting: unknown;

  attach(view: vscode.WebviewView): vscode.Disposable {
    this._webview = view.webview;
    this._ready = false;
    const mine = view.webview;
    return vscode.Disposable.from(
      mine.onDidReceiveMessage((message: { type?: unknown }) => {
        if (message?.type !== "page_ready") return;
        this._ready = true;
        const waiting = this._waiting;
        this._waiting = undefined;
        if (waiting !== undefined) void mine.postMessage(waiting);
      }),
      view.onDidDispose(() => { if (this._webview === mine) { this._webview = undefined; this._ready = false; } }),
    );
  }

  /** For a page that is open. It reads everything afresh when it opens, so nobody misses this. */
  tell(message: unknown): void { if (this._ready) void this._webview?.postMessage(message); }

  /** Where the page should go, now or as soon as it is open. */
  show(message: unknown): void { if (this._ready) this.tell(message); else this._waiting = message; }
}
