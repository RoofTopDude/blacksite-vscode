/**
 * Turns frames and samples into a video file, using the encoders built into the browser.
 *
 * Runs in a page of its own that the preview never touches. Frames arrive one at a time as
 * pictures, so a long piece is never held in memory all at once.
 */
import * as mp4 from "mp4-muxer";
import * as webm from "webm-muxer";
import type { EncodeApi, VideoRequest } from "../../../shared/preview-tools";

interface Job {
  request: VideoRequest;
  video: VideoEncoder;
  audio?: AudioEncoder;
  frames: number;
  failure?: Error;
  finish(): ArrayBuffer;
}

let job: Job | undefined;
let file: Uint8Array<ArrayBuffer> | undefined;

function bytes(base64: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

/** The first of these the browser can encode at this size. Larger pictures need higher levels. */
async function pickVideo(request: VideoRequest): Promise<VideoEncoderConfig | undefined> {
  const { width, height, fps, format } = request;
  const codecs = format === "webm"
    ? ["vp09.00.51.08", "vp09.00.41.08", "vp09.00.31.08", "vp8"]
    : ["avc1.640034", "avc1.640033", "avc1.64002a", "avc1.640028", "avc1.4d0034", "avc1.42e01f"];
  // About 0.14 bits per pixel: visually clean for rendered scenes, which compress well.
  const bitrate = Math.round(Math.min(60e6, Math.max(2e6, width * height * fps * 0.14)));
  for (const codec of codecs) {
    const config: VideoEncoderConfig = { codec, width, height, bitrate, framerate: fps, latencyMode: "quality" };
    if ((await VideoEncoder.isConfigSupported(config).catch(() => null))?.supported) return config;
  }
  return undefined;
}

async function pickAudio(request: VideoRequest): Promise<AudioEncoderConfig | undefined> {
  const { sampleRate, channels } = request.sound!;
  for (const codec of request.format === "webm" ? ["opus"] : ["mp4a.40.2", "opus"]) {
    const config: AudioEncoderConfig = { codec, sampleRate, numberOfChannels: channels, bitrate: 192_000 };
    if ((await AudioEncoder.isConfigSupported(config).catch(() => null))?.supported) return config;
  }
  return undefined;
}

async function begin(request: VideoRequest): Promise<string | null> {
  if (typeof VideoEncoder === "undefined") return "this browser has no video encoder";
  const videoConfig = await pickVideo(request);
  if (!videoConfig) return `this browser cannot encode ${request.format} at ${request.width}×${request.height}`;
  const audioConfig = request.sound ? await pickAudio(request) : undefined;
  if (request.sound && !audioConfig) return `this browser cannot encode sound for ${request.format}`;
  file = undefined;

  const { width, height, fps } = request;
  const audio = audioConfig && { sampleRate: audioConfig.sampleRate, numberOfChannels: audioConfig.numberOfChannels };
  let muxer: { addVideoChunk(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata): void; addAudioChunk(chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata): void };
  let finish: () => ArrayBuffer;
  if (request.format === "webm") {
    const target = new webm.ArrayBufferTarget();
    const made = new webm.Muxer({
      target,
      video: { codec: videoConfig.codec === "vp8" ? "V_VP8" : "V_VP9", width, height, frameRate: fps },
      ...(audio ? { audio: { codec: "A_OPUS", ...audio } } : {}),
      firstTimestampBehavior: "offset",
    });
    muxer = made;
    finish = () => { made.finalize(); return target.buffer; };
  } else {
    const target = new mp4.ArrayBufferTarget();
    const made = new mp4.Muxer({
      target,
      video: { codec: "avc", width, height, frameRate: fps },
      ...(audio ? { audio: { codec: audioConfig!.codec === "opus" ? "opus" : "aac", ...audio } } : {}),
      fastStart: "in-memory",
      firstTimestampBehavior: "offset",
    });
    muxer = made;
    finish = () => { made.finalize(); return target.buffer; };
  }

  const current: Job = {
    request,
    frames: 0,
    finish,
    video: new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (error) => { current.failure ??= error; },
    }),
  };
  current.video.configure(videoConfig);
  if (audioConfig) {
    current.audio = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: (error) => { current.failure ??= error; },
    });
    current.audio.configure(audioConfig);
  }
  job = current;
  return null;
}

function running(): Job {
  if (!job) throw new Error("No video was started.");
  if (job.failure) throw job.failure;
  return job;
}

async function frame({ data, type }: { data: string; type: string }): Promise<void> {
  const { request, video, frames } = running();
  const picture = await createImageBitmap(new Blob([bytes(data)], { type }), { resizeWidth: request.width, resizeHeight: request.height });
  const timestamp = Math.round((frames * 1e6) / request.fps);
  const image = new VideoFrame(picture, { timestamp, duration: Math.round(1e6 / request.fps) });
  picture.close();
  // A key frame every two seconds keeps the finished file quick to scrub.
  video.encode(image, { keyFrame: frames % Math.max(1, Math.round(request.fps * 2)) === 0 });
  image.close();
  job!.frames++;
  while (video.encodeQueueSize > 8) await new Promise((resolve) => setTimeout(resolve, 2));
}

function sound({ data }: { data: string }): Promise<void> {
  const { request, audio } = running();
  if (!audio || !request.sound) return Promise.resolve();
  const { sampleRate, channels } = request.sound;
  const samples = new Int16Array(bytes(data).buffer);
  const total = samples.length / channels;
  const piece = sampleRate;
  for (let at = 0; at < total; at += piece) {
    const count = Math.min(piece, total - at);
    const block = new AudioData({
      format: "s16", sampleRate, numberOfChannels: channels, numberOfFrames: count,
      timestamp: Math.round((at * 1e6) / sampleRate),
      data: samples.slice(at * channels, (at + count) * channels),
    });
    audio.encode(block);
    block.close();
  }
  return Promise.resolve();
}

async function finish(): Promise<{ size: number }> {
  const current = running();
  await current.video.flush();
  await current.audio?.flush();
  if (current.failure) throw current.failure;
  file = new Uint8Array(current.finish());
  current.video.close();
  current.audio?.close();
  job = undefined;
  return { size: file.byteLength };
}

function read({ from, length }: { from: number; length: number }): string {
  const piece = file?.subarray(from, from + length) ?? new Uint8Array();
  let text = "";
  for (let i = 0; i < piece.length; i += 0x8000) text += String.fromCharCode(...piece.subarray(i, i + 0x8000));
  return btoa(text);
}

(window as unknown as { __encode: EncodeApi }).__encode = { begin, frame, sound, finish, read };
