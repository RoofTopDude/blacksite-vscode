import { useEffect, useRef, useState } from "react";

const reducedMotion = (): boolean =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * A number that eases to each new value instead of jumping to it, so a counter that changes
 * while you watch (tool calls, tokens, spend) reads as movement rather than a flicker. The first
 * value shows as is; reduced motion, and values that are not finite, skip the easing.
 */
export function useTweenedNumber(target: number, durationMs = 480): number {
  const [shown, setShown] = useState(target);
  const current = useRef(target);
  useEffect(() => {
    const from = current.current;
    if (from === target || !Number.isFinite(target) || !Number.isFinite(from) || reducedMotion()) {
      current.current = target;
      setShown(target);
      return;
    }
    const start = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const t = Math.min((now - start) / durationMs, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      const value = from + (target - from) * eased;
      current.current = value;
      setShown(value);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [target, durationMs]);
  return shown;
}

/** Renders `value` through `format`, easing between values. Integers by default. */
export function Ticker({ value, format = (n: number) => String(Math.round(n)) }: { value: number; format?: (n: number) => string }) {
  return format(useTweenedNumber(value));
}
