/**
 * Gemini on a Google account, through Google's own agent: Antigravity CLI, run as an ACP server.
 *
 * Google allows other interfaces to drive the unmodified Antigravity agent, and does not allow its
 * sign-in or its models to be used apart from it. So this runs `agy` as installed, sends it the
 * user's messages and shows what it does. It never reads Antigravity's credentials, and nothing
 * here offers its models for a call of Blacksite's own (a title, a summary, a review).
 */

import { ProviderTurnEventQueue, type MediaBlock, type ModelInfo } from "@blacksite-agent/llm";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  ACP_AUTH_REQUIRED, ACP_NOT_FOUND, ACP_PROTOCOL_VERSION,
  type AcpAgentInfo, type AcpConfigOption, type AcpContentBlock, type AcpPermissionOption, type AcpSelectOption, type AcpSessionSetup, type AcpStopReason, type AcpToolCall,
} from "./acp-protocol.js";
import { AcpClosedError, AcpConnection, AcpError } from "./acp-connection.js";
import { mergeToolCall } from "./acp-tools.js";
import type { AntigravityLimitGroup, AntigravityState } from "./antigravity-state.js";
import type { ExternalAgent, ExternalTurn, ExternalTurnEvent, ExternalTurnInput, ExternalUsage, FormAnswer, PermissionAnswer } from "./external-agent.js";
import { toolGuidance } from "./offered-tools.js";
import { toolError, ToolServer, type OfferedResult, type OfferedTool } from "./tool-server.js";

export const ANTIGRAVITY = "Antigravity";
/** The start of the message for a run that needs a Google sign-in; run-problem.ts knows it by this. */
export const SIGN_IN_NEEDED = "Antigravity is not signed in to a Google account";
export const NOT_INSTALLED = "Antigravity CLI is not installed";
/** Followed by the model's id, and by what Antigravity said about it. */
export const MODEL_REFUSED = "Antigravity could not switch to the model";

const SIGN_IN_METHOD = "oauth-personal";
/** How long a stopped turn gets to wind down before it is treated as ended. */
const CANCEL_GRACE_MS = 5_000;
/** Said once, at the start of a session. Antigravity has tools and instructions of its own and does not
 *  know where its words end up, or that what it draws there is seen. */
export const PANEL_NOTE = [
  "(About where you are, from the editor and not from the user: your replies are shown as Markdown in a narrow panel that draws three kinds of fenced block.",
  "```mermaid for sequences, states, tables and timelines.",
  "```chart for numbers, one JSON object: {\"type\":\"line\",\"title\":\"…\",\"x\":\"week\",\"y\":[\"p95\"],\"unit\":\"ms\",\"data\":[{\"week\":\"2026-03-02\",\"p95\":310}],\"target\":{\"value\":200,\"label\":\"Target\"},\"notes\":[{\"x\":\"2026-03-02\",\"text\":\"Cache on\"}]}; type is bar, line, area, scatter, histogram, heatmap, donut, box or waterfall.",
  "```diagram for the parts of a system, one JSON object: {\"nodes\":[{\"id\":\"api\",\"label\":\"API\",\"detail\":\"rate limits\",\"kind\":\"service\",\"group\":\"edge\"}],\"links\":[[\"api\",\"db\",\"writes\"]],\"groups\":[{\"id\":\"edge\",\"label\":\"Edge\"}]}.",
  "A presentation is a Markdown file ending in .deck.md: slides separated by ---, ## for a slide's title, those same blocks on the slides, and `Notes:` for the speaker. The user opens it with Present and can save it as PowerPoint or PDF.",
  "Use these when a picture says it better, with real numbers only.)",
].join("\n");
/** How long a tool call is kept waiting. Antigravity gives up on one after three minutes, and some
 *  wait for a person; what comes later than this is sent to it as a message instead. */
const TOOL_PATIENCE_MS = 120_000;
const STILL_RUNNING = "This has not finished yet: it is still running, or is waiting for the user to answer. Do not call it again. Its result will be sent to you as a message as soon as there is one. Until then, do work that does not depend on it, or end your turn.";
/** Opening a session loads the account, its models and the workspace's configuration. */
const SESSION_TIMEOUT_MS = 120_000;
const METHOD_NOT_FOUND = -32601;

export interface AntigravityDeps {
  /** The `agy` program, or undefined when it is not installed. */
  locate: () => string | undefined;
  spawn: (executable: string) => ChildProcessWithoutNullStreams;
  /** What is left of the account's allowance. */
  usage?: (executable: string) => Promise<AntigravityLimitGroup[]>;
  workspaceRoot: string;
  /** Every open workspace folder. */
  workspaceRoots: () => readonly string[];
  clientVersion: string;
  onState: (state: AntigravityState) => void;
}

/** What the agent said it can do, as far as this client makes use of it. */
interface Abilities {
  /** Takes tools from a server on this computer. */
  tools: boolean;
  /** Takes instructions of the client's own beside its own. */
  instructions: boolean;
}

/** The tools one conversation was given, and the conversation, once there is one. */
interface Desk {
  offered: readonly OfferedTool[];
  session?: Session;
  close: () => void;
}

interface Session {
  id: string;
  setup: AcpSessionSetup;
  /** False when only a notification has named it, ahead of the answer that opens it. */
  open: boolean;
  model?: string;
  mode?: string;
  contextLength?: number;
  desk?: Desk;
  /** The tools there were to offer when it was opened, whether or not they could be. */
  openedFor?: readonly OfferedTool[];
  /** The mode's instructions it was last given. */
  guidance?: string;
  turn?: AntigravityTurn;
}

export class AntigravityService implements ExternalAgent {
  readonly name = ANTIGRAVITY;
  private _state: AntigravityState = { status: "unknown" };
  private _connection: Promise<AcpConnection> | undefined;
  /** Conversations open in the running process. A new process knows none of them. */
  private readonly _sessions = new Map<string, Session>();
  /** Opened to see the account and its models, and not talked to yet. The next new chat takes it. */
  private _spare: Session | undefined;
  private _opening: Promise<Session> | undefined;
  /** Messages still looking for a conversation to go to. */
  private _beginning = 0;
  /** Left behind while still at work, so never to be carried on with. */
  private readonly _abandoned = new Set<string>();
  private _models: ModelInfo[] = [];
  private _allowance: Pick<AntigravityState, "limits" | "limitsAt"> = {};
  private _readingUsage: Promise<void> | undefined;
  private _abilities: Abilities = { tools: false, instructions: false };
  /** What the last chat's agent was given: most likely what the next one will be. */
  private _offered: readonly OfferedTool[] = [];
  private readonly _toolServer: ToolServer;

  constructor(private readonly _deps: AntigravityDeps) {
    this._toolServer = new ToolServer(_deps.clientVersion);
  }

  get state(): AntigravityState { return this._state; }
  get busy(): boolean { return this._beginning > 0 || [...this._sessions.values()].some((session) => session.turn); }

  /** Finds out whether Antigravity is installed and signed in, and which models the account has. */
  async refresh(): Promise<void> {
    if (this._state.status === "connecting") return;
    // The user may have signed in elsewhere since; a fresh start is sure to see it.
    if (this._state.status === "disconnected" && !this.busy && !this._opening) this._disconnect();
    this._setState({ ...this._state, refreshing: true, error: undefined });
    try {
      await this._openSpare();
      void this._readUsage();
    } catch (error) {
      this._noteFailure(error);
    }
  }

  /** Not worth an error of its own: the account works without it, and an older CLI cannot say. */
  private _readUsage(): Promise<void> {
    const executable = this._deps.locate();
    if (!executable || !this._deps.usage) return Promise.resolve();
    return this._readingUsage ??= this._deps.usage(executable)
      .then((limits) => {
        if (this._state.status !== "connected") return;
        this._allowance = { limits, limitsAt: Date.now() };
        this._setState(this._state);
      })
      .catch(() => undefined)
      .finally(() => { this._readingUsage = undefined; });
  }

  /** The models the signed-in account can use. Throws when there is none to ask. */
  async models(): Promise<ModelInfo[]> {
    if (!this._models.length) await this._openSpare();
    return this._models;
  }

  async signIn(): Promise<void> {
    this._setState({ ...this._state, status: "connecting", refreshing: false, error: undefined });
    try {
      const connection = await this._connect();
      // No limit: it is waiting for a person and a browser. Cancelling ends the process.
      await connection.request("authenticate", { methodId: SIGN_IN_METHOD }, 0);
      await this._openSpare();
    } catch (error) {
      // Cancelled: the state already says so.
      if (this._state.status === "connecting") this._noteFailure(error);
    }
  }

  cancelSignIn(): void {
    if (this._state.status !== "connecting") return;
    this._setState({ status: "disconnected", version: this._state.version });
    this._disconnect();
  }

  /** Signs Antigravity itself out, on this whole computer: the account is not Blacksite's own copy. */
  async signOut(): Promise<void> {
    try {
      const connection = await this._connect();
      await connection.request("logout");
      this._models = [];
      this._setState({ status: "disconnected", version: this._state.version });
    } catch (error) {
      this._setState({ ...this._state, refreshing: false, error: message(error) });
    } finally {
      this._disconnect();
    }
  }

  startTurn(input: ExternalTurnInput): ExternalTurn {
    const turn = new AntigravityTurn();
    this._beginning++;
    void this._begin(turn, input)
      .catch((error: unknown) => { turn.fail(this._explain(error)); })
      .finally(() => { this._beginning--; });
    return turn;
  }

  dispose(): void {
    this._disconnect();
    this._toolServer.dispose();
  }

  private async _begin(turn: AntigravityTurn, input: ExternalTurnInput): Promise<void> {
    // First, so that a conversation opened from here on has them.
    this._offered = input.tools ?? [];
    const resumed = input.sessionId ? await this._resume(input.sessionId) : undefined;
    const session = resumed ?? await this._newSession();
    if (session.turn) throw new Error("Antigravity is still finishing the last request in this chat.");
    session.turn = turn;
    if (session.desk) session.desk.offered = this._offered;
    try {
      const connection = await this._connect();
      await this._configure(connection, session, input);
      if (turn.ended) { // stopped before anything was sent
        session.turn = undefined;
        if (!resumed) this._spare ??= session;
        return;
      }
      const transcript = resumed ? "" : input.transcript();
      turn.start(connection, session.id, {
        released: () => {
          if (session.turn === turn) session.turn = undefined;
          void this._readUsage();
        },
        abandoned: () => this._abandon(connection, session),
        explain: (error) => this._explain(error),
      });
      const guidance = input.guidance ?? "";
      const changed = guidance !== (session.guidance ?? "");
      session.guidance = guidance;
      turn.prompt([
        ...(resumed || this._abilities.instructions ? [] : [this._instructions(session.desk)]),
        ...(changed ? [editorNote(guidance || "The instructions given earlier for the kind of request no longer apply. Take this one as it is.")] : []),
        ...(transcript ? [transcript] : []),
        input.text,
      ].join("\n\n"), input.media);
    } catch (error) {
      session.turn = undefined;
      throw error;
    }
  }

  /** Undefined when Antigravity no longer has the conversation; the chat then starts a new one. */
  private async _resume(sessionId: string): Promise<Session | undefined> {
    if (this._abandoned.has(sessionId)) return undefined;
    const known = this._sessions.get(sessionId);
    if (known?.open) return known;
    const connection = await this._connect();
    try {
      const { desk, place } = await this._place();
      try {
        const setup = await connection.request<AcpSessionSetup>("session/resume", { sessionId, ...place }, SESSION_TIMEOUT_MS);
        return this._addSession({ ...setup, sessionId }, desk);
      } catch (error) {
        desk?.close();
        throw error;
      }
    } catch (error) {
      if (error instanceof AcpClosedError || (error instanceof AcpError && error.code === ACP_AUTH_REQUIRED)) throw error;
      return undefined;
    }
  }

  private async _newSession(): Promise<Session> {
    const session = await this._openSpare();
    if (this._spare !== session) return this._newSession(); // another chat took it first
    this._spare = undefined;
    // Opened before it was known which tools a chat has. An agent asks for the list only once.
    if (this._abilities.tools && !sameTools(session.openedFor ?? [], this._offered)) {
      this._abandon(await this._connect(), session);
      return this._newSession();
    }
    return session;
  }

  private _abandon(connection: AcpConnection, session: Session): void {
    this._abandoned.add(session.id);
    this._sessions.delete(session.id);
    session.desk?.close();
    void connection.request("session/close", { sessionId: session.id }).catch(() => undefined);
  }

  private _openSpare(): Promise<Session> {
    if (this._spare) {
      this._setState({ status: "connected", version: this._state.version });
      return Promise.resolve(this._spare);
    }
    if (this._opening) return this._opening;
    const opening = this._open().finally(() => { if (this._opening === opening) this._opening = undefined; });
    return this._opening = opening;
  }

  private async _open(): Promise<Session> {
    const connection = await this._connect();
    const openedFor = this._offered;
    const { desk, place } = await this._place();
    let setup: AcpSessionSetup;
    try {
      setup = await connection.request<AcpSessionSetup>("session/new", place, SESSION_TIMEOUT_MS);
      if (!setup?.sessionId) throw new Error("Antigravity did not open a conversation.");
    } catch (error) {
      desk?.close();
      throw error;
    }
    const session = this._addSession(setup as AcpSessionSetup & { sessionId: string }, desk);
    session.openedFor = openedFor;
    this._models = modelList(setup, session.contextLength);
    this._setState({ status: "connected", version: this._state.version });
    return this._spare = session;
  }

  private _addSession(setup: AcpSessionSetup & { sessionId: string }, desk: Desk | undefined): Session {
    // A notification about the session can arrive before the answer that names it.
    const known = this._sessions.get(setup.sessionId);
    const session: Session = { ...known, id: setup.sessionId, open: true, setup, model: currentModel(setup), mode: currentMode(setup), desk };
    if (desk) desk.session = session;
    this._sessions.set(session.id, session);
    return session;
  }

  /** Where the session works, and with what. The user's own Antigravity MCP servers come on top. */
  private async _place(): Promise<{ desk?: Desk; place: Record<string, unknown> }> {
    const { workspaceRoot } = this._deps;
    const others = this._deps.workspaceRoots().filter((root) => root !== workspaceRoot);
    let desk: Desk | undefined;
    const servers: unknown[] = [];
    if (this._abilities.tools && this._offered.length) {
      const opened: Desk = { offered: this._offered, close: () => undefined };
      try {
        const { entry, close } = await this._toolServer.open({
          tools: () => opened.offered,
          call: (name, input, gone) => opened.session?.turn?.callTool(name, input, gone)
            ?? Promise.resolve(toolError("The user's request has ended, so the editor's tools are closed until their next message.")),
        });
        opened.close = close;
        desk = opened;
        servers.push(entry);
      } catch { /* No port to listen on. The agent still has its own tools. */ }
    }
    return {
      desk,
      place: {
        cwd: workspaceRoot, mcpServers: servers, ...(others.length ? { additionalDirectories: others } : {}),
        ...(this._abilities.instructions ? { _meta: { antigravity: { systemPrompt: { append: this._instructions(desk) } } } } : {}),
      },
    };
  }

  private _instructions(desk: Desk | undefined): string {
    const tools = toolGuidance(desk?.offered ?? []);
    return [...(tools ? [tools] : []), PANEL_NOTE].join("\n\n");
  }

  private async _configure(connection: AcpConnection, session: Session, input: ExternalTurnInput): Promise<void> {
    if (input.model && input.model !== session.model) {
      const option = findOption(session.setup, "model");
      try {
        await (option && !session.setup.models
          ? connection.request("session/set_config_option", { sessionId: session.id, configId: option.id, value: input.model })
          : connection.request("session/set_model", { sessionId: session.id, modelId: input.model }));
      } catch (error) {
        if (!(error instanceof AcpError) || needsSignIn(error)) throw error;
        throw new Error(`${MODEL_REFUSED} ${input.model}: ${message(error)}`);
      }
      session.model = input.model;
    }
    // Said even when it is the usual one: Antigravity's own settings can start a session in a mode
    // that edits without asking, and Blacksite's approvals are what the user set here.
    const mode = input.planMode ? "plan" : "default";
    if (mode === session.mode) return;
    const option = findOption(session.setup, "mode");
    try {
      await (option && !session.setup.modes
        ? connection.request("session/set_config_option", { sessionId: session.id, configId: option.id, value: mode })
        : connection.request("session/set_mode", { sessionId: session.id, modeId: mode }));
      session.mode = mode;
    } catch (error) {
      // A version without modes asks before everything, which is what "default" means.
      const none = error instanceof AcpError && error.code === METHOD_NOT_FOUND;
      if (!none || input.planMode) throw new Error(`Antigravity could not switch to its ${mode} mode: ${message(error)}`);
    }
  }

  private _connect(): Promise<AcpConnection> {
    if (this._connection) return this._connection;
    const opening = this._start();
    this._connection = opening;
    opening.catch(() => { if (this._connection === opening) this._connection = undefined; });
    return opening;
  }

  private async _start(): Promise<AcpConnection> {
    const executable = this._deps.locate();
    if (!executable) throw new Error(`${NOT_INSTALLED}.`);
    const connection: AcpConnection = new AcpConnection(this._deps.spawn(executable), ANTIGRAVITY, {
      onNotification: (method, params) => { if (method === "session/update") this._update(params); },
      onRequest: (method, params) => this._request(method, params),
      onClosed: (error) => { if (this._live === connection) this._closed(error); },
    });
    this._live = connection;
    const info = await connection.request<AcpAgentInfo>("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
      clientInfo: { name: "blacksite", title: "Blacksite", version: this._deps.clientVersion },
    }).catch((error: unknown) => {
      // The next attempt starts another program, and nothing would be left to end this one.
      if (this._live === connection) this._disconnect();
      throw error;
    });
    if (info?.protocolVersion !== ACP_PROTOCOL_VERSION) {
      this._disconnect();
      throw new Error("This version of Antigravity CLI speaks a protocol Blacksite does not know. Update Blacksite or Antigravity CLI.");
    }
    this._abilities = {
      tools: info.agentCapabilities?.mcpCapabilities?.http === true,
      instructions: info.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true,
    };
    this._state = { ...this._state, version: info.agentInfo?.version };
    return connection;
  }

  private _live: AcpConnection | undefined;

  private _disconnect(): void {
    const connection = this._live;
    this._forget(new AcpClosedError("Antigravity was closed."));
    connection?.dispose();
  }

  private _closed(error: AcpClosedError): void {
    this._forget(error);
    // The account is still signed in; only the program ended. A turn reports its own error.
    if (this._state.refreshing) this._noteFailure(error);
  }

  private _forget(error: AcpClosedError): void {
    this._live = undefined;
    this._connection = undefined;
    this._opening = undefined;
    this._spare = undefined;
    const turns = [...this._sessions.values()].map((session) => session.turn);
    for (const session of this._sessions.values()) session.desk?.close();
    this._sessions.clear();
    for (const turn of turns) turn?.fail(error);
  }

  private _update(params: Record<string, unknown>): void {
    const id = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
    const update = params["update"] as (Record<string, unknown> & { sessionUpdate?: string }) | undefined;
    if (!id || !update || typeof update !== "object" || this._abandoned.has(id)) return;
    let session = this._sessions.get(id);
    if (!session) this._sessions.set(id, session = { id, setup: {}, open: false });
    switch (update.sessionUpdate) {
      case "usage_update":
        if (typeof update["size"] === "number" && update["size"] > 0) {
          session.contextLength = update["size"];
          this._models = this._models.map((model) => (model.contextLength ? model : { ...model, contextLength: session.contextLength }));
        }
        break;
      case "current_mode_update":
        if (typeof update["currentModeId"] === "string") session.mode = update["currentModeId"];
        break;
      case "config_option_update":
        if (Array.isArray(update["configOptions"])) {
          session.setup = { ...session.setup, configOptions: update["configOptions"] as AcpConfigOption[] };
          session.model = currentModel(session.setup) ?? session.model;
          session.mode = currentMode(session.setup) ?? session.mode;
        }
        break;
    }
    session.turn?.receive(update);
  }

  private async _request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "elicitation/create" && params["mode"] !== "url") {
      const turn = this._sessions.get(String(params["sessionId"] ?? ""))?.turn;
      const answer = turn ? await turn.askUser(params) : { action: "cancel" };
      // An error makes the agent ask in the chat instead.
      if (!answer) throw new AcpError("This form cannot be shown as a question card. Ask in the chat.", -32602);
      return answer;
    }
    if (method !== "session/request_permission") throw new AcpError(`Blacksite does not offer ${method}.`, -32601);
    const turn = this._sessions.get(String(params["sessionId"] ?? ""))?.turn;
    const answer = turn ? await turn.ask(params["toolCall"] as AcpToolCall | undefined, params["options"] as AcpPermissionOption[] | undefined) : "cancelled";
    return { outcome: answer === "cancelled" ? { outcome: "cancelled" } : { outcome: "selected", optionId: answer.optionId } };
  }

  private _noteFailure(error: unknown): void {
    const version = this._state.version;
    if (message(error).startsWith(NOT_INSTALLED)) return this._setState({ status: "missing" });
    if (needsSignIn(error)) {
      this._models = [];
      return this._setState({ status: "disconnected", version });
    }
    // Something else went wrong; it says nothing about the account.
    const status = this._state.status === "connecting" ? "disconnected" : this._state.status;
    this._setState({ status, version, error: message(error) });
  }

  /** What a run that ended on this tells the user. The settings page learns of it too. */
  private _explain(error: unknown): Error {
    if (message(error).startsWith(NOT_INSTALLED)) {
      this._noteFailure(error);
      return new Error(`${NOT_INSTALLED}. Install it from Settings > Model to use Gemini with a Google account.`);
    }
    if (needsSignIn(error)) {
      this._noteFailure(error);
      return new Error(`${SIGN_IN_NEEDED}. Sign in from Settings > Model.`);
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  private _setState(state: AntigravityState): void {
    // Another account's allowance is none of this one's.
    if (state.status !== "connected") this._allowance = {};
    const { limits: _limits, limitsAt: _limitsAt, ...rest } = state;
    this._state = { ...rest, ...this._allowance };
    this._deps.onState(this._state);
  }
}

interface TurnHooks {
  released: () => void;
  /** The conversation cannot be carried on with; the next message starts another. */
  abandoned: () => void;
  explain: (error: unknown) => Error;
}

/** One user message and everything the agent does about it, including what is added while it works. */
class AntigravityTurn implements ExternalTurn {
  private readonly _events = new ProviderTurnEventQueue<ExternalTurnEvent>();
  private readonly _calls = new Map<string, AcpToolCall>();
  private readonly _asking = new Map<number, (answer: PermissionAnswer) => void>();
  private _connection: AcpConnection | undefined;
  private _sessionId = "";
  private _hooks: TurnHooks | undefined;
  private readonly _running = new Map<number, (result: OfferedResult) => void>();
  private readonly _forms = new Map<number, (answer: FormAnswer) => void>();
  /** What the message being answered had cost at the last report. The agent counts up from nothing
   *  for each one. */
  private _spent: ExternalUsage = NOTHING_SPENT;
  private _unanswered = 0;
  private _answered = 0;
  private _askSequence = 0;
  private _cancelled = false;
  private _cancelTimer: ReturnType<typeof setTimeout> | undefined;
  ended = false;

  [Symbol.asyncIterator](): AsyncIterator<ExternalTurnEvent> { return this._events[Symbol.asyncIterator](); }

  start(connection: AcpConnection, sessionId: string, hooks: TurnHooks): void {
    this._connection = connection;
    this._sessionId = sessionId;
    this._hooks = hooks;
    this._events.push({ type: "session", sessionId });
  }

  prompt(text: string, media?: MediaBlock[]): void {
    const connection = this._connection;
    if (!connection || this.ended) return;
    if (this._cancelled) { this._idle("cancelled"); return; }
    this._unanswered++;
    const prompt: AcpContentBlock[] = [{ type: "text", text }, ...(media ?? []).map(mediaBlock)];
    connection.request<{ stopReason?: AcpStopReason; usage?: unknown }>("session/prompt", { sessionId: this._sessionId, prompt }, 0)
      .then((result) => {
        this._spend(result?.usage);
        this._spent = NOTHING_SPENT;
        this._answered++;
        if (--this._unanswered === 0) this._idle(result?.stopReason ?? "end_turn");
      })
      .catch((error: unknown) => {
        const working = --this._unanswered > 0;
        if (this.ended || (this._cancelled && working)) return;
        // It is still at work on an earlier message, with nobody left to answer it.
        if (working) connection.notify("session/cancel", { sessionId: this._sessionId });
        // Then, or when the agent forgot the conversation, the next message has to start a new one.
        if (working || (error instanceof AcpError && error.code === ACP_NOT_FOUND)) this._hooks?.abandoned();
        this.fail(this._hooks?.explain(error) ?? error);
      });
  }

  receive(update: Record<string, unknown> & { sessionUpdate?: string }): void {
    if (this.ended) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const content = update["content"] as { type?: string; text?: string } | undefined;
        if (content?.type === "text" && content.text) {
          this._events.push({ type: update.sessionUpdate === "agent_message_chunk" ? "text" : "thought", text: content.text });
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const call = this._merge(update as unknown as AcpToolCall);
        if (call) this._events.push({ type: "tool", call });
        break;
      }
      case "usage_update": {
        const { used, size, _meta } = update as { used?: unknown; size?: unknown; _meta?: { antigravity?: { turnUsage?: unknown } } };
        this._spend(_meta?.antigravity?.turnUsage);
        if (typeof used === "number" && typeof size === "number") this._events.push({ type: "context", used, size });
        break;
      }
    }
  }

  ask(update: AcpToolCall | undefined, options: AcpPermissionOption[] | undefined): Promise<PermissionAnswer> {
    const call = this._merge(update);
    if (!call || this.ended || this._cancelled) return Promise.resolve("cancelled");
    const id = ++this._askSequence;
    return new Promise((resolve) => {
      this._asking.set(id, resolve);
      this._events.push({ type: "permission", id, call, options: Array.isArray(options) ? options : [] });
    });
  }

  answer(permissionId: number, answer: PermissionAnswer): void {
    this._asking.get(permissionId)?.(answer);
    this._asking.delete(permissionId);
  }

  /** A call to one of Blacksite's tools. `gone` when the agent hangs up before it has the answer. */
  callTool(name: string, input: Record<string, unknown>, gone: AbortSignal): Promise<OfferedResult> {
    if (this.ended || this._cancelled) return Promise.resolve(toolError("Stopped by the user."));
    const id = ++this._askSequence;
    return new Promise((resolve) => {
      const finish = (result: OfferedResult): void => {
        clearTimeout(timer);
        this._running.delete(id);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ content: [{ type: "text", text: STILL_RUNNING }] }), TOOL_PATIENCE_MS);
      gone.addEventListener("abort", () => finish(toolError("The call was abandoned.")), { once: true });
      this._running.set(id, finish);
      this._events.push({ type: "host_tool", id, name, input });
    });
  }

  answerTool(id: number, result: OfferedResult): boolean {
    const finish = this._running.get(id);
    finish?.(result);
    return !!finish;
  }

  askUser(params: Record<string, unknown>): Promise<FormAnswer> {
    if (this.ended || this._cancelled) return Promise.resolve({ action: "cancel" });
    const id = ++this._askSequence;
    const { toolCallId, message, requestedSchema } = params;
    return new Promise((resolve) => {
      this._forms.set(id, resolve);
      this._events.push({
        type: "question", id, message: typeof message === "string" ? message : "",
        schema: requestedSchema && typeof requestedSchema === "object" ? requestedSchema as Record<string, unknown> : undefined,
        ...(typeof toolCallId === "string" ? { toolCallId } : {}),
      });
    });
  }

  answerQuestion(id: number, answer: FormAnswer): void {
    this._forms.get(id)?.(answer);
    this._forms.delete(id);
  }

  cancel(): void {
    if (this._cancelled || this.ended) return;
    this._cancelled = true;
    if (this._connection) this._connection.notify("session/cancel", { sessionId: this._sessionId });
    this._dropQuestions();
    if (!this._unanswered) { this._idle("cancelled"); return; }
    this._cancelTimer = setTimeout(() => {
      // It is still at work on something. Leave that conversation, so the next message does not
      // land in the middle of it.
      this._hooks?.abandoned();
      this._idle("cancelled");
    }, CANCEL_GRACE_MS);
  }

  wake(): void { if (!this.ended) this._events.push({ type: "wake" }); }

  close(): void {
    if (this.ended) return;
    if (this._unanswered && !this._cancelled) { this.cancel(); this._hooks?.abandoned(); }
    this._end();
    this._events.close();
  }

  fail(error: unknown): void {
    if (this.ended) return;
    this._end();
    if (this._cancelled) { this._events.push({ type: "idle", stopReason: "cancelled", answered: this._answered }); this._events.close(); }
    else this._events.fail(error);
  }

  private _idle(stopReason: AcpStopReason): void {
    if (this.ended) return;
    clearTimeout(this._cancelTimer);
    this._events.push({ type: "idle", stopReason: this._cancelled ? "cancelled" : stopReason, answered: this._answered });
  }

  private _end(): void {
    this.ended = true;
    clearTimeout(this._cancelTimer);
    this._dropQuestions();
    this._hooks?.released();
  }

  private _dropQuestions(): void {
    for (const resolve of this._asking.values()) resolve("cancelled");
    this._asking.clear();
    for (const resolve of this._forms.values()) resolve({ action: "cancel" });
    this._forms.clear();
    for (const finish of [...this._running.values()]) finish(toolError("Stopped by the user."));
  }

  /** Passes on what has been spent since the last report, from a count of the whole answer. */
  private _spend(counted: unknown): void {
    if (this.ended || !counted || typeof counted !== "object") return;
    const { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens } = counted as Record<string, unknown>;
    const total: ExternalUsage = { input: count(inputTokens), output: count(outputTokens), cacheRead: count(cachedReadTokens), cacheWrite: count(cachedWriteTokens) };
    const before = total.input < this._spent.input || total.output < this._spent.output ? NOTHING_SPENT : this._spent;
    this._spent = total;
    const usage: ExternalUsage = {
      input: total.input - before.input, output: total.output - before.output,
      cacheRead: Math.max(0, total.cacheRead - before.cacheRead), cacheWrite: Math.max(0, total.cacheWrite - before.cacheWrite),
    };
    if (usage.input || usage.output || usage.cacheRead || usage.cacheWrite) this._events.push({ type: "usage", usage });
  }

  private _merge(update: AcpToolCall | undefined): AcpToolCall | undefined {
    if (typeof update?.toolCallId !== "string" || !update.toolCallId) return undefined;
    const call = mergeToolCall(this._calls.get(update.toolCallId), update);
    this._calls.set(update.toolCallId, call);
    return call;
  }
}

const NOTHING_SPENT: ExternalUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Something the user did not write, in a message that is otherwise theirs. */
function editorNote(text: string): string {
  return `<editor_note>\nFrom the editor, not the user.\n\n${text}\n</editor_note>`;
}

function sameTools(a: readonly OfferedTool[], b: readonly OfferedTool[]): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function mediaBlock(block: MediaBlock): AcpContentBlock {
  const { media_type: mimeType, data } = block.source;
  if (block.type === "image") return { type: "image", data, mimeType };
  if (block.type === "audio") return { type: "audio", data, mimeType };
  return { type: "resource", resource: { uri: `attachment:///${encodeURIComponent(block.name ?? "video")}`, mimeType, blob: data } };
}

function selectValues(options: AcpSelectOption[] | undefined): AcpSelectOption[] {
  return (options ?? []).flatMap((option) => (Array.isArray(option?.options) ? selectValues(option.options) : option?.value ? [option] : []));
}

function findOption(setup: AcpSessionSetup, id: "model" | "mode"): AcpConfigOption | undefined {
  return (setup.configOptions ?? []).find((option) => option?.id === id || option?.category === id);
}

function currentModel(setup: AcpSessionSetup): string | undefined {
  return setup.models?.currentModelId ?? optionValue(setup, "model");
}

function currentMode(setup: AcpSessionSetup): string | undefined {
  return setup.modes?.currentModeId ?? optionValue(setup, "mode");
}

function optionValue(setup: AcpSessionSetup, id: "model" | "mode"): string | undefined {
  const value = findOption(setup, id)?.currentValue;
  return typeof value === "string" ? value : undefined;
}

/** The account's models, its default first. */
function modelList(setup: AcpSessionSetup, contextLength: number | undefined): ModelInfo[] {
  const listed = setup.models?.availableModels?.length
    ? setup.models.availableModels.map((model) => ({ id: model.modelId, name: model.name }))
    : selectValues(findOption(setup, "model")?.options).map((option) => ({ id: option.value, name: option.name }));
  const current = currentModel(setup);
  return listed
    .filter((model): model is { id: string; name: string | undefined } => typeof model.id === "string" && !!model.id)
    .sort((a, b) => Number(b.id === current) - Number(a.id === current))
    .map((model): ModelInfo => ({
      id: model.id, name: model.name || model.id, source: "api",
      supportsTools: true, supportsVision: true, supportsAudio: true, supportsVideo: true,
      ...(contextLength ? { contextLength } : {}),
    }));
}

function needsSignIn(error: unknown): boolean {
  return (error instanceof AcpError && error.code === ACP_AUTH_REQUIRED) || message(error).startsWith(SIGN_IN_NEEDED);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
