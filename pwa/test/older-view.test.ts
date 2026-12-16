import { describe, expect, test } from "bun:test";
import type { ArchivedTask, ArchivistEntry, Machine, RelayState, Task } from "@seance/shared";
import { deriveOlder, olderRequest } from "../src/older-view.ts";
import { plain as lineText } from "../src/timed.ts";
import {
  CLOSED_OLDER,
  DEFAULT_FORM,
  NO_OLDER_FILTERS,
  OLDER_DATE_SPANS,
  AVAILABILITY_IDLE,
  CUSTODIAN_CONTROL_IDLE,
  RESCAN_IDLE,
  type OlderList,
  type OlderState,
  type QueueState,
  NO_STARS,
} from "../src/state.ts";
import type { AppState } from "../src/view.ts";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const ORIGIN = "github.com/acme/app";
const ARCHIVIST: ArchivistEntry = {
  deviceId: "arch-1",
  name: "archive",
  platform: "linux",
  connected: true,
  lastSeen: NOW,
};

function machine(overrides: Partial<Machine> = {}): Machine {
  return {
    deviceId: "dev-a",
    name: "box-a",
    platform: "linux",
    repos: [{ name: "app", path: "/r/app", defaultBranch: "main", origin: ORIGIN }],
    scannedAt: NOW,
    lastSeen: NOW,
    connected: true,
    exclaves: [
      {
        id: "default",
        accountId: "org-1:acct-1",
        email: "one@example.com",
        extraUsageEnabled: null,
        authOk: true,
        skills: [],
      },
    ],
    ...overrides,
  };
}

function state(
  older: Partial<OlderState>,
  overrides: Partial<AppState> = {},
  relay: Partial<RelayState> = {},
): AppState {
  const machines = relay.machines ?? [machine()];
  return {
    relay: {
      status: "open",
      rejection: null,
      archivist: ARCHIVIST,
      machines,
      registrySize: machines.length,
      ignored: 0,
      unbound: 0,
      skewed: 0,
      settling: false,
      registrySettled: true,
      fleetQuota: [],
      scheduler: { kind: "ready", deviceId: "dev-a", term: 1 },
      ...relay,
    },
    form: DEFAULT_FORM,
    autonomy: "checkpoint",
    notBefore: null,
    repeat: null,
    ref: { ref: "", url: "" },
    labelling: null,
    promptUndo: null,
    sheet: null,
    settings: false,
    fleet: false,
    history: null,
    spawning: false,
    rescan: RESCAN_IDLE,
    availability: AVAILABILITY_IDLE,
    custodian: CUSTODIAN_CONTROL_IDLE,
    verdict: null,
    held: [],
    preview: null,
    sessions: {},
    work: true,
    workColumn: true,
    wide: false,
    queueView: null,
    focusedTask: null,
    taskAction: null,
    workNotice: null,
    startNowRefusal: null,
    pausing: false,
    accountOpen: null,
    limiting: false,
    discarding: false,
    accounts: { aliases: {}, nameable: true, saving: null, renaming: null, notice: null },
    stars: NO_STARS,
    attachments: [],
    attachNotice: null,
    heldDropped: [],
    awaitingUploads: false,
    archiveStatus: null,
    older: { ...CLOSED_OLDER, open: true, deviceId: "arch-1", ...older },
    ...overrides,
  };
}

function archived(id: string, fields: Partial<Task> = {}, row: Partial<ArchivedTask> = {}): ArchivedTask {
  return {
    task: {
      id,
      spec: { repo: ORIGIN, mode: "worktree", title: `Task ${id}` },
      state: "done",
      createdAt: NOW - 3 * DAY,
      assignment: { deviceId: "dev-a", exclave: "default", clone: "app" },
      ...fields,
    },
    endedAt: NOW - 2 * DAY,
    machine: "box-a",
    account: null,
    alias: null,
    ...row,
  };
}

function page(tasks: readonly ArchivedTask[], fields: Partial<Extract<OlderList, { kind: "ok" }>> = {}): OlderList {
  return {
    kind: "ok",
    tasks,
    total: tasks.length,
    next: null,
    machines: null,
    loadingMore: false,
    moreError: null,
    ...fields,
  };
}

function live(ids: readonly string[]): QueueState {
  return {
    kind: "ok",
    tasks: ids.map((id) => ({ id, spec: { repo: ORIGIN, mode: "worktree" }, state: "done", createdAt: NOW })),
    holds: [],
    unreadable: [],
    idle: [],
    at: NOW,
    skew: 0,
  };
}

const CURSOR = { endedAt: NOW - 9 * DAY, createdAt: NOW - 10 * DAY, id: "t-z" };

describe("Older (DESIGN.md, Archivist, A34–A36j)", () => {
  test("is not there at all while no archivist is online (A35)", () => {
    expect(deriveOlder(state({}, {}, { archivist: null }), NOW)).toBeNull();
    expect(deriveOlder(state({}, {}, { archivist: { ...ARCHIVIST, connected: false } }), NOW)).toBeNull();
    expect(deriveOlder(state({ open: false }), NOW)).toMatchObject({ open: false });
  });

  test("lists only tasks the live queue does not, and counts the same rows", () => {
    const view = deriveOlder(
      state(
        { list: page([archived("t-1"), archived("t-2"), archived("t-3")], { total: 40, next: CURSOR }) },
        {
          queueView: live(["t-1"]),
        },
      ),
      NOW,
    );
    expect(view?.rows.map((row) => row.id)).toEqual(["t-2", "t-3"]);
    expect(view?.showing).toBe("Showing 2 of 39");
    expect(view?.more).toEqual({ loading: false });
    expect(view?.status).toBeNull();
  });

  test("an archived card shows what the archive holds and offers nothing to act on (A36i)", () => {
    const row = archived(
      "t-1",
      {
        state: "done",
        doneBy: "merged",
        prUrl: "https://github.com/acme/app/pull/12",
        pr: { state: "merged", at: NOW - DAY, checks: "passing" },
        remoteSession: "session_abc",
      },
      { account: "account:feedface00", alias: "Work" },
    );
    const [card] = deriveOlder(state({ list: page([row]) }), NOW)?.rows ?? [];
    expect(card).toMatchObject({
      title: "Task t-1",
      headline: ["Its PR merged on box-a"],
      age: { text: "2d ago", at: NOW - 2 * DAY },
      body: ["Created ", { text: "3d ago", at: NOW - 3 * DAY }, "."],
      placement: ["acme/app · ", { text: "Work", agent: { kind: "claude", name: "Claude" } }],
      canCancel: false,
      canMarkDone: false,
      canContinue: false,
      canFollowUp: false,
      startNow: null,
      inline: null,
      session: null,
      answer: null,
    });
    expect(card?.pr).toMatchObject({ label: "#12", state: "merged", checks: null, stale: false, blocked: null });
  });

  test("an archived card shows the ref the archive kept, never an owner's label, and offers no labelling", () => {
    const row = archived("t-2", {
      spec: {
        repo: ORIGIN,
        mode: "worktree",
        tags: { "creator.ref": "linear:ENG-1", "creator.ref-url": "https://linear.app/x/issue/ENG-1" },
      },
    });
    const [card] = deriveOlder(state({ list: page([row]) }), NOW)?.rows ?? [];
    expect(card).toMatchObject({
      canLabel: false,
      label: null,
      ref: { text: "linear:ENG-1", url: "https://linear.app/x/issue/ENG-1" },
    });
  });

  test("an archived card says when the custodian kept a worktree for it, by reason and with no note", () => {
    const row = archived("t-1", { state: "done", flag: { reason: "dirty", at: NOW - DAY } });
    const [card] = deriveOlder(state({ list: page([row]) }), NOW)?.rows ?? [];
    expect(card?.flag).toEqual({ label: "Custodian: kept its worktree (uncommitted changes)", note: null });
    const [plain] = deriveOlder(state({ list: page([archived("t-2", { state: "done" })]) }), NOW)?.rows ?? [];
    expect(plain?.flag).toBeNull();
  });

  test("a failed card says why, and names a retired machine by its last known name", () => {
    const row = archived(
      "t-1",
      {
        state: "failed",
        failure: { code: "dispatch_unconfirmed", message: "" },
        assignment: { deviceId: "dev-gone", exclave: "default", clone: "app" },
      },
      { machine: "old-box" },
    );
    const [card] = deriveOlder(state({ list: page([row]) }), NOW)?.rows ?? [];
    expect(card?.headline).toEqual(["It failed on old-box"]);
    expect(card?.dot).toBe("err");
    expect(lineText(card?.body ?? [])).toMatch(/Created 3d ago\.$/u);
    expect(card?.body).not.toBe("Created 3d ago.");
  });

  test("a superseded card says it was passed on, and the Outcome sheet offers it", () => {
    const row = archived(
      "t-1",
      {
        state: "superseded",
        successor: "t-2",
        assignment: { deviceId: "dev-gone", exclave: "default", clone: "app" },
      },
      { machine: "old-box" },
    );
    const [card] = deriveOlder(state({ list: page([row]) }), NOW)?.rows ?? [];
    expect(card?.headline).toEqual(["Passed to a successor on old-box"]);
    expect(card?.dot).toBeNull();
    const sheet = deriveOlder(state({ sheet: "outcome" }), NOW)?.sheet;
    expect(sheet?.options.map((o) => o.label)).toEqual(["Any", "Done", "Failed", "Cancelled", "Passed on"]);
  });

  describe("the successor chain", () => {
    const at = { deviceId: "dev-a", exclave: "default", clone: "app" };
    const old = archived("t-old", {
      state: "superseded",
      successor: "t-new",
      spec: { repo: ORIGIN, mode: "worktree", title: "Old work" },
    });
    const successor = (trigger: "quota" | "drain"): ArchivedTask =>
      archived("t-new", {
        spec: {
          repo: ORIGIN,
          mode: "worktree",
          title: "New work",
          succeeds: { task: "t-old", account: "-", at, trigger, since: 5 },
        },
      });
    const running: Task = {
      id: "t-new",
      spec: { repo: ORIGIN, mode: "worktree", title: "Live work" },
      state: "running",
      createdAt: NOW,
      assignment: { deviceId: "dev-b", exclave: "default", clone: "app" },
    };

    test("both ends in Older name each other by title and link", () => {
      const rows = deriveOlder(state({ list: page([old, successor("quota")]) }), NOW)?.rows ?? [];
      expect(rows[0]?.passedTo).toEqual({ text: "Passed to New work", reveal: "t-new" });
      expect(rows[0]?.carriesOn).toBeNull();
      expect(rows[1]?.carriesOn).toEqual({ text: "Carries on Old work after its usage ran out", reveal: "t-old" });
      expect(rows[1]?.passedTo).toBeNull();
    });

    test("a stacked task names the task it started from, linked when shown", () => {
      const stacked = archived("t-next", {
        spec: { repo: ORIGIN, mode: "worktree", title: "Next work" },
        stack: { task: "t-old", on: "branch" },
      });
      const [, next] = deriveOlder(state({ list: page([old, stacked]) }), NOW)?.rows ?? [];
      expect(next?.stackedOn).toEqual({ text: "Stacked on Old work", reveal: "t-old" });
      const merged = archived("t-next", {
        spec: { repo: ORIGIN, mode: "worktree" },
        stack: { task: "t-gone", on: "merged" },
      });
      const [alone] = deriveOlder(state({ list: page([merged]) }), NOW)?.rows ?? [];
      expect(alone?.stackedOn).toEqual({
        text: "Started from the default branch: task t-gone had merged",
        reveal: null,
      });
    });

    test("a drained successor says its machine closed", () => {
      const [, next] = deriveOlder(state({ list: page([old, successor("drain")]) }), NOW)?.rows ?? [];
      expect(next?.carriesOn).toEqual({ text: "Carries on Old work after its machine closed", reveal: "t-old" });
    });

    test("an end neither loaded nor live reads as its short id, unlinked", () => {
      const [alone] = deriveOlder(state({ list: page([old]) }), NOW)?.rows ?? [];
      expect(alone?.passedTo).toEqual({ text: "Passed to task t-new", reveal: null });
    });

    test("a live successor is named and linked, asleep or awake", () => {
      const liveQueue = { ...live([]), tasks: [running] };
      for (const connected of [true, false]) {
        const [card] =
          deriveOlder(
            state(
              { list: page([old]) },
              { queueView: liveQueue },
              { machines: [machine(), machine({ deviceId: "dev-b", connected })] },
            ),
            NOW,
          )?.rows ?? [];
        expect(card?.passedTo).toEqual({ text: "Passed to Live work", reveal: "t-new" });
      }
    });
  });

  test("an account shows by its name here when its store key is one this install knows", () => {
    const row = archived("t-1", {}, { account: "account:feedface00", alias: "Archived name" });
    const aliased = state(
      { list: page([row]), accountKeys: { "account:feedface00": "org-1:acct-1" } },
      {
        accounts: {
          aliases: { "org-1:acct-1": "Live name" },
          nameable: true,
          saving: null,
          renaming: null,
          notice: null,
        },
      },
    );
    expect(deriveOlder(aliased, NOW)?.rows[0]?.placement).toEqual([
      "acme/app · ",
      { text: "Live name", agent: { kind: "claude", name: "Claude" } },
    ]);
    const plain = state({ list: page([row]), accountKeys: { "account:feedface00": "org-1:acct-1" } });
    const placementOf = (s: AppState): string | undefined => {
      const placement = deriveOlder(s, NOW)?.rows[0]?.placement;
      return placement === null || placement === undefined ? undefined : lineText(placement);
    };
    expect(placementOf(plain)).toBe("acme/app · one@example.com");
    const unknown = state({ list: page([archived("t-2", {}, { account: "account:0123456789ab" })]) });
    expect(placementOf(unknown)).toBe("acme/app · acct 01234567");
    // A Codex task's account carries the Codex logo; no account, no part.
    const codex = state({
      list: page([archived("t-3", { spec: { repo: ORIGIN, mode: "worktree", agent: "codex" } }, { alias: "Codex" })]),
    });
    expect(deriveOlder(codex, NOW)?.rows[0]?.placement).toEqual(["acme/app"]);
    const billed = state({
      list: page([
        archived(
          "t-4",
          { spec: { repo: ORIGIN, mode: "worktree", agent: "codex" } },
          { account: "account:c0dec0dec0", alias: "Work Codex" },
        ),
      ]),
    });
    expect(deriveOlder(billed, NOW)?.rows[0]?.placement?.[1]).toEqual({
      text: "Work Codex",
      agent: { kind: "codex", name: "Codex" },
    });
  });

  test("says Loading… under the filters until the first page lands, and an archive failure as it is", () => {
    expect(deriveOlder(state({ list: null }), NOW)?.status).toBe("Loading…");
    expect(deriveOlder(state({ list: { kind: "loading" } }), NOW)?.status).toBe("Loading…");
    const failed = deriveOlder(
      state({ list: { kind: "failed", message: "No answer — the archivist may be offline." } }),
      NOW,
    );
    expect(failed).toMatchObject({ status: "No answer — the archivist may be offline.", rows: [], showing: null });
    // A page of live duplicates read on by the store: still loading, not "no match".
    const reading = deriveOlder(
      state({ list: page([archived("t-1")], { next: CURSOR, loadingMore: true }) }, { queueView: live(["t-1"]) }),
      NOW,
    );
    expect(reading).toMatchObject({ status: "Loading…", more: null });
    // Rows that turned live after the read leave nothing shown but a cursor: Load older stays on offer.
    const stranded = deriveOlder(
      state({ list: page([archived("t-1")], { next: CURSOR }) }, { queueView: live(["t-1"]) }),
      NOW,
    );
    expect(stranded).toMatchObject({ rows: [], more: { loading: false } });
  });

  test("a narrowed read that finds nothing offers to clear; an unnarrowed one just says so", () => {
    const narrowed = deriveOlder(state({ list: page([]), filters: { ...NO_OLDER_FILTERS, title: "deploy" } }), NOW);
    expect(narrowed).toMatchObject({ status: "No older tasks match.", clearable: true });
    const whole = deriveOlder(state({ list: page([]) }), NOW);
    expect(whole).toMatchObject({ status: "No older tasks.", clearable: false });
  });

  test("Load older shows its own progress and failure, keeping the rows", () => {
    const loading = deriveOlder(
      state({ list: page([archived("t-1")], { next: CURSOR, total: 30, loadingMore: true }) }),
      NOW,
    );
    expect(loading?.more).toEqual({ loading: true });
    const failed = deriveOlder(
      state({ list: page([archived("t-1")], { next: CURSOR, total: 30, moreError: "oops" }) }),
      NOW,
    );
    expect(failed).toMatchObject({ moreError: "oops", more: { loading: false }, showing: "Showing 1 of 30" });
  });

  test("the tiles say Any until picked, Dates its preset", () => {
    const view = deriveOlder(
      state({
        filters: {
          ...NO_OLDER_FILTERS,
          repo: ORIGIN,
          outcome: "failed",
          machine: { id: "dev-a", label: "box-a" },
          dates: "30d",
        },
      }),
      NOW,
    );
    expect(view?.tiles.map(({ sheet, tile }) => [sheet, tile.value])).toEqual([
      ["repo", "acme/app"],
      ["outcome", "Failed"],
      ["machine", "box-a"],
      ["account", "Any"],
      ["dates", "Last 30 days"],
    ]);
  });

  test("the Machine sheet lists retired machines under their last known name (A24, A36h)", () => {
    const rows = [
      archived(
        "t-1",
        { assignment: { deviceId: "dev-gone", exclave: "default", clone: "app" } },
        { machine: "old-box", endedAt: NOW - 41 * DAY },
      ),
      archived("t-2"),
    ];
    const view = deriveOlder(
      state(
        { list: page(rows), sheet: "machine" },
        {},
        {
          machines: [
            machine(),
            machine({ deviceId: "dev-b", name: "box-b", connected: false, lastSeen: NOW - 3 * DAY }),
          ],
        },
      ),
      NOW,
    );
    expect(view?.sheet?.options.map((o) => [o.label, o.sub])).toEqual([
      ["Any", "every machine"],
      ["box-a", null],
      ["box-b", "offline · last seen 3d ago"],
      ["old-box", "no longer listed · last seen 41d ago"],
    ]);
    expect(view?.sheet?.options.at(-1)?.pick).toEqual({ machine: { id: "dev-gone", label: "old-box" } });
  });

  test("the Machine sheet lists every retired machine the archive names, merged with the rows, newest first", () => {
    const rows = [
      // Newer than the archive's listing (a task archived since page one): its name and age win.
      archived(
        "t-1",
        { assignment: { deviceId: "dev-gone", exclave: "default", clone: "app" } },
        { machine: "old-box-renamed", endedAt: NOW - 5 * DAY },
      ),
      archived("t-2"),
    ];
    const view = deriveOlder(
      state({
        list: page(rows, {
          machines: [
            { deviceId: "dev-gone", name: "old-box", lastSeen: NOW - 9 * DAY },
            // Registered: listed once, as the registry shows it.
            { deviceId: "dev-a", name: "box-a-then", lastSeen: NOW - DAY },
            { deviceId: "dev-far", name: "far-box", lastSeen: NOW - 200 * DAY },
            { deviceId: "dev-unnamed-1234", name: null, lastSeen: NOW - 60 * DAY },
          ],
        }),
        sheet: "machine",
      }),
      NOW,
    );
    expect(view?.sheet?.options.map((o) => [o.label, o.sub])).toEqual([
      ["Any", "every machine"],
      ["box-a", null],
      ["old-box-renamed", "no longer listed · last seen 5d ago"],
      ["dev-unna", "no longer listed · last seen 60d ago"],
      ["far-box", "no longer listed · last seen 200d ago"],
    ]);
    expect(view?.sheet?.options.at(-1)?.pick).toEqual({ machine: { id: "dev-far", label: "far-box" } });
  });

  test("a newer sighting without a name keeps an older sighting's name", () => {
    const view = deriveOlder(
      state({
        list: page(
          [
            archived(
              "t-1",
              { assignment: { deviceId: "dev-q", exclave: "default", clone: "app" } },
              { machine: "q-box", endedAt: NOW - 9 * DAY },
            ),
          ],
          {
            machines: [{ deviceId: "dev-q", name: null, lastSeen: NOW - DAY }],
          },
        ),
        sheet: "machine",
      }),
      NOW,
    );
    expect(view?.sheet?.options.map((o) => [o.label, o.sub]).at(-1)).toEqual([
      "q-box",
      "no longer listed · last seen 1d ago",
    ]);
  });

  test("the Account sheet lists accounts by store key, never a raw id", () => {
    const view = deriveOlder(
      state({
        list: page([archived("t-1", {}, { account: "account:aaaa", alias: "Side" })]),
        sheet: "account",
        accountKeys: { "account:bbbb": "org-1:acct-1" },
      }),
      NOW,
    );
    expect(view?.sheet?.options.map((o) => [o.label, o.pick])).toEqual([
      ["Any", { account: null }],
      ["one@example.com", { account: { id: "account:bbbb", label: "one@example.com" } }],
      ["Side", { account: { id: "account:aaaa", label: "Side" } }],
    ]);
  });

  test("the Dates sheet offers presets only", () => {
    const view = deriveOlder(state({ sheet: "dates" }), NOW);
    expect(view?.sheet?.options.map((o) => o.label)).toEqual([
      "Last 7 days",
      "Last 30 days",
      "Last 90 days",
      "Last year",
      "Any time",
    ]);
  });
});

describe("olderRequest", () => {
  test("sends a page of 20 with no filter by default", () => {
    expect(olderRequest(NO_OLDER_FILTERS, NOW)).toEqual({ limit: 20 });
  });

  test("maps every filter, bounds the dates from now and trims the search", () => {
    expect(
      olderRequest(
        {
          repo: ORIGIN,
          outcome: "cancelled",
          machine: { id: "dev-a", label: "box-a" },
          account: { id: "account:aaaa", label: "Side" },
          dates: "7d",
          title: "  deploy ",
        },
        NOW,
        CURSOR,
      ),
    ).toEqual({
      limit: 20,
      before: CURSOR,
      repo: ORIGIN,
      outcome: "cancelled",
      machine: "dev-a",
      account: "account:aaaa",
      since: NOW - OLDER_DATE_SPANS["7d"],
      title: "deploy",
    });
    expect(olderRequest({ ...NO_OLDER_FILTERS, title: "   " }, NOW)).toEqual({ limit: 20 });
  });
});
