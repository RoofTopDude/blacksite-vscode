import { readAnswer, questionKind, type QCardQuestion, type QCardScale, type QuestionAnswer } from "../../../shared/questions";

/** Where a slider starts: the value the agent named, or the middle of the range on a step. */
export function startingValue(scale: QCardScale): number {
  if (scale.default !== undefined) return scale.default;
  const middle = scale.min + Math.round((scale.max - scale.min) / 2 / scale.step) * scale.step;
  return Math.min(scale.max, Number(middle.toFixed(6)));
}

/** What the form shows before the user touches it. A ranking and a scale always show a position,
 *  so what is on screen is already an answer; a choice or a written answer is not. */
export function currentDraft(question: QCardQuestion, draft: QuestionAnswer | null | undefined): QuestionAnswer {
  if (draft) return draft;
  const kind = questionKind(question);
  if (kind === "rank") return { keys: question.options.map((option) => option.key) };
  if (kind === "scale" && question.scale) return { keys: [], value: startingValue(question.scale) };
  return { keys: [] };
}

/** The answer as it stands, or null while the question still needs one. */
export function draftAnswer(question: QCardQuestion, draft: QuestionAnswer | null | undefined): QuestionAnswer | null {
  return readAnswer(question, currentDraft(question, draft));
}

/** Pick or unpick an option. In a single choice the pick replaces whatever was there, including
 *  something typed; in a multiple choice the two add up. */
export function toggleOption(question: QCardQuestion, draft: QuestionAnswer, key: string): QuestionAnswer {
  if (!question.multiSelect) return { keys: [key] };
  const keys = draft.keys.includes(key) ? draft.keys.filter((entry) => entry !== key) : [...draft.keys, key];
  return { ...draft, keys };
}

/** Move one entry of a ranking to another place. */
export function moveKey(keys: readonly string[], from: number, to: number): string[] {
  if (from === to || from < 0 || to < 0 || from >= keys.length || to >= keys.length) return [...keys];
  const next = [...keys];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}
