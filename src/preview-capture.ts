/**
 * Looks at a preview that has been opened out of sight: which moments to see, what they show, and
 * what the soundtrack measures.
 *
 * One still answers "does it draw". It says nothing about a camera move, whether anything moves at
 * all, or what is heard. A preview built on `blacksite/stage` can be put at any moment exactly;
 * anything else is given a clock that only moves when told to.
 */
import type { DocumentPage } from "./chromium-runner.js";
import type { MotionFacts } from "./shared/motion-analysis.js";
import { readPreviewTimeline, type PreviewTimeline } from "./shared/preview-baseline.js";
import { listeningCopy, startsLate, type SoundFacts } from "./shared/sound-analysis.js";
import type { PreviewDirection } from "./shared/preview-direction.js";
import { runtimeScript } from "./preview-modules.js";
import type { CaptureApi, LayoutReport, MomentPicture, SheetResult, SoundLane, SoundResult, SoundSource, TrackReport } from "./shared/preview-tools.js";

/** A moment to look at: seconds, the name of a shot, or how far through ("50%"). */
export type MomentRequest = number | string;

export interface Moment {
  /** Seconds. */
  time: number;
  shot?: string;
}

/** A part of the picture to see large, as shares of it: `x` and `y` of its top left corner, and its width. */
export interface CloseLook { x: number; y: number; width: number; at?: MomentRequest }

export interface LookedAtMoment extends Moment {
  /** The part of the picture this is, when it is not all of it. */
  part?: string;
  /** The picture is this one flat colour. */
  flat?: string;
  /** How much of the picture differs from the moment before, 0 to 1. */
  changed?: number;
}

export interface HeardTrack { name: string; at: number; seconds: number; sound: SoundFacts }

/** A sound for a model that can hear. */
export interface PreviewClip { name: string; mediaType: string; data: string }

export interface Look {
  dataUrl: string;
  /** One representative picture on its own, for keeping. */
  still?: string;
  timeline?: PreviewTimeline;
  moments?: LookedAtMoment[];
  sound?: SoundFacts;
  /** Each sound by itself, when there are several. */
  tracks?: HeardTrack[];
  /** The sound itself, when it was asked for. */
  clips?: PreviewClip[];
  /** What the preview reports about itself: the sizes of its models, its own counts. */
  facts?: unknown;
  /** Things the pictures and samples show that the author probably did not intend. */
  findings: string[];
  /** Every picture was one flat colour. */
  flat: boolean;
  /** What a recording does over its whole length. */
  motion?: MotionFacts;
  /** How much of the picture differs from the earlier version, at each moment that was compared. */
  differs?: Array<{ time: number; share: number }>;
}

export const MAX_MOMENTS = 12;
export const MAX_CLOSE = 4;
/** How wide a part of the picture comes out, and the widest the whole is drawn to get there. */
export const CLOSE_WIDTH = 760;
const WIDEST = 2_560;
/** Without a stage, time has to be played through to reach a moment. */
const MAX_PLAYED_SECONDS = 30;
const LOAD_TIMEOUT_MS = 20_000;
/** How long after loading a preview may take to put something on a stage. Reading a model comes first. */
const STAGE_TIMEOUT_MS = 10_000;
/** What a preview says about itself goes to a model, which pays for every character. */
const MAX_FACTS_CHARS = 4_000;
/** Vision models scale anything wider than this down. */
const SHEET_WIDTH = 1_540;

/** Text smaller than this cannot be read on a card. */
const SMALLEST_TEXT = 9;

const seconds = (time: number): string => `${Number(time.toFixed(2))}s`;
export const momentLabel = ({ time, shot }: Moment): string => (shot ? `${seconds(time)} · ${shot}` : seconds(time));

function shotSpans({ shots, duration }: PreviewTimeline): Array<{ name: string; from: number; to: number }> {
  return shots.map((shot, index) => ({ name: shot.name, from: shot.at, to: shots[index + 1]?.at ?? duration }));
}

function at(timeline: PreviewTimeline, time: number): Moment {
  const shot = shotSpans(timeline).findLast((span) => span.from <= time + 1e-6)?.name;
  return { time: Number(time.toFixed(3)), ...(shot ? { shot } : {}) };
}

/** Which moments of a timeline to look at when none, or named ones, were asked for. */
export function chooseMoments(timeline: PreviewTimeline, wanted?: readonly MomentRequest[]): Moment[] | { error: string } {
  const { duration } = timeline;
  const spans = shotSpans(timeline);
  if (wanted?.length) {
    const chosen: Moment[] = [];
    for (const request of wanted.slice(0, MAX_MOMENTS)) {
      const stretch = typeof request === "string" ? /^\s*(\d+(?:\.\d+)?)\s*s?\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)\s*s?\s*$/.exec(request) : null;
      if (stretch) {
        // Evenly over it, both ends included, so that how something moves can be followed.
        const [from, to] = [Number(stretch[1]), Number(stretch[2])].map((time) => Math.min(duration, time)) as [number, number];
        const count = Math.max(2, Math.floor((MAX_MOMENTS - chosen.length) / (wanted.length - wanted.indexOf(request))));
        for (let step = 0; step < count; step++) chosen.push(at(timeline, from + ((to - from) * step) / (count - 1)));
        continue;
      }
      const written = typeof request === "string" ? /^\s*(\d+(?:\.\d+)?)\s*(s|%)?\s*$/.exec(request) : null;
      const number = typeof request === "number" ? request : written ? Number(written[1]) * (written[2] === "%" ? duration / 100 : 1) : NaN;
      if (Number.isFinite(number)) {
        chosen.push(at(timeline, Math.min(duration, Math.max(0, number))));
        continue;
      }
      const span = spans.find(({ name }) => name.toLowerCase() === String(request).trim().toLowerCase());
      if (!span) return { error: `There is no shot called "${String(request)}". ${spans.length ? `The shots are: ${spans.map(({ name }) => name).join(", ")}.` : "This stage names no shots; give times in seconds."}` };
      chosen.push(at(timeline, (span.from + span.to) / 2));
    }
    return chosen.slice(0, MAX_MOMENTS);
  }
  // Two looks at each shot show its camera move; past a handful of shots, one each shows the cut.
  const marks = spans.length > 5 ? [0.5] : [0.2, 0.8];
  const parts = spans.length ? spans.filter(({ from, to }) => to > from) : [{ from: 0, to: duration }];
  const fractions = spans.length ? marks : [0.05, 0.25, 0.45, 0.65, 0.8, 0.95];
  return parts.flatMap(({ from, to }) => fractions.map((fraction) => at(timeline, from + (to - from) * fraction))).slice(0, MAX_MOMENTS);
}

/** The calls the capture page offers (webview/react/preview-runtime/capture.ts). */
function captureApi(document: DocumentPage): CaptureApi {
  return {
    sheet: (request) => document.call("__capture.sheet", request) as Promise<SheetResult>,
    hear: (request) => document.call("__capture.hear", request) as Promise<SoundResult>,
  };
}

export function hearSound(document: DocumentPage, source: SoundSource, title: string, lanes?: SoundLane[]): Promise<SoundResult> {
  return captureApi(document).hear({ source, title, ...(lanes ? { lanes } : {}) });
}

/** The preview's stage, once its first moment is drawn; undefined when it does not have one. */
export async function openStage(document: DocumentPage, direction?: PreviewDirection): Promise<PreviewTimeline | undefined> {
  // A preview that loads its models first gets to its stage when they are read, not at once.
  for (const started = Date.now(); !await document.evaluate("!!window.__previewStage", "frame");) {
    // It failed before it got there. The error is already reported; what did draw can still be looked at.
    const failed = await document.evaluate("!!(window.__preview && window.__preview.errors.length)").catch(() => false);
    if (failed || Date.now() - started > STAGE_TIMEOUT_MS) return undefined;
    await document.wait(30);
  }
  if (direction) await document.evaluate(`window.__previewStage.direct(${JSON.stringify(direction)})`, "frame");
  const settled = await Promise.race([
    document.evaluate("window.__previewStage.ready.then(function () { return 'ready'; }, function (e) { return 'failed: ' + (e && e.message || e); })", "frame"),
    document.wait(LOAD_TIMEOUT_MS).then(() => "late"),
  ]);
  if (settled === "late") throw new Error(`The stage was not ready after ${LOAD_TIMEOUT_MS / 1000} s. Something \`load\` waits for never finished.`);
  if (settled !== "ready") throw new Error(`The stage failed on its first moment: ${String(settled).replace(/^failed: /, "")}`);
  return readPreviewTimeline(await document.evaluate("window.__previewStage.info", "frame")) ?? undefined;
}

/** How a moment is to be drawn: as it plays on a card, or as it is saved. */
export interface StageTake { quality?: "draft" | "final"; still?: boolean; samples?: number }

export function seekStage(document: DocumentPage, time: number, take: StageTake = {}): Promise<unknown> {
  return document.evaluate(`window.__previewStage.seek(${JSON.stringify({ time, ...take })})`, "frame");
}

/** Give the page another size and wait until the preview has it. The preview runs in a process of its
 *  own, which hears of the new size a little later: a moment drawn before that is drawn for the old
 *  one, and nothing draws it again. */
export async function resizeStage(document: DocumentPage, width: number, height: number): Promise<void> {
  await document.resize(width, height);
  for (let tries = 0; tries < 60; tries++) {
    if (await document.evaluate(`innerWidth === ${width} && innerHeight === ${height}`, "frame") === true) return;
    await document.wait(16);
  }
}

/** Wait until what was drawn last is on the screen, for the same reason. */
export function shown(document: DocumentPage): Promise<unknown> {
  return document.evaluate("new Promise(function (done) { var late = setTimeout(done, 250); requestAnimationFrame(function () { requestAnimationFrame(function () { clearTimeout(late); done(); }); }); })", "frame");
}

/** The finished mix, or one track of it. */
export function stageSound(document: DocumentPage, track?: number): Promise<{ sampleRate: number; channels: number; data: string } | null> {
  return document.evaluate(`window.__previewStage.pcm(${track ?? ""})`, "frame") as Promise<{ sampleRate: number; channels: number; data: string } | null>;
}

interface Shot extends Moment { picture: Buffer }

const jpegUrl = (picture: Buffer): string => `data:image/jpeg;base64,${picture.toString("base64")}`;

export const NOTHING_CHANGES = "Nothing visibly changes between these moments.";

/** What is wrong with a set of moments, in words the author can act on. */
export function momentFindings(moments: readonly LookedAtMoment[], canvas: boolean): string[] {
  const findings: string[] = [];
  const flat = moments.filter((moment) => moment.flat);
  if (flat.length && canvas) {
    findings.push(`${flat.length === moments.length ? (moments.length > 1 ? "Every moment is" : "The picture is") : `At ${flat.map((moment) => seconds(moment.time)).join(", ")} the picture is`} one flat colour (${flat[0]!.flat}). `
      + "In a 3D scene that is usually no light on the subject, a camera inside it or facing away, or a frame that never renders.");
  }
  const changes = moments.flatMap((moment) => (moment.changed === undefined ? [] : [moment.changed]));
  if (changes.length && flat.length < moments.length && Math.max(...changes) < 0.002) findings.push(NOTHING_CHANGES);
  return findings;
}

function layOut(document: DocumentPage, shots: readonly Shot[], width: number, below?: string) {
  return layOutPictures(document, shots.map((shot) => ({ url: jpegUrl(shot.picture), label: momentLabel(shot) })), width, below);
}

async function layOutPictures(document: DocumentPage, pictures: MomentPicture[], width: number, below?: string, across?: number) {
  const columns = across ?? (pictures.length <= 3 ? pictures.length : pictures.length === 4 ? 2 : pictures.length <= 9 ? 3 : 4);
  return captureApi(document).sheet({
    pictures,
    columns,
    cell: Math.min(width, Math.floor((SHEET_WIDTH - (columns + 1) * 8) / columns)),
    ...(below ? { below } : {}),
  });
}

/** Lay out pictures that have been taken already, and say what they show. */
export async function lookAtPictures(document: DocumentPage, shots: ReadonlyArray<Moment & { url: string }>, width: number, below?: string, columns?: number): Promise<Look> {
  const { sheet, moments } = await layOutPictures(document, shots.map((shot) => ({ url: shot.url, label: momentLabel(shot) })), width, below, columns);
  const seen = shots.map(({ time, shot }, index) => ({ time, ...(shot ? { shot } : {}), ...moments[index] }));
  return { dataUrl: sheet, still: shots[shots.length >> 1]!.url, moments: seen, findings: momentFindings(seen, true), flat: seen.every((moment) => moment.flat) };
}

/** Hear a stage: the mix, and when it has several sounds, each of them. */
async function hearStage(document: DocumentPage, timeline: PreviewTimeline, title: string, listen: boolean): Promise<Pick<Look, "sound" | "tracks" | "clips" | "findings"> & { picture: string } | undefined> {
  const pcm = await stageSound(document);
  if (!pcm) return undefined;
  const reports = timeline.tracks.length > 1 ? await document.evaluate("window.__previewStage.tracks()", "frame") as TrackReport[] : [];
  const heard = await hearSound(document, { pcm: pcm.data, sampleRate: pcm.sampleRate, channels: pcm.channels }, title, reports.length ? reports : undefined);
  const tracks = reports.map(({ name, at, seconds: length, facts }): HeardTrack => ({ name, at, seconds: length, sound: { ...facts, onsets: facts.onsets.slice(0, 8) } }));
  // A track as long as the piece is laid out against it, so where it starts was chosen.
  const placed = ({ at, seconds: length }: HeardTrack): boolean => !!timeline.compared || at > 0 || length < timeline.duration * 0.95;
  const faults = (facts: SoundFacts, effect: boolean): string[] => [...facts.problems, ...(effect ? [startsLate(facts)].filter((late) => late !== undefined) : [])];
  return {
    picture: heard.picture,
    // Alternatives one after another have no mix worth measuring, only the gaps between them.
    ...(timeline.compared ? {} : { sound: heard.facts }),
    ...(tracks.length ? { tracks } : {}),
    ...(listen ? { clips: [listeningClip(pcm, timeline.compared ? `Each sound in turn (${tracks.map((track) => track.name).join(", ")})` : tracks.length ? "The finished mix" : title)] } : {}),
    findings: [
      ...(timeline.compared ? [] : faults(heard.facts, timeline.kind === "sound")),
      ...tracks.flatMap((track) => faults(track.sound, placed(track)).map((problem) => `${track.name}: ${problem}`)),
    ],
  };
}

/** A soundtrack made small enough to be played to a model. */
export function listeningClip(pcm: { sampleRate: number; channels: number; data: string }, name: string): PreviewClip {
  const bytes = Buffer.from(pcm.data, "base64");
  const samples = new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + (bytes.byteLength & ~1)));
  return { name, mediaType: "audio/wav", data: Buffer.from(listeningCopy(samples, pcm.channels, pcm.sampleRate)).toString("base64") };
}

/** What the preview says about itself, if it says anything that fits. */
async function stageFacts(document: DocumentPage): Promise<unknown> {
  const written = await document.evaluate("JSON.stringify(window.__previewStage.facts() || null)", "frame").catch(() => null);
  if (typeof written !== "string" || written === "null") return undefined;
  return written.length <= MAX_FACTS_CHARS ? JSON.parse(written) as unknown : `${written.slice(0, MAX_FACTS_CHARS)}… (cut)`;
}

/** What the scene itself says looks wrong, when it can. */
async function stageNotes(document: DocumentPage): Promise<string[]> {
  const notes = await document.evaluate("window.__previewStage.notes()", "frame").catch(() => []);
  return (Array.isArray(notes) ? notes : []).slice(0, 8).map((note) => String(note).slice(0, 400));
}

/** Notes the models module leaves in its facts are things to act on, so they are said out loud. */
function modelFindings(facts: unknown): string[] {
  const models = (facts as { models?: unknown } | undefined)?.models;
  return (Array.isArray(models) ? models : []).flatMap((model: { name?: unknown; notes?: unknown }) =>
    (Array.isArray(model?.notes) ? model.notes : []).map((note: unknown) => `${String(model.name)}: ${String(note)}`));
}

/** Look at a preview that runs on a stage. */
export async function lookAtStage(document: DocumentPage, timeline: PreviewTimeline, options: { width: number; height?: number; moments?: readonly MomentRequest[]; close?: readonly CloseLook[]; title?: string; listen?: boolean }): Promise<Look | { error: string }> {
  if (options.close?.length && timeline.kind === "scene") return lookClosely(document, timeline, options.close, options.moments);
  const heard = timeline.sound ? await hearStage(document, timeline, options.title ?? (timeline.kind === "sound" ? "Sound" : "Soundtrack"), !!options.listen) : undefined;
  const facts = await stageFacts(document);
  const about = {
    timeline,
    ...(heard?.sound ? { sound: heard.sound } : {}),
    ...(heard?.tracks ? { tracks: heard.tracks } : {}),
    ...(heard?.clips ? { clips: heard.clips } : {}),
    ...(facts === undefined ? {} : { facts }),
  };
  const findings = [...(heard?.findings ?? []), ...modelFindings(facts)];
  if (timeline.kind === "sound") return { dataUrl: heard?.picture ?? "", still: heard?.picture, ...about, findings, flat: false };

  const chosen = chooseMoments(timeline, options.moments);
  if ("error" in chosen) return chosen;
  await resizeStage(document, options.width, options.height ?? Math.round(options.width / (timeline.aspect ?? 16 / 9)));
  const shots: Shot[] = [];
  for (const moment of chosen) {
    await seekStage(document, moment.time);
    await shown(document);
    shots.push({ ...moment, picture: await document.screenshot({ type: "jpeg", quality: 92 }) });
  }
  const { sheet, moments } = await layOut(document, shots, options.width, heard?.picture);
  const seen = chosen.map((moment, index) => ({ ...moment, ...moments[index] }));
  return {
    dataUrl: sheet, still: jpegUrl(shots[shots.length >> 1]!.picture), moments: seen, ...about,
    findings: [...momentFindings(seen, true), ...await stageNotes(document), ...findings],
    flat: seen.every((moment) => moment.flat),
  };
}

const share = (value: unknown, least: number, most: number): number => Math.min(most, Math.max(least, Number(value) || 0));

/** The part that was asked for, kept inside the picture. */
export function closePart({ x, y, width }: CloseLook): { x: number; y: number; width: number } {
  const wide = share(width, 0.08, 1);
  return { width: wide, x: share(x, 0, 1 - wide), y: share(y, 0, 1 - wide) };
}

export const describePart = ({ x, y, width }: { x: number; y: number; width: number }): string => `${Math.round(x * 100)}% across, ${Math.round(y * 100)}% down, ${Math.round(width * 100)}% wide`;

/**
 * Parts of the picture, large and drawn as they would be saved.
 *
 * A sheet of moments shows whether a scene works. It is too small to show whether it is well made:
 * grain that runs the wrong way, a handle that stops short of the cup, a freckle the size of a coin.
 */
async function lookClosely(document: DocumentPage, timeline: PreviewTimeline, close: readonly CloseLook[], moments?: readonly MomentRequest[]): Promise<Look | { error: string }> {
  const aspect = timeline.aspect ?? 16 / 9;
  const shots: Array<Shot & { part: string }> = [];
  for (const wanted of close.slice(0, MAX_CLOSE)) {
    const part = closePart(wanted);
    const chosen = chooseMoments(timeline, [wanted.at ?? moments?.[0] ?? timeline.shots.find((shot) => shot.at > 0)?.at ?? timeline.duration / 2]);
    if ("error" in chosen) return chosen;
    const width = Math.round(Math.min(WIDEST, CLOSE_WIDTH / part.width));
    const height = Math.round(width / aspect);
    await resizeStage(document, width, height);
    await seekStage(document, chosen[0]!.time, { quality: "final", still: true });
    await shown(document);
    const picture = await document.screenshot({ type: "jpeg", quality: 92, clip: { x: Math.round(part.x * width), y: Math.round(part.y * height), width: Math.round(part.width * width), height: Math.round(part.width * height) } });
    shots.push({ ...chosen[0]!, picture, part: describePart(part) });
  }
  const { sheet, moments: measured } = await captureApi(document).sheet({
    pictures: shots.map((shot) => ({ url: jpegUrl(shot.picture), label: `${momentLabel(shot)} · ${shot.part}` })),
    columns: shots.length === 1 ? 1 : 2,
    cell: CLOSE_WIDTH,
  });
  const seen = shots.map(({ time, shot, part }, index) => ({ time, ...(shot ? { shot } : {}), part, ...(measured[index]?.flat ? { flat: measured[index].flat } : {}) }));
  return { dataUrl: sheet, timeline, moments: seen, findings: await stageNotes(document), flat: seen.every((moment) => moment.flat) };
}

/** What is wrong with how the preview's page is laid out, measured where it is drawn. */
async function measurePage(document: DocumentPage): Promise<string[]> {
  try {
    await document.evaluate(await runtimeScript("measure"), "frame");
    const report = await document.evaluate(`window.__measureLayout({ smallest: ${SMALLEST_TEXT} })`, "frame") as Partial<LayoutReport> | null;
    return report?.findings ?? [];
  } catch { return []; }
}

const HAS_CANVAS = "!!document.querySelector('canvas')";

/** Look at anything else: as it is after `settleMs`, or at each of these seconds after it loads. */
export async function lookAtDocument(document: DocumentPage, options: { width: number; settleMs: number; seconds?: readonly number[] }): Promise<Look> {
  if (options.seconds?.length) {
    await document.advance(0);
    // Fonts and images decode in their own time, which a held clock does not hold.
    await document.wait(150);
    const shots: Shot[] = [];
    let now = 0;
    for (const time of options.seconds) {
      await document.advance(Math.max(0, time - now) * 1_000);
      now = Math.max(now, time);
      shots.push({ time, picture: await document.screenshot({ type: "jpeg", quality: 92 }) });
    }
    const { sheet, moments } = await layOut(document, shots, options.width);
    const seen = shots.map(({ time }, index) => ({ time, ...moments[index] }));
    const canvas = await document.evaluate(HAS_CANVAS, "frame").catch(() => false) === true;
    return { dataUrl: sheet, still: jpegUrl(shots[shots.length >> 1]!.picture), moments: seen, findings: momentFindings(seen, canvas), flat: canvas && seen.every((moment) => moment.flat) };
  }
  if (options.settleMs > 0) await document.wait(options.settleMs);
  const picture = await document.screenshot();
  const canvas = await document.evaluate(HAS_CANVAS, "frame").catch(() => false) === true;
  const dataUrl = `data:image/png;base64,${picture.toString("base64")}`;
  const layout = await measurePage(document);
  if (!canvas) return { dataUrl, still: dataUrl, findings: layout, flat: false };
  const { moments } = await captureApi(document).sheet({ pictures: [{ url: dataUrl, label: "" }], columns: 1, cell: 0 });
  const seen = [{ time: options.settleMs / 1_000, ...moments[0] }];
  return { dataUrl, still: dataUrl, findings: [...momentFindings(seen, true), ...layout], flat: !!moments[0]?.flat };
}

/** The seconds to play through to, or why they cannot be used. */
export function playedSeconds(moments: readonly MomentRequest[]): number[] | { error: string } {
  const out: number[] = [];
  for (const moment of moments.slice(0, MAX_MOMENTS)) {
    const time = typeof moment === "number" ? moment : Number.parseFloat(moment);
    if (!Number.isFinite(time) || time < 0) return { error: `"${String(moment)}" is not a time in seconds. Shots can only be named in a preview that uses \`blacksite/stage\`.` };
    if (time > MAX_PLAYED_SECONDS) return { error: `Without \`blacksite/stage\` a preview has to be played through to reach a moment, so times stop at ${MAX_PLAYED_SECONDS} s.` };
    out.push(time);
  }
  return out.sort((a, b) => a - b);
}
