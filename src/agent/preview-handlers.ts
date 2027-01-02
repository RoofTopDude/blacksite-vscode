/* What the agent does with a preview before and after anybody sees it: look at it, save it to a
 * file, keep it in the project's library and find it again. */
import * as path from "node:path";
import { describeChoice, fillFromLibrary, isKeepable, Library, LIBRARY_DIR, LIBRARY_KINDS, librarySlug, type LibraryItem, type LibraryKind, type OfferedPreview } from "../library/library.js";
import type { CloseLook, MomentRequest } from "../preview-capture.js";
import { buildSandboxPreview, renderPreview, type PreviewBuildDeps } from "../preview-render.js";
import { describeSave, savePreview, type SaveRequest } from "../preview-save.js";
import { describeAnswer, isDrawnPreview, previewType, questionKind, readPreview, type QCardPreview, type QCardQuestion, type QuestionAnswer } from "../shared/questions.js";
import type { AgentEvent } from "./contracts.js";
import { browserFor, fail, mayWrite, NO_BROWSER, number, target, text } from "./handler-parts.js";
import { recordUiPreferenceFromAnswer } from "./question-card.js";
import type { Payload, ToolCall, ToolHandler, ToolHost } from "./tool-host.js";

/** Drawn by the card without a sandbox, and still worth looking at first. */
const LOOKED_AT: ReadonlySet<string> = new Set(["video", "image", "chart", "diagram"]);
/** Says how far a long job is, in the row of its call. */
const teller = (host: ToolHost, { tc }: ToolCall) => (said: string): void => { host.opts.onToolOutput?.({ toolCallId: tc.id, toolName: tc.name, stream: "stdout", text: `${said}\n` }); };

/** What making a preview can need: a deck draws its diagrams and cuts its clips on the way. */
const buildDeps = (host: ToolHost, call: ToolCall): PreviewBuildDeps => ({ runner: browserFor(host), signal: host.signal, projectCss: host.projectCss().css, onProgress: teller(host, call) });

/** The preview a call describes, with anything it names from the library filled in. */
function requested(host: ToolHost, payload: Payload): QCardPreview | { error: string } {
  const preview = readPreview(payload);
  if (!preview) return { error: "Nothing to show: give `type` and `content`, `mount`, or the name of a `library` item." };
  const missing = fillFromLibrary(host.opts.workspaceRoot, preview);
  return missing ? { error: missing } : preview;
}

const isProblem = (value: QCardPreview | { error: string }): value is { error: string } => "error" in value;

export const renderUiPreview: ToolHandler = async (host, call) => {
  const { payload } = call;
  const runner = browserFor(host);
  if (!runner) return fail(`${NO_BROWSER} Author the preview conservatively and tell the user it could not be verified.`);
  const preview = requested(host, payload);
  if (isProblem(preview)) return fail(preview.error);
  if (isDrawnPreview(preview) && !LOOKED_AT.has(previewType(preview))) {
    return fail(`A ${previewType(preview)} preview is drawn by the card itself, so there is nothing to render here. Put it straight on the question; it is checked before the card is shown.`);
  }
  const at = Array.isArray(payload["at"]) ? payload["at"] as MomentRequest[] : payload["at"] !== undefined ? [payload["at"] as MomentRequest] : undefined;
  const { still: _still, ...rendered } = await renderPreview(runner, {
    ...preview,
    type: previewType(preview),
    height: number(payload["height"]),
    settleMs: number(payload["settleMs"]),
    ...(at?.length ? { moments: at } : {}),
    ...(Array.isArray(payload["close"]) && payload["close"].length ? { close: payload["close"] as CloseLook[] } : {}),
    ...(text(payload["against"]) ? { against: text(payload["against"]) } : {}),
    ...(number(payload["fps"]) ? { fps: number(payload["fps"]) } : {}),
    listen: host.takes("audio", "audio/wav"),
  }, { workspaceRoot: host.opts.workspaceRoot, projectCss: host.projectCss().css, signal: host.signal, onProgress: teller(host, call) });
  host.noteBrowserResult(rendered);
  return rendered;
};

export async function* exportUiPreview(host: ToolHost, call: ToolCall): AsyncGenerator<AgentEvent, unknown> {
  const { payload } = call;
  const root = host.opts.workspaceRoot;
  if (!root) return fail("Saving a preview needs an open workspace folder.");
  const output = target(root, payload["path"]);
  if ("error" in output) return fail(output.error);
  const runner = browserFor(host);
  if (!runner) return fail(NO_BROWSER);
  const preview = requested(host, payload);
  if (isProblem(preview)) return fail(preview.error);
  const refused = yield* mayWrite(host, call, output.relative, `Save ${output.relative} with ${describeSave(output.file)} drawn from a preview`);
  if (refused) return refused;

  const given = (value: unknown): string | number | undefined => (typeof value === "number" ? value : text(value));
  const result = await savePreview(runner, preview, {
    file: output.file,
    only: text(payload["only"]),
    width: number(payload["width"]),
    height: number(payload["height"]),
    fps: number(payload["fps"]),
    from: given(payload["from"]),
    to: given(payload["to"]),
    at: given(payload["at"]),
    shot: text(payload["shot"]),
    samples: number(payload["samples"]),
    ...(payload["theme"] === "dark" || payload["theme"] === "light" ? { theme: payload["theme"] } : {}),
  } satisfies SaveRequest, { workspaceRoot: root, projectCss: host.projectCss().css, signal: host.signal, onProgress: teller(host, call) });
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

/** Checks that a preview works and what it looks like, before it is kept or shown. */
async function check(host: ToolHost, call: ToolCall, given: QCardPreview): Promise<{ error: string } | { picture?: string; seen: Payload }> {
  const deps = buildDeps(host, call);
  const { runner } = deps;
  const type = previewType(given);
  if (type === "deck") {
    // Looked at slide by slide, which finds more than playing it does.
    if (!runner?.withDocument) return { seen: {} };
    const { still, ok, error, findings, slides } = await renderPreview(runner, { ...given, type }, { ...deps, workspaceRoot: host.opts.workspaceRoot });
    if (!ok) return { error: error ?? "It could not be drawn." };
    return { ...(still ? { picture: still } : {}), seen: { ...(findings ? { findings } : {}), slides: slides?.length } };
  }
  if (isDrawnPreview(given)) {
    if (!LOOKED_AT.has(type) || !runner?.withDocument) return { seen: {} };
    const drawn = await renderPreview(runner, { ...given, type }, { ...deps, workspaceRoot: host.opts.workspaceRoot });
    return drawn.ok ? { ...(drawn.still ?? drawn.dataUrl ? { picture: drawn.still ?? drawn.dataUrl } : {}), seen: drawn.findings ? { findings: drawn.findings } : {} } : { error: drawn.error ?? "It could not be drawn." };
  }
  const built = await buildSandboxPreview(host.opts.workspaceRoot, given, deps);
  if (!built.ok) return { error: built.error };
  if (!runner?.withDocument) return { seen: {} };
  const drawn = await renderPreview(runner, { ...given, height: given.height }, { projectCss: host.projectCss().css, signal: host.signal, built });
  host.noteBrowserResult(drawn);
  if (drawn.previewErrors?.length) return { error: `it fails when it runs: ${drawn.previewErrors.slice(0, 3).join(" · ")}` };
  return { ...(drawn.still ? { picture: drawn.still } : {}), seen: { ...(drawn.findings ? { findings: drawn.findings } : {}), ...(drawn.facts === undefined ? {} : { facts: drawn.facts }) } };
}

export const librarySave: ToolHandler = async (host, call) => {
  const { payload } = call;
  const library = new Library(host.opts.workspaceRoot);
  const kind = LIBRARY_KINDS.find((known) => known === payload["kind"]);
  const given = payload["preview"] === undefined ? undefined : readPreview(payload["preview"]);
  if (payload["preview"] !== undefined && !given) return fail("`preview` is empty. Write it the way an option's preview is, or leave it out to change the words on an item that is already kept.");
  if (given) {
    const missing = fillFromLibrary(host.opts.workspaceRoot, given);
    if (missing) return fail(missing);
  }
  const checked = given && await check(host, call, given);
  if (checked && "error" in checked) return fail(`It was not kept, because it does not work: ${checked.error}`);
  const saved = library.save({
    name: text(payload["name"]),
    title: text(payload["title"]),
    ...(kind ? { kind: kind as LibraryKind } : {}),
    about: text(payload["about"]),
    ...(Array.isArray(payload["tags"]) ? { tags: payload["tags"].map(String).filter((tag) => tag.trim()).slice(0, 12) } : {}),
    ...(given ? { preview: given } : {}),
    ...(checked?.picture ? { picture: checked.picture } : {}),
    replace: payload["replace"] === true,
  });
  return saved.ok ? { ok: true, created: saved.created, ...describeItem(saved.item), ...checked?.seen } : saved;
};

/**
 * Puts a finished piece in the reply, live. It is kept in the library first, and the reply shows the
 * library's item: the transcript then holds a name instead of a scene, and still shows it next week.
 */
export const showUi: ToolHandler = async (host, call) => {
  const { payload } = call;
  const root = host.opts.workspaceRoot;
  if (!root) return fail("Showing something in the reply keeps it in the project's library, which needs an open workspace folder.");
  const library = new Library(root);
  const existing = text(payload["library"]);
  const title = text(payload["title"]);
  if (existing) {
    const found = library.preview(existing);
    if ("error" in found) return fail(found.error);
    return { ok: true, shown: true, library: existing, title: title ?? found.item.title, kind: found.item.kind, type: previewType(found.preview), ...(found.item.about ? { about: found.item.about } : {}), note: "It is in the reply now and stays there, so it needs no second showing before you ask about it." };
  }
  const given = readPreview(payload);
  if (!given) return fail("Nothing to show: give `type` and `content`, `mount`, or the name of a `library` item.");
  if (!isKeepable(given)) return fail(`A ${previewType(given)} belongs in the reply itself, as text or a fenced block.`);
  const name = librarySlug(text(payload["name"]) ?? title ?? "");
  if (!name) return fail("Give it a `title`: what the user reads above it.");
  const checked = await check(host, call, given);
  if ("error" in checked) return fail(`It was not shown, because it does not work: ${checked.error}`);
  // The next version of the same piece takes its place; something else of that name is left alone.
  const before = library.read(name);
  const free = !before || payload["replace"] === true ? name : Array.from({ length: 200 }, (_, index) => `${name}-${index + 2}`).find((each) => !library.read(each)) ?? name;
  const saved = library.save({ name: free, title: title ?? name, about: text(payload["about"]), preview: given, ...(checked.picture ? { picture: checked.picture } : {}), replace: payload["replace"] === true });
  if (!saved.ok) return saved;
  return {
    ok: true, shown: true, library: saved.item.name, title: saved.item.title, kind: saved.item.kind, type: previewType(given), ...(saved.item.about ? { about: saved.item.about } : {}),
    ...checked.seen, note: `It is in the reply now, and in the library as "${saved.item.name}". Do not repeat its content; say in a sentence what to look at. To change it, call this again with \`name\`: "${saved.item.name}" and \`replace\`: true.`,
  };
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
