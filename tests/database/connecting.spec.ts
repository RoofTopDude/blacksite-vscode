import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asAdmin, closeAll, failure, makeDatabase, open, server } from "./server.js";

let database = "";
beforeAll(async () => { database = await makeDatabase(""); });
afterAll(closeAll);

describe("connecting", () => {
  it("says what it connected to", async () => {
    const info = await open(database).connect();
    expect(info).toMatchObject({ user: "postgres", database, encryption: "none" });
    expect(String(info.versionNumber).startsWith(server.version)).toBe(true);
  });

  it("checks the certificate when it is asked to", async () => {
    const at = (more: object) => open(database, "postgres", server.password, { encryption: "verify", ...more });
    expect(await failure(at({ host: "localhost" }).connect())).toMatchObject({ kind: "certificate" });
    expect(await at({ host: "localhost", ca: server.ca }).connect()).toMatchObject({ encryption: "verified" });
    // Signed by the right authority, for another name.
    expect(await failure(at({ host: "127.0.0.1", ca: server.ca }).connect())).toMatchObject({ kind: "certificate" });
    expect(await at({ encryption: "unverified" }).connect()).toMatchObject({ encryption: "unverified" });
  });

  it("encrypts by itself when a local server insists", async () => {
    await asAdmin(database, "create role tls_only login password 'tls-only-password'");
    const hba = (await asAdmin<{ f: string }>("postgres", "select current_setting('hba_file') as f"))[0]!.f;
    const before = (await asAdmin<{ c: string }>("postgres", `select pg_read_file('${hba}') as c`))[0]!.c;
    const write = (text: string) => asAdmin("postgres", `create temp table hba(line text); insert into hba select unnest(string_to_array($hba$${text}$hba$, E'\\n')); copy hba to '${hba}'; select pg_reload_conf()`);
    await write(`hostssl all tls_only all scram-sha-256\nhostnossl all tls_only all reject\n${before}`);
    try {
      await expect.poll(() => open(database, "tls_only", "tls-only-password").connect().then((info) => info.encryption, (error: Error) => error.message), { timeout: 5_000 }).toBe("unverified");
    } finally { await write(before); }
  });

  it.each([
    ["a wrong password", { password: "wrong" }, "password"],
    ["an empty password", { password: "" }, "password"],
    ["a user who does not exist", { user: "nobody_here" }, "password"],
    ["a database that does not exist", { database: "not_there" }, "database"],
    ["a closed port", { more: { port: 1 } }, "unreachable"],
    ["a name nobody has", { more: { host: "db.invalid" } }, "unreachable"],
  ] as const)("explains %s", async (_what, change, kind) => {
    const given = change as { user?: string; password?: string; database?: string; more?: object };
    const said = await failure(open(given.database ?? database, given.user ?? "postgres", given.password ?? server.password, given.more).connect());
    expect(said).toMatchObject({ kind });
    expect(JSON.stringify(said)).not.toContain(server.password);
  });

  it("takes nothing from the user's own Postgres setup", async () => {
    process.env["PGPASSWORD"] = server.password;
    try { expect(await failure(open(database, "postgres", "").connect())).toMatchObject({ kind: "password" }); }
    finally { delete process.env["PGPASSWORD"]; }
  });

  it("passes on server options", async () => {
    const db = open(database, "postgres", server.password, { options: "-c search_path=elsewhere" });
    expect((await db.lookup([{ sql: "show search_path" }], 1_000))[0]!.rows).toEqual([["elsewhere"]]);
  });
});
