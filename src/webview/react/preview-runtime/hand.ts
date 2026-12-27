/**
 * Lets somebody take the camera of a three.js scene out of the scene's own hands.
 *
 * A scene places its camera again for every moment it draws, so moving the camera from outside lasts
 * one frame. Here the scene goes on placing it, and the place is swapped at the last instant: when the
 * renderer asks the camera for its matrices, it gets those of the framing that is held. The scene's
 * own values are back in place before its code can look, so letting go restores everything exactly.
 *
 * Nothing here imports three.js, because a stage may have nothing to do with it.
 */
import { distanceBetween, MAX_FOV, MIN_FOV, tidyFraming, type Point, type PreviewFraming } from "../../../shared/preview-direction";

interface Vector { x: number; y: number; z: number; set(x: number, y: number, z: number): unknown; copy(from: never): unknown; clone(): unknown }
interface Matrix { elements: ArrayLike<number>; copy(from: never): unknown; clone(): unknown }

/** What is used of a PerspectiveCamera. */
export interface CameraLike {
  isPerspectiveCamera: boolean;
  parent: unknown;
  position: Vector;
  quaternion: { copy(from: never): unknown; clone(): unknown };
  up: { x: number; y: number; z: number };
  fov: number;
  zoom: number;
  matrixAutoUpdate: boolean;
  matrix: Matrix;
  matrixWorld: { elements: ArrayLike<number> };
  projectionMatrix: { elements: ArrayLike<number> };
  lookAt(x: never, y?: number, z?: number): unknown;
  updateMatrixWorld(force?: boolean): unknown;
  updateWorldMatrix(parents: boolean, children: boolean, force?: boolean): unknown;
  updateProjectionMatrix(): unknown;
}

interface SphereLike { center: { x: number; y: number; z: number }; radius: number; clone(): SphereLike; applyMatrix4(matrix: unknown): SphereLike }
/** What is used of a scene, to find what the camera is looking at. */
export interface SceneLike {
  isScene?: boolean;
  traverseVisible(visit: (one: never) => void): unknown;
}

export const isCamera = (value: unknown): value is CameraLike => !!(value as CameraLike | undefined)?.isPerspectiveCamera;

const add = (a: Point, b: Point, times = 1): Point => [a[0] + b[0] * times, a[1] + b[1] * times, a[2] + b[2] * times];
const dot = (a: Point, b: Point): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Point, b: Point): Point => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: Point): Point => { const long = Math.sqrt(dot(a, a)) || 1; return [a[0] / long, a[1] / long, a[2] / long]; };
const turn = (v: Point, axis: Point, angle: number): Point => {
  const cos = Math.cos(angle), across = cross(axis, v), along = dot(axis, v) * (1 - cos);
  return add(add([v[0] * cos, v[1] * cos, v[2] * cos], across, Math.sin(angle)), axis, along);
};

interface Grip { set(framing: PreviewFraming | undefined): void }
const grips = new WeakMap<CameraLike, Grip>();

/** Get ready to hold a camera. Until a framing is set it behaves as it always did. */
function gripOf(camera: CameraLike): Grip {
  const known = grips.get(camera);
  if (known) return known;
  const { updateMatrixWorld, updateWorldMatrix } = camera;
  let held: PreviewFraming | undefined;
  let placing = false;
  const place = (): void => {
    const { parent, fov, zoom, matrixAutoUpdate } = camera;
    const own = { position: camera.position.clone(), quaternion: camera.quaternion.clone(), matrix: camera.matrix.clone() };
    placing = true;
    try {
      Object.assign(camera, { parent: null, fov: held!.fov, zoom: 1, matrixAutoUpdate: true });
      camera.position.set(...held!.at);
      camera.lookAt(...held!.look as unknown as [never, number, number]);
      updateMatrixWorld.call(camera, true);
      camera.updateProjectionMatrix();
    } finally {
      Object.assign(camera, { parent, fov, zoom, matrixAutoUpdate });
      camera.position.copy(own.position as never);
      camera.quaternion.copy(own.quaternion as never);
      camera.matrix.copy(own.matrix as never);
      placing = false;
    }
  };
  camera.updateMatrixWorld = (force) => (held && !placing ? place() : updateMatrixWorld.call(camera, force));
  camera.updateWorldMatrix = (parents, children, force) => (held && !placing ? place() : updateWorldMatrix.call(camera, parents, children, force));
  const grip: Grip = {
    set(framing) {
      const letGo = held && !framing;
      held = framing;
      if (!letGo) return;
      camera.updateProjectionMatrix();
      updateWorldMatrix.call(camera, true, true, true);
    },
  };
  grips.set(camera, grip);
  return grip;
}

/** Hold a camera at a framing, or let go of it. */
export function hold(camera: CameraLike, framing: PreviewFraming | undefined): void {
  if (framing || grips.has(camera)) gripOf(camera).set(framing);
}

/** The framing a camera has now, looking at something `ahead` of it. */
export function framingOf(camera: CameraLike, ahead: number): PreviewFraming {
  const world = camera.matrixWorld.elements;
  const at: Point = [world[12]!, world[13]!, world[14]!];
  const way = unit([-world[8]!, -world[9]!, -world[10]!]);
  const fov = (Math.atan(1 / camera.projectionMatrix.elements[5]!) * 360) / Math.PI;
  return { at, look: add(at, way, ahead), fov: Math.min(MAX_FOV, Math.max(MIN_FOV, fov || camera.fov)) };
}

/** How far ahead the thing in the middle of the picture is, judged by its size and place. */
export function distanceAhead(camera: CameraLike, scene: SceneLike | undefined): number {
  const { at, look } = framingOf(camera, 1);
  const way = add(look, at, -1);
  let best: { away: number; off: number } | undefined;
  scene?.traverseVisible?.((one: { isMesh?: boolean; matrixWorld: unknown; geometry?: { boundingSphere: SphereLike | null; computeBoundingSphere(): void } }) => {
    const { geometry } = one;
    if (!one.isMesh || !geometry) return;
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    const { center, radius } = geometry.boundingSphere!.clone().applyMatrix4(one.matrixWorld);
    const to = add([center.x, center.y, center.z], at, -1);
    const away = dot(to, way);
    // Not the ground it stands on, nor the sky it stands in.
    if (!(radius > 0) || away <= 0 || radius > away) return;
    const off = Math.sqrt(Math.max(0, dot(to, to) - away * away)) / away;
    if (!best || off < best.off) best = { away, off };
  });
  if (best) return best.away;
  const middle = -dot(at, way);
  return middle > 0.01 ? middle : 5;
}

// ── Finding the camera ──────────────────────────────────────────────────────────────────────

interface RendererLike { domElement?: unknown; render: (...given: never[]) => unknown; getRenderTarget?(): unknown }
interface Seen { camera: CameraLike; scene?: SceneLike; onScreen: boolean }

let watching: { seen?: Seen } | undefined;

/** three.js tells its developer tools about every renderer it makes. That is also how a stage finds
 *  the camera of a scene that never mentioned it. */
const tools = ((globalThis as { __THREE_DEVTOOLS__?: EventTarget }).__THREE_DEVTOOLS__ ??= new EventTarget());
tools.addEventListener("observe", (event) => {
  const renderer = (event as CustomEvent<RendererLike | undefined>).detail;
  if (!renderer?.domElement || typeof renderer.render !== "function") return;
  const { render } = renderer;
  let inside = false;
  renderer.render = function (this: unknown, ...given: never[]) {
    const [scene, camera] = given as unknown as [SceneLike, unknown];
    if (watching && !inside && isCamera(camera)) {
      const onScreen = !renderer.getRenderTarget?.();
      // The view that reaches the screen, not a mirror drawn for it beforehand.
      if (!watching.seen?.onScreen) watching.seen = { camera, scene, onScreen };
    }
    const outer = !inside;
    inside = true;
    try { return render.apply(this, given); } finally { if (outer) inside = false; }
  };
});

/** Run something that draws, and say which camera it drew through. */
export async function watchDrawing(draw: () => unknown): Promise<Seen | undefined> {
  const mine: { seen?: Seen } = watching = {};
  try { await draw(); } finally { if (watching === mine) watching = undefined; }
  return mine.seen;
}

// ── Moving it ───────────────────────────────────────────────────────────────────────────────

const POLE = 0.02;

/** Turn round what is being looked at, by angles in radians. */
export function orbited({ at, look, fov }: PreviewFraming, up: Point, across: number, over: number): PreviewFraming {
  const out = add(at, look, -1);
  const long = distanceBetween(at, look);
  const tilt = Math.acos(Math.min(1, Math.max(-1, dot(out, up) / long)));
  const next = Math.min(Math.PI - POLE, Math.max(POLE, tilt + over));
  const spun = turn(out, up, across);
  const side = cross(up, spun);
  const turned = dot(side, side) < 1e-12 ? spun : turn(spun, unit(side), next - tilt);
  return { at: add(look, turned), look, fov };
}

/** Slide sideways and up, as shares of the picture's height. */
export function slid({ at, look, fov }: PreviewFraming, up: Point, across: number, over: number): PreviewFraming {
  const seen = 2 * distanceBetween(at, look) * Math.tan((fov * Math.PI) / 360);
  const way = unit(add(look, at, -1));
  const side = unit(cross(way, up));
  const by = add([side[0] * across * seen, side[1] * across * seen, side[2] * across * seen], cross(side, way), over * seen);
  return { at: add(at, by), look: add(look, by), fov };
}

/** Go closer (below 1) or further away (above 1). */
export function neared({ at, look, fov }: PreviewFraming, times: number): PreviewFraming {
  return { at: add(look, add(at, look, -1), times), look, fov };
}

const KEY_TURN = Math.PI / 60;
const KEY_SLIDE = 0.03;

/** Something to take hold of, laid over the picture. Gives back how to take it away again. */
export function handles(over: HTMLElement, camera: () => CameraLike | undefined, now: () => PreviewFraming | undefined, moved: (framing: PreviewFraming) => void): () => void {
  const pad = document.createElement("div");
  pad.tabIndex = 0;
  pad.setAttribute("role", "application");
  pad.setAttribute("aria-label", "Camera. Arrow keys turn round the subject, Shift and arrows slide, plus and minus go closer or further.");
  pad.style.cssText = "position:absolute;inset:0;cursor:grab;touch-action:none;outline:none;box-shadow:inset 0 0 0 1px var(--bs-accent,#4daafc)";
  over.appendChild(pad);
  const up = (): Point => { const axis = camera()?.up; return axis ? unit([axis.x, axis.y, axis.z]) : [0, 1, 0]; };
  const change = (by: (framing: PreviewFraming) => PreviewFraming): void => { const framing = now(); if (framing) moved(by(framing)); };

  let from: { id: number; x: number; y: number; slide: boolean } | undefined;
  pad.addEventListener("contextmenu", (event) => event.preventDefault());
  pad.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    pad.focus({ preventScroll: true });
    pad.setPointerCapture(event.pointerId);
    pad.style.cursor = "grabbing";
    from = { id: event.pointerId, x: event.clientX, y: event.clientY, slide: event.button !== 0 || event.shiftKey };
  });
  pad.addEventListener("pointermove", (event) => {
    if (from?.id !== event.pointerId) return;
    const tall = pad.clientHeight || 1;
    const across = (event.clientX - from.x) / tall, down = (event.clientY - from.y) / tall;
    from = { ...from, x: event.clientX, y: event.clientY };
    const { slide } = from;
    change((framing) => (slide ? slid(framing, up(), -across, down) : orbited(framing, up(), -across * Math.PI, -down * Math.PI)));
  });
  const end = (): void => { from = undefined; pad.style.cursor = "grab"; };
  pad.addEventListener("pointerup", end);
  pad.addEventListener("pointercancel", end);
  pad.addEventListener("wheel", (event) => {
    event.preventDefault();
    const by = event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    change((framing) => neared(framing, Math.exp(Math.min(240, Math.max(-240, by)) * 0.0012)));
  }, { passive: false });
  pad.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key];
    const nearer = { "+": 0.95, "=": 0.95, "-": 1 / 0.95, _: 1 / 0.95 }[event.key];
    if (!step && !nearer) return;
    event.preventDefault();
    change((framing) => (nearer ? neared(framing, nearer)
      : event.shiftKey ? slid(framing, up(), step![0]! * KEY_SLIDE, step![1]! * KEY_SLIDE)
      : orbited(framing, up(), step![0]! * KEY_TURN, -step![1]! * KEY_TURN)));
  });
  return () => pad.remove();
}

export { tidyFraming };
