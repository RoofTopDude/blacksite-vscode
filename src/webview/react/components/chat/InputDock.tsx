import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import {
  X, ArrowUp, FileText, Loader2, Plus, Square,
  Image, AudioLines, FileCode, FileArchive, FileSpreadsheet,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { actions, useStore } from "@/lib/store";
import { estimateTokens } from "@/lib/tokens";
import { formatBytes } from "@/lib/format";
import { userPromptHistory, type RecalledPrompt } from "@/lib/chat-model";
import {
  isSlashInput, matchSlashCommands, parseSlashInput, resolveSlashCommand,
  slashQuery, slashUsage, type SlashCommandDef,
} from "@/lib/slash-commands";
import { PendingBar } from "./PendingBar";
import { Select } from "@/components/ui/select";
import type { StarterPrompt } from "./StarterPrompts";
import { QuickSettings } from "./QuickSettings";
import { SlashHelp } from "./SlashHelp";
import type { ApprovalMode, ReferenceAttachmentInfo, RequestMode } from "@/lib/protocol";

interface MentionState { open: boolean; query: string; start: number; active: number; }

const CLOSED: MentionState = { open: false, query: "", start: -1, active: 0 };

const MODE_OPTIONS: ReadonlyArray<{ id: RequestMode; label: string; title: string }> = [
  { id: "auto", label: "Auto", title: "Infer a specialized profile only when the request is unambiguous" },
  { id: "plan", label: "Plan", title: "Research and author a durable plan without implementation" },
  { id: "review", label: "Review", title: "Perform evidence-led, read-only review by default" },
  { id: "debug", label: "Debug", title: "Reproduce, isolate root cause, fix, and validate" },
];

/** How approvals are handled. The labels stand on their own, so none reads as the request profile's
 *  own "Auto" beside it. */
const APPROVAL_MODE_OPTIONS: ReadonlyArray<{ id: ApprovalMode; label: string; hint?: string; title: string }> = [
  { id: "ask", label: "Ask first", title: "Approvals: Blacksite asks before a command or change it can't clear by itself." },
  { id: "auto", label: "Auto-approve", title: "Approvals: a reviewer model answers routine requests and brings you only what it won't clear. Anything that can't be undone always comes to you." },
  { id: "bypass", label: "Bypass", hint: "permissions", title: "Approvals: bypassed in this project. The agent acts without asking, even when it can't be undone. Commands and sites you blocked stay blocked." },
];

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      // dataUrl looks like "data:<mime>;base64,<data>" — strip the prefix.
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

const MAX_WEBVIEW_ATTACHMENT_BYTES = 32 * 1024 * 1024;
const MAX_WEBVIEW_ATTACHMENT_FILES = 12;
const MAX_WEBVIEW_ATTACHMENT_BATCH_BYTES = 64 * 1024 * 1024;

async function attachPastedFiles(files: File[]): Promise<void> {
  const eligible = files.filter((file) => file.size > 0 && file.size <= MAX_WEBVIEW_ATTACHMENT_BYTES);
  if (eligible.length === 0) {
    actions.setAttachError(`Select a non-empty file smaller than ${Math.floor(MAX_WEBVIEW_ATTACHMENT_BYTES / 1024 / 1024)} MB.`);
    return;
  }
  const batchBytes = eligible.reduce((total, file) => total + file.size, 0);
  if (eligible.length > MAX_WEBVIEW_ATTACHMENT_FILES || batchBytes > MAX_WEBVIEW_ATTACHMENT_BATCH_BYTES) {
    actions.setAttachError(`Attach up to ${MAX_WEBVIEW_ATTACHMENT_FILES} files totaling ${Math.floor(MAX_WEBVIEW_ATTACHMENT_BATCH_BYTES / 1024 / 1024)} MB at a time.`);
    return;
  }
  const payload: Array<{ name: string; mimeType: string; base64: string }> = [];
  for (const file of eligible) {
    try {
      const base64 = await readFileAsBase64(file);
      payload.push({ name: file.name || "pasted-file", mimeType: file.type || "application/octet-stream", base64 });
    } catch {
      // Keep a corrupt clipboard entry from blocking the rest of this batch.
    }
  }
  if (payload.length) actions.attachPastedFiles(payload);
  else actions.setAttachError("The selected file could not be read by VS Code.");
}

function AttachmentIcon({ kind }: { kind: ReferenceAttachmentInfo["kind"] }) {
  const Icon = kind === "image"
    ? Image
    : kind === "audio"
      ? AudioLines
      : kind === "code"
        ? FileCode
        : kind === "data"
          ? FileSpreadsheet
          : kind === "archive"
            ? FileArchive
            : FileText;
  return <Icon className="size-3.5 shrink-0 text-muted-foreground" />;
}

export function InputDock({ starter }: { starter: StarterPrompt | null }) {
  const store = useStore();
  const running = store.chat.running;
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState(() => store.composer.text);
  const [mention, setMention] = useState<MentionState>(CLOSED);
  const [slashActive, setSlashActive] = useState(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const selected = useRef<Set<string>>(new Set(store.composer.mentions));
  const reqTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /* Composer history: how far back through this conversation's prompts the user
     has walked. null = editing a live draft. The draft is stashed on the first
     Up so walking back and forward again returns exactly what was typed. */
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const draftBeforeHistory = useRef("");
  const promptHistory = userPromptHistory(store.chat);

  // Files that match the active mention query (stale responses ignored).
  const items = mention.open && store.mentionQuery === mention.query ? store.mentionItems : [];
  const active = Math.min(mention.active, Math.max(items.length - 1, 0));

  // Slash-command palette — derived synchronously from the input (commands are local).
  const slashFragment = !mention.open ? slashQuery(value) : null;
  const slashOpen = slashFragment !== null && isSlashInput(value);
  const slashItems = slashOpen ? matchSlashCommands(slashFragment ?? "") : [];
  const sActive = Math.min(slashActive, Math.max(slashItems.length - 1, 0));

  function autoResize(): void {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }

  // Kept in the store too, so a half-written message is still here after Settings or another page.
  // Written without a notification: nothing else shows it, and every keystroke would redraw the chat.
  useEffect(() => { autoResize(); store.composer = { text: value, mentions: [...selected.current] }; }, [value]);
  useEffect(() => { taRef.current?.focus(); }, [store.focusNonce]);
  // A conversation rewind hands the rewound message back to the composer for editing.
  useEffect(() => {
    const fill = store.composerFill;
    if (!fill) return;
    store.composerFill = null; // once: coming back to the chat must not bring it back too
    setValue(fill.text);
    setHistoryIndex(null);
    taRef.current?.focus();
  }, [store.composerFill?.nonce]);
  useEffect(() => { setSlashActive(0); }, [slashFragment]);

  function tokenBeforeCaret(el: HTMLTextAreaElement): { query: string; start: number } | null {
    const caret = el.selectionStart ?? el.value.length;
    const before = el.value.slice(0, caret);
    const m = /(^|\s)@([^\s@]*)$/.exec(before);
    if (!m) return null;
    return { query: m[2]!, start: caret - m[2]!.length };
  }

  function onInput(next: string): void {
    setValue(next);
    /* Typing turns a recalled prompt back into a draft of its own — otherwise a
       later Down-arrow would discard the user's edits to restore a stale stash. */
    if (historyIndex !== null) setHistoryIndex(null);
    const el = taRef.current;
    if (!el) return;
    // Defer so selectionStart reflects the new value.
    requestAnimationFrame(() => {
      const token = tokenBeforeCaret(el);
      if (!token) { setMention(CLOSED); return; }
      setMention({ open: true, query: token.query, start: token.start, active: 0 });
      if (reqTimer.current) clearTimeout(reqTimer.current);
      reqTimer.current = setTimeout(() => actions.requestFiles(token.query), 90);
    });
  }

  function pick(index: number): void {
    const file = items[index];
    const el = taRef.current;
    if (!file || !el) return;
    const end = el.selectionStart ?? value.length;
    const insert = `@${file} `;
    const next = value.slice(0, mention.start) + insert + value.slice(end);
    setValue(next);
    selected.current.add(file);
    setMention(CLOSED);
    requestAnimationFrame(() => {
      const caret = mention.start + insert.length;
      el.focus();
      el.setSelectionRange(caret, caret);
      autoResize();
    });
  }

  function pickSlash(index: number): void {
    const def = slashItems[index];
    if (!def) return;
    if (def.arg && def.arg !== "none") {
      // Argument commands (e.g. /model) — pre-fill and let the user type the argument.
      const next = `/${def.name} `;
      setValue(next);
      requestAnimationFrame(() => {
        const el = taRef.current;
        el?.focus();
        el?.setSelectionRange(next.length, next.length);
      });
      return;
    }
    actions.runSlashCommand(def.name, "");
    setValue("");
    setMention(CLOSED);
  }

  useEffect(() => {
    if (!starter) return;
    actions.setRequestMode(starter.mode);
    setValue((current) => current.trim() ? `${current.trimEnd()}\n\n${starter.prompt}` : starter.prompt);
    setMention(CLOSED);
    taRef.current?.focus();
  }, [starter]);


  function submit(): void {
    /* Any send ends the recall session — the composer is about to be cleared,
       so a stashed draft from before the walk is no longer what "forward" means. */
    setHistoryIndex(null);
    draftBeforeHistory.current = "";
    const text = value.trim();
    if (!text && store.pendingAttachments.length === 0) {
      // Empty send flushes a queued follow-up left over from an errored turn.
      if (!running && store.queuedMessage) actions.flushQueuedNow();
      return;
    }
    if (!text) {
      // Attachment-only send — no slash command routing applies. Mid-run it reaches the agent at its next step.
      if (running) actions.steerMessage("", []);
      else actions.sendMessage("", []);
      setValue("");
      setMention(CLOSED);
      return;
    }
    const parsed = parseSlashInput(text);
    if (parsed && resolveSlashCommand(parsed.name)) {
      actions.runSlashCommand(parsed.name, parsed.arg);
      setValue("");
      setMention(CLOSED);
      return;
    }
    const mentions = [...selected.current].filter((p) => text.includes(`@${p}`));
    selected.current.clear();
    // While the agent works, a message steers it at its next step instead of waiting for the run to end.
    if (running) actions.steerMessage(text, mentions);
    else actions.sendMessage(text, mentions);
    setValue("");
    setMention(CLOSED);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (mention.open && items.length) {
      if (event.key === "ArrowDown") { setMention((m) => ({ ...m, active: (active + 1) % items.length })); event.preventDefault(); return; }
      if (event.key === "ArrowUp") { setMention((m) => ({ ...m, active: (active - 1 + items.length) % items.length })); event.preventDefault(); return; }
      if (event.key === "Enter" || event.key === "Tab") { pick(active); event.preventDefault(); return; }
      if (event.key === "Escape") { setMention(CLOSED); event.preventDefault(); return; }
    }
    if (slashOpen && slashItems.length) {
      if (event.key === "ArrowDown") { setSlashActive((a) => (a + 1) % slashItems.length); event.preventDefault(); return; }
      if (event.key === "ArrowUp") { setSlashActive((a) => (a - 1 + slashItems.length) % slashItems.length); event.preventDefault(); return; }
      if (event.key === "Tab") { pickSlash(sActive); event.preventDefault(); return; }
      if (event.key === "Enter") { pickSlash(sActive); event.preventDefault(); return; }
      if (event.key === "Escape") { setValue(""); event.preventDefault(); return; }
    }
    /* Prompt history, the terminal convention: Up from the very start of the
       composer walks back through what you've already asked, Down walks
       forward, Escape abandons the recall and restores your draft. Gated on a
       collapsed caret at offset 0 so it never steals Up from someone moving
       through a multi-line message they're still writing — and placed after the
       mention/slash handlers above, which own the arrows while a popup is open. */
    if (event.key === "Escape" && historyIndex !== null) {
      setValue(draftBeforeHistory.current);
      setHistoryIndex(null);
      event.preventDefault();
      return;
    }
    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey && promptHistory.length > 0) {
      const el = event.currentTarget;
      const caretAtStart = el.selectionStart === 0 && el.selectionEnd === 0;
      /* Down is gated at the *end* for the same reason Up is gated at the
         start: a recalled prompt lands with the caret at its end, so without
         this a multi-line recall could be walked upward line by line but never
         back down — Down would jump forward in history from the middle of the
         text instead of moving the caret. */
      const caretAtEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
      if (event.key === "ArrowUp" && caretAtStart) {
        if (historyIndex === null) draftBeforeHistory.current = value;
        const next = historyIndex === null ? promptHistory.length - 1 : Math.max(0, historyIndex - 1);
        setHistoryIndex(next);
        setRecalled(promptHistory[next]);
        event.preventDefault();
        return;
      }
      if (event.key === "ArrowDown" && historyIndex !== null && caretAtEnd) {
        const next = historyIndex + 1;
        if (next >= promptHistory.length) {
          setHistoryIndex(null);
          setRecalled({ text: draftBeforeHistory.current, mentions: [] });
        } else {
          setHistoryIndex(next);
          setRecalled(promptHistory[next]);
        }
        event.preventDefault();
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); submit(); }
  }

  /** Drop a recalled prompt into the composer with the caret at the end, so the
   *  next keystroke edits it rather than landing mid-text. */
  function setRecalled(entry: RecalledPrompt | undefined): void {
    const text = entry?.text ?? "";
    setValue(text);
    setMention(CLOSED);
    /* Re-arm the recalled prompt's @-mentions. The text alone isn't enough:
       `submit` only sends files that were picked from the mention popup, so a
       recalled "review @src/a.ts" would otherwise go out with no file attached
       — asking a different question than the one being recalled. Adding rather
       than replacing keeps any file the user had already picked in the draft;
       submit's own `text.includes("@" + path)` filter drops whichever ones no
       longer appear in what is actually sent. */
    for (const path of entry?.mentions ?? []) selected.current.add(path);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (!el) return;
      el.setSelectionRange(text.length, text.length);
    });
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    void attachPastedFiles(files);
  }

  function onDrop(event: DragEvent<HTMLElement>): void {
    const files = Array.from(event.dataTransfer?.files ?? []);
    event.preventDefault();
    setIsDraggingFiles(false);
    if (files.length) void attachPastedFiles(files);
  }

  function onDragEnter(event: DragEvent<HTMLElement>): void {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    setIsDraggingFiles(true);
  }

  function onDragLeave(event: DragEvent<HTMLElement>): void {
    if (event.currentTarget.contains(event.relatedTarget as Node)) return;
    setIsDraggingFiles(false);
  }

  const placeholder = running
    ? "Tell the agent something for its next step"
    : "Ask about your code";

  // aria-activedescendant target for whichever completion popover is open.
  const activeOptionId = mention.open && items.length
    ? `mention-opt-${active}`
    : slashOpen && slashItems.length ? `slash-opt-${sActive}` : undefined;


  const sendable = !!value.trim() || store.pendingAttachments.length > 0;
  const tokens = value.trim() ? ` · about ${estimateTokens(value)} tokens` : "";

  return (
    <div
      className="dock"
      onDragEnter={onDragEnter}
      onDragOver={(event) => event.preventDefault()}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <PendingBar />
      <div className={cn("composer", isDraggingFiles && "composer-drop")}>
        {store.slashHelpOpen && <SlashHelp />}

        {mention.open && (
          <div id="mention-listbox" role="listbox" aria-label="Workspace files" className="composer-menu menu-pop">
            {items.length === 0 ? (
              <div className="px-2 py-1.5 text-sm text-muted-foreground">No matching files</div>
            ) : items.map((file, index) => {
              const slash = file.lastIndexOf("/");
              return (
                <div
                  key={file}
                  id={`mention-opt-${index}`}
                  role="option"
                  aria-selected={index === active}
                  onMouseDown={(e) => { e.preventDefault(); pick(index); }}
                  className="composer-menu-item"
                >
                  <span className="shrink-0 truncate text-foreground">{slash >= 0 ? file.slice(slash + 1) : file}</span>
                  <span className="min-w-0 truncate text-xs text-muted-foreground">{slash >= 0 ? file.slice(0, slash) : ""}</span>
                </div>
              );
            })}
          </div>
        )}

        {slashOpen && slashItems.length > 0 && (
          <div id="slash-listbox" role="listbox" aria-label="Slash commands" className="composer-menu menu-pop">
            {slashItems.map((def: SlashCommandDef, index) => (
              <div
                key={def.name}
                id={`slash-opt-${index}`}
                role="option"
                aria-selected={index === sActive}
                onMouseDown={(e) => { e.preventDefault(); pickSlash(index); }}
                className="composer-menu-item"
              >
                <span className="shrink-0 text-foreground">{slashUsage(def)}</span>
                <span className="min-w-0 truncate text-xs text-muted-foreground">{def.summary}</span>
              </div>
            ))}
          </div>
        )}

        {/* What goes with the message: an editor selection, files, and one still waiting to be sent. */}
        {store.pendingCtx && (
          <div className="composer-note fade-in">
            <FileCode className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{store.pendingCtx.label}</span>
            <button type="button" onClick={() => actions.setPendingCtx(null)} className="icon-button size-5" title="Remove" aria-label="Remove the attached selection"><X className="size-3" /></button>
          </div>
        )}
        {store.pendingAttachments.map((a) => (
          <div key={a.id} className="composer-note fade-in" title={`${a.name} (${formatBytes(a.byteSize)})${a.handling ? ` · ${a.handling}` : ""}`}>
            <AttachmentIcon kind={a.kind} />
            <span className="min-w-0 shrink truncate">{a.name}</span>
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{a.handling ?? formatBytes(a.byteSize)}</span>
            <button type="button" onClick={() => actions.removeAttachment(a.id)} className="icon-button size-5" title="Remove" aria-label={`Remove ${a.name}`}><X className="size-3" /></button>
          </div>
        ))}
        {store.attaching && <div className="composer-note fade-in text-muted-foreground"><Loader2 className="size-3.5 shrink-0 animate-spin" />Adding the file</div>}
        {store.attachError && (
          <div className="composer-note fade-in text-[color:var(--s-err)]" role="alert">
            <span className="min-w-0 flex-1">{store.attachError}</span>
            <button type="button" onClick={() => actions.clearAttachError()} className="icon-button size-5" title="Dismiss" aria-label="Dismiss"><X className="size-3" /></button>
          </div>
        )}
        {store.queuedMessage && (
          <div className="composer-note fade-in">
            <span className="shrink-0 text-muted-foreground">{running ? "Queued" : "Not sent"}</span>
            <span className="min-w-0 flex-1 truncate">{store.queuedMessage}</span>
            {!running && <button type="button" onClick={() => actions.flushQueuedNow()} className="text-action text-xs" title="Send now">Send</button>}
            <button type="button" onClick={() => actions.clearQueuedMessage()} className="icon-button size-5" title="Discard" aria-label="Discard the queued message"><X className="size-3" /></button>
          </div>
        )}

        <textarea
          ref={taRef}
          rows={1}
          value={value}
          onChange={(e) => onInput(e.target.value)}
          onKeyDown={onKeyDown}
          onBlur={() => setTimeout(() => setMention(CLOSED), 120)}
          onPaste={onPaste}
          aria-label="Message"
          placeholder={placeholder}
          title={isDraggingFiles ? "Drop files to add them to this conversation" : undefined}
          role="combobox"
          aria-expanded={mention.open || slashOpen}
          aria-autocomplete="list"
          aria-controls={mention.open ? "mention-listbox" : slashOpen ? "slash-listbox" : undefined}
          aria-activedescendant={activeOptionId}
          className="composer-input"
        />

        <div className="composer-controls">
          <button
            type="button"
            className="icon-button size-7"
            aria-label="Attach files"
            title="Attach files: images, audio, documents, code, archives. You can also paste or drop them."
            onClick={() => actions.requestAttachFiles()}
            disabled={store.attaching}
          >
            <Plus className="size-4" />
          </button>
          <QuickSettings>
            <Select value={store.requestMode} ariaLabel="Request mode" title={MODE_OPTIONS.find(({ id }) => id === store.requestMode)?.title} side="top" options={MODE_OPTIONS.map(({ id, label }) => ({ value: id, label }))} onChange={(mode) => actions.setRequestMode(mode as RequestMode)} />
            <Select
              value={store.approvalMode}
              ariaLabel="Approvals"
              title={APPROVAL_MODE_OPTIONS.find(({ id }) => id === store.approvalMode)?.title}
              side="top"
              className={store.approvalMode === "bypass" ? "is-bypassed" : undefined}
              options={APPROVAL_MODE_OPTIONS.map(({ id, label, hint }) => ({ value: id, label, hint }))}
              onChange={(mode) => actions.setApprovalMode(mode as ApprovalMode)}
            />
          </QuickSettings>
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {running && (
              <button type="button" className="composer-send composer-stop" title="Stop" aria-label="Stop response" onClick={() => actions.cancel()}>
                <Square className="size-2.5 fill-current" />
              </button>
            )}
            {(!running || sendable) && (
              <button
                type="button"
                className="composer-send"
                aria-label="Send"
                title={running ? "Send now: the agent reads it at its next step, without stopping" : `Send (Enter)${tokens}`}
                onClick={submit}
                disabled={!sendable && !(store.queuedMessage && !running)}
              >
                <ArrowUp className="size-4" />
              </button>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}
