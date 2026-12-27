/**
 * What earlier work left behind, kept where the next piece of work can use it.
 *
 * A mock-up the user picked, a crate they liked, the second of four door sounds: each used to live
 * only in the transcript that made it. Asking for "the one from last week" meant making it again,
 * and it never came out the same. The library keeps them in `.blacksite/library`, one folder each,
 * as plain files: the source, the assets, a picture, and `item.json` saying what it is and what the
 * user decided about it. A module on its own (`rig.ts`) is an item too, with nothing else to write.
 *
 * An item can be shown again, compared with something new, or imported as `library/<name>`.
 * Everything here is synchronous file access on small files, and nothing needs VS Code.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { isPhysicallyWithinWorkspace } from "@blacksite/local-runtime";
import { atomicWriteFile, readJsonDocument } from "../shared/durable-file.js";
import { LIBRARY_DIR, LIBRARY_KINDS, type LibraryChoice, type LibraryItem, type LibraryKind } from "../shared/library-item.js";
import { readAssets, previewType, type PreviewAsset, type QCardPreview, type QCardPreviewType } from "../shared/questions.js";

export { LIBRARY_DIR, LIBRARY_KINDS, type LibraryChoice, type LibraryItem, type LibraryKind };

const ITEM_FILE = "item.json";
export const MODULE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs"];
const SCRATCH = ".blacksite/scratch/";
const MAX_ITEMS = 400;
const MAX_MODULE_BYTES = 256 * 1024;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const MAX_CHOICES = 12;
/** Options nobody picked are kept for a while, because "go back to the other one" comes late. */
const MAX_PASSED_OVER = 60;

/** How a preview is written down: everything but the source, which is a file of its own. */
type KeptPreview = Omit<QCardPreview, "content" | "code" | "mountCss" | "src" | "poster" | "problem" | "expandHint" | "library"> & { type: QCardPreviewType };

interface ItemFile {
  title: string;
  kind: LibraryKind;
  about?: string;
  tags?: string[];
  preview?: KeptPreview;
  /** The source file in this folder. */
  source?: string;
  files?: PreviewAsset[];
  /** Kept because it was on a question, not because anybody asked. */
  automatic?: boolean;
  fingerprint?: string;
  choices?: LibraryChoice[];
  created: string;
  updated: string;
}

export interface SaveRequest {
  name?: string;
  title?: string;
  kind?: LibraryKind;
  about?: string;
  tags?: string[];
  preview?: QCardPreview;
  /** Data URL of how it looks. */
  picture?: string;
  replace?: boolean;
}

/** Something a question showed, and what the user made of it. */
export interface OfferedPreview {
  preview: QCardPreview;
  title: string;
  about?: string;
  picture?: string;
  /** The question's `preferenceKey`, which names related items alike. */
  element?: string;
  choice: LibraryChoice;
}

export type SaveResult = { ok: true; item: LibraryItem; created: boolean } | { ok: false; error: string };

export function librarySlug(text: string): string {
  return text.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
}

const SOURCE_FILES: Partial<Record<QCardPreviewType, string>> = { html: "source.html", script: "source.tsx", colors: "colors.txt", chart: "chart.json", diagram: "diagram.mmd", deck: "slides.deck.md" };
const ASSET_TYPES: ReadonlySet<QCardPreviewType> = new Set(["model", "audio", "image", "video"]);
/** Preview types that show something worth using again. */
export function isKeepable(preview: QCardPreview): boolean {
  const type = previewType(preview);
  return type === "component" || type in SOURCE_FILES || ASSET_TYPES.has(type);
}
/** On a question these illustrate a choice and are drawn anew each time, so they are kept only when asked for. */
const ILLUSTRATIONS: ReadonlySet<QCardPreviewType> = new Set(["chart", "diagram"]);
/** A deck that is a file of the project stays where it is. */
const isPath = (type: QCardPreviewType, written: string): boolean => type === "deck" && !written.trim().includes("\n") && /\.(?:md|markdown)$/i.test(written.trim());

export function kindOfPreview(preview: QCardPreview): LibraryKind {
  const type = previewType(preview);
  if (type === "model" || type === "image" || type === "video") return type;
  if (type === "audio") return "sound";
  if (type === "colors") return "palette";
  if (type === "deck") return "deck";
  if (type === "chart" || type === "diagram") return "diagram";
  const source = type === "script" ? preview.content ?? preview.code ?? "" : "";
  if (/from\s+["']blacksite\/stage["']/.test(source) && !/\bstage\s*\(/.test(source)) return "sound";
  if (/from\s+["'](?:blacksite\/(?:stage|models|look)|three(?:\/[^"']*)?)["']/.test(source)) return "scene";
  return "interface";
}

function describeModule(source: string): Pick<LibraryItem, "about" | "exports"> {
  const comment = /^\s*(?:\/\*\*?([\s\S]*?)\*\/|((?:\/\/[^\n]*\n?)+))/.exec(source);
  const words = (comment?.[1] ?? comment?.[2] ?? "").replace(/^\s*(?:\*|\/\/)+ ?/gm, "").replace(/\s+/g, " ").trim();
  const about = (/^.*?[.!?](?=\s|$)/.exec(words)?.[0] ?? words).slice(0, 200);
  const exports = new Set<string>();
  for (const match of source.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([\w$]+)/gm)) exports.add(match[1]!);
  for (const match of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of match[1]!.split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name && !name.startsWith("type ")) exports.add(name);
    }
  }
  return { ...(about ? { about } : {}), exports: [...exports].slice(0, 16) };
}

let lastStamp = 0;
/** The time, but never the same twice: a card's options are written within a millisecond of each
 *  other, and "most recently touched" has to keep them in order. */
function stamp(): string {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return new Date(lastStamp).toISOString();
}
const isFile = (file: string): boolean => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const words = (value: unknown, limit: number): string | undefined => (typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : undefined);

function readItemFile(file: string): ItemFile | undefined {
  const raw = readJsonDocument(file) as Partial<ItemFile> | null;
  if (!raw || typeof raw !== "object") return undefined;
  const kind = LIBRARY_KINDS.find((known) => known === raw.kind);
  const created = words(raw.created, 40) ?? new Date(0).toISOString();
  return {
    ...raw,
    title: words(raw.title, 120) ?? path.basename(path.dirname(file)),
    kind: kind ?? "interface",
    tags: Array.isArray(raw.tags) ? raw.tags.map(String).slice(0, 12) : [],
    files: Array.isArray(raw.files) ? raw.files.filter((entry) => typeof entry?.path === "string") : [],
    choices: Array.isArray(raw.choices) ? raw.choices.filter((choice) => typeof choice?.question === "string") : [],
    created,
    updated: words(raw.updated, 40) ?? created,
  };
}

export class Library {
  readonly directory: string;

  constructor(private readonly workspaceRoot: string) {
    this.directory = path.resolve(workspaceRoot || ".", LIBRARY_DIR);
  }

  private relative(file: string): string {
    return path.relative(this.workspaceRoot, file).split(path.sep).join("/");
  }

  /** The folder of an item, for a name that cannot lead out of the library. */
  private folder(name: string): string | undefined {
    return /^[a-z0-9][a-z0-9-]*$/i.test(name) ? path.join(this.directory, name) : undefined;
  }

  /** Every item, the most recently touched first. */
  list(): LibraryItem[] {
    if (!this.workspaceRoot) return [];
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(this.directory, { withFileTypes: true }); } catch { return []; }
    const items = new Map<string, LibraryItem>();
    for (const entry of entries) {
      const ext = path.extname(entry.name);
      const name = entry.isDirectory() ? entry.name : MODULE_EXTENSIONS.includes(ext) ? path.basename(entry.name, ext) : "";
      if (!name || items.has(name)) continue;
      const item = this.read(name);
      if (item) items.set(name, item);
      if (items.size >= MAX_ITEMS) break;
    }
    return [...items.values()].sort((a, b) => b.updated.localeCompare(a.updated) || a.name.localeCompare(b.name));
  }

  read(name: string): LibraryItem | undefined {
    const folder = this.folder(name);
    if (!folder) return undefined;
    const kept = readItemFile(path.join(folder, ITEM_FILE));
    if (!kept) return this.readModule(name);
    const source = kept.source && isFile(path.join(folder, kept.source)) ? path.join(folder, kept.source) : undefined;
    const files = (kept.files ?? []).map((file) => ({ ...file, path: this.fromItem(folder, file.path) }));
    const missing = files.filter((file) => !isFile(path.resolve(this.workspaceRoot, file.path))).map((file) => file.path);
    const picture = ["picture.jpg", "picture.png"].map((file) => path.join(folder, file)).find(isFile);
    return {
      name, title: kept.title, kind: kept.kind,
      ...(kept.about ? { about: kept.about } : {}),
      tags: kept.tags ?? [],
      path: this.relative(folder),
      ...(source ? { source: this.relative(source) } : {}),
      files,
      ...(missing.length ? { missing } : {}),
      ...(picture ? { picture: this.relative(picture) } : {}),
      ...(source && /\.tsx$/.test(source) ? this.exportsOf(source) : {}),
      ...(kept.preview?.direction ? { direction: kept.preview.direction } : {}),
      choices: kept.choices ?? [],
      created: kept.created,
      updated: kept.updated,
    };
  }

  /** An asset kept beside its item is written `./file`; one that lives in the project keeps its path. */
  private fromItem(folder: string, file: string): string {
    return file.startsWith("./") ? this.relative(path.join(folder, file)) : file;
  }

  private exportsOf(source: string): Pick<LibraryItem, "exports"> {
    const { exports } = describeModule(fs.readFileSync(source, "utf8"));
    return exports?.length ? { exports } : {};
  }

  private readModule(name: string): LibraryItem | undefined {
    const file = this.module(name);
    if (!file) return undefined;
    try {
      const { size, mtime, birthtime } = fs.statSync(file);
      if (size > MAX_MODULE_BYTES) return undefined;
      return {
        name, title: name, kind: "kit", tags: [], path: this.relative(file), source: this.relative(file), files: [], choices: [],
        ...describeModule(fs.readFileSync(file, "utf8")),
        created: birthtime.toISOString(), updated: mtime.toISOString(),
      };
    } catch { return undefined; }
  }

  private module(name: string): string | undefined {
    const base = path.resolve(this.directory, name);
    if (!base.startsWith(this.directory + path.sep)) return undefined;
    return [base, ...MODULE_EXTENSIONS.map((ext) => base + ext), ...MODULE_EXTENSIONS.map((ext) => path.join(base, `index${ext}`))].find(isFile);
  }

  /**
   * The file `library/<specifier>` stands for: a module, an item's source, or the one model, sound
   * or picture it holds. `library/<name>/<file>` reaches anything else in an item's folder.
   */
  resolve(specifier: string): { file: string } | { error: string } | undefined {
    const direct = this.module(specifier);
    if (direct) return { file: direct };
    const item = this.read(specifier);
    if (!item) return undefined;
    if (item.missing?.length) return { error: `"${item.name}" in the library shows ${item.missing.join(", ")}, which is no longer in the project.` };
    if (item.files.length === 1) return { file: path.resolve(this.workspaceRoot, item.files[0]!.path) };
    if (item.files.length) return { error: `"${item.name}" holds ${item.files.length} files, so import the one you mean: ${item.files.map((file) => `"./${file.path}"`).join(", ")}.` };
    if (item.source) return { file: path.resolve(this.workspaceRoot, item.source) };
    return { error: `"${item.name}" shows one of the project's own components and has no source of its own to import.` };
  }

  /** The preview an item was kept as, ready to be built and shown again. */
  preview(name: string): { preview: QCardPreview; item: LibraryItem } | { error: string } {
    const item = this.read(name);
    if (!item) {
      const known = this.list().slice(0, 12).map((entry) => entry.name);
      return { error: `There is nothing called "${name}" in the library. ${known.length ? `Recent items: ${known.join(", ")}.` : "It is empty."}` };
    }
    if (item.missing?.length) return { error: `"${name}" shows ${item.missing.join(", ")}, which is no longer in the project.` };
    const kept = readItemFile(path.join(this.directory, name, ITEM_FILE))?.preview;
    if (!kept) return { error: `"${name}" is a module to import (\`library/${name}\`), not something to show. ${item.exports?.length ? `It exports ${item.exports.join(", ")}.` : ""}`.trim() };
    const content = item.source ? fs.readFileSync(path.resolve(this.workspaceRoot, item.source), "utf8")
      : item.kind === "deck" && item.files.length ? item.files[0]!.path
        : item.files.length ? item.files.map((file) => `${file.name}: ${file.path}`).join("\n") : undefined;
    return { item, preview: { ...kept, ...(content !== undefined ? { content } : {}) } };
  }

  find({ query = "", kind, chosen, limit = 20 }: { query?: string; kind?: string; chosen?: boolean; limit?: number } = {}): { items: LibraryItem[]; total: number } {
    const wordsOf = (value: string): string[] => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const terms = wordsOf(query);
    const scored = this.list().flatMap((item, age) => {
      if (kind && item.kind !== kind) return [];
      if (chosen !== undefined && (item.choices[0]?.outcome === "chosen") !== chosen) return [];
      const name = wordsOf(`${item.name} ${item.title}`);
      const rest = wordsOf([item.about, ...item.tags, item.kind, ...(item.exports ?? []), ...item.choices.flatMap(({ question, note }) => [question, note])].join(" "));
      const within = (list: string[], term: string): boolean => list.some((word) => word.startsWith(term));
      const score = terms.reduce((sum, term) => sum + (within(name, term) ? 3 : within(rest, term) ? 1 : 0), 0);
      return terms.length && !score ? [] : [{ item, score, age }];
    });
    scored.sort((a, b) => b.score - a.score || a.age - b.age);
    return { items: scored.slice(0, limit).map(({ item }) => item), total: scored.length };
  }

  /** Keep a preview, or change what is written about one that is already kept. */
  save(request: SaveRequest, automatic = false): SaveResult {
    if (!this.workspaceRoot) return { ok: false, error: "The library needs an open workspace folder." };
    const name = librarySlug(request.name ?? request.title ?? "");
    if (!name) return { ok: false, error: "Give it a `name`: a few letters, digits and dashes, such as \"harbour-crane\"." };
    const folder = path.join(this.directory, name);
    const before = readItemFile(path.join(folder, ITEM_FILE));
    if (!request.preview) {
      if (!before) return { ok: false, error: `There is nothing called "${name}" to change. To keep something new, give its \`preview\`.` };
      return this.write(name, {
        ...before,
        ...(request.title ? { title: request.title } : {}),
        ...(request.kind ? { kind: request.kind } : {}),
        ...(request.about !== undefined ? { about: request.about } : {}),
        ...(request.tags ? { tags: request.tags } : {}),
        automatic: false,
      }, false);
    }
    if (this.read(name) && !request.replace) return { ok: false, error: `"${name}" is already in the library. Pass \`replace: true\` to put this in its place, or use another name.` };
    if (!isKeepable(request.preview)) return { ok: false, error: `A ${previewType(request.preview)} is not something the library keeps.` };

    const { content, code, mountCss: _css, src: _src, poster: _poster, problem: _problem, expandHint: _hint, library: _library, ...how } = request.preview;
    const type = previewType(request.preview);
    const written = content ?? code ?? request.preview.html ?? "";
    const now = stamp();
    fs.mkdirSync(folder, { recursive: true });
    try {
      const inProject = isPath(type, written);
      const files = ASSET_TYPES.has(type) || inProject ? this.takeAssets(folder, type, written) : [];
      if (typeof files === "string") {
        if (!before) fs.rmSync(folder, { recursive: true, force: true });
        return { ok: false, error: files };
      }
      const source = inProject ? undefined : type === "diagram" && /^\s*\{/.test(written) ? "diagram.json" : SOURCE_FILES[type];
      if (source) fs.writeFileSync(path.join(folder, source), written.endsWith("\n") ? written : `${written}\n`);
      if (request.picture) this.writePicture(folder, request.picture);
      return this.write(name, {
        title: request.title ?? before?.title ?? name,
        kind: request.kind ?? kindOfPreview(request.preview),
        ...(request.about ?? before?.about ? { about: request.about ?? before?.about } : {}),
        tags: request.tags ?? before?.tags ?? [],
        preview: { ...how, type, ...(type === "html" ? { html: undefined } : {}) },
        ...(source ? { source } : {}),
        files,
        ...(automatic ? { automatic } : {}),
        fingerprint: fingerprint(request.preview),
        choices: before?.choices ?? [],
        created: before?.created ?? now,
        updated: now,
      }, !before);
    } catch (error) {
      return { ok: false, error: `It could not be written: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private put(name: string, item: ItemFile): void {
    atomicWriteFile(path.join(this.directory, name, ITEM_FILE), `${JSON.stringify(item, null, 2)}\n`, { backup: false });
    summaries.delete(this.workspaceRoot);
  }

  private write(name: string, item: ItemFile, created: boolean): SaveResult {
    this.put(name, { ...item, updated: stamp() });
    return { ok: true, item: this.read(name)!, created };
  }

  private writePicture(folder: string, dataUrl: string): void {
    const match = /^data:image\/(png|jpeg);base64,(.+)$/s.exec(dataUrl);
    if (!match) return;
    for (const old of ["picture.jpg", "picture.png"]) fs.rmSync(path.join(folder, old), { force: true });
    fs.writeFileSync(path.join(folder, match[1] === "png" ? "picture.png" : "picture.jpg"), Buffer.from(match[2]!, "base64"));
  }

  /**
   * The files an item shows. One that is part of the project stays where it is, so there is one
   * copy to change; one in the scratch folder, or written into the call itself, would be gone
   * later and is brought in.
   */
  private takeAssets(folder: string, type: QCardPreviewType, content: string): PreviewAsset[] | string {
    const inline = /^data:image\/([a-z]+)[^,]*;base64,(.+)$/is.exec(content.trim());
    if (inline) {
      const file = `image.${inline[1] === "jpeg" ? "jpg" : inline[1]}`;
      fs.writeFileSync(path.join(folder, file), Buffer.from(inline[2]!, "base64"));
      return [{ name: "Image", path: `./${file}` }];
    }
    const assets = readAssets(content);
    if (!assets.length) return `No ${type} files were given. Write the path of each on a line of its own.`;
    const kept: PreviewAsset[] = [];
    for (const asset of assets) {
      const file = path.resolve(this.workspaceRoot, asset.path);
      if (!isPhysicallyWithinWorkspace(this.workspaceRoot, file)) return `"${asset.path}" is outside the workspace.`;
      if (!isFile(file)) return `"${asset.path}" does not exist in the workspace.`;
      const relative = this.relative(file);
      if (path.dirname(file) === folder) { kept.push({ ...asset, path: `./${path.basename(file)}` }); continue; }
      if (!relative.startsWith(SCRATCH)) { kept.push({ ...asset, path: relative }); continue; }
      if (fs.statSync(file).size > MAX_ASSET_BYTES) return `"${asset.path}" is over ${MAX_ASSET_BYTES / 1024 / 1024} MB, too large to copy into the library. Move it into the project first.`;
      fs.copyFileSync(file, path.join(folder, path.basename(file)));
      kept.push({ ...asset, path: `./${path.basename(file)}` });
    }
    return kept;
  }

  /** Delete an item's own folder. Files it only pointed at stay where they are. */
  remove(name: string): boolean {
    const folder = this.folder(name);
    const item = folder && this.read(name);
    if (!folder || !item) return false;
    fs.rmSync(path.resolve(this.workspaceRoot, item.path), { recursive: true, force: true });
    return true;
  }

  /** Every `item.json`, read once. */
  private itemFiles(): Map<string, ItemFile> {
    const items = new Map<string, ItemFile>();
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(this.directory, { withFileTypes: true }); } catch { return items; }
    for (const entry of entries) {
      const item = entry.isDirectory() ? readItemFile(path.join(this.directory, entry.name, ITEM_FILE)) : undefined;
      if (item) items.set(entry.name, item);
    }
    return items;
  }

  /**
   * Record what became of things shown on a question, keeping each first if it is not kept yet.
   * Showing the same thing twice adds to its history instead of making a second copy. Returns the
   * name each was kept under, in the order given.
   */
  recordChoices(offered: readonly OfferedPreview[]): Array<string | undefined> {
    if (!this.workspaceRoot || !offered.length) return [];
    const items = this.itemFiles();
    // Backwards, so the first option ends up the most recent and a list reads as the card did.
    const names = [...offered].reverse().map((entry) => this.recordOne(entry, items)).reverse();
    this.forgetOldest(items);
    return names;
  }

  private recordOne({ preview, title, about, picture, element, choice }: OfferedPreview, items: Map<string, ItemFile>): string | undefined {
    const mark = fingerprint(preview);
    let name = preview.library ?? [...items].find(([, item]) => item.fingerprint === mark)?.[0];
    if (!name) {
      if (!isKeepable(preview) || ILLUSTRATIONS.has(previewType(preview))) return undefined;
      const base = librarySlug(`${element ?? ""} ${title}`) || "option";
      for (let n = 1; name === undefined; n++) {
        const candidate = n === 1 ? base : `${base}-${n}`;
        if (!items.has(candidate) && !this.module(candidate) && !fs.existsSync(path.join(this.directory, candidate))) name = candidate;
      }
      if (!this.save({ name, title, about, preview, picture }, true).ok) return undefined;
    }
    const item = readItemFile(path.join(this.directory, name, ITEM_FILE));
    if (!item) return undefined;
    // The same scene as before, set up differently: the user's latest settings are the ones to keep.
    const set = preview.direction && item.preview ? { preview: { ...item.preview, direction: preview.direction } } : {};
    const next = { ...item, ...set, choices: [choice, ...(item.choices ?? [])].slice(0, MAX_CHOICES), updated: stamp() };
    this.put(name, next);
    items.set(name, next);
    return name;
  }

  /** Let go of the oldest things that were only ever passed over. */
  private forgetOldest(items: ReadonlyMap<string, ItemFile>): void {
    const passed = [...items]
      .filter(([, { automatic, choices }]) => automatic && choices?.length && choices.every(({ outcome }) => outcome === "passed"))
      .sort(([, a], [, b]) => b.updated.localeCompare(a.updated));
    for (const [name] of passed.slice(MAX_PASSED_OVER)) this.remove(name);
  }
}

function fingerprint(preview: QCardPreview): string {
  const { type, content, code, html, mount, resolveFrom } = preview;
  return createHash("sha256").update(JSON.stringify([type ?? null, content ?? code ?? null, html ?? null, mount ?? null, resolveFrom ?? null])).digest("hex").slice(0, 24);
}

/** Put what a preview names from the library in its place. Returns why it could not. */
export function fillFromLibrary(workspaceRoot: string, preview: QCardPreview): string | null {
  if (!preview.library) return null;
  const found = new Library(workspaceRoot).preview(preview.library);
  if ("error" in found) return found.error;
  const { width, height, direction } = preview;
  Object.assign(preview, found.preview, width ? { width } : {}, height ? { height } : {}, direction ? { direction } : {});
  return null;
}

const day = (iso: string): string => iso.slice(0, 10);
const quoted = (text: string, limit: number): string => `"${text.length > limit ? `${text.slice(0, limit - 1)}…` : text}"`;

/** One line on what the user decided about an item. */
export function describeChoice({ question, outcome, note, at }: LibraryChoice): string {
  const verb = outcome === "chosen" ? "Chosen" : outcome === "passed" ? "Not chosen" : "Shown";
  return `${verb} for ${quoted(question, 90)} on ${day(at)}${note ? `: ${note.slice(0, 200)}` : ""}`;
}

const SUMMARY_KITS = 12;
const SUMMARY_CHOICES = 10;

/** The summary is asked for on every tool round, and reading the library is a few files an item. */
const summaries = new Map<string, { text: string; changed: number; at: number }>();
const SUMMARY_FRESH_MS = 10_000;

/** What the agent is told about the library at the start of a turn. Empty when there is none. */
export function summarizeLibrary(workspaceRoot: string): string {
  const library = new Library(workspaceRoot);
  let changed: number;
  try { changed = fs.statSync(library.directory).mtimeMs; } catch { return ""; }
  const known = summaries.get(workspaceRoot);
  if (known && known.changed === changed && Date.now() - known.at < SUMMARY_FRESH_MS) return known.text;
  const text = summarize(library.list());
  summaries.set(workspaceRoot, { text, changed, at: Date.now() });
  return text;
}

function summarize(items: readonly LibraryItem[]): string {
  if (!items.length) return "";
  const lines: string[] = [];
  const kits = items.filter((item) => item.kind === "kit");
  for (const { name, exports, about } of kits.slice(0, SUMMARY_KITS)) {
    lines.push(`- library/${name}${exports?.length ? ` { ${exports.join(", ")} }` : ""}${about ? `: ${about}` : ""}`);
  }
  const chosen = items.filter((item) => item.kind !== "kit" && item.choices[0]?.outcome === "chosen");
  for (const item of chosen.slice(0, SUMMARY_CHOICES)) lines.push(`- ${item.name} [${item.kind}] ${quoted(item.title, 60)}. ${describeChoice(item.choices[0]!)}`);
  const said = new Set([...kits.slice(0, SUMMARY_KITS), ...chosen.slice(0, SUMMARY_CHOICES)]);
  // In a fixed order: this text is in every request, and should only change when the library does.
  const rest = LIBRARY_KINDS.flatMap((kind) => {
    const count = items.filter((item) => item.kind === kind && !said.has(item)).length;
    return count ? [`${count} ${kind}${count === 1 ? "" : "s"}`] : [];
  });
  if (rest.length) lines.push(`- ${said.size ? "Also" : "Kept"}: ${rest.join(", ")}. library_find lists them.`);
  return lines.join("\n");
}
