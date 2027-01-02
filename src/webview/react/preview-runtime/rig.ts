/**
 * Puts a skeleton into a shape and moves it, so that a creature sculpted in code walks as one skin
 * and not as a doll of loose parts. What comes out is an ordinary skinned mesh with clips: it goes
 * into a .glb, and a game engine reads it like one made in a modelling program.
 */
import * as THREE from "three";

type Spot = readonly [number, number, number];

export interface Joint {
  /** Where it is in the shape, in the shape's own units. */
  at: Spot;
  /** The joint it hangs from. One joint has none: the root. */
  parent?: string;
  /** Where what it moves ends, for one with nothing hanging from it: the tip of a tail, the nose. */
  end?: Spot;
}

export interface RigOptions {
  name?: string;
  /** How far the skin is shared around a joint. Default a twelfth of the shape's size. */
  soft?: number;
}

/** A mesh with these joints in it. Each point of the skin follows the bones it lies closest to. */
export function rig(geometry: THREE.BufferGeometry, joints: Readonly<Record<string, Joint>>, material: THREE.Material | THREE.Material[], { name = "Creature", soft }: RigOptions = {}): THREE.SkinnedMesh {
  const names = Object.keys(joints);
  const roots = names.filter((joint) => !joints[joint]!.parent);
  if (roots.length !== 1) throw new Error(`rig() needs exactly one joint without a parent, and ${roots.length ? `${roots.join(", ")} have none` : "every joint has one"}.`);
  const bones = new Map<string, THREE.Bone>();
  for (const joint of names) {
    const bone = new THREE.Bone();
    // The name finds it in a clip and in the engine; a dot or a slash would be read as part of a path.
    if (/[\s.:/[\]]/.test(joint)) throw new Error(`"${joint}" cannot name a joint: use letters, numbers, - and _ only.`);
    bone.name = joint;
    bones.set(joint, bone);
  }
  for (const joint of names) {
    const { at, parent } = joints[joint]!;
    const above = parent === undefined ? undefined : joints[parent];
    if (parent !== undefined && !above) throw new Error(`"${joint}" hangs from "${parent}", which is not one of the joints.`);
    bones.get(joint)!.position.set(at[0] - (above?.at[0] ?? 0), at[1] - (above?.at[1] ?? 0), at[2] - (above?.at[2] ?? 0));
    if (parent !== undefined) bones.get(parent)!.add(bones.get(joint)!);
  }

  // A bone is the line from its joint to each of those below it.
  const lines = names.flatMap((joint, index) => {
    const { at, end } = joints[joint]!;
    const ends = [...names.filter((other) => joints[other]!.parent === joint).map((other) => joints[other]!.at), ...(end ? [end] : [])];
    return (ends.length ? ends : [at]).map((to) => ({ index, line: new THREE.Line3(new THREE.Vector3(...at), new THREE.Vector3(...to)) }));
  });
  geometry.computeBoundingBox();
  const size = geometry.boundingBox!.getSize(new THREE.Vector3());
  const reach = soft ?? Math.max(size.x, size.y, size.z) / 12;
  const position = geometry.getAttribute("position");
  const indices = new Uint16Array(position.count * 4);
  const weights = new Float32Array(position.count * 4);
  const point = new THREE.Vector3();
  const nearest = new THREE.Vector3();
  const away = new Float64Array(names.length);
  for (let i = 0; i < position.count; i++) {
    point.fromBufferAttribute(position, i);
    away.fill(Infinity);
    for (const { index, line } of lines) away[index] = Math.min(away[index]!, line.closestPointToPoint(point, true, nearest).distanceTo(point));
    const least = Math.min(...away);
    const pulls = names.map((_, index) => ({ index, pull: Math.max(0, 1 - (away[index]! - least) / reach) ** 2 })).filter(({ pull }) => pull > 0).sort((a, b) => b.pull - a.pull).slice(0, 4);
    const sum = pulls.reduce((total, { pull }) => total + pull, 0);
    pulls.forEach(({ index, pull }, slot) => { indices[i * 4 + slot] = index; weights[i * 4 + slot] = pull / sum; });
  }
  geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(indices, 4));
  geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute(weights, 4));

  const mesh = new THREE.SkinnedMesh(geometry, material);
  mesh.name = name;
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.add(bones.get(roots[0]!)!);
  mesh.bind(new THREE.Skeleton(names.map((joint) => bones.get(joint)!)));
  // What it is measured by has to hold the moving creature and not only the standing one.
  mesh.frustumCulled = false;
  return mesh;
}

/** How a joint is turned at a moment, in degrees around x, y and z, and where it is moved to from its place. */
export interface JointPose { turn?: Spot; move?: Spot }

/** A clip from a function of time. It is kept in the mesh's `animations`, and so in the saved file.
 *  For one that repeats, let the pose at the end be the pose at the beginning. */
export function animate(mesh: THREE.SkinnedMesh, name: string, seconds: number, pose: (t: number) => Readonly<Record<string, JointPose>>, { fps = 24 }: { fps?: number } = {}): THREE.AnimationClip {
  const count = Math.max(2, Math.round(seconds * fps) + 1);
  const times = Array.from({ length: count }, (_, index) => (index / (count - 1)) * seconds);
  const poses = times.map(pose);
  const tracks: THREE.KeyframeTrack[] = [];
  for (const joint of new Set(poses.flatMap((each) => Object.keys(each)))) {
    const bone = mesh.skeleton.bones.find((each) => each.name === joint);
    if (!bone) throw new Error(`animate("${name}"): there is no joint called "${joint}". They are: ${mesh.skeleton.bones.map((each) => each.name).join(", ")}.`);
    if (poses.some((each) => each[joint]?.turn)) {
      tracks.push(new THREE.QuaternionKeyframeTrack(`${joint}.quaternion`, times, poses.flatMap((each) => {
        const [x, y, z] = each[joint]?.turn ?? [0, 0, 0];
        return new THREE.Quaternion().setFromEuler(new THREE.Euler(THREE.MathUtils.degToRad(x), THREE.MathUtils.degToRad(y), THREE.MathUtils.degToRad(z))).toArray();
      })));
    }
    if (poses.some((each) => each[joint]?.move)) {
      const { x, y, z } = bone.position;
      tracks.push(new THREE.VectorKeyframeTrack(`${joint}.position`, times, poses.flatMap((each) => { const [mx, my, mz] = each[joint]?.move ?? [0, 0, 0]; return [x + mx, y + my, z + mz]; })));
    }
  }
  const clip = new THREE.AnimationClip(name, seconds, tracks);
  mesh.animations = [...mesh.animations.filter((each) => each.name !== name), clip];
  return clip;
}
