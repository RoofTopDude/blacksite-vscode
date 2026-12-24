/* A file search as a message, shared by the host (search-host.ts) and the worker (search-worker.ts). */
import { glob, searchFiles } from "./file-ops.js";

export type SearchRequest =
  | { op: "search"; args: Parameters<typeof searchFiles> }
  | { op: "glob"; args: Parameters<typeof glob> };

export type SearchResponse = { result: unknown } | { failure: string };

export function runSearch(request: SearchRequest): unknown {
  return request.op === "search" ? searchFiles(...request.args) : glob(...request.args);
}
