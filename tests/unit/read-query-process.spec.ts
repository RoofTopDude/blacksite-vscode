/** The agent's database reads run in a process of their own, so a heavy one can be stopped. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseManager } from "../../src/data/database-manager.js";
import { QueryService } from "../../src/data/query-service.js";
import { readElsewhere } from "../../src/data/read-query-host.js";

describe("read queries in a process of their own", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-read-query-"));
  const script = path.join(dir, "process.cjs");
  const file = path.join(dir, "data.db");
  const db = new DatabaseManager(file);
  const live = () => new AbortController().signal;
  beforeAll(async () => {
    await build({ entryPoints: [path.resolve("src/data/read-query-process.ts")], bundle: true, outfile: script, platform: "node", format: "cjs", external: ["better-sqlite3"] });
    db.open();
    db.driver.exec("CREATE TABLE numbers (n INTEGER); INSERT INTO numbers VALUES (1), (2), (3);");
  });
  // Fails while a stopped query still holds the file, which is how one that lives on would show.
  afterAll(async () => { db.close(); await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

  it("reads what the editor's own connection wrote, up to the limit", async () => {
    const result = await new QueryService(db, readElsewhere(script, file)).run("SELECT n FROM numbers ORDER BY n", { maxRows: 2, signal: live() });
    expect(result).toMatchObject({ ok: true, rows: [{ n: 1 }, { n: 2 }], truncated: true });
  });

  it("passes on what is wrong with a query, and will not write", async () => {
    const read = readElsewhere(script, file);
    await expect(read({ sql: "SELECT * FROM nowhere", limit: 5 }, live())).rejects.toThrow(/no such table/);
    await expect(read({ sql: "INSERT INTO numbers VALUES (9)", limit: 5 }, live())).rejects.toThrow(/readonly|read-only|query_only/i);
  });

  it("stops a query that would run for ever, leaving this process free all along", async () => {
    const stop = new AbortController();
    const endless = readElsewhere(script, file)({ sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c", limit: 5 }, stop.signal);
    let turns = 0;
    const beat = setInterval(() => { turns++; }, 10);
    setTimeout(() => stop.abort(), 400);
    await expect(endless).rejects.toThrow("stopped before it finished");
    clearInterval(beat);
    expect(turns).toBeGreaterThan(5);
  });

  it("runs here when the other script is missing", async () => {
    const result = await new QueryService(db, readElsewhere(path.join(dir, "gone.cjs"), file)).run("SELECT count(*) AS n FROM numbers", { signal: live() });
    expect(result).toMatchObject({ ok: true, rows: [{ n: 3 }] });
  });
});
