import { describe, expect, it } from "vitest";
import {
  bedrockModelsToModelInfo, estimateMediaTokens, forModelMedia, forWireMedia, getMediaSupport, getModelPricing, mapOpenRouterModelEntry, mediaFormat, mediaFormatsFor,
  modelFamilySupportsVision, normalizeForProvider, OPENAI_MEDIA, OPENROUTER_MEDIA, toBedrockMessages, toOpenAIMessages, toResponsesInputItems,
  type AgentMessage, type AudioBlock, type VideoBlock,
} from "@blacksite-agent/llm";

/* Sound and video reach a model only when it takes them and the API in between can carry the file.
   Anything else has to be said in words: a dropped clip reads as "nothing was attached", and one
   the API does not know fails the whole request. */

const door: AudioBlock = { type: "audio", name: "door.wav", source: { type: "base64", media_type: "audio/wav", data: "AAAA" } };
const rain: AudioBlock = { type: "audio", name: "rain.mp3", source: { type: "base64", media_type: "audio/mpeg", data: "BBBB" } };
const walk: VideoBlock = { type: "video", name: "walk.mov", source: { type: "base64", media_type: "video/quicktime", data: "CCCC" } };
const ask = (...content: Array<AudioBlock | VideoBlock>): AgentMessage[] => [{ role: "user", content: [{ type: "text", text: "Which fits?" }, ...content] }];

describe("clips on the wire", () => {
  it("sends several clips to OpenRouter, each under its own name", () => {
    const [, message] = toOpenAIMessages(normalizeForProvider(ask(door, rain, walk), OPENROUTER_MEDIA), "sys");
    expect(message!.content).toEqual([
      { type: "text", text: "door.wav:" },
      { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } },
      { type: "text", text: "rain.mp3:" },
      { type: "input_audio", input_audio: { data: "BBBB", format: "mp3" } },
      { type: "text", text: "walk.mov:" },
      { type: "video_url", video_url: { url: "data:video/quicktime;base64,CCCC" } },
      { type: "text", text: "Which fits?" },
    ]);
  });

  it("sends sound to OpenAI's Responses API and says that a video was left out", () => {
    const [message] = toResponsesInputItems(normalizeForProvider(ask(door, walk), OPENAI_MEDIA));
    expect(message!["content"]).toEqual([
      { type: "input_text", text: "door.wav:" },
      { type: "input_audio", audio_url: "data:audio/wav;base64,AAAA" },
      { type: "input_text", text: 'Which fits?\n[Video "walk.mov" is not included: this provider\'s API carries no video.]' },
    ]);
  });

  it("sends both to Bedrock Converse", () => {
    expect(toBedrockMessages(normalizeForProvider(ask(rain, walk), mediaFormatsFor("bedrock")))[0]!.content).toEqual([
      { text: "Which fits?" },
      { text: "rain.mp3:" },
      { audio: { format: "mp3", source: { bytes: "BBBB" } } },
      { text: "walk.mov:" },
      { video: { format: "mov", source: { bytes: "CCCC" } } },
    ]);
  });

  it("puts a note in place of a clip on every route that carries none", () => {
    for (const formats of [mediaFormatsFor("anthropic"), mediaFormatsFor("bedrock", "mantle")]) {
      const [message] = normalizeForProvider(ask(door), formats);
      expect(message!.content).toEqual([{ type: "text", text: "Which fits?" }, { type: "text", text: '[Audio "door.wav" is not included: this provider\'s API carries no audio.]' }]);
    }
  });

  it("names a format the API does not take", () => {
    const flac: AudioBlock = { ...door, name: "a.flac", source: { ...door.source, media_type: "audio/flac" } };
    expect(JSON.stringify(forWireMedia(ask(flac), OPENAI_MEDIA))).toContain('a.flac\\" is not included: this provider does not take audio/flac');
    expect(forWireMedia(ask(flac), OPENROUTER_MEDIA)).toEqual(ask(flac));
  });

  it("keeps a tool's sound out of the tool message", () => {
    const history: AgentMessage[] = [
      { role: "user", content: "draw it" },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "ui_preview_render", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "{}" }, door] },
    ];
    const out = toOpenAIMessages(normalizeForProvider(history, OPENROUTER_MEDIA), "sys");
    expect(out.at(-2)).toEqual({ role: "tool", content: "{}", tool_call_id: "c1" });
    expect(out.at(-1)).toMatchObject({ role: "user", content: [{ type: "text" }, { type: "input_audio" }] });
  });
});

describe("which models take what", () => {
  it("leaves out what the model cannot take, and returns the same array when that is nothing", () => {
    const history = ask(door, walk);
    expect(forModelMedia(history, { audio: true, video: true })).toBe(history);
    expect(JSON.stringify(forModelMedia(history, { audio: true }))).toContain("this model does not take video");
  });

  it("reads it from the live catalogs", () => {
    const entry = { id: "google/gemini-4-carbon", architecture: { input_modalities: ["text", "image", "audio", "video"] } };
    expect(mapOpenRouterModelEntry(entry)).toMatchObject({ supportsAudio: true, supportsVideo: true });
    expect(mapOpenRouterModelEntry({ ...entry, architecture: { input_modalities: ["text"] } })).toMatchObject({ supportsAudio: false, supportsVideo: false });
    const listed = { id: "amazon.nova-2-omni-v1:0", label: "Nova 2 Omni", providerName: "Amazon", source: "foundation_model" as const, modalities: ["TEXT"], inputModalities: ["TEXT", "AUDIO", "VIDEO"], inferenceTypes: [], customizationsSupported: [] };
    expect(bedrockModelsToModelInfo([listed])[0]).toMatchObject({ supportsAudio: true, supportsVideo: true });
  });

  it("falls back to the family, and never past what the provider's API can carry", () => {
    expect(getMediaSupport("openrouter", "google/gemini-3.8-flash")).toEqual({ audio: true, video: true });
    expect(getMediaSupport("openai", "gpt-6.3-astra")).toEqual({ audio: true, video: false });
    expect(getMediaSupport("openai", "gpt-6.2-sol")).toEqual({ audio: false, video: false });
    expect(getMediaSupport("openai", "gpt-4o")).toEqual({ audio: false, video: false });
    expect(getMediaSupport("anthropic", "claude-opus-5-6")).toEqual({ audio: false, video: false });
    expect(getMediaSupport("bedrock", "us.amazon.nova-pro-v1:0")).toEqual({ audio: false, video: true });
  });

  it("knows the GPT-6 family", () => {
    expect(modelFamilySupportsVision("gpt-6.2-sol")).toBe(true);
    expect(modelFamilySupportsVision("openai/gpt-6.2-cyber")).toBe(false);
    expect(getModelPricing("openai", "gpt-6.3-astra")).toMatchObject({
      inputPricePerM: 8, outputPricePerM: 40, cacheReadPricePerM: 0.4, cacheWritePricePerM: 10,
      longContextPricing: { aboveInputTokens: 272_000, inputPricePerM: 16, outputPricePerM: 60, cacheReadPricePerM: 0.8, cacheWritePricePerM: 20 },
    });
    expect(getModelPricing("openai", "gpt-6-luna")).toMatchObject({ inputPricePerM: 0.1, outputPricePerM: 0.5 });
  });
});

describe("clip facts", () => {
  it("knows formats by their many media types", () => {
    expect(["audio/mpeg", "audio/x-wav", "audio/mp4", "audio/ogg; codecs=opus", "audio/x-ms-wma"].map((type) => mediaFormat("audio", type))).toEqual(["mp3", "wav", "m4a", "ogg", undefined]);
  });

  it("budgets a clip by how long it runs, not by the size of its base64", () => {
    const minute = (media_type: string, bytes: number): AudioBlock => ({ type: "audio", source: { type: "base64", media_type, data: "A".repeat(Math.round(bytes / 0.75)) } });
    expect(estimateMediaTokens(minute("audio/mpeg", 60 * 16_000))).toBeCloseTo(1920, -2);
    expect(estimateMediaTokens(minute("audio/wav", 60 * 100_000))).toBeCloseTo(1920, -2);
  });
});
