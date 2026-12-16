import {
  SESSION_VIEW_RENEW_MS,
  type SessionDigest,
  type SessionViewOp,
  type SessionViewResponse,
} from "@seance/shared";

/**
 * One panel's lease on a pane's live view (docs/session-view.md D4): opened while the panel shows and the page is
 * visible, renewed every `SESSION_VIEW_RENEW_MS`, closed on hide or close. A lapsed one (`expired`, a daemon restart)
 * is opened again; a renew nobody answered is tried at the next tick, the lease outliving two misses. The clock is
 * injected, so every window here is the test's.
 */

export interface LeaseDeps {
  /** The lease's own id, the same for every opening of this panel. */
  readonly lease: string;
  /** The store's `sessionView` for this panel's pane: null for no answer, or a machine that offers no view. */
  readonly request: (op: SessionViewOp, lease: string) => Promise<SessionViewResponse | null>;
  /** Runs `fn` every `ms` until the returned cancel. */
  readonly every: (ms: number, fn: () => void) => () => void;
  /** An opening landed: where the stream picks up, and the digest to start from. */
  readonly onOpened: (seq: number, sessionDigest: SessionDigest | null) => void;
  /** The view cannot be had, in words; it stays so until the panel shows again. */
  readonly onFailed: (text: string) => void;
}

/** What the panel says when a lease cannot be had. */
export function leaseFailure(reply: SessionViewResponse | null): string {
  if (reply === null) return "Couldn't reach its machine";
  if (reply.ok) return "";
  switch (reply.code) {
    case "not_found":
      return "That session is no longer running";
    case "full":
      return "Too many views of this session are open";
    case "unsupported":
      return "Its machine can't stream sessions";
    default:
      return "Couldn't open the live view";
  }
}

export class ViewLease {
  readonly #deps: LeaseDeps;
  #shown = false;
  /** Bumped at every show and hide, so an answer to an older opening is dropped. */
  #turn = 0;
  #cancelRenew: (() => void) | null = null;

  constructor(deps: LeaseDeps) {
    this.#deps = deps;
  }

  /** The panel shows (opened, or the page came back into view): open the lease. */
  show(): void {
    if (this.#shown) return;
    this.#shown = true;
    void this.#open(++this.#turn);
  }

  /** The panel hid (closed, or the page went out of view): stop renewing and let the lease go. */
  hide(): void {
    if (!this.#shown) return;
    this.#shown = false;
    this.#turn += 1;
    this.#cancelRenew?.();
    this.#cancelRenew = null;
    void this.#deps.request("close", this.#deps.lease);
  }

  async #open(turn: number): Promise<void> {
    const reply = await this.#deps.request("open", this.#deps.lease);
    if (turn !== this.#turn) {
      // Hidden while it was opening: the close went first and may have found nothing, so this one follows it.
      if (reply?.ok === true && !this.#shown) void this.#deps.request("close", this.#deps.lease);
      return;
    }
    if (reply === null || !reply.ok) {
      this.#deps.onFailed(leaseFailure(reply));
      // No answer is most often the relay away for a moment (a phone waking): tried again at the next tick, as a renew
      // nobody answered is. A refusal stands until the panel shows again.
      if (reply === null) {
        this.#cancelRenew?.();
        this.#cancelRenew = this.#deps.every(SESSION_VIEW_RENEW_MS, () => void this.#open(turn));
      }
      return;
    }
    this.#deps.onOpened(reply.seq ?? 0, reply.sessionDigest ?? null);
    this.#cancelRenew?.();
    this.#cancelRenew = this.#deps.every(SESSION_VIEW_RENEW_MS, () => void this.#renew(turn));
  }

  async #renew(turn: number): Promise<void> {
    const reply = await this.#deps.request("renew", this.#deps.lease);
    if (turn !== this.#turn || reply === null || reply.ok) return;
    this.#cancelRenew?.();
    this.#cancelRenew = null;
    if (reply.code === "expired") {
      void this.#open(turn);
      return;
    }
    this.#deps.onFailed(leaseFailure(reply));
  }
}
