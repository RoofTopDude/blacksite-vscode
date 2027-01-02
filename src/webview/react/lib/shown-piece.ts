import { LIBRARY_KINDS, type LibraryKind } from "../../../shared/library-item";

/** A piece the agent put in its reply with ui_show. The transcript holds its library name, not the piece. */
export interface ShownPiece { library: string; title: string; kind: LibraryKind; about?: string }

/** The piece a ui_show result names, or null when it was not shown. */
export function readShownPiece(raw: unknown): ShownPiece | null {
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  const shown = value as (Partial<ShownPiece> & { shown?: unknown }) | null;
  return shown && typeof shown === "object" && shown.shown === true && typeof shown.library === "string" && typeof shown.title === "string" && LIBRARY_KINDS.includes(shown.kind as LibraryKind)
    ? shown as ShownPiece
    : null;
}
