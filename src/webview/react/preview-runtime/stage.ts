/**
 * `blacksite/stage`: what a preview imports to put something on a timeline.
 *
 * A preview that moves used to be a script with its own clock. Nobody could pause it, go back to
 * the moment they had a comment about, or see any instant of it other than the one it happened to
 * be showing, and the agent that wrote it only ever saw a single still. A stage is the smallest
 * thing that fixes that: the preview says how long it is and how to draw time `t`, and everything
 * else (playing it, scrubbing it, looking at chosen moments, saving it to a file) can be done from
 * outside. It draws nothing itself and knows nothing about 3D: three.js, a 2D canvas, SVG and
 * plain elements all work the same way.
 *
 * Runs inside the sandboxed preview frame, bundled into the preview by src/preview-modules.ts.
 */
import type { PreviewTimeline, PreviewTransport } from "../../../shared/preview-baseline";
import { framingAt, MAX_CONTROLS, moveFor, readControls, type CameraEdit, type PreviewDirection, type PreviewFraming } from "../../../shared/preview-direction";
import type { TrackReport } from "../../../shared/preview-tools";
import { encodePcm, LiveMix, mixClips, peaksOf, renderClips, reportClips, type Clip, type Master, type SoundTrack } from "./audio";
import { distanceAhead, framingOf, handles, hold, isCamera, tidyFraming, watchDrawing, type CameraLike, type SceneLike } from "./hand";

export type { SoundTrack } from "./audio";

type Quality = "draft" | "final";

export interface StageSize {
  width: number;
  height: number;
  /** For canvases: how many device pixels to draw per CSS pixel. */
  pixelRatio: number;
  /** "draft" while it plays on a card, "final" when it is being saved to a file. */
  quality: Quality;
  /** The canvas the stage made, when no `view` was given. */
  canvas?: HTMLCanvasElement;
}

export interface StageFrame extends StageSize {
  /** The shot this moment belongs to, and how far into it. */
  shot?: string;
  shotTime: number;
  shotProgress: number;
  /** 0 at the start of the whole piece, 1 at the end. */
  progress: number;
  /** Frames per second of the finished piece. */
  fps: number;
  /** This is a single picture, not one of a moving series. */
  still?: boolean;
  /** How many times to draw a frame that is being saved, for what can use it. */
  samples?: number;
  /** Where each of the stage's `controls` stands. */
  controls: Readonly<Record<string, number>>;
  /** The moment this many seconds away, kept within the same shot: a shutter never stays open across a cut. */
  near(seconds: number): { time: number; frame: StageFrame };
}

export interface Shot { name: string; at: number }

/** A slider under the picture, for something worth trying by hand. */
export interface StageControl { label?: string; min: number; max: number; value: number; step?: number; unit?: string }

export interface StageSpec {
  /** Seconds. */
  duration: number;
  /** Frames per second when saved to a file, and the length of one `step`. Default 30. */
  fps?: number;
  /** Width divided by height. Default 16 / 9. */
  aspect?: number;
  /** Named moments, in order. They mark the timeline and can be asked for by name. */
  shots?: readonly Shot[];
  /** The moment shown when it is held still. Defaults to the second shot, or the middle. */
  poster?: number;
  loop?: boolean;
  /** Begin to play when it is first seen. Default true. */
  autoplay?: boolean;
  /** The shots are steps to go through one at a time, like slides. */
  steps?: boolean;
  /** The element to show, such as a renderer's canvas. Without one, the stage makes a canvas. */
  view?: HTMLElement;
  /** Anything to wait for before the first frame: models, textures, fonts. */
  load?(): unknown;
  /** Called before the first frame and whenever the size changes. */
  resize?(size: StageSize): void;
  /** Draw this moment. Any time can be asked for, in any order. */
  draw(time: number, frame: StageFrame): unknown;
  /** For things that can only be worked out one step at a time (particles, physics): move on by
   *  `dt` seconds. The stage replays the steps up to whatever moment is asked for. */
  step?(dt: number, time: number): void;
  /** Put a stepped simulation back to its start. Needed with `step`. */
  reset?(): void;
  /** The soundtrack as one piece: Web Audio nodes ending in `out`, with times measured from 0. */
  sound?(context: BaseAudioContext, out: AudioNode): unknown;
  /** The soundtrack as several named tracks. */
  tracks?: readonly SoundTrack[];
  /** What the finished mix goes through: `master(context, input, out)`. */
  master?: Master;
  /** Up to six sliders for the user: `{ sun: { label: "Sun", min: 0, max: 8, value: 3 } }`. Read them as `frame.controls.sun`. */
  controls?: Readonly<Record<string, StageControl>>;
  /** The camera the user may take hold of. A three.js scene's is found without it. */
  camera?: CameraLike;
  scene?: SceneLike;
  /** How far ahead of the camera its subject is, when the scene knows. */
  aim?(): number | undefined;
  /** Numbers worth checking (counts, positions, sizes), handed back to whoever renders this. */
  facts?(): unknown;
  /** Things that look wrong, in words, for whoever renders this. */
  notes?(): string[];
}

/** How one moment is to be drawn. */
interface Take { quality?: Quality; still?: boolean; samples?: number }

export interface SoundSpec {
  /** Seconds, including the tail. Left out, it lasts as long as its tracks do. */
  duration?: number;
  loop?: boolean;
  /** One sound, as Web Audio nodes ending in `out`, with times measured from 0. */
  render?(context: BaseAudioContext, out: AudioNode): unknown;
  /** Several sounds heard together, each placed with `at`. */
  tracks?: readonly SoundTrack[];
  /** Several sounds to compare, heard one at a time. */
  snippets?: readonly SoundTrack[];
  master?: Master;
}

type StageInfo = PreviewTimeline;

/** What the page around the preview can do with it. */
interface StageHandle {
  info: StageInfo;
  /** The height the preview wants at its present width. */
  height(): number;
  ready: Promise<void>;
  seek(request: { time: number } & Take): Promise<void>;
  /** The mix, or one track of it, as interleaved 16-bit samples in base64. */
  pcm(track?: number): Promise<{ sampleRate: number; channels: number; data: string } | null>;
  /** Every track on its own, measured. */
  tracks(): Promise<TrackReport[]>;
  facts(): unknown;
  notes(): string[];
  /** Draw it from now on the way somebody set it by hand. */
  direct(direction: PreviewDirection | undefined): void;
}

declare global {
  interface Window {
    __previewStage?: StageHandle;
    __previewCapture?: boolean;
    /** Works out the surfaces `blacksite/look` has been asked for and not yet made. */
    __previewSurfaces?(): Promise<void>;
  }
}

const MAX_SECONDS = 600;
const LONE_SOUND_HEIGHT = 76;
const LANE_HEIGHT = 46;
/** Quiet between snippets that are heard one after another. */
const SNIPPET_GAP = 0.35;
/** How often the card hears where playback has got to. */
const TIME_REPORT_MS = 60;

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
const still = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;
const fail = (error: unknown): void => reportError(error);

function send(message: Record<string, unknown>): void {
  parent.postMessage({ ...message, __qcardPreview: true }, "*");
}

function claim(name: string, duration: number | undefined): void {
  if (window.__previewStage) throw new Error(`Only one stage() or sound() can run in a preview, so ${name}() was refused. Put everything on one: draw the picture in \`draw\` and give each sound a place in \`tracks\`.`);
  if (duration !== undefined && !(duration > 0 && duration <= MAX_SECONDS)) throw new Error(`${name}() needs \`duration\` in seconds, up to ${MAX_SECONDS}.`);
}

/** Runs once, on first use. */
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => made ??= make();
}

interface Playable {
  info: StageInfo;
  loop: boolean;
  start: number;
  autoplay: boolean;
  mix?: LiveMix;
  /** Draw a moment; resolves when it is on screen. */
  show(time: number): Promise<void>;
  onMute?(muted: ReadonlySet<number>): void;
  onDirect?(direction: PreviewDirection | undefined, edit: CameraEdit | undefined): void;
}

interface Player { obey(command: PreviewTransport): void; playFrom(time: number, until?: number): void; playing(): boolean; again(): void }

/** Plays a timeline and answers the transport on the card. */
function play({ info, loop, start, autoplay, mix, show, onMute, onDirect }: Playable): Player {
  const { duration } = info;
  let time = start;
  let playing = false;
  let audible = false;
  let since = 0;
  let from = 0;
  let until = duration;
  let reported = 0;
  let visible = true;

  const report = (): void => { reported = performance.now(); send({ status: "time", time, playing, audible }); };
  const sound = (): void => {
    if (playing && audible) mix?.start(() => time).catch(fail); else mix?.stop();
  };

  let drawing = false;
  let wanted: number | undefined;
  const draw = async (at: number): Promise<void> => {
    wanted = at;
    if (drawing) return;
    drawing = true;
    try {
      while (wanted !== undefined) {
        const next: number = wanted;
        wanted = undefined;
        await show(next);
      }
    } catch (error) {
      // A frame that throws would throw sixty times a second. Say so once and stop.
      playing = false;
      sound();
      report();
      fail(error);
    } finally { drawing = false; }
  };

  const tick = (now: number): void => {
    if (!playing) return;
    time = from + (now - since) / 1000;
    if (time >= until) {
      if (loop && until === duration) {
        from = 0;
        since = now;
        time = 0;
        sound();
      } else {
        time = until;
        playing = false;
        sound();
      }
    }
    void draw(time);
    if (!playing || now - reported >= TIME_REPORT_MS) report();
    if (playing) requestAnimationFrame(tick);
  };
  const run = (end = duration): void => {
    until = end;
    if (time >= until) time = 0;
    from = time;
    since = performance.now();
    if (!playing) { playing = true; requestAnimationFrame(tick); }
    sound();
    report();
  };
  const pause = (): void => {
    if (!playing) return;
    playing = false;
    sound();
    report();
  };
  const seek = (to: number): void => {
    time = clamp(to, 0, duration);
    from = time;
    since = performance.now();
    if (time > until) until = duration;
    void draw(time);
    if (playing) sound();
    report();
  };

  const obey = (data: PreviewTransport): void => {
    if (data.__qcardTransport === "direct") {
      onDirect?.(data.direction, data.edit);
      // A camera is framed on a moment that holds still.
      if (data.edit) pause();
      if (!playing) void draw(time);
      return;
    }
    if (Array.isArray(data.muted)) {
      const muted = new Set(data.muted.map(Number));
      mix?.mute(muted);
      onMute?.(muted);
      if (!playing) void draw(time);
    }
    if (typeof data.audible === "boolean" && data.audible !== audible) {
      audible = data.audible;
      sound();
      report();
    }
    if (typeof data.time === "number") seek(data.time);
    if (data.__qcardTransport === "play" && !playing) run();
    if (data.__qcardTransport === "pause") pause();
  };

  // Several scenes on one card would all draw at once; the ones nobody can see wait.
  let resume = false;
  new IntersectionObserver((entries) => {
    const now = entries[entries.length - 1]!.isIntersecting;
    if (now === visible) return;
    visible = now;
    if (!visible) { resume = playing && !audible; if (resume) pause(); } else if (resume) run();
  }).observe(document.documentElement);
  if (autoplay && !still()) run(); else report();

  return {
    obey,
    playFrom: (at, end) => { audible = true; seek(at); run(end); },
    playing: () => playing,
    again: () => { void draw(time); },
  };
}

/** Everything a stage and a sound have in common once they can draw a moment. */
function present(options: {
  info: StageInfo;
  height: () => number;
  start: number;
  loop: boolean;
  autoplay: boolean;
  clips?: () => Promise<Clip[]>;
  master?: Master;
  ready: Promise<unknown>;
  show: (time: number, take: Take) => Promise<void>;
  facts?: () => unknown;
  notes?: () => string[];
  onMute?: (muted: ReadonlySet<number>) => void;
  onDirect?: (direction: PreviewDirection | undefined, edit?: CameraEdit) => void;
  onPlayer?: (player: Player) => void;
}): void {
  const { info, height, start, clips, master } = options;
  const mixed = once(async () => mixClips(await clips!(), info.duration, master));
  const announce = (): void => send({ status: "timeline", ...info });
  // The controls are on the card before a heavy scene has loaded, and a click that early counts.
  const early: PreviewTransport[] = [];
  let obey = (command: PreviewTransport): void => {
    // How it is to be drawn is worth knowing before the first picture.
    if (command.__qcardTransport === "direct" && !command.edit) options.onDirect?.(command.direction);
    else early.push(command);
  };
  window.addEventListener("message", (event) => {
    const data = event.data as PreviewTransport | null;
    if (event.source === parent && typeof data?.__qcardTransport === "string") obey(data);
  });
  if (info.duration) announce();
  const begin = options.ready.then(() => options.show(start, {}));
  window.__previewStage = {
    info,
    height,
    ready: begin,
    seek: ({ time, ...take }) => options.show(clamp(time, 0, info.duration), take),
    pcm: async (track) => {
      if (!clips) return null;
      return encodePcm(track === undefined ? await mixed() : (await clips())[track]!.buffer);
    },
    tracks: async () => (clips ? reportClips(await clips()) : []),
    facts: () => options.facts?.(),
    notes: () => options.notes?.() ?? [],
    direct: (direction) => options.onDirect?.(direction),
  };
  begin.then(() => {
    announce();
    send({ status: "drawn" });
    // Looked at from outside, one moment at a time: nothing may move on its own.
    if (window.__previewCapture) return;
    const player = play({
      info, loop: options.loop, start, autoplay: options.autoplay,
      ...(clips ? { mix: new LiveMix(clips, master) } : {}),
      show: (time) => options.show(time, {}),
      onMute: options.onMute,
      onDirect: options.onDirect,
    });
    options.onPlayer?.(player);
    obey = player.obey;
    early.splice(0).forEach(obey);
  }).catch(fail);
}

function shotAt(shots: readonly Shot[], time: number, duration: number) {
  const index = shots.findLastIndex((shot) => shot.at <= time);
  if (index < 0) return { shotTime: time, shotProgress: time / duration };
  const { name, at } = shots[index]!;
  const end = shots[index + 1]?.at ?? duration;
  return { shot: name, shotTime: time - at, shotProgress: end > at ? clamp((time - at) / (end - at), 0, 1) : 1 };
}

/** When the shot that this moment belongs to begins and ends. */
function shotSpan(shots: readonly Shot[], time: number, duration: number): [number, number] {
  const index = shots.findLastIndex((shot) => shot.at <= time);
  return [index < 0 ? 0 : shots[index]!.at, shots[index + 1]?.at ?? duration];
}

/** Put a picture on a timeline. */
export function stage(spec: StageSpec): void {
  if (!spec?.duration) throw new Error("stage() needs `duration` in seconds.");
  claim("stage", spec.duration);
  if (typeof spec.draw !== "function") throw new Error("stage() needs `draw(time, frame)`.");
  if (spec.step && !spec.reset) throw new Error("A stage with `step` also needs `reset`, so that going back in time can replay it.");
  if (spec.camera && !isCamera(spec.camera)) throw new Error("`camera` takes the scene's PerspectiveCamera.");
  const offered = Object.entries(spec.controls ?? {});
  const controls = readControls(offered.map(([key, control]) => ({ ...control, key })));
  if (offered.length > MAX_CONTROLS) throw new Error(`A stage offers at most ${MAX_CONTROLS} controls; this has ${offered.length}.`);
  const unread = offered.find(([key]) => !controls.some((control) => control.key === key));
  if (unread) throw new Error(`The control "${unread[0]}" needs numbers for \`min\`, \`max\` and \`value\`, with \`min\` below \`max\`.`);
  const { duration } = spec;
  const fps = clamp(Math.round(spec.fps ?? 30), 1, 120);
  const aspect = spec.aspect && spec.aspect > 0 ? spec.aspect : 16 / 9;
  const shots = [...(spec.shots ?? [])]
    .map(({ name, at }) => ({ name: String(name), at: clamp(Number(at) || 0, 0, duration) }))
    .sort((a, b) => a.at - b.at);
  const tracks: SoundTrack[] = [...(spec.sound ? [{ name: "Sound", render: (context: BaseAudioContext, out: AudioNode) => spec.sound!(context, out) }] : []), ...(spec.tracks ?? [])];
  const made = spec.view ? undefined : document.createElement("canvas");
  const view = spec.view ?? made!;

  const frame = document.createElement("div");
  frame.style.cssText = "position:fixed;inset:0;margin:auto;overflow:hidden";
  frame.appendChild(view);
  if (made) made.style.cssText = "display:block;width:100%;height:100%";
  document.body.style.margin = "0";
  document.body.appendChild(frame);

  let size: StageSize = { width: 0, height: 0, pixelRatio: 1, quality: "draft" };
  const fit = (quality: Quality): void => {
    const across = document.documentElement.clientWidth || innerWidth;
    // A card frame starts short and grows to the height asked for, so never lay out at nothing.
    const width = Math.max(1, Math.round(innerHeight > 0 ? Math.min(across, innerHeight * aspect) : across));
    const height = Math.max(1, Math.round(width / aspect));
    // A saved file is drawn at twice its size and scaled down, which smooths edges a live scene
    // cannot afford to. Past 1080p there are pixels enough already.
    const pixelRatio = quality === "final" && width <= 1920 ? 2 : Math.min(devicePixelRatio || 1, 2);
    if (size.width === width && size.height === height && size.pixelRatio === pixelRatio && size.quality === quality) return;
    size = { width, height, pixelRatio, quality, ...(made ? { canvas: made } : {}) };
    frame.style.width = `${width}px`;
    frame.style.height = `${height}px`;
    if (made) {
      made.width = Math.round(width * pixelRatio);
      made.height = Math.round(height * pixelRatio);
    }
    spec.resize?.(size);
  };

  let steps = 0;
  let started = false;
  const settle = (time: number): void => {
    if (!spec.step) return;
    const due = Math.round(time * fps);
    if (!started || due < steps) { spec.reset!(); steps = 0; started = true; }
    for (; steps < due; steps++) spec.step(1 / fps, steps / fps);
  };

  // ── Set by hand ──
  let direction: PreviewDirection | undefined;
  let edit: CameraEdit | undefined;
  /** The framing in the user's hands, exact; what is drawn and reported is rounded. */
  let inHand: PreviewFraming | undefined;
  let letGo: (() => void) | undefined;
  let player: Player | undefined;
  let positions: Readonly<Record<string, number>> = {};
  const setPositions = (): void => {
    const next = Object.fromEntries(controls.map(({ key, min, max, value }) => [key, clamp(direction?.controls?.[key] ?? value, min, max)]));
    // A simulation run with other settings has another past.
    if (controls.some(({ key }) => next[key] !== positions[key])) started = false;
    positions = next;
  };
  setPositions();
  /** The camera each shot is seen through: the scene's one, or whichever it turned out to draw with. */
  const cameras = new Map<string | undefined, { camera: CameraLike; scene?: SceneLike }>();
  const cameraOf = (shot: string | undefined) => (spec.camera ? { camera: spec.camera, scene: spec.scene } : cameras.get(shot));
  let held: CameraLike | undefined;
  const place = (at: number): boolean => {
    const { shot, shotProgress } = shotAt(shots, at, duration);
    const move = moveFor(direction, shot);
    const framing = edit && edit.shot === shot ? inHand && tidyFraming(inHand) : move && framingAt(move, shotProgress);
    const camera = cameraOf(shot)?.camera;
    if (held && held !== camera) hold(held, undefined);
    held = camera;
    if (camera) hold(camera, framing);
    return !!framing;
  };
  let telling = 0;
  const tell = (): void => {
    if (telling) return;
    telling = requestAnimationFrame(() => { telling = 0; if (inHand) send({ status: "framing", framing: tidyFraming(inHand) }); });
  };
  const direct = (next: PreviewDirection | undefined, editing?: CameraEdit): void => {
    direction = next;
    setPositions();
    edit = editing;
    // Without a framing to start from, the scene's own is read off the next picture.
    const move = editing && moveFor(next, editing.shot);
    inHand = move && (move[editing.end] ?? move.from);
    if (editing) {
      letGo ??= handles(frame, () => cameraOf(edit?.shot)?.camera, () => inHand, (framing) => { inHand = framing; tell(); player?.again(); });
    } else {
      letGo?.();
      letGo = undefined;
    }
  };

  const show = async (time: number, { quality = "draft", still, samples }: Take): Promise<void> => {
    fit(quality);
    settle(time);
    const [from, to] = shotSpan(shots, time, duration);
    const frameAt = (at: number): StageFrame => ({
      ...size, ...shotAt(shots, at, duration), progress: at / duration, fps, still, samples, controls: positions,
      near: (seconds) => {
        const there = seconds ? clamp(at + seconds, from, Math.max(from, to - 1e-4)) : at;
        place(there);
        return { time: there, frame: frameAt(there) };
      },
    });
    const framed = place(time);
    const seen = await watchDrawing(() => spec.draw(time, frameAt(time)));
    const { shot } = shotAt(shots, time, duration);
    if (!spec.camera && seen && cameras.get(shot)?.camera !== seen.camera) {
      cameras.set(shot, seen);
      info.camera = true;
      if (framed && place(time)) await spec.draw(time, frameAt(time));
    }
    const eye = cameraOf(shot);
    if (edit && edit.shot === shot && !inHand && eye) {
      inHand = framingOf(eye.camera, spec.aim?.() ?? distanceAhead(eye.camera, eye.scene));
      tell();
      player?.again();
    }
  };

  const poster = clamp(spec.poster ?? shots.find((shot) => shot.at > 0)?.at ?? duration / 2, 0, duration);
  const info: StageInfo = {
    kind: "scene", duration, fps, aspect, shots, sound: tracks.length > 0, tracks: tracks.map(({ name, at = 0 }) => ({ name, at })),
    ...(spec.steps ? { steps: true } : {}), ...(spec.camera ? { camera: true } : {}), ...(controls.length ? { controls } : {}),
  };
  present({
    info,
    height: () => Math.round((document.documentElement.clientWidth || innerWidth) / aspect),
    // Played, it opens at the beginning; held still, it opens on something worth looking at.
    start: window.__previewCapture || still() ? poster : 0,
    loop: spec.loop !== false,
    autoplay: spec.autoplay !== false,
    ...(tracks.length ? { clips: once(() => renderClips(tracks, duration)) } : {}),
    master: spec.master,
    ready: Promise.resolve().then(() => spec.load?.()).then(() => window.__previewSurfaces?.()),
    show,
    facts: spec.facts && (() => spec.facts!()),
    notes: spec.notes && (() => spec.notes!()),
    onDirect: direct,
    onPlayer: (ready) => { player = ready; },
  });
  addEventListener("resize", () => { if (player && !player.playing()) player.again(); });
}

/** Put one sound, several together, or several to compare on a timeline, drawn as waveforms. */
export function sound(spec: SoundSpec): void {
  claim("sound", spec?.duration);
  const compared = !!spec.snippets?.length;
  const sources: SoundTrack[] = compared ? [...spec.snippets!]
    : [...(spec.render ? [{ name: "Sound", render: (context: BaseAudioContext, out: AudioNode) => spec.render!(context, out) }] : []), ...(spec.tracks ?? [])];
  if (!sources.length) throw new Error("sound() needs `render`, `tracks` or `snippets`.");
  if (spec.render && !spec.duration) throw new Error("sound() needs `duration` in seconds when it is built with `render`.");
  const lanes = sources.length;
  const tall = lanes === 1 ? LONE_SOUND_HEIGHT : lanes * LANE_HEIGHT;
  const canvas = document.createElement("canvas");
  canvas.style.cssText = `display:block;width:100%;height:${tall}px;cursor:pointer`;
  document.body.style.margin = "0";
  document.body.style.padding = "0";
  document.body.appendChild(canvas);

  const info: StageInfo = { kind: "sound", duration: spec.duration ?? 0, fps: 30, shots: [], sound: true, tracks: [], ...(compared ? { compared } : {}) };
  let muted: ReadonlySet<number> = new Set();
  const clips = once(async () => {
    const made = await renderClips(compared ? sources.map((track) => ({ ...track, at: 0 })) : sources, compared ? undefined : spec.duration);
    if (compared) {
      let at = 0;
      for (const clip of made) { clip.at = at; at += clip.seconds + SNIPPET_GAP; }
      info.shots = made.map(({ name, at }) => ({ name, at }));
    }
    info.duration = compared || !spec.duration ? Math.max(...made.map((clip) => clip.at + clip.seconds)) : spec.duration;
    info.tracks = made.map(({ name, at, seconds }) => ({ name, at, seconds }));
    return made;
  });
  let ready: Clip[] = [];
  /** The stretch of time a lane covers: the whole piece, or in a comparison its own snippet. */
  const span = (clip: Clip): [number, number] => (compared ? [clip.at, clip.seconds] : [0, info.duration]);
  let drawn: { width: number; peaks: number[][] } | undefined;

  const show = (time: number): Promise<void> => {
    const ratio = Math.min(devicePixelRatio || 1, 2);
    const width = Math.max(1, canvas.clientWidth || innerWidth);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(tall * ratio);
    const pen = canvas.getContext("2d")!;
    pen.scale(ratio, ratio);
    const style = getComputedStyle(document.documentElement);
    const colour = (name: string, fallback: string): string => style.getPropertyValue(name).trim() || fallback;
    const played = colour("--bs-accent", "#4daafc");
    const rest = colour("--bs-muted", "#8b8b8b");
    const pitch = 3;
    if (drawn?.width !== width) {
      drawn = { width, peaks: ready.map((clip) => peaksOf(clip.buffer, Math.max(1, Math.round(((clip.seconds / span(clip)[1]) * width) / pitch)))) };
    }
    const lane = tall / lanes;
    ready.forEach((clip, index) => {
      const top = index * lane;
      const [from, length] = span(clip);
      const label = lanes > 1 ? 15 : 0;
      const room = lane - label - 8;
      pen.globalAlpha = muted.has(index) ? 0.35 : 1;
      if (label) {
        pen.font = `11px ${style.getPropertyValue("--bs-font") || "system-ui, sans-serif"}`;
        pen.textBaseline = "middle";
        pen.fillStyle = rest;
        pen.fillText(clip.name, 2, top + 9, width - 60);
        pen.textAlign = "right";
        pen.fillText(`${Number(clip.seconds.toFixed(2))}s`, width - 2, top + 9);
        pen.textAlign = "left";
      }
      const left = ((clip.at - from) / length) * width;
      drawn!.peaks[index]!.forEach((peak, slice) => {
        const x = left + slice * pitch;
        const at = from + (x / width) * length;
        const height = Math.max(1, Math.min(1, peak) * room);
        pen.fillStyle = at < time ? played : rest;
        pen.fillRect(x, top + label + 4 + (room - height) / 2, 2, height);
      });
    });
    pen.globalAlpha = 1;
    return Promise.resolve();
  };

  present({
    info,
    height: () => tall,
    start: 0,
    loop: spec.loop === true,
    autoplay: false,
    clips,
    master: spec.master,
    ready: clips().then((made) => { ready = made; }),
    show,
    onMute: (now) => { muted = now; },
    onPlayer: (player) => {
      canvas.addEventListener("pointerdown", (event) => {
        const box = canvas.getBoundingClientRect();
        const clip = ready[clamp(Math.floor(((event.clientY - box.top) / box.height) * lanes), 0, lanes - 1)]!;
        const [from, length] = span(clip);
        player.playFrom(from + ((event.clientX - box.left) / box.width) * length, compared ? clip.at + clip.seconds : undefined);
      });
      new ResizeObserver(() => { if (!player.playing()) player.again(); }).observe(canvas);
    },
  });
}
