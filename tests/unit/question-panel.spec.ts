import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { QuestionPanel } from "../../src/question-panel.js";
import type { QCardQuestion } from "../../src/shared/questions.js";

/* The editor view of a question that is waiting in the chat. */

interface FakePanel {
  html: string; posted: unknown[]; reveals: number; disposed: boolean;
  receive(message: unknown): void;
}

const { panels } = vi.hoisted(() => ({ panels: [] as FakePanel[] }));

vi.mock("../../src/workspace-ui-host.js", () => ({ bindWorkspaceUi: () => ({ dispose() {} }) }));
vi.mock("../../src/webview-html.js", () => ({ renderWebviewHtml: (_webview: unknown, _uri: unknown, script: string) => `<script src="${script}">` }));
vi.mock("vscode", async () => {
  const mock = await import("./helpers/vscode-mock.js");
  const createWebviewPanel = () => {
    let onMessage: (message: unknown) => void = () => undefined;
    const onDispose: Array<() => void> = [];
    const fake: FakePanel = { html: "", posted: [], reveals: 0, disposed: false, receive: (message) => onMessage(message) };
    panels.push(fake);
    return {
      viewColumn: 1,
      webview: {
        set html(value: string) { fake.html = value; },
        postMessage: async (message: unknown) => { fake.posted.push(message); return true; },
        onDidReceiveMessage: (listener: (message: unknown) => void) => { onMessage = listener; return { dispose() {} }; },
      },
      reveal: () => { fake.reveals++; },
      onDidDispose: (listener: () => void) => { onDispose.push(listener); return { dispose() {} }; },
      dispose: () => { fake.disposed = true; onDispose.forEach((listener) => listener()); },
    };
  };
  return { ...mock, ViewColumn: { Active: -1 }, window: { ...mock.window, createWebviewPanel } };
});

const questions: QCardQuestion[] = [{ question: "Which?", options: [{ key: "a", label: "A" }] }];
beforeEach(() => { panels.length = 0; });

function open() {
  const handlers = { onAnswer: vi.fn(), onPreviewProblem: vi.fn(), openFile: vi.fn() };
  const panel = new QuestionPanel({ extensionUri: vscode.Uri.file("/ext") } as never, handlers);
  panel.open("call-1", questions, ".app{}", [{ keys: ["a"] }]);
  return { panel, handlers };
}

describe("QuestionPanel", () => {
  it("hands the page the question, the stylesheet and what was already filled in", () => {
    open();
    expect(panels[0]!.html).toContain("question.js");
    panels[0]!.receive({ type: "question_ready" });
    expect(panels[0]!.posted).toEqual([{ type: "question_state", questions, projectCss: ".app{}", drafts: [{ keys: ["a"] }] }]);
  });

  it("passes on answers, preview failures and files to open, and drops anything else", () => {
    const { handlers } = open();
    for (const junk of [null, "x", { type: "question_submit", answers: "a" }, { type: "open_file" }, { type: "other" }]) panels[0]!.receive(junk);
    expect(handlers.onAnswer).not.toHaveBeenCalled();
    expect(handlers.openFile).not.toHaveBeenCalled();
    panels[0]!.receive({ type: "question_submit", answers: [{ keys: ["a"] }] });
    panels[0]!.receive({ type: "question_preview_problem", questionIndex: 0, message: "blank" });
    panels[0]!.receive({ type: "open_file", path: "src/a.ts" });
    expect(handlers.onAnswer).toHaveBeenCalledWith("call-1", [{ keys: ["a"] }]);
    expect(handlers.onPreviewProblem).toHaveBeenCalledWith("call-1", expect.objectContaining({ message: "blank" }));
    expect(handlers.openFile).toHaveBeenCalledWith("src/a.ts");
  });

  it("shows one question at a time, and returns to it when asked again", () => {
    const { panel } = open();
    panel.open("call-1", questions, "");
    expect(panels).toHaveLength(1);
    expect(panels[0]!.reveals).toBe(1);
    panel.open("call-2", questions, "");
    expect(panels).toHaveLength(2);
    expect(panels[0]!.disposed).toBe(true);
  });

  it("closes only for the question it is showing", () => {
    const { panel } = open();
    panel.close("another");
    expect(panels[0]!.disposed).toBe(false);
    panel.close("call-1");
    expect(panels[0]!.disposed).toBe(true);
  });
});
