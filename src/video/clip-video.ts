/* Cuts parts out of video files: one part, several to a file each, or several joined into one. Also
 * a still or the sound of a part. */
import * as fs from "node:fs";
import * as path from "node:path";
import type { BrowserRunner } from "../chromium-runner.js";
import { lookAtPictures } from "../preview-capture.js";
import type { VideoFacts } from "../shared/preview-tools.js";
import { wavFile } from "../shared/sound-analysis.js";
import { withVideos, type OpenVideos } from "./video-files.js";

export const CLIP_FORMATS = ["mp4", "webm", "png", "jpg", "wav"] as const;
type ClipFormat = (typeof CLIP_FORMATS)[number];

/** In a path, stands for the name of each part, so that every one gets its own file. */
export const EACH_PART = "{name}";
export const MAX_PARTS = 40;
/** Twenty minutes at 30 frames per second. */
const MAX_FRAMES = 36_000;

/** Seconds, `1:23.5`, or how far through (`50%`). */
export type ClipTime = number | string;
export interface ClipPartRequest { file: string; from?: ClipTime; to?: ClipTime; name?: string }

export interface ClipVideoRequest {
  /** Absolute path to write. With {@link EACH_PART} in it, one file per part; otherwise the parts are joined. */
  output: string;
  parts: ClipPartRequest[];
  width?: number;
  height?: number;
  fps?: number;
  mute?: boolean;
  /** For a copy shown in VS Code, which nobody looks at the ends of: see playable.ts. */
  rawSound?: boolean;
  /** When the size asked for has another shape than the video: bars at its sides, or its edges cut off. */
  fit?: "contain" | "cover";
}

export interface ClipFile { file: string; name?: string; bytes: number; from: number; to: number; seconds: number }
export type ClipVideoResult =
  | { ok: false; error: string }
  | { ok: true; files: ClipFile[]; width: number; height: number; fps?: number; sound?: boolean; source: VideoFacts; dataUrl?: string };

export function clipFormat(file: string): ClipFormat | undefined {
  const extension = path.extname(file).slice(1).toLowerCase();
  return extension === "jpeg" ? "jpg" : CLIP_FORMATS.find((format) => format === extension);
}

/** A time as it was written, in seconds. */
export function clipSeconds(time: ClipTime, duration: number): number | undefined {
  if (typeof time === "number") return Number.isFinite(time) && time >= 0 ? time : undefined;
  const text = time.trim();
  const share = /^(\d+(?:\.\d+)?)\s*%$/.exec(text);
  if (share) return (Math.min(100, Number(share[1])) / 100) * duration;
  const clock = /^(?:(\d+):)?(?:(\d+):)?(\d+(?:\.\d+)?)\s*s?$/.exec(text);
  if (!clock) return undefined;
  const [, a, b, seconds] = clock;
  return b === undefined ? Number(a ?? 0) * 60 + Number(seconds) : Number(a) * 3_600 + Number(b) * 60 + Number(seconds);
}

const fileSafe = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60);
const round = (value: number): number => Number(value.toFixed(3));

interface Part { file: number; from: number; to: number; name: string; facts: VideoFacts }

/** Which seconds of which file each part is, or why one of them is nothing. */
function readParts(request: ClipVideoRequest, files: readonly string[], facts: readonly VideoFacts[], still: boolean): Part[] | string {
  const parts: Part[] = [];
  const taken = new Set<string>();
  for (const [index, part] of request.parts.entries()) {
    const file = files.indexOf(part.file);
    const about = facts[file]!;
    const from = part.from === undefined ? 0 : clipSeconds(part.from, about.duration);
    const to = part.to === undefined ? about.duration : clipSeconds(part.to, about.duration);
    const where = request.parts.length > 1 ? `Part ${index + 1}: ` : "";
    if (from === undefined || to === undefined) return `${where}"${String(from === undefined ? part.from : part.to)}" is not a time. Give seconds (83.5), minutes and seconds ("1:23.5"), or a share ("50%").`;
    if (from >= about.duration) return `${where}it begins at ${round(from)} s, and the video ends at ${about.duration} s.`;
    if (!still && to <= from) return `${where}it ends at ${round(to)} s, which is not after ${round(from)} s where it begins.`;
    let name = fileSafe(part.name ?? "") || `part-${String(index + 1).padStart(2, "0")}`;
    while (taken.has(name)) name += "-2";
    taken.add(name);
    parts.push({ file, from: round(from), to: round(Math.min(to, about.duration)), name, facts: about });
  }
  return parts;
}

/** The first and last picture of each part, so whoever asked can see it was cut where they meant. */
async function showCuts(videos: OpenVideos, parts: readonly Part[]): Promise<string | undefined> {
  const shots = [];
  for (const part of parts.slice(0, 6)) {
    const last = Math.max(part.from, part.to - 1 / Math.max(1, part.facts.fps));
    const [first, end] = await videos.frames(part.file, [part.from, last], 640);
    shots.push({ time: part.from, shot: `${parts.length > 1 ? `${part.name} ` : ""}first frame`, url: first! }, { time: round(last), shot: "last frame", url: end! });
  }
  return shots.length ? (await lookAtPictures(videos.document, shots, 520)).dataUrl : undefined;
}

export async function clipVideo(runner: BrowserRunner, request: ClipVideoRequest, options: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}): Promise<ClipVideoResult> {
  const format = clipFormat(request.output);
  if (!format) return { ok: false, error: `Give the output one of these endings: ${CLIP_FORMATS.map((name) => `.${name}`).join(", ")}.` };
  if (!runner.withDocument) return { ok: false, error: "Cutting a video needs a local browser." };
  if (!request.parts.length) return { ok: false, error: "Say which part to keep, with `from` and `to`." };
  if (request.parts.length > MAX_PARTS) return { ok: false, error: `One call cuts at most ${MAX_PARTS} parts.` };
  const files = [...new Set(request.parts.map((part) => part.file))];
  const missing = files.find((file) => !fs.existsSync(file));
  if (missing) return { ok: false, error: `"${path.basename(missing)}" does not exist.` };
  if (files.some((file) => path.resolve(file) === path.resolve(request.output))) return { ok: false, error: "The output is the video being cut. Give it another name." };
  const still = format === "png" || format === "jpg";
  const each = path.basename(request.output).includes(EACH_PART);
  if (still && !each && request.parts.length > 1) return { ok: false, error: `Several stills need a file each: put ${EACH_PART} in the output's name.` };

  try {
    return await withVideos(runner, files, options.signal, async (videos): Promise<ClipVideoResult> => {
      const facts = await Promise.all(files.map((_, index) => videos.facts(index)));
      const parts = readParts(request, files, facts, still);
      if (typeof parts === "string") return { ok: false, error: parts };
      const fps = request.fps ?? facts[0]!.fps;
      const frames = parts.reduce((sum, part) => sum + (part.to - part.from) * fps, 0);
      if (!still && format !== "wav" && frames > MAX_FRAMES) return { ok: false, error: `That is ${Math.round(frames).toLocaleString("en-US")} frames; one call writes at most ${MAX_FRAMES.toLocaleString("en-US")}. Lower \`fps\`, or cut it in several calls.` };

      const save = async (contents: Uint8Array, list: readonly Part[]): Promise<ClipFile> => {
        const [first, last] = [list[0]!, list.at(-1)!];
        const file = each ? path.join(path.dirname(request.output), path.basename(request.output).replaceAll(EACH_PART, first.name)) : request.output;
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, contents);
        return { file, ...(each ? { name: first.name } : {}), bytes: contents.byteLength, from: first.from, to: still ? first.from : last.to, seconds: still ? 0 : round(list.reduce((sum, part) => sum + part.to - part.from, 0)) };
      };

      const saved: ClipFile[] = [];
      const groups = each ? parts.map((part) => [part]) : [parts];
      let made = { width: facts[0]!.width, height: facts[0]!.height, fps: undefined as number | undefined, sound: undefined as boolean | undefined };
      for (const [index, group] of groups.entries()) {
        options.onProgress?.(index, groups.length);
        if (still) {
          const [picture] = await videos.frames(group[0]!.file, [group[0]!.from], request.width ?? group[0]!.facts.width);
          saved.push(await save(await pictureAs(videos, picture!, format), group));
        } else if (format === "wav") {
          const pieces: Buffer[] = [];
          let rate = 48_000, channels = 2;
          for (const part of group) {
            const pcm = await videos.sound(part.file);
            if (!pcm) return { ok: false, error: "This video has no sound." };
            ({ sampleRate: rate, channels } = pcm);
            const samples = Buffer.from(pcm.data, "base64");
            pieces.push(samples.subarray(Math.round(part.from * rate) * channels * 2, Math.round(part.to * rate) * channels * 2));
          }
          saved.push(await save(wavFile(Buffer.concat(pieces), channels, rate), group));
          made.sound = true;
        } else {
          const { contents, width, height, fps: rate, sound } = await videos.cut({
            parts: group.map(({ file, from, to }) => ({ file, from, to })), format,
            ...(request.width ? { width: request.width } : {}), ...(request.height ? { height: request.height } : {}), ...(request.fps ? { fps: request.fps } : {}), mute: request.mute === true, ...(request.rawSound ? { rawSound: true } : {}), ...(request.fit ? { fit: request.fit } : {}),
          });
          made = { width, height, fps: rate, sound };
          saved.push(await save(contents, group));
        }
      }
      options.onProgress?.(groups.length, groups.length);
      const dataUrl = still || format === "wav" || request.rawSound ? undefined : await showCuts(videos, parts);
      return { ok: true, files: saved, width: made.width, height: made.height, ...(made.fps ? { fps: made.fps } : {}), ...(made.sound === undefined ? {} : { sound: made.sound }), source: facts[0]!, ...(dataUrl ? { dataUrl } : {}) };
    });
  } catch (error) {
    return { ok: false, error: options.signal?.aborted ? "Cancelled." : (error instanceof Error ? error.message : String(error)).replace(/^page\.evaluate: (?:Error: )?/, "").split("\n")[0]! };
  }
}

/** Frames arrive as JPEG; a .png is written by the page, which can encode one. */
async function pictureAs(videos: OpenVideos, jpeg: string, format: "png" | "jpg"): Promise<Buffer> {
  const url = format === "jpg" ? jpeg : await videos.document.evaluate(`new Promise(function (done, failed) { var image = new Image(); image.onload = function () { var canvas = document.createElement("canvas"); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight; canvas.getContext("2d").drawImage(image, 0, 0); done(canvas.toDataURL("image/png")); }; image.onerror = failed; image.src = ${JSON.stringify(jpeg)}; })`) as string;
  return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
}
