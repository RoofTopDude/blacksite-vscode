/* Which database a file talks to, read from the connection strings, DSNs and infrastructure
   definitions it contains.

   Shared-data links pair a writer and a reader of the same table name. Across many projects
   that name collides constantly: two projects that each keep a `users` table in their own
   database are not linked by it. Knowing the database each side connects to separates the two
   cases. Both sides naming different databases means no link; both naming the same one makes
   the link much more certain.

   Identity is the database NAME, not the host: the host changes per environment (`localhost`,
   `db-core`, an RDS endpoint) while the name usually does not. An embedded database (a SQLite
   file) is private to the process that opens it unless the other side names the same absolute
   path.

   Only names are recorded, never credentials: the user/password part of a URL is skipped. */

export interface DatastoreRef {
  /** The database name, lowercased (networked), or the file path as written (embedded). */
  name: string;
  embedded: boolean;
  /** `use`: the code or its config connects to the database. `provision`: infrastructure
      creates it (a Terraform database resource, a compose `POSTGRES_DB`, `CREATE DATABASE`). */
  role: "use" | "provision";
  offset: number;
  evidence: string;
}

const NAME = "[A-Za-z_][\\w-]*";

/* `postgresql://<user>:<password>@host:5432/acme_core`, `jdbc:postgresql://host/acme_core`,
   `mysql+pymysql://…/shop`, `sqlserver://host/db`. The first path segment is the database. */
const URL_RE = new RegExp(
  `\\b(?:jdbc:)?(?:postgres(?:ql)?|mysql|mariadb|cockroachdb|sqlserver|mssql|redshift)(?:\\+[\\w-]+)?:\\/\\/[^\\s"'\`/;?]*\\/(${NAME})`,
  "gi",
);
/* `jdbc:sqlserver://host:1433;databaseName=acme` */
const JDBC_DBNAME_RE = new RegExp(`\\bjdbc:sqlserver:[^"'\\s]*?;\\s*database(?:Name)?\\s*=\\s*(${NAME})`, "gi");
/* A key=value connection string inside one literal: libpq (`host=x dbname=y`), PDO
   (`pgsql:host=x;dbname=y`), ADO.NET (`Server=x;Database=y`, `Initial Catalog=y`). The literal
   must also name a server, so an unrelated `Database = x` assignment is not read as one. */
const KEYWORD_LITERAL_RE = /["'`]([^"'`\n]*\b(?:host|server|addr|address|data source)\s*=[^"'`\n]*)["'`]/gi;
const KEYWORD_DB_RE = new RegExp(`\\b(?:dbname|database|initial catalog)\\s*=\\s*(${NAME})`, "i");

/* Embedded SQLite: a `sqlite:` URI (PDO, SQLAlchemy `sqlite:///x.db`), the Python, Go and Node
   openers, and an ADO.NET `Data Source=x.db` with no server. */
const SQLITE_URI_RE = /\bsqlite3?:(?:\/\/\/?)?([^\s"'`?;)]+)/gi;
const SQLITE_OPEN_RES = [
  /\b(?:sqlite3|aiosqlite)\.connect\s*\(\s*[rbuf]?["']([^"'\n]+)["']/g,
  /\bsql\.Open\s*\(\s*"sqlite3?"\s*,\s*"([^"\n]+)"/g,
  /\bData Source\s*=\s*([^;"'\n]+\.(?:db|db3|sqlite3?))/gi,
];
/* `new Database("blog.db")` is better-sqlite3 / bun:sqlite only when the file imports one. */
const SQLITE_NODE_OPEN_RE = /\bnew\s+(?:sqlite3\.)?Database\s*\(\s*["'`]([^"'`\n]+)["'`]/g;
const SQLITE_NODE_IMPORT_RE = /["'](?:better-sqlite3|bun:sqlite|sqlite3|sqlite)["']/;

/* Infrastructure that creates a database. */
const TF_DB_ATTR_RE = new RegExp(`^[ \\t]*(?:db_name|database_name)[ \\t]*=[ \\t]*"(${NAME})"`, "gm");
const TF_DB_RESOURCE_RE = /\bresource\s+"(?:postgresql_database|mysql_database|google_sql_database|azurerm_(?:postgresql|mysql|mssql|mariadb)(?:_flexible_server)?_database)"\s+"[\w-]+"\s*\{([^{}]*)\}/g;
const TF_NAME_ATTR_RE = new RegExp(`^[ \\t]*name[ \\t]*=[ \\t]*"(${NAME})"`, "m");
const COMPOSE_DB_ENV_RE = new RegExp(`\\b(?:POSTGRES_DB|POSTGRESQL_DATABASE|MYSQL_DATABASE|MARIADB_DATABASE)\\s*[:=]\\s*["']?(${NAME})`, "g");
const CREATE_DATABASE_RE = new RegExp(`\\bcreate\\s+database\\s+(?:if\\s+not\\s+exists\\s+)?["'\`[]?(${NAME})`, "gi");
/* A SQL script that switches database: psql `\\c name`, MySQL / SQL Server `USE name;`. */
const SQL_CONNECT_RE = new RegExp(`^[ \\t]*\\\\c(?:onnect)?[ \\t]+(${NAME})`, "gm");
const SQL_USE_RE = new RegExp(`^[ \\t]*use[ \\t]+[\`"[]?(${NAME})[\`"\\]]?[ \\t]*;`, "gim");

/* Names that are placeholders, not databases. */
const PLACEHOLDER_NAMES = new Set(["db", "database", "dbname", "name", "mydb", "test", "example", "localhost"]);

function extOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : "";
}

/** Every database reference in one file. Pure and deterministic. */
export function collectDatastoreRefs(path: string, content: string): DatastoreRef[] {
  const out: DatastoreRef[] = [];
  const add = (raw: string | undefined, embedded: boolean, role: DatastoreRef["role"], offset: number, evidence: string): void => {
    const value = raw?.trim();
    if (!value) return;
    if (embedded) {
      if (value === ":memory:" || value.startsWith(":memory") || /[$%{}]/.test(value)) return;
      out.push({ name: value.replace(/\\/g, "/"), embedded, role, offset, evidence });
      return;
    }
    const name = value.toLowerCase();
    if (PLACEHOLDER_NAMES.has(name)) return;
    out.push({ name, embedded, role, offset, evidence });
  };

  for (const m of content.matchAll(URL_RE)) add(m[1], false, "use", m.index ?? 0, `connects to ${m[1]}`);
  for (const m of content.matchAll(JDBC_DBNAME_RE)) add(m[1], false, "use", m.index ?? 0, `connects to ${m[1]}`);
  for (const m of content.matchAll(KEYWORD_LITERAL_RE)) {
    const literal = m[1] ?? "";
    if (/\bsqlite/i.test(literal)) continue;
    const db = KEYWORD_DB_RE.exec(literal)?.[1];
    if (db) add(db, false, "use", m.index ?? 0, `connects to ${db}`);
  }
  for (const m of content.matchAll(SQLITE_URI_RE)) add(m[1], true, "use", m.index ?? 0, `opens ${m[1]}`);
  for (const re of SQLITE_OPEN_RES) {
    for (const m of content.matchAll(re)) add(m[1], true, "use", m.index ?? 0, `opens ${m[1]}`);
  }
  if (SQLITE_NODE_IMPORT_RE.test(content)) {
    for (const m of content.matchAll(SQLITE_NODE_OPEN_RE)) add(m[1], true, "use", m.index ?? 0, `opens ${m[1]}`);
  }

  const ext = extOf(path);
  if (ext === "tf" || ext === "hcl") {
    for (const m of content.matchAll(TF_DB_ATTR_RE)) add(m[1], false, "provision", m.index ?? 0, `provisions ${m[1]}`);
    for (const m of content.matchAll(TF_DB_RESOURCE_RE)) {
      const name = TF_NAME_ATTR_RE.exec(m[1] ?? "")?.[1];
      if (name) add(name, false, "provision", m.index ?? 0, `provisions ${name}`);
    }
  }
  if (ext === "yml" || ext === "yaml" || ext === "env" || /(?:^|\/)\.env(?:\.[\w.-]+)?$/i.test(path)) {
    for (const m of content.matchAll(COMPOSE_DB_ENV_RE)) add(m[1], false, "provision", m.index ?? 0, `provisions ${m[1]}`);
  }
  if (ext === "sql") {
    for (const m of content.matchAll(CREATE_DATABASE_RE)) add(m[1], false, "provision", m.index ?? 0, `provisions ${m[1]}`);
    for (const m of content.matchAll(SQL_CONNECT_RE)) add(m[1], false, "use", m.index ?? 0, `connects to ${m[1]}`);
    for (const m of content.matchAll(SQL_USE_RE)) add(m[1], false, "use", m.index ?? 0, `connects to ${m[1]}`);
  }
  return out;
}

/** The datastore identity key: networked databases by name, embedded ones by path. A relative
    embedded path is resolved by the opening process's working directory, so it is scoped to the
    service that opens it; only an absolute path can be shared. */
export function datastoreKey(ref: DatastoreRef, serviceRoot: string): string {
  if (!ref.embedded) return `db:${ref.name}`;
  const absolute = ref.name.startsWith("/") || /^[A-Za-z]:\//.test(ref.name);
  return absolute ? `file:${ref.name}` : `file:${serviceRoot}::${ref.name}`;
}

export function isEmbeddedKey(key: string): boolean {
  return key.startsWith("file:");
}

/** How two sides' database sets relate. `same`: they share a database. `different`: both are
    known and disjoint, or one side uses only embedded files the other never names. `unknown`:
    not enough evidence either way. */
export function datastoreVerdict(a: ReadonlySet<string>, b: ReadonlySet<string>): { verdict: "same" | "different" | "unknown"; shared: string[] } {
  if (a.size > 0 && b.size > 0) {
    const shared = [...a].filter((key) => b.has(key)).sort();
    return { verdict: shared.length > 0 ? "same" : "different", shared };
  }
  const known = a.size > 0 ? a : b.size > 0 ? b : null;
  if (known && [...known].every(isEmbeddedKey)) return { verdict: "different", shared: [] };
  return { verdict: "unknown", shared: [] };
}

/** Display name of a datastore key. */
export function datastoreLabel(key: string): string {
  if (key.startsWith("db:")) return key.slice(3);
  const rest = key.slice(5);
  const scoped = rest.indexOf("::");
  return scoped >= 0 ? rest.slice(scoped + 2) : rest;
}
