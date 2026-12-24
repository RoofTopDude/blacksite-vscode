import { describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentEvent } from "../../src/agent-session.js";
import { hasCheckpoint, loadCheckpoint } from "../../src/checkpoint.js";
import type { ToolUseBlock } from "@blacksite-agent/llm";
import { ScriptedProviderSession } from "./helpers/scripted-provider-session.js";

/* The host saves the conversation when it sees turn_complete, before the webview draws the final
   reply. The checkpoint must still exist at that moment, or a window that dies drawing the reply
   leaves nothing to restore the turn from. */

function createFakeContext() {
  const store = new Map<string, unknown>();
  return {
    workspaceState: {
      get: <T>(key: string, defaultValue?: T): T | undefined => (store.has(key) ? (store.get(key) as T) : defaultValue),
      update: async (key: string, value: unknown): Promise<void> => {
        if (value === undefined) store.delete(key);
        else store.set(key, value);
      },
    },
  } as Parameters<typeof loadCheckpoint>[0];
}

function createSession(scripted: ScriptedProviderSession) {
  const context = createFakeContext();
  const session = new AgentSession({
    apiKey: "test-key",
    model: "claude-sonnet-4-6",
    systemPrompt: "Test system prompt",
    workspaceRoot: "C:/workspace",
    runtime: { handleMessage: vi.fn(async () => ({ result: { ok: true, entries: [] } })) } as unknown as ConstructorParameters<typeof AgentSession>[0]["runtime"],
    context: context as ConstructorParameters<typeof AgentSession>[0]["context"],
    provider: "anthropic",
    maxIterations: 10,
    checkpointingEnabled: true,
    memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
    providerTurnSessionFactory: () => scripted,
  });
  return { session, context };
}

const usage = { inputTokens: 40, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 };
const memoryRead = (id: string): ToolUseBlock => ({ type: "tool_use", id, name: "memory_read", input: {} });

describe("checkpoint hand-off at the end of a turn", () => {
  it("keeps the checkpoint until turn_complete has been handled, then clears it", async () => {
    const scripted = new ScriptedProviderSession(({ turnIndex }) => turnIndex === 0
      ? { toolCalls: [memoryRead("t0")], stopReason: "tool_use", usage }
      : { text: "The final reply.", stopReason: "end_turn", usage });
    const { session, context } = createSession(scripted);

    let presentAtTurnComplete: boolean | undefined;
    for await (const event of session.send("go") as AsyncGenerator<AgentEvent>) {
      if (event.type === "turn_complete") presentAtTurnComplete = hasCheckpoint(context);
    }

    expect(presentAtTurnComplete).toBe(true);
    expect(hasCheckpoint(context)).toBe(false);
  });

  it("still clears it when the consumer stops at turn_complete", async () => {
    const scripted = new ScriptedProviderSession(({ turnIndex }) => turnIndex === 0
      ? { toolCalls: [memoryRead("t0")], stopReason: "tool_use", usage }
      : { text: "Done.", stopReason: "end_turn", usage });
    const { session, context } = createSession(scripted);

    for await (const event of session.send("go") as AsyncGenerator<AgentEvent>) {
      if (event.type === "turn_complete") break;
    }

    expect(hasCheckpoint(context)).toBe(false);
  });
});
