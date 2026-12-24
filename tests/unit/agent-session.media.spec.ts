import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioBlock, MediaSupport, ToolUseBlock } from "@blacksite-agent/llm";
import { AgentSession, type AgentEvent, type AgentSessionOptions } from "../../src/agent-session.js";
import { persistedStub, restorePersistedMedia, stripMediaForPersistence } from "../../src/agent/transcript-hygiene.js";
import { ScriptedProviderSession, type ScriptedTurnFactory } from "./helpers/scripted-provider-session.js";
import { buildMcpToolCatalog } from "../../src/mcp-tool-catalog.js";

/* What happens to sound between the user, the tools and the model. */

const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
const base64 = (value: string): string => Buffer.from(value).toString("base64");
const door: AudioBlock = { type: "audio", name: "door.wav", source: { type: "base64", media_type: "audio/wav", data: base64("door") } };
const generate: ToolUseBlock = { type: "tool_use", id: "m1", name: "mcp__sfx__make_sound", input: {} };
const catalog = buildMcpToolCatalog([{ serverId: "sfx", serverName: "sfx", tool: { name: "make_sound" } }]);

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "bls-media-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function setup(factory: ScriptedTurnFactory, support: MediaSupport, result: unknown = { ok: true }, options: Partial<AgentSessionOptions> = {}) {
  const scripted = new ScriptedProviderSession(factory);
  const values = new Map<string, unknown>();
  const session = new AgentSession({
    apiKey: "key", model: "a-model", systemPrompt: "test", workspaceRoot: root, provider: "openrouter", maxIterations: 8, checkpointingEnabled: false, contextLength: 200_000,
    runtime: { handleMessage: vi.fn(async () => ({ result })) } as never, approvalProvider: (async () => "allow") as never,
    mcpServerProvider: (async () => ({ ok: true, server: { id: "sfx" }, toolSchema: () => ({ type: "object", properties: {} }), autoApproval: () => "always" })) as never,
    mcpToolCatalog: (() => catalog) as never,
    context: { workspaceState: { get: (key: string, fallback?: unknown) => values.get(key) ?? fallback, update: async (key: string, value: unknown) => { values.set(key, value); } } } as never,
    memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
    providerTurnSessionFactory: () => scripted,
    mediaSupport: () => support,
    ...options,
  });
  return { session, scripted };
}

async function run(session: AgentSession, ...args: Parameters<AgentSession["send"]>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of session.send(...args)) events.push(event);
  return events;
}

const done: ScriptedTurnFactory = () => ({ text: "ok", stopReason: "end_turn", usage });

describe("clips in a conversation", () => {
  it("plays the user's clips to a model that hears, and only the formats its provider carries", async () => {
    const flac: AudioBlock = { ...door, name: "a.wma", source: { ...door.source, media_type: "audio/x-ms-wma" } };
    const { session, scripted } = setup(done, { audio: true });
    await run(session, "which?", { media: [door, flac] });
    expect(scripted.media).toEqual([door]);
  });

  it("keeps them from one that does not", async () => {
    const { session, scripted } = setup(done, {});
    await run(session, "which?", { media: [door] });
    expect(scripted.media).toEqual([]);
    expect(session.takes("audio", "audio/wav")).toBe(false);
  });

  it("does not offer a route sound it cannot carry, whatever the model could make of it", () => {
    expect(setup(done, { audio: true, video: true }, undefined, { provider: "anthropic" }).session.takes("audio", "audio/wav")).toBe(false);
    expect(setup(done, { audio: true, video: true }, undefined, { provider: "openai" }).session.takes("video", "video/mp4")).toBe(false);
    expect(setup(done, { audio: true, video: true }).session.takes("video", "video/mp4")).toBe(true);
  });
});

describe("files a tool hands back", () => {
  const twoTurns: ScriptedTurnFactory = ({ turnIndex }) => (turnIndex === 0 ? { toolCalls: [generate], stopReason: "tool_use", usage } : { text: "done", stopReason: "end_turn", usage });
  const result = { ok: true, content: [{ type: "text", text: "made it" }], files: [{ mimeType: "audio/mpeg", data: base64("boom") }, { mimeType: "model/gltf-binary", data: base64("glTF") }] };

  it("are saved where a preview can use them, and a sound is played to a model that hears", async () => {
    const { session, scripted } = setup(twoTurns, { audio: true }, result);
    const events = await run(session, "make a boom");
    const told = JSON.parse(scripted.toolResults[0]![0]!.content) as { savedFiles: Array<{ path: string; mimeType: string; bytes: number }> };
    expect(told.savedFiles.map((file) => path.extname(file.path))).toEqual([".mp3", ".glb"]);
    expect(fs.readFileSync(path.join(root, told.savedFiles[0]!.path), "utf8")).toBe("boom");
    expect(scripted.media).toMatchObject([{ type: "audio", source: { media_type: "audio/mpeg", data: base64("boom") } }]);
    expect(JSON.stringify(events)).not.toContain(base64("glTF"));
  });

  it("are never written over one another", async () => {
    for (let i = 0; i < 2; i++) await run(setup(twoTurns, {}, result).session, "make a boom");
    expect(fs.readdirSync(path.join(root, ".blacksite/scratch/received"))).toHaveLength(4);
  });
});

describe("saving a conversation", () => {
  it("leaves clips out of the store and puts them back from the live transcript", () => {
    const live = [{ role: "user" as const, content: [{ type: "text" as const, text: "which?" }, door] }];
    const stored = stripMediaForPersistence(live);
    expect(stored[0]!.content).toEqual([{ type: "text", text: "which?" }, { type: "text", text: persistedStub("audio") }]);
    expect(restorePersistedMedia(stored, live)).toEqual(live);
  });
});
