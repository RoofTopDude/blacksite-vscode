import { describe, expect, it, vi } from "vitest";
import { ChatGptService, type ChatGptOptions, type SubscriptionRequest } from "@blacksite-agent/llm/node";
import type { CodexAppServer, CodexMessage } from "@blacksite-agent/llm/node";
import type { AgentMessage, ContentBlock, ProviderTurnStreamEvent } from "@blacksite-agent/llm";

vi.mock("node:fs/promises", () => ({ mkdir: vi.fn(async () => {}) }));

type Step = (threadId: string) => void;

/** A scripted Codex app-server. Each step runs when the model is "called": on turn/start, and again
 *  whenever a tool call is answered. It emits the notifications a real server would. */
function server(options?: Partial<ChatGptOptions>) {
  const listeners = new Set<(message: CodexMessage) => void>();
  const emit = (method: string, params: Record<string, unknown>, id?: number) => { for (const l of [...listeners]) l({ method, params, ...(id !== undefined ? { id } : {}) }); };
  const steps: Step[] = [];
  let next = 0;
  let threads = 0;
  let turns = 0;
  let respondFails = false;
  /** Calls the model is waiting on, by thread; the turn continues once every one is answered. */
  const waiting = new Map<string, Set<number | string>>();
  const owner = new Map<number | string, string>();
  const run = (threadId: string) => queueMicrotask(() => steps[next++]?.(threadId));
  const request = vi.fn(async (method: string, _params?: Record<string, unknown>): Promise<unknown> => {
    if (method === "account/read") return { account: { type: "chatgpt", email: "a@example.com", planType: "plus" } };
    if (method === "account/rateLimits/read") return { rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 2000000000 } } };
    if (method === "model/list") return { data: [], nextCursor: null };
    if (method === "thread/start") return { thread: { id: `t${++threads}` } };
    if (method === "turn/start") { const threadId = String(_params?.threadId); run(threadId); return { turn: { id: `turn${++turns}` } }; }
    return {};
  });
  const respond = vi.fn((id: number | string, _result: unknown) => {
    if (respondFails) throw new Error("Codex is not connected.");
    const threadId = owner.get(id)!;
    const set = waiting.get(threadId)!;
    set.delete(id);
    if (!set.size) run(threadId);
  });
  const rpc = { version: [0, 180] as [number, number], request, respond, start: vi.fn(async () => {}), dispose: vi.fn(), subscribe: (l: (m: CodexMessage) => void) => { listeners.add(l); return () => listeners.delete(l); } };
  const settings: ChatGptOptions = { reasoningSummary: "detailed", extendedContext: false, reuseConversation: true, verbosity: "medium", ...options };
  const service = new ChatGptService(rpc as unknown as CodexAppServer, "/isolated", vi.fn(), vi.fn(async () => true), () => settings);

  const usage = (threadId: string, total: { input: number; cached?: number; output: number; reasoning?: number }) =>
    emit("thread/tokenUsage/updated", { threadId, tokenUsage: { total: { totalTokens: total.input + total.output, inputTokens: total.input, cachedInputTokens: total.cached ?? 0, cacheWriteInputTokens: 0, outputTokens: total.output, reasoningOutputTokens: total.reasoning ?? 0 }, modelContextWindow: 258_400 } });
  return {
    service, request, respond, emit, usage,
    steps: (...list: Step[]) => { steps.push(...list); },
    failResponds: () => { respondFails = true; },
    calls: (method: string) => request.mock.calls.filter(([name]) => name === method).map(([, params]) => params as Record<string, unknown>),
    rpc,
    toolCall: (threadId: string, callId: string, tool: string, args: Record<string, unknown>, requestId: number, namespace: string | null = null) => {
      owner.set(requestId, threadId);
      waiting.set(threadId, (waiting.get(threadId) ?? new Set()).add(requestId));
      emit("item/tool/call", { threadId, turnId: "turn", callId, namespace, tool: namespace ? tool : `blacksite_${tool}`, arguments: args }, requestId);
    },
    finish: (threadId: string, text: string) => { emit("item/agentMessage/delta", { threadId, delta: text }); emit("turn/completed", { threadId, turn: { status: "completed" } }); },
  };
}

const TOOLS = [{ name: "read_file", description: "Read a file.", input_schema: { type: "object", properties: { path: { type: "string" } } } }];
const request = (messages: AgentMessage[], extra: Partial<SubscriptionRequest> = {}): SubscriptionRequest =>
  ({ model: "test-model", systemPrompt: "System", messages, tools: TOOLS, conversationId: "chat-1", ...extra });
async function collect(stream: AsyncGenerator<ProviderTurnStreamEvent>) {
  const events: ProviderTurnStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
const call = (id: string, path = "a.ts"): ContentBlock => ({ type: "tool_use", id, name: "read_file", input: { path } });
const result = (id: string, content = "{\"ok\":true}"): AgentMessage => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] });
const ask = (text: string): AgentMessage => ({ role: "user", content: text });

describe("ChatGPT live conversation thread", () => {
  it("answers a tool call inside the open turn instead of starting a new thread", async () => {
    const s = server();
    s.steps(
      (t) => { s.usage(t, { input: 100, output: 10 }); s.toolCall(t, "c1", "read_file", { path: "a.ts" }, 11); },
      (t) => { s.usage(t, { input: 220, cached: 100, output: 30 }); s.finish(t, "Done."); },
    );
    const first = [ask("Read a.ts")];
    const one = await collect(s.service.stream(request(first)));
    expect(one).toContainEqual({ type: "tool_use_block", block: { type: "tool_use", id: "c1", name: "read_file", input: { path: "a.ts" } } });
    expect(one.at(-1)).toEqual({ type: "stop_reason", reason: "tool_use" });
    // The user's own message starts the turn; there is no invented "continue" prompt.
    expect(s.calls("turn/start")[0]!.input).toEqual([{ type: "text", text: "Read a.ts", text_elements: [] }]);
    expect(s.respond).not.toHaveBeenCalled();

    const second = [...first, { role: "assistant" as const, content: [call("c1")] }, result("c1", "{\"ok\":true,\"content\":\"x\"}")];
    const two = await collect(s.service.stream(request(second)));
    expect(s.respond).toHaveBeenCalledWith(11, { contentItems: [{ type: "inputText", text: "{\"ok\":true,\"content\":\"x\"}" }], success: true });
    expect(s.calls("thread/start")).toHaveLength(1);
    expect(s.calls("turn/start")).toHaveLength(1);
    expect(s.calls("thread/inject_items")).toHaveLength(0);
    expect(two.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("")).toBe("Done.");
    expect(two.at(-1)).toEqual({ type: "stop_reason", reason: "end_turn" });
    // Each round reports only what it spent, not the thread's running total.
    expect(one).toContainEqual({ type: "usage_update", inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(two).toContainEqual({ type: "usage_update", inputTokens: 20, outputTokens: 20, cacheReadTokens: 100, cacheWriteTokens: 0 });
  });

  it("reports how full the context is separately from what a many-request step cost", async () => {
    const s = server();
    s.steps((t) => {
      s.emit("thread/tokenUsage/updated", { threadId: t, tokenUsage: {
        total: { inputTokens: 90_000, cachedInputTokens: 60_000, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 0 },
        last: { inputTokens: 31_000, cachedInputTokens: 30_000, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0 },
      } });
      s.finish(t, "ok");
    });
    const events = await collect(s.service.stream(request([ask("go")])));
    expect(events).toContainEqual({ type: "usage_update", inputTokens: 30_000, outputTokens: 300, cacheReadTokens: 60_000, cacheWriteTokens: 0, contextTokens: 31_000 });
  });

  it("plays a tool's sound to the model with the result, under its name", async () => {
    const s = server();
    s.steps((t) => s.toolCall(t, "c1", "read_file", {}, 5), (t) => s.finish(t, "ok"));
    await collect(s.service.stream(request([ask("go")])));
    const done: AgentMessage = { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "{\"ok\":true}" }, { type: "audio", name: "The finished mix", source: { type: "base64", media_type: "audio/wav", data: "AAAA" } }] };
    await collect(s.service.stream(request([ask("go"), { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "read_file", input: {} }] }, done])));
    expect(s.respond).toHaveBeenCalledWith(5, { contentItems: [{ type: "inputText", text: "{\"ok\":true}" }, { type: "inputText", text: "The finished mix:" }, { type: "inputAudio", audioUrl: "data:audio/wav;base64,AAAA" }], success: true });
  });

  it("reports a failed tool as unsuccessful and passes screenshots back as images", async () => {
    const s = server();
    s.steps((t) => s.toolCall(t, "c1", "read_file", {}, 5), (t) => s.finish(t, "ok"));
    await collect(s.service.stream(request([ask("go")])));
    const done: AgentMessage = { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "{\"ok\":false,\"error\":\"nope\"}" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] };
    await collect(s.service.stream(request([ask("go"), { role: "assistant", content: [call("c1")] }, done])));
    expect(s.respond).toHaveBeenCalledWith(5, { contentItems: [{ type: "inputText", text: "{\"ok\":false,\"error\":\"nope\"}" }, { type: "inputImage", imageUrl: "data:image/png;base64,AAAA" }], success: false });
  });

  describe("pictures returned to a model that calls tools from code", () => {
    const shot = (from: string | undefined, data: string): ContentBlock => ({ type: "image", source: { type: "base64", media_type: "image/png", data }, ...(from ? { toolUseId: from } : {}) });
    const two: AgentMessage[] = [ask("look"), { role: "assistant", content: [call("exec-1", "a.png"), call("exec-2", "b.png")] }, { role: "user", content: [
      { type: "tool_result", tool_use_id: "exec-1", content: "{\"ok\":true,\"n\":1}" }, { type: "tool_result", tool_use_id: "exec-2", content: "{\"ok\":true,\"n\":2}" }, shot("exec-1", "AAAA"), shot("exec-2", "BBBB"),
    ] }];
    const bothCalls: Step = () => {};
    const open = (s: ReturnType<typeof server>, ids: [string, string]): Step => (t) => { s.toolCall(t, ids[0], "read_file", { path: "a.png" }, 1); s.toolCall(t, ids[1], "read_file", { path: "b.png" }, 2); };
    const line = (text: string) => ({ type: "text", text, text_elements: [] });

    it("sends each one after the results, labelled, and never inside a result", async () => {
      const s = server();
      s.steps(open(s, ["exec-1", "exec-2"]), (t) => s.finish(t, "ok"));
      await collect(s.service.stream(request(two.slice(0, 1))));
      await collect(s.service.stream(request(two)));
      expect(s.respond.mock.calls).toEqual([
        [1, { contentItems: [{ type: "inputText", text: "{\"ok\":true,\"n\":1}" }], success: true }],
        [2, { contentItems: [{ type: "inputText", text: "{\"ok\":true,\"n\":2}" }], success: true }],
      ]);
      expect(s.calls("turn/steer")).toEqual([{ threadId: "t1", expectedTurnId: "turn1", input: [
        line("Picture returned by blacksite_read_file (a.png):"), { type: "image", url: "data:image/png;base64,AAAA" },
        line("Picture returned by blacksite_read_file (b.png):"), { type: "image", url: "data:image/png;base64,BBBB" },
      ] }]);
      const steerOrder = s.request.mock.invocationCallOrder[s.request.mock.calls.findIndex(([method]) => method === "turn/steer")]!;
      expect(Math.max(...s.respond.mock.invocationCallOrder)).toBeLessThan(steerOrder);
    });

    it("sends a message from the user in the same step, after the pictures", async () => {
      const s = server();
      s.steps(open(s, ["exec-1", "exec-2"]), (t) => s.finish(t, "ok"));
      await collect(s.service.stream(request(two.slice(0, 1))));
      const last = two[2]!.content as ContentBlock[];
      await collect(s.service.stream(request([...two.slice(0, 2), { role: "user", content: [...last.slice(0, 3), { type: "text", text: "the left one" }] }])));
      expect(s.calls("turn/steer")).toHaveLength(1);
      expect(s.calls("turn/steer")[0]!.input).toEqual([line("Picture returned by blacksite_read_file (a.png):"), { type: "image", url: "data:image/png;base64,AAAA" }, line("the left one")]);
    });

    it("keeps each picture with its own call when the model calls tools directly", async () => {
      const s = server();
      s.steps(open(s, ["c1", "c2"]), (t) => s.finish(t, "ok"));
      await collect(s.service.stream(request(two.slice(0, 1))));
      await collect(s.service.stream(request([two[0]!, { role: "assistant", content: [call("c1", "a.png"), call("c2", "b.png")] }, { role: "user", content: [
        { type: "tool_result", tool_use_id: "c1", content: "{}" }, { type: "tool_result", tool_use_id: "c2", content: "{}" }, shot("c1", "AAAA"), shot("c2", "BBBB"),
      ] }])));
      expect(s.calls("turn/steer")).toHaveLength(0);
      expect(s.respond.mock.calls.map(([, sent]) => (sent as { contentItems: unknown[] }).contentItems[1])).toEqual([
        { type: "inputImage", imageUrl: "data:image/png;base64,AAAA" }, { type: "inputImage", imageUrl: "data:image/png;base64,BBBB" },
      ]);
    });

    it("recovers with the pictures on a fresh thread when they are refused, and stops sending them that way", async () => {
      const s = server();
      s.steps(open(s, ["exec-1", "exec-2"]), bothCalls, (t) => s.finish(t, "recovered"));
      const answer = s.request.getMockImplementation()!;
      s.request.mockImplementation(async (method, params) => { if (method === "turn/steer") throw new Error("image input is not supported"); return answer(method, params); });
      await collect(s.service.stream(request(two.slice(0, 1))));
      expect((await collect(s.service.stream(request(two)))).at(-1)).toEqual({ type: "stop_reason", reason: "end_turn" });
      expect(JSON.stringify(s.calls("thread/inject_items").at(-1))).toMatch(/AAAA.*BBBB/);

      s.steps(open(s, ["exec-1", "exec-2"]), (t) => s.finish(t, "ok"));
      await collect(s.service.stream(request(two.slice(0, 1), { conversationId: "chat-2" })));
      await collect(s.service.stream(request(two, { conversationId: "chat-2" })));
      expect(s.calls("turn/steer")).toHaveLength(1);
      expect(JSON.stringify(s.respond.mock.calls.at(-2))).toContain("AAAA");
      expect(JSON.stringify(s.respond.mock.calls.at(-1))).toContain("BBBB");
    });

    it("tells only a model that calls tools from code how results arrive", async () => {
      for (const [model, told] of [["gpt-6.1-terra", true], ["gpt-5.5", false]] as const) {
        const s = server();
        s.steps((t) => s.finish(t, "ok"));
        await collect(s.service.stream(request([ask("go")], { model })));
        expect(String(s.calls("thread/start")[0]!.developerInstructions).includes("JSON.parse(r)")).toBe(told);
      }
    });
  });

  it("collects tool calls that arrive together into one round", async () => {
    const s = server();
    s.steps((t) => { s.toolCall(t, "c1", "read_file", { path: "a" }, 1); s.toolCall(t, "c2", "read_file", { path: "b" }, 2); }, (t) => s.finish(t, "ok"));
    const one = await collect(s.service.stream(request([ask("both")])));
    expect(one.filter((e) => e.type === "tool_use_block")).toHaveLength(2);
    const history: AgentMessage[] = [ask("both"), { role: "assistant", content: [call("c1", "a"), call("c2", "b")] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "{}" }, { type: "tool_result", tool_use_id: "c2", content: "{}" }] }];
    await collect(s.service.stream(request(history)));
    expect(s.respond.mock.calls.map(([id]) => id)).toEqual([1, 2]);
  });

  it("starts the next user message as a new turn on the same thread", async () => {
    const s = server();
    s.steps((t) => s.finish(t, "First."), (t) => s.finish(t, "Second."));
    const first = [ask("one")];
    await collect(s.service.stream(request(first, { contextTail: "WORKSPACE A" })));
    expect(s.calls("turn/start")[0]!.input).toEqual([{ type: "text", text: "one", text_elements: [] }, { type: "text", text: "WORKSPACE A", text_elements: [] }]);
    const second = [...first, { role: "assistant" as const, content: [{ type: "text" as const, text: "First." }] }, ask("two")];
    await collect(s.service.stream(request(second, { contextTail: "WORKSPACE A" })));
    expect(s.calls("thread/start")).toHaveLength(1);
    // Unchanged workspace state is not sent again: every copy would stay in the thread.
    expect(s.calls("turn/start")[1]!.input).toEqual([{ type: "text", text: "two", text_elements: [] }]);
    const third = [...second, { role: "assistant" as const, content: [{ type: "text" as const, text: "Second." }] }, ask("three")];
    s.steps((t) => s.finish(t, "Third."));
    await collect(s.service.stream(request(third, { contextTail: "WORKSPACE B" })));
    expect(s.calls("turn/start")[2]!.input).toEqual([{ type: "text", text: "three", text_elements: [] }, { type: "text", text: "WORKSPACE B", text_elements: [] }]);
  });

  describe("workspace context on a reused thread", () => {
    const rules = { key: "instructions", text: "Project instructions:\n" + "Use tabs. ".repeat(200) };
    const git = (n: number) => ({ key: "git", text: `Git: Unstaged: ${n}` });
    const plans = { key: "plans", text: "Existing plans:\n  ship it" };
    const whole = (sections: Array<{ key: string; text: string }>) => ({ contextSections: sections, contextTail: sections.map((s) => s.text).join("\n\n") });
    const turnText = (s: ReturnType<typeof server>, turn: number) => (s.calls("turn/start")[turn]!.input as Array<{ text: string }>).map((item) => item.text);
    const chat = (turns: number): AgentMessage[] => Array.from({ length: turns * 2 + 1 }, (_, i): AgentMessage => i % 2 ? { role: "assistant", content: [{ type: "text", text: `a${(i - 1) / 2}` }] } : ask(`q${i / 2}`));

    it("sends only the parts that changed, and names the ones that ended", async () => {
      const s = server();
      s.steps((t) => s.finish(t, "a0"), (t) => s.finish(t, "a1"), (t) => s.finish(t, "a2"));
      await collect(s.service.stream(request(chat(0), whole([rules, git(1), plans]))));
      await collect(s.service.stream(request(chat(1), whole([rules, git(2), plans]))));
      await collect(s.service.stream(request(chat(2), whole([rules, git(2)]))));
      expect(s.calls("thread/start")).toHaveLength(1);
      expect(turnText(s, 0)[1]).toContain("Use tabs.");
      const second = turnText(s, 1);
      expect(second[0]).toBe("q1");
      expect(second[1]).toContain("Git: Unstaged: 2");
      expect(second[1]).toContain("still applies");
      expect(second[1]).not.toMatch(/Use tabs|Existing plans/);
      const third = turnText(s, 2)[1]!;
      expect(third).toContain("No longer applies, disregard the earlier copy:\n  Existing plans:");
      expect(third).not.toMatch(/Use tabs|Unstaged/);
    });

    it("sends the whole block again once Codex has compacted the thread", async () => {
      const s = server();
      s.steps((t) => { s.emit("item/completed", { threadId: t, item: { type: "contextCompaction", id: "x" } }); s.finish(t, "a0"); }, (t) => s.finish(t, "a1"));
      const same = whole([rules, git(1)]);
      expect(await collect(s.service.stream(request(chat(0), same)))).toContainEqual({ type: "notice", level: "info", message: expect.stringContaining("summarised the earlier part") });
      await collect(s.service.stream(request(chat(1), same)));
      expect(s.calls("thread/start")).toHaveLength(1);
      expect(turnText(s, 1)[1]).toBe(same.contextTail);
    });

    it("sends the whole block to a new thread", async () => {
      const s = server();
      s.steps((t) => s.finish(t, "a0"), (t) => s.finish(t, "a1"));
      await collect(s.service.stream(request(chat(0), whole([rules, git(1)]))));
      await collect(s.service.stream(request(chat(1), { ...whole([rules, git(2)]), systemPrompt: "Changed" })));
      expect(s.calls("thread/start")).toHaveLength(2);
      expect(turnText(s, 1)[1]).toContain("Use tabs.");
    });
  });

  it("reports the speed a call was made at, and a helper call's usage", async () => {
    const s = server();
    s.steps((t) => { s.usage(t, { input: 100, cached: 40, output: 10 }); s.finish(t, "a"); }, (t) => { s.usage(t, { input: 50, output: 5 }); s.finish(t, "Title"); });
    const events = await collect(s.service.stream(request([ask("hi")], { serviceTier: "priority" })));
    expect(events.find((e) => e.type === "usage_update")).toMatchObject({ inputTokens: 60, cacheReadTokens: 40, outputTokens: 10, serviceTier: "priority" });
    const onUsage = vi.fn();
    expect(await s.service.text("test-model", "Name it", [ask("hi")], undefined, onUsage)).toBe("Title");
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0]![0]).toMatchObject({ inputTokens: 50, outputTokens: 5 });
  });

  it.each([
    ["an earlier message was edited", (m: AgentMessage[]) => [ask("EDITED"), ...m.slice(1)], {}],
    ["the tool list changed", (m: AgentMessage[]) => m, { tools: [...TOOLS, { name: "grep", description: "Search.", input_schema: { type: "object" } }] }],
    ["the instructions changed", (m: AgentMessage[]) => m, { systemPrompt: "System\n\nSummary of earlier work" }],
  ] as const)("starts a fresh thread seeded from the transcript when %s", async (_why, change, extra) => {
    const s = server();
    s.steps((t) => s.toolCall(t, "c1", "read_file", {}, 9), (t) => s.finish(t, "ok"));
    const first = [ask("Read a.ts")];
    await collect(s.service.stream(request(first)));
    const second = change([...first, { role: "assistant" as const, content: [call("c1")] }, result("c1")]);
    await collect(s.service.stream(request(second, extra as Partial<SubscriptionRequest>)));
    expect(s.calls("thread/start")).toHaveLength(2);
    expect(s.respond).not.toHaveBeenCalled();
    // The abandoned turn is interrupted rather than left waiting for a result that will not come.
    expect(s.calls("turn/interrupt")).toHaveLength(1);
    expect(s.calls("thread/inject_items").length).toBeGreaterThan(0);
  });

  const steered: AgentMessage = { role: "user", content: [...(result("c1").content as ContentBlock[]), { type: "text", text: "also check b.ts" }] };

  it("delivers a message sent during a tool call into the open turn, after the tool's result", async () => {
    const s = server();
    s.steps((t) => s.toolCall(t, "c1", "read_file", {}, 9), (t) => s.finish(t, "ok"));
    await collect(s.service.stream(request([ask("Read a.ts")])));
    await collect(s.service.stream(request([ask("Read a.ts"), { role: "assistant", content: [call("c1")] }, steered])));
    expect(s.calls("thread/start")).toHaveLength(1);
    expect(s.calls("turn/steer")).toEqual([{ threadId: "t1", expectedTurnId: "turn1", input: [{ type: "text", text: "also check b.ts", text_elements: [] }] }]);
    const steerOrder = s.request.mock.invocationCallOrder[s.request.mock.calls.findIndex(([method]) => method === "turn/steer")]!;
    expect(s.respond.mock.invocationCallOrder[0]!).toBeLessThan(steerOrder);
  });

  it("falls back to a fresh thread that holds the message when the turn cannot be steered", async () => {
    const s = server();
    s.steps((t) => s.toolCall(t, "c1", "read_file", {}, 9), () => {}, (t) => s.finish(t, "recovered"));
    const answer = s.request.getMockImplementation()!;
    s.request.mockImplementation(async (method, params) => { if (method === "turn/steer") throw new Error("no active turn"); return answer(method, params); });
    await collect(s.service.stream(request([ask("Read a.ts")])));
    const events = await collect(s.service.stream(request([ask("Read a.ts"), { role: "assistant", content: [call("c1")] }, steered])));
    expect(s.calls("thread/start")).toHaveLength(2);
    expect(JSON.stringify(s.calls("thread/inject_items").at(-1))).toContain("also check b.ts");
    expect(events.at(-1)).toEqual({ type: "stop_reason", reason: "end_turn" });
  });

  describe("tools held back from the prompt", () => {
    const PLAN = { name: "plan_update", description: "Update the plan.", input_schema: { type: "object" } };
    const held = { model: "gpt-6.1-terra", tools: [...TOOLS, PLAN], deferredTools: ["plan_update"] };

    it("declares them up front and runs a call to one on the same thread", async () => {
      const s = server();
      s.steps((t) => s.toolCall(t, "exec-1", "plan_update", { step: 1 }, 4, "blacksite_more"), (t) => s.finish(t, "ok"));
      const one = await collect(s.service.stream(request([ask("go")], held)));
      expect(s.calls("thread/start")[0]!.dynamicTools).toEqual([
        { type: "function", name: "blacksite_read_file", description: "Read a file.", inputSchema: TOOLS[0]!.input_schema },
        { type: "namespace", name: "blacksite_more", description: expect.any(String), tools: [{ type: "function", name: "plan_update", description: "Update the plan.", inputSchema: { type: "object" }, deferLoading: true }] },
      ]);
      const used: ContentBlock = { type: "tool_use", id: "exec-1", name: "plan_update", input: { step: 1 } };
      expect(one).toContainEqual({ type: "tool_use_block", block: used });
      await collect(s.service.stream(request([ask("go"), { role: "assistant", content: [used] }, result("exec-1")], held)));
      expect(s.calls("thread/start")).toHaveLength(1);
    });

    it("replays an earlier call to one under the name the model used", async () => {
      const s = server();
      s.steps((t) => s.finish(t, "ok"));
      await collect(s.service.stream(request([ask("go"), { role: "assistant", content: [{ type: "tool_use", id: "exec-1", name: "plan_update", input: {} }] }, result("exec-1"), ask("next")], held)));
      expect(JSON.stringify(s.calls("thread/inject_items"))).toContain("tools.blacksite_more__plan_update(");
    });

    it.each([
      ["an older Codex", "gpt-6.1-terra", [0, 142]],
      ["a Codex that did not say which release it is", "gpt-6.1-terra", undefined],
      ["a model that calls tools directly", "gpt-5.5", [0, 180]],
    ] as const)("does not hold tools back on %s", async (_what, model, version) => {
      const s = server();
      s.rpc.version = version as unknown as [number, number];
      s.steps((t) => s.finish(t, "ok"));
      expect(s.service.deferredToolName(model, "plan_update")).toBeUndefined();
      await collect(s.service.stream(request([ask("go")], { ...held, model })));
      expect((s.calls("thread/start")[0]!.dynamicTools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(["blacksite_read_file", "blacksite_plan_update"]);
    });

    it("stops holding tools back once Codex refuses them, without failing the turn", async () => {
      const s = server();
      s.steps((t) => s.finish(t, "ok"));
      const answer = s.request.getMockImplementation()!;
      s.request.mockImplementation(async (method, params) => {
        if (method === "thread/start" && JSON.stringify(params?.dynamicTools).includes("deferLoading")) throw new Error("dynamic tool namespace is not supported");
        return answer(method, params);
      });
      expect((await collect(s.service.stream(request([ask("go")], held)))).at(-1)).toEqual({ type: "stop_reason", reason: "end_turn" });
      expect(s.service.deferredToolName("gpt-6.1-terra", "plan_update")).toBeUndefined();
    });
  });

  it("retries on a fresh thread when the parked turn can no longer be answered", async () => {
    const s = server();
    s.steps((t) => s.toolCall(t, "c1", "read_file", {}, 3), (t) => s.finish(t, "recovered"));
    const first = [ask("Read a.ts")];
    await collect(s.service.stream(request(first)));
    s.failResponds();
    const events = await collect(s.service.stream(request([...first, { role: "assistant", content: [call("c1")] }, result("c1")])));
    expect(s.calls("thread/start")).toHaveLength(2);
    expect(events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("")).toBe("recovered");
  });

  it("drops the thread when a round is cancelled", async () => {
    const s = server();
    s.steps(() => { /* the model never answers */ });
    const controller = new AbortController();
    const running = collect(s.service.stream(request([ask("hang")], { signal: controller.signal })));
    await vi.waitFor(() => expect(s.calls("turn/start")).toHaveLength(1));
    controller.abort();
    await expect(running).rejects.toThrow(/cancelled/);
    expect(s.calls("turn/interrupt").length).toBeGreaterThan(0);
    s.steps((t) => s.finish(t, "again"));
    await collect(s.service.stream(request([ask("hang")])));
    expect(s.calls("thread/start")).toHaveLength(2);
  });

  it("verifies the account and reads plan limits once, not on every round", async () => {
    const s = server();
    s.steps((t) => s.toolCall(t, "c1", "read_file", {}, 1), (t) => s.finish(t, "ok"), (t) => s.finish(t, "again"));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30)); // the usage refresh runs after a round returns
    const first = [ask("go")];
    await collect(s.service.stream(request(first)));
    const second = [...first, { role: "assistant" as const, content: [call("c1")] }, result("c1")];
    await collect(s.service.stream(request(second)));
    await settle();
    // Round one checked the account and loaded the model catalog; finishing the turn refreshed usage.
    expect(s.calls("account/read")).toHaveLength(3);
    expect(s.calls("account/rateLimits/read")).toHaveLength(1);
    // A further turn adds neither: the check is remembered and the refresh is throttled.
    await collect(s.service.stream(request([...second, { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] }, ask("and then?")])));
    await settle();
    expect(s.calls("account/read")).toHaveLength(3);
    expect(s.calls("account/rateLimits/read")).toHaveLength(1);
  });

  it("says so when the model reasoned but sent no summary", async () => {
    const s = server();
    s.steps((t) => { s.usage(t, { input: 50, output: 5, reasoning: 326 }); s.finish(t, "Answer."); });
    const events = await collect(s.service.stream(request([ask("think")])));
    expect(events).toContainEqual({ type: "thinking_delta", text: "Reasoned for 326 tokens. ChatGPT sent no summary of it for this step." });
  });

  it("stays quiet about reasoning when a summary arrived or the model did not reason", async () => {
    const withSummary = server();
    withSummary.steps((t) => { withSummary.usage(t, { input: 5, output: 5, reasoning: 40 }); withSummary.emit("item/reasoning/summaryTextDelta", { threadId: t, delta: "Checking the cache." }); withSummary.finish(t, "ok"); });
    const a = await collect(withSummary.service.stream(request([ask("x")])));
    expect(a.filter((e) => e.type === "thinking_delta").map((e) => (e as { text: string }).text)).toEqual(["Checking the cache."]);
    const none = server();
    none.steps((t) => { none.usage(t, { input: 5, output: 5, reasoning: 0 }); none.finish(t, "ok"); });
    expect((await collect(none.service.stream(request([ask("x")])))).some((e) => e.type === "thinking_delta")).toBe(false);
  });

  it("puts the summary and answer length in thread config, and the summary on each turn", async () => {
    const s = server({ verbosity: "high", reasoningSummary: "detailed" });
    s.steps((t) => s.finish(t, "ok"));
    await collect(s.service.stream(request([ask("go")], { reasoningEffort: "high" })));
    const start = s.calls("thread/start")[0]!.config as Record<string, unknown>;
    expect(start).toMatchObject({ model_reasoning_summary: "detailed", model_verbosity: "high", web_search: "disabled" });
    expect(s.calls("turn/start")[0]).toMatchObject({ summary: "detailed", effort: "high" });
    const quiet = server({ verbosity: "default", reasoningSummary: "none" });
    quiet.steps((t) => quiet.finish(t, "ok"));
    await collect(quiet.service.stream(request([ask("go")])));
    const config = quiet.calls("thread/start")[0]!.config as Record<string, unknown>;
    expect(config).not.toHaveProperty("model_verbosity");
    expect(config).not.toHaveProperty("model_reasoning_summary");
  });

  it("keeps the one-thread-per-call behavior when conversation reuse is off, and for helper calls", async () => {
    const off = server({ reuseConversation: false });
    off.steps((t) => off.toolCall(t, "c1", "read_file", {}, 1), (t) => off.finish(t, "ok"));
    const first = [ask("go")];
    await collect(off.service.stream(request(first)));
    await collect(off.service.stream(request([...first, { role: "assistant", content: [call("c1")] }, result("c1")])));
    expect(off.calls("thread/start")).toHaveLength(2);
    expect(off.calls("turn/start")[0]!.input).toEqual([{ type: "text", text: "Continue from the conversation above. Respond to the latest user request or tool results.", text_elements: [] }]);

    const helper = server();
    helper.steps((t) => helper.finish(t, "summary"), (t) => helper.finish(t, "summary"));
    await collect(helper.service.stream(request([ask("summarize")], { utility: true, conversationId: undefined })));
    await collect(helper.service.stream(request([ask("summarize")], { utility: true, conversationId: undefined })));
    expect(helper.calls("thread/start")).toHaveLength(2);
  });

  it("releases a conversation's thread on request", async () => {
    const s = server();
    s.steps((t) => s.finish(t, "ok"), (t) => s.finish(t, "ok"));
    await collect(s.service.stream(request([ask("one")])));
    s.service.releaseConversation("chat-1");
    await vi.waitFor(() => expect(s.calls("thread/unsubscribe")).toHaveLength(1));
    await collect(s.service.stream(request([ask("one"), { role: "assistant", content: [{ type: "text", text: "ok" }] }, ask("two")])));
    expect(s.calls("thread/start")).toHaveLength(2);
  });
});
