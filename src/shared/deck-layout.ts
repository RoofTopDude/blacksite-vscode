/**
 * Where everything on a slide goes, in pixels of a 1280 by 720 page.
 *
 * Worked out here, and not by the browser, because PowerPoint needs the same places in numbers and
 * the two have to agree. What a slide holds decides its layout: text beside a chart, a chart under
 * one line of text, a row of numbers over the rest. Text takes the largest size that fits.
 */
import { isTextBlock, plain, type Align, type Block, type Column, type Deck, type Run, type Slide, type SlideLayout, type Stat, type TableBlock, type TextBlock, type VisualBlock } from "./deck.js";

export const SLIDE_WIDTH = 1280;
export const SLIDE_HEIGHT = 720;
const MARGIN = 72;
const TOP = 52;
const BOTTOM = 656;
const GAP = 40;

export interface Box { x: number; y: number; w: number; h: number }
export type Tone = "ink" | "secondary" | "muted" | "accent" | "onAccent" | "onAccentSoft" | "onPicture";
export type DrawnVisual = Exclude<VisualBlock, { kind: "stats" | "table" }>;

export interface TextPlace {
  kind: "text";
  role: "title" | "body" | "heading" | "stat" | "label" | "footer" | "number";
  box: Box;
  size: number;
  /** Line height, as a multiple of the size. */
  leading: number;
  blocks: TextBlock[];
  tone: Tone;
  bold: boolean;
  align: Align;
  valign: "top" | "middle" | "bottom";
}
export interface VisualPlace { kind: "visual"; box: Box; block: DrawnVisual; cover: boolean }
export interface TablePlace { kind: "table"; box: Box; block: TableBlock; size: number; columns: number[]; rows: number[] }
export interface ShapePlace { kind: "shape"; box: Box; fill: "accent" | "grid" | "shade" }
export interface LogoPlace { kind: "logo"; box: Box }
export type Place = TextPlace | VisualPlace | TablePlace | ShapePlace | LogoPlace;

export interface PlacedSlide { layout: SlideLayout; places: Place[]; onAccent: boolean }

// ── measuring ───────────────────────────────────────────────────────────────────────────────

const NARROW = /[iljtfrI1.,:;'"!|()[\]/\\ -]/;
const WIDE = /[mwMW@%—]/;

/** How wide a text comes out, near enough for any ordinary sans serif. */
export function textWidth(text: string, size: number, bold = false): number {
  let width = 0;
  for (const letter of text) {
    width += NARROW.test(letter) ? 0.31 : WIDE.test(letter) ? 0.86 : letter > "\u2E80" ? 1 : /[A-Z0-9$€£&]/.test(letter) ? 0.62 : 0.53;
  }
  // PowerPoint draws a real bold, wider than the semibold on the slide, and the words have to fit there too.
  return width * size * (bold ? 1.12 : 1);
}

/** How many lines a text takes in this width. */
export function lineCount(text: string, width: number, size: number, bold = false): number {
  let lines = 0;
  for (const paragraph of text.split("\n")) {
    let used = 0;
    lines++;
    for (const word of paragraph.split(/\s+/)) {
      const wide = textWidth(word, size, bold);
      const space = used ? size * 0.31 : 0;
      if (used && used + space + wide > width) { lines++; used = wide; } else used += space + wide;
      if (wide > width) lines += Math.floor(wide / width);
    }
  }
  return lines;
}

const raw = (runs: readonly Run[]): string => runs.map((run) => run.text).join("");
export const LIST_INDENT = 1.15;
/** Space between blocks and between list items, as a multiple of the text size. */
export const BLOCK_GAP = 0.75;
export const ITEM_GAP = 0.4;
const CODE_SIZE = 0.82;

function blockHeight(block: TextBlock, width: number, size: number, leading: number): number {
  switch (block.kind) {
    case "paragraph": return lineCount(raw(block.runs), width, size) * size * leading;
    case "quote": return (lineCount(raw(block.runs), width - size, size) + (block.by ? 1.2 : 0)) * size * leading;
    case "code": return block.text.split("\n").length * size * CODE_SIZE * 1.45 + size * 1.2;
    case "list": return block.items.reduce((sum, item, index) => sum + lineCount(raw(item.runs), width - size * LIST_INDENT * (item.level + 1), size) * size * leading + (index ? size * ITEM_GAP : 0), 0);
  }
}

export function textHeight(blocks: readonly TextBlock[], width: number, size: number, leading: number): number {
  return blocks.reduce((sum, block, index) => sum + blockHeight(block, width, size, leading) + (index ? size * BLOCK_GAP : 0), 0);
}

/** The first of these sizes at which the text fits, or the last. */
function sizeFor(blocks: readonly TextBlock[], box: { w: number; h: number }, sizes: readonly number[], leading: number): number {
  return sizes.find((size) => textHeight(blocks, box.w, size, leading) <= box.h) ?? sizes.at(-1)!;
}

// ── pieces ──────────────────────────────────────────────────────────────────────────────────

const BODY = 1.42;
const words = (runs: Run[]): TextBlock[] => [{ kind: "paragraph", runs }];
const line = (text: string): TextBlock[] => words([{ text }]);

function text(role: TextPlace["role"], box: Box, size: number, blocks: TextBlock[], more: Partial<TextPlace> = {}): TextPlace {
  return { kind: "text", role, box: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) }, size, leading: BODY, blocks, tone: "ink", bold: false, align: "left", valign: "top", ...more };
}

function placeTable(block: TableBlock, box: Box): TablePlace {
  const cells = [block.header, ...block.rows];
  for (const size of [26, 24, 22, 20, 18, 16, 15, 14]) {
    const pad = size * 1.3;
    const natural = block.header.map((_, column) => Math.max(size * 2, ...cells.map((row, index) => textWidth(raw(row[column] ?? []), size, index === 0))) + pad);
    const total = natural.reduce((sum, width) => sum + width, 0);
    let columns: number[];
    if (total <= box.w) {
      // Room to spare goes to every column alike, up to a point: numbers far from their names are hard to follow.
      const spread = Math.min(box.w, total * 1.8);
      columns = natural.map((width) => width + (spread - total) / natural.length);
    } else {
      const least = natural.map((width) => Math.min(width, size * 5.5));
      const over = natural.reduce((sum, width, index) => sum + width - least[index]!, 0);
      const spare = Math.max(0, box.w - least.reduce((sum, width) => sum + width, 0));
      columns = natural.map((width, index) => least[index]! + (over ? ((width - least[index]!) / over) * spare : 0));
    }
    const rows = cells.map((row, index) => Math.max(1, ...row.map((cell, column) => lineCount(raw(cell), columns[column]! - pad, size, index === 0))) * size * 1.3 + size * 0.85);
    let height = rows.reduce((sum, row) => sum + row, 0);
    if (height <= box.h || size === 14) {
      // A short table stands taller, so that it does not huddle at the top of the page.
      const taller = Math.min(1.35, Math.max(1, (box.h * 0.8) / height));
      rows.forEach((row, index) => { rows[index] = row * taller; });
      height *= taller;
      return { kind: "table", block, size, columns: columns.map(Math.round), rows: rows.map(Math.round), box: { ...box, w: Math.round(columns.reduce((sum, width) => sum + width, 0)), h: Math.round(height) } };
    }
  }
  throw new Error("unreachable");
}

function placeStats(stats: readonly Stat[], box: Box, large: boolean): Place[] {
  const across = stats.length <= 4 ? stats.length : Math.ceil(stats.length / 2);
  const rows = Math.ceil(stats.length / across);
  const width = (box.w - (across - 1) * GAP) / across;
  const size = Math.min(large ? 68 : 44, ...stats.map((stat) => ((width - 4) / textWidth(stat.value, 1, true)))) | 0;
  const label = large ? 20 : 17;
  const labels = Math.max(...stats.map((stat) => lineCount(stat.label, width, label))) * label * 1.35;
  const notes = Math.max(0, ...stats.map((stat) => (stat.note ? lineCount(stat.note, width, label - 2) * (label - 2) * 1.4 + 6 : 0)));
  const tall = size * 1.2 + labels + notes;
  const gap = GAP * 0.9;
  const top = box.y + Math.max(0, (box.h - rows * tall - (rows - 1) * gap) / (large ? 2.6 : 2));
  return stats.flatMap((stat, index): Place[] => {
    const x = box.x + (index % across) * (width + GAP);
    const y = top + Math.floor(index / across) * (tall + gap);
    return [
      text("stat", { x, y, w: width, h: size * 1.2 }, size, line(stat.value), { bold: true, leading: 1.1 }),
      text("label", { x, y: y + size * 1.2, w: width, h: labels }, label, line(stat.label), { tone: "secondary", leading: 1.35 }),
      ...(stat.note ? [text("label", { x, y: y + size * 1.2 + labels + 4, w: width, h: notes }, label - 2, line(stat.note), { tone: "muted", leading: 1.35 })] : []),
    ];
  });
}

/** Several pictures share a box evenly. */
function grid(count: number, box: Box): Box[] {
  const across = count === 1 ? 1 : count === 2 ? (box.w >= box.h ? 2 : 1) : count === 3 ? (box.w > 820 ? 3 : 1) : count === 4 ? 2 : Math.ceil(Math.sqrt(count * (box.w / box.h) * 0.6));
  const down = Math.ceil(count / across);
  const gap = GAP * 0.7;
  const w = (box.w - (across - 1) * gap) / across;
  const h = (box.h - (down - 1) * gap) / down;
  return Array.from({ length: count }, (_, index) => ({ x: Math.round(box.x + (index % across) * (w + gap)), y: Math.round(box.y + Math.floor(index / across) * (h + gap)), w: Math.round(w), h: Math.round(h) }));
}

const isTable = (block: Block): block is TableBlock => block.kind === "table";
const isDrawn = (block: Block): block is DrawnVisual => !isTextBlock(block) && block.kind !== "stats" && block.kind !== "table";

const WIDE_SIZES = [28, 26, 24, 22, 20, 18, 16];
const SIDE_SIZES = [24, 22, 20, 18, 16];
/** Under a heading, by how many stand side by side: two have room for words as large as a whole slide's. */
const COLUMN_SIZES = [WIDE_SIZES, WIDE_SIZES, [26, 24, 22, 20, 18, 16], [22, 20, 18, 16]];
const columnSizes = (across: number): readonly number[] => COLUMN_SIZES[across - 1] ?? COLUMN_SIZES[3]!;

/** Lay out what is under one heading, or the whole of a slide that has none. */
function fill(blocks: readonly Block[], box: Box, asked: SlideLayout | undefined, narrow: boolean, sizes: readonly number[] = columnSizes(4)): Place[] {
  const stats = blocks.filter((block) => block.kind === "stats");
  const rest = blocks.filter((block) => block.kind !== "stats");
  if (stats.length) {
    const all = stats.flatMap((block) => block.stats);
    if (!rest.length) return placeStats(all, box, !narrow);
    // A few numbers and a line about them fill the page between them, instead of the top of it.
    if (!narrow && rest.every(isTextBlock)) {
      const said = rest.filter(isTextBlock);
      const size = sizeFor(said, { w: 1_000, h: box.h * 0.4 }, [24, 22, 20, 18], BODY);
      const under = textHeight(said, 1_000, size, BODY) + 4;
      const large = placeStats(all, { ...box, h: 0 }, true);
      const [top, end] = [Math.min(...large.map((at) => at.box.y)), Math.max(...large.map((at) => at.box.y + at.box.h))];
      const gap = GAP * 1.2;
      const whole = end - top + gap + under;
      if (whole <= box.h) {
        const y = Math.round(box.y + (box.h - whole) / 2.6);
        const led = isTextBlock(blocks[0]!);
        const shift = (led ? y + under + gap : y) - top;
        return [...large.map((at) => ({ ...at, box: { ...at.box, y: Math.round(at.box.y + shift) } })), text("body", { ...box, w: 1_000, y: led ? y : y + end - top + gap, h: under }, size, said, { tone: "secondary" })];
      }
    }
    const places = placeStats(all, { ...box, h: 0 }, false);
    const tall = Math.max(...places.map((place) => place.box.y + place.box.h)) - Math.min(...places.map((place) => place.box.y));
    const first = blocks[0]!.kind === "stats" || !isTextBlock(blocks[0]!);
    const left = Math.max(80, box.h - tall - GAP * 0.8);
    const shift = (first ? box.y : box.y + left + GAP * 0.8) - Math.min(...places.map((place) => place.box.y));
    return [
      ...places.map((place) => ({ ...place, box: { ...place.box, y: Math.round(place.box.y + shift) } })),
      ...fill(rest, { ...box, y: first ? box.y + tall + GAP * 0.8 : box.y, h: left }, asked, narrow, sizes),
    ];
  }
  const texts = rest.filter(isTextBlock);
  const seen = rest.filter((block): block is TableBlock | DrawnVisual => !isTextBlock(block));
  if (!seen.length) return placeText(texts, box, narrow, sizes);
  if (!texts.length) return placeSeen(seen, box);

  const before = isTextBlock(rest[0]!);
  const listed = texts.some((block) => block.kind === "list" || block.kind === "code");
  const lead = Math.min(narrow ? 18 : 22, 22);
  const short = !listed && textHeight(texts, box.w, lead, BODY) <= lead * BODY * 2.1;
  const wideTable = seen.every(isTable) && seen.some((table) => placeTable(table, { ...box, h: 9_999 }).box.w > box.w * 0.62);
  const stack = asked === "stack" || (asked !== "split" && (narrow || short || wideTable || seen.length > 2));
  if (stack) {
    const most = box.h * (listed ? 0.42 : 0.34);
    const size = sizeFor(texts, { w: box.w, h: most }, narrow ? [20, 18, 16] : [22, 20, 18, 16], BODY);
    const tall = Math.min(most * 1.15, textHeight(texts, box.w, size, BODY)) + 4;
    const gap = 22;
    const other = { ...box, y: before ? box.y + tall + gap : box.y, h: box.h - tall - gap };
    const under = placeSeen(seen, other);
    // A table ends where its rows end, and what is said about it follows there.
    const end = seen.every(isTable) ? Math.max(...under.map((place) => place.box.y + place.box.h)) : other.y + other.h;
    return [text("body", { ...box, y: before ? box.y : end + gap, h: tall }, size, texts, { tone: "secondary" }), ...under];
  }
  const share = textHeight(texts, box.w * 0.36, 22, BODY) > box.h ? 0.44 : 0.36;
  const w = Math.round((box.w - GAP) * share);
  const beside = { ...box, w: box.w - w - GAP, x: before ? box.x + w + GAP : box.x };
  const own = { ...box, w, x: before ? box.x : box.x + beside.w + GAP };
  return [text("body", own, sizeFor(texts, own, SIDE_SIZES, BODY), texts, { valign: "middle" }), ...placeSeen(seen, beside)];
}

function placeText(texts: TextBlock[], box: Box, narrow: boolean, columnSizes: readonly number[]): Place[] {
  if (!texts.length) return [];
  // A few short points are said larger.
  const brief = !narrow && !texts.some((block) => block.kind === "code") && textHeight(texts, Math.min(box.w, 1_000), 32, BODY) <= box.h * 0.4;
  const sizes = narrow ? columnSizes : brief ? [32] : WIDE_SIZES;
  const own = { ...box, w: narrow || texts.some((block) => block.kind === "code") ? box.w : Math.min(box.w, 1_000) };
  const size = sizeFor(texts, own, sizes, BODY);
  const [only] = texts;
  if (!narrow && size < 24 && texts.length === 1 && only!.kind === "list" && only!.items.length > 5) {
    const cut = halfway(only!.items.map((item) => item.level));
    const halves = [only!.items.slice(0, cut), only!.items.slice(cut)].map((items): TextBlock[] => [{ kind: "list", items }]);
    const w = (box.w - GAP) / 2;
    const shared = Math.min(...halves.map((half) => sizeFor(half, { w, h: box.h }, WIDE_SIZES, BODY)));
    return halves.map((half, index) => text("body", { ...box, w, x: box.x + index * (w + GAP) }, shared, half));
  }
  return [text("body", own, size, texts)];
}

/** Where to cut a list in two without parting an item from what is under it. */
function halfway(levels: readonly number[]): number {
  const tops = levels.flatMap((level, index) => (level === 0 && index > 0 ? [index] : []));
  return tops.reduce((best, at) => (Math.abs(at - levels.length / 2) < Math.abs(best - levels.length / 2) ? at : best), tops[0] ?? Math.ceil(levels.length / 2));
}

function placeSeen(seen: ReadonlyArray<TableBlock | DrawnVisual>, box: Box): Place[] {
  return grid(seen.length, box).map((place, index) => {
    const block = seen[index]!;
    return isTable(block) ? placeTable(block, place) : { kind: "visual", box: place, block, cover: false };
  });
}

// ── slides ──────────────────────────────────────────────────────────────────────────────────

const onlyWords = (columns: readonly Column[]): boolean => columns.every((column) => !column.heading && column.blocks.every((block) => block.kind === "paragraph"));

/** How a slide is laid out: as it asks to be, or as what it holds suggests. */
export function layoutOf(slide: Slide, index: number, deck: Pick<Deck, "slides">): SlideLayout {
  if (slide.layout) return slide.layout;
  const blocks = slide.columns.flatMap((column) => column.blocks);
  const drawn = blocks.filter(isDrawn);
  if (slide.title && index === 0 && !slide.columns.some((column) => column.heading) && blocks.every((block) => block.kind === "paragraph" || isDrawn(block)) && drawn.length <= 1) return "title";
  if (slide.title && slide.opening && index > 0) {
    // Some decks give every slide a `#`, which then says nothing about any of them.
    const everywhere = deck.slides.every((other) => other.opening || !other.title);
    if (!blocks.length || (!everywhere && onlyWords(slide.columns))) return "section";
  }
  if (!slide.title && slide.columns.length === 1 && !slide.columns[0]!.heading && blocks.length === 1 && (blocks[0]!.kind === "paragraph" || blocks[0]!.kind === "quote")) return "statement";
  if (slide.columns.filter((column) => column.heading).length >= 2) return "columns";
  if (!blocks.some((block) => !isTextBlock(block))) return "text";
  if (!blocks.some(isTextBlock)) return "visual";
  return "split";
}

/** A title with words under it stands on its last line. How many lines it takes is an estimate, and in a
 *  wider font one more has to go up, where there is room, and not over the words. */
const RISES = { bold: true, valign: "bottom" } as const;

function placeOpening(slide: Slide, deck: Deck): PlacedSlide {
  const blocks = slide.columns.flatMap((column) => column.blocks);
  const picture = blocks.find(isDrawn);
  const said = blocks.filter(isTextBlock);
  const under: TextBlock[] = said.length ? said : deck.subtitle ? line(deck.subtitle) : [];
  const w = picture ? 500 : 1_100;
  const size = [66, 60, 54, 48, 42, 36].find((candidate) => lineCount(raw(slide.title!), w, candidate, true) <= 3) ?? 36;
  const tall = lineCount(raw(slide.title!), w, size, true) * size * 1.12;
  const small = sizeFor(under, { w, h: 150 }, [26, 24, 22, 20, 18], 1.4);
  const lead = under.length ? textHeight(under, w, small, 1.4) + 8 : 0;
  const top = Math.max(150, (SLIDE_HEIGHT - tall - lead - 24) / 2 - 10);
  return {
    layout: "title", onAccent: false,
    places: [
      ...(picture ? [{ kind: "visual" as const, box: { x: 640, y: 0, w: 640, h: SLIDE_HEIGHT }, block: picture, cover: true }] : []),
      ...(deck.logo ? [{ kind: "logo" as const, box: { x: MARGIN, y: TOP + 8, w: 240, h: 44 } }] : []),
      text("title", { x: MARGIN, y: top, w, h: tall }, size, words(slide.title!), { ...RISES, leading: 1.12 }),
      ...(under.length ? [text("body", { x: MARGIN, y: top + tall + 24, w, h: lead }, small, under, { tone: "secondary", leading: 1.4 })] : []),
      ...(deck.author ? [text("footer", { x: MARGIN, y: 636, w, h: 28 }, 18, line(deck.author), { tone: "muted" })] : []),
    ],
  };
}

function placeSection(slide: Slide): PlacedSlide {
  const under = slide.columns.flatMap((column) => column.blocks).filter(isTextBlock);
  const size = [60, 54, 48, 40].find((candidate) => lineCount(raw(slide.title!), 1_000, candidate, true) <= 2) ?? 40;
  const tall = lineCount(raw(slide.title!), 1_000, size, true) * size * 1.14;
  const lead = under.length ? textHeight(under, 900, 24, 1.4) + 8 : 0;
  const top = (SLIDE_HEIGHT - tall - lead) / 2 - 12;
  return {
    layout: "section", onAccent: true,
    places: [
      text("title", { x: MARGIN, y: top, w: 1_000, h: tall }, size, words(slide.title!), { ...RISES, leading: 1.14, tone: "onAccent" }),
      ...(under.length ? [text("body", { x: MARGIN, y: top + tall + 22, w: 900, h: lead }, 24, under, { tone: "onAccentSoft", leading: 1.4 })] : []),
    ],
  };
}

function placeStatement(slide: Slide): PlacedSlide {
  const blocks = slide.columns.flatMap((column) => column.blocks).filter(isTextBlock);
  const quote = blocks.length === 1 && blocks[0]!.kind === "quote" ? blocks[0]! : undefined;
  const said: TextBlock[] = quote ? words(quote.runs) : blocks.length ? blocks : words(slide.title ?? []);
  const box = { w: 1_020, h: 420 };
  const size = sizeFor(said, box, quote ? [44, 40, 36, 32, 28, 24] : [54, 48, 42, 36, 32, 28], 1.25);
  const tall = textHeight(said, box.w, size, 1.25);
  const by = quote?.by ? 46 : 0;
  const top = (SLIDE_HEIGHT - tall - by) / 2 - 10;
  const x = quote ? MARGIN + 32 : MARGIN;
  return {
    layout: "statement", onAccent: false,
    places: [
      ...(quote ? [{ kind: "shape" as const, fill: "accent" as const, box: { x: MARGIN, y: Math.round(top + 6), w: 5, h: Math.round(tall - 8) } }] : []),
      text("body", { x, y: top, w: box.w, h: tall + 6 }, size, said, { bold: !quote, leading: 1.25 }),
      ...(quote?.by ? [text("label", { x, y: top + tall + 20, w: box.w, h: 30 }, 20, line(quote.by), { tone: "muted" })] : []),
    ],
  };
}

function placeFull(slide: Slide, picture: DrawnVisual): PlacedSlide {
  const under = slide.columns.flatMap((column) => column.blocks).filter(isTextBlock);
  const size = 40;
  const tall = slide.title ? lineCount(raw(slide.title), 1_040, size, true) * size * 1.15 : 0;
  const lead = under.length ? textHeight(under, 940, 22, 1.4) + 10 : 0;
  const all = tall + lead;
  const top = SLIDE_HEIGHT - 56 - all;
  return {
    layout: "full", onAccent: false,
    places: [
      { kind: "visual", box: { x: 0, y: 0, w: SLIDE_WIDTH, h: SLIDE_HEIGHT }, block: picture, cover: picture.kind === "image" || picture.kind === "video" },
      ...(all ? [{ kind: "shape" as const, fill: "shade" as const, box: { x: 0, y: Math.round(top - 90), w: SLIDE_WIDTH, h: Math.round(SLIDE_HEIGHT - top + 90) } }] : []),
      ...(slide.title ? [text("title", { x: MARGIN, y: top, w: 1_040, h: tall }, size, words(slide.title), { ...RISES, leading: 1.15, tone: "onPicture" })] : []),
      ...(under.length ? [text("body", { x: MARGIN, y: top + tall + 8, w: 940, h: lead }, 22, under, { tone: "onPicture", leading: 1.4 })] : []),
    ],
  };
}

export function placeSlide(slide: Slide, index: number, deck: Deck): PlacedSlide {
  const layout = layoutOf(slide, index, deck);
  const blocks = slide.columns.flatMap((column) => column.blocks);
  if (slide.title && layout === "title") return placeOpening(slide, deck);
  if (slide.title && layout === "section") return placeSection(slide);
  const [only] = blocks;
  if (blocks.length === 1 && only!.kind === "html" && !slide.title) return { layout: "full", onAccent: false, places: [{ kind: "visual", box: { x: 0, y: 0, w: SLIDE_WIDTH, h: SLIDE_HEIGHT }, block: only!, cover: true }] };
  const picture = blocks.find(isDrawn);
  if (layout === "full" && picture) return placeFull(slide, picture);
  if (layout === "statement" && (blocks.some(isTextBlock) || slide.title)) return placeStatement(slide);

  const places: Place[] = [];
  let y = TOP;
  if (slide.title) {
    const w = SLIDE_WIDTH - MARGIN * 2;
    const size = [38, 34, 30, 26].find((candidate) => lineCount(raw(slide.title!), w, candidate, true) <= (candidate > 30 ? 1 : 2)) ?? 26;
    const tall = lineCount(raw(slide.title), w, size, true) * size * 1.2;
    places.push(text("title", { x: MARGIN, y, w, h: tall + 4 }, size, words(slide.title), { bold: true, leading: 1.2 }));
    y += tall + 30;
  }
  const box: Box = { x: MARGIN, y, w: SLIDE_WIDTH - MARGIN * 2, h: BOTTOM - y };
  const headed = slide.columns.filter((column) => column.heading);
  if (headed.length >= 2 || layout === "columns") {
    const loose = slide.columns.filter((column) => !column.heading).flatMap((column) => column.blocks);
    if (loose.length) {
      const texts = loose.filter(isTextBlock);
      const size = 22;
      const tall = texts.length ? textHeight(texts, box.w, size, BODY) : 0;
      if (texts.length) places.push(text("body", { ...box, h: tall + 4 }, size, texts, { tone: "secondary" }));
      box.y += tall + 24;
      box.h -= tall + 24;
    }
    const columns = headed.length ? headed : slide.columns;
    const across = columns.length <= 4 ? columns.length : Math.ceil(columns.length / 2);
    const down = Math.ceil(columns.length / across);
    const w = (box.w - (across - 1) * GAP) / across;
    const h = (box.h - (down - 1) * GAP * 0.7) / down;
    // One size for all of them: side by side, a larger one would read as the more important.
    const body = columnSizes(across);
    const headSize = across <= 2 ? 30 : across === 3 ? 25 : 22;
    const heads = Math.max(0, ...columns.map((column) => (column.heading ? lineCount(raw(column.heading), w, headSize, true) * headSize * 1.3 : 0)));
    const room = { w, h: h - heads - 28 };
    const brief = across <= 2 && columns.every(({ blocks: own }) => own.length > 0 && own.every(isTextBlock) && textHeight(own, room.w, 30, BODY) <= room.h * 0.4);
    const shared = Math.min(...columns.map(({ blocks: own }) => (own.length && own.every(isTextBlock) ? sizeFor(own, room, body, BODY) : body[0]!)));
    columns.forEach((column, at) => {
      const x = box.x + (at % across) * (w + GAP);
      const top = box.y + Math.floor(at / across) * (h + GAP * 0.7);
      places.push({ kind: "shape", fill: "grid", box: { x: Math.round(x), y: Math.round(top), w: Math.round(w), h: 2 } });
      if (column.heading) places.push(text("heading", { x, y: top + 16, w, h: heads + 2 }, headSize, words(column.heading), { bold: true, leading: 1.3 }));
      places.push(...fill(column.blocks, { x, y: top + 16 + heads + 12, ...room }, slide.layout, true, brief ? [30] : body.filter((size) => size <= shared)));
    });
  } else {
    const [column] = headed;
    if (column?.heading) {
      places.push(text("heading", { ...box, h: 34 }, 24, words(column.heading), { bold: true, leading: 1.3, tone: "secondary" }));
      box.y += 46;
      box.h -= 46;
    }
    places.push(...fill(blocks, box, slide.layout, false));
  }
  if (deck.footer) places.push(text("footer", { x: MARGIN, y: 676, w: 900, h: 22 }, 14, line(deck.footer), { tone: "muted" }));
  if (deck.numbers) places.push(text("number", { x: SLIDE_WIDTH - MARGIN - 80, y: 676, w: 80, h: 22 }, 14, line(String(index + 1)), { tone: "muted", align: "right" }));
  return { layout, onAccent: false, places };
}

/** Advice the pictures cannot give: what makes a slide hard to follow in the time it is up. */
export function slideAdvice(slide: Slide, count: number): string[] {
  const items = slide.columns.flatMap((column) => column.blocks).flatMap((block) => (block.kind === "list" ? block.items : []));
  const cells = slide.columns.flatMap((column) => column.blocks).filter(isTable).map((table) => table.rows.length);
  return [
    ...(count > 90 && !cells.length ? [`has ${count} words, more than people read while listening. Keep the point and move the rest to \`Notes:\`, or make it two slides.`] : []),
    ...(items.length > 8 ? [`lists ${items.length} points. Past six or so none stands out: group them under \`###\` headings, or split the slide.`] : []),
    ...(cells.some((rows) => rows > 10) ? [`has a table of ${Math.max(...cells)} rows. Show the few that matter, or draw them as a chart.`] : []),
  ];
}

export const describeSlide = (slide: Slide, index: number): string => `Slide ${index + 1} (${plain(slide.title) || slide.name})`;
