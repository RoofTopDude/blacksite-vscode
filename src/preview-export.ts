/**
 * Saves a preview to files: a video with its soundtrack, a still, the sound or any one of its
 * tracks, or the 3D models in it.
 *
 * What was agreed on a card is then something the project can use, drawn from the same source at
 * full size. Every frame is asked for by its time and drawn before the next one is, so a scene too
 * heavy to play smoothly still comes out smooth; it only takes longer.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { BrowserRunner, DocumentPage } from "./chromium-runner.js";
import { withToolPage } from "./loopback-page.js";
import { chooseMoments, openStage, resizeStage, seekStage, shown, stageSound, type MomentRequest } from "./preview-capture.js";
import { runtimeScript } from "./preview-modules.js";
import { withPreview, type BuiltPreview, type PreviewOpenOptions } from "./preview-render.js";
import type { PreviewTimeline } from "./shared/preview-baseline.js";
import type { PreviewDirection } from "./shared/preview-direction.js";
import type { EncodeApi, VideoRequest } from "./shared/preview-tools.js";
import { wavFile } from "./shared/sound-analysis.js";
import { readMadeFile } from "./video/video-files.js";

export const EXPORT_FORMATS = ["webm", "mp4", "png", "jpg", "wav", "glb"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** In a path, stands for the name of each track or model, so that every one gets its own file. */
export const EACH = "{name}";

export interface PreviewExportRequest {
  /** Absolute path of the file to write. With {@link EACH} in it, one file per track or model. */
  file: string;
  /** Save only the track or model of this name. */
  only?: string;
  width?: number;
  height?: number;
  fps?: number;
  /** The part to save, in seconds. */
  from?: number;
  to?: number;
  /** Save only this shot. */
  shot?: string;
  /** For a still: which moment. */
  moment?: MomentRequest;
  /** How many times to draw each frame of a scene made with `film`. */
  samples?: number;
  /** Camera and sliders set by hand. */
  direction?: PreviewDirection;
  /** Sound an .mp4 is heard with in VS Code (video/playable.ts). */
  rawSound?: boolean;
}

export interface PreviewExportResult {
  ok: boolean;
  error?: string;
  /** What was written, as absolute paths. */
  files?: Array<{ file: string; name?: string; bytes: number }>;
  width?: number;
  height?: number;
  fps?: number;
  seconds?: number;
  frames?: number;
  sound?: boolean;
}

/** Three minutes at 60 frames per second. */
const MAX_FRAMES = 10_800;
const MAX_SIDE = 3_840;
/** A picture on its own is looked at for longer than one frame of many, and there is only one to draw. */
const STILL_SAMPLES = 96;

function shotSpan({ shots, duration }: PreviewTimeline, name: string): { from: number; to: number } | undefined {
  const at = shots.findIndex((shot) => shot.name.toLowerCase() === name.trim().toLowerCase());
  return at < 0 ? undefined : { from: shots[at]!.at, to: shots[at + 1]?.at ?? duration };
}

const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2);

export function exportFormat(file: string): ExportFormat | undefined {
  const ext = path.extname(file).slice(1).toLowerCase();
  return ext === "jpeg" ? "jpg" : EXPORT_FORMATS.find((format) => format === ext);
}

function pictureSize(request: PreviewExportRequest, aspect: number): { width: number; height: number } {
  const bound = (value: number): number => Math.min(MAX_SIDE, Math.max(16, value));
  const width = request.width ? bound(request.width) : request.height ? bound(request.height * aspect) : 1280;
  return { width: even(width), height: even(request.height ? bound(request.height) : width / aspect) };
}

function encoder(document: DocumentPage): { [K in keyof EncodeApi]: (...args: Parameters<EncodeApi[K]>) => Promise<Awaited<ReturnType<EncodeApi[K]>>> } {
  const call = (name: string) => (argument?: unknown) => document.call(`__encode.${name}`, argument) as Promise<never>;
  return { begin: call("begin"), frame: call("frame"), sound: call("sound"), finish: call("finish"), read: call("read") };
}

/** A page of its own for the encoder, so a preview can never reach the file being made. */
async function withEncoder<T>(runner: BrowserRunner, signal: AbortSignal | undefined, use: (document: DocumentPage) => Promise<T>): Promise<T> {
  return withToolPage(runner, [await runtimeScript("encode")], { signal }, use);
}

type Save = (contents: Uint8Array, name?: string) => Promise<{ file: string; name?: string; bytes: number }>;

/** Which of several named things a request is for, or why it cannot be told. */
function pick(kind: string, names: readonly string[], request: PreviewExportRequest): number[] | { error: string } {
  if (request.only !== undefined) {
    const at = names.findIndex((name) => name.toLowerCase() === request.only!.trim().toLowerCase());
    return at >= 0 ? [at] : { error: `There is no ${kind} called "${request.only}". ${names.length ? `There ${names.length === 1 ? "is" : "are"}: ${names.join(", ")}.` : `This preview has no ${kind}s.`}` };
  }
  return names.map((_, index) => index);
}

/** The part of a soundtrack between two times, as interleaved 16-bit samples. */
function cut(sound: { sampleRate: number; channels: number; data: string }, from: number, to: number): Buffer {
  const frame = sound.channels * 2;
  const samples = Buffer.from(sound.data, "base64");
  const at = (seconds: number): number => (seconds === Infinity ? samples.length : Math.round(seconds * sound.sampleRate) * frame);
  return samples.subarray(at(from), at(to));
}

export async function exportPreview(
  runner: BrowserRunner,
  built: Extract<BuiltPreview, { ok: true }>,
  request: PreviewExportRequest,
  options: Omit<PreviewOpenOptions, "onProgress"> & { onProgress?: (done: number, total: number) => void },
): Promise<PreviewExportResult> {
  const format = exportFormat(request.file);
  if (!format) return { ok: false, error: `Give \`path\` one of these endings: ${EXPORT_FORMATS.map((name) => `.${name}`).join(", ")}.` };
  if (!runner.withDocument) return { ok: false, error: "Saving a preview needs a local browser." };
  const each = path.basename(request.file).includes(EACH);
  if (each && format !== "wav" && format !== "glb") return { ok: false, error: `${EACH} saves each track (.wav) or each model (.glb) to a file of its own; a .${format} holds one picture.` };
  const save: Save = async (contents, name) => {
    const file = each ? path.join(path.dirname(request.file), path.basename(request.file).replaceAll(EACH, fileSafe(name ?? "sound"))) : request.file;
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, contents);
    return { file, ...(name ? { name } : {}), bytes: contents.byteLength };
  };

  // Opened at a common size first: how wide it is for its height is only known once it runs.
  const asked = pictureSize(request, 16 / 9);
  const held = !built.timed && (format === "webm" || format === "mp4");
  try {
    return await withPreview(runner, built, { ...asked, holdClock: held }, { projectCss: options.projectCss, signal: options.signal }, async (document): Promise<PreviewExportResult> => {
      const timeline = built.timed ? await openStage(document, request.direction) : undefined;
      if (format === "wav") return saveSound(document, timeline, request, each, save);
      if (format === "glb") return saveModels(document, request, each, save);
      if (timeline?.kind === "sound") return { ok: false, error: "This is a sound, with no picture to save. Use a path ending in .wav." };

      if (request.shot !== undefined && format !== "png" && format !== "jpg") {
        const span = timeline && shotSpan(timeline, request.shot);
        if (!span) return { ok: false, error: timeline?.shots.length ? `There is no shot called "${request.shot}". The shots are: ${timeline.shots.map(({ name }) => name).join(", ")}.` : "This preview names no shots, so say which part to save with `from` and `to`." };
        request = { ...request, from: span.from + (request.from ?? 0), to: request.to === undefined ? span.to : Math.min(span.to, span.from + request.to) };
      }

      const size = timeline ? pictureSize(request, timeline.aspect ?? 16 / 9) : asked;
      if (size.width !== asked.width || size.height !== asked.height) await resizeStage(document, size.width, size.height);
      return format === "png" || format === "jpg"
        ? await saveStill(document, timeline, size, request, format, save)
        : await saveVideo(runner, document, timeline, size, request, format, save, options);
    });
  } catch (error) {
    return { ok: false, error: options.signal?.aborted ? "Cancelled." : error instanceof Error ? error.message : String(error) };
  }
}

export const fileSafe = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "untitled";

async function saveSound(document: DocumentPage, timeline: PreviewTimeline | undefined, request: PreviewExportRequest, each: boolean, save: Save): Promise<PreviewExportResult> {
  if (!timeline?.sound) return { ok: false, error: "This preview has no sound to save. Give its `stage` a `sound` or `tracks`, or use `sound()` from `blacksite/stage`." };
  const alone = each || request.only !== undefined;
  if (timeline.compared && !alone) return { ok: false, error: `This preview compares ${timeline.tracks.length} sounds, so say which: put ${EACH} in the path for one file each, or name one with \`only\`.` };
  const chosen = alone ? pick("track", timeline.tracks.map(({ name }) => name), request) : [undefined];
  if ("error" in chosen) return { ok: false, error: chosen.error };
  const files: NonNullable<PreviewExportResult["files"]> = [];
  let longest = 0;
  for (const track of chosen) {
    const sound = (await stageSound(document, track))!;
    const pcm = cut(sound, request.from ?? 0, request.to ?? Infinity);
    longest = Math.max(longest, pcm.length / (sound.channels * 2 * sound.sampleRate));
    files.push(await save(wavFile(pcm, sound.channels, sound.sampleRate), track === undefined ? undefined : timeline.tracks[track]!.name));
  }
  return { ok: true, files, seconds: Number(longest.toFixed(3)), sound: true };
}

async function saveModels(document: DocumentPage, request: PreviewExportRequest, each: boolean, save: Save): Promise<PreviewExportResult> {
  const names = await document.evaluate("window.__previewModels ? window.__previewModels.names : null", "frame") as string[] | null;
  if (!names) return { ok: false, error: "This preview has no models to save. Show them with `showModels` from `blacksite/models`, which takes files and objects built in code." };
  const chosen = pick("model", names, request);
  if ("error" in chosen) return { ok: false, error: chosen.error };
  if (chosen.length > 1 && !each) return { ok: false, error: `This preview holds ${chosen.length} models (${names.join(", ")}). Put ${EACH} in the path for one file each, or name one with \`only\`.` };
  const files: NonNullable<PreviewExportResult["files"]> = [];
  for (const index of chosen) {
    files.push(await save(Buffer.from(await document.evaluate(`window.__previewModels.glb(${index})`, "frame") as string, "base64"), names[index]));
  }
  return { ok: true, files };
}

async function saveStill(
  document: DocumentPage, timeline: PreviewTimeline | undefined, size: { width: number; height: number },
  request: PreviewExportRequest, format: "png" | "jpg", save: Save,
): Promise<PreviewExportResult> {
  let seconds: number | undefined;
  if (timeline) {
    const chosen = chooseMoments(timeline, [request.moment ?? request.shot ?? timeline.shots.find((shot) => shot.at > 0)?.at ?? timeline.duration / 2]);
    if ("error" in chosen) return { ok: false, error: chosen.error };
    seconds = chosen[0]!.time;
    await seekStage(document, seconds, { quality: "final", still: true, samples: request.samples ?? STILL_SAMPLES });
    await shown(document);
  } else {
    await document.wait(Math.min(10, Math.max(0.35, Number(request.moment) || 0)) * 1_000);
  }
  const file = await save(await document.screenshot(format === "png" ? { type: "png" } : { type: "jpeg", quality: 93 }));
  return { ok: true, files: [file], ...size, ...(seconds !== undefined ? { seconds } : {}) };
}

async function saveVideo(
  runner: BrowserRunner, document: DocumentPage, timeline: PreviewTimeline | undefined, size: { width: number; height: number },
  request: PreviewExportRequest, format: "webm" | "mp4", save: Save,
  options: Omit<PreviewOpenOptions, "onProgress"> & { onProgress?: (done: number, total: number) => void },
): Promise<PreviewExportResult> {
  if (!timeline && !request.to) return { ok: false, error: "This preview has no timeline, so say how many seconds to save with `to`, or build it on `blacksite/stage`." };
  const fps = Math.min(60, Math.max(1, Math.round(request.fps ?? timeline?.fps ?? 30)));
  const from = Math.max(0, request.from ?? 0);
  const to = timeline ? Math.min(request.to ?? timeline.duration, timeline.duration) : request.to!;
  const frames = Math.round((to - from) * fps);
  if (frames < 1) return { ok: false, error: `There is nothing between ${from} s and ${to} s to save.` };
  if (frames > MAX_FRAMES) return { ok: false, error: `That is ${frames} frames; a file holds at most ${MAX_FRAMES}. Save it in parts with \`from\` and \`to\`.` };
  const sound = timeline?.sound ? await stageSound(document) : null;

  return withEncoder(runner, options.signal, async (page) => {
    const encode = encoder(page);
    const video: VideoRequest = { format, ...size, fps, ...(request.rawSound ? { rawSound: true } : {}), ...(sound ? { sound: { sampleRate: sound.sampleRate, channels: sound.channels } } : {}) };
    const refused = await encode.begin(video);
    if (refused) return { ok: false, error: `The video could not be made: ${refused}. Try ${format === "mp4" ? ".webm" : ".mp4"}${size.width > 1920 ? " or a smaller size" : ""}.` };
    if (!timeline && from > 0) await document.advance(from * 1_000);

    // One frame is encoded while the next is drawn.
    let encoding: Promise<void> = Promise.resolve();
    for (let index = 0; index < frames; index++) {
      if (timeline) await seekStage(document, from + index / fps, { quality: "final", ...(request.samples ? { samples: request.samples } : {}) });
      if (timeline && index === 0) await shown(document);
      else if (index > 0) await document.advance(1_000 / fps);
      const picture = await document.screenshot({ type: "jpeg", quality: 96 });
      await encoding;
      encoding = encode.frame({ data: picture.toString("base64"), type: "image/jpeg" });
      // Awaited on the next turn; until then a failure must not count as unhandled.
      encoding.catch(() => undefined);
      options.onProgress?.(index + 1, frames);
    }
    await encoding;
    if (sound) await encode.sound({ data: cut(sound, from, to).toString("base64") });
    const { size: total } = await encode.finish();
    const file = await save(await readMadeFile(page, total));
    return { ok: true, files: [file], ...size, fps, frames, seconds: Number((frames / fps).toFixed(3)), sound: !!sound };
  });
}
