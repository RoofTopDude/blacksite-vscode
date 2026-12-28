/**
 * A form an agent asks the user to fill in (ACP and MCP both call it elicitation), as Blacksite's
 * question card, and the card's answers as the form's.
 */

import { elicitationFields, type ElicitationField } from "../shared/elicitation-fields.js";
import { MAX_OPTIONS, MAX_QUESTIONS, type QCardQuestion, type QuestionAnswer } from "../shared/questions.js";

export interface QuestionForm {
  questions: QCardQuestion[];
  /** What to send back for the card's answers, or undefined when the user answered none of it. */
  content(answers: readonly QuestionAnswer[]): Record<string, unknown> | undefined;
}

interface Entry { field: ElicitationField; /** The field for an answer in the user's own words. */ own?: string; question: QCardQuestion }

/** What Antigravity puts there when its question has no introduction. */
const SAYS_NOTHING = /^\s*(?:the agent has (?:a|\d+)|\d+) questions?\.?\s*$/i;
const RECOMMENDED = /^\s*[([]\s*recommended\s*[)\]]\s*|\s*[([]\s*recommended\s*[)\]]\s*$/i;

/** Undefined when a card cannot hold the form; the agent then asks in the chat instead. */
export function questionForm(message: string, schema: Record<string, unknown> | undefined): QuestionForm | undefined {
  const entries: Entry[] = [];
  for (const field of elicitationFields(schema)) {
    const last = entries.at(-1);
    // "q1" and then "q1_other": one question, and room to answer it differently.
    if (last && !last.own && field.kind === "text" && !field.required && field.name.startsWith(last.field.name) && /other$/i.test(field.name)) {
      last.own = field.name;
      continue;
    }
    entries.push({ field, question: asQuestion(field) });
  }
  if (!entries.length || entries.length > MAX_QUESTIONS || entries.some(({ question }) => question.options.length > MAX_OPTIONS)) return undefined;
  // One question carries the message; over several it is usually only a count of them.
  if (entries.length === 1 && message.trim() && !SAYS_NOTHING.test(message) && message.trim() !== entries[0]!.question.question) entries[0]!.question.context ??= message.trim();
  return {
    questions: entries.map(({ question }) => question),
    content: (answers) => {
      const content: Record<string, unknown> = {};
      entries.forEach(({ field, own }, index) => {
        const answer = answers[index];
        if (!answer || answer.declined) return;
        const value = fieldValue(field, answer);
        if (value !== undefined) content[field.name] = value;
        if (own && answer.text?.trim()) content[own] = answer.text;
      });
      return Object.keys(content).length ? content : undefined;
    },
  };
}

function asQuestion(field: ElicitationField): QCardQuestion {
  const asked = typeof field.schema["title"] === "string" && field.schema["title"].trim() ? field.schema["title"].trim() : field.title;
  const question: QCardQuestion = { question: asked, options: [], ...(field.description ? { context: field.description } : {}) };
  switch (field.kind) {
    case "choice": case "choices":
      question.options = field.choices.map(({ value, label }) => {
        const plain = label.replace(RECOMMENDED, "").trim();
        return { key: value, label: plain || label, ...(plain && plain !== label ? { recommended: true } : {}) };
      });
      if (field.kind === "choices") question.multiSelect = true;
      break;
    case "boolean":
      question.options = [{ key: "true", label: "Yes" }, { key: "false", label: "No" }];
      break;
    default:
      question.kind = "text";
  }
  return question;
}

function fieldValue(field: ElicitationField, answer: QuestionAnswer): unknown {
  switch (field.kind) {
    case "choice": return answer.keys[0];
    case "choices": return answer.keys.length ? answer.keys : undefined;
    case "boolean": return answer.keys.length ? answer.keys[0] === "true" : undefined;
    case "number": case "integer": {
      const value = Number(answer.text);
      return answer.text?.trim() && Number.isFinite(value) ? (field.kind === "integer" ? Math.round(value) : value) : undefined;
    }
    default: return answer.text?.trim() ? answer.text : undefined;
  }
}
