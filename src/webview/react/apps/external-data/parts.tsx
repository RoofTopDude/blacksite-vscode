import type { Environment } from "../../../../database/types";
import { cn } from "@/lib/utils";
import { environmentLabel, ENVIRONMENTS } from "./api";

export const EnvironmentTag = ({ value }: { value: Environment }) => <span className={cn("dx-env", `is-${value}`)}>{environmentLabel(value)}</span>;

export function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly { id: T; label: string; title?: string }[]; onChange: (value: T) => void }) {
  return (
    <div className="workspace-segmented" role="radiogroup" aria-label={label}>
      {options.map((option) => <button key={option.id} type="button" role="radio" aria-checked={value === option.id} title={option.title} className={cn(value === option.id && "is-on")} onClick={() => onChange(option.id)}>{option.label}</button>)}
    </div>
  );
}

export const EnvironmentPicker = ({ value, onChange }: { value: Environment; onChange: (value: Environment) => void }) => (
  <Segmented label="What is it?" value={value} options={ENVIRONMENTS} onChange={onChange} />
);
