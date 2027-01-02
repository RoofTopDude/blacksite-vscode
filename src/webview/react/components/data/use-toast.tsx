import { useCallback, useEffect, useState, type ReactNode } from "react";

/** One short line at the bottom of the page. Said aloud by a screen reader, and gone by itself. */
export function useToast(): { toast: (text: string) => void; shown: ReactNode } {
  const [text, setText] = useState("");
  useEffect(() => {
    if (!text) return;
    const timer = setTimeout(() => setText(""), 2_600);
    return () => clearTimeout(timer);
  }, [text]);
  const toast = useCallback((next: string) => setText(next), []);
  return { toast, shown: <div role="status" aria-live="polite">{text && <div className="dx-toast">{text}</div>}</div> };
}
