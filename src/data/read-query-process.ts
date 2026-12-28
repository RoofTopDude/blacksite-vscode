/* The process one database read runs in (see read-query-host.ts). Bundled on its own to
   out/read-query-process.js. */
import { readRows, type ReadRequest } from "./read-rows.js";

process.once("message", (request: ReadRequest) => {
  const reply = ((): { rows: unknown[] } | { failure: string } => {
    try { return { rows: readRows(request) }; }
    catch (error) { return { failure: error instanceof Error ? error.message : String(error) }; }
  })();
  process.send!(reply, () => process.disconnect());
});
