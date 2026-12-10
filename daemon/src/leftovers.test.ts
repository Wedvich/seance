import { describe, expect, test } from "bun:test";
import {
  endLeftovers,
  ownership,
  parseLsofCwds,
  parseProcStat,
  parsePs,
  pickLeftovers,
  pickWorktreeOrphans,
  type Cwd,
  type ProcessRow,
  type ProcessSeams,
} from "./leftovers.ts";

const SCOPE = "0123abcd";
const OTHER_SCOPE = "ffff0000";
const ended = `${SCOPE}.endedEndedEn`;
const live = `${SCOPE}.liveLiveLive`;
const foreign = `${OTHER_SCOPE}.foreignForei`;

function row(pid: number, ppid: number, lineage: string | null, extra: Partial<ProcessRow> = {}): ProcessRow {
  return { pid, ppid, start: `s${pid}`, lineage, orphan: ppid === 1, tmux: false, ...extra };
}

// The daemon (500) under launchd; a live pane (100) whose session nohup'd a server (110); an ended session's leftovers
// (200, 201) reparented to launchd; another tmux server's session's process (300); a hand-started process (400).
const DAEMON = 500;
const PANE = 100;
const table: readonly ProcessRow[] = [
  row(1, 0, null),
  row(DAEMON, 1, ended),
  row(PANE, 50, live),
  row(101, PANE, live),
  row(110, 101, live),
  row(200, 1, ended),
  row(201, 200, ended),
  row(300, 1, foreign),
  row(400, 1, null),
];

describe("pickLeftovers", () => {
  test("ends an ended lineage's processes, and nothing a live session, another server or no session owns", () => {
    const owned = ownership(table, [PANE], DAEMON, SCOPE);
    const picked = pickLeftovers(table, owned);
    expect(picked.map((pick) => [pick.pid, pick.reason])).toEqual([
      [200, "lineage"],
      [201, "lineage"],
    ]);
  });

  test("never the daemon or its ancestors, even carrying an ended lineage (one started inside a session)", () => {
    const rows = [...table, row(600, 200, ended), row(601, 600, ended)];
    const owned = ownership(rows, [PANE], 601, SCOPE);
    const pids = pickLeftovers(rows, owned).map((pick) => pick.pid);
    expect(pids).not.toContain(601);
    expect(pids).not.toContain(600);
    expect(pids).not.toContain(200);
  });

  test("never the daemon's children: its spawn's tmux client quotes a lineage no pane carries yet", () => {
    const pending = `${SCOPE}.pendingPendi`;
    const rows = [...table, row(510, DAEMON, pending), row(511, 510, null)];
    const owned = ownership(rows, [PANE], DAEMON, SCOPE);
    const pids = pickLeftovers(rows, owned, [{ pid: 511, start: "s511" }]).map((pick) => pick.pid);
    expect(pids).not.toContain(510);
    expect(pids).not.toContain(511);
  });

  test("a process in a live pane's tree is kept whatever lineage it carries", () => {
    const rows = [...table, row(120, 101, ended)];
    const owned = ownership(rows, [PANE], DAEMON, SCOPE);
    expect(pickLeftovers(rows, owned).map((pick) => pick.pid)).not.toContain(120);
  });

  test("a closed pane's tree adds what carries no lineage, only while each is still the same process", () => {
    const rows = [...table, row(700, 1, null), row(701, 1, null, { start: "reused" }), row(702, 1, live)];
    const owned = ownership(rows, [PANE], DAEMON, SCOPE);
    const tree = [
      { pid: 700, start: "s700" },
      { pid: 701, start: "s701" },
      { pid: 702, start: "s702" },
      { pid: 799, start: "s799" },
    ];
    const picked = pickLeftovers(rows, owned, tree);
    expect(picked.filter((pick) => pick.reason === "tree").map((pick) => pick.pid)).toEqual([700]);
  });

  // A live server's socket file unlinked (a /tmp cleaner) answers "no server"; a hand-run `seance reap` inside another
  // server's pane lists that server's panes. Either way the pane list misses live sessions; the table does not.
  test("a session under any tmux process is live, even when the pane list came back empty or from another server", () => {
    const rows = [
      row(40, 1, null, { tmux: true }),
      ...table.filter((entry) => entry.pid !== PANE),
      row(PANE, 40, live),
    ];
    const owned = ownership(rows, [], DAEMON, SCOPE);
    expect(pickLeftovers(rows, owned).map((pick) => pick.pid)).toEqual([200, 201]);
  });

  test("a lineage is live while any process in a live pane's tree carries it (macOS hides the pane's own)", () => {
    const rows = [row(PANE, 50, null), row(101, PANE, live), row(210, 1, live)];
    const owned = ownership(rows, [PANE], DAEMON, SCOPE);
    expect(pickLeftovers(rows, owned)).toEqual([]);
  });
});

describe("pickWorktreeOrphans", () => {
  const removed = "/repo/.claude/worktrees/done";
  const root = "/repo/.claude/worktrees";
  const rows: readonly ProcessRow[] = [
    row(10, 1, null),
    row(11, 1, null),
    row(12, 1, null),
    row(13, 77, null),
    row(14, 1, live),
    row(15, 1, null),
    row(16, 1, null, { orphan: true, ppid: 900 }),
    row(PANE, 50, live),
    row(101, PANE, live),
  ];
  const cwds = new Map<number, Cwd>([
    [10, { path: `${removed}/web`, deleted: false }],
    [11, { path: `${root}/old`, deleted: true }],
    [12, { path: `${root}/kept`, deleted: false }],
    [13, { path: removed, deleted: false }],
    [14, { path: removed, deleted: false }],
    [15, { path: "/elsewhere/gone", deleted: true }],
    [16, { path: `${root}/vanished`, deleted: false }],
  ]);
  const seams = { cwds: async (): Promise<ReadonlyMap<number, Cwd>> => cwds };
  const exists = async (path: string): Promise<boolean> => path !== `${root}/vanished`;

  test("orphans in a removed or gone worktree; never a waited-on process, a live session's, or one outside", async () => {
    const owned = ownership(rows, [PANE], DAEMON, SCOPE);
    const picked = await pickWorktreeOrphans(rows, owned, seams, [removed], [root], exists);
    expect(picked.map((pick) => [pick.pid, pick.reason])).toEqual([
      [10, "worktree-removed"],
      [11, "worktree-gone"],
      [16, "worktree-gone"],
    ]);
  });

  test("a removed worktree's name as a prefix of another's is not inside it", async () => {
    const owned = ownership(rows, [], DAEMON, SCOPE);
    const near = new Map<number, Cwd>([[10, { path: `${removed}-2`, deleted: false }]]);
    const picked = await pickWorktreeOrphans([row(10, 1, null)], owned, { cwds: async () => near }, [removed], []);
    expect(picked).toEqual([]);
  });
});

describe("endLeftovers", () => {
  function fakeSeams(
    stubborn: ReadonlySet<number>,
    reuse: ReadonlySet<number> = new Set(),
    reusedEarly: ReadonlySet<number> = new Set(),
  ): {
    readonly seams: ProcessSeams;
    readonly sent: string[];
    readonly reads: () => number;
  } {
    const sent: string[] = [];
    let reads = 0;
    const alive = new Set([1, 2, 3]);
    // A pid in `reuse` names another process once SIGTERM went out; one in `reusedEarly` already did when picked.
    const termed = new Set<number>();
    const reused = (pid: number): boolean => reusedEarly.has(pid) || (reuse.has(pid) && termed.has(pid));
    const seams: ProcessSeams = {
      list: async () => {
        reads += 1;
        return [...alive].map((pid) => row(pid, 1, ended, reused(pid) ? { start: "new" } : {}));
      },
      panes: async () => [],
      cwds: async () => new Map(),
      signal: (pid, signal) => {
        sent.push(`${signal} ${pid}`);
        if (signal === "SIGTERM") termed.add(pid);
        if (signal === "SIGKILL" || !stubborn.has(pid)) alive.delete(pid);
      },
      exists: (pid) => alive.has(pid),
    };
    return { seams, sent, reads: () => reads };
  }
  const picks = [1, 2, 3].map((pid) => ({ pid, start: `s${pid}`, reason: "lineage" as const }));

  test("SIGTERM to each, SIGKILL only to one that outlived it", async () => {
    const { seams, sent } = fakeSeams(new Set([2]));
    const result = await endLeftovers(seams, picks, 0);
    expect(sent).toEqual(["SIGTERM 1", "SIGTERM 2", "SIGTERM 3", "SIGKILL 2"]);
    expect(result).toEqual({ count: 3, killed: 1, reasons: { lineage: 3 } });
  });

  test("a pid reused after SIGTERM gets no SIGKILL", async () => {
    const { seams, sent } = fakeSeams(new Set([2]), new Set([2]));
    const result = await endLeftovers(seams, picks, 0);
    expect(sent).toEqual(["SIGTERM 1", "SIGTERM 2", "SIGTERM 3"]);
    expect(result.killed).toBe(0);
  });

  test("a pid reused between the pick and the signal gets no signal at all", async () => {
    const { seams, sent } = fakeSeams(new Set(), new Set(), new Set([2]));
    const result = await endLeftovers(seams, picks, 0);
    expect(sent).toEqual(["SIGTERM 1", "SIGTERM 3"]);
    expect(result).toEqual({ count: 2, killed: 0, reasons: { lineage: 2 } });
  });

  // On macOS a read is `ps -E` of every process's environment: the wait polls the pids alone.
  test("the table is read before SIGTERM and once more only when a pid outlived the wait, never per poll", async () => {
    const quiet = fakeSeams(new Set());
    await endLeftovers(quiet.seams, picks, 300);
    expect(quiet.reads()).toBe(1);

    const stubborn = fakeSeams(new Set([2]));
    const result = await endLeftovers(stubborn.seams, picks, 300);
    expect(stubborn.reads()).toBe(2);
    expect(result.killed).toBe(1);
  });

  test("nothing picked sends nothing", async () => {
    const { seams, sent } = fakeSeams(new Set());
    expect(await endLeftovers(seams, [], 0)).toEqual({ count: 0, killed: 0, reasons: {} });
    expect(sent).toEqual([]);
  });
});

describe("parsers", () => {
  test("ps -E: the environment's lineage, the last word naming one, since the environment follows the argv; zombies left out", () => {
    const lstart = "Wed Dec  9 10:21:33 2026";
    const raw = [
      `  10     1 S    ${lstart} node vite.js HOME=/h SEANCE_LINEAGE=${ended} TERM=x`,
      `  11    10 S+   ${lstart} grep SEANCE_LINEAGE=${live} HOME=/h SEANCE_LINEAGE=${ended}`,
      `  12     1 Z    ${lstart} (node)`,
      `  13    10 Ss   ${lstart} /usr/bin/python3 -m http.server`,
      `  14     1 S    ${lstart} node x SEANCE_LINEAGE=not-a-lineage`,
      `  15     1 Ss   ${lstart} /opt/homebrew/bin/tmux new-session -s main HOME=/h`,
    ].join("\n");
    expect(parsePs(raw)).toEqual([
      { pid: 10, ppid: 1, start: "Wed Dec 9 10:21:33 2026", lineage: ended, orphan: true, tmux: false },
      { pid: 11, ppid: 10, start: "Wed Dec 9 10:21:33 2026", lineage: ended, orphan: false, tmux: false },
      { pid: 13, ppid: 10, start: "Wed Dec 9 10:21:33 2026", lineage: null, orphan: false, tmux: false },
      { pid: 14, ppid: 1, start: "Wed Dec 9 10:21:33 2026", lineage: null, orphan: true, tmux: false },
      { pid: 15, ppid: 1, start: "Wed Dec 9 10:21:33 2026", lineage: null, orphan: true, tmux: true },
    ]);
  });

  test("/proc/<pid>/stat: a comm holding spaces and parens", () => {
    const fields = Array.from({ length: 50 }, (_, i) => String(i + 3));
    fields[0] = "S";
    fields[1] = "1";
    fields[19] = "123456";
    expect(parseProcStat(`4242 (node (x) y) ${fields.join(" ")}`)).toEqual({
      pid: 4242,
      comm: "node (x) y",
      state: "S",
      ppid: 1,
      start: "123456",
    });
    expect(parseProcStat("garbage")).toBeNull();
  });

  test("lsof -F pn: each pid's absolute cwd", () => {
    const parsed = parseLsofCwds("p10\nfcwd\nn/a/b\np11\nfcwd\nn/c\np12\n");
    expect([...parsed]).toEqual([
      [10, { path: "/a/b", deleted: false }],
      [11, { path: "/c", deleted: false }],
    ]);
  });
});
