import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Bot, ChevronDown, Eye, MessageSquareText, Plus, Settings2 } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import type { AskAbout, ConnectionView, TableRef, Viewer } from "../../../../database/protocol";
import type { Failure, TableAccess } from "../../../../database/types";
import { Browse, type BrowsePlace, type BrowseSource } from "@/components/data/Browse";
import { FailureNote } from "@/components/data/FailureNote";
import { QueryPane, type QuerySource } from "@/components/data/QueryPane";
import { useToast } from "@/components/data/use-toast";
import { asQuery } from "@/components/data/values";
import { onMessage, post, readUiState, writeUiState } from "@/lib/bridge";
import { useTask } from "@/lib/host-call";
import { cn } from "@/lib/utils";
import { AccessPage } from "./AccessPage";
import { ActivityPage } from "./ActivityPage";
import { ask, place as address } from "./api";
import { ConnectPage } from "./ConnectPage";
import { EnvironmentTag } from "./parts";
import { SettingsPage } from "./SettingsPage";

type Tab = "browse" | "query" | "activity" | "access" | "settings";
const TABS: readonly { id: Tab; label: string }[] = [
  { id: "browse", label: "Browse" }, { id: "query", label: "Query" }, { id: "activity", label: "Activity" }, { id: "access", label: "Agent access" },
];
/** Rows that go along when a result is taken into a chat. */
const ROWS_TO_CHAT = 50;
const NOWHERE: BrowsePlace = { filters: [] };

interface Kept {
  current: string;
  tab: Tab;
  places: Record<string, BrowsePlace>;
  queries: Record<string, { sql: string; saved?: { id: string; name: string } }>;
}

function Password({ connection, failure, onDone }: { connection: ConnectionView; failure: Failure; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const trying = useTask<unknown>();
  return (
    <div className="dx-page"><form className="dx-col is-slim" onSubmit={(event) => { event.preventDefault(); void trying.run((signal) => ask("password", { id: connection.id, password }, signal)).then((done) => { if (done) onDone(); }); }}>
      <h2>Password for {connection.name}</h2>
      <p>{failure.message} Signing in as {connection.user} on {address(connection)}.</p>
      {trying.failure && <FailureNote failure={trying.failure} />}
      <label className="dx-label" htmlFor="dx-password">Password</label>
      <input id="dx-password" className="dx-input" type="password" autoFocus autoComplete="off" value={password} onChange={(event) => setPassword(event.target.value)} />
      <button type="submit" className="dx-btn is-main" style={{ marginTop: 14 }} disabled={trying.busy}>{trying.busy ? "Connecting" : "Connect"}</button>
    </form></div>
  );
}

function Switcher({ connections, current, onPick, onNew, onSettings }: { connections: readonly ConnectionView[]; current: ConnectionView | undefined; onPick: (id: string) => void; onNew: () => void; onSettings: () => void }) {
  const here = connections.filter((entry) => entry.here);
  const elsewhere = connections.filter((entry) => !entry.here);
  const item = (entry: ConnectionView): ReactNode => (
    <DropdownMenu.Item key={entry.id} className="dx-menu-item" onSelect={() => onPick(entry.id)}>
      <span className={cn("dx-dot", entry.id === current?.id && "is-on")} aria-hidden />
      <span className="dx-grow"><span className="flex items-center gap-2"><span className="truncate">{entry.name}</span><EnvironmentTag value={entry.environment} /></span><span className="dx-muted dx-small block truncate">{address(entry)}. {entry.agentHere ? "Agent can read" : "Agent has no access"}</span></span>
    </DropdownMenu.Item>
  );
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" className="dx-switch" aria-label={current ? `Connection: ${current.name}, ${current.environment}` : "Choose a connection"}>
          {current ? <><span className="dx-dot is-on" aria-hidden /><span className="truncate">{current.name}</span><EnvironmentTag value={current.environment} /></> : "New connection"}
          <ChevronDown className="size-3.5" aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="dx-menu" align="start" sideOffset={5} collisionPadding={10}>
          {here.map(item)}
          {elsewhere.length > 0 && <DropdownMenu.Label className="dx-group">From your other projects</DropdownMenu.Label>}
          {elsewhere.map(item)}
          {connections.length > 0 && <DropdownMenu.Separator className="dx-menu-line" />}
          <DropdownMenu.Item className="dx-menu-item" onSelect={onNew}><Plus className="size-3.5" />Connect a database</DropdownMenu.Item>
          {current && <DropdownMenu.Item className="dx-menu-item" onSelect={onSettings}><Settings2 className="size-3.5" />Settings for {current.name}</DropdownMenu.Item>}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function Connection({ connection, tab, as, version, place, query, onPlace, onQuery, onTab, onAs, onToast, onReconnect, onForgotten }: {
  connection: ConnectionView; tab: Tab; as: Viewer; version: number;
  place: BrowsePlace; query: Kept["queries"][string];
  onPlace: (place: BrowsePlace) => void; onQuery: (sql: string, saved?: { id: string; name: string }) => void;
  onTab: (tab: Tab) => void; onAs: (as: Viewer) => void; onToast: (text: string) => void; onReconnect: () => void; onForgotten: (script?: string) => void;
}) {
  const { id, agentHere } = connection;
  const [access, setAccess] = useState<TableAccess[] | undefined>();
  const names = useTask<Record<string, string[]>>();
  const checkedAt = connection.agent?.checkedAt;
  useEffect(() => {
    let gone = false;
    setAccess(undefined);
    if (checkedAt) void ask("agentAccess", { id }).then((given) => { if (!gone) setAccess(given); }, () => undefined);
    return () => { gone = true; };
  }, [id, checkedAt]);
  const { run: loadNames } = names;
  useEffect(() => { if (tab === "query") void loadNames((signal) => ask("names", { id, as }, signal)); }, [loadNames, tab, id, as]);

  const agentSees = useMemo(() => {
    if (!agentHere || !access || as === "agent") return undefined;
    const seen = new Map(access.map((table) => [`${table.schema}\n${table.name}`, new Set(table.columns)]));
    return (table: TableRef, column?: string): boolean => { const columns = seen.get(`${table.schema}\n${table.name}`); return !!columns && (column === undefined || columns.has(column)); };
  }, [access, agentHere, as]);

  const source = useMemo((): BrowseSource => ({
    usualSchema: "public",
    tables: (signal) => ask("tables", { id, as }, signal),
    detail: (table, signal) => ask("detail", { id, as, table, opened: true }, signal),
    rows: (table, request, signal) => ask("rows", { id, as, table, request }, signal),
    count: (table, filters, signal) => ask("count", { id, as, table, filters }, signal),
    row: (table, match, signal) => ask("row", { id, as, table, match }, signal),
    saveFile: (table, filters, sort) => ask("saveFile", { id, as, name: table.name, from: { table, filters, ...(sort ? { sort } : {}) } }),
  }), [id, as]);
  const queries = useMemo((): QuerySource => ({
    run: (sql, signal) => ask("query", { id, as, sql }, signal),
    queries: (signal) => ask("queries", { id }, signal),
    save: (entry) => ask("saveQuery", { id, query: entry }),
    remove: (entry) => ask("deleteQuery", { id, query: entry }),
    draft: (question, sql, signal) => ask("draft", { id, question, sql }, signal),
    saveFile: (sql, name) => ask("saveFile", { id, as, name, from: { sql } }),
  }), [id, as]);

  const toChat = useCallback((about: AskAbout) => { void ask("ask", { id, about }).catch((error: unknown) => onToast(error instanceof Error ? error.message : "That did not work.")); }, [id, onToast]);
  const askButton = (label: string, about: () => AskAbout, title: string, icon = false): ReactNode => (
    <button type="button" className={cn("dx-btn is-quiet", icon && "is-icon")} title={title} aria-label={icon ? label : undefined} onClick={() => toChat(about())}><MessageSquareText />{!icon && <span className="dx-roomy">{label}</span>}</button>
  );

  if (tab === "access") return <AccessPage key={id} connection={connection} version={version} onToast={onToast} />;
  if (tab === "activity") return <ActivityPage connection={connection} version={version} />;
  if (tab === "settings") return <SettingsPage key={id} connection={connection} onChange={onReconnect} onForgotten={onForgotten} />;
  if (tab === "query") {
    return (
      <QueryPane
        key={`${id} ${as}`} source={queries} sql={query?.sql ?? ""} saved={query?.saved} onSql={onQuery} onToast={onToast} dialect="postgres" names={names.value} usualSchema="public"
        savedNote={agentHere ? "Saved. The agent can use it too" : "Saved"} version={version}
        resultActions={(sql, result) => askButton("Ask about this result", () => ({ kind: "result", sql, columns: result.columns.map((column) => column.name), rows: result.rows.slice(0, ROWS_TO_CHAT), total: result.rows.length }), `Starts a message with this result attached${result.rows.length > ROWS_TO_CHAT ? ` (its first ${ROWS_TO_CHAT} rows)` : ""}. It goes to your model provider.`)}
      />
    );
  }
  return (
    <Browse
      key={`${id} ${as}`} source={source} place={place} onPlace={onPlace} onToast={onToast} agentSees={agentSees}
      notice={as === "agent"
        ? <div className="dx-note"><Bot aria-hidden /><span className="dx-grow">This is what the agent sees, through its own login.</span><button type="button" className="dx-btn" onClick={() => onAs("owner")}>Back to my view</button></div>
        : !connection.agent && <div className="dx-note"><Bot aria-hidden /><span className="dx-grow">The agent can't see this database yet. You choose what it can read.</span><button type="button" className="dx-btn is-main" onClick={() => onTab("access")}>Let the agent in</button></div>}
      tableActions={(table) => agentHere && (as === "agent" || agentSees?.(table)) ? askButton("Ask the agent", () => ({ kind: "table", table }), "Starts a message about this table. No rows go with it.") : null}
      rowActions={(table, columns, row) => askButton("Ask about this row", () => ({ kind: "row", table, columns: columns.map((column) => column.name), row: [...row] }), "Starts a message with this row attached. It goes to your model provider.", true)}
      onOpenQuery={(at) => { onQuery(asQuery(at.table, "public", at.filters, at.sort)); onTab("query"); }}
      emptyDatabase={<><span>{as === "agent" ? "The agent cannot read any table here." : `There are no tables in ${connection.database} that ${connection.user} can see.`}</span>{as === "agent" ? <button type="button" className="dx-btn" onClick={() => onAs("owner")}>Back to my view</button> : <button type="button" className="dx-btn" onClick={onReconnect}>Connect as someone else</button>}</>}
      onFailure={(failure, retry) => failure.kind === "password" && as === "owner"
        ? <Password connection={connection} failure={failure} onDone={retry} />
        : <><FailureNote failure={failure}><button type="button" className="dx-btn" onClick={retry}>Try again</button></FailureNote>{as === "agent" ? <div className="dx-empty"><button type="button" className="dx-btn" onClick={() => onAs("owner")}>Back to my view</button></div> : <div className="dx-empty"><span>{address(connection)} as {connection.user}</span><button type="button" className="dx-btn" onClick={onReconnect}>Change how it connects</button></div>}</>}
    />
  );
}

export function ExternalDataApp() {
  const connections = useTask<ConnectionView[]>();
  const [kept, setKept] = useState<Kept>(() => readUiState<Kept>("external-data", { current: "", tab: "browse", places: {}, queries: {} }));
  const [connecting, setConnecting] = useState<"new" | "change" | undefined>();
  const [as, setAs] = useState<Viewer>("owner");
  const [version, setVersion] = useState(0);
  const [left, setLeft] = useState<string | undefined>();
  const { toast, shown } = useToast();

  useEffect(() => { writeUiState("external-data", kept); }, [kept]);
  const change = useCallback((next: (before: Kept) => Partial<Kept>) => setKept((before) => ({ ...before, ...next(before) })), []);
  const { run } = connections;
  const load = useCallback(() => run(async (signal) => (await ask("state", undefined, signal)).connections), [run]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { const off = onMessage((message: { type: string; connection?: string; sql?: string }) => {
    if (message.type === "external_changed") { setVersion((before) => before + 1); void load(); }
    if (message.type === "external_show" && message.connection) {
      const id = message.connection;
      setConnecting(undefined);
      setAs("owner");
      change(({ queries }) => ({ current: id, tab: message.sql ? "query" : "browse", ...(message.sql ? { queries: { ...queries, [id]: { sql: message.sql } } } : {}) }));
    }
  }); post({ type: "page_ready" }); return off; }, [load, change]);

  const all = connections.value;
  const current = all?.find((entry) => entry.id === kept.current) ?? all?.find((entry) => entry.here);
  const pick = (id: string): void => {
    setConnecting(undefined); setAs("owner"); setLeft(undefined);
    change(({ tab }) => ({ current: id, tab: tab === "settings" ? "browse" : tab }));
    if (!all?.find((entry) => entry.id === id)?.here) void ask("useHere", { id });
  };
  const id = current?.id ?? "";
  const onPlace = useCallback((place: BrowsePlace) => change(({ places }) => ({ places: { ...places, [id]: place } })), [change, id]);
  const onQuery = useCallback((sql: string, saved?: { id: string; name: string }) => change(({ queries }) => ({ queries: { ...queries, [id]: { sql, ...(saved ? { saved } : {}) } } })), [change, id]);
  const setTab = (tab: Tab): void => { setConnecting(undefined); change(() => ({ tab })); };
  const connectPage = connecting !== undefined || (all && !current);
  // Shown to the agent's eyes only while the agent still has some.
  const viewer: Viewer = as === "agent" && current?.agent ? "agent" : "owner";

  if (connections.failure) return <div className="dx"><FailureNote failure={connections.failure}><button type="button" className="dx-btn" onClick={() => void load()}>Try again</button></FailureNote></div>;
  if (!all) return <div className="dx" role="status" aria-label="Loading"><div className="dx-busy"><span /></div></div>;
  return (
    <div className="dx">
      {all.length > 0 && (
        <div className="dx-bar">
          <Switcher connections={all} current={connecting === "new" ? undefined : current} onPick={pick} onNew={() => setConnecting("new")} onSettings={() => setTab("settings")} />
          {current && !connectPage && (
            <>
              <div className="workspace-segmented dx-tabs" role="tablist" aria-label="Connection">
                {TABS.map((entry) => <button key={entry.id} type="button" role="tab" aria-selected={kept.tab === entry.id} className={cn(kept.tab === entry.id && "is-on")} onClick={() => setTab(entry.id)}>{entry.label}</button>)}
              </div>
              <span className="dx-grow" style={{ minWidth: 0 }} />
              {current.agent && (kept.tab === "browse" || kept.tab === "query") && <button type="button" className="dx-btn is-quiet dx-wide" aria-pressed={viewer === "agent"} title="Look through the agent's own login" onClick={() => setAs(viewer === "agent" ? "owner" : "agent")}><Eye />{viewer === "agent" ? "My view" : "View as agent"}</button>}
              <span className="dx-muted dx-small dx-wide" title={current.version ? `Postgres ${current.version}` : undefined}>{address(current)}, read only</span>
            </>
          )}
        </div>
      )}
      {left && <div className="dx-note is-warn"><div className="dx-grow">The agent's login could not be removed from the server. To remove it, run this as someone who may:<pre className="dx-sql" style={{ marginTop: 6 }}>{left}</pre></div><button type="button" className="dx-btn" onClick={() => setLeft(undefined)}>Dismiss</button></div>}
      {connectPage ? (
        <ConnectPage
          key={connecting ?? "first"} replacing={connecting === "change" ? current : undefined} others={all.length > 0}
          onCancel={() => setConnecting(undefined)}
          onDone={(done) => { void load().then(() => { setConnecting(undefined); setAs("owner"); change(({ places }) => ({ current: done, tab: "browse", places: { ...places, [done]: places[done] ?? NOWHERE } })); }); }}
        />
      ) : current && (
        <Connection
          connection={current} tab={kept.tab} as={viewer} version={version} place={kept.places[id] ?? NOWHERE} query={kept.queries[id] ?? { sql: "" }}
          onPlace={onPlace} onQuery={onQuery} onTab={setTab} onAs={setAs} onToast={toast} onReconnect={() => setConnecting("change")}
          onForgotten={(script) => { setLeft(script); change(({ places: { [id]: _place, ...places }, queries: { [id]: _query, ...queries } }) => ({ tab: "browse", current: "", places, queries })); }}
        />
      )}
      {shown}
    </div>
  );
}
