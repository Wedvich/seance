import { describe, expect, test } from "bun:test";
import {
  reasonText,
  TASK_FAILURE_CODES,
  type Candidate,
  type Decision,
  type Machine,
  type Reason,
  type Task,
} from "@seance/shared";
import {
  describeDecision,
  isPlaced,
  notBeforeLine,
  decisionStartNowItem,
  pinLine,
  PREVIEW_BLOCK_ROWS,
  previewBlock,
  PREVIEW_NEAR_TIE,
  queuedBody,
  requiresLine,
  sameSummary,
  startNowItem,
  taskHeadline as timedHeadline,
  waitingText,
} from "../src/decision-view.ts";
import { machineAsleep } from "../src/asleep.ts";
import { plain as lineText } from "../src/timed.ts";

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;

// The sentence is what these tests are about; the instants a line keeps are asserted where a line is compared whole.
const taskHeadline = (task: Task, machines: readonly Machine[], now: number, aliases = {}): string =>
  lineText(timedHeadline(task, machines, aliases, now));

function machine(deviceId: string, name: string, connected = true): Machine {
  return { deviceId, name, platform: "darwin", repos: [], scannedAt: 1, lastSeen: NOW, connected };
}

const scored = (deviceId: string, name: string, total: number, observedAgoS = 180): Candidate => ({
  deviceId,
  machine: name,
  exclave: "default",
  clone: "app",
  rejected: [],
  score: {
    components: { accountPressure: 0.25, machinePressure: 0.4, dependencyDistance: 0, queuePressure: 1 },
    sticky: 0,
    total,
  },
  quota: { observedAt: NOW_S - observedAgoS, observer: deviceId, source: "session" },
});

const rejected = (deviceId: string, name: string, reasons: readonly Reason[]): Candidate => ({
  deviceId,
  machine: name,
  exclave: "work",
  rejected: reasons,
});

describe("describeDecision", () => {
  const decision: Decision = {
    at: NOW,
    chosen: { deviceId: "mac", exclave: "default", clone: "app" },
    candidates: [
      scored("mac", "Mac", 1.5),
      scored("wsl", "WSL", 2.75, 7200),
      rejected("lxc", "LXC", [{ code: "offline" }, { code: "quota_unknown", why: "unobserved" }]),
    ],
  };

  test("chose X because its score was lowest, with every component and the quota's age as the cards word it", () => {
    const summary = describeDecision(decision, [machine("mac", "Mac"), machine("wsl", "WSL")], NOW, "would");
    expect(summary.headline).toBe("Would start on Mac · default.");
    expect(summary.chosen).toEqual({
      id: "mac/default",
      where: "Mac · default",
      outcome: "chosen",
      why: "lowest score — score 1.50 (account 0.25 · load 40% · queue 1)",
      quota: ["quota: session · ", { text: "3m ago", at: NOW - 3 * 60_000 }, " on Mac"],
    });
  });

  test("a loser that scored says by how much; a rejected one gives every reason", () => {
    const summary = describeDecision(decision, [machine("mac", "Mac"), machine("wsl", "WSL", false)], NOW, "did");
    expect(summary.headline).toBe("Placed on Mac · default.");
    expect(summary.others).toEqual([
      {
        id: "wsl/default",
        where: "WSL · default",
        outcome: "scored",
        why: "scored higher, score 2.75 (account 0.25 · load 40% · queue 1) against 1.50",
        // An asleep observer is named as such, as on the account card.
        quota: ["quota: session · ", { text: "2h ago", at: NOW - 2 * 3_600_000 }, " on WSL, asleep"],
      },
      {
        id: "lxc/work",
        where: "LXC · work",
        outcome: "rejected",
        why: "offline, its account's quota has never been observed",
        quota: null,
      },
    ]);
  });

  test("a candidate carrying a keepFree penalty says so, and one without shows nothing of it", () => {
    const kept: Candidate = {
      ...scored("wsl", "WSL", 10.85),
      score: {
        components: {
          accountPressure: 0.25,
          machinePressure: 0.4,
          dependencyDistance: 0,
          queuePressure: 1,
          keepFree: 1,
        },
        sticky: 0,
        total: 10.85,
      },
    };
    const summary = describeDecision({ ...decision, candidates: [scored("mac", "Mac", 1.5), kept] }, [], NOW, "did");
    expect(summary.others[0]?.why).toBe(
      "scored higher, score 10.85 (account 0.25 · load 40% · queue 1 · kept free) against 1.50",
    );
    expect(summary.chosen?.why).not.toContain("kept free");
  });

  test("an exact tie says so, and how it was broken, rather than claiming the loser scored higher", () => {
    const tied: Decision = { ...decision, candidates: [scored("mac", "Mac", 1.5), scored("wsl", "WSL", 1.5)] };
    expect(describeDecision(tied, [], NOW, "would").others[0]?.why).toBe(
      "tied, score 1.50 (account 0.25 · load 40% · queue 1) — a tie goes to the lower device id",
    );
    // Two exclaves of one machine share its device id, so the exclave is what broke it.
    const sameMachine: Decision = {
      ...decision,
      candidates: [scored("mac", "Mac", 1.5), { ...scored("mac", "Mac", 1.5), exclave: "work" }],
    };
    expect(describeDecision(sameMachine, [], NOW, "would").others[0]?.why).toBe(
      "tied, score 1.50 (account 0.25 · load 40% · queue 1) — a tie goes to the exclave sorted first",
    );
  });

  test("a near tie is a lean in a preview, naming the runner-up; a wider gap and a placed task stay plain", () => {
    // Two accounts on one machine 0.02 apart, as one fleet's desktop was on 2026-12-14.
    const close: Decision = {
      ...decision,
      candidates: [
        scored("mac", "Mac", 3.35),
        { ...scored("mac", "Mac", 3.37), exclave: "work" },
        scored("wsl", "WSL", 5.4),
      ],
    };
    expect(describeDecision(close, [], NOW, "would").headline).toBe(
      "Would likely start on Mac · default (Mac · work about even).",
    );
    expect(describeDecision(close, [], NOW, "did").headline).toBe("Placed on Mac · default.");
    // At the margin it still leans; past it the answer is plain.
    const atMargin: Decision = {
      ...decision,
      candidates: [scored("mac", "Mac", 1.5), scored("wsl", "WSL", 1.5 + PREVIEW_NEAR_TIE)],
    };
    expect(describeDecision(atMargin, [], NOW, "would").headline).toBe(
      "Would likely start on Mac · default (WSL · default about even).",
    );
    const apart: Decision = {
      ...decision,
      candidates: [scored("mac", "Mac", 1.5), scored("wsl", "WSL", 1.5 + PREVIEW_NEAR_TIE + 0.01)],
    };
    expect(describeDecision(apart, [], NOW, "would").headline).toBe("Would start on Mac · default.");
    // A lone candidate has no one to be even with.
    expect(describeDecision({ ...decision, candidates: [scored("mac", "Mac", 1.5)] }, [], NOW, "would").headline).toBe(
      "Would start on Mac · default.",
    );
  });

  test("nothing placeable is said plainly, in both tenses, and an empty fleet apart from a full one", () => {
    const none: Decision = { at: NOW, chosen: null, candidates: [rejected("lxc", "LXC", [{ code: "repo_absent" }])] };
    expect(describeDecision(none, [], NOW, "would").headline).toBe("No machine can take it right now.");
    expect(describeDecision(none, [], NOW, "did").headline).toBe("Waiting — no machine can take it yet.");
    expect(describeDecision({ at: NOW, chosen: null, candidates: [] }, [], NOW, "would").headline).toBe(
      "No machine is registered to take it.",
    );
  });

  test("a record the leader cut says how many it left out, and cut to nothing is still a full fleet", () => {
    expect(describeDecision(decision, [], NOW, "did").omitted).toBeNull();
    const cut: Decision = { ...decision, candidates: decision.candidates.slice(0, 1), trimmed: 2 };
    const summary = describeDecision(cut, [], NOW, "did");
    expect(summary.headline).toBe("Placed on Mac · default.");
    expect(summary.others).toEqual([]);
    expect(summary.omitted).toEqual({ count: 2, text: "2 more not shown — left out to keep the record small" });
    const none = describeDecision({ at: NOW, chosen: null, candidates: [], trimmed: 5 }, [], NOW, "did");
    expect(none.headline).toBe("Waiting — no machine can take it yet.");
    expect(none.omitted?.count).toBe(5);
  });

  test("a candidate whose reasons this build could not read still reads as rejected", () => {
    const unknown: Decision = { at: NOW, chosen: null, candidates: [rejected("lxc", "LXC", [])] };
    expect(describeDecision(unknown, [], NOW, "would").others[0]?.why).toBe(
      "rejected for a reason this app can't read; the leader may run another version",
    );
  });

  test("credits spill and a continuation's bonus are part of the why", () => {
    const base = scored("mac", "Mac", 0.5);
    const sticky: Candidate = {
      ...base,
      score: { components: { ...base.score!.components, dependencyDistance: 0.25 }, sticky: 2, total: 0.5 },
      spill: { window: "7d", projectedPct: 93.4 },
    };
    const summary = describeDecision(
      { at: NOW, chosen: { deviceId: "mac", exclave: "default", clone: "app" }, candidates: [sticky] },
      [],
      NOW,
      "would",
    );
    expect(summary.chosen?.why).toBe(
      "lowest score — score 0.50 (account 0.25 · load 40% · queue 1 · distance 0.25 · continuation −2.00) — may spill into credits (7d projected at 93%)",
    );
  });

  test("a placed task's record says it is spending credits, not that it would; past the line alone says may in either tense", () => {
    const base = scored("mac", "Mac", 0.5);
    const spending: Candidate = { ...base, spill: { window: "7d", projectedPct: 101, spending: true } };
    const record: Decision = {
      at: NOW,
      chosen: { deviceId: "mac", exclave: "default", clone: "app" },
      candidates: [spending, { ...scored("pc", "PC", 0.9), spill: { window: "5h", projectedPct: 93.4 } }],
    };
    const placed = describeDecision(record, [], NOW, "did");
    expect(placed.chosen?.why).toEndWith("— spending credits (7d full)");
    expect(placed.others[0]?.why).toEndWith("— may spill into credits (5h projected at 93%)");
    expect(JSON.stringify(placed)).not.toContain("would spend");
    const preview = describeDecision(record, [], NOW, "would");
    expect(preview.chosen?.why).toEndWith("— would spend credits (7d full)");
    expect(preview.others[0]?.why).toEndWith("— may spill into credits (5h projected at 93%)");
  });
});

describe("sameSummary", () => {
  const decision: Decision = {
    at: NOW,
    chosen: { deviceId: "mac", exclave: "default", clone: "app" },
    candidates: [scored("mac", "Mac", 1.5), scored("wsl", "WSL", 2.75), rejected("lxc", "LXC", [{ code: "offline" }])],
  };
  const fleet = [machine("mac", "Mac"), machine("wsl", "WSL")];
  const summary = describeDecision(decision, fleet, NOW, "would");

  test("a re-derived summary of the same record, even a re-asked one, is the same", () => {
    expect(sameSummary(summary, describeDecision(decision, fleet, NOW, "would"))).toBe(true);
    expect(sameSummary(summary, describeDecision({ ...decision, at: NOW + 5_000 }, fleet, NOW, "would"))).toBe(true);
  });

  test("anything the card shows differing is not: a winner, a score, a quota's age, a rename, a trimmed count", () => {
    const differs = [
      describeDecision(
        { ...decision, chosen: { deviceId: "wsl", exclave: "default", clone: "app" } },
        fleet,
        NOW,
        "would",
      ),
      describeDecision(
        { ...decision, candidates: [scored("mac", "Mac", 1.6), ...decision.candidates.slice(1)] },
        fleet,
        NOW,
        "would",
      ),
      describeDecision(decision, fleet, NOW + 2 * 60_000, "would"),
      describeDecision(decision, [machine("mac", "Mac"), machine("wsl", "WSL", false)], NOW, "would"),
      describeDecision({ ...decision, trimmed: 2 }, fleet, NOW, "would"),
      describeDecision({ ...decision, candidates: decision.candidates.slice(0, 2) }, fleet, NOW, "would"),
    ];
    for (const other of differs) expect(sameSummary(summary, other)).toBe(false);
  });
});

describe("taskHeadline on a manual done", () => {
  const task = (fields: Partial<Task>): Task => ({
    id: "t",
    spec: { repo: "github.com/acme/app", mode: "worktree" },
    state: "done",
    createdAt: NOW,
    ...fields,
  });

  test("reads as marked done, with where it ran if it did, and a session's own finish still reads as finished", () => {
    const machines = [machine("mac", "Mac")];
    const at = { deviceId: "mac", exclave: "default", clone: "app", window: "w" };
    expect(taskHeadline(task({ doneBy: "manual", assignment: at }), machines, NOW)).toBe(
      "Marked done on Mac · default.",
    );
    expect(taskHeadline(task({ doneBy: "manual" }), machines, NOW)).toBe("Marked done.");
    expect(taskHeadline(task({ doneBy: "session", assignment: at }), machines, NOW)).toBe(
      "It finished on Mac · default.",
    );
  });

  test("a merge the leader read says so, and a lost session it never stopped is not marked done by hand", () => {
    const machines = [machine("mac", "Mac")];
    const at = { deviceId: "mac", exclave: "default", clone: "app", window: "w" };
    expect(taskHeadline(task({ doneBy: "merged", assignment: at }), machines, NOW)).toBe(
      "Its PR merged on Mac · default.",
    );
    const left = taskHeadline(task({ doneBy: "merged", assignment: at, leftRunning: true }), machines, NOW);
    expect(left).toBe("Its PR merged — its session may still be running on Mac · default.");
    expect(left).not.toContain("Marked done");
    // Several PRs: one merged before the one that settled it.
    const pull = (n: number): string => `https://github.com/acme/app/pull/${n}`;
    const both = { prUrl: pull(5), prs: [{ url: pull(5) }, { url: pull(6), merged: true as const }] };
    expect(taskHeadline(task({ doneBy: "merged", assignment: at, ...both }), machines, NOW)).toBe(
      "Its PRs merged on Mac · default.",
    );
    // Neighbours: a hand mark keeps its words, with and without a session left running.
    expect(taskHeadline(task({ doneBy: "manual", assignment: at, leftRunning: true }), machines, NOW)).toBe(
      "Marked done — its session may still be running on Mac · default.",
    );
  });
});

test("every reason has its own words", () => {
  const reasons: readonly Reason[] = [
    { code: "status_stale" },
    { code: "task_id_unsupported" },
    { code: "exclaves_unknown" },
    { code: "disk_low", freeMib: 512 },
    { code: "pressure_unknown" },
    { code: "mem_high", memPct: 94 },
    { code: "pin_mismatch", field: "account" },
    { code: "avoided" },
    { code: "trait_absent", trait: "atlas" },
    { code: "trait_unhealthy", trait: "atlas" },
    { code: "auth_missing" },
    { code: "quota_unknown", why: "trimmed" },
    { code: "quota_over_line", window: "5h", projectedPct: 91.6 },
    { code: "quota_over_line", window: "7d", projectedPct: 101, creditsSpent: true },
    { code: "cap_reached", inFlight: 8, max: 8 },
    { code: "cap_reached", inFlight: 2, max: 2, scope: "account" },
    { code: "paused", until: "resume", scope: "queue" },
    { code: "paused", until: "reset", scope: "account" },
  ];
  const texts = reasons.map(reasonText);
  expect(new Set(texts).size).toBe(reasons.length);
  expect(texts).toContain("disk nearly full (512 MiB free)");
  expect(texts).toContain("5h quota would reach 92%");
  expect(texts).toContain("7d quota would reach 101%, and its credits are spent");
  expect(texts).toContain("8 of 8 auto tasks already in flight");
});

describe("taskHeadline", () => {
  const task = (fields: Partial<Task>): Task => ({
    id: "t1",
    spec: { repo: "github.com/acme/app", mode: "worktree" },
    state: "ready",
    createdAt: NOW,
    ...fields,
  });
  const machines = [machine("mac", "Mac")];
  const at = { deviceId: "mac", exclave: "default", clone: "app" };

  test("follows the task from queued to placed, by machine name", () => {
    expect(taskHeadline(task({}), machines, NOW)).toBe("Queued — waiting for a machine.");
    expect(taskHeadline(task({ state: "reserved", reservation: { ...at, expiresAt: NOW } }), machines, NOW)).toBe(
      "Starting on Mac · default…",
    );
    expect(taskHeadline(task({ state: "running", assignment: at }), machines, NOW)).toBe(
      "It's running on Mac · default.",
    );
  });

  test("names the exclave by its account's alias, else by its id", () => {
    const exclave = { id: "work", accountId: "org:acct", extraUsageEnabled: null, authOk: true, skills: [] };
    const named = [{ ...machine("mac", "Mac"), exclaves: [exclave] }];
    const running = task({ state: "running", assignment: { ...at, exclave: "work" } });
    expect(taskHeadline(running, named, NOW, { "org:acct": "Secondary" })).toBe("It's running on Mac · Secondary.");
    expect(taskHeadline(running, named, NOW)).toBe("It's running on Mac · work.");
    expect(taskHeadline(running, [], NOW, { "org:acct": "Secondary" })).toBe("It's running on mac · work.");
  });

  test("a lost task on a machine back says it hasn't answered yet; on one gone from the registry, when it went", () => {
    const lost = task({ state: "lost", assignment: at, absentSince: NOW - 20 * 60_000 });
    expect(taskHeadline(lost, machines, NOW)).toBe(
      "Lost on Mac · default — its machine is back but hasn't answered for it yet.",
    );
    expect(taskHeadline(lost, [], NOW)).toBe("Lost on mac · default — its machine went away 20m ago.");
    expect(taskHeadline({ ...lost, absentSince: undefined }, [], NOW)).toBe(
      "Lost on mac · default — its machine stopped answering.",
    );
  });

  describe("on an asleep machine", () => {
    const asleep = [{ ...machine("mac", "Mac", false), lastSeen: NOW - 14 * 60_000 }];

    test("every live state says so, with when it was last heard from", () => {
      expect(taskHeadline(task({ state: "needs-input", assignment: at }), asleep, NOW)).toBe(
        "It's waiting for input on Mac · default — its machine went to sleep 14m ago.",
      );
      expect(taskHeadline(task({ state: "running", assignment: at }), asleep, NOW)).toBe(
        "It's running on Mac · default — its machine went to sleep 14m ago.",
      );
      // Reservation only: the machine the scheduler is starting it on.
      expect(taskHeadline(task({ state: "reserved", reservation: { ...at, expiresAt: NOW } }), asleep, NOW)).toBe(
        "Starting on Mac · default — its machine went to sleep 14m ago.",
      );
      expect(taskHeadline(task({ state: "lost", assignment: at, absentSince: NOW - 2 * 60_000 }), asleep, NOW)).toBe(
        "Asleep on Mac · default — its machine went to sleep 14m ago.",
      );
      expect(machineAsleep(task({ state: "lost", assignment: at }), asleep)).toBe(true);
    });

    test("the age is the newer of lastSeen and the status beat", () => {
      const stale = [
        {
          ...machine("mac", "Mac", false),
          lastSeen: NOW - 3 * 86_400_000,
          status: { at: (NOW - 3 * 60_000) / 1000, scan: NOW, cpu: 1, mem: 1, disk: 1, free: 1 },
        },
      ];
      expect(taskHeadline(task({ state: "running", assignment: at }), stale, NOW)).toBe(
        "It's running on Mac · default — its machine went to sleep 3m ago.",
      );
    });

    test("a connected or unlisted machine, or a state the leader settles alone, carries no clause", () => {
      expect(taskHeadline(task({ state: "needs-input", assignment: at }), machines, NOW)).toBe(
        "It's waiting for input on Mac · default.",
      );
      expect(taskHeadline(task({ state: "running", assignment: at }), [], NOW)).toBe("It's running on mac · default.");
      const waiting = (fields: Partial<Task>): string =>
        taskHeadline(task({ state: "needs-input", assignment: at, ...fields }), machines, NOW);
      expect(waiting({ inputReason: "question" })).toBe("It's asking a question on Mac · default.");
      expect(waiting({ inputReason: "elicitation" })).toBe(
        "It's waiting for an answer to an MCP server on Mac · default.",
      );
      expect(waiting({ inputReason: "permission", inputTool: "Bash" })).toBe(
        "It may be waiting for permission to use Bash on Mac · default.",
      );
      expect(waiting({ inputReason: "permission" })).toBe("It may be waiting for permission on Mac · default.");
      expect(taskHeadline(task({ state: "awaiting-merge", assignment: at }), asleep, NOW)).toBe(
        "Its session ended on Mac · default — waiting for the PR to merge.",
      );
      const pull = (n: number): string => `https://github.com/acme/app/pull/${n}`;
      const two = { prUrl: pull(6), prs: [{ url: pull(5) }, { url: pull(6) }] };
      expect(taskHeadline(task({ state: "awaiting-merge", assignment: at, ...two }), asleep, NOW)).toBe(
        "Its session ended on Mac · default — waiting for its 2 PRs to merge.",
      );
      const one = { prUrl: pull(5), prs: [{ url: pull(5) }, { url: pull(6), merged: true as const }] };
      expect(taskHeadline(task({ state: "awaiting-merge", assignment: at, ...one }), asleep, NOW)).toBe(
        "Its session ended on Mac · default — waiting for the PR to merge.",
      );
      expect(machineAsleep(task({ state: "awaiting-merge", assignment: at }), asleep)).toBe(false);
      expect(machineAsleep(task({ state: "running", assignment: at }), machines)).toBe(false);
    });
  });

  test("a cancel that could not reach its machine, and a spawn never confirmed, say what may still run", () => {
    expect(taskHeadline(task({ state: "cancelled", assignment: at, leftRunning: true }), machines, NOW)).toBe(
      "Cancelled — its session may still be running on Mac · default.",
    );
    expect(taskHeadline(task({ state: "cancelled", assignment: at }), machines, NOW)).toBe("Cancelled.");
    const unconfirmed = { code: "dispatch_unconfirmed", message: "never confirmed" };
    expect(taskHeadline(task({ state: "failed", assignment: at, failure: unconfirmed }), machines, NOW)).toBe(
      "Never confirmed on Mac · default — it may have started there.",
    );
  });

  test("a failure the scheduler set says it won't run; only a machine's refusal didn't take there", () => {
    const failed = (code: string) => task({ state: "failed", failure: { code, message: "raw" } });
    // These have their own headlines: the task may have reached a machine, or did and ran.
    const own = new Set(["dispatch_unconfirmed", "lost_expired", "merge_expired", "session_failed", "session_closed"]);
    for (const code of TASK_FAILURE_CODES.filter((c) => !own.has(c))) {
      expect(taskHeadline(failed(code), machines, NOW)).toBe("It won't run.");
    }
    expect(taskHeadline({ ...failed("lost_expired"), assignment: at }, machines, NOW)).toBe(
      "Given up on Mac · default — its session may still be running there.",
    );
    expect(taskHeadline(failed("merge_expired"), machines, NOW)).toBe(
      "No merge seen for its PR — the scheduler gave up waiting.",
    );
    expect(taskHeadline({ ...failed("session_failed"), assignment: at }, machines, NOW)).toBe(
      "Its session exited with an error on Mac · default, with no PR.",
    );
    expect(taskHeadline({ ...failed("session_closed"), assignment: at }, machines, NOW)).toBe(
      "Its session was gone on Mac · default before it exited (window closed, or machine or tmux stopped), with no PR.",
    );
    expect(taskHeadline(failed("session_closed"), machines, NOW)).toBe(
      "Its session was gone before it exited (window closed, or machine or tmux stopped), with no PR.",
    );
    const closedUnderReported = failed("session_closed");
    expect(
      taskHeadline({ ...closedUnderReported, spec: { ...closedUnderReported.spec, until: "reported" } }, machines, NOW),
    ).toBe("Its session was gone before it exited (window closed, or machine or tmux stopped), with no done report.");
    const exited = (exit: number) =>
      task({ state: "failed", assignment: at, failure: { code: "session_failed", message: "raw", exit } });
    expect(taskHeadline(exited(137), machines, NOW)).toBe(
      "Its session was killed (SIGKILL) on Mac · default, possibly out of memory, with no PR.",
    );
    expect(taskHeadline(exited(143), machines, NOW)).toBe(
      "Its session ended on SIGTERM (status 143) on Mac · default, with no PR.",
    );
    // No assignment or reservation: no place to name.
    const unplaced = (exit: number) =>
      task({ state: "failed", failure: { code: "session_failed", message: "raw", exit } });
    expect(taskHeadline(unplaced(137), machines, NOW)).toBe(
      "Its session was killed (SIGKILL), possibly out of memory, with no PR.",
    );
    expect(taskHeadline(unplaced(1), machines, NOW)).toBe("Its session exited with status 1, with no PR.");
    // The machine's kernel said whether an OOM kill landed in its cgroup as it died.
    const judged = (oomKill: boolean) =>
      task({
        state: "failed",
        assignment: at,
        failure: { code: "session_failed", message: "raw", exit: 137, oomKill },
      });
    expect(taskHeadline(judged(true), machines, NOW)).toBe(
      "Its session was killed (SIGKILL) on Mac · default, out of memory (the kernel's OOM killer fired as it died), with no PR.",
    );
    expect(taskHeadline(judged(false), machines, NOW)).toBe(
      "Its session was killed (SIGKILL) on Mac · default, not by the kernel's OOM killer, with no PR.",
    );
    // Under until reported it was the done report that never came.
    expect(
      taskHeadline(
        { ...exited(1), spec: { repo: "github.com/acme/app", mode: "worktree", until: "reported" } },
        machines,
        NOW,
      ),
    ).toBe("Its session exited with status 1 on Mac · default, with no done report.");
    expect(taskHeadline(exited(1), machines, NOW)).toBe(
      "Its session exited with status 1 on Mac · default, with no PR.",
    );
    expect(taskHeadline({ ...failed("repo_not_found"), assignment: at }, machines, NOW)).toBe(
      "It didn't take on Mac · default.",
    );
    // A code minted after this build is no scheduler code it knows: read as a refusal.
    expect(taskHeadline(failed("minted_later"), machines, NOW)).toBe("It didn't take.");
    expect(taskHeadline(task({ state: "failed" }), machines, NOW)).toBe("It didn't take.");
  });
});

describe("the queued verdict's body", () => {
  const base: Task = { id: "t", spec: { repo: "github.com/acme/app", mode: "worktree" }, state: "done", createdAt: 1 };

  test("a task marked done by hand makes no claim about a session; one that finished says it ended", () => {
    expect(queuedBody({ ...base, doneBy: "manual" })).toBe("Marked done by hand.");
    expect(queuedBody({ ...base, doneBy: "session" })).toBe("The session ended.");
  });

  test("a merged PR settles it in its own words, and with a session left running never says by hand", () => {
    expect(queuedBody({ ...base, doneBy: "merged" })).toBe("Its pull request merged, so the scheduler marked it done.");
    const left = queuedBody({ ...base, doneBy: "merged", leftRunning: true });
    expect(left).toContain("Its pull request merged");
    expect(left).toContain("Close the session on that machine if it is still running.");
    expect(left).not.toContain("by hand");
    expect(left).not.toContain("machine was away");
    expect(queuedBody({ ...base, doneBy: "manual", leftRunning: true })).toContain("Marked done by hand.");
  });

  test("a mark done or cancel that could not reach its machine says its session may still be running", () => {
    const at = { deviceId: "mac", exclave: "default", clone: "app", window: "w" };
    const machines = [machine("mac", "Mac")];
    const marked: Task = { ...base, doneBy: "manual", assignment: at, leftRunning: true };
    const cancelled: Task = { ...base, state: "cancelled", assignment: at, leftRunning: true };
    for (const left of [marked, cancelled]) {
      expect(queuedBody(left)).toContain("Close the session on that machine if it is still running.");
      expect(taskHeadline(left, machines, 1)).toContain("its session may still be running on Mac · default");
    }
    expect(queuedBody({ ...base, doneBy: "manual", assignment: at })).toBe("Marked done by hand.");
  });

  test("placed follows the assignment, not the state: a waiting task marked done never reads as placed", () => {
    expect(isPlaced({ ...base, doneBy: "manual" })).toBe(false);
    expect(isPlaced({ ...base, state: "running", assignment: { deviceId: "a", exclave: "main", clone: "app" } })).toBe(
      true,
    );
    expect(
      isPlaced({ ...base, doneBy: "manual", assignment: { deviceId: "a", exclave: "main", clone: "app", pane: "%1" } }),
    ).toBe(true);
  });
});

describe("a task settled by its session's own report", () => {
  const task = (fields: Partial<Task>): Task => ({
    id: "t",
    spec: { repo: "github.com/acme/app", mode: "worktree", until: "reported" },
    state: "done",
    createdAt: NOW,
    ...fields,
  });
  const machines = [machine("mac", "Mac")];
  const at = { deviceId: "mac", exclave: "default", clone: "app", window: "w" };

  test("a report reads as one, short and long, and is not mistaken for a finish", () => {
    const reported = task({ doneBy: "reported", assignment: at });
    expect(taskHeadline(reported, machines, NOW)).toBe("It reported done on Mac · default.");
    expect(queuedBody(reported)).toBe("Its session reported it done.");
  });

  test("a merge an older leader left unsettled says the session ended unreported", () => {
    const merged = task({ state: "awaiting-merge", merged: true, assignment: at });
    expect(taskHeadline(merged, machines, NOW)).toBe(
      "Merged on Mac · default — its session ended without reporting done.",
    );
    expect(queuedBody(merged)).toContain("mark it done if the work is finished");
    // The ordinary awaiting-merge words are untouched.
    expect(taskHeadline(task({ state: "awaiting-merge", assignment: at }), machines, NOW)).toContain(
      "waiting for the PR to merge",
    );
  });
});

describe("waitingText and pinLine", () => {
  const over: Reason = { code: "quota_over_line", window: "5h", projectedPct: 100 };
  const waiting = (candidates: readonly Candidate[], extra: Partial<Task> = {}): Task => ({
    id: "t",
    spec: { repo: "github.com/acme/app", mode: "worktree" },
    state: "ready",
    createdAt: NOW,
    decision: { at: NOW, chosen: null, candidates },
    ...extra,
  });

  test("names each place that held the task and why, leaving out places the pin rules out, whatever else is wrong there", () => {
    const task = waiting([
      rejected("full", "FullBox", [over]),
      rejected("other", "Other", [{ code: "pin_mismatch", field: "deviceId" }]),
      rejected("both", "Both", [{ code: "pin_mismatch", field: "account" }, { code: "offline" }]),
    ]);
    expect(waitingText(task)).toBe(`FullBox · work: ${reasonText(over)}`);
  });

  test("caps the places at three and counts the rest", () => {
    const task = waiting(["a", "b", "c", "d", "e"].map((id) => rejected(id, id, [over])));
    expect(waitingText(task)?.endsWith("; +2 more")).toBe(true);
  });

  test("is null with no decision, a chosen place, a non-ready state, or nothing but pin reasons", () => {
    expect(waitingText({ ...waiting([]), decision: undefined })).toBeNull();
    expect(waitingText(waiting([rejected("o", "Other", [{ code: "pin_mismatch", field: "deviceId" }])]))).toBeNull();
    expect(waitingText(waiting([rejected("f", "F", [over])], { state: "queued" }))).toBeNull();
    const chosen = { deviceId: "f", exclave: "default", clone: "app" };
    const candidates = [scored("f", "F", 1)];
    expect(waitingText({ ...waiting(candidates), decision: { at: NOW, chosen, candidates } })).toBeNull();
  });

  test("a place lacking a required trait is left out whole, as a pin mismatch is, and the others stay", () => {
    const lacks: Reason = { code: "trait_absent", trait: "atlas" };
    const task = waiting([
      rejected("a", "OnlyTraits", [lacks]),
      rejected("b", "Both", [lacks, over]),
      rejected("c", "Carries", [over]),
    ]);
    expect(waitingText(task)).toBe(`Carries · work: ${reasonText(over)}`);
    expect(waitingText(waiting([rejected("a", "OnlyTraits", [lacks])]))).toBeNull();
  });

  test("requiresLine names the machines that declare each trait, caps them, and says when none does", () => {
    const declaring = (deviceId: string, name: string, traits: readonly string[]): Machine => ({
      ...machine(deviceId, name),
      exclaves: [{ id: "default", accountId: "org:a", extraUsageEnabled: null, authOk: true, skills: [], traits }],
    });
    const machines = [
      declaring("m1", "Mac", ["atlas"]),
      declaring("m2", "WSL", ["atlas", "gpu"]),
      declaring("m3", "Desktop", ["atlas"]),
      declaring("m4", "Pi", ["atlas"]),
      declaring("m5", "Box", ["atlas"]),
    ];
    const needing = (requires: readonly string[]): Task => ({
      ...waiting([]),
      spec: { repo: "github.com/acme/app", mode: "worktree", requires },
    });
    expect(requiresLine(waiting([]), machines, NOW)).toBeNull();
    expect(requiresLine(needing(["gpu"]), machines, NOW)).toBe("Needs gpu (on WSL)");
    expect(requiresLine(needing(["atlas"]), machines, NOW)).toBe("Needs atlas (on Box, Desktop, Mac, +2 more)");
    expect(requiresLine(needing(["gpu", "nosuch"]), machines, NOW)).toBe(
      "Needs gpu (on WSL) · Needs nosuch — no machine has it",
    );
  });

  test("requiresLine names a machine whose probe fails apart from the healthy ones, and the machines when several", () => {
    const probed = (deviceId: string, name: string, failing: boolean): Machine => ({
      ...machine(deviceId, name),
      exclaves: [
        { id: "default", accountId: "org:a", extraUsageEnabled: null, authOk: true, skills: [], traits: ["atlas"] },
      ],
      status: { at: NOW_S - 10, scan: 1, ...(failing ? { tf: [[0, 0]] } : {}) },
    });
    const needing: Task = {
      ...waiting([]),
      spec: { repo: "github.com/acme/app", mode: "worktree", requires: ["atlas"] },
    };
    const line = (...machines: Machine[]) => requiresLine(needing, machines, NOW);
    expect(line(probed("a", "Mac", false), probed("b", "Desktop", false))).toBe("Needs atlas (on Desktop, Mac)");
    expect(line(probed("a", "Mac", true))).toBe("Needs atlas (Mac's probe is failing)");
    expect(line(probed("a", "Mac", true), probed("b", "Desktop", false))).toBe(
      "Needs atlas (on Desktop; Mac's probe is failing)",
    );
    expect(line(probed("a", "Mac", true), probed("b", "Desktop", true))).toBe(
      "Needs atlas (probe failing on Desktop, Mac)",
    );
    // A stale status is no reading: the line falls back to the plain list.
    const stale: Machine = { ...probed("a", "Mac", false), status: { at: NOW_S - 3600, scan: 1, tf: [[0, 0]] } };
    expect(line(stale)).toBe("Needs atlas (on Mac)");
  });

  test("a place whose probe fails is left out of waitingText whole, as an absent trait is", () => {
    const unhealthy: Reason = { code: "trait_unhealthy", trait: "atlas" };
    const task = waiting([rejected("a", "Probed", [unhealthy, over]), rejected("c", "Carries", [over])]);
    expect(waitingText(task)).toBe(`Carries · work: ${reasonText(over)}`);
    expect(waitingText(waiting([rejected("a", "Probed", [unhealthy])]))).toBeNull();
  });

  test("pinLine words the machine and account from display labels, and is null without a pin", () => {
    const machines = [machine("mac", "Mac")];
    const plain = waiting([]);
    expect(pinLine(plain, machines, {})).toBeNull();
    const pinned = { ...plain, spec: { ...plain.spec, pin: { deviceId: "mac", account: "acct-1" } } };
    expect(pinLine(pinned, machines, { "acct-1": "Work" })).toBe("Pinned to Mac · Work");
    const machineOnly = { ...plain, spec: { ...plain.spec, pin: { deviceId: "mac" } } };
    expect(pinLine(machineOnly, machines, {})).toBe("Pinned to Mac");
  });
});

describe("startNowItem", () => {
  const GLOBAL: Reason = { code: "cap_reached", inFlight: 8, max: 8 };
  const ACCOUNT: Reason = { code: "cap_reached", inFlight: 2, max: 2, scope: "account" };
  const PAUSED: Reason = { code: "paused", until: "resume", scope: "queue" };
  const CLOSED: Reason = { code: "paused", until: "resume", scope: "account" };
  const ok = (chosen: Decision["chosen"], candidates: readonly Candidate[]) =>
    ({ kind: "ok", repo: "app", decision: { at: NOW, chosen, candidates } }) as const;

  test("leaves the target the preview chose to the preview block above it", () => {
    const preview = ok({ deviceId: "mac", exclave: "default", clone: "app" }, [scored("mac", "Mac", 1)]);
    expect(startNowItem(preview, true)).toEqual({ enabled: true });
    // A queued task's card has no block beside it: there the target is named.
    expect(decisionStartNowItem(preview.decision, true)).toEqual({
      sub: "Spawn on Mac · default",
      enabled: true,
    });
  });

  test("is disabled when the preview turns every candidate down for more than the caps", () => {
    const preview = ok(null, [
      rejected("lxc", "LXC", [{ code: "offline" }]),
      rejected("mac", "Mac", [GLOBAL, { code: "offline" }]),
    ]);
    expect(startNowItem(preview, true)).toEqual({ sub: "No machine can take it right now", enabled: false });
    expect(startNowItem(ok(null, []), true)).toEqual({ sub: "No machine can take it right now", enabled: false });
  });

  test("stays enabled where only the caps hold it, which is what run-now lifts", () => {
    const one = ok(null, [rejected("mac", "Mac", [GLOBAL, ACCOUNT]), rejected("lxc", "LXC", [{ code: "offline" }])]);
    expect(startNowItem(one, true)).toEqual({ sub: "Spawn on Mac · work", enabled: true });
    const two = ok(null, [rejected("mac", "Mac", [GLOBAL]), rejected("wsl", "WSL", [ACCOUNT])]);
    expect(startNowItem(two, true)).toEqual({ sub: "Past the session limit", enabled: true });
  });

  test("a chosen target is not named while a cap-held candidate, unscored, may win run-now; nor are the caps", () => {
    const preview = ok({ deviceId: "mac", exclave: "default", clone: "app" }, [
      scored("mac", "Mac", 1),
      rejected("lxc", "LXC", [GLOBAL]),
    ]);
    // Mac would take it with the caps standing: "past the caps" would misdescribe that outcome.
    expect(startNowItem(preview, true)).toEqual({ enabled: true });
  });

  test("with no answer to go by it offers a plain skip", () => {
    const plain = { enabled: true };
    expect(startNowItem(null, true)).toEqual(plain);
    expect(startNowItem({ kind: "loading", repo: "app" }, true)).toEqual(plain);
    // A re-ask keeps the previous answer on screen, and the item with it.
    const none = { at: NOW, chosen: null, candidates: [rejected("lxc", "LXC", [{ code: "offline" }])] };
    expect(startNowItem({ kind: "loading", repo: "app", previous: none }, true)).toEqual({
      sub: "No machine can take it right now",
      enabled: false,
    });
    expect(startNowItem({ kind: "failed", repo: "app", message: "No leader." }, true)).toEqual(plain);
  });

  test("a whole-queue pause is lifted like the limit; an account's pause is not", () => {
    const one = ok(null, [rejected("mac", "Mac", [PAUSED]), rejected("lxc", "LXC", [PAUSED, CLOSED])]);
    expect(startNowItem(one, true)).toEqual({ sub: "Spawn on Mac · work", enabled: true });
    const two = ok(null, [rejected("mac", "Mac", [PAUSED, GLOBAL]), rejected("wsl", "WSL", [PAUSED])]);
    expect(startNowItem(two, true)).toEqual({
      sub: "Past the pause and the session limit",
      enabled: true,
    });
    const pausedOnly = ok(null, [rejected("mac", "Mac", [PAUSED]), rejected("wsl", "WSL", [PAUSED])]);
    expect(startNowItem(pausedOnly, true)).toEqual({ sub: "Past the pause", enabled: true });
    const elsewhere = ok(null, [rejected("mac", "Mac", [PAUSED, { code: "offline" }])]);
    expect(startNowItem(elsewhere, true)).toEqual({ sub: "No machine can take it right now", enabled: false });
  });

  test("a leader that keeps the pause greys it, saying the pause holds it", () => {
    const preview = ok(null, [rejected("mac", "Mac", [PAUSED]), rejected("lxc", "LXC", [{ code: "offline" }])]);
    expect(startNowItem(preview, false)).toEqual({ sub: "The queue is paused", enabled: false });
    const capped = ok(null, [rejected("mac", "Mac", [GLOBAL])]);
    expect(startNowItem(capped, false)).toEqual({ sub: "Spawn on Mac · work", enabled: true });
  });
});

describe("previewBlock", () => {
  const machines = [machine("mac", "Mac"), machine("wsl", "WSL")];
  const decision: Decision = {
    at: NOW - 120_000,
    chosen: { deviceId: "mac", exclave: "default", clone: "app" },
    candidates: [scored("mac", "Mac", 1.5), scored("wsl", "WSL", 2.75), rejected("lxc", "LXC", [{ code: "offline" }])],
  };

  test("an answer reads as the card's summary: its age, headline and the candidates turned down, not the chosen", () => {
    const block = previewBlock({ kind: "ok", repo: "app", decision }, machines, NOW);
    const summary = describeDecision(decision, machines, NOW, "would");
    expect(block).toEqual({
      kind: "decided",
      pending: false,
      age: { text: "2m ago", at: NOW - 120_000 },
      headline: "Would start on Mac · default.",
      others: summary.others,
      more: null,
    });
    expect(summary.others.map((line) => line.where)).toEqual(["WSL · default", "LXC · work"]);
  });

  test("asking, failing, and a re-ask that keeps the previous answer dimmed", () => {
    expect(previewBlock({ kind: "loading", repo: "app" }, machines, NOW)).toEqual({ kind: "asking" });
    expect(previewBlock({ kind: "failed", repo: "app", message: "No leader." }, machines, NOW)).toEqual({
      kind: "failed",
      message: "No leader.",
    });
    const reasking = previewBlock({ kind: "loading", repo: "app", previous: decision }, machines, NOW);
    expect(reasking).toMatchObject({ kind: "decided", pending: true, headline: "Would start on Mac · default." });
  });

  test("never lists more rows than the menu holds, and counts what it cut with the leader's own trim", () => {
    const many = Array.from({ length: PREVIEW_BLOCK_ROWS + 2 }, (_, i) =>
      rejected(`m${i}`, `M${i}`, [{ code: "offline" }]),
    );
    const cut = previewBlock(
      { kind: "ok", repo: "app", decision: { at: NOW, chosen: null, candidates: many } },
      [],
      NOW,
    );
    if (cut.kind !== "decided") throw new Error(cut.kind);
    expect(cut.headline).toBe("No machine can take it right now.");
    expect(cut.others.map((line) => line.where)).toEqual(
      many.slice(0, PREVIEW_BLOCK_ROWS).map((c) => `${c.machine} · work`),
    );
    expect(cut.more).toBe("2 more candidates not shown");
    const trimmed = previewBlock(
      { kind: "ok", repo: "app", decision: { at: NOW, chosen: null, candidates: [], trimmed: 1 } },
      [],
      NOW,
    );
    expect(trimmed).toMatchObject({ others: [], more: "1 more candidate not shown" });
  });

  test("sums its own cut with the leader's trim, and shows no count at the cap", () => {
    const losers = (count: number) =>
      Array.from({ length: count }, (_, i) => rejected(`m${i}`, `M${i}`, [{ code: "offline" }]));
    const block = (candidates: readonly Candidate[], trimmed?: number, chosen: Decision["chosen"] = null) =>
      previewBlock(
        {
          kind: "ok",
          repo: "app",
          decision: { at: NOW, chosen, candidates, ...(trimmed === undefined ? {} : { trimmed }) },
        },
        [],
        NOW,
      );
    const atCap = block(losers(PREVIEW_BLOCK_ROWS));
    if (atCap.kind !== "decided") throw new Error(atCap.kind);
    expect(atCap.others).toHaveLength(PREVIEW_BLOCK_ROWS);
    expect(atCap.more).toBeNull();
    expect(block(losers(PREVIEW_BLOCK_ROWS + 1))).toMatchObject({ more: "1 more candidate not shown" });
    expect(block(losers(PREVIEW_BLOCK_ROWS + 2), 3)).toMatchObject({ more: "5 more candidates not shown" });
    // The winner is the headline's, not a row: it never counts against the cap.
    const won = block([scored("mac", "Mac", 1), ...losers(PREVIEW_BLOCK_ROWS)], undefined, {
      deviceId: "mac",
      exclave: "default",
      clone: "app",
    });
    if (won.kind !== "decided") throw new Error(won.kind);
    expect(won.others).toHaveLength(PREVIEW_BLOCK_ROWS);
    expect(won.more).toBeNull();
  });

  test("a re-ask keeps the previous answer's rows and age", () => {
    const previous: Decision = {
      at: NOW - 60_000,
      chosen: null,
      candidates: [rejected("lxc", "LXC", [{ code: "offline" }])],
    };
    const block = previewBlock({ kind: "loading", repo: "app", previous }, [], NOW);
    if (block.kind !== "decided") throw new Error(block.kind);
    expect(block.pending).toBe(true);
    expect(block.others.map((line) => line.where)).toEqual(["LXC · work"]);
    const answered = previewBlock({ kind: "ok", repo: "app", decision: previous }, [], NOW);
    if (answered.kind !== "decided") throw new Error(answered.kind);
    expect(block.age).toEqual(answered.age);
  });
});

describe("notBeforeLine", () => {
  const later = NOW + 3_600_000;
  const deferred = (state: Task["state"]): Task => ({
    id: "t-1",
    state,
    createdAt: NOW - 1000,
    spec: { repo: "github.com/acme/app", mode: "worktree", notBefore: later },
  });

  test("reads until when for a waiting task whose time is ahead of the leader's clock, else null", () => {
    expect(notBeforeLine(deferred("ready"), NOW)).toMatch(/^until /u);
    expect(notBeforeLine(deferred("ready"), later)).toBeNull();
    expect(notBeforeLine(deferred("running"), NOW)).toBeNull();
    expect(
      notBeforeLine({ ...deferred("ready"), spec: { repo: "github.com/acme/app", mode: "worktree" } }, NOW),
    ).toBeNull();
  });

  test("a deferred ready task's headline is the until line, a blocked one keeps its own", () => {
    expect(taskHeadline(deferred("ready"), [], NOW)).toMatch(/^Queued — until /u);
    expect(taskHeadline(deferred("blocked"), [], NOW)).not.toMatch(/until/u);
  });
});
