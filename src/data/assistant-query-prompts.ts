// Reads a model's answer when it was asked to draft a query (src/database/draft-prompt.ts).

export interface ParsedAssistantResponse {
  explanation: string;
  sql: string | null;
}

/** Extract the assistant's JSON answer, tolerating stray prose or code fences. */
export function parseAssistantResponse(raw: string): ParsedAssistantResponse {
  const trimmed = raw.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return { explanation: trimmed.slice(0, 600), sql: null };
  }
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as { explanation?: unknown; sql?: unknown };
    const explanation = typeof parsed.explanation === "string" ? parsed.explanation.trim() : "";
    const sqlRaw = typeof parsed.sql === "string" ? parsed.sql.trim() : "";
    const sql = sqlRaw.replace(/;+\s*$/, "") || null;
    return { explanation: explanation || "Proposed query:", sql };
  } catch {
    return { explanation: trimmed.slice(0, 600), sql: null };
  }
}
