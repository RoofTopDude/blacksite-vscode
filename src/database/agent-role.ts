/* The agent's own login: what it may read, the SQL that makes it so, and the check that it is so.
 *
 * The role is the boundary. Access is always given column by column, so a column added to a table later
 * stays hidden until somebody ticks it, and there is nothing in the harness to get around. */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import type { Cell, ReadResult, Statement } from "./types.js";
import { quote, quoteTable } from "./rows.js";

export interface TableAccess { schema: string; name: string; columns: string[] }

export interface RoleCheck {
  user: string;
  /** Reasons this login cannot be the agent's. */
  refused: string[];
  /** Things worth knowing that do not rule it out. */
  warnings: string[];
  readable: number;
  tables: number;
}

/** Columns that start unticked. */
export function looksPrivate(column: string): boolean {
  const words = column.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  return /(?:^|_)(?:pass(?:word|wd|code|phrase)?|pwd|secret|token|api_?key|private_?key|salt|hash|digest|credentials?|otp|totp|mfa|recovery|session|cookie|e_?mail|phone|mobile|ssn|social_security|tax_?id|passport|national_id|dob|birth(?:day|date)?|date_of_birth|address|street|postal|postcode|zip|iban|account_number|routing|card|cvv|cvc|ip|ip_address|latitude|longitude)(?:_|$|\d)/.test(words)
    || /(?:password|secret|token|apikey|privatekey|encrypted)/.test(words.replace(/_/g, ""));
}

export const newRoleName = (): string => `blacksite_agent_${randomBytes(4).toString("hex")}`;
export const newPassword = (): string => randomBytes(24).toString("base64url");

/** The password as Postgres stores it, so the password itself is in neither the SQL nor the server's log. */
export function scramVerifier(password: string, salt = randomBytes(16), iterations = 4096): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const sign = (text: string): Buffer => createHmac("sha256", salted).update(text).digest();
  const stored = createHash("sha256").update(sign("Client Key")).digest("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored}:${sign("Server Key").toString("base64")}`;
}

const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`;

// ── What is there now ───────────────────────────────────────────────────────────────────────

export interface RoleState {
  exists: boolean;
  canConnect: boolean;
  database: string;
  currentUser: string;
  canCreateRoles: boolean;
  /** Where the role has been given something, in this database. */
  granted: { schema: string; name: string }[];
  /** Schemas it cannot look into yet. */
  closedSchemas: string[];
  /** Row security policies Blacksite made for it. */
  policies: { schema: string; name: string }[];
}

const POLICY = "blacksite_agent_reads";

export const roleStateStatements = (role: string): Statement[] => [
  {
    sql: `select exists (select 1 from pg_roles where rolname = $1), has_database_privilege('public', current_database(), 'CONNECT'), current_database()::text, current_user::text,
      (select rolsuper or rolcreaterole from pg_roles where rolname = current_user)`,
    params: [role],
  },
  {
    sql: `select distinct n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace, pg_roles r
      where r.rolname = $1 and (
        exists (select 1 from aclexplode(c.relacl) g where g.grantee = r.oid)
        or exists (select 1 from pg_attribute a, aclexplode(a.attacl) g where a.attrelid = c.oid and a.attacl is not null and g.grantee = r.oid))`,
    params: [role],
  },
  { sql: "select nspname from pg_namespace where nspname !~ '^pg_' and not has_schema_privilege('public', oid, 'USAGE')" },
  { sql: `select schemaname, tablename from pg_policies where policyname = '${POLICY}' and $1::text::name = any(roles)`, params: [role] },
];

export function readRoleState(results: readonly ReadResult[]): RoleState {
  const [about, granted, closed, policies] = results;
  const [exists, canConnect, database, currentUser, canCreateRoles] = about!.rows[0] as [boolean, boolean, string, string, boolean];
  const pairs = (rows: Cell[][]): { schema: string; name: string }[] => rows.map((cells) => ({ schema: String(cells[0]), name: String(cells[1]) }));
  return { exists, canConnect, database, currentUser, canCreateRoles: canCreateRoles === true, granted: pairs(granted!.rows), closedSchemas: closed!.rows.map((cells) => String(cells[0])), policies: pairs(policies!.rows) };
}

// ── The SQL ─────────────────────────────────────────────────────────────────────────────────

export interface RolePlan {
  role: string;
  access: TableAccess[];
  /** Tables with row security where the role may see every row. */
  everyRow: { schema: string; name: string }[];
  /** What goes after PASSWORD, when the role is new or its password changes. */
  password?: string;
}

/** Replaces whatever the role could read with exactly this. */
export function accessStatements(plan: RolePlan, state: Pick<RoleState, "exists" | "canConnect" | "database" | "granted" | "closedSchemas" | "policies">): Statement[] {
  const role = quote(plan.role);
  const statements: string[] = [];
  if (!state.exists) {
    statements.push(
      `create role ${role} login connection limit 10 password ${literal(plan.password ?? "")}`,
      `alter role ${role} set default_transaction_read_only = on`,
      `comment on role ${role} is 'Made by Blacksite for its agent. Reads only what was ticked there.'`,
    );
    if (!state.canConnect) statements.push(`grant connect on database ${quote(state.database)} to ${role}`);
  } else if (plan.password) statements.push(`alter role ${role} password ${literal(plan.password)}`);
  for (const table of state.policies) statements.push(`drop policy ${quote(POLICY)} on ${quoteTable(table)}`);
  for (const table of state.granted) statements.push(`revoke all on ${quoteTable(table)} from ${role}`);
  const wanted = plan.access.filter((table) => table.columns.length);
  for (const schema of new Set(wanted.map((table) => table.schema))) {
    if (state.closedSchemas.includes(schema)) statements.push(`grant usage on schema ${quote(schema)} to ${role}`);
  }
  for (const table of wanted) statements.push(`grant select (${table.columns.map(quote).join(", ")}) on ${quoteTable(table)} to ${role}`);
  for (const table of plan.everyRow) {
    if (wanted.some((entry) => entry.schema === table.schema && entry.name === table.name)) statements.push(`create policy ${quote(POLICY)} on ${quoteTable(table)} for select to ${role} using (true)`);
  }
  return statements.map((sql) => ({ sql }));
}

export function removeStatements(role: string): Statement[] {
  const name = quote(role);
  // Taking back what it was given needs membership, which making a role does not always include.
  return [{ sql: `grant ${name} to current_user` }, { sql: `drop owned by ${name}` }, { sql: `drop role ${name}` }];
}

/** The same SQL for a person to read or to run themselves. */
export const asScript = (statements: readonly Statement[], password?: { sent: string; shown: string }): string =>
  ["begin;", ...statements.map(({ sql }) => `${password ? sql.replace(literal(password.sent), literal(password.shown)) : sql};`), "commit;"].join("\n");

// ── The check, as the agent ─────────────────────────────────────────────────────────────────

/** Every role this login can become. `set_config('role', …)` is an ordinary SELECT, so what those may
 *  do counts as well. */
const ROLES = "me as (select oid, rolname, rolsuper, rolcreaterole, rolbypassrls, rolreplication, rolcreatedb from pg_roles where pg_has_role(current_user, oid, 'MEMBER'))";
const THEIRS = "c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp)' and not c.relispartition";

export const checkStatements = (): Statement[] => [
  {
    sql: `with ${ROLES} select current_user::text, bool_or(rolsuper), bool_or(rolcreaterole), bool_or(rolbypassrls), bool_or(rolreplication),
      (select string_agg(rolname, ', ') from me where rolname in ('pg_read_server_files', 'pg_write_server_files', 'pg_execute_server_program')),
      (select string_agg(rolname, ', ') from me where rolname in ('pg_write_all_data', 'pg_maintain', 'pg_signal_backend', 'pg_create_subscription'))
      from me`,
  },
  {
    sql: `with ${ROLES}, t as (select c.oid, n.nspname || '.' || c.relname as name, c.relowner, c.relrowsecurity, n.oid as schema from pg_class c join pg_namespace n on n.oid = c.relnamespace where ${THEIRS})
      select count(*)::int, count(*) filter (where has_schema_privilege(schema, 'USAGE') and has_any_column_privilege(oid, 'SELECT'))::int,
      (select json_agg(name)::text from (select name from t where exists (select 1 from me where has_table_privilege(me.oid, t.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') or has_any_column_privilege(me.oid, t.oid, 'INSERT, UPDATE')) order by name limit 5) w),
      (select json_agg(name)::text from (select name from t where exists (select 1 from me where me.oid = t.relowner) order by name limit 5) o)
      from t`,
  },
  {
    // Functions that run as their owner, or in a language that can reach outside the database.
    sql: `select json_agg(name order by name)::text, kind from (
      select n.nspname || '.' || p.proname as name, case when p.prosecdef then 'owner' else 'outside' end as kind
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang
      where n.nspname not in ('pg_catalog', 'information_schema') and has_function_privilege(p.oid, 'EXECUTE') and has_schema_privilege(n.oid, 'USAGE')
        and p.prorettype <> 'trigger'::regtype
        and (p.prosecdef or (not l.lanpltrusted and l.lanname not in ('c', 'internal')) or p.proname in ('dblink', 'dblink_exec', 'http_get', 'http_post', 'http'))
      order by 1 limit 200) f group by kind`,
  },
  { sql: "select json_agg(srvname)::text from pg_foreign_server where has_server_privilege(oid, 'USAGE')" },
];

const names = (value: Cell | undefined): string[] => value ? JSON.parse(String(value)) as string[] : [];
const some = (all: readonly string[], most = 5): string => all.length <= most ? all.join(", ") : `${all.slice(0, most).join(", ")} and ${all.length - most} more`;

export function readCheck(results: readonly ReadResult[]): RoleCheck {
  const [role, tables, functions, servers] = results;
  const [user, superuser, createsRoles, skipsPolicies, replicates, files, acts] = role!.rows[0] as [string, boolean, boolean, boolean, boolean, string | null, string | null];
  const [total, readable, writes, owns] = tables!.rows[0] as [number, number, string | null, string | null];
  const refused: string[] = [];
  if (superuser) refused.push("It is an administrator of the whole server.");
  else {
    if (createsRoles) refused.push("It can create other logins.");
    if (skipsPolicies) refused.push("It ignores row security.");
    if (replicates) refused.push("It can copy the whole database through replication.");
    if (files) refused.push("It can read the server's files or run programs on it.");
    if (acts) refused.push(`It can act on the server through ${acts}.`);
    if (writes) refused.push(`It can change data in ${some(names(writes))}.`);
    if (owns) refused.push(`It owns ${some(names(owns))}.`);
  }
  const warnings: string[] = [];
  const ofKind = (kind: string): string[] => names(functions!.rows.find((cells) => cells[1] === kind)?.[0]);
  const asOwner = ofKind("owner");
  const outside = ofKind("outside");
  if (asOwner.length) warnings.push(`It can run functions with their owner's permissions, which may show more than you ticked: ${some(asOwner)}.`);
  if (outside.length) warnings.push(`It can run functions that reach outside this database: ${some(outside)}.`);
  const linked = names(servers!.rows[0]?.[0]);
  if (linked.length) warnings.push(`It can use connections to other servers: ${some(linked)}.`);
  return { user, refused, warnings, readable, tables: total };
}

/** What the agent's login can read although it was not ticked, because everyone can. */
export const openColumnsStatement = (): Statement => ({
  sql: `select n.nspname, c.relname, json_agg(a.attname order by a.attnum)::text from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid
    where ${THEIRS} and a.attnum > 0 and not a.attisdropped and has_schema_privilege(n.oid, 'USAGE') and has_column_privilege(c.oid, a.attnum, 'SELECT') group by 1, 2`,
});

/** Columns readable by the login that are not in `access`. */
export function unexpected(result: ReadResult, access: readonly TableAccess[]): TableAccess[] {
  return result.rows.flatMap((cells) => {
    const [schema, name] = [String(cells[0]), String(cells[1])];
    const ticked = new Set(access.find((table) => table.schema === schema && table.name === name)?.columns ?? []);
    const columns = names(cells[2]).filter((column) => !ticked.has(column));
    return columns.length ? [{ schema, name, columns }] : [];
  });
}
