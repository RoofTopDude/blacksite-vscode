/**
 * Questions the agent puts to the user: what one looks like, how a loosely written one is put
 * right, and what an answer is.
 *
 * Shared by the host and the webview, so the form that collects an answer and the code that checks
 * it cannot disagree about what counts as one.
 *
 * The input is written by a model, by hand, as nested JSON. In practice it arrives as a bare list
 * of strings, with `title` for `label`, without keys, with the whole array wrapped in a string, or
 * with the question at the top level. Every one of those is a question somebody could answer, so
 * {@link repairQuestionInput} turns them into one instead of sending the agent round again.
 */

import { describeDirection, readPreviewDirection, type PreviewDirection } from "./preview-direction.js";

/** One in-memory edit applied while building a component preview. See src/preview-build.ts. */
export interface QCardPreviewPatch {
  file: string;
  find: string;
  replace: string;
  all?: boolean;
}

/** Renders a preview from the project's real component source rather than from hand-written code.
 *  See src/preview-build.ts for why this exists. */
export interface QCardPreviewMount {
  entry: string;
  export?: string;
  props?: unknown;
  patch?: QCardPreviewPatch[];
  renderer?: "react" | "dom";
}

/** Drawn by the card itself: nothing runs, so nothing can fail at the moment the user looks. */
export const DRAWN_PREVIEW_TYPES = ["diagram", "chart", "code", "colors", "image", "video", "markdown"] as const;
/** Drawn inside the sandboxed frame. */
export const SANDBOX_PREVIEW_TYPES = ["html", "script", "component", "model", "audio", "deck"] as const;
export const PREVIEW_TYPES = [...SANDBOX_PREVIEW_TYPES, ...DRAWN_PREVIEW_TYPES] as const;
export type QCardPreviewType = (typeof PREVIEW_TYPES)[number];

export interface QCardPreview {
  type?: QCardPreviewType;
  /** What to show, in the form `type` names. */
  content?: string;
  /** Syntax for `code` content. */
  language?: string;
  /** Frame height. Left out, the frame fits its content. */
  height?: number;
  /** Lay the preview out at this width and scale it down to fit, for a whole page or screen. */
  width?: number;

  /** Custom document shell for `script` content; for `html` content the host fills this in. */
  html?: string;
  /** Module code. The host bundles `script` content and `component` mounts into this. */
  code?: string;
  /** Workspace-relative package or directory used to resolve imports in script content. */
  resolveFrom?: string;
  mount?: QCardPreviewMount;
  /** Show this item from the project's library again (src/library/library.ts), in place of the rest. */
  library?: string;
  /** Camera and sliders set by hand, for a scene on a stage. Drawn in place of what its source says. */
  direction?: PreviewDirection;

  /** Host-filled: how a scene looks, shown until the live one has drawn. */
  poster?: string;
  /** Host-filled: CSS from a component build's imports. */
  mountCss?: string;
  /** Host-filled: the data URL an `image` or `video` preview shows. */
  src?: string;
  /** Host-filled: why this preview is not shown. The option stays answerable without it. */
  problem?: string;
  /** Accepted from older calls; the frame now fits its content, so it no longer does anything. */
  expandHint?: boolean;
}

export interface QCardOption {
  key: string;
  label: string;
  description?: string;
  recommended?: boolean;
  pros?: string[];
  cons?: string[];
  /** Workspace paths this choice would touch, shown as links. */
  files?: string[];
  preview?: QCardPreview;
}

export interface QCardScale {
  min: number;
  max: number;
  step: number;
  default?: number;
  minLabel?: string;
  maxLabel?: string;
  unit?: string;
}

export const QUESTION_KINDS = ["choose", "rank", "scale", "text"] as const;
export type QCardKind = (typeof QUESTION_KINDS)[number];

export interface QCardQuestion {
  question: string;
  /** How it is answered. Absent means "choose". */
  kind?: QCardKind;
  options: QCardOption[];
  context?: string;
  multiSelect?: boolean;
  scale?: QCardScale;
  /** Greyed example text for a written answer. */
  placeholder?: string;
  /** Shown above the answer; on a scale it follows the slider. */
  preview?: QCardPreview;
  /** Stable identity for the thing being decided ("chat.message-bubble", "map.node-card"), used
   *  to persist the answer into .blacksite/ui-preferences.json and to supersede an earlier answer
   *  about the same element rather than stacking a second one beside it. */
  preferenceKey?: string;
}

export interface AnswerDirection { key?: string; direction: PreviewDirection }

/** What the user said to one question. */
export interface QuestionAnswer {
  /** Chosen option keys; for a ranking, every key in order. */
  keys: string[];
  /** The user's own words: a written answer, or what they typed instead of an option. */
  text?: string;
  /** Position on a scale. */
  value?: number;
  /** What the user set by hand on a preview: an option's, or without `key` the question's own. */
  directions?: AnswerDirection[];
  /** The user chose not to answer. */
  declined?: boolean;
}

export const MAX_QUESTIONS = 6;
export const MAX_OPTIONS = 8;
export const MAX_ANSWER_CHARS = 4_000;

export function questionKind(question: Pick<QCardQuestion, "kind">): QCardKind {
  return question.kind ?? "choose";
}

export function isDrawnPreview(preview: QCardPreview): boolean {
  return (DRAWN_PREVIEW_TYPES as readonly string[]).includes(previewType(preview));
}

/** The preview's type, worked out for a payload that predates `type`. */
export function previewType(preview: QCardPreview): QCardPreviewType {
  if (preview.type) return preview.type;
  if (preview.mount) return "component";
  if ((preview.code ?? "").trim()) return "script";
  return "html";
}

// ── Repair ──────────────────────────────────────────────────────────────────────────────────────

type Loose = Record<string, unknown>;

function isRecord(value: unknown): value is Loose {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstText(source: Loose, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = source[name];
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
  }
  return undefined;
}

function firstNumber(source: Loose, names: readonly string[]): number | undefined {
  for (const name of names) {
    const value = source[name];
    const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
    if (typeof parsed === "number" && Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isYes(value: unknown): boolean {
  return value === true || (typeof value === "string" && /^(true|yes)$/i.test(value.trim()));
}

function textList(value: unknown): string[] | undefined {
  const list = Array.isArray(value) ? value : typeof value === "string" && value.trim() ? value.split(/\r?\n/) : [];
  const out = list
    .map((item) => (isRecord(item) ? firstText(item, ["path", "file", "text", "label"]) : typeof item === "string" ? item : undefined))
    .map((item) => item?.replace(/^\s*[-*•]\s+/, "").trim())
    .filter((item): item is string => !!item);
  return out.length ? out : undefined;
}

/** Drop undefined entries, so a repaired question reads back as compactly as a well-formed one. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

/**
 * Read the JSON value a string starts with, ignoring anything after it.
 *
 * Long hand-escaped arguments tend to go wrong at the very end — one closing brace too many — and
 * everything before that is intact. A value that never closes is a truncated call and is refused:
 * guessing the rest would put words in the agent's mouth.
 */
export function parseLeadingJson(source: string): unknown {
  const text = source.trim();
  try { return JSON.parse(text); } catch { /* fall through to the leading value */ }
  const start = text.search(/[[{]/);
  if (start < 0) return undefined;
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === "\"") quoted = false;
      continue;
    }
    if (ch === "\"") quoted = true;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { return undefined; }
      }
    }
  }
  return undefined;
}

function unwrap(value: unknown): unknown {
  return typeof value === "string" && /^\s*[[{]/.test(value) ? parseLeadingJson(value) ?? value : value;
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
}

function uniqueKey(wanted: string, taken: Set<string>): string {
  let key = wanted;
  for (let n = 2; taken.has(key); n++) key = `${wanted}-${n}`;
  taken.add(key);
  return key;
}

const MERMAID_START = /^\s*(?:---[\s\S]*?---\s*)?(?:%%[^\n]*\n\s*)*(?:graph|flowchart(?:-elk)?|sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|gitGraph|mindmap|timeline|quadrantChart|sankey(?:-beta)?|xychart(?:-beta)?|block(?:-beta)?|architecture(?:-beta)?|kanban|packet(?:-beta)?|radar(?:-beta)?|C4\w+|requirementDiagram)\b/;
const HEX_COLORS = /^\s*(?:#[0-9a-f]{3,8}\b[\s,;|]*){2,}$/i;
const LIBRARY_REFERENCE = /^library\/([a-z0-9][a-z0-9-]*)$/i;

/** Endings of the files a preview can show as they are. */
export const ASSET_ENDINGS = {
  image: ["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp"],
  video: ["mp4", "webm", "mov", "m4v"],
  audio: ["mp3", "wav", "ogg", "oga", "opus", "flac", "m4a", "aac"],
  model: ["glb", "gltf", "fbx", "obj", "stl", "ply"],
} as const;

export function assetTypeOf(file: string): keyof typeof ASSET_ENDINGS | undefined {
  const ending = /\.([a-z0-9]+)$/i.exec(file.trim())?.[1]?.toLowerCase();
  return (Object.keys(ASSET_ENDINGS) as Array<keyof typeof ASSET_ENDINGS>).find((type) => (ASSET_ENDINGS[type] as readonly string[]).includes(ending ?? ""));
}

export interface PreviewAsset { name: string; path: string }

/** Read a list of files, one to a line, each optionally named: `Crate: assets/crate.glb`. */
export function readAssets(content: string): PreviewAsset[] {
  return content.split(/\r?\n/).flatMap((line) => {
    const text = line.replace(/^\s*[-*•]\s+/, "").trim();
    if (!text) return [];
    const named = /^([^:/\\]{1,60}):\s+(.+)$/.exec(text);
    const path = (named?.[2] ?? text).trim().replace(/\\/g, "/").replace(/^\.\//, "");
    return [{ name: named?.[1]!.trim() ?? path.split("/").pop()!.replace(/\.[^.]+$/, ""), path }];
  });
}

/** The type of a preview that is nothing but the paths of files, when they are all of one type. */
function fileListType(text: string): QCardPreviewType | undefined {
  if (/[<>{};]/.test(text) || text.length > 4_000) return undefined;
  const types = new Set(readAssets(text).map(({ path }) => assetTypeOf(path)));
  const [type] = types;
  return types.size === 1 && type && (type === "audio" || type === "model" || !text.includes("\n")) ? type : undefined;
}

/** Work out what a piece of preview content is when its type was not given. */
export function guessPreviewType(content: string): QCardPreviewType {
  const text = content.trim();
  if (MERMAID_START.test(text)) return "diagram";
  if (/^<(?!\?php)/.test(text)) return "html";
  if (HEX_COLORS.test(text)) return "colors";
  const files = fileListType(text);
  if (files) return files;
  if (text.startsWith("{")) {
    const parsed = parseLeadingJson(text);
    if (isRecord(parsed) && ("series" in parsed || "data" in parsed)) return "chart";
  }
  if (/\bdocument\.(?:body|createElement|getElementById|querySelector)\b/.test(text)) return "script";
  return "code";
}

const TYPE_ALIASES: Record<string, QCardPreviewType> = {
  mermaid: "diagram", flowchart: "diagram", graph: "chart",
  mockup: "html", wireframe: "html", svg: "html",
  js: "script", javascript: "script", ts: "script", typescript: "script", jsx: "script", tsx: "script", canvas: "script",
  mount: "component", react: "component",
  snippet: "code", diff: "code", text: "code", ascii: "code", css: "code",
  palette: "colors", color: "colors", colour: "colors", colours: "colors", swatches: "colors",
  screenshot: "image", picture: "image", img: "image",
  scene: "script", animation: "script", "3d-scene": "script", threejs: "script", "three.js": "script",
  "3d": "model", models: "model", mesh: "model", glb: "model", gltf: "model",
  sound: "audio", sounds: "audio", music: "audio", sfx: "audio", track: "audio", tracks: "audio",
  movie: "video", mp4: "video", webm: "video",
  md: "markdown", table: "markdown",
};

function readPreviewType(value: unknown): { type?: QCardPreviewType; language?: string } {
  if (typeof value !== "string") return {};
  const name = value.trim().toLowerCase();
  if ((PREVIEW_TYPES as readonly string[]).includes(name)) return { type: name as QCardPreviewType };
  const type = TYPE_ALIASES[name];
  if (!type) return {};
  return name === "diff" || name === "css" ? { type, language: name } : { type };
}

/** The type of content nobody named one for. A fence that says "ts" is a sample to read, not a
 *  program to run: only code that draws into the page is taken for one. */
function fencedType(language: string | undefined, content: string): QCardPreviewType {
  const named = readPreviewType(language).type;
  return !named || named === "script" ? guessPreviewType(content) : named;
}

/** Markdown fences around content that already names its type say nothing new. */
function stripFence(content: string): { content: string; language?: string } {
  const match = /^\s*(`{3,}|~{3,})([\w+-]*)[^\n]*\n([\s\S]*?)\n?\1\s*$/.exec(content);
  return match ? { content: match[3]!, language: match[2] || undefined } : { content };
}

function asContent(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() ? value : undefined;
  if (Array.isArray(value) && value.length && value.every((item) => typeof item === "string")) return value.join("\n");
  // `{ "Crate": "assets/crate.glb" }`, and the same as a list of `{ name, path }`.
  const files = Array.isArray(value)
    ? value.map((item) => (isRecord(item) ? [firstText(item, ["name", "label", "title"]), firstText(item, ["path", "file", "src"])] : []))
    : isRecord(value) ? Object.entries(value) : [];
  if (files.length && files.every(([, file]) => typeof file === "string" && assetTypeOf(file))) {
    return files.map(([name, file]) => (name ? `${String(name)}: ${String(file)}` : String(file))).join("\n");
  }
  return value && typeof value === "object" ? JSON.stringify(value) : undefined;
}

/** Names a preview's content is written under, and the type each one implies. */
const CONTENT_FIELDS: ReadonlyArray<readonly [string, QCardPreviewType]> = [
  ["diagram", "diagram"], ["mermaid", "diagram"], ["chart", "chart"], ["colors", "colors"], ["palette", "colors"],
  ["image", "image"], ["video", "video"], ["audio", "audio"], ["sound", "audio"], ["model", "model"], ["models", "model"], ["snippet", "code"], ["markdown", "markdown"], ["svg", "html"], ["script", "script"],
];

function repairPreview(raw: unknown): QCardPreview | undefined {
  const value = unwrap(raw);
  if (typeof value === "string") {
    if (!value.trim()) return undefined;
    const kept = LIBRARY_REFERENCE.exec(value.trim())?.[1];
    if (kept) return { library: kept };
    const fence = stripFence(value);
    const type = fencedType(fence.language, fence.content);
    return compact({ type, content: fence.content, language: type === "code" ? fence.language : undefined });
  }
  if (!isRecord(value)) return undefined;

  const named = readPreviewType(value["type"] ?? value["kind"]);
  const shared = {
    height: firstNumber(value, ["height"]),
    width: firstNumber(value, ["width"]),
    language: firstText(value, ["language", "lang"]) ?? named.language,
    direction: readPreviewDirection(unwrap(value["direction"])),
  };
  const kept = firstText(value, ["library", "fromLibrary"])?.trim().replace(/^library\//, "")
    ?? (typeof value["content"] === "string" ? LIBRARY_REFERENCE.exec(value["content"].trim())?.[1] : undefined);
  if (kept) return compact({ library: kept, height: shared.height, width: shared.width, direction: shared.direction });
  const mount = unwrap(value["mount"] ?? value["component"]);
  if (isRecord(mount) && typeof mount["entry"] === "string") {
    return compact({ type: "component" as const, mount: mount as unknown as QCardPreviewMount, height: shared.height, width: shared.width });
  }
  if (named.type === "component" && typeof value["entry"] === "string") {
    const { entry, props, patch, renderer } = value;
    return compact({
      type: "component" as const,
      mount: compact({ entry, export: value["export"], props, patch, renderer }) as unknown as QCardPreviewMount,
      height: shared.height,
      width: shared.width,
    });
  }

  let type = named.type;
  let content = asContent(value["content"] ?? value["source"] ?? value["body"] ?? value["files"]);
  const html = asContent(value["html"]);
  const code = asContent(value["code"]);
  let shell: string | undefined;
  if (!content) {
    // `html` beside `code` was always the page that code draws into; on its own it is the preview.
    if (code) {
      content = code;
      type ??= "script";
      shell = html;
    } else if (html) {
      content = html;
      type = "html";
    } else {
      for (const [field, implied] of CONTENT_FIELDS) {
        const found = asContent(value[field]);
        if (!found) continue;
        content = found;
        type ??= implied;
        break;
      }
      content ??= type === undefined || type in ASSET_ENDINGS ? firstText(value, ["path", "src", "file"]) : undefined;
    }
  }
  // Kept, so validation can say what is missing instead of the preview quietly vanishing.
  if (!content) return compact({ type, ...shared });

  const fence = stripFence(content);
  type ??= fencedType(fence.language, fence.content);
  return compact({
    type,
    content: fence.content,
    language: type === "code" ? shared.language ?? fence.language : undefined,
    height: shared.height,
    width: shared.width,
    html: type === "script" ? shell : undefined,
    resolveFrom: type === "script" ? firstText(value, ["resolveFrom"]) : undefined,
    direction: shared.direction,
  });
}

/** Read one preview written the way an option's is. */
export function readPreview(raw: unknown): QCardPreview | undefined {
  const preview = repairPreview(raw);
  return preview && (preview.content || preview.mount || preview.library) ? preview : undefined;
}

const RECOMMENDED_SUFFIX = /\s*[([]\s*recommended\s*[)\]]\s*$/i;

function repairOption(raw: unknown, taken: Set<string>): QCardOption | undefined {
  const value = unwrap(raw);
  const source: Loose | undefined = typeof value === "string" || typeof value === "number"
    ? { label: String(value) }
    : isRecord(value) ? value : undefined;
  if (!source) return undefined;
  const written = firstText(source, ["label", "title", "name", "text", "option", "value", "key", "id"])?.trim() ?? "";
  const label = written.replace(RECOMMENDED_SUFFIX, "") || written;
  const key = uniqueKey(firstText(source, ["key", "id", "value"])?.trim() || slug(label) || "option", taken);
  const inline = CONTENT_FIELDS.some(([field]) => field in source) || "html" in source || "code" in source || "mount" in source;
  return compact({
    key,
    label,
    description: firstText(source, ["description", "detail", "details", "desc", "subtitle", "summary", "explanation"]),
    recommended: isYes(source["recommended"]) || isYes(source["isRecommended"]) || label !== written ? true : undefined,
    pros: textList(source["pros"] ?? source["benefits"]),
    cons: textList(source["cons"] ?? source["tradeoffs"] ?? source["risks"]),
    files: textList(source["files"] ?? source["paths"]),
    preview: source["preview"] !== undefined ? repairPreview(source["preview"]) : inline ? repairPreview(source) : undefined,
  });
}

const KIND_ALIASES: Record<string, QCardKind> = {
  choose: "choose", choice: "choose", select: "choose", single: "choose", radio: "choose",
  multi: "choose", multiple: "choose", multiselect: "choose", checkbox: "choose", confirm: "choose",
  rank: "rank", ranking: "rank", order: "rank", sort: "rank", prioritize: "rank", prioritise: "rank",
  scale: "scale", slider: "scale", range: "scale", rating: "scale", number: "scale",
  text: "text", open: "text", freeform: "text", input: "text", write: "text",
};
const MANY = new Set(["multi", "multiple", "multiselect", "checkbox"]);

function repairScale(question: Loose): QCardScale {
  const nested = unwrap(question["scale"] ?? question["range"]);
  const source: Loose = isRecord(nested) ? nested : question;
  let min = firstNumber(source, ["min", "from", "low"]) ?? 0;
  let max = firstNumber(source, ["max", "to", "high"]) ?? 10;
  if (min > max) [min, max] = [max, min];
  const span = max - min;
  const wanted = firstNumber(source, ["step"]);
  const step = wanted && wanted > 0 && wanted <= span ? wanted : span > 0 && span <= 2 ? span / 20 : 1;
  const start = firstNumber(source, ["default", "value", "initial"]);
  return compact({
    min,
    max,
    step,
    default: start === undefined ? undefined : Math.min(max, Math.max(min, start)),
    minLabel: firstText(source, ["minLabel", "lowLabel", "leftLabel", "startLabel"]),
    maxLabel: firstText(source, ["maxLabel", "highLabel", "rightLabel", "endLabel"]),
    unit: firstText(source, ["unit", "suffix"]),
  });
}

function repairQuestion(raw: unknown): Loose | undefined {
  const value = unwrap(raw);
  const source: Loose | undefined = typeof value === "string" ? { question: value } : isRecord(value) ? value : undefined;
  if (!source) return undefined;

  const rawOptions = unwrap(source["options"] ?? source["choices"] ?? source["answers"] ?? source["items"]);
  // `{ "postgres": "Boring and proven" }` is a list of options written as a map.
  const listed: unknown[] = Array.isArray(rawOptions)
    ? rawOptions
    : isRecord(rawOptions)
      ? Object.entries(rawOptions).map(([key, option]) => (isRecord(option) ? { key, label: key, ...option } : { key, label: key, description: option }))
      : [];
  const taken = new Set<string>();
  const options = listed.map((option) => repairOption(option, taken)).filter((option): option is QCardOption => !!option);

  const kindName = String(source["kind"] ?? source["type"] ?? "").trim().toLowerCase().replace(/[^a-z]/g, "");
  // An empty list of options is a forgotten one, and the agent can fill it in. Showing the user a
  // bare text box under "Pick one" would leave them guessing at what was meant.
  const listedNone = Array.isArray(rawOptions) && !options.length;
  const kind = KIND_ALIASES[kindName] ?? (options.length || listedNone ? "choose" : source["scale"] !== undefined ? "scale" : "text");
  return compact({
    question: firstText(source, ["question", "title", "prompt", "text", "label", "header"]) ?? "",
    kind: kind === "choose" ? undefined : kind,
    context: firstText(source, ["context", "description", "detail", "details", "subtitle"]),
    multiSelect: isYes(source["multiSelect"]) || isYes(source["multiple"]) || isYes(source["multi"]) || MANY.has(kindName) ? true : undefined,
    scale: kind === "scale" ? repairScale(source) : undefined,
    placeholder: kind === "text" ? firstText(source, ["placeholder", "example"]) : undefined,
    preview: source["preview"] === undefined ? undefined : repairPreview(source["preview"]),
    preferenceKey: firstText(source, ["preferenceKey"]),
    options: kind === "text" || kind === "scale" ? undefined : options,
  });
}

/** Put a question_card call into its canonical shape. Never throws, and never invents content:
 *  whatever is genuinely missing is left for {@link validateQuestions} to name. */
export function repairQuestionInput(input: Record<string, unknown>): Record<string, unknown> {
  const wrapped = unwrap(input["questions"] ?? input["cards"]);
  const list: unknown[] = Array.isArray(wrapped)
    ? wrapped
    : wrapped !== undefined ? [wrapped] : "question" in input || "options" in input || "prompt" in input ? [input] : [];
  if (!list.length) return input;
  // One layer too many: `questions: { questions: [...] }`.
  const flat = list.length === 1 && isRecord(list[0]) && Array.isArray(list[0]["questions"]) ? list[0]["questions"] as unknown[] : list;
  return { questions: flat.map(repairQuestion).filter((question) => question !== undefined) };
}

/** Read a repaired payload into questions the card can draw. Copies every object, because the host
 *  goes on to put built preview code into them and the original belongs to the transcript. */
export function readQuestions(payload: Record<string, unknown>): QCardQuestion[] {
  const repaired = repairQuestionInput(payload)["questions"];
  if (!Array.isArray(repaired)) return [];
  return (repaired as Loose[]).map((question) => ({
    ...question,
    options: ((question["options"] ?? []) as QCardOption[]).map((option) => ({
      ...option,
      ...(option.preview ? { preview: { ...option.preview } } : {}),
    })),
    ...(question["preview"] ? { preview: { ...(question["preview"] as QCardPreview) } } : {}),
  })) as unknown as QCardQuestion[];
}

// ── Validation ──────────────────────────────────────────────────────────────────────────────────

function previewIssue(preview: QCardPreview | undefined, where: string): string | null {
  if (!preview || preview.library) return null;
  const type = previewType(preview);
  if (type === "component") {
    return preview.mount?.entry ? null : `The preview for ${where} is a component without a \`mount.entry\` to render.`;
  }
  const hasContent = [preview.content, preview.code, preview.html].some((value) => (value ?? "").trim());
  return hasContent ? null : `The preview for ${where} is empty. Put what to show in \`preview.content\`, or leave the preview out.`;
}

/** Why these questions cannot be asked, or null when they can. A malformed call must never render
 *  a card with nothing to answer and leave the agent waiting on it. */
export function validateQuestions(questions: QCardQuestion[]): string | null {
  if (!questions.length) return "Nothing to ask: `questions` is empty.";
  if (questions.length > MAX_QUESTIONS) return `Ask at most ${MAX_QUESTIONS} questions at once; this has ${questions.length}.`;
  for (const [index, question] of questions.entries()) {
    const name = `Question ${index + 1}`;
    if (!question.question.trim()) return `${name} has no text.`;
    const kind = questionKind(question);
    if (kind === "scale" && !(question.scale && question.scale.max > question.scale.min)) {
      return `${name} is a scale and needs \`scale.min\` below \`scale.max\`.`;
    }
    if (kind === "choose" && !question.options.length) return `${name} has no options to choose from.`;
    if (kind === "rank" && question.options.length < 2) return `${name} is a ranking and needs at least two options.`;
    if (question.options.length > MAX_OPTIONS) return `${name} has ${question.options.length} options; offer at most ${MAX_OPTIONS}.`;
    const blank = question.options.findIndex((option) => !option.label.trim());
    if (blank >= 0) return `Option ${blank + 1} of question ${index + 1} has no label.`;
    const issue = previewIssue(question.preview, `question ${index + 1}`)
      ?? question.options.map((option) => previewIssue(option.preview, `option "${option.label}"`)).find((found) => found)
      ?? null;
    if (issue) return issue;
  }
  return null;
}

// ── Answers ─────────────────────────────────────────────────────────────────────────────────────

/** Accepts the bare key list answers used to be, which queued plan-run decisions still store. */
export function toAnswer(value: QuestionAnswer | readonly string[] | null | undefined): QuestionAnswer {
  if (!value) return { keys: [], declined: true };
  if (Array.isArray(value)) return value.length ? { keys: [...value as string[]] } : { keys: [], declined: true };
  return value as QuestionAnswer;
}

function readDirections(question: QCardQuestion, raw: unknown): AnswerDirection[] | undefined {
  const directions = (Array.isArray(raw) ? raw : []).slice(0, MAX_OPTIONS + 1).flatMap((entry): AnswerDirection[] => {
    const { key, direction } = isRecord(entry) ? entry : {};
    const read = readPreviewDirection(direction);
    const known = key === undefined ? question.preview : question.options.find((option) => option.key === key)?.preview;
    return read && known ? [{ ...(key === undefined ? {} : { key: String(key) }), direction: read }] : [];
  });
  return directions.length ? directions : undefined;
}

/** Check an answer that crossed from a webview, returning it cleaned up, or null if it does not
 *  answer the question that was asked. */
export function readAnswer(question: QCardQuestion, raw: unknown): QuestionAnswer | null {
  const source: Loose = Array.isArray(raw) ? { keys: raw } : isRecord(raw) ? raw : {};
  if (source["declined"] === true) return { keys: [], declined: true };
  const directions = readDirections(question, source["directions"]);
  const answer = readWords(question, source);
  if (answer) return compact({ ...answer, directions });
  // Setting the picture right is an answer to an open question about it.
  return directions && questionKind(question) === "text" ? { keys: [], directions } : null;
}

function readWords(question: QCardQuestion, source: Loose): QuestionAnswer | null {
  const text = typeof source["text"] === "string" ? source["text"].trim().slice(0, MAX_ANSWER_CHARS) : "";
  const kind = questionKind(question);
  if (kind === "text") return text ? { keys: [], text } : null;
  if (kind === "scale") {
    const value = source["value"];
    const scale = question.scale;
    if (typeof value !== "number" || !Number.isFinite(value) || !scale) return text ? { keys: [], text } : null;
    if (value < scale.min || value > scale.max) return null;
    return compact({ keys: [], value, text: text || undefined });
  }
  const offered = new Set(question.options.map((option) => option.key));
  const given = Array.isArray(source["keys"]) ? source["keys"] : [];
  if (!given.every((key): key is string => typeof key === "string" && offered.has(key))) return null;
  const keys = given as string[];
  if (new Set(keys).size !== keys.length) return null;
  if (!keys.length) return text ? { keys: [], text } : null;
  if (kind === "rank" && keys.length !== offered.size) return null;
  if (kind === "choose" && !question.multiSelect && keys.length > 1) return null;
  return compact({ keys, text: text || undefined });
}

function labelsOf(question: Pick<QCardQuestion, "options">, answer: QuestionAnswer): string[] {
  return answer.keys.map((key) => question.options.find((option) => option.key === key)?.label ?? key);
}

export function formatScaleValue(scale: QCardScale | undefined, value: number): string {
  const rounded = Number(value.toFixed(4));
  return scale?.unit ? `${rounded}${/^[a-z]{3,}/i.test(scale.unit) ? " " : ""}${scale.unit}` : String(rounded);
}

/** The answer in one readable line, for the transcript, the log and a run's report. */
export function describeAnswer(question: QCardQuestion, answer: QuestionAnswer): string {
  if (answer.declined) return "No answer";
  const parts: string[] = [];
  const labels = labelsOf(question, answer);
  if (labels.length) {
    parts.push(questionKind(question) === "rank" ? labels.map((label, i) => `${i + 1}. ${label}`).join("  ") : labels.join(", "));
  }
  if (answer.value !== undefined) parts.push(formatScaleValue(question.scale, answer.value));
  if (answer.text) parts.push(answer.text);
  for (const { key, direction } of answer.directions ?? []) {
    const about = key !== undefined && !answer.keys.includes(key) ? `${labelsOf(question, { keys: [key] })[0]}: ` : "";
    parts.push(about + describeDirection(direction));
  }
  return parts.join(" — ") || "No answer";
}

/** The answer as the agent reads it. */
export function answerForAgent(question: QCardQuestion, answer: QuestionAnswer): Record<string, unknown> {
  if (answer.declined) return { question: question.question, declined: true, meaning: "The user skipped this and left the decision to you." };
  const labels = labelsOf(question, answer);
  const ranked = questionKind(question) === "rank";
  return compact({
    question: question.question,
    selectedKeys: answer.keys.length && !ranked ? answer.keys : undefined,
    selectedLabels: labels.length && !ranked ? labels : undefined,
    ranking: ranked && labels.length ? labels : undefined,
    value: answer.value,
    text: answer.text,
    setByHand: answer.directions?.map(({ key, direction }) => compact({ option: key === undefined ? undefined : labelsOf(question, { keys: [key] })[0], ...direction })),
    aboutSetByHand: answer.directions && SET_BY_HAND,
  });
}

/** What the numbers in `setByHand` mean, said where they arrive. */
const SET_BY_HAND = "The user set these on the preview themselves and saw the result, so put them into the source as they are. A camera stands `at`, facing `look`, `fov` degrees from top to bottom; with only `from` it holds still for the shot, and with `to` it moves between them, starting and stopping gently. `controls` are the sliders. `time` is the moment they were looking at.";

// ── Colours ─────────────────────────────────────────────────────────────────────────────────────

export interface Swatch { name?: string; value: string }

const COLOR_VALUE = /#[0-9a-f]{3,8}\b|(?:rgb|hsl|hwb|lab|lch|oklab|oklch)a?\([^)]*\)|var\(--[\w-]+\)/i;

/** Read a palette: one colour per line or comma, each optionally named ("Accent: #7c5cff"), or a
 *  JSON list or map of the same. */
export function parseSwatches(content: string): Swatch[] {
  const parsed = /^\s*[[{]/.test(content) ? parseLeadingJson(content) : undefined;
  const swatch = (value: unknown, name?: string): Swatch | undefined => {
    if (isRecord(value)) return swatch(firstText(value, ["value", "color", "colour", "hex"]), firstText(value, ["name", "label", "role"]) ?? name);
    const match = typeof value === "string" ? COLOR_VALUE.exec(value) : null;
    if (!match) return undefined;
    const own = (value as string).replace(match[0], "").replace(/^[\s:=\-–—,"']+|[\s:=\-–—,"']+$/g, "");
    return compact({ name: name ?? (own || undefined), value: match[0] });
  };
  const rows: Array<Swatch | undefined> = Array.isArray(parsed)
    ? parsed.map((item) => swatch(item))
    : isRecord(parsed)
      ? Object.entries(parsed).map(([name, value]) => swatch(value, name))
      // Commas separate colours but also sit inside rgb(…), so only split on those outside one.
      : content.split(/\r?\n|[,;|](?![^(]*\))/).map((line) => swatch(line));
  return rows.filter((row): row is Swatch => !!row).slice(0, 24);
}
