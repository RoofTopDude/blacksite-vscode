/* Runs the agent's database reads outside the editor's own process.
 *
 * SQLite answers on the thread that asks, so a query over a large table used to hold up the whole
 * extension host until it was done, and could not be stopped. A process rather than a thread,
 * because a thread that is busy inside SQLite cannot be ended: it would go on using a processor
 * after the user had stopped it. */
import { fork } from "node:child_process";
import * as fs from "node:fs";
import type { ReadRunner } from "./query-service.js";
import type { SqlRow } from "./sql-driver.js";

const STOPPED = "The query was stopped before it finished.";

export function readElsewhere(script: string, databaseFile: string): ReadRunner {
  return ({ sql, params, limit }, signal) => {
    if (signal.aborted) return Promise.reject(new Error(STOPPED));
    if (!fs.existsSync(script)) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const child = fork(script, [], {
        // The editor's own flags (a debugger port, for one) are not meant for it.
        execArgv: [],
        env: { ...process.env, ...(process.versions["electron"] ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
        // Keeps large integers and blobs what they are.
        serialization: "advanced",
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      const settle = (end: () => void): void => {
        signal.removeEventListener("abort", onAbort);
        child.removeAllListeners();
        // An error can still arrive while it is being ended; nobody is waiting for it.
        child.on("error", () => undefined);
        child.kill("SIGKILL");
        end();
      };
      const fail = (message: string): void => settle(() => reject(new Error(message)));
      const onAbort = (): void => fail(STOPPED);
      signal.addEventListener("abort", onAbort, { once: true });
      child.on("message", (reply) => {
        const { rows, failure } = reply as { rows?: SqlRow[]; failure?: string };
        if (rows) settle(() => resolve(rows));
        else fail(failure ?? "The query failed.");
      });
      // It could not be started at all, so the query is run where it always was.
      child.on("error", () => settle(() => resolve(undefined)));
      child.on("exit", () => fail("The query ended before it finished. Try it again."));
      child.send({ file: databaseFile, sql, params, limit });
    });
  };
}
