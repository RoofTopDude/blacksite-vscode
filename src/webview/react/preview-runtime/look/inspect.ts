/**
 * What is probably wrong with a scene, read from the scene rather than from a picture of it.
 *
 * Every one of these was missed at least once by somebody looking at a small picture: a handle that
 * did not reach its cup, planks whose grain was stretched six to one, a wall with relief like rubble.
 */
import * as THREE from "three/webgpu";
import type { SurfaceNotes } from "./surface";

const MAX_NOTES = 6;
/** Parts that are checked against each other. Past this it is a crowd, and boxes say little. */
const MAX_PARTS = 400;

const readable = (value: number): string => String(Number(value.toPrecision(2)));

function nameOf(mesh: THREE.Object3D): string {
  for (let one: THREE.Object3D | null = mesh; one; one = one.parent) if (one.name) return one === mesh ? `"${one.name}"` : `a part of "${one.name}"`;
  const { geometry, material } = mesh as THREE.Mesh;
  const colour = (Array.isArray(material) ? material[0] : material) as THREE.MeshStandardMaterial | undefined;
  const at = mesh.getWorldPosition(new THREE.Vector3()).toArray().map(readable).join(", ");
  return `the ${(geometry?.type ?? "").replace(/(?:Buffer)?Geometry$/, "").toLowerCase() || "mesh"} at (${at})${colour?.color ? ` coloured #${colour.color.getHexString()}` : ""}`;
}

/** How unevenly a texture is laid on a mesh: 1 is even, 6 is six times longer one way than the other.
 *  `short` is how big a whole tile is the shorter way, in the scene's units. */
export function stretchOf(mesh: THREE.Mesh, map: THREE.Texture): { stretch: number; short: number } {
  const { position, uv } = mesh.geometry.attributes as Record<string, THREE.BufferAttribute | undefined>;
  const even = { stretch: 1, short: Infinity };
  if (!position || !uv) return even;
  const index = mesh.geometry.index;
  const triangles = Math.floor((index ? index.count : position.count) / 3);
  const every = Math.max(1, Math.floor(triangles / 240));
  const scale = mesh.getWorldScale(new THREE.Vector3());
  const point = (at: number): THREE.Vector3 => new THREE.Vector3().fromBufferAttribute(position, at).multiply(scale);
  const found: Array<{ area: number; stretch: number; short: number }> = [];
  for (let t = 0; t < triangles; t += every) {
    const [a, b, c] = [0, 1, 2].map((k) => (index ? index.getX(t * 3 + k) : t * 3 + k)) as [number, number, number];
    const origin = point(a);
    const p = point(b).sub(origin), q = point(c).sub(origin);
    const [du1, dv1, du2, dv2] = [(uv.getX(b) - uv.getX(a)) * map.repeat.x, (uv.getY(b) - uv.getY(a)) * map.repeat.y, (uv.getX(c) - uv.getX(a)) * map.repeat.x, (uv.getY(c) - uv.getY(a)) * map.repeat.y];
    const turn = du1 * dv2 - du2 * dv1;
    const area = p.clone().cross(q).length() / 2;
    if (Math.abs(turn) < 1e-9 || area < 1e-9) continue;
    const along = p.clone().multiplyScalar(dv2).addScaledVector(q, -dv1).divideScalar(turn);
    const up = q.clone().multiplyScalar(du1).addScaledVector(p, -du2).divideScalar(turn);
    // The longest and shortest a unit step across the texture can come out on the mesh.
    const e = along.lengthSq(), g = up.lengthSq(), f = along.dot(up);
    const middle = (e + g) / 2, spread = Math.hypot((e - g) / 2, f);
    const short = Math.sqrt(Math.max(1e-12, middle - spread));
    found.push({ area, short, stretch: Math.sqrt(middle + spread) / short });
  }
  if (!found.length) return even;
  found.sort((one, other) => one.stretch - other.stretch);
  const half = found.reduce((sum, { area }) => sum + area, 0) / 2;
  let sum = 0;
  return found.find(({ area }) => (sum += area) >= half) ?? even;
}

/** Things to look into, in words. An empty list means nothing was noticed, not that all is well. */
export function inspect(scene: THREE.Object3D, camera?: THREE.PerspectiveCamera): string[] {
  scene.updateMatrixWorld();
  const meshes: THREE.Mesh[] = [];
  const lights: THREE.Light[] = [];
  scene.traverseVisible((one) => {
    if ((one as THREE.Mesh).isMesh) meshes.push(one as THREE.Mesh);
    if ((one as THREE.Light).isLight) lights.push(one as THREE.Light);
  });
  const notes: string[] = [];
  const eye = camera?.getWorldPosition(new THREE.Vector3());
  /** Too small in the picture for anybody to see how a surface lies on it: a wire, the edge of a page. */
  const tooSmall = (mesh: THREE.Mesh, length: number): boolean => {
    if (!camera || !eye) return false;
    const away = Math.max(camera.near, new THREE.Box3().setFromObject(mesh).distanceToPoint(eye));
    return length < 0.05 * 2 * away * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  };

  const surfaces = new Map<SurfaceNotes, { mesh: THREE.Mesh; stretch: number }>();
  for (const mesh of meshes) for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
    const map = (material as THREE.MeshStandardMaterial).map;
    const about = map?.userData["surface"] as SurfaceNotes | undefined;
    if (!map || !about) continue;
    const { stretch, short } = stretchOf(mesh, map);
    if (!tooSmall(mesh, short) && stretch > (surfaces.get(about)?.stretch ?? 0)) surfaces.set(about, { mesh, stretch });
  }
  for (const [{ name, steep }, { mesh, stretch }] of surfaces) {
    if (stretch > 3) notes.push(`${name} is stretched ${readable(stretch)} to 1 on ${nameOf(mesh)}. Change the surface's \`repeat\` or the mesh's texture coordinates, unless the grain is meant to run that way.`);
    if (steep > 22) notes.push(`The relief of ${name} is very strong (its slopes average ${Math.round(steep)} degrees), which reads as rubble. Lower \`relief\`.`);
  }

  const solid = meshes.filter((mesh) => {
    const material = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.Material | undefined;
    return !(mesh as THREE.InstancedMesh).isInstancedMesh && !!material && !material.transparent && material.blending === THREE.NormalBlending && !((material as THREE.MeshStandardMaterial).emissiveIntensity > 1);
  });
  if (solid.length > 1 && solid.length <= MAX_PARTS) {
    const boxes = solid.map((mesh) => new THREE.Box3().setFromObject(mesh, true));
    // A lamp's glass is not something that would float, but it is something to stand on.
    const others = [...boxes, ...meshes.filter((mesh) => !solid.includes(mesh) && (mesh.material as THREE.Material).blending !== THREE.AdditiveBlending).map((mesh) => new THREE.Box3().setFromObject(mesh))];
    const whole = boxes.reduce((all, box) => all.union(box), new THREE.Box3()).getSize(new THREE.Vector3()).length();
    const loose = solid.flatMap((mesh, index) => {
      const mine = boxes[index]!;
      if (mine.isEmpty()) return [];
      const own = mine.getSize(new THREE.Vector3()).length();
      // Walls, skies and floors stand apart from everything else on purpose.
      if (own > whole * 0.5) return [];
      const reach = mine.clone().expandByScalar(own * 0.01);
      if (others.some((other, at) => at !== index && reach.intersectsBox(other))) return [];
      const gap = Math.min(...others.filter((other, at) => at !== index && !other.isEmpty()).map((other) => {
        const apart = [0, 1, 2].map((axis) => Math.max(0, other.min.getComponent(axis) - mine.max.getComponent(axis), mine.min.getComponent(axis) - other.max.getComponent(axis)));
        return Math.hypot(...apart);
      }));
      return [{ mesh, gap }];
    });
    if (loose.length && loose.length <= 4) notes.push(`Touching nothing: ${loose.map(({ mesh, gap }) => `${nameOf(mesh)} (${readable(gap)} away)`).join("; ")}. Fine for something in the air; otherwise it floats.`);
  }

  const casting = lights.filter((light) => light.castShadow);
  if (meshes.length > 1 && lights.length && !casting.length) notes.push("No light casts a shadow, so nothing looks as if it stands on anything. Set `castShadow` on the main light and on the meshes.");
  else if (casting.length && !meshes.some((mesh) => mesh.castShadow)) notes.push("A light casts shadows but no mesh does. Set `castShadow` and `receiveShadow` on the meshes.");
  else if (casting.length && !meshes.some((mesh) => mesh.receiveShadow)) notes.push("Shadows are cast but no mesh receives them. Set `receiveShadow` on what they should fall on.");
  if (!(scene as THREE.Scene).environment && meshes.some((mesh) => ((mesh.material as THREE.MeshStandardMaterial).metalness ?? 0) > 0.5)) notes.push("There is metal and nothing for it to reflect, so it will look black. Give the scene an `environment`, such as `surroundings()`.");
  return notes.slice(0, MAX_NOTES);
}
