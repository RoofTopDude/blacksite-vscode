import { useMemo, useState } from "react";
import { Check, Columns2 } from "lucide-react";
import { actions, useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { countLabel } from "@/lib/format";
import type { QuestionCard as QCardModel, QuestionItem } from "@/lib/chat-model";
import { PreviewHostContext, type PreviewHost } from "@/components/question/preview-host";
import { QuestionForm } from "@/components/question/QuestionForm";
import { Unfold } from "@/components/ui/unfold";
import { describeAnswer } from "../../../../shared/questions";
import { ActivityLine } from "./Work";

/** A question waiting in the chat, connected to the conversation it belongs to. */
export function QuestionSetBody({ turnId, toolCallId, items }: { turnId: string; toolCallId: string; items: QuestionItem[] }) {
  const { previewProjectCss } = useStore();
  const host = useMemo<PreviewHost>(() => ({
    projectCss: previewProjectCss ?? "",
    expand: actions.openPreviewModal,
    openFile: actions.openFile,
  }), [previewProjectCss]);
  const questions = items.map((item) => item.question);
  const pictures = questions.flatMap((question) => question.options).filter((option) => option.preview && !option.preview.problem).length;
  return (
    <PreviewHostContext.Provider value={host}>
      <QuestionForm
        key={toolCallId}
        questions={questions}
        drafts={items.map((item) => item.answer ?? item.draft)}
        onDraft={(index, draft) => actions.setQuestionDraft(turnId, toolCallId, index, draft)}
        onSubmit={(answers) => actions.submitQuestionCard(turnId, toolCallId, answers)}
        onSkip={() => actions.declineQuestionCard(turnId, toolCallId)}
        onProblem={(index, optionKey, message) => actions.reportPreviewProblem(toolCallId, index, optionKey, message)}
        aside={pictures > 1 && (
          <button
            type="button"
            className="icon-button size-7"
            title="Compare side by side in the editor"
            aria-label="Compare side by side in the editor"
            onClick={() => actions.openQuestionComparison(toolCallId, items.map((item) => item.draft))}
          >
            <Columns2 className="size-3.5" />
          </button>
        )}
      />
    </PreviewHostContext.Provider>
  );
}

/** What was asked and what was said, with the road not taken as one muted line. */
function Settled({ item }: { item: QuestionItem }) {
  const { question, answer } = item;
  const others = question.options.filter((option) => !answer?.keys.includes(option.key));
  const chosen = question.options.filter((option) => answer?.keys.includes(option.key));
  return (
    <div className="flex flex-col gap-1">
      <div className="text-xs leading-snug text-muted-foreground">{question.question}</div>
      <div className="flex items-start gap-1.5 text-sm leading-snug text-foreground">
        {answer && !answer.declined && <Check className="mt-0.5 size-3 shrink-0 text-muted-foreground" />}
        <span className={cn("min-w-0 [overflow-wrap:anywhere]", (!answer || answer.declined) && "text-muted-foreground")}>
          {answer ? (answer.declined ? "Left to the agent" : describeAnswer(question, answer)) : "Never answered"}
        </span>
      </div>
      {chosen.length === 1 && chosen[0]!.description && <div className="pl-[18px] text-xs leading-snug text-muted-foreground">{chosen[0]!.description}</div>}
      {others.length > 0 && chosen.length < question.options.length && (
        <div className="truncate pl-[18px] text-xs text-muted-foreground/70" title={others.map((option) => option.label).join(", ")}>
          {chosen.length ? "Instead of " : "Offered "}{others.map((option) => option.label).join(", ")}
        </div>
      )}
    </div>
  );
}

/**
 * A question once it is over: one line in the transcript saying what was decided, opening to show
 * what it was decided against. It is a record, so it has none of the form's controls.
 */
export function QuestionCard({ card }: { turnId: string; card: QCardModel }) {
  const [open, setOpen] = useState(false);
  const { items, expiredReason } = card;
  const single = items.length === 1 ? items[0]! : null;
  const skipped = items.every((item) => item.answer?.declined);
  const outcome = expiredReason
    ? "Not answered"
    : skipped ? "Left to the agent"
      : single ? describeAnswer(single.question, single.answer!) : countLabel(items.length, "answer");
  const asked = items.map((item) => item.question.question).join(" · ");
  return (
    <div id={`tool-${card.toolCallId}`} className="fade-in">
      <ActivityLine open={open} onToggle={() => setOpen((value) => !value)} title={asked}>
        <span className="min-w-0 truncate">{asked}</span>
        <span className={cn("ml-auto max-w-[60%] shrink-0 truncate pl-2 font-medium", expiredReason || skipped ? "text-muted-foreground" : "text-foreground")}>{outcome}</span>
      </ActivityLine>
      <Unfold open={open} className="activity-body flex flex-col gap-3">
        {expiredReason && <div className="text-xs leading-snug text-muted-foreground">{expiredReason}</div>}
        {items.map((item, index) => <Settled key={index} item={item} />)}
      </Unfold>
    </div>
  );
}
