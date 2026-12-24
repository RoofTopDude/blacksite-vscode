import type { StarterPrompt } from "./StarterPrompts";
import { Welcome } from "./Welcome";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ChevronUp } from "lucide-react";
import { onHandover, store as chatStore, useStore, type ReadingPlace } from "@/lib/store";
import { ErrorCard } from "./ErrorCard";
import { Turn } from "./Turn";
import { transcriptFollow } from "@/lib/transcript-follow";

/* Long-horizon sessions can accumulate hundreds of turns; rendering them all
   puts thousands of animated nodes in the webview and kills scrolling long
   before the agent stops. Only the most recent window is mounted — older turns
   stay in the chat model and page in through "Show earlier". */
const WINDOW_INITIAL = 30;
const WINDOW_STEP = 50;

/* Text above the reader can still change height just after the transcript is drawn again (Markdown
   and highlighting arrive a moment later), so a restored place is held for this long. */
const HOLD_PLACE_MS = 1500;

/** Which turn is at the top of the view, and where. Null at the end, where the view follows along. */
function readingPlace(el: HTMLElement, stuck: boolean, shown: number): ReadingPlace | null {
  if (stuck) return null;
  const top = el.getBoundingClientRect().top;
  for (const turn of el.querySelectorAll<HTMLElement>('[id^="turn-"]')) {
    const box = turn.getBoundingClientRect();
    if (box.bottom > top) return { turnId: turn.id.slice("turn-".length), offset: box.top - top, shown };
  }
  return null;
}

export function Transcript({ onStarter }: { onStarter: (prompt: StarterPrompt) => void }) {
  const store = useStore();
  const turns = store.chat.turns;
  const scrollRef = useRef<HTMLDivElement>(null);
  // Where the reader was when this view was last on screen, if they were not at the end.
  const [resume] = useState(() => {
    const place = store.readingPlace;
    const at = place ? turns.findIndex((turn) => turn.id === place.turnId) : -1;
    const found = place && at >= 0 ? { ...place, shown: Math.max(place.shown, turns.length - at) } : null;
    transcriptFollow.current = !found;
    return found;
  });
  const stick = transcriptFollow;
  // Mirrors `stick` as render state — a ref alone can't trigger the "jump to live"
  // button to appear/disappear as the user scrolls.
  const [stuck, setStuck] = useState(!resume);
  const [visible, setVisible] = useState(resume?.shown ?? WINDOW_INITIAL);
  // Scroll anchor for prepends: expanding the window grows content above the
  // viewport, so scrollTop must shift by the growth or the view visibly jumps.
  const prepend = useRef<{ height: number; top: number } | null>(null);
  const prevLen = useRef(turns.length);

  // A shrinking turn list means a new or restored conversation — reset the window.
  useEffect(() => {
    if (turns.length < prevLen.current) setVisible(WINDOW_INITIAL);
    prevLen.current = turns.length;
  }, [turns.length]);

  const hiddenCount = Math.max(turns.length - visible, 0);
  const shownTurns = hiddenCount > 0 ? turns.slice(hiddenCount) : turns;

  function onScroll(): void {
    const el = scrollRef.current;
    if (!el) return;
    const isStuck = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    stick.current = isStuck;
    setStuck(isStuck);
  }

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (prepend.current) {
      el.scrollTop = prepend.current.top + (el.scrollHeight - prepend.current.height);
      prepend.current = null;
      return;
    }
    if (stick.current) el.scrollTop = el.scrollHeight;
  });

  const sentCount = useRef(store.chat.userTurnCount);
  useEffect(() => {
    if (sentCount.current === store.chat.userTurnCount) return;
    sentCount.current = store.chat.userTurnCount;
    stick.current = true;
    setStuck(true);
  }, [store.chat.userTurnCount]);

  // Put the reader back, and hold them there until the text settles or they move.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !resume) return;
    const place = (): void => {
      const turn = document.getElementById(`turn-${resume.turnId}`);
      if (turn) el.scrollTop += turn.getBoundingClientRect().top - el.getBoundingClientRect().top - resume.offset;
    };
    place();
    const content = new ResizeObserver(place);
    if (el.firstElementChild) content.observe(el.firstElementChild);
    const release = (): void => { content.disconnect(); clearTimeout(timer); };
    const timer = setTimeout(release, HOLD_PLACE_MS);
    const moves = ["wheel", "pointerdown", "keydown"] as const;
    for (const move of moves) el.addEventListener(move, release, { once: true, passive: true });
    return () => {
      release();
      for (const move of moves) el.removeEventListener(move, release);
    };
  }, [resume]);

  // Remember the place on the way out, whether to Settings or to another page.
  const shownCount = useRef(visible);
  shownCount.current = visible;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const capture = (): void => { chatStore.readingPlace = readingPlace(el, stick.current, shownCount.current); };
    const off = onHandover(capture);
    return () => { capture(); off(); };
  }, []);

  function showEarlier(): void {
    const el = scrollRef.current;
    if (el) prepend.current = { height: el.scrollHeight, top: el.scrollTop };
    setVisible((v) => v + WINDOW_STEP);
  }

  function jumpToLive(): void {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stick.current = true;
    setStuck(true);
  }

  const showJump = !stuck && turns.length > 0;

  return (
    <div className="relative flex flex-1 flex-col overflow-hidden">
      <div ref={scrollRef} onScroll={onScroll} className="transcript flex-1 overflow-y-auto">
        {store.chat.hasMessages && turns.length > 0 ? (
          <div className="flex flex-col gap-5">
            {hiddenCount > 0 && (
              <button
                type="button"
                onClick={showEarlier}
                className="text-action mx-auto flex items-center gap-1.5"
              >
                <ChevronUp className="size-3" />
                Show earlier · {hiddenCount} more {hiddenCount === 1 ? "turn" : "turns"}
              </button>
            )}
            {shownTurns.map((turn) => <Turn key={turn.id} turn={turn} rev={turn.rev ?? 0} allRev={store.renderRev} />)}
            {store.chat.problem && <ErrorCard problem={store.chat.problem} resumable={false} interactive={!store.chat.running} />}
          </div>
        ) : (
          store.restored && <Welcome onStarter={onStarter} entrance={store.pageKey === 0} />
        )}
      </div>

      {showJump && (
        <button
          type="button"
          onClick={jumpToLive}
          className="jump fade-in"
        >
          <ArrowDown className="size-3.5" />
          {store.chat.running ? "Jump to live" : "Jump to latest"}
        </button>
      )}
    </div>
  );
}
