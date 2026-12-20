import { describe, expect, test } from "bun:test";
import {
  cmdInstall,
  parseAmendArgs,
  parseContinueArgs,
  parseAccountArg,
  parseAvailabilityArgs,
  parsePassArgs,
  parseStartArgs,
  parseDespawnArgs,
  parseInstallArgs,
  parseModArgs,
  parseRaycastArgs,
  parseReapArgs,
  parseSpawnArgs,
} from "./cli.ts";
import { SHUTDOWN_DRAIN_MS } from "./drain-limits.ts";
import { exitTimeoutCheck, LAUNCHD_EXIT_TIMEOUT_S, LAUNCHD_LABEL, plistBunPath, plistContent } from "./launchd.ts";
import { systemdRunning } from "./systemd.ts";

describe("parseReapArgs", () => {
  test("acts by default; --dry-run previews; --min-age-days overrides the configured gate", () => {
    expect(parseReapArgs([])).toEqual({ dryRun: false });
    expect(parseReapArgs(["--dry-run", "--min-age-days", "3"])).toEqual({ dryRun: true, minAgeDays: 3 });
  });

  test("a missing or nonsense age, or an unknown flag, is a usage error rather than a default", () => {
    for (const argv of [["--min-age-days"], ["--min-age-days", "soon"], ["--min-age-days", "-1"], ["--force"]]) {
      expect(() => parseReapArgs(argv)).toThrow("usage: seance reap");
    }
  });
});

describe("parseDespawnArgs", () => {
  test("takes one id, with --force on either side of it", () => {
    expect(parseDespawnArgs(["%12"])).toEqual({ id: "%12", force: false });
    expect(parseDespawnArgs(["--force", "%12"])).toEqual({ id: "%12", force: true });
    expect(parseDespawnArgs(["%12", "--force"])).toEqual({ id: "%12", force: true });
  });

  test("no id, two ids, or an unknown flag is a usage error, not a guess", () => {
    for (const argv of [[], ["%1", "%2"], ["%1", "-f"], ["--force"]]) {
      expect(() => parseDespawnArgs(argv)).toThrow("usage: seance despawn");
    }
  });
});

describe("parseContinueArgs", () => {
  test("takes one task id and an optional note, by flag or as bare words", () => {
    expect(parseContinueArgs(["t-1"])).toEqual({ taskId: "t-1" });
    expect(parseContinueArgs(["t-1", "-p", "retry the tests"])).toEqual({ taskId: "t-1", prompt: "retry the tests" });
    expect(parseContinueArgs(["--prompt", "go on", "t-1"])).toEqual({ taskId: "t-1", prompt: "go on" });
    expect(parseContinueArgs(["t-1", "go", "on"])).toEqual({ taskId: "t-1", prompt: "go on" });
  });

  test("no id, a dangling flag, or an unknown flag is a usage error", () => {
    for (const argv of [[], ["-p", "x"], ["t-1", "-p"], ["t-1", "--now"]]) {
      expect(() => parseContinueArgs(argv)).toThrow("usage: seance continue");
    }
  });
});

describe("parseStartArgs", () => {
  test("takes exactly one task id", () => {
    expect(parseStartArgs(["t-1"])).toEqual({ taskId: "t-1" });
    for (const argv of [[], ["t-1", "t-2"], ["--now"]]) {
      expect(() => parseStartArgs(argv)).toThrow("usage: seance start");
    }
  });
});

describe("parseSpawnArgs", () => {
  test("repo only", () => {
    expect(parseSpawnArgs(["seance"])).toEqual({ repo: "seance", here: false });
  });

  test("bare words join into the prompt — -p optional, like /spawn", () => {
    expect(parseSpawnArgs(["seance", "fix", "the", "test"])).toEqual({
      repo: "seance",
      here: false,
      prompt: "fix the test",
    });
  });

  test("flags: --here, -t, -p", () => {
    expect(parseSpawnArgs(["seance", "--here", "-t", "My Task", "-p", "do it"])).toEqual({
      repo: "seance",
      here: true,
      title: "My Task",
      prompt: "do it",
    });
  });

  test("unknown flag is usage error, missing repo is usage error", () => {
    expect(() => parseSpawnArgs(["seance", "--nope"])).toThrow("usage:");
    expect(() => parseSpawnArgs([])).toThrow("usage:");
    expect(() => parseSpawnArgs(["--here"])).toThrow("usage:");
  });

  test("--auto is gone: the generic usage error, like any unknown flag", () => {
    expect(() => parseSpawnArgs(["--auto", "seance"])).toThrow(/^usage: seance spawn/u);
    expect(() => parseSpawnArgs(["seance", "-p", "do it", "--auto"])).toThrow(/^usage: seance spawn/u);
    // `-p` takes the next word as given, so a prompt that reads like a flag stays a prompt.
    expect(parseSpawnArgs(["seance", "-p", "--auto"])).toEqual({ repo: "seance", here: false, prompt: "--auto" });
  });

  test("--autonomy takes one level, queued or beside --now", () => {
    for (const level of ["steer", "checkpoint", "auto"] as const) {
      expect(parseSpawnArgs(["--autonomy", level, "seance", "go"])).toEqual({
        repo: "seance",
        here: false,
        prompt: "go",
        autonomy: level,
      });
    }
    expect(parseSpawnArgs(["--now", "seance", "--autonomy", "steer"])).toEqual({
      repo: "seance",
      here: false,
      now: true,
      autonomy: "steer",
    });
    expect(parseSpawnArgs(["--machine", "here", "--autonomy", "auto", "seance"])).toMatchObject({
      machine: "here",
      autonomy: "auto",
    });
  });

  test("--autonomy with another value, none, or twice is a usage error", () => {
    expect(() => parseSpawnArgs(["--autonomy", "plan", "seance"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["--autonomy", "Steer", "seance"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["seance", "--autonomy"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["--autonomy", "auto", "--autonomy", "auto", "seance"])).toThrow("usage:");
  });

  test("--now parses to now: true beside --here, -t and -p", () => {
    expect(parseSpawnArgs(["--now", "seance", "--here", "-t", "My Task", "-p", "do it"])).toEqual({
      repo: "seance",
      here: true,
      title: "My Task",
      prompt: "do it",
      now: true,
    });
    expect(parseSpawnArgs(["seance", "go", "--now"])).toEqual({ repo: "seance", here: false, prompt: "go", now: true });
  });

  test("--start parses beside the pin flags, and is refused beside --now", () => {
    expect(parseSpawnArgs(["--start", "--machine", "here", "seance", "go"])).toEqual({
      repo: "seance",
      here: false,
      prompt: "go",
      machine: "here",
      start: true,
    });
    expect(() => parseSpawnArgs(["--now", "--start", "seance"])).toThrow("--now spawns here directly");
  });

  test("--machine, --account and repeatable --not need no flag, each taking the next word", () => {
    expect(
      parseSpawnArgs([
        "--machine",
        "here",
        "seance",
        "--account",
        "owner@example.com",
        "--not",
        "wsl",
        "--not",
        "here",
        "go",
      ]),
    ).toEqual({
      repo: "seance",
      here: false,
      prompt: "go",
      machine: "here",
      account: "owner@example.com",
      not: ["wsl", "here"],
    });
  });

  test("--requires is repeatable and takes the next word", () => {
    expect(parseSpawnArgs(["--requires", "atlas", "seance", "--requires", "gpu", "go"])).toEqual({
      repo: "seance",
      here: false,
      prompt: "go",
      requires: ["atlas", "gpu"],
    });
    expect(parseSpawnArgs(["seance"])).not.toHaveProperty("requires");
  });

  test("--requires is refused with --now, and without a value is a usage error", () => {
    expect(() => parseSpawnArgs(["--now", "seance", "--requires", "atlas"])).toThrow(
      "--requires needs the scheduler: --now spawns directly and skips routing",
    );
    expect(() => parseSpawnArgs(["seance", "--requires"])).toThrow("usage:");
  });

  test("--agent codex is kept, claude is the default and reads as absent, and a model name is no agent", () => {
    expect(parseSpawnArgs(["--agent", "codex", "seance"])).toEqual({ repo: "seance", here: false, agent: "codex" });
    expect(parseSpawnArgs(["--agent", "claude", "seance"])).toEqual({ repo: "seance", here: false });
    expect(() => parseSpawnArgs(["--agent", "gpt-6.2-sol", "seance"])).toThrow("--agent takes claude or codex");
    expect(() => parseSpawnArgs(["--agent", "codex", "--agent", "codex", "seance"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["seance", "--agent"])).toThrow("usage:");
  });

  test("--agent codex is refused with --now, which spawns Claude directly", () => {
    expect(() => parseSpawnArgs(["--now", "--agent", "codex", "seance"])).toThrow(
      "--agent codex needs the scheduler: --now spawns Claude directly",
    );
    expect(parseSpawnArgs(["--now", "--agent", "claude", "seance"])).toEqual({
      repo: "seance",
      here: false,
      now: true,
    });
  });

  test("--ref and --ref-url take the next word, once each, and a url without a ref is a usage error", () => {
    expect(parseSpawnArgs(["--ref", "linear:ENG-1", "--ref-url", "https://linear.app/x", "seance", "go"])).toEqual({
      repo: "seance",
      here: false,
      prompt: "go",
      ref: "linear:ENG-1",
      refUrl: "https://linear.app/x",
    });
    expect(parseSpawnArgs(["seance"])).not.toHaveProperty("ref");
    expect(() => parseSpawnArgs(["--ref-url", "https://linear.app/x", "seance"])).toThrow("give --ref too");
    expect(() => parseSpawnArgs(["seance", "--ref"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["--ref", "a:1", "--ref", "b:2", "seance"])).toThrow("usage:");
  });

  test("--ref is refused with --now", () => {
    expect(() => parseSpawnArgs(["--now", "seance", "--ref", "linear:ENG-1"])).toThrow(
      "--ref needs the scheduler: --now spawns directly and queues no task to tag",
    );
  });

  test("--now refuses every pin flag", () => {
    expect(() => parseSpawnArgs(["--now", "seance", "--machine", "x"])).toThrow("--now spawns on this machine now");
    expect(() => parseSpawnArgs(["--now", "seance", "--account", "a"])).toThrow("--now spawns on this machine now");
    expect(() => parseSpawnArgs(["--now", "seance", "--not", "here"])).toThrow("--now spawns on this machine now");
  });

  test("a placement flag without a value, or --machine / --account given twice, is a usage error", () => {
    expect(() => parseSpawnArgs(["seance", "--account"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["seance", "--not"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["seance", "--machine", "a", "--machine", "b"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["seance", "--account", "a", "--account", "b"])).toThrow("usage:");
  });
});

describe("parseSpawnArgs, not before", () => {
  test("--at and --in are collected once each, as strings", () => {
    expect(parseSpawnArgs(["seance", "--at", "21:30", "fix it"])).toMatchObject({ at: "21:30", prompt: "fix it" });
    expect(parseSpawnArgs(["seance", "--in", "2h"])).toMatchObject({ in: "2h" });
    // A bare word `in` is prompt text, not the flag.
    expect(parseSpawnArgs(["seance", "do", "it", "in", "prod"])).toMatchObject({ prompt: "do it in prod" });
  });

  test("both together, a repeat, a missing value, or either beside --now or --start is a usage error", () => {
    expect(() => parseSpawnArgs(["seance", "--at", "21:30", "--in", "2h"])).toThrow("give one");
    expect(() => parseSpawnArgs(["seance", "--at", "21:30", "--at", "22:00"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["seance", "--in"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["--now", "seance", "--in", "2h"])).toThrow("contradictory");
    expect(() => parseSpawnArgs(["seance", "--start", "--at", "21:30"])).toThrow("contradictory");
  });
});

describe("parseSpawnArgs, repeat", () => {
  test("each schedule flag is collected once, as a string; --days goes with --daily", () => {
    expect(parseSpawnArgs(["seance", "--every", "5h", "check"])).toMatchObject({
      repeat: { every: "5h" },
      prompt: "check",
    });
    expect(parseSpawnArgs(["seance", "--daily", "07:30", "--days", "mon-fri"])).toMatchObject({
      repeat: { daily: "07:30", days: "mon-fri" },
    });
    expect(parseSpawnArgs(["seance", "--rrule", "FREQ=WEEKLY;BYDAY=MO"])).toMatchObject({
      repeat: { rrule: "FREQ=WEEKLY;BYDAY=MO" },
    });
    expect(parseSpawnArgs(["seance", "--cron", "0 7 * * 1-5"])).toMatchObject({ repeat: { cron: "0 7 * * 1-5" } });
    // --every may start later: the first run is the instant --at names.
    expect(parseSpawnArgs(["seance", "--every", "3d", "--at", "21:30"])).toMatchObject({
      repeat: { every: "3d" },
      at: "21:30",
    });
    expect(parseSpawnArgs(["seance", "fix", "it"])).not.toHaveProperty("repeat");
  });

  test("a flag twice, a missing value, a repeat beside --now or --start, or a timing beside a fixed slot is refused", () => {
    expect(() => parseSpawnArgs(["seance", "--every", "5h", "--every", "6h"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["seance", "--cron"])).toThrow("usage:");
    expect(() => parseSpawnArgs(["--now", "seance", "--every", "5h"])).toThrow();
    expect(() => parseSpawnArgs(["seance", "--start", "--daily", "07:00"])).toThrow();
    expect(() => parseSpawnArgs(["seance", "--daily", "07:00", "--at", "21:30"])).toThrow();
    expect(() => parseSpawnArgs(["seance", "--cron", "0 7 * * *", "--in", "2h"])).toThrow();
  });
});

describe("parseAmendArgs, repeat", () => {
  test("--repeat none clears; a schedule flag converts to a rule in this machine's zone", () => {
    expect(parseAmendArgs(["t-1", "--repeat", "none"])).toEqual({ taskId: "t-1", repeat: null });
    const every = parseAmendArgs(["t-1", "--every", "5h"]).repeat;
    expect(every?.recurrenceRules).toEqual([{ frequency: "hourly", interval: 5 }]);
    const daily = parseAmendArgs(["t-1", "--daily", "07:30", "--days", "mon-fri"]).repeat;
    expect(daily?.start.endsWith("T07:30:00")).toBe(true);
    expect(daily?.recurrenceRules[0]).toMatchObject({
      frequency: "weekly",
      byDay: [{ day: "mo" }, { day: "tu" }, { day: "we" }, { day: "th" }, { day: "fr" }],
    });
  });

  test("anything but none after --repeat, none beside a schedule, two schedules, or a bad rule is refused", () => {
    expect(() => parseAmendArgs(["t-1", "--repeat", "daily"])).toThrow("only `none`");
    expect(() => parseAmendArgs(["t-1", "--repeat", "none", "--every", "5h"])).toThrow();
    expect(() => parseAmendArgs(["t-1", "--every", "5h", "--cron", "0 7 * * *"])).toThrow("give one of");
    expect(() => parseAmendArgs(["t-1", "--every", "30m"])).toThrow();
    expect(() => parseAmendArgs(["t-1", "--rrule", "FREQ=DAILY;COUNT=3"])).toThrow("COUNT");
  });
});

describe("parseContinueArgs, not before", () => {
  test("takes --at or --in, never both", () => {
    expect(parseContinueArgs(["t-1", "--in", "90m"])).toEqual({ taskId: "t-1", in: "90m" });
    expect(parseContinueArgs(["t-1", "--at", "08:00", "-p", "go"])).toEqual({
      taskId: "t-1",
      prompt: "go",
      at: "08:00",
    });
    expect(() => parseContinueArgs(["t-1", "--at", "08:00", "--in", "1h"])).toThrow("give one");
    expect(() => parseContinueArgs(["t-1", "--at"])).toThrow("usage: seance continue");
  });
});

describe("parseAmendArgs, not before", () => {
  test("--in and --at resolve to an instant; --not-before none clears; alone is a valid amendment", () => {
    const before = Date.now();
    const timed = parseAmendArgs(["t-1", "--in", "2h"]);
    expect(timed.notBefore).toBeGreaterThanOrEqual(before + 7_200_000);
    expect(timed.notBefore).toBeLessThanOrEqual(Date.now() + 7_200_000);
    expect(typeof parseAmendArgs(["t-1", "--at", "21:30"]).notBefore).toBe("number");
    expect(parseAmendArgs(["t-1", "--not-before", "none"])).toEqual({ taskId: "t-1", notBefore: null });
  });

  test("anything but none after --not-before, two timings, or a bad time is refused", () => {
    expect(() => parseAmendArgs(["t-1", "--not-before", "tomorrow"])).toThrow("only `none`");
    expect(() => parseAmendArgs(["t-1", "--in", "2h", "--not-before", "none"])).toThrow("give one of");
    expect(() => parseAmendArgs(["t-1", "--at", "21:30", "--at", "22:00"])).toThrow("given twice");
    expect(() => parseAmendArgs(["t-1", "--in", "1h", "--in", "2h"])).toThrow("given twice");
    expect(() => parseAmendArgs(["t-1", "--in", "soon"])).toThrow("duration");
    expect(() => parseAmendArgs(["t-1", "--at", "2020-01-01T10:00"])).toThrow("in the past");
  });
});

describe("parseAmendArgs, deps", () => {
  test("--after adds edges, opened by default; --drop-after removes; together, or beside other fields", () => {
    expect(parseAmendArgs(["t-1", "--after", "t-0", "--after", "t-9:merged"])).toEqual({
      taskId: "t-1",
      deps: {
        add: [
          { task: "t-0", after: "opened" },
          { task: "t-9", after: "merged" },
        ],
      },
    });
    expect(parseAmendArgs(["t-1", "--drop-after", "t-0", "--after", "t-9:done", "--title", "x"])).toEqual({
      taskId: "t-1",
      title: "x",
      deps: { add: [{ task: "t-9", after: "done" }], drop: ["t-0"] },
    });
  });

  test("--replace-after makes the --after list the whole list, none clearing it", () => {
    expect(parseAmendArgs(["t-1", "--replace-after", "--after", "t-0:done"])).toEqual({
      taskId: "t-1",
      deps: { replace: [{ task: "t-0", after: "done" }] },
    });
    expect(parseAmendArgs(["t-1", "--replace-after"])).toEqual({ taskId: "t-1", deps: { replace: [] } });
  });

  test("a bad when, a missing id, replace beside drop, or a task named twice is refused", () => {
    expect(() => parseAmendArgs(["t-1", "--after", "t-0:later"])).toThrow("--after takes");
    expect(() => parseAmendArgs(["t-1", "--after", ":done"])).toThrow("--after takes");
    expect(() => parseAmendArgs(["t-1", "--replace-after", "--drop-after", "t-0"])).toThrow("--replace-after takes no");
    expect(() => parseAmendArgs(["t-1", "--after", "t-0", "--drop-after", "t-0"])).toThrow("no task named twice");
    expect(() => parseAmendArgs(["t-1", "--after", "t-0", "--after", "t-0:done"])).toThrow("no task named twice");
  });
});

describe("parseInstallArgs", () => {
  test("bare install stays user-scope", () => {
    expect(parseInstallArgs([])).toEqual({ system: false });
  });

  test("--system with the values a root install can't infer", () => {
    expect(parseInstallArgs(["--system", "--user", "ada", "--state-dir", "/srv/seance", "--path", "/opt/bin"])).toEqual(
      {
        system: true,
        user: "ada",
        stateDir: "/srv/seance",
        pathEnv: "/opt/bin",
      },
    );
  });

  test("a flag left without its value is usage, not an empty PATH in a unit", () => {
    expect(() => parseInstallArgs(["--system", "--path"])).toThrow("usage:");
    expect(() => parseInstallArgs(["--system", "--user"])).toThrow("usage:");
  });

  test("unknown flags, bare words, and system-only flags without --system are usage errors", () => {
    expect(() => parseInstallArgs(["--nope"])).toThrow("usage:");
    expect(() => parseInstallArgs(["system"])).toThrow("usage:");
    expect(() => parseInstallArgs(["--user", "ada"])).toThrow(/only apply to/u);
  });
});

describe("parseRaycastArgs", () => {
  test("the two subcommands, allow-listed", () => {
    expect(parseRaycastArgs(["install"])).toBe("install");
    expect(parseRaycastArgs(["uninstall"])).toBe("uninstall");
  });

  // Unlike `mcp`, which serves the MCP server when invoked bare, `raycast`
  // alone names no action at all.
  test("a bare invocation is usage, not a default action", () => {
    expect(() => parseRaycastArgs([])).toThrow("usage:");
  });

  test("unknown subcommands and stray arguments are usage errors", () => {
    expect(() => parseRaycastArgs(["reinstall"])).toThrow(/unknown raycast subcommand "reinstall"/u);
    expect(() => parseRaycastArgs(["--system"])).toThrow("usage:");
    expect(() => parseRaycastArgs(["install", "--force"])).toThrow(/takes no arguments/u);
  });
});

describe("install --system as a normal user", () => {
  // Gated on a running systemd too, not just Linux: the privilege refusal comes
  // after the systemd probe, so in a container or a WSL distro without systemd the
  // message under test is the other one — and that ordering is deliberate, an
  // operator with no systemd gains nothing from being told to sudo first.
  test.if(process.platform === "linux" && process.getuid?.() !== 0 && systemdRunning())(
    "refuses, naming the sudo form",
    async () => {
      // The refusal has to land before anything is written, and it has to say what
      // to run — the whole point of folding the runbook into the CLI.
      await expect(cmdInstall(["--system"])).rejects.toThrow(
        /sudo --preserve-env=PATH "\$\(command -v seance\)" install --system/u,
      );
    },
  );
});

describe("plistContent", () => {
  test("contains label, program arguments, keepalive, and captured PATH", () => {
    const plist = plistContent("/opt/bun", "/repo/daemon/src/main.ts", "/opt/homebrew/bin:/usr/bin");
    expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(plist).toContain("<string>/opt/bun</string>");
    expect(plist).toContain("<string>/repo/daemon/src/main.ts</string>");
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    expect(plist).toContain("/opt/homebrew/bin:/usr/bin");
  });

  test("sets an ExitTimeOut that outlasts the shutdown drain, and doctor accepts it", () => {
    const plist = plistContent("/opt/bun", "/repo/daemon/src/main.ts", "/bin");
    expect(plist).toContain(`<key>ExitTimeOut</key><integer>${LAUNCHD_EXIT_TIMEOUT_S}</integer>`);
    expect(LAUNCHD_EXIT_TIMEOUT_S * 1000).toBeGreaterThan(SHUTDOWN_DRAIN_MS);
    expect(Number.isInteger(LAUNCHD_EXIT_TIMEOUT_S)).toBe(true);
    expect(exitTimeoutCheck(plist)).toBeNull();
  });

  test("doctor warns on a plist from before ExitTimeOut, naming the fix", () => {
    const old = plistContent("/opt/bun", "/m.ts", "/bin").replace(
      /\s*<key>ExitTimeOut<\/key><integer>\d+<\/integer>/u,
      "",
    );
    expect(old).not.toContain("ExitTimeOut");
    expect(exitTimeoutCheck(old)).toMatchObject({ level: "warn", message: expect.stringContaining("seance install") });
  });

  test("escapes XML-hostile characters in paths", () => {
    const plist = plistContent("/o<p>t/bun", "/a&b/main.ts", "/bin");
    expect(plist).toContain("/o&lt;p&gt;t/bun");
    expect(plist).toContain("/a&amp;b/main.ts");
  });
});

describe("plistBunPath", () => {
  test("round-trips plistContent, XML escaping included", () => {
    expect(plistBunPath(plistContent("/opt/bun", "/repo/daemon/src/main.ts", "/bin"))).toBe("/opt/bun");
    expect(plistBunPath(plistContent("/o<p>t/&bun", "/repo/main.ts", "/bin"))).toBe("/o<p>t/&bun");
  });

  test("null when there are no ProgramArguments — a parse miss must not read as drift", () => {
    expect(plistBunPath("<plist><dict></dict></plist>")).toBeNull();
  });
});

describe("parseModArgs", () => {
  test("accepts exactly install or uninstall, with no extra arguments", () => {
    expect(parseModArgs(["install"])).toBe("install");
    expect(parseModArgs(["uninstall"])).toBe("uninstall");
    expect(() => parseModArgs([])).toThrow("usage:");
    expect(() => parseModArgs(["reinstall"])).toThrow(/unknown mod subcommand "reinstall"/u);
    expect(() => parseModArgs(["install", "--force"])).toThrow(/takes no arguments/u);
  });
});

describe("parseAmendArgs", () => {
  test("bare words after the id are appended to the prompt", () => {
    expect(parseAmendArgs(["t-1", "also", "check", "the", "docs"])).toEqual({
      taskId: "t-1",
      prompt: { mode: "append", text: "also check the docs" },
    });
  });

  test("--replace makes the words the prompt, and with none clears it", () => {
    expect(parseAmendArgs(["t-1", "--replace", "do", "this"])).toEqual({
      taskId: "t-1",
      prompt: { mode: "replace", text: "do this" },
    });
    expect(parseAmendArgs(["t-1", "--replace"])).toEqual({ taskId: "t-1", prompt: { mode: "replace", text: "" } });
  });

  test("fields set alone; an empty title and `default` model or effort clear them", () => {
    expect(parseAmendArgs(["t-1", "--title", "New", "--model", "opus", "--effort", "high"])).toEqual({
      taskId: "t-1",
      title: "New",
      model: "opus",
      effort: "high",
    });
    expect(parseAmendArgs(["t-1", "--title", "", "--model", "default", "--effort", "default"])).toEqual({
      taskId: "t-1",
      title: null,
      model: null,
      effort: null,
    });
    // A flag's value is taken as is, even one that looks like a flag.
    expect(parseAmendArgs(["t-1", "--title", "--replace"])).toEqual({ taskId: "t-1", title: "--replace" });
  });

  test("nothing to amend, no id, an unknown flag or a flag missing its value is a usage error", () => {
    for (const argv of [[], ["t-1"], ["--replace"], ["t-1", "--nope", "x"], ["t-1", "--title"], ["t-1", "-r"]]) {
      expect(() => parseAmendArgs(argv)).toThrow(/^usage: seance amend/u);
    }
  });
});

describe("parseAccountArg", () => {
  test("names the account after --account, null without it; the account form takes nothing else", () => {
    expect(parseAccountArg(["--account", "work"], "close")).toBe("work");
    expect(parseAccountArg(["--account", "me@work.example"], "open")).toBe("me@work.example");
    expect(parseAccountArg(["Desktop", "--now"], "close")).toBeNull();
    for (const argv of [
      ["--account"],
      ["--account", "--now"],
      ["Desktop", "--account", "work"],
      ["--account", "work", "--wait"],
    ]) {
      expect(() => parseAccountArg(argv, "close")).toThrow("usage: seance close");
      expect(() => parseAccountArg(argv, "open")).toThrow("usage: seance open");
    }
  });
});

describe("parseAvailabilityArgs", () => {
  test("takes at most the one machine; none means this one", () => {
    const none = { wait: false, now: false, drain: false };
    expect(parseAvailabilityArgs([], "close")).toEqual({ machine: null, ...none });
    expect(parseAvailabilityArgs(["Desktop"], "open")).toEqual({ machine: "Desktop", ...none });
    for (const argv of [["a", "b"], ["--nope"]]) {
      expect(() => parseAvailabilityArgs(argv, "close")).toThrow(
        "usage: seance close [<machine>] [--drain] [--now] [--wait]",
      );
      expect(() => parseAvailabilityArgs(argv, "open")).toThrow("usage: seance open [<machine>]");
    }
  });

  test("close takes --wait, in either position; open refuses it", () => {
    const waits = { wait: true, now: false, drain: false };
    expect(parseAvailabilityArgs(["--wait"], "close")).toEqual({ machine: null, ...waits });
    expect(parseAvailabilityArgs(["Desktop", "--wait"], "close")).toEqual({ machine: "Desktop", ...waits });
    expect(parseAvailabilityArgs(["--wait", "Desktop"], "close")).toEqual({ machine: "Desktop", ...waits });
    expect(() => parseAvailabilityArgs(["--wait"], "open")).toThrow("usage: seance open [<machine>]");
    expect(() => parseAvailabilityArgs(["--wait", "-x"], "close")).toThrow("usage: seance close");
  });

  test("close takes --now, which implies --drain, alone or with a machine and --wait; open refuses it", () => {
    expect(parseAvailabilityArgs(["--now"], "close")).toEqual({ machine: null, wait: false, now: true, drain: true });
    expect(parseAvailabilityArgs(["Desktop", "--now", "--wait"], "close")).toEqual({
      machine: "Desktop",
      wait: true,
      now: true,
      drain: true,
    });
    expect(() => parseAvailabilityArgs(["--now"], "open")).toThrow("usage: seance open [<machine>]");
  });

  test("close takes --drain; open refuses it", () => {
    expect(parseAvailabilityArgs(["--drain", "Desktop"], "close")).toEqual({
      machine: "Desktop",
      wait: false,
      now: false,
      drain: true,
    });
    expect(() => parseAvailabilityArgs(["--drain"], "open")).toThrow("usage: seance open [<machine>]");
  });
});

describe("parsePassArgs", () => {
  test("takes exactly one task id", () => {
    expect(parsePassArgs(["t-1"])).toEqual({ taskId: "t-1" });
    for (const argv of [[], ["t-1", "t-2"], ["--force"]]) {
      expect(() => parsePassArgs(argv)).toThrow("usage: seance pass");
    }
  });
});
