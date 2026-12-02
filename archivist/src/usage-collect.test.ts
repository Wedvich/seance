import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountStoreKey,
  CAPABILITIES,
  importAccountKey,
  parseUsageReply,
  RequestFailure,
  toBase64,
  type Machine,
  type RelayState,
  type UsageReply,
  type UsageRequest,
} from "@seance/shared";
import { UsageStore, type UsageRecord } from "../../daemon/src/usage-store.ts";
import { createIngestClock } from "./ingest-clock.ts";
import { UsageArchive } from "./usage-archive.ts";
import { startUsageCollector, type UsageCollector, type UsageSource } from "./usage-collect.ts";

/**
 * The pull over a scripted app leg whose `usage` op answers from a real daemon `UsageStore`, through the wire's
 * JSON and parser. The relay client is the external boundary here, as in metrics-collect.test.ts.
 */
const RAW_ACCOUNT = "11111111-2222-3333-4444-555555555555:66666666-7777-8888-9999-000000000000";
const H = 1_764_583_200;

const accountKey = await importAccountKey(toBase64(crypto.getRandomValues(new Uint8Array(32))));
const ACCOUNT = await accountStoreKey(accountKey, RAW_ACCOUNT);

function machine(over: Partial<Machine> = {}): Machine {
  return {
    deviceId: "dev-a",
    name: "alpha",
    platform: "linux",
    repos: [],
    scannedAt: 0,
    lastSeen: 0,
    connected: true,
    capabilities: [CAPABILITIES.usage],
    ...over,
  };
}

function stateOf(machines: readonly Machine[]): RelayState {
  return {
    status: "open",
    rejection: null,
    archivist: null,
    machines,
    registrySize: machines.length,
    ignored: 0,
    unbound: 0,
    skewed: 0,
    settling: false,
    registrySettled: true,
    scheduler: { kind: "none" },
    fleetQuota: [],
  };
}

/** `hours` hours of one response each, on a long project name so pages split at the reply budget. */
function counted(store: UsageStore, from: number, hours: number, account = RAW_ACCOUNT): void {
  const records: UsageRecord[] = Array.from({ length: hours }, (_, i) => ({
    ts: H + (from + i) * 3600,
    ag: "claude",
    x: "default",
    ac: account,
    e: "cli",
    m: "claude-opus-5-5",
    p: `github.com/o/${"r".repeat(150)}`,
    key: `k-${from + i}`,
    session: null,
    in: 10,
    out: 1,
    cw5: 0,
    cw1: 0,
    cr: 0,
  }));
  store.apply("/t.jsonl", "/root", { ident: "1:1", offset: 0, state: null }, records);
}

interface Fleet {
  readonly source: UsageSource;
  readonly asked: UsageRequest[];
  /** The daemon each machine's requests reach; a test swaps one for a fresh store. */
  readonly daemons: Map<string, UsageStore>;
  publish: (machines: readonly Machine[]) => void;
  fail: () => Error | null;
  /** The reply's JSON, before the client's parser; by default the machine's daemon's page. */
  answer: (deviceId: string, request: UsageRequest) => unknown;
}

function fleet(initial: readonly Machine[] = [machine()]): Fleet {
  let state = stateOf(initial);
  const listeners = new Set<() => void>();
  const self: Fleet = {
    asked: [],
    daemons: new Map(),
    fail: () => null,
    answer: (deviceId, request) => {
      const daemon = self.daemons.get(deviceId);
      if (daemon === undefined) throw new RequestFailure("timeout", "no daemon");
      return JSON.parse(JSON.stringify(daemon.page(request.after)));
    },
    publish: (machines) => {
      state = stateOf(machines);
      for (const listener of listeners) listener();
    },
    source: {
      getState: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      usage: (deviceId, request): Promise<UsageReply | null> => {
        self.asked.push(request);
        const failure = self.fail();
        if (failure !== null) return Promise.reject(failure);
        try {
          return Promise.resolve(parseUsageReply(self.answer(deviceId, request)));
        } catch (err) {
          return Promise.reject(err);
        }
      },
    },
  };
  return self;
}

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

let collector: UsageCollector | null = null;
const opened: { close: () => void }[] = [];
afterEach(() => {
  collector?.stop();
  collector = null;
  for (const handle of opened.splice(0)) handle.close();
});

function start(f: Fleet, archive: UsageArchive, lines: string[]): UsageCollector {
  collector = startUsageCollector({
    source: f.source,
    archive,
    accountKey,
    selfId: "seat",
    log: { info: (line) => lines.push(`info ${line}`), warn: (line) => lines.push(`warn ${line}`) },
    clock: createIngestClock(),
    pullMs: 3_600_000,
  });
  return collector;
}

function open<T extends { close: () => void }>(handle: T): T {
  opened.push(handle);
  return handle;
}

function accountsIn(path: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query<{ ac: string }, []>("SELECT DISTINCT ac FROM usage")
      .all()
      .map((r) => r.ac);
  } finally {
    db.close();
  }
}

/** How far the archive's cursor into the machine's store has reached; -1 for none. */
function held(archive: UsageArchive, deviceId = "dev-a"): number {
  return archive.mark(deviceId)?.q ?? -1;
}

describe("usage pull", () => {
  test("the first pull is the backfill, in pages, accounts filed by their store key; later rounds take what changed", async () => {
    const f = fleet();
    const daemon = open(UsageStore.memory());
    counted(daemon, 0, 600);
    f.daemons.set("dev-a", daemon);
    const dir = await mkdtemp(join(tmpdir(), "usage-pull-"));
    dirs.push(dir);
    const path = join(dir, "usage.sqlite");
    const archive = open(await UsageArchive.open(path));
    const lines: string[] = [];
    const pull = start(f, archive, lines);
    await pull.settled();
    expect(f.asked.length).toBeGreaterThan(2);
    expect(f.asked[0]).toEqual({ after: 0 });
    expect(archive.rowCount()).toBe(600);
    expect(held(archive)).toBe(600);
    expect(accountsIn(path)).toEqual([ACCOUNT]);
    // Two more hours: a reconnect's round asks from the cursor and takes just those.
    counted(daemon, 600, 2);
    f.asked.length = 0;
    f.publish([machine({ connected: false })]);
    f.publish([machine()]);
    await pull.settled();
    expect(f.asked).toEqual([{ after: 600 }]);
    expect(archive.rowCount()).toBe(602);
    expect(lines).toEqual([]);
  });

  test("a daemon with a new store is read from its start, and the old epoch's rows are kept", async () => {
    const f = fleet();
    const old = open(UsageStore.memory());
    counted(old, 0, 3);
    f.daemons.set("dev-a", old);
    const archive = open(UsageArchive.memory());
    const lines: string[] = [];
    const pull = start(f, archive, lines);
    await pull.settled();
    const fresh = open(UsageStore.memory());
    counted(fresh, 1, 2);
    f.daemons.set("dev-a", fresh);
    f.asked.length = 0;
    f.publish([machine({ connected: false })]);
    f.publish([machine()]);
    await pull.settled();
    expect(f.asked).toEqual([{ after: 3 }, { after: 0 }]);
    expect(archive.mark("dev-a")).toEqual({ epoch: fresh.epoch, q: 2 });
    expect(archive.rowCount()).toBe(5);
    expect(lines).toEqual(["info usage: dev-a has a new usage store; reading it from the start"]);
  });

  test("only connected machines advertising the op are asked, never the seat itself", async () => {
    const f = fleet([
      machine({ deviceId: "old", capabilities: [CAPABILITIES.metrics] }),
      machine({ deviceId: "asleep", connected: false }),
      machine({ deviceId: "seat" }),
      machine({ deviceId: "dev-a" }),
    ]);
    const daemon = open(UsageStore.memory());
    counted(daemon, 0, 1);
    for (const id of ["old", "asleep", "seat", "dev-a"]) f.daemons.set(id, daemon);
    const archive = open(UsageArchive.memory());
    const pull = start(f, archive, []);
    await pull.settled();
    expect(f.asked).toEqual([{ after: 0 }]);
    expect(held(archive, "dev-a")).toBe(1);
    expect(archive.mark("old")).toBeNull();
    expect(archive.mark("seat")).toBeNull();
  });

  test("a failed pull is warned once with its code, retried, and its recovery logged", async () => {
    const f = fleet();
    const daemon = open(UsageStore.memory());
    counted(daemon, 0, 1);
    f.daemons.set("dev-a", daemon);
    let failing = true;
    f.fail = () => (failing ? new RequestFailure("timeout", "alpha: /home/someone/repo timed out") : null);
    const archive = open(UsageArchive.memory());
    const lines: string[] = [];
    const pull = start(f, archive, lines);
    await pull.settled();
    const again = async (): Promise<void> => {
      f.publish([machine({ connected: false })]);
      f.publish([machine()]);
      await pull.settled();
    };
    await again();
    expect(archive.mark("dev-a")).toBeNull();
    failing = false;
    await again();
    expect(held(archive)).toBe(1);
    expect(lines).toEqual([
      "warn usage: pull from dev-a failed: timeout; retrying each round",
      "info usage: pull from dev-a recovered",
    ]);
  });

  test("a reply that cannot be read or makes no progress fails the round without moving the cursor", async () => {
    const f = fleet();
    const archive = open(UsageArchive.memory());
    const lines: string[] = [];
    let reply: unknown = { ok: false, code: "internal_error", message: "this daemon keeps no usage" };
    f.answer = () => reply;
    const pull = start(f, archive, lines);
    await pull.settled();
    reply = { epoch: "e", rows: [], more: true };
    f.publish([machine({ connected: false })]);
    f.publish([machine()]);
    await pull.settled();
    expect(archive.mark("dev-a")).toBeNull();
    expect(lines).toEqual([
      "warn usage: pull from dev-a failed: internal_error; retrying each round",
      "warn usage: pull from dev-a failed: no_progress; retrying each round",
    ]);
  });
});
