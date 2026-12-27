# Making it look real

Simple shapes in flat colours read as plastic however well they are lit. What changes that most, in
order: surfaces with grain and wear, one strong light with a dark side to it, shapes without hard
joins, and a lens that chooses what to look at. All four are made in code, from `blacksite/look`.

## `film`: the camera and the light

`...film({ scene, camera, update })` spread into a stage draws the scene: soft shadows, darkened
corners, glow round what is brighter than white, focus, grain and colour. It sizes itself, so there is
no renderer to make. The first frames are quick versions for the card; a saved file or a `close` look
draws every frame many times and averages them, which gives true soft shadows, focus and motion blur.

- `focus`: a distance, a point, or an object to follow; `blur` is how shallow it is (1 a portrait,
  3 a macro shot).
- `exposure`, `contrast`, `saturation`, `vignette`, `grain`, `glow`, `shade` (the corners), and
  `shadows` and `highlights`, two tints.
- `rays`: a directional or point light whose beams show in the air, with `haze` for how strongly.
  It needs something to shine past: a window frame, trunks, blinds.
- `tone`: "aces" (contrasty, the default), "agx" (gentler), "neutral" (colours exact).
- Whatever `update` returns changes the look from then on in that shot: `return { focus: cup, blur: 2 }`.

A light's `userData.size` is how big it is in the scene's units. A window is large and its shadows are
soft; a bare bulb is small and they are sharp.

`surroundings({ sky, horizon, ground, strength, glows })` as `scene.environment` fills the shadows and
is what metal, glass and glaze reflect. A `glow` is a light seen in the reflection: a window with
`panes`, a softbox, a low sun. Indoors keep `strength` low, or nothing is dark.

## `surface`: materials

Describe one point of a tile and get the maps of a material. `p` runs from 0 to 1 across it, and
`noise`, `cells` and `specks` repeat without a seam. `scale: [3, 60]` stretches noise into streaks.
Colours and arithmetic come from `three/tsl`. Real surfaces vary in roughness as much as in colour:
worn places are smoother, dirt is duller. `relief` only catches the light, so keep it small.

```ts
// .blacksite/library/materials.ts
/** Surfaces made in code: planks, plaster, worn brass, forest floor. Give one to a MeshStandardMaterial. */
import { abs, color, floor, fract, hash, max, mix, sin, smoothstep } from "three/tsl";
import { noise, specks, surface } from "blacksite/look";

/** Planks lying along x, `boards` of them up the tile. */
export const planks = ({ boards = 5, light = "#a56e3c", dark = "#3b2114", repeat = 1 as number | [number, number] } = {}) => surface((p) => {
  const across = fract(p.y.mul(boards)), id = hash(floor(p.y.mul(boards)).add(3));
  const warp = noise(p, { scale: [2, boards * 2], detail: 3, seed: 3 });
  const rings = sin(across.mul(2.4).add(warp.mul(3.4)).add(id.mul(9)).mul(6.283)).mul(0.5).add(0.5);
  const fibre = noise(p, { scale: [5, 240], detail: 3, seed: 5 });
  const pores = smoothstep(0.6, 0.78, noise(p, { scale: [30, 420], detail: 1, seed: 9 }));
  const gap = smoothstep(0, 0.025, across).mul(smoothstep(1, 0.975, across));
  const tone = rings.pow(2).mul(0.22).add(fibre.sub(0.5).mul(0.8)).add(id.sub(0.5).mul(0.35)).add(0.4);
  const wood = mix(mix(color(dark), color(light), tone), color("#1d1009"), pores.mul(0.5));
  return {
    color: mix(color("#0c0604"), wood, gap.mul(0.85).add(0.15)),
    rough: noise(p, { scale: 5, seed: 11 }).mul(0.35).add(0.26).add(pores.mul(0.15)),
    height: rings.mul(0.1).add(fibre.mul(0.35)).sub(pores.mul(0.25)).add(gap.mul(0.45)),
  };
}, { size: 2048, relief: 0.0025, repeat, name: "planks" });

export const plaster = ({ tint = "#a49b8a", repeat = 1 as number | [number, number] } = {}) => surface((p) => {
  const big = noise(p, { scale: 3, detail: 5, seed: 5 }), trowel = noise(p, { scale: [6, 9], seed: 13 }), fine = noise(p, { scale: 70, detail: 2, seed: 9 });
  const worn = smoothstep(0.5, 0.75, big).mul(0.4);
  return {
    color: mix(mix(color(tint).mul(0.6), color(tint), big.mul(0.7).add(trowel.mul(0.35))), color("#62523f"), worn),
    rough: fine.mul(0.08).add(0.88),
    height: trowel.mul(0.7).add(fine.mul(0.12)),
  };
}, { relief: 0.02, repeat, name: "plaster" });

/** Metal that has been handled: polished where it is touched, dark in the pits. */
export const brass = ({ shine = "#dbb264", patina = "#54401f", repeat = 1 as number | [number, number] } = {}) => surface((p) => {
  const spun = noise(p, { scale: [3, 260], detail: 2, seed: 3 }), smudge = noise(p, { scale: [9, 7], seed: 15 });
  const aged = smoothstep(0.52, 0.72, noise(p, { scale: 5, detail: 6, seed: 7 })), pits = specks(p, { scale: [90, 70], size: 0.28, chance: 0.12, seed: 19 });
  return {
    color: mix(mix(mix(color(shine).mul(0.85), color(shine), smudge), color(patina), aged.mul(0.7)), color("#2d2010"), pits.mul(0.7)),
    rough: spun.mul(0.1).add(smudge.mul(0.2)).add(aged.mul(0.3)).add(pits.mul(0.3)).add(0.14),
    metal: aged.mul(-0.4).sub(pits.mul(0.4)).add(1),
    height: spun.mul(0.12).sub(pits.mul(0.3)).add(aged.mul(0.1)).add(0.4),
  };
}, { relief: 0.0035, repeat, name: "brass" });

/** Earth with moss in the hollows. */
export const earth = ({ repeat = 6 as number | [number, number] } = {}) => surface((p) => {
  const big = noise(p, { scale: 4, detail: 6 }), fine = noise(p, { scale: 50, detail: 3, seed: 5 });
  const stones = specks(p, { scale: 26, size: 0.3, chance: 0.2, seed: 21 });
  const moss = smoothstep(0.48, 0.62, big);
  return {
    color: mix(mix(mix(color("#2a2117"), color("#5a4a30"), fine), color("#3f4a22"), moss), color("#6d675c"), stones.mul(moss.oneMinus())),
    rough: max(0.8, abs(fine).mul(0.2).add(0.8)),
    height: big.mul(0.4).add(fine.mul(0.4)).add(stones.mul(0.2)),
  };
}, { relief: 0.02, repeat, name: "earth" });
```

## Light and a lens

One warm light in the picture, one cool one from a window behind the camera, and focus that moves from
one to the other. Grain has to run along the thing it is on: a box lays the whole tile on every side,
so its texture coordinates are set for the planks here.

```ts
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { stage } from "blacksite/stage";
import { ball, blend, film, path, sculpt, surroundings } from "blacksite/look";
import { brass, planks, plaster } from "library/materials";

const scene = new THREE.Scene();
scene.background = new THREE.Color("#0b0d12");
scene.environment = surroundings({
  sky: "#2b2d33", horizon: "#231f1c", ground: "#120d0a",
  glows: [{ from: [-0.8, 0.55, 0.75], size: [34, 44], color: "#a9c4ff", strength: 5, panes: [2, 2] }],
});
const add = (name: string, shape: THREE.BufferGeometry, material: THREE.Material, at: [number, number, number]): THREE.Mesh => {
  const mesh = new THREE.Mesh(shape, material);
  mesh.name = name;
  mesh.position.set(...at);
  mesh.castShadow = mesh.receiveShadow = true;
  scene.add(mesh);
  return mesh;
};

const top = new RoundedBoxGeometry(14, 0.4, 8, 3, 0.06);
const { position, uv } = top.attributes as Record<string, THREE.BufferAttribute>;
for (let i = 0; i < position!.count; i++) uv!.setXY(i, position!.getX(i) / 8, position!.getZ(i) / 8 + 0.5);
add("table", top, new THREE.MeshStandardMaterial(planks()), [0, -0.2, 0]);
add("wall", new THREE.PlaneGeometry(30, 16), new THREE.MeshStandardMaterial(plaster({ repeat: [3, 1.6] })), [0, 5, -4.2]);

const turned = (...points: Array<[number, number]>): THREE.LatheGeometry => new THREE.LatheGeometry(points.map(([x, y]) => new THREE.Vector2(x, y)), 96);
add("candlestick", turned([0, 0], [0.8, 0], [0.84, 0.06], [0.8, 0.14], [0.3, 0.24], [0.15, 0.42], [0.2, 0.6], [0.13, 0.76], [0.13, 1.3], [0.32, 1.42], [0.34, 1.5], [0, 1.5]), new THREE.MeshStandardMaterial(brass({ repeat: [2, 1] })), [-1.1, 0, -0.4]);
// Wax lets light through; giving it a little of its own near the flame says so.
add("candle", turned([0, 0], [0.2, 0], [0.2, 1.12], [0.16, 1.16], [0, 1.1]), new THREE.MeshPhysicalMaterial({ color: "#efe2c4", roughness: 0.5, emissive: "#ff8a3a", emissiveIntensity: 0.12 }), [-1.1, 1.5, -0.4]);
const flame = add("flame", turned([0, 0], [0.05, 0.05], [0.075, 0.14], [0.045, 0.3], [0, 0.46]), new THREE.MeshStandardMaterial({ color: "#000", emissive: "#ff9640", emissiveIntensity: 22 }), [-1.1, 2.62, -0.4]);
flame.castShadow = flame.receiveShadow = false;

const fruit = sculpt(blend(0.5, ball([0, 0.6, 0], [0.66, 0.62, 0.64]), ball([0.05, 1.25, 0], [0.3, 0.44, 0.3])), {
  detail: 72,
  paint: (_x, y, _z, facing) => new THREE.Color("#8f9638").lerp(new THREE.Color("#bcae48"), Math.min(1, y / 1.7)).lerp(new THREE.Color("#a5522c"), Math.max(0, facing[0] * 0.7 + facing[2] * 0.3) * 0.6),
});
const pear = add("pear", fruit, new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.45, clearcoat: 0.25, clearcoatRoughness: 0.35 }), [1.2, 0, 0.9]);
pear.add(new THREE.Mesh(sculpt(path([[0.05, 1.6, 0, 0.045], [0.07, 1.82, 0.02, 0.03], [0.15, 2.02, 0.03, 0.04]]), { detail: 40 }), new THREE.MeshStandardMaterial({ color: "#3d2817", roughness: 0.9 })));

const fire = new THREE.PointLight("#ffa04d", 34);
fire.position.set(-1.1, 2.85, -0.4);
fire.castShadow = true;
fire.userData.size = 0.12;
const window = new THREE.SpotLight("#9dbcff", 1100, 0, 0.4, 0.5);
window.position.set(-9, 8, 9);
window.castShadow = true;
window.userData.size = 1.2;
scene.add(fire, window, window.target);

const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 60);
stage({
  duration: 6,
  aspect: 2,
  controls: { window: { label: "Window light", min: 0, max: 3000, value: 1100, step: 50 } },
  ...film({
    scene, camera, shadows: "#dfe6ff", highlights: "#fff1dc",
    update(t, { progress, controls }) {
      const p = progress * progress * (3 - 2 * progress);
      const flicker = 1 + 0.12 * Math.sin(t * 9) * Math.sin(t * 5.3 + 1);
      fire.intensity = 34 * flicker;
      flame.scale.set(1, flicker, 1);
      window.intensity = controls.window!;
      camera.position.set(0.9 + p * 0.8, 1.9 - p * 0.3, 8.2 - p * 1.4);
      camera.lookAt(0.1, 1.35, 0);
      return { focus: [-1.1 + 2.3 * p, 1.6 - 0.8 * p, -0.4 + 1.5 * p], blur: 1.4 };
    },
  }),
});
```

## `sculpt`: shapes with no hard joins

Fruit, rock, animals, hands. `ball`, `limb` (two radii), `path` (a tail or a root, each point with its
own radius) and `block` are melted together by `blend(softness, …)`, cut by `carve`, and reflected by
`mirror`, which builds both sides from the right half. `sculpt` turns the result into one smooth mesh.
`paint` colours each point, for which the material needs `vertexColors: true`.

Build an animal as a skeleton: chest, belly and skull as balls, then limbs that start inside them.
Look at reference proportions, get the outline right from the side first, and only then colour it. The
eyes do more than anything else: separate glossy spheres, set into the head, with a light to catch.

```ts
import * as THREE from "three";
import { stage } from "blacksite/stage";
import { ball, blend, carve, film, limb, lumps, mirror, noise, path, rough, sculpt, surface, surroundings } from "blacksite/look";
import { color, mix } from "three/tsl";
import { earth } from "library/materials";

const scene = new THREE.Scene();
scene.background = new THREE.Color("#0d1114");
scene.environment = surroundings({ sky: "#3a4a58", horizon: "#51493c", ground: "#17130e", strength: 0.7, glows: [{ from: [0.9, 0.7, -0.4], size: [40, 30], color: "#ffd9a0", strength: 5 }] });

// A sitting fox, facing +z.
const body = blend(0.35, ball([0, 0.62, -0.28], [0.46, 0.52, 0.5]), ball([0, 1.05, 0.05], [0.36, 0.48, 0.36]), limb([0, 1.35, 0.12], [0, 1.72, 0.2], 0.24, 0.2));
const legs = mirror(blend(0.16, limb([0.19, 1.0, 0.24], [0.2, 0.12, 0.42], 0.15, 0.085), ball([0.2, 0.08, 0.5], [0.1, 0.08, 0.15]), ball([0.36, 0.38, -0.12], [0.2, 0.34, 0.36]), ball([0.4, 0.08, 0.16], [0.11, 0.08, 0.2])));
const skull = blend(0.2, ball([0, 1.95, 0.24], [0.3, 0.27, 0.29]), limb([0, 1.88, 0.42], [0, 1.82, 0.74], 0.15, 0.065), mirror(ball([0.17, 1.85, 0.3], [0.15, 0.14, 0.16])));
const ears = mirror(carve(0.04, path([[0.17, 2.1, 0.18, 0.14], [0.21, 2.26, 0.16, 0.1], [0.24, 2.44, 0.14, 0.025]]), ball([0.22, 2.24, 0.32], [0.07, 0.16, 0.1])));
const tail = path([[0, 0.3, -0.65, 0.12], [0.45, 0.2, -0.75, 0.19], [0.85, 0.22, -0.35, 0.25], [0.88, 0.2, 0.15, 0.22], [0.62, 0.16, 0.5, 0.05]]);
const form = rough(0.012, blend(0.1, body, legs, skull, ears, tail), (x, y, z) => lumps(x * 9, y * 5, z * 9));

const [russet, umber, cream, soot] = ["#c2571a", "#8a3a12", "#f2e9dc", "#1c120d"].map((hex) => new THREE.Color(hex)) as [THREE.Color, THREE.Color, THREE.Color, THREE.Color];
const { clamp, smoothstep: step } = THREE.MathUtils;
const coat = sculpt(form, {
  detail: 180, tile: 0.8,
  paint(x, y, z, facing) {
    const c = russet.clone().lerp(umber, clamp(facing[1] * 0.4 + lumps(x * 3, y * 3, z * 3) * 0.3, 0, 1));
    c.lerp(cream, step(z - Math.abs(x) * 1.3 + lumps(x * 12, y * 6, z * 12) * 0.06, 0.12, 0.3) * step(y, 0.75, 1) * (1 - step(y, 1.78, 1.9)));
    if (x > 0.4 && y < 0.6 && z > 0.2) c.lerp(cream, step(z + lumps(x * 9, y * 9, z * 9) * 0.08, 0.22, 0.34));
    if (z > 0.1 && y < 0.62 && Math.abs(x) < 0.34) c.lerp(soot, 1 - step(y + lumps(x * 14, y * 5, z * 14) * 0.08, 0.35, 0.6));
    return y > 2.2 ? c.lerp(soot, step(y, 2.28, 2.42)) : c;
  },
});
const fur = surface((p) => {
  const strands = noise(p, { scale: [120, 14], detail: 3, seed: 3 }), clumps = noise(p, { scale: [18, 5], detail: 3, seed: 8 });
  return { color: mix(color("#c9c0b8"), color("#ffffff"), strands.mul(0.7).add(clumps.mul(0.5))), rough: 0.85, height: strands.mul(0.6).add(clumps.mul(0.5)) };
}, { relief: 0.012, name: "fur" });

const fox = new THREE.Group();
fox.name = "fox";
const add = (shape: THREE.BufferGeometry, material: THREE.Material, at: [number, number, number] = [0, 0, 0], to: THREE.Object3D = fox): THREE.Mesh => {
  const mesh = new THREE.Mesh(shape, material);
  mesh.position.set(...at);
  mesh.castShadow = mesh.receiveShadow = true;
  to.add(mesh);
  return mesh;
};
add(coat, new THREE.MeshPhysicalMaterial({ ...fur, vertexColors: true, sheen: 0.5, sheenRoughness: 0.5, sheenColor: new THREE.Color("#ffb070") }));
const wet = new THREE.MeshPhysicalMaterial({ color: "#0c0806", roughness: 0.25, clearcoat: 1 });
add(new THREE.SphereGeometry(0.05, 24, 16), wet, [0, 1.85, 0.8]);
for (const side of [-1, 1]) {
  const eye = add(new THREE.SphereGeometry(0.06, 32, 24), new THREE.MeshPhysicalMaterial({ color: "#5a2f08", roughness: 0.05, clearcoat: 1 }), [side * 0.135, 1.985, 0.5]);
  add(new THREE.SphereGeometry(0.045, 24, 16), wet, [side * 0.006, 0, 0.022], eye).scale.set(0.6, 1, 1);
}
add(new THREE.PlaneGeometry(30, 30).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial(earth()), [0, 0, 0], scene).name = "ground";
const bark = new THREE.MeshStandardMaterial({ color: "#3a2c20", roughness: 0.95 });
for (let i = 0; i < 16; i++) {
  const angle = i * 2.4, away = 3.5 + (i % 5) * 1.3;
  add(new THREE.CylinderGeometry(0.22, 0.34, 12, 24), bark, [Math.cos(angle) * away + 0.6, 6, -Math.abs(Math.sin(angle)) * away - 1.6], scene).name = "tree";
}
const sun = new THREE.DirectionalLight("#ffd29a", 5);
sun.position.set(6, 9, -7);
sun.castShadow = true;
scene.add(fox, sun);

const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 60);
stage({
  duration: 4,
  ...film({
    scene, camera, rays: sun, haze: 0.8, focus: [0, 1.95, 0.6], exposure: 1.1, highlights: "#ffe9cf", shadows: "#d6e2ea",
    update(t) {
      camera.position.set(1.7 - t * 0.25, 1.55, 5.4 - t * 0.15);
      camera.lookAt(0.1, 1.25, 0);
    },
  }),
});
```

## Looking closely

A sheet of moments is too small to show grain that runs the wrong way, a handle that stops short of
its cup or a freckle the size of a coin, and those are what make a scene look made by a machine. Once
a shot works, look at it with `close`: three or four parts of the picture, drawn as they would be
saved. Expect to go round twice. Things worth checking each time:

- where one thing meets another: does it stand on it, sink into it, or float;
- edges: real ones are rounded and catch the light (`RoundedBoxGeometry`, a lathe with a small step);
- repeats: a tile that shows its pattern needs a lower `repeat` or something lying across it;
- the darkest and lightest parts: something should be near black, and little should be pure white.

`findings` names parts that touch nothing, stretched textures, relief that is too strong, metal with
nothing to reflect and lights without shadows. Give meshes a `name`, so that it can say which.

## What it costs

The first picture takes a few seconds, most of it preparing the graphics card; a question card shows
a still until then. Each different `surface` adds to that, so use one for many things and change its
tint with the material's `color`. If a finding says frames are slow, the usual reasons are many
shadow-casting lights, a `sculpt` with too much `detail`, and `transmission` glass that fills the
picture.

`ui_preview_export` draws a still 96 times and a video frame 24 times; `samples` sets it. A shot with
a wide-open lens or a large light needs more. Save a still of each shot and look at it before saving
the video.
