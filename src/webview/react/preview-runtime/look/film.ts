/**
 * A 3D scene drawn as a camera would see it: light that falls off into corners, a lens that focuses,
 * highlights that glow, a colourist's pass over the whole frame.
 *
 * It draws two ways. While a scene plays on a card each frame is drawn once, with the effects worked
 * out from the picture. A saved frame is drawn many times over, each time with the lights, the lens,
 * the shutter and the pixel grid moved a little, and the average is kept. That gives soft shadows,
 * focus, motion blur and clean edges that are measured rather than imitated, on any graphics card,
 * and it is only possible because a stage can draw any moment again exactly.
 */
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { ao } from "three/examples/jsm/tsl/display/GTAONode.js";
import { bilateralBlur } from "three/examples/jsm/tsl/display/BilateralBlurNode.js";
import { bloom } from "three/examples/jsm/tsl/display/BloomNode.js";
import { depthAwareBlend } from "three/examples/jsm/tsl/display/depthAwareBlend.js";
import { godrays } from "three/examples/jsm/tsl/display/GodraysNode.js";
import type { StageFrame, StageSize } from "blacksite/stage";
import { inspect } from "./inspect";
import { makeSurfaces, type Node } from "./surface";

const { abs, builtinAOContext, cameraFar, cameraNear, convertToTexture, cos, dot, float, Fn, hash, interleavedGradientNoise, Loop, min, mix, mrt, normalView, pass, perspectiveDepthToViewZ, pow, reference, renderOutput, screenCoordinate, screenUV, select, sin, smoothstep, texture, textureSize, uniform, vec2, vec3, vec4 } = TSL as Record<string, Node>;

type Place = number | readonly [number, number, number] | THREE.Vector3 | THREE.Object3D;

/** What can change from one moment to the next: return any of these from `update`. */
export interface FilmLook {
  /** What is sharp: a distance, a point, or an object to follow. Without it everything is. */
  focus?: Place;
  /** How shallow the focus is. 0 none, 1 a portrait, 3 a macro shot. Default 1 once there is a `focus`. */
  blur?: number;
  /** Glow round what is brighter than white. Default 1. */
  glow?: number;
  /** Darkening where things meet and in corners. Default 1. */
  shade?: number;
  /** 1 is as set. */
  exposure?: number;
  /** Tints for the dark and the light parts, as a colourist would. */
  shadows?: THREE.ColorRepresentation;
  highlights?: THREE.ColorRepresentation;
  /** 0 as it is, 1 strong. Default 0.25. */
  contrast?: number;
  /** 1 as it is, 0 black and white. */
  saturation?: number;
  /** Darker corners. Default 0.35. */
  vignette?: number;
  /** Film grain. Default 0.35. */
  grain?: number;
  /** Strength of `rays`. Default 1. */
  haze?: number;
}

export interface FilmOptions extends FilmLook {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** Put everything where it belongs at this moment, from the time alone. What it returns changes the look. */
  update?(time: number, frame: StageFrame): FilmLook | void;
  /** Anything to wait for first: models, fonts. */
  load?(): unknown;
  /** A directional or point light whose beams show in the air. It has to cast shadows. */
  rays?: THREE.DirectionalLight | THREE.PointLight;
  /** How bright values become a picture. "aces" is contrasty film, "agx" gentler, "neutral" keeps colours exact. */
  tone?: "aces" | "agx" | "neutral";
  /** How many times a saved frame is drawn, 1 to 256. Default 24. */
  samples?: number;
  /** How long the shutter is open, as a share of a frame. 0.5 is film, 0 freezes motion. */
  shutter?: number;
  /** Draw with WebGL even where WebGPU works. */
  webgl?: boolean;
}

/** Spread this into a `stage`. */
export interface Film {
  view: HTMLCanvasElement;
  camera: THREE.PerspectiveCamera;
  scene: THREE.Scene;
  aim(): number | undefined;
  load(): Promise<void>;
  resize(size: StageSize): void;
  draw(time: number, frame: StageFrame): Promise<void>;
  notes(): string[];
}

const TONES = { aces: THREE.ACESFilmicToneMapping, agx: THREE.AgXToneMapping, neutral: THREE.NeutralToneMapping };
/** The widest blur, as a share of the picture's height, at `blur: 1`. */
const FULL_BLUR = 0.045;
const SLOW_FRAME_MS = 30;

type LampOfAnyKind = THREE.Light & { shadow?: THREE.LightShadow & { radius: number }; target?: THREE.Object3D; distance?: number };

/** Evenly spread points in a circle, in an order where any run of them is spread out too. */
function disc(index: number, count: number, turn: number): [number, number] {
  const radius = Math.sqrt((index + 0.5) / count);
  const angle = index * 2.399963 + turn;
  return [radius * Math.cos(angle), radius * Math.sin(angle)];
}
const fraction = (value: number): number => value - Math.floor(value);

/** The settings shadows need before they look right. Anything already set is left as it is.
 *  Gives back how far the scene reaches from its middle. */
function prepareShadows(scene: THREE.Scene): number {
  let found: THREE.Sphere | undefined;
  scene.traverse((one) => {
    const { material } = one as THREE.Mesh;
    // Left alone, only the far side of a thing stops light, and a lamp inside a lantern shines out
    // under its foot.
    if (one.castShadow) for (const each of Array.isArray(material) ? material : material ? [material] : []) each.shadowSide ??= THREE.DoubleSide;
  });
  const around = (): THREE.Sphere => {
    if (found) return found;
    const box = new THREE.Box3();
    scene.updateMatrixWorld();
    scene.traverseVisible((mesh) => { if ((mesh as THREE.Mesh).isMesh && mesh.castShadow) box.expandByObject(mesh); });
    return found = box.isEmpty() ? new THREE.Sphere(new THREE.Vector3(), 5) : box.getBoundingSphere(new THREE.Sphere());
  };
  scene.traverse((one) => {
    const light = one as LampOfAnyKind;
    if (!light.isLight || !light.castShadow || !light.shadow) return;
    const { shadow } = light;
    const point = !!(light as THREE.PointLight).isPointLight;
    const spot = light as THREE.SpotLight;
    const bounds = around();
    const reach = Math.min(200, bounds.radius * 1.05);
    if (shadow.mapSize.x === 512) shadow.mapSize.setScalar(point ? 1_024 : 2_048);
    if (shadow.bias === 0) shadow.bias = point ? -0.0008 : -0.0004;
    if (shadow.radius === 1) shadow.radius = 3;
    if (shadow.normalBias === 0) {
      // Two dots of the shadow map: less and flat things shade themselves, more and light creeps
      // in under whatever stands on the floor.
      const across = spot.isSpotLight ? 2 * spot.getWorldPosition(new THREE.Vector3()).distanceTo(spot.target.getWorldPosition(new THREE.Vector3())) * Math.tan(spot.angle) : point ? reach * 0.6 : reach * 2;
      shadow.normalBias = (across / shadow.mapSize.x) * 2;
    }
    const view = shadow.camera as THREE.OrthographicCamera;
    if (!(light as THREE.DirectionalLight).isDirectionalLight || view.left !== -5 || view.right !== 5) return;
    // The default covers ten units, and what is outside it has no shadow at all.
    const distance = light.getWorldPosition(new THREE.Vector3()).distanceTo(bounds.center);
    Object.assign(view, { left: -reach, right: reach, top: reach, bottom: -reach, near: Math.max(0.05, distance - reach * 2), far: distance + reach * 2 });
    view.updateProjectionMatrix();
  });
  return around().radius;
}

/** How big a light is, which is how soft its shadows are. */
function sizeOf(light: LampOfAnyKind, away: number): number {
  const said = light.userData["size"] as number | undefined;
  if (typeof said === "number") return said;
  return (light as THREE.PointLight).isPointLight ? 0.06 : away * 0.008;
}

/**
 * Draw a three.js scene as film. Give the result to a stage:
 *
 *     stage({ duration: 6, shots, ...film({ scene, camera, focus: lamp, update(t, frame) { … } }) });
 */
export function film(options: FilmOptions): Film {
  const { scene, camera, update, rays, shutter = 0.5 } = options;
  if (!scene?.isScene || !camera?.isPerspectiveCamera) throw new Error("film() needs a `scene` and a PerspectiveCamera as `camera`.");
  if (rays && !((rays as THREE.DirectionalLight).isDirectionalLight || (rays as THREE.PointLight).isPointLight)) throw new Error("`rays` takes a DirectionalLight or a PointLight.");
  if (rays) rays.castShadow = true;
  const renderer = new THREE.WebGPURenderer({ antialias: true, forceWebGL: options.webgl === true });
  renderer.toneMapping = TONES[options.tone ?? "aces"];
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  const view = renderer.domElement;
  view.style.display = "block";

  // Everything is drawn through a camera of our own, so that moving it a hair for each pass never
  // shows in the one the scene's own code is using.
  const lens = new THREE.PerspectiveCamera();
  const set = {
    focus: uniform(10), blur: uniform(0), glow: uniform(1), contrast: uniform(0.25), saturation: uniform(1), vignette: uniform(0.35), grain: uniform(0.35), haze: uniform(1),
    shadows: uniform(new THREE.Color(1, 1, 1)), highlights: uniform(new THREE.Color(1, 1, 1)), seed: uniform(0), unit: uniform(1),
    spread: uniform(0), beam: uniform(new THREE.Color(rays?.color ?? 1)),
  };

  /** The colourist's pass, from light to a finished picture. */
  const grade = (light: Node): Node => Fn(() => {
    const shown = renderOutput(vec4(light, 1)).rgb.toVar();
    const level = dot(shown, vec3(0.2126, 0.7152, 0.0722)).toVar();
    shown.mulAssign(mix(set.shadows, set.highlights, smoothstep(0.04, 0.62, level)));
    shown.assign(mix(vec3(level), shown, set.saturation));
    shown.assign(mix(shown, shown.mul(shown).mul(float(3).sub(shown.mul(2))), set.contrast));
    shown.mulAssign(float(1).sub(smoothstep(0.28, 0.95, screenUV.sub(0.5).length()).mul(set.vignette)));
    // Grain the size it would be on the finished picture, however many pixels it is drawn with.
    const speck = screenCoordinate.div(set.unit).floor();
    const grit = hash(speck.x.add(speck.y.mul(4_099)).add(set.seed)).sub(0.5);
    return vec4(shown.add(grit.mul(set.grain).mul(0.075).mul(float(1).sub(level.mul(0.6)))), 1);
  })();

  /** One tile of corner shading averaged, leaving out whatever is nearer or further than this point. */
  const smoothed = (shade: Node, depth: Node): Node => Fn(() => {
    const texel = vec2(1).div(vec2(textureSize(shade, 0))).toVar();
    const away = (at: Node): Node => perspectiveDepthToViewZ(depth.sample(at).r, cameraNear, cameraFar).negate();
    const here = away(screenUV).toVar();
    const sum = float(0).toVar(), weight = float(0).toVar();
    // Three reads across, each between two texels, cover the five.
    for (const x of [-1.6, 0, 1.6]) for (const y of [-1.6, 0, 1.6]) {
      const at = screenUV.add(vec2(x, y).mul(texel)).toVar();
      const near = float(1).sub(smoothstep(0.01, 0.04, abs(away(at).sub(here)).div(here))).add(0.001).toVar();
      sum.addAssign(shade.sample(at).r.mul(near));
      weight.addAssign(near);
    }
    return sum.div(weight);
  })();

  /** The scene itself, with shading worked out for the corners, as light rather than as colour. */
  const scenery = (samples: number, corners: number): { light: Node; depth: Node } => {
    const before: Node = pass(scene, lens, { samples: 0 });
    before.transparent = false;
    before.setMRT(mrt({ output: normalView }));
    const shade: Node = ao(before.getTextureNode("depth"), before.getTextureNode(), lens);
    shade.resolutionScale = corners;
    // It is worked out from a five by five tile of directions, which shows as grain. Passes that are
    // averaged each turn the tile; a picture drawn once is smoothed over exactly one tile instead.
    shade.useTemporalFiltering = samples === 0;
    const main: Node = pass(scene, lens, { samples });
    main.contextNode = builtinAOContext(samples === 0 ? shade.getTextureNode().sample(screenUV).r : smoothed(shade.getTextureNode(), before.getTextureNode("depth")));
    let light: Node = main.getTextureNode();
    if (rays) {
      const depth = before.getTextureNode("depth");
      const beams: Node = godrays(depth, lens, rays);
      beams.raymarchSteps.value = 48;
      beams.maxDensity.value = 0.9;
      // Falling off towards the end of the shadow camera's range is right for a lamp, not for the sun.
      beams.distanceAttenuation.value = (rays as THREE.PointLight).isPointLight ? 2 : 0;
      const soft: Node = bilateralBlur(beams.getTextureNode());
      light = depthAwareBlend(light, soft.getTextureNode(), depth, lens, { blendColor: set.beam, edgeRadius: 2, edgeStrength: 2 } as never);
      hazes.push(beams);
    }
    shades.push(shade);
    return { light, depth: before.getTextureNode("depth") };
  };
  const shades: Node[] = [];
  const hazes: Node[] = [];

  const near = reference("near", "float", lens), far = reference("far", "float", lens);
  /** Focus for a picture drawn once. Every point gathers what a lens would have spread over it from
   *  round about, so something sharp keeps its edge instead of glowing into the blur behind it. */
  const focused = (light: Node, depth: Node, taps: number): Node => {
    const picture = convertToTexture(light);
    return Fn(() => {
      const awayAt = (at: Node): Node => perspectiveDepthToViewZ(depth.sample(at).r, near, far).negate();
      // What a real lens does: nothing at the focus, and never more than so much behind it.
      const spreadAt = (away: Node): Node => min(abs(away.sub(set.focus)).div(away.max(0.001)), 1).mul(set.spread);
      const texel = vec2(1).div(vec2(textureSize(picture, 0))).toVar();
      const here = awayAt(screenUV).toVar();
      const own = spreadAt(here).toVar();
      const turn = interleavedGradientNoise(screenCoordinate.xy).mul(Math.PI * 2).toVar();
      const sum = picture.sample(screenUV).rgb.toVar(), weight = float(1).toVar();
      Loop(taps, ({ i }: { i: Node }) => {
        const order = float(i).add(0.5).div(taps).toVar();
        // Closer together near the middle, for what is only a little out of focus, and counted for less.
        const radius = pow(order, 0.75).mul(set.spread).toVar();
        const angle = float(i).mul(2.399963).add(turn);
        const at = screenUV.add(vec2(cos(angle), sin(angle)).mul(radius).mul(texel)).toVar();
        const there = awayAt(at).toVar();
        const wide = spreadAt(there).toVar();
        // What is behind this point only shows as far as the point itself is blurred.
        const reaches = smoothstep(radius.sub(1), radius.add(1), select(there.greaterThan(here), min(wide, own.mul(2)), wide));
        const counts = order.sqrt().mul(2).toVar();
        sum.addAssign(mix(sum.div(weight), picture.sample(at).rgb, reaches).mul(counts));
        weight.addAssign(counts);
      });
      return vec4(sum.div(weight), 1);
    })();
  };

  let live: { sharp: THREE.RenderPipeline; soft: THREE.RenderPipeline } | undefined;
  const makeLive = (): NonNullable<typeof live> => {
    const { light, depth } = scenery(4, 0.5);
    const through = (picture: Node): THREE.RenderPipeline => {
      const pipeline = new THREE.RenderPipeline(renderer);
      pipeline.outputColorTransform = false;
      pipeline.outputNode = grade(picture.rgb.add((bloom as Node)(picture, 1, 0.55, 1).rgb.mul(set.glow)));
      return pipeline;
    };
    return { sharp: through(light), soft: through(focused(light, depth, 56)) };
  };

  let saved: { sum: THREE.RenderTarget; sharp: THREE.QuadMesh; soft: THREE.QuadMesh; weight: Node; finish: THREE.RenderPipeline } | undefined;
  const makeSaved = (): NonNullable<typeof saved> => {
    const { light, depth } = scenery(0, 1);
    const sum = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    const weight = uniform(1);
    const adding = (picture: Node): THREE.QuadMesh => {
      const material = new THREE.NodeMaterial();
      // One pass that happens to catch a lamp head-on would leave a white speck in the average.
      material.fragmentNode = vec4(picture.rgb.max(0).min(60).mul(weight), weight);
      return new THREE.QuadMesh(Object.assign(material, { transparent: true, depthTest: false, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor }));
    };
    const finish = new THREE.RenderPipeline(renderer);
    finish.outputColorTransform = false;
    const picture = texture(sum.texture);
    finish.outputNode = grade(picture.rgb.add((bloom as Node)(picture, 1, 0.55, 1).rgb.mul(set.glow)));
    return { sum, sharp: adding(light), soft: adding(focused(light, depth, 20)), weight, finish };
  };

  let size: StageSize = { width: 1, height: 1, pixelRatio: 1, quality: "draft" };
  let reach = 10;
  let ratio = 0;
  let ease = 1;
  const fit = (): void => {
    const wanted = size.quality === "final" ? 1 : Math.min(size.pixelRatio, 1.5) * ease;
    if (wanted === ratio && view.width === Math.floor(size.width * wanted) && view.height === Math.floor(size.height * wanted)) return;
    ratio = wanted;
    renderer.setPixelRatio(ratio);
    renderer.setSize(size.width, size.height);
    set.unit.value = Math.max(1, ratio);
  };

  /** Effects are worked out once for each of the renderer's own frames, and it only counts those
   *  the browser shows. Moments drawn one after another in between would repeat the first one's. */
  const nextFrame = (): void => (renderer as unknown as { _nodes?: { nodeFrame?: { update(): void } } })._nodes?.nodeFrame?.update();

  const drawn = async (): Promise<void> => {
    const backend = renderer.backend as unknown as { isWebGPUBackend?: boolean; device: { queue: { onSubmittedWorkDone(): Promise<void> } }; gl: WebGL2RenderingContext };
    if (backend.isWebGPUBackend) return backend.device.queue.onSubmittedWorkDone();
    const { gl } = backend;
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence) return;
    gl.flush();
    const { port1, port2 } = new MessageChannel();
    while (gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED) await new Promise((go) => { port1.onmessage = go; port2.postMessage(0); });
    port1.close();
    gl.deleteSync(fence);
  };

  /** How far away what is in focus is, when something is. */
  let aimed: number | undefined;
  const spot = new THREE.Vector3();
  const ahead = new THREE.Vector3();
  /** Take up the camera's place, and the look of this moment. */
  const take = (look: FilmLook): { focus: number; blur: number } => {
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    lens.copy(camera, false);
    // Read off the matrix, not the camera's own number: a user may have hold of it (see hand.ts).
    if (!camera.view?.enabled) {
      lens.fov = 2 * THREE.MathUtils.RAD2DEG * Math.atan(1 / camera.projectionMatrix.elements[5]!);
      lens.zoom = 1;
    }
    camera.matrixWorld.decompose(lens.position, lens.quaternion, lens.scale);
    lens.aspect = size.width / size.height;
    lens.clearViewOffset();
    const { focus: at } = look;
    let focus = 10;
    if (typeof at === "number") focus = at;
    else if (at) {
      if (Array.isArray(at)) spot.set(...(at as [number, number, number]));
      else if ((at as THREE.Object3D).isObject3D) (at as THREE.Object3D).getWorldPosition(spot);
      else spot.copy(at as THREE.Vector3);
      focus = spot.sub(lens.position).dot(ahead.set(0, 0, -1).applyQuaternion(lens.quaternion));
    }
    focus = Math.max(lens.near * 1.5, focus);
    const blur = at === undefined ? 0 : Math.max(0, look.blur ?? 1);
    aimed = at === undefined ? undefined : focus;
    renderer.toneMappingExposure = look.exposure ?? 1;
    set.focus.value = focus;
    set.spread.value = (FULL_BLUR * blur * size.height * ratio) / 2;
    set.glow.value = 0.18 * (look.glow ?? 1);
    set.contrast.value = look.contrast ?? 0.25;
    set.saturation.value = look.saturation ?? 1;
    set.vignette.value = look.vignette ?? 0.35;
    set.grain.value = look.grain ?? 0.35;
    for (const [tint, colour] of [[set.shadows, look.shadows], [set.highlights, look.highlights]] as Array<[Node, THREE.ColorRepresentation | undefined]>) {
      (tint.value as THREE.Color).set(colour ?? "#ffffff").convertLinearToSRGB();
      // A tint should change the colour of a tone, not how bright it is.
      const { r, g, b } = tint.value as THREE.Color;
      (tint.value as THREE.Color).multiplyScalar(1 / Math.max(0.05, 0.2126 * r + 0.7152 * g + 0.0722 * b));
    }
    // How far a corner's shade reaches, as a share of what the camera sees at the focus.
    const seen = 2 * focus * Math.tan(THREE.MathUtils.degToRad(lens.fov / 2));
    for (const shade of shades) {
      shade.radius.value = seen * 0.11;
      shade.scale.value = 1.25 * (look.shade ?? 1);
    }
    // As thick for a room as for a valley, and as bright as the light that is in it.
    for (const beams of hazes) beams.density.value = (14 * (look.haze ?? 1)) / reach;
    if (rays) (set.beam.value as THREE.Color).copy(rays.color).multiplyScalar(rays.intensity * ((rays as THREE.PointLight).isPointLight ? 0.02 : 0.25));
    return { focus, blur };
  };

  const base: FilmLook = {};
  for (const key of ["focus", "blur", "glow", "shade", "exposure", "shadows", "highlights", "contrast", "saturation", "vignette", "grain", "haze"] as const) if (options[key] !== undefined) Object.assign(base, { [key]: options[key] });
  const lookAt = (time: number, frame: StageFrame): FilmLook => ({ ...base, ...(update?.(time, frame) ?? {}) });

  let slow = 0;
  const drawLive = async (time: number, frame: StageFrame): Promise<void> => {
    const { blur } = take(lookAt(time, frame));
    set.seed.value = Math.floor(time * 24) * 977;
    live ??= makeLive();
    const began = performance.now();
    nextFrame();
    live[blur > 0 ? "soft" : "sharp"].render();
    await drawn();
    // On a slower machine a card plays smoothly with fewer pixels, not at full size in jerks. What
    // is being checked or saved is always drawn whole.
    if (window.__previewCapture) return;
    slow = performance.now() - began > SLOW_FRAME_MS ? slow + 1 : Math.max(0, slow - 1);
    if (slow > 6 && ease > 0.5) { slow = 0; ease *= 0.8; fit(); }
  };

  const drawSaved = async (time: number, frame: StageFrame): Promise<void> => {
    saved ??= makeSaved();
    const count = Math.min(256, Math.max(1, Math.round(frame.samples ?? options.samples ?? 24)));
    const open = frame.still ? 0 : shutter / frame.fps;
    saved.sum.setSize(view.width, view.height);
    saved.weight.value = 1 / count;
    const lamps: Array<{ light: LampOfAnyKind; home: THREE.Vector3 }> = [];
    const side = new THREE.Vector3(), up = new THREE.Vector3(), way = new THREE.Vector3(), there = new THREE.Vector3();
    let look = {} as FilmLook;
    renderer.setRenderTarget(saved.sum);
    const { autoClear } = renderer;
    const background = renderer.getClearColor(new THREE.Color()), alpha = renderer.getClearAlpha();
    renderer.setClearColor(0, 0);
    renderer.clear();
    renderer.setClearColor(background, alpha);
    for (let i = 0; i < count; i++) {
      const later = open ? ((((i * 5) % count) + 0.5) / count - 0.5) * open : 0;
      const at = frame.near(later);
      look = lookAt(at.time, at.frame);
      const { focus, blur } = take(look);
      // Each pass sees from one point on the lens. Blurred by the gap to the next, a few dozen of
      // them look like all of it; left sharp, the edge of a tree comes out as a row of thin ones.
      set.spread.value *= 1.4 / Math.sqrt(count);

      // Another point on the lens, still looking at the same place where things are sharp.
      const across = FULL_BLUR * blur * focus * Math.tan(THREE.MathUtils.degToRad(lens.fov / 2));
      const [lx, ly] = count > 1 ? disc(i, count, 0) : [0, 0];
      const shift = [lx * across, ly * across] as const;
      lens.position.addScaledVector(side.set(1, 0, 0).applyQuaternion(lens.quaternion), shift[0]).addScaledVector(up.set(0, 1, 0).applyQuaternion(lens.quaternion), shift[1]);
      const tall = 2 * focus * Math.tan(THREE.MathUtils.degToRad(lens.fov / 2)) / lens.zoom;
      const [px, py] = count > 1 ? [fraction(0.5 + i * 0.7548777) - 0.5, fraction(0.5 + i * 0.5698403) - 0.5] : [0, 0];
      lens.setViewOffset(size.width, size.height, px - (shift[0] / tall) * size.height, py + (shift[1] / tall) * size.height, size.width, size.height);
      lens.updateMatrixWorld();

      scene.traverseVisible((one) => {
        const light = one as LampOfAnyKind;
        if (!light.isLight || !light.castShadow || (light as THREE.AmbientLight).isAmbientLight) return;
        lamps.push({ light, home: light.position.clone() });
        light.getWorldPosition(there);
        if (light.target) light.target.getWorldPosition(way); else way.set(0, 0, 0);
        way.sub(there);
        const away = way.length() || 1;
        way.divideScalar(away);
        side.set(0, 1, 0).cross(way);
        if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
        side.normalize();
        up.copy(way).cross(side);
        const [dx, dy] = count > 1 ? disc((i * 7 + lamps.length * 3) % count, count, lamps.length) : [0, 0];
        const wide = sizeOf(light, away);
        light.position.addScaledVector(side, dx * wide).addScaledVector(up, dy * wide);
        if (!light.target) light.position.addScaledVector(way, (fraction(i * 0.618) * 2 - 1) * wide * 0.7);
      });
      renderer.setRenderTarget(saved.sum);
      renderer.autoClear = false;
      nextFrame();
      saved[blur > 0 ? "soft" : "sharp"].render(renderer);
      renderer.autoClear = autoClear;
      for (const { light, home } of lamps.splice(0)) light.position.copy(home);
      // Hundreds of passes queued at once can take the graphics card away from everything else.
      if (i % 4 === 3) await drawn();
    }
    renderer.setRenderTarget(null);
    take(look);
    set.seed.value = Math.round(time * frame.fps) * 977;
    nextFrame();
    saved.finish.render();
    await drawn();
  };

  let loading: Promise<void> | undefined;
  const load = (): Promise<void> => loading ??= (async () => {
    await Promise.all([renderer.init(), options.load?.()]);
    await makeSurfaces(renderer);
    reach = Math.max(0.01, prepareShadows(scene));
  })();

  return {
    view,
    camera,
    scene,
    aim: () => aimed,
    load,
    resize(next) { size = next; fit(); },
    async draw(time, frame) {
      // A stage with a `load` of its own never calls this one.
      await load();
      // Something made since may have brought surfaces of its own.
      await makeSurfaces(renderer);
      await (frame.quality === "final" ? drawSaved(time, frame) : drawLive(time, frame));
    },
    notes: () => inspect(scene, camera),
  };
}
