import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CustodianAudit } from "./audit.ts";
import { DespawnFailure } from "./backend.ts";
import { CUSTODIAN_DEFAULTS } from "./config.ts";
import { MESSAGE_PUSH_MAX, type CustodianEvent } from "@seance/shared";
import type { CloseRefusal, CustodianReply, CustodianReplyCode, KeptWhy, PrView } from "./custodian-frame.ts";
import { createCustodianFlags, type CustodianFlags } from "./custodian-flags.ts";
import {
  bottomOfScreen,
  CAPTURE_MAX_BYTES,
  CAPTURE_MAX_LINES,
  closeVerdict,
  createCustodianVerbs,
  pruneNotes,
  type CloseVerdictInput,
  type CustodianVerbDeps,
} from "./custodian-verbs.ts";
import type { WorktreeOutcome } from "./custodian-worktree.ts";
import type { CustodianDelivery } from "./messages.ts";
import type { PaneActivity } from "./pane-activity.ts";
import type { PaneInfo, PaneState } from "./sessions.ts";

const NOW = 10_000_000_000;
const MIN = 60_000;
const CLOSE_AFTER = CUSTODIAN_DEFAULTS.closeAfterMinutes * MIN;
const ROUND = "%90";

const info = (over: Partial<PaneInfo> = {}): PaneInfo => ({
  agent: "claude",
  paneId: "%1",
  windowId: "@1",
  windowName: "work",
  ours: true,
  dead: false,
  deadAt: null,
  deadStatus: null,
  titled: true,
  command: "claude",
  path: "/work/repo",
  taskId: null,
  custodian: false,
  pid: 4242,
  ...over,
});

const rested = (over: Partial<PaneActivity> = {}): PaneActivity => ({
  state: "idle",
  stateSince: NOW - CLOSE_AFTER,
  turnEnded: true,
  asks: false,
  screenSince: NOW - CLOSE_AFTER,
  sampledAt: NOW,
  ...over,
});

const verdict = (over: Partial<CloseVerdictInput> = {}): ReturnType<typeof closeVerdict> =>
  closeVerdict({
    info: info(),
    state: "live",
    activity: rested(),
    untouchable: false,
    awaitsWake: false,
    heldOpen: false,
    now: NOW,
    closeAfterMs: CLOSE_AFTER,
    ...over,
  });

describe("closeVerdict", () => {
  test("a live pane whose turn ended and has stood long enough is despawned", () => {
    expect(verdict()).toBe("despawn");
  });

  test("a live pane is refused by what the daemon saw, never by the screen", () => {
    expect(verdict({ activity: null })).toBe("unobserved");
    expect(verdict({ activity: rested({ state: null, stateSince: null }) })).toBe("unobserved");
    expect(verdict({ activity: rested({ state: "ended" }) })).toBe("unobserved");
    expect(verdict({ activity: rested({ turnEnded: false }) })).toBe("unobserved");
    expect(verdict({ activity: rested({ state: "busy" }) })).toBe("busy");
    expect(verdict({ activity: rested({ state: "needs-input" }) })).toBe("waiting");
    // A turn that ended asking the owner something waits on them as a dialog does, however long it has stood.
    expect(verdict({ activity: rested({ asks: true, stateSince: NOW - 10 * CLOSE_AFTER }) })).toBe("waiting");
    expect(verdict({ activity: rested({ stateSince: NOW - CLOSE_AFTER + 1 }) })).toBe("too_soon");
  });

  test("a turn that left background work or a cron to wake it is busy, however long it has stood", () => {
    expect(verdict({ awaitsWake: true })).toBe("busy");
    expect(verdict({ awaitsWake: true, activity: rested({ stateSince: NOW - 10 * CLOSE_AFTER }) })).toBe("busy");
    // What the daemon saw first: a dialog still waits, and an unobserved pane stays unobserved.
    expect(verdict({ awaitsWake: true, activity: rested({ state: "needs-input" }) })).toBe("waiting");
    expect(verdict({ awaitsWake: true, activity: null })).toBe("unobserved");
  });

  test("a session held open is refused whatever its state, but foreign and marked are said first", () => {
    expect(verdict({ heldOpen: true })).toBe("held_open");
    expect(verdict({ heldOpen: true, activity: rested({ state: "busy" }) })).toBe("held_open");
    expect(verdict({ heldOpen: true, state: "exit-prompt" })).toBe("held_open");
    expect(verdict({ heldOpen: true, info: info({ ours: false }) })).toBe("foreign");
    expect(verdict({ heldOpen: true, untouchable: true })).toBe("marked");
  });

  test("foreign and the round's own pane are never touched, and a mark outranks the state", () => {
    expect(verdict({ info: info({ ours: false }) })).toBe("foreign");
    expect(verdict({ info: info({ custodian: true }) })).toBe("marked");
    expect(verdict({ untouchable: true })).toBe("marked");
    expect(verdict({ info: info({ ours: false, custodian: true }) })).toBe("marked");
  });

  test("a dead pane of a registered task is harvested, any other waits out reap's age and is then killed", () => {
    expect(verdict({ state: "dead", info: info({ dead: true, taskId: "t-1", titled: true, deadAt: NOW }) })).toBe(
      "harvest",
    );
    const bare = info({ dead: true, titled: false, deadAt: NOW - 59_999 });
    expect(verdict({ state: "dead", info: bare })).toBe("too_soon");
    expect(verdict({ state: "dead", info: { ...bare, deadAt: null } })).toBe("too_soon");
    expect(verdict({ state: "dead", info: { ...bare, deadAt: NOW - 60_000 } })).toBe("kill");
  });

  test("the other classifications: a shell or an unstarted pane is unobserved, a prompt is waiting or answered", () => {
    for (const state of ["shell", "starting"] as const) expect(verdict({ state })).toBe("unobserved");
    expect(verdict({ state: "background-prompt" })).toBe("waiting");
    expect(verdict({ state: "exit-prompt" })).toBe("despawn");
  });
});

describe("pruneNotes", () => {
  const live = { taskIds: new Set(["t-1"]), panes: new Set(["%3"]) };

  test("keeps standing, a live task and a live pane, in order, and drops everything else", () => {
    const text = [
      "stray preamble",
      "## standing",
      "lesson",
      "## t-1",
      "watching CI",
      "## t-2",
      "a task that is gone",
      "## %3",
      "pane note",
      "## %4",
      "a pane that is gone",
      "## standing",
      "a repeat",
    ].join("\n");
    const pruned = pruneNotes(text, live);
    expect(pruned.kept).toEqual(["standing", "t-1", "%3"]);
    expect(pruned.dropped).toBe(4);
    expect(pruned.text).toBe("## standing\nlesson\n\n## t-1\nwatching CI\n\n## %3\npane note\n");
  });

  test("CRLF is read as LF, and text with no section keeps nothing", () => {
    expect(pruneNotes("## standing\r\nlesson\r\n", live).text).toBe("## standing\nlesson\n");
    expect(pruneNotes("just words", live)).toEqual({ text: "", kept: [], dropped: 1 });
  });

  test("a heading with more words after the key is body text of the section before it, not a section", () => {
    expect(pruneNotes("## standing\n## t-1 extra\n", live).text).toBe("## standing\n## t-1 extra\n");
  });
});

interface Rig {
  readonly verbs: ReturnType<typeof createCustodianVerbs>;
  readonly lines: string[];
  readonly warnings: string[];
  readonly calls: string[];
  readonly counts: string[];
  /** What the verbs handed the leader, in order. */
  readonly events: CustodianEvent[];
  readonly flags: CustodianFlags;
  readonly state: {
    panes: PaneInfo[];
    states: Map<string, PaneState>;
    screen: string | null;
    done: boolean;
    round: string | null;
    worktree: WorktreeOutcome | null;
    peersNamed: boolean;
    doneAnswer: "ok" | "too_late" | "no_round";
    sendOk: boolean;
    despawnError: Error | null;
    killed: boolean;
    /** What messaging answers a nudge; `deliveries` records each text it was handed. */
    delivery: CustodianDelivery;
    deliveries: string[];
    /** The pid and task each delivery was told to expect. */
    expects: string[];
    /** Keys tmux was asked to send, one entry per call; `keysOk` is its answer. */
    keys: string[];
    keysOk: boolean;
  };
}

let dir = "";
let flagFiles = 0;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "seance-verbs-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const RULE = "─".repeat(60);
/** Claude Code's screen: the transcript, then the input box between two full-width rules. */
const boxScreen = (box: string, after = ""): string =>
  `earlier output\n${RULE}\n${box}\n${RULE}\n  ? for shortcuts${after}`;
const EMPTY_BOX = boxScreen("❯ ");

const PR_VIEW: PrView = {
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  reviewDecision: null,
  autoMerge: true,
  checks: { state: "PENDING", contexts: [{ name: "build", status: "IN_PROGRESS", conclusion: null }] },
  readAt: NOW,
};

/** Every fact a verb reads is a seam, so each test says only what it differs in. */
function rig(over: Partial<CustodianVerbDeps> = {}, notesName = "notes.md"): Rig {
  const lines: string[] = [];
  const warnings: string[] = [];
  const calls: string[] = [];
  const counts: string[] = [];
  const events: CustodianEvent[] = [];
  // The real store on a real file: it is this package's own code, and the file is the boundary.
  flagFiles += 1;
  const flags = createCustodianFlags({
    path: join(dir, `flags-${flagFiles}.json`),
    now: () => NOW,
    warn: (line) => warnings.push(line),
  });
  const state: Rig["state"] = {
    panes: [info({ taskId: "t-1" })],
    states: new Map(),
    screen: EMPTY_BOX,
    done: false,
    round: ROUND,
    worktree: null,
    peersNamed: true,
    doneAnswer: "ok",
    sendOk: true,
    despawnError: null,
    killed: true,
    delivery: { ok: true, taskId: "t-1", outcome: "delivered" },
    deliveries: [],
    expects: [],
    keys: [],
    keysOk: true,
  };
  const push =
    (name: string) =>
    (...args: readonly unknown[]): Promise<void> => {
      lines.push(`${name} ${args.map((arg) => String(arg ?? "-")).join(" ")}`);
      return Promise.resolve();
    };
  const audit: CustodianAudit = {
    start: push("start"),
    kill: push("kill"),
    end: push("end"),
    refused: push("refused"),
    close: push("close"),
    removedWorktree: push("removed"),
    keptWorktree: push("kept"),
    flag: push("flag"),
    nudge: push("nudge"),
    interrupt: push("interrupt"),
  };
  const deps: CustodianVerbDeps = {
    roundPane: () => state.round,
    roundPanePids: () => Promise.resolve(new Map([[process.pid, ROUND]])),
    hostNamesPeers: () => state.peersNamed,
    listPanes: () => Promise.resolve(state.panes),
    paneInfo: (pane) => Promise.resolve(state.panes.find((p) => p.paneId === pane) ?? null),
    classifyPane: (pane) => Promise.resolve(state.states.get(pane.paneId) ?? "live"),
    capture: () => Promise.resolve(state.screen),
    captureText: () => Promise.resolve(state.screen),
    readPr: (url) => {
      calls.push(`readPr ${url}`);
      return Promise.resolve(PR_VIEW);
    },
    originOf: () => Promise.resolve({ owner: "o", name: "r" }),
    activity: () => rested(),
    retainedSince: () => NOW - 3 * CLOSE_AFTER,
    untouchable: () => false,
    tasks: {
      worktree: () => ({ refused: "none" }),
      prUrl: () => undefined,
      launchedAt: (taskId) => (taskId === "t-1" || taskId === "t-2" ? NOW - 60 * MIN : undefined),
      closing: (taskId) => {
        calls.push(`closing ${taskId}`);
        return Promise.resolve();
      },
      harvestExits: () => {
        calls.push("harvest");
        state.panes = state.panes.filter((p) => !p.dead);
        return Promise.resolve();
      },
    },
    worktree: {
      touchedAt: () => Promise.resolve(null),
      decide: () => Promise.resolve(state.worktree),
    },
    despawn: (pane) => {
      calls.push(`despawn ${pane}`);
      if (state.despawnError !== null) return Promise.reject(state.despawnError);
      state.panes = state.panes.filter((p) => p.paneId !== pane);
      return Promise.resolve({ window: "work", outcome: "exited" });
    },
    killPane: (pane) => {
      calls.push(`kill ${pane}`);
      if (state.killed) state.panes = state.panes.filter((p) => p.paneId !== pane);
      return Promise.resolve(state.killed);
    },
    deliver: (pane, text, target) => {
      calls.push(`deliver ${pane}`);
      state.deliveries.push(text);
      state.expects.push(`${target.pid} ${target.taskId}`);
      return Promise.resolve(state.delivery);
    },
    keys: (pane, args) => {
      calls.push(`keys ${pane}`);
      state.keys.push(args.join(" "));
      return Promise.resolve(state.keysOk);
    },
    readRefusals: () => Promise.resolve({ at: NOW, worktrees: [] }),
    notesPath: join(dir, notesName),
    seat: {
      count: (verb, ok) => counts.push(`${verb} ${ok ? "ok" : "refused"}`),
      countWorktree: (kind) => counts.push(`worktree ${kind}`),
      countFlagged: () => counts.push("flagged"),
      done: () => Promise.resolve(state.doneAnswer),
      isDone: () => state.done,
    },
    settings: CUSTODIAN_DEFAULTS,
    now: () => NOW,
    audit,
    flags,
    sendEvent: (event) => {
      events.push(event);
      return Promise.resolve(state.sendOk);
    },
    warn: (line) => warnings.push(line),
    ...over,
  };
  return { verbs: createCustodianVerbs(deps), lines, warnings, calls, counts, events, flags, state };
}

const close = (pane = "%1"): unknown => ({ v: 1, kind: "custodian", verb: "close", pane });
const sessions = { v: 1, kind: "custodian", verb: "sessions" };
const capture = (pane = "%1"): unknown => ({ v: 1, kind: "custodian", verb: "capture", pane });
const pr = (pane = "%1"): unknown => ({ v: 1, kind: "custodian", verb: "pr", pane });
const notes = (text: string): unknown => ({ v: 1, kind: "custodian", verb: "notes", text });
const done = (summary: string): unknown => ({ v: 1, kind: "custodian", verb: "done", summary });

/** A process whose parent is this test's, as a round's Bash child is the round pane's descendant. */
async function childPid(): Promise<{ readonly pid: number; readonly stop: () => void }> {
  const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  return { pid: child.pid, stop: () => child.kill() };
}

describe("who a custodian frame is acted on for", () => {
  test("a process under the round's pane is, by the real parent walk", async () => {
    const r = rig();
    const child = await childPid();
    try {
      const reply = await r.verbs.handle(sessions, child.pid);
      expect(reply).toMatchObject({ ok: true, verb: "sessions" });
    } finally {
      child.stop();
    }
  });

  test("nothing else is: no peer, a host that names none, no round, or a process under no round pane", async () => {
    const act = close();
    const refused: CustodianReply = { ok: false, code: "not_custodian" };

    const noPeer = rig();
    expect(await noPeer.verbs.handle(act, null)).toEqual(refused);

    const blind = rig();
    blind.state.peersNamed = false;
    expect(await blind.verbs.handle(act, process.pid)).toEqual(refused);

    const idle = rig();
    idle.state.round = null;
    expect(await idle.verbs.handle(act, process.pid)).toEqual(refused);

    const other = rig({ roundPanePids: () => Promise.resolve(new Map([[1, ROUND]])) });
    expect(await other.verbs.handle(act, process.pid)).toEqual(refused);

    // A pane tagged as a round that the seat record does not name as running is no round either.
    const stale = rig({ roundPanePids: () => Promise.resolve(new Map([[process.pid, "%91"]])) });
    expect(await stale.verbs.handle(act, process.pid)).toEqual(refused);

    for (const each of [noPeer, blind, idle, other, stale]) {
      expect(each.calls).toEqual([]);
      expect(each.counts).toEqual([]);
      expect(each.warnings.join("\n")).toContain("refused a close frame");
    }
    expect(noPeer.lines).toEqual(["close %1 - not_custodian"]);
  });

  test("a loop of frames from one process writes one refusal a minute, and a crowd of them a bounded number", async () => {
    const clock = { now: NOW };
    const r = rig({ now: () => clock.now, hostNamesPeers: () => false });
    for (let at = 0; at < 50; at += 1) {
      expect(await r.verbs.handle(close(), 4_000)).toEqual({ ok: false, code: "not_custodian" });
    }
    expect(r.lines).toEqual(["close %1 - not_custodian"]);
    expect(r.warnings).toHaveLength(1);

    clock.now += 61_000;
    await r.verbs.handle(close(), 4_000);
    expect(r.lines).toHaveLength(2);

    for (let pid = 5_000; pid < 5_100; pid += 1) await r.verbs.handle(close(), pid);
    // 1 in the first window; in the second, pid 4000's and 19 more up to the 20 a minute. Nothing is written for
    // the rest, and every written line has its warning, besides the one summary of the first window's 49 drops.
    expect(r.lines).toHaveLength(21);
    expect(r.warnings.filter((w) => w.includes("(not the round)"))).toHaveLength(21);
    expect(r.warnings.filter((w) => w.includes("49 refused frames"))).toHaveLength(1);
  });

  test("a sender the host cannot name is one key, and a window that dropped refusals says how many once it rolls over", async () => {
    const clock = { now: NOW };
    const r = rig({ now: () => clock.now, hostNamesPeers: () => false });
    for (let at = 0; at < 30; at += 1) await r.verbs.handle(close(), null);
    expect(r.lines).toHaveLength(1);
    expect(r.warnings).toHaveLength(1);

    clock.now += 61_000;
    await r.verbs.handle(close(), null);
    expect(r.lines).toHaveLength(2);
    expect(r.warnings.filter((w) => w.includes("29 refused frames"))).toHaveLength(1);
  });

  test("an unreadable tmux is an error for the socket to answer internal, never a pane's absence", async () => {
    const r = rig({ roundPanePids: () => Promise.reject(new Error("tmux down")) });
    await expect(r.verbs.handle(sessions, process.pid)).rejects.toThrow("tmux down");
  });

  test("a frame that does not parse is invalid before anything is asked", async () => {
    const r = rig({ roundPanePids: () => Promise.reject(new Error("must not be asked")) });
    expect(await r.verbs.handle({ v: 1, kind: "custodian", verb: "close", pane: "not-a-pane" }, process.pid)).toEqual({
      ok: false,
      code: "invalid",
    });
    expect(await r.verbs.handle({ v: 1, kind: "custodian", verb: "nudge" }, process.pid)).toEqual({
      ok: false,
      code: "invalid",
    });
  });
});

describe("sessions", () => {
  test("lists each pane with the daemon's facts and the verdict a close would get", async () => {
    const r = rig({
      tasks: {
        worktree: () => ({ repo: "/work/repo", path: "/work/repo/.claude/worktrees/a" }),
        prUrl: () => "https://github.com/o/r/pull/1",
        launchedAt: () => NOW,
        closing: () => Promise.resolve(),
        harvestExits: () => Promise.resolve(),
      },
    });
    r.state.panes = [
      info({ taskId: "t-1" }),
      info({ paneId: "%2", ours: false }),
      info({ paneId: "%3", custodian: true }),
    ];
    const reply = await r.verbs.handle(sessions, process.pid);
    if (!reply.ok || reply.verb !== "sessions") throw new Error("not a sessions reply");
    expect(reply.now).toBe(NOW);
    expect(reply.retainedSince).toBe(NOW - 3 * CLOSE_AFTER);
    expect(reply.reapRefusals).toEqual({
      at: NOW,
      total: 0,
      byWhy: { dirty: 0, unpushed: 0, unevaluated: 0, locked: 0 },
    });
    expect(reply.panes.map((p) => [p.pane, p.owner, p.close])).toEqual([
      ["%1", "ours", "ok"],
      ["%2", "foreign", "foreign"],
      ["%3", "ours", "marked"],
    ]);
    expect(reply.panes[0]).toMatchObject({
      taskId: "t-1",
      prUrl: "https://github.com/o/r/pull/1",
      worktree: "/work/repo/.claude/worktrees/a",
      state: "idle",
      turnEnded: true,
      asks: false,
      stateMinutes: CUSTODIAN_DEFAULTS.closeAfterMinutes,
    });
    expect(r.counts).toEqual(["sessions ok"]);
  });

  test("a session whose turn ended asking its owner says so, and a close would wait", async () => {
    const r = rig({ activity: () => rested({ asks: true }) });
    r.state.panes = [info({ taskId: "t-1" })];
    const reply = await r.verbs.handle(sessions, process.pid);
    if (!reply.ok || reply.verb !== "sessions") throw new Error("not a sessions reply");
    expect(reply.panes[0]).toMatchObject({ pane: "%1", turnEnded: true, asks: true, close: "waiting" });
  });

  test("reap's refusals arrive as counts, so a long refusals file cannot push the reply past the persist threshold", async () => {
    const whys = ["dirty", "unpushed", "unevaluated", "locked"] as const;
    const worktrees = Array.from({ length: 2000 }, (_, i) => ({
      repo: "fleet/repo",
      path: `/work/repo/.claude/worktrees/kept-${i}`,
      branch: `worktree-kept-${i}`,
      why: whys[i % whys.length] ?? "dirty",
      detail: "1",
    }));
    const r = rig({ readRefusals: () => Promise.resolve({ at: NOW - 1, worktrees }) });
    r.state.panes = [info({ taskId: "t-1" })];
    const reply = await r.verbs.handle(sessions, process.pid);
    if (!reply.ok || reply.verb !== "sessions") throw new Error("not a sessions reply");
    expect(reply.reapRefusals).toEqual({
      at: NOW - 1,
      total: 2000,
      byWhy: { dirty: 500, unpushed: 500, unevaluated: 500, locked: 500 },
    });
    expect(JSON.stringify(reply).length).toBeLessThan(4096);
  });

  test("no readable refusals file is null, not zero kept", async () => {
    const r = rig({ readRefusals: () => Promise.resolve(null) });
    const reply = await r.verbs.handle(sessions, process.pid);
    if (!reply.ok || reply.verb !== "sessions") throw new Error("not a sessions reply");
    expect(reply.reapRefusals).toBeNull();
  });

  test("a failure listing the panes is internal, and counted as refused", async () => {
    const r = rig({ listPanes: () => Promise.reject(new Error("tmux")) });
    expect(await r.verbs.handle(sessions, process.pid)).toEqual({ ok: false, code: "internal" });
    expect(r.counts).toEqual(["sessions refused"]);
  });
});

describe("capture", () => {
  const reply = async (screen: string): Promise<unknown> => {
    const r = rig();
    r.state.screen = screen;
    return r.verbs.handle(capture(), process.pid);
  };

  test("trailing blank lines are dropped without counting as truncated", async () => {
    expect(await reply("top\nbottom\n\n   \n")).toMatchObject({ text: "top\nbottom", truncated: false });
  });

  test("a tall screen keeps its last lines", async () => {
    const lines = Array.from({ length: CAPTURE_MAX_LINES + 5 }, (_, at) => `line ${at}`);
    expect(await reply(lines.join("\n"))).toMatchObject({
      text: lines.slice(5).join("\n"),
      truncated: true,
    });
  });

  test("a wide screen keeps the last lines that fit the byte cap, cut at a line and never inside a character", async () => {
    const line = "\u00E6".repeat(100); // 200 bytes of two-byte characters
    const result = bottomOfScreen(Array.from({ length: 30 }, () => line).join("\n"));
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(CAPTURE_MAX_BYTES);
    expect(result.text.split("\n").every((kept) => kept === line)).toBe(true);
    expect(result.text.split("\n")).toHaveLength(Math.floor((CAPTURE_MAX_BYTES + 1) / 201));
  });

  test("a last line alone over the byte cap keeps its tail, cut at a character", () => {
    const result = bottomOfScreen(`${"x".repeat(50)}\n${"\u2500".repeat(2000)}`);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(CAPTURE_MAX_BYTES);
    expect(result.text).toMatch(/^\u2500+$/u);
    expect(bottomOfScreen("\u2500".repeat(2000)).truncated).toBe(true);
  });

  test("an all-blank screen is empty and not truncated", () => {
    expect(bottomOfScreen("  \n\n \n")).toEqual({ text: "", truncated: false });
  });

  test("the line cap drops the lines above and trailing blanks are never counted", () => {
    const lines = Array.from({ length: CAPTURE_MAX_LINES + 5 }, (_, n) => `l${n}`);
    const result = bottomOfScreen(`${lines.join("\n")}\n\n\n`);
    expect(result.truncated).toBe(true);
    expect(result.text.split("\n")).toEqual(lines.slice(-CAPTURE_MAX_LINES));
  });

  test("a session of ours: the visible screen as text, counted, never audited or logged", async () => {
    const r = rig();
    r.state.screen = "the pane's text";
    expect(await r.verbs.handle(capture(), process.pid)).toEqual({
      ok: true,
      verb: "capture",
      pane: "%1",
      text: "the pane's text",
      truncated: false,
    });
    expect(r.counts).toEqual(["capture ok"]);
    expect(r.lines).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  test("the round's own pane and a custodian pane are marked, a foreign one is foreign, a missing one or screen is gone", async () => {
    const cases: readonly [(r: Rig) => void, CloseRefusal][] = [
      [(r) => (r.state.panes = [info({ custodian: true })]), "marked"],
      [(r) => (r.state.panes = [info({ paneId: "%1", ours: false })]), "foreign"],
      [(r) => (r.state.panes = []), "gone"],
      [(r) => (r.state.screen = null), "gone"],
    ];
    for (const [arrange, code] of cases) {
      const r = rig();
      arrange(r);
      expect(await r.verbs.handle(capture(), process.pid)).toEqual({ ok: false, code });
      expect(r.counts).toEqual(["capture refused"]);
    }
    const own = rig();
    own.state.panes = [info({ paneId: ROUND, custodian: true })];
    expect(await own.verbs.handle(capture(ROUND), process.pid)).toEqual({ ok: false, code: "marked" });
  });

  test("a capture that throws is internal, and the warning carries the error's name, never its text", async () => {
    const r = rig({ captureText: () => Promise.reject(new TypeError("secret screen text")) });
    expect(await r.verbs.handle(capture(), process.pid)).toEqual({ ok: false, code: "internal" });
    expect(r.warnings.join("\n")).toContain("TypeError");
    expect(r.warnings.join("\n")).not.toContain("secret");
  });

  test("from a process that is not the round it is not_custodian and reads nothing", async () => {
    const r = rig({ captureText: () => Promise.reject(new Error("must not be read")) });
    expect(await r.verbs.handle(capture(), null)).toEqual({ ok: false, code: "not_custodian" });
  });
});

describe("pr", () => {
  const tasks = (url: string | undefined, worktree: ReturnType<CustodianVerbDeps["tasks"]["worktree"]>) => ({
    worktree: () => worktree,
    prUrl: (): string | undefined => url,
    launchedAt: (): number | undefined => undefined,
    closing: () => Promise.resolve(),
    harvestExits: () => Promise.resolve(),
  });
  const SITE = { repo: "/work/repo", path: "/work/repo/.claude/worktrees/a" } as const;
  const URL_OK = "https://github.com/o/r/pull/7";

  test("a task's PR: the reader gets exactly the ledger's URL, and the view comes back with the task", async () => {
    const r = rig({ tasks: tasks(URL_OK, SITE) });
    expect(await r.verbs.handle(pr(), process.pid)).toEqual({
      ok: true,
      verb: "pr",
      pane: "%1",
      taskId: "t-1",
      url: URL_OK,
      ...PR_VIEW,
    });
    expect(r.calls).toEqual([`readPr ${URL_OK}`]);
    expect(r.counts).toEqual(["pr ok"]);
    expect(r.lines).toEqual([]);
  });

  test("a pane with no task is untasked, a task with no PR is prless, and neither reads anything", async () => {
    const bare = rig({ tasks: tasks(URL_OK, SITE) });
    bare.state.panes = [info({ taskId: null })];
    expect(await bare.verbs.handle(pr(), process.pid)).toEqual({ ok: false, code: "untasked" });
    const prless = rig({ tasks: tasks(undefined, SITE) });
    expect(await prless.verbs.handle(pr(), process.pid)).toEqual({ ok: false, code: "prless" });
    expect(bare.calls).toEqual([]);
    expect(prless.calls).toEqual([]);
  });

  test("the pane checks are capture's: gone, foreign and marked", async () => {
    for (const [pane, code] of [
      [info({ ours: false }), "foreign"],
      [info({ custodian: true }), "marked"],
    ] as const) {
      const r = rig({ tasks: tasks(URL_OK, SITE) });
      r.state.panes = [pane];
      expect(await r.verbs.handle(pr(), process.pid)).toEqual({ ok: false, code });
    }
    const gone = rig({ tasks: tasks(URL_OK, SITE) });
    gone.state.panes = [];
    expect(await gone.verbs.handle(pr(), process.pid)).toEqual({ ok: false, code: "gone" });
  });

  test("a PR outside the repo the task's worktree's origin names is foreign_pr, whatever its case, and is never read", async () => {
    for (const url of ["https://github.com/other/r/pull/7", "https://github.com/o/other/pull/7"]) {
      const r = rig({ tasks: tasks(url, SITE) });
      expect(await r.verbs.handle(pr(), process.pid)).toEqual({ ok: false, code: "foreign_pr" });
      expect(r.calls).toEqual([]);
    }
    const cased = rig({ tasks: tasks("https://github.com/O/R/pull/7", SITE) });
    expect(await cased.verbs.handle(pr(), process.pid)).toMatchObject({ ok: true });
  });

  test("with no worktree here (a here task, a launch in flight), or an origin that is not GitHub's, nothing proves the PR's repo: unreadable, never a false foreign_pr", async () => {
    const noTree = rig({ tasks: tasks(URL_OK, { refused: "none" }) });
    expect(await noTree.verbs.handle(pr(), process.pid)).toEqual({ ok: false, code: "unreadable" });
    const elsewhere = rig({ tasks: tasks(URL_OK, SITE), originOf: () => Promise.resolve(null) });
    expect(await elsewhere.verbs.handle(pr(), process.pid)).toEqual({ ok: false, code: "unreadable" });
    expect(noTree.calls).toEqual([]);
    expect(elsewhere.calls).toEqual([]);
  });

  test("a URL that is not a GitHub PR, or one the reader cannot read, is unreadable", async () => {
    const odd = rig({ tasks: tasks("https://example.com/o/r/pull/7", SITE) });
    expect(await odd.verbs.handle(pr(), process.pid)).toEqual({ ok: false, code: "unreadable" });
    const failing = rig({ tasks: tasks(URL_OK, SITE), readPr: () => Promise.resolve("unreadable") });
    expect(await failing.verbs.handle(pr(), process.pid)).toEqual({ ok: false, code: "unreadable" });
    expect(failing.counts).toEqual(["pr refused"]);
  });
});

describe("close", () => {
  test("a finished session is despawned gracefully, closing its task first, audited and counted", async () => {
    const r = rig();
    expect(await r.verbs.handle(close(), process.pid)).toEqual({
      ok: true,
      verb: "close",
      pane: "%1",
      taskId: "t-1",
      outcome: "exited",
      worktree: null,
    });
    expect(r.calls).toEqual(["despawn %1"]);
    expect(r.lines).toEqual(["close %1 t-1 exited"]);
    expect(r.counts).toEqual(["close ok"]);
  });

  test("each refusal is the verdict's and acts on nothing", async () => {
    const cases: readonly [string, (r: Rig) => void, CloseRefusal][] = [
      ["gone", (r) => (r.state.panes = []), "gone"],
      ["foreign", (r) => (r.state.panes = [info({ ours: false })]), "foreign"],
      ["round's own", (r) => (r.state.panes = [info({ custodian: true })]), "marked"],
      ["busy", () => {}, "busy"],
    ];
    for (const [label, arrange, code] of cases) {
      const r = rig(label === "busy" ? { activity: () => rested({ state: "busy" }) } : {});
      arrange(r);
      expect(await r.verbs.handle(close(), process.pid)).toEqual({ ok: false, code });
      expect(r.calls).toEqual([]);
      expect(r.counts).toEqual(["close refused"]);
    }
  });

  test("a hand-off, pass or drain mark refuses it, and so does a close already in flight for the pane", async () => {
    const marked = rig({ untouchable: () => true });
    expect(await marked.verbs.handle(close(), process.pid)).toEqual({ ok: false, code: "marked" });

    const gate = Promise.withResolvers<void>();
    const slow = rig({
      despawn: async () => {
        await gate.promise;
        return { window: "work", outcome: "exited" };
      },
    });
    const first = slow.verbs.handle(close(), process.pid);
    await Bun.sleep(20);
    expect(await slow.verbs.handle(close(), process.pid)).toEqual({ ok: false, code: "marked" });
    gate.resolve();
    expect(await first).toMatchObject({ ok: true });
  });

  test("a session with a draft in its input box is waiting: the despawn's Escape and Ctrl+C would clear it", async () => {
    for (const screen of [boxScreen("❯ half a reply the owner is typing"), boxScreen("❯ x")]) {
      const r = rig();
      r.state.screen = screen;
      expect(await r.verbs.handle(close(), process.pid)).toEqual({ ok: false, code: "waiting" });
      expect(r.calls).toEqual([]);
    }
  });

  test("a prompt suggestion, drawn faint, is not a draft: the session is closed, a typed draft beside it is not", async () => {
    const ghost = rig();
    ghost.state.screen = boxScreen("❯ \u001B[7mc\u001B[0m\u001B[2mommit and push the changes\u001B[0m");
    expect(await ghost.verbs.handle(close(), process.pid)).toMatchObject({ ok: true, outcome: "exited" });

    const typed = rig();
    typed.state.screen = boxScreen("❯ half a reply\u001B[2m and a suggestion\u001B[0m");
    expect(await typed.verbs.handle(close(), process.pid)).toEqual({ ok: false, code: "waiting" });
    expect(typed.calls).toEqual([]);
  });

  test("a pane that turns busy while the close reads its worktree is refused before any key goes in", async () => {
    let seen: PaneActivity = rested();
    const r = rig({
      activity: () => seen,
      worktree: {
        touchedAt: () => {
          seen = rested({ state: "busy", turnEnded: false });
          return Promise.resolve(null);
        },
        decide: () => Promise.resolve(null),
      },
    });
    r.state.panes = [info({ taskId: "t-1" })];
    expect(await r.verbs.handle(close(), process.pid)).toEqual({ ok: false, code: "busy" });
    expect(r.calls).toEqual([]);
  });

  test("a draft typed while the close reads its worktree is seen: the screen is read last, before any key goes in", async () => {
    const typing: { to: ((screen: string) => void) | null } = { to: null };
    const r = rig({
      worktree: {
        touchedAt: () => {
          typing.to?.(boxScreen("❯ also"));
          return Promise.resolve(null);
        },
        decide: () => Promise.resolve(null),
      },
    });
    typing.to = (screen) => {
      r.state.screen = screen;
    };
    r.state.panes = [info({ taskId: "t-1" })];
    expect(await r.verbs.handle(close(), process.pid)).toEqual({ ok: false, code: "waiting" });
    expect(r.calls).toEqual([]);
  });

  test("a box that cannot be found, or a screen that cannot be read, fails closed the same way", async () => {
    for (const screen of ["a permission dialog\n1. Yes\n2. No\n", null]) {
      const r = rig();
      r.state.screen = screen;
      expect(await r.verbs.handle(close(), process.pid)).toEqual({ ok: false, code: "waiting" });
      expect(r.calls).toEqual([]);
    }
  });

  test("the draft check applies to a live pane only: an exit prompt is answered, a dead pane has no box", async () => {
    const prompt = rig();
    prompt.state.states.set("%1", "exit-prompt");
    prompt.state.screen = "Keep or remove this worktree?\n";
    expect(await prompt.verbs.handle(close(), process.pid)).toMatchObject({ ok: true, outcome: "exited" });

    const dead = rig();
    dead.state.panes = [info({ dead: true, titled: false, deadAt: NOW - 61_000 })];
    dead.state.states.set("%1", "dead");
    dead.state.screen = null;
    expect(await dead.verbs.handle(close(), process.pid)).toMatchObject({ ok: true, outcome: "killed" });
    expect(dead.calls).toEqual(["kill %1"]);
  });

  test("a dead task pane is harvested, so its exit status is noted before it is closed", async () => {
    const r = rig();
    r.state.panes = [info({ dead: true, titled: true, taskId: "t-1", deadAt: NOW })];
    r.state.states.set("%1", "dead");
    expect(await r.verbs.handle(close(), process.pid)).toMatchObject({ ok: true, outcome: "harvested" });
    expect(r.calls).toEqual(["harvest"]);
  });

  test("a kill of an untasked dead pane closes the task first when it has one, and a kill that fails is internal", async () => {
    const r = rig();
    r.state.panes = [info({ dead: true, titled: false, taskId: "t-1", deadAt: NOW - 61_000 })];
    r.state.states.set("%1", "dead");
    r.state.killed = false;
    expect(await r.verbs.handle(close(), process.pid)).toEqual({ ok: false, code: "internal" });
    expect(r.calls).toEqual(["closing t-1", "kill %1"]);
    expect(r.warnings.join("\n")).toContain("close of %1 failed");
  });

  test("a despawn that finds the session gone is gone, and any other failure is internal without its text", async () => {
    const gone = rig();
    gone.state.despawnError = new DespawnFailure("session_not_found", "no such pane SECRET-PATH");
    expect(await gone.verbs.handle(close(), process.pid)).toEqual({ ok: false, code: "gone" });

    const broke = rig();
    broke.state.despawnError = new Error("tmux said SECRET-PATH");
    expect(await broke.verbs.handle(close(), process.pid)).toEqual({ ok: false, code: "internal" });
    expect(`${broke.warnings.join("\n")}${broke.lines.join("\n")}`).not.toContain("SECRET-PATH");
    expect(broke.lines).toEqual(["close %1 t-1 internal"]);
  });

  test("a close after done is refused round_done, and a pane id the daemon cannot parse never gets that far", async () => {
    const r = rig();
    r.state.done = true;
    expect(await r.verbs.handle(close(), process.pid)).toEqual({ ok: false, code: "round_done" });
    expect(r.calls).toEqual([]);
  });

  test("the worktree's outcome is audited and tallied, and only a rule failure sets the daemon's flag", async () => {
    const removed = rig();
    removed.state.worktree = { removed: true, how: "merged" };
    expect(await removed.verbs.handle(close(), process.pid)).toMatchObject({
      worktree: { removed: true, how: "merged" },
    });
    expect(removed.lines).toEqual(["close %1 t-1 exited", "removed %1 t-1 merged"]);
    expect(removed.counts).toEqual(["worktree removed", "close ok"]);
    expect(removed.events).toEqual([{ kind: "unflag", taskId: "t-1", at: NOW }]);

    for (const why of [
      "dirty",
      "unpushed",
      "unevaluated",
      "locked",
      "touched",
      "in-use",
    ] as const satisfies readonly KeptWhy[]) {
      const r = rig();
      r.state.worktree = { kept: why };
      expect(await r.verbs.handle(close(), process.pid)).toMatchObject({ ok: true, worktree: { kept: why } });
      const flagged = why === "dirty" || why === "unpushed";
      expect(r.lines).toEqual([
        "close %1 t-1 exited",
        `kept %1 t-1 ${why}`,
        ...(flagged ? [`flag %1 t-1 ${why} ok daemon`] : []),
      ]);
      expect(r.counts).toEqual(["worktree kept", ...(flagged ? ["flagged"] : []), "close ok"]);
      expect(r.events).toEqual(flagged ? [{ kind: "flag", taskId: "t-1", reason: why, at: NOW }] : []);
    }
  });

  test("the worktree is measured before the session closes and decided after, with the turn's end", async () => {
    const order: string[] = [];
    const r = rig({
      worktree: {
        touchedAt: () => {
          order.push("touched");
          return Promise.resolve(NOW - 1);
        },
        decide: (_task, seen) => {
          order.push(`decide ${seen.turnEndedAt} ${seen.touchedAt}`);
          return Promise.resolve(null);
        },
      },
      despawn: () => {
        order.push("despawn");
        return Promise.resolve({ window: "work", outcome: "exited" });
      },
    });
    await r.verbs.handle(close(), process.pid);
    expect(order).toEqual(["touched", "despawn", `decide ${NOW - CLOSE_AFTER} ${NOW - 1}`]);
  });

  test("a worktree decision that throws keeps the worktree as unevaluated, and the session is still closed", async () => {
    const r = rig({
      worktree: { touchedAt: () => Promise.resolve(null), decide: () => Promise.reject(new Error("git SECRET-PATH")) },
    });
    expect(await r.verbs.handle(close(), process.pid)).toMatchObject({ ok: true, worktree: { kept: "unevaluated" } });
    expect(r.warnings.join("\n")).not.toContain("SECRET-PATH");
  });

  test("an untasked session has no worktree to decide", async () => {
    const r = rig();
    r.state.panes = [info({ taskId: null })];
    r.state.worktree = { removed: true, how: "merged" };
    expect(await r.verbs.handle(close(), process.pid)).toMatchObject({ ok: true, taskId: null, worktree: null });
    expect(r.lines).toEqual(["close %1 - exited"]);
  });
});

describe("notes", () => {
  test("writes the pruned notes 0600 beside a 0700 dir, and says what it kept and dropped", async () => {
    const r = rig({}, "sub/notes.md");
    const reply = await r.verbs.handle(notes("## standing\nlesson\n## t-9\ngone\n## t-1\nwatching\n"), process.pid);
    expect(reply).toEqual({ ok: true, verb: "notes", kept: ["standing", "t-1"], dropped: 1 });
    const path = join(dir, "sub/notes.md");
    expect(await readFile(path, "utf8")).toBe("## standing\nlesson\n\n## t-1\nwatching\n");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "sub"))).mode & 0o777).toBe(0o700);
    expect(r.counts).toEqual(["notes ok"]);
  });

  test("over the cap, empty, or after done, nothing is written", async () => {
    const r = rig({}, "never.md");
    expect(await r.verbs.handle(notes("x".repeat(8_193)), process.pid)).toEqual({ ok: false, code: "too_long" });
    expect(await r.verbs.handle(notes("  \n"), process.pid)).toEqual({ ok: false, code: "invalid" });
    r.state.done = true;
    expect(await r.verbs.handle(notes("## standing\nx\n"), process.pid)).toEqual({ ok: false, code: "round_done" });
    expect(await Bun.file(join(dir, "never.md")).exists()).toBe(false);
    expect(r.counts).toEqual(["notes refused", "notes refused", "notes refused"]);
  });

  test("a write that fails is internal, and its warning has no text or path", async () => {
    const r = rig({ notesPath: join(dir, "notes.md", "under-a-file") }, "notes.md");
    await Bun.write(join(dir, "notes.md"), "a file where a dir should be");
    expect(await r.verbs.handle(notes("## standing\nSECRET-NOTE\n"), process.pid)).toEqual({
      ok: false,
      code: "internal",
    });
    expect(r.warnings.join("\n")).not.toContain("SECRET-NOTE");
    expect(r.warnings.join("\n")).not.toContain(dir);
  });
});

describe("done", () => {
  test("answers the seat's word: ok, too late, or no round", async () => {
    const r = rig();
    expect(await r.verbs.handle(done("closed one"), process.pid)).toEqual({ ok: true, verb: "done" });
    r.state.doneAnswer = "too_late";
    expect(await r.verbs.handle(done("late"), process.pid)).toEqual({ ok: false, code: "too_late" });
    r.state.doneAnswer = "no_round";
    expect(await r.verbs.handle(done("none"), process.pid)).toEqual({ ok: false, code: "not_custodian" });
    expect(r.counts).toEqual(["done ok", "done refused", "done refused"]);
  });

  test("a summary over 1 KiB is refused before the seat is asked", async () => {
    const r = rig({
      seat: {
        count: () => {},
        countWorktree: () => {},
        countFlagged: () => {},
        done: () => Promise.reject(new Error("must not be asked")),
        isDone: () => false,
      },
    });
    expect(await r.verbs.handle(done("x".repeat(1_025)), process.pid)).toEqual({ ok: false, code: "too_long" });
  });
});

const flag = (reason: string, note?: string, pane = "%1"): unknown => ({
  v: 1,
  kind: "custodian",
  verb: "flag",
  pane,
  reason,
  ...(note === undefined ? {} : { note }),
});

describe("flag", () => {
  test("a session's flag is stored, sent to the leader with its note, audited and counted, and the reply says it went", async () => {
    const r = rig();
    expect(await r.verbs.handle(flag("stuck", "same error four times"), process.pid)).toEqual({
      ok: true,
      verb: "flag",
      pane: "%1",
      taskId: "t-1",
      reason: "stuck",
      sent: true,
    });
    expect(await r.flags.get("t-1")).toEqual({ reason: "stuck", note: "same error four times", at: NOW });
    expect(r.events).toEqual([
      { kind: "flag", taskId: "t-1", reason: "stuck", note: "same error four times", at: NOW },
    ]);
    expect(r.lines).toEqual(["flag %1 t-1 stuck ok round"]);
    expect(r.counts).toEqual(["flagged", "flag ok"]);
  });

  test("a repeat is sent again, since it is the only retry a lost event gets, but counted once", async () => {
    const r = rig();
    await r.verbs.handle(flag("look", "a"), process.pid);
    await r.verbs.handle(flag("look", "a"), process.pid);
    await r.verbs.handle(flag("look", "b"), process.pid);
    expect(r.events.map((event) => event.kind)).toEqual(["flag", "flag", "flag"]);
    expect(r.counts.filter((c) => c === "flagged")).toHaveLength(1);
    expect(await r.flags.get("t-1")).toEqual({ reason: "look", note: "b", at: NOW });
  });

  test("an event that did not go is sent false, and one that throws is never the round's failure", async () => {
    const down = rig();
    down.state.sendOk = false;
    expect(await down.verbs.handle(flag("look"), process.pid)).toMatchObject({ ok: true, sent: false });
    expect(await down.flags.get("t-1")).not.toBeNull();
    // Nothing took it, and the audit says so: `ok` is for a flag the leader's side took.
    expect(down.lines).toEqual(["flag %1 t-1 look unsent round"]);

    const throws = rig({ sendEvent: () => Promise.reject(new Error("SECRET-NOTE")) });
    expect(await throws.verbs.handle(flag("look"), process.pid)).toMatchObject({ ok: true, sent: false });
    expect(`${throws.warnings.join("\n")}${throws.lines.join("\n")}`).not.toContain("SECRET-NOTE");
  });

  test("an untasked pane is flagged in the store under its pane id, and nothing is sent", async () => {
    const r = rig();
    r.state.panes = [info({ taskId: null })];
    expect(await r.verbs.handle(flag("look", "n"), process.pid)).toEqual({
      ok: true,
      verb: "flag",
      pane: "%1",
      taskId: null,
      reason: "look",
      sent: false,
    });
    expect(await r.flags.get("%1")).toMatchObject({ reason: "look" });
    expect(r.events).toEqual([]);
    expect(r.lines).toEqual(["flag %1 - look ok round"]);
  });

  test("a reason outside the set, a note too long or with a control character, and an empty note are refused with their code", async () => {
    const cases: readonly [string, string | undefined, CustodianReplyCode][] = [
      ["nope", undefined, "bad_reason"],
      ["dirty-ish", undefined, "bad_reason"],
      ["look", "x".repeat(201), "too_long"],
      ["look", "a\nb", "invalid"],
      ["look", `a${String.fromCodePoint(0x202e)}b`, "invalid"],
      ["look", "", "invalid"],
    ];
    for (const [reason, note, code] of cases) {
      const r = rig();
      expect(await r.verbs.handle(flag(reason, note), process.pid)).toEqual({ ok: false, code });
      expect(r.events).toEqual([]);
      expect(await r.flags.get("t-1")).toBeNull();
      expect(r.counts).toEqual(["flag refused"]);
    }
  });

  test("a pane that is gone, not ours, or the round's own is refused, and so is any flag after done", async () => {
    const gone = rig();
    expect(await gone.verbs.handle(flag("look", undefined, "%5"), process.pid)).toEqual({ ok: false, code: "gone" });

    const foreign = rig();
    foreign.state.panes = [info({ taskId: "t-1", ours: false })];
    expect(await foreign.verbs.handle(flag("look"), process.pid)).toEqual({ ok: false, code: "foreign" });

    const own = rig();
    own.state.panes = [info({ paneId: ROUND, taskId: null })];
    expect(await own.verbs.handle(flag("look", undefined, ROUND), process.pid)).toEqual({
      ok: false,
      code: "foreign",
    });

    const finished = rig();
    finished.state.done = true;
    expect(await finished.verbs.handle(flag("look"), process.pid)).toEqual({ ok: false, code: "round_done" });

    for (const each of [gone, foreign, own, finished]) {
      expect(each.events).toEqual([]);
      expect(await each.flags.get("t-1")).toBeNull();
    }
    expect(finished.lines).toEqual(["flag %1 - - round_done round"]);
  });

  test("a frame from no round pane is refused not_custodian and audited as that", async () => {
    const r = rig();
    expect(await r.verbs.handle(flag("look"), null)).toEqual({ ok: false, code: "not_custodian" });
    expect(r.events).toEqual([]);
    expect(r.lines).toEqual(["flag %1 - - not_custodian round"]);
  });

  test("the note is in no audit line, warning or reply, and `sessions` shows the reason and time only", async () => {
    const r = rig();
    const reply = await r.verbs.handle(flag("stuck", "SECRET-NOTE"), process.pid);
    expect(JSON.stringify(reply)).not.toContain("SECRET-NOTE");
    const view = await r.verbs.handle(sessions, process.pid);
    expect(JSON.stringify(view)).not.toContain("SECRET-NOTE");
    expect(view).toMatchObject({ panes: [{ pane: "%1", flag: { reason: "stuck", at: NOW } }] });
    expect(`${r.lines.join("\n")}${r.warnings.join("\n")}`).not.toContain("SECRET-NOTE");
  });
});

describe("a flag's life beside the verbs", () => {
  test("`sessions` lifts the flag of a session that is gone: its entry goes and the record's flag with it", async () => {
    const r = rig();
    await r.flags.set("t-1", "stuck", "n");
    await r.flags.set("%9", "look", undefined);
    r.state.panes = [info({ paneId: "%2", taskId: "t-2" })];
    await r.verbs.handle(sessions, process.pid);
    expect(r.events).toEqual([{ kind: "unflag", taskId: "t-1", at: NOW }]);
    expect(await r.flags.get("t-1")).toBeNull();
    expect(await r.flags.get("%9")).toBeNull();
  });

  test("a close that leaves nothing kept clears the entry and the record's flag", async () => {
    const r = rig();
    await r.flags.set("t-1", "look", undefined);
    expect(await r.verbs.handle(close(), process.pid)).toMatchObject({ ok: true });
    expect(await r.flags.get("t-1")).toBeNull();
    expect(r.events).toEqual([{ kind: "unflag", taskId: "t-1", at: NOW }]);

    const removed = rig();
    await removed.flags.set("t-1", "look", undefined);
    removed.state.worktree = { removed: true, how: "merged" };
    await removed.verbs.handle(close(), process.pid);
    expect(await removed.flags.get("t-1")).toBeNull();
    expect(removed.events).toEqual([{ kind: "unflag", taskId: "t-1", at: NOW }]);
  });

  test("a close with no worktree to decide on lifts every flag, a worktree reason included; the record's flag goes too", async () => {
    const r = rig();
    r.state.worktree = null;
    await r.flags.set("t-1", "dirty", "edits in the shared checkout");
    expect(await r.verbs.handle(close(), process.pid)).toMatchObject({ ok: true, worktree: null });
    expect(await r.flags.get("t-1")).toBeNull();
    expect(r.events).toEqual([{ kind: "unflag", taskId: "t-1", at: NOW }]);
  });

  test("a close with no entry still tells the leader: the record may hold the daemon's own flag from an earlier close", async () => {
    const r = rig();
    await r.verbs.handle(close(), process.pid);
    expect(r.events).toEqual([{ kind: "unflag", taskId: "t-1", at: NOW }]);

    const kept = rig();
    kept.state.worktree = { kept: "touched" };
    await kept.verbs.handle(close(), process.pid);
    expect(kept.events).toEqual([]);
  });

  test("a close that keeps a dirty worktree leaves the daemon's flag on the record: the entry goes without an unflag", async () => {
    const r = rig();
    await r.flags.set("t-1", "stuck", undefined);
    r.state.worktree = { kept: "dirty" };
    await r.verbs.handle(close(), process.pid);
    expect(r.events).toEqual([{ kind: "flag", taskId: "t-1", reason: "dirty", at: NOW }]);
    expect(await r.flags.get("t-1")).toBeNull();
    // A later `sessions` has nothing left to prune, so no unflag follows to wipe the daemon's flag.
    r.state.panes = [];
    await r.verbs.handle(sessions, process.pid);
    expect(r.events.map((event) => event.kind)).toEqual(["flag"]);
  });

  test("a close that keeps a worktree for any other reason leaves the round's entry to the prune", async () => {
    const r = rig();
    await r.flags.set("t-1", "stuck", undefined);
    r.state.worktree = { kept: "touched" };
    await r.verbs.handle(close(), process.pid);
    expect(r.events).toEqual([]);
    expect(await r.flags.get("t-1")).not.toBeNull();
  });

  test("an unflag nothing took leaves the entry and warns, and the next `sessions` sends it again", async () => {
    const r = rig();
    await r.flags.set("t-1", "stuck", undefined);
    r.state.panes = [];
    r.state.sendOk = false;
    await r.verbs.handle(sessions, process.pid);
    expect(await r.flags.get("t-1")).not.toBeNull();
    expect(r.warnings.join("\n")).toContain("were not taken");
    r.state.sendOk = true;
    await r.verbs.handle(sessions, process.pid);
    expect(await r.flags.get("t-1")).toBeNull();
    expect(r.events.map((event) => event.kind)).toEqual(["unflag", "unflag"]);
  });

  test("a close whose unflag nothing took keeps the entry for the prune", async () => {
    const r = rig();
    await r.flags.set("t-1", "look", undefined);
    r.state.sendOk = false;
    expect(await r.verbs.handle(close(), process.pid)).toMatchObject({ ok: true });
    expect(await r.flags.get("t-1")).not.toBeNull();
    expect(r.warnings.join("\n")).toContain("an unflag was not taken");
  });

  test("the daemon's dirty flag that nothing took is audited unsent and kept as the entry, which `sessions` sends again until taken", async () => {
    const r = rig();
    await r.flags.set("t-1", "stuck", undefined);
    r.state.worktree = { kept: "dirty" };
    r.state.sendOk = false;
    await r.verbs.handle(close(), process.pid);
    expect(r.lines).toContain("flag %1 t-1 dirty unsent daemon");
    expect(await r.flags.get("t-1")).toMatchObject({ reason: "dirty" });
    // The session is gone and the entry is a worktree reason: the record is sent the flag, never an unflag.
    r.state.panes = [];
    await r.verbs.handle(sessions, process.pid);
    expect(await r.flags.get("t-1")).not.toBeNull();
    r.state.sendOk = true;
    await r.verbs.handle(sessions, process.pid);
    expect(await r.flags.get("t-1")).toBeNull();
    expect(r.events.map((event) => `${event.kind}`)).toEqual(["flag", "flag", "flag"]);
    expect(r.events.at(-1)).toMatchObject({ kind: "flag", taskId: "t-1", reason: "dirty" });
  });

  test("a round's own dirty flag outlives its session on the record: the prune resends it, never lifts it", async () => {
    const r = rig();
    await r.flags.set("t-1", "dirty", "uncommitted edits");
    r.state.panes = [];
    await r.verbs.handle(sessions, process.pid);
    expect(r.events).toEqual([{ kind: "flag", taskId: "t-1", reason: "dirty", note: "uncommitted edits", at: NOW }]);
    expect(await r.flags.get("t-1")).toBeNull();
  });
});

describe("what a screen, the notes and a summary never reach", () => {
  test("no audit line, warning or reply of a close, notes or done holds their text", async () => {
    const r = rig({}, "audit-notes.md");
    r.state.screen = boxScreen("❯ ", "\nSECRET-SCREEN");
    const replies = [
      await r.verbs.handle(close(), process.pid),
      await r.verbs.handle(notes("## standing\nSECRET-NOTE\n"), process.pid),
      await r.verbs.handle(done("SECRET-SUMMARY"), process.pid),
    ];
    const seen = [...r.lines, ...r.warnings, JSON.stringify(replies)].join("\n");
    for (const secret of ["SECRET-SCREEN", "SECRET-NOTE", "SECRET-SUMMARY"]) expect(seen).not.toContain(secret);
  });
});

const nudge = (text: string, pane = "%1"): unknown => ({ v: 1, kind: "custodian", verb: "nudge", pane, text });
const interrupt = (pane = "%1"): unknown => ({ v: 1, kind: "custodian", verb: "interrupt", pane });
const INTERRUPT_AFTER = CUSTODIAN_DEFAULTS.interruptAfterMinutes * MIN;
/** A session hung inside a command: busy, its screen still for the whole interval, sampled just now. */
const hung = (over: Partial<PaneActivity> = {}): PaneActivity => ({
  state: "busy",
  stateSince: NOW - INTERRUPT_AFTER,
  turnEnded: false,
  asks: false,
  screenSince: NOW - INTERRUPT_AFTER,
  sampledAt: NOW,
  ...over,
});

/** A rig whose round pane is `round.pane`, so a test can start the next round under the same process. */
function roundRig(over: Partial<CustodianVerbDeps> = {}): Rig & { readonly round: { pane: string } } {
  const round = { pane: ROUND };
  const r = rig({
    roundPane: () => round.pane,
    roundPanePids: () => Promise.resolve(new Map([[process.pid, round.pane]])),
    ...over,
  });
  return { ...r, round };
}

describe("nudge", () => {
  test("goes through messaging's delivery, never a key, is counted, audited without its text, and tallied", async () => {
    const r = rig();
    const reply = await r.verbs.handle(nudge("SECRET-NUDGE: check the CI run"), process.pid);
    expect(reply).toEqual({ ok: true, verb: "nudge", pane: "%1", taskId: "t-1", outcome: "delivered", nudges: 1 });
    expect(r.state.deliveries).toEqual(["SECRET-NUDGE: check the CI run"]);
    expect(r.state.keys).toEqual([]);
    expect(r.calls).toEqual(["deliver %1"]);
    expect(r.lines).toEqual(["nudge %1 t-1 delivered"]);
    expect(r.counts).toEqual(["nudge ok"]);
    expect([...r.lines, ...r.warnings].join("\n")).not.toContain("SECRET-NUDGE");
    expect(await r.flags.counts("t-1", 4242)).toEqual({ pid: 4242, nudges: 1, interrupted: false, round: ROUND });
  });

  test("a Codex pane is nudged through the same delivery (the daemon's own inbox for it), never a key", async () => {
    const r = rig();
    r.state.panes = [info({ agent: "codex", command: "codex", taskId: "t-1" })];
    expect(await r.verbs.handle(nudge("commit and push"), process.pid)).toMatchObject({
      ok: true,
      outcome: "delivered",
      nudges: 1,
    });
    expect(r.state.deliveries).toEqual(["commit and push"]);
    expect(r.state.keys).toEqual([]);
  });

  test("a nudge held for a listener not connected yet is sent", async () => {
    const r = rig();
    r.state.delivery = { ok: true, taskId: "t-1", outcome: "sent" };
    expect(await r.verbs.handle(nudge("x"), process.pid)).toMatchObject({ ok: true, outcome: "sent", nudges: 1 });
  });

  test("once per round, at most maxNudges a session, and both survive a restart of the daemon", async () => {
    const path = join(dir, "counts-restart.json");
    const store = (): CustodianFlags => createCustodianFlags({ path, now: () => NOW, warn: () => {} });
    const first = roundRig({ flags: store() });
    expect(await first.verbs.handle(nudge("one"), process.pid)).toMatchObject({ ok: true, nudges: 1 });
    expect(await first.verbs.handle(nudge("again"), process.pid)).toEqual({ ok: false, code: "once_per_round" });
    expect(first.lines.at(-1)).toBe("nudge %1 t-1 once_per_round");

    // A new process reads the counts from the file; the round it is in has had its nudge.
    const second = roundRig({ flags: store() });
    expect(await second.verbs.handle(nudge("again"), process.pid)).toEqual({ ok: false, code: "once_per_round" });
    second.round.pane = "%91";
    expect(await second.verbs.handle(nudge("two"), process.pid)).toMatchObject({ ok: true, nudges: 2 });
    second.round.pane = "%92";
    expect(await second.verbs.handle(nudge("three"), process.pid)).toMatchObject({ ok: true, nudges: 3 });
    second.round.pane = "%93";
    expect(await second.verbs.handle(nudge("four"), process.pid)).toEqual({ ok: false, code: "limit" });
    expect(second.state.deliveries).toEqual(["two", "three"]);
    expect(second.counts).toEqual(["nudge refused", "nudge ok", "nudge ok", "nudge refused"]);
  });

  test("the counts belong to the session: a new process in the pane starts at zero, an ended one's are dropped", async () => {
    const r = roundRig({ settings: { ...CUSTODIAN_DEFAULTS, maxNudges: 1 } });
    expect(await r.verbs.handle(nudge("one"), process.pid)).toMatchObject({ ok: true });
    r.round.pane = "%91";
    expect(await r.verbs.handle(nudge("two"), process.pid)).toEqual({ ok: false, code: "limit" });
    r.state.panes = [info({ taskId: "t-1", pid: 5151 })];
    expect(await r.verbs.handle(nudge("two"), process.pid)).toMatchObject({ ok: true, nudges: 1 });
    r.state.panes = [];
    await r.verbs.handle(sessions, process.pid);
    expect(await r.flags.counts("t-1", 5151)).toEqual({ pid: 5151, nudges: 0, interrupted: false, round: null });
  });

  test("a delivery that placed nothing gives its count back and answers its own code", async () => {
    const cases: readonly [CustodianDelivery, CustodianReplyCode][] = [
      [{ ok: false, code: "unsupported" }, "unsupported"],
      [{ ok: false, code: "no_listener" }, "no_listener"],
      [{ ok: false, code: "stopping" }, "unsupported"],
      [{ ok: false, code: "gone" }, "gone"],
      [{ ok: false, code: "untasked" }, "untasked"],
    ];
    for (const [delivery, code] of cases) {
      const r = rig();
      r.state.delivery = delivery;
      expect(await r.verbs.handle(nudge("x"), process.pid)).toEqual({ ok: false, code });
      expect(r.lines).toEqual([`nudge %1 t-1 ${code}`]);
      expect((await r.flags.counts("t-1", 4242)).nudges).toBe(0);
    }
  });

  test("each refusal before delivery: nothing is delivered, no key is sent, and the line says why", async () => {
    const cases: readonly [string, (r: Rig) => void, CustodianReplyCode, Partial<CustodianVerbDeps>?][] = [
      ["gone", (r) => (r.state.panes = []), "gone"],
      ["dead", (r) => (r.state.panes = [info({ taskId: "t-1", dead: true })]), "gone"],
      ["foreign", (r) => (r.state.panes = [info({ taskId: "t-1", ours: false })]), "foreign"],
      ["a round pane", (r) => (r.state.panes = [info({ custodian: true })]), "marked"],
      ["untouchable", () => {}, "marked", { untouchable: () => true }],
      ["needs-input", () => {}, "waiting", { activity: () => rested({ state: "needs-input" }) }],
      ["a turn that ended asking", () => {}, "waiting", { activity: () => rested({ asks: true }) }],
      ["untasked", (r) => (r.state.panes = [info()]), "untasked"],
      ["a task not launched here", (r) => (r.state.panes = [info({ taskId: "t-9" })]), "untasked"],
      ["too long", () => {}, "too_long"],
      ["blank", () => {}, "invalid"],
      ["after done", (r) => (r.state.done = true), "round_done"],
      ["maxNudges 0", () => {}, "limit", { settings: { ...CUSTODIAN_DEFAULTS, maxNudges: 0 } }],
    ];
    for (const [name, arrange, code, over] of cases) {
      const r = rig(over);
      arrange(r);
      const text = name === "too long" ? "é".repeat(MESSAGE_PUSH_MAX / 2 + 1) : name === "blank" ? " \n " : "check CI";
      expect({ name, reply: await r.verbs.handle(nudge(text), process.pid) }).toEqual({
        name,
        reply: { ok: false, code },
      });
      expect(r.state.deliveries).toEqual([]);
      expect(r.state.keys).toEqual([]);
      expect(r.lines).toHaveLength(1);
      expect(r.lines[0]).toEndWith(` ${code}`);
    }
  });

  test("delivery is told the pid and task the count was written under", async () => {
    const r = rig();
    await r.verbs.handle(nudge("x"), process.pid);
    expect(r.state.expects).toEqual(["4242 t-1"]);
  });

  test("a session at the background-work dialog or an exit prompt is waiting: nothing delivered, nothing counted", async () => {
    for (const screen of ["background-prompt", "exit-prompt"] as const) {
      const r = rig();
      r.state.states.set("%1", screen);
      expect(await r.verbs.handle(nudge("x"), process.pid)).toEqual({ ok: false, code: "waiting" });
      expect(r.state.deliveries).toEqual([]);
      expect((await r.flags.counts("t-1", 4242)).nudges).toBe(0);
    }
    const shell = rig();
    shell.state.states.set("%1", "shell");
    expect(await shell.verbs.handle(nudge("x"), process.pid)).toEqual({ ok: false, code: "unobserved" });
  });

  test("the pane is read again after the count is written: a question, a mark, a new process or task stops the text and gives the count back", async () => {
    const cases: readonly [
      string,
      CustodianReplyCode,
      PaneInfo,
      (reads: { n: number }) => Partial<CustodianVerbDeps>,
    ][] = [
      [
        "needs-input",
        "waiting",
        info({ taskId: "t-1" }),
        (reads) => ({ activity: () => rested({ state: reads.n >= 2 ? "needs-input" : "busy" }) }),
      ],
      [
        "a turn that ended asking",
        "waiting",
        info({ taskId: "t-1" }),
        (reads) => ({ activity: () => rested({ state: reads.n >= 2 ? "idle" : "busy", asks: reads.n >= 2 }) }),
      ],
      ["marked", "marked", info({ taskId: "t-1" }), (reads) => ({ untouchable: () => reads.n >= 2 })],
      ["a new process", "gone", info({ taskId: "t-1", pid: 9 }), () => ({})],
      ["a new task", "gone", info({ taskId: "t-2" }), () => ({})],
      ["ended", "gone", info({ taskId: "t-1", dead: true }), () => ({})],
    ];
    for (const [name, code, second, extra] of cases) {
      const reads = { n: 0 };
      const r = rig({
        paneInfo: () => {
          reads.n += 1;
          return Promise.resolve(reads.n === 1 ? info({ taskId: "t-1" }) : second);
        },
        ...extra(reads),
      });
      expect({ name, reply: await r.verbs.handle(nudge("x"), process.pid) }).toEqual({
        name,
        reply: { ok: false, code },
      });
      expect(reads.n).toBe(2);
      expect(r.state.deliveries).toEqual([]);
      expect((await r.flags.counts("t-1", 4242)).nudges).toBe(0);
    }
  });

  test("two live panes under one task are ambiguous to the counts: refused marked, nothing delivered", async () => {
    const r = rig();
    r.state.panes = [info({ taskId: "t-1" }), info({ paneId: "%2", taskId: "t-1", pid: 4343 })];
    expect(await r.verbs.handle(nudge("x"), process.pid)).toEqual({ ok: false, code: "marked" });
    expect(await r.verbs.handle(nudge("x", "%2"), process.pid)).toEqual({ ok: false, code: "marked" });
    expect(r.state.deliveries).toEqual([]);
  });

  test("a frame from no round pane is refused not_custodian and audited as that, never delivered", async () => {
    const r = rig();
    expect(await r.verbs.handle(nudge("x"), null)).toEqual({ ok: false, code: "not_custodian" });
    expect(r.lines).toEqual(["nudge %1 - not_custodian"]);
    expect(r.state.deliveries).toEqual([]);
  });

  test("the round's own pane is never nudged", async () => {
    const r = rig();
    r.state.panes = [info({ paneId: ROUND, taskId: "t-1" })];
    expect(await r.verbs.handle(nudge("x", ROUND), process.pid)).toEqual({ ok: false, code: "marked" });
  });
});

describe("interrupt", () => {
  test("a session hung inside a command gets exactly one Escape, once, counted and audited", async () => {
    const r = rig({ activity: () => hung() });
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({
      ok: true,
      verb: "interrupt",
      pane: "%1",
      taskId: "t-1",
    });
    expect(r.state.keys).toEqual(["Escape"]);
    expect(r.calls).toEqual(["keys %1"]);
    expect(r.lines).toEqual(["interrupt %1 t-1 sent"]);
    expect(r.counts).toEqual(["interrupt ok"]);
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "limit" });
    expect(r.state.keys).toEqual(["Escape"]);
    const reply = await r.verbs.handle(sessions, process.pid);
    if (!reply.ok || reply.verb !== "sessions") throw new Error("not a sessions reply");
    expect(reply.panes[0]).toMatchObject({ nudges: 0, interrupted: true });
  });

  test("an untasked session is interrupted once too, counted under its pane", async () => {
    const r = rig({ activity: () => hung() });
    r.state.panes = [info()];
    expect(await r.verbs.handle(interrupt(), process.pid)).toMatchObject({ ok: true, taskId: null });
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "limit" });
    expect(await r.flags.counts("%1", 4242)).toMatchObject({ interrupted: true });
  });

  test("the pane is read again after the count is written: a session that turned to a question gets no key", async () => {
    let reads = 0;
    const panes = [info({ taskId: "t-1" })];
    const r = rig({
      paneInfo: (pane) => {
        reads += 1;
        return Promise.resolve(panes.find((p) => p.paneId === pane) ?? null);
      },
      activity: () => (reads >= 2 ? hung({ state: "needs-input" }) : hung()),
    });
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "waiting" });
    expect(reads).toBe(2);
    expect(r.state.keys).toEqual([]);
    // Nothing was sent, so the count was given back.
    expect((await r.flags.counts("t-1", 4242)).interrupted).toBe(false);
  });

  test("a pane that changed process between the reads gets no key", async () => {
    let reads = 0;
    const r = rig({
      activity: () => hung(),
      paneInfo: () => {
        reads += 1;
        return Promise.resolve(reads === 1 ? info({ taskId: "t-1" }) : info({ taskId: "t-1", pid: 9 }));
      },
    });
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "gone" });
    expect(r.state.keys).toEqual([]);
  });

  test("a fresh sampling pass is taken at the act and only its reading counts: a screen that moved since the last pass gets no key", async () => {
    let at = NOW;
    let screenSince: number | null = NOW - INTERRUPT_AFTER;
    let sampledAt = NOW - 150_000;
    let passes = 0;
    const r = rig({
      now: () => at,
      activity: () => hung({ screenSince, sampledAt }),
      sample: () => {
        passes += 1;
        // The command started printing again since the last pass: the hash moved now.
        screenSince = at;
        sampledAt = at;
        return Promise.resolve();
      },
    });
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "too_soon" });
    expect(passes).toBe(1);
    expect(r.state.keys).toEqual([]);
    expect((await r.flags.counts("t-1", 4242)).interrupted).toBe(false);
    // A pass that leaves the screen still sends the key.
    screenSince = NOW - INTERRUPT_AFTER;
    at = NOW + 1;
    const still = rig({
      now: () => at,
      activity: () => hung({ screenSince: NOW - INTERRUPT_AFTER, sampledAt }),
      sample: () => {
        sampledAt = at;
        return Promise.resolve();
      },
    });
    expect(await still.verbs.handle(interrupt(), process.pid)).toMatchObject({ ok: true });
    expect(still.state.keys).toEqual(["Escape"]);
  });

  test("a pass that read nothing for this pane leaves only an old reading: too_soon, no key", async () => {
    const r = rig({
      activity: () => hung({ sampledAt: NOW - 1000 }),
      sample: () => Promise.resolve(),
    });
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "too_soon" });
    expect(r.state.keys).toEqual([]);
  });

  test("a typed draft, or a box that cannot be found or read, is waiting: Escape is not known to leave it alone", async () => {
    for (const screen of [boxScreen("❯ half a reply"), "a dialog\n1. Yes\n", null]) {
      const r = rig({ activity: () => hung() });
      r.state.screen = screen;
      expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "waiting" });
      expect(r.state.keys).toEqual([]);
      expect((await r.flags.counts("t-1", 4242)).interrupted).toBe(false);
    }
    const ghost = rig({ activity: () => hung() });
    ghost.state.screen = boxScreen("❯ \u001B[7mc\u001B[0m\u001B[2mommit and push the changes\u001B[0m");
    expect(await ghost.verbs.handle(interrupt(), process.pid)).toMatchObject({ ok: true });
  });

  test("a pane re-tagged with another task between the reads, or ended, gets no key", async () => {
    for (const second of [
      info({ taskId: "t-2" }),
      info({ taskId: "t-1", dead: true }),
      info({ taskId: "t-1", ours: false }),
    ]) {
      let reads = 0;
      const r = rig({
        activity: () => hung(),
        paneInfo: () => {
          reads += 1;
          return Promise.resolve(reads === 1 ? info({ taskId: "t-1" }) : second);
        },
      });
      expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "gone" });
      expect(r.state.keys).toEqual([]);
    }
    const dead = rig({ activity: () => hung() });
    dead.state.panes = [info({ taskId: "t-1", dead: true })];
    expect(await dead.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "gone" });
  });

  test("two live panes under one task are refused marked", async () => {
    const r = rig({ activity: () => hung() });
    r.state.panes = [info({ taskId: "t-1" }), info({ paneId: "%2", taskId: "t-1", pid: 4343 })];
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "marked" });
    expect(r.state.keys).toEqual([]);
  });

  test("each refusal sends no key and audits its code", async () => {
    const cases: readonly [string, (r: Rig) => void, CustodianReplyCode, PaneActivity | null][] = [
      ["needs-input", () => {}, "waiting", hung({ state: "needs-input" })],
      ["idle", () => {}, "not_busy", rested()],
      ["unobserved", () => {}, "not_busy", null],
      ["exit prompt", (r) => r.state.states.set("%1", "exit-prompt"), "not_busy", hung()],
      ["screen moved", () => {}, "too_soon", hung({ screenSince: NOW - INTERRUPT_AFTER + 1 })],
      ["stale sampler", () => {}, "too_soon", hung({ sampledAt: NOW - 4 * MIN })],
      ["unsampled", () => {}, "too_soon", hung({ screenSince: null })],
      ["foreign", (r) => (r.state.panes = [info({ ours: false })]), "foreign", hung()],
      ["a round pane", (r) => (r.state.panes = [info({ custodian: true })]), "marked", hung()],
      ["gone", (r) => (r.state.panes = []), "gone", hung()],
      ["after done", (r) => (r.state.done = true), "round_done", hung()],
    ];
    for (const [name, arrange, code, activity] of cases) {
      const r = rig({ activity: () => activity });
      arrange(r);
      expect({ name, reply: await r.verbs.handle(interrupt(), process.pid) }).toEqual({
        name,
        reply: { ok: false, code },
      });
      expect(r.state.keys).toEqual([]);
      expect(r.lines).toHaveLength(1);
      expect(r.lines[0]).toEndWith(` ${code}`);
    }
    const marked = rig({ activity: () => hung(), untouchable: () => true });
    expect(await marked.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "marked" });
    expect(marked.state.keys).toEqual([]);
  });

  test("a Codex pane is interrupted over its server's connection, never a key, and only where that is wired", async () => {
    const sent: string[] = [];
    let takes = true;
    const r = rig({
      activity: () => hung(),
      codexInterrupt: (pane) => {
        sent.push(`${pane.paneId} ${pane.pid}`);
        return Promise.resolve(takes);
      },
    });
    // Its composer is never read: a draft there is safe, since `turn/interrupt` reaches only the turn.
    r.state.panes = [info({ taskId: "t-1", agent: "codex", command: "codex" })];
    r.state.screen = boxScreen("❯ half a thought");
    expect(await r.verbs.handle(interrupt(), process.pid)).toMatchObject({ ok: true, taskId: "t-1" });
    expect(sent).toEqual(["%1 4242"]);
    expect(r.state.keys).toEqual([]);
    expect(r.lines).toEqual(["interrupt %1 t-1 sent"]);
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "limit" });
    expect(sent).toHaveLength(1);

    // One the server did not take is internal and counted all the same, as a refused key is.
    takes = false;
    const lost = rig({
      activity: () => hung(),
      codexInterrupt: () => Promise.resolve(takes),
    });
    lost.state.panes = [info({ taskId: "t-1", agent: "codex", command: "codex" })];
    expect(await lost.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "internal" });
    expect(await lost.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "limit" });

    // Unwired: unsupported, and the round's reach does not count it (its nudges spent, nothing else could).
    const bare = rig({ activity: () => hung() });
    bare.state.panes = [info({ taskId: "t-1", agent: "codex", command: "codex" })];
    expect(await bare.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "unsupported" });
    await bare.flags.setCounts("t-1", {
      pid: 4242,
      nudges: CUSTODIAN_DEFAULTS.maxNudges,
      interrupted: false,
      round: null,
    });
    expect(await bare.verbs.reach("%1", INTERRUPT_AFTER)).toBe(false);
    expect(bare.state.keys).toEqual([]);
  });

  test("a key tmux refused is internal and still counted: at most once is the promise", async () => {
    const r = rig({ activity: () => hung() });
    r.state.keysOk = false;
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "internal" });
    expect(r.lines).toEqual(["interrupt %1 t-1 internal"]);
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "limit" });
    expect(r.state.keys).toEqual(["Escape"]);
  });
});

describe("reach", () => {
  test("a busy pane is reachable by a nudge while the session has a launched task and nudges left, by an interrupt once still long enough", async () => {
    const r = rig();
    expect(await r.verbs.reach("%1", 15 * MIN)).toBe(true);
    // Untasked: no nudge; the interrupt waits for its own threshold.
    r.state.panes = [info()];
    expect(await r.verbs.reach("%1", 15 * MIN)).toBe(false);
    expect(await r.verbs.reach("%1", INTERRUPT_AFTER)).toBe(true);
    await r.flags.setCounts("%1", { pid: 4242, nudges: 0, interrupted: true, round: null });
    expect(await r.verbs.reach("%1", INTERRUPT_AFTER)).toBe(false);
  });

  test("a Codex pane is reachable by a nudge (its daemon-run inbox), and by an interrupt only where its connection is wired", async () => {
    const spent = { pid: 4242, nudges: CUSTODIAN_DEFAULTS.maxNudges, interrupted: false, round: null };
    const bare = rig();
    bare.state.panes = [info({ agent: "codex", command: "codex", taskId: "t-1" })];
    expect(await bare.verbs.reach("%1", 15 * MIN)).toBe(true);
    await bare.flags.setCounts("t-1", spent);
    expect(await bare.verbs.reach("%1", INTERRUPT_AFTER)).toBe(false);

    const wired = rig({ codexInterrupt: () => Promise.resolve(true) });
    wired.state.panes = [info({ agent: "codex", command: "codex", taskId: "t-1" })];
    expect(await wired.verbs.reach("%1", 15 * MIN)).toBe(true);
    await wired.flags.setCounts("t-1", spent);
    expect(await wired.verbs.reach("%1", 15 * MIN)).toBe(false);
    expect(await wired.verbs.reach("%1", INTERRUPT_AFTER)).toBe(true);
  });

  test("a session whose nudges are spent is reachable only by an interrupt, and not at all once interrupted", async () => {
    const r = rig();
    await r.flags.setCounts("t-1", {
      pid: 4242,
      nudges: CUSTODIAN_DEFAULTS.maxNudges,
      interrupted: false,
      round: null,
    });
    expect(await r.verbs.reach("%1", 15 * MIN)).toBe(false);
    expect(await r.verbs.reach("%1", INTERRUPT_AFTER)).toBe(true);
    await r.flags.setCounts("t-1", { pid: 4242, nudges: CUSTODIAN_DEFAULTS.maxNudges, interrupted: true, round: null });
    expect(await r.verbs.reach("%1", INTERRUPT_AFTER)).toBe(false);
  });

  test("a gone, dead, foreign or round pane is unreachable", async () => {
    const r = rig();
    for (const panes of [
      [],
      [info({ taskId: "t-1", dead: true })],
      [info({ taskId: "t-1", ours: false })],
      [info({ custodian: true })],
    ]) {
      r.state.panes = panes;
      expect(await r.verbs.reach("%1", INTERRUPT_AFTER)).toBe(false);
    }
  });
});

describe("reach agrees with what the verbs would accept", () => {
  test("a pane two sessions share a task id for, a screen that is not live, or a nudge with no listener holds no round", async () => {
    const shared = rig();
    shared.state.panes = [info({ taskId: "t-1" }), info({ paneId: "%2", taskId: "t-1", pid: 4343 })];
    expect(await shared.verbs.reach("%1", INTERRUPT_AFTER)).toBe(false);

    const dialog = rig();
    dialog.state.states.set("%1", "background-prompt");
    expect(await dialog.verbs.reach("%1", INTERRUPT_AFTER)).toBe(false);
    dialog.state.states.set("%1", "starting");
    expect(await dialog.verbs.reach("%1", 15 * MIN)).toBe(false);

    let listener = false;
    const mute = rig({ canDeliver: () => Promise.resolve(listener) });
    // No listener: the nudge would be refunded each round, so only the interrupt's threshold makes a round worth it.
    expect(await mute.verbs.reach("%1", 15 * MIN)).toBe(false);
    expect(await mute.verbs.reach("%1", INTERRUPT_AFTER)).toBe(true);
    listener = true;
    expect(await mute.verbs.reach("%1", 15 * MIN)).toBe(true);
  });
});

describe("the interrupt's windows", () => {
  test("a throw before the key leaves the interrupt unspent; one from the key itself leaves it spent", async () => {
    const before = rig({
      activity: () => hung(),
      capture: () => Promise.reject(new Error("EMFILE")),
    });
    expect(await before.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "internal" });
    expect(before.state.keys).toEqual([]);
    expect((await before.flags.counts("t-1", 4242)).interrupted).toBe(false);

    const during = rig({
      activity: () => hung(),
      keys: () => Promise.reject(new Error("spawn")),
    });
    expect(await during.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "internal" });
    expect((await during.flags.counts("t-1", 4242)).interrupted).toBe(true);
  });

  test("a draft typed while the pane is read again is seen: the box is read last", async () => {
    let reads = 0;
    const r = rig({
      activity: () => hung(),
      paneInfo: () => {
        reads += 1;
        // The owner starts typing between the first read and the second.
        if (reads === 2) r.state.screen = boxScreen("❯ half a reply");
        return Promise.resolve(info({ taskId: "t-1" }));
      },
    });
    expect(await r.verbs.handle(interrupt(), process.pid)).toEqual({ ok: false, code: "waiting" });
    expect(r.state.keys).toEqual([]);
    expect((await r.flags.counts("t-1", 4242)).interrupted).toBe(false);
  });

  test("the tracker's readings are judged on its own clock, however `now` is overridden", async () => {
    const r = rig({
      now: () => NOW + 5_000,
      activityNow: () => NOW,
      activity: () => hung(),
      sample: () => Promise.resolve(),
    });
    expect(await r.verbs.handle(interrupt(), process.pid)).toMatchObject({ ok: true });
    expect(r.state.keys).toEqual(["Escape"]);
  });
});

describe("a nudge's last read", () => {
  test("a second pane that took the task during the count's write refuses `marked` and gives the count back", async () => {
    let lists = 0;
    const r = rig({
      listPanes: () => {
        lists += 1;
        return Promise.resolve(
          lists === 1
            ? [info({ taskId: "t-1" })]
            : [info({ taskId: "t-1" }), info({ paneId: "%2", taskId: "t-1", pid: 4343 })],
        );
      },
    });
    expect(await r.verbs.handle(nudge("x"), process.pid)).toEqual({ ok: false, code: "marked" });
    expect(r.state.deliveries).toEqual([]);
    expect((await r.flags.counts("t-1", 4242)).nudges).toBe(0);
  });
});
