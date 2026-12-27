/**
 * Turns frames and samples into a video file, using the encoders built into the browser.
 *
 * Runs in a page of its own that the preview never touches. Frames arrive one at a time as
 * pictures, so a long piece is never held in memory all at once.
 */
import { AudioBufferSource, BufferTarget, canEncodeAudio, canEncodeVideo, Mp4OutputFormat, Output, VideoSample, VideoSampleSource, WebMOutputFormat } from "mediabunny";
import type { ClipApi, EncodeApi, VideoRequest } from "../../../shared/preview-tools";
import { clip } from "./clip";
import { dropFile, keepFile, read, videoBitrate } from "./made-file";

interface Job {
  request: VideoRequest;
  output: Output;
  target: BufferTarget;
  picture: VideoSampleSource;
  sound?: AudioBufferSource;
  frames: number;
}

let job: Job | undefined;

function bytes(base64: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

async function begin(request: VideoRequest): Promise<string | null> {
  if (typeof VideoEncoder === "undefined") return "this browser has no video encoder";
  const { width, height, fps, format } = request;
  const bitrate = videoBitrate(width, height, fps);
  const candidates = format === "webm" ? ["vp9", "vp8"] as const : ["avc"] as const;
  let codec: (typeof candidates)[number] | undefined;
  for (const candidate of candidates) if (!codec && await canEncodeVideo(candidate, { width, height, bitrate })) codec = candidate;
  if (!codec) return `this browser cannot encode ${format} at ${width}×${height}`;
  let audioCodec: "aac" | "opus" | "pcm-s16" | undefined;
  if (request.sound) {
    const { sampleRate, channels } = request.sound;
    for (const candidate of format === "webm" ? ["opus"] as const : request.rawSound ? ["pcm-s16"] as const : ["aac", "opus"] as const) {
      if (!audioCodec && await canEncodeAudio(candidate, { numberOfChannels: channels, sampleRate, bitrate: 192_000 })) audioCodec = candidate;
    }
    if (!audioCodec) return `this browser cannot encode sound for ${format}`;
  }
  dropFile();

  const target = new BufferTarget();
  const output = new Output({ format: format === "webm" ? new WebMOutputFormat() : new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  // A key frame every two seconds keeps the finished file quick to scrub.
  const picture = new VideoSampleSource({ codec, bitrate, keyFrameInterval: 2, latencyMode: "quality" });
  output.addVideoTrack(picture, { frameRate: fps });
  const sound = audioCodec ? new AudioBufferSource({ codec: audioCodec, bitrate: 192_000 }) : undefined;
  if (sound) output.addAudioTrack(sound);
  await output.start();
  job = { request, output, target, picture, ...(sound ? { sound } : {}), frames: 0 };
  return null;
}

function running(): Job {
  if (!job) throw new Error("No video was started.");
  return job;
}

async function frame({ data, type }: { data: string; type: string }): Promise<void> {
  const current = running();
  const { request, picture } = current;
  const drawn = await createImageBitmap(new Blob([bytes(data)], { type }), { resizeWidth: request.width, resizeHeight: request.height });
  const image = new VideoFrame(drawn, { timestamp: Math.round((current.frames * 1e6) / request.fps), duration: Math.round(1e6 / request.fps) });
  drawn.close();
  const sample = new VideoSample(image);
  // Waits while the encoder is behind.
  await picture.add(sample);
  sample.close();
  current.frames++;
}

async function sound({ data }: { data: string }): Promise<void> {
  const { request, sound: track } = running();
  if (!track || !request.sound) return;
  const { sampleRate, channels } = request.sound;
  const samples = new Int16Array(bytes(data).buffer);
  const total = Math.floor(samples.length / channels);
  for (let at = 0; at < total; at += sampleRate) {
    const count = Math.min(sampleRate, total - at);
    const piece = new AudioBuffer({ length: count, numberOfChannels: channels, sampleRate });
    for (let channel = 0; channel < channels; channel++) {
      const out = piece.getChannelData(channel);
      for (let index = 0; index < count; index++) out[index] = samples[(at + index) * channels + channel]! / 0x8000;
    }
    await track.add(piece);
  }
}

async function finish(): Promise<{ size: number }> {
  const { output, target } = running();
  await output.finalize();
  job = undefined;
  return { size: keepFile(target.buffer!) };
}

Object.assign(window as unknown as { __encode: EncodeApi; __clip: ClipApi }, { __encode: { begin, frame, sound, finish, read }, __clip: clip });
