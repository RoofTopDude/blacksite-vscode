/**
 * The one owner of the chat's live agent session.
 *
 * A settings change has to rebuild the session, because the model, limits and prompt are fixed when
 * it is built. Dropping it on the spot is only safe while nothing is running: a run keeps its own
 * reference and carries on, but everything that asks "what is the current session" (the approval
 * reviewer looking up what the user asked for, a message typed mid-run, the spend ceiling) would
 * find nothing, or start a second session beside the first.
 *
 * So a change during a run only marks the session stale. The run finishes on the settings it
 * started with, and `settle()` drops the session once the turn is over; the next turn is built from
 * the new ones.
 */
export class SessionSlot<T extends object> {
  private _current: T | null = null;
  private _stale = false;
  private _generation = 0;
  /** Sessions whose conversation the user has left. A run still winding down in one of them must
   *  not write itself back as the active conversation. */
  private readonly _abandoned = new WeakSet<T>();

  /** `_onDeferred` hears when a change starts waiting for the run to end, and when it is over. */
  constructor(private readonly _isBusy: () => boolean, private readonly _onDeferred: (waiting: boolean) => void = () => undefined) {}

  /** The session everything outside the run should talk to. */
  get current(): T | null { return this._current; }

  /** Counts configuration changes; pass the value read before building a session to {@link adopt}. */
  get generation(): number { return this._generation; }

  /** Whether the current session was built from settings that have since changed. */
  get stale(): boolean { return this._stale; }

  /** Make a newly built session the current one. `generation` is the count read before the build
   *  began: if settings changed while it was being built, it is already stale. */
  adopt(session: T, generation = this._generation): T {
    this._current = session;
    this._stale = generation !== this._generation;
    return session;
  }

  /** The settings a session is built from changed. */
  invalidate(): void {
    this._generation++;
    if (!this._current) return;
    if (!this._isBusy()) this._drop();
    else if (!this._stale) {
      this._stale = true;
      this._onDeferred(true);
    }
  }

  /** The user left this conversation (new chat, another session opened). */
  abandon(): void {
    if (this._current) this._abandoned.add(this._current);
    this._drop();
  }

  isAbandoned(session: T): boolean { return this._abandoned.has(session); }

  /** Call when a turn has fully ended: a session kept only for that run is dropped now. */
  settle(): void {
    if (this._stale && !this._isBusy()) this._drop();
  }

  private _drop(): void {
    this._current = null;
    if (this._stale) this._onDeferred(false);
    this._stale = false;
  }
}
