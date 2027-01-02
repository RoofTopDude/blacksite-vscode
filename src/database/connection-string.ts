/* Reads the connection strings people actually have: a URL from a hosting dashboard, a JDBC address,
   `host=… user=…`, or the variables of a project's .env file. */
import type { Encryption, Endpoint } from "./types.js";

export interface ParsedConnection {
  endpoint: Endpoint;
  password: string;
  /** A certificate file the string names. */
  caFile?: string;
}
export type ParseResult = { ok: true; connection: ParsedConnection } | { ok: false; reason: string };

const fail = (reason: string): ParseResult => ({ ok: false, reason });

export function isThisComputer(host: string): boolean {
  return host === "localhost" || host === "::1" || host.startsWith("/") || /^127(?:\.\d{1,3}){3}$/.test(host);
}

const decode = (value: string): string => { try { return decodeURIComponent(value); } catch { return value; } };

function encryptionFor(host: string, options: ReadonlyMap<string, string>): Encryption {
  const mode = (options.get("sslmode") ?? options.get("ssl") ?? "").toLowerCase();
  if (mode === "disable" || mode === "false") return isThisComputer(host) ? "auto" : "off";
  if (mode === "verify-ca" || mode === "verify-full") return "verify";
  // `require` means "encrypt, and do not look who answers". We look first, and say so if that fails.
  return isThisComputer(host) ? "auto" : "verify";
}

function build(fields: { host?: string | undefined; port?: string | undefined; database?: string | undefined; user?: string | undefined; password?: string | undefined }, options: ReadonlyMap<string, string>): ParseResult {
  const host = (options.get("host") || fields.host || "").split(",")[0]!.replace(/^\[|\]$/g, "");
  const user = fields.user || options.get("user") || "";
  const password = fields.password || options.get("password") || "";
  const portText = (options.get("port") || fields.port || "5432").split(",")[0]!;
  const port = Number(portText);
  if (!host) return fail("There is no server address in this.");
  if (!user) return fail("There is no user name in this.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(`"${portText}" is not a port number.`);
  if (/^[[<{].*(?:password|pass|pw).*[\]>}]$/i.test(password) || /^(?:your[-_ ]?password|password_here)$/i.test(password)) {
    return fail("Put your real password where the placeholder is. Hosting dashboards leave it out.");
  }
  const caFile = options.get("sslrootcert");
  const serverOptions = options.get("options");
  return {
    ok: true,
    connection: {
      endpoint: {
        host, port, user, database: fields.database || options.get("dbname") || options.get("database") || user,
        encryption: encryptionFor(host, options), ...(serverOptions ? { options: serverOptions } : {}),
      },
      password,
      ...(caFile && caFile !== "system" ? { caFile } : {}),
    },
  };
}

const queryOptions = (query: string): Map<string, string> => new Map(
  query.split("&").filter(Boolean).map((pair) => {
    const at = pair.indexOf("=");
    return at < 0 ? [pair.toLowerCase(), ""] : [pair.slice(0, at).toLowerCase(), decode(pair.slice(at + 1).replace(/\+/g, " "))];
  }),
);

function parseUrl(rest: string): ParseResult {
  // Passwords are often pasted without escaping, so the last @ that is followed by an address ends them.
  const sure = /^(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]*\][^/?#]*|[^/?#@]*)(?:\/([^?#]*))?(?:\?(.*))?$/.exec(rest);
  const loose = sure ?? /^([^:@]*):(.*)@(\[[^\]]*\][^/?@]*|[^/?@]*)(?:\/([^?]*))?(?:\?(.*))?$/.exec(rest);
  if (!loose) return fail("This connection string could not be read. Check that it is complete.");
  const [, user = "", password = "", address = "", database = "", query = ""] = loose;
  const host = /^(\[[^\]]*\]|[^:,]*)(?::([^,]*))?/.exec(address)!;
  return build({ user: decode(user), password: decode(password), host: decode(host[1] ?? ""), port: host[2], database: decode(database) }, queryOptions(query));
}

function parseKeywords(text: string): ParseResult {
  const options = new Map<string, string>();
  for (const match of text.matchAll(/(\w+)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|(\S*))/g)) {
    options.set(match[1]!.toLowerCase(), match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : match[3]!);
  }
  return build({}, options);
}

export function parseConnectionString(text: string): ParseResult {
  // What people copy along with it: a psql command, quotes, or the variable's name.
  const given = text.trim().replace(/^(?:export\s+)?[A-Z][A-Z0-9_]*\s*=\s*(?=["']?(?:jdbc:)?postgres)/, "").replace(/^psql\s+/, "").replace(/;$/, "").trim().replace(/^(["'])(.*)\1$/s, "$2").trim();
  if (!given) return fail("Paste a connection string to start.");
  const url = /^(?:jdbc:)?(postgres(?:ql)?(?:\+\w+)?):\/\/(.*)$/is.exec(given);
  if (url) return parseUrl(url[2]!);
  const other = /^([a-z][\w+.-]*):\/\//i.exec(given);
  if (other) return fail(/^prisma/i.test(other[1]!) ? "This goes through Prisma's own service. Use the direct Postgres address instead." : `This is for ${other[1]}. Blacksite connects to Postgres.`);
  if (/\bhost\s*=/i.test(given)) return parseKeywords(given);
  return fail("This does not look like a Postgres connection string. One starts with postgresql://");
}

/** Ties a password to where it may be sent. */
export function endpointKey({ host, port, database, user }: Endpoint): string {
  return JSON.stringify([host.toLowerCase(), port, database, user]);
}

// ── .env files ──────────────────────────────────────────────────────────────────────────────

export interface EnvConnection { variable: string; connection: ParsedConnection }

function readEnv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const raw = match[2]!.trim();
    const quoted = /^(["'])(.*?)\1/.exec(raw);
    const value = quoted ? quoted[2]! : raw.replace(/\s+#.*$/, "");
    values.set(match[1]!, quoted?.[1] === "'" ? value : value.replace(/\$\{(\w+)\}|\$([A-Za-z_]\w*)/g, (whole, a?: string, b?: string) => values.get(a ?? b ?? "") ?? whole));
  }
  return values;
}

/** The Postgres databases one .env file describes. */
export function connectionsInEnv(text: string): EnvConnection[] {
  const values = readEnv(text);
  const found: EnvConnection[] = [];
  for (const [variable, value] of values) {
    if (!/^(?:jdbc:)?postgres(?:ql)?(?:\+\w+)?:\/\//i.test(value)) continue;
    const parsed = parseConnectionString(value);
    if (parsed.ok) found.push({ variable, connection: parsed.connection });
  }
  for (const [prefix, names] of [["PG", ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"]], ["POSTGRES_", ["POSTGRES_HOST", "POSTGRES_PORT", "POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD"]], ["DB_", ["DB_HOST", "DB_PORT", "DB_DATABASE", "DB_USERNAME", "DB_PASSWORD"]]] as const) {
    const [host, port, database, user, password] = names.map((name) => values.get(name));
    // DB_ is used for every kind of database, so it has to say which.
    if (!host || !user || (prefix === "DB_" && !/^(?:pgsql|postgres)/i.test(values.get("DB_CONNECTION") ?? ""))) continue;
    const parsed = build({ host, port, database, user, password }, new Map());
    if (parsed.ok && !found.some((entry) => endpointKey(entry.connection.endpoint) === endpointKey((parsed as { connection: ParsedConnection }).connection.endpoint))) {
      found.push({ variable: names[0], connection: parsed.connection });
    }
  }
  return found;
}
