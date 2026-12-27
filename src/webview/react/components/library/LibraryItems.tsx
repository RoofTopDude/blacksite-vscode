import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { AudioLines, Box, Clapperboard, Code2, Image as ImageIcon, LayoutTemplate, Palette, Presentation, Video, Workflow, X, type LucideIcon } from "lucide-react";
import { PreviewHostContext, type PreviewHost } from "@/components/question/preview-host";
import { PreviewOverlay } from "@/components/question/PreviewOverlay";
import { onMessage, post } from "@/lib/bridge";
import type { LibraryKind, LibraryPageItem, LibraryPagePreview } from "../../../../shared/library-item";

export const LIBRARY_KIND_INFO: Record<LibraryKind, { label: string; icon: LucideIcon }> = {
  interface: { label: "Interfaces", icon: LayoutTemplate },
  scene: { label: "Scenes", icon: Clapperboard },
  model: { label: "Models", icon: Box },
  sound: { label: "Sounds", icon: AudioLines },
  image: { label: "Images", icon: ImageIcon },
  video: { label: "Videos", icon: Video },
  deck: { label: "Presentations", icon: Presentation },
  diagram: { label: "Charts and diagrams", icon: Workflow },
  palette: { label: "Palettes", icon: Palette },
  kit: { label: "Modules", icon: Code2 },
};

export function LibraryPicture({ item }: { item: LibraryPageItem }) {
  const Icon = LIBRARY_KIND_INFO[item.kind].icon;
  return (
    <span className="library-picture" data-kind={item.kind}>
      {item.pictureUri ? <img src={item.pictureUri} alt="" loading="lazy" /> : <Icon aria-hidden="true" />}
    </span>
  );
}

/** The live version of the item called `name`, asked for again whenever `version` changes. */
export function useLibraryPreview(name: string, version: string | undefined): { shown?: LibraryPagePreview; projectCss: string } {
  const [shown, setShown] = useState<LibraryPagePreview & { projectCss?: string }>();
  // Several on one page each ask for their own, and hear every answer.
  useEffect(() => onMessage((message) => { if (message.type === "library_preview" && message.name === name) setShown(message as LibraryPagePreview); }), [name]);
  useEffect(() => { if (name && version) post({ type: "library_show", name }); }, [name, version]);
  return { shown: shown?.name === name ? shown : undefined, projectCss: shown?.projectCss ?? "" };
}

/** The library items a page refers to, by name. */
export const LibraryItemsContext = createContext<Readonly<Record<string, LibraryPageItem>>>({});

/** Library items beside the text that is about them, as pictures that open live. */
export function LibraryStrip({ names }: { names: readonly string[] }) {
  const items = useContext(LibraryItemsContext);
  const [open, setOpen] = useState("");
  const { shown, projectCss } = useLibraryPreview(open, items[open]?.updated);
  const host = useMemo<PreviewHost>(() => ({ projectCss }), [projectCss]);
  const title = items[open]?.title ?? open;
  return (
    <div className="library-strip">
      {names.map((name) => {
        const item = items[name];
        if (!item) return <span key={name} className="library-gone" title={`library/${name} is no longer there`}>{name}</span>;
        return (
          <button key={name} type="button" className="library-card" data-item={name} title={item.about ?? item.title} onClick={() => setOpen(name)}>
            <LibraryPicture item={item} />
            <span className="truncate px-1.5 py-1 text-2xs text-foreground">{item.title}</span>
          </button>
        );
      })}
      {open && shown?.preview && (
        <PreviewHostContext.Provider value={host}>
          <PreviewOverlay label={title} preview={shown.preview} onClose={() => setOpen("")} />
        </PreviewHostContext.Provider>
      )}
      {open && shown?.problem && (
        <p className="flex w-full items-start gap-1 text-xs leading-snug text-muted-foreground">
          <span className="min-w-0 flex-1">{shown.problem}</span>
          <button type="button" className="icon-button size-5" aria-label="Dismiss" onClick={() => setOpen("")}><X className="size-3" /></button>
        </p>
      )}
    </div>
  );
}
