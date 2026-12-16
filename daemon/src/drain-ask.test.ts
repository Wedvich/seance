import { describe, expect, test } from "bun:test";
import type { NeedsInputReason, SessionState } from "@seance/shared";
import type { DrainAskOutcome } from "./audit.ts";
import {
  createDrainAsk,
  createLateDrainAsk,
  DRAIN_PROMPT,
  inputBoxDraft,
  inputBoxShows,
  inputBoxText,
  type DrainAsk,
} from "./drain-ask.ts";
import type { BoundPane } from "./session-events.ts";

const CL = 1_000_000;
const INTERRUPT_MS = 300_000;
const SKIP_MS = 30_000;

const pane = (id: string, taskId: string | null, extra: Partial<BoundPane> = {}): BoundPane => ({
  id,
  pid: 100,
  dead: false,
  taskId,
  ours: true,
  agent: "claude",
  path: "/work",
  ...extra,
});

/** Fake timers: `advance` runs what has come due, in order. */
function clock(): {
  readonly now: () => number;
  readonly after: (ms: number, fn: () => void) => () => void;
  readonly advance: (ms: number) => void;
} {
  let at = CL;
  let nextId = 0;
  const timers = new Map<number, { readonly due: number; readonly fn: () => void }>();
  return {
    now: () => at,
    after: (ms, fn) => {
      const id = nextId++;
      timers.set(id, { due: at + ms, fn });
      return () => {
        timers.delete(id);
      };
    },
    advance: (ms) => {
      const target = at + ms;
      for (;;) {
        const next = [...timers.entries()]
          .filter(([, t]) => t.due <= target)
          .toSorted((a, b) => a[1].due - b[1].due)[0];
        if (next === undefined) break;
        timers.delete(next[0]);
        at = Math.max(at, next[1].due);
        next[1].fn();
      }
      at = target;
    },
  };
}

interface Rig {
  readonly ask: DrainAsk;
  readonly keys: { pane: string; args: readonly string[] }[];
  readonly audits: { taskId: string; outcome: DrainAskOutcome }[];
  readonly clock: ReturnType<typeof clock>;
  panes: BoundPane[];
  cl: number | null;
  /** When the drain began; null reads as `cl` (a plain close). */
  drainAt: number | null;
  /** Soft-closed: `cl` set, no drain. */
  soft: boolean;
  askable: Set<string> | "all";
  marked: Set<string>;
  shown: boolean;
  /** Runs once the `-l` text has gone in, before the screen is read: a frame landing mid-sequence. */
  onTyped: (() => void) | undefined;
  /** Runs once the screen has been read, before Enter. */
  afterScreen: (() => void) | undefined;
  failKey: string | undefined;
  /** A key whose send throws, as a failed spawn does. */
  throwKey: string | undefined;
  /** What went over a Codex pane's connection, in order. */
  readonly requests: { kind: "interrupt" | "prompt"; pane: string; pid: number }[];
  /** Whether the Codex server takes a request. */
  codexTakes: boolean;
}

function rig(opts: { readonly codex?: boolean } = {}): Rig {
  const c = clock();
  const r: Rig = {
    keys: [],
    audits: [],
    clock: c,
    panes: [pane("%1", "t-1")],
    cl: CL,
    drainAt: null,
    soft: false,
    askable: "all",
    marked: new Set(),
    shown: true,
    onTyped: undefined,
    afterScreen: undefined,
    failKey: undefined,
    throwKey: undefined,
    requests: [],
    codexTakes: true,
    ask: undefined as never,
  };
  const request =
    (kind: "interrupt" | "prompt") =>
    (p: { readonly paneId: string; readonly pid: number }): Promise<boolean> => {
      r.requests.push({ kind, pane: p.paneId, pid: p.pid });
      return Promise.resolve(r.codexTakes);
    };
  const ask = createDrainAsk({
    draining: () => (r.cl === null || r.soft ? null : { cl: r.cl, drainAt: r.drainAt ?? r.cl }),
    panes: () => Promise.resolve(r.panes),
    askable: (taskId) => r.askable === "all" || r.askable.has(taskId),
    marked: (p) => r.marked.has(p),
    keys: (p, args) => {
      if (r.throwKey !== undefined && args[0] === r.throwKey) return Promise.reject(new Error("spawn failed"));
      if (r.failKey !== undefined && args[0] === r.failKey) return Promise.resolve(false);
      r.keys.push({ pane: p, args });
      if (args[0] === "-l") r.onTyped?.();
      return Promise.resolve(true);
    },
    inputShows: () => {
      const answer = r.shown;
      r.afterScreen?.();
      return Promise.resolve(answer);
    },
    audit: (taskId, outcome) => {
      r.audits.push({ taskId, outcome });
      return Promise.resolve();
    },
    ...(opts.codex === false ? {} : { codex: { interrupt: request("interrupt"), prompt: request("prompt") } }),
    sleep: () => Promise.resolve(),
    after: c.after,
    now: c.now,
    interruptMs: INTERRUPT_MS,
    skipMs: SKIP_MS,
  });
  return Object.assign(r, { ask });
}

const frame = (
  r: Rig,
  state: SessionState,
  opts: { pane?: string; taskId?: string; turnEnded?: boolean; reason?: NeedsInputReason; closing?: boolean } = {},
): void =>
  r.ask.observe(
    opts.pane ?? "%1",
    opts.taskId ?? "t-1",
    state,
    opts.turnEnded ?? false,
    opts.reason,
    opts.closing ?? false,
  );

const turnEnd = (r: Rig, opts: { pane?: string; taskId?: string } = {}): void =>
  frame(r, "idle", { ...opts, turnEnded: true });

/** Lets the detached typing sequence run to its end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

const TYPING = [["C-c"], ["-l", DRAIN_PROMPT], ["Enter"]];
const argsOf = (r: Rig): (readonly string[])[] => r.keys.map((k) => k.args);

const WITHHELD = [["C-c"], ["-l", DRAIN_PROMPT]];

/**
 * A pane still waiting, its last frame a turn's end: the task read unaskable for the check before Enter only, so
 * the sequence stopped short of Enter without dropping the entry.
 */
async function withheldAtTurnEnd(): Promise<Rig> {
  const r = rig();
  turnEnd(r);
  r.afterScreen = () => {
    r.afterScreen = undefined;
    r.askable = new Set();
  };
  await r.ask.drain(CL, false);
  await settle();
  r.askable = "all";
  expect(argsOf(r)).toEqual(WITHHELD);
  return r;
}

describe("DRAIN_PROMPT", () => {
  test("is one line, never a flag, digit-free and names the tool", () => {
    expect(DRAIN_PROMPT).not.toMatch(/[\n\r]/u);
    expect(DRAIN_PROMPT.startsWith("-")).toBe(false);
    expect(DRAIN_PROMPT).not.toMatch(/\d/u);
    expect(DRAIN_PROMPT).toContain("pass_to_successor");
  });
});

describe("typing", () => {
  test("a pane whose last frame was a turn-ended idle gets C-c, the text, then Enter, and never an Escape", async () => {
    const r = rig();
    turnEnd(r);
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual(TYPING);
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "typed" }]);
  });

  test("a screen that does not show the prompt gets no Enter, audits skipped and is not asked again", async () => {
    const r = rig();
    turnEnd(r);
    r.shown = false;
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"], ["-l", DRAIN_PROMPT]]);
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "skipped" }]);
    r.shown = true;
    turnEnd(r);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"], ["-l", DRAIN_PROMPT]]);
  });

  test("a throwing key drops the pane without a second Ctrl+C, and audits skipped", async () => {
    const r = rig();
    turnEnd(r);
    r.throwKey = "-l";
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"]]);
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "skipped" }]);
    r.throwKey = undefined;
    turnEnd(r);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"]]);
  });

  test("a repeated close at the same cl asks no pane again, typed or skipped, even past the deadline", async () => {
    const r = rig();
    r.panes = [pane("%1", "t-1"), pane("%2", "t-2")];
    turnEnd(r);
    turnEnd(r, { pane: "%2", taskId: "t-2" });
    // %1 is typed; %2's screen then never shows the prompt, so it is skipped.
    r.afterScreen = () => {
      r.afterScreen = undefined;
      r.shown = false;
    };
    await r.ask.drain(CL, false);
    await settle();
    expect(r.audits.map((a) => `${a.taskId}:${a.outcome}`).toSorted()).toEqual(["t-1:typed", "t-2:skipped"]);
    const before = argsOf(r).length;
    frame(r, "busy");
    frame(r, "busy", { pane: "%2", taskId: "t-2" });
    r.clock.advance(INTERRUPT_MS * 2);
    await r.ask.drain(CL, false);
    await r.ask.drain(CL, true);
    await settle();
    expect(argsOf(r)).toHaveLength(before);
    expect(r.audits.map((a) => a.outcome)).not.toContain("interrupted");
  });

  test("a screen slow to show the typed prompt is read again before the pane is skipped", async () => {
    const r = rig();
    turnEnd(r);
    let reads = 0;
    r.shown = false;
    r.afterScreen = () => {
      reads += 1;
      if (reads === 3) r.shown = true;
    };
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"], ["-l", DRAIN_PROMPT], ["Enter"]]);
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "typed" }]);
  });

  test("a busy pane gets nothing until a turn-ended idle arrives; a plain idle never types", async () => {
    const r = rig();
    frame(r, "busy");
    await r.ask.drain(CL, false);
    await settle();
    expect(r.keys).toEqual([]);
    frame(r, "idle");
    await settle();
    expect(r.keys).toEqual([]);
    turnEnd(r);
    await settle();
    expect(argsOf(r)).toEqual(TYPING);
  });

  test("a frame landing between the text and Enter sends no Enter; a later turn-ended idle types again", async () => {
    const r = rig();
    turnEnd(r);
    r.onTyped = () => {
      r.onTyped = undefined;
      frame(r, "busy");
    };
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"], ["-l", DRAIN_PROMPT]]);
    turnEnd(r);
    await settle();
    expect(argsOf(r)).toEqual([...TYPING.slice(0, 2), ...TYPING]);
    expect(r.keys.filter((k) => k.args[0] === "C-c")).toHaveLength(2);
  });

  test("a duplicate turn-ended idle during the sequence runs it again once, not twice at once", async () => {
    const r = rig();
    turnEnd(r);
    r.onTyped = () => {
      r.onTyped = undefined;
      turnEnd(r);
    };
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual([...TYPING.slice(0, 2), ...TYPING]);
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "typed" }]);
  });

  test("a pass mark set while waiting means the next turn-ended idle gets no keys at all", async () => {
    const r = rig();
    frame(r, "busy");
    await r.ask.drain(CL, false);
    r.marked.add("%1");
    turnEnd(r);
    await settle();
    expect(r.keys).toEqual([]);
    expect(r.audits).toEqual([]);
  });

  test("a task that became unaskable while waiting is not typed into", async () => {
    const r = rig();
    frame(r, "busy");
    await r.ask.drain(CL, false);
    r.askable = new Set();
    turnEnd(r);
    await settle();
    expect(r.keys).toEqual([]);
  });

  test("a mark set between the text and Enter withholds Enter", async () => {
    const r = rig();
    turnEnd(r);
    r.afterScreen = () => r.marked.add("%1");
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"], ["-l", DRAIN_PROMPT]]);
  });

  test("a failed text key drops the pane without an Enter or a second C-c, and audits skipped", async () => {
    const r = rig();
    turnEnd(r);
    r.failKey = "-l";
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"]]);
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "skipped" }]);
    r.failKey = undefined;
    turnEnd(r);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"]]);
  });
  test("a failed Ctrl+C drops the pane without a second one, and audits skipped", async () => {
    const r = rig();
    turnEnd(r);
    r.failKey = "C-c";
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual([]);
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "skipped" }]);
    r.failKey = undefined;
    turnEnd(r);
    r.clock.advance(INTERRUPT_MS);
    await settle();
    expect(argsOf(r)).toEqual([]);
  });

  test("a failed Enter drops the pane, audits skipped, and is never retried", async () => {
    const r = rig();
    turnEnd(r);
    r.failKey = "Enter";
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"], ["-l", DRAIN_PROMPT]]);
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "skipped" }]);
    r.failKey = undefined;
    turnEnd(r);
    r.clock.advance(INTERRUPT_MS);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"], ["-l", DRAIN_PROMPT]]);
  });
});

describe("the interrupt", () => {
  test("an open question gets Esc at once and the text only at the next turn-ended idle", async () => {
    const r = rig();
    frame(r, "needs-input", { reason: "question" });
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual([["Escape"]]);
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "interrupted" }]);
    turnEnd(r);
    await settle();
    expect(argsOf(r)).toEqual([["Escape"], ...TYPING]);
    expect(r.audits.map((a) => a.outcome)).toEqual(["interrupted", "typed"]);
  });

  test("a question that opens while waiting gets Esc at once", async () => {
    const r = rig();
    frame(r, "busy");
    await r.ask.drain(CL, false);
    frame(r, "needs-input", { reason: "question" });
    await settle();
    expect(argsOf(r)).toEqual([["Escape"]]);
  });

  test("a permission wait is treated as busy: no Esc before the deadline, never text while it waits", async () => {
    const r = rig();
    frame(r, "needs-input", { reason: "permission" });
    await r.ask.drain(CL, false);
    await settle();
    expect(r.keys).toEqual([]);
    frame(r, "needs-input");
    await settle();
    expect(r.keys).toEqual([]);
    r.clock.advance(INTERRUPT_MS);
    await settle();
    expect(argsOf(r)).toEqual([["Escape"]]);
  });

  test("no text while needs-input, whatever the reason", async () => {
    const r = rig();
    frame(r, "needs-input", { reason: "question" });
    await r.ask.drain(CL, false);
    frame(r, "needs-input", { reason: "permission" });
    await settle();
    expect(argsOf(r)).toEqual([["Escape"]]);
  });

  test("no turn-ended idle within the skip window skips the pane, with no further keys", async () => {
    const r = rig();
    frame(r, "needs-input", { reason: "question" });
    await r.ask.drain(CL, false);
    r.clock.advance(SKIP_MS);
    await settle();
    expect(r.audits.map((a) => a.outcome)).toEqual(["interrupted", "skipped"]);
    turnEnd(r);
    await settle();
    expect(argsOf(r)).toEqual([["Escape"]]);
  });

  test("a busy pane gets Esc at cl + the interrupt wait, then the text at the turn-ended idle", async () => {
    const r = rig();
    frame(r, "busy");
    await r.ask.drain(CL, false);
    r.clock.advance(INTERRUPT_MS - 1);
    await settle();
    expect(r.keys).toEqual([]);
    r.clock.advance(1);
    await settle();
    expect(argsOf(r)).toEqual([["Escape"]]);
    turnEnd(r);
    await settle();
    expect(argsOf(r)).toEqual([["Escape"], ...TYPING]);
  });

  test("the deadline runs from the drain's start, not the close", async () => {
    const r = rig();
    r.drainAt = CL + 60_000;
    frame(r, "busy");
    await r.ask.drain(CL, false);
    r.clock.advance(INTERRUPT_MS);
    await settle();
    expect(r.keys).toEqual([]);
    r.clock.advance(60_000);
    await settle();
    expect(argsOf(r)).toEqual([["Escape"]]);
  });

  test("a soft-closed machine asks nothing: not at start(), not at drain()", async () => {
    const r = rig();
    r.soft = true;
    frame(r, "busy");
    r.clock.advance(INTERRUPT_MS * 2);
    r.ask.start();
    await r.ask.drain(CL, true);
    await settle();
    expect(r.keys).toEqual([]);
  });

  test("now interrupts at once, on a fresh close and on an already-closed machine", async () => {
    const fresh = rig();
    frame(fresh, "busy");
    await fresh.ask.drain(CL, true);
    await settle();
    expect(argsOf(fresh)).toEqual([["Escape"]]);

    const later = rig();
    frame(later, "busy");
    await later.ask.drain(CL, false);
    await settle();
    expect(later.keys).toEqual([]);
    await later.ask.drain(CL, true);
    await settle();
    expect(argsOf(later)).toEqual([["Escape"]]);
    // Once per entry.
    await later.ask.drain(CL, true);
    await settle();
    expect(argsOf(later)).toEqual([["Escape"]]);
  });

  test("a pane whose state was never seen is interrupted at the deadline and skipped after", async () => {
    const r = rig();
    await r.ask.drain(CL, false);
    r.clock.advance(INTERRUPT_MS);
    await settle();
    expect(argsOf(r)).toEqual([["Escape"]]);
    r.clock.advance(SKIP_MS);
    await settle();
    expect(r.audits.map((a) => a.outcome)).toEqual(["interrupted", "skipped"]);
  });

  test("the deadline never Escapes a pane whose last frame is a turn's end", async () => {
    const r = await withheldAtTurnEnd();
    r.clock.advance(INTERRUPT_MS);
    await settle();
    expect(argsOf(r)).toEqual(WITHHELD);
  });

  test("a pane that turns busy after the deadline passed over its idle is Escaped then", async () => {
    const r = await withheldAtTurnEnd();
    r.clock.advance(INTERRUPT_MS);
    await settle();
    expect(argsOf(r)).toEqual(WITHHELD);
    frame(r, "busy");
    await settle();
    expect(argsOf(r)).toEqual([...WITHHELD, ["Escape"]]);
  });

  test("typing that ends without Enter past the deadline, on a pane no longer at a turn's end, Escapes it", async () => {
    const r = rig();
    turnEnd(r);
    r.onTyped = () => {
      r.onTyped = undefined;
      frame(r, "busy");
    };
    await r.ask.drain(CL, true);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"], ["-l", DRAIN_PROMPT], ["Escape"]]);
  });

  test("no Escape once the machine reads as open, before the reopen reaches the ask", async () => {
    const r = rig();
    frame(r, "busy");
    await r.ask.drain(CL, false);
    r.cl = null;
    r.clock.advance(INTERRUPT_MS);
    frame(r, "needs-input", { reason: "question" });
    await settle();
    expect(r.keys).toEqual([]);
    expect(r.audits).toEqual([]);
  });

  test("a failed Escape drops the pane and audits skipped; a throwing one the same", async () => {
    for (const mode of ["failKey", "throwKey"] as const) {
      const r = rig();
      frame(r, "needs-input", { reason: "question" });
      r[mode] = "Escape";
      await r.ask.drain(CL, false);
      await settle();
      expect(r.keys).toEqual([]);
      expect(r.audits).toEqual([{ taskId: "t-1", outcome: "skipped" }]);
    }
  });
});

describe("a Codex pane (docs/codex.md item 11)", () => {
  const codexRig = (opts: { readonly codex?: boolean } = {}): Rig => {
    const r = rig(opts);
    r.panes = [pane("%1", "t-1", { agent: "codex", pid: 300 })];
    return r;
  };

  test("its turn-ended idle gets DRAIN_PROMPT as a turn over its connection, never a key", async () => {
    const r = codexRig();
    turnEnd(r);
    await r.ask.drain(CL, false);
    await settle();
    expect(r.keys).toEqual([]);
    expect(r.requests).toEqual([{ kind: "prompt", pane: "%1", pid: 300 }]);
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "typed" }]);
  });

  test("a busy one is interrupted at the deadline over its connection, then asked at the turn end that follows", async () => {
    const r = codexRig();
    frame(r, "busy");
    await r.ask.drain(CL, false);
    r.clock.advance(INTERRUPT_MS);
    await settle();
    expect(r.requests).toEqual([{ kind: "interrupt", pane: "%1", pid: 300 }]);
    turnEnd(r);
    await settle();
    expect(r.keys).toEqual([]);
    expect(r.requests.map((q) => q.kind)).toEqual(["interrupt", "prompt"]);
    expect(r.audits.map((a) => a.outcome)).toEqual(["interrupted", "typed"]);
  });

  test("never a prompt while needs-input; an open question is interrupted at once", async () => {
    const r = codexRig();
    frame(r, "needs-input", { reason: "question" });
    await r.ask.drain(CL, false);
    frame(r, "needs-input", { reason: "permission" });
    await settle();
    expect(r.requests.map((q) => q.kind)).toEqual(["interrupt"]);
    expect(r.keys).toEqual([]);
  });

  test("a prompt its server does not take is skipped and never sent again", async () => {
    const r = codexRig();
    r.codexTakes = false;
    turnEnd(r);
    await r.ask.drain(CL, false);
    await settle();
    turnEnd(r);
    await settle();
    expect(r.requests.map((q) => q.kind)).toEqual(["prompt"]);
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "skipped" }]);
  });

  test("a pane now under another pid gets nothing", async () => {
    const r = codexRig();
    frame(r, "busy");
    await r.ask.drain(CL, false);
    r.panes = [pane("%1", "t-1", { agent: "codex", pid: 301 })];
    turnEnd(r);
    await settle();
    expect(r.requests).toEqual([]);
    expect(r.keys).toEqual([]);
  });

  test("a daemon with no connection to ask through leaves it alone", async () => {
    const r = codexRig({ codex: false });
    turnEnd(r);
    await r.ask.drain(CL, false);
    r.clock.advance(INTERRUPT_MS + SKIP_MS);
    await settle();
    expect(r.keys).toEqual([]);
    expect(r.audits).toEqual([]);
    expect(r.ask.holds("%1")).toBe(false);
  });
});

describe("lifecycle", () => {
  test("reopening before the deadline sends nothing further and cancels the skip timer", async () => {
    const r = rig();
    frame(r, "needs-input", { reason: "question" });
    await r.ask.drain(CL, false);
    await settle();
    r.cl = null;
    r.ask.reopened();
    r.clock.advance(INTERRUPT_MS * 2);
    turnEnd(r);
    await settle();
    expect(argsOf(r)).toEqual([["Escape"]]);
    expect(r.audits.map((a) => a.outcome)).toEqual(["interrupted"]);
  });

  test("a reopen between the text and Enter withholds Enter", async () => {
    const r = rig();
    turnEnd(r);
    r.afterScreen = () => {
      r.cl = null;
      r.ask.reopened();
    };
    await r.ask.drain(CL, false);
    await settle();
    expect(argsOf(r)).toEqual([["C-c"], ["-l", DRAIN_PROMPT]]);
  });

  test("a pane reused for another task, or ended, drops its entry with no keys", async () => {
    const reused = rig();
    frame(reused, "busy");
    await reused.ask.drain(CL, false);
    turnEnd(reused, { taskId: "t-2" });
    await settle();
    expect(reused.keys).toEqual([]);

    const ended = rig();
    frame(ended, "busy");
    await ended.ask.drain(CL, false);
    frame(ended, "ended");
    turnEnd(ended);
    await settle();
    expect(ended.keys).toEqual([]);
  });

  test("a hand-off or pass close starting on that very frame drops the entry", async () => {
    const r = rig();
    frame(r, "busy");
    await r.ask.drain(CL, false);
    frame(r, "idle", { turnEnded: true, closing: true });
    await settle();
    expect(r.keys).toEqual([]);
    turnEnd(r);
    await settle();
    expect(r.keys).toEqual([]);
  });

  test("panes it must not touch: unaskable, marked, dead, a non-pane id, untasked", async () => {
    const r = rig();
    r.panes = [
      pane("%1", "t-1"),
      pane("%2", "t-2"),
      pane("%3", "t-3", { dead: true }),
      pane("main:1.0", "t-4"),
      pane("%5", null),
    ];
    r.askable = new Set(["t-2", "t-3", "t-4"]);
    r.marked.add("%2");
    for (const [id, taskId] of [
      ["%1", "t-1"],
      ["%2", "t-2"],
      ["%3", "t-3"],
      ["main:1.0", "t-4"],
    ] as const) {
      turnEnd(r, { pane: id, taskId });
    }
    await r.ask.drain(CL, false);
    await settle();
    expect(r.keys).toEqual([]);
  });

  test("start() while closed past the deadline interrupts every enumerated pane", async () => {
    const r = rig();
    r.panes = [pane("%1", "t-1"), pane("%2", "t-2")];
    r.clock.advance(INTERRUPT_MS + 1);
    r.ask.start();
    await settle();
    expect(r.keys.map((k) => k.pane).toSorted()).toEqual(["%1", "%2"]);
    expect(argsOf(r)).toEqual([["Escape"], ["Escape"]]);
  });

  test("start() while open does nothing", async () => {
    const r = rig();
    r.cl = null;
    r.ask.start();
    await settle();
    expect(r.keys).toEqual([]);
  });

  test("a later close with a new cl asks afresh", async () => {
    const r = rig();
    turnEnd(r);
    await r.ask.drain(CL, false);
    await settle();
    expect(r.audits).toHaveLength(1);
    r.cl = CL + 10;
    turnEnd(r);
    await r.ask.drain(CL + 10, false);
    await settle();
    expect(r.audits).toHaveLength(2);
  });

  test("holds is true only while an entry is live: gone once typed or skipped, and on a reopen", async () => {
    const r = rig();
    r.panes = [pane("%1", "t-1"), pane("%2", "t-2"), pane("%3", null)];
    expect(r.ask.holds("%1")).toBe(false);
    frame(r, "busy", { pane: "%1", taskId: "t-1" });
    frame(r, "busy", { pane: "%2", taskId: "t-2" });
    await r.ask.drain(CL, false);
    await settle();
    expect(r.ask.holds("%1")).toBe(true);
    expect(r.ask.holds("%3")).toBe(false);
    expect(r.ask.holds("%")).toBe(false);
    frame(r, "idle", { pane: "%1", taskId: "t-1", turnEnded: true });
    await settle();
    expect(r.ask.holds("%1")).toBe(false);
    expect(r.ask.holds("%2")).toBe(true);
    r.ask.reopened();
    expect(r.ask.holds("%2")).toBe(false);
  });

  test("a pane the ask skipped is no longer held", async () => {
    const r = rig();
    turnEnd(r);
    r.shown = false;
    await r.ask.drain(CL, false);
    await settle();
    expect(r.audits).toEqual([{ taskId: "t-1", outcome: "skipped" }]);
    expect(r.ask.holds("%1")).toBe(false);
  });

  test("after stop() nothing is sent", async () => {
    const r = rig();
    frame(r, "busy");
    await r.ask.drain(CL, false);
    r.ask.stop();
    r.clock.advance(INTERRUPT_MS * 2);
    turnEnd(r);
    await r.ask.drain(CL, true);
    await settle();
    expect(r.keys).toEqual([]);
  });
});

describe("inputBoxShows", () => {
  const RULE = "─".repeat(60);
  const screen = (...box: string[]): string =>
    ["Some transcript above", "", RULE, ...box, RULE, "  ? for shortcuts"].join("\n");

  test("the prompt in the input box", () => {
    expect(inputBoxShows(screen(`❯ ${DRAIN_PROMPT}`), DRAIN_PROMPT)).toBe(true);
  });

  test("the prompt wrapped over several lines", () => {
    const words = DRAIN_PROMPT.split(" ");
    const lines: string[] = [];
    let current = "";
    for (const word of words) {
      if ((current + word).length > 50) {
        lines.push(current.trimEnd());
        current = "";
      }
      current += `${word} `;
    }
    lines.push(current.trimEnd());
    const box = lines.map((line, i) => (i === 0 ? `❯ ${line}` : `  ${line}`));
    expect(lines.length).toBeGreaterThan(2);
    expect(inputBoxShows(screen(...box), DRAIN_PROMPT)).toBe(true);
  });

  test("a prompt with something extra or missing is not the prompt", () => {
    expect(inputBoxShows(screen(`❯ ${DRAIN_PROMPT} and more`), DRAIN_PROMPT)).toBe(false);
    expect(inputBoxShows(screen(`❯ ${DRAIN_PROMPT.slice(0, -10)}`), DRAIN_PROMPT)).toBe(false);
  });

  test("a permission dialog is not the box", () => {
    const dialog = [
      "Some transcript above",
      RULE,
      " Bash command",
      "   touch b.txt",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      RULE,
    ].join("\n");
    expect(inputBoxShows(dialog, DRAIN_PROMPT)).toBe(false);
  });

  test("an AskUserQuestion is not the box", () => {
    const question = [RULE, " Which one?", " ❯ 1. A", "   2. B", "   3. Type something.", RULE].join("\n");
    expect(inputBoxShows(question, DRAIN_PROMPT)).toBe(false);
  });

  test("the Rewind menu is not the box", () => {
    const rewind = [
      "Rewind",
      "Restore the conversation to the point before…",
      RULE,
      "  ❯ (current)",
      `    ${DRAIN_PROMPT}`,
    ].join("\n");
    expect(inputBoxShows(rewind, DRAIN_PROMPT)).toBe(false);
  });

  test("the prompt only in the transcript above an empty box is not in it", () => {
    const transcript = [`❯ ${DRAIN_PROMPT}`, "", "  Working on it.", "", RULE, "❯ ", RULE, "  ? for shortcuts"].join(
      "\n",
    );
    expect(inputBoxShows(transcript, DRAIN_PROMPT)).toBe(false);
  });

  test("a screen with fewer than two rules is not the box", () => {
    expect(inputBoxShows(`${RULE}\n❯ ${DRAIN_PROMPT}`, DRAIN_PROMPT)).toBe(false);
    expect(inputBoxShows(`❯ ${DRAIN_PROMPT}`, DRAIN_PROMPT)).toBe(false);
  });
});

describe("createLateDrainAsk", () => {
  test("a now that lands before the ask is wired is replayed at the wiring", async () => {
    const r = rig();
    frame(r, "busy");
    const late = createLateDrainAsk();
    late.drain(CL, true);
    late.wire(r.ask, CL);
    await settle();
    expect(argsOf(r)).toEqual([["Escape"]]);
  });

  test("a plain close before the wiring replays nothing, and a reopen drops a pending now", async () => {
    const plain = rig();
    frame(plain, "busy");
    const a = createLateDrainAsk();
    a.drain(CL, false);
    a.wire(plain.ask, CL);
    await settle();
    expect(plain.keys).toEqual([]);

    const reopened = rig();
    frame(reopened, "busy");
    const b = createLateDrainAsk();
    b.drain(CL, true);
    b.reopened();
    b.wire(reopened.ask, CL);
    await settle();
    expect(reopened.keys).toEqual([]);
  });

  test("a now replays only for a draining close: wired with no drain, nothing goes", async () => {
    const r = rig();
    r.soft = true;
    frame(r, "busy");
    const late = createLateDrainAsk();
    late.drain(CL, true);
    late.wire(r.ask, null);
    await settle();
    expect(r.keys).toEqual([]);
  });

  test("a now replays only while the machine is still closed, and an ask wired later takes calls directly", async () => {
    const r = rig();
    frame(r, "busy");
    const late = createLateDrainAsk();
    late.drain(CL, true);
    late.wire(r.ask, null);
    await settle();
    expect(r.keys).toEqual([]);
    late.drain(CL, true);
    await settle();
    expect(argsOf(r)).toEqual([["Escape"]]);
  });
});

describe("inputBoxText", () => {
  const RULE = "─".repeat(60);
  const screen = (...box: string[]): string => ["transcript", RULE, ...box, RULE, "  ? for shortcuts"].join("\n");

  test("an empty box is the empty string", () => {
    expect(inputBoxText(screen("❯ "))).toBe("");
    expect(inputBoxText(screen("❯"))).toBe("");
  });

  test("a box with a draft returns it, wrapped lines joined", () => {
    expect(inputBoxText(screen("❯ half a   reply", "  that wraps"))).toBe("half a reply that wraps");
  });

  test("no box, or a dialog in its place, is null", () => {
    expect(inputBoxText("just a transcript")).toBeNull();
    expect(inputBoxText([RULE, " Bash command", " Do you want to proceed?", RULE].join("\n"))).toBeNull();
  });
});

describe("inputBoxDraft", () => {
  const RULE = "─".repeat(60);
  const ESC = "\u001B";
  const FAINT = `${ESC}[2m`;
  const INVERSE = `${ESC}[7m`;
  const RESET = `${ESC}[0m`;
  const screen = (...box: string[]): string => ["transcript", RULE, ...box, RULE, "  ? for shortcuts"].join("\n");

  test("a plain screen reads as inputBoxText does: typed text is a draft, an empty box is not", () => {
    expect(inputBoxDraft(screen("❯ "))).toBe("");
    expect(inputBoxDraft(screen("❯ half a   reply", "  that wraps"))).toBe("half a reply that wraps");
    expect(inputBoxDraft("just a transcript")).toBeNull();
    expect(inputBoxDraft([RULE, " Bash command", " Do you want to proceed?", RULE].join("\n"))).toBeNull();
  });

  test("a named session's box, its top edge labelled with the name, is found", () => {
    // Claude Code 2.1.325 cuts a `-n` session's name into the top edge; séance names every session it spawns.
    const named = (...box: string[]): string =>
      ["transcript", `${"─".repeat(50)} fix-the-thing (desktop) ─`, ...box, RULE, "  ? for shortcuts"].join("\n");
    expect(inputBoxDraft(named("❯ "))).toBe("");
    expect(inputBoxDraft(named("❯ half a reply"))).toBe("half a reply");
    expect(inputBoxText(named("❯ "))).toBe("");
    expect(inputBoxDraft(`${RULE}\n─── a label then too short ─\n❯ \n${RULE}`)).toBeNull();
  });

  test("a suggestion drawn faint is no draft, with or without the cursor on its first cell", () => {
    expect(inputBoxDraft(screen(`❯ ${FAINT}commit and push the changes${RESET}`))).toBe("");
    expect(inputBoxDraft(screen(`❯ ${INVERSE}c${RESET}${FAINT}ommit and push${RESET}`))).toBe("");
  });

  test("a suggestion drawn in a grey foreground is no draft", () => {
    for (const grey of ["90", "38;5;8", "38;5;244", "38;2;153;153;153"]) {
      expect(inputBoxDraft(screen(`❯ ${ESC}[${grey}mrun the tests${RESET}`))).toBe("");
    }
  });

  test("a suggestion wrapped over two lines is no draft", () => {
    expect(inputBoxDraft(screen(`❯ ${FAINT}commit and push${RESET}`, `  ${FAINT}the changes${RESET}`))).toBe("");
  });

  test("any typed cell makes it a draft, however much suggestion text is beside it", () => {
    expect(inputBoxDraft(screen(`❯ half a reply${FAINT} and a suggestion${RESET}`))).toBe("half a reply");
    expect(inputBoxDraft(screen(`❯ ${FAINT}run the${RESET} tests`))).toBe("tests");
    expect(inputBoxDraft(screen(`❯ ${INVERSE}ab${RESET}`))).toBe("ab");
  });

  test("a one-character draft with the cursor on it is still a draft", () => {
    expect(inputBoxDraft(screen(`❯ ${INVERSE}x${RESET}`))).toBe("x");
  });

  test("an attribute it does not recognise counts as typed, so a surprise fails closed", () => {
    expect(inputBoxDraft(screen(`❯ ${ESC}[38:2::153:153:153mrun the tests${RESET}`))).toBe("run the tests");
    expect(inputBoxDraft(screen(`❯ ${ESC}[38;2;255;255;255mrun the tests${RESET}`))).toBe("run the tests");
    expect(inputBoxDraft(screen(`❯ ${ESC}[34mrun the tests${RESET}`))).toBe("run the tests");
  });

  test("an underline colour's parameters are not read as standalone codes: typed text stays a draft", () => {
    // `58;5;2` and `58;2;2;…` would read `2` as faint on, and every typed cell after it as a suggestion.
    expect(inputBoxDraft(screen(`❯ ${ESC}[4m${ESC}[58;5;2mhalf a reply${RESET}`))).toBe("half a reply");
    expect(inputBoxDraft(screen(`❯ ${ESC}[58;2;2;2;2mhalf a reply${RESET}`))).toBe("half a reply");
    expect(inputBoxDraft(screen(`❯ ${ESC}[58:5:2mhalf a reply${RESET}`))).toBe("half a reply");
    expect(inputBoxDraft(screen(`❯ ${ESC}[58;5;2m${FAINT}commit and push${RESET}`))).toBe("");
  });

  test("a paste or image placeholder is a draft even when it is drawn faint or grey", () => {
    expect(inputBoxDraft(screen(`❯ ${FAINT}[Pasted text #1 +40 lines]${RESET}`))).toBe("[Pasted text #1 +40 lines]");
    expect(inputBoxDraft(screen(`❯ ${ESC}[90m[Image #1]${RESET}`))).toBe("[Image #1]");
    expect(inputBoxDraft(screen(`❯ ${FAINT}commit and push [image] #1${RESET}`))).toBe("");
  });

  test("a reset, or the faint attribute switched off, ends the suggestion", () => {
    expect(inputBoxDraft(screen(`❯ ${FAINT}ghost${ESC}[22m typed`))).toBe("typed");
    expect(inputBoxDraft(screen(`❯ ${ESC}[90mghost${ESC}[39m typed`))).toBe("typed");
  });
});
