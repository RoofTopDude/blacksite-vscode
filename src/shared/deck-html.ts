/** The slides of a presentation as HTML: one absolutely placed page of 1280 by 720 for each. */
import { ITEM_GAP, LIST_INDENT, BLOCK_GAP, SLIDE_HEIGHT, SLIDE_WIDTH, type Box, type PlacedSlide, type TextPlace, type Tone, type VisualPlace } from "./deck-layout.js";
import type { Block, Deck, Run, TextBlock } from "./deck.js";
import { CATEGORICAL, contrast, INK, mix, readableInk, type DiagramInk, type DiagramTheme } from "./diagram-theme.js";

export interface DeckTheme {
  mode: DiagramTheme;
  ink: DiagramInk;
  accent: string;
  /** What is written on the accent colour. */
  onAccent: string;
  font: string;
  headingFont: string;
}

const SANS = `"Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif`;
export const MONO = `"Cascadia Code", Consolas, Menlo, monospace`;
/** A font's name goes into a style sheet, so only a name may be in it. */
const fontName = (name: string): string => name.replace(/[^\p{L}\p{N} _-]/gu, "").trim();

export function deckTheme(deck: Pick<Deck, "theme" | "accent" | "background" | "font" | "headingFont">, background = deck.background): DeckTheme {
  const mode: DiagramTheme = background ? (contrast(background, "#ffffff") > contrast(background, "#000000") ? "dark" : "light") : deck.theme;
  const base = mode === "dark" ? { ...INK.dark, surface: "#101114", grid: "#2a2b31" } : INK.light;
  const surface = background ?? base.surface;
  const ink: DiagramInk = background ? { surface, text: base.text, secondary: mix(base.text, surface, 0.82), muted: mix(base.text, surface, 0.62), grid: mix(base.text, surface, 0.14), axis: mix(base.text, surface, 0.4) } : base;
  const accent = deck.accent ?? CATEGORICAL[mode][0]!;
  const font = deck.font ? `"${fontName(deck.font)}", ${SANS}` : SANS;
  return { mode, ink, accent, onAccent: readableInk(accent), font, headingFont: deck.headingFont ? `"${fontName(deck.headingFont)}", ${SANS}` : font };
}

export const toneColour = (theme: DeckTheme, tone: Tone): string => {
  switch (tone) {
    case "ink": return theme.ink.text;
    case "secondary": return theme.ink.secondary;
    case "muted": return theme.ink.muted;
    // An accent too close to the page for words is still right for a rule or a bar.
    case "accent": return contrast(theme.accent, theme.ink.surface) >= 4 ? theme.accent : theme.ink.text;
    case "onAccent": return theme.onAccent;
    case "onAccentSoft": return mix(theme.onAccent, theme.accent, 0.86);
    case "onPicture": return "#ffffff";
  }
};

/** Something on a slide that has been drawn or loaded. */
export type PreparedVisual =
  | { kind: "svg"; svg: string }
  | { kind: "image"; src: string; alt: string }
  | { kind: "video"; src: string; poster: string; seconds: number; sound: boolean; loop: boolean; alt: string }
  | { kind: "html"; html: string }
  | { kind: "missing"; why: string };

export interface ReadySlide {
  name: string;
  placed: PlacedSlide;
  visuals: ReadonlyMap<Block, PreparedVisual>;
  notes: string;
  /** How long it is up when the deck plays by itself. */
  seconds: number;
  theme: DeckTheme;
}

export interface ReadyDeck { title: string; theme: DeckTheme; slides: ReadySlide[]; logo?: string }

export const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const runHtml = (run: Run): string => {
  let html = escapeHtml(run.text).replace(/\n/g, "<br>");
  if (run.code) html = `<code>${html}</code>`;
  if (run.bold) html = `<b>${html}</b>`;
  if (run.italic) html = `<i>${html}</i>`;
  if (run.strike) html = `<s>${html}</s>`;
  return run.link && /^(https?:|mailto:|#)/i.test(run.link) ? `<a href="${escapeHtml(run.link)}">${html}</a>` : html;
};
const runsHtml = (runs: readonly Run[]): string => runs.map(runHtml).join("");

function blockHtml(block: TextBlock): string {
  switch (block.kind) {
    case "paragraph": return `<p>${runsHtml(block.runs)}</p>`;
    case "quote": return `<blockquote>${runsHtml(block.runs)}${block.by ? `<cite>${escapeHtml(block.by)}</cite>` : ""}</blockquote>`;
    case "code": return `<pre>${escapeHtml(block.text)}</pre>`;
    case "list": return `<ul>${block.items.map((item) => `<li class="l${item.level}"><span class="mark${item.ordinal === undefined ? "" : " n"}">${item.ordinal === undefined ? (item.level ? "–" : "•") : `${item.ordinal}.`}</span>${runsHtml(item.runs)}</li>`).join("")}</ul>`;
  }
}

const place = ({ x, y, w, h }: Box): string => `left:${x}px;top:${y}px;width:${w}px;height:${h}px`;

function textHtml(at: TextPlace, theme: DeckTheme): string {
  const tag = at.role === "title" ? "h1" : "div";
  const colour = toneColour(theme, at.tone);
  const inside = at.role === "title" ? at.blocks.map((block) => ("runs" in block ? runsHtml(block.runs) : "")).join(" ") : at.blocks.map(blockHtml).join("");
  const style = [place(at.box), `font-size:${at.size}px`, `line-height:${at.leading}`, `color:${colour}`, ...(at.bold ? ["font-weight:600"] : []), ...(at.align !== "left" ? [`text-align:${at.align}`] : []), ...(at.valign !== "top" ? [`justify-content:${at.valign === "middle" ? "center" : "flex-end"}`] : [])];
  return `<div class="t ${at.role}" style="${style.join(";")}"><${tag}>${inside}</${tag}></div>`;
}

function visualHtml({ box, block, cover }: VisualPlace, ready: ReadySlide, live: boolean): string {
  const visual = ready.visuals.get(block) ?? { kind: "missing", why: "This was not prepared." };
  const style = place(box);
  const whole = box.w === SLIDE_WIDTH || (box.x + box.w === SLIDE_WIDTH && box.h === SLIDE_HEIGHT);
  const picture = `class="p${whole ? "" : " r"}" style="object-fit:${cover ? "cover" : "contain"}"`;
  switch (visual.kind) {
    case "svg": return `<div class="v svg" data-kind="${block.kind}" style="${style}">${visual.svg}</div>`;
    case "image": return `<div class="v" data-kind="image" style="${style}"><img ${picture} src="${escapeHtml(visual.src)}" alt="${escapeHtml(visual.alt)}"></div>`;
    case "video": return live
      ? `<div class="v" data-kind="video" style="${style}"><video ${picture} src="${escapeHtml(visual.src)}" poster="${visual.poster}" preload="auto" playsinline muted${visual.loop ? " loop" : ""}${visual.sound ? " data-sound" : ""} data-seconds="${visual.seconds}" aria-label="${escapeHtml(visual.alt)}"></video></div>`
      : `<div class="v" data-kind="video" style="${style}"><img ${picture} src="${visual.poster}" alt="${escapeHtml(visual.alt)}"></div>`;
    // A tree of its own keeps its styles off the other slides, and theirs off it.
    case "html": return `<div class="v free" data-kind="html" style="${style}"><template shadowrootmode="open"><style>:host{color:${ready.theme.ink.text};font:20px/1.4 ${ready.theme.font};--ink:${ready.theme.ink.text};--secondary:${ready.theme.ink.secondary};--muted:${ready.theme.ink.muted};--surface:${ready.theme.ink.surface};--grid:${ready.theme.ink.grid};--accent:${ready.theme.accent};--on-accent:${ready.theme.onAccent}}*{box-sizing:border-box}</style>${visual.html}</template></div>`;
    case "missing": return `<div class="v missing" data-kind="missing" style="${style}"><span>${escapeHtml(visual.why)}</span></div>`;
  }
}

/** One slide. `live` has videos in it; otherwise each is a picture. */
export function slideHtml(slide: ReadySlide, logo: string | undefined, live: boolean): string {
  const { placed, theme } = slide;
  const parts = placed.places.map((at) => {
    switch (at.kind) {
      case "text": return textHtml(at, theme);
      case "visual": return visualHtml(at, slide, live);
      case "shape": return `<div class="s" style="${place(at.box)};background:${at.fill === "accent" ? theme.accent : at.fill === "grid" ? theme.ink.grid : "linear-gradient(transparent,rgba(0,0,0,.45) 45%,rgba(0,0,0,.78))"}${at.fill === "accent" ? ";border-radius:2px" : ""}"></div>`;
      case "logo": return logo ? `<div class="v" data-kind="logo" style="${place(at.box)}"><img class="p" style="object-fit:contain;object-position:left center" src="${escapeHtml(logo)}" alt=""></div>` : "";
      case "table": {
        const cell = (tag: "th" | "td", runs: Run[], column: number): string => `<${tag} style="text-align:${at.block.align[column] ?? "left"}">${runsHtml(runs)}</${tag}>`;
        return `<table style="left:${at.box.x}px;top:${at.box.y}px;width:${at.box.w}px;font-size:${at.size}px;color:${theme.ink.text};--rule:${theme.ink.grid};--head:${theme.ink.muted};--axis:${theme.ink.axis}"><colgroup>${at.columns.map((width) => `<col style="width:${width}px">`).join("")}</colgroup><thead><tr style="height:${at.rows[0]}px">${at.block.header.map((runs, column) => cell("th", runs, column)).join("")}</tr></thead><tbody>${at.block.rows.map((row, index) => `<tr style="height:${at.rows[index + 1]}px">${row.map((runs, column) => cell("td", runs, column)).join("")}</tr>`).join("")}</tbody></table>`;
      }
    }
  });
  return `<section class="slide" data-name="${escapeHtml(slide.name)}" data-seconds="${slide.seconds}" style="background:${placed.onAccent ? theme.accent : theme.ink.surface}">${parts.join("")}</section>`;
}

export function deckCss(theme: DeckTheme): string {
  return `
.slide{position:relative;width:${SLIDE_WIDTH}px;height:${SLIDE_HEIGHT}px;overflow:hidden;font-family:${theme.font};text-align:left;font-kerning:normal}
.slide *{box-sizing:border-box}
.slide .t,.slide .v,.slide .s,.slide table{position:absolute;margin:0}
.slide .t{display:flex;flex-direction:column;overflow-wrap:break-word}
.slide h1{margin:0;font:inherit;font-family:${theme.headingFont};letter-spacing:-.012em;text-wrap:balance}
.slide .stat{font-family:${theme.headingFont};letter-spacing:-.02em;white-space:nowrap;font-variant-numeric:tabular-nums}
.slide .heading{font-family:${theme.headingFont}}
.slide p,.slide ul,.slide blockquote,.slide pre{margin:0;padding:0;font:inherit}
.slide .t>div>*+*{margin-top:${BLOCK_GAP}em}
.slide ul{list-style:none}.slide li{position:relative;margin:0}.slide li+li{margin-top:${ITEM_GAP}em}
${[0, 1, 2].map((level) => `.slide li.l${level}{padding-left:${LIST_INDENT * (level + 1)}em}.slide li.l${level}>.mark{left:${LIST_INDENT * level}em}`).join("")}
.slide .mark{position:absolute;opacity:.65}.slide .mark.n{opacity:1;font-variant-numeric:tabular-nums}
.slide blockquote{padding-left:1em;border-left:3px solid ${theme.accent}}.slide cite{display:block;margin-top:.4em;font-size:.8em;font-style:normal;opacity:.75}
.slide pre{font-family:${MONO};font-size:.82em;line-height:1.45;padding:.7em .9em;border-radius:8px;background:${mix(theme.ink.text, theme.ink.surface, 0.07)};white-space:pre;overflow:hidden}
.slide code{font-family:${MONO};font-size:.88em;padding:.08em .32em;border-radius:4px;background:${mix(theme.ink.text, theme.ink.surface, 0.09)}}
.slide a{color:inherit;text-decoration-thickness:1px;text-underline-offset:.18em}
.slide table{border-collapse:collapse;table-layout:fixed;line-height:1.3}
.slide th{font-weight:600;color:var(--head);border-bottom:1.5px solid var(--axis)}
.slide th,.slide td{padding:0 .65em;overflow-wrap:break-word}.slide td{border-bottom:1px solid var(--rule);font-variant-numeric:tabular-nums}
.slide th:first-child,.slide td:first-child{padding-left:0}
.slide .svg{display:flex;align-items:center;justify-content:center}.slide .svg>svg{display:block;max-width:100%;max-height:100%}
.slide .p{display:block;width:100%;height:100%}.slide .r{border-radius:6px}
.slide .free{overflow:hidden}
.slide .missing{display:flex;align-items:center;justify-content:center;padding:24px;border:1.5px dashed ${theme.ink.axis};border-radius:8px;color:${theme.ink.muted};font-size:18px;text-align:center}
`;
}
