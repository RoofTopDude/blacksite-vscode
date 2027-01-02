/* Opens video files of the project in a page out of sight, to look at them or cut them.
 *
 * The page reads them in ranges from an address only it knows, so an hour of recording costs no more
 * than the parts that are looked at. They used to be folded into the preview's own source, which
 * stopped at about 12 MB and left the seeking to a <video> element. That element says it has arrived
 * before its picture has, so now and then the agent was shown the moment before the one it asked for. */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BrowserRunner, DocumentPage } from "../chromium-runner.js";
import { chooseMoments, CLOSE_WIDTH, closePart, describePart, hearSound, listeningClip, lookAtPictures, MAX_CLOSE, MAX_MOMENTS, NOTHING_CHANGES, type CloseLook, type Look, type Moment, type MomentRequest } from "../preview-capture.js";
import { runtimeScript } from "../preview-modules.js";
import { withToolPage } from "../loopback-page.js";
import { motionFindings, type MotionFacts } from "../shared/motion-analysis.js";
import type { PreviewTimeline } from "../shared/preview-baseline.js";
import type { ClipMade, ClipRequest, PicturePart, VideoFacts } from "../shared/preview-tools.js";
import { isPicture, onePicture, readPictureSeries, type PictureSeries } from "./picture-series.js";

export const VIDEO_TYPES: Readonly<Record<string, string>> = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/mp4", ".webm": "video/webm", ".mkv": "video/x-matroska" };

/** Whether this can be read as a video: a video file, or a recording kept as numbered pictures. */
export function isVideo(file: string): true | { error: string } {
  if (VIDEO_TYPES[path.extname(file).toLowerCase()] && !fs.statSync(file).isDirectory()) return true;
  const series = readPictureSeries(file);
  if (series) return "error" in series ? series : true;
  return { error: `"${path.basename(file)}" is not a video this can read (${Object.keys(VIDEO_TYPES).join(", ")}, or a folder of numbered pictures).` };
}

/** Frames compared to find what moves: every one of half a minute at 60 a second. */
const MOST_COMPARED = 1_800;
const READ_PIECE = 4 * 1024 * 1024;

export interface OpenVideos {
  document: DocumentPage;
  facts(file: number): Promise<VideoFacts>;
  frames(file: number, times: number[], width: number, part?: PicturePart): Promise<string[]>;
  motion(file: number): Promise<MotionFacts>;
  /** One of them is numbered pictures, and nothing said how fast they follow each other. */
  assumedRate: boolean;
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

export async function withVideos<T>(runner: BrowserRunner, files: readonly string[], signal: AbortSignal | undefined, use: (videos: OpenVideos) => Promise<T>, { fps }: { fps?: number } = {}): Promise<T> {
  const routes = files.map(() => `/${randomBytes(18).toString("base64url")}`);
  const served = new Map<string, string>();
  const series = new Map<number, PictureSeries>();
  for (const [index, file] of files.entries()) {
    const route = routes[index]!;
    const pictures = VIDEO_TYPES[path.extname(file).toLowerCase()] ? undefined : isPicture(file) && !readPictureSeries(file) ? onePicture(file) : readPictureSeries(file, fps);
    if (!pictures) { served.set(route, file); continue; }
    if ("error" in pictures) throw new Error(pictures.error);
    series.set(index, pictures);
    pictures.pictures.forEach((picture, at) => served.set(`${route}/${at}`, picture));
    if (pictures.sound) served.set(`${route}/sound`, pictures.sound);
  }
  return withToolPage(runner, [await runtimeScript("encode"), await runtimeScript("capture")], { files: served, signal }, async (document) => {
    for (const [index, { pictures, fps: rate, sound }] of series) await document.call("__clip.series", { url: routes[index], count: pictures.length, fps: rate, ...(sound ? { sound: `${routes[index]}/sound` } : {}) });
    const call = <R>(name: string, request: unknown): Promise<R> => document.call(`__clip.${name}`, request) as Promise<R>;
    return use({
      document,
      facts: (file) => call("facts", { url: routes[file] }),
      frames: (file, times, width, part) => call("frames", { url: routes[file], times, width, ...(part ? { part } : {}) }),
      motion: (file) => call("motion", { url: routes[file], most: MOST_COMPARED }),
      assumedRate: [...series.values()].some((each) => !!each.assumedRate),
      sound: (file) => call("sound", { url: routes[file] }),
      cut: async ({ parts, ...request }) => {
        const made = await call<ClipMade>("cut", { ...request, parts: parts.map(({ file, from, to }) => ({ url: routes[file], from, to })) });
        return { ...made, contents: await readMadeFile(document, made.size) };
      },
    });
  });
}

export interface LookAtVideoOptions {
  moments?: readonly MomentRequest[];
  width: number;
  listen?: boolean;
  signal?: AbortSignal;
  /** Parts to see large instead of whole moments. */
  close?: readonly CloseLook[];
  /** An earlier version to lay beside it: each moment is drawn from both. */
  against?: string;
  /** Pictures a second, for numbered pictures with no sound to tell it by. */
  fps?: number;
}

const second = (time: number): number => Number(time.toFixed(2));

/** What is wrong with a sound, for one that was recorded and not made here: it ends where the recording
 *  was stopped, and its silence has other causes than a scene's. */
function aboutRecording(problem: string): string[] {
  if (problem.startsWith("It is cut off while still sounding")) return [];
  return [problem.startsWith("It is silent") ? "The sound is silent from beginning to end." : problem];
}

/** Where to look when nobody said: spread over the recording, and where something happens in between. */
function notableMoments(timeline: PreviewTimeline, motion: MotionFacts | undefined): Moment[] {
  const spread = chooseMoments(timeline) as Moment[];
  if (!motion) return spread;
  const named = [
    ...motion.flashes.slice(0, 2).map((time) => ({ time, shot: "a frame that does not belong" })),
    ...motion.jumps.slice(0, 2).flatMap((time) => [{ time: second(Math.max(0, time - 1.5 / timeline.fps)), shot: "before the jump" }, { time, shot: "after the jump" }]),
  ];
  return [...spread, ...named].sort((a, b) => a.time - b.time).slice(0, MAX_MOMENTS);
}

/** Parts of the picture from the recording's own pixels, which a sheet of moments has too few of. */
async function lookCloser(videos: OpenVideos, timeline: PreviewTimeline, options: LookAtVideoOptions): Promise<Array<Moment & { url: string }> | { error: string }> {
  const shots: Array<Moment & { url: string }> = [];
  const facts = await videos.facts(0);
  for (const wanted of options.close!.slice(0, MAX_CLOSE)) {
    const part = closePart(wanted);
    const chosen = chooseMoments(timeline, [wanted.at ?? options.moments?.[0] ?? "50%"]);
    if ("error" in chosen) return chosen;
    const where = `${describePart(part)}, ${Math.round(part.width * facts.width)} px of ${facts.width}`;
    for (const [file, whose] of (options.against ? [[1, "earlier · "], [0, "now · "]] : [[0, ""]]) as Array<[number, string]>) {
      const [url] = await videos.frames(file, [chosen[0]!.time], CLOSE_WIDTH, part);
      shots.push({ time: chosen[0]!.time, shot: `${whose}${where}`, url: url! });
    }
  }
  return shots;
}

/** Look at moments of a video, a recording in numbered pictures or a single picture, and hear it. */
export async function lookAtVideo(runner: BrowserRunner, file: string, options: LookAtVideoOptions): Promise<Look | { error: string }> {
  const files = options.against ? [file, options.against] : [file];
  if (files.some((each) => !fs.existsSync(each))) return { error: files.length > 1 ? "One of the two does not exist." : "The video does not exist." };
  return withVideos(runner, files, options.signal, async (videos) => {
    const facts = await videos.facts(0);
    const still = facts.duration * facts.fps < 1.5;
    const timeline: PreviewTimeline = {
      kind: "scene", duration: facts.duration, fps: Math.max(1, Math.round(facts.fps)), aspect: facts.width / facts.height, shots: [],
      sound: !!facts.audio, tracks: facts.audio ? [{ name: "Sound", at: 0 }] : [],
    };
    const described = { ...(still ? {} : { timeline }), facts };
    if (options.close?.length) {
      const shots = await lookCloser(videos, timeline, options);
      if ("error" in shots) return shots;
      return { ...await lookAtPictures(videos.document, shots, CLOSE_WIDTH, undefined, shots.length === 1 ? 1 : 2), ...described, findings: [] };
    }
    const motion = still ? undefined : await videos.motion(0);
    const chosen = still ? [{ time: 0 }] : options.moments?.length ? chooseMoments(timeline, options.moments) : notableMoments(timeline, options.against ? undefined : motion);
    if ("error" in chosen) return chosen;
    const moments = options.against ? chosen.slice(0, MAX_MOMENTS / 2) : chosen;
    const times = moments.map(({ time }) => time);
    const width = Math.max(options.width, still ? facts.width : 640);
    const pictures = await videos.frames(0, times, width);
    const pcm = facts.audio ? await videos.sound(0) : null;
    const heard = pcm ? await hearSound(videos.document, { pcm: pcm.data, sampleRate: pcm.sampleRate, channels: pcm.channels }, "Sound") : undefined;
    let seen: Look;
    if (options.against) {
      const [other, earlier] = [await videos.facts(1), await videos.frames(1, times, width)];
      const pairs = moments.flatMap((moment, index) => [{ ...moment, shot: "earlier", url: earlier[index]! }, { ...moment, shot: "now", url: pictures[index]! }]);
      seen = await lookAtPictures(videos.document, pairs, options.width, heard?.picture, pairs.length > 4 ? 4 : 2);
      const differs = (seen.moments ?? []).filter((_, index) => index % 2 === 1).map(({ time, changed }) => ({ time, share: changed ?? 1 }));
      seen = {
        ...seen, moments: undefined, differs,
        findings: [
          ...(differs.every(({ share }) => share < 0.002) ? ["Nothing visibly differs between the two at these moments."] : []),
          ...(Math.abs(other.width / other.height - facts.width / facts.height) > 0.02 ? [`The two have different shapes (${other.width}×${other.height} and ${facts.width}×${facts.height}), so they do not show the same view.`] : []),
        ],
      };
    } else seen = await lookAtPictures(videos.document, moments.map((moment, index) => ({ ...moment, url: pictures[index]! })), still ? CLOSE_WIDTH * 2 : options.width, heard?.picture);
    return {
      ...seen, ...described,
      ...(motion ? { motion } : {}),
      ...(heard ? { sound: heard.facts } : {}),
      ...(pcm && options.listen ? { clips: [listeningClip(pcm, "Sound")] } : {}),
      findings: [
        // Said better by what was measured over the whole of it.
        ...seen.findings.filter((finding) => !motion || finding !== NOTHING_CHANGES),
        ...(motion ? motionFindings(motion, facts.duration) : []),
        ...(heard?.facts.problems ?? []).flatMap(aboutRecording),
        ...(videos.assumedRate ? [`Nothing says how fast these pictures follow each other, so ${facts.fps} a second was assumed. Give \`fps\` if that is wrong.`] : []),
      ],
    };
  }, { fps: options.fps });
}

/** Several pictures and recordings on one sheet, each moment labelled with the name it came from. */
export async function lookAtSeveral(runner: BrowserRunner, files: readonly string[], { moments, signal }: { moments?: readonly MomentRequest[]; signal?: AbortSignal }): Promise<Look | { error: string }> {
  return withVideos(runner, files, signal, async (videos) => {
    const facts = await Promise.all(files.map((_, index) => videos.facts(index)));
    const moving = facts.filter(({ duration, fps }) => duration * fps >= 1.5).length;
    const each = moving ? Math.max(1, Math.floor((MAX_MOMENTS - (files.length - moving)) / moving)) : 1;
    const shots: Array<Moment & { url: string }> = [];
    const findings: string[] = [];
    let below: string | undefined;
    for (const [index, { duration, fps, audio }] of facts.entries()) {
      const name = path.basename(files[index]!);
      if (duration * fps < 1.5) {
        shots.push({ time: 0, shot: name, url: (await videos.frames(index, [0], 1_000))[0]! });
        continue;
      }
      const timeline: PreviewTimeline = { kind: "scene", duration, fps: Math.max(1, Math.round(fps)), shots: [], sound: !!audio, tracks: [] };
      const chosen = moments?.length ? chooseMoments(timeline, moments) : Array.from({ length: each }, (_, step): Moment => ({ time: second((duration * (step + 0.5)) / each) }));
      if ("error" in chosen) return chosen;
      const times = chosen.slice(0, each).map(({ time }) => time);
      const pictures = await videos.frames(index, times, 800);
      shots.push(...pictures.map((url, at) => ({ time: times[at]!, shot: name, url })));
      findings.push(...motionFindings(await videos.motion(index), duration).map((finding) => `${name}: ${finding}`));
      const pcm = audio && !below ? await videos.sound(index) : null;
      if (pcm) {
        const heard = await hearSound(videos.document, { pcm: pcm.data, sampleRate: pcm.sampleRate, channels: pcm.channels }, `Sound of ${name}`);
        below = heard.picture;
        findings.push(...heard.facts.problems.flatMap(aboutRecording).map((problem) => `${name}: ${problem}`));
      }
    }
    return { ...await lookAtPictures(videos.document, shots, CLOSE_WIDTH, below), findings };
  });
}
