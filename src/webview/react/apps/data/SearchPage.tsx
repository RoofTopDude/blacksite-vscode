import { useEffect } from "react";
import { FileText, Search } from "lucide-react";
import type { DataOverview, SearchAnswer, SearchHit } from "../../../../data/data-page-protocol";
import { FailureNote } from "@/components/data/FailureNote";
import { plural } from "@/components/data/values";
import { useTask } from "@/lib/host-call";
import { ask } from "./api";

function Hit({ hit }: { hit: SearchHit }) {
  const opening = useTask<void>();
  return (
    <div className="dx-hit">
      <div className="flex flex-wrap items-center gap-2">
        {hit.file
          ? <button type="button" className="dx-link-plain" title={`Open ${hit.file}`} onClick={() => void opening.run(() => ask("openFile", { file: hit.file! }))}><FileText className="size-3.5" aria-hidden />{hit.title}</button>
          : <strong>{hit.title}</strong>}
        {hit.page && <span className="dx-muted dx-small">page {hit.page}</span>}
        <span className="dx-grow" />
        {hit.score !== undefined && <span className="dx-muted dx-small" title="How close its meaning is to what you typed">{Math.round(hit.score * 100)}% alike</span>}
      </div>
      {opening.failure && <FailureNote failure={opening.failure} />}
      <p>{hit.text}</p>
    </div>
  );
}

export function SearchPage({ overview, text, onText }: { overview: DataOverview; text: string; onText: (text: string) => void }) {
  const answer = useTask<SearchAnswer & { text: string }>();
  const { run } = answer;
  const search = (): void => { if (text.trim()) void run(async (signal) => ({ ...await ask("search", { text: text.trim() }, signal), text: text.trim() })); };
  // Coming back to the tab with something typed shows its results again.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on arriving
  useEffect(search, []);

  if (!overview.passages) {
    return (
      <div className="dx-empty">
        <strong style={{ color: "var(--foreground)" }}>There is nothing to search yet</strong>
        <span>Attach a PDF, a document or a text file in the chat. Blacksite splits it into passages, and you and the agent can search them here.</span>
        {overview.running > 0 && <span role="status">Reading {plural(overview.running, "file")} now.</span>}
      </div>
    );
  }
  const found = answer.value;
  return (
    <div className="dx-page">
      <div className="dx-col is-wide">
        <form className="flex gap-2" role="search" onSubmit={(event) => { event.preventDefault(); search(); }}>
          <div className="dx-find dx-grow" style={{ margin: 0, height: 34, flex: 1 }}><Search className="size-3.5" aria-hidden /><input autoFocus value={text} aria-label="Search the files you attached" placeholder="Search the files you attached" onChange={(event) => onText(event.target.value)} /></div>
          <button type="submit" className="dx-btn is-main" style={{ height: 34 }} disabled={!text.trim() || answer.busy}>{answer.busy ? "Searching" : "Search"}</button>
        </form>
        {answer.failure && <FailureNote failure={answer.failure} />}
        {!found && !answer.failure && <p className="dx-small" style={{ marginTop: 10 }}>{plural(overview.passages, "passage")} from {plural(overview.files, "file")}.</p>}
        {found && (
          <>
            <p className="dx-small" style={{ margin: "12px 0 4px" }}>
              {found.hits.length ? `${plural(found.hits.length, "passage")} ${found.by === "meaning" ? "closest in meaning" : "with those words"}.` : found.by === "meaning" ? "Nothing close to that." : "No passage has all of those words."}
              {found.note && ` ${found.note}`}
            </p>
            {found.hits.map((hit) => <Hit key={hit.id} hit={hit} />)}
          </>
        )}
      </div>
    </div>
  );
}
