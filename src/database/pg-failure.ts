/* Turns what Postgres, the network and the TLS library say into something a person can act on. Their
   own words are kept as the detail. */
import { DatabaseError, type Failure } from "./types.js";

interface Raw { code?: unknown; message?: unknown; detail?: unknown; hint?: unknown; position?: unknown; errors?: unknown }

const CERTIFICATE = /^(?:SELF_SIGNED|DEPTH_ZERO|UNABLE_TO_|CERT_|ERR_TLS_CERT|HOSTNAME_MISMATCH)/;
const UNREACHABLE = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "ENOENT"]);
const LOST = new Set(["ECONNRESET", "EPIPE", "57P01", "57P02", "57P03", "57P05", "08006", "08003", "25P03"]);

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

/** True when a server turned a plain connection away only because it was plain. */
export function needsEncryption(error: unknown): boolean {
  const { code, message } = (error ?? {}) as Raw;
  const said = text(message) ?? "";
  return (code === "28000" && /no encryption|SSL off/i.test(said)) || /(?:requires?|insecure|without) .*(?:SSL|TLS|secure)|(?:SSL|TLS) (?:connection )?(?:is )?required|sslmode=require/i.test(said);
}

export function toFailure(error: unknown, during: "connect" | "run"): Failure {
  if (error instanceof DatabaseError) return error.failure;
  const raw = (error ?? {}) as Raw;
  // Node reports one error for each address it tried.
  const first = Array.isArray(raw.errors) ? (raw.errors[0] as Raw | undefined) : undefined;
  const code = text(raw.code) ?? text(first?.code);
  const said = text(raw.message) ?? text(first?.message) ?? "No reason was given.";
  const make = (kind: Failure["kind"], message: string): Failure => {
    const position = Number(raw.position);
    const hint = text(raw.hint);
    return {
      kind, message,
      ...(said !== message ? { detail: said } : {}),
      ...(code ? { code } : {}), ...(hint ? { hint } : {}), ...(position > 0 ? { position } : {}),
    };
  };
  if (code === "28P01" || (during === "connect" && /password authentication failed|SASL|no password supplied/i.test(said))) {
    return make("password", "The user name or password was not accepted.");
  }
  if (code === "3D000") return make("database", "There is no database with that name on this server.");
  if (needsEncryption(error)) return make("needs-encryption", "This server only accepts encrypted connections.");
  if (/does not support SSL/i.test(said)) return make("no-encryption", "This server does not offer an encrypted connection.");
  if (code && CERTIFICATE.test(code)) return make("certificate", "The server's certificate could not be checked, so Blacksite did not connect.");
  if (code === "53300" || code === "53400" || /too many (?:clients|connections)|max clients reached/i.test(said)) return make("busy", "The server has no free connections right now.");
  if (code === "28000") return make("refused", "The server does not allow this login from here.");
  if (code && UNREACHABLE.has(code)) {
    return make("unreachable", code === "ENOTFOUND" || code === "EAI_AGAIN" ? "No server was found at that address." : "Nothing answered at that address and port.");
  }
  if (during === "connect" && /timeout/i.test(said)) return make("unreachable", "The server did not answer in time.");
  if (code === "57014") return /statement timeout/i.test(said) ? make("timeout", "The query took too long and was stopped.") : make("stopped", "The query was stopped.");
  if (code === "55P03") return make("timeout", "Another session holds a lock on this table. Try again in a moment.");
  if ((code && LOST.has(code)) || /Connection terminated|connection.*closed/i.test(said)) return make("lost", "The connection to the database was lost.");
  if (code === "42501") return make("permission", "This login is not allowed to read that.");
  if (during === "run" && code) return { ...make("statement", said) };
  return make("other", during === "connect" ? "The database could not be opened." : said);
}
