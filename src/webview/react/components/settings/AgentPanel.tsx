import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import { ALL_TOOL_NAMES, TOOL_GROUPS, toolDisplayName } from "@/lib/format";
import { actions, useStore } from "@/lib/store";
import { normalizeCommunication, type Reading, type Writing } from "../../../../shared/communication";
import { Field, Note, Row, Section, Segmented } from "./common";

const READING: Array<{ id: Reading; label: string; note: string }> = [
  { id: "literal", label: "Exactly", note: "Does what you write and nothing you did not ask for. Asks when the wording leaves something open." },
  { id: "intent", label: "What I mean", note: "Goes by what you are evidently after, and covers what anyone asking for it would expect." },
  { id: "beyond", label: "Go further", note: "Treats what you write as a starting point, adds what serves the goal, and tells you what it added." },
];
const WRITING: Array<{ id: Writing; label: string; note: string }> = [
  { id: "literal", label: "Literally", note: "States exactly what was done, found or not known, with no figures of speech or softened wording." },
  { id: "balanced", label: "Naturally", note: "Leaves the wording to the model." },
  { id: "explained", label: "With meaning", note: "Also says what it means for you, why it matters and what it would do next." },
];

export function AgentPanel() {
  const store = useStore();
  const { settings, memoryStats } = store;
  const disabled = new Set(settings.disabledTools);
  const communication = normalizeCommunication(settings.communication);
  const memoryEnabled = !!settings.agentMemory?.enabled;

  return (
    <Section>
      <Field label="How to take my messages" hint="Applies to every request. The plan reviewer goes by it too when it holds a plan against what you asked for.">
        <Segmented options={READING} value={communication.reading} onChange={(reading) => actions.setCommunication({ reading })} />
        <Note>{READING.find(({ id }) => id === communication.reading)!.note}</Note>
      </Field>
      <Field label="How to write to me">
        <Segmented options={WRITING} value={communication.writing} onChange={(writing) => actions.setCommunication({ writing })} />
        <Note>{WRITING.find(({ id }) => id === communication.writing)!.note}</Note>
      </Field>
      <Separator />

      <Field label="Execution limits" hint="Control how long the agent can work before pausing.">
      <Field label="Max Iterations" hint="Maximum agent tool-loop rounds before stopping.">
        <Input
          type="number" min={1} max={200}
          value={settings.maxIterations ?? 40}
          onChange={(e) => { const n = parseInt(e.target.value, 10); if (!isNaN(n) && n >= 1) actions.setMaxIterations(n); }}
          className="h-7 w-24 text-sm"
        />
      </Field>

      </Field>
      <Separator />

      <Field
        label="Spending"
        hint="Set a session budget and choose when to warn or pause. Spend is estimated from provider/model pricing after each billed response. A hard stop prevents another tool/model round once the observed total reaches the ceiling; the response that crosses it has already been billed. Unknown pricing is shown as partial and cannot be hard-enforced."
      >
        <Row label="Session ceiling (USD)">
          <Input
            type="number" min={0} step="0.25" placeholder="No ceiling"
            key={settings.costGuardrails?.sessionMaxUsd ?? "none"}
            defaultValue={settings.costGuardrails?.sessionMaxUsd ?? ""}
            onBlur={(event) => {
              const raw = Number(event.target.value);
              actions.setCostGuardrails(
                Number.isFinite(raw) && raw > 0 ? raw : undefined,
                settings.costGuardrails?.warningPct ?? 80,
                settings.costGuardrails?.hardStop !== false,
              );
            }}
            className="h-7 w-28 text-sm"
          />
        </Row>
        {!settings.costGuardrails?.sessionMaxUsd && <Note>Set a session ceiling to configure warnings and automatic stopping.</Note>}
        {!!settings.costGuardrails?.sessionMaxUsd && <>
        <Row label="Warning threshold">
          <Input
            type="number" min={1} max={100} step={1}
            key={settings.costGuardrails?.warningPct ?? 80}
            defaultValue={settings.costGuardrails?.warningPct ?? 80}
            onBlur={(event) => {
              const raw = Number(event.target.value);
              if (!Number.isFinite(raw)) return;
              actions.setCostGuardrails(
                settings.costGuardrails?.sessionMaxUsd,
                Math.min(Math.max(Math.round(raw), 1), 100),
                settings.costGuardrails?.hardStop !== false,
              );
            }}
            className="h-7 w-20 text-sm"
          />
        </Row>
        <Row label="Stop at ceiling">
          <Switch
            checked={settings.costGuardrails?.hardStop !== false}
            onCheckedChange={(checked) => actions.setCostGuardrails(
              settings.costGuardrails?.sessionMaxUsd,
              settings.costGuardrails?.warningPct ?? 80,
              checked,
            )}
          />
        </Row>
        </>}
      </Field>

      <Separator />

      <Field
        label="Delegated Subagents"
        hint="Allow independent agents to handle subtasks. Each lane adds token spend. Lets the agent spin off self-contained subtasks to independent subagents — their own conversation and tool budget — for parallelism and to keep the main conversation's context focused. Each delegated lane is extra token spend on top of the main conversation. Turn off to keep every token in this one conversation when cost efficiency matters most."
      >
        <Row label="Allow delegating to subagents">
          <Switch checked={!disabled.has("subagent_spawn")} onCheckedChange={(c) => actions.toggleTool("subagent_spawn", c)} />
        </Row>
      </Field>

      <Separator />

      <Field label="Tool Access">
        <div className="-mt-0.5 mb-1 flex gap-1.5">
          <Button size="xs" variant="outline" onClick={() => actions.toggleAllTools(ALL_TOOL_NAMES, true)}>Enable all</Button>
          <Button size="xs" variant="outline" onClick={() => actions.toggleAllTools(ALL_TOOL_NAMES, false)}>Disable all</Button>
        </div>
        <div className="flex flex-col gap-2.5">
          {TOOL_GROUPS.map((group) => (
            <div key={group.label}>
              <div className="mb-1 text-2xs font-bold text-muted-foreground">{group.label}</div>
              <div className="flex flex-wrap gap-1">
                {group.tools.map((name) => {
                  const enabled = !disabled.has(name);
                  return (
                    <button
                      key={name}
                      type="button"
                      title={name}
                      onClick={() => actions.toggleTool(name, !enabled)}
                      className={cn(
                        "flex items-center gap-1 rounded-[4px] border px-1.5 py-0.5 text-xs",
                        enabled
                          ? "border-border bg-white/[0.06] text-foreground"
                          : "border-border text-muted-foreground opacity-60 hover:opacity-100",
                      )}
                    >
                      <span className={cn("size-1.5 rounded-full", enabled ? "bg-primary" : "bg-muted-foreground/50")} />
                      {toolDisplayName(name)}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </Field>

      <Separator />

      <Field label="Agent Memory">
        <Note>
          Builds a local vector index over past tool calls, compressed history, and notes for semantic recall. On unless
          you turn it off. That text is sent to your embedding provider; without a key for one, it is matched locally.
          Enables the <code className="rounded bg-primary/15 px-1 text-xs text-primary">memory_search</code> tool.
        </Note>
        <Row label="Enable memory index">
          <Switch checked={memoryEnabled} onCheckedChange={(c) => actions.setMemoryIndex(c)} />
        </Row>
        {memoryEnabled && memoryStats && (
          <div className="rounded-md border border-border bg-white/[0.02] px-2 py-1.5 text-xs leading-relaxed text-muted-foreground">
            <span className="font-semibold text-foreground">{memoryStats.total ?? 0}</span> entries indexed — {memoryStats.toolCalls ?? 0} tool calls · {memoryStats.chunks ?? 0} history chunks · {memoryStats.memories ?? 0} notes
          </div>
        )}
      </Field>
    </Section>
  );
}
