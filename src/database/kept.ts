/* What is left of a call to an outside database wherever something is written down: the saved chat, the
   execution log, the transcript. The statement loses its values and the result loses its rows. */
import { statementShape } from "./statement-shape.js";

export const databaseTool = (name: string): boolean => name.startsWith("database_");

export const NOT_KEPT = "Rows from an outside database are not kept in saved chats. Run the query again if you need them.";

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;

export function keptInput(input: unknown): Fields {
  const { sql, params, ...rest } = fields(input) ?? {};
  return {
    ...rest,
    ...(sql === undefined ? {} : { sql: typeof sql === "string" ? statementShape(sql) : "?" }),
    ...(params === undefined ? {} : { params: Array.isArray(params) ? `${params.length} value${params.length === 1 ? "" : "s"}, not kept` : "not kept" }),
  };
}

export function keptResult(name: string, result: unknown): unknown {
  const value = fields(result);
  if (!value) return { ok: false, note: NOT_KEPT };
  if (value["ok"] !== true) {
    const code = typeof value["code"] === "string" ? value["code"] : "";
    return {
      ok: false, error: withoutValues(String(value["error"] ?? "It failed."), code), ...(code ? { code } : {}),
      ...(value["deferred"] === true ? { deferred: true } : {}),
    };
  }
  if (name !== "database_query") return value;
  const { rows: _rows, note: _note, ...rest } = value;
  return { ...rest, note: NOT_KEPT };
}

/** The same for a result that was stored as text, and may have been cut short. */
export function keptResultText(name: string, content: unknown): string {
  if (typeof content !== "string") return NOT_KEPT;
  let value: unknown;
  try { value = JSON.parse(content); } catch { return name === "database_query" ? NOT_KEPT : content; }
  return JSON.stringify(keptResult(name, value));
}

/** Postgres quotes the value that did not fit, and the text next to a mistake. */
export function withoutValues(message: string, code = ""): string {
  if (/^2[23]/.test(code)) return "A value did not fit.";
  return message.replace(/ at or near "[\s\S]*"/g, "");
}

export function summaryOf(name: string, result: unknown, ok: boolean): string {
  const value = fields(result) ?? {};
  if (!ok) return withoutValues(String(value["error"] ?? "Failed"), String(value["code"] ?? ""));
  if (name === "database_query") return `${Number(value["rowCount"] ?? 0)} rows from ${String(value["connection"] ?? "the database")}`;
  if (name === "database_list") return `${Array.isArray(value["connections"]) ? value["connections"].length : 0} connections`;
  return value["table"] ? `The columns of ${String(value["table"])}` : `${Array.isArray(value["tables"]) ? value["tables"].length : 0} tables in ${String(value["connection"] ?? "the database")}`;
}
