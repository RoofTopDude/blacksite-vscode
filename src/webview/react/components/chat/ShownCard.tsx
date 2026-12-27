import { useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, Play, Presentation } from "lucide-react";
import { LIBRARY_KIND_INFO, useLibraryPreview } from "@/components/library/LibraryItems";
import { PreviewHostContext, type PreviewHost } from "@/components/question/preview-host";
import { QuestionPreview } from "@/components/question/QuestionPreview";
import { onMessage, post } from "@/lib/bridge";
import { actions } from "@/lib/store";
import { LIBRARY_KINDS, type LibraryItem, type LibraryKind } from "../../../../shared/library-item";

interface Shown { library: string; title: string; kind: LibraryKind; about?: string }
interface Card { item?: LibraryItem; picture?: string }

/** Kinds that take a graphics context or a while to get ready. They wait, as a picture, to be asked for. */
const ON_REQUEST: ReadonlySet<LibraryKind> = new Set(["scene", "model", "deck"]);

function readShown(raw: unknown): Shown | null {
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  const shown = value as (Partial<Shown> & { shown?: unknown }) | null;
  return shown && typeof shown === "object" && shown.shown === true && typeof shown.library === "string" && typeof shown.title === "string" && LIBRARY_KINDS.includes(shown.kind as LibraryKind)
    ? shown as Shown
    : null;
}

/** Something the agent made and put in its reply, live: a chart, an interface, a scene, a presentation. */
export function ShownCard({ result }: { result: unknown }) {
  const shown = useMemo(() => readShown(result), [result]);
  return shown ? <Card key={shown.library} shown={shown} /> : null;
}

function Card({ shown: { library: name, title, kind, about } }: { shown: Shown }) {
  const box = useRef<HTMLElement>(null);
  const [card, setCard] = useState<Card>();
  const [live, setLive] = useState(false);
  const [problem, setProblem] = useState("");
  const waits = ON_REQUEST.has(kind);
  const { icon: Icon, label } = LIBRARY_KIND_INFO[kind];

  // Asked for once it is about to be seen: a long chat holds many of these.
  useEffect(() => {
    const stop = onMessage((message) => { if (message.type === "library_card" && message.name === name) setCard({ item: message.item, picture: message.picture }); });
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      post({ type: "library_card", name });
      if (!waits) setLive(true);
    }, { rootMargin: "300px" });
    if (box.current) seen.observe(box.current);
    return () => { stop(); seen.disconnect(); };
  }, [name, waits]);

  const item = card?.item;
  const { shown: preview, projectCss } = useLibraryPreview(live ? name : "", item?.updated);
  const host = useMemo<PreviewHost>(() => ({ projectCss }), [projectCss]);
  const gone = !!card && !item;
  const trouble = gone ? "It is no longer in the library." : problem || preview?.problem;
  const opening = live && !preview;

  return (
    <section ref={box} className="shown-card" data-shown={name} aria-label={title}>
      <header>
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-label={label} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={about ?? title}>{title}</span>
        {item && kind === "deck" && (
          <button type="button" className="shown-action" title="Open it in a tab, to present or save as PowerPoint, PDF or video" onClick={() => post({ type: "library_present", name })}>
            <Presentation className="size-3.5" aria-hidden="true" />Present
          </button>
        )}
        {item && (item.source || item.files.length > 0) && (
          <button type="button" className="icon-button size-6" title={item.source || kind === "deck" ? "Open the source" : "Show the file"} aria-label={`${item.source || kind === "deck" ? "Open the source of" : "Show the file of"} ${title}`} onClick={() => post({ type: "library_open", name })}>
            <FolderOpen className="size-3.5" />
          </button>
        )}
      </header>
      {trouble ? <p className="px-2.5 pb-2 text-xs leading-snug text-muted-foreground">{trouble}</p>
        : live && preview?.preview ? (
          <PreviewHostContext.Provider value={host}>
            <QuestionPreview
              key={item?.updated}
              preview={preview.preview}
              label={title}
              maxHeight={480}
              onMoment={(moment) => actions.injectContext(`This is about "${title}" (library/${name}), ${moment}.`, `${title}, ${moment}`)}
              onProblem={setProblem}
            />
          </PreviewHostContext.Provider>
        ) : (
          <button type="button" className="shown-picture" disabled={!waits || live || !card} aria-label={waits ? `Open ${title} live` : title} onClick={() => setLive(true)}>
            {card?.picture ? <img src={card.picture} alt="" /> : <span className="shown-blank" aria-hidden="true"><Icon className="size-5" /></span>}
            {waits && card && <span className="shown-play" data-opening={opening || undefined}><Play className="size-4" aria-hidden="true" /></span>}
          </button>
        )}
    </section>
  );
}
