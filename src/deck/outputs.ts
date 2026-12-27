/* What a presentation becomes: pictures for the agent to look at, a PDF, a page that plays it in any
 * browser, and (pptx.ts) a PowerPoint file. */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BrowserRunner, DocumentPage } from "../chromium-runner.js";
import { withToolPage } from "../loopback-page.js";
import type { LookedAtMoment } from "../preview-capture.js";
import { runtimeScript } from "../preview-modules.js";
import { deckCss, escapeHtml, slideHtml, type ReadyDeck } from "../shared/deck-html.js";
import { describeSlide, SLIDE_HEIGHT, SLIDE_WIDTH } from "../shared/deck-layout.js";
import type { LayoutReport, SheetResult } from "../shared/preview-tools.js";
import { forSharing } from "../video/playable.js";
import { dataUrl, deckBytes, readyDeck, SMALLEST_ON_SLIDE, type Loaded, type LoadedDeck } from "./prepare.js";

/** As many slides as one picture can hold and still be read. */
const SHEET_SLIDES = 20;
const SHEET_WIDTH = 1_540;
/** Past this a page of slides is slow to open and too large to send. */
export const MAX_EMBEDDED_BYTES = 48 * 1024 * 1024;

/** Every slide as a page that holds still, with a picture where a video plays. */
export async function withStillSlides<T>(runner: BrowserRunner, loaded: LoadedDeck, options: { signal?: AbortSignal; sharpness?: number }, use: (document: DocumentPage, ready: ReadyDeck) => Promise<T>): Promise<T> {
  const ready = readyDeck(loaded, dataUrl);
  const body = ready.slides.map((slide) => slideHtml(slide, ready.logo, false)).join("");
  const css = `@page{size:${SLIDE_WIDTH}px ${SLIDE_HEIGHT}px;margin:0}html,body{margin:0;background:${ready.theme.ink.surface}}.slide{break-after:page;break-inside:avoid}.slide:last-of-type{break-after:auto}${deckCss(ready.theme)}`;
  const scripts = [await runtimeScript("measure"), await runtimeScript("capture")];
  return withToolPage(runner, scripts, { css, body, signal: options.signal, width: SLIDE_WIDTH, height: SLIDE_HEIGHT, ...(options.sharpness ? { sharpness: options.sharpness } : {}) }, (document) => use(document, ready));
}

export interface LookedAtDeck { dataUrl: string; still: string; findings: string[]; moments: LookedAtMoment[]; slides: Array<{ slide: number; name: string; layout: string; smallestText?: number }>; more?: string }

/** Which slides were asked for: by number, or by words of their titles. */
export function chooseSlides(names: readonly string[], asked: ReadonlyArray<string | number> | undefined): number[] | { error: string } {
  if (!asked?.length) return names.map((_, index) => index);
  const chosen: number[] = [];
  for (const one of asked) {
    const range = /^\s*(\d+)\s*(?:-|–|to)\s*(\d+)\s*$/.exec(String(one));
    const [from, to] = range ? [Number(range[1]), Number(range[2])] : [Number(String(one).replace(/^slide\s+/i, "")), Number(String(one).replace(/^slide\s+/i, ""))];
    if (Number.isInteger(from) && from >= 1 && to <= names.length && to >= from) { for (let at = from; at <= to; at++) chosen.push(at - 1); continue; }
    const named = names.findIndex((name) => name.toLowerCase().includes(String(one).trim().toLowerCase()));
    if (named < 0) return { error: `There is no slide "${String(one)}". There are ${names.length}: ${names.slice(0, 20).map((name, index) => `${index + 1} ${name}`).join(", ")}${names.length > 20 ? ", …" : ""}.` };
    chosen.push(named);
  }
  return [...new Set(chosen)];
}

/** Look at the slides, and measure what a picture this small does not show. */
export async function lookAtDeck(runner: BrowserRunner, loaded: LoadedDeck, options: { at?: ReadonlyArray<string | number>; signal?: AbortSignal } = {}): Promise<LookedAtDeck | { error: string }> {
  const chosen = chooseSlides(loaded.slides.map(({ slide }) => slide.name), options.at);
  if ("error" in chosen) return chosen;
  return withStillSlides(runner, loaded, options, async (document) => {
    const pictures: Array<{ url: string; label: string }> = [];
    const findings: string[] = [];
    const slides: LookedAtDeck["slides"] = [];
    for (const index of chosen) {
      const { slide, placed } = loaded.slides[index]!;
      await document.evaluate(`window.__showSlide(${index})`);
      const report = await document.evaluate(`window.__measureSlide({ index: ${index}, smallest: ${SMALLEST_ON_SLIDE} })`) as LayoutReport;
      findings.push(...report.findings.map((finding) => `${describeSlide(slide, index)}: ${finding}`));
      slides.push({ slide: index + 1, name: slide.name, layout: placed.layout, ...(report.smallestText ? { smallestText: report.smallestText } : {}) });
      if (pictures.length < SHEET_SLIDES) pictures.push({ url: `data:image/jpeg;base64,${(await document.screenshot({ type: "jpeg", quality: 90 })).toString("base64")}`, label: `${index + 1} · ${slide.name}` });
    }
    const columns = pictures.length === 1 ? 1 : pictures.length <= 4 ? 2 : pictures.length <= 9 ? 3 : 4;
    const { sheet } = await document.call("__capture.sheet", { pictures, columns, cell: Math.min(SLIDE_WIDTH, Math.floor((SHEET_WIDTH - (columns + 1) * 8) / columns)) }) as SheetResult;
    return {
      dataUrl: sheet, still: pictures[0]!.url, slides,
      findings: [...loaded.findings, ...findings],
      moments: chosen.slice(0, SHEET_SLIDES).map((index) => ({ time: index + 1, shot: loaded.slides[index]!.slide.name })),
      ...(chosen.length > SHEET_SLIDES ? { more: `The picture shows the first ${SHEET_SLIDES} of ${chosen.length} slides; every slide was measured. Look at the others with \`at\`, such as "${SHEET_SLIDES + 1}-${chosen.length}".` } : {}),
    };
  });
}

export async function writePdf(runner: BrowserRunner, loaded: LoadedDeck, file: string, signal?: AbortSignal): Promise<void> {
  const contents = await withStillSlides(runner, loaded, { signal, sharpness: 2 }, async (document) => {
    // Everything decoded before it is printed; a picture that is still loading prints as nothing.
    await document.evaluate("Promise.all([document.fonts.ready].concat(Array.from(document.images).map(function (image) { return image.decode().catch(function () {}); })))");
    return document.pdf({ width: SLIDE_WIDTH, height: SLIDE_HEIGHT });
  });
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, contents);
}

/** The page that plays a deck: in the panel, or on its own as a file. */
export async function presenterPage(ready: ReadyDeck, options: { nonce: string; policy: string; start?: number; /** The file it is, for the page to remember. */ deck?: string }): Promise<string> {
  const script = (await runtimeScript("present")).replace(/<\/(script)/gi, "<\\/$1");
  const slides = ready.slides.map((slide) => slideHtml(slide, ready.logo, true)).join("\n");
  const notes = JSON.stringify(ready.slides.map(({ notes: said }) => said)).replace(/</g, "\\u003c");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="${options.policy}">
<title>${escapeHtml(ready.title)}</title><style>${deckCss(ready.theme)}</style></head>
<body data-start="${options.start ?? 0}"${options.deck ? ` data-deck="${escapeHtml(options.deck)}"` : ""}><main id="deck">${slides}</main>
<script type="application/json" id="notes">${notes}</script>
<script nonce="${options.nonce}">${script}</script></body></html>`;
}

/** One file that plays in any browser, with everything in it. */
export async function writeHtml(runner: BrowserRunner, deck: LoadedDeck, file: string, options: { workspaceRoot: string; signal?: AbortSignal }): Promise<void> {
  const shared = async (item: Loaded): Promise<Loaded> => {
    if (item.kind !== "video") return item;
    const made = await forSharing(runner, options.workspaceRoot, item.file, options.signal);
    return "error" in made ? item : { ...item, file: made.file };
  };
  const loaded = { ...deck, slides: await Promise.all(deck.slides.map(async (slide) => ({ ...slide, loaded: new Map(await Promise.all([...slide.loaded].map(async ([block, item]) => [block, await shared(item)] as const))) }))) };
  const weight = deckBytes(loaded);
  if (weight > MAX_EMBEDDED_BYTES * 2) throw new Error(`The pictures and videos come to ${Math.round(weight / 1024 / 1024)} MB, too much for one page. Shorten the clips, or save a .pptx.`);
  const nonce = randomBytes(16).toString("hex");
  const page = await presenterPage(readyDeck(loaded, dataUrl), { nonce, policy: `default-src 'none'; img-src data:; media-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'` });
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, page);
}
