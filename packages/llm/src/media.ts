/**
 * Sound and video in a conversation: which of it a provider's API takes, and what the model is told
 * in place of the rest.
 *
 * Support has two halves. A model either hears or it does not, which its catalog row says; and an
 * API takes some file formats and not others, which its wire format says. A clip that fails either
 * test turns into a line of text naming it. It is never dropped in silence, because a model that is
 * not told would answer as though nothing had been attached, and never sent anyway, because one
 * block a provider does not know fails the whole request.
 */
import { normalizeBedrockApi } from "./bedrock-config.js";
import type { AgentMessage, AudioBlock, ContentBlock, ProviderName, VideoBlock } from "./types.js";

/** What a model takes in besides text and pictures. */
export interface MediaSupport { audio?: boolean; video?: boolean }

/** The file formats one API accepts, by the short names in {@link mediaFormat}. */
export interface MediaFormats { audio?: ReadonlySet<string>; video?: ReadonlySet<string> }

const FORMAT_BY_SUBTYPE: Record<"audio" | "video", Record<string, string>> = {
  audio: {
    mpeg: "mp3", mp3: "mp3", mpeg3: "mp3", wav: "wav", "x-wav": "wav", wave: "wav", "vnd.wave": "wav",
    mp4: "m4a", m4a: "m4a", "x-m4a": "m4a", aac: "aac", "x-aac": "aac", ogg: "ogg", opus: "opus",
    flac: "flac", "x-flac": "flac", aiff: "aiff", "x-aiff": "aiff", webm: "webm",
  },
  video: {
    mp4: "mp4", "x-m4v": "mp4", quicktime: "mov", mov: "mov", webm: "webm", mpeg: "mpeg", "x-matroska": "mkv",
  },
};

/** The short name APIs use for a clip's format ("mp3", "mov"), or undefined for one no API lists. */
export function mediaFormat(kind: "audio" | "video", mediaType: string): string | undefined {
  const subtype = mediaType.toLowerCase().split(";")[0]!.trim().split("/")[1] ?? "";
  return FORMAT_BY_SUBTYPE[kind][subtype];
}

/** Chat Completions through OpenRouter, which passes the clip to whichever model is behind it. */
export const OPENROUTER_MEDIA: MediaFormats = {
  audio: new Set(["wav", "mp3", "aiff", "aac", "ogg", "flac", "m4a"]),
  video: new Set(["mp4", "mpeg", "mov", "webm"]),
};
/** OpenAI's Chat Completions, and Codex. Sound only. */
export const OPENAI_MEDIA: MediaFormats = { audio: new Set(["wav", "mp3"]) };
/** OpenAI's Responses API. */
export const OPENAI_RESPONSES_MEDIA: MediaFormats = { audio: new Set(["wav", "mp3", "m4a", "webm", "ogg"]) };
/** Google's own API. */
export const GEMINI_MEDIA: MediaFormats = {
  audio: new Set(["mp3", "wav", "aiff", "aac", "ogg", "flac", "m4a", "opus", "webm"]),
  video: new Set(["mp4", "mpeg", "mov", "webm"]),
};
export const BEDROCK_MEDIA: MediaFormats = {
  audio: new Set(["mp3", "opus", "wav", "aac", "flac", "ogg", "m4a", "webm"]),
  video: new Set(["mp4", "mov", "mkv", "webm", "mpeg"]),
};

/** What a provider's route can carry. `bedrockApi` tells Converse from Mantle, which speaks
 *  Anthropic's format and so takes pictures only, like Anthropic itself. `responses` is for a
 *  model OpenAI serves on its Responses API, which takes more kinds of sound file. */
export function mediaFormatsFor(provider: ProviderName, bedrockApi?: string, responses = false): MediaFormats {
  switch (provider) {
    case "openrouter": return OPENROUTER_MEDIA;
    case "openai": return responses ? OPENAI_RESPONSES_MEDIA : OPENAI_MEDIA;
    case "gemini": return GEMINI_MEDIA;
    case "bedrock": return normalizeBedrockApi(bedrockApi) === "mantle" ? {} : BEDROCK_MEDIA;
    default: return {};
  }
}

export function isTimedMedia(block: ContentBlock): block is AudioBlock | VideoBlock {
  return block.type === "audio" || block.type === "video";
}

function describe(block: AudioBlock | VideoBlock): string {
  const kind = block.type === "audio" ? "Audio" : "Video";
  return block.name ? `${kind} "${block.name}"` : `${kind} clip`;
}

function replaceMedia(messages: AgentMessage[], problem: (block: AudioBlock | VideoBlock) => string | undefined): AgentMessage[] {
  let changed = false;
  const out = messages.map((message) => {
    if (typeof message.content === "string" || !message.content.some((block) => isTimedMedia(block) && problem(block))) return message;
    changed = true;
    return {
      ...message,
      content: message.content.map((block): ContentBlock => {
        const reason = isTimedMedia(block) ? problem(block) : undefined;
        return reason ? { type: "text", text: `[${describe(block as AudioBlock | VideoBlock)} is not included: ${reason}.]` } : block;
      }),
    };
  });
  return changed ? out : messages;
}

/** The conversation as a model with this support can take it. The same array when nothing changes. */
export function forModelMedia(messages: AgentMessage[], support: MediaSupport): AgentMessage[] {
  return replaceMedia(messages, (block) => support[block.type] ? undefined : `this model does not take ${block.type}`);
}

/** The conversation as an API with these formats can carry it. The same array when nothing changes. */
export function forWireMedia(messages: AgentMessage[], formats: MediaFormats): AgentMessage[] {
  return replaceMedia(messages, (block) => {
    const accepted = formats[block.type];
    if (!accepted) return `this provider's API carries no ${block.type}`;
    return accepted.has(mediaFormat(block.type, block.source.media_type) ?? "")
      ? undefined
      : `this provider does not take ${block.source.media_type}`;
  });
}

/** Seconds a clip of this size runs for, near enough to budget with. */
function roughSeconds(block: AudioBlock | VideoBlock): number {
  const bytes = block.source.data.length * 0.75;
  if (block.type === "video") return bytes / 250_000;
  const uncompressed = ["wav", "aiff"].includes(mediaFormat("audio", block.source.media_type) ?? "");
  return bytes / (uncompressed ? 100_000 : 16_000);
}

/** Rough token cost of a clip. Models bill by its length (Gemini: 32 a second for sound, about 290
 *  for video with its sound), never by the size of the file, which is what its base64 would say. */
export function estimateMediaTokens(block: AudioBlock | VideoBlock): number {
  return Math.ceil(roughSeconds(block) * (block.type === "video" ? 290 : 32));
}
