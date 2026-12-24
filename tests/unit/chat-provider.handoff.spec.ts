/* Leaving the chat for another page unloads it. These follow the messages a page gets when it is
   opened again: whether it resumes where it was, and what it is told when it cannot. */
import * as vscode from "vscode";
import { describe, expect, it, vi } from "vitest";
import { ChatProvider } from "../../src/chat-provider.js";

interface Page { view: vscode.WebviewView; sent: Array<Record<string, unknown>>; close(): void; say(message: Record<string, unknown>): Promise<void> }

function makeChat(stored?: { sessionId: string; messages: unknown[] }) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const chat: any = Object.create(ChatProvider.prototype);
  const badges: unknown[] = [];
  Object.assign(chat, {
    _viewSubscriptions: [], _viewReady: false, _beforeFirstPage: [], _finishedUnseen: false,
    _liveGates: new Map(), _sessionSpend: new Map(), _sessionTokens: new Map(), _sessionChatGpt: new Map(),
    _context: { extensionUri: vscode.Uri.file("/ext"), workspaceState: { get: (_key: string, fallback: unknown) => fallback } },
    _loadHtml: () => "<html>",
    _renderGuardStore: undefined,
    _research: { send: async () => undefined },
    _runController: { replayState() {}, applyAttentionBadge() {}, flushPendingPreflight: async () => undefined, attention: { list: () => [] } },
    _runner: { acknowledgeRun() {}, busy: false },
    _sessionStore: { loadActive: () => stored },
    _postPreviewAssets() {}, _postApprovalMode() {}, _postRewindPoints() {},
  });
  Object.defineProperty(chat, "_renderGuard", { value: { clearPending() {}, promotePending() {}, quarantined: () => [] } });
  Object.defineProperty(chat, "_sessions", { value: { stale: false, current: null } });
  Object.defineProperty(chat, "_session", { value: null, writable: true });
  const open = (answer?: string): Page => {
    const messages = new vscode.EventEmitter<Record<string, unknown>>();
    const disposed = new vscode.EventEmitter<void>();
    const sent: Array<Record<string, unknown>> = [];
    const say = async (message: Record<string, unknown>): Promise<void> => { messages.fire(message); await new Promise((resolve) => setTimeout(resolve, 0)); };
    const view = {
      visible: true, onDidDispose: disposed.event, onDidChangeVisibility: () => ({ dispose() {} }),
      webview: {
        options: {}, html: "", onDidReceiveMessage: messages.event,
        postMessage: async (message: Record<string, unknown>) => {
          sent.push(message);
          if (message.type === "page_park" && answer !== undefined) messages.fire({ type: "page_state", state: answer });
          return true;
        },
      },
    } as unknown as vscode.WebviewView;
    chat.resolveWebviewView(view);
    return { view, sent, say, close: () => disposed.fire() };
  };
  const types = (page: Page): unknown[] => page.sent.map((message) => message.type).filter((type) => type !== "workspace_ui_state");
  return { chat, open, types, badges };
}

describe("leaving the chat and coming back", () => {
  it("gives the new page the old one's state and everything it missed, once", async () => {
    const { chat, open, types } = makeChat({ sessionId: "s1", messages: [{ role: "user", content: "old" }] });
    const first = open("the page");
    await first.say({ type: "ready" });
    chat._liveTurnId = "turn_1";
    await chat.park();
    const before = first.sent.length;
    chat._post({ type: "stream_delta", id: "turn_1", text: "while " });
    first.close();
    chat._post({ type: "stream_delta", id: "turn_1", text: "away" });
    expect(first.sent).toHaveLength(before);

    const second = open();
    chat._post({ type: "stream_tool_call", id: "turn_1", toolCallId: "a" }); // loading, not listening yet
    await second.say({ type: "ready" });
    const resumed = types(second);
    expect(resumed.slice(resumed.indexOf("page_resume"))).toEqual(["page_resume", "stream_delta", "stream_tool_call", "page_restored"]);
    expect(second.sent.find((message) => message.type === "stream_delta")).toMatchObject({ text: "while away" });
    expect(resumed).not.toContain("history_restored");
    chat._post({ type: "stream_delta", id: "turn_1", text: "live" });
    expect(second.sent.at(-1)).toEqual({ type: "stream_delta", id: "turn_1", text: "live" });
  });

  it("keeps what it has when the chat is left again before it finished loading", async () => {
    const { chat, open, types } = makeChat();
    const first = open("the page");
    await first.say({ type: "ready" });
    await chat.park();
    first.close();
    const second = open("half loaded");
    await chat.park();
    second.close();
    expect(types(second)).not.toContain("page_park");
    const third = open();
    await third.say({ type: "ready" });
    expect(third.sent.find((message) => message.type === "page_resume")).toEqual({ type: "page_resume", state: "the page" });
  });

  it("rebuilds from the conversation when the page never answered, and from the live one mid-turn", async () => {
    vi.useFakeTimers();
    const { chat, open, types } = makeChat({ sessionId: "s1", messages: [{ role: "user", content: "saved" }] });
    const first = open(undefined);
    first.say({ type: "ready" }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1);
    const parked = chat.park();
    await vi.advanceTimersByTimeAsync(2_000);
    await parked;
    first.close();
    vi.useRealTimers();
    expect(chat._handoff).toBeUndefined();

    chat._session = { sessionId: "s1", history: [{ role: "user", content: "saved" }, { role: "user", content: "just asked" }], runtimeState: undefined };
    chat._liveTurnId = "turn_2";
    chat._liveGates.set("q1", { kind: "question", payload: { type: "stream_question_card", toolCallId: "q1" } });
    const second = open();
    await second.say({ type: "ready" });
    const got = types(second);
    expect(got.slice(got.indexOf("history_restored"))).toEqual(["history_restored", "stream_start", "stream_question_card", "page_restored"]);
    expect((second.sent.find((message) => message.type === "history_restored")!.messages as unknown[])).toHaveLength(2);
  });

  it("keeps an 'ask about this file' made before the chat was ever opened", async () => {
    const { chat, open, types } = makeChat();
    chat.injectContext("const a = 1;", "a.ts");
    chat._post({ type: "stream_delta", id: "x", text: "not kept" });
    const page = open();
    await page.say({ type: "ready" });
    expect(types(page).slice(-2)).toEqual(["inject_context", "page_restored"]);
    expect(types(page)).not.toContain("stream_delta");
  });

  it("says what the chat is doing: waiting on the user first, then working, then a reply nobody has seen", () => {
    const { chat } = makeChat();
    expect(chat._status()).toBe("idle");
    chat._finishedUnseen = true;
    expect(chat._status()).toBe("done");
    chat._liveTurnId = "turn_1";
    expect(chat._status()).toBe("working");
    chat._liveGates.set("a", {});
    expect(chat._status()).toBe("needs_you");
  });
});
