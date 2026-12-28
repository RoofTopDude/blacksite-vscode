/**
 * Background calls: the agent carries on while a slow call runs, is kept reminded of it, gets the
 * result with its own reason for wanting it, and the turn does not end while one is running.
 * Driven through a real Bedrock Converse session over a mocked wire, because Converse rejects two
 * user messages in a row.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentEvent, type AgentSessionOptions } from "../../src/agent-session.js";
import { BACKGROUND_PREFIX } from "../../src/agent/background-jobs.js";
import { eventFrame, streamFromChunks, successStream } from "@blacksite-agent/llm/testing";

const usageFrame = eventFrame("metadata", { usage: { inputTokens: 10, outputTokens: 5 } });
type Call = [id: string, name: string, input: Record<string, unknown>];

const toolRound = (...calls: Call[]) => streamFromChunks([
  ...calls.flatMap(([id, name, input], index) => [
    eventFrame("contentBlockStart", { contentBlockIndex: index, start: { toolUse: { toolUseId: id, name } } }),
    eventFrame("contentBlockDelta", { contentBlockIndex: index, delta: { toolUse: { input: JSON.stringify(input) } } }),
    eventFrame("contentBlockStop", { contentBlockIndex: index }),
  ]),
  eventFrame("messageStop", { stopReason: "tool_use" }),
  usageFrame,
]);
const build = (id = "build", background: unknown = "tell the user whether the release compiles"): Call =>
  [id, "shell_run", { command: "npm", args: ["run", id], background }];

interface Held { payload: Record<string, unknown>; signal?: AbortSignal; print(text: string): void; finish(result?: Record<string, unknown>): void }

/** A runtime whose shell commands and tests run until the test ends them. Everything else answers at once. */
function heldRuntime(immediate: Record<string, Record<string, unknown>> = {}) {
  const held: Held[] = [];
  const handleMessage = vi.fn((message: { type: string; payload?: Record<string, unknown> }, signal?: AbortSignal, hooks?: { onOutput?: (stream: string, text: string) => void }) => {
    const payload = message.payload ?? {};
    if (immediate[message.type]) return Promise.resolve({ result: immediate[message.type] });
    if (message.type !== "system.shell" && message.type !== "test.run") return Promise.resolve({ result: { ok: true, content: "file body", path: payload["path"] } });
    return new Promise((resolve) => {
      const finish = (result: Record<string, unknown> = { ok: true, stdout: "built in 40 s", exitCode: 0 }): void => resolve({ result });
      signal?.addEventListener("abort", () => finish({ ok: false, error: "Cancelled." }), { once: true });
      held.push({ payload, signal, finish, print: (text) => hooks?.onOutput?.("stdout", text) });
    });
  });
  return { handleMessage, held };
}

function createSession(runtime: { handleMessage: unknown }, options: Partial<AgentSessionOptions> = {}): AgentSession {
  return new AgentSession({
    apiKey: "unused-on-bedrock", model: "anthropic.claude-sonnet-4-6-v1:0", systemPrompt: "Test system prompt", workspaceRoot: "C:/workspace",
    runtime, context: { workspaceState: { get: () => undefined, update: async () => undefined } },
    provider: "bedrock", bedrock: { region: "us-east-1", accessKeyId: "AKIA_TEST", secretAccessKey: "secret" },
    maxIterations: 10, checkpointingEnabled: false, backgroundGraceMs: 15, retryPolicy: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 2 },
    ...options,
  } as never);
}

/** Answers each model call in turn. A reply can do something first: the moment the model is asked. */
function model(...replies: Array<(request: string) => ReturnType<typeof successStream> | Promise<ReturnType<typeof successStream>>>) {
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = String(init.body);
    const roles = (JSON.parse(body) as { messages: Array<{ role: string }> }).messages.map((message) => message.role);
    expect(roles.every((role, at) => role === (at % 2 ? "assistant" : "user"))).toBe(true);
    requests.push(body);
    const reply = replies[Math.min(requests.length, replies.length) - 1]!;
    return { ok: true, body: await reply(body) };
  }));
  return requests;
}

async function drain(run: AsyncGenerator<AgentEvent>, on?: (event: AgentEvent) => void): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of run) { events.push(event); on?.(event); }
  return events;
}
const resultsOf = (events: AgentEvent[], id: string) => events.filter((event): event is Extract<AgentEvent, { type: "tool_call_result" }> => event.type === "tool_call_result" && event.toolCallId === id);
const waiting = (event: AgentEvent): boolean => event.type === "provider_activity" && event.background === true;
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => { vi.unstubAllGlobals(); });

describe("background calls", () => {
  it("lets the agent work meanwhile, keeps the call and its purpose in view, and brings the result", async () => {
    const runtime = heldRuntime();
    const session = createSession(runtime);
    const requests = model(
      () => toolRound(build()),
      () => toolRound(["read", "file_read", { path: "a.ts" }]),
      () => { runtime.held[0]!.finish(); return toolRound(["read2", "file_read", { path: "b.ts" }]); },
      () => successStream("It compiles."),
    );
    const events = await drain(session.send("does it build?"));

    expect(requests).toHaveLength(4);
    // The model is never shown the argument's effect on the call itself.
    expect(runtime.held[0]!.payload).not.toHaveProperty("background");
    expect(runtime.held[0]!.payload["longRunning"]).toBe(true);
    // While it runs: a placeholder result, and a reminder with the reason, on each request.
    expect(requests[1]).toContain("Still running. This is not its result");
    for (const request of [requests[1]!, requests[2]!]) {
      expect(request).toContain("# Running in the background");
      expect(request).toContain("You wanted it for: tell the user whether the release compiles");
    }
    // Afterwards: the result, with the reason again, and no reminder.
    expect(requests[3]).toContain(BACKGROUND_PREFIX);
    expect(requests[3]).toContain("You started it for: tell the user whether the release compiles");
    expect(requests[3]).toContain("built in 40 s");
    expect(requests[3]).not.toContain("# Running in the background");

    expect(events).toContainEqual({ type: "background_started", toolCallId: "build", purpose: "tell the user whether the release compiles" });
    expect(resultsOf(events, "build")).toHaveLength(1);
    const order = events.map((event) => (event.type === "tool_call_result" ? event.toolCallId : event.type));
    expect(order.indexOf("build")).toBeGreaterThan(order.indexOf("read"));
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "end_turn" });
  });

  it("holds the turn open for a running call without asking the model again", async () => {
    const runtime = heldRuntime();
    const session = createSession(runtime);
    const requests = model(() => toolRound(build()), () => successStream("I am waiting for the build."), () => successStream("It compiles."));
    const events = await drain(session.send("does it build?"), (event) => {
      if (waiting(event)) { expect(requests).toHaveLength(2); setTimeout(() => runtime.held[0]!.finish(), 40); }
    });
    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain("built in 40 s");
    expect(events.filter((event) => event.type === "turn_complete")).toHaveLength(1);
    expect(events.find(waiting)).toMatchObject({ message: "Waiting for `npm run build`" });
  });

  it("answers a user's message while the call is still running", async () => {
    const runtime = heldRuntime();
    const session = createSession(runtime);
    let asked = false;
    const requests = model(
      () => toolRound(build()), () => successStream("Waiting."),
      () => { setTimeout(() => runtime.held[0]!.finish(), 30); return successStream("Version 2.5."); }, () => successStream("It compiles."),
    );
    await drain(session.send("does it build?"), (event) => {
      if (waiting(event) && !asked) { asked = true; session.enqueueSteer({ id: "s", text: "Which version is this?" }); }
    });
    expect(requests).toHaveLength(4);
    expect(requests[2]).toContain("Which version is this?");
    expect(requests[2]).toContain("# Running in the background");
    expect(requests[3]).toContain("built in 40 s");
  });

  it("answers at once when the call ends or fails straight away", async () => {
    const session = createSession(heldRuntime({ "system.shell": { ok: false, error: "npm: missing script" } }));
    const requests = model(() => toolRound(build()), () => successStream("There is no such script."));
    const events = await drain(session.send("does it build?"));
    expect(requests[1]).toContain("npm: missing script");
    expect(requests[1]).not.toContain(BACKGROUND_PREFIX);
    expect(events.some((event) => event.type === "background_started")).toBe(false);
  });

  it("settles an approval before moving on, however long the answer takes", async () => {
    const calls: unknown[] = [];
    const runtime = { handleMessage: vi.fn(async (message: { type: string; payload?: Record<string, unknown> }) => {
      if (message.type !== "system.shell") return { result: { ok: true } };
      calls.push(message.payload);
      return { result: message.payload?.["confirmed"] ? { ok: true, stdout: "published" } : { ok: false, requiresConfirmation: true, confirmationRequired: true, tier: "network", description: "Run npm publish" } };
    }) };
    const session = createSession(runtime, { approvalProvider: async () => { await tick(80); return "deny" as never; } });
    const requests = model(() => toolRound(build()), () => successStream("Not published."));
    const events = await drain(session.send("publish it"));
    if (!events.some((event) => event.type === "approval_pending")) throw new Error("the runtime reply was not taken for a confirmation");
    expect(events.some((event) => event.type === "background_started")).toBe(false);
    expect(calls).toHaveLength(1);
    expect(requests[1]).toContain("denied");
  });

  it("refuses the same work twice, and more than eight at once", async () => {
    const runtime = heldRuntime();
    const session = createSession(runtime);
    const many = Array.from({ length: 9 }, (_, at) => build(`job${at}`));
    const requests = model(() => toolRound(...many, ["again", "shell_run", { command: "npm", args: ["run", "job0"], background: "the same thing" }]),
      () => { runtime.held.forEach((job) => job.finish()); return successStream("Done."); }, () => successStream("Done."));
    await drain(session.send("run them all"));
    expect(runtime.held).toHaveLength(8);
    expect(requests[1]).toContain("already running in the background, which is the most at once");
    expect(requests[1]).toContain("This is already running as job_1");
  });

  it("stops what is running when the user stops the turn, and says so in the next one", async () => {
    const runtime = heldRuntime();
    const controller = new AbortController();
    const session = createSession(runtime);
    session.attachSignal(controller.signal);
    const requests = model(() => toolRound(build()), () => successStream("Waiting."), () => successStream("Hello again."));
    const events = await drain(session.send("does it build?"), (event) => { if (waiting(event)) controller.abort(); });
    expect(runtime.held[0]!.signal!.aborted).toBe(true);
    expect(resultsOf(events, "build")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "cancelled" });

    session.attachSignal(new AbortController().signal);
    await drain(session.send("hello"));
    expect(requests.at(-1)).toContain("job_1 (call build) was stopped");
  });

  it("lets the user end one call, and tells the agent", async () => {
    const runtime = heldRuntime();
    const session = createSession(runtime);
    const requests = model(() => toolRound(build()), () => successStream("Waiting."), () => successStream("Fine."));
    await drain(session.send("does it build?"), (event) => { if (waiting(event)) expect(session.stopBackground("build")).toBe(true); });
    expect(requests[2]).toContain("The user stopped it.");
    expect(session.stopBackground("build")).toBe(false);
  });

  it("finishes what is running before a pause or the iteration limit ends the turn", async () => {
    for (const how of ["pause", "limit"] as const) {
      const runtime = heldRuntime();
      const session = createSession(runtime, how === "limit" ? { maxIterations: 1 } : {});
      model(() => { if (how === "pause") setTimeout(() => session.requestPause(), 5); return toolRound(build()); });
      const events = await drain(session.send("does it build?"), (event) => { if (waiting(event)) runtime.held[0]!.finish(); });
      expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: how === "pause" ? "paused" : "max_iterations" });
      expect(JSON.stringify(session.getHistory?.() ?? (session as unknown as { messages: unknown }).messages)).toContain("built in 40 s");
    }
  });

  it("waits, looks and stops on request", async () => {
    const runtime = heldRuntime();
    const session = createSession(runtime);
    const requests = model(
      () => toolRound(build("one"), build("two")),
      () => { runtime.held[1]!.print("compiling 3 of 9"); return toolRound(["look", "background_jobs", { op: "look", jobs: ["job_2"] }]); },
      () => { setTimeout(() => runtime.held[0]!.finish(), 30); return toolRound(["wait", "background_jobs", { op: "wait" }]); },
      () => toolRound(["stop", "background_jobs", { op: "stop", jobs: ["job_2"] }], ["gone", "background_jobs", { op: "look", jobs: ["job_1"] }]),
      () => successStream("Done."),
    );
    const events = await drain(session.send("run both"));
    expect(requests).toHaveLength(5);
    expect(requests[2]).toContain("compiling 3 of 9");
    expect(resultsOf(events, "wait")[0]!.result).toMatchObject({ ok: true, ended: ["job_1"], running: ["job_2"] });
    expect(requests[3]).toContain("built in 40 s");
    expect(resultsOf(events, "stop")[0]!.result).toMatchObject({ ok: true, stopped: [{ job: "job_2" }] });
    expect(resultsOf(events, "gone")[0]!.result).toMatchObject({ ok: false });
    // A job the agent stopped itself is not reported to it a second time.
    expect(requests[4]).not.toContain("job_2 (call two) was stopped");
  });

  it("does not count a check for files edited after it started", async () => {
    const runtime = heldRuntime();
    const session = createSession(runtime);
    const requests = model(
      () => toolRound(["w1", "file_write", { path: "src/a.ts", content: "1" }]),
      () => toolRound(["tests", "test_run", { background: "know that a.ts is right" }]),
      () => toolRound(["w2", "file_write", { path: "src/b.ts", content: "2" }]),
      () => { runtime.held[0]!.finish({ ok: true, passed: 3, failed: 0 }); return toolRound(["read", "file_read", { path: "a.ts" }]); },
      () => successStream("Done."),
    );
    const events = await drain(session.send("write both"));
    expect(runtime.held[0]!.payload["timeoutMs"]).toBe(3_600_000);
    expect(resultsOf(events, "tests")[0]!.result).toMatchObject({ verification: { status: "pending", pendingFiles: ["src/b.ts"] } });
    expect(requests[4]).toContain("Changed while it ran, so it may not have seen these as they are now: src/b.ts");
  });

  it("tells the agent once when a process it left running has ended", async () => {
    let status = "running";
    const runtime = { handleMessage: vi.fn(async ({ type }: { type: string }) => {
      const process = { handleId: "proc_1", displayCommand: "npm run dev", status, exitCode: status === "running" ? null : 1 };
      if (type === "system.process.read_output") return { result: { ok: true, process, output: { entries: [{ text: "EADDRINUSE 3000" }] } } };
      return { result: type.startsWith("system.process.") ? { ok: true, process } : { ok: true, content: "x" } };
    }) };
    const session = createSession(runtime);
    const requests = model(
      () => toolRound(["dev", "process_start", { command: "npm", args: ["run", "dev"] }]),
      () => { status = "failed"; return toolRound(["read", "file_read", { path: "a.ts" }]); },
      () => toolRound(["read2", "file_read", { path: "b.ts" }]),
      () => successStream("The server is down."),
    );
    await drain(session.send("start the server"));
    expect(requests[1]).toContain("# Processes you left running");
    expect(requests[2]).toContain("has ended by itself with exit code 1");
    expect(requests[2]).toContain("EADDRINUSE 3000");
    expect(requests[3]!.split("has ended by itself")).toHaveLength(2);
  });

  it("remembers a running call when the window closes, and says so on the next message", async () => {
    const runtime = heldRuntime();
    const session = createSession(runtime);
    model(() => toolRound(build()), () => successStream("Waiting."));
    let saved: ReturnType<AgentSession["exportState"]> | undefined;
    await drain(session.send("does it build?"), (event) => { if (waiting(event)) { saved = session.exportState(true); runtime.held[0]!.finish(); } });
    expect(saved!.backgroundNotes).toHaveLength(1);

    const restored = createSession(heldRuntime());
    restored.restoreState({ ...saved!, sessionId: "s_restored", messages: saved!.fullHistory! } as never);
    const requests = model(() => successStream("Hello."));
    await drain(restored.send("hello"));
    expect(requests[0]).toContain("job_1 (call build) never finished");
    expect(restored.exportState().backgroundNotes).toBeUndefined();
  });

  it("is not offered to a lane, nor when switched off, and the argument is then ignored", async () => {
    for (const options of [{ delegatedLane: true }, { disabledTools: ["background_jobs"] }] as Array<Partial<AgentSessionOptions>>) {
      const runtime = heldRuntime({ "system.shell": { ok: true, stdout: "built" } });
      const session = createSession(runtime, options);
      const requests = model(() => toolRound(build()), () => successStream("Built."));
      const events = await drain(session.send("build"));
      const tools = JSON.stringify((JSON.parse(requests[0]!) as { toolConfig: unknown }).toolConfig);
      expect(tools).not.toContain("background_jobs");
      expect(tools).not.toContain("what you are waiting for");
      expect(events.some((event) => event.type === "background_started")).toBe(false);
      expect(runtime.handleMessage.mock.calls[0]![0].payload).not.toHaveProperty("background");
    }
  });

  it("runs a subagent in the background and relays what it does", async () => {
    let release = (): void => undefined;
    const done = new Promise<void>((resolve) => { release = resolve; });
    const session = createSession(heldRuntime(), {
      subagentProvider: { spawn: async function* () {
        yield { type: "subagent_lane_start", laneId: "l1", parentToolCallId: "lane", label: "Docs" } as never;
        await done;
        yield { type: "subagent_tool_result", result: { ok: true, answer: "The docs are current." } } as never;
      } } as never,
    });
    const requests = model(
      () => toolRound(["lane", "subagent_spawn", { task: "Check the docs", label: "Docs", parallel: true, background: "mention stale pages" }]),
      () => { setTimeout(release, 20); return toolRound(["read", "file_read", { path: "a.ts" }]); },
      () => successStream("Working on it."),
      () => successStream("The docs are fine."),
    );
    const events = await drain(session.send("check the docs"));
    expect(events.some((event) => event.type === "subagent_lane_start")).toBe(true);
    expect(requests[1]).toContain("subagent: Docs");
    expect(requests.at(-1)).toContain("The docs are current.");
    expect(requests.at(-1)).toContain("You started it for: mention stale pages");
  });
});
