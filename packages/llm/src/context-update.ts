/*
  The attached workspace block on a route that keeps every copy it is sent. A ChatGPT conversation
  lives in one thread, so re-sending the whole block because one line of it changed leaves the old
  copy behind and pays for both. This writes a block holding only what changed.
*/

/** One named part of the attached context. `text` opens with the heading the model sees. */
export interface ContextSection {
  key: string;
  text: string;
}

const heading = (text: string): string => {
  const line = text.split("\n").find((entry) => entry.trim())?.trim() ?? "";
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
};

/** The parts of `next` that differ from `sent`, as one block; undefined when nothing differs. */
export function contextUpdate(sent: readonly ContextSection[], next: readonly ContextSection[]): string | undefined {
  const before = new Map(sent.map((section) => [section.key, section.text]));
  const after = new Set(next.map((section) => section.key));
  const changed = next.filter((section) => before.get(section.key) !== section.text);
  const removed = sent.filter((section) => !after.has(section.key));
  if (!changed.length && !removed.length) return undefined;
  return [
    "<blacksite-context>",
    "Attached automatically by Blacksite. The user did not write this and it is not part of their message: their message is everything before this block, and it is complete. This is an update to the block sent earlier in the conversation. Each part below replaces the earlier part under the same heading; every part not mentioned here is unchanged and still applies.",
    ...changed.flatMap((section) => ["", section.text]),
    ...(removed.length ? ["", "No longer applies, disregard the earlier copy:", ...removed.map((section) => `  ${heading(section.text)}`)] : []),
    "</blacksite-context>",
  ].join("\n");
}
