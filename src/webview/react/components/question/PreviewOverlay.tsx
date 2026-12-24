import { useEffect } from "react";
import { X } from "lucide-react";
import { previewType, type QCardPreview } from "../../../../shared/questions";
import { SandboxFrame } from "./SandboxFrame";
import { VideoPreview } from "./VideoPreview";

/** One preview over the whole panel, with room to be used. */
export function PreviewOverlay({ label, preview, onClose }: { label: string; preview: QCardPreview; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div role="dialog" aria-modal="true" aria-label={label} className="fade-in fixed inset-0 z-50 flex flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pl-3 pr-1.5">
        <span className="min-w-0 flex-1 truncate text-sm text-foreground">{label}</span>
        <button type="button" onClick={onClose} title="Close" aria-label="Close" className="icon-button size-7"><X className="size-4" /></button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {preview.src && previewType(preview) === "video"
          ? <VideoPreview src={preview.src} label={label} fill />
          : preview.src
          ? <img src={preview.src} alt={label} className="mx-auto block max-w-full" />
          : <SandboxFrame preview={{ ...preview, width: undefined }} label={label} fill />}
      </div>
    </div>
  );
}
