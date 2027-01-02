import { useEffect, useRef, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Copy, X } from "lucide-react";
import type { Cell } from "../../../../database/types";
import { Value } from "./DataGrid";
import { asObject, type GridColumn } from "./values";

interface RowPanelProps {
  title: string;
  columns: readonly GridColumn[];
  row: readonly Cell[];
  /** More on its way: the values the list cut short. */
  loading?: boolean | undefined;
  onMove: (by: 1 | -1) => void;
  onClose: () => void;
  onLink?: ((column: GridColumn, value: string) => void) | undefined;
  onCopied: () => void;
  children?: ReactNode;
}

/** Every field of one row. The arrow keys move between rows while it is open. */
export function RowPanel({ title, columns, row, loading, onMove, onClose, onLink, onCopied, children }: RowPanelProps) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    panel.current?.focus({ preventScroll: true });
    return () => before?.focus({ preventScroll: true });
  }, []);
  return (
    <aside
      ref={panel}
      className="dx-row outline-none"
      tabIndex={-1}
      aria-label="Row details"
      onKeyDown={(event) => {
        if (event.key === "Escape") { event.stopPropagation(); onClose(); }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); onMove(event.key === "ArrowDown" ? 1 : -1); }
      }}
    >
      <header>
        <h2>{title}</h2>
        {children}
        <button type="button" className="dx-btn is-quiet is-icon" aria-label="Previous row" title="Previous row" data-tip-kbd="↑" onClick={() => onMove(-1)}><ChevronUp /></button>
        <button type="button" className="dx-btn is-quiet is-icon" aria-label="Next row" title="Next row" data-tip-kbd="↓" onClick={() => onMove(1)}><ChevronDown /></button>
        <button type="button" className="dx-btn is-quiet is-icon" aria-label="Copy as JSON" title="Copy as JSON" onClick={() => void navigator.clipboard.writeText(asObject(columns, row)).then(onCopied)}><Copy /></button>
        <button type="button" className="dx-btn is-quiet is-icon" aria-label="Close" title="Close" data-tip-kbd="Esc" onClick={onClose}><X /></button>
      </header>
      <dl className="dx-row-scroll" aria-busy={loading}>
        {columns.map((column, at) => (
          <div key={`${at} ${column.name}`} className="dx-field">
            <dt>{column.name}<span className="text-2xs">{column.type}</span></dt>
            <dd><Value value={row[at] ?? null} column={column} onLink={onLink} short={false} /></dd>
          </div>
        ))}
      </dl>
    </aside>
  );
}
