import { useState } from "react";
import { Maximize2 } from "lucide-react";
import { Markdown } from "@/components/ui/markdown";
import { cn } from "@/lib/utils";
import { isDrawnPreview, parseSwatches, previewType, type QCardPreview } from "../../../../shared/questions";
import { usePreviewHost } from "./preview-host";
import { SandboxFrame, type PreviewValue } from "./SandboxFrame";
import type { OnMoment } from "./Transport";
import { VideoPreview } from "./VideoPreview";

/** A fence longer than any inside the content, so nothing in it can close the block early. */
function fenced(language: string, content: string): string {
  const longest = Math.max(2, ...[...content.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${content.replace(/\s+$/, "")}\n${fence}`;
}

function Swatches({ content }: { content: string }) {
  const swatches = parseSwatches(content);
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-px overflow-hidden rounded-md border border-border bg-border">
      {swatches.map((swatch, index) => (
        <div key={index} className="bg-background">
          <div className="h-11" style={{ background: swatch.value }} />
          <div className="px-2 py-1.5">
            {swatch.name && <div className="truncate text-xs text-foreground">{swatch.name}</div>}
            <div className="truncate font-mono text-2xs text-muted-foreground">{swatch.value}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

function DrawnPreview({ preview, label }: { preview: QCardPreview; label: string }) {
  const content = preview.content ?? "";
  switch (previewType(preview)) {
    case "image":
      return preview.src ? <img src={preview.src} alt={label} className="block max-h-[420px] w-full rounded-md object-contain" /> : null;
    case "colors":
      return <Swatches content={content} />;
    case "diagram":
      return <Markdown raw={fenced("mermaid", content)} density="compact" className="preview-drawn" />;
    case "chart":
      return <Markdown raw={fenced("chart", content)} density="compact" className="preview-drawn" />;
    case "code":
      return <Markdown raw={fenced(preview.language ?? "", content)} density="compact" className="preview-drawn" />;
    default:
      return <Markdown raw={content} density="compact" className="preview-drawn" />;
  }
}

/**
 * One preview, whichever way it was written. A preview that cannot be shown takes up one quiet
 * line and says why on hover: the option it belongs to can still be chosen.
 */
export function QuestionPreview({ preview, label, maxHeight, value, onMoment, onProblem, className }: {
  preview: QCardPreview;
  label: string;
  maxHeight?: number;
  value?: PreviewValue;
  /** The user has something to say about one moment of a scene, sound or video. */
  onMoment?: OnMoment;
  onProblem?: (message: string) => void;
  className?: string;
}) {
  const host = usePreviewHost();
  const [problem, setProblem] = useState<string | null>(preview.problem ?? null);
  if (problem) {
    return <div className={cn("text-xs text-muted-foreground", className)} title={problem}>No preview — it did not render.</div>;
  }
  const fail = (message: string) => { setProblem(message); onProblem?.(message); };
  const type = previewType(preview);
  const drawn = isDrawnPreview(preview);
  // Diagrams and charts carry their own controls for opening them larger.
  const expandable = host.expand && (!drawn || type === "image" || type === "video");
  return (
    <div className={cn("group/preview relative", className)}>
      {type === "video" && preview.src
        ? <VideoPreview src={preview.src} label={label} onMoment={onMoment} onProblem={fail} />
        : drawn
          ? <DrawnPreview preview={preview} label={label} />
          : <SandboxFrame preview={preview} label={label} maxHeight={maxHeight} value={value} onMoment={onMoment} onProblem={fail} />}
      {expandable && (
        <button
          type="button"
          onClick={() => host.expand!(label, preview)}
          title="View full size"
          aria-label={`View ${label} full size`}
          className="icon-button absolute right-1.5 top-1.5 size-6 border border-border bg-background opacity-0 transition-opacity focus-visible:opacity-100 group-hover/preview:opacity-100"
        >
          <Maximize2 className="size-3" />
        </button>
      )}
    </div>
  );
}
