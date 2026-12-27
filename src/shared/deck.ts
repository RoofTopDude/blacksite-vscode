/**
 * A presentation, as it is written: one Markdown file, `*.deck.md`.
 *
 * Markdown because every model writes it well, a person can read and change it, and git shows what
 * changed. Slides are separated by `---`. What a slide holds decides how it is laid out
 * (deck-layout.ts); a comment can say otherwise. Pictures of data are the same fences the chat
 * draws: `chart`, `diagram`, `mermaid`; and there are three more, `stats`, `video` and `html`.
 */

/** A stretch of text with one look. */
export interface Run { text: string; bold?: boolean; italic?: boolean; code?: boolean; strike?: boolean; link?: string }

export interface ListItem { level: number; runs: Run[]; ordinal?: number }
export type TextBlock =
  | { kind: "paragraph"; runs: Run[] }
  | { kind: "list"; items: ListItem[] }
  | { kind: "quote"; runs: Run[]; by?: string }
  | { kind: "code"; text: string; language?: string };

export type Align = "left" | "center" | "right";
export interface TableBlock { kind: "table"; align: Align[]; header: Run[][]; rows: Run[][][] }
export interface Stat { value: string; label: string; note?: string }
export interface StatsBlock { kind: "stats"; stats: Stat[] }
export interface DrawnBlock { kind: "chart" | "diagram"; source: string }
export interface ImageBlock { kind: "image"; file: string; alt: string }
export interface VideoBlock {
  kind: "video";
  /** A video of the project, or the source of a scene (.ts, .js, .tsx, .jsx) to draw one from. */
  file?: string;
  /** A video or scene in the project's library. */
  library?: string;
  from?: string;
  to?: string;
  /** Only this shot of a scene. */
  shot?: string;
  sound: boolean;
  loop: boolean;
  alt: string;
}
export interface HtmlBlock { kind: "html"; html: string }
export type VisualBlock = StatsBlock | TableBlock | DrawnBlock | ImageBlock | VideoBlock | HtmlBlock;
export type Block = TextBlock | VisualBlock;

/** The part of a slide under one `###` heading, or all of it. */
export interface Column { heading?: Run[]; blocks: Block[] }

export const SLIDE_LAYOUTS = ["title", "section", "statement", "text", "split", "stack", "visual", "full", "columns"] as const;
export type SlideLayout = (typeof SLIDE_LAYOUTS)[number];

export interface Slide {
  /** What it is called in lists and findings: its title, or its first words. */
  name: string;
  title?: Run[];
  /** The title is a `#` heading: this opens the deck or a part of it. */
  opening: boolean;
  columns: Column[];
  notes: string;
  layout?: SlideLayout;
  /** How long it is shown when the deck plays by itself. */
  seconds?: number;
  background?: string;
  /** The line of the file it begins on, from 1. */
  line: number;
}

export interface Deck {
  title: string;
  subtitle?: string;
  author?: string;
  theme: "light" | "dark";
  accent?: string;
  background?: string;
  font?: string;
  headingFont?: string;
  logo?: string;
  footer?: string;
  numbers: boolean;
  slides: Slide[];
}

export type DeckParse = { ok: true; deck: Deck; warnings: string[] } | { ok: false; error: string };

export const MAX_SLIDES = 80;
export const MAX_DECK_CHARS = 1_000_000;

// ── text ────────────────────────────────────────────────────────────────────────────────────

const INLINE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|!\[([^\]]*)\]\(([^)\s]+)[^)]*\)|\[([^\]]+)\]\(([^)\s]+)[^)]*\)|(\*\*|__)(?=\S)([\s\S]*?\S)\7|(\*|_)(?=\S)([\s\S]*?\S)\9(?![\w*])|~~(?=\S)([\s\S]*?\S)~~|\\([\\`*_{}[\]()#+\-.!|~<>])|<br\s*\/?>/g;

/** Bold, italic, code, links and line breaks. */
export function readRuns(text: string, look: Omit<Run, "text"> = {}): Run[] {
  const runs: Run[] = [];
  const add = (part: string, more: Omit<Run, "text"> = {}): void => { if (part) runs.push({ text: part, ...look, ...more }); };
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    const [whole, , code, , , words, href, , bold, mark, italic, strike, escaped] = match;
    // `snake_case_names` are not italic.
    if (mark === "_" && /\w/.test(text[match.index - 1] ?? "")) continue;
    if (match.index < at) continue;
    add(text.slice(at, match.index));
    at = match.index + whole.length;
    if (code !== undefined) add(code.trim(), { code: true });
    else if (words !== undefined) runs.push(...readRuns(words, { ...look, link: href! }));
    else if (bold !== undefined) runs.push(...readRuns(bold, { ...look, bold: true }));
    else if (italic !== undefined) runs.push(...readRuns(italic, { ...look, italic: true }));
    else if (strike !== undefined) runs.push(...readRuns(strike, { ...look, strike: true }));
    else if (escaped !== undefined) add(escaped);
    else if (whole.startsWith("<br")) add("\n");
  }
  add(text.slice(at));
  return runs;
}

export const plain = (runs: readonly Run[] | undefined): string => (runs ?? []).map((run) => run.text).join("").replace(/\s+/g, " ").trim();

// ── fields ──────────────────────────────────────────────────────────────────────────────────

const unquote = (value: string): string => value.trim().replace(/^(["'])([\s\S]*)\1$/, "$2");

/** `key: value` lines or a JSON object. A line on its own is the `first` field. */
function readFields(text: string, first: string): Record<string, string> {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      return Object.fromEntries(Object.entries(JSON.parse(trimmed) as Record<string, unknown>).map(([key, value]) => [key.toLowerCase(), String(value)]));
    } catch { /* read as lines */ }
  }
  const fields: Record<string, string> = {};
  for (const line of trimmed.split("\n")) {
    const pair = /^\s*([a-z][\w-]*)\s*:\s+(.*)$/i.exec(line) ?? /^\s*([a-z][\w-]*):$/i.exec(line);
    if (pair) fields[pair[1]!.toLowerCase()] = unquote(pair[2] ?? "");
    else if (line.trim() && fields[first] === undefined) fields[first] = unquote(line);
  }
  return fields;
}

const isOff = (value: string | undefined): boolean => /^(false|no|off|none|0)$/i.test(value ?? "");
const VIDEO_FILE = /\.(mp4|m4v|mov|webm|mkv)(?:#.*)?$/i;

function readVideo(text: string): VideoBlock | string {
  const fields = readFields(text, "file");
  const file = fields["file"] ?? fields["path"] ?? fields["src"] ?? fields["scene"];
  const library = fields["library"] ?? (file?.startsWith("library/") ? file.slice("library/".length) : undefined);
  if (!file && !library) return "A `video` block needs `file:` (a video, or the source of a scene) or `library:` (the name of something kept there).";
  const [from, to] = fields["range"]?.split(/\s*(?:-|–|to)\s*/) ?? [];
  return {
    kind: "video", ...(library ? { library } : { file: file! }),
    ...((fields["from"] ?? fields["start"] ?? from) ? { from: fields["from"] ?? fields["start"] ?? from } : {}),
    ...((fields["to"] ?? fields["end"] ?? to) ? { to: fields["to"] ?? fields["end"] ?? to } : {}),
    ...(fields["shot"] ? { shot: fields["shot"] } : {}),
    sound: !isOff(fields["sound"]) && !/^(true|yes)$/i.test(fields["mute"] ?? ""),
    loop: fields["loop"] !== undefined && !isOff(fields["loop"]),
    alt: fields["alt"] ?? fields["caption"] ?? "",
  };
}

function readStats(text: string): Stat[] | string {
  let stats: Stat[] = [];
  if (/^\s*[[{]/.test(text)) {
    try {
      const parsed = JSON.parse(text) as unknown;
      const list = Array.isArray(parsed) ? parsed : ((parsed as { stats?: unknown }).stats ?? [parsed]) as unknown[];
      stats = (list as Array<Record<string, unknown>>).map((item) => ({ value: String(item["value"] ?? ""), label: String(item["label"] ?? ""), ...(item["note"] ?? item["delta"] ? { note: String(item["note"] ?? item["delta"]) } : {}) }));
    } catch (error) { return `The \`stats\` block is not valid JSON: ${error instanceof Error ? error.message : String(error)}`; }
  } else {
    stats = text.split("\n").filter((line) => line.trim()).map((line) => {
      const [value = "", label = "", note] = line.replace(/^\s*[-*]\s+/, "").split(/\s*\|\s*/).filter((part, index) => index > 0 || part).map((part) => part.trim());
      return { value, label, ...(note ? { note } : {}) };
    });
  }
  stats = stats.filter((stat) => stat.value);
  if (!stats.length) return "A `stats` block needs a line for each number: `99.95% | Uptime | up 0.2 points`.";
  return stats;
}

// ── blocks ──────────────────────────────────────────────────────────────────────────────────

const splitRow = (line: string): string[] => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
const RULE_ROW = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const LIST_ITEM = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/;
const NUMBER_LIKE = /^[~≈<>≤≥+\-−]?\s*[$€£¥]?\s*[+\-−]?\d[\d,.\s]*\s*(?:%|[a-zµ]{1,4}|×|x)?$/i;

function alignsOf(rule: string, header: readonly string[], rows: readonly string[][]): Align[] {
  return splitRow(rule).map((cell, index) => {
    if (/^:-+:$/.test(cell)) return "center";
    if (/-:$/.test(cell)) return "right";
    if (/^:-/.test(cell)) return "left";
    // Numbers line up on the right unless the author said otherwise.
    const values = rows.map((row) => row[index] ?? "").filter(Boolean);
    return index > 0 && values.length > 0 && values.every((value) => NUMBER_LIKE.test(value.replace(/[*`]/g, ""))) ? "right" : "left";
  }).slice(0, header.length);
}

interface Lines { lines: string[]; from: number }

/** What a stretch of a slide holds. Problems are pushed as sentences. */
function readBlocks({ lines, from }: Lines, problems: string[]): Block[] {
  const blocks: Block[] = [];
  const paragraph: string[] = [];
  const flush = (): void => {
    if (!paragraph.length) return;
    blocks.push({ kind: "paragraph", runs: readRuns(paragraph.join(" ").trim()) });
    paragraph.length = 0;
  };
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    const fence = /^\s*(`{3,}|~{3,})\s*([\w-]*)[^`]*$/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      const opened = from + at;
      for (at++; at < lines.length && !new RegExp(`^\\s*${fence[1]![0] === "`" ? "`" : "~"}{${fence[1]!.length},}\\s*$`).test(lines[at]!); at++) body.push(lines[at]!);
      const text = body.join("\n");
      const language = fence[2]!.toLowerCase();
      const problem = (said: string): void => { problems.push(`Line ${opened}: ${said}`); };
      switch (language) {
        case "chart": blocks.push({ kind: "chart", source: text }); break;
        case "diagram": case "mermaid": blocks.push({ kind: "diagram", source: text }); break;
        case "stats": case "kpi": case "metrics": { const stats = readStats(text); if (typeof stats === "string") problem(stats); else blocks.push({ kind: "stats", stats }); break; }
        case "video": case "clip": { const video = readVideo(text); if (typeof video === "string") problem(video); else blocks.push(video); break; }
        case "html": blocks.push({ kind: "html", html: text }); break;
        case "notes": problems.push(`Line ${opened}: Speaker notes go after a line that says \`Notes:\`, not in a fence.`); break;
        default: blocks.push({ kind: "code", text, ...(language ? { language } : {}) });
      }
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    const picture = /^\s*!\[([^\]]*)\]\(<?([^)>\s]+)>?(?:\s+"[^"]*")?\)\s*$/.exec(line);
    if (picture) {
      flush();
      const [, alt, file] = picture;
      if (VIDEO_FILE.test(file!)) blocks.push({ kind: "video", file: file!, sound: true, loop: false, alt: alt! });
      else blocks.push({ kind: "image", file: file!, alt: alt! });
      continue;
    }
    if (line.includes("|") && RULE_ROW.test(lines[at + 1] ?? "") && splitRow(line).length === splitRow(lines[at + 1]!).length) {
      flush();
      const header = splitRow(line);
      const rule = lines[at + 1]!;
      const rows: string[][] = [];
      for (at += 2; at < lines.length && lines[at]!.includes("|") && lines[at]!.trim(); at++) rows.push(splitRow(lines[at]!));
      at--;
      blocks.push({ kind: "table", align: alignsOf(rule, header, rows), header: header.map((cell) => readRuns(cell)), rows: rows.map((row) => header.map((_, index) => readRuns(row[index] ?? ""))) });
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const said: string[] = [];
      for (; at < lines.length && /^\s*>/.test(lines[at]!); at++) said.push(lines[at]!.replace(/^\s*>\s?/, ""));
      at--;
      const by = /^\s*(?:—|–|--|-)\s*(.+)$/.exec(said.at(-1) ?? "")?.[1];
      blocks.push({ kind: "quote", runs: readRuns((by ? said.slice(0, -1) : said).join(" ").trim()), ...(by ? { by } : {}) });
      continue;
    }
    if (LIST_ITEM.test(line)) {
      flush();
      const items: Array<{ indent: number; text: string; ordinal?: number }> = [];
      for (; at < lines.length; at++) {
        const item = LIST_ITEM.exec(lines[at]!);
        if (item) items.push({ indent: item[1]!.replace(/\t/g, "  ").length, text: item[4]!, ...(item[3] ? { ordinal: Number(item[3]) } : {}) });
        else if (lines[at]!.trim() && /^\s{2,}/.test(lines[at]!)) items.at(-1)!.text += ` ${lines[at]!.trim()}`;
        else if (!lines[at]!.trim() && LIST_ITEM.test(lines[at + 1] ?? "")) continue;
        else break;
      }
      at--;
      const indents = [...new Set(items.map((item) => item.indent))].sort((a, b) => a - b);
      blocks.push({ kind: "list", items: items.map(({ indent, text, ordinal }) => ({ level: Math.min(2, indents.indexOf(indent)), runs: readRuns(text.replace(/^\[[ x]\]\s+/i, "")), ...(ordinal === undefined ? {} : { ordinal }) })) });
      continue;
    }
    // Two spaces at the end of a line are a line break.
    paragraph.push(/ {2,}$/.test(line) ? `${line.trim()}<br>` : line.trim());
  }
  flush();
  return blocks;
}

// ── slides ──────────────────────────────────────────────────────────────────────────────────

/** Which lines are inside a fence, where `---` and `#` mean nothing. */
function fenced(lines: readonly string[]): boolean[] {
  let mark: string | undefined;
  return lines.map((line) => {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (!mark) { mark = fence; return !!fence; }
    if (fence && fence[0] === mark[0] && fence.length >= mark.length && /^\s*[`~]+\s*$/.test(line)) mark = undefined;
    return true;
  });
}

const NOTES = /^\s*(?:\*\*)?(?:speaker\s+)?notes?(?:\*\*)?\s*:(?:\*\*)?\s*(.*)$/i;
const NOTE_COMMENT = /<!--\s*(?:speaker\s+)?notes?\s*:?\s*([\s\S]*?)-->/gi;
const isLayout = (value: string): value is SlideLayout => (SLIDE_LAYOUTS as readonly string[]).includes(value);

function readSlide(text: string, line: number, index: number, warnings: string[]): Slide {
  const about = `Slide ${index + 1}`;
  const notes: string[] = [];
  const fields: Record<string, string> = {};
  // Comments keep their line breaks, so later line numbers stay right.
  const kept = text
    .replace(NOTE_COMMENT, (whole, said: string) => { notes.push(said.trim()); return whole.replace(/[^\n]/g, ""); })
    .replace(/<!--([\s\S]*?)-->/g, (whole, said: string) => {
      Object.assign(fields, readFields(said.trim().replace(/,\s*(?=[a-z][\w-]*\s*:)/gi, "\n"), "layout"));
      return whole.replace(/[^\n]/g, "");
    });
  let lines = kept.split("\n");
  let inside = fenced(lines);
  const said = lines.findIndex((candidate, at) => !inside[at] && NOTES.test(candidate));
  if (said >= 0) {
    notes.unshift([NOTES.exec(lines[said]!)![1]!, ...lines.slice(said + 1)].join("\n").trim());
    lines = lines.slice(0, said);
    inside = inside.slice(0, said);
  }

  let title: Run[] | undefined;
  let opening = false;
  const heads = lines.findIndex((candidate, at) => !inside[at] && /^#{1,2}\s+\S/.test(candidate));
  if (heads >= 0) {
    const [, marks, words] = /^(#+)\s+(.*?)\s*#*$/.exec(lines[heads]!)!;
    title = readRuns(words!);
    opening = marks!.length === 1;
    lines[heads] = "";
  }

  const columns: Column[] = [];
  let start = 0;
  let heading: Run[] | undefined;
  const problems: string[] = [];
  const close = (end: number): void => {
    const blocks = readBlocks({ lines: lines.slice(start, end), from: line + start }, problems);
    if (heading || blocks.length) columns.push({ ...(heading ? { heading } : {}), blocks });
  };
  lines.forEach((candidate, at) => {
    const under = inside[at] ? null : /^#{1,6}\s+(.*?)\s*#*$/.exec(candidate);
    if (!under) return;
    close(at);
    heading = readRuns(under[1]!);
    start = at + 1;
  });
  close(lines.length);
  warnings.push(...problems.map((problem) => `${about}: ${problem}`));

  const layout = fields["layout"]?.toLowerCase();
  if (layout && !isLayout(layout)) warnings.push(`${about}: there is no layout called "${layout}". There are: ${SLIDE_LAYOUTS.join(", ")}.`);
  const seconds = Number(fields["seconds"]);
  const first = columns[0]?.blocks[0];
  const name = plain(title) || plain(columns[0]?.heading) || (first && "runs" in first ? plain(first.runs) : "") || about;
  return {
    name: name.length > 60 ? `${name.slice(0, 59)}…` : name, ...(title ? { title } : {}), opening, columns, notes: notes.filter(Boolean).join("\n\n"), line,
    ...(layout && isLayout(layout) ? { layout } : {}), ...(seconds > 0 ? { seconds: Math.min(600, seconds) } : {}), ...(fields["background"] ? { background: fields["background"] } : {}),
  };
}

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const KNOWN = ["title", "subtitle", "author", "date", "theme", "accent", "background", "font", "headingfont", "heading-font", "logo", "footer", "numbers", "layout", "aspect"];

/** A colour as six digits, or undefined with a warning. */
function colour(fields: Record<string, string>, field: string, warnings: string[]): string | undefined {
  const given = fields[field];
  if (!given) return undefined;
  const value = given.startsWith("#") ? given : `#${given}`;
  if (!HEX.test(value)) { warnings.push(`\`${field}: ${given}\` is not a colour written like #2a78d6, so it was left out.`); return undefined; }
  return value.length === 4 ? `#${[...value.slice(1)].map((digit) => digit + digit).join("")}` : value.toLowerCase();
}

export function parseDeck(source: string): DeckParse {
  if (source.length > MAX_DECK_CHARS) return { ok: false, error: `The deck is ${source.length.toLocaleString("en-US")} characters. Keep data in files (\`"file": "results.csv"\`) and pictures as paths.` };
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const warnings: string[] = [];
  let lines = text.split("\n");
  let offset = 1;
  let fields: Record<string, string> = {};
  const opened = lines.findIndex((line) => line.trim());
  if (opened >= 0 && lines[opened]!.trim() === "---") {
    const end = lines.findIndex((line, at) => at > opened && line.trim() === "---");
    const inside = end > 0 ? lines.slice(opened + 1, end) : [];
    if (end > 0 && inside.some((line) => /^[a-z][\w-]*\s*:/i.test(line)) && !inside.some((line) => /^#{1,6}\s/.test(line))) {
      fields = readFields(inside.filter((line) => !/^\s*#/.test(line)).join("\n"), "title");
      lines = lines.slice(end + 1);
      offset = end + 2;
    }
  }
  const inside = fenced(lines);
  let cuts = lines.flatMap((line, at) => (!inside[at] && /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line) ? [at] : []));
  const headings = lines.flatMap((line, at) => (!inside[at] && /^#{1,2}\s+\S/.test(line) ? [at] : []));
  const byHeading = !cuts.length && headings.length > 1;
  if (byHeading) {
    warnings.push("Slides are separated by a line that says `---`. There were none, so every `#` and `##` heading began one.");
    cuts = headings.slice(1);
  }
  const slides: Slide[] = [];
  let from = 0;
  for (const cut of [...cuts, lines.length]) {
    const part = lines.slice(from, cut).join("\n");
    if (part.trim()) slides.push(readSlide(part, offset + from, slides.length, warnings));
    from = byHeading ? cut : cut + 1;
  }
  if (!slides.length) return { ok: false, error: "There are no slides. Write one under a `## Title`, and separate them with a line that says `---`." };
  if (slides.length > MAX_SLIDES) return { ok: false, error: `The deck has ${slides.length} slides; one file holds at most ${MAX_SLIDES}.` };

  for (const field of Object.keys(fields)) if (!KNOWN.includes(field)) warnings.push(`\`${field}\` at the top of the file is not something a deck has. It takes: title, subtitle, author, theme, accent, background, font, headingFont, logo, footer, numbers.`);
  const accent = colour(fields, "accent", warnings);
  const background = colour(fields, "background", warnings);
  const theme = fields["theme"]?.toLowerCase();
  if (theme && theme !== "light" && theme !== "dark") warnings.push(`\`theme: ${theme}\` is not one of light and dark. Set colours with \`accent\` and \`background\`.`);
  const headingFont = fields["headingfont"] ?? fields["heading-font"];
  const by = [fields["author"], fields["date"]].filter(Boolean).join(" · ");
  return {
    ok: true, warnings,
    deck: {
      title: fields["title"] || plain(slides[0]!.title) || "Presentation",
      ...(fields["subtitle"] ? { subtitle: fields["subtitle"] } : {}), ...(by ? { author: by } : {}),
      theme: background ? (isDark(background) ? "dark" : "light") : theme === "dark" ? "dark" : "light",
      ...(accent ? { accent } : {}), ...(background ? { background } : {}),
      ...(fields["font"] ? { font: fields["font"] } : {}), ...(headingFont ? { headingFont } : {}),
      ...(fields["logo"] ? { logo: fields["logo"] } : {}), ...(fields["footer"] ? { footer: fields["footer"] } : {}),
      numbers: !isOff(fields["numbers"]),
      slides,
    },
  };
}

function isDark(hex: string): boolean {
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  return r! * 0.299 + g! * 0.587 + b! * 0.114 < 128;
}

export const isTextBlock = (block: Block): block is TextBlock => block.kind === "paragraph" || block.kind === "list" || block.kind === "quote" || block.kind === "code";

/** The words a slide asks people to read, without what is inside its pictures. */
export function slideWords(slide: Slide): number {
  const said = [plain(slide.title), ...slide.columns.flatMap((column) => [plain(column.heading), ...column.blocks.flatMap((block) => {
    switch (block.kind) {
      case "paragraph": case "quote": return [plain(block.runs)];
      case "list": return block.items.map((item) => plain(item.runs));
      case "table": return [...block.header, ...block.rows.flat()].map((cell) => plain(cell));
      case "stats": return block.stats.flatMap((stat) => [stat.value, stat.label, stat.note ?? ""]);
      default: return [];
    }
  })])];
  return said.join(" ").split(/\s+/).filter(Boolean).length;
}
