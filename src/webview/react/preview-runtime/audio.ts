/**
 * The sound half of `blacksite/stage`: named tracks, each made from a file or built from Web Audio
 * nodes, laid on one timeline and mixed.
 *
 * Every track is rendered on its own first, with its own clock starting at 0. That is what makes
 * several of them workable at once: one can be moved, muted, measured or saved without the others,
 * and a snippet written for one place on the timeline sounds the same at another.
 */
import type { TrackReport } from "../../../shared/preview-tools";
import { measureSound } from "../../../shared/sound-analysis";

export const SAMPLE_RATE = 48_000;

export interface SoundTrack {
  name: string;
  /** A sound file imported into the preview, or samples made by hand. */
  src?: string | ArrayBuffer | AudioBuffer;
  /** Build it as Web Audio nodes ending in `out`. Times are measured from the track's own start. */
  render?(context: BaseAudioContext, out: AudioNode): unknown;
  /** When it starts, in seconds. Default 0. */
  at?: number;
  /** How long it lasts. Defaults to the file's length, or to the end of the piece. */
  duration?: number;
  /** Where in the file to begin. */
  from?: number;
  /** Speed of a file; 2 is twice as fast and an octave up. */
  rate?: number;
  loop?: boolean;
  /** 1 is as it is. */
  gain?: number;
  /** -1 left, 1 right. */
  pan?: number;
  fadeIn?: number;
  fadeOut?: number;
}

/** Shapes the whole mix: a compressor, a reverb, a final level. */
export type Master = (context: BaseAudioContext, input: AudioNode, out: AudioNode) => unknown;

export interface Clip { name: string; at: number; seconds: number; buffer: AudioBuffer }

const PEAKS = 380;

async function decode({ name, src }: SoundTrack): Promise<AudioBuffer> {
  if (src instanceof AudioBuffer) return src;
  try {
    const data = typeof src === "string" ? await (await fetch(src)).arrayBuffer() : src!.slice(0);
    return await new OfflineAudioContext(2, 1, SAMPLE_RATE).decodeAudioData(data);
  } catch (error) {
    throw new Error(`The track "${name}" could not be read as a sound file.`, { cause: error });
  }
}

/** Render one track. `total` is the length of the piece, when that is already known. */
async function renderClip(track: SoundTrack, total: number | undefined): Promise<Clip> {
  const { name, render } = track;
  if (!track.src && !render) throw new Error(`The track "${name}" needs \`src\` or \`render\`.`);
  const at = Math.max(0, track.at ?? 0);
  const file = track.src ? await decode(track) : undefined;
  const rate = track.rate && track.rate > 0 ? track.rate : 1;
  const from = Math.max(0, track.from ?? 0);
  const natural = file && !track.loop ? (file.duration - from) / rate : undefined;
  const wanted = track.duration ?? natural ?? (total === undefined ? undefined : total - at);
  if (wanted === undefined) throw new Error(`The track "${name}" needs \`duration\`: nothing else says how long it is.`);
  const seconds = total === undefined ? wanted : Math.min(wanted, total - at);
  if (!(seconds > 0)) throw new Error(`The track "${name}" has nothing to play: it starts at ${at} s${total === undefined ? "" : `, and the piece ends at ${total} s`}.`);

  const context = new OfflineAudioContext(2, Math.max(1, Math.ceil(seconds * SAMPLE_RATE)), SAMPLE_RATE);
  const level = context.createGain();
  if (track.pan) {
    const place = context.createStereoPanner();
    place.pan.value = Math.min(1, Math.max(-1, track.pan));
    level.connect(place).connect(context.destination);
  } else {
    // A panner left in the middle still takes 3 dB off anything mono.
    level.connect(context.destination);
  }
  const gain = track.gain ?? 1;
  const fadeIn = Math.min(seconds, Math.max(0, track.fadeIn ?? 0));
  const fadeOut = Math.min(seconds - fadeIn, Math.max(0, track.fadeOut ?? 0));
  level.gain.setValueAtTime(fadeIn ? 0 : gain, 0);
  if (fadeIn) level.gain.linearRampToValueAtTime(gain, fadeIn);
  if (fadeOut) level.gain.setValueAtTime(gain, seconds - fadeOut).linearRampToValueAtTime(0, seconds);
  if (file) {
    const source = context.createBufferSource();
    source.buffer = file;
    source.playbackRate.value = rate;
    source.loop = track.loop === true;
    if (source.loop) { source.loopStart = from; source.loopEnd = file.duration; }
    source.connect(level);
    source.start(0, from);
  }
  await render?.(context, level);
  return { name, at, seconds, buffer: await context.startRendering() };
}

export function renderClips(tracks: readonly SoundTrack[], total: number | undefined): Promise<Clip[]> {
  const seen = new Set<string>();
  const named = tracks.map((track, index) => {
    let name = String(track.name || `Track ${index + 1}`).slice(0, 60);
    for (let n = 2; seen.has(name); n++) name = `${track.name} ${n}`;
    seen.add(name);
    return { ...track, name };
  });
  return Promise.all(named.map((track) => renderClip(track, total)));
}

/** All the clips together as one buffer. */
export async function mixClips(clips: readonly Clip[], total: number, master?: Master): Promise<AudioBuffer> {
  const context = new OfflineAudioContext(2, Math.ceil(total * SAMPLE_RATE), SAMPLE_RATE);
  const input = context.createGain();
  if (master) await master(context, input, context.destination); else input.connect(context.destination);
  for (const clip of clips) {
    const source = context.createBufferSource();
    source.buffer = clip.buffer;
    source.connect(input);
    source.start(clip.at);
  }
  return context.startRendering();
}

/** The loudest sample in each of `count` slices, for drawing. */
export function peaksOf(buffer: AudioBuffer, count: number): number[] {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index));
  return Array.from({ length: count }, (_, slice) => {
    const end = Math.floor(((slice + 1) / count) * buffer.length);
    let peak = 0;
    for (let i = Math.floor((slice / count) * buffer.length); i < end; i++) for (const channel of channels) peak = Math.max(peak, Math.abs(channel[i]!));
    return peak;
  });
}

export function reportClips(clips: readonly Clip[]): TrackReport[] {
  return clips.map(({ name, at, seconds, buffer }) => ({
    name, at, seconds,
    facts: measureSound({ sampleRate: buffer.sampleRate, channels: Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i)) }),
    peaks: peaksOf(buffer, PEAKS).map((peak) => Number(peak.toFixed(3))),
  }));
}

export function encodePcm(buffer: AudioBuffer): { sampleRate: number; channels: number; data: string } {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index));
  const samples = new Int16Array(buffer.length * channels.length);
  for (let i = 0, at = 0; i < buffer.length; i++) {
    for (const channel of channels) samples[at++] = Math.round(Math.min(1, Math.max(-1, channel[i]!)) * 32_767);
  }
  const bytes = new Uint8Array(samples.buffer);
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { sampleRate: buffer.sampleRate, channels: channels.length, data: btoa(text) };
}

/** Plays the clips live, each through its own level so one can be muted while the rest carry on. */
export class LiveMix {
  private context?: AudioContext;
  private sources: AudioBufferSourceNode[] = [];
  private levels: GainNode[] = [];
  private muted: ReadonlySet<number> = new Set();
  private turn = 0;

  constructor(private readonly clips: () => Promise<Clip[]>, private readonly master?: Master) {}

  stop(): void {
    this.turn++;
    for (const source of this.sources) { try { source.stop(); } catch { /* it had already ended */ } }
    for (const level of this.levels) level.disconnect();
    this.sources = [];
    this.levels = [];
  }

  mute(muted: ReadonlySet<number>): void {
    this.muted = muted;
    this.levels.forEach((level, index) => level.gain.setTargetAtTime(muted.has(index) ? 0 : 1, this.context!.currentTime, 0.01));
  }

  /** Start at the moment `now()` gives once everything is ready to sound. */
  async start(now: () => number): Promise<void> {
    this.stop();
    const turn = this.turn;
    const clips = await this.clips();
    this.context ??= new AudioContext({ sampleRate: SAMPLE_RATE });
    const { context } = this;
    if (context.state === "suspended") await context.resume();
    const input = context.createGain();
    if (this.master) await this.master(context, input, context.destination); else input.connect(context.destination);
    if (turn !== this.turn) { input.disconnect(); return; }
    const time = now();
    clips.forEach((clip, index) => {
      const level = context.createGain();
      level.gain.value = this.muted.has(index) ? 0 : 1;
      level.connect(input);
      this.levels.push(level);
      if (time >= clip.at + clip.seconds) return;
      const source = context.createBufferSource();
      source.buffer = clip.buffer;
      source.connect(level);
      source.start(context.currentTime + Math.max(0, clip.at - time), Math.max(0, time - clip.at));
      this.sources.push(source);
    });
    this.levels.push(input);
  }
}
