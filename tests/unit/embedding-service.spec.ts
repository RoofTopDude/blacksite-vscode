import { afterEach, describe, expect, it, vi } from "vitest";
import { EmbeddingService } from "../../src/embedding-service.js";

// No API key is ever returned, so every embed() call falls through to the local
// sparse fallback — deterministic and network-free, which is all this cache-key
// regression needs.
function offlineService(): EmbeddingService {
  return new EmbeddingService("anthropic", async () => undefined);
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("Gemini embeddings", () => {
  const reply = () => new Response(JSON.stringify({ embedding: { values: [0.1, 0.2] } }));

  it("tells a question from what it is looked up in, and keeps the key out of the address", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => reply());
    vi.stubGlobal("fetch", fetch);
    const service = new EmbeddingService("gemini", async (name) => (name === "gemini" ? "test-key" : undefined));
    expect(await service.embed("retry logic", "query")).toEqual([0.1, 0.2]);
    await service.embed("retry logic", "document");
    await service.embed("retry logic");
    expect(fetch.mock.calls[0]![0]).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent");
    expect(fetch.mock.calls[0]![1].headers).toMatchObject({ "x-goog-api-key": "test-key" });
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
    expect(bodies[0]).toMatchObject({ model: "models/gemini-embedding-2", output_dimensionality: 768 });
    expect(bodies.map((body) => body.content.parts[0].text)).toEqual(["task: search result | query: retry logic", "title: none | text: retry logic", "retry logic"]);
  });

  it("works offline without a key, and borrows nobody else's", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const asked: string[] = [];
    const service = new EmbeddingService("gemini", async (name) => { asked.push(name); return name === "openai" ? "someone-elses" : undefined; });
    expect((await service.embed("text")).length).toBeGreaterThan(0);
    expect(asked).toEqual(["gemini"]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("a chat provider without embeddings of its own", () => {
  it("borrows an OpenAI key, and never sends it the chat's", async () => {
    const asked: string[] = [];
    const service = new EmbeddingService("anthropic", async (name) => { asked.push(name); return undefined; });
    expect(service.isApiAvailable).toBe(false);
    await service.embed("text");
    expect(asked).toEqual(["openai", "openrouter"]);
  });
});

describe("EmbeddingService cache key", () => {
  it("does not collide two different texts that share the same first 256 characters", async () => {
    const service = offlineService();
    const prefix = "x".repeat(256);
    const a = await service.embed(`${prefix} alpha unique suffix one`);
    const b = await service.embed(`${prefix} bravo unique suffix two`);
    expect(a).not.toEqual(b);
  });

  it("still serves the cached vector for a text embedded twice", async () => {
    const service = offlineService();
    const text = "some workspace text to embed";
    const first = await service.embed(text);
    const second = await service.embed(text);
    expect(second).toBe(first);
  });
});
