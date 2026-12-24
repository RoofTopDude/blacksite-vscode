import { useCallback, useState } from "react";
import { readUiState, writeUiState } from "./bridge";

/**
 * Form state that survives the page being reloaded.
 *
 * Work and Library show one surface at a time, so changing tab reloads the page. Half-written
 * text must still be there on the way back. Pass no key to keep the value in memory only.
 */
export function useDraft<T>(key: string | undefined, initial: T | (() => T)): [T, (next: T | ((current: T) => T)) => void, () => void] {
  const first = (): T => (typeof initial === "function" ? (initial as () => T)() : initial);
  const [value, setValue] = useState<T>(() => {
    const saved = key ? readUiState<{ value?: T }>(key, {}).value : undefined;
    return saved === undefined ? first() : saved;
  });
  const set = useCallback((next: T | ((current: T) => T)) => {
    setValue((current) => {
      const resolved = typeof next === "function" ? (next as (current: T) => T)(current) : next;
      if (key) writeUiState(key, { value: resolved });
      return resolved;
    });
  }, [key]);
  const clear = useCallback(() => { if (key) writeUiState(key, {}); }, [key]);
  return [value, set, clear];
}
