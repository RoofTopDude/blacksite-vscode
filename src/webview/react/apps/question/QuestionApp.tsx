import { useEffect, useMemo, useState } from "react";
import { onMessage, post } from "@/lib/bridge";
import { PreviewHostContext, type PreviewHost } from "@/components/question/preview-host";
import { PreviewOverlay } from "@/components/question/PreviewOverlay";
import { QuestionForm } from "@/components/question/QuestionForm";
import type { QCardPreview, QCardQuestion, QuestionAnswer } from "../../../../shared/questions";

interface Asked { questions: QCardQuestion[]; projectCss: string }

/** A waiting question, given an editor's worth of room. */
export function QuestionApp() {
  const [asked, setAsked] = useState<Asked | null>(null);
  const [drafts, setDrafts] = useState<Array<QuestionAnswer | null>>([]);
  const [expanded, setExpanded] = useState<{ label: string; preview: QCardPreview } | null>(null);

  useEffect(() => {
    const stop = onMessage((message) => {
      if (message.type !== "question_state" || !Array.isArray(message.questions)) return;
      const questions = message.questions as QCardQuestion[];
      const begun = Array.isArray(message.drafts) ? message.drafts as Array<QuestionAnswer | null> : [];
      setAsked({ questions, projectCss: String(message.projectCss ?? "") });
      setDrafts(questions.map((_, index) => begun[index] ?? null));
    });
    post({ type: "question_ready" });
    return stop;
  }, []);

  const host = useMemo<PreviewHost>(() => ({
    projectCss: asked?.projectCss ?? "",
    expand: (label, preview) => setExpanded({ label, preview }),
    openFile: (path) => post({ type: "open_file", path }),
  }), [asked?.projectCss]);

  if (!asked) return null;
  const submit = (answers: QuestionAnswer[]) => post({ type: "question_submit", answers });
  return (
    <PreviewHostContext.Provider value={host}>
      <main className="mx-auto w-full max-w-[1440px] flex-1 overflow-y-auto px-[clamp(16px,4vw,48px)] pt-8">
        <QuestionForm
          wide
          questions={asked.questions}
          drafts={drafts}
          onDraft={(index, draft) => setDrafts((current) => current.map((entry, at) => (at === index ? draft : entry)))}
          onSubmit={submit}
          onSkip={() => submit(asked.questions.map(() => ({ keys: [], declined: true })))}
          onProblem={(questionIndex, optionKey, message) => post({ type: "question_preview_problem", questionIndex, ...(optionKey ? { optionKey } : {}), message })}
        />
      </main>
      {expanded && <PreviewOverlay label={expanded.label} preview={expanded.preview} onClose={() => setExpanded(null)} />}
    </PreviewHostContext.Provider>
  );
}
