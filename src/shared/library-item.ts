/** What a library item is, for the host that keeps it (src/library/library.ts) and the page that
 *  shows it (src/webview/react/apps/library). */
import type { PreviewDirection } from "./preview-direction.js";
import type { PreviewAsset, QCardPreview } from "./questions.js";

export const LIBRARY_DIR = ".blacksite/library";
export const LIBRARY_KINDS = ["interface", "scene", "model", "sound", "image", "video", "deck", "diagram", "palette", "kit"] as const;
export type LibraryKind = (typeof LIBRARY_KINDS)[number];

/** What the user did with an item when it was put to them. */
export interface LibraryChoice {
  question: string;
  outcome: "chosen" | "passed" | "discussed";
  /** ISO date. */
  at: string;
  /** What the user said, a rank or a value on a scale. */
  note?: string;
  /** What it was offered beside, by title. */
  beside?: string[];
}

export interface LibraryItem {
  /** Its folder or file name, and what it is imported by. */
  name: string;
  title: string;
  kind: LibraryKind;
  about?: string;
  tags: string[];
  /** Workspace-relative folder, or the module itself for one that has no folder. */
  path: string;
  /** Workspace-relative file holding the preview's source. */
  source?: string;
  /** The models, sounds or pictures it shows. */
  files: PreviewAsset[];
  /** Files of its own that are gone from the project. */
  missing?: string[];
  /** Workspace-relative picture of how it looked when it was kept. */
  picture?: string;
  exports?: string[];
  /** Camera and sliders the user set by hand. */
  direction?: PreviewDirection;
  /** Newest first. */
  choices: LibraryChoice[];
  created: string;
  updated: string;
}

/** An item as the page gets it. */
export interface LibraryPageItem extends LibraryItem {
  /** Where the page loads its picture from. */
  pictureUri?: string;
}

/** The live version of an item, ready to draw, or why there is none. */
export interface LibraryPagePreview {
  name: string;
  /** The version of the item this was built from: its `updated`. */
  updated?: string;
  preview?: QCardPreview;
  problem?: string;
}
