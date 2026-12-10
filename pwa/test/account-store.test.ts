// The app's account aliases end to end through the real RelayClient and Store,
// against a relay double that holds `account:` records with the real CAS rule
// and fans a write out to the other sockets as `store-changed`. Not a
// reference for relay behaviour; DESIGN.md's wire protocol is.
import {
  accountStoreKey,
  APP_ID,
  importAccountKey,
  importPsk,
  isRecord,
  parseEnvelope,
  RelayClient,
  sealAccountRecord,
  toBase64,
  type StoreRecord,
} from "@seance/shared";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { LIST_RETRY_MS } from "../src/account-store.ts";
import { Store } from "../src/store.ts";
import { pollUntil } from "./poll.ts";
import { fakeHistory, installBrowserGlobals, setVisibility } from "./stubs.ts";

installBrowserGlobals();

const TOKEN = "test-bearer-token";
const ACCOUNT = "org-1:acct-aaaaaaaa-1111";
const OTHER = "org-1:acct-bbbbbbbb-2222";
const THIRD = "org-1:acct-cccccccc-3333";
/** Named before a store opens, so its alias showing is the proof the listing landed. */
const LISTED = "org-1:acct-dddddddd-4444";

let key: CryptoKey;
let accountKey: CryptoKey;

beforeAll(async () => {
  const psk = toBase64(new Uint8Array(32).fill(7));
  key = await importPsk(psk);
  accountKey = await importAccountKey(psk);
});

type Frame = Record<string, unknown>;

interface Double {
  readonly url: string;
  readonly records: Map<string, StoreRecord>;
  readonly received: Frame[];
  readonly sockets: Set<ServerWebSocket<unknown>>;
  /** Replies to the next `store-list` this way instead of from `records`. */
  refuseLists: number;
  /** While set, a `store-list` is answered from the records as they were asked, once it resolves: a reply that lands late. */
  listGate: Promise<void> | null;
  /** Replies to the next `store-get` this way instead of from `records`. */
  refuseGets: number;
  /** While set, a `store-put` is answered once it resolves: a write in flight. */
  putGate: Promise<void> | null;
  /** A write is not announced to the other sockets: a nudge lost to a drop. */
  muted: boolean;
  readonly stop: () => Promise<void>;
}

const doubles: Double[] = [];
const detach: (() => void)[] = [];
const clients: RelayClient[] = [];

afterEach(async () => {
  for (const off of detach.splice(0)) off();
  for (const client of clients.splice(0)) client.stop();
  await Promise.all(doubles.splice(0).map((double) => double.stop()));
});

function startDouble(): Double {
  const records = new Map<string, StoreRecord>();
  const received: Frame[] = [];
  const sockets = new Set<ServerWebSocket<unknown>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      return srv.upgrade(request) ? undefined : new Response("expected a websocket", { status: 400 });
    },
    websocket: {
      perMessageDeflate: false,
      open: (ws) => void sockets.add(ws),
      close: (ws) => void sockets.delete(ws),
      message(ws: ServerWebSocket<unknown>, message) {
        if (message === "ping") {
          ws.send("pong");
          return;
        }
        const frame: unknown = JSON.parse(String(message));
        if (!isRecord(frame)) return;
        received.push(frame);
        const re = frame["id"];
        const at = typeof frame["key"] === "string" ? records.get(frame["key"]) : undefined;
        switch (frame["t"]) {
          case "store-list": {
            const refused = double.refuseLists > 0;
            if (refused) double.refuseLists -= 1;
            const snapshot = [...records.values()];
            const answer = JSON.stringify(
              refused ? { t: "store-refused", re, code: "rate_limited" } : { t: "store-listed", re, records: snapshot },
            );
            if (double.listGate === null) ws.send(answer);
            else void double.listGate.then(() => ws.send(answer));
            return;
          }
          case "store-get":
            if (double.refuseGets > 0) {
              double.refuseGets -= 1;
              ws.send(JSON.stringify({ t: "store-refused", re, code: "rate_limited" }));
              return;
            }
            ws.send(JSON.stringify({ t: "store-record", re, record: at ?? null }));
            return;
          case "store-put": {
            const env = parseEnvelope(frame["env"]);
            if (typeof frame["key"] !== "string" || env === null) {
              ws.send(JSON.stringify({ t: "store-refused", re, code: "invalid_request" }));
              return;
            }
            const answer = (text: string): void => {
              if (double.putGate === null) ws.send(text);
              else void double.putGate.then(() => ws.send(text));
            };
            if ((at?.version ?? 0) !== frame["expect"]) {
              answer(JSON.stringify({ t: "store-refused", re, code: "version_conflict" }));
              return;
            }
            const version = (at?.version ?? 0) + 1;
            records.set(frame["key"], { key: frame["key"], version, env });
            answer(JSON.stringify({ t: "store-written", re, version }));
            if (double.muted) return;
            for (const other of sockets) {
              if (other !== ws) other.send(JSON.stringify({ t: "store-changed", key: frame["key"], version }));
            }
            return;
          }
          default:
            ws.send(JSON.stringify({ t: "store-refused", re, code: "invalid_request" }));
        }
      },
    },
  });
  // Read by the handler only once a frame arrives, by which time it is set.
  const double: Double = {
    url: `ws://127.0.0.1:${server.port}/app`,
    records,
    received,
    sockets,
    refuseLists: 0,
    listGate: null,
    refuseGets: 0,
    putGate: null,
    muted: false,
    stop: () => server.stop(true),
  };
  doubles.push(double);
  return double;
}

async function openStore(double: Double, withAccountKey = true): Promise<Store> {
  const client = new RelayClient({
    url: double.url,
    token: TOKEN,
    key,
    ...(withAccountKey ? { accountKey } : {}),
    createSocket: (url) => new WebSocket(url, { perMessageDeflate: false }),
    log: () => {},
  });
  clients.push(client);
  const store = new Store(client);
  detach.push(store.attach());
  client.start();
  await pollUntil(() => client.getState().status === "open", "the socket to open");
  return store;
}

/**
 * Opens a store and waits until its listing is applied, not just asked: a rename
 * before that reads the key first, so it cannot lose a race a test set up.
 */
async function openListed(double: Double): Promise<Store> {
  await planted(double, LISTED, "listed");
  const store = await openStore(double);
  await pollUntil(() => store.getState().accounts.aliases[LISTED] === "listed", "the listing to land");
  return store;
}

async function planted(
  double: Double,
  accountId: string,
  alias: string | null,
  version = 1,
  at?: string,
  /** What the relay holds the record at, when it is not the version sealed in it. */
  heldAt = version,
): Promise<string> {
  const storeKey = at ?? (await accountStoreKey(accountKey, accountId));
  double.records.set(storeKey, {
    key: storeKey,
    version: heldAt,
    env: await sealAccountRecord(key, APP_ID, { version, accountId, alias }),
  });
  return storeKey;
}

function nudge(double: Double, storeKey: string, version: number): void {
  for (const socket of double.sockets) socket.send(JSON.stringify({ t: "store-changed", key: storeKey, version }));
}

/** Stands in for the retry timer only: records what is armed and cleared, fires nothing by itself. */
function stubRetryTimer(): {
  readonly armed: (() => void)[];
  readonly cleared: unknown[];
  readonly restore: () => void;
} {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const armed: (() => void)[] = [];
  const cleared: unknown[] = [];
  const handle = 4242;
  Object.defineProperty(globalThis, "setTimeout", {
    value: (callback: () => void, ms: number) => {
      if (ms !== LIST_RETRY_MS) return realSet(callback, ms);
      armed.push(callback);
      return handle;
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    value: (id: Parameters<typeof clearTimeout>[0]) => {
      if (id === handle) cleared.push(id);
      else realClear(id);
    },
    configurable: true,
  });
  return {
    armed,
    cleared,
    restore: () => {
      Object.defineProperty(globalThis, "setTimeout", { value: realSet, configurable: true });
      Object.defineProperty(globalThis, "clearTimeout", { value: realClear, configurable: true });
    },
  };
}

const accountKeyed = (frame: Frame): boolean => typeof frame["key"] === "string" && frame["key"].startsWith("account:");
// The stars read every store sends on open is another record's frame.
const gets = (double: Double): number =>
  double.received.filter((frame) => frame["t"] === "store-get" && accountKeyed(frame)).length;
const lists = (double: Double): number => double.received.filter((frame) => frame["t"] === "store-list").length;

describe("account aliases in the store", () => {
  test("opening lists the account records, and a record that does not belong shows no alias", async () => {
    const double = startDouble();
    await planted(double, ACCOUNT, "work");
    await planted(double, OTHER, "forged", 1, `account:${"0".repeat(64)}`);
    const store = await openStore(double);
    await pollUntil(() => store.getState().accounts.aliases[ACCOUNT] === "work", "the listing to land");
    expect(store.getState().accounts.aliases).toEqual({ [ACCOUNT]: "work" });
    expect(store.getState().accounts.nameable).toBe(true);
  });

  test("a rename in one client reaches another through the nudge alone, one get, no re-list", async () => {
    const double = startDouble();
    const a = await openListed(double);
    const b = await openListed(double);

    await a.renameAccount(ACCOUNT, "  work ");
    expect(a.getState().accounts.aliases).toEqual({ [ACCOUNT]: "work", [LISTED]: "listed" });
    await pollUntil(() => b.getState().accounts.aliases[ACCOUNT] === "work", "B to show the rename");
    expect(gets(double)).toBe(1);
    expect(lists(double)).toBe(2);

    await b.renameAccount(ACCOUNT, "");
    await pollUntil(() => a.getState().accounts.aliases[ACCOUNT] === undefined, "A to show the clear");
    expect(double.records.get(await accountStoreKey(accountKey, ACCOUNT))?.version).toBe(2);
  });

  test("a nudge that is no newer than what is held, or names no account key, reads nothing", async () => {
    const double = startDouble();
    const storeKey = await planted(double, ACCOUNT, "work");
    const store = await openStore(double);
    await pollUntil(() => store.getState().accounts.aliases[ACCOUNT] === "work", "the listing to land");

    nudge(double, storeKey, 1);
    nudge(double, storeKey, 0);
    nudge(double, "task:abc", 9);
    nudge(double, "account:not a key", 9);
    // The one that does read is the proof the ones before it were seen and dropped.
    const fresh = await planted(double, OTHER, "home");
    nudge(double, fresh, 1);
    await pollUntil(() => store.getState().accounts.aliases[OTHER] === "home", "the newer key to be read");
    expect(gets(double)).toBe(1);
  });

  test("a rename that lost a race re-reads, shows the latest name and says so; the next one replaces it", async () => {
    const double = startDouble();
    const a = await openListed(double);
    const b = await openListed(double);
    double.muted = true;
    await b.renameAccount(ACCOUNT, "from-b");

    await a.renameAccount(ACCOUNT, "from-a");
    expect(a.getState().accounts.notice).toBe("Renamed elsewhere to “from-b” — save again to replace it");
    expect(a.getState().accounts.aliases).toEqual({ [ACCOUNT]: "from-b", [LISTED]: "listed" });
    expect(a.getState().accounts.saving).toBeNull();

    await a.renameAccount(ACCOUNT, "from-a");
    expect(a.getState().accounts.notice).toBeNull();
    expect(a.getState().accounts.aliases).toEqual({ [ACCOUNT]: "from-a", [LISTED]: "listed" });
    expect(double.records.get(await accountStoreKey(accountKey, ACCOUNT))?.version).toBe(2);
  });

  test("a lost race whose re-read finds an unreadable record, or gets no answer, does not claim a clear or a name", async () => {
    const double = startDouble();
    const a = await openListed(double);
    const storeKey = await planted(double, ACCOUNT, "work", 1, undefined, 3);

    await a.renameAccount(ACCOUNT, "home");
    expect(a.getState().accounts.notice).toBe(
      "Renamed elsewhere — the latest name can't be read; save again to replace it",
    );

    // The key moves on again and the re-read is refused: the held version is stale, and the text says so.
    const held = double.records.get(storeKey);
    if (held === undefined) throw new Error("the record was not planted");
    double.records.set(storeKey, { ...held, version: 9 });
    double.refuseGets = 1;
    await a.renameAccount(ACCOUNT, "home");
    expect(a.getState().accounts.notice).toBe("Renamed elsewhere — couldn't read the latest name, try again");
  });

  test("a rename that lost to a clear says the name was cleared", async () => {
    const double = startDouble();
    await planted(double, ACCOUNT, "work");
    const a = await openStore(double);
    const b = await openStore(double);
    await pollUntil(() => a.getState().accounts.aliases[ACCOUNT] === "work", "a's listing to land");
    await pollUntil(() => b.getState().accounts.aliases[ACCOUNT] === "work", "b's listing to land");
    double.muted = true;
    await b.renameAccount(ACCOUNT, "  ");

    await a.renameAccount(ACCOUNT, "home");
    expect(a.getState().accounts.notice).toBe("Renamed elsewhere and cleared — save again to replace it");
    expect(a.getState().accounts.aliases).toEqual({});
  });

  test("a version-1 blob put back reads unreadable: the alias is gone, and the next rename overwrites at the relay's version", async () => {
    const double = startDouble();
    const storeKey = await planted(double, ACCOUNT, "work");
    const store = await openStore(double);
    await pollUntil(() => store.getState().accounts.aliases[ACCOUNT] === "work", "the listing to land");
    await store.renameAccount(ACCOUNT, "home");
    expect(store.getState().accounts.aliases[ACCOUNT]).toBe("home");

    // The genuine v1 blob, put back by overwrite: the relay now holds it at version 3.
    await planted(double, ACCOUNT, "work", 1, undefined, 3);
    nudge(double, storeKey, 3);
    await pollUntil(() => store.getState().accounts.aliases[ACCOUNT] === undefined, "the rollback to be read");

    await store.renameAccount(ACCOUNT, "again");
    expect(store.getState().accounts.notice).toBeNull();
    expect(store.getState().accounts.aliases[ACCOUNT]).toBe("again");
    expect(double.records.get(storeKey)?.version).toBe(4);
  });

  test("a rename past the bound is refused before anything is sent", async () => {
    const double = startDouble();
    const store = await openListed(double);
    await store.renameAccount(ACCOUNT, "x".repeat(65));
    expect(store.getState().accounts.notice).toBe("Names are at most 64 characters");
    expect(double.received.some((frame) => frame["t"] === "store-put")).toBe(false);
    store.openAccountRename(ACCOUNT);
    expect(store.getState().accounts.notice).toBeNull();
  });

  test("a refused first listing is tried once more, and a rename before it reads the key first", async () => {
    const realSet = globalThis.setTimeout;
    const armed: { fire: (() => void) | null } = { fire: null };
    Object.defineProperty(globalThis, "setTimeout", {
      value: (callback: () => void, ms: number) => {
        if (ms !== LIST_RETRY_MS) return realSet(callback, ms);
        armed.fire = callback;
        return 0;
      },
      configurable: true,
    });
    try {
      const double = startDouble();
      await planted(double, ACCOUNT, "work");
      double.refuseLists = 1;
      const store = await openStore(double);
      await pollUntil(() => armed.fire !== null, "the retry to be armed");
      expect(store.getState().accounts.aliases).toEqual({});

      // No listing yet, so the held version is 0: without the read first this would conflict.
      await store.renameAccount(ACCOUNT, "home");
      expect(store.getState().accounts.notice).toBeNull();
      expect(store.getState().accounts.aliases[ACCOUNT]).toBe("home");

      await planted(double, OTHER, "other");
      armed.fire?.();
      await pollUntil(() => store.getState().accounts.aliases[OTHER] === "other", "the retry's listing");
    } finally {
      Object.defineProperty(globalThis, "setTimeout", { value: realSet, configurable: true });
    }
  });

  test("a listing that lands after newer nudge reads keeps what they saw, and the next rename does not conflict", async () => {
    const double = startDouble();
    await planted(double, ACCOUNT, "work");
    await planted(double, THIRD, "third");
    let release: () => void = () => {};
    double.listGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = await openStore(double);
    await pollUntil(() => lists(double) === 1, "the listing to be asked");

    // The listing is now a snapshot of version 1 and lacks OTHER; these reads resolve before it does.
    const at = await planted(double, ACCOUNT, "home", 2);
    const fresh = await planted(double, OTHER, "new");
    nudge(double, at, 2);
    nudge(double, fresh, 1);
    await pollUntil(
      () => store.getState().accounts.aliases[ACCOUNT] === "home" && store.getState().accounts.aliases[OTHER] === "new",
      "the nudged reads to land",
    );
    release();
    await pollUntil(() => store.getState().accounts.aliases[THIRD] === "third", "the older listing to land");
    expect(store.getState().accounts.aliases).toEqual({ [ACCOUNT]: "home", [OTHER]: "new", [THIRD]: "third" });

    await store.renameAccount(ACCOUNT, "again");
    expect(store.getState().accounts.notice).toBeNull();
    expect(double.records.get(at)?.version).toBe(3);
  });

  test("a nudge no newer than what a rename left held reads nothing, and the name stays", async () => {
    const double = startDouble();
    const at = await planted(double, ACCOUNT, "work");
    const store = await openStore(double);
    await pollUntil(() => store.getState().accounts.aliases[ACCOUNT] === "work", "the listing to land");
    await store.renameAccount(ACCOUNT, "home");

    nudge(double, at, 2);
    // A newer one is the proof the first was seen and dropped.
    const fresh = await planted(double, OTHER, "other");
    nudge(double, fresh, 1);
    await pollUntil(() => store.getState().accounts.aliases[OTHER] === "other", "the newer nudge to be read");
    expect(gets(double)).toBe(1);
    expect(store.getState().accounts.aliases[ACCOUNT]).toBe("home");
  });

  test("an account id of __proto__ is an alias like any other", async () => {
    const double = startDouble();
    await planted(double, "__proto__", "odd");
    const store = await openStore(double);
    await pollUntil(() => Object.hasOwn(store.getState().accounts.aliases, "__proto__"), "the listing to land");
    expect(Object.entries(store.getState().accounts.aliases)).toEqual([["__proto__", "odd"]]);

    await store.renameAccount("__proto__", "renamed");
    expect(store.getState().accounts.notice).toBeNull();
    expect(Object.entries(store.getState().accounts.aliases)).toEqual([["__proto__", "renamed"]]);
    await store.renameAccount(OTHER, "plain");
    expect(Object.entries(store.getState().accounts.aliases)).toEqual([
      ["__proto__", "renamed"],
      [OTHER, "plain"],
    ]);
  });

  test("a rename reports whether it landed", async () => {
    const double = startDouble();
    const a = await openListed(double);
    const b = await openListed(double);
    double.muted = true;
    expect(await b.renameAccount(ACCOUNT, "from-b")).toBe(true);
    expect(await a.renameAccount(ACCOUNT, "from-a")).toBe(false);
    expect(await a.renameAccount(ACCOUNT, "x".repeat(65))).toBe(false);
    expect(await a.renameAccount(ACCOUNT, "from-a")).toBe(true);
  });

  test("a reopen lists again, so a write made while the socket was away shows", async () => {
    const double = startDouble();
    await planted(double, ACCOUNT, "work");
    const store = await openStore(double);
    await pollUntil(() => store.getState().accounts.aliases[ACCOUNT] === "work", "the listing to land");

    // No nudge: the other client's write went out while this socket was down.
    await planted(double, OTHER, "later");
    clients[0]?.reconnect();
    await pollUntil(() => store.getState().accounts.aliases[OTHER] === "later", "the second listing");
    expect(lists(double)).toBe(2);
    expect(store.getState().accounts.aliases[ACCOUNT]).toBe("work");
  });

  test("a nudge while the tab is hidden reads nothing", async () => {
    const double = startDouble();
    const store = await openListed(double);
    const hidden = await planted(double, OTHER, "home");
    const shown = await planted(double, THIRD, "third");

    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true, writable: true });
    try {
      nudge(double, hidden, 1);
      // A non-event can't be polled for.
      await Bun.sleep(50);
      expect(gets(double)).toBe(0);
      // The visible one proves the socket was live and the hidden one dropped, not lost.
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true, writable: true });
      nudge(double, shown, 1);
      await pollUntil(() => store.getState().accounts.aliases[THIRD] === "third", "the visible nudge to be read");
      expect(gets(double)).toBe(1);
      expect(store.getState().accounts.aliases[OTHER]).toBeUndefined();
    } finally {
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true, writable: true });
    }
  });

  test("showing the tab again probes the live socket and lists what a hidden nudge named, on that same socket", async () => {
    const double = startDouble();
    const store = await openListed(double);
    const [socket] = double.sockets;
    const hidden = await planted(double, OTHER, "home");
    try {
      setVisibility("hidden");
      nudge(double, hidden, 1);
      // A non-event can't be polled for.
      await Bun.sleep(50);
      expect(gets(double)).toBe(0);
    } finally {
      setVisibility("visible");
    }
    await pollUntil(() => store.getState().accounts.aliases[OTHER] === "home", "the listing on showing");
    expect(lists(double)).toBe(2);
    expect(double.sockets.size).toBe(1);
    expect(socket !== undefined && double.sockets.has(socket)).toBe(true);
  });

  test("a hidden echo of the version already held is no news: showing the tab lists nothing", async () => {
    const double = startDouble();
    const held = await planted(double, ACCOUNT, "work");
    const store = await openStore(double);
    await pollUntil(() => store.getState().accounts.aliases[ACCOUNT] === "work", "the listing to land");
    try {
      setVisibility("hidden");
      nudge(double, held, 1);
      // A non-event can't be polled for.
      await Bun.sleep(50);
    } finally {
      setVisibility("visible");
    }
    await Bun.sleep(100);
    expect(lists(double)).toBe(1);
    expect(gets(double)).toBe(0);
  });

  test("dispose clears an armed retry, and a refusal landing after it arms none", async () => {
    const timer = stubRetryTimer();
    try {
      const double = startDouble();
      double.refuseLists = 1;
      await openStore(double);
      await pollUntil(() => timer.armed.length === 1, "the retry to be armed");
      for (const off of detach.splice(0)) off();
      expect(timer.cleared).toEqual([4242]);

      // A refusal answering a store since disposed: nothing is armed for a view that is gone.
      const late = startDouble();
      late.refuseLists = 1;
      let release: () => void = () => {};
      late.listGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await openStore(late);
      await pollUntil(() => lists(late) === 1, "the listing to be asked");
      for (const off of detach.splice(0)) off();
      release();
      await Bun.sleep(100);
      expect(timer.armed).toHaveLength(1);
    } finally {
      timer.restore();
    }
  });

  test("an install without an account key works, names nothing and sends no account frame", async () => {
    const double = startDouble();
    await planted(double, ACCOUNT, "work");
    const store = await openStore(double, false);
    expect(store.getState().accounts.nameable).toBe(false);
    await store.renameAccount(ACCOUNT, "home");
    nudge(double, await accountStoreKey(accountKey, ACCOUNT), 5);
    await Bun.sleep(50);
    expect(store.getState().accounts.aliases).toEqual({});
    expect(store.getState().accounts.notice).toBeNull();
    expect(double.received.filter((frame) => accountKeyed(frame) || frame["prefix"] === "account:")).toEqual([]);
  });
});

describe("the rename dialog", () => {
  let fake: ReturnType<typeof fakeHistory>;

  afterEach(() => fake.restore());

  test("is a layer: back closes it and takes its notice along, leaving the screen under it", async () => {
    fake = fakeHistory();
    const double = startDouble();
    const store = await openListed(double);
    store.openFleet();
    store.openAccountRename(ACCOUNT);
    expect(store.getState().accounts.renaming).toBe(ACCOUNT);
    expect(fake.entries()).toMatchObject([null, { depth: 1 }, { depth: 2 }]);

    await store.renameAccount(ACCOUNT, "x".repeat(65));
    expect(store.getState().accounts.notice).not.toBeNull();
    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().accounts).toMatchObject({ renaming: null, notice: null });
    expect(store.getState().fleet).toBe(true);
  });

  test("closes when its name lands, and stays open on a refusal", async () => {
    fake = fakeHistory();
    const double = startDouble();
    const store = await openListed(double);
    store.openAccountRename(ACCOUNT);

    expect(await store.renameAccount(ACCOUNT, "x".repeat(65))).toBe(false);
    fake.settle(store);
    expect(store.getState().accounts.renaming).toBe(ACCOUNT);

    expect(await store.renameAccount(ACCOUNT, "home")).toBe(true);
    fake.settle(store);
    expect(store.getState().accounts.renaming).toBeNull();
    expect(fake.index()).toBe(0);
  });

  test("shows nothing of another account's failure", async () => {
    fake = fakeHistory();
    const double = startDouble();
    const store = await openListed(double);
    store.openAccountRename(OTHER);

    await store.renameAccount(ACCOUNT, "x".repeat(65));
    expect(store.getState().accounts.notice).toBeNull();
    expect(store.getState().accounts.renaming).toBe(OTHER);
  });

  /** Holds every put's answer until `release`. */
  function gatePuts(double: Double): () => void {
    let release: () => void = () => {};
    double.putGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  }

  const puts = (double: Double): number => double.received.filter((frame) => frame["t"] === "store-put").length;

  test("closing twice pops one entry, and a save landing after Cancel pops none", async () => {
    fake = fakeHistory();
    const double = startDouble();
    const store = await openListed(double);
    store.openFleet();
    store.openAccountRename(ACCOUNT);
    store.closeAccountRename();
    store.closeAccountRename();
    fake.settle(store);
    expect(fake.index()).toBe(1);
    expect(store.getState()).toMatchObject({ fleet: true, accounts: { renaming: null } });

    const release = gatePuts(double);
    store.openAccountRename(ACCOUNT);
    const saving = store.renameAccount(ACCOUNT, "home");
    await pollUntil(() => puts(double) === 1, "the put");
    store.closeAccountRename();
    release();
    expect(await saving).toBe(true);
    fake.settle(store);
    expect(fake.index()).toBe(1);
    expect(store.getState().fleet).toBe(true);
  });

  test("refuses a second account's save while one is in flight, and sends nothing", async () => {
    fake = fakeHistory();
    const double = startDouble();
    const store = await openListed(double);
    const release = gatePuts(double);
    const first = store.renameAccount(ACCOUNT, "home");
    await pollUntil(() => puts(double) === 1, "the put");
    store.openAccountRename(OTHER);

    expect(await store.renameAccount(OTHER, "work")).toBe(false);
    expect(puts(double)).toBe(1);
    expect(store.getState().accounts.saving).toBe(ACCOUNT);
    release();
    expect(await first).toBe(true);
    expect(store.getState().accounts.renaming).toBe(OTHER);
  });

  test("an earlier account's failure that lands later stays out of the dialog now open", async () => {
    fake = fakeHistory();
    const double = startDouble();
    await planted(double, ACCOUNT, "work");
    const store = await openStore(double);
    await pollUntil(() => store.getState().accounts.aliases[ACCOUNT] === "work", "the listing");
    double.muted = true;
    await planted(double, ACCOUNT, "elsewhere", 2);
    const release = gatePuts(double);
    const failing = store.renameAccount(ACCOUNT, "home");
    await pollUntil(() => puts(double) === 1, "the put");
    store.openAccountRename(OTHER);
    release();

    expect(await failing).toBe(false);
    expect(store.getState().accounts.notice).toBeNull();
    expect(store.getState().accounts.renaming).toBe(OTHER);
  });

  test("a dialog reopened for the same account closes when the earlier save lands", async () => {
    fake = fakeHistory();
    const double = startDouble();
    const store = await openListed(double);
    store.openFleet();
    store.openAccountRename(ACCOUNT);
    const release = gatePuts(double);
    const saving = store.renameAccount(ACCOUNT, "home");
    await pollUntil(() => puts(double) === 1, "the put");
    store.closeAccountRename();
    fake.settle(store);
    store.openAccountRename(ACCOUNT);
    release();

    expect(await saving).toBe(true);
    fake.settle(store);
    expect(store.getState()).toMatchObject({ fleet: true, accounts: { renaming: null } });
    expect(fake.index()).toBe(1);
  });
});
