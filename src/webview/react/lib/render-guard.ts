/* The webview half of the render guard (the host half is src/render-guard-store.ts).

   Before a heavy piece of Markdown is drawn — a long reply, or one with diagrams or charts — its
   key is sent to the host, which writes it to disk and answers. Only then is it drawn richly; until
   the answer (or a short timeout) it shows as plain text. Once it has been drawn and painted, the
   key is released. A key the host still had pending when the window died comes back in the
   quarantine list, and that piece is shown as plain text with a button to draw it anyway, so a
   reply that crashes the window cannot do it again every time the conversation is restored.

   Only the chat opts in (components/chat/Markdown.tsx). Other panels have no host handler, and
   their Markdown draws exactly as before. */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { post } from "./bridge";

/** Without an answer by then the drawing goes ahead: a guard must never be the thing that stalls. */
const ARM_TIMEOUT_MS = 400;
/** Above this, the parse, sanitize and layout of one reply is heavy enough to be worth guarding. */
const HEAVY_CHARS = 12_000;
const HEAVY_FENCES = 16;
const DRAWN_FENCE = /^ {0,3}(?:```|~~~)\s*(?:mermaid|chart)\b/im;

const quarantined = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

const waiting = new Map<string, Array<() => void>>();
const armBatch: string[] = [];
const releaseBatch: string[] = [];
let flushScheduled = false;
/** Release functions for keys that are drawing now, called once their drawing is painted. */
const pendingFinish = new Map<string, () => void>();

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function flush(): void {
  flushScheduled = false;
  if (armBatch.length) post({ type: "render_guard_arm", keys: armBatch.splice(0) });
  if (releaseBatch.length) post({ type: "render_guard_release", keys: releaseBatch.splice(0) });
}

function schedule(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(flush);
}

/** FNV-1a over the text plus its length: stable across reloads, cheap for a 250k reply. */
export function renderKey(raw: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(36)}-${raw.length.toString(36)}`;
}

/** Whether drawing this Markdown is heavy enough to guard. */
export function isHeavyMarkdown(raw: string): boolean {
  if (raw.length > HEAVY_CHARS) return true;
  if (DRAWN_FENCE.test(raw)) return true;
  let fences = 0;
  for (let at = raw.indexOf("```"); at !== -1; at = raw.indexOf("```", at + 3)) {
    if (++fences > HEAVY_FENCES * 2) return true;
  }
  return false;
}

/** Host → webview: the full quarantine list. */
export function setQuarantine(keys: unknown): void {
  quarantined.clear();
  if (Array.isArray(keys)) for (const key of keys) if (typeof key === "string") quarantined.add(key);
  notify();
}

/** Host → webview: these keys are on disk; the drawing may start. */
export function noteArmed(keys: unknown): void {
  if (!Array.isArray(keys)) return;
  for (const key of keys) {
    if (typeof key !== "string") continue;
    for (const resolve of waiting.get(key) ?? []) resolve();
    waiting.delete(key);
  }
}

export function isQuarantined(key: string): boolean {
  return quarantined.has(key);
}

function arm(key: string): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const list = waiting.get(key) ?? [];
    list.push(done);
    waiting.set(key, list);
    armBatch.push(key);
    schedule();
    setTimeout(done, ARM_TIMEOUT_MS);
  });
}

function release(key: string): void {
  releaseBatch.push(key);
  schedule();
}

/** Resolve after the next frame has been painted, which is where a GPU or layout failure shows. */
export function afterPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== "function") { setTimeout(resolve, 0); return; }
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

export type GuardPhase = "rich" | "waiting" | "quarantined";

export interface RenderGuardState {
  /** "rich": draw it. "waiting": the host has not confirmed yet. "quarantined": plain text. */
  phase: GuardPhase;
  /** Call once the rich drawing has been painted (diagrams included). */
  finished: (work?: Promise<unknown>) => void;
  /** Draw a quarantined piece anyway. */
  drawAnyway: () => void;
}

const NOOP_STATE: RenderGuardState = { phase: "rich", finished: () => undefined, drawAnyway: () => undefined };

/**
 * Guard drawing `raw`. With `enabled` false, or for light content, this is always "rich" and does
 * nothing. Otherwise the piece starts as "waiting" (or "quarantined"), becomes "rich" once the host
 * has the key on disk, and the caller reports back through `finished` when the drawing is done.
 */
export function useRenderGuard(raw: string, enabled: boolean): RenderGuardState {
  useSyncExternalStore(subscribe, () => version, () => version);
  const heavy = enabled && raw.length > 0 && isHeavyMarkdown(raw);
  const key = heavy ? renderKey(raw) : "";
  const [armedKey, setArmedKey] = useState("");
  const [overridden, setOverridden] = useState("");
  const blocked = heavy && quarantined.has(key) && overridden !== key;

  useEffect(() => {
    if (!heavy || blocked || armedKey === key) return;
    let current = true;
    void arm(key).then(() => { if (current) setArmedKey(key); });
    return () => { current = false; };
  }, [heavy, blocked, key, armedKey]);

  // A piece that unmounts (or changes) before it finished drawing was not a crash.
  useEffect(() => {
    if (!heavy || armedKey !== key) return;
    let released = false;
    const releaseOnce = (): void => {
      if (released) return;
      released = true;
      release(key);
    };
    pendingFinish.set(key, releaseOnce);
    return () => {
      pendingFinish.delete(key);
      releaseOnce();
    };
  }, [heavy, key, armedKey]);

  const finished = useCallback((work?: Promise<unknown>) => {
    if (!heavy) return;
    void Promise.resolve(work).catch(() => undefined).then(afterPaint).then(() => {
      pendingFinish.get(key)?.();
    });
  }, [heavy, key]);

  const drawAnyway = useCallback(() => {
    if (!key) return;
    post({ type: "render_guard_unquarantine", key });
    quarantined.delete(key);
    setOverridden(key);
    notify();
  }, [key]);

  if (!heavy) return NOOP_STATE;
  const phase: GuardPhase = blocked ? "quarantined" : armedKey === key ? "rich" : "waiting";
  return { phase, finished, drawAnyway };
}
