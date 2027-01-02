/* Which statements are reads, decided by Postgres's own parser.
 *
 * This is not what keeps a database safe: a SELECT can call a function that writes, and no parser can
 * see that. The login's permissions and the read-only transaction do that job (pg-session.ts). This
 * gives a clear answer early instead of a puzzling one from the server. */
import { loadModule, parse } from "libpg-query";
import { DatabaseError } from "./types.js";

const MAX_LENGTH = 200_000;

type Node = Record<string, unknown>;

const NAMES: Record<string, string> = {
  InsertStmt: "INSERT", UpdateStmt: "UPDATE", DeleteStmt: "DELETE", MergeStmt: "MERGE", CopyStmt: "COPY",
  TransactionStmt: "a transaction command", VariableSetStmt: "SET", DoStmt: "DO", CallStmt: "CALL",
  CreateStmt: "CREATE TABLE", DropStmt: "DROP", AlterTableStmt: "ALTER TABLE", TruncateStmt: "TRUNCATE",
  GrantStmt: "GRANT", CreateTableAsStmt: "CREATE TABLE AS", PrepareStmt: "PREPARE", ExecuteStmt: "EXECUTE",
  LockStmt: "LOCK", VacuumStmt: "VACUUM", NotifyStmt: "NOTIFY", ListenStmt: "LISTEN",
};

const refuse = (message: string, position?: number): never => {
  throw new DatabaseError({ kind: "statement", message, ...(position ? { position } : {}) });
};

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null;

/** Anything inside a read that would change something: a write in a WITH, SELECT INTO, or row locks. */
function findWrite(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) { const found = findWrite(item); if (found) return found; }
    return undefined;
  }
  if (!isNode(value)) return undefined;
  for (const [key, child] of Object.entries(value)) {
    if (key === "intoClause") return "SELECT INTO";
    if (key === "lockingClause") return "SELECT … FOR UPDATE";
    if (key === "InsertStmt" || key === "UpdateStmt" || key === "DeleteStmt" || key === "MergeStmt") return NAMES[key];
    const found = findWrite(child);
    if (found) return found;
  }
  return undefined;
}

export async function assertRead(sql: string): Promise<void> {
  if (!sql.trim()) refuse("There is no statement to run.");
  if (sql.length > MAX_LENGTH) refuse("This statement is too long to run here.");
  // The server reads up to a zero byte and the parser here may not.
  if (sql.includes("\0")) refuse("This statement contains a character Postgres cannot read.");
  await loadModule();
  let statements: Node[];
  try {
    statements = ((await parse(sql)) as { stmts?: { stmt?: Node }[] }).stmts?.map((entry) => entry.stmt ?? {}) ?? [];
  } catch (error) {
    const at = (error as { sqlDetails?: { cursorPosition?: number } }).sqlDetails?.cursorPosition;
    return refuse(error instanceof Error ? error.message : String(error), at === undefined ? undefined : at + 1);
  }
  if (!statements.length) refuse("There is no statement to run.");
  if (statements.length > 1) refuse("Run one statement at a time. This has more than one.");
  let [kind, body] = Object.entries(statements[0]!)[0] ?? ["", undefined];
  if (kind === "ExplainStmt") [kind, body] = Object.entries((body as { query?: Node }).query ?? {})[0] ?? ["", undefined];
  if (kind !== "SelectStmt" && kind !== "VariableShowStmt") {
    refuse(`Only reading is allowed here, and this is ${NAMES[kind] ?? "not a SELECT"}.`);
  }
  const write = findWrite(body);
  if (write) refuse(`Only reading is allowed here, and this contains ${write}.`);
}
