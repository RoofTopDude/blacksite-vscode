/* Gets everything on the slides ready to be shown: draws the charts and diagrams at the size they
 * will have, finds the pictures, and makes a video of exactly the right part for each clip.
 *
 * Something that cannot be made ready does not stop the rest. Its place says why, and so do the
 * findings, because nine good slides are worth looking at while the tenth is being fixed. */
import * as fs from "node:fs";
import * as path from "node:path";
import { isPhysicallyWithinWorkspace } from "@blacksite/local-runtime";
import type { BrowserRunner } from "../chromium-runner.js";
import { Library } from "../library/library.js";
import { exportPreview } from "../preview-export.js";
import { buildSandboxPreview } from "../preview-render.js";
import { parseChartSpec, type ChartSpec } from "../shared/chart-spec.js";
import { deckTheme, type DeckTheme, type PreparedVisual, type ReadyDeck } from "../shared/deck-html.js";
import { describeSlide, placeSlide, slideAdvice, type Box, type PlacedSlide, type VisualPlace } from "../shared/deck-layout.js";
import { parseDeck, slideWords, type Block, type Deck, type Slide, type VideoBlock } from "../shared/deck.js";
import { MERMAID_TEXT } from "../shared/mermaid-config.js";
import { previewType, readAssets, type QCardPreview } from "../shared/questions.js";
import { ClipCache, stampOf } from "../video/clip-cache.js";
import { clipSeconds, clipVideo } from "../video/clip-video.js";
import { playsInEditor } from "../video/playable.js";
import { VIDEO_TYPES, withVideos } from "../video/video-files.js";
import { withChartData } from "../visuals/chart-data.js";
import { drawHere, withDrawings, type Drawings } from "../visuals/drawing.js";

/** Text under this many pixels of a 1280 wide slide cannot be read from a seat. */
export const SMALLEST_ON_SLIDE = 13;
/** How long a slide is up when the deck plays by itself and nothing says otherwise. */
const DEFAULT_SECONDS = 5;
const CLIP_WIDTH = 1280;
/** How much larger than in the chat a diagram is drawn on a slide, the best first. */
const DIAGRAM_ZOOMS = [1.8, 1.6, 1.45, 1.3, 1.15, 1];
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".avif": "image/avif",
};

export type Loaded =
  | { kind: "svg"; svg: string; about: string; chart?: ChartSpec }
  | { kind: "image"; file: string; mime: string; alt: string }
  | { kind: "video"; file: string; mime: string; poster: string; seconds: number; sound: boolean; loop: boolean; alt: string }
  | { kind: "html"; html: string }
  | { kind: "missing"; why: string };

export interface LoadedSlide { slide: Slide; placed: PlacedSlide; theme: DeckTheme; loaded: Map<Block, Loaded>; seconds: number }
export interface LoadedDeck {
  deck: Deck;
  theme: DeckTheme;
  slides: LoadedSlide[];
  logo?: { file: string; mime: string };
  /** What is wrong with the file or with something it shows. */
  findings: string[];
}

export interface DeckSource {
  source: string;
  /** Where the paths in it start from: the folder of its file, then the workspace. */
  directory?: string;
}

export interface PrepareOptions { workspaceRoot: string; runner?: BrowserRunner; signal?: AbortSignal; projectCss?: string; onProgress?: (said: string) => void }

/** The deck a preview names (a path) or holds (its source). */
export function readDeckSource(workspaceRoot: string, content: string): DeckSource | { error: string } {
  const written = content.trim();
  if (!written) return { error: "Give the path of a `.deck.md` file, or the slides themselves." };
  if (written.includes("\n") || !/\.(?:md|markdown)$/i.test(written)) return { source: content };
  const named = readAssets(written)[0]?.path ?? written;
  const file = path.resolve(workspaceRoot, named);
  if (!isPhysicallyWithinWorkspace(workspaceRoot, file)) return { error: `"${named}" is outside the workspace.` };
  try { return { source: fs.readFileSync(file, "utf8"), directory: path.dirname(file) }; } catch { return { error: `"${named}" does not exist in the workspace.` }; }
}

class Preparation {
  readonly findings: string[] = [];
  private readonly clips: ClipCache;
  private drawings: Promise<{ use: Drawings; close: () => void }> | undefined;
  private closed: Promise<void> | undefined;

  constructor(private readonly options: PrepareOptions, private readonly directory: string | undefined) {
    this.clips = new ClipCache(options.workspaceRoot);
  }

  /** A file the deck names: beside it, or from the top of the workspace. */
  find(named: string): { file: string } | { error: string } {
    if (/^[a-z][a-z0-9+.-]+:/i.test(named) && !/^[a-z]:[\\/]/i.test(named)) return { error: `"${named}" is not in the project. Slides have no network: save the file into the workspace first.` };
    const { workspaceRoot } = this.options;
    if (named.startsWith("library/")) {
      const kept = new Library(workspaceRoot).resolve(named.slice("library/".length));
      return kept ?? { error: `There is nothing called "${named.slice("library/".length)}" in the library.` };
    }
    let decoded = named;
    try { decoded = decodeURIComponent(named); } catch { /* it has a percent sign of its own */ }
    const places = [...new Set([this.directory, workspaceRoot].filter((folder) => folder !== undefined))].flatMap((folder) => [path.resolve(folder, named), path.resolve(folder, decoded)]);
    const file = places.find((place) => fs.existsSync(place) && fs.statSync(place).isFile());
    if (!file) return { error: `"${named}" does not exist beside the deck or in the workspace.` };
    return isPhysicallyWithinWorkspace(workspaceRoot, file) ? { file } : { error: `"${named}" is outside the workspace.` };
  }

  image(named: string, alt: string): Loaded {
    const found = this.find(named);
    if ("error" in found) return { kind: "missing", why: found.error };
    const mime = IMAGE_TYPES[path.extname(found.file).toLowerCase()];
    if (!mime) return { kind: "missing", why: `"${named}" is not a picture a slide can show (${Object.keys(IMAGE_TYPES).join(", ")}).` };
    const { size } = fs.statSync(found.file);
    if (size > MAX_IMAGE_BYTES) return { kind: "missing", why: `"${named}" is ${(size / 1024 / 1024).toFixed(1)} MB; a slide takes pictures up to ${MAX_IMAGE_BYTES / 1024 / 1024} MB.` };
    return { kind: "image", file: found.file, mime, alt };
  }

  /** The page that draws Mermaid, opened when the first slide needs it. */
  private drawing(): Promise<Drawings> {
    this.drawings ??= new Promise((resolve, reject) => {
      const { runner, signal } = this.options;
      if (!runner) { reject(new Error("Drawing Mermaid on a slide needs a local browser. A `diagram` block (JSON) does not.")); return; }
      this.closed = withDrawings(runner, signal, (use) => new Promise<void>((close) => { resolve({ use, close }); })).catch(reject) as Promise<void>;
    });
    return this.drawings.then(({ use }) => use);
  }

  async finish(): Promise<void> {
    if (!this.drawings) return;
    await this.drawings.then(({ close }) => close(), () => undefined);
    await this.closed?.catch(() => undefined);
  }

  async drawn(type: "chart" | "diagram", source: string, box: Box, theme: DeckTheme, where: string): Promise<Loaded> {
    const at = (zoom: number) => ({ workspaceRoot: this.options.workspaceRoot, theme: theme.mode, ink: { ...theme.ink, accent: theme.accent }, accent: theme.accent, width: Math.floor(box.w / zoom), height: Math.floor(box.h / zoom) });
    let given = source;
    if (type === "chart" && /"file"\s*:/.test(source)) {
      // The deck's own folder is where its paths start.
      try {
        const chart = JSON.parse(source) as Record<string, unknown>;
        const found = typeof chart["file"] === "string" && chart["data"] === undefined ? this.find(chart["file"]) : undefined;
        if (found && "error" in found) return { kind: "missing", why: found.error };
        if (found) given = JSON.stringify({ ...chart, file: path.relative(this.options.workspaceRoot, found.file).split(path.sep).join("/") });
      } catch { /* the parser says what is wrong with it */ }
    }
    // A chart fills whatever space it is given. A diagram has a size of its own, so it is tried in a
    // few spaces, and the one that leaves its words the largest is kept.
    let zoom = type === "chart" ? (box.w >= 700 ? 1.55 : box.w >= 460 ? 1.4 : 1.25) : DIAGRAM_ZOOMS[0]!;
    let made = drawHere(type, given, at(zoom)) ?? await (await this.drawing()).mermaid(given, at(1.35));
    if (!made.ok) return { kind: "missing", why: `This ${type} was not drawn: ${made.error}` };
    const scaleOf = (drawing: { width: number; height: number }, most: number): number => Math.min(box.w / drawing.width, box.h / drawing.height, most);
    let scale = scaleOf(made, made.engine === "mermaid" ? 1.7 : zoom);
    for (const tried of type === "diagram" && made.engine !== "mermaid" ? DIAGRAM_ZOOMS.slice(1) : []) {
      const again = drawHere(type, given, at(tried));
      if (again?.ok && scaleOf(again, tried) > scale + 0.02) [made, zoom, scale] = [again, tried, scaleOf(again, tried)];
    }
    // The slide has a title that says what the picture shows; one of its own would only repeat it.
    this.findings.push(...made.warnings.filter((warning) => !warning.startsWith("It has no `title`")).map((warning) => `${where}: ${warning}`));
    if (made.engine === "mermaid" && MERMAID_TEXT * scale < SMALLEST_ON_SLIDE) {
      this.findings.push(`${where}: the Mermaid diagram is ${made.width} by ${made.height}, so its text is ${(MERMAID_TEXT * scale).toFixed(0)}px on the slide, too small to read. Use fewer boxes, turn it the other way, or write it as a \`diagram\` block, which is laid out for the space.`);
    }
    const chart = type === "chart" ? (() => { const filled = withChartData(this.options.workspaceRoot, given); const parsed = filled.ok ? parseChartSpec(filled.source) : undefined; return parsed?.ok ? parsed.spec : undefined; })() : undefined;
    const size = `style="width:${Math.round(made.width * scale)}px;height:${Math.round(made.height * scale)}px;max-width:none"`;
    return { kind: "svg", about: made.about, svg: made.svg.replace(/<svg\b([^>]*?)\s+style="[^"]*"/, "<svg$1").replace(/<svg\b/, `<svg ${size}`), ...(chart ? { chart } : {}) };
  }

  /** The video a block shows, cut to the part it asks for and no larger than a slide needs. */
  async video(block: VideoBlock, where: string): Promise<Loaded> {
    const { runner, signal, workspaceRoot, onProgress } = this.options;
    if (!runner?.withDocument) return { kind: "missing", why: "Putting a video on a slide needs a local browser." };
    let scene: QCardPreview | undefined;
    let file: string | undefined;
    if (block.library) {
      const kept = new Library(workspaceRoot).preview(block.library);
      if ("error" in kept) return { kind: "missing", why: kept.error };
      if (previewType(kept.preview) === "video") file = path.resolve(workspaceRoot, kept.item.files[0]!.path);
      else scene = kept.preview;
    } else {
      const found = this.find(block.file!);
      if ("error" in found) return { kind: "missing", why: found.error };
      const extension = path.extname(found.file).toLowerCase();
      if (VIDEO_TYPES[extension]) file = found.file;
      else if (/^\.(?:tsx?|jsx?|mjs)$/.test(extension)) scene = { type: "script", content: await fs.promises.readFile(found.file, "utf8"), resolveFrom: path.relative(workspaceRoot, path.dirname(found.file)) || undefined };
      else return { kind: "missing", why: `"${block.file}" is neither a video (${Object.keys(VIDEO_TYPES).join(", ")}) nor the source of a scene.` };
    }

    const { from, to, shot } = block;
    let made: { file: string } | { error: string };
    if (scene) {
      if (/%|:/.test(`${from ?? ""}${to ?? ""}`) && [from, to].some((time) => time && clipSeconds(time, 1) === undefined)) return { kind: "missing", why: `"${from ?? to}" is not a time.` };
      made = await this.clip(["scene", scene, from ?? null, to ?? null, shot ?? null, this.libraryStamp(scene)], async (out) => {
        onProgress?.(`${where}: drawing the scene${shot ? ` "${shot}"` : ""} as a video`);
        const built = await buildSandboxPreview(workspaceRoot, scene);
        if (!built.ok) return built.error;
        if (!built.timed) return "The scene has no timeline, so there is no telling how long it is. Build it on `stage` from \"blacksite/stage\".";
        let told = 0;
        const result = await exportPreview(runner, built, {
          file: out, width: CLIP_WIDTH, rawSound: true, direction: scene.direction, ...(shot ? { shot } : {}),
          ...(from === undefined ? {} : { from: clipSeconds(from, 1) }), ...(to === undefined ? {} : { to: clipSeconds(to, 1) }),
        }, { signal, projectCss: this.options.projectCss, onProgress: (done, total) => { const share = Math.floor((done / total) * 4); if (share > told) { told = share; onProgress?.(`${where}: drew ${done} of ${total} frames`); } } });
        return result.ok ? undefined : result.error;
      });
    } else {
      const facts = await withVideos(runner, [file!], signal, (videos) => videos.facts(0));
      const whole = from === undefined && to === undefined;
      if (whole && fs.statSync(file!).size < 10 * 1024 * 1024 && playsInEditor(file!, facts)) made = { file: file! };
      else {
        made = await this.clip(["cut", ...stampOf(file!), from ?? null, to ?? null], async (out) => {
          onProgress?.(`${where}: ${whole ? "getting" : "cutting"} ${path.basename(file!)}${whole ? " ready to play" : ""}`);
          const result = await clipVideo(runner, { rawSound: true, output: out, parts: [{ file: file!, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) }], width: Math.min(CLIP_WIDTH, facts.width), fps: Math.min(30, facts.fps) }, { signal });
          return result.ok ? undefined : result.error;
        });
      }
    }
    if ("error" in made) return { kind: "missing", why: made.error };
    const shown = await withVideos(runner, [made.file], signal, async (videos) => {
      const facts = await videos.facts(0);
      const [poster] = await videos.frames(0, [facts.duration * 0.4], CLIP_WIDTH);
      return { facts, poster: poster! };
    });
    return { kind: "video", file: made.file, mime: VIDEO_TYPES[path.extname(made.file).toLowerCase()] ?? "video/mp4", poster: shown.poster, seconds: shown.facts.duration, sound: block.sound && !!shown.facts.audio, loop: block.loop, alt: block.alt };
  }

  /** A clip VS Code can play, or a .webm from a browser that writes no H.264: that one plays everywhere but there. */
  private async clip(parts: readonly unknown[], make: (file: string) => Promise<string | undefined>): Promise<{ file: string } | { error: string }> {
    const made = await this.clips.file(parts, ".mp4", make);
    return "error" in made && /cannot (?:encode|write) mp4/.test(made.error) ? this.clips.file(parts, ".webm", make) : made;
  }

  /** A scene can import from the library, whose files change without the scene's own source doing so. */
  private libraryStamp(scene: QCardPreview): unknown {
    if (!/library\//.test(scene.content ?? "")) return null;
    return new Library(this.options.workspaceRoot).list().map((item) => [item.name, item.updated]);
  }
}

/** Run these a few at a time: each may have a browser page open. */
async function eachOf<T>(list: readonly T[], width: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, list.length) }, async () => { while (next < list.length) await work(list[next++]!); }));
}

export async function loadDeck({ source, directory }: DeckSource, options: PrepareOptions): Promise<{ ok: true; deck: LoadedDeck } | { ok: false; error: string }> {
  const parsed = parseDeck(source);
  if (!parsed.ok) return parsed;
  const { deck } = parsed;
  const theme = deckTheme(deck);
  const work = new Preparation(options, directory);
  const slides = deck.slides.map((slide, index): LoadedSlide => {
    const own = slide.background && /^#[0-9a-f]{6}$/i.test(slide.background) ? deckTheme(deck, slide.background) : theme;
    return { slide, placed: placeSlide(slide, index, deck), theme: own, loaded: new Map(), seconds: slide.seconds ?? DEFAULT_SECONDS };
  });
  const jobs = slides.flatMap((ready, index) => ready.placed.places.filter((at): at is VisualPlace => at.kind === "visual").map((at) => ({ ready, at, where: describeSlide(ready.slide, index) })));
  const problems: string[] = [];
  try {
    await eachOf(jobs, 3, async ({ ready, at: { block, box }, where }) => {
      if (options.signal?.aborted) return;
      let loaded: Loaded;
      try {
        switch (block.kind) {
          case "chart": case "diagram": loaded = await work.drawn(block.kind, block.source, box, ready.theme, where); break;
          case "image": loaded = work.image(block.file, block.alt); break;
          case "video": loaded = await work.video(block, where); break;
          case "html": loaded = { kind: "html", html: block.html }; break;
        }
      } catch (error) {
        loaded = { kind: "missing", why: error instanceof Error ? error.message : String(error) };
      }
      ready.loaded.set(block, loaded);
      if (loaded.kind === "missing") problems.push(`${where}: ${loaded.why}`);
      if (loaded.kind === "video" && !ready.slide.seconds) ready.seconds = Math.max(ready.seconds, loaded.seconds);
    });
  } finally { await work.finish(); }
  if (options.signal?.aborted) return { ok: false, error: "Cancelled." };

  let logo: LoadedDeck["logo"];
  if (deck.logo) {
    const found = work.image(deck.logo, "");
    if (found.kind === "image") logo = found; else problems.push(`The logo: ${found.kind === "missing" ? found.why : ""}`);
  }
  const advice = slides.flatMap(({ slide }, index) => slideAdvice(slide, slideWords(slide)).map((said) => `${describeSlide(slide, index)} ${said}`));
  return { ok: true, deck: { deck, theme, slides, ...(logo ? { logo } : {}), findings: [...problems, ...parsed.warnings, ...work.findings, ...advice] } };
}

/** The slides with every file where `media` says it is: inside the page, beside it, or at an address. */
export function readyDeck({ deck, theme, slides, logo }: LoadedDeck, media: (file: string, mime: string) => string): ReadyDeck {
  return {
    title: deck.title, theme, ...(logo ? { logo: media(logo.file, logo.mime) } : {}),
    slides: slides.map(({ slide, placed, theme: own, loaded, seconds }) => ({
      name: slide.name, notes: slide.notes, placed, theme: own, seconds: Number(seconds.toFixed(3)),
      visuals: new Map([...loaded].map(([block, item]): [Block, PreparedVisual] => [block,
        item.kind === "image" ? { kind: "image", src: media(item.file, item.mime), alt: item.alt }
          : item.kind === "video" ? { kind: "video", src: media(item.file, item.mime), poster: item.poster, seconds: Number(item.seconds.toFixed(3)), sound: item.sound, loop: item.loop, alt: item.alt }
            : item.kind === "svg" ? { kind: "svg", svg: item.svg } : item])),
    })),
  };
}

export const dataUrl = (file: string, mime: string): string => `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;

/** What the files of a deck weigh, once in each output. */
export const deckBytes = ({ slides }: LoadedDeck): number => [...new Set(slides.flatMap(({ loaded }) => [...loaded.values()].flatMap((item) => (item.kind === "image" || item.kind === "video" ? [item.file] : []))))].reduce((sum, file) => sum + fs.statSync(file).size, 0);

