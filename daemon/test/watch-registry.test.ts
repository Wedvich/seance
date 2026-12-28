import { describe, expect, test } from "bun:test";
import {
  parseWatchSet,
  watchJsonBytes,
  WATCH_EVENT_JSON_MAX,
  WATCH_FLEET_PRS,
  WATCH_FLEET_REPOS,
  type ParsedWatchSet,
  type WatchEventRequest,
  type WatchEventResponse,
  type WatchRepoCursor,
} from "@seance/shared";
import {
  createWatchRegistry,
  HEAD_GRACE_POLLS,
  WATCH_SET_TTL_MS,
  type CommentItem,
  type PrReading,
  type RunReading,
  type WatchRegistry,
} from "../src/watch-registry.ts";
import type { RepoReading, RepoSnapshot } from "../src/watch-repo.ts";

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const BOOT = uuid(9000);
const BOOT_2 = uuid(9001);
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);
const INTERVAL = 1000;

interface Spec {
  readonly id: number;
  readonly pr?: number;
  readonly run?: number;
  readonly head?: string;
  readonly seen?: readonly string[];
  readonly bad?: true;
  /** The set's `since` for opted-in review activity. */
  readonly since?: number;
}

function entryOf(spec: Spec): Record<string, unknown> {
  const url =
    spec.bad === true
      ? "https://example.com/x"
      : spec.run === undefined
        ? `https://github.com/o/r/pull/${spec.pr}`
        : `https://github.com/o/r/actions/runs/${spec.run}`;
  return {
    id: uuid(spec.id),
    kind: spec.run === undefined ? "pr" : "run",
    url,
    seen: spec.seen ?? [],
    ...(spec.head === undefined ? {} : { head: spec.head }),
    ...(spec.since === undefined ? {} : { comments: true, since: spec.since }),
  };
}

function setOf(n: number, specs: readonly Spec[], boot: string = BOOT): ParsedWatchSet {
  const parsed = parseWatchSet({ gen: { boot, n }, watches: specs.map(entryOf) });
  if (parsed === null) throw new Error("test set did not parse");
  return parsed;
}

const prKey = (n: number): string => `pr:o/r#${n}`;
const runKey = (n: number): string => `run:o/r/${n}`;

const open = (head?: string, extra: Partial<Extract<PrReading, { kind: "open" }>> = {}): PrReading => ({
  kind: "open",
  conflict: false,
  failing: [],
  ...(head === undefined ? {} : { head }),
  ...extra,
});

const prs = (...entries: [number, PrReading][]): { prs: Map<string, PrReading>; runs: Map<string, RunReading> } => ({
  prs: new Map(entries.map(([n, r]) => [prKey(n), r])),
  runs: new Map(),
});

const runs = (...entries: [number, RunReading][]): { prs: Map<string, PrReading>; runs: Map<string, RunReading> } => ({
  prs: new Map(),
  runs: new Map(entries.map(([n, r]) => [runKey(n), r])),
});

/** Every microtask the registry's send chain queued has run once a macrotask has. */
const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

interface Fixture {
  readonly registry: WatchRegistry;
  readonly sent: { readonly to: string; readonly request: WatchEventRequest }[];
  readonly logs: { readonly info: string[]; readonly warn: string[] };
  /** Replaces what `send` answers; the default delivers every event. */
  answer: (to: string, request: WatchEventRequest) => Promise<WatchEventResponse | null>;
  canReceive: (id: string) => boolean;
}

const deliverAll = (_to: string, request: WatchEventRequest): Promise<WatchEventResponse | null> =>
  Promise.resolve({ ok: true, delivered: request.events.map((e) => e.id) });
const deliverNone = (): Promise<WatchEventResponse | null> => Promise.resolve({ ok: true, delivered: [] });

function fixture(intervalMs: number = INTERVAL): Fixture {
  const sent: Fixture["sent"][number][] = [];
  const logs: Fixture["logs"] = { info: [], warn: [] };
  const f: Fixture = {
    sent,
    logs,
    answer: deliverAll,
    canReceive: () => true,
    registry: createWatchRegistry({
      send: (to, request) => {
        sent.push({ to, request });
        return f.answer(to, request);
      },
      canReceive: (id) => f.canReceive(id),
      intervalMs,
      log: { info: (m) => logs.info.push(m), warn: (m) => logs.warn.push(m) },
    }),
  };
  return f;
}

const eventsOf = (f: Fixture): WatchEventRequest["events"][number][] => f.sent.flatMap((s) => [...s.request.events]);

describe("generation", () => {
  test("a lower n on the same boot is ignored, unanswered", async () => {
    const f = fixture();
    expect(f.registry.accept("a", setOf(2, [{ id: 1, pr: 1 }]), 0)).toBe(true);
    await settle();
    expect(f.sent).toHaveLength(1);
    expect(f.registry.accept("a", setOf(1, [{ id: 2, pr: 2 }]), 1)).toBe(false);
    await settle();
    expect(f.sent).toHaveLength(1);
    expect(f.registry.wanted(1).prs.map((p) => p.key)).toEqual([prKey(1)]);
  });

  test("an equal n is re-answered as last computed, without replacing", async () => {
    const f = fixture();
    expect(
      f.registry.accept(
        "a",
        setOf(1, [
          { id: 1, pr: 1 },
          { id: 2, bad: true },
        ]),
        0,
      ),
    ).toBe(true);
    await settle();
    const first = f.sent[0]?.request.set;
    expect(first?.refused).toEqual([{ id: uuid(2), code: "invalid" }]);

    expect(f.registry.accept("a", setOf(1, [{ id: 3, pr: 3 }]), 10)).toBe(true);
    await settle();
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]?.request.set).toEqual({ gen: { boot: BOOT, n: 1 }, refused: first?.refused ?? [] });
    expect(f.registry.wanted(10).prs.map((p) => p.key)).toEqual([prKey(1)]);
  });

  test("a higher n replaces and recomputes", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.accept(
      "a",
      setOf(2, [
        { id: 2, pr: 2 },
        { id: 3, bad: true },
      ]),
      1,
    );
    await settle();
    expect(f.registry.wanted(1).prs.map((p) => p.key)).toEqual([prKey(2)]);
    const last = f.sent.at(-1)?.request.set;
    expect(last?.gen).toEqual({ boot: BOOT, n: 2 });
    expect(last?.refused).toEqual([{ id: uuid(3), code: "invalid" }]);
  });

  test("a new boot replaces the set and retires the old boot", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(5, [{ id: 1, pr: 1 }]), 0);
    await settle();
    expect(f.registry.accept("a", setOf(0, [{ id: 2, pr: 2 }], BOOT_2), 1)).toBe(true);
    await settle();
    expect(f.registry.wanted(1).prs.map((p) => p.key)).toEqual([prKey(2)]);
    const sentBefore = f.sent.length;
    expect(f.registry.accept("a", setOf(9, [{ id: 1, pr: 1 }]), 2)).toBe(false);
    await settle();
    expect(f.sent).toHaveLength(sentBefore);
  });
});

describe("every accepted set is answered", () => {
  test("echoes the generation and refuses what it did not take", async () => {
    const f = fixture();
    const specs: Spec[] = Array.from({ length: 65 }, (_v, i) => ({ id: i + 1, pr: i + 1 }));
    f.registry.accept("a", setOf(1, [...specs, { id: 100, bad: true }]), 0);
    await settle();
    const set = f.sent[0]?.request.set;
    expect(set?.gen).toEqual({ boot: BOOT, n: 1 });
    expect(set?.refused).toEqual([
      { id: uuid(100), code: "invalid" },
      { id: uuid(65), code: "invalid" },
    ]);
    expect(f.registry.wanted(0).prs).toHaveLength(64);
  });

  test("a send with no answer repeats the set until an ok answer", async () => {
    const f = fixture();
    f.answer = () => Promise.resolve(null);
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.tick(100, "failed", null);
    await settle();
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]?.request.set?.gen).toEqual({ boot: BOOT, n: 1 });
    f.answer = deliverAll;
    f.registry.tick(200, "failed", null);
    await settle();
    expect(f.sent).toHaveLength(3);
    f.registry.tick(300, "failed", null);
    await settle();
    expect(f.sent).toHaveLength(3);
  });
});

describe("refusal logging", () => {
  test("a heartbeat repeating the same refusals warns once, a change warns again", async () => {
    const f = fixture();
    f.registry.accept(
      "a",
      setOf(1, [
        { id: 1, pr: 1 },
        { id: 2, bad: true },
      ]),
      0,
    );
    await settle();
    f.registry.accept(
      "a",
      setOf(2, [
        { id: 1, pr: 1 },
        { id: 2, bad: true },
      ]),
      1,
    );
    await settle();
    expect(f.logs.warn.filter((l) => l.includes("refused 1"))).toHaveLength(1);
    f.registry.accept("a", setOf(3, [{ id: 1, pr: 1 }]), 2);
    f.registry.accept(
      "a",
      setOf(4, [
        { id: 1, pr: 1 },
        { id: 2, bad: true },
      ]),
      3,
    );
    await settle();
    expect(f.logs.warn.filter((l) => l.includes("refused 1"))).toHaveLength(2);
  });
});

describe("fleet caps", () => {
  const range = (from: number, to: number, kind: "pr" | "run" = "pr", idBase = 0): Spec[] =>
    Array.from({ length: to - from + 1 }, (_v, i) =>
      kind === "pr" ? { id: idBase + from + i, pr: from + i } : { id: idBase + from + i, run: from + i },
    );

  for (const kind of ["pr", "run"] as const) {
    test(`${kind}s: refused when full, admitted free when held by another, re-evaluated on every set`, async () => {
      const f = fixture();
      const keyOf = kind === "pr" ? prKey : runKey;
      f.registry.accept("a", setOf(1, range(1, 64, kind)), 0);
      await settle();
      f.registry.accept("c", setOf(1, range(65, 100, kind, 1000)), 0);
      await settle();
      expect(f.registry.wanted(0)[kind === "pr" ? "prs" : "runs"]).toHaveLength(WATCH_FLEET_PRS);

      const b = [...range(1, 1, kind, 2000), ...range(500, 500, kind, 2000)];
      f.registry.accept("b", setOf(1, b), 0);
      await settle();
      const bSet = f.sent.find((s) => s.to === "b")?.request.set;
      expect(bSet?.refused).toEqual([{ id: uuid(2500), code: "fleet_full" }]);

      // A cap never evicts: A re-sends its 64 and keeps them.
      f.registry.accept("a", setOf(2, range(1, 64, kind)), 1);
      await settle();
      const aSet = f.sent.findLast((s) => s.to === "a")?.request.set;
      expect(aSet?.refused).toEqual([]);

      // C drops one, B re-sends: the refused one is admitted.
      f.registry.accept("c", setOf(2, range(65, 99, kind, 1000)), 2);
      await settle();
      f.registry.accept("b", setOf(2, b), 2);
      await settle();
      const bSet2 = f.sent.findLast((s) => s.to === "b")?.request.set;
      expect(bSet2?.refused).toEqual([]);
      const wanted = f.registry.wanted(2)[kind === "pr" ? "prs" : "runs"].map((w) => w.key);
      expect(wanted).toContain(keyOf(500));
    });
  }
});

describe("expiry", () => {
  test("a set is dropped after 15 minutes without a set", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    expect(f.registry.wanted(WATCH_SET_TTL_MS).prs).toHaveLength(1);
    expect(f.registry.wanted(WATCH_SET_TTL_MS + 1).prs).toHaveLength(0);
  });

  test("an equal-generation resend refreshes the 15 minutes", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), WATCH_SET_TTL_MS - 1);
    await settle();
    expect(f.registry.wanted(WATCH_SET_TTL_MS + 1000).prs).toHaveLength(1);
    expect(f.registry.wanted(2 * WATCH_SET_TTL_MS).prs).toHaveLength(0);
  });
});

describe("level-triggered events", () => {
  test("merged is sent again until the daemon says delivered, then the watch is done", async () => {
    const f = fixture();
    f.answer = deliverNone;
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.read(prs([1, { kind: "merged", stacked: true }]), 10);
    await settle();
    f.registry.read(prs([1, { kind: "merged", stacked: true }]), 20);
    await settle();
    const merged = eventsOf(f).filter((e) => e.key === "merged");
    expect(merged).toHaveLength(2);
    expect(merged[0]?.event).toEqual({ kind: "merged", stacked: true });

    f.answer = deliverAll;
    f.registry.read(prs([1, { kind: "merged", stacked: false }]), 30);
    await settle();
    expect(eventsOf(f).filter((e) => e.key === "merged")).toHaveLength(3);
    f.registry.read(prs([1, { kind: "merged", stacked: false }]), 40);
    await settle();
    expect(eventsOf(f).filter((e) => e.key === "merged")).toHaveLength(3);
    expect(f.registry.wanted(40).prs).toEqual([]);
  });

  test("a key in the set's seen is never sent", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1, seen: ["merged"] }]), 0);
    await settle();
    expect(f.registry.wanted(0).prs).toEqual([]);
    f.registry.read(prs([1, { kind: "merged", stacked: false }]), 10);
    await settle();
    expect(eventsOf(f)).toEqual([]);
  });

  test("a closed PR and a completed run send once each", async () => {
    const f = fixture();
    f.registry.accept(
      "a",
      setOf(1, [
        { id: 1, pr: 1 },
        { id: 2, run: 7 },
      ]),
      0,
    );
    await settle();
    const failing = [{ name: "build", job: { run: "7", job: "8" } }];
    f.registry.read(
      {
        prs: new Map<string, PrReading>([[prKey(1), { kind: "closed" }]]),
        runs: new Map<string, RunReading>([
          [runKey(7), { kind: "completed", attempt: 2, conclusion: "failure", failing }],
        ]),
      },
      10,
    );
    await settle();
    const events = eventsOf(f);
    expect(events.map((e) => e.key)).toEqual(["closed", "completed:2"]);
    expect(events[1]?.event).toEqual({ kind: "completed", attempt: 2, conclusion: "failure", failing });
  });

  test("a passing run carries no failing list, and a running one nothing", async () => {
    const f = fixture();
    f.registry.accept(
      "a",
      setOf(1, [
        { id: 1, run: 1 },
        { id: 2, run: 2 },
      ]),
      0,
    );
    await settle();
    f.registry.read(
      {
        prs: new Map(),
        runs: new Map([
          [runKey(1), { kind: "completed", attempt: 1, conclusion: "success", failing: [{ name: "x" }] }],
          [runKey(2), { kind: "running" }],
        ]),
      },
      10,
    );
    await settle();
    expect(eventsOf(f)).toHaveLength(1);
    expect(eventsOf(f)[0]?.event).toEqual({ kind: "completed", attempt: 1, conclusion: "success" });
  });
});

describe("unreadable", () => {
  test("two consecutive nulls give unreadable, one or a broken streak gives none", async () => {
    const f = fixture();
    f.registry.accept(
      "a",
      setOf(1, [
        { id: 1, pr: 1 },
        { id: 2, pr: 2 },
      ]),
      0,
    );
    await settle();
    f.registry.read(prs([1, { kind: "unreadable" }], [2, { kind: "unreadable" }]), 10);
    await settle();
    expect(eventsOf(f)).toEqual([]);
    f.registry.read(prs([1, { kind: "unreadable" }], [2, open(HEAD_A)]), 20);
    await settle();
    expect(eventsOf(f).map((e) => [e.id, e.key])).toEqual([[uuid(1), "unreadable"]]);
    f.registry.read(prs([2, { kind: "unreadable" }]), 30);
    await settle();
    expect(eventsOf(f)).toHaveLength(1);
    expect(f.registry.wanted(30).prs.map((p) => p.key)).toEqual([prKey(2)]);
  });

  test("a run answered null twice is unreadable too", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, run: 1 }]), 0);
    await settle();
    f.registry.read(runs([1, { kind: "unreadable" }]), 10);
    f.registry.read(runs([1, { kind: "unreadable" }]), 20);
    await settle();
    expect(eventsOf(f).map((e) => e.key)).toEqual(["unreadable"]);
  });
});

describe("head tracking", () => {
  const checks = (head: string, extra: Partial<Extract<PrReading, { kind: "open" }>> = {}): PrReading =>
    open(head, { checks: "pass", ...extra });

  test("a set without head adopts the first head, and a later head emits with headMoved", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.read(prs([1, checks(HEAD_A)]), 10);
    await settle();
    expect(eventsOf(f)[0]?.event).toEqual({ kind: "checks", outcome: "pass", head: HEAD_A });
    f.registry.read(prs([1, checks(HEAD_B)]), 20);
    await settle();
    expect(eventsOf(f)[1]?.event).toEqual({ kind: "checks", outcome: "pass", head: HEAD_B, headMoved: true });
  });

  test("a set with head ignores a different head for the grace, then follows", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1, head: HEAD_A }]), 0);
    await settle();
    for (let i = 1; i < HEAD_GRACE_POLLS; i++) {
      f.registry.read(prs([1, checks(HEAD_B)]), i * 10);
      await settle();
    }
    expect(eventsOf(f)).toEqual([]);
    f.registry.read(prs([1, checks(HEAD_B)]), HEAD_GRACE_POLLS * 10);
    await settle();
    expect(eventsOf(f)[0]?.event).toEqual({ kind: "checks", outcome: "pass", head: HEAD_B, headMoved: true });
  });

  test("a set with head, once confirmed, follows a new head at once", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1, head: HEAD_A }]), 0);
    await settle();
    f.registry.read(prs([1, checks(HEAD_A)]), 10);
    await settle();
    expect(eventsOf(f)[0]?.event).toEqual({ kind: "checks", outcome: "pass", head: HEAD_A });
    f.registry.read(prs([1, checks(HEAD_C, { conflict: true })]), 20);
    await settle();
    expect(eventsOf(f).map((e) => e.event)).toEqual([
      { kind: "checks", outcome: "pass", head: HEAD_A },
      { kind: "checks", outcome: "pass", head: HEAD_C, headMoved: true },
      { kind: "conflict", head: HEAD_C, headMoved: true },
    ]);
  });

  test("a failing check carries its names, and an open reading with no head emits nothing", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.read(prs([1, open(undefined, { checks: "fail", conflict: true })]), 10);
    await settle();
    expect(eventsOf(f)).toEqual([]);
    const failing = [{ name: "lint", required: true as const }];
    f.registry.read(prs([1, open(HEAD_A, { checks: "fail", failing })]), 20);
    await settle();
    expect(eventsOf(f)[0]?.event).toEqual({ kind: "checks", outcome: "fail", head: HEAD_A, failing });
  });
});

describe("suspension", () => {
  test("a watch unread for more than two intervals is suspended once, with the reset", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.tick(2 * INTERVAL, "limited", 99_000);
    await settle();
    expect(eventsOf(f)).toEqual([]);
    f.registry.tick(2 * INTERVAL + 1, "limited", 99_000);
    await settle();
    expect(eventsOf(f)).toEqual([
      {
        id: uuid(1),
        key: "suspended:limited",
        event: { kind: "suspended", reason: "limited", since: 0, resetAt: 99_000 },
      },
    ]);
    f.registry.tick(5 * INTERVAL, "limited", 99_000);
    await settle();
    expect(eventsOf(f)).toHaveLength(1);
  });

  test("a read clears it, and a later stop for another reason is a new suspension", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.tick(3 * INTERVAL, "reserve", 5000);
    await settle();
    f.registry.read(prs([1, open(HEAD_A)]), 4 * INTERVAL);
    await settle();
    f.registry.tick(7 * INTERVAL, "limited", 8000);
    await settle();
    expect(eventsOf(f).map((e) => [e.key, e.event.kind === "suspended" ? e.event.since : null])).toEqual([
      ["suspended:reserve", 0],
      ["suspended:limited", 4 * INTERVAL],
    ]);
  });

  test("the key is the reason alone: a second stop for the same reason is not told again", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.tick(3 * INTERVAL, "failed", null);
    await settle();
    f.registry.read(prs([1, open(HEAD_A)]), 4 * INTERVAL);
    f.registry.tick(8 * INTERVAL, "failed", null);
    await settle();
    expect(eventsOf(f).filter((e) => e.event.kind === "suspended")).toHaveLength(1);
  });

  test("a suspension a daemon already told (its key in seen) is not sent by a leader that never saw it", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1, seen: ["suspended:failed"] }]), 500_000);
    await settle();
    f.registry.tick(500_000 + 3 * INTERVAL, "failed", null);
    await settle();
    expect(eventsOf(f)).toEqual([]);
  });

  test("a poll in flight suspends nothing: its end reads what it was reading", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.tick(3 * INTERVAL, "failed", null, true);
    await settle();
    expect(eventsOf(f)).toEqual([]);
    f.registry.tick(3 * INTERVAL + 1, "failed", null, false);
    await settle();
    expect(eventsOf(f).map((e) => e.key)).toEqual(["suspended:failed"]);
  });

  test("unauthenticated and failed carry no resetAt", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.tick(3 * INTERVAL, "unauthenticated", 5000);
    await settle();
    expect(eventsOf(f)[0]?.event).toEqual({ kind: "suspended", reason: "unauthenticated", since: 0 });
  });

  test("failed suspends only the watch that went unread, not one read in the same window", async () => {
    const f = fixture();
    f.registry.accept(
      "a",
      setOf(1, [
        { id: 1, pr: 1 },
        { id: 2, pr: 2 },
      ]),
      0,
    );
    await settle();
    f.registry.read(prs([2, open(HEAD_A)]), 2 * INTERVAL);
    await settle();
    f.registry.tick(3 * INTERVAL, "failed", null);
    await settle();
    expect(eventsOf(f).map((e) => [e.id, e.key])).toEqual([[uuid(1), "suspended:failed"]]);
  });

  test("an unacknowledged suspension is sent again", async () => {
    const f = fixture();
    f.answer = deliverNone;
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.tick(3 * INTERVAL, "failed", null);
    await settle();
    f.registry.tick(4 * INTERVAL, "failed", null);
    await settle();
    expect(eventsOf(f).filter((e) => e.key === "suspended:failed")).toHaveLength(2);
  });
});

describe("send discipline", () => {
  test("no second send to a device while one is in flight", async () => {
    const f = fixture();
    let release: (r: WatchEventResponse) => void = () => undefined;
    f.answer = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.read(prs([1, { kind: "closed" }]), 10);
    f.registry.tick(20, "failed", null);
    expect(f.sent).toHaveLength(1);
    release({ ok: true, delivered: [] });
    await settle();
    f.registry.tick(30, "failed", null);
    await settle();
    expect(f.sent.length).toBeGreaterThan(1);
  });

  test("a set accepted while a send is in flight is answered when that send ends, not at the next poll or tick", async () => {
    const f = fixture();
    let release: (r: WatchEventResponse) => void = () => undefined;
    let first = true;
    f.answer = () => {
      if (!first) return Promise.resolve({ ok: true, delivered: [] });
      first = false;
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.accept("a", setOf(2, [{ id: 1, pr: 1 }]), 1);
    expect(f.sent).toHaveLength(1);
    release({ ok: true, delivered: [] });
    await settle();
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]?.request.set?.gen).toEqual({ boot: BOOT, n: 2 });
  });

  test("a failed send warns once per stay, and the next success logs once", async () => {
    const f = fixture();
    f.answer = () => Promise.resolve(null);
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.tick(10, "failed", null);
    await settle();
    f.registry.tick(20, "failed", null);
    await settle();
    expect(f.logs.warn.filter((l) => l.includes("watch-event"))).toHaveLength(1);
    expect(f.logs.info).toEqual([]);
    f.answer = deliverAll;
    f.registry.tick(30, "failed", null);
    await settle();
    expect(f.logs.info).toHaveLength(1);
    f.registry.tick(40, "failed", null);
    await settle();
    expect(f.logs.info).toHaveLength(1);
  });

  test("an error answer counts as a failure, and a throw does too", async () => {
    const f = fixture();
    f.answer = () => Promise.resolve({ ok: false, code: "invalid_request", message: "no" });
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    expect(f.logs.warn.some((l) => l.includes("invalid_request"))).toBe(true);
    const g = fixture();
    g.answer = () => Promise.reject(new Error("boom"));
    g.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    expect(g.logs.warn.some((l) => l.includes("unreachable"))).toBe(true);
  });

  test("a device that cannot receive is sent nothing", async () => {
    const f = fixture();
    f.canReceive = () => false;
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1 }]), 0);
    await settle();
    f.registry.read(prs([1, { kind: "closed" }]), 10);
    await settle();
    expect(f.sent).toEqual([]);
  });

  test("events an early watch leaves unacknowledged cannot fill every frame ahead of the later watches", async () => {
    const f = fixture();
    const count = 30;
    const stuck = new Set(Array.from({ length: 20 }, (_v, i) => uuid(i + 1)));
    // The daemon takes nothing for the first 20 watches, as a step-3 daemon may for a watch it cannot place.
    f.answer = (_to, request) =>
      Promise.resolve({ ok: true, delivered: request.events.map((e) => e.id).filter((id) => !stuck.has(id)) });
    f.registry.accept(
      "a",
      setOf(
        1,
        Array.from({ length: count }, (_v, i) => ({ id: i + 1, run: i + 1 })),
      ),
      0,
    );
    await settle();
    const failing = Array.from({ length: 10 }, () => ({ name: "ø".repeat(100) }));
    const readings = new Map<string, RunReading>(
      Array.from(
        { length: count },
        (_v, i) => [runKey(i + 1), { kind: "completed", attempt: 1, conclusion: "failure", failing }] as const,
      ),
    );
    for (let poll = 1; poll <= 12; poll++) {
      f.registry.read({ prs: new Map(), runs: readings }, poll * 10);
      // oxlint-disable-next-line no-await-in-loop -- a poll's send ends before the next poll
      await settle();
    }
    const told = new Set(eventsOf(f).map((e) => e.id));
    for (let i = 21; i <= count; i++) expect(told.has(uuid(i))).toBe(true);
  });

  test("an oversized due list is cut in bytes and the rest goes next poll", async () => {
    const f = fixture();
    const count = 30;
    f.registry.accept(
      "a",
      setOf(
        1,
        Array.from({ length: count }, (_v, i) => ({ id: i + 1, run: i + 1 })),
      ),
      0,
    );
    await settle();
    const failing = Array.from({ length: 10 }, () => ({ name: "ø".repeat(100) }));
    const readings = new Map<string, RunReading>(
      Array.from(
        { length: count },
        (_v, i) => [runKey(i + 1), { kind: "completed", attempt: 1, conclusion: "failure", failing }] as const,
      ),
    );
    f.registry.read({ prs: new Map(), runs: readings }, 10);
    await settle();
    const first = f.sent.at(-1)?.request;
    if (first === undefined) throw new Error("nothing sent");
    // By `.length` the whole list would fit, by bytes it does not.
    expect(JSON.stringify({ events: eventsOf(f) }).length).toBeLessThan(WATCH_EVENT_JSON_MAX);
    expect(first.events.length).toBeLessThan(count);
    expect(first.events.length).toBeGreaterThan(0);
    expect(watchJsonBytes(first)).toBeLessThanOrEqual(WATCH_EVENT_JSON_MAX);
    let total = first.events.length;
    for (let poll = 2; total < count && poll < 10; poll++) {
      f.registry.read({ prs: new Map(), runs: readings }, poll * 10);
      await settle();
      const request = f.sent.at(-1)?.request;
      expect(watchJsonBytes(request)).toBeLessThanOrEqual(WATCH_EVENT_JSON_MAX);
      total += request?.events.length ?? 0;
    }
    expect(total).toBe(count);
  });
});

describe("logging", () => {
  test("no log line names a url, owner, head or watch id", async () => {
    const f = fixture();
    f.answer = () => Promise.resolve(null);
    const full = Array.from({ length: WATCH_FLEET_PRS }, (_v, i) => ({ id: i + 1, pr: i + 1 }));
    f.registry.accept("a", setOf(1, full.slice(0, 64)), 0);
    await settle();
    f.registry.accept("c", setOf(1, full.slice(64)), 0);
    await settle();
    f.registry.accept(
      "b",
      setOf(1, [
        { id: 500, pr: 500, head: HEAD_A },
        { id: 501, bad: true },
      ]),
      0,
    );
    await settle();
    f.registry.tick(10, "failed", null);
    await settle();
    const text = [...f.logs.info, ...f.logs.warn].join("\n");
    expect(f.logs.warn.length).toBeGreaterThan(0);
    for (const secret of ["github.com", "o/r", HEAD_A, uuid(500), uuid(501), uuid(1)]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("review activity (docs/watch-comments.md P1)", () => {
  const T = 1_796_900_000_000;
  const withComments = (
    n: number,
    reading: PrReading,
    items: readonly CommentItem[],
  ): Parameters<WatchRegistry["read"]>[0] => ({
    prs: new Map([[prKey(n), reading]]),
    runs: new Map(),
    comments: new Map([[prKey(n), items]]),
  });
  const commentEvents = (f: Fixture): WatchEventRequest["events"][number][] =>
    eventsOf(f).filter((e) => e.event.kind === "comments");

  test("activity since the watch was made is one event of counts and states, told once", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1, since: T }]), 0);
    await settle();
    const items: CommentItem[] = [
      { at: T - 1000 },
      { at: T - 500, review: "APPROVED" },
      { at: T },
      { at: T + 1000, review: "CHANGES_REQUESTED" },
      { at: T + 2000, review: "COMMENTED" },
      { at: T + 3000, review: "CHANGES_REQUESTED" },
    ];
    f.registry.read(withComments(1, open(), items), 10);
    await settle();
    expect(commentEvents(f)).toEqual([
      {
        id: uuid(1),
        key: `comments:${T + 3000}`,
        event: {
          kind: "comments",
          at: T + 3000,
          comments: 1,
          reviews: 3,
          states: ["CHANGES_REQUESTED", "COMMENTED"],
        },
      },
    ]);
    f.registry.read(withComments(1, open(), items), 20);
    await settle();
    expect(commentEvents(f)).toHaveLength(1);

    // Only what is newer than the last told counts.
    f.registry.read(withComments(1, open(), [...items, { at: T + 9000 }]), 30);
    await settle();
    expect(commentEvents(f).map((e) => e.event)).toEqual([
      expect.objectContaining({ at: T + 3000 }),
      { kind: "comments", at: T + 9000, comments: 1, reviews: 0, states: [] },
    ]);
  });

  test("a pending review submitted after a newer one is still new: the key is a time, not an id", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1, since: T }]), 0);
    await settle();
    f.registry.read(withComments(1, open(), [{ at: T + 1000, review: "COMMENTED" }]), 10);
    await settle();
    // The human's review was started (and numbered) first, and submitted after the bot's.
    f.registry.read(
      withComments(1, open(), [
        { at: T + 1000, review: "COMMENTED" },
        { at: T + 5000, review: "CHANGES_REQUESTED" },
      ]),
      20,
    );
    await settle();
    expect(commentEvents(f).map((e) => e.key)).toEqual([`comments:${T + 1000}`, `comments:${T + 5000}`]);
  });

  test("a new leader judges from the set's seen: nothing told is told again", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1, since: T, seen: [`comments:${T + 3000}`] }]), 0);
    await settle();
    const items: CommentItem[] = [{ at: T + 1000 }, { at: T + 3000, review: "APPROVED" }];
    f.registry.read(withComments(1, open(), items), 10);
    await settle();
    expect(commentEvents(f)).toEqual([]);
    f.registry.read(withComments(1, open(), [...items, { at: T + 4000, review: "DISMISSED" }]), 20);
    await settle();
    expect(commentEvents(f).map((e) => e.event)).toEqual([
      { kind: "comments", at: T + 4000, comments: 0, reviews: 1, states: ["DISMISSED"] },
    ]);
  });

  test("an event the daemon did not take is sent again, and stops once acknowledged", async () => {
    const f = fixture();
    f.answer = deliverNone;
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1, since: T }]), 0);
    await settle();
    const items: CommentItem[] = [{ at: T + 1000 }];
    f.registry.read(withComments(1, open(), items), 10);
    await settle();
    f.registry.read(withComments(1, open(), items), 20);
    await settle();
    expect(commentEvents(f)).toHaveLength(2);
    f.answer = deliverAll;
    f.registry.read(withComments(1, open(), items), 30);
    await settle();
    f.registry.read(withComments(1, open(), items), 40);
    await settle();
    expect(commentEvents(f)).toHaveLength(3);
  });

  test("only a watch that asked hears activity, and the PR is marked for the read only while one asks", async () => {
    const f = fixture();
    f.registry.accept(
      "a",
      setOf(1, [
        { id: 1, pr: 1 },
        { id: 2, pr: 1, since: T },
        { id: 3, pr: 2 },
      ]),
      0,
    );
    await settle();
    expect(f.registry.wanted(0).prs).toEqual([
      { key: prKey(1), pr: { owner: "o", repo: "r", number: 1 }, comments: true },
      { key: prKey(2), pr: { owner: "o", repo: "r", number: 2 } },
    ]);
    f.registry.read(withComments(1, open(), [{ at: T + 1000 }]), 10);
    await settle();
    expect(commentEvents(f).map((e) => e.id)).toEqual([uuid(2)]);

    // The daemon's mute restates the same watch without the field: no event, and no read is asked for.
    f.registry.accept(
      "a",
      setOf(2, [
        { id: 1, pr: 1 },
        { id: 2, pr: 1 },
        { id: 3, pr: 2 },
      ]),
      20,
    );
    await settle();
    expect(f.registry.wanted(20).prs.some((p) => p.comments === true)).toBe(false);
    f.registry.read(withComments(1, open(), [{ at: T + 1000 }, { at: T + 2000 }]), 30);
    await settle();
    expect(commentEvents(f)).toHaveLength(1);
  });

  test("activity counts only beside a reading of the PR from the same poll", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1, since: T }]), 0);
    await settle();
    f.registry.read({ prs: new Map(), runs: new Map(), comments: new Map([[prKey(1), [{ at: T + 1000 }]]]) }, 10);
    await settle();
    expect(commentEvents(f)).toEqual([]);
    // A poll that read the PR but no activity (a failed `m<i>` run) leaves the last activity reading stale.
    f.registry.read(prs([1, open()]), 20);
    await settle();
    expect(commentEvents(f)).toEqual([]);
  });

  test("activity comes after the PR's own events in one frame, and a merge ends the watch's activity too", async () => {
    const f = fixture();
    f.registry.accept("a", setOf(1, [{ id: 1, pr: 1, head: HEAD_A, since: T }]), 0);
    await settle();
    f.registry.read(withComments(1, open(HEAD_A, { conflict: true }), [{ at: T + 1000 }]), 10);
    await settle();
    expect(eventsOf(f).map((e) => e.event.kind)).toEqual(["conflict", "comments"]);
    // The poller reads activity only for an open PR.
    f.registry.read(prs([1, { kind: "merged", stacked: false }]), 20);
    await settle();
    f.registry.read(withComments(1, open(HEAD_A), [{ at: T + 3000 }]), 30);
    await settle();
    expect(eventsOf(f).map((e) => e.event.kind)).toEqual(["conflict", "comments", "merged"]);
  });
});

describe("a watched repository", () => {
  const MIN = 60_000;
  const T0 = 1_800_000_000_000;
  const short = (oid: string): string => oid.slice(0, 12);
  const KEY = "repo:o/r";

  function repoSet(n: number, cursors: readonly WatchRepoCursor[], url = "https://github.com/o/r"): ParsedWatchSet {
    const parsed = parseWatchSet({
      gen: { boot: BOOT, n },
      watches: cursors.map((cursor, i) => ({ id: uuid(i + 1), kind: "repo", url, seen: [], cursor })),
    });
    if (parsed === null || parsed.invalid.length > 0) throw new Error("test set did not parse");
    return parsed;
  }

  interface State {
    readonly opened?: readonly (readonly [number, number])[];
    readonly heads?: readonly (readonly [number, string])[];
    readonly branch?: string;
  }
  /** A reading of issues opened at a time, open PRs older than any cursor here, and the default branch. */
  const reading = ({ opened = [], heads = [], branch = HEAD_A }: State = {}): RepoSnapshot => ({
    kind: "read",
    branch,
    pushedAt: 0,
    items: opened.map(([number, at]) => ({
      type: "issue",
      number,
      changes: [{ what: "opened", at }],
      cutAt: null,
    })),
    open: heads.map(([number, head]) => ({ number, head, createdAt: 0, updatedAt: 0 })),
    newest: Math.max(0, ...opened.map(([, at]) => at)),
    cutAt: null,
  });
  const read = (f: Fixture, now: number, value: RepoReading): Promise<void> => {
    f.registry.read({ prs: new Map(), runs: new Map(), repos: new Map([[KEY, value]]) }, now);
    return settle();
  };
  /** Accepts a set and lets its answer land, so the next read's events are not held behind it. */
  const accept = (f: Fixture, set: ParsedWatchSet, now: number): Promise<void> => {
    f.registry.accept("a", set, now);
    return settle();
  };
  const bodies = (f: Fixture) => eventsOf(f).flatMap((e) => (e.event.kind === "repo" ? [e.event] : []));
  const numbers = (f: Fixture): (readonly number[])[] => bodies(f).map((b) => b.items.map((item) => item.number));
  const base: WatchRepoCursor = { n: 1, at: T0, branch: short(HEAD_A), heads: [] };

  test("one target is read once for every watch on it, and each is told once", async () => {
    const f = fixture(MIN);
    await accept(f, repoSet(1, [base, { ...base, n: 7 }]), T0);
    expect(f.registry.wanted(T0).repos).toEqual([{ key: KEY, repo: { owner: "o", repo: "r" } }]);
    await read(f, T0 + 5 * MIN, reading({ opened: [[3, T0 + MIN]] }));
    await read(f, T0 + 6 * MIN, reading({ opened: [[3, T0 + MIN]] }));
    expect(eventsOf(f).map((e) => [e.id, e.key])).toEqual([
      [uuid(1), "repo:2"],
      [uuid(2), "repo:8"],
    ]);
  });

  test("what the daemon would not take yet is sent again as one event with what joined it", async () => {
    const f = fixture(MIN);
    await accept(f, repoSet(1, [base]), T0);
    await settle();
    f.answer = deliverNone;
    await read(f, T0 + 5 * MIN, reading({ opened: [[3, T0 + MIN]] }));
    const both = reading({
      opened: [
        [3, T0 + MIN],
        [4, T0 + 5 * MIN],
      ],
    });
    f.answer = deliverAll;
    await read(f, T0 + 7 * MIN, both);
    await read(f, T0 + 8 * MIN, both);
    expect(numbers(f)).toEqual([[3], [3, 4]]);
    expect(bodies(f).map((b) => b.cursor.n)).toEqual([2, 2]);
  });

  test("a new leader tells exactly what the old one had not, from the cursor in the daemon's set", async () => {
    const old = fixture(MIN);
    await accept(old, repoSet(1, [base]), T0);
    await read(old, T0 + 5 * MIN, reading({ opened: [[3, T0 + MIN]], heads: [[9, HEAD_A]] }));
    const cursor = bodies(old)[0]?.cursor;
    if (cursor === undefined) throw new Error("nothing told");

    // Hours with no leader: an issue opened, a push to #9 and the default branch moved meanwhile.
    const next = fixture(MIN);
    const later = T0 + 180 * MIN;
    await accept(next, repoSet(2, [cursor]), later);
    const now = reading({
      opened: [
        [3, T0 + MIN],
        [4, T0 + 90 * MIN],
      ],
      heads: [[9, HEAD_B]],
      branch: HEAD_C,
    });
    await read(next, later, now);
    await read(next, later + MIN, now);
    await read(next, later + 2 * MIN, now);
    expect(numbers(next)).toEqual([[4], [9]]);
    expect(bodies(next)[1]).toMatchObject({
      items: [{ head: { from: short(HEAD_A), to: HEAD_B } }],
      branch: { from: short(HEAD_A), to: HEAD_C },
      cursor: { n: 4 },
    });
  });

  test("a missed poll loses nothing: a failed read is no reading, and the next one tells", async () => {
    const f = fixture(MIN);
    await accept(f, repoSet(1, [base]), T0);
    await read(f, T0 + MIN, reading());
    f.registry.read({ prs: new Map(), runs: new Map(), repos: new Map() }, T0 + 2 * MIN);
    await settle();
    expect(bodies(f)).toEqual([]);
    await read(f, T0 + 5 * MIN, reading({ opened: [[3, T0 + 90_000]] }));
    expect(numbers(f)).toEqual([[3]]);
  });

  test("a set behind an event it crossed only repeats the event, for the daemon to refuse", async () => {
    const f = fixture(MIN);
    await accept(f, repoSet(1, [base]), T0);
    await read(f, T0 + 5 * MIN, reading({ opened: [[3, T0 + MIN]] }));
    await accept(f, repoSet(2, [base]), T0 + 5 * MIN);
    await settle();
    expect(bodies(f).map((b) => b.cursor.n)).toEqual([2, 2]);
    const told = bodies(f)[0]?.cursor;
    if (told === undefined) throw new Error("nothing told");
    await accept(f, repoSet(3, [told]), T0 + 5 * MIN);
    await read(f, T0 + 6 * MIN, reading({ opened: [[3, T0 + MIN]] }));
    expect(bodies(f)).toHaveLength(2);
  });

  test("two unreadable polls end it; one does not", async () => {
    const f = fixture(MIN);
    await accept(f, repoSet(1, [base]), T0);
    await read(f, T0 + MIN, { kind: "unreadable" });
    expect(eventsOf(f)).toEqual([]);
    await read(f, T0 + 2 * MIN, { kind: "unreadable" });
    expect(eventsOf(f).map((e) => e.key)).toEqual(["unreadable"]);
    expect(f.registry.wanted(T0 + 2 * MIN).repos).toEqual([]);
  });

  test("the fleet cap counts repositories alone, and one already watched takes no room", async () => {
    const f = fixture(MIN);
    for (let i = 0; i < WATCH_FLEET_REPOS; i += 1) {
      f.registry.accept(`m${i}`, repoSet(1, [base], `https://github.com/o/r${i}`), T0);
    }
    f.registry.accept("same", repoSet(1, [base], "https://github.com/o/r0"), T0);
    f.registry.accept("over", repoSet(1, [base], "https://github.com/o/one-more"), T0);
    f.registry.accept("pr", setOf(1, [{ id: 1, pr: 1 }]), T0);
    await settle();
    const refused = (to: string): unknown => f.sent.find((s) => s.to === to)?.request.set?.refused;
    expect(refused("same")).toEqual([]);
    expect(refused("over")).toEqual([{ id: uuid(1), code: "fleet_full" }]);
    expect(refused("pr")).toEqual([]);
  });
});
