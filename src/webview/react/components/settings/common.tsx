import { settingAnchor } from "./search";
import { useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Sentence case preserves acronyms and provider names. */
function sentenceCase(label: string): string {
  return label.replace(/\b[A-Z][a-z]+\b/g, (word, offset: number) => offset === 0 ? word : word.toLowerCase());
}
export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  const id = useId();
  const split = hint && hint.length > 160 ? hint.search(/\.\s/) : -1;
  const summary = split > 0 ? hint!.slice(0, split + 1) : hint;
  const details = split > 0 ? hint!.slice(split + 2) : undefined;
  return (
    <fieldset className="settings-field" data-setting={settingAnchor(label)} aria-describedby={hint ? `${id}-hint` : undefined}>
      <legend className="settings-field-label">{sentenceCase(label)}</legend>
      {hint && <div id={`${id}-hint`} className="settings-field-hint">{summary}</div>}
      <div className="settings-field-controls">{children}</div>
      {details && <details className="settings-help"><summary>Details</summary><p>{details}</p></details>}
    </fieldset>
  );
}
export function Row({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return <div className="settings-control-row" data-setting={settingAnchor(label)} role="group" aria-labelledby={id}>
    <span id={id}>{sentenceCase(label)}</span><div className="settings-row-control">{children}</div>
  </div>;
}
export function Note({ children }: { children: ReactNode }) { return <p className="settings-note">{children}</p>; }
export function Section({ children }: { children: ReactNode }) { return <div className="settings-field-group">{children}</div>; }

/** Compact segmented control (provider pickers, etc.). */
export function Segmented<T extends string>({
  options, value, onChange,
}: {
  options: Array<{ id: T; label: string }>;
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div className="workspace-segmented w-full flex-wrap">
      {options.map((opt) => (
        <button key={opt.id} type="button" aria-pressed={value === opt.id} onClick={() => onChange(opt.id)} className={cn("flex-1 whitespace-nowrap py-1 text-sm", value === opt.id && "is-on")}>
          {opt.label}
        </button>
      ))}
    </div>
  );
}
