import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/* Matches --dur-3 in theme.chat.css, plus a frame of slack, so the unmount after a close lands
   once the height transition has finished. */
export const UNFOLD_SETTLE_MS = 300;

/**
 * An animated disclosure body. `{open && <div className="reveal-in">…}` faded content in and
 * then snapped it shut, and the rows below jumped both ways. This opens and closes by height and
 * opacity in both directions (a 0fr → 1fr grid row, so the content's natural height is never
 * measured).
 *
 * Children mount in the same render that opens it, so code that looks for them right after
 * (focus, scroll to a setting) still finds them, and they unmount once the close has finished,
 * so a folded tool row in a long transcript still renders nothing. While it moves, the body
 * clips; once settled it stops clipping, so focus rings and popovers inside are not cut off.
 * Reduced motion turns the transition off in CSS and the timer still finishes the close.
 *
 * `className` styles the content wrapper (padding, gap, layout). The two outer elements are
 * structural and must carry no padding, or the collapsed row cannot reach zero height.
 * `outerClassName` is for placement in the parent: in a flex column with a gap, a negative top
 * margin there plus the same padding in `className` moves the gap inside the animated area, so
 * it grows with the content instead of appearing at once.
 */
export function Unfold({ open, children, className, outerClassName, id }: {
  open: boolean;
  children: ReactNode;
  className?: string;
  outerClassName?: string;
  id?: string;
}) {
  const [present, setPresent] = useState(open);
  const [expanded, setExpanded] = useState(open);
  const [settled, setSettled] = useState(open);
  const first = useRef(true);
  // Derived during render, not in an effect, so the children exist in the commit that opens it.
  if (open && !present) setPresent(true);

  useEffect(() => {
    if (first.current) { first.current = false; return; }
    setSettled(false);
    // Two frames: the first paints the collapsed row of a fresh mount, the second animates from it.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setExpanded(open)); });
    const timer = window.setTimeout(() => {
      if (open) setSettled(true);
      else setPresent(false);
    }, UNFOLD_SETTLE_MS);
    return () => { cancelAnimationFrame(frame); window.clearTimeout(timer); };
  }, [open]);

  if (!present) return null;
  return (
    <div className={cn("unfold", outerClassName)} id={id} data-expanded={expanded || undefined} data-settled={settled || undefined} aria-hidden={!open || undefined}>
      <div className="unfold-clip">
        <div className={cn("unfold-body", className)}>{children}</div>
      </div>
    </div>
  );
}
