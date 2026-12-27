import { useDeferredValue, useEffect, useMemo, useRef, type MouseEvent } from "react";
import { post } from "@/lib/bridge";
import { cn } from "@/lib/utils";
import { renderChartBlock } from "@/lib/chart";
import { mermaidBlockSource, renderMermaidBlock, renderMermaidBlocks } from "@/lib/mermaid";
import { useMarkdown } from "@/lib/use-markdown";
import { splitStreaming } from "@/lib/stream-split";
import { useRenderGuard } from "@/lib/render-guard";
import "./markdown-diagrams.css";

/* Every surface's host binds workspace-ui-host.ts, which answers this by opening the diagram
   viewer — so the default works in the chat, Plans, and Tickets alike without each one wiring
   a callback through to its own provider. */
function openDiagramInViewer(source: string): void {
  post({ type: "open_diagram", source });
}

/* Same route as Open: workspace-ui-host.ts saves it to .blacksite/context/diagrams/, where the
   agent can read and patch it instead of redrawing it. */
function saveDiagramToProject(source: string): void {
  post({ type: "save_diagram", source });
}

/** Beyond this, rich rendering costs more than it returns; the tail is stated, not dropped. */
const MAX_MARKDOWN_RENDER_CHARS = 250_000;
const RENDER_TRUNCATION = "\n\n[… rich rendering capped at 250,000 characters …]";

/**
 * Copy to the clipboard, reporting whether it landed.
 *
 * The async Clipboard API is the primary path, but a webview that is not the focused
 * document is refused by it, and `navigator.clipboard` is absent entirely on an insecure
 * origin — so a rejection here is an ordinary condition rather than a broken host. The
 * legacy selection copy still works in both cases, and the caller says so either way:
 * a button that silently does nothing reads as broken.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* fall through to the legacy path */ }

  const staging = document.createElement("textarea");
  staging.value = text;
  staging.setAttribute("readonly", "");
  staging.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0";
  document.body.appendChild(staging);
  try {
    staging.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    staging.remove();
  }
}

export interface MarkdownProps {
  raw: string;
  className?: string;
  /** The reply is still being written. The blocks that are finished render as Markdown; only the
   *  block still open is plain text, so the message does not rearrange itself when it ends. */
  streaming?: boolean;
  /**
   * "inline" renders emphasis, code spans, and links with no block structure — for fields
   * the planning store normalizes with `cleanText`, which collapses whitespace and so
   * cannot hold headings, lists, or fences in the first place.
   */
  variant?: "block" | "inline";
  /** "compact" tightens heading, list, and code-block metrics for narrow side panels. */
  density?: "comfortable" | "compact";
  /**
   * Render at most this many characters, followed by a notice naming the full length.
   * Used for plan documents, which run to 50,000 characters and belong in the editor —
   * the panel expansion is a preview and should say so rather than truncating silently.
   */
  previewChars?: number;
  /** Invoked for workspace file links. Omit to leave them inert. */
  onOpenFile?: (path: string, line?: number) => void;
  /** Invoked when an inline image is clicked. Omit to leave images inert. */
  onOpenImage?: (src: string, alt: string) => void;
  /** Invoked with a Mermaid block's source by its Open button or a click on the drawn
   *  diagram. Defaults to asking the host to open the diagram viewer. */
  onOpenDiagram?: (source: string) => void;
  /**
   * Take part in the render guard (lib/render-guard.ts): heavy content is drawn only once the
   * host has noted it, and content whose drawing took the window down last time is shown as
   * plain text. Only a surface whose host answers the guard's messages should set this.
   */
  guarded?: boolean;
}

/**
 * Renders Markdown with full rich-content support, decoupled from any one webview's store.
 *
 * Event delegation handles:
 * - .cb-copy   → clipboard copy for fenced code blocks
 * - .cb-open   → onOpenDiagram, as does a click on a drawn diagram
 * - .cb-toggle → flip a Mermaid block between its diagram and its source
 * - .file-link → onOpenFile, to jump to a workspace file
 * - .md-img    → onOpenImage, for a lightbox
 *
 * Images that fail to load are replaced with a labelled placeholder, and ```mermaid blocks
 * are drawn once mounted (see the effects below).
 */
export function Markdown({
  raw,
  className,
  streaming = false,
  variant = "block",
  density = "comfortable",
  previewChars,
  onOpenFile,
  onOpenImage,
  onOpenDiagram = openDiagramInViewer,
  guarded = false,
}: MarkdownProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Tokens can arrive dozens of times a second. Deferring parse work preserves responsive
  // scrolling and input while still converging immediately once the stream settles.
  const deferredRaw = useDeferredValue(raw);
  // The renderer is a lazily-loaded chunk; until it lands (and if it never does) this
  // component renders plain text. The chat starts fetching it at startup, so by the time a reply
  // is streaming it is normally there.
  const md = useMarkdown(true);

  // While streaming, only the blocks that are finished are rendered as Markdown. That text changes
  // when a block completes, not on every token, so the parse runs a handful of times per reply
  // instead of once per token. Settled, the whole reply is the finished part.
  const parts = useMemo(
    () => (streaming && variant === "block" ? splitStreaming(deferredRaw) : { stable: deferredRaw, tail: "" }),
    [streaming, variant, deferredRaw],
  );
  const finished = parts.stable;

  // Settled block content only: a streaming reply changes key on every block, and its parse
  // already runs a block at a time.
  const guard = useRenderGuard(!streaming && variant === "block" ? finished : "", guarded);
  const allowRich = guard.phase === "rich";

  // Keep hooks unconditional: changing streaming=true → false at stream_end must not change
  // hook order (which would crash React exactly when the final response arrives). Parsing is
  // also guarded so a malformed or unusually large body falls back to readable text.
  const rendered = useMemo(() => {
    if (!md || (streaming && !finished) || !allowRich) return { html: "", failed: false, truncated: false, totalChars: 0 };
    try {
      if (variant === "inline") {
        return { html: md.renderMdInline(finished), failed: false, truncated: false, totalChars: finished.length };
      }
      const bounded = md.boundMarkdown(finished, previewChars ?? 0);
      const source = bounded.text.length > MAX_MARKDOWN_RENDER_CHARS
        ? bounded.text.slice(0, MAX_MARKDOWN_RENDER_CHARS) + RENDER_TRUNCATION
        : bounded.text;
      return { html: md.renderMd(source), failed: false, truncated: bounded.truncated, totalChars: bounded.totalChars };
    } catch {
      return { html: "", failed: true, truncated: false, totalChars: 0 };
    }
  }, [finished, streaming, md, variant, previewChars, allowRich]);

  /* While the guard waits for the host (a few milliseconds, normally), keep showing what was
     already drawn — the blocks rendered as the reply streamed — rather than flashing to plain
     text and back. Nothing new is parsed until the host has the key on disk. */
  const lastRich = useRef({ rendered, source: finished });
  if (rendered.html) lastRich.current = { rendered, source: finished };
  const holding = guard.phase === "waiting" && !rendered.html && !!lastRich.current.rendered.html;
  const shown = holding ? lastRich.current.rendered : rendered;
  // The part of the reply that arrived after the held drawing, shown as plain text meanwhile.
  const heldTail = holding && finished.startsWith(lastRich.current.source) ? finished.slice(lastRich.current.source.length) : "";

  /* One object per rendered string. React 19 re-assigns innerHTML whenever the
     dangerouslySetInnerHTML object is a new one, whether or not its __html changed — so an
     inline literal wiped this subtree on every parent re-render (a transcript scroll is
     enough), throwing away the drawn diagrams, image fallbacks, and copy feedback that the
     effects below put there, without re-running those effects to restore them. */
  const innerHtml = useMemo(() => ({ __html: shown.html }), [shown.html]);
  /** The diagrams this render started drawing, for the guard's "finished" report. */
  const diagramWork = useRef<Promise<unknown>>(Promise.resolve());

  /* A workspace-relative image in a plan document cannot load: the panel's webview
     localResourceRoots covers the extension's out/ directory only. Rather than leave a
     broken-image glyph, swap any image that fails to load for a labelled chip that points
     at the editor, where the document's own references resolve normally. */
  useEffect(() => {
    const root = containerRef.current;
    if (!root || !shown.html) return;
    const images = Array.from(root.querySelectorAll<HTMLImageElement>("img.md-img"));
    if (images.length === 0) return;

    const replace = (image: HTMLImageElement): void => {
      const chip = document.createElement("span");
      chip.className = "md-img-blocked";
      chip.textContent = image.getAttribute("alt")?.trim() || image.getAttribute("src") || "image";
      chip.title = "This image can't be loaded in the panel — open the document in the editor to view it.";
      image.replaceWith(chip);
    };
    const onError = (event: Event): void => replace(event.currentTarget as HTMLImageElement);

    for (const image of images) {
      // A cached failure can precede this effect, in which case no error event is coming.
      if (image.complete && image.naturalWidth === 0) replace(image);
      else image.addEventListener("error", onError);
    }
    return () => {
      for (const image of images) image.removeEventListener("error", onError);
    };
  }, [shown.html]);

  /* Draw ```mermaid blocks into the markup React just committed. Keyed on the HTML string
     for the same reason as the image effect: React only replaces this subtree when that
     string changes, so a diagram drawn into it survives every other re-render, and a new
     string means fresh placeholders that need drawing again. */
  useEffect(() => {
    const root = containerRef.current;
    diagramWork.current = Promise.resolve();
    if (!root || !shown.html) return;
    const blocks = Array.from(root.querySelectorAll<HTMLElement>(".cb-mermaid"));
    if (blocks.length === 0) return;
    let current = true;
    diagramWork.current = renderMermaidBlocks(blocks, () => current);
    return () => { current = false; };
  }, [shown.html]);

  /* Charts are drawn into the same kind of placeholder, synchronously, and keep watching their
     width so a resized panel gets a chart laid out for it rather than a scaled one. */
  useEffect(() => {
    const root = containerRef.current;
    if (!root || !shown.html) return;
    const stops = Array.from(root.querySelectorAll<HTMLElement>(".cb-chart"), (block) => renderChartBlock(block));
    if (stops.length === 0) return;
    return () => { for (const stop of stops) stop(); };
  }, [shown.html]);

  // After the diagrams and charts above: the guard is told the drawing finished only once all of
  // it has been laid out and painted.
  const { finished: guardFinished } = guard;
  useEffect(() => {
    if (allowRich && rendered.html) guardFinished(diagramWork.current);
  }, [allowRich, rendered.html, guardFinished]);

  // Drawing this last time never finished (the window died or hung on it): readable text, and
  // the choice to try again.
  if (guard.phase === "quarantined") {
    return (
      <>
        <div className="md-guard-notice" role="note">
          <span>Shown as plain text: the window closed while this was being drawn last time.</span>
          <button type="button" className="md-guard-draw" onClick={guard.drawAnyway}>Draw it</button>
        </div>
        <div className={cn("whitespace-pre-wrap", className)}>{deferredRaw}</div>
      </>
    );
  }

  // Nothing finished yet (the first block is still open), or no renderer: the plain text is all there is.
  if (!md || rendered.failed || (streaming && !finished) || !shown.html) {
    return <div className={cn("whitespace-pre-wrap", className)}>{deferredRaw}</div>;
  }

  function onClick(event: MouseEvent<HTMLDivElement>): void {
    const target = event.target as HTMLElement;

    // Code block copy button
    const copyBtn = target.closest(".cb-copy") as HTMLElement | null;
    if (copyBtn) {
      // The block's own source, not the first <code> anywhere inside it: a drawn Mermaid
      // diagram sits above its source and can carry code spans in its labels.
      const code = copyBtn.closest(".cb")?.querySelector(":scope > pre code");
      const label = copyBtn.textContent;
      void copyText(code?.textContent ?? "").then((copied) => {
        copyBtn.textContent = copied ? "Copied!" : "Copy failed";
        setTimeout(() => { copyBtn.textContent = label; }, 1500);
      });
      return;
    }

    // Mermaid block held back (too large, or past the per-message count): draw it on request
    const drawBtn = target.closest(".cb-draw") as HTMLElement | null;
    if (drawBtn) {
      const block = drawBtn.closest<HTMLElement>(".cb-mermaid");
      if (block) void renderMermaidBlock(block, () => block.isConnected, { force: true });
      return;
    }

    // Mermaid block: open it in the viewer, from its button or the drawn diagram itself
    const openTarget = target.closest(".cb-open, .cb-mermaid.is-rendered > .cb-diagram");
    if (openTarget) {
      const block = openTarget.closest(".cb-mermaid");
      const source = block ? mermaidBlockSource(block) : "";
      if (source.trim()) onOpenDiagram(source);
      return;
    }

    // Mermaid block: keep it with the project
    const saveBtn = target.closest(".cb-save") as HTMLElement | null;
    if (saveBtn) {
      const block = saveBtn.closest(".cb-mermaid");
      const source = block ? mermaidBlockSource(block) : "";
      if (source.trim()) saveDiagramToProject(source);
      return;
    }

    // Mermaid block: show the diagram or the source it was drawn from
    const toggleBtn = target.closest(".cb-toggle") as HTMLElement | null;
    if (toggleBtn) {
      const showingSource = toggleBtn.closest(".cb-mermaid, .cb-chart")?.classList.toggle("show-source") ?? false;
      toggleBtn.textContent = showingSource ? (toggleBtn.closest(".cb-chart:not(.cb-parts)") ? "Chart" : "Diagram") : "Source";
      toggleBtn.setAttribute("aria-pressed", String(showingSource));
      return;
    }

    // File / line hyperlinks — open in editor
    const fileLink = target.closest(".file-link") as HTMLElement | null;
    if (fileLink) {
      event.preventDefault();
      const filePath = fileLink.dataset.fileOpen ?? "";
      const lineStr = fileLink.dataset.fileLine ?? "";
      const line = lineStr ? parseInt(lineStr, 10) : undefined;
      if (filePath) onOpenFile?.(filePath, line);
      return;
    }

    // Inline images — open in lightbox
    const img = target.closest(".md-img") as HTMLImageElement | null;
    if (img && img.src) {
      onOpenImage?.(img.src, img.alt || "Image");
      return;
    }
  }

  return (
    <>
      <div
        ref={containerRef}
        className={cn("md", variant === "inline" && "md-inline", density === "compact" && "md-compact", className)}
        onClick={onClick}
        dangerouslySetInnerHTML={innerHtml}
      />
      {streaming && parts.tail && (
        <div className={cn("md-stream-tail whitespace-pre-wrap", className)}>{parts.tail}</div>
      )}
      {heldTail && (
        <div className={cn("md-stream-tail whitespace-pre-wrap", className)}>{heldTail}</div>
      )}
      {shown.truncated && (
        <div className="md-preview-notice">
          Preview of the first {new Intl.NumberFormat().format(previewChars ?? 0)} characters
          {" · "}
          {new Intl.NumberFormat().format(shown.totalChars)} in the full document — open it in the editor to read it all.
        </div>
      )}
    </>
  );
}
