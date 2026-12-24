import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, FolderOpen, MessageSquarePlus, Search, Shapes, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { LIBRARY_KIND_INFO, LibraryPicture, useLibraryPreview } from "@/components/library/LibraryItems";
import { PreviewHostContext, type PreviewHost } from "@/components/question/preview-host";
import { PreviewOverlay } from "@/components/question/PreviewOverlay";
import { QuestionPreview } from "@/components/question/QuestionPreview";
import { onMessage, post } from "@/lib/bridge";
import { countLabel, formatRelativeTime } from "@/lib/format";
import { useDraft } from "@/lib/use-draft";
import { cn } from "@/lib/utils";
import type { LibraryChoice, LibraryKind, LibraryPageItem, LibraryPagePreview } from "../../../../shared/library-item";
import type { QCardPreview } from "../../../../shared/questions";

/** Offered on a question and never picked. Kept, but out of the way until asked for. */
const passedOver = ({ choices }: LibraryPageItem): boolean => choices.length > 0 && choices.every(({ outcome }) => outcome === "passed");
const chosen = ({ choices }: LibraryPageItem): boolean => choices.some(({ outcome }) => outcome === "chosen");
const matches = (item: LibraryPageItem, words: readonly string[]): boolean => {
  const text = [item.name, item.title, item.about, ...item.tags, ...(item.exports ?? []), ...item.choices.flatMap(({ question, note }) => [question, note])].join(" ").toLowerCase();
  return words.every((word) => text.includes(word));
};

function Card({ item, onOpen }: { item: LibraryPageItem; onOpen: () => void }) {
  const Icon = LIBRARY_KIND_INFO[item.kind].icon;
  return (
    <button type="button" className={cn("library-card", passedOver(item) && "is-passed")} data-item={item.name} title={item.about ?? item.title} onClick={onOpen}>
      <LibraryPicture item={item} />
      <span className="flex min-w-0 items-center gap-1.5 px-2 py-1.5">
        <Icon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-xs text-foreground">{item.title}</span>
        {chosen(item) && <Check className="size-3 shrink-0 text-primary" aria-label="You chose this" />}
      </span>
    </button>
  );
}

const OUTCOME: Record<LibraryChoice["outcome"], string> = { chosen: "Chosen", passed: "Not chosen", discussed: "Shown" };

function History({ choices }: { choices: readonly LibraryChoice[] }) {
  return (
    <ul className="flex flex-col gap-2.5">
      {choices.map((choice, index) => (
        <li key={index} className="text-xs leading-snug">
          <div className="flex items-baseline gap-2">
            <span className={cn("shrink-0", choice.outcome === "chosen" ? "text-primary" : "text-muted-foreground")}>{OUTCOME[choice.outcome]}</span>
            <span className="min-w-0 flex-1 text-foreground [overflow-wrap:anywhere]">{choice.question}</span>
            <span className="shrink-0 text-muted-foreground" title={new Date(choice.at).toLocaleString()}>{formatRelativeTime(Date.parse(choice.at))}</span>
          </div>
          {choice.note && <div className="mt-0.5 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">“{choice.note}”</div>}
          {!!choice.beside?.length && <div className="mt-0.5 truncate text-muted-foreground" title={choice.beside.join(", ")}>Beside {choice.beside.join(", ")}</div>}
        </li>
      ))}
    </ul>
  );
}

function Detail({ item, shown, onBack }: { item: LibraryPageItem; shown: LibraryPagePreview | undefined; onBack: () => void }) {
  const files = item.source ? [item.source, ...item.files.map((file) => file.path)] : item.files.map((file) => file.path);
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => { back.current?.focus({ preventScroll: true }); }, [item.name]);
  return (
    <div className="mx-auto flex w-full max-w-[860px] flex-col gap-3 px-3 pb-6 pt-2" data-detail={item.name}>
      <div className="flex min-w-0 items-center gap-1">
        <button ref={back} type="button" className="workspace-action" title="Back to all" aria-label="Back to all" onClick={onBack}><ArrowLeft /></button>
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground" title={item.title}>{item.title}</h1>
        {files.length > 0 && <button type="button" className="workspace-action" title={item.source ? "Open the source" : "Show the file"} aria-label={item.source ? "Open the source" : "Show the file"} onClick={() => post({ type: "library_open", name: item.name })}><FolderOpen /></button>}
        <button type="button" className="workspace-action" title="Remove from the library" aria-label="Remove from the library" onClick={() => post({ type: "library_remove", name: item.name })}><Trash2 /></button>
      </div>
      {shown?.preview
        ? <QuestionPreview key={item.updated} preview={shown.preview} label={item.title} maxHeight={560} />
        : shown?.problem
          ? <p className="text-xs leading-snug text-muted-foreground">{shown.problem}</p>
          : <LibraryPicture item={item} />}
      <div className="flex items-start gap-3">
        <p className="min-w-0 flex-1 text-sm leading-snug text-muted-foreground [overflow-wrap:anywhere]">{item.about}</p>
        <Button size="sm" title="Start a message about it" onClick={() => post({ type: "library_use", name: item.name })}><MessageSquarePlus className="size-3.5" />Use in chat</Button>
      </div>
      {item.choices.length > 0 && <History choices={item.choices} />}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
        <dt>Name</dt><dd className="select-text truncate font-mono text-foreground">library/{item.name}</dd>
        {!!item.exports?.length && <><dt>Exports</dt><dd className="font-mono [overflow-wrap:anywhere]">{item.exports.join(", ")}</dd></>}
        {files.length > 0 && <><dt>{files.length === 1 ? "File" : "Files"}</dt><dd className="flex min-w-0 flex-col">{files.map((file) => <span key={file} className="truncate font-mono" title={file}>{file}</span>)}</dd></>}
        {item.tags.length > 0 && <><dt>Tags</dt><dd>{item.tags.join(", ")}</dd></>}
        <dt>Updated</dt><dd title={new Date(item.updated).toLocaleString()}>{formatRelativeTime(Date.parse(item.updated))}</dd>
      </dl>
    </div>
  );
}

/** What the agent has made that is worth using again, and what the user decided about it. */
export function LibraryApp() {
  const [items, setItems] = useState<LibraryPageItem[] | null>(null);
  const [view, setView] = useDraft("library.view", { query: "", kind: "", passed: false });
  const [open, setOpen] = useState("");
  const [expanded, setExpanded] = useState<{ label: string; preview: QCardPreview } | null>(null);

  useEffect(() => {
    const stop = onMessage((message) => {
      if (message.type === "library_state") setItems(message.items as LibraryPageItem[]);
    });
    post({ type: "ready" });
    return stop;
  }, []);

  const item = items?.find(({ name }) => name === open);
  const { shown, projectCss } = useLibraryPreview(open, item?.updated);

  const host = useMemo<PreviewHost>(() => ({ projectCss, expand: (label, preview) => setExpanded({ label, preview }) }), [projectCss]);
  const found = useMemo(() => {
    const words = view.query.toLowerCase().split(/\s+/).filter(Boolean);
    return (items ?? []).filter((entry) => matches(entry, words));
  }, [items, view.query]);

  if (!items) return null;
  if (item) {
    return (
      <PreviewHostContext.Provider value={host}>
        <div className="flex-1 overflow-y-auto"><Detail item={item} shown={shown} onBack={() => setOpen("")} /></div>
        {expanded && <PreviewOverlay label={expanded.label} preview={expanded.preview} onClose={() => setExpanded(null)} />}
      </PreviewHostContext.Provider>
    );
  }
  if (!items.length) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 text-center">
        <Shapes className="size-5 text-muted-foreground" aria-hidden="true" />
        <p className="max-w-[280px] text-sm leading-snug text-muted-foreground">Interfaces, scenes, models, and sounds the agent shows you are kept here, with what you chose.</p>
      </div>
    );
  }

  const kinds = (Object.keys(LIBRARY_KIND_INFO) as LibraryKind[]).filter((kind) => items.some((entry) => entry.kind === kind));
  const kind = kinds.includes(view.kind as LibraryKind) ? view.kind : "";
  const listed = found.filter((entry) => !kind || entry.kind === kind);
  const passed = listed.filter(passedOver).length;
  const visible = view.passed ? listed : listed.filter((entry) => !passedOver(entry));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 px-3 py-2">
        <label className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input type="search" className="h-7 pl-7" placeholder="Search" aria-label="Search assets" value={view.query} onChange={(event) => setView({ ...view, query: event.target.value })} />
        </label>
        {kinds.length > 1 && (
          <Select
            value={kind}
            ariaLabel="Kind"
            className="w-[116px] shrink-0"
            options={[{ value: "", label: "All kinds" }, ...kinds.map((value) => ({ value, label: LIBRARY_KIND_INFO[value].label, hint: String(items.filter((entry) => entry.kind === value).length) }))]}
            onChange={(value) => setView({ ...view, kind: value })}
          />
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
        <div className="library-grid">{visible.map((entry) => <Card key={entry.name} item={entry} onOpen={() => setOpen(entry.name)} />)}</div>
        {!visible.length && !passed && <p className="py-6 text-center text-sm text-muted-foreground">Nothing matches.</p>}
        {passed > 0 && (
          <button type="button" className="mt-3 w-full py-1 text-center text-xs text-muted-foreground hover:text-foreground" aria-expanded={view.passed} onClick={() => setView({ ...view, passed: !view.passed })}>
            {view.passed ? "Hide what you did not choose" : `Show ${countLabel(passed, "option")} you did not choose`}
          </button>
        )}
      </div>
    </div>
  );
}
