import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import type { TableChoice } from "../../../../database/catalog";
import { looksPrivate } from "../../../../database/private-columns";
import type { AccessResult, AccessView, ConnectionView, TableRef } from "../../../../database/protocol";
import type { Failure, TableAccess } from "../../../../database/types";
import { FailureNote } from "@/components/data/FailureNote";
import { plural, sqlName } from "@/components/data/values";
import { Switch } from "@/components/ui/switch";
import { useTask } from "@/lib/host-call";
import { cn } from "@/lib/utils";
import { ask } from "./api";
import { Segmented } from "./parts";

const keyOf = (table: TableRef): string => `${table.schema}\n${table.name}`;
type Ticks = ReadonlyMap<string, ReadonlySet<string>>;

/** Everything except what looks like a secret or personal. */
function suggested(tables: readonly TableChoice[]): Ticks {
  return new Map(tables.map((table) => [keyOf(table), new Set(looksPrivate(table.name) ? [] : table.columns.filter((column) => !looksPrivate(column.name)).map((column) => column.name))]));
}
const fromAccess = (access: readonly TableAccess[]): Ticks => new Map(access.map((table) => [keyOf(table), new Set(table.columns)]));

function TableTicks({ table, ticked, onChange }: { table: TableChoice; ticked: ReadonlySet<string>; onChange: (columns: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const all = table.columns.length;
  const on = table.columns.filter((column) => ticked.has(column.name)).length;
  const name = sqlName(table, "public");
  return (
    <>
      <div className="dx-choice">
        <input type="checkbox" aria-label={name} checked={on > 0} ref={(box) => { if (box) box.indeterminate = on > 0 && on < all; }} onChange={() => {
          // Ticking a table gives what is not private. The rest is ticked one by one.
          const plain = table.columns.filter((column) => !looksPrivate(column.name)).map((column) => column.name);
          onChange(on ? [] : plain.length ? plain : table.columns.map((column) => column.name));
        }} />
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="truncate">{name}</button>
        <span className="dx-muted dx-small">{on === 0 ? "Hidden" : on === all ? "All columns" : `${plural(all - on, "column")} hidden`}</span>
        <button type="button" className="dx-btn is-quiet is-icon" style={{ flex: "none", height: 22 }} aria-label={`${open ? "Hide" : "Show"} the columns of ${name}`} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? <ChevronDown /> : <ChevronRight />}</button>
      </div>
      {open && table.columns.map((column) => (
        <label key={column.name} className="dx-choice is-column">
          <input type="checkbox" checked={ticked.has(column.name)} onChange={() => onChange(ticked.has(column.name) ? [...ticked].filter((entry) => entry !== column.name) : [...ticked, column.name])} />
          <span className="dx-grow dx-mono dx-small truncate">{column.name}</span>
          <span className="dx-muted dx-small">{looksPrivate(column.name) ? "Looks personal or secret" : column.type}</span>
        </label>
      ))}
    </>
  );
}

function ManualLogin({ connection, onDone }: { connection: ConnectionView; onDone: (result: AccessResult) => void }) {
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const saving = useTask<AccessResult>();
  return (
    <form onSubmit={(event) => { event.preventDefault(); void saving.run(() => ask("agentLogin", { id: connection.id, user, password })).then((result) => { if (result) onDone(result); }); }}>
      {saving.failure && <FailureNote failure={saving.failure} />}
      <label className="dx-label" htmlFor="dx-agent-user">User</label>
      <input id="dx-agent-user" className="dx-input" autoComplete="off" spellCheck={false} value={user} onChange={(event) => setUser(event.target.value)} />
      <label className="dx-label" htmlFor="dx-agent-password">Password</label>
      <input id="dx-agent-password" className="dx-input" type="password" autoComplete="off" value={password} onChange={(event) => setPassword(event.target.value)} />
      <button type="submit" className="dx-btn is-main" style={{ marginTop: 12 }} disabled={!user.trim() || saving.busy}>{saving.busy ? "Checking" : "Check and use this login"}</button>
    </form>
  );
}

function Outcome({ result, onAnyway, onPlain }: { result: AccessResult; onAnyway: () => void; onPlain: () => void }) {
  if (result.ok) return null;
  if (result.reason === "open") {
    return (
      <div className="dx-note is-warn" role="alert">
        <div className="dx-grow">
          Every login on this server can read some things you did not tick, so the agent could too: {result.columns.slice(0, 6).map((table) => `${sqlName(table, "public")} (${table.columns.slice(0, 4).join(", ")}${table.columns.length > 4 ? ", …" : ""})`).join("; ")}{result.columns.length > 6 ? ` and ${result.columns.length - 6} more tables` : ""}.
          <div className="dx-small dx-muted" style={{ margin: "6px 0" }}>To close that, run this on the database. Check first that nothing else relies on it.</div>
          <pre className="dx-sql">{result.fix}</pre>
        </div>
        <button type="button" className="dx-btn" onClick={onAnyway}>Let the agent read these too</button>
      </div>
    );
  }
  if (result.reason === "password") {
    return (
      <div className="dx-note is-warn" role="alert">
        <div className="dx-grow">This server will not take a password that is already hashed. Blacksite can send the new one as it is. It is random and only for the agent, but the server may write it to its log.<div className="dx-detail">{result.message}</div></div>
        <button type="button" className="dx-btn" onClick={onPlain}>Send it as it is</button>
      </div>
    );
  }
  const failure: Failure = { kind: "refused", message: result.message };
  return <FailureNote failure={failure}>{result.problems.length > 0 && <ul className="dx-small dx-muted" style={{ flexBasis: "100%", listStyle: "disc", paddingLeft: 28 }}>{result.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>}</FailureNote>;
}

export function AccessPage({ connection, version, onToast }: { connection: ConnectionView; version: number; onToast: (text: string) => void }) {
  const { id, agent } = connection;
  const view = useTask<AccessView>();
  const applying = useTask<AccessResult>();
  const removing = useTask<{ leftRole?: string; script?: string }>();
  const script = useTask<string>();
  const [ticks, setTicks] = useState<Ticks>(new Map());
  const [everyRow, setEveryRow] = useState(false);
  const [search, setSearch] = useState("");
  const [manual, setManual] = useState(false);
  const [drawn, setDrawn] = useState(100);
  const managed = !agent || agent.role !== undefined;

  const { run: load } = view;
  useEffect(() => { if (managed) void load((signal) => ask("access", { id }, signal)); }, [load, id, managed]);
  const loaded = view.value;
  useEffect(() => {
    if (!loaded) return;
    setTicks(loaded.current ? fromAccess(loaded.current.access) : suggested(loaded.tables));
    setEveryRow(!!loaded.current?.everyRow.length);
    setManual(!loaded.canCreate);
  }, [loaded]);

  const chosen = useMemo((): TableAccess[] => (loaded?.tables ?? []).flatMap((table) => {
    const columns = table.columns.filter((column) => ticks.get(keyOf(table))?.has(column.name)).map((column) => column.name);
    return columns.length ? [{ schema: table.schema, name: table.name, columns }] : [];
  }), [loaded, ticks]);
  const guarded = (loaded?.tables ?? []).filter((table) => table.rowSecurity && chosen.some((entry) => keyOf(entry) === keyOf(table))).map(({ schema, name }) => ({ schema, name }));
  const input = { id, access: chosen, everyRow: everyRow ? guarded : [] };
  const changed = !loaded?.current || JSON.stringify([...fromAccess(chosen)].map(([key, set]) => [key, [...set].sort()]).sort()) !== JSON.stringify([...fromAccess(loaded.current.access)].map(([key, set]) => [key, [...set].sort()]).sort()) || everyRow !== loaded.current.everyRow.length > 0;

  const finish = (result: AccessResult | undefined): void => {
    if (!result?.ok) return;
    removing.clear();
    onToast("Applied, and checked by signing in as the agent");
    script.clear();
    void load((signal) => ask("access", { id }, signal));
  };
  const apply = (more: { acceptOpen?: boolean; plainPassword?: boolean } = {}): void => { void applying.run(() => ask("applyAccess", { ...input, ...more })).then(finish); };
  const wanted = search.trim().toLowerCase();
  const listed = (loaded?.tables ?? []).filter((table) => !wanted || `${table.schema}.${table.name}`.toLowerCase().includes(wanted));
  const left = removing.value?.script;

  return (
    <div className="dx-page" key={id}>
      <div className="dx-col">
        <h2>{agent ? "What the agent can read" : "Choose what the agent can read"}</h2>
        <p>The agent gets its own login with only these rights. The database enforces them, and the agent never sees a password.</p>
        {left && (
          <div className="dx-note is-warn" role="alert"><div className="dx-grow">The agent's access is off, but its login could not be removed from the server. To remove it, run this as someone who may:<pre className="dx-sql" style={{ marginTop: 6 }}>{left}</pre></div></div>
        )}
        {agent && (
          <label className="dx-set">
            <span className="dx-grow"><strong>Let the agent read this database</strong><span className="dx-muted dx-small">In this project. Off means it isn't told the database exists.</span></span>
            <Switch aria-label="Let the agent read this database" checked={connection.agentHere} onCheckedChange={(on) => void ask("agentHere", { id, allowed: on })} />
          </label>
        )}
        {agent && (
          <div className="dx-set">
            <span className="dx-grow"><strong>When it wants to read</strong><span className="dx-muted dx-small">What it reads goes to your model provider.</span></span>
            <Segmented label="When it wants to read" value={connection.agentReads} options={[{ id: "ask", label: "Ask once per chat" }, { id: "always", label: "Don't ask" }]} onChange={(agentReads) => void ask("update", { id, agentReads })} />
          </div>
        )}
        {agent?.warnings.map((warning) => <div key={warning} className="dx-note is-warn"><span className="dx-grow">{warning}</span></div>)}

        {managed && (
          <>
            {view.busy && !loaded && <p role="status" style={{ marginTop: 14 }}>Reading the list of tables.</p>}
            {view.failure && <FailureNote failure={view.failure}><button type="button" className="dx-btn" onClick={() => void load((signal) => ask("access", { id }, signal))}>Try again</button></FailureNote>}
            {loaded && (
              <>
                {loaded.exposed && (
                  <div className="dx-note is-warn"><span className="dx-grow">The agent can read <span className="dx-mono">{loaded.exposed.file}</span>, which has a login for this same database as {loaded.exposed.user}. It could use that from a command. What you tick here limits Blacksite's tools, not that file: give the project a limited login too, or keep the file outside it.</span></div>
                )}
                <div className="dx-set" style={{ border: 0, paddingBottom: 0 }}>
                  <strong>Tables and columns</strong>
                  <span className="dx-grow" style={{ minWidth: 0 }} />
                  <span className="dx-muted dx-small">{chosen.length} of {plural(loaded.tables.length, "table")}</span>
                </div>
                {loaded.tables.length > 12 && (
                  <div className="flex flex-wrap items-center gap-2" style={{ marginTop: 8 }}>
                    <div className="dx-find dx-grow" style={{ margin: 0, minWidth: 180 }}><Search className="size-3.5" aria-hidden /><input placeholder="Find a table" aria-label="Find a table to tick" value={search} onChange={(event) => setSearch(event.target.value)} /></div>
                    <button type="button" className="dx-btn is-quiet" onClick={() => setTicks(new Map([...ticks, ...suggested(listed)]))}>Tick {wanted ? "these" : "all"}</button>
                    <button type="button" className="dx-btn is-quiet" onClick={() => setTicks(new Map([...ticks, ...listed.map((table): [string, ReadonlySet<string>] => [keyOf(table), new Set()])]))}>Untick {wanted ? "these" : "all"}</button>
                  </div>
                )}
                <div className="dx-choices">
                  {listed.slice(0, drawn).map((table) => (
                    <TableTicks key={keyOf(table)} table={table} ticked={ticks.get(keyOf(table)) ?? new Set()} onChange={(columns) => setTicks(new Map(ticks).set(keyOf(table), new Set(columns)))} />
                  ))}
                  {!listed.length && <div className="dx-choice dx-muted">No table with that name.</div>}
                  {listed.length > drawn && <div className="dx-choice"><button type="button" onClick={() => setDrawn(drawn + 200)}>Show {Math.min(200, listed.length - drawn)} more</button></div>}
                </div>
                <p className="dx-small" style={{ marginTop: 8 }}>Tables and columns added later stay hidden until you tick them.</p>
                {guarded.length > 0 && (
                  <label className="dx-check" style={{ marginBottom: 14, alignItems: "flex-start" }}>
                    <input type="checkbox" checked={everyRow} onChange={() => setEveryRow(!everyRow)} style={{ marginTop: 2 }} />
                    <span>Let it read every row of {guarded.length === 1 ? sqlName(guarded[0]!, "public") : `${guarded.length} tables with row security`}<span className="dx-muted dx-small block">Policies decide which rows each login sees there. Without this the agent may find them empty. This adds a policy for the agent's login only.</span></span>
                  </label>
                )}
                {applying.value && <div style={{ marginBottom: 12 }}><Outcome result={applying.value} onAnyway={() => apply({ acceptOpen: true })} onPlain={() => apply({ plainPassword: true })} /></div>}
                {applying.failure && <FailureNote failure={applying.failure} />}
                {!loaded.canCreate && <div className="dx-note is-warn"><span className="dx-grow">Your login, {loaded.user}, may not create others. Give the SQL to someone who can, then enter the login they made.</span></div>}
                <div className="flex flex-wrap gap-2" style={{ margin: "14px 0" }}>
                  <button type="button" className={cn("dx-btn", loaded.canCreate && "is-main")} disabled={!loaded.canCreate || !chosen.length || applying.busy || !changed} onClick={() => apply()}>{applying.busy ? "Applying and checking" : agent ? "Apply" : "Let the agent in"}</button>
                  <button type="button" className="dx-btn" disabled={!chosen.length} aria-expanded={script.value !== undefined} onClick={() => { if (script.value !== undefined) script.clear(); else void script.run((signal) => ask("script", input, signal)); }}>{script.value === undefined ? "Show the SQL" : "Hide the SQL"}</button>
                  {!agent && <button type="button" className="dx-btn is-quiet" aria-expanded={manual} onClick={() => setManual(!manual)}>I have a login for it</button>}
                </div>
                {script.failure && <FailureNote failure={script.failure} />}
                {script.value !== undefined && <pre className="dx-sql" tabIndex={0}>{script.value}</pre>}
                {manual && !agent && <ManualLogin connection={connection} onDone={(result) => { void applying.run(async () => result); finish(result); }} />}
              </>
            )}
          </>
        )}
        {agent && !managed && <p style={{ marginTop: 14 }}>It signs in as {agent.user}, a login you gave it, and can read {agent.readable} of {plural(agent.tables, "table")}. What it can read is set on the server.</p>}
        {agent && (
          <div className="dx-set" style={{ borderTop: "1px solid var(--border)", borderBottom: 0, marginTop: 18 }}>
            <span className="dx-grow"><strong>Remove the agent's login</strong><span className="dx-muted dx-small">{managed ? `Deletes ${agent.user} from the server, for every project.` : "Blacksite forgets it. It stays on the server."}</span></span>
            <button type="button" className="dx-btn is-danger" disabled={removing.busy} onClick={() => void removing.run(() => ask("removeAgent", { id }))}>{removing.busy ? "Removing" : "Remove"}</button>
          </div>
        )}
        {removing.failure && <FailureNote failure={removing.failure} />}
        <p className="dx-small" style={{ marginTop: 16 }} data-version={version}>The agent can only read. It cannot change anything in this database.</p>
      </div>
    </div>
  );
}
