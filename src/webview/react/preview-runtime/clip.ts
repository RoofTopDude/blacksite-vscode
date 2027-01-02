/**
 * Reads video files and cuts new ones out of them, using the decoders and encoders in the browser.
 *
 * Every frame is decoded and encoded again. Copying the stream is quicker, but a copy can only begin
 * on a key frame, so what was cut away stays in the file in front of the clip, hidden, and some
 * players show it.
 */
import { ALL_FORMATS, AudioBufferSink, AudioBufferSource, BufferTarget, canEncodeAudio, canEncodeVideo, CanvasSink, CanvasSource, Input, Mp4OutputFormat, Output, UrlSource, WebMOutputFormat, type InputAudioTrack } from "mediabunny";
import { measureMotion, type MotionFacts } from "../../../shared/motion-analysis";
import type { ClipApi, ClipPart, ClipRequest, PicturePart, SeriesRequest, VideoFacts } from "../../../shared/preview-tools";
import { keepFile, pcmOf, videoBitrate } from "./made-file";

type Drawn = HTMLCanvasElement | OffscreenCanvas;
interface Size { width?: number; height?: number; fit?: "contain" | "cover" }

interface Opened {
  facts: VideoFacts;
  /** The picture at each time, in the order asked for. Times in order are read once. A canvas is used again a few pictures later. */
  pictures(times: readonly number[], size: Size): AsyncIterable<Drawn | null>;
  /** Part of the sound, exactly as long as asked and silent where there is none. Null for a video without sound. */
  hear: ((from: number, to: number, rate?: number) => Promise<AudioBuffer>) | null;
}

const opened = new Map<string, Promise<Opened>>();
/** Sound is worked out this many seconds at a time, so a long film is never in memory whole. */
const SOUND_PIECE = 60;
const SOUND_RATE = 48_000;
/** Pictures of a series read at once. */
const READ_AHEAD = 6;
/** Wide enough to notice a limb move, small enough to keep every frame of a minute. */
const MOTION_WIDTH = 128;

function open(url: string): Promise<Opened> {
  let made = opened.get(url);
  if (!made) {
    made = (async () => {
      const input = new Input({ formats: ALL_FORMATS, source: new UrlSource(url) });
      if (!await input.canRead()) throw new Error("This is not a video file the browser can read (.mp4, .mov, .webm, .mkv).");
      const video = await input.getPrimaryVideoTrack();
      if (!video) throw new Error("This file has no picture in it.");
      if (!await video.canDecode()) throw new Error(`The browser cannot decode this video (${video.codec ?? "unknown codec"}). It reads H.264, VP8, VP9 and AV1.`);
      const found = await input.getPrimaryAudioTrack();
      const audio = found && await found.canDecode() ? found : null;
      const { averagePacketRate } = await video.computePacketStats(120);
      const duration = await video.computeDuration();
      const facts: VideoFacts = {
        duration: Number(duration.toFixed(3)), width: video.displayWidth, height: video.displayHeight,
        fps: Number(averagePacketRate.toFixed(2)), video: video.codec ?? "unknown",
        ...(audio ? { audio: audio.codec ?? "unknown" } : {}),
      };
      const start = await video.getFirstTimestamp();
      return {
        facts,
        pictures: async function* (times, { width, height, fit = "contain" }) {
          const sink = new CanvasSink(video, { width: width ?? facts.width, ...(height ? { height, fit } : {}), poolSize: 3 });
          const within = times.map((time) => Math.max(start, Math.min(time, lastFrame(facts))));
          for await (const frame of sink.canvasesAtTimestamps(within)) yield frame?.canvas ?? null;
        },
        hear: audio && ((from, to, rate) => soundBetween(audio, from, to, rate)),
      };
    })();
    opened.set(url, made);
  }
  return made;
}

/** The last moment a frame can be asked for: the end itself is one frame too far. */
const lastFrame = ({ duration, fps }: VideoFacts): number => Math.max(0, duration - 0.5 / Math.max(1, fps));

async function read(url: string): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) throw new Error("A picture of the recording could not be read.");
  return response.blob();
}

/** Numbered pictures, with the sound recorded beside them, opened as if they were a video file. */
async function series({ url, count, fps, sound: soundUrl }: SeriesRequest): Promise<VideoFacts> {
  const picture = async (index: number): Promise<ImageBitmap> => {
    try { return await createImageBitmap(await read(`${url}/${index}`)); } catch { throw new Error(`Picture ${index + 1} of ${count} cannot be read. The recording may have been stopped while it was written.`); }
  };
  const first = await picture(0);
  const facts: VideoFacts = { duration: Number((count / fps).toFixed(3)), width: first.width, height: first.height, fps, video: "pictures", ...(soundUrl ? { audio: "pcm-wav" } : {}) };
  first.close();
  let samples: Promise<AudioBuffer> | undefined;
  const made: Opened = {
    facts,
    pictures: async function* (times, { width = facts.width, height, fit = "contain" }) {
      const tall = height ?? Math.max(1, Math.round((width * facts.height) / facts.width));
      const canvas = new OffscreenCanvas(width, tall);
      const pen = canvas.getContext("2d", { alpha: false })!;
      pen.imageSmoothingQuality = "high";
      const wanted = times.map((time) => Math.max(0, Math.min(count - 1, Math.floor(time * fps + 1e-3))));
      // A few are read ahead: reading and unpacking one takes longer than drawing it.
      const ahead = new Map<number, Promise<ImageBitmap>>();
      const ask = (index: number): Promise<ImageBitmap> => {
        let asked = ahead.get(index);
        if (!asked) { asked = picture(index); asked.catch(() => undefined); ahead.set(index, asked); }
        return asked;
      };
      try {
        for (const [at, index] of wanted.entries()) {
          for (const next of wanted.slice(at, at + READ_AHEAD)) void ask(next);
          const image = await ask(index);
          const scale = (fit === "cover" ? Math.max : Math.min)(width / image.width, tall / image.height);
          pen.fillStyle = "#000";
          pen.fillRect(0, 0, width, tall);
          pen.drawImage(image, (width - image.width * scale) / 2, (tall - image.height * scale) / 2, image.width * scale, image.height * scale);
          yield canvas;
          if (!wanted.slice(at + 1, at + READ_AHEAD).includes(index)) { image.close(); ahead.delete(index); }
        }
      } finally {
        for (const left of ahead.values()) left.then((image) => image.close(), () => undefined);
      }
    },
    hear: soundUrl ? async (from, to, rate = SOUND_RATE) => {
      samples ??= read(soundUrl).then((file) => file.arrayBuffer()).then((data) => new OfflineAudioContext(2, 1, SOUND_RATE).decodeAudioData(data));
      const buffer = await samples;
      const context = new OfflineAudioContext(2, Math.max(1, Math.round((to - from) * rate)), rate);
      const node = new AudioBufferSourceNode(context, { buffer });
      node.connect(context.destination);
      if (from < buffer.duration) node.start(0, from);
      return context.startRendering();
    } : null,
  };
  opened.set(url, Promise.resolve(made));
  return facts;
}

async function jpeg(canvas: Drawn): Promise<string> {
  return canvas instanceof HTMLCanvasElement ? canvas.toDataURL("image/jpeg", 0.92) : dataUrlOf(await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 }));
}

async function frames({ url, times, width, part }: { url: string; times: number[]; width: number; part?: PicturePart }): Promise<string[]> {
  const { pictures, facts } = await open(url);
  const made: string[] = [];
  for await (const canvas of pictures(times, part ? {} : { width: Math.min(width, facts.width) })) {
    if (!canvas) throw new Error(`There is no picture at ${times[made.length]} s.`);
    made.push(await jpeg(part ? cutOut(canvas, part, width) : canvas));
  }
  return made;
}

/** A part of the picture from its own pixels, drawn `width` wide or at most four times its size. */
function cutOut(canvas: Drawn, { x, y, width: share, height: tall = share }: PicturePart, width: number): Drawn {
  const [across, down] = [Math.max(1, Math.round(canvas.width * share)), Math.max(1, Math.round(canvas.height * tall))];
  const scale = Math.min(4, width / across);
  const out = new OffscreenCanvas(Math.max(1, Math.round(across * scale)), Math.max(1, Math.round(down * scale)));
  const pen = out.getContext("2d", { alpha: false })!;
  pen.imageSmoothingQuality = "high";
  pen.drawImage(canvas, Math.round(canvas.width * x), Math.round(canvas.height * y), across, down, 0, 0, out.width, out.height);
  return out;
}

/** What changes over time, from a small copy of every frame, or of as many as are worth reading. */
async function motion({ url, most }: { url: string; most: number }): Promise<MotionFacts> {
  const { pictures, facts } = await open(url);
  const total = Math.max(1, Math.round(facts.duration * facts.fps));
  const skip = Math.ceil(total / most);
  const count = Math.ceil(total / skip);
  const width = Math.min(MOTION_WIDTH, facts.width);
  const height = Math.max(1, Math.round((width * facts.height) / facts.width));
  const grey = new Uint8Array(count * width * height);
  const pen = new OffscreenCanvas(width, height).getContext("2d", { alpha: false, willReadFrequently: true })!;
  pen.imageSmoothingQuality = "high";
  let at = 0;
  for await (const canvas of pictures(Array.from({ length: count }, (_, index) => (index * skip + 0.01) / facts.fps), { width: Math.min(MOTION_WIDTH * 3, facts.width) })) {
    if (canvas) pen.drawImage(canvas, 0, 0, width, height);
    const { data } = pen.getImageData(0, 0, width, height);
    for (let i = 0; i < data.length; i += 4) grey[at++] = (data[i]! * 77 + data[i + 1]! * 150 + data[i + 2]! * 29) >> 8;
  }
  return measureMotion({ frames: grey, pixels: width * height, step: skip / facts.fps, every: skip === 1 });
}

function dataUrlOf(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("The picture could not be read."));
    reader.readAsDataURL(blob);
  });
}

/** Part of a soundtrack, exactly as long as asked, silent where the file has nothing. */
async function soundBetween(track: InputAudioTrack, from: number, to: number, rate = SOUND_RATE): Promise<AudioBuffer> {
  const context = new OfflineAudioContext(2, Math.max(1, Math.round((to - from) * rate)), rate);
  for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers(from, to)) {
    const node = new AudioBufferSourceNode(context, { buffer });
    node.connect(context.destination);
    const late = timestamp - from;
    if (late >= 0) node.start(late);
    else if (-late < buffer.duration) node.start(0, -late);
  }
  return context.startRendering();
}

async function sound({ url }: { url: string }): Promise<{ sampleRate: number; channels: number; data: string } | null> {
  const { hear, facts } = await open(url);
  return hear ? pcmOf(await hear(0, Math.min(facts.duration, 600))) : null;
}

/** The size of the picture: as asked, or as the first part has it, and even, which encoders need. */
function sizeOf({ width, height }: ClipRequest, first: VideoFacts): { width: number; height: number } {
  const aspect = first.width / first.height;
  const across = width ?? (height ? height * aspect : first.width);
  const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2);
  return { width: even(across), height: even(height ?? across / aspect) };
}

async function cut(request: ClipRequest): Promise<{ size: number; seconds: number; width: number; height: number; fps: number; sound: boolean; parts: number[] }> {
  const parts = await Promise.all(request.parts.map(async (part: ClipPart) => {
    const source = await open(part.url);
    const from = Math.max(0, part.from ?? 0);
    const to = Math.min(part.to ?? source.facts.duration, source.facts.duration);
    if (to - from < 0.02) throw new Error(`There is nothing between ${from} s and ${part.to ?? to} s: the video is ${source.facts.duration} s long.`);
    return { ...source, from, to };
  }));
  const { width, height } = sizeOf(request, parts[0]!.facts);
  const fps = Math.min(60, Math.max(1, Math.round(request.fps ?? parts[0]!.facts.fps)));
  const webm = request.format === "webm";
  const videoCodec = webm ? "vp9" : "avc";
  const bitrate = videoBitrate(width, height, fps);
  if (!await canEncodeVideo(videoCodec, { width, height, bitrate })) throw new Error(`This browser cannot write ${request.format} at ${width}×${height}. Try ${webm ? "mp4" : "webm"} or a smaller size.`);
  const wantsSound = !request.mute && parts.some((part) => part.hear);
  // Uncompressed, a minute of sound is 11 MB, so what is longer than that gets half the detail.
  const soundRate = request.rawSound && parts.reduce((sum, part) => sum + part.to - part.from, 0) > 60 ? SOUND_RATE / 2 : SOUND_RATE;
  const audioCodec = !wantsSound ? undefined : !webm && request.rawSound ? "pcm-s16" : webm || !await canEncodeAudio("aac", { numberOfChannels: 2, sampleRate: SOUND_RATE, bitrate: 192_000 }) ? "opus" : "aac";

  const target = new BufferTarget();
  const output = new Output({ format: webm ? new WebMOutputFormat() : new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  const canvas = new OffscreenCanvas(width, height);
  const pen = canvas.getContext("2d", { alpha: false })!;
  const picture = new CanvasSource(canvas, { codec: videoCodec, bitrate, keyFrameInterval: 2 });
  output.addVideoTrack(picture, { frameRate: fps });
  const track = audioCodec ? new AudioBufferSource({ codec: audioCodec, bitrate: 192_000 }) : undefined;
  if (track) output.addAudioTrack(track);
  await output.start();

  const counts = parts.map((part) => Math.max(1, Math.round((part.to - part.from) * fps)));
  const draw = async (): Promise<void> => {
    let index = 0;
    for (const [at, part] of parts.entries()) {
      // Asked for in order, so each stretch of the file is decoded once.
      const times = Array.from({ length: counts[at]! }, (_, step) => part.from + step / fps + 1e-4);
      for await (const frame of part.pictures(times, { width, height, fit: request.fit ?? "contain" })) {
        if (frame) {
          pen.fillStyle = "#000";
          pen.fillRect(0, 0, width, height);
          pen.drawImage(frame, 0, 0);
        }
        await picture.add(index / fps, 1 / fps);
        index++;
      }
    }
    picture.close();
  };
  const listen = async (): Promise<void> => {
    if (!track) return;
    for (const [at, part] of parts.entries()) {
      const end = part.from + counts[at]! / fps;
      for (let from = part.from; from < end - 1e-6; from += SOUND_PIECE) {
        const until = Math.min(end, from + SOUND_PIECE);
        await track.add(part.hear ? await part.hear(from, until, soundRate) : await new OfflineAudioContext(2, Math.max(1, Math.round((until - from) * soundRate)), soundRate).startRendering());
      }
    }
    track.close();
  };
  await Promise.all([draw(), listen()]);
  await output.finalize();
  const total = counts.reduce((sum, count) => sum + count, 0);
  return { size: keepFile(target.buffer!), seconds: Number((total / fps).toFixed(3)), width, height, fps, sound: !!track, parts: counts.map((count) => Number((count / fps).toFixed(3))) };
}

export const clip: ClipApi = { facts: async ({ url }) => (await open(url)).facts, series, frames, sound, motion, cut };
