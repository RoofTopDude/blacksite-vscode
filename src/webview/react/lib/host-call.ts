/* Asks the extension for something and waits for the answer (src/webview-calls.ts is the other end). */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Failure } from "../../../database/types";
import { onMessage, post } from "./bridge";

export class CallError extends Error {
  constructor(readonly failure: Failure) { super(failure.message); this.name = "CallError"; }
}

const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let next = 1;
let listening = false;

export function call<T>(op: string, input?: unknown, signal?: AbortSignal): Promise<T> {
  if (!listening) {
    listening = true;
    onMessage((message: { type: string; call?: number; output?: unknown; failure?: Failure }) => {
      if (message.type !== "call_reply" || message.call === undefined) return;
      const entry = waiting.get(message.call);
      waiting.delete(message.call);
      if (message.failure) entry?.reject(new CallError(message.failure));
      else entry?.resolve(message.output);
    });
  }
  const id = next++;
  return new Promise<T>((resolve, reject) => {
    waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
    signal?.addEventListener("abort", () => post({ type: "call_stop", call: id }), { once: true });
    post({ type: "call", call: id, op, input });
  });
}

export const asFailure = (error: unknown): Failure =>
  error instanceof CallError ? error.failure : { kind: "other", message: error instanceof Error ? error.message : String(error) };

export interface Task<T> { value: T | undefined; failure: Failure | undefined; busy: boolean }

/**
 * Runs something the page is waiting for. Only the latest run counts: starting another, or leaving,
 * stops the one before it. What was shown stays until the new answer arrives, so nothing flickers.
 */
export function useTask<T>(): Task<T> & { run: (work: (signal: AbortSignal) => Promise<T>) => Promise<T | undefined>; stop: () => void; clear: () => void } {
  const [state, setState] = useState<Task<T>>({ value: undefined, failure: undefined, busy: false });
  const current = useRef<AbortController | undefined>(undefined);
  const stop = useCallback(() => { current.current?.abort(); }, []);
  const run = useCallback(async (work: (signal: AbortSignal) => Promise<T>) => {
    current.current?.abort();
    const mine = new AbortController();
    current.current = mine;
    setState((before) => ({ ...before, failure: undefined, busy: true }));
    try {
      const value = await work(mine.signal);
      if (current.current === mine) setState({ value, failure: undefined, busy: false });
      return current.current === mine ? value : undefined;
    } catch (error) {
      if (current.current === mine) setState((before) => ({ ...before, failure: asFailure(error), busy: false }));
      return undefined;
    }
  }, []);
  const clear = useCallback(() => { current.current?.abort(); current.current = undefined; setState({ value: undefined, failure: undefined, busy: false }); }, []);
  useEffect(() => () => { current.current?.abort(); current.current = undefined; }, []);
  return { ...state, run, stop, clear };
}
