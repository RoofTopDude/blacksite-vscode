/* The thread file searches run in (see search-host.ts). Bundled on its own to out/search-worker.js:
   a worker_threads Worker is started from a file path. */
import { parentPort } from "node:worker_threads";
import { runSearch, type SearchRequest, type SearchResponse } from "./search-request.js";

parentPort?.on("message", (request: SearchRequest) => {
  let response: SearchResponse;
  try { response = { result: runSearch(request) }; }
  catch (error) { response = { failure: error instanceof Error ? error.message : String(error) }; }
  parentPort!.postMessage(response);
});
