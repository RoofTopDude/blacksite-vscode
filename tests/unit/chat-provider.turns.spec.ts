import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatProvider } from "../../src/chat-provider.js";
import { BackgroundRunner } from "../../src/background-runner.js";

/* The life of a turn, through the real send path and runner: what a settings change, a second
   message, or a new chat does to a run that is still going. The agent itself is scripted. */

interface FakeSession {
  sessionId: string;
  userPrompts: string[];
  steers: Array<{ text: string; userText?: string }>;
  finish(): void;
}

function fakeSession(id: string): FakeSession & Record<string, unknown> {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const session = {
    sessionId: id,
    userPrompts: [] as string[],
    steers: [] as Array<{ id: string; text: string; userText?: string }>,
    history: [{ role: "user", content: `talk in ${id}` }],
    fullHistory: [],
    runtimeState: { sessionId: id },
    signal: undefined as AbortSignal | undefined,
    finish,
    attachSignal(signal: AbortSignal) { session.signal = signal; },
    captureRewindSnapshot: () => ({}),
    exportState: () => ({}),
    restoreState: vi.fn(),
    takeProgressSignals: () => [],
    enqueueSteer(steer: { id: string; text: string; userText?: string }) { session.steers.push(steer); },
    takePendingSteers: () => session.steers.splice(0),
    async *send(_content: string, options: { userText?: string }) {
      if (options.userText) session.userPrompts.push(options.userText);
      yield { type: "iteration_start", iteration: 1 };
      await Promise.race([done, new Promise<void>((resolve) => session.signal?.addEventListener("abort", () => resolve()))]);
      yield { type: "turn_complete", stopReason: session.signal?.aborted ? "cancelled" : "end_turn", iterations: 1 };
    },
  };
  return session as unknown as FakeSession & Record<string, unknown>;
}

function makeChat() {
  const sessions: Array<ReturnType<typeof fakeSession>> = [];
  const posts: Array<Record<string, unknown>> = [];
  const store = { active: undefined as { sessionId: string } | undefined, history: [] as Array<{ sessionId: string }> };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const chat: any = Object.create(ChatProvider.prototype);
  Object.assign(chat, {
    _runner: new BackgroundRunner(),
    _liveGates: new Map(), _pendingApprovals: new Map(), _pendingQuestionCards: new Map(),
    _sessionSpend: new Map(), _sessionTokens: new Map(), _sessionChatGpt: new Map(), _toolOutput: new Map(), _steerLog: new Map(), _retainedLanes: new Map(),
    _editDiffs: { sequence: 0, clear() {} },
    _rewind: { add() {}, clear() {}, list: () => [] },
    _research: { reset() {} },
    _runController: { observe() {}, settleTurn() {} },
    _logger: { turnStart() {}, turnEnd() {}, logEvent() {} },
    _questionPanel: { dispose() {}, post() {} },
    _context: { workspaceState: { get: () => undefined, update: async () => undefined }, globalState: { get: () => undefined, update: async () => undefined } },
    _sessionStore: {
      loadActive: () => store.active,
      saveActive: (record: { sessionId: string }) => { store.active = record; },
      clearActive: () => { store.active = undefined; },
      archiveActive: () => { if (store.active) store.history.unshift(store.active); },
      archive: (record: { sessionId: string }) => { store.history = [record, ...store.history.filter((entry) => entry.sessionId !== record.sessionId)]; },
      saveFullHistory() {}, loadFullHistory: () => undefined,
    },
    _restoredSessionState: null,
    _modelCredential: async () => "key",
    _createSession: async () => { const session = fakeSession(`s${sessions.length + 1}`); sessions.push(session); return session; },
    _readSettings: () => ({ provider: "anthropic", providerSettings: {} }),
    _providerSettings: () => ({ model: "m" }),
    _persistConversationLog() {}, _postRewindPoints() {}, _flushToolOutput() {},
    _post: (message: Record<string, unknown>) => { posts.push(message); },
  });
  const send = (text: string): Promise<void> => chat._continueSend(text, undefined, undefined, { userText: text });
  return { chat, sessions, posts, store, send };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const errors = (posts: Array<Record<string, unknown>>): unknown[] => posts.filter((post) => post.type === "stream_error");

afterEach(() => vi.restoreAllMocks());

describe("a settings change while a run is going", () => {
  it("leaves the run, its approvals and the user's request in place, then rebuilds for the next turn", async () => {
    const { chat, sessions, posts, send } = makeChat();
    const first = send("fix the export bug");
    await tick();
    chat._pendingApprovals.set("call-1", () => undefined);
    chat._liveGates.set("call-1", { kind: "approval", payload: {} });

    chat._sessions.invalidate();

    // The approval reviewer judges against what the user asked for; it used to find nothing here.
    expect(chat.userPromptsThisSession()).toEqual(["fix the export bug"]);
    await send("also cover the empty case");
    expect(sessions[0]!.steers.map((steer) => steer.text)).toEqual(["also cover the empty case"]);
    expect(chat._pendingApprovals.has("call-1")).toBe(true);
    expect(chat._liveTurnId).toBeTruthy();
    expect(errors(posts)).toEqual([]);
    expect(sessions).toHaveLength(1);

    sessions[0]!.takePendingSteers();
    sessions[0]!.finish();
    await first;
    expect(chat._session).toBeNull();

    const next = send("now the docs");
    await tick();
    expect(sessions).toHaveLength(2);
    // The rebuilt session picks the conversation back up from what the finished run saved.
    expect(sessions[1]!.restoreState).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s1" }));
    sessions[1]!.finish();
    await next;
  });

  it("sends a message the run ended without reading as a turn on the new settings", async () => {
    const { chat, sessions, send } = makeChat();
    const first = send("start");
    await tick();
    chat._sessions.invalidate();
    await send("one more thing");
    sessions[0]!.finish();
    await first;
    await tick();
    expect(sessions).toHaveLength(2);
    expect(sessions[1]!.userPrompts).toEqual(["one more thing"]);
    sessions[1]!.finish();
    await tick();
  });
});

describe("a new chat while a run is going", () => {
  it("does not bring the old conversation back, and sends the first message once the old run stops", async () => {
    const { chat, sessions, posts, store, send } = makeChat();
    const first = send("old work");
    await tick();
    await chat._onMessage({ type: "new_chat" });
    const second = send("new work");
    await first;
    await tick();

    expect(store.active).toBeUndefined();
    expect(store.history.map((entry) => entry.sessionId)).toEqual(["s1"]);
    expect(sessions).toHaveLength(2);
    expect(sessions[1]!.restoreState).not.toHaveBeenCalled();
    expect(sessions[1]!.userPrompts).toEqual(["new work"]);
    expect(errors(posts)).toEqual([]);

    sessions[1]!.finish();
    await second;
    expect(store.active?.sessionId).toBe("s2");
  });
});

describe("opening a session", () => {
  it("builds one session for two callers that arrive together", async () => {
    const { chat, sessions } = makeChat();
    const [a, b] = await Promise.all([chat._ensureSession(), chat._ensureSession()]);
    expect(a).toBe(b);
    expect(sessions).toHaveLength(1);
  });

  it("builds again when settings changed during the build", async () => {
    const { chat, sessions } = makeChat();
    const create = chat._createSession;
    let changed = false;
    chat._createSession = async () => {
      const session = await create();
      if (!changed) { changed = true; chat._sessions.invalidate(); }
      return session;
    };
    expect((await chat._ensureSession()).sessionId).toBe("s2");
    expect(sessions).toHaveLength(2);
  });
});

