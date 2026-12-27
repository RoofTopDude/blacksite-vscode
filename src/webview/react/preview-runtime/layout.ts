/* What is wrong with how a page is laid out, measured in the browser that drew it.
 *
 * A picture shows this to a model that can see, if it looks closely. Many cannot, and a small faint
 * label is easy to miss in a picture that has been scaled down. The browser knows exactly: how large
 * each text came out, whether it runs off the page, what it is written on, and what it is written over.
 *
 * Findings are grouped, with an example or two each, because forty lines about one mistake read as
 * forty mistakes.
 */

import type { LayoutReport } from "../../../shared/preview-tools";

export interface LayoutArea {
  /** What to look through. */
  root: Element;
  /** The page itself, in screen pixels. */
  page: { left: number; top: number; right: number; bottom: number };
  /** Screen pixels per page pixel, for a page that is shown scaled. */
  scale?: number;
  /** The smallest text that can be read where this is shown, in page pixels. */
  smallest: number;
  /** Whether running past the bottom is a mistake. A page in a chat grows; a slide does not. */
  fixedHeight?: boolean;
  /** Names the place in every finding, such as a slide's title. */
  where?: string;
}

export type { LayoutReport };

type Colour = [number, number, number, number];
interface Text { node: Text_; element: Element; said: string; rects: DOMRect[]; box: DOMRect; size: number }
type Text_ = globalThis.Text;

const MAX_TEXTS = 500;
const NOT_READ = "script,style,title,desc,defs,noscript,template,[hidden]";
const FAINT = 3;

/** Every root under `root`, shadow trees included: a free-form slide lives in one. */
function rootsOf(root: Element): Array<Element | ShadowRoot> {
  const found: Array<Element | ShadowRoot> = [root];
  for (let index = 0; index < found.length; index++) {
    const own = found[index] instanceof Element ? (found[index] as Element).shadowRoot : null;
    if (own && index === 0) found.push(own);
    for (const element of found[index]!.querySelectorAll("*")) if (element.shadowRoot) found.push(element.shadowRoot);
  }
  return found;
}

/** The element a node hangs in, on the way out of a shadow tree too. */
const above = (node: Node): Element | null => node.parentElement ?? (node.getRootNode() instanceof ShadowRoot ? (node.getRootNode() as ShadowRoot).host : null);

function hidden(element: Element): boolean {
  for (let at: Element | null = element; at; at = above(at)) {
    const style = getComputedStyle(at);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) < 0.05) return true;
  }
  return false;
}

/** How much larger than its own font size a text is on the screen, inside a drawing that is scaled. */
function zoomOf(element: Element, scale: number): number {
  const drawn = element instanceof SVGGraphicsElement ? element : element.closest("foreignObject");
  const matrix = drawn instanceof SVGGraphicsElement ? drawn.getScreenCTM() : null;
  return matrix ? Math.hypot(matrix.a, matrix.b) : scale;
}

function readTexts(area: LayoutArea): Text[] {
  const texts: Text[] = [];
  for (const root of rootsOf(area.root)) {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode() as Text_ | null; node && texts.length < MAX_TEXTS; node = walk.nextNode() as Text_ | null) {
      const said = node.data.replace(/\s+/g, " ").trim();
      const element = node.parentElement ?? above(node);
      if (!said || !element || element.closest(NOT_READ) || hidden(element)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()].filter((rect) => rect.width > 0.5 && rect.height > 0.5);
      if (!rects.length) continue;
      const size = (Number.parseFloat(getComputedStyle(element).fontSize) * zoomOf(element, area.scale ?? 1)) / (area.scale ?? 1);
      texts.push({ node, element, said, rects, box: range.getBoundingClientRect(), size });
    }
  }
  return texts;
}

// ── colour ─────────────────────────────────────────────────────────────────────────────────

let pen: CanvasRenderingContext2D | null | undefined;
/** Any CSS colour as channels. The browser is asked, since it writes some as `oklch()` or `color()`. */
function colourOf(value: string): Colour | undefined {
  const plain = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(value);
  if (plain) return [Number(plain[1]), Number(plain[2]), Number(plain[3]), plain[4] === undefined ? 1 : Number(plain[4])];
  if (value === "none" || value === "transparent" || value.startsWith("url")) return undefined;
  pen ??= Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  if (!pen) return undefined;
  pen.clearRect(0, 0, 1, 1);
  pen.fillStyle = "#000";
  pen.fillStyle = value;
  pen.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = pen.getImageData(0, 0, 1, 1).data;
  return [r!, g!, b!, a! / 255];
}

const over = (top: Colour, under: Colour): Colour => [0, 1, 2].map((at) => top[at]! * top[3] + under[at]! * (1 - top[3])).concat(1) as Colour;

function luminance([r, g, b]: Colour): number {
  const [x, y, z] = [r, g, b].map((channel) => { const share = channel / 255; return share <= 0.03928 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
}

export function contrastOf(a: Colour, b: Colour): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

const PICTURE = /^(img|video|canvas|image|iframe)$/i;

/** What a text is written on, or undefined where that is a picture and so has no one colour. */
function surfaceUnder(text: Text): Colour | undefined {
  const style = getComputedStyle(text.element);
  if (text.element instanceof SVGElement && Number.parseFloat(style.strokeWidth) >= 2) {
    // A rim around the letters is what they are read against.
    const rim = colourOf(style.stroke);
    if (rim && rim[3] > 0.9) return rim;
  }
  const { left, top, width, height } = text.rects[0]!;
  const layers: Colour[] = [];
  const root = text.element.getRootNode();
  const stack = (root instanceof ShadowRoot ? root : document).elementsFromPoint(left + Math.min(width / 2, 40), top + height / 2);
  const seen = new Set(stack);
  // What does not take the pointer is not in the stack; its colour is still under the text.
  for (let at: Element | null = text.element; at; at = above(at)) if (!seen.has(at)) stack.push(at);
  for (const element of stack) {
    if (element === text.element && element instanceof SVGElement) continue;
    if (PICTURE.test(element.localName)) return undefined;
    const own = getComputedStyle(element);
    if (own.backgroundImage !== "none") return undefined;
    const shape = element instanceof SVGGeometryElement;
    const colour = colourOf(shape ? own.fill : own.backgroundColor);
    if (!colour) { if (shape && own.fill.startsWith("url")) return undefined; continue; }
    if (shape) colour[3] *= Number.parseFloat(own.fillOpacity || "1");
    colour[3] *= Number.parseFloat(own.opacity || "1");
    if (colour[3] <= 0.01) continue;
    layers.push(colour);
    if (colour[3] >= 0.99) break;
  }
  if (!layers.length || layers.at(-1)![3] < 0.99) {
    const dark = matchMedia("(prefers-color-scheme: dark)").matches && getComputedStyle(document.documentElement).colorScheme.includes("dark");
    layers.push(dark ? [18, 18, 18, 1] : [255, 255, 255, 1]);
  }
  return layers.reduceRight((under, layer) => over(layer, under));
}

// ── findings ───────────────────────────────────────────────────────────────────────────────

const quote = (text: Text): string => `"${text.said.length > 34 ? `${text.said.slice(0, 33)}…` : text.said}"`;

function group(found: readonly Text[], one: string, many: string, detail?: (text: Text) => string): string[] {
  if (!found.length) return [];
  const examples = found.slice(0, 3).map((text) => `${quote(text)}${detail ? ` ${detail(text)}` : ""}`).join(", ");
  return [`${found.length === 1 ? `A text ${one}` : `${found.length} texts ${many}`}: ${examples}${found.length > 3 ? ", …" : ""}.`];
}

/** Inside something that scrolls, being out of view is not being lost. */
function scrolls(element: Element, root: Element): boolean {
  for (let at: Element | null = element; at && at !== root; at = above(at)) if (/auto|scroll/.test(getComputedStyle(at).overflowX + getComputedStyle(at).overflowY)) return true;
  return false;
}

/** The box that cuts a text off, when one does. */
function cutOff(text: Text, root: Element): boolean {
  for (let at: Element | null = text.element; at; at = above(at)) {
    const style = getComputedStyle(at);
    if (/hidden|clip/.test(style.overflowX + style.overflowY) && !(at instanceof SVGElement)) {
      // Shortened with an ellipsis on purpose, or kept for screen readers only.
      if (style.textOverflow === "ellipsis" || style.webkitLineClamp !== "none") return false;
      const box = at.getBoundingClientRect();
      if (box.width <= 2 || box.height <= 2) return false;
      const room = { x: /hidden|clip/.test(style.overflowX) ? 1.5 : Infinity, y: /hidden|clip/.test(style.overflowY) ? 3 : Infinity };
      if (text.box.right > box.right + room.x || text.box.left < box.left - room.x || text.box.bottom > box.bottom + room.y || text.box.top < box.top - room.y) return true;
    }
    if (at === root) return false;
  }
  return false;
}

function overlapping(texts: readonly Text[], scale: number): Array<[Text, Text]> {
  const pairs: Array<[Text, Text]> = [];
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const [a, b] = [texts[i]!, texts[j]!];
      if (a.box.right <= b.box.left || b.box.right <= a.box.left || a.box.bottom <= b.box.top || b.box.bottom <= a.box.top) continue;
      const touch = a.rects.some((p) => b.rects.some((q) => {
        const wide = Math.min(p.right, q.right) - Math.max(p.left, q.left);
        const high = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top);
        // Line boxes are taller than their letters, so neighbours touch a little.
        return wide > 3 * scale && high > Math.min(p.height, q.height) * 0.35;
      }));
      if (touch) pairs.push([a, b]);
    }
  }
  return pairs;
}

/** Measure a page. */
export function checkLayout(area: LayoutArea): LayoutReport {
  const { page, smallest, scale = 1, root } = area;
  const texts = readTexts(area);
  const inView = texts.filter((text) => !scrolls(text.element, root));
  const edge = 1.5 * scale;
  const outside = inView.filter(({ box }) => box.right > page.right + edge || box.left < page.left - edge || (area.fixedHeight && (box.bottom > page.bottom + edge || box.top < page.top - edge)));
  const cut = inView.filter((text) => !outside.includes(text) && cutOff(text, root));
  const small = texts.filter((text) => text.size < smallest - 0.25).sort((a, b) => a.size - b.size);
  const faint = texts.map((text) => {
    const style = getComputedStyle(text.element);
    const ink = colourOf(text.element instanceof SVGElement ? style.fill : style.color);
    const under = ink && surfaceUnder(text);
    return { text, ratio: ink && under ? contrastOf(over(ink, under), under) : Infinity };
  }).filter(({ ratio }) => ratio < FAINT).sort((a, b) => a.ratio - b.ratio);
  const ratios = new Map(faint.map(({ text, ratio }) => [text, ratio]));
  const over_ = overlapping(texts, scale);
  const findings = [
    ...group(outside, "runs off the page", "run off the page"),
    ...group(cut, "is cut off", "are cut off"),
    ...group(small, `is under ${smallest}px, too small to read here`, `are under ${smallest}px, too small to read here`, (text) => `(${text.size.toFixed(text.size < 10 ? 1 : 0)}px)`),
    ...group(faint.map(({ text }) => text), "is hard to tell from what is behind it", "are hard to tell from what is behind them", (text) => `(contrast ${ratios.get(text)!.toFixed(1)}:1)`),
    ...(over_.length ? [`${over_.length === 1 ? "Two texts lie" : `${over_.length} pairs of texts lie`} on top of each other: ${over_.slice(0, 3).map(([a, b]) => `${quote(a)} and ${quote(b)}`).join("; ")}.`] : []),
  ];
  return {
    findings: area.where ? findings.map((finding) => `${area.where}: ${finding}`) : findings,
    texts: texts.length,
    words: texts.reduce((sum, text) => sum + text.said.split(" ").length, 0),
    ...(texts.length ? { smallestText: Number(Math.min(...texts.map((text) => text.size)).toFixed(1)) } : {}),
  };
}
