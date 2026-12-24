/* Runs file searches off the calling thread.
 *
 * Both searches walk the disk synchronously and match a pattern the model wrote. A repository-wide
 * one takes seconds, and a pattern that backtracks (`(a+)+$`) never comes back: JavaScript cannot
 * interrupt a running match, so in-process it freezes the editor for good. In a worker the walk
 * costs the editor nothing, and a search that overruns is ended by ending its thread.
 */
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { runSearch, type SearchRequest, type SearchResponse } from "./search-request.js";

export const SEARCH_TIMEOUT_MS = 20_000;
const IDLE_MS = 60_000;
/** Two, so one slow search does not hold up a subagent's. */
const MAX_WORKERS = 2;

interface Job {
  request: SearchRequest;
  signal?: AbortSignal;
  resolve: (result: unknown) => void;
}

export class SearchHost {
  private readonly _idle: Worker[] = [];
  private readonly _queue: Job[] = [];
  private readonly _all = new Set<Worker>();
  private _idleTimer: NodeJS.Timeout | undefined;
  private _unavailable: boolean;

  constructor(private readonly _script?: string, private readonly _timeoutMs = SEARCH_TIMEOUT_MS) {
    this._unavailable = !_script || !fs.existsSync(_script);
  }

  run(request: SearchRequest, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.resolve(stopped());
    if (this._unavailable) return Promise.resolve(runSearch(request));
    return new Promise((resolve) => {
      this._queue.push({ request, signal, resolve });
      this._pump();
    });
  }

  dispose(): void {
    clearTimeout(this._idleTimer);
    for (const worker of this._all) void worker.terminate();
    this._all.clear();
    this._idle.length = 0;
  }

  private _pump(): void {
    while (this._queue.length > 0) {
      if (this._idle.length === 0 && this._all.size >= MAX_WORKERS) return;
      const job = this._queue.shift()!;
      if (job.signal?.aborted) { job.resolve(stopped()); continue; }
      const worker = this._idle.pop() ?? this._start();
      if (!worker) { job.resolve(runSearch(job.request)); continue; }
      this._assign(worker, job);
    }
  }

  private _start(): Worker | undefined {
    try {
      const worker = new Worker(this._script!);
      this._all.add(worker);
      return worker;
    } catch {
      this._unavailable = true;
      return undefined;
    }
  }

  private _assign(worker: Worker, job: Job): void {
    clearTimeout(this._idleTimer);
    worker.ref();

    const finish = (result: unknown, reusable: boolean): void => {
      clearTimeout(timer);
      job.signal?.removeEventListener("abort", onAbort);
      worker.off("message", onMessage).off("error", onError).off("exit", onExit);
      if (reusable) {
        worker.unref();
        this._idle.push(worker);
      } else {
        this._all.delete(worker);
        // An error can still arrive while the thread is being ended; nobody is waiting for it.
        worker.on("error", () => undefined);
        void worker.terminate();
      }
      job.resolve(result);
      this._pump();
      this._scheduleIdleStop();
    };
    const onMessage = (response: SearchResponse): void =>
      finish("failure" in response ? { ok: false, error: response.failure } : response.result, true);
    const onError = (error: Error): void => finish({ ok: false, error: `The search failed: ${error.message}` }, false);
    const onExit = (): void => finish({ ok: false, error: "The search ended before it finished. Try it again." }, false);
    const onAbort = (): void => finish(stopped(), false);
    const timer = setTimeout(() => finish(tooSlow(job.request, this._timeoutMs), false), this._timeoutMs);

    job.signal?.addEventListener("abort", onAbort, { once: true });
    worker.on("message", onMessage).on("error", onError).on("exit", onExit);
    worker.postMessage(job.request);
  }

  private _scheduleIdleStop(): void {
    if (this._idle.length === 0 || this._idle.length !== this._all.size) return;
    this._idleTimer = setTimeout(() => {
      for (const worker of this._idle.splice(0)) {
        this._all.delete(worker);
        void worker.terminate();
      }
    }, IDLE_MS);
    this._idleTimer.unref?.();
  }
}

function stopped(): { ok: false; error: string } {
  return { ok: false, error: "The search was stopped before it finished." };
}

function tooSlow(request: SearchRequest, timeoutMs: number): { ok: false; error: string } {
  const pattern = request.args[2];
  return {
    ok: false,
    error: `The search was stopped after ${Math.round(timeoutMs / 1000)} seconds. Search a narrower path${request.op === "search" ? " or set include" : ""}. `
      + `If the path is already narrow, the pattern ${JSON.stringify(pattern)} probably backtracks: avoid nested repeats such as (a+)+ and several .* in a row.`,
  };
}
