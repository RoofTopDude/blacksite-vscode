/* Saves whatever a preview shows to files, each kind in the ways that make sense for it: a scene as
 * a video, a deck as PowerPoint, a chart as a picture. */
import * as fs from "node:fs";
import * as path from "node:path";
import type { BrowserRunner } from "./chromium-runner.js";
import { chooseSlides, withStillSlides, writeHtml, writePdf } from "./deck/outputs.js";
import { writePptx } from "./deck/pptx.js";
import { loadDeck, readDeckSource } from "./deck/prepare.js";
import { EACH, exportPreview, fileSafe, type PreviewExportRequest, type PreviewExportResult } from "./preview-export.js";
import { buildSandboxPreview } from "./preview-render.js";
import { SLIDE_HEIGHT, SLIDE_WIDTH } from "./shared/deck-layout.js";
import { INK, type DiagramTheme } from "./shared/diagram-theme.js";
import { previewType, readAssets, type QCardPreview, type QCardPreviewType } from "./shared/questions.js";
import { clipFormat, clipVideo, type ClipTime } from "./video/clip-video.js";
import { drawHere, withDrawings } from "./visuals/drawing.js";

/** How a preview of each kind can be saved. Kinds that are not here are files or text already. */
const SCENE = ["webm", "mp4", "png", "jpg", "wav", "glb"];
export const SAVED_AS: Partial<Record<QCardPreviewType, readonly string[]>> = {
  html: SCENE, script: SCENE, component: SCENE, model: SCENE, audio: ["wav"],
  video: ["webm", "mp4", "png", "jpg", "wav"],
  deck: ["pptx", "pdf", "html", "mp4", "webm", "png", "jpg"],
  chart: ["svg", "png", "jpg"], diagram: ["svg", "png", "jpg"],
};

export interface SaveRequest extends Omit<PreviewExportRequest, "from" | "to" | "moment"> {
  from?: ClipTime;
  to?: ClipTime;
  /** A moment of a scene or video, or which slide of a deck. */
  at?: string | number;
  /** For a chart or diagram. */
  theme?: DiagramTheme;
}
export interface SavedPreview extends PreviewExportResult {
  /** For a deck: what is wrong on its slides. */
  findings?: string[];
  /** What the user should know about the file, such as which charts are pictures in it. */
  note?: string;
}

interface SaveOptions {
  workspaceRoot: string;
  projectCss?: string;
  signal?: AbortSignal;
  /** A line about how far it is. */
  onProgress?: (said: string) => void;
}

/** What the file will be, for the approval prompt. */
export function describeSave(file: string): string {
  const kinds: Record<string, string> = { wav: "a sound", glb: "a 3D model", png: "a picture", jpg: "a picture", jpeg: "a picture", svg: "a drawing", pptx: "a PowerPoint presentation", pdf: "a PDF", html: "a web page" };
  return kinds[path.extname(file).slice(1).toLowerCase()] ?? "a video";
}

const seconds = (value: ClipTime | undefined): number | undefined => (value === undefined || !Number.isFinite(Number(value)) ? undefined : Number(value));
const written = async (file: string, name?: string): Promise<{ file: string; name?: string; bytes: number }> => ({ file, ...(name ? { name } : {}), bytes: (await fs.promises.stat(file)).size });
const named = (file: string, name: string): string => path.join(path.dirname(file), path.basename(file).replaceAll(EACH, fileSafe(name)));

export async function savePreview(runner: BrowserRunner, preview: QCardPreview, request: SaveRequest, options: SaveOptions): Promise<SavedPreview> {
  const type = previewType(preview);
  const allowed = SAVED_AS[type];
  if (!allowed) return { ok: false, error: `A ${type} preview has nothing to save that is not in the project already.` };
  const extension = path.extname(request.file).slice(1).toLowerCase().replace("jpeg", "jpg");
  if (!allowed.includes(extension)) return { ok: false, error: `A ${type} is saved with one of these endings: ${allowed.map((name) => `.${name}`).join(", ")}.` };
  await fs.promises.mkdir(path.dirname(request.file), { recursive: true });
  try {
    if (type === "video") return await saveVideo(runner, preview, request, options);
    if (type === "chart" || type === "diagram") return await saveDrawing(runner, type, preview.content ?? "", request, extension, options);
    if (type === "deck" && extension !== "mp4" && extension !== "webm") return await saveDeck(runner, preview, request, extension, options);
    return await saveScene(runner, preview, request, options);
  } catch (error) {
    if (options.signal?.aborted) return { ok: false, error: "Cancelled." };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function saveScene(runner: BrowserRunner, preview: QCardPreview, request: SaveRequest, options: SaveOptions): Promise<SavedPreview> {
  const { at, from, to, theme: _theme, ...rest } = request;
  const built = await buildSandboxPreview(options.workspaceRoot, preview, { runner, signal: options.signal, projectCss: options.projectCss, onProgress: options.onProgress });
  if (!built.ok) return built;
  let shown = 0;
  return exportPreview(runner, built, {
    ...rest, direction: preview.direction, ...(at === undefined ? {} : { moment: at }),
    ...(seconds(from) === undefined ? {} : { from: seconds(from) }), ...(seconds(to) === undefined ? {} : { to: seconds(to) }),
  }, {
    projectCss: options.projectCss, signal: options.signal,
    onProgress: (done, total) => {
      const share = Math.floor((done / total) * 10);
      if (share === shown) return;
      shown = share;
      options.onProgress?.(`Drew ${done} of ${total} frames`);
    },
  });
}

async function saveVideo(runner: BrowserRunner, preview: QCardPreview, { file, at, from, to, width, height, fps }: SaveRequest, options: SaveOptions): Promise<SavedPreview> {
  const [asset] = readAssets(preview.content ?? "");
  if (!asset) return { ok: false, error: "Give the path of the video in `content`." };
  const still = ["png", "jpg"].includes(clipFormat(file) ?? "");
  const start = still ? at ?? from : from;
  const made = await clipVideo(runner, {
    output: file, parts: [{ file: path.resolve(options.workspaceRoot, asset.path), ...(start === undefined ? {} : { from: start }), ...(to === undefined || still ? {} : { to }) }],
    ...(width ? { width } : {}), ...(height ? { height } : {}), ...(fps ? { fps } : {}),
  }, { signal: options.signal });
  if (!made.ok) return made;
  return { ok: true, files: made.files.map(({ file: saved, bytes }) => ({ file: saved, bytes })), width: made.width, height: made.height, ...(made.fps ? { fps: made.fps } : {}), seconds: made.files[0]!.seconds, ...(made.sound === undefined ? {} : { sound: made.sound }) };
}

async function saveDrawing(runner: BrowserRunner, type: "chart" | "diagram", source: string, request: SaveRequest, extension: string, options: SaveOptions): Promise<SavedPreview> {
  const { file, theme = "light" } = request;
  const width = Math.min(1_600, Math.max(260, request.width ?? 900));
  const how = { workspaceRoot: options.workspaceRoot, theme, width, ...(request.height ? { height: request.height } : {}) };
  const here = drawHere(type, source, how);
  if (here && !here.ok) return here;
  if (extension === "svg" && here) {
    // On its own there is no page to inherit a font from.
    await fs.promises.writeFile(file, here.svg.replace('font-family="inherit"', 'font-family="Segoe UI, system-ui, Helvetica Neue, Arial, sans-serif"'));
    return { ok: true, files: [await written(file)], width: here.width, height: here.height, ...(here.warnings.length ? { findings: here.warnings } : {}) };
  }
  return withDrawings(runner, options.signal, async (drawings): Promise<SavedPreview> => {
    const drawn = here ?? await drawings.mermaid(source, how);
    if (!drawn.ok) return drawn;
    if (extension === "svg") await fs.promises.writeFile(file, drawn.svg);
    else {
      const picture = await drawings.look(drawn.svg, { width: drawn.engine === "mermaid" ? Math.max(drawn.width, width) : width, theme, background: INK[theme].surface, smallest: 0, ...(extension === "jpg" ? { as: "jpeg" as const } : {}) });
      await fs.promises.writeFile(file, Buffer.from(picture.picture.split(",")[1]!, "base64"));
    }
    return { ok: true, files: [await written(file)], width: drawn.width, height: drawn.height, ...(drawn.warnings.length ? { findings: drawn.warnings } : {}) };
  }, { sharpness: 2 });
}

async function saveDeck(runner: BrowserRunner, preview: QCardPreview, request: SaveRequest, extension: string, options: SaveOptions): Promise<SavedPreview> {
  const source = readDeckSource(options.workspaceRoot, preview.content ?? "");
  if ("error" in source) return { ok: false, error: source.error };
  const prepared = await loadDeck(source, { ...options, runner });
  if (!prepared.ok) return prepared;
  const { deck } = prepared;
  const { file } = request;
  const findings = deck.findings.length ? { findings: deck.findings } : {};
  const size = { width: SLIDE_WIDTH, height: SLIDE_HEIGHT };
  switch (extension) {
    case "pptx": {
      const made = await writePptx(runner, deck, file, options);
      const editable = `Text, tables${made.charts ? `, ${made.charts} chart${made.charts === 1 ? "" : "s"}` : ""} and notes can be edited in PowerPoint${made.videos ? `; ${made.videos === 1 ? "the video plays" : `${made.videos} videos play`} when clicked` : ""}.`;
      return { ok: true, files: [await written(file)], ...size, ...findings, note: `${editable}${made.pictures.length ? ` These are pictures there: ${made.pictures.join("; ")}.` : ""}` };
    }
    case "pdf": await writePdf(runner, deck, file, options.signal); return { ok: true, files: [await written(file)], ...size, ...findings, ...(deck.slides.some(({ loaded }) => [...loaded.values()].some((item) => item.kind === "video")) ? { note: "A PDF cannot play video, so each video is a still in it." } : {}) };
    case "html": await writeHtml(runner, deck, file, options); return { ok: true, files: [await written(file)], ...size, ...findings, note: "One file with everything in it. Open it in any browser: arrow keys move, F is full screen, S opens the presenter's view with the notes." };
  }
  // Pictures: every slide to a file of its own, or the one asked for.
  const each = path.basename(file).includes(EACH);
  const chosen = chooseSlides(deck.slides.map(({ slide }) => slide.name), request.at === undefined ? (each ? undefined : [1]) : [request.at]);
  if ("error" in chosen) return { ok: false, error: chosen.error };
  if (chosen.length > 1 && !each) return { ok: false, error: `Several slides need a file each: put ${EACH} in the file name.` };
  const sharpness = Math.min(3, Math.max(1, (request.width ?? SLIDE_WIDTH * 2) / SLIDE_WIDTH));
  const files = await withStillSlides(runner, deck, { signal: options.signal, sharpness }, async (document) => {
    const saved: Array<{ file: string; name?: string; bytes: number }> = [];
    for (const index of chosen) {
      await document.evaluate(`window.__showSlide(${index})`);
      const contents = await document.screenshot(extension === "jpg" ? { type: "jpeg", quality: 92 } : { type: "png" });
      const name = `${String(index + 1).padStart(2, "0")}-${deck.slides[index]!.slide.name}`;
      const target = each ? named(file, name) : file;
      await fs.promises.writeFile(target, contents);
      saved.push({ file: target, ...(each ? { name: deck.slides[index]!.slide.name } : {}), bytes: contents.byteLength });
    }
    return saved;
  });
  return { ok: true, files, width: Math.round(SLIDE_WIDTH * sharpness), height: Math.round(SLIDE_HEIGHT * sharpness), ...findings };
}
