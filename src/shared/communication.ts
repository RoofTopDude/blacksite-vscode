/**
 * How literally words are meant, in both directions: how the agent takes the user's messages, and
 * how it writes back. Shared by the host, the plan reviewer and the settings page.
 */

export const READINGS = ["literal", "intent", "beyond"] as const;
export type Reading = (typeof READINGS)[number];
export const WRITINGS = ["literal", "balanced", "explained"] as const;
export type Writing = (typeof WRITINGS)[number];

export interface Communication { reading: Reading; writing: Writing }

export function normalizeCommunication(value: unknown): Communication {
  const { reading, writing } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    reading: READINGS.includes(reading as Reading) ? reading as Reading : "intent",
    writing: WRITINGS.includes(writing as Writing) ? writing as Writing : "balanced",
  };
}

const READING_PROMPT: Readonly<Record<Reading, string>> = {
  literal: "Take the user's messages at their word. Do what they say and nothing they did not ask for. Where the wording leaves something open that matters, ask, or take the narrowest reading and say which one you took. Offer further ideas in a sentence at most, and do not act on them.",
  intent: "",
  beyond: "Take the user's messages as a starting point rather than the full specification. Work out what they are after, including what they would expect but did not spell out, and cover that too. Go a step further where it plainly serves their goal, and say what you added and why, so they can take it out. This widens what you consider, not what you may do without asking.",
};

const WRITING_PROMPT: Readonly<Record<Writing, string>> = {
  literal: "Write to the user literally: say exactly what you did, what you found and what you do not know. No figures of speech, no hints, no softened wording. When something failed or you need a decision, say so outright, in the first sentence.",
  balanced: "",
  explained: "Write to the user with the meaning included: what a result means for them, why it matters and what you would do next, in everyday words. Explain a term or a tradeoff the first time it matters.",
};

/** Empty when both are left as they come. */
export function communicationPrompt({ reading, writing }: Communication): string {
  const lines = [READING_PROMPT[reading], WRITING_PROMPT[writing]].filter(Boolean);
  return lines.length ? `# How the user wants messages taken and written\nThe user chose this in the settings. It applies to every request.\n${lines.map((line) => `- ${line}`).join("\n")}` : "";
}
