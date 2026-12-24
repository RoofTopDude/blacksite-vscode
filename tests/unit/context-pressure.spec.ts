import { describe, expect, it, vi } from "vitest";
import { ContextPressure, estimateContentTokens } from "../../src/context/pressure.js";
import type { ModelRequest, ModelTransport, ProviderTurnStreamEvent } from "@blacksite-agent/llm";
import { AgentSession } from "../../src/agent-session.js";

describe("ContextPressure", () => {
  it("counts what was added since the last report, and starts over at the next one", () => {
    const pressure = new ContextPressure();
    pressure.grow(500);
    expect(pressure.size).toBe(0); // nothing is known before the first report
    pressure.report(10_000);
    pressure.grow(2_000);
    expect(pressure.size).toBe(12_000);
    pressure.report(12_400);
    expect(pressure.size).toBe(12_400);
  });

  it("does not let a report about the request in flight undo what was freed during it", () => {
    const pressure = new ContextPressure();
    pressure.report(100_000);
    pressure.requestStarted();
    pressure.free(30_000);
    pressure.report(100_000); // the provider still counted the old history
    expect(pressure.size).toBe(70_000);
    pressure.requestStarted();
    pressure.report(71_000);
    expect(pressure.size).toBe(71_000);
  });

  it("calls a pass futile when it freed almost nothing, until the context has grown", () => {
    const pressure = new ContextPressure();
    pressure.report(110_000);
    pressure.passFinished(500, 100_000);
    expect(pressure.futile(100_000)).toBe(true);
    pressure.grow(11_000);
    expect(pressure.futile(100_000)).toBe(false);
    pressure.passFinished(40_000, 100_000);
    expect(pressure.futile(100_000)).toBe(false);
  });

  it("counts images flat and leaves out signatures", () => {
    expect(estimateContentTokens([{ type: "image", source: { data: "x".repeat(90_000) } }])).toBe(1_600);
    expect(estimateContentTokens([{ type: "thinking", thinking: "hm", signature: "x".repeat(90_000) }])).toBeLessThan(50);
    expect(estimateContentTokens([{ type: "tool_result", tool_use_id: "a", content: "x".repeat(3_600) }])).toBe(1_000);
  });
});

/* A run at 41% with the trigger at 40%, which is where a real session compacted sixteen times in
   twelve minutes. Scripted at the transport, so history and compaction are the real ones. `usage`
   is what the provider reports for a request of that many tokens. */
async function longRun(usage: (requestTokens: number) => number | undefined, resultChars: number, startAt = 105_478) {
  const ROUNDS = 30;
  const compress = vi.fn(async () => "summary");
  const sizes: number[] = [];
  const modelTransport: ModelTransport = {
    async *stream(req: ModelRequest): AsyncGenerator<ProviderTurnStreamEvent> {
      const size = Math.ceil((req.system.length + req.systemSummary.length + req.contextTail.length + JSON.stringify(req.messages).length + JSON.stringify(req.tools.wire).length) / 3.6);
      sizes.push(size);
      if (sizes.length <= ROUNDS) {
        yield { type: "tool_use_block", block: { type: "tool_use", id: `r${sizes.length}`, name: "file_read", input: { path: `src/f${sizes.length}.ts` } } };
        yield { type: "stop_reason", reason: "tool_use" };
      } else {
        yield { type: "text_delta", text: "done" };
        yield { type: "stop_reason", reason: "end_turn" };
      }
      const reported = usage(size);
      if (reported !== undefined) yield { type: "usage_update", inputTokens: reported, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
    },
  };
  let call = 0;
  const session = new AgentSession({
    apiKey: "k", model: "claude-sonnet-4-6", systemPrompt: "s", workspaceRoot: "C:/workspace", provider: "anthropic", modelTransport,
    runtime: { handleMessage: async () => ({ result: { ok: true, content: `${call++}`.padEnd(resultChars, "x") } }) },
    context: { workspaceState: { get: () => undefined, update: async () => undefined } },
    maxIterations: 60, checkpointingEnabled: false, contextLength: 258_400,
    memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
    compressionProvider: { compress }, compressionTriggerPct: 40, compressionKeepRecent: 10,
  } as unknown as ConstructorParameters<typeof AgentSession>[0]);
  session.restoreState({ sessionId: "s1", messages: [{ role: "user", content: "start" }, { role: "assistant", content: "ok" }], lastInputTokens: startAt, contextLength: 258_400 });
  const notices: string[] = [];
  for await (const event of session.send("go")) if (event.type === "execution_diagnostic") notices.push(event.message);
  return { passes: compress.mock.calls.length, peak: Math.max(...sizes), nothingToCompress: notices.filter((text) => /not enough history/.test(text)).length };
}

describe("compaction does not repeat itself", () => {
  it("runs once, not every few rounds, when the provider reports no usage", async () => {
    const { passes, nothingToCompress } = await longRun(() => undefined, 200);
    expect(passes).toBe(1);
    expect(nothingToCompress).toBeLessThanOrEqual(1);
  });

  it("runs once when the instructions and tools alone are over the trigger", async () => {
    const { passes, nothingToCompress } = await longRun(() => 110_000, 200);
    expect(passes).toBe(1);
    expect(nothingToCompress).toBeLessThanOrEqual(1);
  });

  it("still compacts as real history builds up, with no usage to go by", async () => {
    // 20k characters a round is about 5.5k tokens: thirty rounds would be 167k on their own.
    const { passes, peak } = await longRun(() => undefined, 20_000);
    expect(passes).toBeGreaterThan(1);
    expect(passes).toBeLessThan(12);
    expect(peak).toBeLessThan(130_000);
  });

  it("compacts at the trigger, not every round, when usage is reported normally", async () => {
    const { passes, peak } = await longRun((size) => size, 20_000, 1_000);
    expect(passes).toBeGreaterThanOrEqual(1);
    expect(passes).toBeLessThan(6);
    expect(peak).toBeLessThan(130_000);
  });
});
