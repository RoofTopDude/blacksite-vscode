/**
 * What the host asks of the pages it opens out of sight: one that hosts a preview being checked
 * (webview/react/preview-runtime/capture.ts) and one that puts a video file together (encode.ts).
 *
 * Types only, shared so the two sides cannot disagree across a call that carries plain JSON.
 */
import type { SoundFacts } from "./sound-analysis.js";

export interface MomentPicture { url: string; label: string }
export interface MomentStats {
  /** The one colour the whole picture is, when it is a single flat colour. */
  flat?: string;
  /** How much of the picture differs from the moment before it, 0 to 1. */
  changed?: number;
}
export interface SheetResult { sheet: string; moments: MomentStats[] }

export type SoundSource =
  | { pcm: string; sampleRate: number; channels: number }
  /** A sound file of any type the browser can read, in base64. */
  | { file: string };
export interface SoundResult { facts: SoundFacts; picture: string }

/** One of several sounds, drawn as a strip under the mix. */
export interface SoundLane { name: string; at: number; seconds: number; peaks: number[] }

/** What a stage says about each of its tracks (webview/react/preview-runtime/audio.ts). */
export interface TrackReport extends SoundLane { facts: SoundFacts }

export interface CaptureApi {
  /** Without `cell`, only measures. `below` is a picture to put under the moments. */
  sheet(request: { pictures: MomentPicture[]; columns: number; cell: number; below?: string }): Promise<SheetResult>;
  hear(request: { source: SoundSource; title: string; lanes?: SoundLane[] }): Promise<SoundResult>;
}

export interface VideoRequest {
  format: "webm" | "mp4";
  width: number;
  height: number;
  fps: number;
  sound?: { sampleRate: number; channels: number };
}

export interface EncodeApi {
  /** Null when it is ready, otherwise why this browser cannot make the file. */
  begin(request: VideoRequest): Promise<string | null>;
  frame(request: { data: string; type: string }): Promise<void>;
  /** Interleaved 16-bit samples in base64. */
  sound(request: { data: string }): Promise<void>;
  finish(): Promise<{ size: number }>;
  /** The finished file, a piece at a time, in base64. */
  read(request: { from: number; length: number }): string;
}
