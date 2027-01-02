/**
 * What the host asks of the pages it opens out of sight: one that hosts a preview being checked
 * (webview/react/preview-runtime/capture.ts) and one that puts a video file together (encode.ts).
 *
 * Types only, shared so the two sides cannot disagree across a call that carries plain JSON.
 */
import type { DiagramInk, DiagramTheme } from "./diagram-theme.js";
import type { MotionFacts } from "./motion-analysis.js";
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
  /** Sound that is not compressed, for an .mp4 to be heard in VS Code (src/video/playable.ts). */
  rawSound?: boolean;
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

/** How a page came out, measured (webview/react/preview-runtime/layout.ts). */
export interface LayoutReport {
  findings: string[];
  texts: number;
  words: number;
  /** The smallest text on the page, in page pixels. */
  smallestText?: number;
}

export interface ShowRequest {
  svg: string;
  width: number;
  background: string;
  dark: boolean;
  /** Text under this many pixels is reported. */
  smallest: number;
}

/** Offered by the page that draws charts and diagrams (webview/react/preview-runtime/drawing.ts). */
export interface DrawingApi {
  /** `script` is where Mermaid itself is read from, the first time it is needed. */
  mermaid(request: { source: string; theme: DiagramTheme; font: string; script: string; /** The colours of a deck. */ ink?: DiagramInk & { accent: string } }): Promise<{ svg: string; width: number; height: number } | { error: string }>;
  show(request: ShowRequest): Promise<LayoutReport & { height: number }>;
}

/** What a video file holds. */
export interface VideoFacts { duration: number; width: number; height: number; fps: number; video: string; audio?: string }

/** Numbered pictures served at `url`/0, `url`/1…, read as one video from then on. */
export interface SeriesRequest { url: string; count: number; fps: number; sound?: string }

/** Part of a picture, as shares of it. `height` is the same share as `width` unless given. */
export interface PicturePart { x: number; y: number; width: number; height?: number }

export interface ClipPart { url: string; from?: number; to?: number }

/** One file made of these parts, one after another. */
export interface ClipRequest { parts: ClipPart[]; format: "webm" | "mp4"; width?: number; height?: number; fps?: number; mute?: boolean; /** As in {@link VideoRequest}. */ rawSound?: boolean; /** What a different shape does: bars at the sides, or the edges cut off. */ fit?: "contain" | "cover" }

export interface ClipMade { size: number; seconds: number; width: number; height: number; fps: number; sound: boolean; parts: number[] }

/** Offered by the encoder's page for files it is served (webview/react/preview-runtime/clip.ts). */
export interface ClipApi {
  facts(request: { url: string }): Promise<VideoFacts>;
  series(request: SeriesRequest): Promise<VideoFacts>;
  /** JPEG data URLs, one for each time: the whole picture at most its own size, or a part of it large. */
  frames(request: { url: string; times: number[]; width: number; part?: PicturePart }): Promise<string[]>;
  /** What moves, stops, jumps and flashes, from at most `most` frames. */
  motion(request: { url: string; most: number }): Promise<MotionFacts>;
  sound(request: { url: string }): Promise<{ sampleRate: number; channels: number; data: string } | null>;
  /** The finished file is read with {@link EncodeApi.read}. */
  cut(request: ClipRequest): Promise<ClipMade>;
}
