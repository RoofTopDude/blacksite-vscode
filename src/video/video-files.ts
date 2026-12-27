/* Opens video files of the project in a page out of sight, to look at them or cut them.
 *
 * The page reads them in ranges from an address only it knows, so an hour of recording costs no more
 * than the parts that are looked at. They used to be folded into the preview's own source, which
 * stopped at about 12 MB and left the seeking to a <video> element. That element says it has arrived
 * before its picture has, so now and then the agent was shown the moment before the one it asked for. */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import type { BrowserRunner, DocumentPage } from "../chromium-runner.js";
import { chooseMoments, hearSound, listeningClip, lookAtPictures, type Look, type MomentRequest } from "../preview-capture.js";
import { runtimeScript } from "../preview-modules.js";
import { withToolPage } from "../loopback-page.js";
import type { PreviewTimeline } from "../shared/preview-baseline.js";
import type { ClipMade, ClipRequest, VideoFacts } from "../shared/preview-tools.js";

export const VIDEO_TYPES: Readonly<Record<string, string>> = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/mp4", ".webm": "video/webm", ".mkv": "video/x-matroska" };

const READ_PIECE = 4 * 1024 * 1024;

export interface OpenVideos {
  document: DocumentPage;
  facts(file: number): Promise<VideoFacts>;
  frames(file: number, times: number[], width: number): Promise<string[]>;
  sound(file: number): Promise<{ sampleRate: number; channels: number; data: string } | null>;
  /** Cut a file out of these; `parts` name them by their place in the list. */
  cut(request: Omit<ClipRequest, "parts"> & { parts: Array<{ file: number; from?: number; to?: number }> }): Promise<ClipMade & { contents: Buffer }>;
}

/** The finished file, a piece at a time: one evaluated value has to fit in a message. */
export async function readMadeFile(document: DocumentPage, size: number): Promise<Buffer> {
  const pieces: Buffer[] = [];
  for (let from = 0; from < size; from += READ_PIECE) pieces.push(Buffer.from(await document.call("__encode.read", { from, length: READ_PIECE }) as string, "base64"));
  return Buffer.concat(pieces);
}

export async function withVideos<T>(runner: BrowserRunner, files: readonly string[], signal: AbortSignal | undefined, use: (videos: OpenVideos) => Promise<T>): Promise<T> {
  const routes = files.map(() => `/${randomBytes(18).toString("base64url")}`);
  const served = new Map(routes.map((route, index) => [route, files[index]!]));
  return withToolPage(runner, [await runtimeScript("encode"), await runtimeScript("capture")], { files: served, signal }, (document) => {
    const call = <R>(name: string, request: unknown): Promise<R> => document.call(`__clip.${name}`, request) as Promise<R>;
    return use({
      document,
      facts: (file) => call("facts", { url: routes[file] }),
      frames: (file, times, width) => call("frames", { url: routes[file], times, width }),
      sound: (file) => call("sound", { url: routes[file] }),
      cut: async ({ parts, ...request }) => {
        const made = await call<ClipMade>("cut", { ...request, parts: parts.map(({ file, from, to }) => ({ url: routes[file], from, to })) });
        return { ...made, contents: await readMadeFile(document, made.size) };
      },
    });
  });
}

/** Look at moments of a video file, and hear it. */
export async function lookAtVideo(runner: BrowserRunner, file: string, options: { moments?: readonly MomentRequest[]; width: number; listen?: boolean; signal?: AbortSignal }): Promise<Look | { error: string }> {
  if (!fs.existsSync(file)) return { error: "The video does not exist." };
  return withVideos(runner, [file], options.signal, async (videos) => {
    const facts = await videos.facts(0);
    const timeline: PreviewTimeline = {
      kind: "scene", duration: facts.duration, fps: Math.max(1, Math.round(facts.fps)), aspect: facts.width / facts.height, shots: [],
      sound: !!facts.audio, tracks: facts.audio ? [{ name: "Sound", at: 0 }] : [],
    };
    const chosen = chooseMoments(timeline, options.moments);
    if ("error" in chosen) return chosen;
    const pictures = await videos.frames(0, chosen.map(({ time }) => time), Math.max(options.width, 640));
    const pcm = facts.audio ? await videos.sound(0) : null;
    const heard = pcm ? await hearSound(videos.document, { pcm: pcm.data, sampleRate: pcm.sampleRate, channels: pcm.channels }, "Sound") : undefined;
    const seen = await lookAtPictures(videos.document, chosen.map((moment, index) => ({ ...moment, url: pictures[index]! })), options.width, heard?.picture);
    return {
      ...seen, timeline, facts,
      ...(heard ? { sound: heard.facts } : {}),
      ...(pcm && options.listen ? { clips: [listeningClip(pcm, "Sound")] } : {}),
      findings: [...seen.findings, ...(heard?.facts.problems ?? [])],
    };
  });
}
