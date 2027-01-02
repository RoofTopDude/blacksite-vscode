/* When a phase is done: what the agent has to have measured, and what only the user can judge.
 *
 * "The creature is frightening" and "a session lasts ten minutes" used to stand in one list. The agent
 * can time a session and cannot be frightened, so the first kept its phase open for ever without
 * anybody being asked, and the second was ticked without being timed. They are kept apart here. A phase
 * does not finish until each of the agent's own criteria has a result, and the user's are questions
 * that are put to them once there is something to look at. */
import type { TaskPlanPhase } from "../planning-store.js";

export interface CriterionResult {
  /** The criterion or question, word for word. One that is rewritten has no result any more. */
  criterion: string;
  met: boolean;
  /** What was measured and what came out, or what the user said. */
  evidence: string;
  by: "agent" | "user";
  at: string;
}

type Judged = Pick<TaskPlanPhase, "acceptanceCriteria" | "userChecks" | "criteriaResults">;

const plain = (value: string): string => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const resultFor = (phase: Judged, criterion: string): CriterionResult | undefined => phase.criteriaResults?.find((result) => result.criterion === criterion);

/** The agent's own criteria that have no result yet, or a bad one. */
export function openCriteria(phase: Judged): { unmeasured: string[]; unmet: CriterionResult[] } {
  const results = (phase.acceptanceCriteria ?? []).map((criterion) => ({ criterion, result: resultFor(phase, criterion) }));
  return {
    unmeasured: results.filter(({ result }) => !result).map(({ criterion }) => criterion),
    unmet: results.flatMap(({ result }) => (result && !result.met ? [result] : [])),
  };
}

/** What the user has still to say about a phase whose work is finished. */
export function awaitingUser(phase: Judged & Pick<TaskPlanPhase, "status">): string[] {
  return phase.status === "completed" ? (phase.userChecks ?? []).filter((question) => !resultFor(phase, question)) : [];
}

/** The criterion somebody means: its number in the list, its words, or most of them. */
function named(list: readonly string[], reference: unknown): string | undefined {
  const text = String(reference ?? "").trim();
  if (/^\d+$/.test(text)) return list[Number(text) - 1];
  const wanted = plain(text);
  if (!wanted) return undefined;
  return list.find((entry) => plain(entry) === wanted) ?? (wanted.length >= 12 ? list.find((entry) => plain(entry).includes(wanted) || wanted.includes(plain(entry))) : undefined);
}

function keep(phase: Judged, result: CriterionResult): void {
  phase.criteriaResults = [...(phase.criteriaResults ?? []).filter((entry) => entry.criterion !== result.criterion), result];
}

/** Results the agent reports. Says what is wrong with them, if anything is. */
export function recordResults(phase: Judged & Pick<TaskPlanPhase, "id">, given: unknown, at: string): string | undefined {
  if (!Array.isArray(given)) return undefined;
  for (const entry of given) {
    const { criterion, met, evidence } = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const own = named(phase.acceptanceCriteria ?? [], criterion);
    const asked = own ? undefined : named(phase.userChecks ?? [], criterion);
    const found = own ?? asked;
    if (!found) return `"${String(criterion ?? "")}" is not one of the criteria of ${phase.id}. They are: ${[...(phase.acceptanceCriteria ?? []), ...(phase.userChecks ?? [])].map((text, index) => `${index + 1}. ${text}`).join(" ") || "none"}`;
    const said = typeof evidence === "string" ? evidence.trim().slice(0, 500) : "";
    if (said.length < 4) return `Say in \`evidence\` ${asked ? "what the user answered" : "what you measured and what came out"} for "${found}".`;
    keep(phase, { criterion: found, met: met !== false, evidence: said, by: asked ? "user" : "agent", at });
  }
  return undefined;
}

/** What the user answered on a question card, where it was one of the phase's questions. */
export function recordAnswer(phase: Judged, question: string, answer: string, at: string): boolean {
  const found = named(phase.userChecks ?? [], question);
  if (!found || /^\d+$/.test(question.trim())) return false;
  keep(phase, { criterion: found, met: true, evidence: answer.slice(0, 500), by: "user", at });
  return true;
}

export const isUserCheck = (phase: Judged, question: string): boolean => !/^\d+$/.test(question.trim()) && named(phase.userChecks ?? [], question) !== undefined;

/** Why this phase cannot be called finished yet. */
export function whyNotFinished(phase: Judged & Pick<TaskPlanPhase, "id" | "title">): string | undefined {
  const { unmeasured, unmet } = openCriteria(phase);
  if (!unmeasured.length && !unmet.length) return undefined;
  const numbered = (text: string): string => `${(phase.acceptanceCriteria ?? []).indexOf(text) + 1}. ${text}`;
  return [
    `This would finish ${phase.id} ("${phase.title}"), and not all of its criteria hold, so nothing was saved.`,
    ...(unmeasured.length ? [`No result yet for: ${unmeasured.map(numbered).join(" ")}`] : []),
    ...(unmet.length ? [`Not met: ${unmet.map((result) => `${numbered(result.criterion)} (${result.evidence})`).join(" ")}`] : []),
    "Measure each one (run it, time it, count it, look at it) and send the same update again with `criteriaResults`: [{\"criterion\":\"1\",\"met\":true,\"evidence\":\"three runs: 612, 640 and 655 s\"}].",
    "If one is a matter of taste or feeling that only the user can judge, move it to `phaseUserChecks` as a question to them. If one cannot be met, leave the step open or blocked and say why.",
  ].join("\n");
}
