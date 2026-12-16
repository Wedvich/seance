import {
  EVENT_BATCH_BYTES,
  EVENT_BATCH_MAX,
  SESSION_VIEW_BATCH_MS,
  SESSION_VIEW_LEASE_MS,
  SESSION_VIEW_LEASES_MAX,
  SESSION_VIEW_LEASES_PER_PANE,
  type SessionDigestResponse,
  type SessionModelEvent,
  type SessionViewEvent,
  type SessionViewRequest,
  type SessionViewResponse,
} from "@seance/shared";

/**
 * The owner's live view of a session (docs/session-view.md D4; DESIGN.md "The live view is display for the owner's
 * open panel only"): the leases an app holds on a pane, and the stream of that pane's level-2 events to it while one is
 * open. Memory only, and nothing kept past a batch: no history, no buffer for a later viewer, nothing written. A lease
 * decides only whether events are sent; it binds, routes, moves, settles and alerts nothing. Nothing here logs: every
 * event is session text.
 */

/** An event as an adapter hands it in: the daemon stamps `seq` and `at` (docs/session-events.md SE1). */
export type UnstampedEvent = SessionModelEvent extends infer E
  ? E extends SessionModelEvent
    ? Omit<E, "seq" | "at">
    : never
  : never;

/** Where a batch came from: a session's own frame is held to `FRAME_BATCHES_PER_SECOND`; the daemon's own reads are not. */
export type EventSource = "frame" | "daemon";

/** At most this many frames' batches a second per pane are taken (docs/session-events.md SE3); the rest are a gap. */
export const FRAME_BATCHES_PER_SECOND = 4;

/** A one-shot timer the stream runs on, injected so a test drives every window; it answers its own cancel. */
export type ViewTimer = (fn: () => void, ms: number) => () => void;

const realTimer: ViewTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

const NO_TIMER = (): void => {};

export interface SessionViewsDeps {
  /** Whether a session is live in that pane now, as `sessions` lists it. */
  readonly livePane: (pane: string) => Promise<boolean>;
  /** The pane's session digest, as the owner's `session-digest` reads it: the snapshot an `open` answers with. */
  readonly sessionDigest: (pane: string) => Promise<SessionDigestResponse>;
  /** Seals one batch to the app and sends it; false when it could not leave (no relay connection). */
  readonly send: (frame: SessionViewEvent) => Promise<boolean>;
  readonly now?: () => number;
  readonly timer?: ViewTimer;
}

export interface SessionViews {
  /** The owner's `session-view` (the handler has already checked it is sealed by an app on the relay leg). */
  readonly request: (request: SessionViewRequest) => Promise<SessionViewResponse>;
  /** A pane's events, stamped and queued for each of its open leases; dropped at once when it has none. */
  readonly publish: (pane: string, events: readonly UnstampedEvent[], source: EventSource) => void;
  /** How many open leases the pane has. */
  readonly viewers: (pane: string) => number;
  /** Calls `onCount` with the pane's count now and at each change, until the returned function is called. */
  readonly watch: (pane: string, onCount: (viewers: number) => void) => () => void;
  readonly stop: () => void;
}

interface Lease {
  readonly id: string;
  readonly pane: string;
  cancelExpiry: () => void;
  /** Stamped events not yet sent, in `seq` order. */
  buffer: SessionModelEvent[];
  bytes: number;
  /** Cancels the armed batch; null while none is armed. */
  cancelFlush: (() => void) | null;
  /** `now()` at the last batch sent: the next waits `SESSION_VIEW_BATCH_MS` past it. */
  sentAt: number | null;
}

const utf8 = new TextEncoder();
/** Room for the batch's own `{"lease":…,"pane":…,"events":[]}`, so the JSON of what is sent fits `EVENT_BATCH_BYTES`. */
const FRAME_OVERHEAD = 160;

export function createSessionViews(deps: SessionViewsDeps): SessionViews {
  const now = deps.now ?? Date.now;
  const timer = deps.timer ?? realTimer;
  const leases = new Map<string, Lease>();
  const seqs = new Map<string, number>();
  const watchers = new Map<string, Set<(viewers: number) => void>>();
  /** Per pane: the start of the current second and the frame batches taken in it. */
  const intake = new Map<string, { start: number; count: number }>();
  let stopped = false;

  const countOf = (pane: string): number => {
    let n = 0;
    for (const lease of leases.values()) if (lease.pane === pane) n += 1;
    return n;
  };

  const notify = (pane: string): void => {
    const n = countOf(pane);
    for (const onCount of watchers.get(pane) ?? []) onCount(n);
  };

  const drop = (lease: Lease): void => {
    lease.cancelExpiry();
    lease.cancelFlush?.();
    leases.delete(lease.id);
    // Nothing kept for a later viewer: a pane with no lease starts over (its `seq` goes on rising).
    if (countOf(lease.pane) === 0) intake.delete(lease.pane);
    notify(lease.pane);
  };

  const arm = (lease: Lease): void => {
    lease.cancelExpiry();
    lease.cancelExpiry = timer(() => {
      if (leases.get(lease.id) === lease) drop(lease);
    }, SESSION_VIEW_LEASE_MS);
  };

  const flush = (lease: Lease): void => {
    lease.cancelFlush = null;
    if (stopped || leases.get(lease.id) !== lease || lease.buffer.length === 0) return;
    const events = lease.buffer;
    lease.buffer = [];
    lease.bytes = 0;
    lease.sentAt = now();
    // A batch the relay leg could not take is gone: the next one's `seq` shows the gap.
    deps.send({ lease: lease.id, pane: lease.pane, events }).catch(() => false);
  };

  const schedule = (lease: Lease): void => {
    if (lease.cancelFlush !== null) return;
    const wait = lease.sentAt === null ? 0 : Math.max(0, lease.sentAt + SESSION_VIEW_BATCH_MS - now());
    lease.cancelFlush = timer(() => flush(lease), wait);
  };

  /** Whether a frame's batch fits this second's intake; a daemon's own events always do. */
  const admit = (pane: string, source: EventSource): boolean => {
    if (source === "daemon") return true;
    const at = now();
    const window = intake.get(pane);
    if (window === undefined || at - window.start >= 1_000) {
      intake.set(pane, { start: at, count: 1 });
      return true;
    }
    window.count += 1;
    return window.count <= FRAME_BATCHES_PER_SECOND;
  };

  const request: SessionViews["request"] = async ({ pane, op, lease: id }) => {
    if (stopped) return { ok: false, code: "unsupported", message: "this daemon is stopping" };
    const held = leases.get(id);
    if (op === "close") {
      if (held !== undefined && held.pane === pane) drop(held);
      return { ok: true };
    }
    if (op === "renew") {
      if (held === undefined || held.pane !== pane) {
        return { ok: false, code: "expired", message: "this daemon holds no such lease: open the view again" };
      }
      if (!(await deps.livePane(pane))) {
        if (leases.get(id) === held) drop(held);
        return { ok: false, code: "not_found", message: "no session is live in that pane" };
      }
      if (leases.get(id) === held) arm(held);
      return { ok: true };
    }
    if (held !== undefined && held.pane !== pane) {
      return { ok: false, code: "invalid_request", message: "that lease names another pane" };
    }
    if (!(await deps.livePane(pane)))
      return { ok: false, code: "not_found", message: "no session is live in that pane" };
    const snapshot = await deps.sessionDigest(pane).catch(() => null);
    if (stopped) return { ok: false, code: "unsupported", message: "this daemon is stopping" };
    // Re-read after the awaits: another open may have taken the last slot meanwhile.
    const again = leases.get(id);
    if (again === undefined) {
      if (countOf(pane) >= SESSION_VIEW_LEASES_PER_PANE || leases.size >= SESSION_VIEW_LEASES_MAX) {
        return { ok: false, code: "full", message: "too many open views on this machine or this session" };
      }
      const lease: Lease = {
        id,
        pane,
        cancelExpiry: NO_TIMER,
        buffer: [],
        bytes: 0,
        cancelFlush: null,
        sentAt: null,
      };
      leases.set(id, lease);
      arm(lease);
      notify(pane);
    } else if (again.pane === pane) {
      // An open repeated (a lost reply retried): the lease stands, renewed.
      arm(again);
    } else {
      return { ok: false, code: "invalid_request", message: "that lease names another pane" };
    }
    return {
      ok: true,
      seq: seqs.get(pane) ?? 0,
      ...(snapshot !== null && snapshot.ok ? { sessionDigest: snapshot.sessionDigest } : {}),
    };
  };

  const publish: SessionViews["publish"] = (pane, events, source) => {
    if (stopped || events.length === 0) return;
    const open = [...leases.values()].filter((lease) => lease.pane === pane);
    // Unwatched: nothing is stamped, kept or sent, and no reader sees a gap.
    if (open.length === 0) return;
    const first = (seqs.get(pane) ?? 0) + 1;
    seqs.set(pane, first + events.length - 1);
    // A batch past the intake cap is still counted, so the view shows the gap.
    if (!admit(pane, source)) return;
    const at = now();
    const stamped = events.map((event, i): SessionModelEvent => ({ ...event, seq: first + i, at }));
    for (const lease of open) {
      for (const event of stamped) {
        const size = utf8.encode(JSON.stringify(event)).length + 1;
        // Past a batch's caps the event is dropped, never held over: its `seq` is the gap.
        if (lease.buffer.length >= EVENT_BATCH_MAX || lease.bytes + size > EVENT_BATCH_BYTES - FRAME_OVERHEAD) continue;
        lease.buffer.push(event);
        lease.bytes += size;
      }
      if (lease.buffer.length > 0) schedule(lease);
    }
  };

  return {
    request,
    publish,
    viewers: countOf,
    watch: (pane, onCount) => {
      let set = watchers.get(pane);
      if (set === undefined) {
        set = new Set();
        watchers.set(pane, set);
      }
      set.add(onCount);
      onCount(countOf(pane));
      return () => {
        const held = watchers.get(pane);
        held?.delete(onCount);
        if (held?.size === 0) watchers.delete(pane);
      };
    },
    stop: () => {
      stopped = true;
      for (const lease of [...leases.values()]) {
        lease.cancelExpiry();
        lease.cancelFlush?.();
      }
      leases.clear();
      for (const pane of [...watchers.keys()]) for (const onCount of watchers.get(pane) ?? []) onCount(0);
      watchers.clear();
      intake.clear();
    },
  };
}
