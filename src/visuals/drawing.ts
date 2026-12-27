/* Draws a chart or a diagram the way the chat will, out of sight, so that the agent can look at it.
 *
 * A chart that parses can still mislead, and a diagram that parses can still be 1,900 pixels wide in
 * a panel of 420. The parser never said so, and the only one who saw it was the user. */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import type { BrowserRunner, DocumentPage } from "../chromium-runner.js";
import { withToolPage } from "../loopback-page.js";
import { runtimeScript } from "../preview-modules.js";
import { renderChartSvg } from "../shared/chart-render.js";
import { describeChart, parseChartSpec } from "../shared/chart-spec.js";
import { renderDiagramSvg } from "../shared/diagram-render.js";
import { describeDiagram, isDiagramSpec, parseDiagramSpec } from "../shared/diagram-spec.js";
import { INK, type DiagramInk, type DiagramTheme } from "../shared/diagram-theme.js";
import { MERMAID_TEXT, MIN_MERMAID_SCALE } from "../shared/mermaid-config.js";
import { describeMermaid } from "../shared/mermaid-source.js";
import type { DrawingApi, LayoutReport } from "../shared/preview-tools.js";
import { withChartData } from "./chart-data.js";

/** The width a drawing has in a reply, in a side bar of ordinary size. */
export const CHAT_WIDTH = 420;
/** Text smaller than this cannot be read in the chat. */
const SMALLEST_IN_CHAT = 9;
/** A picture wider than this is scaled down before a model sees it. */
const WIDEST_PICTURE = 1_500;
const FONT = "Lexend, system-ui, sans-serif";

export type DrawingType = "chart" | "diagram";

export interface DrawnSvg {
  ok: true;
  svg: string;
  /** Its own size. A chart or a `diagram` is laid out for the width it is given; Mermaid is as wide as it comes out. */
  width: number;
  height: number;
  engine: "chart" | "diagram" | "mermaid";
  about: string;
  warnings: string[];
}

export interface DrawOptions {
  workspaceRoot?: string;
  theme?: DiagramTheme;
  ink?: Partial<DiagramInk>;
  accent?: string;
  width?: number;
  /** Fill this height, as on a slide. */
  height?: number;
}

const nodeRequire: NodeJS.Require = typeof require === "function" ? require : createRequire(path.join(process.cwd(), "index.js"));

/** Mermaid as one file: beside the extension, or in the project's own packages when run from source. */
function mermaidFile(): string {
  const built = path.join(__dirname, "markdown-preview", "mermaid.min.js");
  return fs.existsSync(built) ? built : path.join(path.dirname(nodeRequire.resolve("mermaid")), "mermaid.min.js");
}

let font: Promise<string> | undefined;

/** The chat's own font, as CSS that carries it, so text is as wide here as it is there. */
export function chatFontCss(): Promise<string> {
  return font ??= (async () => {
    for (const folder of [__dirname, path.join(__dirname, "..")]) {
      const data = await fs.promises.readFile(path.join(folder, "webview", "fonts", "lexend-latin.woff2"), "base64").catch(() => "");
      if (data) return `@font-face{font-family:Lexend;font-weight:100 900;src:url(data:font/woff2;base64,${data}) format("woff2")}`;
    }
    return "";
  })();
}

const sizeOf = (svg: string): { width: number; height: number } => {
  const box = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg);
  return { width: Math.ceil(Number(box?.[1] ?? 0)), height: Math.ceil(Number(box?.[2] ?? 0)) };
};

export class Drawings {
  constructor(private readonly _document: DocumentPage, private readonly _mermaid: string) {}

  private _call<K extends keyof DrawingApi>(name: K, request: Parameters<DrawingApi[K]>[0]): ReturnType<DrawingApi[K]> {
    return this._document.call(`__drawing.${name}`, request) as ReturnType<DrawingApi[K]>;
  }

  async mermaid(source: string, { theme = "dark", ink, accent }: DrawOptions = {}): Promise<DrawnSvg | { ok: false; error: string }> {
    const drawn = await this._call("mermaid", { source, theme, font: FONT, script: this._mermaid, ...(ink && accent ? { ink: { ...INK[theme], ...ink, accent } } : {}) });
    if ("error" in drawn) return { ok: false, error: drawn.error };
    return { ok: true, ...drawn, engine: "mermaid", about: describeMermaid(source).kind, warnings: [] };
  }

  /** See it as a picture of this width, and measure its text at that size. */
  async look(svg: string, options: { width: number; theme?: DiagramTheme; background?: string; smallest?: number; as?: "png" | "jpeg" }): Promise<LayoutReport & { picture: string; height: number }> {
    const { width, theme = "dark" } = options;
    const report = await this._call("show", { svg, width, dark: theme === "dark", background: options.background ?? INK[theme].surface, smallest: options.smallest ?? SMALLEST_IN_CHAT });
    const height = Math.min(4_000, Math.max(40, report.height));
    await this._document.resize(width + 32, height);
    const type = options.as ?? "png";
    const picture = await this._document.screenshot({ type, ...(type === "jpeg" ? { quality: 92 } : {}) });
    return { ...report, height, picture: `data:image/${type};base64,${picture.toString("base64")}` };
  }
}

/** Open the page that draws. Mermaid is several megabytes and is only read when something needs it. */
export async function withDrawings<T>(runner: BrowserRunner, signal: AbortSignal | undefined, use: (drawings: Drawings) => Promise<T>, options: { sharpness?: number } = {}): Promise<T> {
  const route = `/${randomBytes(18).toString("base64url")}`;
  return withToolPage(runner, [await runtimeScript("drawing")], { ...options, signal, css: await chatFontCss(), files: new Map([[route, mermaidFile()]]) }, (document) => use(new Drawings(document, route)));
}

/** What needs no browser: a chart, or a `diagram` in Blacksite's own form. Undefined for Mermaid. */
export function drawHere(type: DrawingType, source: string, options: DrawOptions = {}): DrawnSvg | { ok: false; error: string } | undefined {
  const { theme, ink, accent, width = CHAT_WIDTH, height } = options;
  const place = { width, ...(theme ? { theme } : {}), ...(ink ? { ink } : {}), ...(height ? { height } : {}) };
  if (type === "chart") {
    const filled = withChartData(options.workspaceRoot ?? "", source);
    if (!filled.ok) return filled;
    const parsed = parseChartSpec(filled.source);
    if (!parsed.ok) return parsed;
    const svg = renderChartSvg(parsed.spec, place);
    return { ok: true, svg, ...sizeOf(svg), engine: "chart", about: describeChart(parsed.spec), warnings: parsed.warnings };
  }
  if (!isDiagramSpec(source)) return undefined;
  const parsed = parseDiagramSpec(source);
  if (!parsed.ok) return parsed;
  const svg = renderDiagramSvg(parsed.spec, { ...place, ...(accent ? { accent } : {}) });
  return { ok: true, svg, ...sizeOf(svg), engine: "diagram", about: describeDiagram(parsed.spec), warnings: parsed.warnings };
}

export interface LookedAtDrawing {
  ok: true;
  dataUrl: string;
  engine: DrawnSvg["engine"];
  about: string;
  width: number;
  height: number;
  smallestText?: number;
  findings?: string[];
}

/** What the chat does with a Mermaid drawing that is wider than it, said in numbers. */
export function mermaidFindings(width: number, source: string, room = CHAT_WIDTH): string[] {
  const least = Math.round(width * MIN_MERMAID_SCALE);
  if (least <= room) return [];
  const flow = /^\s*(?:flowchart|graph|architecture|C4)/m.test(source);
  return [`It is ${Math.round(width)}px wide, and the chat is about ${room}px. Shrunk as far as text stays readable (${MERMAID_TEXT * MIN_MERMAID_SCALE}px) it is ${least}px, so the user sees ${Math.round((room / least) * 100)}% of it at a time and has to scroll sideways. ${flow
    ? "A `diagram` block (JSON: nodes, links, groups) is laid out for the width it is given and stays readable; or use `flowchart TD`, shorten labels, or split it into an overview and one diagram per part."
    : "Shorten labels, turn it to run downwards, or split it."}`];
}

/** Draw it at the size it has in the chat, look at it, and say what is wrong with it. */
export async function lookAtDrawing(runner: BrowserRunner, type: DrawingType, source: string, options: DrawOptions & { signal?: AbortSignal } = {}): Promise<LookedAtDrawing | { ok: false; error: string }> {
  const here = drawHere(type, source, options);
  if (here && !here.ok) return here;
  return withDrawings(runner, options.signal, async (drawings) => {
    const drawn = here ?? await drawings.mermaid(source, options);
    if (!drawn.ok) return drawn;
    const room = options.width ?? CHAT_WIDTH;
    // Mermaid is looked at whole, at its own size where that fits a picture.
    const width = drawn.engine === "mermaid" ? Math.round(Math.max(Math.min(drawn.width, room), Math.min(WIDEST_PICTURE, drawn.width))) : room;
    const seen = await drawings.look(drawn.svg, { width, theme: options.theme, smallest: drawn.engine === "mermaid" ? 0 : SMALLEST_IN_CHAT });
    const findings = [...drawn.warnings, ...(drawn.engine === "mermaid" ? mermaidFindings(drawn.width, source, room) : []), ...seen.findings];
    return {
      ok: true, dataUrl: seen.picture, engine: drawn.engine, about: drawn.about, width: drawn.width, height: drawn.height,
      ...(seen.smallestText && drawn.engine !== "mermaid" ? { smallestText: seen.smallestText } : {}),
      ...(findings.length ? { findings } : {}),
    };
  });
}
