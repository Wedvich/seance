import { describe, expect, test } from "bun:test";
import {
  EVENT_BATCH_BYTES,
  EVENT_BATCH_MAX,
  SESSION_VIEW_BATCH_MS,
  SESSION_VIEW_LEASE_MS,
  SESSION_VIEW_LEASES_MAX,
  SESSION_VIEW_LEASES_PER_PANE,
  type SessionDigestResponse,
  type SessionViewEvent,
} from "@seance/shared";
import { createSessionViews, FRAME_BATCHES_PER_SECOND, type UnstampedEvent, type ViewTimer } from "./session-views.ts";

/** A clock and one-shot timers the test advances by hand: no window here runs on real time. */
function fakeTime(): { now: () => number; timer: ViewTimer; advance: (ms: number) => void; pending: () => number } {
  let at = 1_000_000;
  let next = 0;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const advance = (ms: number): void => {
    const until = at + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.due <= until)
        .toSorted((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
      if (due === undefined) break;
      timers.delete(due[0]);
      at = Math.max(at, due[1].due);
      due[1].fn();
    }
    at = until;
  };
  return {
    now: () => at,
    timer: (fn, ms) => {
      const id = next++;
      timers.set(id, { due: at + ms, fn });
      return () => timers.delete(id);
    },
    advance,
    pending: () => timers.size,
  };
}

const LEASE = (n: number): string => `lease-0000-0000-${String(n).padStart(4, "0")}`;
const DIGEST: SessionDigestResponse = { ok: true, sessionDigest: { at: 1, agent: "claude" } };

function setup(live: readonly string[] = ["%1", "%2"]) {
  const time = fakeTime();
  const sent: SessionViewEvent[] = [];
  const views = createSessionViews({
    livePane: (pane) => Promise.resolve(live.includes(pane)),
    sessionDigest: () => Promise.resolve(DIGEST),
    send: (event) => {
      sent.push(event);
      return Promise.resolve(true);
    },
    now: time.now,
    timer: time.timer,
  });
  return { time, sent, views };
}

const busy: UnstampedEvent = { kind: "state", state: "busy" };
const tool = (n: number): UnstampedEvent => ({ kind: "tool", id: `t${n}`, name: "Bash", class: "shell", status: "ok" });

describe("session view leases", () => {
  test("open answers the digest and the pane's seq, and counts a viewer", async () => {
    const { views } = setup();
    const counts: number[] = [];
    views.watch("%1", (n) => counts.push(n));
    expect(await views.request({ pane: "%1", op: "open", lease: LEASE(1) })).toEqual({
      ok: true,
      seq: 0,
      sessionDigest: { at: 1, agent: "claude" },
    });
    expect(views.viewers("%1")).toBe(1);
    expect(counts).toEqual([0, 1]);
  });

  test("a pane with no live session is not_found, and holds no lease", async () => {
    const { views } = setup([]);
    const reply = await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    expect(reply.ok).toBe(false);
    expect(!reply.ok && reply.code).toBe("not_found");
    expect(views.viewers("%1")).toBe(0);
  });

  test("a lease expires unrenewed, and renewing holds it", async () => {
    const { views, time } = setup();
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    time.advance(SESSION_VIEW_LEASE_MS - 1);
    expect(await views.request({ pane: "%1", op: "renew", lease: LEASE(1) })).toEqual({ ok: true });
    time.advance(SESSION_VIEW_LEASE_MS - 1);
    expect(views.viewers("%1")).toBe(1);
    time.advance(1);
    expect(views.viewers("%1")).toBe(0);
    const late = await views.request({ pane: "%1", op: "renew", lease: LEASE(1) });
    expect(!late.ok && late.code).toBe("expired");
  });

  test("a renewal naming another pane is expired, and the lease stands", async () => {
    const { views } = setup();
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    const reply = await views.request({ pane: "%2", op: "renew", lease: LEASE(1) });
    expect(!reply.ok && reply.code).toBe("expired");
    expect(views.viewers("%1")).toBe(1);
  });

  test("close is idempotent, and a close naming another pane leaves the lease", async () => {
    const { views } = setup();
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    expect(await views.request({ pane: "%2", op: "close", lease: LEASE(1) })).toEqual({ ok: true });
    expect(views.viewers("%1")).toBe(1);
    expect(await views.request({ pane: "%1", op: "close", lease: LEASE(1) })).toEqual({ ok: true });
    expect(await views.request({ pane: "%1", op: "close", lease: LEASE(1) })).toEqual({ ok: true });
    expect(views.viewers("%1")).toBe(0);
  });

  test("a repeated open keeps one lease; one naming another pane is refused", async () => {
    const { views } = setup();
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    expect((await views.request({ pane: "%1", op: "open", lease: LEASE(1) })).ok).toBe(true);
    expect(views.viewers("%1")).toBe(1);
    const other = await views.request({ pane: "%2", op: "open", lease: LEASE(1) });
    expect(!other.ok && other.code).toBe("invalid_request");
  });

  test("past the per-pane cap an open is full", async () => {
    const { views } = setup();
    for (let i = 0; i < SESSION_VIEW_LEASES_PER_PANE; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each open after the last
      expect((await views.request({ pane: "%1", op: "open", lease: LEASE(i) })).ok).toBe(true);
    }
    const reply = await views.request({ pane: "%1", op: "open", lease: LEASE(99) });
    expect(!reply.ok && reply.code).toBe("full");
  });

  test("past the machine's cap an open is full", async () => {
    const panes = Array.from({ length: SESSION_VIEW_LEASES_MAX + 1 }, (_, i) => `%${i + 1}`);
    const { views } = setup(panes);
    for (let i = 0; i < SESSION_VIEW_LEASES_MAX; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each open after the last
      expect((await views.request({ pane: panes[i] ?? "", op: "open", lease: LEASE(i) })).ok).toBe(true);
    }
    const reply = await views.request({ pane: panes[SESSION_VIEW_LEASES_MAX] ?? "", op: "open", lease: LEASE(99) });
    expect(!reply.ok && reply.code).toBe("full");
  });

  test("two opens racing for the last slot: one lease is taken, the other full", async () => {
    const { views } = setup();
    for (let i = 0; i < SESSION_VIEW_LEASES_PER_PANE - 1; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each open after the last
      await views.request({ pane: "%1", op: "open", lease: LEASE(i) });
    }
    const [a, b] = await Promise.all([
      views.request({ pane: "%1", op: "open", lease: LEASE(50) }),
      views.request({ pane: "%1", op: "open", lease: LEASE(51) }),
    ]);
    expect([a.ok, b.ok].toSorted()).toEqual([false, true]);
    expect(views.viewers("%1")).toBe(SESSION_VIEW_LEASES_PER_PANE);
  });

  test("stop drops every lease, tells every watcher zero, and refuses opens", async () => {
    const { views, time } = setup();
    const counts: number[] = [];
    views.watch("%1", (n) => counts.push(n));
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    views.stop();
    expect(counts).toEqual([0, 1, 0]);
    expect(time.pending()).toBe(0);
    const reply = await views.request({ pane: "%1", op: "open", lease: LEASE(2) });
    expect(!reply.ok && reply.code).toBe("unsupported");
  });
});

describe("the stream", () => {
  test("an unwatched pane's events are dropped unstamped", async () => {
    const { views, sent, time } = setup();
    views.publish("%1", [busy], "frame");
    time.advance(SESSION_VIEW_BATCH_MS * 4);
    expect(sent).toEqual([]);
    expect(await views.request({ pane: "%1", op: "open", lease: LEASE(1) })).toMatchObject({ seq: 0 });
  });

  test("events are stamped, sent at once, and the next batch waits out the interval", async () => {
    const { views, sent, time } = setup();
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    views.publish("%1", [busy, tool(1)], "frame");
    time.advance(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      lease: LEASE(1),
      pane: "%1",
      events: [
        { ...busy, seq: 1, at: time.now() },
        { ...tool(1), seq: 2, at: time.now() },
      ],
    });
    views.publish("%1", [tool(2)], "frame");
    time.advance(SESSION_VIEW_BATCH_MS - 1);
    expect(sent).toHaveLength(1);
    time.advance(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.events.map((e) => e.seq)).toEqual([3]);
  });

  test("each lease on a pane gets the batch, and only that pane's", async () => {
    const { views, sent, time } = setup();
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    await views.request({ pane: "%1", op: "open", lease: LEASE(2) });
    await views.request({ pane: "%2", op: "open", lease: LEASE(3) });
    views.publish("%1", [busy], "frame");
    time.advance(0);
    expect(sent.map((s) => s.lease).toSorted()).toEqual([LEASE(1), LEASE(2)]);
  });

  test("a viewer opening later sees the pane's seq so far, never earlier events", async () => {
    const { views, sent, time } = setup();
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    views.publish("%1", [busy, busy], "frame");
    time.advance(0);
    expect(await views.request({ pane: "%1", op: "open", lease: LEASE(2) })).toMatchObject({ seq: 2 });
    time.advance(SESSION_VIEW_BATCH_MS);
    expect(sent.filter((s) => s.lease === LEASE(2))).toEqual([]);
  });

  test("past the count cap within one interval, the rest are dropped and the seq shows the gap", async () => {
    const { views, sent, time } = setup();
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    views.publish("%1", [busy], "frame");
    time.advance(0);
    views.publish(
      "%1",
      Array.from({ length: EVENT_BATCH_MAX + 5 }, (_, i) => tool(i)),
      "daemon",
    );
    views.publish("%1", [busy], "daemon");
    time.advance(SESSION_VIEW_BATCH_MS);
    const second = sent[1]?.events ?? [];
    expect(second).toHaveLength(EVENT_BATCH_MAX);
    expect(second.at(-1)?.seq).toBe(1 + EVENT_BATCH_MAX);
    views.publish("%1", [busy], "daemon");
    time.advance(SESSION_VIEW_BATCH_MS);
    expect(sent[2]?.events[0]?.seq).toBe(1 + EVENT_BATCH_MAX + 5 + 1 + 1);
  });

  test("a batch stays within the byte cap", async () => {
    const { views, sent, time } = setup();
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    const big: UnstampedEvent = {
      kind: "message",
      role: "assistant",
      text: "x".repeat(4000),
      turn: "t",
      part: "final",
    };
    views.publish(
      "%1",
      Array.from({ length: 20 }, () => big),
      "daemon",
    );
    time.advance(0);
    const batch = sent[0];
    expect(batch).toBeDefined();
    expect(new TextEncoder().encode(JSON.stringify(batch)).length).toBeLessThanOrEqual(EVENT_BATCH_BYTES);
    expect(batch?.events.length).toBeLessThan(20);
  });

  test("a session's frames past the intake cap in a second are dropped as a gap; the daemon's are not", async () => {
    const { views, sent, time } = setup();
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    for (let i = 0; i < FRAME_BATCHES_PER_SECOND + 2; i += 1) views.publish("%1", [tool(i)], "frame");
    views.publish("%1", [busy], "daemon");
    time.advance(0);
    const seqs = sent.flatMap((s) => s.events.map((e) => e.seq));
    expect(seqs).toEqual([1, 2, 3, 4, FRAME_BATCHES_PER_SECOND + 3]);
    time.advance(1_000);
    views.publish("%1", [busy], "frame");
    time.advance(SESSION_VIEW_BATCH_MS);
    expect(sent.at(-1)?.events.map((e) => e.seq)).toEqual([FRAME_BATCHES_PER_SECOND + 4]);
  });

  test("a closed lease's pending batch is never sent", async () => {
    const { views, sent, time } = setup();
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    views.publish("%1", [busy], "frame");
    time.advance(0);
    views.publish("%1", [busy], "frame");
    await views.request({ pane: "%1", op: "close", lease: LEASE(1) });
    time.advance(SESSION_VIEW_BATCH_MS * 2);
    expect(sent).toHaveLength(1);
  });

  test("a send that fails is a gap, not a retry", async () => {
    const time = fakeTime();
    let calls = 0;
    const views = createSessionViews({
      livePane: () => Promise.resolve(true),
      sessionDigest: () => Promise.resolve(DIGEST),
      send: () => {
        calls += 1;
        return Promise.reject(new Error("socket gone"));
      },
      now: time.now,
      timer: time.timer,
    });
    await views.request({ pane: "%1", op: "open", lease: LEASE(1) });
    views.publish("%1", [busy], "frame");
    time.advance(SESSION_VIEW_BATCH_MS * 4);
    expect(calls).toBe(1);
  });
});
