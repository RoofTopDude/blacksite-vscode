import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { MessageSquareText } from "lucide-react";
import type { DataOverview } from "../../../../data/data-page-protocol";
import type { AskAbout } from "../../../../database/protocol";
import { Browse, type BrowsePlace, type BrowseSource } from "@/components/data/Browse";
import { FailureNote } from "@/components/data/FailureNote";
import { QueryPane, type QuerySource } from "@/components/data/QueryPane";
import { useToast } from "@/components/data/use-toast";
import { asQuery } from "@/components/data/values";
import { onMessage, post, readUiState, writeUiState } from "@/lib/bridge";
import { asFailure, useTask } from "@/lib/host-call";
import { cn } from "@/lib/utils";
import { ask } from "./api";
import { OverviewPage } from "./OverviewPage";
import { SearchPage } from "./SearchPage";

type Tab = "overview" | "browse" | "query" | "search";
const TABS: readonly { id: Tab; label: string }[] = [
  { id: "overview", label: "Overview" }, { id: "browse", label: "Browse" }, { id: "query", label: "Query" }, { id: "search", label: "Search" },
];
const ROWS_TO_CHAT = 50;
const EXAMPLES = [
  { name: "Longest chats", sql: "select title, message_count, model, started_at\nfrom core_agent_sessions\norder by message_count desc\nlimit 20" },
  { name: "Messages by model", sql: "select provider, model, count(*) as replies\nfrom core_messages\nwhere role = 'assistant'\ngroup by provider, model\norder by replies desc" },
  { name: "Chats each day", sql: "select date(started_at) as day, count(*) as chats\nfrom core_agent_sessions\ngroup by day\norder by day desc\nlimit 30" },
  { name: "Files in the index", sql: "select title, mime, chunk_count, embedding_count\nfrom v_documents_with_chunk_counts\norder by chunk_count desc\nlimit 50" },
] as const;

interface Kept {
  tab: Tab;
  place: BrowsePlace;
  query: { sql: string; saved?: { id: string; name: string } };
  search: string;
}

export function DataApp() {
  const [kept, setKept] = useState<Kept>(() => ({ tab: "overview", place: { filters: [] }, query: { sql: "" }, search: "", ...readUiState<Partial<Kept>>("data-page", {}) }));
  const [version, setVersion] = useState(0);
  const overview = useTask<DataOverview>();
  const names = useTask<Record<string, string[]>>();
  const { toast, shown } = useToast();
  const change = useCallback((next: Partial<Kept>) => setKept((before) => ({ ...before, ...next })), []);
  useEffect(() => { writeUiState("data-page", kept); }, [kept]);

  const { tab, place, query } = kept;
  const { run: loadOverview } = overview;
  useEffect(() => { void loadOverview((signal) => ask("overview", undefined, signal)); }, [loadOverview, version, tab]);
  const { run: loadNames } = names;
  useEffect(() => { if (tab === "query") void loadNames((signal) => ask("names", undefined, signal)); }, [loadNames, tab, version]);
  useEffect(() => {
    const off = onMessage((message: { type: string; sql?: string; id?: string; name?: string }) => {
      if (message.type === "data_changed") setVersion((before) => before + 1);
      if (message.type === "data_show" && message.sql) change({ tab: "query", query: { sql: message.sql, ...(message.id ? { saved: { id: message.id, name: message.name ?? "" } } : {}) } });
    });
    post({ type: "page_ready" });
    return off;
  }, [change]);

  const canDraft = overview.value?.canDraft ?? false;
  const source = useMemo((): BrowseSource => ({
    usualSchema: "main",
    tables: (signal) => ask("tables", undefined, signal),
    detail: (table, signal) => ask("detail", { table }, signal),
    rows: (table, request, signal) => ask("rows", { table, request }, signal),
    count: (table, filters, signal) => ask("count", { table, filters }, signal),
    row: (table, match, signal) => ask("row", { table, match }, signal),
    saveFile: (table, filters, sort) => ask("saveFile", { name: table.name, from: { table, filters, ...(sort ? { sort } : {}) } }),
  }), []);
  const queries = useMemo((): QuerySource => ({
    run: (sql, signal) => ask("query", { sql }, signal),
    queries: (signal) => ask("queries", undefined, signal),
    save: (entry) => ask("saveQuery", entry),
    remove: (id) => ask("deleteQuery", { id }),
    draft: canDraft ? (question, sql, signal) => ask("draft", { question, sql }, signal) : undefined,
    saveFile: (sql, name) => ask("saveFile", { name, from: { sql } }),
  }), [canDraft]);
  const askButton = (label: string, about: () => AskAbout, title: string, icon = false): ReactNode => (
    <button type="button" className={cn("dx-btn is-quiet", icon && "is-icon")} title={title} aria-label={label} onClick={() => { void ask("ask", { about: about() }).catch((error: unknown) => toast(asFailure(error).message)); }}><MessageSquareText />{!icon && <span className="dx-roomy">{label}</span>}</button>
  );
  const onPlace = useCallback((next: BrowsePlace) => change({ place: next }), [change]);
  const again = (): void => setVersion((before) => before + 1);

  return (
    <div className="dx">
      <div className="dx-bar">
        <div className="workspace-segmented dx-tabs" role="tablist" aria-label="Data">
          {TABS.map((entry) => <button key={entry.id} type="button" role="tab" aria-selected={tab === entry.id} className={cn(tab === entry.id && "is-on")} onClick={() => change({ tab: entry.id })}>{entry.label}</button>)}
        </div>
      </div>
      {overview.failure ? <FailureNote failure={overview.failure}><button type="button" className="dx-btn" onClick={again}>Try again</button></FailureNote>
        : !overview.value ? <div className="dx-busy" role="status" aria-label="Loading"><span /></div>
          : tab === "overview" ? <OverviewPage overview={overview.value} onOpen={(next) => change({ tab: "browse", place: next })} onSearch={() => change({ tab: "search" })} />
            : tab === "search" ? <SearchPage overview={overview.value} text={kept.search} onText={(search) => change({ search })} />
              : tab === "query" ? (
                <QueryPane
                  source={queries} sql={query.sql} saved={query.saved} onSql={(sql, saved) => change({ query: { sql, ...(saved ? { saved } : {}) } })} onToast={toast} dialect="sqlite" names={names.value} examples={EXAMPLES} version={version}
                  resultActions={(sql, result) => askButton("Ask about this result", () => ({ kind: "result", sql, columns: result.columns.map((column) => column.name), rows: result.rows.slice(0, ROWS_TO_CHAT), total: result.rows.length }), `Starts a message with this result attached${result.rows.length > ROWS_TO_CHAT ? ` (its first ${ROWS_TO_CHAT} rows)` : ""}. It goes to your model provider.`)}
                />
              ) : (
                <Browse
                  source={source} place={place} onPlace={onPlace} onToast={toast} version={version} pageSize={overview.value.pageSize}
                  tableActions={(table) => askButton("Ask the agent", () => ({ kind: "table", table }), "Starts a message about this table. No rows go with it.")}
                  rowActions={(table, columns, row) => askButton("Ask about this row", () => ({ kind: "row", table, columns: columns.map((column) => column.name), row: [...row] }), "Starts a message with this row attached. It goes to your model provider.", true)}
                  onOpenQuery={(at) => change({ tab: "query", query: { sql: asQuery(at.table, "main", at.filters, at.sort, "sqlite") } })}
                  emptyDatabase={<span>The store has no tables.</span>}
                />
              )}
      {shown}
    </div>
  );
}
