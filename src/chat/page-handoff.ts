/**
 * What the chat page had on screen when another page took its place, and what it has missed since.
 *
 * Blacksite's pages share one sidebar view, and VS Code can only show a different page there by
 * loading it afresh. For most pages that costs nothing: they are drawn from a store on disk. The
 * chat is different. A reply being written, a half-typed message and the place the user had
 * scrolled to exist only in the page. So the page hands its state over on the way out, the host
 * keeps every message sent while it was away, and the next page starts from the first and replays
 * the second. The result is the page the user left, brought up to date.
 *
 * It lives in memory only. A window reload goes through the saved conversation instead.
 */

type Message = Record<string, unknown>;
interface Missed { message: Message; chars: number }

/** Messages that carry a whole state: only the latest matters to a page that saw none of them. */
const REPLACES_EARLIER: ReadonlySet<unknown> = new Set([
  "session_runtime", "plan_run_state", "attention_state", "settings_data", "approval_mode", "settings_deferred",
  "rewind_points", "research_state", "project_setup_state", "history_data", "key_status_update", "chatgpt_state", "antigravity_state",
  "memory_stats", "preview_assets",
]);

/** Text that arrives a few characters at a time, and can be joined without changing the outcome. */
const JOINS_PREVIOUS: ReadonlySet<unknown> = new Set(["stream_delta", "stream_thinking"]);

/** Past this the page is rebuilt from the conversation instead. Hours of unattended work fit. */
const MAX_MISSED_CHARS = 32_000_000;

export class PageHandoff {
  private _state: string | undefined;
  private _missed: Missed[] = [];
  private _chars = 0;
  private _overflowed = false;
  private _arrived!: () => void;
  private readonly _arrival = new Promise<void>((resolve) => { this._arrived = resolve; });

  constructor(private readonly _maxChars = MAX_MISSED_CHARS) {}

  /** Whether the page handed its state over, which is what makes the rest worth keeping. */
  get usable(): boolean { return this._state !== undefined && !this._overflowed; }

  /** So much was missed that rebuilding is cheaper than replaying. */
  get overflowed(): boolean { return this._overflowed; }

  /** The page's own account of itself. */
  accept(state: unknown): void {
    if (typeof state === "string" && state) this._state = state;
    this._arrived();
  }

  /** Settles when the page has answered, or after `ms` if it does not. */
  async wait(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this._arrival, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
    clearTimeout(timer);
  }

  /** Keep a message the page will not see. */
  record(message: unknown): void {
    if (this._overflowed || !message || typeof message !== "object") return;
    const next = message as Message;
    if (JOINS_PREVIOUS.has(next.type)) {
      const last = this._missed[this._missed.length - 1];
      if (last && last.message.type === next.type && last.message.id === next.id && last.message.laneId === next.laneId) {
        const text = String(next.text ?? "");
        last.message = { ...last.message, text: String(last.message.text ?? "") + text };
        last.chars += text.length;
        this._grow(text.length);
        return;
      }
    } else if (REPLACES_EARLIER.has(next.type)) {
      const earlier = this._missed.findIndex((entry) => entry.message.type === next.type);
      if (earlier >= 0) this._chars -= this._missed.splice(earlier, 1)[0]!.chars;
    }
    const chars = JSON.stringify(next).length;
    this._missed.push({ message: next, chars });
    this._grow(chars);
  }

  /** The messages that bring a new page to where this one would be, or undefined when it has to
   *  be rebuilt from the conversation. */
  replay(): Message[] | undefined {
    return this.usable ? [{ type: "page_resume", state: this._state }, ...this._missed.map((entry) => entry.message)] : undefined;
  }

  private _grow(chars: number): void {
    this._chars += chars;
    if (this._chars <= this._maxChars) return;
    this._overflowed = true;
    this._missed = [];
    this._state = undefined;
  }
}
