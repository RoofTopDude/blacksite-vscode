import { Popover } from "radix-ui";
import { SlidersHorizontal } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Check } from "lucide-react";
import { Select } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils";
import { actions, useStore } from "@/lib/store";
import {
  currentProviderSettings,
  effortChoice,
  effortSetting,
  fmtCtx,
  fmtK,
  modelShortLabel,
  planFor,
  providerConnected,
  selectedModelInfo,
  serviceTierChoice,
  takesTemperature,
} from "@/components/settings/helpers";
import { canDisableThinking, resolveThinkingMode } from "@blacksite-agent/llm";

/** A short row of choices, one of them current. */
function Choices<T extends string | number>({ label, title, value, options, onChange }: {
  label: string;
  title?: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; title?: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div title={title}>
      <div className="pb-1 text-xs text-muted-foreground">{label}</div>
      <div className="workspace-segmented w-full flex-wrap" role="radiogroup" aria-label={label}>
        {options.map((option) => (
          <button key={option.value} type="button" role="radio" aria-checked={option.value === value} title={option.title} onClick={() => onChange(option.value)} className={cn("flex-1", option.value === value && "is-on")}>
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// ── Budget selector ────────────────────────────────────────────────────────────

const BUDGETS = [1000, 5000, 10000, 16000, 32000, 64000];

// ── Main component ─────────────────────────────────────────────────────────────

export function QuickSettings({ children }: { children?: React.ReactNode }) {
  const store = useStore();
  const { settings } = store;
  const provider = settings.provider;
  const ps = currentProviderSettings(settings);
  const subscription = planFor(settings, provider) !== null;
  const modelInfo = selectedModelInfo(settings, store.allModels);
  const effort = effortChoice(settings, modelInfo);
  const effortName = effort?.kind === "budget" ? "Thinking" : "Effort";
  const effortLabel = effort?.options.find((option) => option.value === effort.value)?.label;
  // Thinking is a second switch only where a model has an effort whether or not it thinks: Claude,
  // reached directly or on Bedrock. A budget-era model there takes a token count.
  const thinkingMode = resolveThinkingMode(ps.model);
  const thinkingSwitch = (provider === "anthropic" || provider === "bedrock") && effort?.kind === "effort" && thinkingMode !== "none" && canDisableThinking(ps.model)
    ? thinkingMode
    : null;
  // A temperature chip where none is sent advertises a knob that does nothing.
  const showTemperature = takesTemperature(settings);
  const thinking = ps.thinking ?? { enabled: false, budgetTokens: 10000 };
  const tiers = serviceTierChoice(settings);

  const connected = providerConnected(store, provider);
  const [modelOpen, setModelOpen] = useState(false);
  const [modelFilter, setModelFilter] = useState("");
  const modelRef = useRef<HTMLDivElement>(null);

  // Close the model list when clicking outside
  useEffect(() => {
    if (!modelOpen) return;
    function onDown(e: MouseEvent) {
      if (!modelRef.current?.contains(e.target as Node)) setModelOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [modelOpen]);

  // The switcher is live data — refresh the catalog every time it opens (TTL-guarded
  // in the store; the cached list stays rendered while the refresh runs).
  useEffect(() => {
    if (modelOpen && connected) actions.refreshModels(provider);
  }, [modelOpen, provider, connected]);

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    const list = store.allModels;
    if (!q) return list.slice(0, 50);
    return list.filter((m) => m.id.toLowerCase().includes(q) || (m.name ?? "").toLowerCase().includes(q)).slice(0, 50);
  }, [store.allModels, modelFilter]);

  return (
    <>
      <div className="composer-model" ref={modelRef}>
        <button type="button" className="composer-choice" aria-expanded={modelOpen} title={`Model: ${ps.model}`} onClick={() => { setModelOpen((v) => !v); setModelFilter(""); }}>
          <span className="truncate">{modelShortLabel(modelInfo ?? ps.model) || "Default model"}</span>
          <ChevronDown className="size-3 shrink-0 opacity-70" />
        </button>

        {modelOpen && (
          <div className="menu-pop absolute bottom-full left-0 z-30 mb-1.5 w-64 rounded-lg border border-border bg-popover p-1.5" style={{ "--pop-origin": "bottom left" } as React.CSSProperties}>
            <input
              autoFocus
              value={modelFilter}
              onChange={(e) => setModelFilter(e.target.value)}
              placeholder="Filter models…"
              className="mb-1.5 w-full rounded-md border border-border bg-white/[0.03] px-2 py-1 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/40"
            />
            {store.modelsLoading && filteredModels.length > 0 && <div className="refresh-glint mb-1" aria-hidden />}
            <div role="listbox" aria-label="Available models" className="max-h-[220px] overflow-y-auto">
              {store.modelsLoading && filteredModels.length === 0 ? (
                <div className="px-2 py-2 text-center text-sm text-muted-foreground">Loading models…</div>
              ) : filteredModels.length === 0 ? (
                <div className="px-2 py-2 text-center text-sm text-muted-foreground">No matching models</div>
              ) : filteredModels.map((m) => {
                const isSel = m.id === ps.model;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="option"
                    aria-selected={isSel}
                    onClick={() => { actions.setModel(provider, m.id); setModelOpen(false); }}
                    className={cn(
                      "flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-white/5",
                      isSel && "bg-primary/10",
                    )}
                  >
                    <Check className={cn("size-3 shrink-0", isSel ? "text-primary" : "opacity-0")} />
                    <span className="min-w-0 flex-1 truncate text-sm text-foreground">{modelShortLabel(m)}</span>
                    {m.contextLength ? <span className="shrink-0 font-mono text-2xs text-muted-foreground">{fmtCtx(m.contextLength)}</span> : null}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() => { setModelOpen(false); actions.setView("settings"); }}
              className="mt-1 w-full rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-white/5 hover:text-foreground"
            >
              Manage models in Settings →
            </button>
          </div>
        )}
      </div>

      {effort && (
        <Select
          value={effort.value}
          valuePrefix={`${effortName}: `}
          placeholder="Default"
          ariaLabel={effortName}
          title={`${effortName}: ${effortLabel ?? "the model's own"}. More thinking is slower and uses more tokens.`}
          side="top"
          options={effort.options}
          onChange={(value) => {
            const next = effortSetting(settings, value);
            if ("effort" in next) actions.setReasoningEffort(provider, next.effort);
            else actions.setThinking(provider, next.thinking.enabled, next.thinking.budgetTokens, next.thinking.effort);
          }}
        />
      )}

      {effort && <span className="composer-break" aria-hidden />}

      {children}

      {!subscription && (
        <Popover.Root>
          <Popover.Trigger asChild>
            <button type="button" className="icon-button size-7" title="Generation settings" aria-label="Generation settings"><SlidersHorizontal className="size-3.5" /></button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content className="workspace-popover generation-popover" side="top" align="end" sideOffset={8} collisionPadding={8} aria-label="Generation settings">
              {/* Hidden where the model ignores sampling parameters. */}
              {showTemperature && (
                <div>
                  <div className="flex items-baseline justify-between pb-1.5 text-xs">
                    <span className="text-muted-foreground">Temperature</span>
                    <span className="tabular-nums text-foreground">{(ps.temperature ?? 1).toFixed(2)}</span>
                  </div>
                  <Slider min={0} max={2} step={0.05} value={[ps.temperature ?? 1]} onValueChange={(v) => actions.setTemperature(provider, v[0] ?? 1)} aria-label="Temperature" />
                </div>
              )}
              {/* The effort beside the model covers every other model. */}
              {thinkingSwitch && (
                <Choices
                  label="Thinking"
                  title={thinkingSwitch === "budget" ? "How many tokens the model may spend thinking before it answers" : "Whether the model thinks before it answers. Its effort applies either way."}
                  value={thinking.enabled ? (thinkingSwitch === "budget" ? thinking.budgetTokens || 10000 : 1) : 0}
                  options={thinkingSwitch === "budget"
                    ? [{ value: 0, label: "Off" }, ...BUDGETS.map((budget) => ({ value: budget, label: fmtK(budget) }))]
                    : [{ value: 0, label: "Off" }, { value: 1, label: "On" }]}
                  onChange={(value) => actions.setThinking(provider, value > 0, (thinkingSwitch === "budget" && value) || thinking.budgetTokens || 10000, thinking.effort)}
                />
              )}
              {tiers && (
                <Choices
                  label="Service tier"
                  value={tiers.value}
                  options={tiers.options.map((tier) => ({ value: tier.id, label: tier.label, title: tier.hint }))}
                  onChange={(tier) => actions.setServiceTier(provider, tier)}
                />
              )}
              <button type="button" className="text-action self-start" onClick={() => actions.setView("settings")}>All settings</button>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      )}
    </>
  );
}
