import { useState } from "react";
import { Plus, Trash2, ChevronDown, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import { actions, useStore } from "@/lib/store";
import type { ProviderName, SubagentProfile } from "@/lib/protocol";
import { Field, Note, Row, Section, Segmented } from "./common";
import { PROVIDER_TABS } from "./helpers";
import { InlineModelPicker } from "./InlineModelPicker";
import { Unfold } from "@/components/ui/unfold";

// ── Builtin profiles (mirrored from builtin-subagent-profiles.ts) ─────────────

const BUILTIN_PROFILES: SubagentProfile[] = [
  {
    id: "frontend_ui",
    name: "Frontend UI",
    description: "UI-facing implementation and browser-surface verification.",
    systemPromptAddition:
      "Focus on browser-facing behavior, UI state wiring, styling integrity, and user-visible regressions. Prefer concise observations tied to concrete surfaces and verification steps.",
    builtin: true,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
  },
  {
    id: "backend_api",
    name: "Backend API",
    description: "Server, runtime, schema, and integration work.",
    systemPromptAddition:
      "Focus on backend behavior, contracts, process execution, local services, and failure handling. Prefer concrete command paths, data flow checks, and minimal verification sets.",
    builtin: true,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
  },
  {
    id: "qa_regression",
    name: "QA Regression",
    description: "Targeted verification and failure reproduction.",
    systemPromptAddition:
      "Focus on reproducing defects, selecting the smallest credible regression coverage, and surfacing behavior deltas with exact evidence.",
    builtin: true,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
  },
  {
    id: "repo_ops",
    name: "Repo Ops",
    description: "Git, local tooling, and operator-focused repo workflows.",
    systemPromptAddition:
      "Focus on repository operations, local command execution, workspace state, and safe confirmation handling for network or destructive actions.",
    builtin: true,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
  },
];

// ── Helpers ────────────────────────────────────────────────────────────────────

function nanoid(): string {
  return `profile_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

// ── Profile card ───────────────────────────────────────────────────────────────

interface ProfileCardProps {
  profile: SubagentProfile;
  onDelete?: () => void;
  onEdit?: (profile: SubagentProfile) => void;
}

function ProfileCard({ profile, onDelete, onEdit }: ProfileCardProps) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className={cn("rounded-md border border-border bg-white/[0.02]", expanded && "border-primary/30")}>
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-2 py-1.5 text-left"
      >
        {expanded
          ? <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
          : <ChevronRight className="size-3 shrink-0 text-muted-foreground" />}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-base font-medium text-foreground">{profile.name}</span>
            {profile.builtin && (
              <span className="rounded bg-primary/15 px-1 py-px text-2xs font-semibold text-primary">
                builtin
              </span>
            )}
          </div>
          <div className="truncate text-xs text-muted-foreground">{profile.description}</div>
        </div>
        {!profile.builtin && onDelete && (
          <button
            type="button"
            title="Delete profile"
            onClick={(e) => { e.stopPropagation(); onDelete(); }}
            className="chat-interactive ml-1 shrink-0 rounded p-0.5 text-muted-foreground hover:text-[color:var(--s-err)]"
          >
            <Trash2 className="size-3" />
          </button>
        )}
      </button>
      <Unfold open={expanded}>
        <div className="border-t border-border px-2 pb-2 pt-1.5">
          {profile.systemPromptAddition && (
            <div className="mb-1.5 rounded bg-white/[0.03] px-2 py-1.5 text-xs leading-relaxed text-muted-foreground">
              {profile.systemPromptAddition}
            </div>
          )}
          {!profile.builtin && onEdit && (
            <Button size="xs" variant="outline" onClick={() => onEdit(profile)}>Edit</Button>
          )}
        </div>
      </Unfold>
    </div>
  );
}

// ── Profile editor ─────────────────────────────────────────────────────────────

interface ProfileEditorProps {
  initial?: Partial<SubagentProfile>;
  onSave: (profile: SubagentProfile) => void;
  onCancel: () => void;
}

function ProfileEditor({ initial, onSave, onCancel }: ProfileEditorProps) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [promptAddition, setPromptAddition] = useState(initial?.systemPromptAddition ?? "");
  const valid = name.trim().length > 0;

  const handleSave = () => {
    if (!valid) return;
    const now = new Date().toISOString();
    onSave({
      id: initial?.id ?? nanoid(),
      name: name.trim(),
      description: description.trim(),
      systemPromptAddition: promptAddition.trim() || undefined,
      builtin: false,
      createdAt: initial?.createdAt ?? now,
      updatedAt: now,
    });
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border border-primary/30 bg-primary/5 p-2">
      <div className="text-xs font-semibold text-primary">
        {initial?.id ? "Edit Profile" : "New Profile"}
      </div>
      <div className="flex flex-col gap-1">
        <label className="text-xs text-muted-foreground">Name</label>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Security Auditor" className="h-7 text-sm" autoFocus />
      </div>
      <div className="flex flex-col gap-1">
        <label className="text-xs text-muted-foreground">Description</label>
        <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Short description of this profile's focus" className="h-7 text-sm" />
      </div>
      <div className="flex flex-col gap-1">
        <label className="text-xs text-muted-foreground">System Prompt Addition</label>
        <Textarea
          value={promptAddition}
          onChange={(e) => setPromptAddition(e.target.value)}
          placeholder="Extra instructions appended to the subagent's system prompt when this profile is active…"
          rows={4}
          className="resize-none bg-white/[0.03] px-2 py-1.5 text-sm leading-relaxed"
        />
      </div>
      <div className="flex gap-1.5">
        <Button size="xs" onClick={handleSave} disabled={!valid}>Save</Button>
        <Button size="xs" variant="outline" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

// ── Main panel ─────────────────────────────────────────────────────────────────

export function SubagentPanel() {
  const store = useStore();
  const { settings } = store;
  const subagentCfg = settings.subagent;
  const userProfiles = (subagentCfg?.profiles ?? []).filter((p) => !p.builtin);
  const allProfiles = [...BUILTIN_PROFILES, ...userProfiles];

  const subProvider = subagentCfg?.provider;
  const subModel = subagentCfg?.model ?? "";
  const maxConcurrent = subagentCfg?.maxConcurrent ?? 4;

  const [editing, setEditing] = useState<Partial<SubagentProfile> | null>(null);
  const [showNew, setShowNew] = useState(false);

  const handleSave = (profile: SubagentProfile) => {
    actions.upsertSubagentProfile(profile);
    setEditing(null);
    setShowNew(false);
  };

  const PROVIDER_WITH_INHERIT = [
    { id: "inherit" as const, label: "Inherit" },
    ...PROVIDER_TABS,
  ];

  return (
    <Section>
      <Field
        label="Subagent Provider"
        hint="Override which provider and model runs in delegated lanes. 'Inherit' uses the parent session's provider."
      >
        <Note>
          Use a cheaper or faster model for subagents while the parent uses a more capable one.
          A separate API key per provider is used automatically when configured.
        </Note>
        <div className="mt-1 flex flex-col gap-2">
          <Segmented
            options={PROVIDER_WITH_INHERIT}
            value={(subProvider ?? "inherit") as "inherit" | "anthropic" | "openrouter" | "openai"}
            onChange={(id) => {
              const p = id === "inherit" ? undefined : (id as ProviderName);
              actions.setSubagentProvider(p, undefined);
            }}
          />

          {subProvider && (
            <div className="flex flex-col gap-1">
              <label className="text-xs text-muted-foreground">Subagent Model</label>
              <InlineModelPicker
                provider={subProvider}
                selectedModel={subModel}
                onSelect={(model) => actions.setSubagentProvider(subProvider, model)}
              />
            </div>
          )}
        </div>
      </Field>

      <Separator />

      <Field label="Max Concurrent Lanes" hint="Maximum parallel subagent lanes per turn (1–8). Default: 4.">
        <Row label="Concurrent limit">
          <Input
            type="number" min={1} max={8}
            value={maxConcurrent}
            onChange={(e) => {
              const n = parseInt(e.target.value, 10);
              if (!isNaN(n) && n >= 1 && n <= 8) actions.setSubagentMaxConcurrent(n);
            }}
            className="h-7 w-16 text-sm"
          />
        </Row>
      </Field>

      <Separator />

      <Field label="Profiles">
        <Note>
          Profiles specialize a subagent lane's focus with a custom system prompt addition.
          Pass <code className="rounded bg-primary/15 px-1 text-xs text-primary">profileId</code> to{" "}
          <code className="rounded bg-primary/15 px-1 text-xs text-primary">subagent_spawn</code> to activate one.
        </Note>

        <div className="flex flex-col gap-1.5">
          {allProfiles.map((profile) => (
            <ProfileCard
              key={profile.id}
              profile={profile}
              onDelete={() => actions.deleteSubagentProfile(profile.id)}
              onEdit={(p) => { setShowNew(false); setEditing(p); }}
            />
          ))}
        </div>

        {(showNew || editing) && (
          <ProfileEditor
            initial={editing ?? undefined}
            onSave={handleSave}
            onCancel={() => { setEditing(null); setShowNew(false); }}
          />
        )}

        {!showNew && !editing && (
          <Button
            size="xs"
            variant="outline"
            className="w-full"
            onClick={() => { setEditing(null); setShowNew(true); }}
          >
            <Plus className="size-3" /> New Profile
          </Button>
        )}
      </Field>
    </Section>
  );
}
