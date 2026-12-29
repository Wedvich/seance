import { describe, expect, test } from "bun:test";
import {
  CAPABILITIES,
  parseTask,
  type AgentLogin,
  type ExclaveInfo,
  type Machine,
  type MachineStatus,
  type SchedulerLimits,
  type TaskSpec,
} from "@seance/shared";
import { DEFAULT_CONFIG, route, type Candidate, type Decision, type SchedulerConfig, type Task } from "../src/index.ts";
import { accountResetAt, exhaustion } from "../src/route.ts";
import { traitsHolding } from "../src/traits.ts";
import { attachment, clone, exclave, machine, NOW, NOW_S, obs, spec, status } from "./fixtures.ts";

function task(fields: Partial<Task> = {}): Task {
  return { id: "t", spec: spec(), state: "ready", createdAt: NOW, ...fields };
}

function decide(
  machines: readonly Machine[],
  fields: {
    task?: Task;
    tasks?: readonly Task[];
    config?: Partial<SchedulerConfig>;
    limits?: SchedulerLimits;
    released?: ReadonlySet<string>;
    attachments?: boolean;
  } = {},
): Decision {
  return route({
    task: fields.task ?? task(),
    machines,
    tasks: fields.tasks ?? [],
    now: NOW,
    config: { ...DEFAULT_CONFIG, ...fields.config },
    ...(fields.limits === undefined ? {} : { limits: fields.limits }),
    ...(fields.released === undefined ? {} : { released: fields.released }),
    ...(fields.attachments === undefined ? {} : { attachments: fields.attachments }),
  });
}

function only(decision: Decision): Candidate {
  expect(decision.candidates).toHaveLength(1);
  const [candidate] = decision.candidates;
  if (candidate === undefined) throw new Error("no candidate");
  return candidate;
}

function codes(candidate: Candidate): string[] {
  return candidate.rejected.map((r) => r.code);
}

/** An in-flight task held on `deviceId`'s `main` exclave. */
function held(id: string, deviceId: string, state: Task["state"] = "running"): Task {
  const target = { deviceId, exclave: "main", clone: "app" };
  return task({
    id,
    state,
    ...(state === "reserved" ? { reservation: { ...target, expiresAt: NOW + 1 } } : { assignment: target }),
  });
}

/** Machine `a` with two exclaves on two accounts, both observed and both holding a clone. */
function twoAccounts(): Machine {
  return machine("a", {
    exclaves: [exclave("main", "org:a"), exclave("alt", "org:b")],
    repos: [clone("app", "main"), clone("app2", "alt")],
    status: status({ quota: [obs(0), obs(1)] }),
  });
}

/** When `org:a` resets, read from one machine reporting `quota`. */
function resetOf(quota: ReturnType<typeof obs>): number | null {
  return accountResetAt("org:a", [machine("a", { status: status({ quota: [quota] }) })], [], NOW, DEFAULT_CONFIG);
}

/** Machine `a` with a premium exclave `main` and a standard one `alt`, both observed at `pct`, both holding a clone. */
function bothTiers(pct: number, extra: Partial<ExclaveInfo> = {}): Machine {
  return machine("a", {
    exclaves: [
      exclave("main", "org:a", { seatTier: "team_tier_1", ...extra }),
      exclave("alt", "org:b", { seatTier: "team_standard", ...extra }),
    ],
    repos: [clone("app", "main"), clone("app2", "alt")],
    status: status({ quota: [obs(0, { h: pct }), obs(1, { h: pct })] }),
  });
}

/** Machine `a` with one standard-tier exclave `main`, observed at `quota`. */
function standardTier(quota: ReturnType<typeof obs>): Machine {
  return machine("a", {
    exclaves: [exclave("main", "org:a", { seatTier: "team_standard" })],
    status: status({ quota: [quota] }),
  });
}

function byExclave(decision: Decision, id: string): Candidate | undefined {
  return decision.candidates.find((c) => c.exclave === id);
}

/** `org:a` on one tier, at 60% in a 5h window resetting after its 7d one. */
function seatReading(seatTier: string): Machine {
  return machine("a", {
    exclaves: [exclave("main", "org:a", { seatTier })],
    status: status({ quota: [obs(0, { h: 70, hr: NOW_S + 7200, d: 10, dr: NOW_S + 3600 })] }),
  });
}

describe("filter", () => {
  test("a healthy machine is scored and chosen", () => {
    const decision = decide([machine("a")]);
    expect(only(decision).rejected).toEqual([]);
    expect(decision.chosen).toEqual({ deviceId: "a", exclave: "main", clone: "app" });
  });

  test("offline: a disconnected machine is filtered even with its kept status, which still lends its quota", () => {
    // The laptop slept with a fresher reading of the shared account than the desktop has.
    const laptop = machine("laptop", {
      connected: false,
      exclaves: [exclave("main", "org:shared")],
      status: status({ at: NOW_S - 3600, quota: [obs(0, { h: 70, at: NOW_S - 3600 })] }),
    });
    const desktop = machine("desktop", {
      exclaves: [exclave("main", "org:shared")],
      status: status({ quota: [obs(0, { h: 5, at: NOW_S - 7200 })] }),
    });
    const decision = decide([laptop, desktop]);
    const [chosen, rejected] = decision.candidates;
    expect(codes(rejected ?? chosen!)).toEqual(["offline"]);
    expect(chosen?.deviceId).toBe("desktop");
    expect(chosen?.quota).toEqual({ observedAt: NOW_S - 3600, observer: "laptop", source: "session" });
  });

  test("status_stale: connected with no status, or one older than three beats", () => {
    expect(codes(only(decide([machine("a", { status: undefined })])))).toContain("status_stale");
    const stale = only(decide([machine("a", { status: status({ at: NOW_S - 91, quota: [obs(0)] }) })]));
    expect(codes(stale)).toEqual(["status_stale"]);
  });

  test("task_id_unsupported: a daemon not advertising taskId is never reserved against", () => {
    const decision = decide([machine("a", { capabilities: ["metrics"] })]);
    expect(codes(only(decision))).toEqual(["task_id_unsupported"]);
    expect(decision.chosen).toBeNull();
    expect(codes(only(decide([machine("a", { capabilities: undefined })])))).toEqual(["task_id_unsupported"]);
  });

  test("exclaves_unknown: a daemon predating exclaves is one exclave-less candidate", () => {
    const candidate = only(decide([machine("a", { exclaves: undefined, status: status() })]));
    expect(candidate.exclave).toBeNull();
    expect(codes(candidate)).toEqual(["exclaves_unknown"]);
  });

  test("exclaves_unknown: an empty list is recorded the same way, not dropped from the record", () => {
    const candidate = only(decide([machine("a", { exclaves: [], status: status() })]));
    expect(candidate.exclave).toBeNull();
    expect(codes(candidate)).toEqual(["exclaves_unknown"]);
  });

  test("disk_low: under the 1 GiB floor; an unreported free is not a reason", () => {
    const low = only(decide([machine("a", { status: status({ free: 1023, quota: [obs(0)] }) })]));
    expect(low.rejected).toEqual([{ code: "disk_low", freeMib: 1023 }]);
    const { free: _free, ...unreported } = status({ quota: [obs(0)] });
    expect(only(decide([machine("a", { status: unreported })])).rejected).toEqual([]);
  });

  test("mem_high: at or over the 92% ceiling, from config; just under it scores", () => {
    const at = only(decide([machine("a", { status: status({ mem: 92, quota: [obs(0)] }) })]));
    expect(at.rejected).toEqual([{ code: "mem_high", memPct: 92 }]);
    expect(at.score).toBeUndefined();
    expect(only(decide([machine("a", { status: status({ mem: 91, quota: [obs(0)] }) })])).rejected).toEqual([]);
    const lowered = decide([machine("a", { status: status({ mem: 80, quota: [obs(0)] }) })], {
      config: { memHighPct: 80 },
    });
    expect(only(lowered).rejected).toEqual([{ code: "mem_high", memPct: 80 }]);
  });

  test("pressure_unknown: a status with neither cpu nor mem", () => {
    const candidate = only(decide([machine("a", { status: { at: NOW_S, scan: 1, quota: [obs(0)] } })]));
    expect(codes(candidate)).toEqual(["pressure_unknown"]);
  });

  test("draining: a restarting machine takes no task — not by run-now past the caps, not when pinned to it", () => {
    const draining = machine("a", { status: status({ quota: [obs(0)], drn: true }) });
    const healthy = machine("b", { exclaves: [exclave("main", "org:a")] });
    const decision = decide([draining, healthy]);
    expect(decision.chosen?.deviceId).toBe("b");
    expect(codes(decision.candidates.find((c) => c.deviceId === "a")!)).toEqual(["draining"]);

    const runNow = route({
      task: task(),
      machines: [draining],
      tasks: [],
      now: NOW,
      config: DEFAULT_CONFIG,
      runNow: true,
    });
    expect(runNow.chosen).toBeNull();
    expect(codes(only(runNow))).toEqual(["draining"]);

    const pinned = decide([draining, healthy], { task: task({ spec: spec({ pin: { deviceId: "a" } }) }) });
    expect(pinned.chosen).toBeNull();
    expect(codes(pinned.candidates.find((c) => c.deviceId === "a")!)).toEqual(["draining"]);
  });

  test("closed: a machine a person closed takes no task — not by run-now past the caps, not when pinned to it", () => {
    const closed = machine("a", { status: status({ quota: [obs(0)], cl: NOW - 1_000 }) });
    const open = machine("b", { exclaves: [exclave("main", "org:a")] });
    const decision = decide([closed, open]);
    expect(decision.chosen?.deviceId).toBe("b");
    expect(codes(decision.candidates.find((c) => c.deviceId === "a")!)).toEqual(["closed"]);

    const runNow = route({
      task: task(),
      machines: [closed],
      tasks: [],
      now: NOW,
      config: DEFAULT_CONFIG,
      runNow: true,
    });
    expect(runNow.chosen).toBeNull();
    expect(codes(only(runNow))).toEqual(["closed"]);

    const pinned = decide([closed, open], { task: task({ spec: spec({ pin: { deviceId: "a" } }) }) });
    expect(pinned.chosen).toBeNull();
    expect(codes(pinned.candidates.find((c) => c.deviceId === "a")!)).toEqual(["closed"]);
  });

  describe("the task's own restrictions", () => {
    /** `a` holds accounts `org:a` and `org:w`; `b` and `c` hold `org:w` too, each with a clone. */
    function fleet(): Machine[] {
      return [
        machine("a", {
          exclaves: [exclave("main", "org:a"), exclave("work", "org:w")],
          repos: [clone("app", "main"), clone("app-1", "work")],
          status: status({ quota: [obs(0), obs(1)] }),
        }),
        machine("b", { exclaves: [exclave("main", "org:w")] }),
        machine("c", { exclaves: [exclave("main", "org:w")] }),
      ];
    }
    const reasonsOf = (decision: Decision): Record<string, readonly unknown[]> =>
      Object.fromEntries(decision.candidates.map((c) => [`${c.deviceId}/${c.exclave}`, c.rejected]));

    test("pin_mismatch by machine and by account: only the pinned account on the pinned machine is left", () => {
      const decision = decide(fleet(), { task: task({ spec: spec({ pin: { deviceId: "a", account: "org:w" } }) }) });
      expect(decision.chosen).toEqual({ deviceId: "a", exclave: "work", clone: "app-1" });
      const reasons = reasonsOf(decision);
      expect(reasons["a/main"]).toEqual([{ code: "pin_mismatch", field: "account" }]);
      expect(reasons["b/main"]).toEqual([{ code: "pin_mismatch", field: "deviceId" }]);
    });

    test("an account pin alone matches the account wherever it is signed in", () => {
      const decision = decide(fleet(), { task: task({ spec: spec({ pin: { account: "org:w" } }) }) });
      const reasons = reasonsOf(decision);
      expect(reasons["a/main"]).toEqual([{ code: "pin_mismatch", field: "account" }]);
      for (const where of ["a/work", "b/main", "c/main"]) expect(reasons[where]).toEqual([]);
      expect(decision.chosen).not.toBeNull();
      expect(decision.chosen).not.toMatchObject({ deviceId: "a", exclave: "main" });
    });

    test("an exclave signed in to no account never matches an account pin", () => {
      const signedOut = machine("a", { exclaves: [exclave("main", null)] });
      const candidate = only(decide([signedOut], { task: task({ spec: spec({ pin: { account: "org:a" } }) }) }));
      expect(candidate.rejected).toContainEqual({ code: "pin_mismatch", field: "account" });
    });

    test("avoided: every exclave of an avoided machine is turned away, the rest are judged as before", () => {
      const decision = decide(fleet(), { task: task({ spec: spec({ avoid: ["a", "b"] }) }) });
      const reasons = reasonsOf(decision);
      for (const where of ["a/main", "a/work", "b/main"]) expect(reasons[where]).toEqual([{ code: "avoided" }]);
      expect(reasons["c/main"]).toEqual([]);
      expect(decision.chosen?.deviceId).toBe("c");
    });

    test("a pin and an avoid list together: each candidate carries every restriction it breaks", () => {
      const restricted = spec({ pin: { deviceId: "a", account: "org:w" }, avoid: ["b"] });
      const decision = decide(fleet(), { task: task({ spec: restricted }) });
      expect(decision.chosen).toEqual({ deviceId: "a", exclave: "work", clone: "app-1" });
      expect(reasonsOf(decision)["b/main"]).toEqual([{ code: "pin_mismatch", field: "deviceId" }, { code: "avoided" }]);
    });

    test("avoiding every machine leaves nothing to choose: the task waits", () => {
      const decision = decide(fleet(), { task: task({ spec: spec({ avoid: ["a", "b", "c"] }) }) });
      expect(decision.chosen).toBeNull();
      expect(decision.candidates.every((c) => c.rejected.some((r) => r.code === "avoided"))).toBe(true);
    });

    test("a machine pin never lifts a limit: the pinned machine keeps its disk, quota and cap reasons, and the others only pin_mismatch", () => {
      const pinned = task({ spec: spec({ pin: { deviceId: "a" } }) });
      const cases: [string, Machine, SchedulerLimits, Task[], string][] = [
        ["disk_low", machine("a", { status: status({ free: 1023, quota: [obs(0)] }) }), {}, [], "disk_low"],
        [
          "quota_over_line",
          machine("a", { status: status({ quota: [obs(0, { h: 95 })] }) }),
          {},
          [],
          "quota_over_line",
        ],
        ["cap_reached", machine("a"), { fleet: 1 }, [held("x", "b")], "cap_reached"],
      ];
      for (const [, held_a, limits, tasks, code] of cases) {
        const decision = decide([held_a, machine("b")], { task: pinned, tasks, limits });
        const reasons = reasonsOf(decision);
        const onA = decision.candidates.find((c) => c.deviceId === "a");
        expect(onA === undefined ? [] : codes(onA)).toContain(code);
        expect(reasons["b/main"]).toEqual(
          code === "cap_reached"
            ? [
                { code: "cap_reached", inFlight: 1, max: 1 },
                { code: "pin_mismatch", field: "deviceId" },
              ]
            : [{ code: "pin_mismatch", field: "deviceId" }],
        );
        expect(decision.chosen).toBeNull();
      }
    });

    test("unrestricted, the same fleet is judged with no restriction reason at all", () => {
      const decision = decide(fleet());
      expect(decision.candidates.every((c) => c.rejected.length === 0)).toBe(true);
      expect(decision.chosen).not.toBeNull();
    });
  });

  test("repo_absent: an exclave with no clone of the task's origin, whatever the local name", () => {
    const candidate = only(decide([machine("a", { repos: [clone("app", "main", "github.com/acme/other")] })]));
    expect(codes(candidate)).toEqual(["repo_absent"]);
    expect(candidate.clone).toBeUndefined();
  });

  test("carried_absent: an exclave without a clone of every repo a successor carries a branch of", () => {
    const SPOKE = "github.com/acme/spoke";
    const carrying = task({
      spec: spec({ carried: [{ repo: SPOKE, remoteBranch: "spoke/work", tip: "c".repeat(40) }] }),
    });
    const hubOnly = only(decide([machine("a")], { task: carrying }));
    expect(codes(hubOnly)).toEqual(["carried_absent"]);
    // A clone of the spoke in another exclave of the same machine is not this exclave's.
    const elsewhere = machine("a", {
      repos: [clone("app", "main"), clone("spoke", "other", SPOKE)],
      exclaves: [exclave("main", "org:a")],
    });
    expect(codes(only(decide([elsewhere], { task: carrying })))).toEqual(["carried_absent"]);
    const both = machine("a", { repos: [clone("app", "main"), clone("spoke", "main", SPOKE)] });
    const decision = decide([both], { task: carrying });
    expect(codes(only(decision))).toEqual([]);
    // The successor runs in its own repo's clone, never the spoke's.
    expect(decision.chosen?.clone).toBe("app");
  });

  test("auth_missing: signed out, or a config dir without a signed-in account", () => {
    expect(codes(only(decide([machine("a", { exclaves: [exclave("main", null)] })])))).toEqual(["auth_missing"]);
    const revoked = machine("a", { exclaves: [exclave("main", "org:a", { authOk: false })] });
    expect(codes(only(decide([revoked])))).toEqual(["auth_missing"]);
  });

  describe("auth_expired — a lapsed login is filtered, an expiring or unreadable one still routes", () => {
    const withAuth = [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.authHealth];
    const lapsed = (extra: Partial<Machine> = {}): Machine =>
      machine("a", { capabilities: withAuth, status: status({ quota: [obs(0)], ax: [0] }), ...extra });

    test("an exclave in ax on a daemon that advertises authHealth is rejected auth_expired, alone", () => {
      const decision = decide([lapsed()]);
      expect(codes(only(decision))).toEqual(["auth_expired"]);
      expect(decision.chosen).toBeNull();
    });

    test("the same status from a daemon without the capability routes: it says nothing about auth", () => {
      const decision = decide([lapsed({ capabilities: [CAPABILITIES.metrics, CAPABILITIES.taskId] })]);
      expect(codes(only(decision))).toEqual([]);
      expect(decision.chosen).not.toBeNull();
    });

    test("an ae time already past rejects; one still ahead (expiring) routes", () => {
      const past = decide([lapsed({ status: status({ quota: [obs(0)], ae: [[0, NOW_S - 1]] }) })]);
      expect(codes(only(past))).toEqual(["auth_expired"]);
      const ahead = decide([lapsed({ status: status({ quota: [obs(0)], ae: [[0, NOW_S + 86_400]] }) })]);
      expect(codes(only(ahead))).toEqual([]);
      expect(ahead.chosen).not.toBeNull();
    });

    test("au (unreadable or not read yet) routes", () => {
      const decision = decide([lapsed({ status: status({ quota: [obs(0)], au: [0] }) })]);
      expect(codes(only(decision))).toEqual([]);
      expect(decision.chosen).not.toBeNull();
    });

    test("a stale status or a disconnected machine says nothing: it routes as before", () => {
      const stale = decide([lapsed({ status: status({ quota: [obs(0)], ax: [0], at: NOW_S - 3600 }) })]);
      expect(codes(only(stale))).not.toContain("auth_expired");
      const gone = decide([lapsed({ connected: false })]);
      expect(codes(only(gone))).not.toContain("auth_expired");
    });

    test("signed out and in ax gives auth_missing alone, never both codes", () => {
      const both = lapsed({ exclaves: [exclave("main", "org:a", { authOk: false })] });
      expect(codes(only(decide([both])))).toEqual(["auth_missing"]);
    });

    test("only the listed exclave of a machine is filtered", () => {
      const two = lapsed({
        exclaves: [exclave("main", "org:a"), exclave("alt", "org:b")],
        repos: [clone("app", "main"), clone("app2", "alt")],
        status: status({ quota: [obs(0), obs(1)], ax: [1] }),
      });
      const decision = decide([two]);
      expect(decision.chosen?.exclave).toBe("main");
      expect(byExclave(decision, "alt")?.rejected).toEqual([{ code: "auth_expired" }]);
    });
  });

  describe("skill_absent — only a name the inventory knows restricts", () => {
    /** Machine `a`: exclave `main` with `triage`, `alt` without, each holding a clone. */
    function skilled(): Machine {
      return machine("a", {
        exclaves: [exclave("main", "org:a", { skills: ["triage"] }), exclave("alt", "org:b")],
        repos: [clone("app", "main"), clone("app2", "alt")],
        status: status({ quota: [obs(0), obs(1)] }),
      });
    }

    function reasonsBy(decision: Decision): Record<string, string[]> {
      return Object.fromEntries(decision.candidates.map((c) => [c.exclave ?? "", codes(c)]));
    }

    test("a declared skill restricts to the exclave that has it", () => {
      const decision = decide([skilled()], { task: task({ spec: spec({ skill: "triage" }) }) });
      expect(decision.chosen?.exclave).toBe("main");
      expect(byExclave(decision, "alt")?.rejected).toEqual([{ code: "skill_absent", skill: "triage" }]);
    });

    test("a prompt's /name is the declaration; declared wins over it", () => {
      const prompted = decide([skilled()], { task: task({ spec: spec({ prompt: "/triage the fix" }) }) });
      expect(reasonsBy(prompted)).toEqual({ main: [], alt: ["skill_absent"] });
      const declared = machine("a", {
        exclaves: [exclave("main", "org:a", { skills: ["triage"] }), exclave("alt", "org:b", { skills: ["plan"] })],
        repos: [clone("app", "main"), clone("app2", "alt")],
        status: status({ quota: [obs(0), obs(1)] }),
      });
      const both = decide([declared], { task: task({ spec: spec({ skill: "plan", prompt: "/triage it" }) }) });
      expect(reasonsBy(both)).toEqual({ main: ["skill_absent"], alt: [] });
    });

    test("a /name token anywhere restricts: after whitespace, trailing punctuation stripped", () => {
      for (const prompt of [
        "please /triage this",
        "/triage, then tag",
        " /triage",
        "(see /triage)",
        "/triage\nmore",
        "a\n/triage.",
        "/triage: release 1.2",
        "run `/triage`",
        '"/triage"',
        "(/triage)",
        "[/triage]",
        "'/triage'",
      ]) {
        expect(reasonsBy(decide([skilled()], { task: task({ spec: spec({ prompt }) }) }))).toEqual({
          main: [],
          alt: ["skill_absent"],
        });
      }
      const decision = decide([skilled()], { task: task({ spec: spec({ prompt: "/triage, then tag" }) }) });
      expect(byExclave(decision, "alt")?.rejected).toEqual([{ code: "skill_absent", skill: "triage" }]);
    });

    test("not tokens: a bare slash, a path, and/or, a URL, a second slash, or no slash restricts nothing", () => {
      for (const prompt of [
        "/",
        "/\n",
        "/tmp/x is broken",
        "and/or triage",
        "https://a/triage",
        "/triage/x",
        "triage",
        "/...",
      ]) {
        expect(reasonsBy(decide([skilled()], { task: task({ spec: spec({ prompt }) }) }))).toEqual({
          main: [],
          alt: [],
        });
      }
    });

    test("a plugin:name token keeps its colon mid-token", () => {
      const plugin = machine("a", {
        exclaves: [exclave("main", "org:a", { skills: ["plug:triage"] }), exclave("alt", "org:b")],
        repos: [clone("app", "main"), clone("app2", "alt")],
        status: status({ quota: [obs(0), obs(1)] }),
      });
      const decision = decide([plugin], { task: task({ spec: spec({ prompt: "run /plug:triage now" }) }) });
      expect(reasonsBy(decision)).toEqual({ main: [], alt: ["skill_absent"] });
    });

    test("every known token is required; skill_absent names the first one missing in prompt order", () => {
      const fleet = machine("a", {
        exclaves: [
          exclave("a", "org:a", { skills: ["triage"] }),
          exclave("b", "org:b", { skills: ["triage"] }),
          exclave("c", "org:c"),
        ],
        repos: [
          { ...clone("app-a", "a"), skills: ["deploy"] },
          clone("app-b", "b"),
          { ...clone("app-c", "c"), skills: ["deploy"] },
        ],
        status: status({ quota: [obs(0), obs(1), obs(2)] }),
      });
      const decision = decide([fleet], { task: task({ spec: spec({ prompt: "/triage then /deploy" }) }) });
      expect(byExclave(decision, "a")?.rejected).toEqual([]);
      expect(byExclave(decision, "b")?.rejected).toEqual([{ code: "skill_absent", skill: "deploy" }]);
      expect(byExclave(decision, "c")?.rejected).toEqual([{ code: "skill_absent", skill: "triage" }]);
    });

    test("the clone with every required skill is chosen over the first match", () => {
      const project = machine("a", {
        exclaves: [exclave("main", "org:a", { skills: ["triage"] })],
        repos: [clone("app", "main"), { ...clone("app-2", "main"), skills: ["deploy"] }],
        status: status({ quota: [obs(0)] }),
      });
      const decision = decide([project], { task: task({ spec: spec({ prompt: "/triage then /deploy" }) }) });
      expect(decision.chosen?.clone).toBe("app-2");
    });

    test("an earlier unknown token does not mask a later known one", () => {
      const decision = decide([skilled()], {
        task: task({ spec: spec({ prompt: "/tmp then /review then /triage" }) }),
      });
      expect(reasonsBy(decision)).toEqual({ main: [], alt: ["skill_absent"] });
    });

    test("a declared skill the inventory does not know passes, and does not fall back to the prompt", () => {
      const decision = decide([skilled()], { task: task({ spec: spec({ skill: "nope", prompt: "/triage it" }) }) });
      expect(reasonsBy(decision)).toEqual({ main: [], alt: [] });
    });

    test("an unknown name passes everywhere: a built-in, a plugin's, a typo", () => {
      for (const prompt of ["/review", "/plugin:triage", "/shp"]) {
        expect(reasonsBy(decide([skilled()], { task: task({ spec: spec({ prompt }) }) }))).toEqual({
          main: [],
          alt: [],
        });
      }
    });

    test("an offline machine's inventory still makes the name known", () => {
      const holder = machine("b", { connected: false, exclaves: [exclave("main", "org:b", { skills: ["triage"] })] });
      const decision = decide([machine("a"), holder], { task: task({ spec: spec({ prompt: "/triage" }) }) });
      expect(decision.chosen).toBeNull();
      expect(codes(decision.candidates.find((c) => c.deviceId === "a") ?? only(decision))).toEqual(["skill_absent"]);
    });

    test("a project skill passes the clone that has it, on any exclave, and is known through it", () => {
      const project = machine("a", {
        exclaves: [exclave("main", "org:a"), exclave("alt", "org:b")],
        repos: [{ ...clone("app", "main"), skills: ["deploy"] }, clone("app2", "alt")],
        status: status({ quota: [obs(0), obs(1)] }),
      });
      const decision = decide([project], { task: task({ spec: spec({ prompt: "/deploy" }) }) });
      expect(reasonsBy(decision)).toEqual({ main: [], alt: ["skill_absent"] });
    });

    test("with a project skill, the clone that has it is the candidate's clone, not the first match", () => {
      const project = machine("a", {
        exclaves: [exclave("main", "org:a")],
        repos: [clone("app", "main"), { ...clone("app-2", "main"), skills: ["deploy"] }],
        status: status({ quota: [obs(0)] }),
      });
      const withSkill = decide([project], { task: task({ spec: spec({ prompt: "/deploy" }) }) });
      expect(withSkill.chosen?.clone).toBe("app-2");
      const without = decide([project], { task: task({ spec: spec({ prompt: "do it" }) }) });
      expect(without.chosen?.clone).toBe("app");
    });

    test("an exclave's own skill leaves the clone choice at the first match", () => {
      const project = machine("a", {
        exclaves: [exclave("main", "org:a", { skills: ["triage"] })],
        repos: [clone("app", "main"), { ...clone("app-2", "main"), skills: ["triage"] }],
        status: status({ quota: [obs(0)] }),
      });
      expect(decide([project], { task: task({ spec: spec({ skill: "triage" }) }) }).chosen?.clone).toBe("app");
    });

    test("mixed versions: a clone without skills is rejected beside a newer clone that advertises the project skill", () => {
      const older = machine("old", {
        exclaves: [exclave("main", "org:o")],
        repos: [clone("app", "main")], // a daemon predating RepoEntry.skills
        status: status({ quota: [obs(0)] }),
      });
      const newer = machine("new", {
        exclaves: [exclave("main", "org:n")],
        repos: [{ ...clone("app", "main"), skills: ["deploy"] }],
        status: status({ quota: [obs(0)] }),
      });
      const decision = decide([older, newer], { task: task({ spec: spec({ prompt: "/deploy" }) }) });
      expect(decision.chosen?.deviceId).toBe("new");
      expect(codes(decision.candidates.find((c) => c.deviceId === "old") ?? only(decision))).toEqual(["skill_absent"]);
    });

    test("another repo's project skill is not in this task's inventory", () => {
      const other = machine("b", {
        repos: [{ ...clone("lib", "main", "github.com/acme/lib"), skills: ["deploy"] }],
      });
      const decision = decide([machine("a"), other], { task: task({ spec: spec({ prompt: "/deploy" }) }) });
      expect(decision.chosen?.deviceId).toBe("a");
      expect(codes(decision.candidates.find((c) => c.deviceId === "a") ?? only(decision))).toEqual([]);
    });

    test("an exclave without the repo's clone records both reasons", () => {
      const bare = machine("a", { repos: [], exclaves: [exclave("main", "org:a")] });
      const decision = decide([bare, machine("b", { exclaves: [exclave("main", "org:b", { skills: ["triage"] })] })], {
        task: task({ spec: spec({ skill: "triage" }) }),
      });
      expect(decision.chosen?.deviceId).toBe("b");
      expect(codes(decision.candidates.find((c) => c.deviceId === "a") ?? only(decision))).toEqual([
        "repo_absent",
        "skill_absent",
      ]);
    });
  });

  describe("quota_unknown — never scored as 0%", () => {
    test("an account no status carries is filtered, even where 0% would have won", () => {
      const unobserved = machine("idle", { status: status({ cpu: 0, mem: 0 }) });
      const busy = machine("busy", { status: status({ cpu: 60, mem: 60, quota: [obs(0, { h: 60, d: 60 })] }) });
      const decision = decide([unobserved, busy]);
      expect(decision.chosen?.deviceId).toBe("busy");
      const idle = decision.candidates.find((c) => c.deviceId === "idle");
      expect(idle?.rejected).toEqual([{ code: "quota_unknown", why: "unobserved" }]);
      expect(idle?.score).toBeUndefined();
    });

    test("the fleet quota record informs an account no status carries — its observer may have left the registry", () => {
      const unobserved = machine("idle", { status: status({ cpu: 0, mem: 0 }) });
      const reading = { h: 30, d: 20, s: "cache" as const, at: NOW_S - 120 };
      const fleetQuota = [{ accountId: "org:idle", observer: "retired", reading }];
      const decision = route({
        task: task(),
        machines: [unobserved],
        tasks: [],
        now: NOW,
        config: DEFAULT_CONFIG,
        fleetQuota,
      });
      const candidate = only(decision);
      expect(candidate.rejected).toEqual([]);
      expect(candidate.quota).toEqual({ observedAt: NOW_S - 120, observer: "retired", source: "cache" });
      expect(decision.chosen?.deviceId).toBe("idle");
    });

    test("an observation with no window in it is no reading", () => {
      const empty = machine("a", { status: status({ quota: [{ x: 0, s: "cache", at: NOW_S }] }) });
      expect(only(decide([empty])).rejected).toEqual([{ code: "quota_unknown", why: "unobserved" }]);
    });

    test("trimmed out of a hosting status, with only an older reading elsewhere", () => {
      const trimmed = machine("a", {
        exclaves: [exclave("main", "org:a"), exclave("work", "org:shared")],
        repos: [clone("app", "work")],
        status: status({ quota: [obs(0)], tr: 1 }),
      });
      const older = machine("b", {
        connected: false,
        exclaves: [exclave("main", "org:shared")],
        repos: [],
        status: status({ at: NOW_S - 600, quota: [obs(0, { at: NOW_S - 600 })] }),
      });
      const candidate = decide([trimmed, older]).candidates.find((c) => c.exclave === "work");
      expect(candidate?.rejected).toEqual([{ code: "quota_unknown", why: "trimmed" }]);
    });

    test("trimmed, but a reading newer than the trimmed status exists: known", () => {
      const trimmed = machine("a", {
        exclaves: [exclave("main", "org:a"), exclave("work", "org:shared")],
        repos: [clone("app", "work")],
        status: status({ at: NOW_S - 30, quota: [obs(0)], tr: 1 }),
      });
      const newer = machine("b", {
        exclaves: [exclave("main", "org:shared")],
        repos: [],
        status: status({ quota: [obs(0, { at: NOW_S - 5 })] }),
      });
      const candidate = decide([trimmed, newer]).candidates.find((c) => c.exclave === "work");
      expect(candidate?.rejected).toEqual([]);
      expect(candidate?.quota?.observer).toBe("b");
    });

    test("a trimmed status that still carries the account leaves it known", () => {
      const candidate = only(decide([machine("a", { status: status({ quota: [obs(0)], tr: 0 }) })]));
      expect(candidate.rejected).toEqual([]);
    });
  });

  describe("quota_over_line", () => {
    test("projected usage — current plus the estimate — over 90% filters", () => {
      const at85 = only(decide([machine("a", { status: status({ quota: [obs(0, { h: 85 })] }) })]));
      expect(at85.rejected).toEqual([]);
      const at86 = only(decide([machine("a", { status: status({ quota: [obs(0, { h: 86 })] }) })]));
      expect(at86.rejected).toEqual([{ code: "quota_over_line", window: "5h", projectedPct: 91 }]);
    });

    test("every in-flight task on the account adds an estimate", () => {
      // A weekly takes the 7d estimate, 1% each: 89 + 1 + 1.
      const fleet = [machine("a", { status: status({ quota: [obs(0, { d: 89 })] }) })];
      expect(only(decide(fleet, { tasks: [held("x", "a")] })).rejected).toEqual([
        { code: "quota_over_line", window: "7d", projectedPct: 91 },
      ]);
      expect(only(decide(fleet)).rejected).toEqual([]);
    });

    test("a per-model weekly binds only that model's tasks", () => {
      const premium = exclave("main", "org:a", { seatTier: "team_tier_1" });
      const fleet = [
        machine("a", { exclaves: [premium], status: status({ quota: [obs(0, { w: [{ m: "Fable", p: 92 }] })] }) }),
      ];
      const fable = decide(fleet, { task: task({ spec: spec({ model: "claude-fable-5-1[1m]" }) }) });
      expect(only(fable).rejected).toEqual([{ code: "quota_over_line", window: "7d Fable", projectedPct: 93 }]);
      // A full Fable week leaves Opus work free, and does not weigh on its score either.
      const opus = only(decide(fleet));
      expect(opus.rejected).toEqual([]);
      const unread = only(decide([machine("a", { exclaves: [premium] })]));
      expect(opus.score?.components.accountPressure).toBe(unread.score?.components.accountPressure);
    });

    test("only another model's weekly read is unknown, never 0%", () => {
      const reading = obs(0, { h: undefined, d: undefined, w: [{ m: "Fable", p: 10 }] });
      const fleet = [machine("a", { status: status({ quota: [reading] }) })];
      expect(only(decide(fleet)).rejected).toEqual([{ code: "quota_unknown", why: "unobserved" }]);
    });

    test("a window resetting within 15 min counts as empty; one past its reset reads 0%", () => {
      const soon = obs(0, { h: 99, hr: NOW_S + 14 * 60 });
      expect(only(decide([machine("a", { status: status({ quota: [soon] }) })])).rejected).toEqual([]);
      const later = obs(0, { h: 99, hr: NOW_S + 16 * 60 });
      expect(codes(only(decide([machine("a", { status: status({ quota: [later] }) })])))).toEqual(["quota_over_line"]);
      const past = obs(0, { h: 99, hr: NOW_S - 1, at: NOW_S - 6 * 3600 });
      expect(only(decide([machine("a", { status: status({ quota: [past] }) })])).rejected).toEqual([]);
    });

    test("extra usage on: not filtered, scored, and flagged as a credits spill", () => {
      const fleet = [
        machine("a", {
          exclaves: [exclave("main", "org:a", { extraUsageEnabled: true })],
          status: status({ quota: [obs(0, { h: 95 })] }),
        }),
      ];
      const candidate = only(decide(fleet));
      expect(candidate.rejected).toEqual([]);
      expect(candidate.spill).toEqual({ window: "5h", projectedPct: 100 });
      expect(candidate.score).toBeDefined();
    });

    test("a spill is spending only on a window already full; past the line alone is a forecast", () => {
      const spill = (reading: Parameters<typeof obs>[1]): Candidate["spill"] =>
        only(
          decide([
            machine("a", {
              exclaves: [exclave("main", "org:a", { extraUsageEnabled: true })],
              status: status({ quota: [obs(0, reading)] }),
            }),
          ]),
        ).spill;
      expect(spill({ h: 95 })).toEqual({ window: "5h", projectedPct: 100 });
      expect(spill({ h: 100 })).toEqual({ window: "5h", projectedPct: 105, spending: true });
      // The full window is the one named, even under another that projects higher.
      expect(spill({ h: 99, d: 100 })).toEqual({ window: "7d", projectedPct: 101, spending: true });
      // A full window resetting within the grace reads as empty, as it does for the line.
      expect(spill({ h: 100, hr: NOW_S + 14 * 60, d: 95 })).toEqual({ window: "7d", projectedPct: 96 });
    });

    // Spending credits that are already at the cap would launch a task that can't run.
    test("extra usage on but credits spent: filtered, never spilled; credits unreported still spill", () => {
      const over = (credits: { c?: number; cu?: number; cl?: number; at?: number }): ReturnType<typeof only> =>
        only(
          decide([
            machine("a", {
              exclaves: [exclave("main", "org:a", { extraUsageEnabled: true })],
              status: status({ quota: [obs(0, { h: 95, ...credits })] }),
            }),
          ]),
        );
      const spent = over({ c: 100 });
      expect(spent.rejected).toEqual([
        { code: "quota_over_line", window: "5h", projectedPct: 100, creditsSpent: true },
      ]);
      expect(spent.spill).toBeUndefined();
      expect(over({ c: 99 }).spill).toEqual({ window: "5h", projectedPct: 100 });
      expect(over({}).spill).toEqual({ window: "5h", projectedPct: 100 });
      // The amounts decide when present: the percent rounds, so 100 there can leave credits to spend.
      expect(over({ c: 100, cu: 4980, cl: 5000 }).spill).toEqual({ window: "5h", projectedPct: 100 });
      expect(over({ c: 100, cu: 5000, cl: 5000 }).spill).toBeUndefined();
      // Credits reset at 00:00 UTC on the 1st: last month's spent reads as unknown, not spent.
      const lastMonth = Date.UTC(2027, 0, 1) / 1000 - 1;
      expect(over({ c: 100, cu: 5000, cl: 5000, at: lastMonth }).spill).toEqual({ window: "5h", projectedPct: 100 });
    });

    test("extra usage unknown (null) reads as off", () => {
      const fleet = [
        machine("a", {
          exclaves: [exclave("main", "org:a", { extraUsageEnabled: null })],
          status: status({ quota: [obs(0, { h: 95 })] }),
        }),
      ];
      expect(codes(only(decide(fleet)))).toEqual(["quota_over_line"]);
    });
  });

  test("cap_reached: the session limit counts every in-flight task, reserved included", () => {
    const tasks = [held("x", "b"), held("y", "b", "reserved"), task({ id: "z", state: "done" })];
    const candidate = only(decide([machine("a")], { tasks, limits: { fleet: 2 } }));
    expect(candidate.rejected).toEqual([{ code: "cap_reached", inFlight: 2, max: 2 }]);
  });

  describe("with no limit set", () => {
    test("nothing caps the fleet: a ninth task on one account places", () => {
      const tasks = ["s", "t", "u", "v", "w", "x", "y", "z"].map((id) => held(id, "a"));
      expect(only(decide([machine("a")], { tasks })).rejected).toEqual([]);
      expect(only(decide([machine("a")], { tasks, limits: {} })).rejected).toEqual([]);
    });

    test("an account is bounded by its quota line alone, never by a count", () => {
      const tasks = [held("x", "a"), held("y", "a")];
      const decision = decide([twoAccounts()], { tasks, limits: { fleet: 3 } });
      expect(decision.candidates.flatMap((c) => c.rejected)).toEqual([]);
    });
  });

  test("a session limit of 0, an unreadable record's, holds every task and run-now alone passes it", () => {
    const held0 = only(decide([machine("a")], { limits: { fleet: 0 } }));
    expect(held0.rejected).toEqual([{ code: "cap_reached", inFlight: 0, max: 0 }]);
    const forced = route({
      task: task(),
      machines: [machine("a")],
      tasks: [],
      now: NOW,
      config: DEFAULT_CONFIG,
      limits: { fleet: 0 },
      runNow: true,
    });
    expect(only(forced).rejected).toEqual([]);
  });

  describe("a released task holds no slot", () => {
    // The leader's to say why; here machine `s` is asleep, and these are its tasks.
    const released = new Set(["x", "y"]);

    test("in flight, reserved included, it leaves the fleet count; the rest still count", () => {
      const tasks = [held("x", "s"), held("y", "s", "reserved"), held("z", "b")];
      const candidate = only(decide([machine("a")], { tasks, limits: { fleet: 1 }, released }));
      expect(candidate.rejected).toEqual([{ code: "cap_reached", inFlight: 1, max: 1 }]);
      expect(only(decide([machine("a")], { tasks, limits: { fleet: 2 }, released })).rejected).toEqual([]);
    });

    test("an old record's batch bound is gone: the next member meets only what the caps define", () => {
      // Raw, as an older writer sealed it, through the parser every reader uses.
      const member = (id: string, index: number, strategy: unknown, fields: Record<string, unknown> = {}): Task => {
        const body = parseTask({
          id,
          spec: { ...spec(), batch: { id: "b1", index, strategy } },
          state: "ready",
          createdAt: NOW,
          ...fields,
        });
        if (body === null) throw new Error(`${id} does not parse`);
        return body;
      };
      for (const strategy of [{ mode: "parallel", max: 1 }, { mode: "sequential" }]) {
        const running = member("x", 0, strategy, {
          state: "running",
          assignment: { deviceId: "s", exclave: "main", clone: "app" },
        });
        const next = member("n", 1, strategy);
        const one = { task: next, tasks: [running], limits: { fleet: 1 } };
        // Asleep past the grace, the first holds no slot and nothing else holds the next.
        expect(only(decide([machine("a")], { ...one, released })).rejected).toEqual([]);
        // Awake, it holds the global slot as any task does, and nothing batch-shaped.
        expect(only(decide([machine("a")], one)).rejected).toEqual([{ code: "cap_reached", inFlight: 1, max: 1 }]);
      }
    });
  });

  describe("paused", () => {
    const fleet = [machine("a"), machine("b")];

    test("a whole-queue hold rejects every candidate", () => {
      const decision = route({
        task: task(),
        machines: fleet,
        tasks: [],
        now: NOW,
        config: DEFAULT_CONFIG,
        holds: [{ until: "resume", at: NOW - 1 }],
      });
      expect(decision.chosen).toBeNull();
      expect(decision.candidates.map((c) => c.rejected)).toEqual([
        [{ code: "paused", until: "resume", scope: "queue" }],
        [{ code: "paused", until: "resume", scope: "queue" }],
      ]);
    });

    test("run-now lifts the whole-queue hold, never an account's", () => {
      const holds = [
        { until: "resume", at: NOW - 1 },
        { account: "org:a", until: "resume", at: NOW - 1 },
      ] as const;
      const decision = route({
        task: task(),
        machines: fleet,
        tasks: [],
        now: NOW,
        config: DEFAULT_CONFIG,
        holds,
        runNow: true,
      });
      expect(decision.chosen?.deviceId).toBe("b");
      expect(decision.candidates.find((c) => c.deviceId === "a")?.rejected).toEqual([
        { code: "paused", until: "resume", scope: "account" },
      ]);
    });

    test("run-now keeps a whole-queue hold that stands in for an unreadable record", () => {
      const holds = [{ until: "resume", at: NOW - 1 }] as const;
      const decision = route({
        task: task(),
        machines: fleet,
        tasks: [],
        now: NOW,
        config: DEFAULT_CONFIG,
        holds,
        runNow: true,
        pauseUnread: true,
      });
      expect(decision.chosen).toBeNull();
    });

    test("an account hold rejects that account's candidates only; an expired reset hold none", () => {
      const holds = [
        { account: "org:a", until: "reset", at: NOW - 10, resumeAt: NOW + 1 },
        { account: "org:b", until: "reset", at: NOW - 10, resumeAt: NOW },
      ] as const;
      const decision = route({ task: task(), machines: fleet, tasks: [], now: NOW, config: DEFAULT_CONFIG, holds });
      expect(decision.chosen?.deviceId).toBe("b");
      expect(decision.candidates.find((c) => c.deviceId === "a")?.rejected).toEqual([
        { code: "paused", until: "reset", scope: "account" },
      ]);
    });
  });

  describe("accountResetAt", () => {
    test("over the line: the latest reset among the full windows, not an earlier one that leaves it full", () => {
      expect(resetOf(obs(0, { h: 10, hr: NOW_S + 3600, d: 95, dr: NOW_S + 86_400 }))).toBe((NOW_S + 86_400) * 1000);
      expect(resetOf(obs(0, { h: 95, hr: NOW_S + 3600, d: 10, dr: NOW_S + 86_400 }))).toBe((NOW_S + 3600) * 1000);
    });

    test("in-flight tasks on the account count, as routing counts them", () => {
      const reading = machine("a", {
        status: status({ quota: [obs(0, { h: 78, hr: NOW_S + 7200, d: 40, dr: NOW_S + 3600 })] }),
      });
      const running = (id: string): Task =>
        task({ id, state: "running", assignment: { deviceId: "a", exclave: "main", clone: "app" } });
      const inFlight = [running("x"), running("y"), running("z")];
      // 78% plus four tasks of 5% crosses the 90% line in 5h: its reset, the latest of the full ones.
      expect(accountResetAt("org:a", [reading], inFlight, NOW, DEFAULT_CONFIG)).toBe((NOW_S + 7200) * 1000);
      // Alone it is under the line everywhere: the earliest reset.
      expect(accountResetAt("org:a", [reading], [], NOW, DEFAULT_CONFIG)).toBe((NOW_S + 3600) * 1000);
      // Released: they hold no projected usage, as in routing.
      expect(accountResetAt("org:a", [reading], inFlight, NOW, DEFAULT_CONFIG, [], new Set(["x", "y", "z"]))).toBe(
        (NOW_S + 3600) * 1000,
      );
    });

    test("a standard tier's estimate is scaled, as routing scales it", () => {
      // 70% plus one standard-tier task (25%) crosses the line in 5h; on premium it is under everywhere.
      expect(accountResetAt("org:a", [seatReading("team_standard")], [], NOW, DEFAULT_CONFIG)).toBe(
        (NOW_S + 7200) * 1000,
      );
      expect(accountResetAt("org:a", [seatReading("team_tier_1")], [], NOW, DEFAULT_CONFIG)).toBe(
        (NOW_S + 3600) * 1000,
      );
    });

    test("a full per-model weekly does not hold the account: its model's tasks are filtered on their own", () => {
      const reading = obs(0, {
        h: 10,
        hr: NOW_S + 3600,
        d: 10,
        dr: NOW_S + 86_400,
        w: [{ m: "Fable", p: 99, r: NOW_S + 7200 }],
      });
      expect(resetOf(reading)).toBe((NOW_S + 3600) * 1000);
    });

    test("under the line: the earliest reset still ahead", () => {
      expect(resetOf(obs(0, { h: 10, hr: NOW_S - 60, d: 10, dr: NOW_S + 86_400 }))).toBe((NOW_S + 86_400) * 1000);
    });

    test("unknown: no reading, a full window with no reset, or every reset past", () => {
      expect(accountResetAt("org:zz", [machine("a")], [], NOW, DEFAULT_CONFIG)).toBeNull();
      expect(resetOf(obs(0, { h: 95, d: 10, dr: NOW_S + 86_400 }))).toBeNull();
      expect(resetOf(obs(0, { h: 10, hr: NOW_S - 60 }))).toBeNull();
    });
  });

  describe("tiers", () => {
    test("a Fable task never lands on a standard tier, even one that may spill into credits", () => {
      for (const model of ["fable", "Fable", "claude-fable-5-1[1m]"]) {
        const decision = decide([bothTiers(10, { extraUsageEnabled: true })], {
          task: task({ spec: spec({ model }) }),
        });
        expect(byExclave(decision, "alt")?.rejected).toEqual([{ code: "model_not_included", model: "fable" }]);
        expect(decision.chosen?.exclave).toBe("main");
      }
    });

    test("an unknown tier — an older daemon's, or an unlisted tier — gets no Fable task, other models as before", () => {
      const fleet = [
        machine("a", {
          exclaves: [exclave("main", "org:a"), exclave("alt", "org:b", { seatTier: "enterprise_whatever" })],
          repos: [clone("app", "main"), clone("app2", "alt")],
          status: status({ quota: [obs(0), obs(1)] }),
        }),
      ];
      const fable = decide(fleet, { task: task({ spec: spec({ model: "fable" }) }) });
      expect(fable.chosen).toBeNull();
      expect(fable.candidates.map(codes)).toEqual([["model_not_included"], ["model_not_included"]]);
      expect(decide(fleet).candidates.map(codes)).toEqual([[], []]);
    });

    test("a standard tier's estimate is 5× a premium one's, in the filter and the score", () => {
      // 70% + 25% crosses the line on standard; 70% + 5% does not on premium.
      const decision = decide([bothTiers(70)]);
      expect(byExclave(decision, "alt")?.rejected).toEqual([
        { code: "quota_over_line", window: "5h", projectedPct: 95 },
      ]);
      expect(byExclave(decision, "main")?.rejected).toEqual([]);
      // Both under the line at the same reading, the standard tier still costs more.
      const level = decide([bothTiers(10)]);
      const premium = byExclave(level, "main")?.score?.components.accountPressure ?? 0;
      const standard = byExclave(level, "alt")?.score?.components.accountPressure ?? 0;
      expect(standard).toBeGreaterThan(premium);
      expect(level.chosen?.exclave).toBe("main");
    });

    test("a weekly takes the 7d estimate, not the 5h one, scaled alike", () => {
      // 41% + 2 × 5% stays well under in 7d; the same reading in 5h is 2 × 25% over.
      expect(only(decide([standardTier(obs(0, { d: 41 }))], { tasks: [held("x", "a")] })).rejected).toEqual([]);
      expect(only(decide([standardTier(obs(0, { h: 41 }))], { tasks: [held("x", "a")] })).rejected).toEqual([
        { code: "quota_over_line", window: "5h", projectedPct: 91 },
      ]);
      // 85% + 2 × 5% crosses only if the 7d estimate is scaled too; unscaled it would be 87%.
      expect(only(decide([standardTier(obs(0, { d: 85 }))], { tasks: [held("x", "a")] })).rejected).toEqual([
        { code: "quota_over_line", window: "7d", projectedPct: 95 },
      ]);
    });

    test("in-flight tasks on a standard tier each count at its scaled estimate", () => {
      const standard = standardTier(obs(0, { h: 20 }));
      // 20% + 2 × 25% is under; one more in flight makes it 95%. The line is the tier's only bound.
      expect(only(decide([standard], { tasks: [held("x", "a")] })).rejected).toEqual([]);
      expect(only(decide([standard], { tasks: [held("x", "a"), held("y", "a")] })).rejected).toEqual([
        { code: "quota_over_line", window: "5h", projectedPct: 95 },
      ]);
    });
  });

  test("every reason that applies is recorded, not just the first", () => {
    const candidate = only(
      decide([machine("a", { connected: false, capabilities: [], exclaves: [exclave("main", null)], repos: [] })]),
    );
    expect(codes(candidate)).toEqual(["offline", "task_id_unsupported", "repo_absent", "auth_missing"]);
  });
});

describe("score", () => {
  test("account_pressure: the convex cost at projected usage, worst window wins", () => {
    // 45% + 5% = 50% → (0.5/0.5)² = 1; the 7d window at 20% + 1% costs (0.21/0.79)² ≈ 0.07.
    const candidate = only(decide([machine("a", { status: status({ quota: [obs(0, { h: 45, d: 20 })] }) })]));
    expect(candidate.score?.components.accountPressure).toBeCloseTo(1, 10);
  });

  test("account_pressure: a weekly adds the 7d estimate, scaled to the tier", () => {
    // 7d: 80% + 5% = 85% outweighs 5h's 0% + 25%; the 5h estimate there would cap at 99% and cost 9801.
    const candidate = only(decide([standardTier(obs(0, { h: 0, d: 80 }))]));
    expect(candidate.score?.components.accountPressure).toBeCloseTo((0.85 / 0.15) ** 2, 10);
  });

  test("account_pressure: discounted by the share of the window still to run", () => {
    const halfway = obs(0, { h: 45, d: 0, hr: NOW_S + 2.5 * 3600 });
    const candidate = only(decide([machine("a", { status: status({ quota: [halfway] }) })]));
    expect(candidate.score?.components.accountPressure).toBeCloseTo(0.5, 10);
  });

  test("account_pressure: the emptier account wins at equal load", () => {
    const decision = decide([
      machine("full", { status: status({ quota: [obs(0, { h: 70 })] }) }),
      machine("fresh", { status: status({ quota: [obs(0, { h: 20 })] }) }),
    ]);
    expect(decision.chosen?.deviceId).toBe("fresh");
    expect(decision.candidates.map((c) => c.deviceId)).toEqual(["fresh", "full"]);
  });

  test("machine pressure: scored cpu linear and memory convex, recorded as the joint max; disk never scores", () => {
    const candidate = only(decide([machine("a", { status: status({ cpu: 30, mem: 70, disk: 99, quota: [obs(0)] }) })]));
    expect(candidate.score?.components.machinePressure).toBe(0.7);
    const accountCost = candidate.score?.components.accountPressure ?? Number.NaN;
    expect(candidate.score?.total).toBeCloseTo(accountCost + 2 * 0.3 + (0.7 / 0.3) ** 2, 10);
    const decision = decide([
      machine("busy", { status: status({ cpu: 90, quota: [obs(0)] }) }),
      machine("calm", { status: status({ cpu: 5, disk: 95, quota: [obs(0)] }) }),
    ]);
    expect(decision.chosen?.deviceId).toBe("calm");
  });

  test("memory outweighs cpu: a machine pegged on cpu beats one at 80% memory", () => {
    const decision = decide([
      machine("full", { status: status({ cpu: 1, mem: 80, quota: [obs(0)] }) }),
      machine("pegged", { status: status({ cpu: 100, mem: 20, quota: [obs(0)] }) }),
    ]);
    expect(decision.chosen?.deviceId).toBe("pegged");
  });

  test("an unreported mem scores as 0, an unreported cpu likewise", () => {
    const total = (s: MachineStatus) => {
      const score = only(decide([machine("a", { status: s })])).score;
      return (score?.total ?? Number.NaN) - (score?.components.accountPressure ?? Number.NaN);
    };
    const { mem: _mem, ...noMem } = status({ cpu: 40, quota: [obs(0)] });
    expect(total(noMem)).toBeCloseTo(2 * 0.4, 10);
    const { cpu: _cpu, ...noCpu } = status({ mem: 50, quota: [obs(0)] });
    expect(total(noCpu)).toBeCloseTo(1, 10);
  });

  test("dependency_distance: 0 at the base, 0.25 another exclave on its machine, 0.5 elsewhere", () => {
    const fleet = [
      machine("a", {
        exclaves: [exclave("main", "org:a"), exclave("work", "org:a")],
        repos: [clone("app", "main"), clone("app-1", "work")],
        status: status({ quota: [obs(0), obs(1)] }),
      }),
      machine("b"),
    ];
    const decision = decide(fleet, { task: task({ spec: spec({ base: { deviceId: "a", exclave: "work" } }) }) });
    const distance = Object.fromEntries(
      decision.candidates.map((c) => [`${c.deviceId}/${c.exclave}`, c.score?.components.dependencyDistance]),
    );
    expect(distance).toEqual({ "a/work": 0, "a/main": 0.25, "b/main": 0.5 });
    expect(decision.chosen?.exclave).toBe("work");
  });

  test("queue_pressure: in-flight scheduler tasks on the machine, reservations included", () => {
    const decision = decide([machine("a"), machine("b")], { tasks: [held("x", "a"), held("y", "a", "reserved")] });
    const pressure = Object.fromEntries(
      decision.candidates.map((c) => [c.deviceId, c.score?.components.queuePressure]),
    );
    expect(pressure).toEqual({ a: 2, b: 0 });
    expect(decision.chosen?.deviceId).toBe("b");
  });

  test("weights come from config, and the total is their weighted sum", () => {
    const kept = exclave("main", "org:a", { traits: ["atlas", "gpu"], keepFree: ["atlas"] });
    const candidate = only(
      decide([machine("a", { status: status({ cpu: 50, quota: [obs(0, { h: 45, d: 0 })] }), exclaves: [kept] })], {
        tasks: [held("x", "a")],
        config: {
          weights: {
            accountPressure: 2,
            cpuPressure: 3,
            memPressure: 13,
            dependencyDistance: 5,
            queuePressure: 7,
            keepFree: 11,
          },
        },
        task: task({ spec: spec({ requires: ["gpu"] }) }),
      }),
    );
    // A held task on the same account adds a second estimate: 45 + 10 = 55%.
    const account = (0.55 / 0.45) ** 2;
    // The fixture's mem is 10%: (0.1/0.9)².
    expect(candidate.score?.total).toBeCloseTo(2 * account + 3 * 0.5 + 13 * (0.1 / 0.9) ** 2 + 7 * 1 + 11 * 1, 10);
  });

  test("an exact tie goes to the lowest deviceId, then exclave", () => {
    expect(decide([machine("b"), machine("a")]).chosen?.deviceId).toBe("a");
  });
});

describe("stickiness", () => {
  const fleet = [
    machine("owner", { status: status({ cpu: 30, quota: [obs(0)] }) }),
    machine("other", { status: status({ cpu: 10, quota: [obs(0)] }) }),
  ];

  test("without lineage the less loaded machine wins and no bonus applies", () => {
    const decision = decide(fleet);
    expect(decision.chosen?.deviceId).toBe("other");
    expect(decision.candidates.every((c) => c.score?.sticky === 0)).toBe(true);
  });

  test("a continuation goes back to its lineage owner over a small difference", () => {
    const decision = decide(fleet, { task: task({ spec: spec({ lineage: { deviceId: "owner", exclave: "main" } }) }) });
    expect(decision.chosen?.deviceId).toBe("owner");
    expect(decision.candidates[0]?.score?.sticky).toBe(DEFAULT_CONFIG.stickyBonus);
  });

  test("the bonus never overrides a filter", () => {
    const filtered = [machine("owner", { connected: false }), fleet[1]!];
    const decision = decide(filtered, {
      task: task({ spec: spec({ lineage: { deviceId: "owner", exclave: "main" } }) }),
    });
    expect(decision.chosen?.deviceId).toBe("other");
  });
});

describe("keepFree — a score penalty for placing here what does not need this machine's trait", () => {
  const kept = (id: string, extra: Partial<ExclaveInfo> = {}, fields: Partial<Machine> = {}): Machine =>
    machine(id, {
      exclaves: [exclave("main", `org:${id}`, { traits: ["atlas", "gpu"], keepFree: ["atlas"], ...extra })],
      ...fields,
    });
  const plain = (id: string, fields: Partial<Machine> = {}): Machine => machine(id, fields);
  const requiring = (...requires: string[]): Task => task({ spec: spec({ requires }) });
  const scoreOf = (decision: Decision, deviceId: string): Candidate["score"] =>
    decision.candidates.find((c) => c.deviceId === deviceId)?.score;

  test("a task not requiring the trait scores 8 higher with components.keepFree 1", () => {
    const decision = decide([kept("a"), plain("a2", { exclaves: [exclave("main", "org:a")] })]);
    const [penalised, free] = [scoreOf(decision, "a"), scoreOf(decision, "a2")];
    expect(penalised?.components.keepFree).toBe(1);
    expect(free?.components).not.toHaveProperty("keepFree");
    expect((penalised?.total ?? 0) - (free?.total ?? 0)).toBeCloseTo(DEFAULT_CONFIG.weights.keepFree, 10);
    expect(DEFAULT_CONFIG.weights.keepFree).toBe(8);
  });

  test("a task requiring the kept-free trait gets no penalty and no component", () => {
    const score = scoreOf(decide([kept("a")], { task: requiring("atlas") }), "a");
    expect(score?.components).not.toHaveProperty("keepFree");
  });

  test("requiring another trait the exclave carries does not lift it: the machine is still kept free for the first", () => {
    const score = scoreOf(decide([kept("a")], { task: requiring("gpu") }), "a");
    expect(score?.components.keepFree).toBe(1);
  });

  test("several kept-free traits still cost one penalty, and requiring all of them lifts it", () => {
    const three = { traits: ["a1", "a2", "a3"], keepFree: ["a1", "a2", "a3"] };
    const total = (task_: Task): number | undefined => scoreOf(decide([kept("a", three)], { task: task_ }), "a")?.total;
    const none = total(requiring("a1", "a2", "a3"));
    expect(total(task())).toBeCloseTo((none ?? 0) + 8, 10);
    expect(total(requiring("a1"))).toBeCloseTo((none ?? 0) + 8, 10);
    expect(scoreOf(decide([kept("a", three)], { task: requiring("a1") }), "a")?.components.keepFree).toBe(1);
  });

  test("the penalty is per exclave: only the exclave carrying the trait pays", () => {
    const m = machine("a", {
      exclaves: [
        exclave("main", "org:a", { traits: ["atlas"], keepFree: ["atlas"] }),
        exclave("alt", "org:b", { traits: ["atlas"] }),
      ],
      repos: [clone("app", "main"), clone("app2", "alt")],
      status: status({ quota: [obs(0), obs(1)] }),
    });
    const decision = decide([m]);
    const keepFree = (id: string): number | undefined =>
      decision.candidates.find((c) => c.exclave === id)?.score?.components.keepFree;
    expect([keepFree("main"), keepFree("alt")]).toEqual([1, undefined]);
    expect(decision.chosen?.exclave).toBe("alt");
  });

  test("with two otherwise equal machines the other one wins, even when it sorts later", () => {
    const decision = decide([kept("a"), plain("b")]);
    expect(decision.chosen?.deviceId).toBe("b");
  });

  test("never a filter: the kept-free machine takes the task when it is the only candidate", () => {
    expect(decide([kept("a")]).chosen?.deviceId).toBe("a");
    expect(codes(only(decide([kept("a")])))).toEqual([]);
  });

  // The kept-free machine sorts first where it must lose and last where it must win, so the deviceId tie-break
  // never explains the outcome.
  test("fills last: an idle kept-free machine loses to a loaded one, and wins once the other costs more than the penalty", () => {
    const idle = { status: status({ cpu: 0, mem: 0, quota: [obs(0)] }) };
    const loaded = (id: string, fiveHourPct: number): Machine =>
      plain(id, { status: status({ cpu: 100, quota: [obs(0, { h: fiveHourPct })] }) });
    const running = (id: string): Task[] => [held("x", id), held("y", id), held("w", id)];
    // 4 (saturated) + 3 in flight + a little account pressure < 8: still preferred over the idle machine.
    const preferred = decide([kept("a", {}, idle), loaded("z", 10)], { tasks: running("z") });
    expect(preferred.chosen?.deviceId).toBe("z");
    // The same machine on a nearly spent account costs more than the penalty, so the kept-free one wins on score.
    const spent = decide([loaded("a", 60), kept("z", {}, idle)], { tasks: running("a") });
    expect(spent.chosen?.deviceId).toBe("z");
    expect(scoreOf(spent, "z")?.total).toBeLessThan(scoreOf(spent, "a")?.total ?? 0);
  });
});

describe("trait_unhealthy — a carried trait whose probe reads failing", () => {
  const carrying = (fields: Partial<Machine> = {}): Machine =>
    machine("a", {
      exclaves: [exclave("main", "org:a", { traits: ["atlas", "az"] }), exclave("alt", "org:b", { traits: ["az"] })],
      repos: [clone("app", "main"), clone("app2", "alt")],
      status: status({ quota: [obs(0), obs(1)], tf: [[0, 1]] }),
      ...fields,
    });
  const requiring = (...requires: string[]): Task => task({ spec: spec({ requires }) });

  test("a failing probe rejects only the exclave it is on, trait_unhealthy alone", () => {
    const decision = decide([carrying()], { task: requiring("az") });
    expect(byExclave(decision, "main")?.rejected).toEqual([{ code: "trait_unhealthy", trait: "az" }]);
    expect(byExclave(decision, "alt")?.rejected).toEqual([]);
    expect(decision.chosen).toEqual({ deviceId: "a", exclave: "alt", clone: "app2" });
  });

  test("a trait the exclave lacks is trait_absent, never trait_unhealthy: absent wins; both in requires order", () => {
    const decision = decide([carrying()], { task: requiring("atlas", "az") });
    expect(byExclave(decision, "main")?.rejected).toEqual([{ code: "trait_unhealthy", trait: "az" }]);
    expect(byExclave(decision, "alt")?.rejected).toEqual([{ code: "trait_absent", trait: "atlas" }]);
    const both = decide([carrying()], { task: requiring("gpu", "az") });
    expect(byExclave(both, "main")?.rejected).toEqual([
      { code: "trait_absent", trait: "gpu" },
      { code: "trait_unhealthy", trait: "az" },
    ]);
  });

  test("an unknown probe (tu), a stale status and a disconnected machine route: none is a failing reading", () => {
    const unknown = decide([carrying({ status: status({ quota: [obs(0), obs(1)], tu: [[0, 1]] }) })], {
      task: requiring("az"),
    });
    expect(byExclave(unknown, "main")?.rejected).toEqual([]);
    const stale = decide([carrying({ status: status({ quota: [obs(0), obs(1)], tf: [[0, 1]], at: NOW_S - 3600 }) })], {
      task: requiring("az"),
    });
    expect(stale.candidates.flatMap(codes)).not.toContain("trait_unhealthy");
    const gone = decide([carrying({ connected: false })], { task: requiring("az") });
    expect(gone.candidates.flatMap(codes)).not.toContain("trait_unhealthy");
  });

  test("a task that does not require the failing trait is not held by it", () => {
    const decision = decide([carrying()], { task: requiring("atlas") });
    expect(decision.chosen).toEqual({ deviceId: "a", exclave: "main", clone: "app" });
  });
});

describe("trait_absent — a required trait is an exclave's own, and every one is needed", () => {
  const atlas = (): Machine =>
    machine("a", {
      exclaves: [exclave("main", "org:a", { traits: ["atlas", "gpu"] }), exclave("alt", "org:b", { traits: ["gpu"] })],
      repos: [clone("app", "main"), clone("app2", "alt")],
      status: status({ quota: [obs(0), obs(1)] }),
    });
  const plain = (): Machine => machine("b");
  const requiring = (...requires: string[]): Task => task({ spec: spec({ requires }) });

  test("a task requiring atlas places only on the exclave carrying it; the others say what they lack", () => {
    const decision = decide([plain(), atlas()], { task: requiring("atlas") });
    expect(decision.chosen).toEqual({ deviceId: "a", exclave: "main", clone: "app" });
    expect(byExclave(decision, "alt")?.rejected).toEqual([{ code: "trait_absent", trait: "atlas" }]);
    expect(decision.candidates.find((c) => c.deviceId === "b")?.rejected).toEqual([
      { code: "trait_absent", trait: "atlas" },
    ]);
  });

  test("control: the same task without `requires` is rejected for no trait anywhere", () => {
    const decision = decide([plain(), atlas()]);
    expect(decision.candidates.flatMap(codes)).not.toContain("trait_absent");
  });

  test("a task requiring two traits gets one reason per missing trait, in `requires` order", () => {
    const decision = decide([plain(), atlas()], { task: requiring("gpu", "atlas", "az") });
    expect(decision.candidates.find((c) => c.deviceId === "b")?.rejected).toEqual([
      { code: "trait_absent", trait: "gpu" },
      { code: "trait_absent", trait: "atlas" },
      { code: "trait_absent", trait: "az" },
    ]);
    expect(byExclave(decision, "alt")?.rejected).toEqual([
      { code: "trait_absent", trait: "atlas" },
      { code: "trait_absent", trait: "az" },
    ]);
    expect(decision.chosen).toBeNull();
  });

  test("every trait must be on the one exclave: two exclaves splitting them place nothing", () => {
    const split = machine("a", {
      exclaves: [exclave("main", "org:a", { traits: ["atlas"] }), exclave("alt", "org:b", { traits: ["gpu"] })],
      repos: [clone("app", "main"), clone("app2", "alt")],
      status: status({ quota: [obs(0), obs(1)] }),
    });
    const decision = decide([split], { task: requiring("atlas", "gpu") });
    expect(decision.chosen).toBeNull();
    expect(Object.fromEntries(decision.candidates.map((c) => [c.exclave ?? "", codes(c)]))).toEqual({
      main: ["trait_absent"],
      alt: ["trait_absent"],
    });
  });

  test("a pinned task and a run-now route filter too", () => {
    const pinned = decide([plain(), atlas()], {
      task: task({ spec: spec({ requires: ["atlas"], pin: { deviceId: "b" } }) }),
    });
    expect(pinned.chosen).toBeNull();
    expect(pinned.candidates.find((c) => c.deviceId === "b")?.rejected).toEqual([
      { code: "trait_absent", trait: "atlas" },
    ]);
    const runNow = route({
      task: requiring("atlas"),
      machines: [plain()],
      tasks: [],
      now: NOW,
      config: DEFAULT_CONFIG,
      runNow: true,
    });
    expect(runNow.chosen).toBeNull();
    expect(codes(only(runNow))).toEqual(["trait_absent"]);
  });

  test("a continuation whose target lost the trait is rejected there, and nowhere else is the target", () => {
    const capable = [
      CAPABILITIES.metrics,
      CAPABILITIES.taskId,
      CAPABILITIES.continueTask,
      CAPABILITIES.continueSession,
    ];
    const at = { deviceId: "b", exclave: "main", clone: "app" };
    const decision = decide(
      [
        machine("b", { capabilities: capable }),
        machine("a", { capabilities: capable, exclaves: [exclave("main", "org:a", { traits: ["atlas"] })] }),
      ],
      { task: task({ spec: spec({ mode: "continue", requires: ["atlas"], continues: { task: "t-old", at } }) }) },
    );
    expect(decision.chosen).toBeNull();
    expect(decision.candidates.find((c) => c.deviceId === "b")?.rejected).toEqual([
      { code: "trait_absent", trait: "atlas" },
    ]);
  });

  test("a machine whose blob lists no exclave is exclaves_unknown and never judged for traits", () => {
    const blind = machine("c", { exclaves: [] });
    const decision = decide([blind], { task: requiring("atlas") });
    expect(only(decision).exclave).toBeNull();
    expect(codes(only(decision))).not.toContain("trait_absent");
  });

  describe("traitsHolding", () => {
    const holds = (machines: readonly Machine[], requires: string[]): ReturnType<typeof traitsHolding> =>
      traitsHolding(decide(machines, { task: task({ spec: spec({ requires }) }) }), requires);
    const hold = (machines: readonly Machine[], requires: string[]): readonly string[] =>
      holds(machines, requires).map((h) => h.trait);
    const asleep = (id: string, traits?: string[]): Machine =>
      machine(id, {
        connected: false,
        ...(traits === undefined ? {} : { exclaves: [exclave("main", `org:${id}`, { traits })] }),
      });

    test("(a) a place only one trait stops: that trait holds the task", () => {
      // atlas is on a/main, so only az holds, though `plain` lacks both.
      expect(hold([plain(), atlas()], ["atlas", "az"])).toEqual(["az"]);
      // gpu is on every exclave of `a`, so only az holds.
      expect(hold([atlas()], ["gpu", "az"])).toEqual(["az"]);
    });

    test("(b) no machine has it, though other reasons stop every place too", () => {
      expect(hold([asleep("x"), asleep("y")], ["atlas"])).toEqual(["atlas"]);
    });

    test("not held when something was chosen", () => {
      expect(hold([plain(), atlas()], ["atlas"])).toEqual([]);
    });

    test("not held when other reasons block every place and some machine has the trait", () => {
      expect(hold([asleep("x", ["atlas"]), asleep("y")], ["atlas"])).toEqual([]);
    });

    test("an exclave-less machine is ignored: it neither blocks nor makes the trait held", () => {
      expect(hold([machine("c", { exclaves: [] }), asleep("y")], ["atlas"])).toEqual(["atlas"]);
      expect(hold([machine("c", { exclaves: [] })], ["atlas"])).toEqual([]);
    });

    test("a task without requires holds nothing", () => {
      expect(traitsHolding(decide([plain()]), [])).toEqual([]);
    });

    test("why: absent when no machine carries it, unhealthy when the only holder's probe fails", () => {
      expect(holds([plain()], ["atlas"])).toEqual([{ trait: "atlas", why: "absent" }]);
      const failing = machine("a", {
        exclaves: [exclave("main", "org:a", { traits: ["atlas"] })],
        status: status({ quota: [obs(0)], tf: [[0, 0]] }),
      });
      expect(holds([failing], ["atlas"])).toEqual([{ trait: "atlas", why: "unhealthy" }]);
      expect(holds([plain(), failing], ["atlas"])).toEqual([{ trait: "atlas", why: "unhealthy" }]);
    });
  });
});

describe("a continue task", () => {
  const capable = [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.continueTask, CAPABILITIES.continueSession];
  const continuing = (at: { deviceId: string; exclave: string; clone: string }): Task =>
    task({ spec: spec({ mode: "continue", continues: { task: "t-old", at } }) });
  const reasonsOf = (decision: Decision): Record<string, readonly unknown[]> =>
    Object.fromEntries(decision.candidates.map((c) => [`${c.deviceId}/${c.exclave}`, c.rejected]));
  /** `a` is the target; two exclaves, and a second clone of the same repo in `main` that skills would prefer. */
  const fleet = (): Machine[] => [
    machine("a", {
      capabilities: capable,
      exclaves: [exclave("main", "org:a"), exclave("work", "org:w", { skills: ["triage"] })],
      repos: [clone("app", "main"), clone("app-2", "main"), clone("app-w", "work")],
      status: status({ quota: [obs(0), obs(1)] }),
    }),
    machine("b", { capabilities: capable }),
  ];

  test("only the exact machine, exclave and clone is left; the rest say only that it ran elsewhere", () => {
    // `c` has no clone of the repo at all: still elsewhere alone, since that is the reason it is not the target.
    const bare = machine("c", { capabilities: capable, repos: [] });
    const decision = decide([...fleet(), bare], {
      task: continuing({ deviceId: "a", exclave: "main", clone: "app-2" }),
    });
    expect(decision.chosen).toEqual({ deviceId: "a", exclave: "main", clone: "app-2" });
    const reasons = reasonsOf(decision);
    expect(reasons["a/main"]).toEqual([]);
    // Each of these has a clone of the repo, just not the named one: no `repo_absent` claiming otherwise.
    expect(reasons["a/work"]).toEqual([{ code: "continue_elsewhere" }]);
    expect(reasons["b/main"]).toEqual([{ code: "continue_elsewhere" }]);
    expect(reasons["c/main"]).toEqual([{ code: "continue_elsewhere" }]);
  });

  test("the named clone is judged on its own skills: another clone's project skill does not stand in", () => {
    const at = { deviceId: "a", exclave: "main", clone: "app-2" };
    const withSkill = [{ ...clone("app", "main"), skills: ["triage"] }, clone("app-2", "main")];
    const decision = decide(
      [machine("a", { capabilities: capable, repos: withSkill, exclaves: [exclave("main", "org:a")] })],
      { task: task({ spec: spec({ mode: "continue", prompt: "/triage it", continues: { task: "t-old", at } }) }) },
    );
    expect(decision.chosen).toBeNull();
    expect(only(decision).rejected).toEqual([{ code: "skill_absent", skill: "triage" }]);
    expect(only(decision).clone).toBe("app-2");
  });

  test("a target without the capability is continue_unsupported, and never chosen", () => {
    const old = machine("a", { capabilities: [CAPABILITIES.metrics, CAPABILITIES.taskId] });
    const decision = decide([old], { task: continuing({ deviceId: "a", exclave: "main", clone: "app" }) });
    expect(decision.chosen).toBeNull();
    expect(only(decision).rejected).toEqual([{ code: "continue_unsupported" }]);
  });

  test("a target that continues but resumes no noted session id (an older daemon's --continue) is continue_unsupported", () => {
    const old = machine("a", { capabilities: [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.continueTask] });
    const decision = decide([old], { task: continuing({ deviceId: "a", exclave: "main", clone: "app" }) });
    expect(decision.chosen).toBeNull();
    expect(only(decision).rejected).toEqual([{ code: "continue_unsupported" }]);
  });

  test("a clone the target no longer has is continue_clone_gone there, and elsewhere stays elsewhere", () => {
    const decision = decide(fleet(), { task: continuing({ deviceId: "a", exclave: "main", clone: "gone" }) });
    expect(decision.chosen).toBeNull();
    const reasons = reasonsOf(decision);
    expect(reasons["a/main"]).toEqual([{ code: "continue_clone_gone" }]);
    expect(reasons["a/work"]).toEqual([{ code: "continue_elsewhere" }]);
  });

  test("an ordinary task is not held to any of it", () => {
    const decision = decide(fleet());
    expect(decision.candidates.flatMap((c) => c.rejected.map((r) => r.code))).not.toContain("continue_elsewhere");
    expect(decision.candidates.flatMap((c) => c.rejected.map((r) => r.code))).not.toContain("continue_unsupported");
    expect(decision.chosen).not.toBeNull();
  });
});

describe("attachments", () => {
  const fetches = [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.attachments];
  const reasonsOf = (decision: Decision): Record<string, readonly unknown[]> =>
    Object.fromEntries(decision.candidates.map((c) => [`${c.deviceId}/${c.exclave}`, c.rejected]));
  const attached = (fields: Partial<Task> = {}): Task =>
    task({ spec: spec({ attachments: [attachment(0)] }), ...fields });

  test("a machine whose daemon can't fetch them is attachments_unsupported; one that can is chosen", () => {
    const decision = decide([machine("old"), machine("new", { capabilities: fetches })], { task: attached() });
    expect(decision.chosen?.deviceId).toBe("new");
    expect(reasonsOf(decision)["old/main"]).toEqual([{ code: "attachments_unsupported" }]);
  });

  test("no capable machine chooses nothing, and every reason applies beside it", () => {
    const decision = decide([machine("a", { connected: false })], { task: attached() });
    expect(decision.chosen).toBeNull();
    expect(codes(only(decision))).toContain("attachments_unsupported");
    expect(codes(only(decision))).toContain("offline");
  });

  test("a pin on an incapable machine waits there rather than going elsewhere", () => {
    const pinned = attached({ spec: spec({ attachments: [attachment(0)], pin: { deviceId: "old" } }) });
    const decision = decide([machine("old"), machine("new", { capabilities: fetches })], { task: pinned });
    expect(decision.chosen).toBeNull();
    expect(reasonsOf(decision)["old/main"]).toEqual([{ code: "attachments_unsupported" }]);
  });

  test("route-preview's flag applies the filter to a spec with no manifest", () => {
    const decision = decide([machine("old"), machine("new", { capabilities: fetches })], { attachments: true });
    expect(decision.chosen?.deviceId).toBe("new");
    expect(reasonsOf(decision)["old/main"]).toEqual([{ code: "attachments_unsupported" }]);
  });

  test("a task without them is not held to the capability", () => {
    const decision = decide([machine("old")]);
    expect(decision.candidates.flatMap(codes)).not.toContain("attachments_unsupported");
    expect(decision.chosen?.deviceId).toBe("old");
  });
});

describe("decision record", () => {
  test("scored candidates first by total, then the rejected; nothing placeable chooses nothing", () => {
    const decision = decide([
      machine("off", { connected: false }),
      machine("b"),
      machine("a", { status: status({ cpu: 80, quota: [obs(0)] }) }),
    ]);
    expect(decision.candidates.map((c) => c.deviceId)).toEqual(["b", "a", "off"]);
    expect(decision.at).toBe(NOW);
    expect(decide([machine("off", { connected: false })]).chosen).toBeNull();
  });
});

describe("predecessor_account — a quota successor never lands on the account that ran out", () => {
  const at = { deviceId: "a", exclave: "main", clone: "app" };
  const successor = (trigger: "quota" | "manual" | "session"): Task =>
    task({ spec: spec({ succeeds: { task: "old", account: "org:a", at, trigger } }) });

  test("is emitted for the old account whatever its headroom, and the successor places on the other", () => {
    const decision = decide([twoAccounts()], { task: successor("quota") });
    expect(byExclave(decision, "main")?.rejected).toContainEqual({ code: "predecessor_account" });
    expect(byExclave(decision, "alt")?.rejected).toEqual([]);
    expect(decision.chosen?.exclave).toBe("alt");
  });

  test.each(["manual", "session"] as const)("is not emitted for a %s successor", (trigger) => {
    const decision = decide([twoAccounts()], { task: successor(trigger) });
    expect(decision.candidates.flatMap(codes)).not.toContain("predecessor_account");
  });
});

describe("exhaustion — the leader's reading of a running task's account", () => {
  const target = { deviceId: "a", exclave: "main", clone: "app" };
  const running = (fields: Partial<Task> = {}): Task => task({ state: "running", assignment: target, ...fields });
  const on = (
    quota: ReturnType<typeof obs>,
    extra: Partial<ExclaveInfo> = {},
    fields: Partial<Machine> = {},
  ): Machine =>
    machine("a", { exclaves: [exclave("main", "org:a", extra)], status: status({ quota: [quota] }), ...fields });
  const read = (
    machines: readonly Machine[],
    t: Task = running(),
    fleet: Parameters<typeof exhaustion>[4] = [],
  ): ReturnType<typeof exhaustion> => exhaustion(t, machines, NOW, DEFAULT_CONFIG, fleet);

  test("a full window with extra usage on and credits left: exhausted, spending", () => {
    expect(read([on(obs(0, { h: 100 }), { extraUsageEnabled: true })])).toMatchObject({
      accountId: "org:a",
      window: "5h",
      spending: true,
    });
  });

  test("a full window with extra usage off: exhausted, not spending", () => {
    expect(read([on(obs(0, { h: 100 }))])).toMatchObject({ window: "5h", spending: false });
  });

  test("a full window with credits spent to the cap: exhausted, not spending", () => {
    expect(read([on(obs(0, { h: 100, c: 100 }), { extraUsageEnabled: true })])).toMatchObject({ spending: false });
  });

  test("credits at the cap with no window full: the account still has headroom", () => {
    expect(read([on(obs(0, { h: 50, c: 100 }), { extraUsageEnabled: true })])).toBeNull();
  });

  test("an over-the-line projection is a forecast and never counts, spill or not", () => {
    expect(read([on(obs(0, { h: 95 }))])).toBeNull();
    expect(read([on(obs(0, { h: 95 }), { extraUsageEnabled: true })])).toBeNull();
  });

  test("is read from routing's own fold: a window only the fleet record carries is seen", () => {
    const newest = obs(0, { at: NOW_S - 30, h: 40, d: 10 });
    const entry = { accountId: "org:a", observer: "a", reading: { s: "session" as const, at: NOW_S - 90, d: 100 } };
    // The status says 7d is at 10%; only the older record says it is full, and routing's merge keeps the newest.
    expect(read([on(newest)], running(), [entry])).toBeNull();
    const withoutD = { x: 0, s: "session" as const, at: NOW_S - 30, h: 40 };
    expect(read([on(withoutD)], running(), [entry])).toMatchObject({ window: "7d" });
  });

  test("a reading only the fleet record carries, from a machine that is gone, never moves a task", () => {
    const entry = { accountId: "org:a", observer: "gone", reading: { s: "session" as const, at: NOW_S - 30, h: 100 } };
    expect(read([on(obs(0, { at: NOW_S - 90, h: 10 }))], running(), [entry])).toBeNull();
  });

  test("a stale status, or a machine that is not connected, never moves a task", () => {
    const full = obs(0, { h: 100 });
    expect(read([on(full, {}, { status: status({ at: NOW_S - 3600, quota: [full] }) })])).toBeNull();
    expect(read([on(full, {}, { connected: false })])).toBeNull();
  });

  test("a window inside the reset grace reads empty", () => {
    expect(read([on(obs(0, { h: 100, hr: NOW_S + 60 }))])).toBeNull();
  });

  test("a per-model weekly binds only a task on that model", () => {
    const fable = obs(0, { w: [{ m: "Fable", p: 100, r: NOW_S + 86_400 }] });
    expect(read([on(fable)], running({ spec: spec({ model: "opus" }) }))).toBeNull();
    expect(read([on(fable)], running({ spec: spec({ model: "fable" }) }))).toMatchObject({ window: "7d Fable" });
  });

  test("carries the window's reset in ms (0 when none) and the reading's time in ms", () => {
    expect(read([on(obs(0, { h: 100, hr: NOW_S + 3600 }))])).toMatchObject({
      reset: (NOW_S + 3600) * 1000,
      since: (NOW_S - 60) * 1000,
    });
    expect(read([on(obs(0, { h: 100 }))])?.reset).toBe(0);
  });

  test("nothing for a task that was never placed, or whose exclave is unknown", () => {
    expect(read([on(obs(0, { h: 100 }))], task())).toBeNull();
    expect(read([on(obs(0, { h: 100 }))], running({ assignment: { ...target, exclave: "gone" } }))).toBeNull();
  });
});

describe("a Codex task", () => {
  const CODEX = "codex:ws-a:user-a";
  const CODEX_CAPS = [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.codex];
  const target = { deviceId: "a", exclave: "main", clone: "app" };

  function login(fields: Partial<AgentLogin> = {}): AgentLogin {
    return { agent: "codex", accountId: CODEX, authOk: true, version: "0.171.0", ...fields };
  }

  /**
   * Machine `a` advertising codex, its Codex login observed at 10% beside a standard Claude exclave whose own reading is
   * full: a decision reading the exclave's account, tier or quota would show it.
   */
  function codexMachine(fields: Partial<Machine> = {}, statusFields: Partial<MachineStatus> = {}): Machine {
    return machine("a", {
      capabilities: CODEX_CAPS,
      exclaves: [exclave("main", "org:a", { seatTier: "team_standard" })],
      logins: [login()],
      status: status({ quota: [obs(0, { h: 100 })], lq: [obs(0, { h: 10 })], ...statusFields }),
      ...fields,
    });
  }

  function codexTask(fields: Partial<TaskSpec> = {}, rest: Partial<Task> = {}): Task {
    return task({ spec: spec({ agent: "codex", autonomy: "auto", ...fields }), ...rest });
  }

  function codexHeld(id: string): Task {
    return codexTask({}, { id, state: "running", assignment: target });
  }

  test("a Claude task's decision is unchanged by a machine's Codex login and capability", () => {
    const tasks = [held("x", "a"), codexHeld("c")];
    const claude = task({ spec: spec({ skill: "triage" }) });
    const fields = { exclaves: [exclave("main", "org:a", { skills: ["triage"], extraUsageEnabled: true })] };
    const before = decide([machine("a", fields)], { tasks, task: claude });
    const after = decide(
      [
        machine("a", {
          ...fields,
          capabilities: CODEX_CAPS,
          logins: [login({ credits: true })],
          status: status({ quota: [obs(0)], lq: [obs(0, { h: 100 })], lx: [0], lb: [0] }),
        }),
      ],
      { tasks, task: claude },
    );
    expect(after).toEqual(before);
    expect(after.chosen).toEqual(target);
  });

  test("routes on the Codex login: no skill, gated-model or Claude auth gate from the exclave", () => {
    const signedOut = codexMachine({ exclaves: [exclave("main", null)] });
    expect(only(decide([signedOut], { task: codexTask() })).rejected).toEqual([]);
    const decision = decide([codexMachine()], { task: codexTask({ skill: "triage", model: "fable" }) });
    expect(decision.chosen).toEqual(target);
  });

  test("agent_unsupported: a machine not advertising codex, and a spec V1 refuses, on every candidate", () => {
    const older = codexMachine({ capabilities: [CAPABILITIES.metrics, CAPABILITIES.taskId] });
    expect(codes(only(decide([older], { task: codexTask() })))).toEqual(["agent_unsupported"]);
    // `steer` (and `plan`, which reads it) on a machine not advertising `codexSteer`, which would run it without plan mode.
    const refused: Partial<TaskSpec>[] = [
      { autonomy: "auto", effort: "max", model: "gpt-5-codex" },
      { autonomy: "steer" },
      { plan: true },
    ];
    for (const fields of refused) {
      const caps = [...CODEX_CAPS, CAPABILITIES.attachments, CAPABILITIES.codexMax];
      const decision = decide([codexMachine({ capabilities: caps })], {
        task: task({ spec: spec({ agent: "codex", ...fields }) }),
      });
      expect(decision.chosen).toBeNull();
      expect(codes(only(decision))).toContain("agent_unsupported");
    }
    // `checkpoint`, explicit or the default, places since item 9: on the machine alone, no capability of its own.
    for (const fields of [{ autonomy: "checkpoint" }, {}] satisfies Partial<TaskSpec>[]) {
      const decision = decide([codexMachine()], { task: task({ spec: spec({ agent: "codex", ...fields }) }) });
      expect(decision.chosen).toEqual(target);
    }
  });

  test("a family routes only to a daemon that resolves it, while an explicit version can run on either", () => {
    const family = codexTask({ model: "astra" });
    expect(codes(only(decide([codexMachine()], { task: family })))).toEqual(["agent_unsupported"]);
    const current = codexMachine({ capabilities: [...CODEX_CAPS, CAPABILITIES.codexFamilies] });
    expect(decide([current], { task: family }).chosen).toEqual(target);
    expect(decide([codexMachine()], { task: codexTask({ model: "gpt-6.2-astra" }) }).chosen).toEqual(target);
  });

  test("a family counts scoped quota for versions its login could resolve", () => {
    const current = codexMachine({
      capabilities: [...CODEX_CAPS, CAPABILITIES.codexFamilies],
      status: status({ lq: [obs(0, { h: 10, w: [{ m: "gpt-6.2-sol", p: 100 }] })] }),
    });
    expect(codes(only(decide([current], { task: codexTask({ model: "sol" }) })))).toContain("quota_over_line");
    expect(decide([current], { task: codexTask({ model: "astra" }) }).chosen).toEqual(target);
  });

  test("a running Codex family cannot exhaust on another version's weekly limit", () => {
    const running = (model: string) => codexTask({ model }, { state: "running", assignment: target });
    const current = codexMachine({
      status: status({
        lq: [
          obs(0, {
            h: 10,
            w: [
              { m: "gpt-6.1-sol", p: 100 },
              { m: "gpt-6.2-sol", p: 10 },
            ],
          }),
        ],
      }),
    });
    expect(exhaustion(running("sol"), [current], NOW, DEFAULT_CONFIG)).toBeNull();
    expect(exhaustion(running("gpt-6.2-sol"), [current], NOW, DEFAULT_CONFIG)).toBeNull();
    expect(exhaustion(running("gpt-6.1-sol"), [current], NOW, DEFAULT_CONFIG)).toMatchObject({
      window: "7d gpt-6.1-sol",
    });
    const general = codexMachine({ status: status({ lq: [obs(0, { h: 100 })] }) });
    expect(exhaustion(running("sol"), [general], NOW, DEFAULT_CONFIG)).toMatchObject({ window: "5h" });
  });

  test("report-settled Codex tasks require a daemon that verifies the done tool", () => {
    const reported = codexTask({ until: "reported" });
    expect(codes(only(decide([codexMachine()], { task: reported })))).toEqual(["agent_unsupported"]);
    const current = codexMachine({ capabilities: [...CODEX_CAPS, CAPABILITIES.codexReportTool] });
    expect(decide([current], { task: reported }).chosen).toEqual(target);
  });

  test("files go only to a machine advertising codexAttachments: an older Codex daemon would refuse the spawn", () => {
    const fetches = [...CODEX_CAPS, CAPABILITIES.attachments];
    const attached = codexTask({ attachments: [attachment(1)] });
    const older = decide([codexMachine({ capabilities: fetches })], { task: attached });
    expect(older.chosen).toBeNull();
    expect(codes(only(older))).toEqual(["agent_unsupported"]);
    // A route preview's flag reads as a manifest.
    expect(
      codes(only(decide([codexMachine({ capabilities: fetches })], { task: codexTask(), attachments: true }))),
    ).toEqual(["agent_unsupported"]);

    const current = [codexMachine({ capabilities: [...fetches, CAPABILITIES.codexAttachments] })];
    expect(decide(current, { task: attached }).chosen).toEqual(target);
    expect(decide(current, { task: codexTask(), attachments: true }).chosen).toEqual(target);
    // Without files the capability is not asked for.
    expect(decide([codexMachine()], { task: codexTask() }).chosen).toEqual(target);
  });

  test("effort max goes only to a machine advertising codexMax whose login names it: an older one would refuse or ignore it", () => {
    const max = codexTask({ effort: "max" });
    const older = decide([codexMachine()], { task: max });
    expect(older.chosen).toBeNull();
    expect(codes(only(older))).toEqual(["agent_unsupported"]);

    const caps = [...CODEX_CAPS, CAPABILITIES.codexMax];
    const current = codexMachine({ capabilities: caps, logins: [login({ version: "0.172.0" })] });
    expect(decide([current], { task: max }).chosen).toEqual(target);
    // Below the version `CODEX_MODEL_EFFORTS` was read from a model may lack `max`; any other effort keeps 0.170.0's floor.
    const old = codexMachine({ capabilities: caps, logins: [login({ version: "0.171.0" })] });
    expect(codes(only(decide([old], { task: max })))).toEqual(["login_outdated"]);
    expect(decide([old], { task: codexTask({ effort: "xhigh" }) }).chosen).toEqual(target);
    // Without `max` the capability is not asked for.
    expect(decide([codexMachine()], { task: codexTask({ effort: "xhigh" }) }).chosen).toEqual(target);
  });

  test("steer goes only to a machine advertising codexSteer whose login is at the version plan mode was spiked on", () => {
    const steer = codexTask({ autonomy: "steer" });
    const older = decide([codexMachine()], { task: steer });
    expect(older.chosen).toBeNull();
    expect(codes(only(older))).toEqual(["agent_unsupported"]);

    const caps = [...CODEX_CAPS, CAPABILITIES.codexSteer];
    const current = codexMachine({ capabilities: caps, logins: [login({ version: "0.172.0" })] });
    expect(decide([current], { task: steer }).chosen).toEqual(target);
    expect(decide([current], { task: codexTask({ plan: true }) }).chosen).toEqual(target);
    // Below it plan mode is unspiked; any other level keeps 0.170.0's floor.
    const old = codexMachine({ capabilities: caps, logins: [login({ version: "0.171.0" })] });
    expect(codes(only(decide([old], { task: steer })))).toEqual(["login_outdated"]);
    expect(decide([old], { task: codexTask({ autonomy: "checkpoint" }) }).chosen).toEqual(target);
  });

  test("a Codex continuation goes only to a target advertising codexContinue: an older one would refuse it", () => {
    const continues = codexTask({ mode: "continue", continues: { task: "t-old", at: target } });
    const resumes = [...CODEX_CAPS, CAPABILITIES.continueTask, CAPABILITIES.continueSession];
    const older = decide([codexMachine({ capabilities: resumes })], { task: continues });
    expect(older.chosen).toBeNull();
    expect(codes(only(older))).toEqual(["continue_unsupported"]);
    const current = decide([codexMachine({ capabilities: [...resumes, CAPABILITIES.codexContinue] })], {
      task: continues,
    });
    expect(current.chosen).toEqual(target);
    // A Claude continuation needs none of it.
    const claude = task({ spec: spec({ mode: "continue", continues: { task: "t-old", at: target } }) });
    expect(codes(only(decide([codexMachine({ capabilities: resumes })], { task: claude })))).not.toContain(
      "continue_unsupported",
    );
  });

  test("the login's presence, version floor and health each filter; unreadable health routes", () => {
    const reasons = (fields: Partial<Machine>, statusFields: Partial<MachineStatus> = {}): string[] =>
      codes(only(decide([codexMachine(fields, statusFields)], { task: codexTask() })));
    expect(reasons({ logins: [] })).toContain("login_absent");
    expect(reasons({ logins: [login({ version: "0.169.9" })] })).toEqual(["login_outdated"]);
    expect(reasons({ logins: [{ agent: "codex", accountId: CODEX, authOk: true }] })).toEqual(["login_outdated"]);
    expect(reasons({ logins: [login({ authOk: false, accountId: null })] })).toContain("auth_missing");
    expect(reasons({ logins: [login({ accountId: null })] })).toContain("auth_missing");
    expect(reasons({}, { lx: [0] })).toEqual(["auth_expired"]);
    expect(reasons({}, { lb: [0] })).toEqual(["login_blocked"]);
    expect(reasons({}, { lu: [0] })).toEqual([]);
  });

  test("over the line on the login's own reading: filtered, or a spill only when the login has credits", () => {
    const over = { lq: [obs(0, { h: 95 })] };
    expect(codes(only(decide([codexMachine({}, over)], { task: codexTask() })))).toEqual(["quota_over_line"]);
    const credits = only(decide([codexMachine({ logins: [login({ credits: true })] }, over)], { task: codexTask() }));
    expect(credits.rejected).toEqual([]);
    expect(credits.spill).toEqual({ window: "5h", projectedPct: 100 });
    // Claude's extra usage on the exclave says nothing about the Codex account.
    const extra = codexMachine({ exclaves: [exclave("main", "org:a", { extraUsageEnabled: true })] }, over);
    expect(codes(only(decide([extra], { task: codexTask() })))).toEqual(["quota_over_line"]);
  });

  test("in-flight tasks count against the account each one bills, by its own agent", () => {
    // Both accounts at 71%: three in flight plus this one at the 5h estimate of 5% each reach 91%, past the line.
    const m = codexMachine(
      { exclaves: [exclave("main", "org:a")] },
      { quota: [obs(0, { h: 71 })], lq: [obs(0, { h: 71 })] },
    );
    const codex = [codexHeld("x"), codexHeld("y"), codexHeld("z")];
    const claude = [held("x", "a"), held("y", "a"), held("z", "a")];
    expect(codes(only(decide([m], { task: codexTask(), tasks: codex })))).toEqual(["quota_over_line"]);
    expect(only(decide([m], { task: codexTask(), tasks: codex.slice(1) })).rejected).toEqual([]);
    // Claude tasks on the same exclave bill `org:a`, and leave the Codex account alone; the reverse holds too.
    expect(only(decide([m], { task: codexTask(), tasks: claude })).rejected).toEqual([]);
    expect(only(decide([m], { tasks: codex })).rejected).toEqual([]);
    expect(codes(only(decide([m], { tasks: claude })))).toEqual(["quota_over_line"]);
  });

  test("a Codex successor only on a machine that passes one (codexPass), and its predecessor's account is the login's", () => {
    const at = { deviceId: "a", exclave: "main", clone: "app" };
    const successor = (account: string): Task =>
      codexTask({ succeeds: { task: "old", account, at, trigger: "quota" } });
    // A daemon of the Codex build before item 11 would run it, then refuse its pass and the drain's ask.
    expect(codes(only(decide([codexMachine()], { task: successor("org:x") })))).toEqual(["agent_unsupported"]);
    const passes = codexMachine({ capabilities: [...CODEX_CAPS, CAPABILITIES.codexPass] });
    expect(only(decide([passes], { task: successor("org:x") })).rejected).toEqual([]);
    // The account that ran out is the Codex login's, never the exclave's Claude one.
    expect(codes(only(decide([passes], { task: successor(CODEX) })))).toEqual(["predecessor_account"]);
    expect(only(decide([passes], { task: successor("org:a") })).rejected).toEqual([]);
  });

  test("an account pin matches the Codex login, never the exclave's", () => {
    expect(only(decide([codexMachine()], { task: codexTask({ pin: { account: CODEX } }) })).rejected).toEqual([]);
    expect(codes(only(decide([codexMachine()], { task: codexTask({ pin: { account: "org:a" } }) })))).toEqual([
      "pin_mismatch",
    ]);
  });
});
