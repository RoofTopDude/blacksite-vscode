import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Check, ChevronLeft, GripVertical } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/components/ui/markdown";
import { cn } from "@/lib/utils";
import { addRemark, currentDraft, directionOf, draftAnswer, moveKey, setDirection, setText, toggleOption } from "@/lib/question-form";
import { formatScaleValue, questionKind, type QCardOption, type QCardQuestion, type QuestionAnswer } from "../../../../shared/questions";
import type { PreviewDirection } from "../../../../shared/preview-direction";
import { usePreviewHost } from "./preview-host";
import { QuestionPreview } from "./QuestionPreview";

type OnProblem = (questionIndex: number, optionKey: string | undefined, message: string) => void;

/** Starts a remark about one moment of a preview: an option's, or the question's own. */
type OnRemark = (about: { key?: string; label?: string }, moment: string) => void;
/** The user set the camera or sliders of an option's preview, or the question's own. */
type OnSet = (key: string | undefined, direction: PreviewDirection | undefined) => void;

interface QuestionProps {
  index: number;
  question: QCardQuestion;
  draft: QuestionAnswer;
  onDraft: (draft: QuestionAnswer) => void;
  onProblem?: OnProblem;
  /** Side by side in columns, where there is an editor's worth of room. */
  wide: boolean;
}

const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/** A text box that is one line until it needs to be more. */
function AnswerText({ value, onChange, placeholder, label, rows = 1, remarks, onDone, className }: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
  rows?: number;
  /** Remarks begun on a preview. Each puts its first words here and hands over the caret. */
  remarks: number;
  onDone?: () => void;
  className?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [value]);
  useEffect(() => { if (remarks) ref.current?.focus(); }, [remarks]);
  return (
    <textarea
      ref={ref}
      rows={rows}
      value={value}
      placeholder={placeholder}
      aria-label={label}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
        event.preventDefault();
        onDone?.();
      }}
      className={cn("block w-full resize-none bg-transparent text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground", className)}
    />
  );
}

/** What choosing an option costs and buys, and the files it would touch. */
function OptionDetail({ option }: { option: QCardOption }) {
  const host = usePreviewHost();
  const { pros, cons, files } = option;
  if (!pros && !cons && !files) return null;
  const point = (text: string, sign: "+" | "−") => (
    <li key={sign + text} className="flex gap-1.5">
      <span aria-hidden className={cn("w-2 shrink-0 text-center", sign === "+" ? "text-[var(--s-ok)]" : "text-[var(--s-warn)]")}>{sign}</span>
      <span className="min-w-0"><span className="sr-only">{sign === "+" ? "For: " : "Against: "}</span>{text}</span>
    </li>
  );
  return (
    <div className="mt-1.5 flex flex-col gap-1.5 text-xs leading-snug text-muted-foreground">
      {(pros || cons) && <ul className="flex flex-col gap-0.5">{pros?.map((text) => point(text, "+"))}{cons?.map((text) => point(text, "−"))}</ul>}
      {files && (
        <div className="flex flex-wrap gap-x-2.5 gap-y-0.5">
          {files.map((file) => (
            <button
              key={file}
              type="button"
              title={file}
              onClick={(event) => { event.stopPropagation(); host.openFile?.(file); }}
              className="max-w-full truncate font-mono text-2xs text-muted-foreground underline decoration-border underline-offset-2 hover:text-foreground"
            >
              {file.split("/").pop()}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Mark({ selected, many }: { selected: boolean; many: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "mt-0.5 flex size-4 shrink-0 items-center justify-center border transition-colors duration-100",
        many ? "rounded-[4px]" : "rounded-full",
        selected ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/40",
      )}
    >
      {selected && <Check className="size-2.5" strokeWidth={3.5} />}
    </span>
  );
}

function Choose({ index, question, draft, onDraft, onProblem, wide, onDone, remarks, onRemark, onSet }: QuestionProps & { onDone: () => void; remarks: number; onRemark: OnRemark; onSet: OnSet }) {
  const many = question.multiSelect === true;
  const pictured = question.options.some((option) => option.preview);
  return (
    <div
      role={many ? "group" : "radiogroup"}
      aria-label={question.question}
      className={cn("question-options", wide && pictured && "question-options-wide")}
      style={{ ["--options" as string]: question.options.length }}
    >
      {question.options.map((option, at) => {
        const selected = draft.keys.includes(option.key);
        const pick = () => onDraft(toggleOption(question, draft, option.key));
        return (
          <div key={option.key} className={cn("question-option", selected && "question-option-selected")} data-option={option.key}>
            <button
              type="button"
              role={many ? "checkbox" : "radio"}
              aria-checked={selected}
              onClick={pick}
              className="flex w-full items-start gap-2.5 px-3 pb-2.5 pt-2.5 text-left outline-none"
            >
              <Mark selected={selected} many={many} />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className="min-w-0 text-sm font-medium leading-snug text-foreground [overflow-wrap:anywhere]">{option.label}</span>
                  {option.recommended && <span className="shrink-0 text-xs text-primary">Recommended</span>}
                </span>
                {option.description && (
                  <span className="mt-0.5 block text-xs leading-snug text-muted-foreground"><Markdown raw={option.description} variant="inline" /></span>
                )}
              </span>
              <kbd className="question-key">{at + 1}</kbd>
            </button>
            {(option.pros || option.cons || option.files) && <div className="-mt-1 pb-2.5 pl-[38px] pr-3"><OptionDetail option={option} /></div>}
            {option.preview && (
              <div className="px-3 pb-3">
                <QuestionPreview
                  preview={option.preview}
                  label={option.label}
                  maxHeight={wide ? 640 : 340}
                  direction={directionOf(draft, option.key)}
                  onDirect={(direction) => onSet(option.key, direction)}
                  onMoment={(moment) => onRemark(option, moment)}
                  onProblem={(message) => onProblem?.(index, option.key, message)}
                />
              </div>
            )}
          </div>
        );
      })}
      <div className={cn("question-option question-own", draft.text && (many || !draft.keys.length) && "question-option-selected")}>
        <label className="flex cursor-text items-start gap-2.5 px-3 py-2.5">
          <Mark selected={!!draft.text && (many || !draft.keys.length)} many={many} />
          <AnswerText
            value={draft.text ?? ""}
            remarks={remarks}
            label={many ? "Add something else" : "Answer in your own words"}
            placeholder="Something else…"
            // Typing an answer of your own to a single choice is choosing it, unless it was begun
            // as a remark on the choice already made.
            onChange={(text) => onDraft(setText(draft, many || !text || (draft.text && draft.keys.length) ? draft.keys : [], text))}
            onDone={onDone}
          />
        </label>
      </div>
    </div>
  );
}

function Rank({ index, question, draft, onDraft, onProblem }: QuestionProps) {
  const [dragging, setDragging] = useState<number | null>(null);
  const byKey = new Map(question.options.map((option) => [option.key, option]));
  const move = (from: number, to: number) => onDraft({ ...draft, keys: moveKey(draft.keys, from, to) });
  return (
    <ol aria-label={question.question} className="question-options">
      {draft.keys.map((key, at) => {
        const option = byKey.get(key);
        if (!option) return null;
        return (
          <li
            key={key}
            draggable
            onDragStart={(event) => { setDragging(at); event.dataTransfer.effectAllowed = "move"; }}
            onDragOver={(event) => {
              event.preventDefault();
              if (dragging === null || dragging === at) return;
              move(dragging, at);
              setDragging(at);
            }}
            onDragEnd={() => setDragging(null)}
            className={cn("question-option group/rank", dragging === at && "question-option-selected")}
          >
            <div className="flex items-start gap-2 py-2 pl-2 pr-1.5">
              <GripVertical aria-hidden className="mt-0.5 size-3.5 shrink-0 cursor-grab text-muted-foreground/50" />
              <span className="w-4 shrink-0 text-right text-sm tabular-nums text-muted-foreground">{at + 1}</span>
              <div className="min-w-0 flex-1 pl-1">
                <div className="text-sm font-medium leading-snug text-foreground">{option.label}</div>
                {option.description && <div className="mt-0.5 text-xs leading-snug text-muted-foreground">{option.description}</div>}
                <OptionDetail option={option} />
              </div>
              <div className="flex shrink-0">
                <button type="button" className="icon-button size-6" disabled={at === 0} aria-label={`Move ${option.label} up`} onClick={() => move(at, at - 1)}><ArrowUp className="size-3" /></button>
                <button type="button" className="icon-button size-6" disabled={at === draft.keys.length - 1} aria-label={`Move ${option.label} down`} onClick={() => move(at, at + 1)}><ArrowDown className="size-3" /></button>
              </div>
            </div>
            {option.preview && <div className="px-3 pb-3"><QuestionPreview preview={option.preview} label={option.label} maxHeight={240} onProblem={(message) => onProblem?.(index, key, message)} /></div>}
          </li>
        );
      })}
    </ol>
  );
}

function Scale({ question, draft, onDraft }: QuestionProps) {
  const scale = question.scale!;
  const value = draft.value ?? scale.min;
  const percent = ((value - scale.min) / (scale.max - scale.min)) * 100;
  return (
    <div className="pt-1">
      <div className="flex items-center gap-3">
        <input
          type="range"
          className="question-slider min-w-0 flex-1"
          style={{ ["--fill" as string]: `${percent}%` }}
          min={scale.min}
          max={scale.max}
          step={scale.step}
          value={value}
          aria-label={question.question}
          aria-valuetext={formatScaleValue(scale, value)}
          onChange={(event) => onDraft({ ...draft, value: Number(event.target.value) })}
        />
        <output className="min-w-10 shrink-0 text-right text-base font-medium tabular-nums text-foreground">{formatScaleValue(scale, value)}</output>
      </div>
      {(scale.minLabel || scale.maxLabel) && (
        <div className="mt-1 flex justify-between gap-4 pr-[52px] text-xs text-muted-foreground">
          <span>{scale.minLabel}</span><span className="text-right">{scale.maxLabel}</span>
        </div>
      )}
    </div>
  );
}

function QuestionBody(props: QuestionProps & { onDone: () => void }) {
  const { index, question, draft, onDraft, onProblem, wide, onDone } = props;
  const kind = questionKind(question);
  const scale = kind === "scale" ? question.scale : undefined;
  const value = draft.value ?? scale?.min ?? 0;
  const [remarks, setRemarks] = useState(0);
  const onRemark: OnRemark = (about, moment) => { onDraft(addRemark(question, draft, about, moment)); setRemarks((count) => count + 1); };
  const onSet: OnSet = (key, direction) => onDraft(setDirection(question, draft, key, direction));
  const discussed = kind === "choose" || kind === "text";
  return (
    <div className="flex flex-col gap-2.5">
      <div>
        <h3 className={cn("font-medium leading-snug text-foreground [overflow-wrap:anywhere]", wide ? "text-lg" : "text-base")}>
          <Markdown raw={question.question} variant="inline" />
        </h3>
        {question.context && <Markdown raw={question.context} density="compact" className="mt-1 text-sm text-muted-foreground" />}
        {kind === "choose" && question.multiSelect && <div className="mt-1 text-xs text-muted-foreground">Choose any number</div>}
        {kind === "rank" && <div className="mt-1 text-xs text-muted-foreground">Drag into order, most important first</div>}
      </div>
      {question.preview && (
        <QuestionPreview
          preview={question.preview}
          label={question.question}
          maxHeight={wide ? 640 : 340}
          value={scale && { value, percent: ((value - scale.min) / (scale.max - scale.min)) * 100, text: formatScaleValue(scale, value) }}
          direction={directionOf(draft)}
          onDirect={discussed ? (direction) => onSet(undefined, direction) : undefined}
          onMoment={discussed ? (moment) => onRemark({}, moment) : undefined}
          onProblem={(message) => onProblem?.(index, undefined, message)}
        />
      )}
      {kind === "choose" && <Choose {...props} remarks={remarks} onRemark={onRemark} onSet={onSet} />}
      {kind === "rank" && <Rank {...props} />}
      {scale && <Scale {...props} />}
      {kind === "text" && (
        <AnswerText
          value={draft.text ?? ""}
          remarks={remarks}
          label={question.question}
          placeholder={question.placeholder ?? "Your answer"}
          rows={2}
          onChange={(text) => onDraft(setText(draft, [], text))}
          onDone={onDone}
          className="rounded-md border border-border px-3 py-2 focus:border-primary/60"
        />
      )}
    </div>
  );
}

/**
 * Asks a set of questions and collects the answers.
 *
 * In the chat it takes them one at a time: each gets the whole width, and picking an answer to a
 * plain choice moves on by itself. In the editor (`wide`) they are all on one page.
 */
export function QuestionForm({ questions, drafts, onDraft, onSubmit, onSkip, onProblem, wide = false, aside }: {
  questions: readonly QCardQuestion[];
  drafts: ReadonlyArray<QuestionAnswer | null>;
  onDraft: (index: number, draft: QuestionAnswer) => void;
  onSubmit: (answers: QuestionAnswer[]) => void;
  onSkip: () => void;
  onProblem?: OnProblem;
  wide?: boolean;
  /** Extra action shown beside Skip. */
  aside?: ReactNode;
}) {
  const formRef = useRef<HTMLDivElement>(null);
  const answers = questions.map((question, index) => draftAnswer(question, drafts[index]));
  const [step, setStep] = useState(() => Math.max(0, answers.findIndex((answer) => !answer)));
  const at = Math.min(step, questions.length - 1);
  const last = at === questions.length - 1;
  const complete = answers.every((answer) => answer !== null);
  const ready = wide ? complete : last ? complete : answers[at] !== null;

  const advance = () => {
    if (!ready) return;
    if (wide || last) onSubmit(answers as QuestionAnswer[]);
    else setStep(at + 1);
  };

  const draftAt = (index: number, draft: QuestionAnswer) => {
    const question = questions[index]!;
    const chosen = questionKind(question) === "choose" && !question.multiSelect && draft.keys.length === 1 && !draft.text;
    const first = drafts[index] == null;
    onDraft(index, draft);
    // Nothing left to do on this one. With pictures to compare, or on a second look, the user
    // may well be trying options out, so those wait to be told.
    if (!wide && !last && chosen && first && !question.options.some((option) => option.preview)) window.setTimeout(() => setStep(index + 1), 160);
  };

  // Number keys and Enter work without clicking in first, unless the user is typing somewhere.
  const keyRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  keyRef.current = (event) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
    const inside = formRef.current?.contains(event.target as Node) ?? false;
    if (!inside && document.activeElement !== document.body) return;
    const question = questions[at]!;
    const option = /^[1-9]$/.test(event.key) && !(wide && questions.length > 1) && questionKind(question) === "choose"
      ? question.options[Number(event.key) - 1] : undefined;
    if (option) {
      event.preventDefault();
      draftAt(at, toggleOption(question, currentDraft(question, drafts[at]), option.key));
    } else if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      advance();
    }
  };
  useEffect(() => {
    const listen = (event: KeyboardEvent) => keyRef.current(event);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);

  const body = (index: number) => (
    <QuestionBody
      key={index}
      index={index}
      question={questions[index]!}
      draft={currentDraft(questions[index]!, drafts[index])}
      onDraft={(draft) => draftAt(index, draft)}
      onProblem={onProblem}
      wide={wide}
      onDone={advance}
    />
  );
  const onRadioArrows = (event: ReactKeyboardEvent) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step || isTyping(event.target)) return;
    const buttons = [...(formRef.current?.querySelectorAll<HTMLButtonElement>("[role=radio],[role=checkbox]") ?? [])];
    const from = buttons.indexOf(event.target as HTMLButtonElement);
    if (from < 0) return;
    event.preventDefault();
    buttons[(from + step + buttons.length) % buttons.length]?.focus();
  };

  return (
    <div ref={formRef} className="question-form" onKeyDown={onRadioArrows}>
      {wide
        ? <div className="flex flex-col gap-10">{questions.map((_, index) => body(index))}</div>
        : <div key={at} className="step-in">{body(at)}</div>}
      <div className={cn("question-actions", wide && "question-actions-wide")}>
        {!wide && at > 0 && (
          <button type="button" className="icon-button size-7" title="Back" aria-label="Previous question" onClick={() => setStep(at - 1)}>
            <ChevronLeft className="size-4" />
          </button>
        )}
        {!wide && questions.length > 1 && <span className="text-xs tabular-nums text-muted-foreground">{at + 1} of {questions.length}</span>}
        <span className="flex-1" />
        {aside}
        <Button type="button" size="sm" variant="ghost" onClick={onSkip} title="Let the agent decide">Skip</Button>
        <Button type="button" size="sm" disabled={!ready} onClick={advance}>{wide || last ? "Answer" : "Next"}</Button>
      </div>
    </div>
  );
}
