/* A deck as a PowerPoint file that can be worked on: titles are titles, text is text, tables are
 * tables, charts are charts with their numbers, videos play, and what was in `Notes:` is in the
 * notes. Everything lands where the slide has it, because both are placed by deck-layout.ts.
 *
 * What PowerPoint cannot draw (a diagram, a Mermaid drawing, free HTML, some charts) is a sharp
 * picture, and the result says which, so nobody goes looking for numbers that are not there. */
import * as fs from "node:fs";
import * as path from "node:path";
import type PptxGenJS from "pptxgenjs";
import type { BrowserRunner } from "../chromium-runner.js";
import { deckTheme, MONO, toneColour, type DeckTheme, type ReadyDeck } from "../shared/deck-html.js";
import { BLOCK_GAP, describeSlide, ITEM_GAP, LIST_INDENT, SLIDE_HEIGHT, SLIDE_WIDTH, textHeight, type Box, type ShapePlace, type TablePlace, type TextPlace, type VisualPlace } from "../shared/deck-layout.js";
import { plain, type Block, type Run, type TextBlock } from "../shared/deck.js";
import { mix } from "../shared/diagram-theme.js";
import { ClipCache, stampOf } from "../video/clip-cache.js";
import { clipVideo } from "../video/clip-video.js";
import { finishChart, nativeChart, type NativeChart } from "./native-chart.js";
import { withStillSlides } from "./outputs.js";
import type { LoadedDeck, LoadedSlide } from "./prepare.js";

export interface PptxResult { bytes: number; charts: number; videos: number; /** What is a picture there, and why. */ pictures: string[] }

const inches = (pixels: number): number => pixels / 96;
const points = (pixels: number): number => Math.round(pixels * 0.75 * 100) / 100;
const hex = (colour: string): string => colour.replace("#", "").toUpperCase();
const at = ({ x, y, w, h }: Box): { x: number; y: number; w: number; h: number } => ({ x: inches(x), y: inches(y), w: inches(w), h: inches(h) });
/** Pictures PowerPoint opens as they are. Anything else is photographed off the slide. */
const PICTURES = new Set(["image/png", "image/jpeg", "image/gif"]);
const FALLBACK = process.platform === "darwin" ? "Helvetica Neue" : "Segoe UI";
const CODE_FONT = MONO.split(",")[1]!.trim().replace(/"/g, "");

interface Fonts { body: string; heading: string }
type TextRun = PptxGenJS.TextProps;

/** One paragraph's runs. What is said about the paragraph goes on its first run; its last one ends it. */
function paragraph(runs: readonly Run[], size: number, look: PptxGenJS.TextPropsOptions, theme: DeckTheme, surface: string): TextRun[] {
  const made = runs.flatMap((run): TextRun[] => run.text.split("\n").map((text, index): TextRun => ({
    text, options: {
      ...look, fontSize: points(size),
      ...(index ? { softBreakBefore: true } : {}),
      ...(run.bold ? { bold: true } : {}), ...(run.italic ? { italic: true } : {}), ...(run.strike ? { strike: "sngStrike" as const } : {}),
      ...(run.code ? { fontFace: CODE_FONT, fontSize: points(size * 0.88), highlight: hex(mix(theme.ink.text, surface, 0.09)) } : {}),
      ...(run.link && /^(https?:|mailto:)/i.test(run.link) ? { hyperlink: { url: run.link } } : {}),
    },
  })));
  if (!made.length) made.push({ text: "", options: { ...look, fontSize: points(size) } });
  made.at(-1)!.options!.breakLine = true;
  return made;
}

function blockRuns(block: Exclude<TextBlock, { kind: "code" }>, first: boolean, { size, leading }: TextPlace, look: PptxGenJS.TextPropsOptions, theme: DeckTheme, surface: string): TextRun[] {
  const own = { ...look, lineSpacing: points(size * leading), ...(first ? {} : { paraSpaceBefore: points(size * BLOCK_GAP) }) };
  switch (block.kind) {
    case "paragraph": return paragraph(block.runs, size, own, theme, surface);
    case "quote": return [...paragraph(block.runs, size, { ...own, italic: true }, theme, surface), ...(block.by ? paragraph([{ text: `— ${block.by}` }], size * 0.8, { ...look, lineSpacing: points(size * leading) }, theme, surface) : [])];
    case "list": {
      const started = new Map<number, number>();
      return block.items.flatMap((item, index) => {
        // A numbered list goes on by itself from the number it began with.
        for (const level of started.keys()) if (level > item.level) started.delete(level);
        if (item.ordinal !== undefined && !started.has(item.level)) started.set(item.level, item.ordinal);
        const indent = points(size * LIST_INDENT);
        return paragraph(item.runs, size, {
          ...own, ...(index ? { paraSpaceBefore: points(size * ITEM_GAP) } : {}),
          ...(item.level ? { indentLevel: item.level } : {}),
          bullet: item.ordinal === undefined ? { characterCode: item.level ? "2013" : "2022", indent } : { type: "number", numberStartAt: started.get(item.level)!, indent },
        }, theme, surface);
      });
    }
  }
}

function addText(slide: PptxGenJS.Slide, place: TextPlace, theme: DeckTheme, fonts: Fonts, surface: string, placeholder?: string): void {
  const heading = place.role === "title" || place.role === "stat" || place.role === "heading";
  const look: PptxGenJS.TextPropsOptions = { color: hex(toneColour(theme, place.tone)), fontFace: heading ? fonts.heading : fonts.body, align: place.align, ...(place.bold ? { bold: true } : {}) };
  const box: PptxGenJS.TextPropsOptions = { ...at(place.box), margin: 0, isTextBox: true, valign: place.valign, fit: "none", ...(place.role === "stat" ? { wrap: false } : {}) };
  // Code has a panel behind it, so a text with code in it is several boxes, one under the other.
  if (!place.blocks.some((block) => block.kind === "code")) {
    const runs = place.blocks.flatMap((block, index) => blockRuns(block as Exclude<TextBlock, { kind: "code" }>, index === 0, place, look, theme, surface));
    delete runs.at(-1)!.options!.breakLine;
    slide.addText(runs, placeholder ? { placeholder } : box);
    return;
  }
  let y = place.box.y;
  if (place.valign === "middle") y += Math.max(0, place.box.h - textHeight(place.blocks, place.box.w, place.size, place.leading)) / 2;
  for (const block of place.blocks) {
    const h = Math.ceil(textHeight([block], place.box.w, place.size, place.leading));
    const own = { ...box, ...at({ ...place.box, y, h }), valign: "top" as const };
    if (block.kind === "code") {
      const size = place.size * 0.82;
      const lines = block.text.split("\n").map((line): TextRun => ({ text: line, options: { breakLine: true } }));
      slide.addText(lines, { ...own, shape: "roundRect" as PptxGenJS.SHAPE_NAME, rectRadius: 0.08, fill: { color: hex(mix(theme.ink.text, surface, 0.07)) }, margin: [points(size * 0.7), points(size * 0.9), points(size * 0.7), points(size * 0.9)], fontFace: CODE_FONT, fontSize: points(size), lineSpacing: points(size * 1.45), color: hex(theme.ink.text), align: "left" });
    } else slide.addText(blockRuns(block, true, place, look, theme, surface), own);
    y += h + place.size * BLOCK_GAP;
  }
}

function addTable(slide: PptxGenJS.Slide, { block, box, size, columns, rows }: TablePlace, theme: DeckTheme, fonts: Fonts, surface: string): void {
  const none = { type: "none" as const };
  const pad = inches(size * 0.65);
  const cell = (runs: readonly Run[], column: number, head: boolean): PptxGenJS.TableCell => {
    const text = paragraph(runs, size, { color: hex(head ? theme.ink.muted : theme.ink.text), fontFace: fonts.body, ...(head ? { bold: true } : {}) }, theme, surface);
    delete text.at(-1)!.options!.breakLine;
    return {
      text: text as unknown as PptxGenJS.TableCell[],
      options: { align: block.align[column] ?? "left", valign: "middle", margin: [0, pad, 0, column ? pad : 0], border: [none, none, { type: "solid", pt: head ? 1.1 : 0.75, color: hex(head ? theme.ink.axis : theme.ink.grid) }, none] },
    };
  };
  slide.addTable([block.header.map((runs, column) => cell(runs, column, true)), ...block.rows.map((row) => row.map((runs, column) => cell(runs, column, false)))], {
    x: inches(box.x), y: inches(box.y), w: inches(box.w), colW: columns.map(inches), rowH: rows.map(inches), autoPage: false,
  } as PptxGenJS.TableProps);
}

/** Where a picture of this shape lies in a box it is fitted into. */
function fitted(box: Box, width: number, height: number): Box {
  const scale = Math.min(box.w / width, box.h / height);
  const [w, h] = [width * scale, height * scale];
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

interface Seen { stills: Map<Block, { data: string; box: Box }>; logo?: { data: string; box: Box } }

/** Photographs, at twice the size, of what has to be a picture. The words over them are left out. */
async function photograph(runner: BrowserRunner, loaded: LoadedDeck, wanted: ReadonlyMap<number, readonly VisualPlace[]>, logoOn: Box | undefined, signal?: AbortSignal): Promise<Seen> {
  const seen: Seen = { stills: new Map() };
  if (!wanted.size && !logoOn) return seen;
  await withStillSlides(runner, loaded, { signal, sharpness: 2 }, async (document, ready: ReadyDeck) => {
    await document.evaluate(`(function () { var style = document.createElement("style"); style.textContent = ".slide .t, .slide .s, .slide table { visibility: hidden !important }"; document.head.appendChild(style); })()`);
    const photo = async ({ x, y, w, h }: Box): Promise<string> => `data:image/png;base64,${(await document.screenshot({ type: "png", clip: { x, y, width: w, height: h } })).toString("base64")}`;
    if (logoOn && ready.logo) {
      const index = loaded.slides.findIndex(({ placed }) => placed.places.some((place) => place.kind === "logo"));
      const natural = await document.evaluate(`(function () { var image = document.querySelectorAll(".slide")[${index}].querySelector('[data-kind="logo"] img'); return image.decode().catch(function () {}).then(function () { return { width: image.naturalWidth || 240, height: image.naturalHeight || 44 }; }); })()`) as { width: number; height: number };
      await document.evaluate(`window.__showSlide(${index})`);
      const inside = fitted(logoOn, natural.width, natural.height);
      const box = { ...inside, x: logoOn.x };
      seen.logo = { data: await photo(box), box };
    }
    for (const [index, places] of wanted) {
      signal?.throwIfAborted();
      await document.evaluate(`window.__showSlide(${index})`);
      for (const place of places) {
        const item = loaded.slides[index]!.loaded.get(place.block);
        // A video or picture leaves room at its sides, which is not part of it.
        const size = await document.evaluate(`(function () { var all = Array.from(document.querySelectorAll(".slide")[${index}].querySelectorAll(".v:not([data-kind=logo])")); var it = all.find(function (each) { return each.offsetLeft === ${place.box.x} && each.offsetTop === ${place.box.y}; }); if (!it) return null; var image = it.querySelector("img"); if (image) return { width: image.naturalWidth, height: image.naturalHeight }; var svg = it.querySelector(":scope > svg"); var box = svg && svg.getBoundingClientRect(); return box ? { width: box.width, height: box.height, drawn: true } : null; })()`) as { width: number; height: number; drawn?: boolean } | null;
        let box = place.box;
        if (size?.drawn) box = { x: box.x + (box.w - size.width) / 2, y: box.y + (box.h - size.height) / 2, w: size.width, h: size.height };
        else if (size?.width && !place.cover && (item?.kind === "video" || item?.kind === "image")) box = fitted(box, size.width, size.height);
        seen.stills.set(place.block, { data: await photo(box), box });
      }
    }
  });
  return seen;
}

/** The library writes what it can; the rest is put into the file it made. */
async function finish(contents: Buffer, charts: readonly NativeChart[], theme: DeckTheme, fonts: Fonts): Promise<Buffer> {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(contents);
  const names = Object.keys(zip.files);
  const edit = async (name: string, change: (xml: string) => string): Promise<void> => { const file = zip.file(name); if (file) zip.file(name, change(await file.async("string"))); };
  const inOrder = names.filter((name) => /^ppt\/charts\/chart\d+\.xml$/.test(name)).sort((a, b) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0]));
  for (const [index, name] of inOrder.entries()) await edit(name, (xml) => finishChart(xml, charts[index]!));
  const shade = '<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="000000"><a:alpha val="0"/></a:srgbClr></a:gs><a:gs pos="45000"><a:srgbClr val="000000"><a:alpha val="45000"/></a:srgbClr></a:gs><a:gs pos="100000"><a:srgbClr val="000000"><a:alpha val="78000"/></a:srgbClr></a:gs></a:gsLst><a:lin ang="5400000" scaled="0"/></a:gradFill>';
  for (const name of names.filter((each) => /^ppt\/slides\/slide\d+\.xml$/.test(each))) await edit(name, (xml) => xml.replace(/<p:sp>(?:(?!<\/p:sp>)[\s\S])*?name="Shade"[\s\S]*?<\/p:sp>/g, (shape) => shape.replace(/<a:solidFill>[\s\S]*?<\/a:solidFill>/, shade)));
  // New text and shapes drawn in PowerPoint then start in the deck's own fonts and colour.
  await edit("ppt/theme/theme1.xml", (xml) => xml
    .replace(/(<a:accent1>)[\s\S]*?(<\/a:accent1>)/, `$1<a:srgbClr val="${hex(theme.accent)}"/>$2`)
    .replace(/(<a:majorFont>\s*<a:latin typeface=")[^"]*/, `$1${fonts.heading}`).replace(/(<a:minorFont>\s*<a:latin typeface=")[^"]*/, `$1${fonts.body}`));
  // Without entries for its folders, which some services that open the file stumble over.
  const packed = new JSZip();
  for (const [name, entry] of Object.entries(zip.files)) if (!entry.dir) packed.file(name, await entry.async("nodebuffer"), { createFolders: false, ...(/\.(?:mp4|png|jpe?g|gif)$/.test(name) ? { compression: "STORE" as const } : {}) });
  return packed.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

const surfaceOf = ({ placed, theme }: LoadedSlide): string => (placed.onAccent ? theme.accent : theme.ink.surface);
const titleOf = ({ placed }: LoadedSlide): TextPlace | undefined => placed.places.find((place): place is TextPlace => place.kind === "text" && place.role === "title");

export async function writePptx(runner: BrowserRunner, loaded: LoadedDeck, file: string, options: { workspaceRoot: string; signal?: AbortSignal; onProgress?: (said: string) => void }): Promise<PptxResult> {
  const { deck } = loaded;
  const module = await import("pptxgenjs");
  // Bundled for Node it is the class; loaded as a module it can be one level down.
  const Pptx = ((module.default as unknown as { default?: typeof PptxGenJS }).default ?? module.default) as typeof PptxGenJS;
  const pptx = new Pptx();
  const fonts: Fonts = { body: deck.font ?? FALLBACK, heading: deck.headingFont ?? deck.font ?? FALLBACK };
  pptx.defineLayout({ name: "Slides", width: inches(SLIDE_WIDTH), height: inches(SLIDE_HEIGHT) });
  pptx.layout = "Slides";
  pptx.title = deck.title;
  if (deck.author) pptx.author = deck.author;
  pptx.company = "";
  pptx.theme = { headFontFace: fonts.heading, bodyFontFace: fonts.body };

  const result: PptxResult = { bytes: 0, charts: 0, videos: 0, pictures: [] };
  const charts = new Map<Block, NativeChart>();
  const wanted = new Map<number, VisualPlace[]>();
  for (const [index, slide] of loaded.slides.entries()) {
    for (const place of slide.placed.places) {
      if (place.kind !== "visual") continue;
      const item = slide.loaded.get(place.block);
      const where = describeSlide(slide.slide, index);
      if (item?.kind === "svg" && item.chart) {
        const made = nativeChart(item.chart, slide.theme, place.box, fonts.body);
        if (!("reason" in made)) { charts.set(place.block, made); continue; }
        result.pictures.push(`${where}: the chart, because ${made.reason}`);
      } else if (item?.kind === "svg") result.pictures.push(`${where}: the diagram`);
      else if (item?.kind === "html") result.pictures.push(`${where}: the HTML`);
      wanted.set(index, [...(wanted.get(index) ?? []), place]);
    }
  }
  const logoPlace = loaded.slides.flatMap(({ placed }) => placed.places).find((place) => place.kind === "logo");
  options.onProgress?.("Drawing the pictures for PowerPoint");
  const seen = await photograph(runner, loaded, wanted, loaded.logo ? logoPlace?.box : undefined, options.signal);

  // A placeholder keeps the place its layout has, so there is one layout for each place a title is in.
  const masters = new Map<string, string>();
  const masterFor = (slide: LoadedSlide): string => {
    const title = titleOf(slide);
    const surface = surfaceOf(slide);
    const key = JSON.stringify([surface, title && [title.box, title.size, title.tone, title.valign]]);
    let name = masters.get(key);
    if (!name) {
      const kind = { title: "Title", section: "Section", statement: "Statement", full: "Picture" }[slide.placed.layout as "title"] ?? (title ? "Content" : "Blank");
      const same = [...masters.values()].filter((each) => each.replace(/ \d+$/, "") === kind).length;
      name = same ? `${kind} ${same + 1}` : kind;
      masters.set(key, name);
      pptx.defineSlideMaster({
        title: name, background: { color: hex(surface) },
        ...(title ? { objects: [{ placeholder: { options: { name: "title", type: "title", ...at(title.box), margin: 0, align: title.align, valign: title.valign, fontFace: fonts.heading, fontSize: points(title.size), bold: true, color: hex(toneColour(slide.theme, title.tone)), lineSpacing: points(title.size * title.leading) } as PptxGenJS.PlaceholderProps, text: "Title" } }] } : {}),
      });
    }
    return name;
  };

  const used: NativeChart[] = [];
  const cache = new ClipCache(options.workspaceRoot);
  for (const [index, slide] of loaded.slides.entries()) {
    options.signal?.throwIfAborted();
    const surface = surfaceOf(slide);
    const made = pptx.addSlide({ masterName: masterFor(slide) });
    for (const place of slide.placed.places) {
      switch (place.kind) {
        case "text":
          if (place.role === "number") made.slideNumber = { ...at(place.box), fontFace: fonts.body, fontSize: points(place.size), color: hex(toneColour(slide.theme, place.tone)), align: "right", margin: 0 } as unknown as PptxGenJS.SlideNumberProps;
          else addText(made, place, slide.theme, fonts, surface, place.role === "title" ? "title" : undefined);
          break;
        case "table": addTable(made, place, slide.theme, fonts, surface); break;
        case "shape": addShape(made, place, slide.theme); break;
        case "logo": if (seen.logo) made.addImage({ data: seen.logo.data, ...at(seen.logo.box), altText: deck.title }); break;
        case "visual": {
          const item = slide.loaded.get(place.block);
          const chart = charts.get(place.block);
          if (chart && item?.kind === "svg") {
            addChart(made, chart, item.chart!, item.about, place.box, slide.theme, fonts);
            used.push(chart);
            result.charts++;
            break;
          }
          const still = seen.stills.get(place.block);
          if (!still) break;
          if (item?.kind === "video") {
            options.onProgress?.(`${describeSlide(slide.slide, index)}: writing its video for PowerPoint`);
            const [width, height] = [Math.round((still.box.w * 1.25) / 2) * 2, Math.round((still.box.h * 1.25) / 2) * 2];
            const clip = await cache.file(["pptx", ...stampOf(item.file), width, height, place.cover, item.sound], ".mp4", async (out) => {
              const cut = await clipVideo(runner, { output: out, parts: [{ file: item.file }], width, height, fit: place.cover ? "cover" : "contain", mute: !item.sound }, { signal: options.signal });
              return cut.ok ? undefined : cut.error;
            });
            if ("error" in clip) { result.pictures.push(`${describeSlide(slide.slide, index)}: the video, because ${clip.error}`); made.addImage({ data: still.data, ...at(still.box), altText: item.alt }); break; }
            made.addMedia({ type: "video", data: `video/mp4;base64,${(await fs.promises.readFile(clip.file)).toString("base64")}`, extn: "mp4", cover: still.data, ...at(still.box), objectName: item.alt || "Video" });
            result.videos++;
          } else if (item?.kind === "image" && PICTURES.has(item.mime) && !place.cover) {
            made.addImage({ data: `${item.mime};base64,${(await fs.promises.readFile(item.file)).toString("base64")}`, ...at(still.box), altText: item.alt });
          } else made.addImage({ data: still.data, ...at(still.box), altText: item?.kind === "svg" ? item.about : item?.kind === "image" ? item.alt : slide.slide.name });
        }
      }
    }
    if (slide.slide.notes) made.addNotes(slide.slide.notes);
  }
  const contents = await finish(await pptx.write({ outputType: "nodebuffer" }) as Buffer, used, deckTheme(deck), fonts);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, contents);
  return { ...result, bytes: contents.length };
}

function addShape(slide: PptxGenJS.Slide, { box, fill }: ShapePlace, theme: DeckTheme): void {
  if (fill === "shade") slide.addShape("rect" as PptxGenJS.SHAPE_NAME, { ...at(box), fill: { color: "000000", transparency: 45 }, objectName: "Shade" });
  else slide.addShape("rect" as PptxGenJS.SHAPE_NAME, { ...at(box), fill: { color: hex(fill === "accent" ? theme.accent : theme.ink.grid) }, objectName: fill === "accent" ? "Accent" : "Rule" });
}

function addChart(slide: PptxGenJS.Slide, chart: NativeChart, { title, subtitle }: { title?: string; subtitle?: string }, about: string, box: Box, theme: DeckTheme, fonts: Fonts): void {
  const zoom = box.w >= 700 ? 1.55 : box.w >= 460 ? 1.4 : 1.25;
  let { y } = box;
  // The title is a text box over the chart: PowerPoint centres its own, and ours begin at the left.
  for (const [text, size, colour, bold] of [[title, 14, theme.ink.text, true], [subtitle, 12, theme.ink.muted, false]] as const) {
    if (!text) continue;
    const h = Math.round(size * zoom * 1.35);
    slide.addText(plain([{ text }]), { ...at({ ...box, y, h }), margin: 0, isTextBox: true, fontFace: fonts.body, fontSize: points(size * zoom), bold, color: hex(colour), valign: "top" });
    y += h;
  }
  if (y > box.y) y += 6;
  slide.addChart(chart.type as PptxGenJS.CHART_NAME, chart.data as PptxGenJS.OptsChartData[], { ...chart.options, ...at({ ...box, y, h: box.y + box.h - y }), altText: about });
}
