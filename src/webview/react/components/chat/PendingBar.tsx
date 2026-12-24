import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { actions, useStore } from "@/lib/store";
import { pendingItemsOf, type PendingItem } from "@/lib/chat-model";
import { useBrowserGates } from "@/lib/research-store";
import { ApprovalButtons } from "./ApprovalButtons";
import { ApprovalDiffs } from "./ApprovalDiffs";
import { BrowserProposalBody, BrowserProposalPlaceholder } from "./BrowserApprovals";
import { QuestionSetBody } from "./QuestionCard";

/** The one thing worth knowing about the operation before reading it. An ordinary command or edit
 *  needs no label; a binary nobody recognizes, or something destructive, does. */
function caution(item: PendingItem): { text: string; tone: string } | null {
  if (item.unrecognized) return { text: "Unrecognized command", tone: "text-[color:var(--s-warn)]" };
  if (item.tier === "destructive") return { text: "Destructive", tone: "text-[color:var(--s-err)]" };
  return null;
}

function Approval({ item }: { item: PendingItem }) {
  const warning = caution(item);
  return (
    <div className="flex flex-col gap-2.5">
      <div>
        {/* pre-line: an edit's description is a headline and a line per file, and a sequence's is
            a line per gated step. */}
        <div className="flex items-baseline gap-3">
          <div className="min-w-0 flex-1 whitespace-pre-line text-base font-medium leading-snug text-foreground [overflow-wrap:anywhere]">{item.title}</div>
          {item.turnId && <button type="button" className="text-action shrink-0" onClick={() => actions.revealToolCall(item.toolCallId)} title="Show this step in the conversation">Details</button>}
        </div>
        {(warning || item.rationale) && (
          <p className="mt-1 text-sm leading-snug text-muted-foreground">
            {warning && <span className={warning.tone}>{warning.text}{item.rationale ? ". " : ""}</span>}
            {item.rationale}
          </p>
        )}
        {item.reviewNote && <p className="mt-1 text-sm leading-snug text-muted-foreground">Auto mode asks: {item.reviewNote}</p>}
      </div>
      {item.previews && item.previews.length > 0 && <ApprovalDiffs previews={item.previews} />}
      <ApprovalButtons turnId={item.turnId} toolCallId={item.toolCallId} rule={item.rule} choices={item.choices} />
    </div>
  );
}

function Web({ item }: { item: PendingItem }) {
  return (
    <div className="flex flex-col gap-2.5">
      <div>
        <div className="text-xs text-muted-foreground">Web access</div>
        <div className="text-base font-medium leading-snug text-foreground [overflow-wrap:anywhere]">{item.title}</div>
      </div>
      {item.proposal ? <BrowserProposalBody key={item.proposal.id} proposal={item.proposal} /> : <BrowserProposalPlaceholder />}
    </div>
  );
}

/**
 * What the agent needs from you, above the composer wherever the transcript is scrolled: its
 * questions, approvals and web requests, the oldest first and one at a time.
 */
export function PendingBar() {
  const store = useStore();
  // Web approvals arrive on their own channel but queue here with everything else.
  const items = pendingItemsOf(store.chat, useBrowserGates());
  const [index, setIndex] = useState(0);
  // Back to the oldest whenever the set changes: answering one would otherwise leave this
  // pointing at whichever of the others happened to take its place.
  useEffect(() => { setIndex(0); }, [items.length]);

  if (items.length === 0) return null;
  const at = index % items.length;
  const item = items[at]!;
  const from = item.laneLabel;
  return (
    <section className="request step-in" key={item.toolCallId} aria-label="Waiting for you">
      {(items.length > 1 || from) && (
        <div className="request-head">
          {from && <span className="min-w-0 truncate">From {from}</span>}
          {items.length > 1 && (
            <span className="ml-auto flex shrink-0 items-center gap-1">
              <button type="button" onClick={() => setIndex((at - 1 + items.length) % items.length)} className="icon-button size-6" title="Previous request" aria-label="Previous request"><ChevronLeft className="size-3.5" /></button>
              <span className="tabular-nums">{at + 1} of {items.length}</span>
              <button type="button" onClick={() => setIndex((at + 1) % items.length)} className="icon-button size-6" title="Next request" aria-label="Next request"><ChevronRight className="size-3.5" /></button>
            </span>
          )}
        </div>
      )}
      {/* Its own scroll region, so a long set of questions never pushes the composer off screen. */}
      <div className="request-body">
        {item.kind === "question" && item.questions
          ? <QuestionSetBody turnId={item.turnId} toolCallId={item.toolCallId} items={item.questions} />
          : item.kind === "browser" ? <Web item={item} /> : <Approval item={item} />}
      </div>
    </section>
  );
}
