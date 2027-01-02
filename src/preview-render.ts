import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import type { BrowserRunner, DocumentPage } from "./chromium-runner.js";
import { servePage } from "./loopback-page.js";
import { lookAtDocument, type CloseLook, lookAtStage, openStage, playedSeconds, type HeardTrack, type PreviewClip, type Look, type LookedAtMoment, type MomentRequest } from "./preview-capture.js";
import { runtimeScript } from "./preview-modules.js";
import { buildPreviewBaselineCss, buildPreviewDocument, PREVIEW_ALLOW, PREVIEW_SANDBOX, type PreviewTimeline } from "./shared/preview-baseline.js";
import { fillFromLibrary } from "./library/library.js";
import { previewType, readAssets, type QCardPreview } from "./shared/questions.js";
import type { PreviewDirection } from "./shared/preview-direction.js";
import type { SoundFacts } from "./shared/sound-analysis.js";
import { buildCodePreview, buildMountPreview, type PreviewMount } from "./preview-build.js";
import { isPhysicallyWithinWorkspace } from "@blacksite/local-runtime";
import { lookAtDeck, MAX_EMBEDDED_BYTES } from "./deck/outputs.js";
import { dataUrl, deckBytes, loadDeck, readDeckSource, readyDeck } from "./deck/prepare.js";
import { deckCss, slideHtml } from "./shared/deck-html.js";
import { isPicture } from "./video/picture-series.js";
import { isVideo, lookAtVideo } from "./video/video-files.js";
import { CHAT_WIDTH, lookAtDrawing } from "./visuals/drawing.js";

/**
 * Renders a candidate preview headlessly and hands the screenshot back to the agent.
 *
 * The other three parts of this change raise the *ceiling* on preview fidelity — the project's
 * stylesheet, its class inventory, and its real components are all reachable now. None of them
 * raise the *floor*, because the agent still authors previews blind: a preview is written once,
 * into a tool call, in a string literal, with no type-check and no look at the result. The only
 * feedback anyone gets is the user seeing "Preview failed to render". Under blind authorship the
 * risk-minimising move is simple markup that is trivially correct, which is the behaviour that
 * made previews look low-effort in the first place.
 *
 * Letting the agent render and *see* a preview before committing it to a question card converts
 * "capable of fidelity" into "reliably produces fidelity": mistakes become correctable instead of
 * user-visible, so there is no longer a reason to hedge.
 *
 * The check has to happen under the conditions the user's view imposes, or it proves nothing. It
 * used to load the document as an ordinary page: with an origin, with storage, with any inline
 * script allowed. The user's view is a sandboxed frame with none of those, so a preview that read
 * `localStorage` on its first line passed here and came up blank there. The document is now framed
 * exactly as the card frames it (see {@link framePage}).
 */

export interface PreviewRenderRequest {
  type?: QCardPreview["type"];
  content?: string;
  html?: string;
  code?: string;
  /** Workspace-relative dependency context for imports in `code`; useful in monorepos. */
  resolveFrom?: string;
  mount?: PreviewMount;
  /** Viewport for the render. Defaults match the inline chat frame so what the agent sees is what
   *  the user gets. */
  width?: number;
  height?: number;
  /** Milliseconds to settle before capturing, for previews with entry transitions. */
  settleMs?: number;
  /** Look at these moments instead of one: seconds, or the names of a stage's shots. */
  moments?: readonly MomentRequest[];
  /** Camera and sliders set by hand. */
  direction?: PreviewDirection;
  /** Look closely at these parts of a scene instead of at whole moments. */
  close?: readonly CloseLook[];
  /** An earlier picture or recording to lay beside this one, moment by moment. */
  against?: string;
  /** Pictures a second, for a folder of numbered pictures that nothing else says it for. */
  fps?: number;
  /** Bring the sound back as well as what was measured of it, for a model that can hear. */
  listen?: boolean;
}

export interface PreviewRenderResult {
  ok: boolean;
  /** Image data URL — extracted into a real vision block by the session before it reaches the model. */
  dataUrl?: string;
  error?: string;
  /** Uncaught errors the preview reported while rendering, and scripts or images it was refused. */
  previewErrors?: string[];
  /** Things the sandbox refused that the preview ran without. */
  previewWarnings?: string[];
  /** Nothing was visible once it settled. */
  blank?: boolean;
  /** What the pictures and the sound show that was probably not intended. */
  findings?: string[];
  /** The preview runs on a stage: how long it is, its shots, and whether it has sound. */
  timeline?: PreviewTimeline;
  /** The moments the picture shows, in order. */
  moments?: LookedAtMoment[];
  /** What the preview sounds like, measured. */
  sound?: SoundFacts;
  /** Each of its sounds by itself, when there are several. */
  tracks?: HeardTrack[];
  /** The sound itself, when it was asked for. The session plays it to the model. */
  clips?: PreviewClip[];
  /** What the preview reports about itself, such as the size of each model. */
  facts?: unknown;
  /** One picture on its own, where `dataUrl` may be a sheet of several. For the host to keep. */
  still?: string;
  /** For a deck: what each slide is and how it is laid out, and what the picture left out. */
  slides?: Array<{ slide: number; name: string; layout: string; smallestText?: number }>;
  more?: string;
  /** What a chart or diagram shows, in a few words, and what drew it. */
  about?: string;
  engine?: string;
  /** The smallest text in it, in pixels, at the size it was drawn. */
  smallestText?: number;
  /** How tall the content came out; the height the card will give it when none is set. */
  contentHeight?: number;
  /** Non-empty when a mount build overlaid files. */
  patchedFiles?: string[];
  buildWarnings?: string[];
  width?: number;
  height?: number;
}

/** The width a preview gets on the card in a side bar of ordinary size, and a height that shows
 *  most of one. */
export const CARD_PREVIEW_WIDTH = 380;
const DEFAULT_WIDTH = CARD_PREVIEW_WIDTH;
const DEFAULT_HEIGHT = 320;
const MAX_DIMENSION = 2000;
const MIN_DIMENSION = 120;
/** Enough for fonts to load and a mount bundle to hydrate, short enough not to stall a turn. */
const DEFAULT_SETTLE_MS = 350;
const MAX_SETTLE_MS = 3_000;

/**
 * A page that hosts the preview the way the question card does: a `blob:` document in a sandboxed
 * frame, inheriting this page's content policy, reporting back by postMessage.
 */
function framePage(document: string, nonce: string, tools: string): string {
  const source = JSON.stringify(document).replace(/</g, "\\u003c");
  return [
    "<!DOCTYPE html><html><head><meta charset=\"utf-8\">",
    "<style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style></head><body>",
    ...(tools ? [`<script nonce="${nonce}">`, tools.replace(/<\/(script)/gi, "<\\/$1"), "</script>"] : []),
    `<script nonce="${nonce}">`,
    "var report = window.__preview = { errors: [], warnings: [], blank: null, height: null };",
    "window.addEventListener('message', function (e) {",
    "  var d = e.data; if (!d || d.__qcardPreview !== true) return;",
    "  if (d.status === 'error') report.errors.push(String(d.message));",
    "  else if (d.status === 'warning') report.warnings.push(String(d.message));",
    "  else if (d.status === 'size') { report.blank = d.blank === true; report.height = d.height; }",
    "});",
    "var frame = document.createElement('iframe');",
    `frame.setAttribute('sandbox', '${PREVIEW_SANDBOX}');`,
    `frame.setAttribute('allow', '${PREVIEW_ALLOW}');`,
    // Held until the frame has loaded, so "settled" is measured from there and not from an empty page.
    `frame.src = URL.createObjectURL(new Blob([${source}], { type: 'text/html' }));`,
    "document.body.appendChild(frame);",
    "</script></body></html>",
  ].join("\n");
}

/** The policy src/webview/shell.html gives the chat, which the preview frame inherits. */
function framePolicy(nonce: string): string {
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "style-src 'unsafe-inline'",
    "font-src data: blob:",
    "img-src data: blob:",
    "media-src data: blob:",
    "connect-src data: blob:",
    "worker-src blob:",
    "frame-src blob:",
    `script-src 'nonce-${nonce}'`,
  ].join("; ");
}

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(Math.round(n), max));
}

/**
 * The theme values a live preview reads off the user's editor do not exist in a headless browser,
 * so the baseline is built against a dark VS Code default. The agent is checking layout, hierarchy
 * and state — none of which depend on the exact swatch — and every alias carries a literal
 * fallback, so an unresolved variable degrades to a sane colour rather than to nothing.
 */
const HEADLESS_THEME: Record<string, string> = {
  "--vscode-editor-background": "#1e1e1e",
  "--vscode-editor-foreground": "#d4d4d4",
  "--vscode-foreground": "#cccccc",
  "--vscode-descriptionForeground": "#9d9d9d",
  "--vscode-focusBorder": "#007fd4",
  "--vscode-panel-border": "#2b2b2b",
  "--vscode-textLink-foreground": "#4daafc",
  "--vscode-editorWidget-background": "#252526",
  "--vscode-button-background": "#0e639c",
  "--vscode-button-foreground": "#ffffff",
  "--vscode-input-background": "#3c3c3c",
  "--vscode-editorError-foreground": "#f14c4c",
  "--vscode-editorWarning-foreground": "#cca700",
  "--vscode-charts-green": "#89d185",
  "--vscode-font-family": "system-ui, -apple-system, 'Segoe UI', sans-serif",
  "--vscode-editor-font-family": "ui-monospace, 'Cascadia Code', Menlo, monospace",
  "--vscode-font-size": "13px",
};

/** A preview made ready to draw: its markup, and its scripts bundled. */
export type BuiltPreview =
  | { ok: false; error: string }
  | { ok: true; html?: string; code?: string; css?: string; patchedFiles?: string[]; warnings?: string[]; timed?: boolean };

/** The program that shows a list of models or sounds, side by side. */
function assetProgram(workspaceRoot: string, type: "model" | "audio", content: string): { code: string } | { error: string } {
  const assets = readAssets(content);
  if (!assets.length) return { error: `Nothing to show: write the path of each ${type === "model" ? "model" : "sound"} on a line of its own.` };
  const taken = new Map<string, number>();
  const imports: string[] = [];
  const named: string[] = [];
  for (const [index, asset] of assets.entries()) {
    const kept = asset.path.startsWith("library/");
    if (!kept && !fs.existsSync(path.resolve(workspaceRoot, asset.path))) return { error: `"${asset.path}" does not exist in the workspace.` };
    const count = (taken.get(asset.name) ?? 0) + 1;
    taken.set(asset.name, count);
    const name = JSON.stringify(count > 1 ? `${asset.name} ${count}` : asset.name);
    imports.push(`import file${index} from ${JSON.stringify(kept ? asset.path : `./${asset.path}`)};`);
    named.push(type === "model" ? `[${name}]: file${index}` : `{ name: ${name}, src: file${index} }`);
  }
  return {
    code: type === "model"
      ? `import { showModels } from "blacksite/models";\n${imports.join("\n")}\nawait showModels({ ${named.join(", ")} });`
      : `import { sound } from "blacksite/stage";\n${imports.join("\n")}\nsound({ snippets: [${named.join(", ")}] });`,
  };
}

/** The slides on a stage, with everything they show inside the page. */
async function buildDeck(workspaceRoot: string, content: string, deps: PreviewBuildDeps): Promise<BuiltPreview> {
  const read = readDeckSource(workspaceRoot, content);
  if ("error" in read) return { ok: false, error: read.error };
  const prepared = await loadDeck(read, { workspaceRoot, ...deps });
  if (!prepared.ok) return prepared;
  const weight = deckBytes(prepared.deck);
  if (weight > MAX_EMBEDDED_BYTES) return { ok: false, error: `The pictures and videos on the slides come to ${Math.round(weight / 1024 / 1024)} MB, and a preview holds ${MAX_EMBEDDED_BYTES / 1024 / 1024} MB. Shorten the clips with \`from\` and \`to\`, or use smaller pictures.` };
  const ready = readyDeck(prepared.deck, dataUrl);
  const built = await buildCodePreview(workspaceRoot, { code: 'import "blacksite/deck";' });
  if (!built.ok) return { ok: false, error: built.error ?? "The slides could not be built." };
  return {
    ...built, ok: true, css: `${built.css ?? ""}${deckCss(ready.theme)}`, html: ready.slides.map((slide) => slideHtml(slide, ready.logo, true)).join("\n"),
    ...(prepared.deck.findings.length ? { warnings: [...(built.warnings ?? []), ...prepared.deck.findings] } : {}),
  };
}

/** What making some previews needs: a deck draws diagrams and cuts clips on its way. */
export interface PreviewBuildDeps { runner?: BrowserRunner; signal?: AbortSignal; projectCss?: string; onProgress?: (said: string) => void }

/** Build a sandboxed preview, whichever way it was written. */
export async function buildSandboxPreview(workspaceRoot: string, given: QCardPreview, deps: PreviewBuildDeps = {}): Promise<BuiltPreview> {
  const preview = { ...given };
  const missing = fillFromLibrary(workspaceRoot, preview);
  if (missing) return { ok: false, error: missing };
  const type = previewType(preview);
  if (type === "model" || type === "audio") {
    const program = assetProgram(workspaceRoot, type, preview.content ?? "");
    if ("error" in program) return { ok: false, error: program.error };
    const built = await buildCodePreview(workspaceRoot, program);
    return built.ok ? { ...built, ok: true } : { ok: false, error: built.error ?? "The preview could not be built." };
  }
  if (type === "component") {
    if (!preview.mount) return { ok: false, error: "A component preview needs `mount.entry`, the file to render." };
    const built = await buildMountPreview(workspaceRoot, preview.mount as PreviewMount);
    return built.ok ? { ...built, ok: true } : { ok: false, error: built.error ?? "The preview could not be built." };
  }
  const content = preview.content ?? "";
  if (type === "deck") return buildDeck(workspaceRoot, content, deps);
  if (type === "html") {
    const html = content || preview.html || "";
    return html.trim() ? { ok: true, html } : { ok: false, error: "Nothing to render: the preview has no content." };
  }
  const code = content || preview.code || "";
  if (!code.trim()) return { ok: false, error: "Nothing to render: the preview has no content." };
  const built = await buildCodePreview(workspaceRoot, { code, resolveFrom: preview.resolveFrom });
  return built.ok ? { ...built, ok: true, html: preview.html } : { ok: false, error: built.error ?? "The preview could not be built." };
}

export interface PreviewOpenOptions {
  /** Told in words how far a slow one has come. */
  onProgress?: (said: string) => void;
  /** The project's stylesheet, from resolvePreviewProjectCss, so a check carries the same design
   *  system the live surfaces do. */
  projectCss?: string;
  signal?: AbortSignal;
}

/** The preview exactly as the card would load it, framed, with the capture tools beside it. */
async function previewPage(built: Extract<BuiltPreview, { ok: true }>, projectCss: string, tools: string): Promise<{ page: string; policy: string }> {
  const nonce = randomBytes(16).toString("hex");
  const document = buildPreviewDocument({
    html: built.html,
    code: built.code,
    projectCss,
    baselineCss: buildPreviewBaselineCss((name) => HEADLESS_THEME[name] ?? "", !!projectCss),
    extraCss: built.css,
    nonce,
    capture: !!tools,
  });
  return { page: framePage(document, nonce, tools), policy: framePolicy(nonce) };
}

/** Open a built preview out of sight and work with it while `use` runs. When the graphics process
 *  dropped it on the way, everything `use` saw may be blank, so it is opened and used once more. */
export async function withPreview<T>(
  runner: BrowserRunner,
  built: Extract<BuiltPreview, { ok: true }>,
  view: { width: number; height: number; holdClock?: boolean },
  options: PreviewOpenOptions,
  use: (document: DocumentPage) => Promise<T>,
): Promise<T> {
  if (!runner.withDocument) throw new Error("This browser runner cannot open a preview on its own.");
  const { page, policy } = await previewPage(built, options.projectCss ?? "", await runtimeScript("capture"));
  const server = await servePage(page, policy);
  try {
    const open = () => runner.withDocument!({ url: server.url, ...view }, async (document) => {
      const outcome = await use(document).then((value) => ({ value }), (error: unknown) => ({ error }));
      const lost = await document.evaluate("window.__previewGraphicsLost === true", "frame").catch(() => false);
      return { outcome, lost: lost === true };
    }, options.signal);
    let seen = await open();
    if (seen.lost) seen = await open();
    if ("error" in seen.outcome) throw seen.outcome.error;
    return seen.outcome.value;
  } finally {
    await server.close().catch(() => undefined);
  }
}

/** The kinds looked at in a way of their own: a chart, a diagram, a video file, a deck slide by slide. */
async function renderDrawn(runner: BrowserRunner, request: PreviewRenderRequest, options: PreviewOpenOptions & { workspaceRoot?: string }): Promise<PreviewRenderResult | undefined> {
  const type = request.type;
  if (type !== "chart" && type !== "diagram" && type !== "video" && type !== "image" && type !== "deck") return undefined;
  if (!runner.withDocument) return { ok: false, error: `A ${type} can only be looked at with a local browser.` };
  const root = options.workspaceRoot ?? "";
  try {
    if (type === "deck") {
      const read = readDeckSource(root, request.content ?? "");
      if ("error" in read) return { ok: false, error: read.error };
      const prepared = await loadDeck(read, { workspaceRoot: root, runner, signal: options.signal, projectCss: options.projectCss, onProgress: options.onProgress });
      if (!prepared.ok) return prepared;
      const seen = await lookAtDeck(runner, prepared.deck, { at: request.moments, signal: options.signal });
      if ("error" in seen) return { ok: false, error: seen.error };
      const { moments: _moments, findings, ...rest } = seen;
      return { ok: true, about: `${prepared.deck.slides.length} slides`, ...rest, ...(findings.length ? { findings } : {}) };
    }
    if (type !== "video" && type !== "image") {
      const { width, height } = request;
      const seen = await lookAtDrawing(runner, type, request.content ?? "", { workspaceRoot: root, signal: options.signal, ...(width ? { width: clamp(width, CHAT_WIDTH, 240, MAX_DIMENSION) } : {}), ...(height ? { height: clamp(height, 0, 0, MAX_DIMENSION) } : {}) });
      return seen;
    }
    const files: string[] = [];
    for (const given of [request.content, ...(request.against ? [request.against] : [])]) {
      const named = readAssets(given ?? "")[0]?.path ?? "";
      const file = path.resolve(root, named);
      if (!named || !fs.existsSync(file)) return { ok: false, error: `"${named}" does not exist in the workspace.` };
      if (!isPhysicallyWithinWorkspace(root, file)) return { ok: false, error: `"${named}" is outside the workspace.` };
      const readable = type === "image" ? isPicture(file) || { error: `"${named}" is not a picture this can look at closely.` } : isVideo(file);
      if (readable !== true) return { ok: false, error: readable.error };
      files.push(file);
    }
    const look = await lookAtVideo(runner, files[0]!, {
      ...(files[1] ? { against: files[1] } : {}), ...(request.close?.length ? { close: request.close } : {}), ...(request.fps ? { fps: request.fps } : {}),
       width: clamp(request.width, CARD_PREVIEW_WIDTH, MIN_DIMENSION, MAX_DIMENSION), moments: request.moments, listen: request.listen, signal: options.signal });
    if ("error" in look) return { ok: false, error: look.error };
    const { flat, findings, dataUrl, ...rest } = look;
    return { ok: true, dataUrl, ...rest, ...(flat ? { blank: true } : {}), ...(findings.length ? { findings } : {}) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Build a preview, draw it out of sight, and say what there was to see and hear. */
export async function renderPreview(
  runner: BrowserRunner,
  request: PreviewRenderRequest,
  options: PreviewOpenOptions & {
    workspaceRoot?: string;
    /** Already built, so only drawing is left. */
    built?: BuiltPreview;
  },
): Promise<PreviewRenderResult> {
  const width = clamp(request.width, DEFAULT_WIDTH, MIN_DIMENSION, MAX_DIMENSION);
  const height = clamp(request.height, DEFAULT_HEIGHT, MIN_DIMENSION, MAX_DIMENSION);
  const settleMs = clamp(request.settleMs, DEFAULT_SETTLE_MS, 0, MAX_SETTLE_MS);

  const drawn = options.built ? undefined : await renderDrawn(runner, request, options);
  if (drawn) return drawn;
  const built = options.built ?? await buildSandboxPreview(options.workspaceRoot ?? "", request, { runner, signal: options.signal, projectCss: options.projectCss });
  if (!built.ok) return { ok: false, error: built.error };
  if (request.direction && !built.timed) return { ok: false, error: "`direction` sets the camera and sliders of a scene on a `stage`, and this preview has none." };
  const { patchedFiles, warnings: buildWarnings } = built;
  const about = (report: FrameReport): Partial<PreviewRenderResult> => ({
    previewErrors: report.errors.length ? report.errors : undefined,
    previewWarnings: report.warnings.length ? report.warnings : undefined,
    patchedFiles: patchedFiles?.length ? patchedFiles : undefined,
    buildWarnings: buildWarnings?.length ? buildWarnings : undefined,
  });

  try {
    // The dedicated path: a fresh, exactly-sized context in a headless browser of its own, with no
    // approval prompts (the host wrote and serves this document) and no effect on the agent's own
    // browser session. See ChromiumRunner.withDocument for why the dispatch route below is only a
    // fallback for runners that cannot do this.
    if (runner.withDocument) {
      const played = request.moments?.length && !built.timed ? playedSeconds(request.moments) : undefined;
      if (played && "error" in played) return { ok: false, error: played.error };
      return await withPreview(runner, built, { width, height, holdClock: !!played }, options, async (document) => {
        let look: Look | { error: string };
        try {
          const timeline = built.timed ? await openStage(document, request.direction) : undefined;
          look = timeline
            ? await lookAtStage(document, timeline, { width, height: request.height, moments: request.moments, close: request.close, listen: request.listen })
            : await lookAtDocument(document, { width, settleMs, ...(played ? { seconds: played } : {}) });
        } catch (error) {
          look = { error: error instanceof Error ? error.message : String(error) };
        }
        const report = parseReport({ result: await document.evaluate(READ_REPORT).catch(() => undefined) });
        if ("error" in look) return { ok: false, error: look.error, ...about(report) };
        return {
          ok: true,
          dataUrl: look.dataUrl || undefined,
          blank: report.blank || look.flat ? true : undefined,
          contentHeight: report.height,
          ...(look.findings.length ? { findings: look.findings } : {}),
          ...(look.timeline ? { timeline: look.timeline } : {}),
          ...(look.moments ? { moments: look.moments } : {}),
          ...(look.sound ? { sound: look.sound } : {}),
          ...(look.tracks ? { tracks: look.tracks } : {}),
          ...(look.clips ? { clips: look.clips } : {}),
          ...(look.facts === undefined ? {} : { facts: look.facts }),
          ...(look.still ? { still: look.still } : {}),
          ...about(report),
          width,
          height: look.timeline ? undefined : height,
        };
      });
    }
    return await renderByDispatch(runner, built, { width, height, settleMs }, options, about);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The route for a runner that only takes browser actions: one still, at the agent's own page. */
async function renderByDispatch(
  runner: BrowserRunner,
  built: Extract<BuiltPreview, { ok: true }>,
  { width, height, settleMs }: { width: number; height: number; settleMs: number },
  options: PreviewOpenOptions,
  about: (report: FrameReport) => Partial<PreviewRenderResult>,
): Promise<PreviewRenderResult> {
  // The document routinely exceeds 240 KB once the project stylesheet and inlined fonts are in
  // it, which is past what data: navigation handles reliably. A short-lived, unguessable loopback
  // URL avoids granting file: access; its CSP and exact-origin scope contain model-authored code.
  const { page, policy } = await previewPage(built, options.projectCss ?? "", "");
  const { url, scope, close } = await servePage(page, policy);
  try {
    // Sizing first, so the capture reflects the frame the preview will actually live in. A runner
    // that predates this action (or a remote bridge that lacks it) just reports failure and the
    // render proceeds at the default viewport — worth less, but not worth aborting over.
    await runner.dispatch("set_viewport", { width, height }, options.signal, scope).catch(() => undefined);

    const navigation = await runner.dispatch("navigate", { url }, options.signal, scope) as
      { ok?: boolean; error?: string } | null;
    if (navigation && navigation.ok === false) {
      return { ok: false, error: navigation.error ?? "Preview navigation failed." };
    }
    if (settleMs > 0) await runner.dispatch("wait", { timeoutMs: settleMs }, options.signal, scope);

    const read = await runner.dispatch("evaluate", { script: READ_REPORT }, options.signal, scope) as { ok?: boolean; result?: unknown } | null;
    const report = parseReport(read);
    const shot = await runner.dispatch("screenshot", { fullPage: false }, options.signal, scope) as
      { ok?: boolean; dataUrl?: string; error?: string } | null;
    if (!shot || shot.ok === false || !shot.dataUrl) {
      return { ok: false, error: shot?.error ?? "Preview screenshot failed.", ...about(report) };
    }
    return { ok: true, dataUrl: shot.dataUrl, blank: report.blank ? true : undefined, contentHeight: report.height, ...about(report), width, height };
  } finally {
    await close().catch(() => undefined);
  }
}

const READ_REPORT = "JSON.stringify(window.__preview || {})";

interface FrameReport { errors: string[]; warnings: string[]; blank?: boolean; height?: number }

/** ChromiumRunner returns `{ ok, result }`; a bridge implementation may use `value`. */
function parseReport(result: { value?: unknown; result?: unknown } | null): FrameReport {
  const raw = result?.result ?? result?.value;
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String).slice(0, 10) : []);
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) as Record<string, unknown> : {};
    return {
      errors: strings(parsed["errors"]),
      warnings: strings(parsed["warnings"]),
      ...(typeof parsed["blank"] === "boolean" ? { blank: parsed["blank"] } : {}),
      ...(typeof parsed["height"] === "number" ? { height: parsed["height"] } : {}),
    };
  } catch { return { errors: [], warnings: [] }; }
}
