/**
 * Shapes with no hard joins: fruit, rock, bodies, hands.
 *
 * Boxes and cylinders pushed into each other always show where they meet. Here a shape is a function
 * that says how far any point is from its skin, and shapes described that way can be melted together,
 * so a leg grows out of a body. `sculpt` finds the skin and gives back one ordinary mesh.
 */
import * as THREE from "three/webgpu";

type Spot = readonly [number, number, number];

/** How far a point is from the skin: negative inside, positive outside. */
export interface Form {
  (x: number, y: number, z: number): number;
  /** A box it fits in. A function written by hand needs `sculpt`'s `bounds` instead. */
  box?: THREE.Box3;
}

const form = (distance: (x: number, y: number, z: number) => number, box: THREE.Box3): Form => Object.assign(distance, { box });
const around = (spots: readonly Spot[], reach: number): THREE.Box3 => new THREE.Box3().setFromPoints(spots.map((spot) => new THREE.Vector3(...spot))).expandByScalar(reach);
const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
/** Math.hypot, which guards against numbers no scene contains and takes ten times as long. */
const length3 = (x: number, y: number, z: number): number => Math.sqrt(x * x + y * y + z * z);
/** The nearest a form could be to a point, going by its box. */
const nearest = ({ min, max }: THREE.Box3, x: number, y: number, z: number): number => {
  const dx = x < min.x ? min.x - x : x > max.x ? x - max.x : 0;
  const dy = y < min.y ? min.y - y : y > max.y ? y - max.y : 0;
  const dz = z < min.z ? min.z - z : z > max.z ? z - max.z : 0;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
};

/** A ball, or with three radii an egg. */
export function ball([cx, cy, cz]: Spot, radius: number | Spot): Form {
  if (typeof radius === "number") return form((x, y, z) => length3(x - cx, y - cy, z - cz) - radius, around([[cx, cy, cz]], radius));
  const [rx, ry, rz] = radius;
  const box = new THREE.Box3(new THREE.Vector3(cx - rx, cy - ry, cz - rz), new THREE.Vector3(cx + rx, cy + ry, cz + rz));
  const least = Math.min(rx, ry, rz);
  return form((x, y, z) => {
    const px = (x - cx) / rx, py = (y - cy) / ry, pz = (z - cz) / rz;
    const k = length3(px, py, pz);
    const slope = length3(px / rx, py / ry, pz / rz);
    return slope > 1e-9 ? (k * (k - 1)) / slope : -least;
  }, box);
}

/** A limb from one point to another, thicker at one end if it has two radii. */
export function limb(from: Spot, to: Spot, start: number, end = start): Form {
  const [ax, ay, az] = from;
  const bx = to[0] - ax, by = to[1] - ay, bz = to[2] - az;
  const square = bx * bx + by * by + bz * bz || 1e-9;
  const taper = start - end;
  const lean = square - taper * taper;
  return form((x, y, z) => {
    const px = x - ax, py = y - ay, pz = z - az;
    const along = px * bx + py * by + pz * bz;
    // One end swallows the other: it is a ball.
    if (lean <= 0) return start > end ? length3(px, py, pz) - start : length3(px - bx, py - by, pz - bz) - end;
    const past = along - square;
    const side = length3(px * square - bx * along, py * square - by * along, pz * square - bz * along) / square;
    // Where a tapering skin meets the round of each end, measured square to the skin rather than to
    // the bone: several of these in a row would show a ring at each joint otherwise.
    const turn = Math.sign(taper) * taper * taper * side * side * square;
    if (Math.sign(past) * lean * past * past > turn) return Math.sqrt(side * side + (past * past) / square) - end;
    if (Math.sign(along) * lean * along * along < turn) return Math.sqrt(side * side + (along * along) / square) - start;
    return (side * Math.sqrt(lean * square) + along * taper) / square - start;
  }, around([from, to], Math.max(start, end)));
}

/** A limb through several points, for tails, necks, roots and tentacles. Each point has a radius. */
export function path(points: ReadonlyArray<readonly [number, number, number, number]>, smooth = 10): Form {
  const curve = new THREE.CatmullRomCurve3(points.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
  const steps = Math.max(1, (points.length - 1) * smooth);
  const at = (i: number): { spot: Spot; radius: number } => {
    const along = (i / steps) * (points.length - 1);
    const k = Math.min(points.length - 2, Math.floor(along));
    const { x, y, z } = curve.getPoint(i / steps);
    return { spot: [x, y, z], radius: THREE.MathUtils.lerp(points[k]![3], points[k + 1]![3], along - k) };
  };
  const parts = Array.from({ length: steps }, (_, i) => limb(at(i).spot, at(i + 1).spot, at(i).radius, at(i + 1).radius));
  const box = parts.reduce((all, part) => all.union(part.box!), new THREE.Box3());
  return form((x, y, z) => {
    let near = Infinity;
    for (const part of parts) {
      const least = nearest(part.box!, x, y, z);
      if (least === 0 || least < near) near = Math.min(near, part(x, y, z));
    }
    return near;
  }, box);
}

/** A block, given its whole size, with corners rounded by `round`. */
export function block([cx, cy, cz]: Spot, [w, h, d]: Spot, round = 0): Form {
  const hx = w / 2 - round, hy = h / 2 - round, hz = d / 2 - round;
  return form((x, y, z) => {
    const px = Math.abs(x - cx) - hx, py = Math.abs(y - cy) - hy, pz = Math.abs(z - cz) - hz;
    return length3(Math.max(px, 0), Math.max(py, 0), Math.max(pz, 0)) + Math.min(Math.max(px, py, pz), 0) - round;
  }, new THREE.Box3(new THREE.Vector3(cx - w / 2, cy - h / 2, cz - d / 2), new THREE.Vector3(cx + w / 2, cy + h / 2, cz + d / 2)));
}

const boxOf = (forms: readonly Form[]): THREE.Box3 | undefined => (forms.every((one) => one.box) ? forms.reduce((all, one) => all.union(one.box!), new THREE.Box3()) : undefined);
const withBox = (distance: Form, box: THREE.Box3 | undefined): Form => (box ? form(distance, box) : distance);

/** Melt forms together. `softness` is about how wide the join is; 0 is a plain crease. */
export function blend(softness: number, ...forms: Form[]): Form {
  const box = boxOf(forms)?.expandByScalar(softness / 4);
  return withBox((x, y, z) => {
    let near = forms[0]!(x, y, z);
    for (let i = 1; i < forms.length; i++) {
      const one = forms[i]!;
      // Some forms say they are nearer than they are. Held to their box as well, one that is too far
      // to matter can be passed over without leaving a step in the skin where that begins.
      const least = one.box ? nearest(one.box, x, y, z) : 0;
      if (least > 0 && least > near + softness) continue;
      const next = least > 0 ? Math.max(least, one(x, y, z)) : one(x, y, z);
      const h = softness > 0 ? Math.max(softness - Math.abs(near - next), 0) / softness : 0;
      near = Math.min(near, next) - h * h * softness * 0.25;
    }
    return near;
  }, box);
}

/** Cut forms out of another, with the edge of the cut rounded by `softness`. */
export function carve(softness: number, from: Form, ...holes: Form[]): Form {
  return withBox((x, y, z) => {
    let solid = from(x, y, z);
    for (const hole of holes) {
      const cut = -hole(x, y, z);
      const h = softness > 0 ? Math.max(softness - Math.abs(solid - cut), 0) / softness : 0;
      solid = Math.max(solid, cut) + h * h * softness * 0.25;
    }
    return solid;
  }, from.box);
}

/** Both sides from one: build the right half (x above 0) and the left is its reflection. */
export function mirror(half: Form): Form {
  const box = half.box && new THREE.Box3(new THREE.Vector3(-Math.max(Math.abs(half.box.min.x), Math.abs(half.box.max.x)), half.box.min.y, half.box.min.z), new THREE.Vector3(Math.max(Math.abs(half.box.min.x), Math.abs(half.box.max.x)), half.box.max.y, half.box.max.z));
  return withBox((x, y, z) => half(Math.abs(x), y, z), box);
}

/** Push the skin in and out by a function of the point, for bark, rock and wrinkles. Keep it small. */
export function rough(amount: number, of: Form, by: (x: number, y: number, z: number) => number): Form {
  return withBox((x, y, z) => of(x, y, z) - amount * by(x, y, z), of.box?.clone().expandByScalar(Math.abs(amount)));
}

/** Smooth random numbers through space, about -1 to 1, for `rough` and `paint`. */
export function lumps(x: number, y: number, z: number, seed = 1): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const fx = x - xi, fy = y - yi, fz = z - zi;
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy), w = fz * fz * (3 - 2 * fz);
  const at = (dx: number, dy: number, dz: number): number => {
    let h = Math.imul(xi + dx, 374_761_393) ^ Math.imul(yi + dy, 668_265_263) ^ Math.imul(zi + dz, 2_147_483_647) ^ Math.imul(seed, 1_274_126_177);
    h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
    return ((h ^ (h >>> 16)) >>> 0) / 2_147_483_648 - 1;
  };
  const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
  return mix(
    mix(mix(at(0, 0, 0), at(1, 0, 0), u), mix(at(0, 1, 0), at(1, 1, 0), u), v),
    mix(mix(at(0, 0, 1), at(1, 0, 1), u), mix(at(0, 1, 1), at(1, 1, 1), u), v), w);
}

export interface SculptOptions {
  /** Cells along its longest side, 24 to 220. Default 96. Thin parts need more. */
  detail?: number;
  /** [least corner, greatest corner]. Only for a form written by hand. */
  bounds?: readonly [Spot, Spot];
  /** How wide one tile of a surface is on it, in the scene's own units. Default 1. */
  tile?: number;
  /** A colour for each point, for a pale belly or a dark nose. The material needs `vertexColors: true`. */
  paint?(x: number, y: number, z: number, normal: Spot): THREE.ColorRepresentation;
}

const BLOCK = 16;

/** Find the skin of a form and make a mesh of it, with smooth normals and texture coordinates. */
export function sculpt(shape: Form, { detail = 96, bounds, tile = 1, paint }: SculptOptions = {}): THREE.BufferGeometry {
  const box = bounds ? new THREE.Box3(new THREE.Vector3(...bounds[0]), new THREE.Vector3(...bounds[1])) : shape.box?.clone();
  if (!box || box.isEmpty()) throw new Error("sculpt() cannot tell how big this form is. Give `bounds` as [[least x, y, z], [greatest x, y, z]].");
  const size = box.getSize(new THREE.Vector3());
  const step = Math.max(size.x, size.y, size.z) / clamp(Math.round(detail), 24, 220);
  box.expandByScalar(step * 2);
  box.getSize(size);
  const [nx, ny, nz] = [size.x, size.y, size.z].map((side) => Math.ceil(side / step) + 1) as [number, number, number];
  const { x: ox, y: oy, z: oz } = box.min;

  // Most of the box is nowhere near the skin. Ask once for each block of cells, and look closer,
  // in smaller blocks and then cell by cell, only where the skin could pass through it.
  const field = new Float32Array(nx * ny * nz);
  const fill = (bx: number, by: number, bz: number, side: number): void => {
    const [ex, ey, ez] = [Math.min(nx, bx + side), Math.min(ny, by + side), Math.min(nz, bz + side)];
    const half = (side - 1) / 2;
    const middle = shape(ox + (bx + half) * step, oy + (by + half) * step, oz + (bz + half) * step);
    // Half the block's diagonal, and as much again for forms that say they are nearer than they are.
    const close = Math.abs(middle) < step * side * 0.87 * 1.5;
    if (close && side > 4) {
      for (let z = bz; z < ez; z += side / 2) for (let y = by; y < ey; y += side / 2) for (let x = bx; x < ex; x += side / 2) fill(x, y, z, side / 2);
      return;
    }
    for (let z = bz; z < ez; z++) for (let y = by; y < ey; y++) for (let x = bx; x < ex; x++) {
      field[(z * ny + y) * nx + x] = close ? shape(ox + x * step, oy + y * step, oz + z * step) : middle;
    }
  };
  for (let z = 0; z < nz; z += BLOCK) for (let y = 0; y < ny; y += BLOCK) for (let x = 0; x < nx; x += BLOCK) fill(x, y, z, BLOCK);

  const which = new Int32Array(nx * ny * nz).fill(-1);
  const spots: number[] = [];
  const normals: number[] = [];
  const slope = (x: number, y: number, z: number): [number, number, number] => {
    const e = step * 0.35;
    return [(shape(x + e, y, z) - shape(x - e, y, z)) / (2 * e), (shape(x, y + e, z) - shape(x, y - e, z)) / (2 * e), (shape(x, y, z + e) - shape(x, y, z - e)) / (2 * e)];
  };
  for (let z = 0; z < nz - 1; z++) for (let y = 0; y < ny - 1; y++) for (let x = 0; x < nx - 1; x++) {
    const at = (z * ny + y) * nx + x;
    let crossings = 0, sx = 0, sy = 0, sz = 0;
    const edge = (a: number, b: number, x0: number, y0: number, z0: number, axis: number): void => {
      const da = field[a]!, db = field[b]!;
      if (da < 0 === db < 0) return;
      const t = da / (da - db);
      sx += x0 + (axis === 0 ? t : 0);
      sy += y0 + (axis === 1 ? t : 0);
      sz += z0 + (axis === 2 ? t : 0);
      crossings++;
    };
    const up = nx, back = nx * ny;
    for (let j = 0; j < 2; j++) for (let k = 0; k < 2; k++) {
      edge(at + j * up + k * back, at + 1 + j * up + k * back, 0, j, k, 0);
      edge(at + j + k * back, at + up + j + k * back, j, 0, k, 1);
      edge(at + j + k * up, at + back + j + k * up, j, k, 0, 2);
    }
    if (!crossings) continue;
    let px = ox + (x + sx / crossings) * step, py = oy + (y + sy / crossings) * step, pz = oz + (z + sz / crossings) * step;
    let [gx, gy, gz] = slope(px, py, pz);
    // Two short steps onto the true skin, or the grid shows as facets where light grazes it.
    for (let pass = 0; pass < 2; pass++) {
      const steep = gx * gx + gy * gy + gz * gz;
      if (steep < 1e-6) break;
      const move = clamp(shape(px, py, pz) / steep, -step * 0.5, step * 0.5);
      px -= gx * move; py -= gy * move; pz -= gz * move;
      [gx, gy, gz] = slope(px, py, pz);
    }
    const length = length3(gx, gy, gz) || 1;
    which[at] = spots.length / 3;
    spots.push(px, py, pz);
    normals.push(gx / length, gy / length, gz / length);
  }
  if (!spots.length) throw new Error("sculpt() found nothing: the form has no inside within its bounds.");

  // A surface is laid on from the side each face looks most towards, so it is never stretched. A
  // corner shared by faces that look different ways is needed once for each.
  const position: number[] = [], normal: number[] = [], uvs: number[] = [], colours: number[] = [], index: number[] = [];
  const kept = new Map<number, number>();
  const colour = new THREE.Color();
  const corner = (id: number, axis: number): number => {
    const key = id * 3 + axis;
    let found = kept.get(key);
    if (found === undefined) {
      found = position.length / 3;
      kept.set(key, found);
      const [x, y, z] = [spots[id * 3]!, spots[id * 3 + 1]!, spots[id * 3 + 2]!];
      const facing: Spot = [normals[id * 3]!, normals[id * 3 + 1]!, normals[id * 3 + 2]!];
      position.push(x, y, z);
      normal.push(...facing);
      if (axis === 0) uvs.push(z / tile, y / tile); else if (axis === 1) uvs.push(x / tile, z / tile); else uvs.push(x / tile, y / tile);
      if (paint) { colour.set(paint(x, y, z, facing)); colours.push(colour.r, colour.g, colour.b); }
    }
    return found;
  };
  const face = (a: number, b: number, c: number, d: number, flip: boolean): void => {
    const corners = [which[a]!, which[b]!, which[c]!, which[d]!];
    if (corners.some((id) => id < 0)) return;
    const toward = [0, 1, 2].map((axis) => Math.abs(corners.reduce((sum, id) => sum + normals[id * 3 + axis]!, 0)));
    const axis = toward.indexOf(Math.max(...toward));
    const [p, q, r, s] = corners.map((id) => corner(id, axis)) as [number, number, number, number];
    if (flip) index.push(p, r, q, p, s, r); else index.push(p, q, r, p, r, s);
  };
  for (let z = 1; z < nz - 1; z++) for (let y = 1; y < ny - 1; y++) for (let x = 1; x < nx - 1; x++) {
    const at = (z * ny + y) * nx + x;
    const inside = field[at]! < 0;
    if (inside !== field[at + 1]! < 0) face(at - nx - nx * ny, at - nx * ny, at, at - nx, !inside);
    if (inside !== field[at + nx]! < 0) face(at - 1 - nx * ny, at - 1, at, at - nx * ny, !inside);
    if (inside !== field[at + nx * ny]! < 0) face(at - 1 - nx, at - nx, at, at - 1, !inside);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(position, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normal, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  if (paint) geometry.setAttribute("color", new THREE.Float32BufferAttribute(colours, 3));
  geometry.setIndex(index);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}
