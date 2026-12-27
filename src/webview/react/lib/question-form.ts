import type { PreviewDirection } from "../../../shared/preview-direction";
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
  // A remark made beside a pick is about what was shown, and outlives changing the pick.
  if (!question.multiSelect) return { keys: [key], ...(draft.keys.length && draft.text ? { text: draft.text } : {}), ...(draft.directions ? { directions: draft.directions } : {}) };
  const keys = draft.keys.includes(key) ? draft.keys.filter((entry) => entry !== key) : [...draft.keys, key];
  return { ...draft, keys };
}

/** Begin a remark about one moment of something shown. Remarking on an option when nothing is chosen
 *  chooses it: that is the one being talked about. */
export function addRemark(question: QCardQuestion, draft: QuestionAnswer, about: { key?: string; label?: string }, moment: string): QuestionAnswer {
  const keys = !draft.keys.length && !draft.text && about.key && questionKind(question) === "choose" ? [about.key] : draft.keys;
  const text = `${draft.text ? `${draft.text.trimEnd()}\n` : ""}${about.label ? `${about.label} at ` : "At "}${moment}: `;
  return { ...draft, keys, text };
}

/** What the user has set by hand on an option's preview, or without a key on the question's own. */
export function directionOf(draft: QuestionAnswer, key?: string): PreviewDirection | undefined {
  return draft.directions?.find((set) => set.key === key)?.direction;
}

/** Record it. Setting up an option when nothing is chosen chooses it, as a remark on one does. */
export function setDirection(question: QCardQuestion, draft: QuestionAnswer, key: string | undefined, direction: PreviewDirection | undefined): QuestionAnswer {
  const { directions: before, ...rest } = draft;
  const others = (before ?? []).filter((set) => set.key !== key);
  const directions = direction ? [...others, { ...(key === undefined ? {} : { key }), direction }] : others;
  const keys = direction && !draft.keys.length && !draft.text && key !== undefined && questionKind(question) === "choose" ? [key] : draft.keys;
  return { ...rest, keys, ...(directions.length ? { directions } : {}) };
}

/** Put the user's own words into an answer, leaving what else they did. */
export function setText({ text: _text, ...rest }: QuestionAnswer, keys: string[], text: string): QuestionAnswer {
  return { ...rest, keys, ...(text ? { text } : {}) };
}

/** Move one entry of a ranking to another place. */
export function moveKey(keys: readonly string[], from: number, to: number): string[] {
  if (from === to || from < 0 || to < 0 || from >= keys.length || to >= keys.length) return [...keys];
  const next = [...keys];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}
