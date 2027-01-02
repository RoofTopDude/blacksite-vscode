/**
 * Gets every preview on a question card ready to be looked at, and finds the ones that would not be.
 *
 * A question whose pictures do not load is worse than one without pictures: the user is told to
 * compare things they cannot see, and the agent never hears about it. So each preview is built,
 * then drawn once out of sight in the sandbox the card will use, before the card appears.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { BrowserRunner } from "./chromium-runner.js";
import { isPhysicallyWithinWorkspace } from "@blacksite/local-runtime";
import { fillFromLibrary } from "./library/library.js";
import { buildSandboxPreview, CARD_PREVIEW_WIDTH, renderPreview, type BuiltPreview } from "./preview-render.js";
import { isDiagramSpec } from "./shared/diagram-spec.js";
import { forEditor } from "./video/playable.js";
import { readPictureSeries } from "./video/picture-series.js";
import { withChartData } from "./visuals/chart-data.js";
import { isDrawnPreview, parseSwatches, previewType, readAssets, type QCardPreview, type QCardQuestion } from "./shared/questions.js";

export interface PreviewProblem {
  /** Names the preview the way the agent wrote it: `option "Split view"`, `question 2`. */
  where: string;
  problem: string;
}

export interface PreviewPreparation {
  workspaceRoot: string;
  /** The stylesheet the card will load into the sandbox. */
  projectCss?: string;
  /** Parses Mermaid and chart sources. Absent where the diagram tools are. */
  checkDiagram?: (source: string, language: "mermaid" | "diagram" | "chart") => Promise<Record<string, unknown>>;
  /** Draws sandboxed previews out of sight. Absent when there is no local browser. */
  runner?: BrowserRunner;
  signal?: AbortSignal;
  /** Told how each preview looked, by question and option key. */
  onPicture?: (question: number, option: string | undefined, dataUrl: string) => void;
  /** Build them and leave it at that: they have been looked at before. */
  unchecked?: boolean;
  /** Longest the user waits for their question while previews are checked. */
  timeoutMs?: number;
}

/** Enough for a card of film scenes, which take a few seconds each to make their first picture. */
const DEFAULT_TIMEOUT_MS = 25_000;
/** Where a scene is looked at before the user sees it: enough to notice one that is dark throughout. */
const CHECKED_MOMENTS = ["25%", "50%", "80%"];
/** What one card may carry in all. Every preview on it is alive in the chat page at once. */
const MAX_CARD_CHARS = 64 * 1024 * 1024;
/** Pages open at once. More than this and they slow each other down. */
const CONCURRENCY = 3;
/** What the card can show as it is, and how large a file of it may be. */
const MEDIA: Record<"image" | "video", { megabytes: number; types: Record<string, string> }> = {
  image: {
    megabytes: 3,
    types: {
      ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
      ".webp": "image/webp", ".svg": "image/svg+xml", ".avif": "image/avif", ".bmp": "image/bmp",
    },
  },
  video: { megabytes: 24, types: { ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/mp4" } },
};

async function loadMedia(preview: QCardPreview, kind: "image" | "video", { workspaceRoot, runner }: PreviewPreparation, signal: AbortSignal): Promise<string | null> {
  const { megabytes, types } = MEDIA[kind];
  const written = (preview.content ?? "").trim();
  if (written.startsWith("data:") && new RegExp(`^data:${kind}/[a-z+.-]+[;,]`, "i").test(written)) {
    preview.src = written;
    return null;
  }
  const content = readAssets(written)[0]?.path ?? "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(content)) return `Previews have no network. Give the path of ${kind === "image" ? "an image" : "a video"} in the workspace.`;
  if (!workspaceRoot) return `${kind === "image" ? "An image" : "A video"} preview needs an open workspace folder.`;
  let file = path.resolve(workspaceRoot, content);
  let mime = types[path.extname(file).toLowerCase()];
  // Numbered pictures become a video below, when there is a browser to make it with.
  const pictures = kind === "video" && !mime && runner?.withDocument ? readPictureSeries(file) : undefined;
  if (pictures && "error" in pictures) return pictures.error;
  if (pictures) mime = "video/mp4";
  if (!mime) return `"${content}" is not ${kind === "image" ? "an image" : "a video"} type the card can show (${Object.keys(types).join(", ")}).`;
  if (!isPhysicallyWithinWorkspace(workspaceRoot, file)) return `"${content}" is outside the workspace.`;
  if (kind === "video" && runner?.withDocument && fs.existsSync(file)) {
    // Without a copy it is sent as it is, and the card says so if VS Code cannot play it.
    const copy = await forEditor(runner, workspaceRoot, file, signal).catch(() => null);
    if (copy && "error" in copy && (pictures || /minutes long/.test(copy.error))) return `"${content}": ${copy.error}`;
    if (copy && "file" in copy && copy.file !== file) { file = copy.file; mime = "video/mp4"; }
  }
  try {
    const { size } = fs.statSync(file);
    if (size > megabytes * 1024 * 1024) return `"${content}" is ${(size / 1024 / 1024).toFixed(1)} MB; the card shows ${kind}s up to ${megabytes} MB.`;
    preview.src = `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
    return null;
  } catch {
    return `"${content}" does not exist in the workspace.`;
  }
}

async function checkDrawn(preview: QCardPreview, deps: PreviewPreparation, signal: AbortSignal): Promise<string | null> {
  const type = previewType(preview);
  if (type === "chart") {
    const filled = withChartData(deps.workspaceRoot, preview.content ?? "");
    if (!filled.ok) return filled.error;
    preview.content = filled.source;
  }
  const content = preview.content ?? "";
  if (type === "image" || type === "video") return loadMedia(preview, type, deps, signal);
  if (type === "colors") return parseSwatches(content).length ? null : "No colours were found. Write one per line, optionally named: `Accent: #7c5cff`.";
  if ((type === "diagram" || type === "chart") && deps.checkDiagram) {
    const checked = await deps.checkDiagram(content, type === "chart" ? "chart" : isDiagramSpec(content) ? "diagram" : "mermaid").catch(() => null);
    if (checked?.["ok"] === false) {
      const line = typeof checked["line"] === "number" ? ` (line ${checked["line"]})` : "";
      return `The ${type} does not parse${line}: ${String(checked["error"] ?? "unknown error").slice(0, 400)}`;
    }
  }
  return null;
}

/** Build the preview in place, draw it, and say what is wrong with it. */
async function checkSandboxed(preview: QCardPreview, deps: PreviewPreparation, signal: AbortSignal, onPicture: (dataUrl: string) => void): Promise<string | null> {
  const built = await buildSandboxPreview(deps.workspaceRoot, preview, { runner: deps.runner, signal, projectCss: deps.projectCss });
  if (!built.ok) return built.error;
  // The card gets finished markup and code only: it has no files to resolve anything against, and
  // the source would travel to the webview twice.
  preview.type = previewType(preview);
  preview.html = built.html;
  preview.code = built.code;
  preview.mountCss = built.css;
  delete preview.content;
  delete preview.mount;
  delete preview.resolveFrom;

  // Only a runner that can draw privately. The other route goes through the agent's own browser
  // page and would raise an approval for a document the host wrote.
  if (!deps.runner?.withDocument || deps.unchecked) return null;
  const shown = await drawBuilt(deps.runner, preview, built, deps.projectCss, signal);
  // A stage that will not start is broken. Anything else that stops the check (no browser, no time
  // left) says nothing about the preview.
  if (!shown.ok) return built.timed && /^The stage /.test(shown.error ?? "") ? shown.error! : null;
  if (shown.previewErrors?.length) return shown.previewErrors.slice(0, 3).join(" · ");
  if (shown.timeline?.kind === "sound" && shown.sound?.peakDb === -Infinity) return shown.findings![0]!;
  if (shown.blank && shown.findings?.length) return shown.findings[0]!;
  if (shown.still && !shown.blank) {
    onPicture(shown.still);
    if (shown.timeline?.kind === "scene") preview.poster = shown.still;
  }
  if (shown.blank) return "It rendered nothing visible. A script has to draw into document.body, or `export default` a component.";
  return null;
}

function drawBuilt(runner: BrowserRunner, preview: QCardPreview, built: BuiltPreview, projectCss: string | undefined, signal: AbortSignal) {
  return renderPreview(runner, {
    width: preview.width ?? CARD_PREVIEW_WIDTH,
    height: preview.height,
    direction: preview.direction,
    ...(built.ok && built.timed ? { moments: CHECKED_MOMENTS } : {}),
  }, { projectCss, signal, built });
}

/** Get one preview ready to draw, in place. Returns why it cannot be, or null. */
export async function preparePreview(preview: QCardPreview, deps: PreviewPreparation, signal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS), onPicture: (dataUrl: string) => void = () => undefined): Promise<string | null> {
  try {
    return fillFromLibrary(deps.workspaceRoot, preview)
      ?? (isDrawnPreview(preview) ? await checkDrawn(preview, deps, signal) : await checkSandboxed(preview, deps, signal, onPicture));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Prepare every preview in place. Returns the ones that would not have shown; those previews keep
 * their place on the question with `problem` set and nothing to draw.
 *
 * Only a preview known to be broken is a problem. When there is no browser to check with, or the
 * time runs out, it is shown unchecked: the frame reports for itself if it fails.
 */
export async function prepareQuestionPreviews(questions: QCardQuestion[], deps: PreviewPreparation): Promise<PreviewProblem[]> {
  const jobs: Array<{ where: string; preview: QCardPreview; question: number; option?: string }> = [];
  questions.forEach((question, index) => {
    if (question.preview) jobs.push({ where: `question ${index + 1}`, preview: question.preview, question: index });
    for (const option of question.options) {
      if (option.preview) jobs.push({ where: `option "${option.label}"`, preview: option.preview, question: index, option: option.key });
    }
  });
  if (!jobs.length) return [];

  const deadline = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = deps.signal ? AbortSignal.any([deps.signal, deadline]) : deadline;
  const problems: Array<PreviewProblem | undefined> = new Array(jobs.length).fill(undefined);
  let next = 0;
  const work = async (): Promise<void> => {
    while (next < jobs.length) {
      const at = next++;
      const { where, preview, question, option } = jobs[at]!;
      const problem = await preparePreview(preview, deps, signal, (dataUrl) => deps.onPicture?.(question, option, dataUrl));
      if (problem) problems[at] = { where, problem };
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, work));

  let carried = 0;
  jobs.forEach(({ where, preview }, at) => {
    if (problems[at]) return;
    const size = [preview.content, preview.html, preview.code, preview.mountCss, preview.src, preview.poster].reduce((sum, part) => sum + (part?.length ?? 0), 0);
    if (carried + size <= MAX_CARD_CHARS) carried += size;
    else problems[at] = { where, problem: `The previews on this card come to more than ${MAX_CARD_CHARS / 1024 / 1024} MB together, and this one did not fit. Use smaller files, or ask in two cards.` };
  });

  problems.forEach((found, at) => {
    if (!found) return;
    const { preview } = jobs[at]!;
    for (const key of ["content", "html", "code", "mountCss", "src", "mount", "poster", "direction"] as const) delete preview[key];
    preview.problem = found.problem;
  });
  return problems.filter((found): found is PreviewProblem => !!found);
}

export function describePreviewProblems(problems: PreviewProblem[]): string {
  return problems.map(({ where, problem }) => `- ${where}: ${problem}`).join("\n");
}
