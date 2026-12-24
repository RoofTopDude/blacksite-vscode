# A sequence in parts

Three modules in the library and one short preview that uses them. An option on a card, the finished
sequence and a single corrected shot are all versions of that last part.

## Camera moves

Each takes how far through the shot it is, from 0 to 1, so the same move works at any length.

```ts
// .blacksite/library/camera.ts
/** Camera moves: dolly between two framings, orbit, hand-held sway. Each takes progress 0-1. */
import * as THREE from "three";

type Point = [number, number, number];
export interface Framing { at: Point; look: Point; fov?: number }

/** Starts and stops gently. Leave it out for a move that is cut into or out of. */
export const ease = (p: number): number => p * p * (3 - 2 * p);

const between = (a: Point, b: Point, p: number): THREE.Vector3 => new THREE.Vector3(...a).lerp(new THREE.Vector3(...b), p);

export function dolly(camera: THREE.PerspectiveCamera, p: number, from: Framing, to: Framing): void {
  camera.position.copy(between(from.at, to.at, p));
  camera.lookAt(between(from.look, to.look, p));
  camera.fov = THREE.MathUtils.lerp(from.fov ?? 35, to.fov ?? from.fov ?? 35, p);
  camera.updateProjectionMatrix();
}

/** Angles in degrees; 0 is in front of the subject. */
export function orbit(camera: THREE.PerspectiveCamera, p: number, { around, radius, height, from, to }: { around: Point; radius: number; height: number; from: number; to: number }): void {
  const angle = THREE.MathUtils.degToRad(THREE.MathUtils.lerp(from, to, p));
  camera.position.set(around[0] + Math.sin(angle) * radius, around[1] + height, around[2] + Math.cos(angle) * radius);
  camera.lookAt(...around);
}

/** Call after placing the camera. The same time always gives the same sway. */
export function handheld(camera: THREE.PerspectiveCamera, t: number, amount = 0.01): void {
  camera.rotation.x += amount * (Math.sin(t * 1.7) + 0.5 * Math.sin(t * 4.3 + 1));
  camera.rotation.y += amount * (Math.sin(t * 1.3 + 2) + 0.5 * Math.sin(t * 3.7));
}
```

## The set

A function that builds the place once and returns what moves in it.

```ts
// .blacksite/library/headland.ts
/** A headland at dusk with a lighthouse and a moving sea. `update(t)` turns the lamp and the water. */
import * as THREE from "three";

/** The same numbers every time, so every moment and every export match. */
export function seeded(seed: number): () => number {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

export function headland() {
  const scene = new THREE.Scene();
  const dusk = new THREE.Color("#27344f");
  scene.background = dusk;
  scene.fog = new THREE.Fog(dusk, 18, 70);

  const sun = new THREE.DirectionalLight("#ff9a62", 3.2);
  sun.position.set(-14, 5, -10);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -12, right: 12, top: 12, bottom: -12, far: 50 });
  scene.add(sun, new THREE.HemisphereLight("#7d9bd1", "#1c1a22", 1.4));

  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(160, 160, 160, 160).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: "#1d3550", roughness: 0.42, metalness: 0.3 }),
  );
  const rest = (water.geometry.attributes.position as THREE.BufferAttribute).clone();
  scene.add(water);

  const random = seeded(7);
  const rock = new THREE.MeshStandardMaterial({ color: "#4b4a50", roughness: 1, flatShading: true });
  for (let i = 0; i < 34; i++) {
    const size = 1 + random() * 1.5;
    const stone = new THREE.Mesh(new THREE.DodecahedronGeometry(size), rock);
    const angle = random() * Math.PI * 2;
    const away = 0.6 + random() * 3.6;
    stone.position.set(Math.cos(angle) * away, 0.3 - away * 0.36, Math.sin(angle) * away);
    stone.rotation.set(random() * 3, random() * 3, random() * 3);
    stone.castShadow = stone.receiveShadow = true;
    scene.add(stone);
  }

  const tower = new THREE.Group();
  const white = new THREE.MeshStandardMaterial({ color: "#e9e2d5", roughness: 0.8 });
  const red = new THREE.MeshStandardMaterial({ color: "#a8382f", roughness: 0.7 });
  for (let band = 0; band < 4; band++) {
    const part = new THREE.Mesh(new THREE.CylinderGeometry(0.86 - band * 0.09, 0.95 - band * 0.09, 1.2, 40), band % 2 ? red : white);
    part.position.y = 2 + band * 1.2;
    tower.add(part);
  }
  const roof = new THREE.Mesh(new THREE.ConeGeometry(0.75, 0.7, 40), red);
  roof.position.y = 7.55;
  const glass = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.45, 0.8, 24), new THREE.MeshStandardMaterial({ color: "#fff1c9", emissive: "#ffca6b", emissiveIntensity: 2.4 }));
  glass.position.y = 6.8;
  tower.add(roof, glass);
  tower.traverse((part) => { part.castShadow = part.receiveShadow = part !== glass; });
  scene.add(tower);

  const lamp = new THREE.Group();
  lamp.position.y = 6.8;
  // The beam seen in the haze: a cone that adds light, and fades to nothing at its far end.
  const cone = new THREE.CylinderGeometry(2.6, 0.2, 26, 48, 24, true).rotateX(Math.PI / 2).translate(0, 0, 13);
  const along = cone.attributes.position as THREE.BufferAttribute;
  const glow = new THREE.Color("#ffc872");
  cone.setAttribute("color", new THREE.Float32BufferAttribute(Array.from({ length: along.count }, (_, i) => glow.clone().multiplyScalar(0.16 * (1 - along.getZ(i) / 26) ** 2).toArray()).flat(), 3));
  for (const side of [1, -1]) {
    const beam = new THREE.Mesh(
      cone,
      new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false }),
    );
    beam.rotation.y = side > 0 ? 0 : Math.PI;
    lamp.add(beam);
  }
  scene.add(lamp);

  return {
    scene,
    update(t: number): void {
      lamp.rotation.y = t * 0.7;
      const points = water.geometry.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < points.count; i++) {
        const x = rest.getX(i), z = rest.getZ(i);
        points.setY(i, -0.7 + 0.16 * Math.sin(x * 0.7 + t * 1.1) + 0.12 * Math.sin(z * 0.9 - t * 0.8 + x * 0.2));
      }
      points.needsUpdate = true;
      water.geometry.computeVertexNormals();
    },
  };
}
```

## The sequence

Each shot is a function of its own progress. To redo one, change that line; to offer another way of
filming it, put a second version on a card with `duration` cut down to the shot.

```ts
import * as THREE from "three";
import { stage } from "blacksite/stage";
import { dolly, ease, handheld, orbit } from "library/camera";
import { headland } from "library/headland";

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.shadowMap.enabled = true;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 200);
const place = headland();

const SHOTS: Record<string, (p: number, t: number) => void> = {
  "Across the water": (p) => dolly(camera, ease(p), { at: [-13, 0.8, 17], look: [0, 3.2, 0] }, { at: [-6, 1.6, 13], look: [0, 3.6, 0] }),
  "Around the lamp": (p) => orbit(camera, p, { around: [0, 6.6, 0], radius: 5.5, height: 1.2, from: 20, to: 95 }),
  "Left behind": (p, t) => { dolly(camera, ease(p), { at: [4, 1.2, 8], look: [0, 4.5, 0], fov: 50 }, { at: [10, 5, 22], look: [0, 3.5, 0], fov: 32 }); handheld(camera, t); },
};

stage({
  duration: 12,
  aspect: 2.39,
  shots: [{ name: "Across the water", at: 0 }, { name: "Around the lamp", at: 4.5 }, { name: "Left behind", at: 8 }],
  view: renderer.domElement,
  resize({ width, height, pixelRatio }) {
    renderer.setPixelRatio(pixelRatio);
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  },
  draw(t, { shot, shotProgress }) {
    place.update(t);
    SHOTS[shot!]!(shotProgress, t);
    renderer.render(place.scene, camera);
  },
});
```

## A shot blocked out

What to show first: the same camera, with boxes where things will be.

```ts
import * as THREE from "three";
import { stage } from "blacksite/stage";
import { dolly, ease } from "library/camera";

const renderer = new THREE.WebGLRenderer({ antialias: true });
const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 200);
const scene = new THREE.Scene();
scene.background = new THREE.Color("#cfd3d8");
const grey = new THREE.MeshStandardMaterial({ color: "#9aa0a8" });
const block = (w: number, h: number, d: number, x: number, z: number): void => {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), grey);
  mesh.position.set(x, h / 2, z);
  scene.add(mesh);
};
block(1.8, 7.5, 1.8, 0, 0);
block(9, 0.6, 9, 0, 0);
scene.add(new THREE.GridHelper(60, 30, "#7b818a", "#b4b9c0"), new THREE.HemisphereLight("#ffffff", "#70757c", 2.6));

stage({
  duration: 4,
  aspect: 2.39,
  view: renderer.domElement,
  resize({ width, height, pixelRatio }) { renderer.setPixelRatio(pixelRatio); renderer.setSize(width, height); camera.aspect = width / height; camera.updateProjectionMatrix(); },
  draw(t, { progress }) {
    dolly(camera, ease(progress), { at: [-13, 0.8, 17], look: [0, 3.2, 0] }, { at: [-6, 1.6, 13], look: [0, 3.6, 0] });
    renderer.render(scene, camera);
  },
});
```

## Things that depend on their own past

Sparks, smoke, falling objects. `step` moves them on by one tick and `reset` puts them back, with
the same seed, so moment 2.0 is the same however the user got there.

```ts
import { stage } from "blacksite/stage";
import { seeded } from "library/headland";

interface Spark { x: number; y: number; vx: number; vy: number; age: number }
let sparks: Spark[] = [];
let random = seeded(1);

stage({
  duration: 4,
  reset() { sparks = []; random = seeded(1); },
  step(dt, t) {
    if (t < 2.5) for (let i = 0; i < 4; i++) sparks.push({ x: 0, y: 0, vx: (random() - 0.5) * 2.4, vy: 2 + random() * 2, age: 0 });
    for (const spark of sparks) { spark.vy -= 4 * dt; spark.x += spark.vx * dt; spark.y += spark.vy * dt; spark.age += dt; }
    sparks = sparks.filter((spark) => spark.age < 1.6);
  },
  draw(t, { canvas, width, height, pixelRatio }) {
    const pen = canvas!.getContext("2d")!;
    pen.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    pen.fillStyle = "#0b0d14";
    pen.fillRect(0, 0, width, height);
    pen.globalCompositeOperation = "lighter";
    for (const spark of sparks) {
      pen.fillStyle = `hsl(${35 - spark.age * 18} 100% ${70 - spark.age * 30}% / ${1 - spark.age / 1.6})`;
      pen.beginPath();
      pen.arc(width / 2 + spark.x * height * 0.22, height * 0.8 - spark.y * height * 0.3, height * 0.012, 0, Math.PI * 2);
      pen.fill();
    }
    pen.globalCompositeOperation = "source-over";
  },
  facts: () => ({ sparks: sparks.length }),
});
```

## Smaller things

- **Titles** over a 3D scene: give `view` an element that holds the renderer's canvas and a heading,
  and set the heading's opacity in `draw`. Exported videos include it.
- **Glow, depth of field, grain:** `EffectComposer` and the passes in `three/addons/postprocessing/`.
  Render the composer in `draw` and size it in `resize`.
- **`quality`** in `resize` and `draw` is `"final"` while a file is being saved. Use it for shadow
  maps or samples that are too slow to play live.
- **Reflections without files:** `RoomEnvironment` from `three/addons/environments/RoomEnvironment.js`
  through `PMREMGenerator` gives metal something to reflect.
- A camera that ends inside something, or passes through it, shows as two very different moments of
  one shot. Look at `at: ["45%", "50%", "55%"]` around it.
