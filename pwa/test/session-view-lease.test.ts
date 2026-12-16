import { describe, expect, test } from "bun:test";
import { SESSION_VIEW_RENEW_MS, type SessionViewOp, type SessionViewResponse } from "@seance/shared";
import { leaseFailure, ViewLease } from "../src/session-view-lease.ts";

/** A request the test answers by hand, in order. */
interface Asked {
  readonly op: SessionViewOp;
  readonly lease: string;
  readonly answer: (reply: SessionViewResponse | null) => Promise<void>;
}

/** The lease's world: its requests held until answered, and a timer the test fires. */
function world() {
  const asked: Asked[] = [];
  const timers: { readonly ms: number; readonly fn: () => void; cancelled: boolean }[] = [];
  const opened: [number, unknown][] = [];
  const failed: string[] = [];
  const lease = new ViewLease({
    lease: "lease-0123456789abcdef",
    request: (op, id) =>
      new Promise<SessionViewResponse | null>((resolve) => {
        asked.push({
          op,
          lease: id,
          // Resolved, then a turn of the microtask queue so the lease's continuation has run.
          answer: async (reply) => {
            resolve(reply);
            await new Promise<void>((done) => {
              queueMicrotask(done);
            });
            await Promise.resolve();
          },
        });
      }),
    every: (ms, fn) => {
      const timer = { ms, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    onOpened: (seq, digest) => void opened.push([seq, digest]),
    onFailed: (text) => void failed.push(text),
  });
  const live = () => timers.filter((t) => !t.cancelled);
  const tick = (): void => {
    for (const t of live()) t.fn();
  };
  return { lease, asked, opened, failed, live, tick };
}

describe("ViewLease", () => {
  test("opens on show, renews every 20 s while shown, and closes on hide", async () => {
    const w = world();
    w.lease.show();
    expect(w.asked.map((a) => a.op)).toEqual(["open"]);
    expect(w.asked[0]?.lease).toBe("lease-0123456789abcdef");
    await w.asked[0]?.answer({ ok: true, seq: 7 });
    expect(w.opened).toEqual([[7, null]]);
    expect(w.live().map((t) => t.ms)).toEqual([SESSION_VIEW_RENEW_MS]);
    w.tick();
    expect(w.asked.map((a) => a.op)).toEqual(["open", "renew"]);
    await w.asked[1]?.answer({ ok: true });
    w.lease.hide();
    expect(w.asked.map((a) => a.op)).toEqual(["open", "renew", "close"]);
    expect(w.live()).toEqual([]);
    // A second hide sends nothing more.
    w.lease.hide();
    expect(w.asked).toHaveLength(3);
  });

  test("a lapsed lease opens again; one nobody answered is tried at the next tick", async () => {
    const w = world();
    w.lease.show();
    await w.asked[0]?.answer({ ok: true, seq: 1 });
    w.tick();
    await w.asked[1]?.answer(null);
    expect(w.live()).toHaveLength(1);
    w.tick();
    await w.asked[2]?.answer({ ok: false, code: "expired", message: "" });
    expect(w.asked.map((a) => a.op)).toEqual(["open", "renew", "renew", "open"]);
    expect(w.live()).toEqual([]);
    await w.asked[3]?.answer({ ok: true, seq: 30 });
    expect(w.opened.map(([seq]) => seq)).toEqual([1, 30]);
    expect(w.live()).toHaveLength(1);
  });

  test("an opening nobody answered is said, then tried again at the next tick until one lands", async () => {
    const w = world();
    w.lease.show();
    await w.asked[0]?.answer(null);
    expect(w.failed).toEqual(["Couldn't reach its machine"]);
    expect(w.live()).toHaveLength(1);
    w.tick();
    expect(w.asked.map((a) => a.op)).toEqual(["open", "open"]);
    await w.asked[1]?.answer({ ok: true, seq: 2 });
    expect(w.opened).toEqual([[2, null]]);
    // The retry is gone; only the renewing ticks.
    expect(w.live()).toHaveLength(1);
    w.tick();
    expect(w.asked.map((a) => a.op)).toEqual(["open", "open", "renew"]);
  });

  test("a refusal is said in words and stops the renewing", async () => {
    const w = world();
    w.lease.show();
    await w.asked[0]?.answer({ ok: false, code: "full", message: "" });
    expect(w.failed).toEqual(["Too many views of this session are open"]);
    expect(w.live()).toEqual([]);
    const again = world();
    again.lease.show();
    await again.asked[0]?.answer({ ok: true, seq: 0 });
    again.tick();
    await again.asked[1]?.answer({ ok: false, code: "not_found", message: "" });
    expect(again.failed).toEqual(["That session is no longer running"]);
    expect(again.live()).toEqual([]);
  });

  test("an opening answered after a hide is let go, and starts no renewing", async () => {
    const w = world();
    w.lease.show();
    w.lease.hide();
    await w.asked[0]?.answer({ ok: true, seq: 3 });
    expect(w.asked.map((a) => a.op)).toEqual(["open", "close", "close"]);
    expect(w.opened).toEqual([]);
    expect(w.live()).toEqual([]);
  });

  test("shown again before the old opening answered, only the new one counts", async () => {
    const w = world();
    w.lease.show();
    w.lease.hide();
    w.lease.show();
    await w.asked[0]?.answer({ ok: true, seq: 3 });
    expect(w.opened).toEqual([]);
    await w.asked[2]?.answer({ ok: true, seq: 5 });
    expect(w.opened).toEqual([[5, null]]);
    expect(w.asked.map((a) => a.op)).toEqual(["open", "close", "open"]);
  });
});

describe("leaseFailure", () => {
  test("says why in words", () => {
    expect(leaseFailure(null)).toBe("Couldn't reach its machine");
    expect(leaseFailure({ ok: false, code: "unsupported", message: "" })).toBe("Its machine can't stream sessions");
    expect(leaseFailure({ ok: false, code: "internal_error", message: "" })).toBe("Couldn't open the live view");
  });
});
