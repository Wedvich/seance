import {
  failureReasonText,
  originLabel,
  RequestFailure,
  sentence,
  STARRED_REPOS_KEY,
  STARRED_REPOS_MAX,
  TASK_REQUEST_LIMITS,
  toggledRepos,
  type RelayClient,
} from "@seance/shared";
import type { StarsState } from "./state.ts";
import type { AppState } from "./view.ts";

interface Delta {
  readonly origin: string;
  readonly star: boolean;
}

const CONFLICT = "starred or unstarred elsewhere at the same time — try again";
const UNREADABLE_ANSWER = "The relay's answer was unreadable — reopen to see whether it landed";

function refusalText(code: string): string {
  switch (code) {
    case "store_full":
      return "The relay holds its limit of records";
    case "rate_limited":
      return "Too many writes — try again in a minute";
    case "unbuildable":
    case "too_large":
      return "its origin can't be saved";
    default:
      return `refused (${code})`;
  }
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((origin, i) => origin === b[i]);

/**
 * The app's side of starred repos, apart from `Store`: reads `stars:repos` whenever the socket opens
 * (the read is also the probe for a relay that predates the prefix: it answers `invalid_request`, and then
 * nothing is offered), re-reads on another client's nudge, and writes each toggle by compare-and-set. A
 * toggle is a delta, so a lost race re-reads and applies it once more: it cannot drop another client's
 * star. Nothing is ever pruned: only an owner's toggle removes an origin. Display order only; an origin
 * never leaves this module as anything but a row, and is never logged.
 */
export class StarredReposStore {
  readonly #client: RelayClient;
  readonly #getState: () => AppState;
  readonly #patch: (next: Partial<AppState>) => void;
  /** The last set read or written; empty when none or unreadable. */
  #confirmed: readonly string[] = [];
  /** The relay's version of the key, unreadable record included: a toggle overwrites at it. */
  #version = 0;
  #pending: Delta[] = [];
  #writing = false;
  /** Bumped on every reopen: a read sent on an earlier socket answers for a view since replaced. */
  #generation = 0;
  /** A nudge came while the tab was hidden: showing it again reads, as a reopen does. */
  #missedHidden = false;

  constructor(client: RelayClient, getState: () => AppState, patch: (next: Partial<AppState>) => void) {
    this.#client = client;
    this.#getState = getState;
    this.#patch = patch;
  }

  #show(next: Partial<StarsState>): void {
    const repos = this.#pending.reduce((held, { origin, star }) => toggledRepos(held, origin, star), this.#confirmed);
    this.#patch({ stars: { ...this.#getState().stars, ...next, repos } });
  }

  onOpen(reopened: boolean): void {
    if (reopened) this.#reread();
  }

  /** Shown again on the same socket: reads if a nudge was ignored meanwhile. */
  onShown(): void {
    if (this.#missedHidden) this.#reread();
  }

  dispose(): void {
    this.#generation += 1;
  }

  #reread(): void {
    this.#generation += 1;
    this.#missedHidden = false;
    void this.#read(true);
  }

  /** A `store-changed` nudge: relay plaintext, so only a hint to re-read, and only a newer version is worth it. */
  onStoreChanged(key: string, version: number): void {
    if (key !== STARRED_REPOS_KEY || version <= this.#version) return;
    if (document.visibilityState !== "visible") {
      this.#missedHidden = true;
      return;
    }
    void this.#read();
  }

  /** True when the relay answered. A reopen read takes any version: the relay's storage may have been reset. */
  async #read(reopen = false): Promise<boolean> {
    const generation = this.#generation;
    try {
      const lookup = await this.#client.getStarredRepos();
      if (generation !== this.#generation || lookup === null) return false;
      if (!lookup.ok) {
        if (lookup.code !== "invalid_request") return false;
        // A relay that predates `stars:` calls the key no key.
        this.#confirmed = [];
        this.#version = 0;
        this.#show({ offered: false, unreadable: false });
        return true;
      }
      // Versions only move forward: a read resolving late must not put back what a newer one showed.
      if (!reopen && lookup.version < this.#version) return true;
      this.#version = lookup.version;
      const readable = lookup.entry !== null && "repos" in lookup.entry ? lookup.entry : null;
      this.#confirmed = readable === null ? [] : readable.repos;
      this.#show({ offered: true, unreadable: lookup.entry !== null && readable === null });
      return true;
    } catch (err) {
      if (!(err instanceof RequestFailure)) throw err;
      return false;
    }
  }

  /** Stars or unstars `origin`; nothing when the relay doesn't offer stars. */
  toggle(origin: string): void {
    const { stars } = this.#getState();
    if (!stars.offered) return;
    const star = !stars.repos.includes(origin);
    if (star && stars.repos.length >= STARRED_REPOS_MAX) {
      this.#show({ notice: `At most ${STARRED_REPOS_MAX} repos can be starred — unstar one first` });
      return;
    }
    if (star && origin.length > TASK_REQUEST_LIMITS.repo) {
      this.#show({ notice: "Couldn't star this repo: its origin is too long to save" });
      return;
    }
    this.#pending.push({ origin, star });
    this.#show({ notice: null });
    void this.#drain();
  }

  clearNotice(): void {
    this.#show({ notice: null });
  }

  /** Drops the head delta: the row goes back and a sentence says why. */
  #drop(reason: string): void {
    const [delta] = this.#pending.splice(0, 1);
    if (delta === undefined) return;
    const verb = delta.star ? "star" : "unstar";
    this.#show({ notice: `Couldn't ${verb} ${originLabel(delta.origin)}: ${reason}` });
  }

  /** One write at a time, each at the version the last one left. */
  async #drain(): Promise<void> {
    if (this.#writing) return;
    this.#writing = true;
    try {
      while (this.#pending[0] !== undefined) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- one write at a time
          await this.#writeHead();
        } catch {
          // A seal or WebCrypto failure: never a phantom star, and never retried by itself.
          this.#drop("it could not be sealed");
        }
        this.#show({});
      }
    } finally {
      this.#writing = false;
    }
  }

  async #writeHead(): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const delta = this.#pending[0];
      if (delta === undefined) return;
      const next = toggledRepos(this.#confirmed, delta.origin, delta.star);
      if (sameSet(next, this.#confirmed)) {
        this.#pending.shift();
        return;
      }
      if (delta.star && next.length > STARRED_REPOS_MAX) {
        // Another device filled the record since toggle() checked this device's copy.
        this.#drop(`at most ${STARRED_REPOS_MAX} repos can be starred`);
        return;
      }
      let written;
      try {
        // oxlint-disable-next-line no-await-in-loop -- the retry is against the re-read set
        written = await this.#client.putStarredRepos(next, this.#version);
      } catch (err) {
        if (!(err instanceof RequestFailure)) throw err;
        this.#drop(sentence(failureReasonText(err)));
        return;
      }
      if (written === null) {
        this.#drop(UNREADABLE_ANSWER);
        return;
      }
      if (written.ok) {
        this.#confirmed = written.record.repos;
        this.#version = written.record.version;
        this.#pending.shift();
        // What was unreadable is replaced.
        this.#show({ unreadable: false });
        return;
      }
      if (written.code === "version_conflict") {
        // oxlint-disable-next-line no-await-in-loop -- the delta is re-applied to what the relay holds now
        const answered = await this.#read();
        if (answered && attempt === 0) continue;
        this.#drop(CONFLICT);
        return;
      }
      if (written.code === "invalid_request") {
        // The relay rolled back to one without `stars:`.
        this.#pending = [];
        this.#confirmed = [];
        this.#version = 0;
        this.#show({ offered: false, unreadable: false });
        return;
      }
      this.#drop(refusalText(written.code));
      return;
    }
  }
}
