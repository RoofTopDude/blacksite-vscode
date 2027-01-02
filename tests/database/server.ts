import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { DatabaseClient } from "../../src/database/connection-client.js";
import { DatabaseError, type Endpoint, type Failure, type Login, type ReadLimits } from "../../src/database/types.js";

interface Server { version: string; container: string; port: number; poolPort?: number; password: string; process: string; ca: string }

export const server = JSON.parse(process.env["BLACKSITE_TEST_PG"] ?? "{}") as Server;
if (!server.port) throw new Error("Run these with: npm run test:database");

export const LIMITS: ReadLimits = { rows: 100, size: 200_000, cell: 2_000, ms: 10_000 };

const clients: DatabaseClient[] = [];

/** As the extension does it: through the bundled process. */
export function open(database: string, user = "postgres", password = server.password, more: Partial<Endpoint> = {}, login: Login = "owner"): DatabaseClient {
  const client = new DatabaseClient(server.process, { host: "127.0.0.1", port: server.port, database, user, encryption: "auto", ...more }, password, login);
  clients.push(client);
  return client;
}
export const closeAll = (): void => { for (const client of clients.splice(0)) client.dispose(); };

/** A database of its own for each file, filled by the administrator. */
export async function makeDatabase(sql: string): Promise<string> {
  const name = `t_${randomBytes(5).toString("hex")}`;
  await asAdmin("postgres", `create database ${name}`);
  if (sql) await asAdmin(name, sql);
  return name;
}

export async function asAdmin<T = Record<string, unknown>>(database: string, sql: string): Promise<T[]> {
  const client = new Client({ host: "127.0.0.1", port: server.port, user: "postgres", password: server.password, database });
  await client.connect();
  try {
    const result = await client.query(sql);
    return (Array.isArray(result) ? result.at(-1) : result).rows as T[];
  } finally { await client.end(); }
}

export const serverLog = (): string => execFileSync("sh", ["-c", `docker logs ${server.container} 2>&1`], { encoding: "utf8", maxBuffer: 100e6 });

export async function failure(work: Promise<unknown>): Promise<Failure> {
  try { await work; } catch (error) {
    if (error instanceof DatabaseError) return error.failure;
    throw error;
  }
  throw new Error("Expected this to be refused, and it was not.");
}
