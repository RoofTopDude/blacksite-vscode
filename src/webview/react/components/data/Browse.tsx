/* Tables on the left, rows in the middle, one row on the right. Data and External Data are the same
   page here, over a different source. */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Download, Eye, EyeOff, RefreshCw, Search, Table2 } from "lucide-react";
import { looksPrivate } from "../../../../database/private-columns";
import type { TableDetail, TableSummary } from "../../../../database/catalog";
import type { RowFilter, RowSort, RowsRequest } from "../../../../database/rows";
import type { RowsPage, TableRef } from "../../../../database/protocol";
import type { Cell, ReadResult } from "../../../../database/types";
import { useTask } from "@/lib/host-call";
import { cn } from "@/lib/utils";
import { DataGrid } from "./DataGrid";
import { FailureNote } from "./FailureNote";
import { FilterBar } from "./FilterBar";
import { RowPanel } from "./RowPanel";
import { count as number, gridColumns, plural, roughly, type GridColumn } from "./values";

/** `label` and `group` are words for a person, where the real names are not. */
export type BrowseTable = TableSummary & { label?: string; group?: string };

export interface BrowseSource {
  /** The schema most tables are in, which is not worth repeating. */
  usualSchema: string;
  tables(signal: AbortSignal): Promise<BrowseTable[]>;
  detail(table: TableRef, signal: AbortSignal): Promise<TableDetail>;
  rows(table: TableRef, request: RowsRequest, signal: AbortSignal): Promise<RowsPage>;
  count(table: TableRef, filters: RowFilter[], signal: AbortSignal): Promise<{ rows: number; exact: boolean } | undefined>;
  row(table: TableRef, match: { column: string; value: string }[], signal: AbortSignal): Promise<ReadResult>;
  saveFile(table: TableRef, filters: RowFilter[], sort: RowSort | undefined): Promise<{ rows: number; more: boolean } | undefined>;
}

export interface BrowsePlace { table?: TableRef; filters: RowFilter[]; sort?: RowSort; structure?: boolean }

export interface BrowseProps {
  source: BrowseSource;
  place: BrowsePlace;
  onPlace: (place: BrowsePlace) => void;
  onToast: (text: string) => void;
  /** What the agent can read, where there is an agent's login to compare with. */
  agentSees?: ((table: TableRef, column?: string) => boolean) | undefined;
  tableActions?: ((table: TableRef) => ReactNode) | undefined;
  rowActions?: ((table: TableRef, columns: GridColumn[], row: readonly Cell[]) => ReactNode) | undefined;
  onOpenQuery?: ((place: BrowsePlace & { table: TableRef }) => void) | undefined;
  /** Above the rows, on every table. */
  notice?: ReactNode;
  emptyDatabase: ReactNode;
  /** What failed to open is usually the connection, which the page knows how to mend. */
  onFailure?: ((failure: NonNullable<ReturnType<typeof useTask>["failure"]>, retry: () => void) => ReactNode) | undefined;
  pageSize?: number | undefined;
  /** Changes when the source should be read again. */
  version?: unknown;
}

const same = (a: TableRef | undefined, b: TableRef | undefined): boolean => a?.schema === b?.schema && a?.name === b?.name;

function TableList({ tables, current, usual, open, agentSees, onPick, onClose }: {
  tables: readonly BrowseTable[]; current: TableRef | undefined; usual: string; open: boolean;
  agentSees: BrowseProps["agentSees"]; onPick: (table: TableRef) => void; onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) input.current?.focus(); }, [open]);
  const wanted = search.trim().toLowerCase();
  const groups = useMemo(() => {
    const found = new Map<string, BrowseTable[]>();
    for (const table of tables) {
      if (wanted && !`${table.label ?? ""} ${table.schema}.${table.name}`.toLowerCase().includes(wanted)) continue;
      const group = table.group ?? table.schema;
      found.set(group, [...(found.get(group) ?? []), table]);
    }
    return [...found];
  }, [tables, wanted]);
  const move = (event: KeyboardEvent): void => {
    if (event.key === "Escape") { onClose(); return; }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...(list.current?.querySelectorAll<HTMLElement>("button") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement) + (event.key === "ArrowDown" ? 1 : -1);
    event.preventDefault();
    if (at < 0) input.current?.focus(); else items[at]?.focus();
  };
  return (
    <nav className={cn("dx-rail", open && "is-open")} aria-label="Tables" onKeyDown={move}>
      <div className="dx-find"><Search className="size-3.5" aria-hidden /><input ref={input} value={search} placeholder="Find a table" aria-label="Find a table" onChange={(event) => setSearch(event.target.value)} /></div>
      <div ref={list} className="dx-rail-scroll">
        {groups.map(([group, inside]) => (
          <div key={group}>
            {(groups.length > 1 || group !== usual) && <div className="dx-group">{group}</div>}
            {inside.slice(0, 1_000).map((table) => (
              <button
                key={table.name} type="button" className={cn("dx-item", same(table, current) && "is-on")} aria-current={same(table, current) || undefined}
                title={[table.label ? table.name : undefined, table.comment, table.readable ? undefined : "This login cannot read it"].filter(Boolean).join(". ") || undefined}
                onClick={() => { onPick({ schema: table.schema, name: table.name }); onClose(); }}
              >
                {table.kind === "table" || table.kind === "foreign table" ? <Table2 aria-hidden /> : <Eye aria-label={table.kind} />}
                <span className={cn("truncate", !table.readable && "dx-muted")}>{table.label ?? table.name}</span>
                {agentSees && !agentSees(table) && <EyeOff aria-label="Hidden from the agent" />}
                <span className="dx-item-count">{table.rows === undefined ? "" : roughly(table.rows)}</span>
              </button>
            ))}
            {inside.length > 1_000 && <div className="dx-group">{number(inside.length - 1_000)} more. Search to find them.</div>}
          </div>
        ))}
        {!groups.length && <div className="dx-group">{tables.length ? "No table with that name." : "No tables."}</div>}
      </div>
    </nav>
  );
}

function Structure({ detail, usual, agentSees, onPick }: { detail: TableDetail; usual: string; agentSees: BrowseProps["agentSees"]; onPick: (table: TableRef) => void }) {
  const named = (schema: string, table: string): string => schema === usual ? table : `${schema}.${table}`;
  return (
    <div className="dx-grid">
      <table aria-label={`Columns of ${detail.name}`}>
        <thead><tr>{["Column", "Type", "Links to", ...(agentSees ? ["Agent can read"] : []), "Can be empty", "Default", "Notes"].map((name) => <th key={name} scope="col"><div>{name}</div></th>)}</tr></thead>
        <tbody>
          {detail.columns.map((column) => {
            const link = detail.foreignKeys.find((key) => key.columns.includes(column.name));
            return (
              <tr key={column.name}>
                <td>{column.name}{detail.primaryKey.includes(column.name) && <span className="dx-muted"> primary key</span>}</td>
                <td className="dx-muted">{column.type}</td>
                <td>{link && <button type="button" className="dx-link" onClick={() => onPick({ schema: link.schema, name: link.table })}>{named(link.schema, link.table)}</button>}</td>
                {agentSees && <td>{agentSees(detail, column.name) ? "Yes" : <span className="dx-muted">No</span>}</td>}
                <td className="dx-muted">{column.nullable ? "Yes" : "No"}</td>
                <td className="dx-muted">{column.generated ? "Set by the database" : column.default ?? ""}</td>
                <td className="dx-muted dx-wrap">{column.values ? `One of: ${column.values.join(", ")}` : column.comment ?? ""}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="p-3 dx-small">
        {detail.referencedBy.length > 0 && (
          <p className="mb-2"><span className="dx-muted">Linked from: </span>{detail.referencedBy.map((key, at) => <span key={key.name + at}>{at > 0 && ", "}<button type="button" className="dx-link" onClick={() => onPick({ schema: key.schema, name: key.table })}>{named(key.schema, key.table)}</button></span>)}</p>
        )}
        {detail.indexes.map((index) => <div key={index.name} className="dx-muted dx-mono" style={{ overflowWrap: "anywhere" }}>{index.definition}</div>)}
      </div>
    </div>
  );
}

export function Browse(props: BrowseProps) {
  const { source, place, onPlace, onToast, agentSees, tableActions, rowActions, onOpenQuery, notice, emptyDatabase, onFailure, pageSize = 50, version } = props;
  const tables = useTask<BrowseTable[]>();
  const detail = useTask<TableDetail>();
  /** With how many rows come before it, so what the footer says is about the rows being shown. */
  const page = useTask<RowsPage & { begun: number }>();
  const total = useTask<{ rows: number; exact: boolean } | undefined>();
  const whole = useTask<ReadResult>();
  const saving = useTask<void>();
  const [rail, setRail] = useState(false);
  const [selected, setSelected] = useState<number | undefined>();
  /** Where each page began. The first has nowhere before it. */
  const [trail, setTrail] = useState<RowsRequest["after"][]>([]);
  const { table, filters, sort, structure } = place;
  const tableKey = table ? `${table.schema}\n${table.name}` : "";
  const filterKey = JSON.stringify(filters);
  const [again, setAgain] = useState(0);
  const retry = useCallback(() => setAgain((before) => before + 1), []);

  const { run: runTables } = tables;
  useEffect(() => { void runTables((signal) => source.tables(signal)); }, [runTables, source, version, again]);

  // A table to start on: the one from last time if it is still there, or the first.
  const known = tables.value;
  useEffect(() => {
    if (!known || (table && known.some((entry) => same(entry, table)))) return;
    // One with something in it, and not one that looks like a list of secrets.
    const first = known.find((entry) => entry.readable && entry.rows !== 0 && !looksPrivate(entry.name.replace(/s$/, ""))) ?? known.find((entry) => entry.readable) ?? known[0];
    if (first) onPlace({ table: { schema: first.schema, name: first.name }, filters: [] });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the list of tables changes
  }, [known]);

  const { run: runDetail, clear: clearDetail } = detail;
  const { clear: clearPage } = page;
  const { clear: clearTotal } = total;
  const shown = known?.some((entry) => same(entry, table));
  useEffect(() => {
    clearDetail(); clearPage(); clearTotal();
    if (table && shown) void runDetail((signal) => source.detail(table, signal));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `tableKey` stands for `table`
  }, [source, tableKey, shown, version, again]);

  const ready = detail.value && same(detail.value, table) ? detail.value : undefined;
  const after = trail.at(-1);
  const { run: runPage } = page;
  useEffect(() => {
    setSelected(undefined);
    if (!ready || structure || !table) return;
    const begun = trail.length * pageSize;
    void runPage(async (signal) => ({ ...await source.rows(table, { filters, limit: pageSize, ...(sort ? { sort } : {}), ...(after ? { after } : {}) }, signal), begun }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `filterKey` stands for `filters`
  }, [ready, filterKey, sort?.column, sort?.descending, after, structure, pageSize]);

  const { run: runTotal } = total;
  useEffect(() => {
    if (ready && !structure && table) void runTotal((signal) => source.count(table, filters, signal));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as above
  }, [ready, filterKey, structure]);

  const go = useCallback((next: BrowsePlace) => { setTrail([]); setSelected(undefined); onPlace(next); }, [onPlace]);
  const pick = useCallback((next: TableRef) => { if (!same(next, table)) go({ table: next, filters: [], ...(structure ? { structure } : {}) }); }, [go, table, structure]);
  const follow = useCallback((column: GridColumn, value: string) => {
    go({ table: { schema: column.link!.schema, name: column.link!.table }, filters: [{ column: column.link!.column, operator: "is", value }] });
  }, [go]);

  const columns = useMemo(
    () => page.value ? gridColumns(page.value.result.columns, ready, agentSees && table && agentSees(table) ? (column) => agentSees(table, column) : undefined) : [],
    [page.value, ready, agentSees, table],
  );
  const rows = page.value?.result.rows ?? [];
  const begun = page.value?.begun ?? 0;

  // The list shows the start of a long value, and the panel the whole of it.
  const row = selected === undefined ? undefined : rows[selected];
  const { run: runWhole, clear: clearWhole } = whole;
  useEffect(() => {
    clearWhole();
    if (!row || !table || !ready?.primaryKey.length || !page.value?.result.cut?.some(([at]) => at === selected)) return;
    const match = ready.primaryKey.map((name) => ({ column: name, value: String(row[columns.findIndex((column) => column.name === name)]) }));
    void runWhole((signal) => source.row(table, match, signal));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new row is a new request, and nothing else is
  }, [row]);

  const sortBy = useCallback((column: string) => {
    const { sort: _before, ...rest } = place;
    go(sort?.column !== column ? { ...rest, sort: { column, descending: false } } : sort.descending ? rest : { ...rest, sort: { column, descending: true } });
  }, [go, place, sort]);
  const select = useCallback((at: number) => setSelected((before) => before === at ? undefined : at), []);

  if (tables.failure) return <div className="dx-main">{onFailure?.(tables.failure, retry) ?? <FailureNote failure={tables.failure}><button type="button" className="dx-btn" onClick={retry}>Try again</button></FailureNote>}</div>;
  if (known && !known.length) return <div className="dx-empty">{emptyDatabase}</div>;
  const summary = known?.find((entry) => same(entry, table));
  const name = summary?.label ?? (table ? (table.schema === source.usualSchema ? table.name : `${table.schema}.${table.name}`) : "");
  const found = total.value;
  const failure = detail.failure ?? page.failure;
  const title = row && ready?.primaryKey.length ? `${name} ${ready.primaryKey.map((key) => String(row[columns.findIndex((column) => column.name === key)] ?? "")).join(", ")}` : name;

  return (
    <div className="dx-body" onKeyDown={(event) => { if (event.key === "Escape") { if (rail) setRail(false); else if (selected !== undefined) setSelected(undefined); } }}>
      <TableList tables={known ?? []} current={table} usual={source.usualSchema} open={rail} agentSees={agentSees} onPick={pick} onClose={() => setRail(false)} />
      <section className="dx-main" aria-label={name || "Rows"} onPointerDown={() => setRail(false)}>
        {notice}
        <div className="dx-head">
          <button type="button" className="dx-btn dx-narrow" aria-haspopup="true" aria-expanded={rail} onPointerDown={(event) => event.stopPropagation()} onClick={() => setRail(!rail)}><Table2 /><span className="truncate">{name || "Tables"}</span><ChevronDown /></button>
          <h1 title={summary?.comment ?? summary?.name}>{name}</h1>
          <div className="workspace-segmented" role="group" aria-label="Show">
            {([["Rows", false], ["Structure", true]] as const).map(([label, value]) => (
              <button key={label} type="button" aria-pressed={!!structure === value} className={cn(!!structure === value && "is-on")} onClick={() => onPlace({ ...place, structure: value })}>{label}</button>
            ))}
          </div>
          <div className={cn("dx-tools", structure && "is-short")}>
            {!structure && <FilterBar key={tableKey} columns={ready?.columns.filter((column) => column.readable) ?? []} filters={filters} onChange={(next) => go({ ...place, filters: next })} />}
            <span className="dx-grow" />
            {table && ready && tableActions?.(table)}
            <button type="button" className="dx-btn is-quiet is-icon" aria-label="Refresh" title="Read the tables and rows again" onClick={retry}><RefreshCw /></button>
          </div>
        </div>
        {(tables.busy || detail.busy || page.busy) && <div className="dx-busy" role="status" aria-label="Loading"><span /></div>}
        {failure && <FailureNote failure={failure}><button type="button" className="dx-btn" onClick={retry}>Try again</button></FailureNote>}
        {ready?.rowSecurity && !structure && !failure && rows.length === 0 && page.value && <div className="dx-note is-warn"><span className="dx-grow">Row security is on for this table. Its policies decide which rows this login sees, and it sees none.</span></div>}
        {structure ? (ready && <Structure detail={ready} usual={source.usualSchema} agentSees={agentSees} onPick={pick} />) : page.value ? (
          <>
            <DataGrid label={`Rows of ${name}`} columns={columns} rows={rows} selected={selected} onSelect={select} sort={sort} onSort={sortBy} onLink={follow} page={page.value} empty={filters.length ? "No rows match these filters." : "This table has no rows."} />
            <div className="dx-foot">
              <span>
                {rows.length ? `${number(begun + 1)}–${number(begun + rows.length)}` : "0"}
                {found ? ` of ${found.exact ? "" : found.rows === 100_000 && filters.length ? "more than " : "about "}${number(Math.max(found.rows, begun + rows.length))}${filters.length ? " matching" : ""}` : ""}
              </span>
              <button type="button" className="dx-btn is-quiet" disabled={!trail.length || page.busy} aria-label="Previous" onClick={() => setTrail(trail.slice(0, -1))}><ChevronLeft /><span className="dx-roomy">Previous</span></button>
              <button type="button" className="dx-btn is-quiet" disabled={!page.value.more || page.busy} aria-label="Next" onClick={() => {
                const keys = page.value!.keys.at(-1);
                setTrail([...trail, keys ? { keys } : { skip: begun + rows.length }]);
              }}><span className="dx-roomy">Next</span><ChevronRight /></button>
              <span className="dx-grow" />
              <button type="button" className="dx-btn is-quiet" disabled={saving.busy || !rows.length} aria-label="Save as CSV" title="Every row that matches, not only this page" onClick={() => void saving.run(async () => {
                const saved = await source.saveFile(table!, filters, sort);
                if (saved) onToast(saved.more ? `Saved the first ${plural(saved.rows, "row")}` : `Saved ${plural(saved.rows, "row")}`);
              })}><Download /><span className="dx-roomy">{saving.busy ? "Saving" : "CSV"}</span></button>
              {onOpenQuery && table && <button type="button" className="dx-btn is-quiet dx-roomy" onClick={() => onOpenQuery({ ...place, table })}>Open as query</button>}
            </div>
            {saving.failure && <FailureNote failure={saving.failure} />}
          </>
        ) : !failure && <div className="dx-grid" />}
      </section>
      {row && !structure && table && (
        <RowPanel
          title={title} columns={columns} row={whole.value?.rows[0] ?? row} loading={whole.busy} onLink={follow} onClose={() => setSelected(undefined)} onCopied={() => onToast("Copied")}
          onMove={(by) => setSelected((before) => Math.max(0, Math.min(rows.length - 1, (before ?? 0) + by)))}
        >
          {rowActions?.(table, columns, whole.value?.rows[0] ?? row)}
        </RowPanel>
      )}
    </div>
  );
}
