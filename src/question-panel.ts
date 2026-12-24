import * as vscode from "vscode";
import type { QCardQuestion } from "./shared/questions.js";
import { renderWebviewHtml } from "./webview-html.js";
import { bindWorkspaceUi } from "./workspace-ui-host.js";

export interface QuestionPanelHandlers {
  /** One answer per question. The caller checks them; anything crossing from a webview is a claim. */
  onAnswer(toolCallId: string, answers: unknown[]): void;
  onPreviewProblem(toolCallId: string, message: Record<string, unknown>): void;
  openFile(path: string): void;
}

/**
 * The same question that is waiting in the chat, opened in the editor where its options can sit
 * side by side. It is the same form, so everything answerable there is answerable here, and
 * answering in either place answers both.
 */
export class QuestionPanel implements vscode.Disposable {
  private _open: { panel: vscode.WebviewPanel; toolCallId: string } | undefined;

  constructor(private readonly _context: vscode.ExtensionContext, private readonly _handlers: QuestionPanelHandlers) {}

  open(toolCallId: string, questions: QCardQuestion[], projectCss: string, drafts: unknown[] = []): void {
    if (this._open?.toolCallId === toolCallId) {
      this._open.panel.reveal(this._open.panel.viewColumn, false);
      return;
    }
    this.dispose();
    const panel = vscode.window.createWebviewPanel(
      "blacksite.question",
      questions.length === 1 ? "Question" : `${questions.length} questions`,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        // A half-given answer survives looking at another tab.
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this._context.extensionUri, "out")],
      },
    );
    this._open = { panel, toolCallId };
    const ui = bindWorkspaceUi(panel.webview, this._context);
    const receive = panel.webview.onDidReceiveMessage((raw: unknown) => {
      if (!raw || typeof raw !== "object") return;
      const message = raw as Record<string, unknown>;
      if (message["type"] === "question_ready") void panel.webview.postMessage({ type: "question_state", questions, projectCss, drafts });
      else if (message["type"] === "question_submit" && Array.isArray(message["answers"])) this._handlers.onAnswer(toolCallId, message["answers"]);
      else if (message["type"] === "question_preview_problem") this._handlers.onPreviewProblem(toolCallId, message);
      else if (message["type"] === "open_file" && typeof message["path"] === "string") this._handlers.openFile(message["path"]);
    });
    panel.onDidDispose(() => {
      ui.dispose();
      receive.dispose();
      if (this._open?.panel === panel) this._open = undefined;
    });
    panel.webview.html = renderWebviewHtml(panel.webview, this._context.extensionUri, "question.js");
  }

  /** Close the view of a question that has been answered, withdrawn or put off. */
  close(toolCallId: string): void {
    if (this._open?.toolCallId === toolCallId) this.dispose();
  }

  dispose(): void {
    const open = this._open;
    this._open = undefined;
    open?.panel.dispose();
  }
}
