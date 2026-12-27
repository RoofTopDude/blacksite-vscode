/** Something for a scene to be lit by and reflected in, without a photograph of a place. */
import * as THREE from "three/webgpu";

export interface Glow {
  /** Where it is, seen from the middle of the scene: [right, up, towards the viewer]. */
  from: readonly [number, number, number];
  /** Half its width and height in degrees. One number for a round one. */
  size?: number | readonly [number, number];
  color?: THREE.ColorRepresentation;
  /** 1 is as bright as the sky; a window is 5 to 20, a lamp 50 or more. */
  strength?: number;
  /** Bars across it, as a window has: [upright, level]. */
  panes?: readonly [number, number];
}

export interface Surroundings {
  sky?: THREE.ColorRepresentation;
  /** Where the sky meets the ground. */
  horizon?: THREE.ColorRepresentation;
  ground?: THREE.ColorRepresentation;
  /** Brightness of all three. Indoors 0.05 to 0.3, outdoors 1. */
  strength?: number;
  glows?: readonly Glow[];
}

const WIDTH = 512;
const HEIGHT = 256;

/**
 * A picture of the light all round a scene. Use it as `scene.environment`, where it fills the
 * shadows and is what metal, glass and glaze reflect: without one, metal is black.
 */
export function surroundings({ sky = "#a9c1e0", horizon = "#e6e2d8", ground = "#5a5148", strength = 1, glows = [] }: Surroundings = {}): THREE.DataTexture {
  const [above, level, below] = [sky, horizon, ground].map((one) => new THREE.Color(one).multiplyScalar(strength));
  const lamps = glows.map(({ from, size = 12, color = "#ffffff", strength: bright = 10, panes }) => {
    const forward = new THREE.Vector3(...from).normalize();
    const side = new THREE.Vector3(0, 1, 0).cross(forward);
    if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
    side.normalize();
    const [wide, tall] = (typeof size === "number" ? [size, size] : size).map((degrees) => Math.tan(THREE.MathUtils.degToRad(Math.min(80, degrees))));
    return { forward, side, up: forward.clone().cross(side), wide: wide!, tall: tall!, round: typeof size === "number", light: new THREE.Color(color).multiplyScalar(bright), panes };
  });
  const data = new Uint16Array(WIDTH * HEIGHT * 4);
  const way = new THREE.Vector3();
  const here = new THREE.Color();
  for (let y = 0; y < HEIGHT; y++) {
    const up = ((y + 0.5) / HEIGHT - 0.5) * Math.PI;
    for (let x = 0; x < WIDTH; x++) {
      const round = ((x + 0.5) / WIDTH - 0.5) * Math.PI * 2;
      way.set(Math.cos(up) * Math.cos(round), Math.sin(up), Math.cos(up) * Math.sin(round));
      const away = Math.abs(way.y) ** 0.55;
      here.copy(level!).lerp(way.y >= 0 ? above! : below!, away);
      for (const lamp of lamps) {
        const ahead = way.dot(lamp.forward);
        if (ahead <= 0) continue;
        const u = way.dot(lamp.side) / ahead / lamp.wide;
        const v = way.dot(lamp.up) / ahead / lamp.tall;
        const out = lamp.round ? Math.hypot(u, v) : Math.max(Math.abs(u), Math.abs(v));
        if (out >= 1.08) continue;
        const bar = lamp.panes?.some((count, axis) => Math.abs(((((axis ? v : u) + 1) / 2 * count) % 1) - 0.5) > 0.46 && Math.abs(axis ? v : u) < 0.98) ? 0.06 : 1;
        const soft = Math.min(1, (1.08 - out) / 0.1) * bar;
        here.r += lamp.light.r * soft;
        here.g += lamp.light.g * soft;
        here.b += lamp.light.b * soft;
      }
      const at = (y * WIDTH + x) * 4;
      data[at] = THREE.DataUtils.toHalfFloat(here.r);
      data[at + 1] = THREE.DataUtils.toHalfFloat(here.g);
      data[at + 2] = THREE.DataUtils.toHalfFloat(here.b);
      data[at + 3] = 15_360;
    }
  }
  // Half floats, because not every graphics card can blend between full ones.
  const texture = new THREE.DataTexture(data, WIDTH, HEIGHT, THREE.RGBAFormat, THREE.HalfFloatType);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}
