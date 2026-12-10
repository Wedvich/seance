// Starred repos end to end through the real RelayClient and Store, against a relay double that holds
// `stars:repos` with the real CAS rule and fans a write out to the other sockets as `store-changed`.
// Not a reference for relay behaviour; DESIGN.md's wire protocol is.
import {
  APP_ID,
  AT_REST_OPS,
  importPsk,
  isRecord,
  parseEnvelope,
  RelayClient,
  sealAtRest,
  STARRED_REPOS_KEY,
  STARRED_REPOS_MAX,
  TASK_REQUEST_LIMITS,
  toBase64,
  type StoreRecord,
} from "@seance/shared";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { Store } from "../src/store.ts";
import { pollUntil } from "./poll.ts";
import { installBrowserGlobals, setVisibility } from "./stubs.ts";

installBrowserGlobals();

const TOKEN = "test-bearer-token";
const API = "github.com/acme/api";
const TOOL = "github.com/acme/tool";
const BLOG = "github.com/me/blog";

let key: CryptoKey;
let otherKey: CryptoKey;

beforeAll(async () => {
  key = await importPsk(toBase64(new Uint8Array(32).fill(7)));
  otherKey = await importPsk(toBase64(new Uint8Array(32).fill(8)));
});

type Frame = Record<string, unknown>;

interface Double {
  readonly url: string;
  readonly records: Map<string, StoreRecord>;
  readonly received: Frame[];
  readonly sockets: Set<ServerWebSocket<unknown>>;
  /** Answers every frame naming a `stars:` key `invalid_request`, as a relay that predates the prefix does. */
  legacy: boolean;
  /** Replies to the next `store-put` with this refusal. */
  refuseNextPut: string | null;
  /** A write is not announced to the other sockets. */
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
        const refuse = (code: string): void => {
          ws.send(JSON.stringify({ t: "store-refused", re, code }));
        };
        const at = typeof frame["key"] === "string" ? records.get(frame["key"]) : undefined;
        if (double.legacy && typeof frame["key"] === "string" && frame["key"].startsWith("stars:")) {
          refuse("invalid_request");
          return;
        }
        switch (frame["t"]) {
          case "store-get":
            ws.send(JSON.stringify({ t: "store-record", re, record: at ?? null }));
            return;
          case "store-put": {
            const env = parseEnvelope(frame["env"]);
            if (typeof frame["key"] !== "string" || env === null) {
              refuse("invalid_request");
              return;
            }
            if (double.refuseNextPut !== null) {
              const code = double.refuseNextPut;
              double.refuseNextPut = null;
              refuse(code);
              return;
            }
            if ((at?.version ?? 0) !== frame["expect"]) {
              refuse("version_conflict");
              return;
            }
            const version = (at?.version ?? 0) + 1;
            records.set(frame["key"], { key: frame["key"], version, env });
            ws.send(JSON.stringify({ t: "store-written", re, version }));
            if (double.muted) return;
            for (const other of sockets) {
              if (other !== ws) other.send(JSON.stringify({ t: "store-changed", key: frame["key"], version }));
            }
            return;
          }
          default:
            refuse("invalid_request");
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
    legacy: false,
    refuseNextPut: null,
    muted: false,
    stop: () => server.stop(true),
  };
  doubles.push(double);
  return double;
}

async function openStore(double: Double): Promise<Store> {
  const client = new RelayClient({
    url: double.url,
    token: TOKEN,
    key,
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

/** Opens a store and waits until the relay has answered its read of the record. */
async function openOffered(double: Double): Promise<Store> {
  const store = await openStore(double);
  await pollUntil(() => store.getState().stars.offered, "the stars read to land");
  return store;
}

async function plant(
  double: Double,
  repos: readonly string[],
  version: number,
  sealKey: CryptoKey = key,
): Promise<void> {
  double.records.set(STARRED_REPOS_KEY, {
    key: STARRED_REPOS_KEY,
    version,
    env: await sealAtRest(sealKey, { to: APP_ID, from: APP_ID }, AT_REST_OPS.starredRepos, { version, repos }),
  });
}

const puts = (double: Double): Frame[] => double.received.filter((frame) => frame["t"] === "store-put");
const reads = (double: Double): number => double.received.filter((frame) => frame["t"] === "store-get").length;
const held = (double: Double): number => double.records.get(STARRED_REPOS_KEY)?.version ?? 0;

describe("starred repos in the store", () => {
  test("against a relay that predates the prefix nothing is offered, toggling sends nothing and no notice shows", async () => {
    const double = startDouble();
    double.legacy = true;
    const store = await openStore(double);
    await pollUntil(() => reads(double) > 0, "the probe to be sent");
    // Answered by the time a second frame can be: the refusal is the only reply there is.
    await Bun.sleep(50);
    store.toggleStar(API);
    await Bun.sleep(50);
    expect(store.getState().stars).toEqual({ offered: false, repos: [], unreadable: false, notice: null });
    expect(puts(double)).toEqual([]);
  });

  test("an empty record offers stars; a toggle shows at once and lands as version 1 at expect 0", async () => {
    const double = startDouble();
    const store = await openOffered(double);
    expect(store.getState().stars.repos).toEqual([]);
    store.toggleStar(API);
    expect(store.getState().stars.repos).toEqual([API]);
    await pollUntil(() => held(double) === 1, "the write to land");
    expect(puts(double)[0]).toMatchObject({ key: STARRED_REPOS_KEY, expect: 0 });
    expect(store.getState().stars.repos).toEqual([API]);

    store.toggleStar(API);
    expect(store.getState().stars.repos).toEqual([]);
    await pollUntil(() => held(double) === 2, "the unstar to land");
    expect(puts(double)[1]).toMatchObject({ expect: 1 });
  });

  test("another client's write reaches this one through the nudge; a hidden tab reads once shown", async () => {
    const double = startDouble();
    const a = await openOffered(double);
    const b = await openOffered(double);
    b.toggleStar(API);
    await pollUntil(() => a.getState().stars.repos.includes(API), "A to show the star");

    const before = reads(double);
    try {
      setVisibility("hidden");
      b.toggleStar(TOOL);
      await pollUntil(() => held(double) === 2, "the second write to land");
      // A non-event can't be polled for.
      await Bun.sleep(50);
      expect(reads(double)).toBe(before);
    } finally {
      setVisibility("visible");
    }
    await pollUntil(() => a.getState().stars.repos.includes(TOOL), "A to read on showing");
    expect(a.getState().stars.repos).toEqual([API, TOOL]);
  });

  test("a lost race re-reads and re-applies the toggle, keeping the other client's star", async () => {
    const double = startDouble();
    const store = await openOffered(double);
    double.muted = true;
    await plant(double, [BLOG], 2);

    store.toggleStar(API);
    await pollUntil(() => held(double) === 3, "the re-applied write to land");
    expect(puts(double).map((frame) => frame["expect"])).toEqual([0, 2]);
    expect(store.getState().stars.repos).toEqual([BLOG, API]);
    expect(store.getState().stars.notice).toBeNull();
  });

  test("a refused write puts the row back and says why", async () => {
    const double = startDouble();
    const store = await openOffered(double);
    double.refuseNextPut = "rate_limited";
    store.toggleStar(API);
    await pollUntil(() => store.getState().stars.notice !== null, "the notice");
    expect(store.getState().stars.repos).toEqual([]);
    expect(store.getState().stars.notice).toBe("Couldn't star acme/api: Too many writes — try again in a minute");
    store.toggleStar(API);
    expect(store.getState().stars.notice).toBeNull();
    await pollUntil(() => held(double) === 1, "the retry to land");
  });

  test("a record sealed under another PSK shows no stars and a note, is never overwritten by a read, and the next toggle replaces it", async () => {
    const double = startDouble();
    await plant(double, [API], 4, otherKey);
    const store = await openOffered(double);
    expect(store.getState().stars).toMatchObject({ offered: true, repos: [], unreadable: true });
    expect(puts(double)).toEqual([]);

    store.toggleStar(TOOL);
    await pollUntil(() => held(double) === 5, "the replacing write to land");
    expect(puts(double)[0]).toMatchObject({ expect: 4 });
    expect(store.getState().stars).toMatchObject({ repos: [TOOL], unreadable: false });
  });

  test("past the cap a star is refused with a notice and nothing is pruned, even for an origin no machine lists; an unstar still lands", async () => {
    const double = startDouble();
    const starred = Array.from({ length: STARRED_REPOS_MAX }, (_, i) => `github.com/acme/repo-${i}`);
    await plant(double, starred, 1);
    const store = await openOffered(double);
    store.toggleStar(API);
    expect(store.getState().stars.notice).toBe("At most 16 repos can be starred — unstar one first");
    expect(store.getState().stars.repos).toEqual(starred);
    await Bun.sleep(50);
    expect(puts(double)).toEqual([]);

    store.toggleStar(starred[3] ?? "");
    await pollUntil(() => held(double) === 2, "the unstar to land");
    expect(store.getState().stars.repos).toHaveLength(STARRED_REPOS_MAX - 1);
    expect(store.getState().stars.notice).toBeNull();
  });

  test("an origin past the bound is refused with a notice, sends nothing and leaves stars offered", async () => {
    const double = startDouble();
    const store = await openOffered(double);
    store.toggleStar("x".repeat(TASK_REQUEST_LIMITS.repo + 1));
    expect(store.getState().stars.notice).toBe("Couldn't star this repo: its origin is too long to save");
    expect(store.getState().stars.offered).toBe(true);
    await Bun.sleep(50);
    expect(puts(double)).toEqual([]);
  });

  test("a relay rolled back to one without the prefix withdraws the offer on reopen, with no notice", async () => {
    const double = startDouble();
    const store = await openOffered(double);
    double.legacy = true;
    for (const ws of double.sockets) ws.close();
    await pollUntil(() => !store.getState().stars.offered, "the offer to be withdrawn");
    expect(store.getState().stars).toEqual({ offered: false, repos: [], unreadable: false, notice: null });
    store.toggleStar(API);
    await Bun.sleep(50);
    expect(puts(double)).toEqual([]);
  });

  test("a write answered invalid_request withdraws the offer and drops the pending toggles", async () => {
    const double = startDouble();
    const store = await openOffered(double);
    double.legacy = true;
    store.toggleStar(API);
    expect(store.getState().stars.repos).toEqual([API]);
    await pollUntil(() => !store.getState().stars.offered, "the offer to be withdrawn");
    expect(store.getState().stars).toEqual({ offered: false, repos: [], unreadable: false, notice: null });
  });

  test("a cap filled by another device meanwhile drops the star with the cap's reason and keeps stars offered", async () => {
    const double = startDouble();
    const almost = Array.from({ length: STARRED_REPOS_MAX - 1 }, (_, i) => `github.com/acme/repo-${i}`);
    await plant(double, almost, 1);
    const store = await openOffered(double);
    double.muted = true;
    await plant(double, [...almost, TOOL], 2);

    store.toggleStar(API);
    await pollUntil(() => store.getState().stars.notice !== null, "the notice");
    expect(store.getState().stars.notice).toBe("Couldn't star acme/api: at most 16 repos can be starred");
    expect(store.getState().stars.offered).toBe(true);
    expect(store.getState().stars.repos).toEqual([...almost, TOOL]);
    expect(puts(double)).toHaveLength(1);
  });

  test("a reopen against storage that came back at a lower version still reads it", async () => {
    const double = startDouble();
    await plant(double, [API], 5);
    const store = await openOffered(double);
    await plant(double, [BLOG], 1);
    for (const ws of double.sockets) ws.close();
    await pollUntil(() => store.getState().stars.repos.includes(BLOG), "the lower version to be read");
    expect(store.getState().stars.repos).toEqual([BLOG]);
  });
});
