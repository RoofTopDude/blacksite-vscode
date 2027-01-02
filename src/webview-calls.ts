/* Lets a page call the extension and wait for the answer, with Stop. Only the operations named here can
   be reached from the page. */
import * as vscode from "vscode";
import { DatabaseError, type Failure } from "./database/types.js";

export type CallHandler = (input: never, signal: AbortSignal) => Promise<unknown>;

export function asFailure(error: unknown): Failure {
  return error instanceof DatabaseError ? error.failure : { kind: "other", message: error instanceof Error ? error.message : String(error) };
}

export function serveCalls(webview: vscode.Webview, operations: Readonly<Record<string, CallHandler>>): vscode.Disposable {
  const running = new Map<number, AbortController>();
  const receive = webview.onDidReceiveMessage(async (message: unknown) => {
    const { type, call, op, input } = (message ?? {}) as { type?: unknown; call?: unknown; op?: unknown; input?: unknown };
    if (typeof call !== "number") return;
    if (type === "call_stop") { running.get(call)?.abort(); return; }
    if (type !== "call") return;
    const handler = typeof op === "string" && Object.hasOwn(operations, op) ? operations[op] : undefined;
    const stop = new AbortController();
    running.set(call, stop);
    let reply: Record<string, unknown>;
    try {
      if (!handler) throw new Error("This page and the extension are from different versions. Reload the window.");
      reply = { output: await handler(input as never, stop.signal) };
    } catch (error) { reply = { failure: asFailure(error) }; }
    running.delete(call);
    void webview.postMessage({ type: "call_reply", call, ...reply });
  });
  // The page has gone, so nobody is waiting for what it started.
  return new vscode.Disposable(() => { receive.dispose(); for (const stop of running.values()) stop.abort(); });
}
