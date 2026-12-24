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
import { buildSandboxPreview, CARD_PREVIEW_WIDTH, renderPreview } from "./preview-render.js";
import { isDrawnPreview, parseSwatches, previewType, type QCardPreview, type QCardQuestion } from "./shared/questions.js";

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
  checkDiagram?: (source: string, language: "mermaid" | "chart") => Promise<Record<string, unknown>>;
  /** Draws sandboxed previews out of sight. Absent when there is no local browser. */
  runner?: BrowserRunner;
  signal?: AbortSignal;
  /** Longest the user waits for their question while previews are checked. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** Pages open at once. More than this and they slow each other down. */
const CONCURRENCY = 3;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".avif": "image/avif", ".bmp": "image/bmp",
};

function loadImage(workspaceRoot: string, preview: QCardPreview): string | null {
  const content = (preview.content ?? "").trim();
  if (/^data:image\/[a-z+.-]+[;,]/i.test(content)) {
    preview.src = content;
    return null;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(content)) return "Previews have no network. Give the path of an image in the workspace.";
  if (!workspaceRoot) return "An image preview needs an open workspace folder.";
  const file = path.resolve(workspaceRoot, content);
  const mime = IMAGE_TYPES[path.extname(file).toLowerCase()];
  if (!mime) return `"${content}" is not an image type the card can show (${Object.keys(IMAGE_TYPES).join(", ")}).`;
  if (!isPhysicallyWithinWorkspace(workspaceRoot, file)) return `"${content}" is outside the workspace.`;
  try {
    const { size } = fs.statSync(file);
    if (size > MAX_IMAGE_BYTES) return `"${content}" is ${(size / 1024 / 1024).toFixed(1)} MB; the card shows images up to 3 MB.`;
    preview.src = `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
    return null;
  } catch {
    return `"${content}" does not exist in the workspace.`;
  }
}

async function checkDrawn(preview: QCardPreview, deps: PreviewPreparation): Promise<string | null> {
  const type = previewType(preview);
  const content = preview.content ?? "";
  if (type === "image") return loadImage(deps.workspaceRoot, preview);
  if (type === "colors") return parseSwatches(content).length ? null : "No colours were found. Write one per line, optionally named: `Accent: #7c5cff`.";
  if ((type === "diagram" || type === "chart") && deps.checkDiagram) {
    const checked = await deps.checkDiagram(content, type === "chart" ? "chart" : "mermaid").catch(() => null);
    if (checked?.["ok"] === false) {
      const line = typeof checked["line"] === "number" ? ` (line ${checked["line"]})` : "";
      return `The ${type} does not parse${line}: ${String(checked["error"] ?? "unknown error").slice(0, 400)}`;
    }
  }
  return null;
}

/** Build the preview in place, draw it, and say what is wrong with it. */
async function checkSandboxed(preview: QCardPreview, deps: PreviewPreparation, signal: AbortSignal): Promise<string | null> {
  const built = await buildSandboxPreview(deps.workspaceRoot, preview);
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
  if (!deps.runner?.renderDocument) return null;
  // Already bundled, so the renderer is given it as finished markup and must not build it again.
  const shown = await drawBuilt(deps.runner, preview, deps.projectCss, signal);
  if (!shown.ok) return null;
  if (shown.previewErrors?.length) return shown.previewErrors.slice(0, 3).join(" · ");
  if (shown.blank) return "It rendered nothing visible. A script has to draw into document.body, or `export default` a component.";
  return null;
}

function drawBuilt(runner: BrowserRunner, preview: QCardPreview, projectCss: string | undefined, signal: AbortSignal) {
  return renderPreview(runner, {
    type: preview.code ? "script" : "html",
    html: preview.html,
    code: preview.code,
    width: preview.width ?? CARD_PREVIEW_WIDTH,
    height: preview.height,
  }, { projectCss, signal, prebuilt: { css: preview.mountCss } });
}

/**
 * Prepare every preview in place. Returns the ones that would not have shown; those previews keep
 * their place on the question with `problem` set and nothing to draw.
 *
 * Only a preview known to be broken is a problem. When there is no browser to check with, or the
 * time runs out, it is shown unchecked: the frame reports for itself if it fails.
 */
export async function prepareQuestionPreviews(questions: QCardQuestion[], deps: PreviewPreparation): Promise<PreviewProblem[]> {
  const jobs: Array<{ where: string; preview: QCardPreview }> = [];
  questions.forEach((question, index) => {
    if (question.preview) jobs.push({ where: `question ${index + 1}`, preview: question.preview });
    for (const option of question.options) {
      if (option.preview) jobs.push({ where: `option "${option.label}"`, preview: option.preview });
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
      const { where, preview } = jobs[at]!;
      let problem: string | null;
      try {
        problem = isDrawnPreview(preview) ? await checkDrawn(preview, deps) : await checkSandboxed(preview, deps, signal);
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error);
      }
      if (problem) problems[at] = { where, problem };
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, work));

  problems.forEach((found, at) => {
    if (!found) return;
    const { preview } = jobs[at]!;
    for (const key of ["content", "html", "code", "mountCss", "src", "mount"] as const) delete preview[key];
    preview.problem = found.problem;
  });
  return problems.filter((found): found is PreviewProblem => !!found);
}

export function describePreviewProblems(problems: PreviewProblem[]): string {
  return problems.map(({ where, problem }) => `- ${where}: ${problem}`).join("\n");
}
