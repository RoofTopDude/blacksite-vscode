/**
 * Materials worked out in code: wood, stone, worn metal, skin.
 *
 * The author describes one point of the surface (its colour, how rough and metallic it is, how high
 * it stands) and the graphics card works out a tile of it. Written as a loop in JavaScript the same
 * thing takes seconds a surface, which is why scenes used to be made of flat colours.
 *
 * A finished tile is read back into ordinary textures. That costs a few milliseconds and means the
 * same surface can be drawn by any renderer, or written into a .glb.
 */
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";

/** A value worked out on the graphics card. The published types describe each node so narrowly that
 *  ordinary arithmetic on them does not type-check, so here a node is a node. */
export type Node = any;
export type Point = Node;
const { float, floor, fract, hash, max, min, mrt, mix, select, smoothstep, sRGBTransferOETF, uv, vec2, vec3, vec4 } = TSL as Record<string, Node>;

export type Scale = number | readonly [number, number];
const pair = (scale: Scale): [number, number] => {
  const [x, y] = typeof scale === "number" ? [scale, scale] : scale;
  // A whole number of cells to a tile, or its edges would not meet.
  return [Math.max(1, Math.round(x)), Math.max(1, Math.round(y))];
};

/** A random number for one cell, the same for the cell that comes round again on the next tile. */
const random = (cell: Node, period: Node, seed: Node, which: number): Node => {
  const at = cell.sub(floor(cell.div(period)).mul(period)).add(0.5).floor();
  return hash(at.x.add(at.y.mul(period.x)).add(seed.mul(8_191)).add(which * 104_729));
};

/** One layer of smooth noise, about 0 and tiling every `period` cells. A shader function rather
 *  than inlined, because compiling is most of what a surface costs. */
const layer: Node = (TSL.Fn as Node)(([p, period, seed]: Node[]) => {
  const cell = floor(p).toVar();
  const f = fract(p).toVar();
  const ease = f.mul(f).mul(f).mul(f.mul(f.mul(6).sub(15)).add(10));
  const corner = (x: number, y: number): Node => {
    const turn = random(cell.add(vec2(x, y)), period, seed, 0).mul(Math.PI * 2);
    return turn.cos().mul(f.x.sub(x)).add(turn.sin().mul(f.y.sub(y)));
  };
  return mix(mix(corner(0, 0), corner(1, 0), ease.x), mix(corner(0, 1), corner(1, 1), ease.x), ease.y);
}).setLayout({ name: "surfaceLayer", type: "float", inputs: [{ name: "p", type: "vec2" }, { name: "period", type: "vec2" }, { name: "seed", type: "float" }] });

export interface NoiseOptions {
  /** How many features fit across the tile, or [across, up]. [3, 60] gives long thin streaks. */
  scale?: Scale;
  /** Layers of finer detail on top of the first, 1 to 8. */
  detail?: number;
  /** How strong each finer layer is beside the one before. Default 0.5. */
  roughness?: number;
  seed?: number;
}

/** Smooth random variation from 0 to 1, mostly near the middle. */
export function noise(p: Point, { scale = 4, detail = 4, roughness = 0.5, seed = 1 }: NoiseOptions = {}): Node {
  const [x, y] = pair(scale);
  let sum: Node = float(0);
  let strength = 1;
  let total = 0;
  for (let i = 0; i < Math.min(8, Math.max(1, Math.round(detail))); i++) {
    const period = vec2(x * 2 ** i, y * 2 ** i);
    sum = sum.add(layer(p.mul(period), period, float(seed + i * 17)).mul(strength));
    total += strength;
    strength *= roughness;
  }
  return sum.div(total).mul(0.85).add(0.5).clamp(0, 1);
}

const nearestCell: Node = (TSL.Fn as Node)(([p, period, seed]: Node[]) => {
  const cell = floor(p).toVar();
  const f = fract(p).toVar();
  const best = vec4(8, 0, 0, 0).toVar();
  const at = (x: number, y: number): Node => {
    const there = cell.add(vec2(x, y));
    return vec2(x, y).add(vec2(random(there, period, seed, 1), random(there, period, seed, 2)).mul(0.86).add(0.07)).sub(f);
  };
  for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
    const to = at(x, y).toVar();
    const away = to.dot(to);
    best.assign(select(away.lessThan(best.x), vec4(away, to, random(cell.add(vec2(x, y)), period, seed, 3)), best));
  }
  const edge = float(8).toVar();
  for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
    const to = at(x, y).toVar();
    const across = to.sub(best.yz).toVar();
    const length = across.length();
    edge.assign(select(length.greaterThan(0.001), min(edge, to.add(best.yz).mul(0.5).dot(across.div(max(length, 0.001)))), edge));
  }
  return vec3(edge, best.w, best.x.sqrt());
}).setLayout({ name: "surfaceCells", type: "vec3", inputs: [{ name: "p", type: "vec2" }, { name: "period", type: "vec2" }, { name: "seed", type: "float" }] });

/** The tile broken into cells: paving, scales, cracked mud, leather. `edge` is the distance to the
 *  nearest border (0 on it), `id` a random number of the cell's own, `middle` the distance to its centre. */
export function cells(p: Point, { scale = 8, seed = 1 }: { scale?: Scale; seed?: number } = {}): { edge: Node; id: Node; middle: Node } {
  const period = vec2(...pair(scale));
  const found = nearestCell(p.mul(period), period, float(seed)).toVar();
  return { edge: found.x, id: found.y, middle: found.z };
}

/** Round spots, 1 inside and 0 outside: freckles, pits, rivets, rain. `size` is a spot's radius as a
 *  share of its cell, `chance` how many of the cells have one. */
export function specks(p: Point, { scale = 40, size = 0.25, chance = 0.4, soft = 0.4, seed = 1 }: { scale?: Scale; size?: number; chance?: number; soft?: number; seed?: number } = {}): Node {
  const { middle, id } = cells(p, { scale, seed });
  const mine = fract(id.mul(97.3)).mul(0.6).add(0.4).mul(size);
  return smoothstep(mine, mine.mul(1 - Math.min(0.95, Math.max(0.05, soft))), middle).mul(select(id.lessThan(chance), 1, 0));
}

export interface SurfacePoint {
  /** A colour: "#a06b3b" through `color()` from three/tsl, or any vec3. */
  color: Node | string;
  /** 0 a mirror, 1 chalk. Default 0.8. */
  rough?: Node | number;
  /** 0 or 1 for real materials, between them for tarnish. */
  metal?: Node | number;
  /** How high this point stands, 0 to 1. Only makes light catch it; the shape stays as it is. */
  height?: Node | number;
}

export interface SurfaceOptions {
  /** Pixels along one side of the tile: 256, 512, 1024 (default) or 2048. */
  size?: number;
  /** How deep the relief is, as a share of the tile's width. 0.002 is planed wood, 0.01 plaster,
   *  0.05 rubble. Default 0.01. */
  relief?: number;
  /** How often the tile repeats over the model's own texture coordinates. */
  repeat?: Scale;
  /** What to call it when something about it is worth saying. */
  name?: string;
}

/** Give these to a MeshStandardMaterial or MeshPhysicalMaterial. */
export interface SurfaceMaps {
  map: THREE.DataTexture;
  roughnessMap: THREE.DataTexture;
  metalnessMap: THREE.DataTexture;
  normalMap: THREE.DataTexture;
  roughness: number;
  metalness: number;
}

/** What a baked surface remembers about itself, for whoever checks the scene. */
export interface SurfaceNotes { name?: string; steep: number }

interface Job { at: (p: Point) => SurfacePoint; size: number; relief: number; maps: SurfaceMaps; notes: SurfaceNotes }
const waiting: Job[] = [];
let made = 0;

const SIZES = [256, 512, 1024, 2048];

/**
 * Describe a surface; get the maps of a material. It is worked out just before the scene is first
 * drawn, so this can be called anywhere, as often as there are materials.
 */
export function surface(at: (p: Point) => SurfacePoint, { size = 1024, relief = 0.01, repeat = 1, name }: SurfaceOptions = {}): SurfaceMaps {
  if (typeof at !== "function") throw new Error("surface() takes a function of a point that returns { color, rough, metal, height }.");
  const side = SIZES.find((known) => known >= size) ?? 2048;
  const [across, up] = typeof repeat === "number" ? [repeat, repeat] : repeat;
  const texture = (srgb: boolean): THREE.DataTexture => {
    const made = new THREE.DataTexture(new Uint8Array(side * side * 4), side, side);
    made.wrapS = made.wrapT = THREE.RepeatWrapping;
    made.magFilter = THREE.LinearFilter;
    made.minFilter = THREE.LinearMipmapLinearFilter;
    made.generateMipmaps = true;
    made.anisotropy = 8;
    made.repeat.set(across, up);
    if (srgb) made.colorSpace = THREE.SRGBColorSpace;
    return made;
  };
  const packed = texture(false);
  const maps: SurfaceMaps = { map: texture(true), roughnessMap: packed, metalnessMap: packed, normalMap: texture(false), roughness: 1, metalness: 1 };
  const notes: SurfaceNotes = { name: name ?? `surface ${++made}`, steep: 0 };
  maps.map.name = notes.name!;
  maps.map.userData["surface"] = notes;
  waiting.push({ at, size: side, relief, maps, notes });
  return maps;
}

/** Work out every surface that has been described and not yet made. */
export async function makeSurfaces(renderer: THREE.WebGPURenderer): Promise<void> {
  const jobs = waiting.splice(0);
  if (!jobs.length) return;
  const before = renderer.getRenderTarget();
  const drawn = jobs.map((job) => {
    const target = new THREE.RenderTarget(job.size, job.size, { count: 2, type: THREE.UnsignedByteType, depthBuffer: false, generateMipmaps: false, magFilter: THREE.NearestFilter, minFilter: THREE.NearestFilter });
    target.textures[0]!.name = "look";
    target.textures[1]!.name = "relief";
    const { color, rough = 0.8, metal = 0, height = 0.5 } = job.at(uv());
    const shade = typeof color === "string" ? (TSL.color as Node)(color) : vec3(color);
    // Eight bits are too few for a height that light will be bent by: it would come out in terraces.
    // It is kept in two channels, with room either side of 0 to 1 for sums that stray outside.
    const high = float(height).mul(0.5).add(0.25).clamp(0, 0.999).mul(255);
    const material = new THREE.NodeMaterial();
    material.fragmentNode = mrt({
      look: vec4(sRGBTransferOETF(shade.clamp(0, 1)), float(rough).clamp(0.03, 1)),
      relief: vec4(floor(high).div(255), fract(high), float(metal).clamp(0, 1), 1),
    });
    const quad = new THREE.QuadMesh(material);
    renderer.setRenderTarget(target);
    quad.render(renderer);
    return { job, target, material };
  });
  renderer.setRenderTarget(before);
  // WebGL counts rows from the bottom of a picture and WebGPU from the top.
  const upsideDown = !!(renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend;
  await Promise.all(drawn.map(async ({ job, target, material }) => {
    const [look, relief] = await Promise.all([0, 1].map((index) => renderer.readRenderTargetPixelsAsync(target, 0, 0, job.size, job.size, index) as Promise<Uint8Array>));
    unpack(job, look!, relief!, upsideDown);
    target.dispose();
    material.dispose();
  }));
}

function unpack({ size, relief, maps, notes }: Job, look: Uint8Array, high: Uint8Array, upsideDown: boolean): void {
  const colour = maps.map.image.data as Uint8Array;
  const packed = maps.roughnessMap.image.data as Uint8Array;
  const normal = maps.normalMap.image.data as Uint8Array;
  const height = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const from = (upsideDown ? size - 1 - y : y) * size;
    for (let x = 0; x < size; x++) {
      const here = (y * size + x) * 4;
      const there = (from + x) * 4;
      colour[here] = look[there]!;
      colour[here + 1] = look[there + 1]!;
      colour[here + 2] = look[there + 2]!;
      colour[here + 3] = packed[here + 3] = normal[here + 3] = 255;
      // Where glTF keeps them: roughness in green, metalness in blue.
      packed[here + 1] = look[there + 3]!;
      packed[here + 2] = high[there + 2]!;
      height[y * size + x] = (high[there]! + high[there + 1]! / 255) / 255 * 2;
    }
  }
  const strength = 0.5 * size * relief;
  let steep = 0;
  for (let y = 0; y < size; y++) {
    const above = ((y + 1) % size) * size;
    const below = ((y + size - 1) % size) * size;
    for (let x = 0; x < size; x++) {
      const right = (x + 1) % size;
      const left = (x + size - 1) % size;
      const dx = (height[y * size + right]! - height[y * size + left]!) * strength;
      const dy = (height[above + x]! - height[below + x]!) * strength;
      const slope = dx * dx + dy * dy;
      const short = 127.5 / Math.sqrt(slope + 1);
      const here = (y * size + x) * 4;
      normal[here] = 127.5 - dx * short;
      normal[here + 1] = 127.5 - dy * short;
      normal[here + 2] = 127.5 + short;
      steep += Math.atan(Math.sqrt(slope));
    }
  }
  notes.steep = (steep / (size * size)) * (180 / Math.PI);
  for (const map of [maps.map, maps.roughnessMap, maps.normalMap]) map.needsUpdate = true;
}

/** For a scene drawn by a renderer that cannot make them, or a model that is only being saved. */
window.__previewSurfaces = async () => {
  if (!waiting.length) return;
  const renderer = new THREE.WebGPURenderer();
  await renderer.init();
  await makeSurfaces(renderer);
  await renderer.dispose();
};
