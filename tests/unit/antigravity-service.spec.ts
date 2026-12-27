import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpError } from "../../src/external-agent/acp-connection.js";
import { PANEL_NOTE, AntigravityService, type AntigravityDeps } from "../../src/external-agent/antigravity-service.js";
import type { AntigravityState } from "../../src/external-agent/antigravity-state.js";
import type { ExternalTurn, ExternalTurnEvent, ExternalTurnInput } from "../../src/external-agent/external-agent.js";
import { FakeAcpAgent, until } from "./helpers/fake-acp-agent.js";

const ROOT = "C:/workspace";
const SIGNED_OUT = (): never => { throw new AcpError("Authentication required", -32000); };

function setup(handlers: ConstructorParameters<typeof FakeAcpAgent>[0] = {}, deps: Partial<AntigravityDeps> = {}) {
  const agents: FakeAcpAgent[] = [];
  const states: AntigravityState[] = [];
  const service = new AntigravityService({
    locate: () => "agy",
    spawn: () => { const agent = new FakeAcpAgent(handlers); agents.push(agent); return agent.child; },
    workspaceRoot: ROOT,
    workspaceRoots: () => [ROOT],
    clientVersion: "9.9.9",
    onState: (state) => states.push(state),
    ...deps,
  });
  return { service, agents, states };
}

function turnInput(fields: Partial<ExternalTurnInput> = {}): ExternalTurnInput {
  return { transcript: () => "", text: "hello", model: "", planMode: false, ...fields };
}

async function untilIdle(turn: ExternalTurn): Promise<ExternalTurnEvent[]> {
  const events: ExternalTurnEvent[] = [];
  for await (const event of turn) {
    events.push(event);
    if (event.type === "idle") break;
  }
  return events;
}

const sessionOf = (events: ExternalTurnEvent[]): string | undefined => events.find((event) => event.type === "session")?.sessionId;

afterEach(() => { vi.useRealTimers(); });

describe("the account", () => {
  it("reports a missing program without starting anything", async () => {
    const { service, agents, states } = setup({}, { locate: () => undefined });
    await service.refresh();
    expect(service.state).toEqual({ status: "missing" });
    expect(states[0]).toMatchObject({ refreshing: true });
    expect(agents).toHaveLength(0);
  });

  it("finds the signed-in account and its models, the account's default first", async () => {
    const { service, agents } = setup();
    await service.refresh();
    expect(service.state).toEqual({ status: "connected", version: "1.6.2" });
    expect((await service.models()).map((model) => model.id)).toEqual(["gemini-pro", "gemini-flash"]);
    expect(agents[0]!.requests("initialize")[0]).toMatchObject({ protocolVersion: 1, clientInfo: { name: "blacksite", version: "9.9.9" } });
    expect(agents[0]!.requests("session/new")).toEqual([{ cwd: ROOT, mcpServers: [] }]);
  });

  it("reads the models of a version that lists them as a configuration option", async () => {
    const { service, agents } = setup({
      "session/new": () => ({ sessionId: "s", configOptions: [{ id: "model", currentValue: "b", options: [{ name: "Group", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] }] }] }),
      "session/set_config_option": () => ({}),
    });
    expect((await service.models()).map((model) => model.name)).toEqual(["B", "A"]);
    await untilIdle(service.startTurn(turnInput({ model: "a" })));
    expect(agents[0]!.requests("session/set_config_option")).toEqual([{ sessionId: "s", configId: "model", value: "a" }]);
  });

  it("signs in through Antigravity, and is connected once the browser is done", async () => {
    let signedIn = false;
    let finish!: () => void;
    const { service, agents } = setup({
      "session/new": () => (signedIn ? { sessionId: "s" } : SIGNED_OUT()),
      authenticate: () => new Promise((resolve) => { finish = () => { signedIn = true; resolve({}); }; }),
    });
    await service.refresh();
    expect(service.state.status).toBe("disconnected");
    const signIn = service.signIn();
    await until(() => !!finish);
    expect(service.state.status).toBe("connecting");
    expect(agents.at(-1)!.requests("authenticate")).toEqual([{ methodId: "oauth-personal" }]);
    finish();
    await signIn;
    expect(service.state.status).toBe("connected");
  });

  it("cancels a sign-in by ending the program that waits for it", async () => {
    const { service, agents, states } = setup({ authenticate: () => new Promise(() => undefined) });
    const signIn = service.signIn();
    await until(() => agents[0]?.requests("authenticate").length === 1);
    service.cancelSignIn();
    await signIn;
    expect(service.state).toEqual({ status: "disconnected", version: "1.6.2" });
    expect(agents[0]!.child.stdin.writableEnded).toBe(true);
    expect(states.at(-1)!.error).toBeUndefined();
  });

  it("says why a sign-in failed", async () => {
    const { service } = setup({ authenticate: () => { throw new AcpError("This account is not eligible", -32603); } });
    await service.signIn();
    expect(service.state).toMatchObject({ status: "disconnected", error: "This account is not eligible" });
  });

  it("signs out, forgets the models and starts a new program for the next account", async () => {
    const { service, agents } = setup();
    await service.refresh();
    await service.signOut();
    expect(agents[0]!.requests("logout")).toHaveLength(1);
    expect(service.state.status).toBe("disconnected");
    await service.refresh();
    expect(agents).toHaveLength(2);
    expect(service.state.status).toBe("connected");
  });

  it("does not take a failure that is not about the account for a sign-out", async () => {
    const { service, agents } = setup();
    await service.refresh();
    await untilIdle(service.startTurn(turnInput())); // takes the open conversation
    agents[0]!.handlers["session/new"] = () => { throw new AcpError("settings.json is not valid", -32603); };
    await service.refresh();
    expect(service.state).toMatchObject({ status: "connected", error: "settings.json is not valid" });
  });
});

describe("a turn", () => {
  it("is not cut off by a check of the account while it starts", async () => {
    let signedIn = false;
    const opened: Array<() => void> = [];
    const { service, agents } = setup({
      "session/new": () => signedIn ? new Promise((resolve) => opened.push(() => resolve({ sessionId: "fresh" }))) : SIGNED_OUT(),
    });
    await service.refresh();
    expect(service.state.status).toBe("disconnected");
    signedIn = true;
    const events = untilIdle(service.startTurn(turnInput()));
    expect(service.busy).toBe(true);
    await until(() => opened.length === 1);
    const checked = service.refresh();
    opened[0]!();
    await checked;
    expect(sessionOf(await events)).toBe("fresh");
    expect(service.state).toMatchObject({ status: "connected" });
    expect(agents).toHaveLength(1);
    expect(opened).toHaveLength(1);
  });

  it("stops the rest of its work, and leaves the conversation, when one of its messages fails", async () => {
    let sent = 0;
    const { service, agents } = setup({
      "session/prompt": () => { if (++sent === 2) throw new AcpError("Too many requests", 429); return new Promise(() => undefined); },
    });
    const turn = service.startTurn(turnInput());
    const events: ExternalTurnEvent[] = [];
    const run = (async () => { for await (const event of turn) events.push(event); })();
    await until(() => sent === 1);
    turn.prompt("and this");
    await expect(run).rejects.toThrow("Too many requests");
    expect(agents[0]!.requests("session/cancel")).toHaveLength(1);
    await until(() => agents[0]!.requests("session/close").length === 1);
    expect(service.busy).toBe(false);
    agents[0]!.handlers["session/prompt"] = () => ({ stopReason: "end_turn" });
    expect(sessionOf(await untilIdle(service.startTurn(turnInput({ sessionId: sessionOf(events) }))))).toBe("session-2");
  });

  it("uses the conversation already open, with the chosen model, asking before it acts", async () => {
    const { service, agents } = setup();
    await service.refresh();
    const agent = agents[0]!;
    agent.handlers["session/prompt"] = (params) => { agent.say(String(params["sessionId"]), "Hi."); return { stopReason: "end_turn" }; };
    const events = await untilIdle(service.startTurn(turnInput({ model: "gemini-flash", transcript: () => "Earlier: yes" })));
    expect(events).toEqual([{ type: "session", sessionId: "session-1" }, { type: "text", text: "Hi." }, { type: "idle", stopReason: "end_turn", answered: 1 }]);
    expect(agent.requests("session/new")).toHaveLength(1);
    expect(agent.requests("session/set_model")).toEqual([{ sessionId: "session-1", modelId: "gemini-flash" }]);
    expect(agent.requests("session/set_mode")).toEqual([{ sessionId: "session-1", modeId: "default" }]);
    expect(agent.requests("session/prompt")[0]).toMatchObject({ prompt: [{ type: "text", text: `${PANEL_NOTE}\n\nEarlier: yes\n\nhello` }] });
  });

  it("carries on with a chat's conversation, and does not repeat what it has seen", async () => {
    const { service, agents } = setup();
    const first = service.startTurn(turnInput());
    const sessionId = sessionOf(await untilIdle(first))!;
    first.close();
    await untilIdle(service.startTurn(turnInput({ sessionId, text: "again", transcript: () => "should not be sent" })));
    expect(agents[0]!.requests("session/prompt").map((params) => params["sessionId"])).toEqual([sessionId, sessionId]);
    expect(agents[0]!.requests("session/prompt")[1]).toMatchObject({ prompt: [{ type: "text", text: "again" }] });
    expect(agents[0]!.requests("session/set_mode")).toHaveLength(1);
  });

  it("picks a conversation up again in a new program, or starts one with the record of the chat", async () => {
    const resumed = setup();
    expect(sessionOf(await untilIdle(resumed.service.startTurn(turnInput({ sessionId: "old" }))))).toBe("old");
    expect(resumed.agents[0]!.requests("session/resume")).toEqual([{ sessionId: "old", cwd: ROOT, mcpServers: [] }]);

    const gone = setup({ "session/resume": () => { throw new AcpError("Unknown session", -32002); } });
    const events = await untilIdle(gone.service.startTurn(turnInput({ sessionId: "old", transcript: () => "The record" })));
    expect(sessionOf(events)).toBe("session-1");
    expect(gone.agents[0]!.requests("session/prompt")[0]).toMatchObject({ prompt: [{ text: `${PANEL_NOTE}\n\nThe record\n\nhello` }] });
  });

  it("switches to plan mode and back, and refuses to plan with a version that has no modes", async () => {
    const { service, agents } = setup();
    const first = service.startTurn(turnInput({ planMode: true }));
    const sessionId = sessionOf(await untilIdle(first));
    first.close();
    await untilIdle(service.startTurn(turnInput({ sessionId })));
    expect(agents[0]!.requests("session/set_mode").map((params) => params["modeId"])).toEqual(["plan", "default"]);

    const old = setup({ "session/set_mode": () => { throw new AcpError("Method not found", -32601); } });
    await expect(untilIdle(old.service.startTurn(turnInput({ planMode: true })))).rejects.toThrow("could not switch to its plan mode");
    await expect(untilIdle(old.service.startTurn(turnInput()))).resolves.toBeTruthy();
  });

  it("never prompts when it could not make Antigravity ask before acting", async () => {
    const { service, agents } = setup({ "session/set_mode": () => { throw new AcpError("Locked by policy", -32603); } });
    await expect(untilIdle(service.startTurn(turnInput()))).rejects.toThrow("Locked by policy");
    expect(agents[0]!.requests("session/prompt")).toHaveLength(0);
  });

  it("puts a mode Antigravity changed by itself back before the next message", async () => {
    const { service, agents } = setup();
    const first = service.startTurn(turnInput());
    const sessionId = sessionOf(await untilIdle(first))!;
    agents[0]!.update(sessionId, "current_mode_update", { currentModeId: "accept-edits" });
    await new Promise((resolve) => setImmediate(resolve));
    first.close();
    await untilIdle(service.startTurn(turnInput({ sessionId })));
    expect(agents[0]!.requests("session/set_mode").map((params) => params["modeId"])).toEqual(["default", "default"]);
  });

  it("gives two new chats a conversation each, though they start together", async () => {
    const { service } = setup();
    await service.refresh();
    const ids = await Promise.all([1, 2, 3].map(async () => sessionOf(await untilIdle(service.startTurn(turnInput())))));
    expect(new Set(ids).size).toBe(3);
  });

  it("merges tool updates, answers a permission request with the choice, and passes context on", async () => {
    const answers: unknown[] = [];
    const { service, agents } = setup({
      "session/prompt": async (params, agent) => {
        const id = String(params["sessionId"]);
        agent.update(id, "usage_update", { used: 10, size: 1_000 });
        agent.update(id, "tool_call", { toolCallId: "t", kind: "edit", title: "Edit a.ts", status: "pending" });
        answers.push(await agent.askPermission(id, { toolCallId: "t", content: [{ type: "diff", path: "a.ts", newText: "x" }] }));
        agent.update(id, "tool_call_update", { toolCallId: "t", status: "completed", title: null });
        return { stopReason: "end_turn" };
      },
    });
    const turn = service.startTurn(turnInput());
    const events: ExternalTurnEvent[] = [];
    for await (const event of turn) {
      events.push(event);
      if (event.type === "permission") turn.answer(event.id, { optionId: "yes" });
      if (event.type === "idle") break;
    }
    expect(answers).toEqual([{ outcome: "selected", optionId: "yes" }]);
    expect(events.filter((event) => event.type === "tool").at(-1)).toMatchObject({ call: { kind: "edit", title: "Edit a.ts", status: "completed", content: [{ path: "a.ts" }] } });
    expect(events).toContainEqual({ type: "context", used: 10, size: 1_000 });
    expect(agents[0]!.requests("session/prompt")).toHaveLength(1);
  });

  it("waits for every message it was given while it worked", async () => {
    const finish: Array<() => void> = [];
    const { service, agents } = setup({ "session/prompt": () => new Promise((resolve) => finish.push(() => resolve({ stopReason: "end_turn" }))) });
    const turn = service.startTurn(turnInput());
    const events = untilIdle(turn);
    await until(() => finish.length === 1);
    turn.prompt("and this", [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }]);
    await until(() => finish.length === 2);
    finish[0]!();
    turn.wake();
    finish[1]!();
    expect((await events).filter((event) => event.type === "idle")).toEqual([{ type: "idle", stopReason: "end_turn", answered: 2 }]);
    expect(agents[0]!.requests("session/prompt")[1]).toMatchObject({ prompt: [{ type: "text", text: "and this" }, { type: "image", data: "AAAA", mimeType: "image/png" }] });
  });

  it("stops when asked, telling Antigravity no to whatever it was asking", async () => {
    let answer: unknown;
    let stopped!: () => void;
    const { service, agents } = setup({
      "session/prompt": (params, agent) => new Promise((resolve) => {
        stopped = () => resolve({ stopReason: "cancelled" });
        void agent.askPermission(String(params["sessionId"]), { toolCallId: "t", kind: "execute" }).then((result) => { answer = result; });
      }),
      "session/cancel": () => stopped(),
    });
    const turn = service.startTurn(turnInput());
    const events: ExternalTurnEvent[] = [];
    for await (const event of turn) {
      events.push(event);
      if (event.type === "permission") turn.cancel();
      if (event.type === "idle") break;
    }
    expect(events.at(-1)).toMatchObject({ type: "idle", stopReason: "cancelled" });
    await until(() => !!answer);
    expect(answer).toEqual({ outcome: "cancelled" });
    turn.close();
    expect(service.busy).toBe(false);
    expect(agents[0]!.requests("session/close")).toHaveLength(0);
  });

  it("leaves a conversation that will not stop, and does not go back to it", async () => {
    const { service, agents } = setup({ "session/prompt": () => new Promise(() => undefined) });
    const turn = service.startTurn(turnInput());
    const events = untilIdle(turn);
    await until(() => agents[0]?.requests("session/prompt").length === 1);
    vi.useFakeTimers();
    turn.cancel();
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    const sessionId = sessionOf(await events);
    turn.close();
    await until(() => agents[0]!.requests("session/close").length === 1);
    agents[0]!.handlers["session/prompt"] = () => ({ stopReason: "end_turn" });
    expect(sessionOf(await untilIdle(service.startTurn(turnInput({ sessionId }))))).toBe("session-2");
    expect(agents[0]!.requests("session/resume")).toHaveLength(0);
  });

  it("stopped before it began, sends nothing and keeps the conversation for the next chat", async () => {
    const { service, agents } = setup();
    const turn = service.startTurn(turnInput());
    turn.cancel();
    expect(await untilIdle(turn)).toEqual([{ type: "idle", stopReason: "cancelled", answered: 0 }]);
    turn.close();
    await until(() => agents[0]!.requests("session/set_mode").length === 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(sessionOf(await untilIdle(service.startTurn(turnInput())))).toBe("session-1");
    expect(agents[0]!.requests("session/prompt")).toHaveLength(1);
  });

  it("tells a signed-out user where to sign in, on the first message and in the middle of a chat", async () => {
    const out = setup({ "session/new": SIGNED_OUT });
    await expect(untilIdle(out.service.startTurn(turnInput()))).rejects.toThrow("Antigravity is not signed in to a Google account. Sign in from Settings > Model.");
    expect(out.service.state.status).toBe("disconnected");

    const expired = setup({ "session/prompt": SIGNED_OUT });
    await expect(untilIdle(expired.service.startTurn(turnInput()))).rejects.toThrow("Antigravity is not signed in");
    expect(expired.service.state.status).toBe("disconnected");

    const missing = setup({}, { locate: () => undefined });
    await expect(untilIdle(missing.service.startTurn(turnInput()))).rejects.toThrow("Antigravity CLI is not installed. Install it from Settings");
  });

  it("fails the turn when the program dies, and starts it again for the next message", async () => {
    const { service, agents } = setup({ "session/prompt": () => new Promise(() => undefined) });
    const events = untilIdle(service.startTurn(turnInput()));
    await until(() => agents[0]?.requests("session/prompt").length === 1);
    agents[0]!.exit(1, "panic: out of memory\n");
    await expect(events).rejects.toThrow("panic: out of memory");
    expect(service.busy).toBe(false);
    expect(service.state.status).toBe("connected");
    const next = service.startTurn(turnInput({ sessionId: "session-1" }));
    await until(() => agents[1]?.requests("session/prompt").length === 1);
    expect(agents[1]!.requests("session/resume")).toHaveLength(1);
    next.close();
  });

  it("refuses what it does not offer, and a request about a conversation it does not have", async () => {
    const { service, agents } = setup();
    await service.refresh();
    await expect(agents[0]!.request("fs/write_text_file", { sessionId: "session-1" })).resolves.toMatchObject({ error: { code: -32601 } });
    await expect(agents[0]!.askPermission("elsewhere", { toolCallId: "t" })).resolves.toEqual({ outcome: "cancelled" });
  });

  it("leaves no program behind when one fails to start properly", async () => {
    const { service, agents } = setup({ initialize: () => { throw new AcpError("still updating", -32603); } });
    await expect(untilIdle(service.startTurn(turnInput()))).rejects.toThrow("still updating");
    expect(agents[0]!.child.stdin.writableEnded).toBe(true);
    await expect(untilIdle(service.startTurn(turnInput()))).rejects.toThrow("still updating");
    expect(agents).toHaveLength(2);
  });

  it("does not start on a protocol it does not know", async () => {
    const { service, agents } = setup({ initialize: () => ({ protocolVersion: 7 }) });
    await expect(untilIdle(service.startTurn(turnInput()))).rejects.toThrow("speaks a protocol Blacksite does not know");
    expect(agents[0]!.requests("session/new")).toHaveLength(0);
  });
});
