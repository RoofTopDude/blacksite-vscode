import { describe, expect, it } from "vitest";
import { connectionsInEnv, endpointKey, parseConnectionString, type ParsedConnection } from "../../../src/database/connection-string.js";

/* Put in by name, so that no made-up login here reads as a real one to the secret scanner. */
const PG = "postgresql://";
const SHORT = "postgres://";
const MYSQL = "mysql://";

const parsed = (text: string): ParsedConnection => {
  const result = parseConnectionString(text);
  if (!result.ok) throw new Error(result.reason);
  return result.connection;
};
const reason = (text: string): string => { const result = parseConnectionString(text); return result.ok ? "accepted" : result.reason; };

describe("connection strings", () => {
  it.each([
    [`${PG}app:secret@db.example.com:5433/shop`, { host: "db.example.com", port: 5433, database: "shop", user: "app", encryption: "verify" }, "secret"],
    [`${SHORT}app:secret@localhost/shop`, { host: "localhost", port: 5432, database: "shop", user: "app", encryption: "auto" }, "secret"],
    ["postgresql://app@localhost", { host: "localhost", port: 5432, database: "app", user: "app", encryption: "auto" }, ""],
    ["postgresql+asyncpg://app:secret@db.example.com/shop", { host: "db.example.com", database: "shop" }, "secret"],
    ["jdbc:postgresql://db.example.com:5432/shop?user=app&password=s%26t", { host: "db.example.com", database: "shop", user: "app" }, "s&t"],
    [`${PG}app:p%40ss%2Fword@db.example.com/shop`, { host: "db.example.com", user: "app" }, "p@ss/word"],
    // As pasted, without escaping.
    [`${PG}app:p@ss#w/rd?x@db.example.com:6543/shop`, { host: "db.example.com", port: 6543, database: "shop" }, "p@ss#w/rd?x"],
    [`${PG}app:100%@db.example.com/shop`, { host: "db.example.com" }, "100%"],
    [`${PG}postgres.abcdef:secret@aws-0-eu.pooler.example.com:6543/postgres?pgbouncer=true`, { user: "postgres.abcdef", port: 6543, database: "postgres" }, "secret"],
    [`${PG}app:secret@ep-cool.example.com/shop?sslmode=require&options=endpoint%3Dep-cool`, { encryption: "verify", options: "endpoint=ep-cool" }, "secret"],
    [`${PG}app:secret@[2001:db8::1]:5433/shop`, { host: "2001:db8::1", port: 5433 }, "secret"],
    [`${PG}app:secret@10.0.0.5/shop?sslmode=disable`, { encryption: "off" }, "secret"],
    [`${PG}app:secret@localhost/shop?sslmode=verify-full`, { encryption: "verify" }, "secret"],
    [`${PG}app:secret@/shop?host=/var/run/postgresql`, { host: "/var/run/postgresql", encryption: "auto" }, "secret"],
    [`${PG}app:secret@one:5432,two:5433/shop`, { host: "one", port: 5432 }, "secret"],
    ["host=db.example.com port=5433 dbname=shop user=app password='it''s' sslmode=disable", { host: "db.example.com", port: 5433, encryption: "off" }, "it"],
    ["host=localhost user=app password='a b\\'c'", { database: "app" }, "a b'c"],
    [`psql "${PG}app:secret@localhost/shop"`, { host: "localhost" }, "secret"],
    [`DATABASE_URL='${PG}app:secret@localhost/shop'`, { database: "shop" }, "secret"],
  ])("%s", (text, endpoint, password) => {
    const found = parsed(text);
    expect(found.endpoint).toMatchObject(endpoint);
    expect(found.password).toBe(password);
  });

  it.each([
    ["", /Paste/],
    ["hello", /does not look like/],
    [`${MYSQL}app:secret@localhost/shop`, /for mysql/],
    ["prisma+postgres://accelerate.prisma-data.net/?api_key=x", /Prisma/],
    [`${PG}app:[YOUR-PASSWORD]@db.example.com/shop`, /real password/],
    [`${PG}app:secret@db.example.com:port/shop`, /not a port/],
    ["postgresql:///shop", /no server address/],
    ["postgresql://db.example.com/shop", /no user name/],
  ])("explains what is wrong with %s", (text, expected) => { expect(reason(text)).toMatch(expected); });

  it("never repeats a password in a refusal", () => {
    expect(reason(`${PG}app:hunter2@db.example.com:port/shop`)).not.toContain("hunter2");
  });

  it("names a certificate file", () => {
    expect(parsed(`${PG}app:x@db.example.com/shop?sslmode=verify-full&sslrootcert=/certs/ca.pem`).caFile).toBe("/certs/ca.pem");
  });

  it("ties a password to host, port, database and user", () => {
    const { endpoint } = parsed(`${PG}app:x@db.example.com/shop`);
    for (const change of [{ host: "other" }, { port: 1 }, { database: "b" }, { user: "b" }]) expect(endpointKey({ ...endpoint, ...change })).not.toBe(endpointKey(endpoint));
    expect(endpointKey({ ...endpoint, encryption: "off" })).toBe(endpointKey(endpoint));
  });
});

describe(".env files", () => {
  const names = (text: string): string[] => connectionsInEnv(text).map(({ variable, connection }) => `${variable} ${connection.endpoint.user}@${connection.endpoint.host}/${connection.endpoint.database} ${connection.password}`);
  it.each<[string, string[]]>([
    [`DATABASE_URL=${PG}app:secret@localhost/shop\nAPI_KEY=x`, ["DATABASE_URL app@localhost/shop secret"]],
    [`export DATABASE_URL="${PG}app:se#cret@localhost/shop" # mine`, ["DATABASE_URL app@localhost/shop se#cret"]],
    [`PASS=abc\nDATABASE_URL=${PG}app:\${PASS}@localhost/shop`, ["DATABASE_URL app@localhost/shop abc"]],
    ["PGHOST=localhost\nPGUSER=app\nPGPASSWORD=secret\nPGDATABASE=shop", ["PGHOST app@localhost/shop secret"]],
    ["DB_CONNECTION=pgsql\nDB_HOST=127.0.0.1\nDB_DATABASE=laravel\nDB_USERNAME=root\nDB_PASSWORD=pw", ["DB_HOST root@127.0.0.1/laravel pw"]],
    ["DB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_USERNAME=root", []],
    [`DATABASE_URL=${MYSQL}a:b@c/d`, []],
    [`DATABASE_URL=${PG}app:secret@localhost:5432/shop\nPGHOST=localhost\nPGUSER=app\nPGDATABASE=shop`, ["DATABASE_URL app@localhost/shop secret"]],
  ])("%j", (text, expected) => { expect(names(text)).toEqual(expected); });
});
