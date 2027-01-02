import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Bookmark, Bot, Download, MessageSquareText, Play, Square, X } from "lucide-react";
import type { ReadResult, SavedQuery } from "../../../../database/types";
import { useTask } from "@/lib/host-call";
import { cn } from "@/lib/utils";
import { DataGrid } from "./DataGrid";
import { FailureNote } from "./FailureNote";
import { RowPanel } from "./RowPanel";
import { SqlEditor, type SqlEditorProps } from "./SqlEditor";
import { gridColumns, plural } from "./values";

export interface QuerySource {
  run(sql: string, signal: AbortSignal): Promise<ReadResult>;
  queries(signal: AbortSignal): Promise<{ saved: SavedQuery[]; recent: string[] }>;
  save(query: { id?: string; name: string; sql: string }): Promise<SavedQuery>;
  remove(id: string): Promise<void>;
  draft?: ((question: string, sql: string, signal: AbortSignal) => Promise<{ sql: string; note: string }>) | undefined;
  saveFile(sql: string, name: string): Promise<{ rows: number; more: boolean } | undefined>;
}

export interface QueryPaneProps {
  source: QuerySource;
  sql: string;
  /** The saved query being changed. */
  saved?: { id: string; name: string } | undefined;
  onSql: (sql: string, saved?: { id: string; name: string }) => void;
  onToast: (text: string) => void;
  dialect: SqlEditorProps["dialect"];
  names?: SqlEditorProps["names"];
  usualSchema?: string | undefined;
  /** What someone could start with. */
  examples?: readonly { name: string; sql: string }[] | undefined;
  resultActions?: ((sql: string, result: ReadResult) => ReactNode) | undefined;
  savedNote?: string | undefined;
  version?: unknown;
}

const isMac = /Mac/.test(navigator.platform);

export function QueryPane({ source, sql, saved, onSql, onToast, dialect, names, usualSchema, examples, resultActions, savedNote = "Saved", version }: QueryPaneProps) {
  const result = useTask<ReadResult & { sql: string }>();
  const list = useTask<{ saved: SavedQuery[]; recent: string[] }>();
  const draft = useTask<{ sql: string; note: string }>();
  const saving = useTask<void>();
  const [rail, setRail] = useState(false);
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState("");
  const [naming, setNaming] = useState<string | undefined>();
  const [selected, setSelected] = useState<number | undefined>();
  const text = useRef(sql);
  text.current = sql;

  const { run: runList } = list;
  const refresh = useCallback(() => runList((signal) => source.queries(signal)), [runList, source]);
  useEffect(() => { void refresh(); }, [refresh, version]);

  const { run: runResult } = result;
  const run = useCallback(() => {
    const statement = text.current.trim();
    if (!statement) return;
    setSelected(undefined);
    void runResult(async (signal) => ({ ...await source.run(statement, signal), sql: statement })).then(() => refresh());
  }, [runResult, source, refresh]);

  const keep = async (name: string, id?: string): Promise<void> => {
    await saving.run(async () => {
      const kept = await source.save({ name, sql: text.current, ...(id ? { id } : {}) });
      setNaming(undefined);
      onSql(text.current, { id: kept.id, name: kept.name });
      onToast(savedNote);
      await refresh();
    });
  };
  const ask = (event: FormEvent): void => {
    event.preventDefault();
    if (!question.trim()) return;
    void draft.run((signal) => source.draft!(question.trim(), text.current, signal)).then((written) => {
      if (written?.sql) { onSql(written.sql); setAsking(false); setQuestion(""); }
    });
  };
  const open = (statement: string, from?: { id: string; name: string }): void => { onSql(statement, from); setRail(false); setNaming(undefined); };

  const columns = useMemo(() => gridColumns(result.value?.columns ?? []), [result.value]);
  const rows = result.value?.rows ?? [];
  const row = selected === undefined ? undefined : rows[selected];
  const entries = list.value;
  const failure = result.failure ?? saving.failure;

  return (
    <div className="dx-body">
      <nav className={cn("dx-rail", rail && "is-open")} aria-label="Queries" onKeyDown={(event) => { if (event.key === "Escape") setRail(false); }}>
        <div className="dx-rail-scroll">
          {!!entries?.saved.length && <div className="dx-group">Saved queries</div>}
          {entries?.saved.map((query) => (
            <div key={query.id} className="dx-item-row">
              <button type="button" className={cn("dx-item", saved?.id === query.id && "is-on")} title={`${query.by === "agent" ? "Written by the agent. " : ""}${query.sql.slice(0, 300)}`} onClick={() => open(query.sql, { id: query.id, name: query.name })}>
                {query.by === "agent" ? <Bot aria-label="By the agent" /> : <Bookmark aria-hidden />}<span className="truncate">{query.name}</span>
              </button>
              <button type="button" className="dx-btn is-quiet is-icon" aria-label={`Delete ${query.name}`} title="Delete this saved query" onClick={() => void source.remove(query.id).then(() => { if (saved?.id === query.id) onSql(text.current); return refresh(); })}><X /></button>
            </div>
          ))}
          {!!examples?.length && <div className="dx-group">Examples</div>}
          {examples?.map((example) => <button key={example.name} type="button" className="dx-item" onClick={() => open(example.sql)}><span className="truncate">{example.name}</span></button>)}
          {!!entries?.recent.length && <div className="dx-group">Recent</div>}
          {entries?.recent.map((statement) => <button key={statement} type="button" className="dx-item dx-mono dx-small" title={statement.slice(0, 600)} onClick={() => open(statement)}><span className="truncate">{statement}</span></button>)}
          {entries && !entries.saved.length && !entries.recent.length && !examples?.length && <div className="dx-group">Queries you run or save are listed here.</div>}
        </div>
      </nav>
      <section className="dx-main" aria-label="Query" onPointerDown={() => setRail(false)}>
        <SqlEditor value={sql} onChange={(next) => onSql(next, saved)} onRun={run} dialect={dialect} names={names} usualSchema={usualSchema} />
        <div className="dx-run">
          {result.busy
            ? <button type="button" className="dx-btn" onClick={result.stop}><Square />Stop</button>
            : <button type="button" className="dx-btn is-main" disabled={!sql.trim()} onClick={run}><Play />Run <kbd className="dx-roomy">{isMac ? "⌘ ↵" : "Ctrl ↵"}</kbd></button>}
          {naming === undefined ? (
            <>
              <button type="button" className="dx-btn" disabled={!sql.trim() || saving.busy} title={saved ? `Save over "${saved.name}"` : "Save this query"} onClick={() => { if (saved) void keep(saved.name, saved.id); else setNaming(""); }}>Save</button>
              {saved && <button type="button" className="dx-btn is-quiet" onClick={() => setNaming(`${saved.name} copy`)}>Save as…</button>}
              <button type="button" className="dx-btn dx-narrow" aria-expanded={rail} onPointerDown={(event) => event.stopPropagation()} onClick={() => setRail(!rail)}>Queries</button>
              <span className="dx-grow" />
              {source.draft && <button type="button" className="dx-btn is-quiet" aria-expanded={asking} title="Describe what you want to know. The query is put here for you to read and run." onClick={() => setAsking(!asking)}><MessageSquareText />Write it for me</button>}
            </>
          ) : (
            <form className="dx-form" onSubmit={(event) => { event.preventDefault(); if (naming.trim()) void keep(naming.trim()); }} onKeyDown={(event) => { if (event.key === "Escape") setNaming(undefined); }}>
              <input className="dx-input" autoFocus aria-label="Name for this query" placeholder="Name this query" value={naming} onChange={(event) => setNaming(event.target.value)} />
              <button type="submit" className="dx-btn is-main" disabled={!naming.trim() || saving.busy}>Save</button>
              <button type="button" className="dx-btn is-quiet" onClick={() => setNaming(undefined)}>Cancel</button>
            </form>
          )}
        </div>
        {asking && source.draft && (
          <form className="dx-run" style={{ paddingTop: 0 }} onSubmit={ask} onKeyDown={(event) => { if (event.key === "Escape") setAsking(false); }}>
            <div className="dx-form">
              <input className="dx-input" autoFocus aria-label="What do you want to know?" placeholder="What do you want to know?" value={question} onChange={(event) => setQuestion(event.target.value)} />
              {draft.busy ? <button type="button" className="dx-btn" onClick={() => draft.clear()}>Writing. Stop</button> : <button type="submit" className="dx-btn" disabled={!question.trim()}>Write</button>}
            </div>
          </form>
        )}
        {draft.failure && <FailureNote failure={draft.failure} />}
        {draft.value?.note && !draft.busy && <div className="dx-note"><span className="dx-grow">{draft.value.note}</span><button type="button" className="dx-btn is-quiet is-icon" aria-label="Dismiss" onClick={draft.clear}><X /></button></div>}
        {result.busy && <div className="dx-busy" role="status" aria-label="Running"><span /></div>}
        {failure && <div className="pb-2"><FailureNote failure={failure} sql={sql} /></div>}
        {result.value && !result.failure ? (
          <>
            <DataGrid label="Query result" columns={columns} rows={rows} selected={selected} onSelect={(at) => setSelected(selected === at ? undefined : at)} page={result.value} empty="No rows." />
            <div className="dx-foot">
              <span>{result.value.stopped ? `The first ${plural(rows.length, "row")}` : plural(rows.length, "row")} in {result.value.ms} ms</span>
              <span className="dx-grow" />
              {resultActions?.(result.value.sql, result.value)}
              <button type="button" className="dx-btn is-quiet" disabled={saving.busy || !rows.length} title="Runs the query again and saves every row" onClick={() => void saving.run(async () => {
                const file = await source.saveFile(result.value!.sql, saved?.name ?? "result");
                if (file) onToast(file.more ? `Saved the first ${plural(file.rows, "row")}` : `Saved ${plural(file.rows, "row")}`);
              })}><Download />{saving.busy ? "Saving" : "CSV"}</button>
            </div>
          </>
        ) : !failure && <div className="dx-empty">{result.busy ? "Running…" : "Results appear here. Queries can read but not change anything."}</div>}
      </section>
      {row && (
        <RowPanel title={`Row ${selected! + 1}`} columns={columns} row={row} onClose={() => setSelected(undefined)} onCopied={() => onToast("Copied")} onMove={(by) => setSelected(Math.max(0, Math.min(rows.length - 1, selected! + by)))} />
      )}
    </div>
  );
}
