# Models

`.glb`, `.gltf` with its files beside it, `.fbx`, `.obj`, `.stl` and `.ply` can be shown and
imported. A `model` preview is the short way to look at files: paths one to a line, all of them side
by side and to scale, with sizes, triangle counts and animations reported back.

## Building one in code

Furniture, buildings, machines and simple creatures come out well from boxes, lathed and extruded
shapes. Name the parts: the names survive into the file, and code that loads it can find the lid.

```ts
// .blacksite/library/crate.ts
/** A slatted wooden crate, 1 m unless told otherwise, standing on y = 0. The lid is a part called "Lid", hinged at the back. */
import * as THREE from "three";

export function crate({ size = 1, slats = 5, color = "#a9743f" }: { size?: number; slats?: number; color?: string } = {}): THREE.Group {
  const whole = new THREE.Group();
  whole.name = "Crate";
  const wood = new THREE.MeshStandardMaterial({ name: "Wood", color, roughness: 0.85 });
  const frame = new THREE.MeshStandardMaterial({ name: "Frame", color: new THREE.Color(color).multiplyScalar(0.6), roughness: 0.9 });
  const add = (to: THREE.Object3D, material: THREE.Material, size3: [number, number, number], at: [number, number, number]): void => {
    const part = new THREE.Mesh(new THREE.BoxGeometry(...size3), material);
    part.position.set(...at);
    to.add(part);
  };

  const half = size / 2;
  const thick = size * 0.05;
  const each = (size - thick) / slats;
  for (let i = 0; i < slats; i++) {
    const y = thick / 2 + each * (i + 0.5);
    const tall = each * 0.9;
    add(whole, wood, [size, tall, thick], [0, y, half - thick / 2]);
    add(whole, wood, [size, tall, thick], [0, y, -half + thick / 2]);
    add(whole, wood, [thick, tall, size - thick * 2], [half - thick / 2, y, 0]);
    add(whole, wood, [thick, tall, size - thick * 2], [-half + thick / 2, y, 0]);
  }
  for (const x of [-1, 1]) for (const z of [-1, 1]) {
    add(whole, frame, [thick * 2, size, thick * 2], [x * (half - thick / 2), half, z * (half - thick / 2)]);
  }
  add(whole, frame, [size, thick, size], [0, thick / 2, 0]);

  // The group sits on the hinge, so turning it opens the lid.
  const lid = new THREE.Group();
  lid.name = "Lid";
  lid.position.set(0, size, -half);
  add(lid, wood, [size * 1.06, thick, size * 1.06], [0, thick / 2, half]);
  add(lid, frame, [size * 0.12, thick, size * 1.06], [0, thick * 1.5, half]);
  whole.add(lid);
  return whole;
}
```

## Several beside each other

```ts
import { showModels } from "blacksite/models";
import { crate } from "library/crate";

await showModels({
  "Pine, 5 slats": crate(),
  "Oak, 3 slats": crate({ slats: 3, color: "#7a5230" }),
  "Small tea chest": crate({ size: 0.6, slats: 7, color: "#b88a5a" }),
});
```

`ui_preview_export` with this preview and the path `assets/{name}.glb` saves one file for each, and
`assets/crate.glb` with `only: "Pine, 5 slats"` saves that one.

## Giving it an animation

An `AnimationClip` in the object's `animations` goes into the `.glb` with it. A track is named after
the part it moves.

```ts
import * as THREE from "three";
import { showModels } from "blacksite/models";
import { crate } from "library/crate";

const chest = crate();
const turn = (degrees: number): number[] => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(degrees)).toArray();
chest.animations = [new THREE.AnimationClip("Open", -1, [
  new THREE.QuaternionKeyframeTrack("Lid.quaternion", [0, 0.9, 1.2, 3], [...turn(0), ...turn(-112), ...turn(-104), ...turn(-104)]),
])];
await showModels({ Crate: chest });
```

## A creature with a skeleton

Loose parts make a doll. `rig` puts joints into one sculpted skin, so that it bends, and `animate`
writes a clip from a function of time. Say where each joint is in the shape and what it hangs from;
`end` is how far the last one of a chain reaches. Turns are in degrees.

```ts
// .blacksite/library/stalker.ts
/** A gaunt thing that goes on long arms, 1.9 m, facing +z, standing on y = 0. Clips: "Idle", "Stalk". Joints: Hips, Chest, Neck, Head, ArmL/R, HandL/R, LegL/R, FootL/R. */
import * as THREE from "three";
import { ball, blend, limb, lumps, mirror, rough, sculpt } from "blacksite/look";
import { animate, rig, type Joint } from "blacksite/models";

const torso = blend(0.12, ball([0, 1.02, -0.12], [0.15, 0.14, 0.13]), limb([0, 1.05, -0.1], [0, 1.45, 0.1], 0.1, 0.16), ball([0, 1.45, 0.08], [0.21, 0.2, 0.17]), limb([0, 1.5, 0.12], [0, 1.68, 0.34], 0.07, 0.06));
const skull = blend(0.06, ball([0, 1.74, 0.42], [0.1, 0.13, 0.14]), limb([0, 1.68, 0.48], [0, 1.62, 0.6], 0.07, 0.045));
const limbs = mirror(blend(0.06,
  limb([0.2, 1.5, 0.08], [0.36, 0.95, 0.12], 0.065, 0.045), limb([0.36, 0.95, 0.12], [0.34, 0.3, 0.42], 0.045, 0.03), limb([0.34, 0.3, 0.42], [0.33, 0.08, 0.56], 0.035, 0.012),
  limb([0.1, 0.98, -0.12], [0.15, 0.5, 0.06], 0.08, 0.05), limb([0.15, 0.5, 0.06], [0.14, 0.06, -0.06], 0.045, 0.032), limb([0.14, 0.05, -0.08], [0.14, 0.03, 0.14], 0.035, 0.02)));

const side = (name: string, x: number): Record<string, Joint> => ({
  [`Arm${name}`]: { at: [0.2 * x, 1.5, 0.08], parent: "Chest" },
  [`Hand${name}`]: { at: [0.36 * x, 0.95, 0.12], parent: `Arm${name}`, end: [0.33 * x, 0.08, 0.56] },
  [`Leg${name}`]: { at: [0.1 * x, 0.98, -0.12], parent: "Hips" },
  [`Foot${name}`]: { at: [0.15 * x, 0.5, 0.06], parent: `Leg${name}`, end: [0.14 * x, 0.04, 0.05] },
});

export function stalker({ color = "#8d8378" }: { color?: string } = {}): THREE.SkinnedMesh {
  const skin = sculpt(rough(0.006, blend(0.05, torso, skull, limbs), (x, y, z) => lumps(x * 14, y * 9, z * 14)), {
    detail: 150,
    paint: (x, y, z, facing) => new THREE.Color(color).multiplyScalar(0.75 + 0.3 * facing[1] + 0.2 * lumps(x * 8, y * 8, z * 8)).lerp(new THREE.Color("#2a1512"), THREE.MathUtils.smoothstep(z, 0.5, 0.58) * (y > 1.5 ? 1 : 0)),
  });
  const body = rig(skin, {
    Hips: { at: [0, 1.02, -0.12] }, Chest: { at: [0, 1.25, 0], parent: "Hips" },
    Neck: { at: [0, 1.52, 0.14], parent: "Chest" }, Head: { at: [0, 1.68, 0.34], parent: "Neck", end: [0, 1.66, 0.58] },
    ...side("L", 1), ...side("R", -1),
  }, new THREE.MeshStandardMaterial({ name: "Skin", vertexColors: true, roughness: 0.62 }), { name: "Stalker" });

  const wave = (t: number, every: number, late = 0): number => Math.sin(((t / every) - late) * Math.PI * 2);
  animate(body, "Idle", 4, (t) => ({
    Chest: { turn: [3 * wave(t, 4), 0, 0] }, Neck: { turn: [0, 0, 5 * wave(t, 4, 0.2)] },
    // The head tilts at once and is then held, which is what makes it look like listening.
    Head: { turn: [0, 0, 24 * THREE.MathUtils.smoothstep(t, 1.5, 1.7) * (1 - THREE.MathUtils.smoothstep(t, 3.2, 3.9))] },
  }));
  animate(body, "Stalk", 1.6, (t) => {
    const step = wave(t, 1.6);
    const lift = (late: number): number => Math.max(0, wave(t, 1.6, late));
    return {
      Hips: { move: [0, 0.03 * wave(t, 0.8, 0.1) - 0.05, 0], turn: [8, 6 * step, 0] }, Chest: { turn: [14, -9 * step, 0] }, Neck: { turn: [-12, 0, 0] }, Head: { turn: [-10, 4 * step, 0] },
      LegL: { turn: [-26 * step - 8, 0, 0] }, FootL: { turn: [14 + 38 * lift(0.25), 0, 0] }, LegR: { turn: [26 * step - 8, 0, 0] }, FootR: { turn: [14 + 38 * lift(0.75), 0, 0] },
      ArmL: { turn: [20 * step - 12, 0, 4] }, HandL: { turn: [-20 * lift(0.75), 0, 0] }, ArmR: { turn: [-20 * step - 12, 0, -4] }, HandR: { turn: [-20 * lift(0.25), 0, 0] },
    };
  });
  return body;
}
```

```ts
import { showModels } from "blacksite/models";
import { stalker } from "library/stalker";

await showModels({ Stalker: stalker() });
```

Get the outline right standing still, then look at each clip: knees that bend the wrong way, skin that
tears or is dragged along by the other leg (give `soft`, or bring the joint nearer the middle of the
limb), feet that slide. `at: ["0-1.6"]` shows one step in twelve pictures. Saved as `.glb`, the
skin, the joints, the colours and every clip go along, and a game engine plays them by name.

## In a scene

Import the files, load them together, then place them like anything else. `size` and `center` are
measured on loading, so a model in centimetres or with its origin in a corner can be put right
without opening it. `pose(t)` puts its animation at that moment.

```ts
import * as THREE from "three";
import { clone } from "three/addons/utils/SkeletonUtils.js";
import { loadModels } from "blacksite/models";
import { stage } from "blacksite/stage";
import crateFile from "./assets/crate.glb";
import { crate } from "library/crate";

const { chest, tea } = await loadModels({ chest: crateFile, tea: crate({ size: 0.6, slats: 7, color: "#b88a5a" }) });

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.shadowMap.enabled = true;
const scene = new THREE.Scene();
scene.background = new THREE.Color("#2b2723");
const lamp = new THREE.SpotLight("#ffd9a0", 90, 20, 0.7, 0.6);
lamp.position.set(2.5, 5, 3);
lamp.castShadow = true;
const floor = new THREE.Mesh(new THREE.PlaneGeometry(30, 30).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: "#5b5048", roughness: 1 }));
floor.receiveShadow = true;
scene.add(lamp, floor, new THREE.HemisphereLight("#8fa3c4", "#2a211a", 0.9));

/** Stand something on the floor, `height` metres tall, whatever units it was made in. */
const place = (object: THREE.Object3D, was: THREE.Vector3, height: number, x: number, z: number, turned: number): void => {
  const holder = new THREE.Group();
  holder.add(object);
  holder.scale.setScalar(height / was.y);
  holder.position.set(x, 0, z);
  holder.rotation.y = turned;
  holder.traverse((part) => { part.castShadow = part.receiveShadow = true; });
  scene.add(holder);
};
// A model can stand in one place at a time. `clone` makes another.
place(clone(chest.object), chest.size, 1, -1.5, -0.8, 0.5);
place(chest.object, chest.size, 1, 0, 0, -0.2);
place(tea.object, tea.size, 0.6, 1.2, 0.5, 0.3);

const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 50);
stage({
  duration: 3,
  view: renderer.domElement,
  resize({ width, height, pixelRatio }) { renderer.setPixelRatio(pixelRatio); renderer.setSize(width, height); camera.aspect = width / height; camera.updateProjectionMatrix(); },
  draw(t, { progress }) {
    chest.pose(Math.min(t, 2.9));
    camera.position.set(-2 + 2.5 * progress, 2, 4.4);
    camera.lookAt(-0.1, 0.7, 0);
    renderer.render(scene, camera);
  },
  facts: () => ({ chest: chest.size.toArray(), clips: chest.clips.map(({ name }) => name) }),
});
```

## What it cannot read

Files packed with Draco, Meshopt or KTX2 are named in the error with the command that unpacks them.
A `.blend`, `.max` or `.ma` file has to be exported from its own program first; if Blender is
installed, `blender --background scene.blend --python export.py` does it without opening a window.
