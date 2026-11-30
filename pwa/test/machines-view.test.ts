import { describe, expect, test } from "bun:test";
import {
  AUTH_EXPIRING_MS,
  CAPABILITIES,
  METRIC_NAMES,
  MIN_FREE_MIB,
  type AgentLogin,
  type ArchiveStatusResponse,
  type ArchivistEntry,
  type ExclaveInfo,
  type Machine,
  type MachineStatus,
  type MetricsSeries,
  type PauseHold,
  type SchedulerAvailability,
  type SessionEntry,
  type Task,
} from "@seance/shared";
import { accountSeries, chartLines, offlineSpans } from "../src/chart.ts";
import {
  accountDisplayName,
  deriveArchivist,
  deriveCloseSheet,
  deriveDrainSheet,
  custodianMenu,
  deriveMachines,
  sessionRowId,
  type CustodianRow,
  type DrainInputs,
} from "../src/machines-view.ts";
import { plain } from "../src/timed.ts";
import { knownAccounts } from "@seance/shared";
import { archiveCharts } from "../src/state.ts";

const NOW = 1_800_000_000_000;
const S = NOW / 1000;
const ACCOUNT = "org-1:acct-aaaaaaaa-1111";
const NO_LEADER: SchedulerAvailability = { kind: "none" };

function exclave(id: string, accountId: string | null): ExclaveInfo {
  return { id, accountId, extraUsageEnabled: null, authOk: accountId !== null, skills: [] };
}

function machine(overrides: Partial<Machine> = {}): Machine {
  return {
    deviceId: "dev-1",
    name: "mac",
    platform: "darwin",
    repos: [],
    scannedAt: 1,
    lastSeen: NOW,
    connected: true,
    capabilities: ["metrics"],
    exclaves: [exclave("default", ACCOUNT)],
    ...overrides,
  };
}

describe("the Open for work switch", () => {
  const leader = machine({ deviceId: "lead", name: "lead", capabilities: [CAPABILITIES.drain] });
  const ready: SchedulerAvailability = { kind: "ready", deviceId: "lead", term: 1 };
  const closedStatus: MachineStatus = { at: S - 5, scan: 1, cl: NOW - 60_000 };
  const cardOf = (m: Machine, scheduler: SchedulerAvailability, others: readonly Machine[] = []) =>
    deriveMachines([m, ...others], NOW, scheduler).cards[0];

  test("none without close; on only when the verified leader drains; off while closed, whatever the leader", () => {
    expect(cardOf(machine({ capabilities: [] }), ready, [leader])?.openSwitch).toBeNull();
    const closable = machine({ capabilities: [CAPABILITIES.close] });
    expect(cardOf(closable, ready, [leader])).toMatchObject({ closed: false, openSwitch: "on" });
    expect(cardOf(closable, NO_LEADER, [leader])?.openSwitch).toBeNull();
    // Socket down: the last scheduler state is stale, and the store would refuse the close.
    expect(deriveMachines([closable, leader], NOW, ready, {}, [], undefined, false).cards[0]?.openSwitch).toBeNull();
    expect(cardOf(closable, ready, [{ ...leader, capabilities: [] }])?.openSwitch).toBeNull();
    const closed = machine({ capabilities: [CAPABILITIES.close], status: closedStatus });
    expect(cardOf(closed, NO_LEADER)).toMatchObject({ closed: true, openSwitch: "off" });
    expect(cardOf(closed, ready, [{ ...leader, capabilities: [] }])).toMatchObject({ closed: true, openSwitch: "off" });
  });
});

describe("an account's Open for work switch", () => {
  const ready: SchedulerAvailability = { kind: "ready", deviceId: "dev-1", term: 1 };
  const accountOf = (holds: readonly PauseHold[] | null, scheduler: SchedulerAvailability = ready, relayOpen = true) =>
    deriveMachines([machine()], NOW, scheduler, {}, [], undefined, relayOpen, undefined, holds).accounts[0];

  test("offered only with the holds read, the relay open and a verified leader", () => {
    expect(accountOf([])).toMatchObject({ openSwitch: "on", hold: null });
    expect(accountOf(null)?.openSwitch).toBeNull();
    expect(accountOf([], NO_LEADER)?.openSwitch).toBeNull();
    expect(accountOf([], { kind: "unverified", deviceId: "dev-1", term: 1 })?.openSwitch).toBeNull();
    expect(accountOf([], ready, false)?.openSwitch).toBeNull();
  });

  test("off under the account's own hold, worded; another account's hold or the queue's leaves it on", () => {
    const closed = accountOf([{ account: ACCOUNT, until: "resume", at: NOW - 5 * 60_000 }]);
    expect(closed?.openSwitch).toBe("off");
    expect(plain(closed?.hold ?? [])).toBe("Closed to new work 5m ago. Running sessions keep going.");
    // Unknown holds still say why it is closed, with no switch to flip.
    expect(plain(accountOf([{ account: ACCOUNT, until: "resume", at: NOW }], NO_LEADER)?.hold ?? [])).toStartWith(
      "Closed to new work",
    );
    expect(
      accountOf([
        { until: "resume", at: NOW },
        { account: "org-2:other", until: "resume", at: NOW },
      ]),
    ).toMatchObject({ openSwitch: "on", hold: null });
  });

  test("a reset hold reads closed until its resumeAt, then lifted, as the leader judges it", () => {
    const reset = (resumeAt: number) => accountOf([{ account: ACCOUNT, until: "reset", at: NOW - 1000, resumeAt }]);
    const held = reset(NOW + 3 * 3_600_000);
    expect(held?.openSwitch).toBe("off");
    expect(plain(held?.hold ?? [])).toBe("Closed to new work until its quota resets (in 3h)");
    expect(reset(NOW - 1)).toMatchObject({ openSwitch: "on", hold: null });
  });
});

describe("the drain row and the close sheet", () => {
  const CL = NOW - 60_000;
  const closed = machine({
    capabilities: [CAPABILITIES.close],
    status: { at: S - 5, scan: 1, cl: CL },
  });
  const ready: SchedulerAvailability = { kind: "ready", deviceId: "lead", term: 1 };
  const task = (id: string, mode: "worktree" | "here" = "worktree"): Task => ({
    id,
    spec: { repo: "github.com/m/seance", mode, prompt: "x", title: id },
    state: "running",
    createdAt: 1,
    assignment: { deviceId: "dev-1", exclave: "default", clone: "seance" },
  });
  const pane = (taskId?: string): SessionEntry => ({
    window: "w",
    repo: "seance",
    path: "/x",
    ...(taskId === undefined ? {} : { taskId }),
  });
  const inputs = (fields: Partial<DrainInputs> = {}): DrainInputs => ({
    passes: true,
    tasks: [task("t1"), task("t2", "here")],
    sessions: { "dev-1": { sessions: [pane("t1"), pane("t2"), pane()] } },
    ...fields,
  });
  const draw = (drains: DrainInputs) => deriveMachines([closed], NOW, ready, {}, [], undefined, true, drains).cards[0];

  test("a closed machine's row says what is moving and lists what is stuck", () => {
    expect(draw(inputs())?.drain).toEqual({
      draining: true,
      summary: "moving 1 · 2 stuck",
      stuck: [
        { text: "t2: Can't move: runs in the clone", row: "t2" },
        { text: "w (window): Not a task: close it yourself", row: null },
      ],
    });
  });

  test("a session that is not a task is named as the owner's surfaces name it and links to its Work row (WS7)", () => {
    const labelled: SessionEntry = {
      ...pane(),
      id: "%7",
      tags: { "owner.label": { value: "notes", at: 1, scope: "conversation" } },
    };
    const selfNamed: SessionEntry = {
      ...pane(),
      id: "%8",
      tags: { "self.name": { value: "fixing ci", at: 1, scope: "process" } },
    };
    const sessions = { "dev-1": { sessions: [labelled, selfNamed] } };
    expect(draw(inputs({ tasks: [], sessions }))?.drain?.stuck).toEqual([
      { text: "notes: Not a task: close it yourself", row: "session:dev-1:%7" },
      { text: "fixing ci (self-named): Not a task: close it yourself", row: "session:dev-1:%8" },
    ]);
    // An older daemon sends no pane id: its window name can repeat and the row has no Close, so no link.
    const old = { "dev-1": { sessions: [pane(), pane()] } };
    expect(draw(inputs({ tasks: [], sessions: old }))?.drain?.stuck.map((l) => l.row)).toEqual([null, null]);
    // The row id is the one the Work screen gives the session's row.
    expect(sessionRowId("dev-1", labelled)).toBe("session:dev-1:%7");
  });

  test("no row without a drainPass leader, an unread queue, or a closed machine", () => {
    expect(draw(inputs({ passes: false }))?.drain).toBeNull();
    expect(draw(inputs({ tasks: null }))?.drain).toBeNull();
    const open = machine({ capabilities: [CAPABILITIES.close] });
    expect(deriveMachines([open], NOW, ready, {}, [], undefined, true, inputs()).cards[0]?.drain).toBeNull();
  });

  test("an unanswered sessions read reads as unknown, and an empty one as empty", () => {
    expect(draw(inputs({ tasks: [], sessions: { "dev-1": "unknown" } }))?.drain?.summary).toBe("sessions unknown");
    expect(draw(inputs({ tasks: [], sessions: { "dev-1": { sessions: [] } } }))?.drain?.summary).toBe("empty");
  });

  test("a sessions read not yet answered reads as reading, not as unreadable", () => {
    const open = machine({ capabilities: [CAPABILITIES.close] });
    expect(draw(inputs({ tasks: [], sessions: {} }))?.drain?.summary).toBe("reading sessions");
    expect(deriveCloseSheet(open, inputs({ tasks: [], sessions: {} }))).toEqual([
      "Closing mac stops new work landing on it.",
      "Reading what runs there…",
    ]);
    expect(deriveCloseSheet(open, inputs({ tasks: [], sessions: { "dev-1": "unknown" } }))[1]).toBe(
      "Its sessions could not be read.",
    );
    const lines = deriveCloseSheet(open, inputs({ sessions: { "dev-1": "unknown" } }));
    expect(lines).toContain("Its sessions could not be read.");
  });

  test("the close sheet keeps item 1's words without drainPass, and counts the passes with it", () => {
    const open = machine({ capabilities: [CAPABILITIES.close] });
    expect(deriveCloseSheet(open, inputs({ passes: false }))).toEqual([
      "Closing mac stops new work landing on it.",
      "Running work finishes where it is.",
    ]);
    expect(deriveCloseSheet(open, inputs())).toEqual([
      "Closing mac stops new work landing on it.",
      "1 running task will be passed to other machines in 10 minutes unless you reopen it.",
      "t2: Can't move: runs in the clone",
      "w (window): Not a task: close it yourself",
    ]);
    expect(deriveCloseSheet(open, inputs({ tasks: null }))[1]).toContain("10 minutes");
  });

  test("closing the verified leader ends with the leader note, whatever the drain reads; an unverified nominee or another leader gets none", () => {
    const open = machine({ capabilities: [CAPABILITIES.close] });
    const note = "mac runs the queue: while it is down, the queue stops unless another machine can take over.";
    const leads = { kind: "ready", deviceId: "dev-1", term: 4 } as const;
    expect(deriveCloseSheet(open, inputs({ passes: false }), leads)).toEqual([
      "Closing mac stops new work landing on it.",
      "Running work finishes where it is.",
      note,
    ]);
    expect(deriveCloseSheet(open, inputs(), leads).at(-1)).toBe(note);
    expect(deriveCloseSheet(open, inputs({ tasks: null }), leads).at(-1)).toBe(note);
    for (const scheduler of [
      { kind: "unverified", deviceId: "dev-1", term: 4 },
      { kind: "ready", deviceId: "dev-2", term: 4 },
      { kind: "none" },
    ] as const) {
      expect(deriveCloseSheet(open, inputs(), scheduler)).not.toContain(note);
    }
  });
});

describe("the close sheet for a drainAsk machine", () => {
  const asks = machine({ capabilities: [CAPABILITIES.close, CAPABILITIES.drainAsk] });
  const running = (id: string, extra: Partial<Task> = {}): Task => ({
    id,
    spec: { repo: "github.com/m/seance", mode: "worktree", prompt: "x", title: id },
    state: "running",
    createdAt: 1,
    assignment: { deviceId: "dev-1", exclave: "default", clone: "seance" },
    ...extra,
  });
  const pane = (taskId: string): SessionEntry => ({ window: "w", repo: "seance", path: "/x", taskId });
  const inputs = (tasks: Task[], passes = true): DrainInputs => ({
    passes,
    tasks,
    sessions: { "dev-1": { sessions: tasks.map((t) => pane(t.id)) } },
  });

  test("says the sessions are asked to pass themselves, and what is left is passed in 10 minutes only under drainPass", () => {
    expect(deriveCloseSheet(asks, inputs([running("t1")]))).toEqual([
      "Closing mac stops new work landing on it.",
      "1 running task will be asked to pass itself at its next pause (interrupted after 5 minutes); any left are passed to other machines in 10 minutes unless you reopen it.",
    ]);
    expect(deriveCloseSheet(asks, inputs([running("t1"), running("t2")]))[1]).toContain(
      "2 running tasks will be asked to pass themselves at their next pause",
    );
  });

  test("without a drainPass leader there are no counts, and no promise that anything is passed on", () => {
    expect(deriveCloseSheet(asks, inputs([running("t1")], false))).toEqual([
      "Closing mac stops new work landing on it.",
      "Its sessions are asked to pass themselves at their next pause (interrupted after 5 minutes).",
    ]);
    expect(deriveCloseSheet(asks, { passes: true, tasks: null, sessions: {} })[1]).toBe(
      "Its sessions are asked to pass themselves at their next pause (interrupted after 5 minutes); any left are passed to other machines 10 minutes after, unless you reopen it.",
    );
  });

  test("counts only an open question as waiting on you, singular and plural; a permission wait is not named", () => {
    const question = (id: string): Task => running(id, { state: "needs-input", inputReason: "question" });
    const permission = running("p", { state: "needs-input", inputReason: "permission" });
    expect(deriveCloseSheet(asks, inputs([question("q1"), permission]))).toContain(
      "1 waiting on you will have its question dismissed.",
    );
    expect(deriveCloseSheet(asks, inputs([question("q1"), question("q2")]))).toContain(
      "2 waiting on you will have their questions dismissed.",
    );
    expect(deriveCloseSheet(asks, inputs([permission])).some((line) => line.includes("waiting on you"))).toBe(false);
  });

  test("a machine without drainAsk keeps the old wording", () => {
    const old = machine({ capabilities: [CAPABILITIES.close] });
    expect(deriveCloseSheet(old, inputs([running("t1")]))[1]).toBe(
      "1 running task will be passed to other machines in 10 minutes unless you reopen it.",
    );
  });
});

describe("the soft close", () => {
  const SOFT = [CAPABILITIES.close, CAPABILITIES.softClose, CAPABILITIES.drainAsk];
  const leader = machine({
    deviceId: "lead",
    name: "lead",
    capabilities: [CAPABILITIES.drain, CAPABILITIES.drainPass, CAPABILITIES.softClose],
  });
  const ready: SchedulerAvailability = { kind: "ready", deviceId: "lead", term: 1 };
  const CL = NOW - 60_000;
  const running = (id: string, state: Task["state"] = "running"): Task => ({
    id,
    spec: { repo: "github.com/m/seance", mode: "worktree", prompt: "x", title: id },
    state,
    createdAt: 1,
    assignment: { deviceId: "dev-1", exclave: "default", clone: "seance" },
  });
  const pane = (taskId: string): SessionEntry => ({ window: "w", repo: "seance", path: "/x", taskId });
  const inputs = (tasks: Task[], idle: string[] = []): DrainInputs => ({
    passes: true,
    tasks,
    sessions: { "dev-1": { sessions: tasks.map((t) => pane(t.id)) } },
    idle,
  });
  const cardOf = (m: Machine, others: readonly Machine[] = [leader], drains?: DrainInputs) =>
    deriveMachines([m, ...others], NOW, ready, {}, [], undefined, true, drains).cards[0];

  test("Close is soft only where the machine and the verified leader both advertise softClose", () => {
    expect(cardOf(machine({ capabilities: SOFT }))?.softClose).toBe(true);
    expect(cardOf(machine({ capabilities: [CAPABILITIES.close] }))?.softClose).toBe(false);
    const oldLeader = { ...leader, capabilities: [CAPABILITIES.drain, CAPABILITIES.drainPass] };
    expect(cardOf(machine({ capabilities: SOFT }), [oldLeader])?.softClose).toBe(false);
    // A leader that only claims it, unverified, offers nothing soft.
    const unverified = deriveMachines([machine({ capabilities: SOFT }), leader], NOW, {
      kind: "unverified",
      deviceId: "lead",
      term: 1,
    }).cards[0];
    expect(unverified?.softClose).toBe(false);
  });

  test("the soft sheet leads with what Close leaves running, then the drain's lines under Close and drain", () => {
    const open = machine({ capabilities: SOFT });
    expect(deriveCloseSheet(open, inputs([running("t1")]), NO_LEADER, true)).toEqual([
      "Close stops new work on mac. Running tasks keep going until they finish or you drain the machine.",
      "Close and drain: 1 running task will be asked to pass itself at its next pause (interrupted after 5 minutes); any left are passed to other machines in 10 minutes unless you reopen it.",
    ]);
    const note = "mac runs the queue: while it is down, the queue stops unless another machine can take over.";
    const leads = { kind: "ready", deviceId: "dev-1", term: 4 } as const;
    expect(deriveCloseSheet(open, inputs([running("t1")]), leads, true).at(-1)).toBe(note);
  });

  test("a soft-closed machine's row says what still runs, and what is idle or waiting on you", () => {
    const soft = machine({ capabilities: SOFT, status: { at: S - 5, scan: 1, cl: CL } });
    const tasks = [running("t1"), running("t2"), running("t3", "needs-input")];
    expect(cardOf(soft, [leader], inputs(tasks, ["t2"]))?.drain).toEqual({
      draining: false,
      summary: "running 1 · 1 idle at its prompt · 1 waiting on you",
      stuck: [],
    });
    const draining = machine({ capabilities: SOFT, status: { at: S - 5, scan: 1, cl: CL, dr: CL } });
    expect(cardOf(draining, [leader], inputs(tasks, ["t2"]))?.drain).toMatchObject({
      draining: true,
      summary: "moving 3",
    });
  });

  test("Drain and Drain now on a soft close; Drain now alone while the ask's grace runs; none after it or while open", () => {
    const at = (status: Partial<MachineStatus>, caps: readonly string[] = SOFT) =>
      cardOf(machine({ capabilities: caps, status: { at: S - 5, scan: 1, ...status } }))?.drainActions;
    expect(at({ cl: CL })).toEqual(["drain", "now"]);
    expect(at({ cl: CL }, [CAPABILITIES.close, CAPABILITIES.softClose])).toEqual(["drain"]);
    expect(at({ cl: CL, dr: NOW - 299_000 })).toEqual(["now"]);
    expect(at({ cl: CL, dr: NOW - 300_000 })).toEqual([]);
    // A daemon without softClose drained from `cl`.
    expect(at({ cl: NOW - 60_000 }, [CAPABILITIES.close, CAPABILITIES.drainAsk])).toEqual(["now"]);
    expect(at({})).toEqual([]);
    // No close can be sent without a verified drain leader.
    const closed = machine({ capabilities: SOFT, status: { at: S - 5, scan: 1, cl: CL } });
    expect(deriveMachines([closed], NOW, NO_LEADER).cards[0]?.drainActions).toEqual([]);
  });

  test("the Drain sheet says what the drain will do with what still runs there", () => {
    const soft = machine({ capabilities: SOFT, status: { at: S - 5, scan: 1, cl: CL } });
    expect(deriveDrainSheet(soft, inputs([running("t1")]))).toEqual([
      "mac is closed. Draining it moves its running work off it.",
      "1 running task will be asked to pass itself at its next pause (interrupted after 5 minutes); any left are passed to other machines in 10 minutes unless you reopen it.",
    ]);
  });
});

describe("deriveMachines", () => {
  test("a daemon that predates exclaves still renders, marked as such", () => {
    const { exclaves: _, ...old } = machine();
    const [card] = deriveMachines([old], NOW, NO_LEADER).cards;
    expect(card?.name).toBe("mac");
    expect(card?.note).toContain("predates exclaves");
    expect(card?.signIns).toEqual([]);
  });

  test("load and disk render from the status alone, indexed sessions land on their exclave", () => {
    const status = { at: S - 10, scan: 1, cpu: 95, mem: 80, disk: 99, free: 10, sess: [2] };
    const [card] = deriveMachines([machine({ status })], NOW, NO_LEADER).cards;
    expect(card?.gauges.map((gauge) => [gauge.label, gauge.level])).toEqual([
      ["CPU", "err"],
      ["Memory", "warn"],
      ["Disk", "err"],
    ]);
    expect(card?.signIns[0]?.sessions).toBe(2);
    expect(card?.charts).toBe(true);
  });

  describe("exclave login", () => {
    const withAuth = (auth: Partial<MachineStatus>, caps: readonly string[] = [CAPABILITIES.authHealth]): Machine =>
      machine({
        capabilities: ["metrics", ...caps],
        exclaves: [exclave("default", ACCOUNT), exclave("work", "org-2:acct-bbbbbbbb-2222"), exclave("soon", ACCOUNT)],
        status: { at: S - 10, scan: 1, ...auth },
      });
    const rows = (m: Machine) =>
      deriveMachines([m], NOW, NO_LEADER).cards[0]?.signIns.map((row) =>
        row.auth === null ? null : { text: plain(row.auth.text), level: row.auth.level },
      );
    const at = (ms: number): number => Math.round((NOW + ms) / 1000);
    const HOUR = 3_600_000;

    test("a lapsed login reads as an error, an expiring one as a warning in days then hours, and ok says nothing", () => {
      expect(rows(withAuth({ ax: [0], ae: [[2, at(2 * 24 * HOUR + 60_000)]] }))).toEqual([
        { text: "needs /login", level: "err" },
        null,
        { text: "login expires in 2d", level: "warn" },
      ]);
      expect(rows(withAuth({ ae: [[1, at(5 * HOUR + 60_000)]] }))?.[1]).toEqual({
        text: "login expires in 5h",
        level: "warn",
      });
      // Under an hour is "1h", never "0h"; a time already past reads lapsed.
      expect(rows(withAuth({ ae: [[1, at(10 * 60_000)]] }))?.[1]?.text).toBe("login expires in 1h");
      expect(rows(withAuth({ ae: [[1, at(-5_000)]] }))?.[1]).toEqual({ text: "needs /login", level: "err" });
      expect(rows(withAuth({ ae: [[1, at(AUTH_EXPIRING_MS)]] }))?.[1]?.text).toBe("login expires in 3d");
      // The time keeps its instant, for the hover's timestamp.
      const expiring = deriveMachines([withAuth({ ae: [[1, at(5 * HOUR)]] })], NOW, NO_LEADER).cards[0]?.signIns[1];
      expect(expiring?.auth?.text).toEqual(["login expires ", { text: "in 5h", at: at(5 * HOUR) * 1000 }]);
    });

    test("unread, no capability, an asleep machine and a stale status say nothing, never a false ok or a false lapse", () => {
      expect(rows(withAuth({ au: [0, 1, 2] }))).toEqual([null, null, null]);
      expect(rows(withAuth({ ax: [0] }, []))).toEqual([null, null, null]);
      expect(rows({ ...withAuth({ ax: [0] }), connected: false })).toEqual([null, null, null]);
      expect(rows({ ...withAuth({ ax: [0] }), status: { at: S - 3600, scan: 1, ax: [0] } })).toEqual([
        null,
        null,
        null,
      ]);
      expect(rows(withAuth({}))).toEqual([null, null, null]);
    });
  });

  describe("exclave trait probes", () => {
    const probed = (status: Partial<MachineStatus>, connected = true): Machine =>
      machine({
        connected,
        exclaves: [
          { ...exclave("default", ACCOUNT), traits: ["atlas", "az"] },
          { ...exclave("work", "org-2:acct-bbbbbbbb-2222"), traits: ["az"] },
          exclave("plain", ACCOUNT),
        ],
        status: { at: S - 10, scan: 1, ...status },
      });
    const rows = (m: Machine) => deriveMachines([m], NOW, NO_LEADER).cards[0]?.signIns.map((row) => row.probes);

    test("a failing probe names its traits per exclave, singular or plural; unchecked and healthy say nothing", () => {
      expect(
        rows(
          probed({
            tf: [
              [0, 0],
              [0, 1],
              [1, 0],
            ],
            tu: [],
          }),
        ),
      ).toEqual([{ text: "atlas, az probes failing", level: "err" }, { text: "az probe failing", level: "err" }, null]);
      expect(rows(probed({ tu: [[0, 0]] }))).toEqual([null, null, null]);
      expect(rows(probed({}))).toEqual([null, null, null]);
    });

    test("an asleep machine and a stale status say nothing: the reading is not current", () => {
      expect(rows(probed({ tf: [[0, 0]] }, false))).toEqual([null, null, null]);
      expect(rows({ ...probed({}), status: { at: S - 3600, scan: 1, tf: [[0, 0]] } })).toEqual([null, null, null]);
    });
  });

  // The scheduler's floor is free space, not percent: a small LXC root can be out of routing at 80%.
  test("disk reads red under the scheduler's free-space floor whatever its percent, and is absent with no reading", () => {
    const gauges = (status: MachineStatus): [string, string][] =>
      (deriveMachines([machine({ status })], NOW, NO_LEADER).cards[0]?.gauges ?? []).map((gauge) => [
        gauge.label,
        gauge.level,
      ]);
    expect(gauges({ at: S - 10, scan: 1, cpu: 5, mem: 5, disk: 80, free: MIN_FREE_MIB - 1 })).toContainEqual([
      "Disk",
      "err",
    ]);
    expect(gauges({ at: S - 10, scan: 1, cpu: 5, mem: 5, disk: 80, free: MIN_FREE_MIB })).toContainEqual([
      "Disk",
      "warn",
    ]);
    // No statfs answer: no Disk gauge, rather than a 0% one.
    expect(gauges({ at: S - 10, scan: 1, cpu: 5, mem: 5 })).toEqual([
      ["CPU", "ok"],
      ["Memory", "ok"],
    ]);
  });

  // The status the relay kept when a Mac slept, or a beat from a socket the relay still lists
  // after a timed-out request marked it asleep: either read as CPU 85% beside "last seen 17m ago".
  test("an asleep card draws no pressure or sessions from its last status; its quota still counts, with its age", () => {
    const status = {
      at: S - 17 * 60,
      scan: 1,
      cpu: 85,
      mem: 39,
      sess: [2],
      quota: [{ x: 0, h: 7, s: "cache" as const, at: S - 18 * 60 }],
    };
    const { cards, accounts } = deriveMachines(
      [machine({ connected: false, lastSeen: NOW - 17 * 60_000, status })],
      NOW,
      NO_LEADER,
    );
    expect(plain(cards[0]?.meta ?? [])).toBe("asleep · last seen 17m ago");
    expect(cards[0]?.gauges).toEqual([]);
    expect(cards[0]?.signIns[0]?.sessions).toBeNull();
    expect(accounts[0]?.bars.map((bar) => bar.pct)).toEqual([7]);
    expect(plain(accounts[0]?.observed ?? [])).toEndWith("18m ago on mac, asleep");
    // A socket the relay still listed when it slept: lastSeen is the register's, days old; the beat is the sleep.
    const listed = deriveMachines(
      [machine({ connected: false, lastSeen: NOW - 3 * 86_400_000, status })],
      NOW,
      NO_LEADER,
    );
    expect(plain(listed.cards[0]?.meta ?? [])).toBe("asleep · last seen 17m ago");
  });

  test("an account across machines takes the newest observation; unsigned exclaves group nowhere", () => {
    const older = machine({
      deviceId: "a",
      name: "a",
      exclaves: [exclave("default", ACCOUNT), exclave("scratch", null)],
      status: { at: S, scan: 1, quota: [{ x: 0, h: 10, s: "cache", at: S - 600 }] },
    });
    const newer = machine({
      deviceId: "b",
      name: "b",
      exclaves: [exclave("work", ACCOUNT)],
      status: { at: S, scan: 1, quota: [{ x: 0, h: 50, s: "cache", at: S - 60 }] },
    });
    const { accounts } = deriveMachines([older, newer], NOW, NO_LEADER);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.title).toBe("default · work");
    expect(accounts[0]?.bars.map((bar) => bar.pct)).toEqual([50]);
    expect(plain(accounts[0]?.observed ?? [])).toContain("on b");
    expect(accounts[0]?.historyFrom).toBe("b");
  });

  test("a reading only the fleet quota record holds shows bars, observed on a machine no longer listed", () => {
    const unobserved = machine({ status: { at: S, scan: 1 } });
    const fleet = [{ accountId: ACCOUNT, observer: "retired", reading: { h: 40, s: "cache", at: S - 120 } }] as const;
    const { accounts } = deriveMachines([unobserved], NOW, NO_LEADER, {}, fleet);
    expect(accounts[0]?.bars.map((bar) => bar.pct)).toEqual([40]);
    expect(plain(accounts[0]?.observed ?? [])).toBe("cache · 2m ago on a machine no longer listed");
    expect(plain(deriveMachines([unobserved], NOW, NO_LEADER).accounts[0]?.observed ?? [])).toStartWith(
      "No quota seen yet",
    );
  });

  test("an account is named by the email any of its exclaves reports, else its short id", () => {
    const first = machine({
      deviceId: "a",
      name: "a",
      exclaves: [exclave("default", ACCOUNT), exclave("work", "org-2:acct-bbbbbbbb-2222")],
    });
    // An old daemon reports no email for the same account; the other machine's still names it.
    const old = machine({ deviceId: "b", name: "b", exclaves: [exclave("default", ACCOUNT)] });
    const named = machine({
      deviceId: "c",
      name: "c",
      exclaves: [{ ...exclave("default", ACCOUNT), email: "me@example.com" }],
    });
    const { cards, accounts } = deriveMachines([first, old, named], NOW, NO_LEADER);
    expect(accounts.map((account) => account.detail)).toEqual(["me@example.com · on a, b, c", "acct acct-bbb · on a"]);
    expect(cards[2]?.signIns[0]?.account).toBe("me@example.com");
    expect(cards[0]?.signIns[0]?.account).toBe("me@example.com");
  });

  test("an alias titles the card, its exclaves lead the meta line; the exclave row and display name take it too", () => {
    const named = machine({
      deviceId: "a",
      name: "a",
      exclaves: [
        { ...exclave("default", ACCOUNT), email: "me@example.com" },
        exclave("work", "org-2:acct-bbbbbbbb-2222"),
      ],
    });
    const aliases = { [ACCOUNT]: "personal", "org-2:acct-bbbbbbbb-2222": "client" };
    const { cards, accounts } = deriveMachines([named], NOW, NO_LEADER, aliases);
    expect(accounts.map((account) => [account.alias, account.title, account.detail])).toEqual([
      ["personal", "personal", "default · me@example.com · on a"],
      ["client", "client", "work · acct acct-bbb · on a"],
    ]);
    expect(accounts.map((account) => [account.members, account.plainName])).toEqual([
      ["default", "me@example.com"],
      ["work", "acct acct-bbb"],
    ]);
    expect(cards[0]?.signIns.map((row) => row.account)).toEqual(["personal", "client"]);
    // The row is named as the account cards title it, not by its exclave.
    expect(cards[0]?.signIns.map((row) => row.name)).toEqual(["personal", "client"]);
    expect(accountDisplayName(knownAccounts([named]), ACCOUNT, aliases)).toBe("personal");
    expect(
      accountDisplayName(knownAccounts([named]), "org-3:unseen-account", { "org-3:unseen-account": "ghost" }),
    ).toBe("ghost");

    const cleared = deriveMachines([named], NOW, NO_LEADER, {});
    expect(cleared.accounts.map((account) => [account.alias, account.title, account.detail])).toEqual([
      [null, "default", "me@example.com · on a"],
      [null, "work", "acct acct-bbb · on a"],
    ]);
    expect(accountDisplayName(knownAccounts([named]), ACCOUNT)).toBe("me@example.com");
    expect(accountDisplayName(knownAccounts([named]), "org-2:acct-bbbbbbbb-2222")).toBe("acct acct-bbb");
  });

  test("two accounts under one alias are told apart by their exclave ids in the title", () => {
    const both = machine({
      deviceId: "a",
      name: "a",
      exclaves: [exclave("default", ACCOUNT), exclave("work", "org-2:acct-bbbbbbbb-2222")],
    });
    const same = { [ACCOUNT]: "Martin", "org-2:acct-bbbbbbbb-2222": "Martin" };
    expect(deriveMachines([both], NOW, NO_LEADER, same).accounts.map((account) => account.title)).toEqual([
      "Martin (default)",
      "Martin (work)",
    ]);
    const one = { [ACCOUNT]: "Martin", "org-2:acct-bbbbbbbb-2222": "Other" };
    expect(deriveMachines([both], NOW, NO_LEADER, one).accounts.map((account) => account.title)).toEqual([
      "Martin",
      "Other",
    ]);
  });

  test("same-named accounts on the same exclave id on different machines still read apart", () => {
    const first = machine({ deviceId: "a", name: "a", exclaves: [exclave("default", ACCOUNT)] });
    const second = machine({ deviceId: "b", name: "b", exclaves: [exclave("default", "org-2:acct-bbbbbbbb-2222")] });
    const same = { [ACCOUNT]: "Martin", "org-2:acct-bbbbbbbb-2222": "Martin" };
    expect(deriveMachines([first, second], NOW, NO_LEADER, same).accounts.map((account) => account.title)).toEqual([
      "Martin (default on a)",
      "Martin (default on b)",
    ]);
    const clash = { [ACCOUNT]: "default" };
    const titles = deriveMachines([first, second], NOW, NO_LEADER, clash).accounts.map((account) => account.title);
    expect(new Set(titles).size).toBe(2);
  });

  test("one email on two orgs reads with each org on the card, the exclave row and a hold; an alias still leads", () => {
    const personal = "1a2b3c4d-personal:acct-same";
    const team = "9f8e7d6c-team:acct-same";
    const both = machine({
      deviceId: "a",
      name: "a",
      exclaves: [
        { ...exclave("default", personal), email: "me@example.com" },
        { ...exclave("work", team), email: "me@example.com" },
      ],
    });
    const { cards, accounts } = deriveMachines([both], NOW, NO_LEADER);
    expect(accounts.map((account) => account.detail)).toEqual([
      "me@example.com (org 1a2b3c4d) · on a",
      "me@example.com (org 9f8e7d6c) · on a",
    ]);
    expect(cards[0]?.signIns.map((row) => row.account)).toEqual([
      "me@example.com (org 1a2b3c4d)",
      "me@example.com (org 9f8e7d6c)",
    ]);
    expect(accountDisplayName(knownAccounts([both]), team)).toBe("me@example.com (org 9f8e7d6c)");
    expect(accountDisplayName(knownAccounts([both]), team, { [team]: "work" })).toBe("work");

    // The tag stays with the email: an alias title never carries one, and its unaliased twin keeps its own.
    const aliased = deriveMachines([both], NOW, NO_LEADER, { [team]: "work" }).accounts;
    expect(aliased.map((account) => [account.title, account.detail])).toEqual([
      ["default", "me@example.com (org 1a2b3c4d) · on a"],
      ["work", "work · me@example.com (org 9f8e7d6c) · on a"],
    ]);
  });

  test("one account has one label on every machine, whether or not that machine reports its email", () => {
    const personal = "1a2b3c4d-personal:acct-same";
    const team = "9f8e7d6c-team:acct-same";
    const withEmail = machine({
      deviceId: "a",
      name: "a",
      exclaves: [
        { ...exclave("default", personal), email: "me@example.com" },
        { ...exclave("work", team), email: "me@example.com" },
      ],
    });
    const old = machine({ deviceId: "b", name: "b", exclaves: [exclave("default", personal)] });
    const { cards } = deriveMachines([withEmail, old], NOW, NO_LEADER);
    expect(cards[1]?.signIns[0]?.account).toBe("me@example.com (org 1a2b3c4d)");
    expect(cards[0]?.signIns[0]?.account).toBe(cards[1]?.signIns[0]?.account);

    // A short-id twin: one account's emailless row must not collide with another account's short id.
    const bare = machine({
      deviceId: "c",
      name: "c",
      exclaves: [exclave("default", "org-x:acct-abcdefgh1"), exclave("work", "org-y:acct-abcdefgh2")],
    });
    const named = machine({
      deviceId: "d",
      name: "d",
      exclaves: [{ ...exclave("default", "org-x:acct-abcdefgh1"), email: "x@example.com" }],
    });
    const labels = deriveMachines([bare, named], NOW, NO_LEADER).cards.map((card) =>
      card.signIns.map((row) => row.account),
    );
    expect(labels).toEqual([["x@example.com", "acct acct-abc"], ["x@example.com"]]);
  });

  test("an account id that names an inherited property is no alias", () => {
    const odd = machine({ exclaves: [exclave("default", "constructor")] });
    expect(deriveMachines([odd], NOW, NO_LEADER, {}).accounts[0]?.alias).toBeNull();
    expect(accountDisplayName(knownAccounts([odd]), "toString", {})).toBe("acct toString");
  });

  test("a window past its reset reads empty, however full the reading was", () => {
    const quota = [
      {
        x: 0,
        s: "cache" as const,
        at: S - 5 * 3600,
        h: 92,
        hr: S - 60,
        d: 43,
        dr: S + 5 * 86_400,
        w: [{ m: "Fable", p: 27, r: S - 1 }],
      },
    ];
    const [account] = deriveMachines([machine({ status: { at: S, scan: 1, quota } })], NOW, NO_LEADER).accounts;
    expect(
      account?.bars.map((bar) => [bar.label, bar.pct, bar.level, bar.note === null ? null : plain(bar.note)]),
    ).toEqual([
      ["5h", 0, "ok", "reset now"],
      ["7d", 43, "ok", "resets in 5d"],
      ["7d Fable", 0, "ok", "reset now"],
    ]);
    // "now" carries the reset's own instant, for the hover, not the reading's.
    expect(account?.bars[0]?.note).toEqual(["reset ", { text: "now", at: (S - 60) * 1000 }]);
  });

  test("credits show only while a window is full, a past reset not counting; spent of cap in whole units", () => {
    type Window = { h?: number; hr?: number; w?: { m: string; p: number }[]; cu?: number; at?: number };
    const labels = (window: Window): string[] => {
      const quota = [{ x: 0, s: "cache" as const, at: S - 60, d: 40, c: 84, cu: 4177, cl: 5000, ...window }];
      const [account] = deriveMachines([machine({ status: { at: S, scan: 1, quota } })], NOW, NO_LEADER).accounts;
      return (
        account?.bars.map((bar) =>
          [bar.label, `${bar.pct}%`, bar.note === null ? "" : plain(bar.note)].join(" ").trim(),
        ) ?? []
      );
    };
    expect(labels({ h: 99 })).toEqual(["5h 99%", "7d 40%"]);
    expect(labels({ h: 100 })).toEqual(["5h 100%", "7d 40%", "Credits 84% $42 of $50"]);
    expect(labels({ h: 100, hr: S - 1 })).toEqual(["5h 0% reset now", "7d 40%"]);
    expect(labels({ w: [{ m: "Fable", p: 100 }] })).toEqual(["7d 40%", "7d Fable 100%", "Credits 84% $42 of $50"]);
    // A daemon that predates the amounts sends `c` alone: the note is empty.
    const bare = labels({ h: 100, cu: undefined });
    expect(bare.at(-1)).toBe("Credits 84%");
    // Credits reset at 00:00 UTC on the 1st: last month's figure shows no bar.
    expect(labels({ h: 100, at: Date.UTC(2027, 0, 1) / 1000 - 1 })).toEqual(["5h 100%", "7d 40%"]);
  });

  test("the credits bar is never green: yellow below the red threshold", () => {
    const level = (c: number): string | undefined => {
      const quota = [{ x: 0, s: "cache" as const, at: S - 60, h: 100, c }];
      const [account] = deriveMachines([machine({ status: { at: S, scan: 1, quota } })], NOW, NO_LEADER).accounts;
      return account?.bars.find((bar) => bar.label === "Credits")?.level;
    };
    expect([level(0), level(74), level(75), level(89), level(90)]).toEqual(["warn", "warn", "warn", "warn", "err"]);
  });

  // The newest observer is asleep, or predates `metrics`: any online host still
  // has some history, and with none the card offers no chart at all.
  test("an account's history comes from another online host when the newest can't serve it", () => {
    const quota = (
      at: number,
    ): { at: number; scan: number; quota: { x: number; h: number; s: "cache"; at: number }[] } => ({
      at: S,
      scan: 1,
      quota: [{ x: 0, h: 10, s: "cache", at }],
    });
    const serving = machine({ deviceId: "a", status: quota(S - 600) });
    const old = machine({ deviceId: "b", capabilities: [], status: quota(S - 60) });
    expect(deriveMachines([serving, old], NOW, NO_LEADER).accounts[0]?.historyFrom).toBe("a");

    const asleep = machine({ deviceId: "a", connected: false });
    expect(deriveMachines([asleep, old], NOW, NO_LEADER).accounts[0]?.historyFrom).toBeNull();
  });

  // DESIGN.md, Archivist, A35, A36d, A36f: with no archivist nothing changes; with one, an asleep
  // machine and a host-less account gain a chart, and the picker gains 90d and 1y.
  test("the archive adds charts and long ranges only while it serves them", () => {
    const fleet = [machine({ deviceId: "a" }), machine({ deviceId: "z", connected: false })];
    const charts = (view: ReturnType<typeof deriveMachines>): unknown => ({
      machines: view.cards.map((card) => card.charts),
      account: view.accounts.map((account) => [account.historyFrom, account.charts]),
      ranges: view.ranges,
    });

    expect(charts(deriveMachines(fleet, NOW, NO_LEADER))).toEqual({
      machines: [true, false],
      account: [["a", true]],
      ranges: { machine: ["6h", "24h", "30d"], account: ["6h", "24h", "30d"] },
    });
    expect(charts(deriveMachines(fleet, NOW, NO_LEADER, {}, [], { machine: true, account: true }))).toEqual({
      machines: [true, true],
      account: [["a", true]],
      ranges: { machine: ["6h", "24h", "30d", "90d", "1y"], account: ["6h", "24h", "30d", "90d", "1y"] },
    });

    // Every host asleep: only the archive can chart the account, and only with the key its series are filed under.
    const asleep = [machine({ deviceId: "z", connected: false })];
    expect(charts(deriveMachines(asleep, NOW, NO_LEADER, {}, [], { machine: true, account: false }))).toEqual({
      machines: [true],
      account: [[null, false]],
      ranges: { machine: ["6h", "24h", "30d", "90d", "1y"], account: ["6h", "24h", "30d"] },
    });
    expect(deriveMachines(asleep, NOW, NO_LEADER, {}, [], { machine: true, account: true }).accounts[0]?.charts).toBe(
      true,
    );
  });

  test("the archive charts a machine only while the archivist is connected, an account only with the account key", () => {
    const entry = (connected: boolean): ArchivistEntry => ({
      deviceId: "arch",
      name: "archive",
      platform: "linux",
      connected,
      lastSeen: 1,
    });
    expect(archiveCharts(null, true)).toEqual({ machine: false, account: false });
    expect(archiveCharts(entry(false), true)).toEqual({ machine: false, account: false });
    expect(archiveCharts(entry(true), false)).toEqual({ machine: true, account: false });
    expect(archiveCharts(entry(true), true)).toEqual({ machine: true, account: true });
  });

  // An unverified nominee is never drawn as the leader (DESIGN.md, Leadership).
  test("the leader is named and badged only once verified; an unverified nominee is named as such", () => {
    const fleet = [machine({ deviceId: "a", name: "mac" }), machine({ deviceId: "b", name: "box" })];
    const ready = deriveMachines(fleet, NOW, { kind: "ready", deviceId: "b", term: 4 });
    expect(ready.scheduler).toBe("scheduler on box · term 4");
    expect(ready.cards.map((card) => card.role)).toEqual([null, "leader"]);

    const unverified = deriveMachines(fleet, NOW, { kind: "unverified", deviceId: "b", term: 4 });
    expect(unverified.scheduler).toBe("scheduler box unverified");
    expect(unverified.cards.map((card) => card.role)).toEqual([null, "unverified"]);
    // Its entry did not open: only the id can say which seed it is.
    const unlisted = deriveMachines(fleet, NOW, { kind: "unverified", deviceId: "zzzzzzzzzzzz", term: 4 });
    expect(unlisted.scheduler).toBe("scheduler device zzzzzzzz unverified");
    expect(unlisted.cards.map((card) => card.role)).toEqual([null, null]);

    const none = deriveMachines(fleet, NOW, NO_LEADER);
    expect(none.scheduler).toBe("no scheduler");
    expect(none.cards.map((card) => card.role)).toEqual([null, null]);
  });

  test("a card shows the build its daemon runs, and a note only when its last update attempt was a skip or a failure", () => {
    const source = { sha: "0123456789abcdef0123456789abcdef01234567", commitTs: NOW - 3 * 86_400_000, branch: "main" };
    const behind = machine({ source, lastUpdate: { at: NOW - 2 * 3_600_000, outcome: "skipped_dirty" } });
    const [card] = deriveMachines([behind], NOW, NO_LEADER).cards;
    expect(plain(card?.build ?? [])).toBe("0123456789ab · committed 3d ago · main");
    expect(plain(card?.updateNote ?? [])).toBe(
      "Last update attempt 2h ago: skipped, working tree had uncommitted changes.",
    );

    const detached = machine({ source: { ...source, branch: null }, lastUpdate: { at: NOW, outcome: "ok" } });
    const [fine] = deriveMachines([detached], NOW, NO_LEADER).cards;
    expect(plain(fine?.build ?? [])).toEndWith("· detached");
    expect(fine?.updateNote).toBeNull();

    const [old] = deriveMachines([machine()], NOW, NO_LEADER).cards;
    expect(old?.build).toBeNull();
    expect(old?.updateNote).toBeNull();
  });
});

describe("an agent login", () => {
  const CODEX = "codex:acc-1111:user-2222";
  const login = (overrides: Partial<AgentLogin> = {}): AgentLogin => ({
    agent: "codex",
    accountId: CODEX,
    email: "me@example.com",
    plan: "team",
    workspace: "PengeFix",
    authOk: true,
    version: "0.170.0",
    ...overrides,
  });
  const withLogin = (overrides: Partial<Machine> = {}, entry: AgentLogin = login()): Machine =>
    machine({ logins: [entry], ...overrides });
  const ready: SchedulerAvailability = { kind: "ready", deviceId: "dev-1", term: 1 };

  test("its account is the Claude card bar its agent: titled by what signs in, its email and machines under it, its windows from lq", () => {
    const a = withLogin({
      deviceId: "a",
      name: "a",
      status: { at: S, scan: 1, lq: [{ x: 0, h: 20, d: 30, hr: S + 3600, s: "cache", at: S - 600 }] },
    });
    const b = withLogin({
      deviceId: "b",
      name: "b",
      status: { at: S, scan: 1, lq: [{ x: 0, h: 45, d: 31, s: "cache", at: S - 60 }] },
    });
    const { accounts } = deriveMachines([a, b], NOW, NO_LEADER);
    const codex = accounts.find((account) => account.accountId === CODEX);
    expect(codex).toMatchObject({
      title: "Codex",
      members: "Codex",
      agent: { kind: "codex", name: "Codex" },
      detail: "me@example.com · on a, b",
      historyFrom: "b",
    });
    expect(codex?.bars.map((bar) => [bar.label, bar.pct])).toEqual([
      ["5h", 45],
      ["7d", 31],
    ]);
    expect(plain(codex?.observed ?? [])).toBe("cache · 1m ago on b");
    // The Claude card beside it is unchanged bar its own mark.
    expect(accounts.find((account) => account.accountId === ACCOUNT)).toMatchObject({
      title: "default",
      agent: { kind: "claude", name: "Claude" },
    });
  });

  test("no reading yet says the machine has not read the login; a signed-out or unidentified login has no card", () => {
    expect(
      plain(
        deriveMachines([withLogin()], NOW, NO_LEADER).accounts.find((a) => a.agent.kind === "codex")?.observed ?? [],
      ),
    ).toBe("No quota seen yet. It shows once its machine has reported.");
    for (const entry of [login({ accountId: null, authOk: false }), login({ accountId: null })]) {
      expect(deriveMachines([withLogin({}, entry)], NOW, NO_LEADER).accounts.map((a) => a.accountId)).toEqual([
        ACCOUNT,
      ]);
    }
  });

  test("credits are a bar only while a window is full, as Claude's, and never an amount: available, a share, or spent", () => {
    const barsOf = (c: number | undefined, h = 100) => {
      const lq = [{ x: 0, h, s: "cache" as const, at: S - 60, ...(c === undefined ? {} : { c }) }];
      const m = withLogin({ status: { at: S, scan: 1, lq } }, login({ credits: true }));
      const card = deriveMachines([m], NOW, NO_LEADER).accounts.find((a) => a.agent.kind === "codex");
      return card?.bars.map((bar) => [bar.label, bar.pct, bar.level, bar.note]);
    };
    const credits = (c: number) => barsOf(c)?.[1];
    expect(credits(0)).toEqual(["Credits", 0, "warn", ["available"]]);
    expect(credits(40)).toEqual(["Credits", 40, "warn", ["member limit"]]);
    expect(credits(95)).toEqual(["Credits", 95, "err", ["member limit"]]);
    expect(credits(100)).toEqual(["Credits", 100, "err", ["spent"]]);
    // No full window, or no `c`: the windows alone.
    expect(barsOf(40, 60)?.map(([label]) => label)).toEqual(["5h"]);
    expect(barsOf(undefined)?.map(([label]) => label)).toEqual(["5h"]);
  });

  test("an alias titles it and the agent leads the meta line, as for a Claude account", () => {
    const { accounts, cards } = deriveMachines([withLogin()], NOW, NO_LEADER, { [CODEX]: "chatgpt" });
    expect(accounts.find((a) => a.accountId === CODEX)).toMatchObject({
      title: "chatgpt",
      alias: "chatgpt",
      plainName: "me@example.com",
      detail: "Codex · me@example.com · on mac",
    });
    expect(cards[0]?.signIns.find((row) => row.agent.kind === "codex")?.account).toBe("chatgpt");
  });

  test("titled as a Claude account is: two logins differ by machine; a Claude twin is no twin, two logins of one email are", () => {
    const claude = { ...exclave("default", ACCOUNT), email: "me@example.com" };
    const plus = login({ accountId: "codex:acc-3333:user-2222", workspace: undefined, plan: "plus" });
    const { accounts } = deriveMachines(
      [withLogin({ deviceId: "a", name: "a", exclaves: [claude] }), withLogin({ deviceId: "b", name: "b" }, plus)],
      NOW,
      NO_LEADER,
    );
    expect(accounts.map((account) => [account.title, account.agent.kind])).toEqual([
      ["default", "claude"],
      ["Codex on a", "codex"],
      ["Codex on b", "codex"],
    ]);
    // The plain name, every client's label: the logo tells kinds apart, so only the two logins take an org tag.
    expect(accounts.map((account) => account.plainName)).toEqual([
      "me@example.com",
      "me@example.com (org acc-1111)",
      "me@example.com (org acc-3333)",
    ]);
  });

  test("its Open for work switch is the account hold, as for a Claude account", () => {
    const accountOf = (holds: readonly PauseHold[]) =>
      deriveMachines([withLogin()], NOW, ready, {}, [], undefined, true, undefined, holds).accounts.find(
        (a) => a.accountId === CODEX,
      );
    expect(accountOf([])?.openSwitch).toBe("on");
    const closed = accountOf([{ account: CODEX, until: "resume", at: NOW - 60_000 }]);
    expect(closed?.openSwitch).toBe("off");
    expect(plain(closed?.hold ?? [])).toBe("Closed to new work 1m ago. Running sessions keep going.");
  });

  describe("the Machines card's row", () => {
    const rowOf = (status: Partial<MachineStatus>, entry: AgentLogin = login(), connected = true) =>
      deriveMachines(
        [withLogin({ connected, status: { at: S - 10, scan: 1, ...status } }, entry)],
        NOW,
        NO_LEADER,
      ).cards[0]?.signIns.find((row) => row.agent.kind === "codex");

    test("a login is a sign-in row like an exclave's, after them, told apart by its agent alone", () => {
      expect(rowOf({})).toEqual({
        id: "Codex",
        agent: { kind: "codex", name: "Codex" },
        account: "me@example.com",
        name: "me@example.com",
        sessions: null,
        auth: null,
        probes: null,
      });
      expect(deriveMachines([withLogin()], NOW, NO_LEADER).cards[0]?.signIns.map((row) => row.agent.kind)).toEqual([
        "claude",
        "codex",
      ]);
      expect(rowOf({ lu: [0] })?.auth).toBeNull();
    });

    test("expired, signed out, unidentified and blocked each say so, with the verb that fixes a sign-in", () => {
      expect(rowOf({ lx: [0] })?.auth).toEqual({ text: ["expired: run seance codex login"], level: "err" });
      expect(rowOf({}, login({ accountId: null, authOk: false }))).toMatchObject({
        account: "not signed in",
        name: "Codex",
        auth: { text: ["run seance codex login"], level: "warn" },
      });
      expect(rowOf({}, login({ accountId: null, authOk: false, ownerHome: true }))?.auth).toEqual({
        text: ["signed in to codex, not to Séance's home: run seance codex login"],
        level: "warn",
      });
      expect(rowOf({}, login({ accountId: null }))).toMatchObject({
        account: "signed in",
        auth: { text: ["account not identified"], level: "warn" },
      });
      expect(rowOf({ lb: [0] })?.auth).toEqual({ text: ["included usage blocked"], level: "err" });
    });

    test("an asleep machine's login says nothing, as its exclaves do", () => {
      expect(rowOf({ lx: [0] }, login(), false)?.auth).toBeNull();
    });
  });
});

function series(metric: string, points: [number, number][], labels: Record<string, string> = {}): MetricsSeries {
  return { metric, labels, points };
}

describe("chartLines", () => {
  const window = { from: 0, to: 300, step: 30 };
  const size = { width: 300, height: 100 };

  test("a gauge breaks at one missed tick and drops points outside the window", () => {
    const [line] = chartLines(
      [
        series(METRIC_NAMES.cpu, [
          [-30, 1],
          [0, 0],
          [30, 50],
          [90, 100],
          [330, 1],
        ]),
      ],
      window,
      size,
    );
    // 90 is a run of one, so it is drawn as a dot; the gap before it is bridged apart, dotted.
    expect([line?.d, line?.gaps]).toEqual(["M0 100L30 50M90 0h0", "M30 50L90 0"]);
  });

  // What a Mac in clamshell sleep leaves: one tick per dark wake, each alone.
  test("lone points between gaps are dots, each gap bridged once", () => {
    const [line] = chartLines(
      [
        series(METRIC_NAMES.cpu, [
          [0, 50],
          [120, 50],
          [240, 0],
          [270, 0],
        ]),
      ],
      window,
      size,
    );
    expect(line?.d).toBe("M0 50h0M120 50h0M240 100L270 100");
    expect(line?.gaps).toBe("M0 50L120 50M120 50L240 100");
  });

  test("a quota series holds its level between observations, across any gap", () => {
    const [line] = chartLines(
      [
        series(METRIC_NAMES.h, [
          [0, 0],
          [240, 50],
        ]),
      ],
      window,
      size,
    );
    expect([line?.d, line?.gaps]).toEqual(["M0 100H240V50", ""]);
  });
});

describe("offlineSpans", () => {
  const window = { from: 0, to: 300, step: 30 };

  test("shades a break no gauge measured inside, between the points either side of it", () => {
    const spans = offlineSpans(
      [
        series(METRIC_NAMES.cpu, [
          [0, 1],
          [30, 1],
          [150, 1],
          [180, 1],
          [270, 1],
        ]),
        // Memory caught a tick cpu missed: no band there, and the 30–150 band narrows to 60–150.
        series(METRIC_NAMES.mem, [
          [60, 1],
          [210, 1],
          [240, 1],
        ]),
      ],
      window,
      300,
    );
    expect(spans).toEqual([{ x: 60, width: 90 }]);
  });

  test("no band before the first point, after the last, outside the window or from a quota series", () => {
    expect(
      offlineSpans(
        [
          series(METRIC_NAMES.cpu, [
            [-300, 1],
            [120, 1],
            [150, 1],
            [600, 1],
          ]),
          series(METRIC_NAMES.h, [
            [0, 1],
            [300, 1],
          ]),
        ],
        window,
        300,
      ),
    ).toEqual([]);
  });
});

describe("accountSeries", () => {
  // A machine with two exclaves signed in as one account reports the same
  // windows twice; the chart draws each window once, labelled by window alone.
  test("keeps one account's quota windows, folded across exclaves", () => {
    const other = "org-1:acct-bbbbbbbb-2222";
    const folded = accountSeries(
      [
        series(METRIC_NAMES.cpu, [[0, 50]], { account: ACCOUNT }),
        series(
          METRIC_NAMES.h,
          [
            [0, 10],
            [60, 20],
          ],
          { exclave: "default", account: ACCOUNT },
        ),
        series(
          METRIC_NAMES.h,
          [
            [30, 15],
            [60, 25],
          ],
          { exclave: "work", account: ACCOUNT },
        ),
        series(METRIC_NAMES.w, [[0, 70]], { exclave: "default", account: ACCOUNT, model: "Fable" }),
        series(METRIC_NAMES.h, [[0, 99]], { exclave: "home", account: other }),
      ],
      ACCOUNT,
    );
    expect(folded).toEqual([
      {
        metric: METRIC_NAMES.h,
        labels: {},
        points: [
          [0, 10],
          [30, 15],
          [60, 25],
        ],
      },
      { metric: METRIC_NAMES.w, labels: { model: "Fable" }, points: [[0, 70]] },
    ]);
    expect(
      chartLines(folded, { from: 0, to: 60, step: 30 }, { width: 60, height: 100 }).map((line) => line.label),
    ).toEqual(["5h", "7d Fable"]);
  });
});

describe("deriveArchivist", () => {
  const source = { sha: "a".repeat(40), commitTs: NOW - 2 * 3_600_000, branch: "main" };
  const entry: ArchivistEntry = {
    deviceId: "arch-1",
    name: "archive",
    platform: "linux",
    connected: true,
    lastSeen: NOW - 3 * 3_600_000,
    source,
  };
  // Noon UTC: the same calendar day in every zone.
  const since = Date.UTC(2026, 10, 12, 12);
  const reply: ArchiveStatusResponse = {
    ok: true,
    onlineSince: NOW - 1000,
    lastIngest: { store: NOW - 12_000 - 100_000, registry: NOW - 12_000, status: null, pull: null },
    tasks: { rows: 1284, oldest: since },
    samples: { rows: 18_400_000, oldest: since },
    events: { rows: 52, oldest: since },
    database: { archiveBytes: 100_000_000, metricsBytes: 2_000_000_000 },
    countedAt: NOW,
  };
  const held = { deviceId: "arch-1", reply };

  test("no archivist, no card", () => {
    expect(deriveArchivist(null, held, NOW)).toBeNull();
  });

  test("online with a reply: last ingest, the build line, four rows and the history note", () => {
    const card = deriveArchivist(entry, held, NOW);
    expect(card).toMatchObject({
      name: "Archivist",
      online: true,
      meta: ["linux · last ingest ", expect.objectContaining({ text: "just now" })],
      note: null,
      warnings: [],
    });
    expect(plain(card?.build ?? [])).toBe(`${"a".repeat(12)} · committed 2h ago · main`);
    expect(card?.rows).toEqual([
      { label: "Tasks", detail: "since 12 Nov 2026", value: "1,284", unit: "rows" },
      { label: "Samples", detail: "since 12 Nov 2026", value: "18.4M", unit: "rows" },
      { label: "Events", detail: "since 12 Nov 2026", value: "52", unit: "rows" },
      { label: "Database", detail: "archive + metrics", value: "2.1", unit: "GB" },
    ]);
  });

  test("last ingest is the newest of the sources, aged", () => {
    const older = {
      deviceId: "arch-1",
      reply: { ...reply, lastIngest: { store: NOW - 5 * 60_000, registry: null, status: null, pull: null } },
    };
    expect(plain(deriveArchivist(entry, older, NOW)?.meta ?? [])).toBe("linux · last ingest 5m ago");
  });

  test("online without a reply, or with one for another device, has the platform and no rows", () => {
    expect(deriveArchivist(entry, null, NOW)).toMatchObject({ meta: ["linux"], rows: [] });
    expect(deriveArchivist(entry, { deviceId: "arch-2", reply }, NOW)).toMatchObject({ meta: ["linux"], rows: [] });
  });

  test("a reply with no ingest yet reads as the platform alone", () => {
    const fresh = { ...reply, lastIngest: { store: null, registry: null, status: null, pull: null } };
    expect(deriveArchivist(entry, { deviceId: "arch-1", reply: fresh }, NOW)?.meta).toEqual(["linux"]);
  });

  test("offline: last seen, no rows even with counts held, and the offline note", () => {
    const card = deriveArchivist({ ...entry, connected: false }, held, NOW);
    expect(card).toMatchObject({
      online: false,
      meta: ["offline · last seen ", expect.objectContaining({ text: "3h ago" })],
      rows: [],
      note: "While it is offline, 90-day and 1-year charts, merged account charts, asleep machines' history and older tasks are hidden until it is back.",
      warnings: [],
    });
    expect(card?.build).not.toBeNull();
  });

  describe("warnings", () => {
    const HOUR = 3_600_000;
    const warned = (over: Partial<ArchiveStatusResponse>, connected = true): readonly string[] | undefined =>
      deriveArchivist({ ...entry, connected }, { deviceId: "arch-1", reply: { ...reply, ...over } }, NOW)?.warnings;
    const fresh = { store: NOW - 5 * 60_000, registry: NOW, status: NOW, pull: null };

    test("a store read older than an hour warns, however fresh the other sources; the meta line is unchanged", () => {
      const lastIngest = { ...fresh, store: NOW - 3 * HOUR };
      expect(warned({ lastIngest })).toEqual([
        "Last task read from the relay store 3h ago. The archivist's journal says why.",
      ]);
      const card = deriveArchivist(entry, { deviceId: "arch-1", reply: { ...reply, lastIngest } }, NOW);
      expect(plain(card?.meta ?? [])).toBe("linux · last ingest just now");
    });

    test("no store read an hour after coming online warns; within the hour, or with no onlineSince, it does not", () => {
      const lastIngest = { ...fresh, store: null };
      expect(warned({ lastIngest, onlineSince: NOW - 2 * HOUR })).toEqual([
        "No task read from the relay store since it came online 2h ago. The archivist's journal says why.",
      ]);
      expect(warned({ lastIngest, onlineSince: NOW - 10 * 60_000 })).toEqual([]);
      expect(warned({ lastIngest, onlineSince: null })).toEqual([]);
    });

    test("refused tasks warn, worded for one or many, scoped to this run", () => {
      expect(warned({ lastIngest: fresh, refused: { tasks: 1, since: NOW - 3 * HOUR } })).toEqual([
        "1 finished task could not be archived; the first was refused 3h ago, since the archivist last started. The archivist's journal says why.",
      ]);
      expect(warned({ lastIngest: fresh, refused: { tasks: 2, since: null } })).toEqual([
        "2 finished tasks could not be archived, since the archivist last started. The archivist's journal says why.",
      ]);
      expect(warned({ lastIngest: fresh, refused: { tasks: 1, since: NOW - 20_000 } })).toEqual([
        "1 finished task could not be archived; the first was refused just now, since the archivist last started. The archivist's journal says why.",
      ]);
    });

    test("staleness is judged on the archivist's clock: a skewed viewer clock or a reply held for hours adds no line", () => {
      const lastIngest = { ...fresh, store: NOW - 5 * 60_000 };
      const skewed = deriveArchivist(entry, { deviceId: "arch-1", reply: { ...reply, lastIngest } }, NOW + 5 * HOUR);
      expect(skewed?.warnings).toEqual([]);
      const none = { ...fresh, store: null };
      expect(warned({ lastIngest: none, onlineSince: NOW - 2 * HOUR, countedAt: null })).toEqual([]);
    });

    test("both lines together, stale first", () => {
      const lastIngest = { ...fresh, store: NOW - 2 * HOUR };
      const lines = warned({ lastIngest, refused: { tasks: 3, since: NOW - 2 * HOUR } }) ?? [];
      expect(lines).toHaveLength(2);
      expect(lines[0]).toStartWith("Last task read");
      expect(lines[1]).toStartWith("3 finished tasks");
    });

    test("none when refused is zero or absent (an older archivist), offline, or with no reply for this device", () => {
      expect(warned({ lastIngest: fresh, refused: { tasks: 0, since: null } })).toEqual([]);
      expect(warned({ lastIngest: fresh })).toEqual([]);
      const bad = { lastIngest: { ...fresh, store: NOW - 3 * HOUR }, refused: { tasks: 2, since: NOW } };
      expect(warned(bad, false)).toEqual([]);
      expect(deriveArchivist(entry, { deviceId: "arch-2", reply: { ...reply, ...bad } }, NOW)?.warnings).toEqual([]);
      expect(deriveArchivist(entry, null, NOW)?.warnings).toEqual([]);
    });
  });

  test("an archivist with no source has no build line", () => {
    const { source: _source, ...bare } = entry;
    expect(deriveArchivist(bare, null, NOW)?.build).toBeNull();
  });

  test("an empty table says none yet, and an uncounted one a dash", () => {
    const card = deriveArchivist(
      entry,
      { deviceId: "arch-1", reply: { ...reply, tasks: { rows: 0, oldest: null }, samples: null } },
      NOW,
    );
    expect(card?.rows[0]).toEqual({ label: "Tasks", detail: "none yet", value: "0", unit: "rows" });
    expect(card?.rows[1]).toEqual({ label: "Samples", detail: "", value: "—", unit: "rows" });
  });

  test("counts of a billion or more read in B, sizes under a kilobyte in bytes", () => {
    const card = deriveArchivist(
      entry,
      {
        deviceId: "arch-1",
        reply: {
          ...reply,
          events: { rows: 2_500_000_000, oldest: since },
          database: { archiveBytes: 500, metricsBytes: 0 },
        },
      },
      NOW,
    );
    expect(card?.rows[2]?.value).toBe("2.5B");
    expect(card?.rows[3]).toMatchObject({ value: "500", unit: "B" });
  });
});

describe("the custodian row", () => {
  const RC = `session_${"A".repeat(20)}`;
  const seated = (cu: MachineStatus["cu"], capabilities: string[] = [CAPABILITIES.custodian]): Machine =>
    machine({ capabilities, ...(cu === undefined ? {} : { status: { at: S - 5, scan: 1, cu } }) });
  const rowOf = (m: Machine) => deriveMachines([m], NOW, NO_LEADER).cards[0]?.custodian;

  test("no row without the capability, however the status looks", () => {
    expect(rowOf(seated({ s: "idle" }, []))).toBeNull();
  });

  test("with the capability and no cu yet: no report", () => {
    expect(rowOf(seated(undefined))).toEqual({
      state: null,
      paused: false,
      ended: null,
      counts: null,
      closed: null,
      link: null,
      warn: false,
    });
  });

  test("no row for an asleep machine, even one whose last status carried a cu", () => {
    const asleep = machine({
      capabilities: [CAPABILITIES.custodian],
      connected: false,
      status: { at: S - 5, scan: 1, cu: { s: "idle", e: S - 600 } },
    });
    expect(rowOf(asleep)).toBeNull();
  });

  test("idle with a last round: its age, kept with its instant for the hover, and counts", () => {
    expect(rowOf(seated({ s: "idle", e: S - 600, n: [3, 1, 2] }))).toEqual({
      state: "idle",
      paused: false,
      ended: ["last round ended ", { text: "10m ago", at: (S - 600) * 1000 }],
      counts: "closed 3 · nudged 1 · flagged 2",
      closed: null,
      link: null,
      warn: false,
    });
  });

  test("no round yet when e is absent; zero parts are dropped but closed, and closed 0 alone reads as nothing closed", () => {
    expect(rowOf(seated({ s: "idle" }))).toMatchObject({ ended: ["no round yet"], counts: null });
    expect(rowOf(seated({ s: "idle", e: S - 60, n: [0, 0, 0] }))?.counts).toBe("nothing closed");
    expect(rowOf(seated({ s: "idle", e: S - 60, n: [4, 0, 0] }))?.counts).toBe("closed 4");
    expect(rowOf(seated({ s: "idle", e: S - 60, n: [0, 2, 0] }))?.counts).toBe("closed 0 · nudged 2");
    expect(rowOf(seated({ s: "idle", e: S - 60, n: [0, 0, 1] }))?.counts).toBe("closed 0 · flagged 1");
  });

  test("the closed sessions are named for the counts' tip, only beside the round the counts are", () => {
    const end = (S - 600) * 1000 + 250;
    const round = {
      end,
      sessions: [
        { taskId: "t-1", name: "fix-billing", source: "window" as const },
        { name: "Scratch", source: "owner" as const },
      ],
    };
    const task: Task = {
      id: "t-1",
      spec: { repo: "github.com/m/seance", mode: "worktree", prompt: "x", title: "Fix the billing page" },
      state: "done",
      createdAt: 1,
    };
    const named = [CAPABILITIES.custodian, CAPABILITIES.custodianClosed];
    const closedWith = (
      cu: MachineStatus["cu"],
      read: DrainInputs["sessions"][string],
      tasks: Task[] | null = [task],
      capabilities: string[] = named,
    ) =>
      deriveMachines([seated(cu, capabilities)], NOW, NO_LEADER, {}, [], undefined, true, {
        passes: false,
        tasks,
        sessions: { "dev-1": read },
      }).cards[0]?.custodian?.closed;
    const cu = { s: "idle", e: S - 600, n: [3, 0, 0] } satisfies MachineStatus["cu"];
    const read = { sessions: [], closed: round };
    // The task's title wins over the window the daemon kept; one past the list is counted, not named.
    expect(closedWith(cu, read)).toEqual({ names: "Fix the billing page\nScratch\nand 1 more" });
    // The queue no longer holds the task: the daemon's name stands.
    expect(closedWith(cu, read, null)).toEqual({ names: "fix-billing\nScratch\nand 1 more" });
    // A read of an earlier round, or none: a tip that asks for a read.
    expect(closedWith({ ...cu, e: S - 60 }, read)).toEqual({ names: null });
    expect(closedWith(cu, { sessions: [], closed: null })).toEqual({ names: null });
    expect(closedWith(cu, "unknown")).toEqual({ names: null });
    // The round it shows kept no names: said so, never read again for them.
    expect(closedWith(cu, { sessions: [], closed: { end, sessions: [] } })).toEqual({
      names: "Names not kept for this round",
    });
    // No tip where nothing closed, or on a daemon that never names them.
    expect(closedWith({ ...cu, n: [0, 1, 0] }, read)).toBeNull();
    expect(closedWith(cu, read, [task], [CAPABILITIES.custodian])).toBeNull();
  });

  test("failing is the warn colour; paused and idle are not", () => {
    expect(rowOf(seated({ s: "failing" }))?.warn).toBe(true);
    expect(rowOf(seated({ s: "paused" }))?.warn).toBe(false);
  });

  test("a running round with a valid rc links to claude.ai", () => {
    expect(rowOf(seated({ s: "running", rc: RC }))?.link).toBe(`https://claude.ai/code/${RC}`);
    expect(rowOf(seated({ s: "running" }))?.link).toBeNull();
  });

  test("an rc that fails the check here, or sits beside another state, never links", () => {
    // Built past the parser, which would have dropped these.
    for (const rc of ["session_a/../b", "https://evil.example/x", "session_a b", ""]) {
      const bad = { s: "running", rc } satisfies MachineStatus["cu"];
      expect(rowOf(seated(bad))?.link).toBeNull();
    }
    expect(rowOf(seated({ s: "paused", rc: RC }))?.link).toBeNull();
    expect(rowOf(seated({ s: "idle", rc: RC }))?.link).toBeNull();
  });

  test("paused is the paused state, or p behind a running round or a failing host", () => {
    expect(rowOf(seated({ s: "paused" }))?.paused).toBe(true);
    expect(rowOf(seated({ s: "running", p: true }))?.paused).toBe(true);
    expect(rowOf(seated({ s: "failing", p: true }))?.paused).toBe(true);
    expect(rowOf(seated({ s: "running" }))?.paused).toBe(false);
    expect(rowOf(seated({ s: "idle" }))?.paused).toBe(false);
  });

  test("the menu's controls are offered only for a connected machine advertising custodian", () => {
    const controls = (m: Machine) => deriveMachines([m], NOW, NO_LEADER).cards[0]?.custodianControls;
    expect(controls(seated({ s: "idle" }))).toBe(true);
    expect(controls(seated({ s: "idle" }, ["metrics"]))).toBe(false);
    expect(controls(machine({ capabilities: [CAPABILITIES.custodian], connected: false }))).toBe(false);
  });

  test("the menu follows what was asked over what cu says, until the hold is dropped", () => {
    const card = (cu: MachineStatus["cu"]): { readonly custodian: CustodianRow | null } => ({
      custodian: rowOf(seated(cu)) ?? null,
    });
    const idle = card({ s: "idle" });
    const paused = card({ s: "paused" });
    expect(custodianMenu(idle, null)).toEqual({ paused: false, running: false, sending: false, roundRequested: false });
    expect(custodianMenu(paused, null).paused).toBe(true);
    // A sent pause or resume overrides a status that has not caught up.
    expect(custodianMenu(idle, { kind: "sent", act: "pause", paused: true }).paused).toBe(true);
    expect(custodianMenu(paused, { kind: "sent", act: "resume", paused: false }).paused).toBe(false);
    expect(custodianMenu(card({ s: "running" }), null).running).toBe(true);
    expect(custodianMenu(idle, { kind: "sending", act: "round" }).sending).toBe(true);
    expect(custodianMenu(idle, { kind: "sent", act: "round", paused: false }).roundRequested).toBe(true);
    expect(custodianMenu(idle, { kind: "sent", act: "pause", paused: true }).roundRequested).toBe(false);
    expect(custodianMenu(idle, { kind: "failed", text: "x" })).toEqual({
      paused: false,
      running: false,
      sending: false,
      roundRequested: false,
    });
  });
});

describe("a machine's sessions by name", () => {
  const conversation = "1a2b3c4d-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
  const tag = (value: string, scope: "conversation" | "process", extra: object = {}) => ({
    value,
    at: 1,
    scope,
    ...extra,
  });
  const verified = { "agent.session": tag(conversation, "conversation", { verified: true }) };
  const entry = (id: string, fields: Partial<SessionEntry> = {}): SessionEntry => ({
    id,
    window: `win-${id}`,
    repo: "seance",
    path: "/x",
    ...fields,
  });
  const running: Task = {
    id: "t1",
    spec: { repo: "github.com/m/seance", mode: "worktree", prompt: "x", title: "Fix the flake" },
    state: "running",
    createdAt: 1,
    assignment: { deviceId: "dev-1", exclave: "default", clone: "seance" },
  };
  const rowsOf = (
    sessions: readonly SessionEntry[],
    capabilities: readonly string[] = [CAPABILITIES.sessionTag],
    relayOpen = true,
    connected = true,
  ) =>
    deriveMachines([machine({ capabilities, connected })], NOW, NO_LEADER, {}, [], undefined, relayOpen, {
      passes: false,
      tasks: [running],
      sessions: { "dev-1": { sessions } },
    }).cards[0]?.sessions;

  test("each name source: the owner's label, the task's title, the session's own name, the window", () => {
    const rows = rowsOf([
      entry("%1", { tags: { ...verified, "owner.label": tag("release notes", "conversation") } }),
      entry("%2", { taskId: "t1", tags: { "self.name": tag("my own name", "process") } }),
      entry("%3", { tags: { "self.name": tag("my own name", "process") } }),
      entry("%4"),
    ]);
    expect(rows?.map((row) => [row.name, row.mark])).toEqual([
      ["release notes", null],
      ["Fix the flake", null],
      ["my own name", "(self-named)"],
      ["win-%4", "(window)"],
    ]);
  });

  test("Rename only for an untasked session with a verified conversation, on a sessionTag machine over an open relay", () => {
    const sessions: readonly SessionEntry[] = [
      entry("%1", { tags: { ...verified, "owner.label": tag("notes", "conversation") } }),
      entry("%2", { taskId: "t1", tags: verified }),
      entry("%3", { tags: { "agent.session": tag(conversation, "conversation") } }),
      entry("%4"),
      { window: "old", repo: null, path: "/x", tags: verified },
    ];
    expect(rowsOf(sessions)?.map((row) => row.rename)).toEqual([
      { pane: "%1", session: conversation, label: "notes" },
      null,
      null,
      null,
      null,
    ]);
    expect(rowsOf(sessions, [])?.every((row) => row.rename === null)).toBe(true);
    expect(rowsOf(sessions, [CAPABILITIES.sessionTag], false)?.every((row) => row.rename === null)).toBe(true);
    // Asleep: no rows, since its last read is not what runs there now.
    expect(rowsOf(sessions, [CAPABILITIES.sessionTag], true, false)).toBeNull();
  });

  test("a task's owner.label names its session over the title; Rename still only untasked", () => {
    const labelled: Task = { ...running, spec: { ...running.spec, tags: { "owner.label": "release" } } };
    const rows = deriveMachines(
      [machine({ capabilities: [CAPABILITIES.sessionTag] })],
      NOW,
      NO_LEADER,
      {},
      [],
      undefined,
      true,
      {
        passes: false,
        tasks: [labelled],
        sessions: { "dev-1": { sessions: [entry("%2", { taskId: "t1", tags: verified })] } },
      },
    ).cards[0]?.sessions;
    expect(rows?.map((row) => [row.name, row.mark, row.rename])).toEqual([["release", null, null]]);
  });

  test("the tag view: by namespace, each with its writer, each tag with scope, age and verified", () => {
    const at = NOW - 5 * 60_000;
    const withTask: Task = {
      ...running,
      createdAt: NOW - 3 * 3_600_000,
      spec: {
        ...running.spec,
        tags: { "creator.ref": "linear:PEN-1", "creator.ref-url": "https://linear.app/x/PEN-1", "owner.label": "rel" },
      },
    };
    const rows = deriveMachines(
      [machine({ capabilities: [CAPABILITIES.sessionTag] })],
      NOW,
      NO_LEADER,
      {},
      [],
      undefined,
      true,
      {
        passes: false,
        tasks: [withTask],
        sessions: {
          "dev-1": {
            sessions: [
              entry("%1", {
                taskId: "t1",
                tags: {
                  "agent.session": { value: conversation, at, scope: "conversation", verified: true },
                  "agent.kind": { value: "claude", at, scope: "conversation", verified: true },
                  "self.doing": { value: "a\u0007b  c", at, scope: "process" },
                  "adapter.slack.thread": { value: "T1", at, scope: "conversation" },
                  "adapter.jira.issue": { value: "J-2", at, scope: "conversation" },
                  "bogus.key": { value: "x", at, scope: "conversation" },
                  "self.mood": { value: "x", at, scope: "process" },
                },
              }),
            ],
          },
        },
      },
    ).cards[0]?.sessions;
    const groups = rows?.[0]?.tags ?? [];
    expect(groups.map((group) => [group.namespace, group.writer])).toEqual([
      ["agent", "the agent's mod and hooks"],
      ["self", "the session itself"],
      ["owner", "the owner"],
      ["creator", "the task's creator"],
      ["adapter.jira", "adapter jira"],
      ["adapter.slack", "adapter slack"],
    ]);
    const lines = groups.flatMap((group) =>
      group.tags.map((line) => [
        `${group.namespace}.${line.suffix}`,
        line.value,
        line.scope,
        line.verified,
        plain(line.age),
        line.url,
      ]),
    );
    expect(lines).toEqual([
      ["agent.kind", "claude", "conversation", false, "5m ago", null],
      ["agent.session", conversation, "conversation", true, "5m ago", null],
      ["self.doing", "a b c", "process", false, "5m ago", null],
      ["owner.label", "rel", "task", false, "task created 3h ago", null],
      ["creator.ref", "linear:PEN-1", "task", false, "task created 3h ago", null],
      [
        "creator.ref-url",
        "https://linear.app/x/PEN-1",
        "task",
        false,
        "task created 3h ago",
        "https://linear.app/x/PEN-1",
      ],
      ["adapter.jira.issue", "J-2", "conversation", false, "5m ago", null],
      ["adapter.slack.thread", "T1", "conversation", false, "5m ago", null],
    ]);
  });

  test("the tag view: no link for a non-https ref-url, an unverified session id stays unverified, empty values are dropped, a missing task still shows session tags", () => {
    const at = NOW - 60_000;
    const hostile: Task = {
      ...running,
      spec: { ...running.spec, tags: { "creator.ref-url": "javascript:alert(1)", "creator.ref": "x" } },
    };
    const derive = (tasks: readonly Task[], tags: NonNullable<SessionEntry["tags"]>) =>
      deriveMachines([machine({ capabilities: [CAPABILITIES.sessionTag] })], NOW, NO_LEADER, {}, [], undefined, true, {
        passes: false,
        tasks,
        sessions: { "dev-1": { sessions: [entry("%1", { taskId: "t1", tags })] } },
      }).cards[0]?.sessions?.[0]?.tags ?? [];
    const tags = {
      "agent.session": { value: conversation, at, scope: "conversation" as const },
      "self.doing": { value: "\u0007 ", at, scope: "process" as const },
    };
    const lines = (groups: ReturnType<typeof derive>) =>
      groups.flatMap((g) => g.tags.map((l) => [`${g.namespace}.${l.suffix}`, l.url, l.verified]));
    expect(lines(derive([hostile], tags))).toEqual([
      ["agent.session", null, false],
      ["creator.ref", null, false],
      ["creator.ref-url", null, false],
    ]);
    expect(lines(derive([], tags))).toEqual([["agent.session", null, false]]);
  });
});
