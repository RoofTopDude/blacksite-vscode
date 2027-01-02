import type { TaskPlan } from "../planning-store.js";

/** The plan as its reader needs it: what it says, without ids, dates and progress. */
export function planText(plan: TaskPlan): string {
  const lines = [`# ${plan.title}`, plan.summary ?? ""];
  const blocks = (list: TaskPlan["blocks"]): string[] => list.map((block) => `${block.label || block.kind.replace(/_/g, " ")}: ${block.body}`);
  lines.push(...blocks(plan.blocks));
  for (const phase of plan.phases) {
    lines.push("", `## ${phase.title}`);
    for (const [name, text] of [["Objective", phase.objective], ["Why", phase.rationale], ["Risks", phase.risks], ["Done when", phase.acceptanceCriteria?.join("; ")], ["For the user to judge", phase.userChecks?.join("; ")], ["Files", phase.files?.join(", ")]] as const) if (text) lines.push(`${name}: ${text}`);
    for (const step of phase.steps) lines.push(`- ${step.title}${step.detail ? `: ${step.detail}` : ""}${step.acceptanceCriteria ? ` (done when: ${step.acceptanceCriteria})` : ""}`);
    lines.push(...blocks(phase.blocks));
  }
  for (const doc of [...plan.docs, ...plan.phases.flatMap((phase) => phase.docs)]) lines.push(`Document: ${doc.title} (${doc.updatedAt})`);
  return lines.filter((line, index) => line || index > 1).join("\n");
}
