import { useState, type FormEvent } from "react";
import { ListFilter, X } from "lucide-react";
import type { TableColumn } from "../../../../database/catalog";
import type { FilterOperator, RowFilter } from "../../../../database/rows";
import { Select } from "@/components/ui/select";
import { filterText, needsValue, operatorsFor, operatorWords } from "./values";

function FilterForm({ columns, start, onApply, onCancel }: { columns: readonly TableColumn[]; start?: RowFilter | undefined; onApply: (filter: RowFilter) => void; onCancel: () => void }) {
  const [name, setName] = useState(start?.column ?? columns[0]?.name ?? "");
  const column = columns.find((entry) => entry.name === name) ?? columns[0]!;
  const operators = operatorsFor(column);
  const [chosen, setOperator] = useState<FilterOperator>(start?.operator ?? operators[0]!);
  const operator = operators.includes(chosen) ? chosen : operators[0]!;
  const [value, setValue] = useState(start?.value ?? "");
  const options = column.values ?? (column.category === "B" ? ["true", "false"] : undefined);
  const given = options && !options.includes(value) ? options[0]! : value;
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    onApply({ column: column.name, operator, ...(needsValue(operator) ? { value: given } : {}) });
  };
  return (
    <form className="dx-filter-form" onSubmit={submit} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onCancel(); } }}>
      <Select ariaLabel="Column" value={column.name} options={columns.map((entry) => ({ value: entry.name, label: entry.name, hint: entry.type }))} onChange={setName} />
      <Select ariaLabel="Condition" value={operator} options={operators.map((entry) => ({ value: entry, label: operatorWords(entry) }))} onChange={(next) => setOperator(next as FilterOperator)} />
      {needsValue(operator) && (options
        ? <Select ariaLabel="Value" value={given} options={options.map((entry) => ({ value: entry, label: entry }))} onChange={setValue} />
        : <input className="dx-input" style={{ width: 150 }} aria-label="Value" placeholder={column.category === "D" ? "2026-12-31" : "Value"} value={value} autoFocus onChange={(event) => setValue(event.target.value)} />)}
      <button type="submit" className="dx-btn">Apply</button>
      <button type="button" className="dx-btn is-quiet" onClick={onCancel}>Cancel</button>
    </form>
  );
}

/** Filters as chips. Press one to change it. */
export function FilterBar({ columns, filters, onChange }: { columns: readonly TableColumn[]; filters: readonly RowFilter[]; onChange: (filters: RowFilter[]) => void }) {
  const [editing, setEditing] = useState<number | undefined>();
  const close = (): void => setEditing(undefined);
  if (!columns.length) return null;
  return (
    <div className="dx-filters">
      {filters.map((filter, at) => editing === at ? null : (
        <span key={`${at} ${filterText(filter)}`} className="dx-chip">
          <button type="button" title="Change this filter" onClick={() => setEditing(at)}>{filterText(filter)}</button>
          <button type="button" aria-label={`Remove filter ${filterText(filter)}`} onClick={() => { close(); onChange(filters.filter((_, place) => place !== at)); }}><X className="size-3" /></button>
        </span>
      ))}
      {editing === undefined
        ? <button type="button" className="dx-btn is-quiet" onClick={() => setEditing(filters.length)}><ListFilter />Filter</button>
        : <FilterForm key={editing} columns={columns} start={filters[editing]} onCancel={close} onApply={(filter) => { close(); onChange(filters.toSpliced(editing, 1, filter)); }} />}
    </div>
  );
}
