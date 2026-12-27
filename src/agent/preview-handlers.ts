/* What the agent does with a preview before and after anybody sees it: look at it, save it to a
 * file, keep it in the project's library and find it again. */
import * as fs from "node:fs";
import * as path from "node:path";
import { isPhysicallyWithinWorkspace } from "@blacksite/local-runtime";
import type { ApprovalScope } from "../approval-scope.js";
import { describeChoice, fillFromLibrary, Library, LIBRARY_DIR, LIBRARY_KINDS, type LibraryItem, type LibraryKind, type OfferedPreview } from "../library/library.js";
import type { CloseLook, MomentRequest } from "../preview-capture.js";
import { EACH, exportFormat, exportPreview } from "../preview-export.js";
import { buildSandboxPreview, renderPreview } from "../preview-render.js";
import { describeAnswer, isDrawnPreview, previewType, questionKind, readPreview, type QCardPreview, type QCardQuestion, type QuestionAnswer } from "../shared/questions.js";
import type { AgentEvent } from "./contracts.js";
import { recordUiPreferenceFromAnswer } from "./question-card.js";
import type { Payload, ToolCall, ToolHandler, ToolHost } from "./tool-host.js";

const EDIT_WRITE_SCOPE: ApprovalScope = { category: "edit", tier: "write" };
/** Blacksite's own folders: writing there changes nothing of the project's. */
const OWN_FOLDERS = [`${LIBRARY_DIR}/`, ".blacksite/scratch/"];
const NO_BROWSER = "The local browser runtime is unavailable, so previews cannot be drawn out of sight.";

const fail = (error: string): Payload => ({ ok: false, error });
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const number = (value: unknown): number | undefined => (value !== undefined && value !== null && Number.isFinite(Number(value)) ? Number(value) : undefined);

function browserFor(host: ToolHost) {
  return host.browserUnavailable() ? undefined : host.opts.browserRunner;
}

/** The preview a call describes, with anything it names from the library filled in. */
function requested(host: ToolHost, payload: Payload): QCardPreview | { error: string } {
  const preview = readPreview(payload);
  if (!preview) return { error: "Nothing to show: give `type` and `content`, `mount`, or the name of a `library` item." };
  const missing = fillFromLibrary(host.opts.workspaceRoot, preview);
  return missing ? { error: missing } : preview;
}

const isProblem = (value: QCardPreview | { error: string }): value is { error: string } => "error" in value;

export const renderUiPreview: ToolHandler = async (host, { payload }) => {
  const runner = browserFor(host);
  if (!runner) return fail(`${NO_BROWSER} Author the preview conservatively and tell the user it could not be verified.`);
  const preview = requested(host, payload);
  if (isProblem(preview)) return fail(preview.error);
  if (isDrawnPreview(preview) && previewType(preview) !== "video") {
    return fail(`A ${previewType(preview)} preview is drawn by the card itself, so there is nothing to render here. Put it straight on the question; it is checked before the card is shown.`);
  }
  const at = Array.isArray(payload["at"]) ? payload["at"] as MomentRequest[] : payload["at"] !== undefined ? [payload["at"] as MomentRequest] : undefined;
  const { still: _still, ...rendered } = await renderPreview(runner, {
    ...preview,
    height: number(payload["height"]),
    settleMs: number(payload["settleMs"]),
    ...(at?.length ? { moments: at } : {}),
    ...(Array.isArray(payload["close"]) && payload["close"].length ? { close: payload["close"] as CloseLook[] } : {}),
    listen: host.takes("audio", "audio/wav"),
  }, { workspaceRoot: host.opts.workspaceRoot, projectCss: host.projectCss().css, signal: host.signal });
  host.noteBrowserResult(rendered);
  return rendered;
};

export async function* exportUiPreview(host: ToolHost, { tc, payload }: ToolCall): AsyncGenerator<AgentEvent, unknown> {
  const root = host.opts.workspaceRoot;
  const target = text(payload["path"]);
  if (!target) return fail("Give the `path` to save to.");
  if (!root) return fail("Saving a preview needs an open workspace folder.");
  const file = path.resolve(root, target);
  if (!isPhysicallyWithinWorkspace(root, file)) return fail(`"${target}" is outside the workspace.`);
  const relative = path.relative(root, file).split(path.sep).join("/");
  const runner = browserFor(host);
  if (!runner) return fail(NO_BROWSER);
  const preview = requested(host, payload);
  if (isProblem(preview)) return fail(preview.error);
  if (isDrawnPreview(preview)) return fail(`A ${previewType(preview)} preview has nothing to save that is not in the project already.`);
  const format = exportFormat(file);

  if (!host.editsAllowed() && !OWN_FOLDERS.some((folder) => relative.startsWith(folder))) {
    const what = format === "wav" ? "sound" : format === "glb" ? "3D model" : format === "png" || format === "jpg" ? "picture" : "video";
    const outcome = yield* host.approve(tc, EDIT_WRITE_SCOPE, `${fs.existsSync(file) ? "Replace" : "Save"} ${relative} with a ${what} drawn from a preview`, undefined, payload);
    if (!outcome.granted) {
      return outcome.deferredMessage
        ? { ok: false, deferred: true, error: outcome.deferredMessage }
        : fail(outcome.deniedByPolicy ? "Saving this file requires approval, and this run has nobody to give it. Save it in the library folder instead." : "User denied saving the file.");
    }
  }

  const built = await buildSandboxPreview(root, preview);
  if (!built.ok) return fail(built.error);
  if (!relative.includes(EACH)) await host.journalBeforeApply(tc)?.([relative]);
  let shown = 0;
  const result = await exportPreview(runner, built, {
    file,
    only: text(payload["only"]),
    width: number(payload["width"]),
    height: number(payload["height"]),
    fps: number(payload["fps"]),
    from: number(payload["from"]),
    to: number(payload["to"]),
    moment: payload["at"] as MomentRequest | undefined,
    samples: number(payload["samples"]),
    direction: preview.direction,
  }, {
    projectCss: host.projectCss().css,
    signal: host.signal,
    onProgress: (done, total) => {
      const share = Math.floor((done / total) * 10);
      if (share === shown) return;
      shown = share;
      host.opts.onToolOutput?.({ toolCallId: tc.id, toolName: tc.name, stream: "stdout", text: `Drew ${done} of ${total} frames\n` });
    },
  });
  if (!result.ok) return result;
  const files = result.files!.map(({ file: saved, name, bytes }) => ({ path: path.relative(root, saved).split(path.sep).join("/"), ...(name ? { name } : {}), bytes }));
  return { ...result, ...(files.length === 1 ? { path: files[0]!.path } : {}), files };
}

// ── The library ─────────────────────────────────────────────────────────────────────────────

/** An item as the agent needs it: what it is, what was decided about it, and how to use it. */
function describeItem(item: LibraryItem): Payload {
  const { name, title, kind, about, tags, source, files, missing, picture, exports, direction, choices, updated } = item;
  return {
    name, title, kind,
    ...(about ? { about } : {}),
    ...(tags.length ? { tags } : {}),
    ...(choices.length ? { decided: choices.slice(0, 3).map(describeChoice) } : {}),
    ...(kind === "kit" ? {} : { show: { library: name } }),
    ...(exports?.length || files.length === 1 ? { import: `library/${name}` } : {}),
    ...(exports?.length ? { exports } : {}),
    ...(source ? { source } : {}),
    ...(files.length ? { files: files.map((file) => file.path) } : {}),
    ...(missing ? { missing } : {}),
    ...(picture ? { picture } : {}),
    ...(direction ? { setByHand: direction } : {}),
    updated: updated.slice(0, 10),
  };
}

export const libraryFind: ToolHandler = (host, { payload }) => {
  const library = new Library(host.opts.workspaceRoot);
  const kind = text(payload["kind"]);
  const { items, total } = library.find({
    query: text(payload["query"]),
    kind,
    chosen: typeof payload["chosen"] === "boolean" ? payload["chosen"] : undefined,
    limit: Math.max(1, Math.min(number(payload["limit"]) ?? 20, 60)),
  });
  if (items.length) return { ok: true, total, items: items.map(describeItem) };
  const all = library.list();
  return {
    ok: true, total: 0, items: [],
    note: all.length
      ? `Nothing matches. The library holds ${all.length} item${all.length === 1 ? "" : "s"}: ${all.slice(0, 20).map((item) => `${item.name} (${item.kind})`).join(", ")}${all.length > 20 ? ", …" : ""}.`
      : `The library is empty. It fills up as the user chooses between previews, with library_save, and with modules written to ${LIBRARY_DIR}/.`,
  };
};

export const librarySave: ToolHandler = async (host, { payload }) => {
  const library = new Library(host.opts.workspaceRoot);
  const kind = LIBRARY_KINDS.find((known) => known === payload["kind"]);
  const given = payload["preview"] === undefined ? undefined : readPreview(payload["preview"]);
  if (payload["preview"] !== undefined && !given) return fail("`preview` is empty. Write it the way an option's preview is, or leave it out to change the words on an item that is already kept.");
  if (given) {
    const missing = fillFromLibrary(host.opts.workspaceRoot, given);
    if (missing) return fail(missing);
  }

  let picture: string | undefined;
  let seen: Payload = {};
  if (given && !isDrawnPreview(given)) {
    const built = await buildSandboxPreview(host.opts.workspaceRoot, given);
    if (!built.ok) return fail(`It was not kept, because it does not work: ${built.error}`);
    const runner = browserFor(host);
    if (runner?.withDocument) {
      const drawn = await renderPreview(runner, { ...given, height: given.height }, { projectCss: host.projectCss().css, signal: host.signal, built });
      host.noteBrowserResult(drawn);
      if (drawn.previewErrors?.length) return fail(`It was not kept, because it fails when it runs: ${drawn.previewErrors.slice(0, 3).join(" · ")}`);
      picture = drawn.still;
      seen = { ...(drawn.findings ? { findings: drawn.findings } : {}), ...(drawn.facts === undefined ? {} : { facts: drawn.facts }) };
    }
  }
  const saved = library.save({
    name: text(payload["name"]),
    title: text(payload["title"]),
    ...(kind ? { kind: kind as LibraryKind } : {}),
    about: text(payload["about"]),
    ...(Array.isArray(payload["tags"]) ? { tags: payload["tags"].map(String).filter((tag) => tag.trim()).slice(0, 12) } : {}),
    ...(given ? { preview: given } : {}),
    ...(picture ? { picture } : {}),
    replace: payload["replace"] === true,
  });
  return saved.ok ? { ok: true, created: saved.created, ...describeItem(saved.item), ...seen } : saved;
};

// ── What the user decided ───────────────────────────────────────────────────────────────────

const FRAMED_WIDTH = 960;
const FRAMED_TIMEOUT_MS = 15_000;

/** What the user framed by hand, drawn from the numbers the agent is about to be given. */
export async function drawWhatWasSet(host: ToolHost, questions: readonly QCardQuestion[], answers: readonly QuestionAnswer[]): Promise<Payload> {
  const runner = browserFor(host);
  const set = questions.flatMap((question, index) => (answers[index]!.directions ?? []).flatMap(({ key, direction }) => {
    const preview = key === undefined ? question.preview : question.options.find((option) => option.key === key)?.preview;
    return preview ? [{ preview, direction, chosen: key === undefined || answers[index]!.keys.includes(key) }] : [];
  }));
  const { preview, direction } = set.find(({ chosen }) => chosen) ?? set[0] ?? {};
  if (!runner?.withDocument || !preview || !direction) return {};
  const others = (direction.cameras ?? []).flatMap(({ shot }) => (shot ? [shot] : []));
  const moments: MomentRequest[] = direction.time !== undefined ? [direction.time] : others.length ? others.slice(0, 4) : ["50%"];
  const { width: _width, height: _height, ...source } = preview;
  const deadline = AbortSignal.timeout(FRAMED_TIMEOUT_MS);
  const drawn = await renderPreview(runner, { ...source, direction, width: FRAMED_WIDTH, moments }, {
    workspaceRoot: host.opts.workspaceRoot, projectCss: host.projectCss().css, signal: host.signal ? AbortSignal.any([host.signal, deadline]) : deadline,
  }).catch(() => undefined);
  return drawn?.ok && drawn.dataUrl ? { dataUrl: drawn.dataUrl, picture: "The preview as the user set it by hand." } : {};
}

/** What an answer says about one of its options. */
function outcomeOf(question: QCardQuestion, answer: QuestionAnswer, key: string): { outcome: "chosen" | "passed"; note?: string } {
  const at = answer.keys.indexOf(key);
  if (questionKind(question) === "rank" && at >= 0) return { outcome: at === 0 ? "chosen" : "passed", note: `ranked ${at + 1} of ${answer.keys.length}` };
  return { outcome: at >= 0 ? "chosen" : "passed", ...(answer.text ? { note: answer.text } : {}) };
}

/**
 * Keeps everything the user was shown, and which of it they picked, before the moment passes.
 * Options that were turned down are kept too: "go back to the other one" is said days later, and
 * by then the call that drew it has long been compacted away.
 *
 * Returns the library names of what was chosen, by question. Best-effort: nothing here may fail a
 * question the user has answered.
 */
export function keepVisualChoices(
  host: ToolHost,
  questions: readonly QCardQuestion[],
  answers: readonly QuestionAnswer[],
  pictures: readonly (ReadonlyMap<string, string> | undefined)[],
): string[][] {
  const library = new Library(host.opts.workspaceRoot);
  const at = new Date().toISOString();
  return questions.map((question, index) => {
    const answer = answers[index]!;
    if (answer.declined) return [];
    const element = question.preferenceKey;
    const shown = question.options.filter((option) => option.preview);
    const asSet = (preview: QCardPreview, key?: string): QCardPreview => {
      const direction = answer.directions?.find((set) => set.key === key)?.direction;
      return direction ? { ...preview, direction } : preview;
    };
    const offered = shown.map((option): OfferedPreview => ({
      preview: asSet(option.preview!, option.key), title: option.label, about: option.description, picture: pictures[index]?.get(option.key), element,
      choice: { question: question.question, at, ...outcomeOf(question, answer, option.key), beside: shown.filter((other) => other !== option).map((other) => other.label) },
    }));
    if (question.preview) {
      offered.push({
        preview: asSet(question.preview), title: question.question.slice(0, 80), picture: pictures[index]?.get(""), element,
        choice: { question: question.question, outcome: "discussed", at, note: describeAnswer(question, answer) },
      });
    }
    let kept: string[] = [];
    try {
      const names = library.recordChoices(offered);
      kept = names.filter((name, at): name is string => !!name && offered[at]!.choice.outcome === "chosen");
    } catch { /* a full disk or a read-only checkout loses the record, not the answer */ }
    const entry = recordUiPreferenceFromAnswer(question, answer, kept);
    if (entry) try { host.opts.memoryProvider?.recordUiPreference?.(entry); } catch { /* the same */ }
    return kept;
  });
}
