/* The question card: keeping the visual choices the user settled. */
import { describeAnswer, previewType, type QCardPreview, type QCardQuestion, type QuestionAnswer } from "../shared/questions.js";

/** A settled visual decision, shaped to match MemoryStore's on-disk UiPreferenceEntry. */
export interface UiPreferenceRecord {
  elementKey: string;
  elementType?: string;
  selection: { optionId?: string; optionLabel?: string; rationale?: string };
  technicalDetails?: { notes?: string[] };
}

function showsInterface(preview: QCardPreview | undefined): boolean {
  return !!preview && (!!preview.library || ["html", "script", "component", "image", "colors", "model", "audio", "video"].includes(previewType(preview)));
}

/** Slug fallback for a question with no `preferenceKey` — stable across identical wording, which
 *  is enough for the common case of the same question being asked again in a later session. */
export function uiPreferenceKeyFor(question: QCardQuestion): string {
  if (question.preferenceKey?.trim()) return question.preferenceKey.trim();
  return question.question.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "unnamed-choice";
}

/**
 * Build the preference record for one answered question, or null if this answer is not a visual
 * decision worth persisting.
 *
 * The trigger is that the question carried a preview of an interface: that is the harness's own
 * signal that it was about how something should look or behave. A diagram or a code sample
 * illustrates an architecture question, which has no business in a UI preference file.
 *
 * Capturing this here rather than asking the agent to call a "save preference" tool is deliberate.
 * MemoryStore has had `upsertUiPreference` and a fully-specified on-disk schema all along, and
 * ui-preferences.json was still `{"preferences": []}` after a session that made a dozen explicit
 * visual choices — because nothing ever called it. A step the agent has to remember, after the
 * user has already answered and the interesting moment has passed, is a step that does not happen.
 */
export function recordUiPreferenceFromAnswer(
  question: QCardQuestion,
  answer: QuestionAnswer,
  /** Names the chosen previews were kept under in the project's library. */
  kept: readonly string[] = [],
): UiPreferenceRecord | null {
  if (![question.preview, ...question.options.map((option) => option.preview)].some(showsInterface)) return null;
  if (answer.declined) return null;

  const chosen = question.options.filter((option) => answer.keys.includes(option.key));
  if (!chosen.length && answer.value === undefined && !answer.text) return null;

  const notes = chosen.map((o) => o.description).filter((d): d is string => !!d);
  if (kept.length) notes.unshift(`in the library as ${kept.join(", ")}`);
  return {
    elementKey: uiPreferenceKeyFor(question),
    elementType: "question_card",
    selection: {
      ...(chosen.length ? { optionId: answer.keys.join(",") } : {}),
      optionLabel: describeAnswer(question, answer),
      // The question text is the only durable record of *what* was being decided; without it a
      // bare option label ("Option B", "Compact") is unreadable months later.
      rationale: question.question,
    },
    ...(notes.length ? { technicalDetails: { notes } } : {}),
  };
}
