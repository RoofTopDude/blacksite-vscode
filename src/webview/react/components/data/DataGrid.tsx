import { memo, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, EyeOff, KeyRound } from "lucide-react";
import type { RowSort } from "../../../../database/rows";
import type { Cell } from "../../../../database/types";
import { cn } from "@/lib/utils";
import { shortText, type GridColumn } from "./values";

/** Drawn at first, and added each time the end comes near, so a large result opens at once. */
const CHUNK = 150;

export function Value({ value, column, onLink, short = true }: { value: Cell; column: GridColumn; onLink?: ((column: GridColumn, value: string) => void) | undefined; short?: boolean }) {
  if (value === null) return <span className="dx-null">NULL</span>;
  if (value === "") return <span className="dx-null">empty</span>;
  const text = short ? shortText(value) : String(value);
  if (column.link && onLink) {
    return <button type="button" className="dx-link" title={`Open in ${column.link.table}`} onClick={(event) => { event.stopPropagation(); onLink(column, String(value)); }}>{text}</button>;
  }
  return column.choice ? <span className="dx-pill">{text}</span> : text;
}

interface DataGridProps {
  label: string;
  columns: readonly GridColumn[];
  rows: readonly (readonly Cell[])[];
  empty: ReactNode;
  selected?: number | undefined;
  onSelect?: ((row: number) => void) | undefined;
  sort?: RowSort | undefined;
  onSort?: ((column: string) => void) | undefined;
  onLink?: ((column: GridColumn, value: string) => void) | undefined;
  /** Scrolls back to the top when this changes: another page, another table. */
  page?: unknown;
}

export const DataGrid = memo(function DataGrid({ label, columns, rows, empty, selected, onSelect, sort, onSort, onLink, page }: DataGridProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState(CHUNK);
  useEffect(() => { setDrawn(CHUNK); scroller.current?.scrollTo({ top: 0 }); }, [page]);
  useEffect(() => {
    if (selected !== undefined) scroller.current?.querySelector(`[data-row="${selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const onKey = (event: KeyboardEvent<HTMLTableRowElement>, at: number): void => {
    if (event.target !== event.currentTarget) return;
    if ((event.key === "Enter" || event.key === " ") && onSelect) { event.preventDefault(); onSelect(at); return; }
    const to = event.key === "ArrowDown" ? at + 1 : event.key === "ArrowUp" ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? Math.min(drawn, rows.length) - 1 : undefined;
    if (to === undefined) return;
    event.preventDefault();
    const row = scroller.current?.querySelector<HTMLElement>(`[data-row="${to}"]`);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  };

  return (
    <div
      ref={scroller}
      className={cn("dx-grid", onSelect && "can-open")}
      onScroll={(event) => {
        const { scrollTop, clientHeight, scrollHeight } = event.currentTarget;
        if (drawn < rows.length && scrollTop + clientHeight > scrollHeight - 800) setDrawn((before) => before + CHUNK);
      }}
    >
      <table aria-label={label} aria-rowcount={rows.length}>
        <thead>
          <tr>
            {columns.map((column, at) => {
              const sorted = sort?.column === column.name;
              const inside = (
                <>
                  <span className="dx-name">
                    {column.key && <KeyRound aria-label="Primary key" />}
                    {column.name}
                    {sorted && (sort.descending ? <ArrowDown aria-hidden /> : <ArrowUp aria-hidden />)}
                    {column.hiddenFromAgent && <span title="Hidden from the agent"><EyeOff aria-label="Hidden from the agent" /></span>}
                  </span>
                  <span className="dx-type">{column.type}</span>
                </>
              );
              return (
                <th key={`${at} ${column.name}`} scope="col" aria-sort={sorted ? (sort.descending ? "descending" : "ascending") : undefined}>
                  {onSort ? <button type="button" onClick={() => onSort(column.name)}>{inside}</button> : <div>{inside}</div>}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, drawn).map((row, at) => (
            <tr
              key={at}
              data-row={at}
              tabIndex={at === (selected ?? 0) ? 0 : -1}
              aria-selected={onSelect ? selected === at : undefined}
              className={cn(selected === at && "is-on")}
              onClick={onSelect ? () => { if (!window.getSelection()?.toString()) onSelect(at); } : undefined}
              onKeyDown={(event) => onKey(event, at)}
            >
              {columns.map((column, place) => (
                <td key={place} className={cn(column.numeric && "is-number")}><Value value={row[place] ?? null} column={column} onLink={onLink} /></td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <div className="dx-empty">{empty}</div>}
    </div>
  );
});
