/* What ran on a connection from this project: who, when, the statement without its values, and how it
   went. Never what came back. */
import * as fs from "node:fs";
import * as path from "node:path";
import { statementShape } from "./statement-shape.js";
import type { Failure } from "./types.js";

export interface ActivityEntry {
  at: number;
  who: "you" | "agent";
  /** The statement with its values taken out, or what was opened. */
  what: string;
  /** False for something that is not SQL, such as opening a table. */
  sql: boolean;
  chat?: string;
  rows?: number;
  ms?: number;
  /** Set when it did not run. */
  problem?: string;
  refused?: boolean;
  approved?: string;
}

const KEPT = 500;

/** Why it failed, without the value that Postgres quotes when one does not fit. */
export function problemText(failure: Failure): string {
  if (failure.code && /^2[23]/.test(failure.code)) return "A value did not fit.";
  return (failure.kind === "permission" ? failure.detail : undefined) ?? failure.message;
}

export class ActivityLog {
  private readonly _entries = new Map<string, ActivityEntry[]>();
  constructor(private readonly _directory: string) {}

  list(id: string): ActivityEntry[] {
    let entries = this._entries.get(id);
    if (!entries) {
      entries = this._read(id);
      this._entries.set(id, entries);
    }
    return entries;
  }

  add(id: string, entry: Omit<ActivityEntry, "at" | "what" | "sql"> & { sql?: string; opened?: string }): void {
    const { sql, opened, ...rest } = entry;
    const added: ActivityEntry = { at: Date.now(), what: sql === undefined ? opened ?? "" : statementShape(sql, 600), sql: sql !== undefined, ...rest };
    const entries = this.list(id);
    entries.push(added);
    try {
      fs.mkdirSync(this._directory, { recursive: true });
      if (entries.length > KEPT * 1.5) {
        entries.splice(0, entries.length - KEPT);
        fs.writeFileSync(this._file(id), entries.map((line) => `${JSON.stringify(line)}\n`).join(""));
      } else fs.appendFileSync(this._file(id), `${JSON.stringify(added)}\n`);
    } catch { /* A list of what ran is not worth failing a query for. */ }
  }

  forget(id: string): void {
    this._entries.delete(id);
    try { fs.rmSync(this._file(id), { force: true }); } catch { /* As above. */ }
  }

  private _file(id: string): string { return path.join(this._directory, `${id.replace(/[^\w-]/g, "")}.jsonl`); }
  private _read(id: string): ActivityEntry[] {
    let text: string;
    try { text = fs.readFileSync(this._file(id), "utf8"); } catch { return []; }
    return text.split("\n").flatMap((line) => { try { return line ? [JSON.parse(line) as ActivityEntry] : []; } catch { return []; } }).slice(-KEPT);
  }
}
