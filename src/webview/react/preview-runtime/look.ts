/**
 * `blacksite/look`: what it takes for something made in code to look finished.
 *
 * It holds the parts that are hard to get right and the same every time: a renderer that works
 * whatever the graphics card, materials worked out point by point, forms with no hard joins, light
 * from all round, and the camera's own effects. It holds no materials, no creatures and no styles.
 * Those are for the author to make, and to keep in the project's library when they turn out well.
 *
 * Runs inside the sandboxed preview frame, bundled into the preview by src/preview-modules.ts.
 */
export { film, type Film, type FilmLook, type FilmOptions } from "./look/film";
export { surroundings, type Glow, type Surroundings } from "./look/light";
export { ball, blend, block, carve, limb, lumps, mirror, path, rough, sculpt, type Form, type SculptOptions } from "./look/shape";
export { cells, noise, specks, surface, type SurfaceMaps, type SurfaceOptions, type SurfacePoint } from "./look/surface";
