import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AUTONOMY_LEVELS,
  STANDING_INSTRUCTION,
  WORKTREE_AND_BRANCH_GONE,
  type AutonomyLevel,
  type RepoEntry,
  type SessionEntry,
  type SpawnRequest,
} from "@seance/shared";
import { AUTONOMY_PREAMBLE, autonomyNote, autonomySystemPrompt } from "../src/autonomy.ts";
import { SpawnFailure, type SpawnOutcome } from "../src/backend.ts";
import { exec, git } from "../src/exec.ts";
import { scanRepos } from "../src/scan.ts";
import { LaunchLedger } from "../src/launch-ledger.ts";
import { reapAudit } from "../src/audit.ts";
import { despawnSession } from "../src/despawn.ts";
import { withReapLock } from "../src/reap.ts";
import { markClosed, tmuxHarvestPanes } from "../src/exit-status.ts";
import { EndedTasks } from "../src/session-events.ts";
import { listClaudeSessions, paneInfo } from "../src/sessions.ts";
import { isLineage, lineageScope } from "../src/lineage.ts";
import { sessionName, spawnSession, type SpawnOptions } from "../src/spawn.ts";
import { CLOSED_OPTION_PREFIX, FIELD_SEP, resolveTargetSession, tmux, tmuxOk } from "../src/tmux.ts";
import {
  addWorktree,
  makeClaudeStub,
  makeGitFixture,
  pollUntil,
  usePrivateTmux,
  type ClaudeStub,
  type GitFixture,
  type PrivateTmux,
} from "./fixtures.ts";

// A deadline, not a duration: the wait returns on the stub's title (0.3s after
// startup, which macOS can stretch under load), so a wide one adds no latency
// to a spawn that registers. Only the stuck stub ever runs it out, and it
// gets its own budget below. Each carries the fixture home, so pre-trust never
// reaches the developer's own config; set once `beforeAll` has made it.
let WAIT: SpawnOptions;
let STUCK_WAIT: SpawnOptions;
// Failure tests race the stub's actual death (0.3s sleep + process startup)
// against the deadline the same way; polling makes the width free.
let FAIL_WAIT: SpawnOptions;
let base: string;
let home: string;
let privateTmux: PrivateTmux | undefined;
let fixture: GitFixture;
let stub: ClaudeStub;
let repos: readonly RepoEntry[];

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "seance-spawn-"));
  privateTmux = usePrivateTmux(base, "spawn");
  // A tag in the environment the private tmux server boots from — as when the
  // suite runs inside a séance session — which no window may inherit.
  process.env["SEANCE_MACHINE_TAG"] = "outer";
  process.env["CLAUDE_CONFIG_DIR"] = join(base, "claude-config");
  // A continuation's re-add takes reap's lock under `stateDir()/run`: never the developer's own, where a live daemon reaps.
  process.env["SEANCE_STATE_DIR"] = join(base, "state");
  home = join(base, "home");
  await mkdir(home, { recursive: true });
  WAIT = { tmuxSession: "main", waitMs: 5_000, home };
  STUCK_WAIT = { tmuxSession: "main", waitMs: 700, home };
  FAIL_WAIT = { tmuxSession: "main", waitMs: 5_000, home };
  fixture = await makeGitFixture(base);
  stub = await makeClaudeStub(base);
  process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
  repos = await scanRepos([fixture.root]);
});

afterAll(async () => {
  await privateTmux?.dispose();
  delete process.env["SEANCE_CLAUDE_BIN"];
  delete process.env["SEANCE_MACHINE_TAG"];
  delete process.env["CLAUDE_CONFIG_DIR"];
  delete process.env["SEANCE_STATE_DIR"];
  await rm(base, { recursive: true, force: true });
});

type TrustMap = Record<string, { hasTrustDialogAccepted?: boolean } | undefined>;

async function trustOf(claudeConfig: string): Promise<TrustMap> {
  const config = (await Bun.file(claudeConfig).json()) as { projects?: TrustMap };
  return config.projects ?? {};
}

describe("spawnSession (real tmux, real git, stub claude)", () => {
  test("scan found the fixture repo with its default branch", () => {
    expect(repos).toHaveLength(1);
    expect(repos[0]?.name).toBe("myrepo");
    expect(repos[0]?.defaultBranch).toBe("main");
  });

  // The worktree itself is claude's (`--worktree` branches from origin/<default>
  // unless the machine sets worktree.baseRef to "head"), and the stub never
  // creates one — so what is asserted here is the daemon's whole share: the
  // flag goes out, origin/<default> is fetched up to origin's tip, and the
  // checkout is otherwise left exactly as it was found.
  test("worktree spawn: passes --worktree, fetches the base, leaves HEAD, detection sees it", async () => {
    await fixture.advanceOrigin();
    const before = await headOf(fixture.repoPath);
    const beforeTracking = await headOf(fixture.repoPath, "origin/main");
    await rm(stub.argvFile, { force: true });

    const outcome = await spawnSession(
      { repo: "myrepo", mode: "worktree", title: "Fix Tests", prompt: "fix the tests" },
      repos,
      WAIT,
    );

    expect(outcome.window).toBe("Fix Tests");
    expect(outcome.path).toEndWith(join(".claude", "worktrees", "fix-tests"));
    expect(outcome.note).toBeUndefined();

    const argv = await stub.argv();
    expect(argv[argv.indexOf("--worktree") + 1]).toBe("fix-tests");

    // With origin ahead of the clone, both halves could move: the tracking ref
    // reaches origin's tip (the base claude will branch from), while HEAD stays
    // put — the deleted ff-only merge must not come back with the fetch.
    expect(await headOf(fixture.repoPath)).toBe(before);
    expect(await headOf(fixture.repoPath, "origin/main")).not.toBe(beforeTracking);
    expect(await headOf(fixture.repoPath, "origin/main")).toBe(await headOf(fixture.barePath, "main"));

    // the window exists in the main session and the pane survived
    const windows = await tmuxOk(["list-windows", "-t", "main", "-F", "#{window_name}"]);
    expect(windows).toContain("Fix Tests");

    // detection: the stub titled its pane, pane path is the repo → mapped
    expect(outcome.registered).toBe(true);
    const found = await waitForSession("Fix Tests");
    expect(found).toBeDefined();
    expect(found?.repo).toBe("myrepo");
    // Untracked: no task to continue, so no id is chosen.
    expect(argv).not.toContain("--session-id");
    expect(outcome.session).toBeUndefined();

    await tmux(["kill-window", "-t", "main:Fix Tests"]);
  });

  test("a worktree task gets a session id of the daemon's own, fresh per spawn, before the terminator", async () => {
    const ids: string[] = [];
    for (const n of [1, 2]) {
      // oxlint-disable-next-line no-await-in-loop -- one stub argv file, read per spawn
      await rm(stub.argvFile, { force: true });
      // oxlint-disable-next-line no-await-in-loop
      const outcome = await spawnSession(
        { repo: "myrepo", mode: "worktree", title: `Sid ${n}`, prompt: "go", taskId: `task-sid-${n}` },
        repos,
        WAIT,
      );
      try {
        // oxlint-disable-next-line no-await-in-loop
        const argv = await stub.argv();
        const id = argv[argv.indexOf("--session-id") + 1] ?? "";
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
        expect(argv.indexOf("--session-id")).toBeLessThan(argv.indexOf("--"));
        expect(argv).not.toContain("--resume");
        expect(argv).not.toContain("--continue");
        expect(outcome.session).toBe(id);
        ids.push(id);
      } finally {
        // oxlint-disable-next-line no-await-in-loop
        await killWindow(outcome.window);
      }
    }
    expect(new Set(ids).size).toBe(2);
  });

  test("every session's system prompt carries its level; only a task's the standing instruction, as one argv word", async () => {
    const tasked = await spawnSession(
      { repo: "myrepo", mode: "worktree", title: "Standing", prompt: "go", taskId: "task-standing" },
      repos,
      WAIT,
    );
    try {
      const argv = await stub.argv();
      const at = argv.indexOf("--append-system-prompt");
      expect(at).toBeGreaterThan(-1);
      expect(argv[at + 1]).toBe(`${autonomySystemPrompt("checkpoint")}\n\n${STANDING_INSTRUCTION}`);
      expect(at).toBeLessThan(argv.indexOf("--"));
      // Sessions are recognised by `--remote-control` in the pane's command (`sessions.ts`); the text must not carry it.
      expect(STANDING_INSTRUCTION).not.toContain("--remote-control");
      for (const level of AUTONOMY_LEVELS) expect(autonomySystemPrompt(level)).not.toContain("--remote-control");
    } finally {
      await killWindow(tasked.window);
    }
    await rm(stub.argvFile, { force: true });
    const untracked = await spawnSession({ repo: "myrepo", mode: "here", title: "No Standing" }, repos, WAIT);
    try {
      const argv = await stub.argv();
      expect(argv[argv.indexOf("--append-system-prompt") + 1]).toBe(autonomySystemPrompt("checkpoint"));
    } finally {
      await killWindow(untracked.window);
    }
  });

  // The one case pane liveness and session detection disagree on: a claude
  // parked on a startup dialog is alive, so this is no failure, but it never
  // titles the pane and so never registers. The window is left for a human to
  // attach to, not killed — the ack reports it as pending.
  test("a claude that never titles its pane is alive but unregistered, and stays up", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.stuck;
    try {
      const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "Stuck" }, repos, STUCK_WAIT);
      expect(outcome.registered).toBe(false);
      const windows = await tmuxOk(["list-windows", "-t", "main", "-F", "#{window_name}"]);
      expect(windows).toContain("Stuck");
      expect((await listClaudeSessions(repos)).find((s) => s.window === "Stuck")).toBeUndefined();
      await killWindow(outcome.window);
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
    }
  });

  test("a title carrying the format separator stays detectable", async () => {
    const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "fix | build" }, repos, WAIT);
    expect(outcome.window).toBe("fix - build");

    expect((await waitForSession(outcome.window))?.repo).toBe("myrepo");

    // renamed outside séance, tmux substitutes the separator out of the format
    await tmuxOk(["rename-window", "-t", `main:${outcome.window}`, "a | b"]);
    expect((await waitForSession("a - b"))?.repo).toBe("myrepo");

    await tmux(["kill-window", "-t", "main:a - b"]);
  });

  test("here mode: launches at the repo root, no git preparation", async () => {
    const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "Here Now" }, repos, WAIT);
    expect(outcome.path).toBe(fixture.repoPath);
    await tmux(["kill-window", "-t", "main:Here Now"]);
  });

  test("spawn answers claude's trust dialog up front in its config", async () => {
    // A home of its own: trust is memoized per config file for the process, so in any order after another test's spawn
    // under the shared home this file's reset would never be written again.
    const ownHome = await mkdtemp(join(base, "trust-home-"));
    const claudeConfig = join(ownHome, ".claude.json");
    await Bun.write(claudeConfig, JSON.stringify({ projects: {} }));

    const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "Trusting" }, repos, {
      ...WAIT,
      home: ownHome,
    });

    expect((await trustOf(claudeConfig))[fixture.repoPath]?.hasTrustDialogAccepted).toBe(true);
    await tmux(["kill-window", "-t", `main:${outcome.window}`]);
  });

  // The owner's shell hook runs claude in a named exclave with that exclave's
  // config dir, so trust written anywhere else leaves the dialog up and the
  // session dead — whatever CLAUDE_CONFIG_DIR the daemon itself runs with.
  test("a repo in a named exclave is trusted in that exclave's config, not the default one", async () => {
    const workConfig = join(home, ".claude-work", ".claude.json");
    const defaultConfig = join(home, ".claude.json");
    await Bun.write(workConfig, JSON.stringify({ projects: {} }));
    await Bun.write(defaultConfig, JSON.stringify({ projects: {} }));
    const inWork = repos.map((repo) => ({ ...repo, exclave: "work" }));

    const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "In Work" }, inWork, WAIT);
    try {
      expect((await trustOf(workConfig))[fixture.repoPath]?.hasTrustDialogAccepted).toBe(true);
      expect((await trustOf(defaultConfig))[fixture.repoPath]).toBeUndefined();
    } finally {
      await tmux(["kill-window", "-t", `main:${outcome.window}`]);
    }
  });

  test("worktree name falls back to the prompt slug and dodges a leftover branch", async () => {
    await git(fixture.repoPath, ["branch", "worktree-reuse-the-name"]);
    try {
      const outcome = await spawnSession({ repo: "myrepo", mode: "worktree", prompt: "Reuse the name!" }, repos, WAIT);
      expect(outcome.path).toEndWith(join(".claude", "worktrees", "reuse-the-name-2"));
      expect(outcome.window).toBe("reuse-the-name-2");
      await killWindow(outcome.window);
    } finally {
      await git(fixture.repoPath, ["branch", "-D", "worktree-reuse-the-name"]);
    }
  });

  // The two states the old ff-only preparation refused to proceed cleanly from,
  // reporting a note that claimed the session would be based on the checkout.
  // Neither is the daemon's business now, and neither produces a note.
  test("dirty checkout: no note, and the working tree is left dirty", async () => {
    await Bun.write(join(fixture.repoPath, "README.md"), "# dirtied\n");
    try {
      const outcome = await spawnSession({ repo: "myrepo", mode: "worktree", title: "Dirty" }, repos, WAIT);
      expect(outcome.note).toBeUndefined();
      expect(await Bun.file(join(fixture.repoPath, "README.md")).text()).toBe("# dirtied\n");
      await tmux(["kill-window", "-t", "main:Dirty"]);
    } finally {
      await git(fixture.repoPath, ["checkout", "--", "README.md"]);
    }
  });

  test("checkout parked on a feature branch: no note, and it stays checked out", async () => {
    await git(fixture.repoPath, ["checkout", "-q", "-b", "side"]);
    try {
      const outcome = await spawnSession({ repo: "myrepo", mode: "worktree", title: "From Side" }, repos, WAIT);
      expect(outcome.note).toBeUndefined();
      expect((await git(fixture.repoPath, ["symbolic-ref", "--short", "HEAD"])).stdout.trim()).toBe("side");
      await killWindow(outcome.window);
    } finally {
      await git(fixture.repoPath, ["checkout", "-q", "main"]);
      await git(fixture.repoPath, ["branch", "-qD", "side"]);
    }
  });

  // Parallel spawns into one clone share a fetch: two racing for the tracking
  // ref's lock would leave the loser reporting a failure that never happened.
  test("parallel worktree spawns into one clone: both land on the fetched tip, no note", async () => {
    await fixture.advanceOrigin();
    const outcomes = await Promise.all(
      ["Twin A", "Twin B"].map((title) => spawnSession({ repo: "myrepo", mode: "worktree", title }, repos, WAIT)),
    );
    expect(outcomes.map((o) => o.note)).toEqual([undefined, undefined]);
    expect(await headOf(fixture.repoPath, "origin/main")).toBe(await headOf(fixture.barePath, "main"));
    await Promise.all(outcomes.map((o) => killWindow(o.window)));
  });

  // Offline or auth-less is no reason to refuse a spawn: it goes ahead on the
  // refs on disk, and the note is the only place the staleness can surface.
  test("unreachable origin: the spawn still lands, and the note says the base may be stale", async () => {
    // Own fetch first, so "last fetched" holds without an earlier test having fetched.
    await git(fixture.repoPath, ["fetch", "-q", "origin"]);
    await git(fixture.repoPath, ["remote", "set-url", "origin", join(base, "nowhere.git")]);
    try {
      const outcome = await spawnSession({ repo: "myrepo", mode: "worktree", title: "Offline" }, repos, WAIT);
      expect(outcome.registered).toBe(true);
      expect(outcome.note).toContain("couldn't fetch origin/main");
      expect(outcome.note).toContain("last fetched");
      await killWindow(outcome.window);
    } finally {
      await git(fixture.repoPath, ["remote", "set-url", "origin", fixture.barePath]);
    }
  });

  test("here spawn on a checkout behind origin: notes how far, and never moves HEAD", async () => {
    await fixture.advanceOrigin();
    const before = await headOf(fixture.repoPath);
    const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "Behind" }, repos, WAIT);
    const behind = (await git(fixture.repoPath, ["rev-list", "--count", "HEAD..origin/main"])).stdout.trim();
    expect(Number(behind)).toBeGreaterThan(0);
    expect(outcome.note).toContain(`${behind} commit`);
    expect(await headOf(fixture.repoPath)).toBe(before);
    expect(await headOf(fixture.repoPath, "origin/main")).toBe(await headOf(fixture.barePath, "main"));
    await killWindow(outcome.window);
  });

  // "Behind" is measured against the default branch, so a checkout on any
  // other branch has nothing to measure — and no fetch is worth running for it.
  test("here spawn on a feature branch: no fetch, no note", async () => {
    await fixture.advanceOrigin();
    const beforeTracking = await headOf(fixture.repoPath, "origin/main");
    await git(fixture.repoPath, ["checkout", "-q", "-b", "side-here"]);
    try {
      const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "Side Here" }, repos, WAIT);
      expect(outcome.note).toBeUndefined();
      expect(await headOf(fixture.repoPath, "origin/main")).toBe(beforeTracking);
      await killWindow(outcome.window);
    } finally {
      await git(fixture.repoPath, ["checkout", "-q", "main"]);
      await git(fixture.repoPath, ["branch", "-qD", "side-here"]);
    }
  });

  test("claude exiting nonzero is claude_died with the captured error, window killed", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.failing;
    try {
      await expect(spawnSession({ repo: "myrepo", mode: "here", title: "Doomed" }, repos, FAIL_WAIT)).rejects.toThrow(
        SpawnFailure,
      );
      try {
        await spawnSession({ repo: "myrepo", mode: "here", title: "Doomed" }, repos, FAIL_WAIT);
      } catch (err) {
        expect((err as SpawnFailure).code).toBe("claude_died");
        expect((err as SpawnFailure).message).toContain("boom: untrusted workspace");
      }
      const windows = await tmuxOk(["list-windows", "-t", "main", "-F", "#{window_name}"]);
      expect(windows).not.toContain("Doomed");
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
    }
  });

  test("unknown repo is repo_not_found", async () => {
    try {
      await spawnSession({ repo: "nope", mode: "worktree" }, repos, WAIT);
      expect.unreachable();
    } catch (err) {
      expect((err as SpawnFailure).code).toBe("repo_not_found");
    }
  });

  // Was `unreachable origin is fetch_failed`. The daemon no longer fetches, so
  // an unreachable remote is claude's to report: it warns and falls back to the
  // local HEAD inside the pane. `fetch_failed` stays a wire code for daemons a
  // version behind — the PWA still has copy for it.
  test("an unreachable origin no longer concerns the daemon", async () => {
    await git(fixture.repoPath, ["remote", "set-url", "origin", "/nonexistent/origin.git"]);
    try {
      const outcome = await spawnSession({ repo: "myrepo", mode: "worktree", title: "NoNet" }, repos, WAIT);
      expect(outcome.path).toEndWith(join(".claude", "worktrees", "nonet"));
      await killWindow(outcome.window);
    } finally {
      await git(fixture.repoPath, ["remote", "set-url", "origin", fixture.barePath]);
    }
  });

  test("seed prompt reaches claude on stdin, quotes and all — never argv", async () => {
    await rm(stub.argvFile, { force: true });
    await rm(stub.stdinFile, { force: true });
    const prompt = "tricky 'quoted' $prompt";
    const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "Seeded", prompt }, repos, WAIT);
    try {
      expect(await stub.stdin()).toEndWith(`Task: ${prompt}\n`);
      const argv = await stub.argv();
      // The finding this pins: an argv operand is the prompt in plaintext in
      // every local process list for the session's lifetime, readable by any
      // process the user runs — including a prompt-injected session.
      expect(argv.join("\0")).not.toContain("tricky");
      // `--remote-control [name]` takes an optional value, and a here-mode seed
      // adjacent to it became the session's *name* — the session started idle
      // with the prompt in the title. Nothing trails the terminator now.
      expect(argv.at(-1)).toBe("--");
      // tmux keeps the pane's start command for as long as the pane lives, so
      // the shell string is a second process-table-grade record: it may name
      // the seed file, never quote its contents.
      const paneCommands = await tmuxOk(["list-panes", "-a", "-F", "#{pane_start_command}"]);
      expect(paneCommands).not.toContain("tricky");
    } finally {
      await killWindow(outcome.window);
    }
  });

  test("an unseeded spawn leaves stdin alone — the pane's tty, not a file", async () => {
    await rm(stub.stdinFile, { force: true });
    const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "Unseeded" }, repos, WAIT);
    try {
      // Negative assertion: nothing to poll for, and the spawn already waited
      // out WAIT. A recorded stdin here would mean the pane lost its keyboard.
      expect(await Bun.file(stub.stdinFile).exists()).toBe(false);
    } finally {
      await killWindow(outcome.window);
    }
  });

  test("machineTag suffixes the remote-control name and leaves the tmux window bare", async () => {
    await rm(stub.argvFile, { force: true });
    const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "Tagged Run" }, repos, {
      ...WAIT,
      machineTag: "desktop",
    });
    try {
      const argv = await stub.argv();
      expect(argv[argv.indexOf("-n") + 1]).toBe("tagged-run (desktop)");
      // What the tmux-rename mod strips off a /rename: the suffix exactly as named.
      expect(await stub.machineTag()).toBe("desktop");
      // The window is local; the machine is never in question there.
      expect(outcome.window).toBe("Tagged Run");
      const windows = await tmuxOk(["list-windows", "-t", "main", "-F", "#{window_name}"]);
      expect(windows).toContain("Tagged Run");
      expect(windows).not.toContain("(desktop)");
    } finally {
      await killWindow(outcome.window);
    }
  });

  test("a spawned window opens detached: the session's current window stays current", async () => {
    // Run alone, this is the file's first spawn: boot the session the owner is typing in before it.
    const target = await resolveTargetSession("main");
    const current = async (): Promise<string> =>
      (await tmuxOk(["display-message", "-p", "-t", `${target}:`, "#{window_id}"])).trim();
    const before = await current();
    const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "Background Run" }, repos, WAIT);
    try {
      const windows = await tmuxOk(["list-windows", "-t", target, "-F", "#{window_name}"]);
      expect(windows).toContain("Background Run");
      expect(await current()).toBe(before);
    } finally {
      await killWindow(outcome.window);
    }
  });

  test("plan mode passes --permission-mode plan, and every other spawn passes no mode at all", async () => {
    await rm(stub.argvFile, { force: true });
    const planned = await spawnSession({ repo: "myrepo", mode: "here", title: "Planned", plan: true }, repos, WAIT);
    try {
      const argv = await stub.argv();
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("plan");
      // untagged machine: set empty, so the server's "outer" never leaks through
      expect(await stub.machineTag()).toBe("");
    } finally {
      await killWindow(planned.window);
    }

    // The regression guard for the PWA, the CLI and every pre-`plan` client:
    // omitting the field must leave the machine's own settings.json in charge.
    await rm(stub.argvFile, { force: true });
    const ambient = await spawnSession({ repo: "myrepo", mode: "here", title: "Ambient" }, repos, WAIT);
    try {
      expect(await stub.argv()).not.toContain("--permission-mode");
    } finally {
      await killWindow(ambient.window);
    }
  });

  // `--permission-mode plan` drops bypass from the shift+tab cycle unless the session is allowed it;
  // only the exclave's user settings.json may say so, never a repo's own committed settings.
  test("a plan spawn allows bypass only when the exclave's user settings default to it", async () => {
    const BYPASS = "--allow-dangerously-skip-permissions";
    const userSettings = join(home, ".claude", "settings.json");
    const repoSettingsDir = join(fixture.repoPath, ".claude");
    const argvOf = async (
      request: { title: string; plan?: boolean; autonomy?: AutonomyLevel },
      entries: readonly RepoEntry[] = repos,
    ): Promise<readonly string[]> => {
      await rm(stub.argvFile, { force: true });
      const outcome = await spawnSession({ repo: "myrepo", mode: "here", ...request }, entries, WAIT);
      try {
        return await stub.argv();
      } finally {
        await killWindow(outcome.window);
      }
    };
    try {
      await Bun.write(userSettings, JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
      const allowed = await argvOf({ title: "Plan Bypass", plan: true });
      expect(allowed[allowed.indexOf("--permission-mode") + 1]).toBe("plan");
      expect(allowed).toContain(BYPASS);
      // `steer` is plan mode by another name, so it keeps bypass reachable the same way.
      expect(await argvOf({ title: "Steer Bypass", autonomy: "steer" })).toContain(BYPASS);
      expect(await argvOf({ title: "Auto Bypass", autonomy: "auto" })).not.toContain(BYPASS);

      const ambient = await argvOf({ title: "Ambient Bypass" });
      expect(ambient).not.toContain(BYPASS);
      expect(ambient).not.toContain("--permission-mode");

      for (const contents of [JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }), "{not json", "[]"]) {
        await Bun.write(userSettings, contents);
        expect(await argvOf({ title: "Plan Other", plan: true })).not.toContain(BYPASS);
      }

      await rm(userSettings, { force: true });
      expect(await argvOf({ title: "Plan Missing", plan: true })).not.toContain(BYPASS);

      await Bun.write(userSettings, JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }));
      await Bun.write(
        join(repoSettingsDir, "settings.json"),
        JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }),
      );
      expect(await argvOf({ title: "Plan Repo", plan: true })).not.toContain(BYPASS);
      await rm(userSettings, { force: true });
      await rm(repoSettingsDir, { recursive: true, force: true });

      await Bun.write(
        join(home, ".claude-work", "settings.json"),
        JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }),
      );
      const inWork = repos.map((repo) => ({ ...repo, exclave: "work" }));
      expect(await argvOf({ title: "Plan Work", plan: true }, inWork)).toContain(BYPASS);
      expect(await argvOf({ title: "Plan Default", plan: true })).not.toContain(BYPASS);
    } finally {
      await rm(userSettings, { force: true });
      await rm(join(home, ".claude-work", "settings.json"), { force: true });
      await rm(repoSettingsDir, { recursive: true, force: true });
    }
  });

  test("each autonomy level reaches the window's env, the system prompt and the seed; only steer tightens the mode", async () => {
    for (const level of AUTONOMY_LEVELS) {
      await rm(stub.argvFile, { force: true });
      await rm(stub.stdinFile, { force: true });
      // oxlint-disable-next-line no-await-in-loop -- one window at a time, so each record is its own launch's
      const outcome = await spawnSession(
        { repo: "myrepo", mode: "here", title: `Level ${level}`, prompt: "do it", autonomy: level },
        repos,
        WAIT,
      );
      try {
        const argv = await stub.argv();
        if (level === "steer") expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("plan");
        else expect(argv).not.toContain("--permission-mode");
        expect(await stub.autonomy()).toBe(level);
        // The rules ride the system prompt, which a compaction keeps; the seed only names the level.
        expect(argv[argv.indexOf("--append-system-prompt") + 1]).toBe(autonomySystemPrompt(level));
        const seed = await stub.stdin();
        const note = autonomyNote(level, "claude", false);
        expect(seed).toContain(note);
        expect(seed).not.toContain(AUTONOMY_PREAMBLE[level]);
        // The level's note sits between the preamble and the task, never after the user's words.
        expect(seed.indexOf(note)).toBeLessThan(seed.indexOf("Task: do it"));
      } finally {
        await killWindow(outcome.window);
      }
    }
  });

  test("each spawn's pane carries a lineage of its own, in this tmux server's scope", async () => {
    const seen: string[] = [];
    for (const title of ["Lineage One", "Lineage Two"]) {
      // oxlint-disable-next-line no-await-in-loop -- one spawn's record at a time: the stub overwrites it
      await rm(stub.argvFile, { force: true });
      // oxlint-disable-next-line no-await-in-loop
      const outcome = await spawnSession({ repo: "myrepo", mode: "here", title, prompt: "go" }, repos, WAIT);
      try {
        // oxlint-disable-next-line no-await-in-loop
        const lineage = await stub.lineage();
        expect(lineage !== null && isLineage(lineage)).toBe(true);
        expect(lineage?.startsWith(`${lineageScope()}.`)).toBe(true);
        seen.push(lineage ?? "");
      } finally {
        // oxlint-disable-next-line no-await-in-loop
        await killWindow(outcome.window);
      }
    }
    expect(new Set(seen).size).toBe(2);
  });

  test("a spawn naming no level runs at checkpoint, and plan alone at steer", async () => {
    await rm(stub.argvFile, { force: true });
    await rm(stub.stdinFile, { force: true });
    const ambient = await spawnSession({ repo: "myrepo", mode: "here", title: "No Level", prompt: "go" }, repos, WAIT);
    try {
      // Always set, never inherited: the tmux server may have been started from a session at another level.
      expect(await stub.autonomy()).toBe("checkpoint");
      expect(await stub.argv()).toContain(autonomySystemPrompt("checkpoint"));
    } finally {
      await killWindow(ambient.window);
    }

    await rm(stub.argvFile, { force: true });
    await rm(stub.stdinFile, { force: true });
    const planned = await spawnSession(
      { repo: "myrepo", mode: "here", title: "Plan Only", prompt: "go", plan: true },
      repos,
      WAIT,
    );
    try {
      expect(await stub.autonomy()).toBe("steer");
      expect(await stub.argv()).toContain(autonomySystemPrompt("steer"));
    } finally {
      await killWindow(planned.window);
    }
  });

  test("a taskId rides the pane: listed with the session, and a second spawn for it is refused with that pane", async () => {
    const first = await spawnSession(
      { repo: "myrepo", mode: "here", title: "Task One", taskId: "task-1" },
      repos,
      WAIT,
    );
    try {
      const listed = await waitForSession(first.window);
      expect(listed?.taskId).toBe("task-1");
      // Where it lives is the point: tmux holds it, so a restarted daemon reads the same answer.
      const option = await tmuxOk(["show-options", "-p", "-v", "-t", listed?.id ?? "", "@seance-task"]);
      expect(option.trim()).toBe("task-1");

      // The first spawn has settled, so nothing in-process remembers the task — this refusal is read off tmux.
      const refused = await spawnSession(
        { repo: "myrepo", mode: "here", title: "Task Dup", taskId: "task-1" },
        repos,
        WAIT,
      ).catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(SpawnFailure);
      expect(refused).toMatchObject({ code: "task_running", id: listed?.id });
      // Refused before new-window, so there is no window to wait out.
      expect(await tmuxOk(["list-windows", "-t", "main", "-F", "#{window_name}"])).not.toContain("Task Dup");
    } finally {
      await killWindow(first.window);
    }

    // Once the session is gone the task is free again: a re-dispatch after it ended is no duplicate.
    const again = await spawnSession(
      { repo: "myrepo", mode: "here", title: "Task Again", taskId: "task-1" },
      repos,
      WAIT,
    );
    await killWindow(again.window);
  });

  test("a task session's nonzero exit stays on its dead pane until noted, then the pane goes; a clean exit is recorded by its hook, closes, and is noted as 0", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.repl;
    const ledger = LaunchLedger.memory();
    const audited: string[] = [];
    const tasks = new EndedTasks(
      ledger,
      Date.now,
      tmuxHarvestPanes(reapAudit("harvest", (line) => void audited.push(line))),
    );
    try {
      await ledger.record("task-crash");
      await ledger.record("task-clean");
      const crashed = await spawnSession(
        { repo: "myrepo", mode: "here", title: "Task Crash", taskId: "task-crash" },
        repos,
        WAIT,
      );
      const pane = (await waitForSession(crashed.window))?.id ?? "";
      await tmux(["send-keys", "-t", pane, "-l", "/crash 3"]);
      await tmux(["send-keys", "-t", pane, "Enter"]);
      await pollUntil(async () => (await paneInfo(pane))?.dead === true, `pane ${pane} dead`);
      expect((await paneInfo(pane))?.deadStatus).toBe(3);

      await tasks.harvestExits();
      expect(tasks.progress()).toEqual([expect.objectContaining({ taskId: "task-crash", exit: 3 })]);
      expect(await paneInfo(pane)).toBeNull();
      expect(audited).toEqual([expect.stringContaining(`audit reap origin=harvest closed-pane pane=${pane} `)]);

      const clean = await spawnSession(
        { repo: "myrepo", mode: "here", title: "Task Clean", taskId: "task-clean" },
        repos,
        WAIT,
      );
      const cleanPane = (await waitForSession(clean.window))?.id ?? "";
      await tmux(["send-keys", "-t", cleanPane, "-l", "/exit"]);
      await tmux(["send-keys", "-t", cleanPane, "Enter"]);
      await pollUntil(async () => (await paneInfo(cleanPane)) === null, `pane ${cleanPane} closed`);
      // The hook recorded the status before it closed the pane, so closing it from outside cannot lose it.
      expect((await tmuxOk(["show-options", "-g", "-v", "@seance-exit-task-clean"])).trim()).toBe("0:");
      await tasks.harvestExits();
      expect(tasks.progress()).toContainEqual(expect.objectContaining({ taskId: "task-clean", exit: 0 }));
      expect(tasks.progress().find((p) => p.taskId === "task-clean")?.vanished).toBeUndefined();
      expect((await tmux(["show-options", "-g", "-v", "@seance-exit-task-clean"])).exitCode).not.toBe(0);
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
      await killWindow("Task Crash");
      await killWindow("Task Clean");
    }
  });

  /** `spawnSession` the way `handleSpawn` does for a task: recorded first, then settled with the server pid. */
  async function launchTask(
    tasks: EndedTasks,
    taskId: string,
    title: string,
  ): Promise<{ pane: string; outcome: SpawnOutcome }> {
    const settle = await tasks.launch(taskId);
    const outcome = await spawnSession({ repo: "myrepo", mode: "here", title, taskId }, repos, WAIT);
    await settle(true, outcome.server === undefined ? {} : { server: outcome.server });
    return { pane: (await waitForSession(outcome.window))?.id ?? "", outcome };
  }

  // docs/scheduler.md once listed this as an open gap (harvest takes only titled panes, reap closes the
  // pane): `armTask` runs after a registration that timed out too, so the hook records the death and harvest
  // notes it from the recorded option, titled or not.
  test("a task spawn that timed out before registering and then died untitled has its exit noted; the daemon's close keeps it", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.stuck;
    const tasks = new EndedTasks(LaunchLedger.memory(), Date.now, tmuxHarvestPanes(reapAudit("harvest", () => {})));
    try {
      const settle = await tasks.launch("task-untitled");
      const outcome = await spawnSession(
        { repo: "myrepo", mode: "here", title: "Task Untitled", taskId: "task-untitled" },
        repos,
        STUCK_WAIT,
      );
      await settle(true, outcome.server === undefined ? {} : { server: outcome.server });
      expect(outcome.registered).toBe(false);
      if (outcome.handle === undefined) throw new Error("a timed-out spawn still names its window");
      const [pane = "", pid = ""] = (
        await tmuxOk(["display-message", "-p", "-t", outcome.handle, `#{pane_id}${FIELD_SEP}#{pane_pid}`])
      )
        .trim()
        .split(FIELD_SEP);
      process.kill(Number(pid), "SIGTERM");
      await pollUntil(async () => (await paneInfo(pane))?.dead === true, `pane ${pane} dead`);

      // `pane_dead` does not say the pane-died hook has run: wait for the status it records.
      const option = "@seance-exit-task-untitled";
      await pollUntil(
        async () => (await tmux(["show-options", "-g", "-v", option])).exitCode === 0,
        `${option} recorded`,
      );
      // Reap closes an untitled dead pane (harvest leaves it), noting its close first; here the pane is
      // gone before harvest has run at all, so only the hook's record can explain its exit.
      await tasks.closing("task-untitled");
      await tmuxOk(["kill-pane", "-t", pane]);
      await pollUntil(async () => {
        await tasks.harvestExits();
        return tasks.progress().some((p) => p.exit !== undefined);
      }, "harvest noted the recorded exit");
      const [entry] = tasks.progress();
      expect(entry).toMatchObject({ taskId: "task-untitled", exit: 143 });
      expect(entry?.vanished).toBeUndefined();
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
      await killWindow("Task Untitled");
    }
  });

  test("a task window keeps remain-on-exit on, hooks only its own pane, and leaves the global hooks alone; a non-task window gets off", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.repl;
    const tasks = new EndedTasks(LaunchLedger.memory(), Date.now, tmuxHarvestPanes(reapAudit("harvest", () => {})));
    try {
      // The first spawn boots the private server.
      const plain = await spawnSession({ repo: "myrepo", mode: "here", title: "Plain Window" }, repos, WAIT);
      const before = await tmuxOk(["show-hooks", "-g"]);
      const { pane, outcome } = await launchTask(tasks, "task-hooked", "Task Hooked");
      expect(outcome.server).toBe(Number((await tmuxOk(["display-message", "-p", "#{pid}"])).trim()));
      expect(await tmuxOk(["show-hooks", "-g"])).toBe(before);
      expect(await tmuxOk(["show-hooks", "-p", "-t", pane])).toContain("pane-died");
      expect((await tmuxOk(["show-options", "-w", "-v", "-t", pane, "remain-on-exit"])).trim()).toBe("on");
      expect((await tmuxOk(["show-options", "-p", "-v", "-t", pane, "remain-on-exit"])).trim()).toBe("on");

      const plainPane = (await waitForSession(plain.window))?.id ?? "";
      expect((await tmuxOk(["show-options", "-w", "-v", "-t", plainPane, "remain-on-exit"])).trim()).toBe("off");
      expect(plain.server).toBeUndefined();
      await tmux(["kill-window", "-t", plainPane]);
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
      await killWindow("Task Hooked");
    }
  });

  test("a task id outside the id pattern gets no hook and no server, and its window still keeps its dead pane", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.repl;
    const odd = "bad id'; kill-server";
    try {
      const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "Task Odd", taskId: odd }, repos, WAIT);
      const pane = (await waitForSession(outcome.window))?.id ?? "";
      expect(outcome.server).toBeUndefined();
      expect(await tmuxOk(["show-hooks", "-p", "-t", pane])).not.toContain("pane-died");
      await tmux(["send-keys", "-t", pane, "-l", "/exit"]);
      await tmux(["send-keys", "-t", pane, "Enter"]);
      await pollUntil(async () => (await paneInfo(pane))?.dead === true, `pane ${pane} dead`);
      expect((await paneInfo(pane))?.deadStatus).toBe(0);
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
      await killWindow("Task Odd");
    }
  });

  test("a task window killed while alive is noted vanished; one despawned through closing or the CLI's mark, or one that exited, is not", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.repl;
    const tasks = new EndedTasks(LaunchLedger.memory(), Date.now, tmuxHarvestPanes(reapAudit("harvest", () => {})));
    try {
      const killed = await launchTask(tasks, "task-vanish", "Task Vanish");
      const despawned = await launchTask(tasks, "task-despawn", "Task Despawn");
      const marked = await launchTask(tasks, "task-marked", "Task Marked");
      const exited = await launchTask(tasks, "task-exited", "Task Exited");
      const crashed = await launchTask(tasks, "task-crashed", "Task Crashed");
      await tasks.harvestExits();
      expect(tasks.progress()).toEqual([]);

      await tmuxOk(["kill-window", "-t", killed.pane]);
      await despawnSession(despawned.pane, { force: true, closing: (id) => tasks.closing(id) });
      // As `seance despawn` does, in a process without the ledger.
      await despawnSession(marked.pane, { force: true, closing: markClosed });
      await tmux(["send-keys", "-t", exited.pane, "-l", "/exit"]);
      await tmux(["send-keys", "-t", exited.pane, "Enter"]);
      await tmux(["send-keys", "-t", crashed.pane, "-l", "/crash 4"]);
      await tmux(["send-keys", "-t", crashed.pane, "Enter"]);
      await pollUntil(async () => (await paneInfo(exited.pane)) === null, `pane ${exited.pane} closed`);
      await pollUntil(async () => (await paneInfo(crashed.pane))?.dead === true, `pane ${crashed.pane} dead`);

      await pollUntil(async () => {
        await tasks.harvestExits();
        return tasks.progress().some((p) => p.taskId === "task-vanish" && p.vanished === true);
      }, "task-vanish noted vanished");
      const progress = tasks.progress();
      expect(progress.filter((p) => p.vanished === true).map((p) => p.taskId)).toEqual(["task-vanish"]);
      expect(progress.find((p) => p.taskId === "task-exited")).toMatchObject({ exit: 0 });
      expect(progress.find((p) => p.taskId === "task-crashed")).toMatchObject({ exit: 4 });
      expect(progress.find((p) => p.taskId === "task-despawn")?.vanished).toBeUndefined();
      expect(progress.find((p) => p.taskId === "task-marked")?.vanished).toBeUndefined();
      // Noted, so unset: the next pass has nothing left to read.
      expect((await tmux(["show-options", "-gv", `${CLOSED_OPTION_PREFIX}task-marked`])).exitCode).not.toBe(0);
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
      for (const title of ["Task Vanish", "Task Despawn", "Task Marked", "Task Exited", "Task Crashed"])
        await killWindow(title);
    }
  });

  test("a task pane joined into a window with remain-on-exit off keeps its own on and its hook: a clean exit is still recorded", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.repl;
    const tasks = new EndedTasks(LaunchLedger.memory(), Date.now, tmuxHarvestPanes(reapAudit("harvest", () => {})));
    try {
      const plain = await spawnSession({ repo: "myrepo", mode: "here", title: "Plain Join" }, repos, WAIT);
      const plainPane = (await waitForSession(plain.window))?.id ?? "";
      const { pane } = await launchTask(tasks, "task-joined", "Task Joined");
      await tmuxOk(["join-pane", "-d", "-s", pane, "-t", plainPane]);
      expect((await tmuxOk(["show-options", "-w", "-v", "-t", plainPane, "remain-on-exit"])).trim()).toBe("off");
      expect((await tmuxOk(["show-options", "-p", "-v", "-t", pane, "remain-on-exit"])).trim()).toBe("on");
      expect(await tmuxOk(["show-hooks", "-p", "-t", pane])).toContain("pane-died");

      await tmux(["send-keys", "-t", pane, "-l", "/exit"]);
      await tmux(["send-keys", "-t", pane, "Enter"]);
      await pollUntil(async () => (await paneInfo(pane)) === null, `pane ${pane} closed by its hook`);
      expect((await tmuxOk(["show-options", "-g", "-v", "@seance-exit-task-joined"])).trim()).toBe("0:");
      await tasks.harvestExits();
      expect(tasks.progress().find((p) => p.taskId === "task-joined")).toMatchObject({ exit: 0 });
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
      await killWindow("Plain Join");
      await killWindow("Task Joined");
    }
  });

  test.each([
    ["alone", false],
    ["in a session group", true],
  ])(
    "a clean exit of the server's last pane (%s) leaves the dead pane: the server stays up and the exit is noted, not vanished",
    async (name, grouped) => {
      process.env["SEANCE_CLAUDE_BIN"] = stub.repl;
      const shared = process.env["SEANCE_TMUX_SOCKET"];
      const alone = usePrivateTmux(base, `spawn-last-${grouped ? "group" : "alone"}`);
      try {
        const tasks = new EndedTasks(LaunchLedger.memory(), Date.now, tmuxHarvestPanes(reapAudit("harvest", () => {})));
        const { pane, outcome } = await launchTask(tasks, "task-last", "Task Last");
        // A fresh server boots with a bootstrap pane of its own: drop it, so the task's is the only one.
        for (const other of (await tmuxOk(["list-panes", "-a", "-F", "#{pane_id}"])).split("\n")) {
          // oxlint-disable-next-line no-await-in-loop -- one pane at a time
          if (other !== "" && other !== pane) await tmuxOk(["kill-pane", "-t", other]);
        }
        expect((await tmuxOk(["list-panes", "-a", "-F", "#{pane_id}"])).trim()).toBe(pane);
        if (grouped) {
          // A grouped sibling counts in `server_sessions` but shares the one window.
          const session = (await tmuxOk(["display-message", "-p", "-t", pane, "#{session_name}"])).trim();
          await tmuxOk(["new-session", "-d", "-t", session, "-s", `${name.replaceAll(" ", "-")}-sibling`]);
        }
        await tmux(["send-keys", "-t", pane, "-l", "/exit"]);
        await tmux(["send-keys", "-t", pane, "Enter"]);
        await pollUntil(async () => (await paneInfo(pane))?.dead === true, `pane ${pane} dead`);
        // Killed by the hook, the server would have exited with the option it just recorded.
        expect(Number((await tmuxOk(["display-message", "-p", "#{pid}"])).trim())).toBe(outcome.server ?? -1);
        expect((await paneInfo(pane))?.deadStatus).toBe(0);
        await tasks.harvestExits();
        expect(tasks.progress().find((p) => p.taskId === "task-last")).toMatchObject({ exit: 0 });
        expect(tasks.progress().find((p) => p.taskId === "task-last")?.vanished).toBeUndefined();
      } finally {
        process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
        await alone.dispose();
        if (shared !== undefined) process.env["SEANCE_TMUX_SOCKET"] = shared;
      }
    },
  );

  test("the CLI's graceful despawn of the server's last pane leaves it dead for harvest: the server stays up, the exit is noted, not vanished", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.repl;
    const shared = process.env["SEANCE_TMUX_SOCKET"];
    const alone = usePrivateTmux(base, "spawn-last-cli");
    try {
      const tasks = new EndedTasks(LaunchLedger.memory(), Date.now, tmuxHarvestPanes(reapAudit("harvest", () => {})));
      const { pane, outcome } = await launchTask(tasks, "task-last-cli", "Task Last Cli");
      for (const other of (await tmuxOk(["list-panes", "-a", "-F", "#{pane_id}"])).split("\n")) {
        // oxlint-disable-next-line no-await-in-loop -- one pane at a time
        if (other !== "" && other !== pane) await tmuxOk(["kill-pane", "-t", other]);
      }
      // As `seance despawn` calls it.
      const result = await despawnSession(pane, { force: false, closing: markClosed, leaveDeadTask: true });
      expect(result.outcome).toBe("exited");
      expect((await paneInfo(pane))?.dead).toBe(true);
      expect(Number((await tmuxOk(["display-message", "-p", "#{pid}"])).trim())).toBe(outcome.server ?? -1);
      await tasks.harvestExits();
      const progress = tasks.progress().find((p) => p.taskId === "task-last-cli");
      expect(progress).toMatchObject({ exit: 0 });
      expect(progress?.vanished).toBeUndefined();
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
      await alone.dispose();
      if (shared !== undefined) process.env["SEANCE_TMUX_SOCKET"] = shared;
    }
  });

  test("harvest settles the recorded options before it closes the server's last pane: an exit the hook closed is not lost with the server", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.repl;
    const shared = process.env["SEANCE_TMUX_SOCKET"];
    const alone = usePrivateTmux(base, "spawn-last-two");
    try {
      const tasks = new EndedTasks(LaunchLedger.memory(), Date.now, tmuxHarvestPanes(reapAudit("harvest", () => {})));
      const first = await launchTask(tasks, "task-first", "Task First");
      const crashed = await launchTask(tasks, "task-second", "Task Second");
      for (const other of (await tmuxOk(["list-panes", "-a", "-F", "#{pane_id}"])).split("\n")) {
        // oxlint-disable-next-line no-await-in-loop -- one pane at a time
        if (other !== "" && other !== first.pane && other !== crashed.pane) await tmuxOk(["kill-pane", "-t", other]);
      }
      await tmux(["send-keys", "-t", crashed.pane, "-l", "/crash 4"]);
      await tmux(["send-keys", "-t", crashed.pane, "Enter"]);
      await pollUntil(async () => (await paneInfo(crashed.pane))?.dead === true, `pane ${crashed.pane} dead`);
      // The other pane remains, so the hook closes this one's clean exit and only its option holds the status.
      const result = await despawnSession(first.pane, { force: false, closing: markClosed, leaveDeadTask: true });
      expect(result.outcome).toBe("exited");
      expect(await paneInfo(first.pane)).toBeNull();

      // Closing the crashed pane, now the server's last, ends the server.
      await tasks.harvestExits();
      const progress = tasks.progress();
      expect(progress.find((p) => p.taskId === "task-first")).toMatchObject({ exit: 0 });
      expect(progress.find((p) => p.taskId === "task-second")).toMatchObject({ exit: 4 });
      expect(progress.filter((p) => p.vanished === true)).toEqual([]);
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
      await alone.dispose();
      if (shared !== undefined) process.env["SEANCE_TMUX_SOCKET"] = shared;
    }
  });

  test("despawn notes closing, and waits for it, before it touches a task's pane", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.repl;
    const tasks = new EndedTasks(LaunchLedger.memory(), Date.now, tmuxHarvestPanes(reapAudit("harvest", () => {})));
    try {
      const { pane } = await launchTask(tasks, "task-order", "Task Order");
      const events: string[] = [];
      await despawnSession(pane, {
        force: true,
        closing: async (taskId) => {
          events.push(`closing ${taskId}`);
          // Long enough for a kill that did not wait for us to land.
          await Bun.sleep(300);
          events.push(`pane alive ${(await paneInfo(pane)) !== null}`);
        },
      });
      events.push(`pane alive ${(await paneInfo(pane)) !== null}`);
      expect(events).toEqual(["closing task-order", "pane alive true", "pane alive false"]);
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
      await killWindow("Task Order");
    }
  });

  test("a task session killed by a signal reads as 128 + the signal, as a shell reports it", async () => {
    process.env["SEANCE_CLAUDE_BIN"] = stub.repl;
    const ledger = LaunchLedger.memory();
    const tasks = new EndedTasks(ledger, Date.now, tmuxHarvestPanes(reapAudit("harvest", () => {})));
    try {
      await ledger.record("task-kill");
      const killed = await spawnSession(
        { repo: "myrepo", mode: "here", title: "Task Kill", taskId: "task-kill" },
        repos,
        WAIT,
      );
      const pane = (await waitForSession(killed.window))?.id ?? "";
      await tmux(["send-keys", "-t", pane, "-l", "/kill 9"]);
      await tmux(["send-keys", "-t", pane, "Enter"]);
      await pollUntil(async () => (await paneInfo(pane))?.dead === true, `pane ${pane} dead`);
      expect((await paneInfo(pane))?.deadStatus).toBe(137);

      await tasks.harvestExits();
      expect(tasks.progress()).toEqual([expect.objectContaining({ taskId: "task-kill", exit: 137 })]);
      expect(await paneInfo(pane)).toBeNull();
    } finally {
      process.env["SEANCE_CLAUDE_BIN"] = stub.ok;
      await killWindow("Task Kill");
    }
  });

  test("two concurrent spawns for one task start exactly one session", async () => {
    const results = await Promise.allSettled(
      ["Race A", "Race B"].map((title) =>
        spawnSession({ repo: "myrepo", mode: "here", title, taskId: "race" }, repos, WAIT),
      ),
    );
    try {
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const refused = results.find((r) => r.status === "rejected");
      expect(refused?.status === "rejected" ? refused.reason : null).toMatchObject({ code: "task_running" });
    } finally {
      await Promise.all(results.map((r) => (r.status === "fulfilled" ? killWindow(r.value.window) : undefined)));
    }
  });

  test("a spawn without a taskId tags nothing", async () => {
    const outcome = await spawnSession({ repo: "myrepo", mode: "here", title: "Untracked" }, repos, WAIT);
    try {
      const listed = await waitForSession(outcome.window);
      expect(listed).toBeDefined();
      expect(listed !== undefined && "taskId" in listed).toBe(false);
    } finally {
      await killWindow(outcome.window);
    }
  });

  // The `~/work/<repo>-<name>` layout: a hand-made worktree beside the clone,
  // which the scan no longer registers, so no path prefix can attribute it.
  test("a claude in a sibling worktree is listed under the main clone's repo", async () => {
    const sibling = join(fixture.root, "myrepo-pr633");
    await addWorktree(fixture.repoPath, sibling);
    try {
      expect((await scanRepos([fixture.root])).map((r) => r.name)).toEqual(["myrepo"]);
      await tmuxOk(["new-session", "-d", "-s", "sibling", "-n", "Sibling", "-c", sibling, stub.ok]);
      const found = await waitForSession("Sibling");
      expect(found?.path).toBe(await realpath(sibling));
      expect(found?.repo).toBe("myrepo");
    } finally {
      await tmux(["kill-session", "-t", "sibling"]);
      await git(fixture.repoPath, ["worktree", "remove", "--force", sibling]);
      // The fixture repo is shared by the whole file; leave no branch behind.
      await git(fixture.repoPath, ["branch", "-D", "wt-myrepo-pr633"]);
    }
  });
});

// A scheduler continuation resumes a failed task's conversation in the worktree its
// launch ledger noted (DESIGN.md, Daemon, "Continuing a session"). The handler
// resolves and checks the path; this is the spawn half, against a real worktree and tmux.
describe("spawnSession continuing a failed task's session", () => {
  const OLD = "cont-old";
  const CONTINUED_SESSION = "0b6e1c52-3f0d-4a8e-9c7b-2d5f4e6a1b90";
  let seq = 0;

  /** A linked worktree under the clone's `.claude/worktrees/`, as claude's `--worktree` leaves one. */
  async function makeWorktree(): Promise<{ readonly name: string; readonly path: string }> {
    seq += 1;
    const name = `cont-${seq}`;
    const raw = join(fixture.repoPath, ".claude", "worktrees", name);
    await addWorktree(fixture.repoPath, raw);
    return { name, path: await realpath(raw) };
  }

  async function dropWorktree(wt: { readonly name: string; readonly path: string }): Promise<void> {
    // Twice: a locked worktree takes `--force` twice, and an unlocked one takes the first.
    await git(fixture.repoPath, ["worktree", "remove", "--force", "--force", wt.path]);
    await git(fixture.repoPath, ["branch", "-D", `wt-${wt.name}`]);
  }

  const continuing = (
    wt: { readonly path: string },
    extra: Partial<SpawnRequest> = {},
    exit?: number,
  ): Promise<SpawnOutcome> =>
    spawnSession(
      {
        repo: "myrepo",
        mode: "continue",
        title: "Cont",
        taskId: `cont-new-${seq}`,
        continues: OLD,
        client: "scheduler",
        ...extra,
      },
      repos,
      WAIT,
      { path: wt.path, session: CONTINUED_SESSION, ...(exit === undefined ? {} : { exit }) },
    );

  const lockedOf = async (wt: { readonly path: string }): Promise<boolean> => {
    const listed = (await git(fixture.repoPath, ["worktree", "list", "--porcelain"])).stdout;
    const record = listed.split("\n\n").find((r) => r.includes(`worktree ${wt.path}`));
    return record?.includes("\nlocked") === true;
  };

  test("resumes the noted session id in the worktree, never --continue or --worktree; the pane is that directory, tagged with the new task", async () => {
    const wt = await makeWorktree();
    await rm(stub.argvFile, { force: true });
    await rm(stub.stdinFile, { force: true });
    const claudeConfig = join(home, ".claude.json");
    await Bun.write(claudeConfig, JSON.stringify({ projects: {} }));
    await fixture.advanceOrigin();
    const beforeTracking = await headOf(fixture.repoPath, "origin/main");
    let outcome: SpawnOutcome | undefined;
    try {
      outcome = await continuing(wt, { title: "Cont A", prompt: "the tests still fail" }, 137);
      expect(outcome.path).toBe(wt.path);
      expect(outcome.window).toBe("Cont A");
      const argv = await stub.argv();
      expect(argv[argv.indexOf("--resume") + 1]).toBe(CONTINUED_SESSION);
      expect(outcome.session).toBe(CONTINUED_SESSION);
      expect(argv).not.toContain("--continue");
      expect(argv).not.toContain("--session-id");
      expect(argv).not.toContain("--worktree");
      // Before the terminator: after it, claude would read it as part of the prompt.
      expect(argv.indexOf("--resume")).toBeLessThan(argv.indexOf("--"));
      expect(argv.at(-1)).toBe("--");
      // The name is the worktree's: no new one is minted for a session that already has a history.
      expect(argv[argv.indexOf("-n") + 1]).toBe(wt.name);

      // Told what happened, and the user's note, over stdin: never argv.
      const seed = await stub.stdin();
      expect(seed).toStartWith(`This session was resumed by séance in the same git worktree at ${wt.path}`);
      expect(seed).toContain("ended unexpectedly");
      expect(seed).toContain("processes it started in the background may still be running");
      expect(seed).toEndWith("\n\nFrom the user: the tests still fail\n");
      expect(argv.join("\0")).not.toContain("still fail");

      const listed = await waitForSession("Cont A");
      expect(listed?.path).toBe(wt.path);
      expect(listed?.taskId).toBe(`cont-new-${seq}`);
      // The worktree's own path is what claude's dialog asks about.
      expect((await trustOf(claudeConfig))[wt.path]?.hasTrustDialogAccepted).toBe(true);
      // Nothing is fetched: the session picks up what the dead one left, not a fresh base.
      expect(await headOf(fixture.repoPath, "origin/main")).toBe(beforeTracking);
    } finally {
      if (outcome !== undefined) await killWindow(outcome.window);
      await dropWorktree(wt);
    }
  });

  test("with no note the seed is the preamble and the level alone — a resume is always seeded, so claude's stale-resume dialog never opens", async () => {
    const wt = await makeWorktree();
    await rm(stub.stdinFile, { force: true });
    let outcome: SpawnOutcome | undefined;
    try {
      outcome = await continuing(wt, { title: "Cont Quiet" });
      const seed = await stub.stdin();
      expect(seed).toStartWith("This session was resumed by séance");
      expect(seed).toContain("was stopped before it finished (cancelled from séance)");
      expect(seed).toContain("processes it started in the background may still be running");
      // A resume restates the level whole: its system prompt is the snapshot of the first launch's, which may name
      // another level or none.
      expect(seed).toEndWith(autonomyNote("checkpoint", "claude", true));
      expect(seed).toContain(AUTONOMY_PREAMBLE.checkpoint);
      expect(seed).not.toContain("From the user");
    } finally {
      if (outcome !== undefined) await killWindow(outcome.window);
      await dropWorktree(wt);
    }
  });

  describe("a worktree reap removed", () => {
    const continuingOn = (wt: { readonly path: string }, title: string, branch?: string): Promise<SpawnOutcome> =>
      spawnSession(
        { repo: "myrepo", mode: "continue", title, taskId: `cont-new-${seq}`, continues: OLD, client: "scheduler" },
        repos,
        WAIT,
        { path: wt.path, session: CONTINUED_SESSION, ...(branch === undefined ? {} : { branch }) },
      );

    /** A commit only the worktree's branch holds, so the re-added checkout is provably that branch. */
    async function workOn(wt: { readonly path: string }): Promise<string> {
      const before = await headOf(wt.path);
      expect((await git(wt.path, ["commit", "-q", "--allow-empty", "-m", "work"])).exitCode).toBe(0);
      const tip = await headOf(wt.path);
      expect(tip).not.toBe(before);
      return tip;
    }

    test.each(["worktree remove", "rm -rf"] as const)(
      "(%s) is re-added at the same path on its kept branch, and the noted session resumes there",
      async (how) => {
        const wt = await makeWorktree();
        const tip = await workOn(wt);
        if (how === "worktree remove")
          expect((await git(fixture.repoPath, ["worktree", "remove", wt.path])).exitCode).toBe(0);
        // Removed by hand: still registered, which `worktree add` refuses until cleared.
        else await rm(wt.path, { recursive: true, force: true });
        expect(await stat(wt.path).catch(() => null)).toBeNull();
        await rm(stub.argvFile, { force: true });
        let outcome: SpawnOutcome | undefined;
        try {
          outcome = await continuingOn(wt, `Cont Readd ${how}`, `wt-${wt.name}`);
          expect(outcome.path).toBe(wt.path);
          expect(outcome.readded).toBe(true);
          expect((await stat(join(wt.path, ".git"))).isFile()).toBe(true);
          expect(await headOf(wt.path)).toBe(tip);
          expect((await git(wt.path, ["symbolic-ref", "HEAD"])).stdout.trim()).toBe(`refs/heads/wt-${wt.name}`);
          const argv = await stub.argv();
          expect(argv[argv.indexOf("--resume") + 1]).toBe(CONTINUED_SESSION);
          expect((await waitForSession(`Cont Readd ${how}`))?.path).toBe(wt.path);
        } finally {
          if (outcome !== undefined) await killWindow(outcome.window);
          await dropWorktree(wt);
        }
      },
    );

    test("is refused, launching nothing and adding no worktree, when its branch is gone too", async () => {
      const wt = await makeWorktree();
      await dropWorktree(wt);
      // A remote-tracking ref of the same name must not stand in: `worktree add` would make a branch tracking it.
      await git(fixture.repoPath, ["update-ref", `refs/remotes/origin/wt-${wt.name}`, "HEAD"]);
      try {
        const refused = await continuingOn(wt, "Cont Gone", `wt-${wt.name}`).catch((err: unknown) => err);
        expect(refused).toMatchObject({
          code: "not_continuable",
          message: expect.stringContaining(WORKTREE_AND_BRANCH_GONE),
        });
        expect(await tmuxOk(["list-windows", "-t", "main", "-F", "#{window_name}"])).not.toContain("Cont Gone");
        expect(await stat(wt.path).catch(() => null)).toBeNull();
        expect((await git(fixture.repoPath, ["branch", "--list", `wt-${wt.name}`])).stdout).toBe("");
      } finally {
        await git(fixture.repoPath, ["update-ref", "-d", `refs/remotes/origin/wt-${wt.name}`]);
      }
    });

    test("is refused when no branch was noted for it", async () => {
      const wt = await makeWorktree();
      await dropWorktree(wt);
      const refused = await continuingOn(wt, "Cont Unnoted").catch((err: unknown) => err);
      expect(refused).toMatchObject({ code: "not_continuable", message: expect.stringContaining("no branch") });
      expect(await stat(wt.path).catch(() => null)).toBeNull();
    });

    test("a dead claude's lock on the missing, still registered tree is released and the tree re-added", async () => {
      const wt = await makeWorktree();
      const tip = await workOn(wt);
      await git(fixture.repoPath, [
        "worktree",
        "lock",
        "--reason",
        `claude session ${wt.name} (pid 99999999)`,
        wt.path,
      ]);
      await rm(wt.path, { recursive: true, force: true });
      let outcome: SpawnOutcome | undefined;
      try {
        outcome = await continuingOn(wt, "Cont Readd Locked", `wt-${wt.name}`);
        expect(await headOf(wt.path)).toBe(tip);
        expect(await lockedOf(wt)).toBe(false);
      } finally {
        if (outcome !== undefined) await killWindow(outcome.window);
        await dropWorktree(wt);
      }
    });

    test("anyone else's lock on the missing, still registered tree is refused and the registration stays", async () => {
      const wt = await makeWorktree();
      await git(fixture.repoPath, ["worktree", "lock", "--reason", "on a usb disk", wt.path]);
      await rm(wt.path, { recursive: true, force: true });
      try {
        const refused = await continuingOn(wt, "Cont Readd Foreign", `wt-${wt.name}`).catch((err: unknown) => err);
        expect(refused).toMatchObject({ code: "not_continuable", message: expect.stringContaining("is locked") });
        expect((await git(fixture.repoPath, ["worktree", "list", "--porcelain"])).stdout).toContain(wt.path);
        expect(await stat(wt.path).catch(() => null)).toBeNull();
      } finally {
        await git(fixture.repoPath, ["worktree", "unlock", wt.path]);
        await dropWorktree(wt);
      }
    });

    test("is refused while a reap holds its lock, and adds nothing", async () => {
      const wt = await makeWorktree();
      await git(fixture.repoPath, ["worktree", "remove", wt.path]);
      try {
        // This process's own pid: a live holder, as the daemon's reap timer is.
        const refused = await withReapLock(() => continuingOn(wt, "Cont Reaping", `wt-${wt.name}`)).catch(
          (err: unknown) => err,
        );
        expect(refused).toMatchObject({ code: "not_continuable", message: expect.stringContaining("reap is already") });
        expect(await stat(wt.path).catch(() => null)).toBeNull();
      } finally {
        await git(fixture.repoPath, ["branch", "-D", `wt-${wt.name}`]);
      }
    });

    test("a symlink that appeared at the gone path is refused, and nothing is written through it", async () => {
      const wt = await makeWorktree();
      await git(fixture.repoPath, ["worktree", "remove", wt.path]);
      const target = await mkdtemp(join(tmpdir(), "readd-link-"));
      await symlink(target, wt.path);
      try {
        const refused = await continuingOn(wt, "Cont Link", `wt-${wt.name}`).catch((err: unknown) => err);
        expect(refused).toMatchObject({ code: "not_continuable" });
        expect(await readdir(target)).toEqual([]);
      } finally {
        await rm(wt.path, { force: true });
        await rm(target, { recursive: true, force: true });
        await git(fixture.repoPath, ["branch", "-D", `wt-${wt.name}`]);
      }
    });

    test("two re-adds of different worktrees together both succeed, one after the other", async () => {
      const [a, b] = [await makeWorktree(), await makeWorktree()];
      for (const wt of [a, b]) await git(fixture.repoPath, ["worktree", "remove", wt.path]);
      const results = await Promise.allSettled(
        [a, b].map((wt, i) =>
          spawnSession(
            {
              repo: "myrepo",
              mode: "continue",
              title: `Cont Pair ${i}`,
              taskId: `cont-pair-${i}`,
              continues: OLD,
              client: "scheduler",
            },
            repos,
            WAIT,
            { path: wt.path, session: CONTINUED_SESSION, branch: `wt-${wt.name}` },
          ),
        ),
      );
      try {
        expect(results.map((r) => (r.status === "rejected" ? String(r.reason) : r.status))).toEqual([
          "fulfilled",
          "fulfilled",
        ]);
        for (const wt of [a, b]) expect((await stat(join(wt.path, ".git"))).isFile()).toBe(true);
      } finally {
        await Promise.all(results.map((r) => (r.status === "fulfilled" ? killWindow(r.value.window) : undefined)));
        await Promise.all([a, b].map((wt) => dropWorktree(wt)));
      }
    });

    test("is refused, adding nothing, when the noted branch is the default branch", async () => {
      const wt = await makeWorktree();
      await git(fixture.repoPath, ["worktree", "remove", wt.path]);
      try {
        const refused = await continuingOn(wt, "Cont Default", "main").catch((err: unknown) => err);
        expect(refused).toMatchObject({
          code: "not_continuable",
          message: expect.stringContaining("default branch"),
        });
        expect(await stat(wt.path).catch(() => null)).toBeNull();
      } finally {
        await git(fixture.repoPath, ["branch", "-D", `wt-${wt.name}`]);
      }
    });

    test("is refused when its branch is checked out in another worktree", async () => {
      const wt = await makeWorktree();
      await git(fixture.repoPath, ["worktree", "remove", wt.path]);
      const other = join(fixture.repoPath, ".claude", "worktrees", `${wt.name}-other`);
      await git(fixture.repoPath, ["worktree", "add", "-q", other, `wt-${wt.name}`]);
      try {
        const refused = await continuingOn(wt, "Cont Taken", `wt-${wt.name}`).catch((err: unknown) => err);
        expect(refused).toMatchObject({
          code: "not_continuable",
          message: expect.stringContaining("could not be re-added"),
        });
        expect(await stat(wt.path).catch(() => null)).toBeNull();
      } finally {
        await git(fixture.repoPath, ["worktree", "remove", "--force", other]);
        await git(fixture.repoPath, ["branch", "-D", `wt-${wt.name}`]);
      }
    });
  });

  test("a plan continuation allows bypass under the same user-settings rule as a fresh spawn", async () => {
    const wt = await makeWorktree();
    const userSettings = join(home, ".claude", "settings.json");
    try {
      await Bun.write(userSettings, JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
      await rm(stub.argvFile, { force: true });
      const planned = await continuing(wt, { title: "Cont Plan", plan: true });
      try {
        const argv = await stub.argv();
        expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("plan");
        expect(argv).toContain("--allow-dangerously-skip-permissions");
      } finally {
        await killWindow(planned.window);
      }
      await rm(stub.argvFile, { force: true });
      const plain = await continuing(wt, { title: "Cont Plain" });
      try {
        expect(await stub.argv()).not.toContain("--allow-dangerously-skip-permissions");
      } finally {
        await killWindow(plain.window);
      }
    } finally {
      await rm(userSettings, { force: true });
      await dropWorktree(wt);
    }
  });

  test("refuses while the continued task's own session still runs, and while any session is open in the worktree", async () => {
    const wt = await makeWorktree();
    // The old task's pane, tagged with its id, elsewhere (here mode, in the clone).
    const old = await spawnSession({ repo: "myrepo", mode: "here", title: "Old Run", taskId: OLD }, repos, WAIT);
    try {
      const running = await continuing(wt, { title: "Cont Dup" }).catch((err: unknown) => err);
      expect(running).toMatchObject({ code: "not_continuable", message: expect.stringContaining("still running") });
      await killWindow(old.window);

      // A session in the worktree under another task id, or none at all: a second claude would corrupt its history.
      await tmuxOk(["new-window", "-d", "-t", "main:", "-c", wt.path, "-n", "Occupant", stub.ok]);
      await pollUntil(async () => (await waitForSession("Occupant")) !== undefined, "occupant registered");
      const open = await continuing(wt, { title: "Cont Open" }).catch((err: unknown) => err);
      expect(open).toMatchObject({
        code: "not_continuable",
        message: expect.stringContaining("is open in its worktree"),
      });
      expect(await tmuxOk(["list-windows", "-t", "main", "-F", "#{window_name}"])).not.toContain("Cont Open");
    } finally {
      await killWindow("Occupant");
      await killWindow(old.window);
      await dropWorktree(wt);
    }
  });

  test("two continuations of one worktree, under two task ids, start exactly one session", async () => {
    const wt = await makeWorktree();
    const results = await Promise.allSettled(
      ["Twin X", "Twin Y"].map((title, i) => continuing(wt, { title, taskId: `cont-twin-${i}` })),
    );
    try {
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const refused = results.find((r) => r.status === "rejected");
      expect(refused?.status === "rejected" ? refused.reason : null).toMatchObject({ code: "not_continuable" });
    } finally {
      await Promise.all(results.map((r) => (r.status === "fulfilled" ? killWindow(r.value.window) : undefined)));
      await dropWorktree(wt);
    }
  });

  describe("a lock on the worktree", () => {
    // Claude's own wording (2.1.310 adds the start time off Windows); a pid no machine has.
    test.each([
      ["with its start time", (name: string) => `claude session ${name} (pid 99999999 start 646904935)`],
      ["without one (Windows)", (name: string) => `claude session ${name} (pid 99999999)`],
    ])("a dead claude's, %s, is released and the session continues", async (_form, reason) => {
      const wt = await makeWorktree();
      await git(fixture.repoPath, ["worktree", "lock", "--reason", reason(wt.name), wt.path]);
      let outcome: SpawnOutcome | undefined;
      try {
        expect(await lockedOf(wt)).toBe(true);
        outcome = await continuing(wt, { title: "Cont Stale" });
        expect(outcome.registered).toBe(true);
        expect(await lockedOf(wt)).toBe(false);
      } finally {
        if (outcome !== undefined) await killWindow(outcome.window);
        await dropWorktree(wt);
      }
    });

    test("anyone else's, and a live claude's, is refused and left in place", async () => {
      const wt = await makeWorktree();
      try {
        for (const reason of [
          "on a usb disk",
          "",
          `claude session ${wt.name} (pid ${process.pid})`,
          `claude session ${wt.name} (pid ${process.pid} start 646904935)`,
        ]) {
          // oxlint-disable-next-line no-await-in-loop -- one lock at a time on the one worktree
          await git(fixture.repoPath, ["worktree", "lock", ...(reason === "" ? [] : ["--reason", reason]), wt.path]);
          // oxlint-disable-next-line no-await-in-loop
          const refused = await continuing(wt, { title: "Cont Locked" }).catch((err: unknown) => err);
          expect(refused).toMatchObject({ code: "not_continuable", message: expect.stringContaining("is locked") });
          // oxlint-disable-next-line no-await-in-loop
          expect(await lockedOf(wt)).toBe(true);
          // oxlint-disable-next-line no-await-in-loop
          await git(fixture.repoPath, ["worktree", "unlock", wt.path]);
        }
        expect(await tmuxOk(["list-windows", "-t", "main", "-F", "#{window_name}"])).not.toContain("Cont Locked");
      } finally {
        await dropWorktree(wt);
      }
    });
  });

  test("an unknown repo is repo_not_found, and a continuation the backend was handed no path for is not_continuable", async () => {
    const wt = await makeWorktree();
    try {
      expect(await continuing(wt, { repo: "nope" }).catch((err: unknown) => err)).toMatchObject({
        code: "repo_not_found",
      });
      const bare = await spawnSession(
        { repo: "myrepo", mode: "continue", taskId: "cont-bare", continues: OLD, client: "scheduler" },
        repos,
        WAIT,
      ).catch((err: unknown) => err);
      expect(bare).toMatchObject({ code: "not_continuable" });
    } finally {
      await dropWorktree(wt);
    }
  });
});

describe("spawnSession stacked on a base branch (real git origin)", () => {
  const ID = ["-c", "user.email=test@seance.local", "-c", "user.name=Seance Test"];
  let other: string;
  let seq = 0;

  beforeAll(async () => {
    // Another clone stands in for the predecessor's machine: what it pushes reaches this clone only by a fetch.
    other = join(base, "predecessor");
    await git(base, ["clone", "-q", fixture.barePath, other]);
  });

  /** Commits a file on `branch` in the other clone and pushes it; returns origin's new tip of it. */
  async function pushBase(branch: string): Promise<string> {
    seq += 1;
    await git(other, ["switch", "-q", "-C", branch, "origin/main"]);
    await Bun.write(join(other, `stack-${seq}.txt`), `${seq}\n`);
    await git(other, ["add", "."]);
    await git(other, [...ID, "commit", "-q", "-m", `stack ${seq}`]);
    expect((await git(other, ["push", "-q", "--force", "origin", branch])).exitCode).toBe(0);
    return (await git(other, ["rev-parse", "HEAD"])).stdout.trim();
  }

  const stacked = (title: string, baseBranch: string, taskId?: string): Promise<SpawnOutcome> =>
    spawnSession(
      {
        repo: "myrepo",
        mode: "worktree",
        title,
        prompt: "build on it",
        baseBranch,
        client: "scheduler",
        ...(taskId === undefined ? {} : { taskId }),
      },
      repos,
      WAIT,
    );

  async function dropStacked(outcome: SpawnOutcome, title: string): Promise<void> {
    await killWindow(title);
    await git(fixture.repoPath, ["worktree", "remove", "--force", "--force", outcome.path]);
    const name = outcome.path.split("/").pop() ?? "";
    await git(fixture.repoPath, ["branch", "-D", `worktree-${name}`]);
  }

  test("makes the worktree at origin's fresh tip of the base, keeps --worktree, and tells the session its PR base", async () => {
    const tip = await pushBase("feat/stack-a");
    const before = await headOf(fixture.repoPath);
    await rm(stub.argvFile, { force: true });
    const outcome = await stacked("Stack A", "feat/stack-a", "stack-a");
    try {
      expect(outcome.path).toBe(join(fixture.repoPath, ".claude", "worktrees", "stack-a"));
      expect(outcome.stackedOn).toBe(tip);
      // Fetched for this spawn: the clone had never seen the branch.
      expect(await headOf(fixture.repoPath, "refs/remotes/origin/feat/stack-a")).toBe(tip);
      expect(await headOf(outcome.path)).toBe(tip);
      expect((await git(outcome.path, ["symbolic-ref", "HEAD"])).stdout.trim()).toBe("refs/heads/worktree-stack-a");
      // `--no-track`, as claude's own add: no upstream, so push-branch's rules read it as any task branch.
      expect((await git(fixture.repoPath, ["config", "--get", "branch.worktree-stack-a.merge"])).exitCode).not.toBe(0);
      expect(await headOf(fixture.repoPath)).toBe(before);

      const argv = await stub.argv();
      expect(argv[argv.indexOf("--worktree") + 1]).toBe("stack-a");
      const seed = await stub.stdin();
      expect(seed).toContain("STACKED on `feat/stack-a`");
      expect(seed).toContain("gh pr create --base feat/stack-a");
      expect(seed).toContain("gh pr view feat/stack-a");
      expect(seed).toContain("needs a rebase onto the default branch");
    } finally {
      await dropStacked(outcome, "Stack A");
    }
  });

  test("a base origin does not have is base_not_found, with no worktree or branch left behind", async () => {
    const refused = await stacked("Stack Missing", "feat/never-pushed").catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(SpawnFailure);
    expect(refused).toMatchObject({ code: "base_not_found" });
    expect(await readdir(join(fixture.repoPath, ".claude", "worktrees")).catch(() => [])).not.toContain(
      "stack-missing",
    );
    expect(
      (await git(fixture.repoPath, ["show-ref", "--verify", "refs/heads/worktree-stack-missing"])).exitCode,
    ).not.toBe(0);
  });

  test("a base deleted on origin is base_not_found even with its stale tracking ref on disk", async () => {
    await pushBase("feat/stack-gone");
    await git(fixture.repoPath, [
      "fetch",
      "-q",
      "origin",
      "+refs/heads/feat/stack-gone:refs/remotes/origin/feat/stack-gone",
    ]);
    expect((await git(other, ["push", "-q", "origin", "--delete", "feat/stack-gone"])).exitCode).toBe(0);
    const refused = await stacked("Stack Gone", "feat/stack-gone").catch((err: unknown) => err);
    expect(refused).toMatchObject({ code: "base_not_found" });
    expect(await readdir(join(fixture.repoPath, ".claude", "worktrees")).catch(() => [])).not.toContain("stack-gone");
  });

  test("two bases in one repo at once are each fetched, and each worktree starts at its own", async () => {
    const [tipB, tipC] = [await pushBase("feat/stack-b"), await pushBase("feat/stack-c")];
    const [b, c] = await Promise.all([stacked("Stack B", "feat/stack-b"), stacked("Stack C", "feat/stack-c")]);
    try {
      expect(await headOf(b.path)).toBe(tipB);
      expect(await headOf(c.path)).toBe(tipC);
      expect(await headOf(fixture.repoPath, "refs/remotes/origin/feat/stack-c")).toBe(tipC);
    } finally {
      await dropStacked(b, "Stack B");
      await dropStacked(c, "Stack C");
    }
  });

  test("two spawns of one slug never share a worktree", async () => {
    await pushBase("feat/stack-d");
    const [one, two] = await Promise.all([stacked("Stack D", "feat/stack-d"), stacked("Stack D", "feat/stack-d")]);
    try {
      expect(new Set([one.path, two.path]).size).toBe(2);
    } finally {
      await dropStacked(one, "Stack D");
      await dropStacked(two, "Stack D");
    }
  });

  test("noBase starts from the default branch, and the seed says there was nothing to stack on", async () => {
    await rm(stub.argvFile, { force: true });
    const outcome = await spawnSession(
      { repo: "myrepo", mode: "worktree", title: "Stack None", prompt: "go", noBase: true, client: "scheduler" },
      repos,
      WAIT,
    );
    try {
      expect(outcome.stackedOn).toBeUndefined();
      const argv = await stub.argv();
      expect(argv[argv.indexOf("--worktree") + 1]).toBe("stack-none");
      expect(await stub.stdin()).toContain("left nothing to stack on");
    } finally {
      await killWindow("Stack None");
    }
  });

  test("a base beside here mode is refused, never started from the default branch", async () => {
    const refused = await spawnSession(
      { repo: "myrepo", mode: "here", title: "Stack Here", baseBranch: "feat/stack-a" },
      repos,
      WAIT,
    ).catch((err: unknown) => err);
    expect(refused).toMatchObject({ code: "launch_error" });
  });
});

// Only the branches the spawn case above cannot reach: an absent tag, a tag
// needing normalisation, and unsuffixable ones — blank or with no ASCII
// alphanumerics — that must not render as empty parens or slugify's "session"
// fallback.
describe("sessionName", () => {
  test("normalises the tag and treats an absent or unsuffixable one as none", () => {
    expect(sessionName("fix-the-thing")).toBe("fix-the-thing");
    expect(sessionName("fix-the-thing", "Linux Box")).toBe("fix-the-thing (linux-box)");
    expect(sessionName("fix-the-thing", "   ")).toBe("fix-the-thing");
    expect(sessionName("fix-the-thing", "🖥️")).toBe("fix-the-thing");
    expect(sessionName("fix-the-thing", "###")).toBe("fix-the-thing");
  });
});

describe("exec timeout", () => {
  test("reports timedOut and kills the process", async () => {
    const result = await exec(["sleep", "5"], { timeoutMs: 100 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });
});

/** Resolves a rev (default HEAD) in the checkout — the "left it alone" assertions compare two of these. */
async function headOf(path: string, rev = "HEAD"): Promise<string> {
  return (await git(path, ["rev-parse", rev])).stdout.trim();
}

/** Kill by window id — a hostile window *name* is not a safe tmux target string. */
async function killWindow(name: string): Promise<void> {
  // FIELD_SEP, not a tab: tmux 3.4 prints a tab as `_` without a UTF-8 locale.
  // Split at the first one only — an id never holds it, a name might.
  const listed = await tmuxOk(["list-windows", "-t", "main", "-F", `#{window_id}${FIELD_SEP}#{window_name}`]);
  const ids = listed.split("\n").flatMap((line) => {
    const at = line.indexOf(FIELD_SEP);
    return at !== -1 && line.slice(at + FIELD_SEP.length) === name ? [line.slice(0, at)] : [];
  });
  await Promise.all(ids.map((id) => tmux(["kill-window", "-t", id])));
}

/**
 * The stub titles its pane only once bash has exec'd it and it has started,
 * which a loaded machine can stretch past the spawn's own wait — so poll for
 * the session instead of sampling once. Absence still resolves, leaving the
 * assertion (not a timeout) to report it.
 */
async function waitForSession(window: string): Promise<SessionEntry | undefined> {
  const deadline = Bun.nanoseconds() + 5_000 * 1e6;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- polling: each check gates the next, nothing to parallelize
    const found = (await listClaudeSessions(repos)).find((s) => s.window === window);
    if (found !== undefined || Bun.nanoseconds() >= deadline) return found;
    // oxlint-disable-next-line no-await-in-loop
    await Bun.sleep(50);
  }
}

/**
 * Names the breach rather than the symptom: a broken quote usually kills the
 * pane too, and "claude_died" would send the next reader hunting the wrong bug.
 * Marker files are checked first and reported by name, and only then is the
 * spawn required to have succeeded — a metacharacter-laden title is still
 * legitimate input, not an error.
 */
async function expectNoInjection(request: SpawnRequest, markers: readonly string[]): Promise<void> {
  const result: SpawnOutcome | Error = await spawnSession(request, repos, WAIT).catch((err: unknown) =>
    err instanceof Error ? err : new Error(String(err)),
  );
  try {
    const created = (
      await Promise.all(markers.map(async (marker) => ((await Bun.file(marker).exists()) ? marker : null)))
    ).filter((marker) => marker !== null);
    expect(created).toEqual([]);
    expect(result).not.toBeInstanceOf(Error);
  } finally {
    if (!(result instanceof Error)) await killWindow(result.window);
  }
}
/**
 * The daemon's two standing invariants, pinned. Both hold by construction today
 * — `repo` is a name lookup and every value reaching the one shell string goes
 * through `shq()` — and both are one careless refactor from being false.
 */
describe("wire input cannot escape the repo set or the shell", () => {
  test("path-shaped repo values are repo_not_found — resolution is a name lookup, never a path join", async () => {
    const cases = ["../../etc", "/etc", "myrepo/../../etc", "./myrepo", "myrepo\n", "…/myrepo"];
    const errors = await Promise.all(
      cases.map((repo) => spawnSession({ repo, mode: "here" }, repos, WAIT).catch((err: unknown) => err)),
    );
    for (const err of errors) {
      expect(err).toBeInstanceOf(SpawnFailure);
      expect((err as SpawnFailure).code).toBe("repo_not_found");
    }
  });

  test("title metacharacters stay data — none of the three injection forms run", async () => {
    const semi = join(base, "pwned-semicolon");
    const subst = join(base, "pwned-substitution");
    const tick = join(base, "pwned-backtick");
    await expectNoInjection(
      { repo: "myrepo", mode: "here", title: `x'; touch ${semi} #$(touch ${subst})\`touch ${tick}\`` },
      [semi, subst, tick],
    );
  });

  test("model and effort metacharacters stay data", async () => {
    const viaModel = join(base, "pwned-model");
    const viaEffort = join(base, "pwned-effort");
    await expectNoInjection(
      {
        repo: "myrepo",
        mode: "here",
        title: "Flags",
        model: `opus'; touch ${viaModel} #`,
        effort: `medium$(touch ${viaEffort})`,
      },
      [viaModel, viaEffort],
    );
  });

  test("prompt metacharacters stay data — the seed file is read, not evaluated", async () => {
    const viaQuote = join(base, "pwned-prompt-quote");
    const viaSubst = join(base, "pwned-prompt-subst");
    await expectNoInjection(
      { repo: "myrepo", mode: "here", title: "Prompted", prompt: `"; touch ${viaQuote} #$(touch ${viaSubst})` },
      [viaQuote, viaSubst],
    );
  });
});

// docs/scheduler.md M4: a plain `seance spawn` queues through the relay, so
// `seance spawn --now` is the form that must still work with the relay unreachable.
describe("seance spawn (the CLI, as a subprocess)", () => {
  test("spawn --now never dials the relay, audited origin=cli, and carries --autonomy", async () => {
    const configDir = join(base, "cli-config");
    const stateDir = join(base, "cli-state");
    await mkdir(configDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    // A relay that counts any request or upgrade: spawn --now must never dial it.
    let dialled = 0;
    const relay = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        dialled += 1;
        return new Response("no", { status: 503 });
      },
    });
    const { port } = relay;
    await Bun.write(
      join(configDir, "config.json"),
      JSON.stringify({
        name: "CliBox",
        relayUrl: `ws://127.0.0.1:${port}/daemon`,
        bearerToken: "token",
        psk: "",
        repoRoots: [fixture.root],
      }),
    );
    const mainPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const argv = ["spawn", "--now", "--autonomy", "steer", "myrepo", "--here", "-t", "No Relay"];
    const proc = Bun.spawn([process.execPath, mainPath, ...argv], {
      env: { ...process.env, SEANCE_CONFIG_DIR: configDir, SEANCE_STATE_DIR: stateDir, HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    try {
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      expect(stdout).toContain("spawned 'No Relay'");
      const log = await Bun.file(join(stateDir, "seanced.log")).text();
      expect(log).toContain("audit spawn origin=cli");
      // `steer` reaches the spawn with the plan mode an older reader keys on.
      expect(log).toContain("plan=true autonomy=steer");
      expect(log).not.toContain("audit enqueue");
      // After the positive result: a non-event, so it is asserted once the spawn is done.
      expect(dialled).toBe(0);
    } finally {
      // `tmux` returns a failed kill (no such window) rather than throwing, so this cannot mask the real failure.
      await tmux(["kill-window", "-t", "main:No Relay"]);
      await relay.stop(true);
    }
  }, 30_000);
});
