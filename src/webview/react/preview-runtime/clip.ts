/**
 * Reads video files and cuts new ones out of them, using the decoders and encoders in the browser.
 *
 * Every frame is decoded and encoded again. Copying the stream is quicker, but a copy can only begin
 * on a key frame, so what was cut away stays in the file in front of the clip, hidden, and some
 * players show it.
 */
import { ALL_FORMATS, AudioBufferSink, AudioBufferSource, BufferTarget, canEncodeAudio, canEncodeVideo, CanvasSink, CanvasSource, Input, Mp4OutputFormat, Output, UrlSource, WebMOutputFormat, type InputAudioTrack, type InputVideoTrack } from "mediabunny";
import type { ClipApi, ClipPart, ClipRequest, VideoFacts } from "../../../shared/preview-tools";
import { keepFile, pcmOf, videoBitrate } from "./made-file";

interface Opened { input: Input; video: InputVideoTrack; audio: InputAudioTrack | null; facts: VideoFacts }

const opened = new Map<string, Promise<Opened>>();
/** Sound is worked out this many seconds at a time, so a long film is never in memory whole. */
const SOUND_PIECE = 60;
const SOUND_RATE = 48_000;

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
      return {
        input, video, audio,
        facts: {
          duration: Number(duration.toFixed(3)), width: video.displayWidth, height: video.displayHeight,
          fps: Number(averagePacketRate.toFixed(2)), video: video.codec ?? "unknown",
          ...(audio ? { audio: audio.codec ?? "unknown" } : {}),
        },
      };
    })();
    opened.set(url, made);
  }
  return made;
}

/** The last moment a frame can be asked for: the end itself is one frame too far. */
const lastFrame = ({ duration, fps }: VideoFacts): number => Math.max(0, duration - 0.5 / Math.max(1, fps));

async function frames({ url, times, width }: { url: string; times: number[]; width: number }): Promise<string[]> {
  const { video, facts } = await open(url);
  const sink = new CanvasSink(video, { width: Math.min(width, facts.width) });
  const start = await video.getFirstTimestamp();
  const pictures: string[] = [];
  for (const time of times) {
    const found = await sink.getCanvas(Math.max(start, Math.min(time, lastFrame(facts))));
    if (!found) throw new Error(`There is no picture at ${time} s.`);
    const { canvas } = found;
    pictures.push(canvas instanceof HTMLCanvasElement ? canvas.toDataURL("image/jpeg", 0.92) : await dataUrlOf(await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 })));
  }
  return pictures;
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
async function soundBetween(track: InputAudioTrack | null, from: number, to: number, rate = SOUND_RATE): Promise<AudioBuffer> {
  const context = new OfflineAudioContext(2, Math.max(1, Math.round((to - from) * rate)), rate);
  if (track) {
    for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers(from, to)) {
      const node = new AudioBufferSourceNode(context, { buffer });
      node.connect(context.destination);
      const late = timestamp - from;
      if (late >= 0) node.start(late);
      else if (-late < buffer.duration) node.start(0, -late);
    }
  }
  return context.startRendering();
}

async function sound({ url }: { url: string }): Promise<{ sampleRate: number; channels: number; data: string } | null> {
  const { audio, facts } = await open(url);
  return audio ? pcmOf(await soundBetween(audio, 0, Math.min(facts.duration, 600))) : null;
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
  const wantsSound = !request.mute && parts.some((part) => part.audio);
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
      const start = await part.video.getFirstTimestamp();
      const last = lastFrame(part.facts);
      // Asked for in order, so each stretch of the file is decoded once.
      const times = Array.from({ length: counts[at]! }, (_, step) => Math.max(start, Math.min(part.from + step / fps + 1e-4, last)));
      const sink = new CanvasSink(part.video, { width, height, fit: request.fit ?? "contain", poolSize: 3 });
      for await (const frame of sink.canvasesAtTimestamps(times)) {
        if (frame) {
          pen.fillStyle = "#000";
          pen.fillRect(0, 0, width, height);
          pen.drawImage(frame.canvas, 0, 0);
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
      for (let from = part.from; from < end - 1e-6; from += SOUND_PIECE) await track.add(await soundBetween(part.audio, from, Math.min(end, from + SOUND_PIECE), soundRate));
    }
    track.close();
  };
  await Promise.all([draw(), listen()]);
  await output.finalize();
  const total = counts.reduce((sum, count) => sum + count, 0);
  return { size: keepFile(target.buffer!), seconds: Number((total / fps).toFixed(3)), width, height, fps, sound: !!track, parts: counts.map((count) => Number((count / fps).toFixed(3))) };
}

export const clip: ClipApi = { facts: async ({ url }) => (await open(url)).facts, frames, sound, cut };
