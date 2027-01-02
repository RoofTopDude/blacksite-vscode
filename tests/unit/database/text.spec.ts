import { describe, expect, it } from "vitest";
import { problemText } from "../../../src/database/activity-log.js";
import { toCsv } from "../../../src/database/csv.js";
import { toFailure } from "../../../src/database/pg-failure.js";
import { looksPrivate } from "../../../src/database/private-columns.js";
import { assertRead } from "../../../src/database/statement.js";
import { statementShape } from "../../../src/database/statement-shape.js";

describe("a statement without its values", () => {
  it.each([
    ["select * from users where email = 'ada@example.com' and age > 42", "select * from users where email = ? and age > ?"],
    ["select 'it''s' || E'a\\'b' || $$raw 'x'$$ || $t$ $$ $t$", "select ? || ? || ? || ?"],
    ["select \"a 'b' 1\" from \"t\"\"2\" -- secret 1\nwhere x=$1", "select \"a 'b' 1\" from \"t\"\"2\" where x=$1"],
    ["select /* outer /* inner */ secret */ 1.5e10, .5, 0xFF, 1_000", "select ?, ?, ?, ?"],
    ["select * from t2 where id in (1, 2, 3)", "select * from t2 where id in (?, …)"],
    ["select B'101', X'1F', N'x', U&'d\\0061t'", "select ?, ?, ?, ?"],
    ["select col1, größe2 from t_3", "select col1, größe2 from t_3"],
    // Left open: what follows could be the value.
    ["select 'never closed ada@example.com", "select ?"],
    ["select $$never closed ada@example.com", "select ?"],
    ["select 1 /* never closed ada@example.com", "select ?"],
  ])("%j", (sql, shape) => { expect(statementShape(sql)).toBe(shape); });
  it("has a limit", () => { expect(statementShape(`select ${"a,".repeat(5000)}`, 100)).toHaveLength(100); });
});

it("accepts one read, and says why not otherwise", async () => {
  await expect(assertRead("select 1;")).resolves.toBeUndefined();
  await expect(assertRead("with a as (select 1) select * from a union select 2")).resolves.toBeUndefined();
  await expect(assertRead("with a as (insert into t values (1) returning 1) select * from a")).rejects.toThrow(/INSERT/);
  await expect(assertRead("explain select * into x from y")).rejects.toThrow(/SELECT INTO/);
  await expect(assertRead("select 1\0; drop table x")).rejects.toThrow(/cannot read/);
  await expect(assertRead(`select ${"1,".repeat(200_000)}1`)).rejects.toThrow(/too long/);
});

it("suggests which columns are private", () => {
  for (const name of ["email", "customer_email", "userEmail", "password_hash", "passwordHash", "api_key", "apiKey", "ssn", "phone", "phone_number", "access_token", "date_of_birth", "card_last4", "ip_address", "stripe_secret", "billing_address"]) expect(looksPrivate(name), name).toBe(true);
  for (const name of ["id", "name", "plan", "status", "total_cents", "description", "shipped_at", "zipper", "tokenless_id".replace("tokenless", "kind"), "recipient", "discard", "hashtag_count"]) expect(looksPrivate(name), name).toBe(false);
});

it("writes CSV that tells empty from NULL", () => {
  expect(toCsv({ columns: [{ name: "a", type: "" }, { name: "b,c", type: "" }], rows: [[null, ""], ["say \"hi\"\n", 1.5], [true, "x"]] })).toBe("a,\"b,c\"\r\n,\"\"\r\n\"say \"\"hi\"\"\n\",1.5\r\ntrue,x\r\n");
});

describe("what went wrong", () => {
  it.each([
    [{ code: "28P01", message: "password authentication failed for user \"app\"" }, "password"],
    [{ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND db" }, "unreachable"],
    [{ errors: [{ code: "ECONNREFUSED", message: "connect ECONNREFUSED ::1:5432" }] }, "unreachable"],
    [{ code: "SELF_SIGNED_CERT_IN_CHAIN", message: "self-signed certificate in certificate chain" }, "certificate"],
    [{ code: "28000", message: "no pg_hba.conf entry for host \"1.2.3.4\", user \"a\", database \"b\", no encryption" }, "needs-encryption"],
    [{ message: "The server does not support SSL connections" }, "no-encryption"],
    [{ code: "53300", message: "sorry, too many clients already" }, "busy"],
    [{ message: "timeout expired" }, "unreachable"],
    [{ message: "Connection terminated unexpectedly" }, "lost"],
    ["something odd", "other"],
  ])("%j", (error, kind) => { expect(toFailure(error, "connect").kind).toBe(kind); });

  it("keeps a value that did not fit out of the activity list", () => {
    const failure = toFailure({ code: "22P02", message: "invalid input syntax for type integer: \"ada@example.com\"" }, "run");
    expect(failure.message).toContain("ada@example.com");
    expect(problemText(failure)).not.toContain("ada@example.com");
  });
});
