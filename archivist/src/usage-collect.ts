import {
  accountStoreKey,
  CAPABILITIES,
  RequestFailure,
  type Machine,
  type RelayState,
  type UsageReply,
  type UsageRequest,
  type UsageRow,
} from "@seance/shared";
import type { IngestClock } from "./ingest-clock.ts";
import type { UsageArchive } from "./usage-archive.ts";

/**
 * The read slice of the app-role client the usage pull needs: the registry and the `usage` op, a read the daemon
 * answers from its own store. Nothing here writes the store or acts on a machine.
 */
export interface UsageSource {
  readonly getState: () => RelayState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly usage: (deviceId: string, request: UsageRequest) => Promise<UsageReply | null>;
}

/**
 * Between rounds. A daemon reads its transcripts each minute; nothing reads the archive's copy live, so a round
 * every five minutes, one machine at a time, keeps the fleet's load to a few small requests.
 */
export const USAGE_PULL_MS = 5 * 60_000;

/** A round's pages per machine: a first pull of a long history continues next round rather than holding this one. */
const MAX_PAGES = 200;

/** A failure as a code for the log, never its message: a request's may name a machine's repo or a path. */
function codeOf(err: unknown, fallback: string): string {
  if (err instanceof RequestFailure) return err.reason;
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : fallback;
}

export interface UsageCollectorOpts {
  readonly source: UsageSource;
  readonly archive: UsageArchive;
  /** HMAC key an account is filed under (A15): the raw id never enters the archive. */
  readonly accountKey: CryptoKey;
  /** The seat's own id: never a machine (A9). */
  readonly selfId: string;
  readonly log: { readonly info: (line: string) => void; readonly warn: (line: string) => void };
  readonly clock: IngestClock;
  readonly pullMs?: number;
  /** Milliseconds; tests move it. */
  readonly now?: () => number;
}

export interface UsageCollector {
  /** Resolves once a round in flight is done; tests await it. */
  readonly settled: () => Promise<void>;
  readonly stop: () => void;
}

/**
 * Usage into `usage.sqlite` (DESIGN.md, Archivist, A38): each connected machine advertising the op, on the leg's
 * ready, on a machine's connect and every `pullMs`, paged from where the last pull of its store's epoch ended. The
 * first pull of a machine is its backfill: every row its daemon counted, history included. A reply from another
 * epoch than the one asked of (a daemon whose store was lost) starts that epoch from its own cursor, its start if
 * unseen, and keeps the old epoch's rows.
 *
 * Logs carry a machine's device id, counts and codes, never a row.
 */
export function startUsageCollector(opts: UsageCollectorOpts): UsageCollector {
  const { source, archive, accountKey, selfId, log, clock } = opts;
  const now = opts.now ?? Date.now;
  let stopped = false;

  const accountKeys = new Map<string, Promise<string>>();
  const keyOf = (accountId: string): Promise<string> => {
    let key = accountKeys.get(accountId);
    if (key === undefined) {
      key = accountStoreKey(accountKey, accountId);
      accountKeys.set(accountId, key);
    }
    return key;
  };
  /** The daemon files a response by the raw account id; the archive by its HMAC (A15). An unknown account stays "". */
  const rekey = (rows: readonly UsageRow[]): Promise<UsageRow[]> =>
    Promise.all(rows.map(async (row) => (row.ac === "" ? row : { ...row, ac: await keyOf(row.ac) })));

  const failing = new Map<string, string>();
  const failed = (machine: Machine, why: string): false => {
    if (!stopped && failing.get(machine.deviceId) !== why) {
      failing.set(machine.deviceId, why);
      log.warn(`usage: pull from ${machine.deviceId} failed: ${why}; retrying each round`);
    }
    return false;
  };

  /** True once the machine's newest rows are all here; false on a failure or when its pages ran past this round's. */
  const pullMachine = async (machine: Machine): Promise<boolean> => {
    const id = machine.deviceId;
    const mark = archive.mark(id);
    let epoch = mark?.epoch ?? null;
    let after = mark?.q ?? 0;
    let switched = false;
    let pages = 0;
    while (pages < MAX_PAGES) {
      let reply: UsageReply | null;
      try {
        // oxlint-disable-next-line no-await-in-loop -- pages in order: each starts where the last one's rows end
        reply = await source.usage(id, { after });
      } catch (err) {
        return failed(machine, codeOf(err, "request_failed"));
      }
      if (stopped) return false;
      if (reply === null) return failed(machine, "unreadable_reply");
      if (!("rows" in reply)) return failed(machine, reply.code);
      if (reply.epoch !== epoch) {
        // A cursor into another epoch means nothing here: ask the new one from its own, once a round.
        if (switched) return failed(machine, "epoch_changing");
        switched = true;
        if (epoch !== null) log.info(`usage: ${id} has a new usage store; reading it from the start`);
        epoch = reply.epoch;
        const cursor = archive.cursorOf(id, epoch);
        if (cursor !== after) {
          after = cursor;
          continue;
        }
      }
      pages++;
      const top = reply.rows.reduce((max, row) => Math.max(max, row.q), after);
      if (reply.more && top <= after) return failed(machine, "no_progress");
      // oxlint-disable-next-line no-await-in-loop -- the page's accounts keyed before it is written
      const rows = await rekey(reply.rows);
      if (stopped) return false;
      // Written empty too: a new epoch with nothing in it yet is still the one the next round asks.
      archive.write(id, epoch, rows, Math.floor(now() / 1000));
      if (rows.length > 0) clock.note("pull");
      after = top;
      if (!reply.more) {
        if (failing.delete(id)) log.info(`usage: pull from ${id} recovered`);
        return true;
      }
    }
    return false;
  };

  const pullable = (machine: Machine): boolean =>
    machine.deviceId !== selfId && machine.connected && machine.capabilities?.includes(CAPABILITIES.usage) === true;

  let round: Promise<void> | null = null;
  let again = false;
  const pullRound = async (): Promise<void> => {
    for (const machine of source.getState().machines.filter(pullable)) {
      if (stopped) return;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one machine at a time keeps the fleet's load to one request
        await pullMachine(machine);
      } catch (err) {
        // A local write that threw (a locked or full disk): the cursor holds, and the next round retries.
        failed(machine, codeOf(err, "write_failed"));
      }
    }
  };
  const kickPull = (): void => {
    if (stopped) return;
    if (round !== null) {
      again = true;
      return;
    }
    round = pullRound().finally(() => {
      round = null;
      if (again) {
        again = false;
        kickPull();
      }
    });
  };

  let ready = false;
  let connected = new Set<string>();
  const onState = (): void => {
    if (stopped) return;
    const state = source.getState();
    // Before the registry settles an empty list means "no push yet".
    if (state.status !== "open" || !state.registrySettled) {
      ready = false;
      return;
    }
    const up = new Set(state.machines.filter(pullable).map((machine) => machine.deviceId));
    const arrived = [...up].some((id) => !connected.has(id));
    connected = up;
    if (!ready || arrived) kickPull();
    ready = true;
  };

  const unsubscribe = source.subscribe(onState);
  const timer = setInterval(() => {
    if (ready) kickPull();
  }, opts.pullMs ?? USAGE_PULL_MS);
  onState();

  return {
    settled: async (): Promise<void> => {
      // A round may chain another (`again`), which the `finally` of the first starts.
      for (let current = round; current !== null; current = round) {
        // oxlint-disable-next-line no-await-in-loop -- one round after another, as they chain
        await current;
      }
    },
    stop: (): void => {
      stopped = true;
      clearInterval(timer);
      unsubscribe();
    },
  };
}
