/* What the pages that show library items (Assets, Plans) are given: items with a picture they can
 * load, and the live version of one when it is opened. */
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { BrowserRunner } from "../chromium-runner.js";
import { preparePreview } from "../question-previews.js";
import type { LibraryPageItem, LibraryPagePreview } from "../shared/library-item.js";
import type { QCardPreview } from "../shared/questions.js";
import { Library, type LibraryItem } from "./library.js";

const MAX_CODE_CHARS = 24_000;
/** A deck whose clips have to be drawn first takes a while the first time. */
const OPENING_MS = 180_000;

/** Folders a page showing library items may load from, beside the extension's own. */
export function libraryResourceRoots(workspaceRoot: string): vscode.Uri[] {
  return workspaceRoot ? [vscode.Uri.file(new Library(workspaceRoot).directory)] : [];
}

export function libraryPageItem(webview: vscode.Webview, workspaceRoot: string, item: LibraryItem): LibraryPageItem {
  if (!item.picture) return item;
  const file = path.resolve(workspaceRoot, item.picture);
  // A replaced picture keeps its name, and the page would go on showing the old one.
  const version = Math.round(fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  return { ...item, pictureUri: `${webview.asWebviewUri(vscode.Uri.file(file)).toString()}?v=${version}` };
}

/** Build the live version of an item. A module has nothing to run on its own, so it is its code. */
export async function libraryPreview(workspaceRoot: string, name: string, runner?: BrowserRunner): Promise<LibraryPagePreview> {
  const item = new Library(workspaceRoot).read(name);
  const built = { name, ...(item ? { updated: item.updated } : {}) };
  if (item?.kind === "kit" && item.source) {
    const content = fs.readFileSync(path.resolve(workspaceRoot, item.source), "utf8").slice(0, MAX_CODE_CHARS);
    return { ...built, preview: { type: "code", content, language: path.extname(item.source).slice(1) } };
  }
  const preview: QCardPreview = { library: name };
  // The browser is for what a deck draws and cuts on its way. The item itself was looked at when it was kept.
  const problem = await preparePreview(preview, { workspaceRoot, runner, unchecked: true }, AbortSignal.timeout(OPENING_MS));
  // What there is to look at while a scene gets ready, unless it has been set up differently since.
  if (item?.picture?.endsWith(".jpg") && !preview.direction && preview.code?.includes("__previewStage")) {
    preview.poster = `data:image/jpeg;base64,${fs.readFileSync(path.resolve(workspaceRoot, item.picture), "base64")}`;
  }
  return problem ? { ...built, problem } : { ...built, preview };
}

/** What a card in the chat shows before it is opened: the item, and how it looked, as a picture that travels with it. */
export function libraryCard(workspaceRoot: string, name: string): { name: string; item?: LibraryItem; picture?: string } {
  const item = new Library(workspaceRoot).read(name);
  if (!item) return { name };
  if (!item.picture) return { name, item };
  const type = item.picture.endsWith(".png") ? "png" : "jpeg";
  return { name, item, picture: `data:image/${type};base64,${fs.readFileSync(path.resolve(workspaceRoot, item.picture), "base64")}` };
}

/** Answer a page that asked for the live version of an item. */
export async function showLibraryItem(webview: vscode.Webview | undefined, workspaceRoot: string, name: string, projectCss: string, runner?: BrowserRunner): Promise<void> {
  const shown = await libraryPreview(workspaceRoot, name, runner).catch((error: unknown): LibraryPagePreview => ({ name, problem: error instanceof Error ? error.message : String(error) }));
  await webview?.postMessage({ type: "library_preview", ...shown, projectCss });
}
