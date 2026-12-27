/**
 * What a user sets on a scene by hand: where the camera stands and the position of its sliders.
 *
 * "A bit lower and slower" is a poor way to describe a camera. Taking hold of it is a good one, and
 * then the agent has to receive exactly what the user saw. So a framing is written the way the
 * scene's own source would write it, the card, the check behind it and the exporter all read the
 * same shape, and the arithmetic between two framings lives here, once.
 */

export type Point = [number, number, number];

/** Where a camera stands, what it looks at, and how wide it sees, in degrees from top to bottom. */
export interface PreviewFraming { at: Point; look: Point; fov: number }

/** The camera of one shot. With only `from` it holds still there; with `to` it moves between them. */
export interface PreviewCameraMove { shot?: string; from: PreviewFraming; to?: PreviewFraming }

export interface PreviewDirection {
  /** The moment the user was looking at, in seconds. */
  time?: number;
  cameras?: PreviewCameraMove[];
  /** Slider positions, by the names the scene gave them. */
  controls?: Record<string, number>;
}

/** A slider a scene offers. */
export interface PreviewControl { key: string; label: string; min: number; max: number; value: number; step?: number; unit?: string }

/** Which framing is being set by hand. */
export interface CameraEdit { shot?: string; end: "from" | "to" }

export const MAX_CONTROLS = 6;
const MAX_CAMERAS = 60;
export const MIN_FOV = 4;
export const MAX_FOV = 120;

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 1e9;
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
const name = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim().slice(0, 80) : undefined);

function readPoint(value: unknown): Point | undefined {
  return Array.isArray(value) && value.length === 3 && value.every(isNumber) ? [value[0], value[1], value[2]] as Point : undefined;
}

export function distanceBetween(a: Point, b: Point): number {
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

/** Rounded to what can be seen, so the numbers are fit to paste, and drawn from the rounded ones. */
export function tidyFraming({ at, look, fov }: PreviewFraming): PreviewFraming {
  const places = clamp(4 - Math.floor(Math.log10(Math.max(1e-6, distanceBetween(at, look)))), 1, 7);
  const round = (point: Point): Point => point.map((part) => Number(part.toFixed(places)) + 0) as Point;
  return { at: round(at), look: round(look), fov: Number(fov.toFixed(1)) };
}

export function readFraming(value: unknown): PreviewFraming | undefined {
  const { at, look, fov } = record(value);
  const from = readPoint(at), to = readPoint(look);
  if (!from || !to || distanceBetween(from, to) < 1e-6) return undefined;
  return { at: from, look: to, fov: clamp(isNumber(fov) ? fov : 35, MIN_FOV, MAX_FOV) };
}

/** A direction that crossed from a card, a file or a model, any of which can send anything. */
export function readPreviewDirection(value: unknown): PreviewDirection | undefined {
  const { time, cameras, controls } = record(value);
  const seen = new Set<string | undefined>();
  const moves = (Array.isArray(cameras) ? cameras : []).slice(0, MAX_CAMERAS).flatMap((entry): PreviewCameraMove[] => {
    const from = readFraming(record(entry)["from"]);
    const to = readFraming(record(entry)["to"]);
    const shot = name(record(entry)["shot"]);
    if (!from || seen.has(shot)) return [];
    seen.add(shot);
    return [{ ...(shot ? { shot } : {}), from, ...(to ? { to } : {}) }];
  });
  const set = Object.entries(record(controls)).flatMap(([key, position]) => (name(key) && isNumber(position) ? [[key.slice(0, 80), position] as const] : [])).slice(0, MAX_CONTROLS);
  if (!moves.length && !set.length) return undefined;
  return {
    ...(isNumber(time) && time >= 0 ? { time } : {}),
    ...(moves.length ? { cameras: moves } : {}),
    ...(set.length ? { controls: Object.fromEntries(set) } : {}),
  };
}

export function readControls(value: unknown): PreviewControl[] {
  return (Array.isArray(value) ? value : []).slice(0, MAX_CONTROLS).flatMap((entry): PreviewControl[] => {
    const { key, label, min, max, value: now, step, unit } = record(entry);
    if (!name(key) || !isNumber(min) || !isNumber(max) || max <= min) return [];
    return [{
      key: name(key)!, label: name(label) ?? name(key)!, min, max, value: clamp(isNumber(now) ? now : min, min, max),
      ...(isNumber(step) && step > 0 ? { step } : {}),
      ...(name(unit) ? { unit: name(unit)!.slice(0, 12) } : {}),
    }];
  });
}

/** Starts and stops gently. */
export const easeMove = (progress: number): number => { const p = clamp(progress, 0, 1); return p * p * (3 - 2 * p); };

/** Where the camera is, this far through a shot from 0 to 1. */
export function framingAt({ from, to }: PreviewCameraMove, progress: number): PreviewFraming {
  if (!to) return from;
  const p = easeMove(progress);
  const between = (a: Point, b: Point): Point => [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p, a[2] + (b[2] - a[2]) * p];
  return { at: between(from.at, to.at), look: between(from.look, to.look), fov: from.fov + (to.fov - from.fov) * p };
}

export function moveFor(direction: PreviewDirection | undefined, shot: string | undefined): PreviewCameraMove | undefined {
  return direction?.cameras?.find((move) => move.shot === shot);
}

const tidy = (direction: PreviewDirection): PreviewDirection | undefined => {
  const { time, cameras, controls } = direction;
  const next = { ...(cameras?.length ? { cameras } : {}), ...(controls && Object.keys(controls).length ? { controls } : {}) };
  return Object.keys(next).length ? { ...(time !== undefined ? { time } : {}), ...next } : undefined;
};

/** The same direction with one shot's camera changed, or given back to the scene. */
export function withMove(direction: PreviewDirection | undefined, shot: string | undefined, move: Omit<PreviewCameraMove, "shot"> | undefined): PreviewDirection | undefined {
  const others = (direction?.cameras ?? []).filter((entry) => entry.shot !== shot);
  return tidy({ ...direction, cameras: move ? [...others, { ...(shot ? { shot } : {}), ...move }] : others });
}

/** The same direction with one slider moved. A slider back where the scene had it says nothing. */
export function withControl(direction: PreviewDirection | undefined, { key, value: start }: PreviewControl, value: number): PreviewDirection | undefined {
  const controls = { ...direction?.controls };
  if (value === start) delete controls[key]; else controls[key] = value;
  return tidy({ ...direction, controls });
}

/** In a few words, for the transcript: "camera set by hand (Reveal), sun 4". */
export function describeDirection(direction: PreviewDirection, controls: readonly PreviewControl[] = []): string {
  const shots = direction.cameras?.flatMap(({ shot }) => (shot ? [shot] : [])) ?? [];
  return [
    ...(direction.cameras?.length ? [`camera set by hand${shots.length ? ` (${shots.join(", ")})` : ""}`] : []),
    ...Object.entries(direction.controls ?? {}).map(([key, value]) => {
      const control = controls.find((one) => one.key === key);
      return `${control?.label ?? key} ${Number(value.toFixed(3))}${control?.unit ?? ""}`;
    }),
  ].join(", ");
}
