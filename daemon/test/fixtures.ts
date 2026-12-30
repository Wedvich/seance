import { watch } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ctimeUtcSeconds } from "../src/agent-session-file.ts";
import type { watchConfigFile } from "../src/config.ts";
import { exec, execFailure } from "../src/exec.ts";
import { processStart } from "../src/peer.ts";
import { listPanes } from "../src/sessions.ts";
import { FIELD_SEP, tmux } from "../src/tmux.ts";
import { TEST_RUN_DIR_ENV } from "../../scripts/test-run-dir.ts";

async function run(argv: readonly string[], cwd?: string): Promise<void> {
  const result = await exec(argv, cwd !== undefined ? { cwd } : {});
  if (result.exitCode !== 0) {
    throw new Error(`fixture command failed: ${argv.join(" ")}\n${result.stderr}`);
  }
}

const GIT_ID = ["-c", "user.email=test@seance.local", "-c", "user.name=Seance Test"];

export interface GitFixture {
  /** Scannable repo root (contains myrepo). */
  readonly root: string;
  readonly repoPath: string;
  readonly barePath: string;
  /** Adds a commit to origin that the clone doesn't have. */
  readonly advanceOrigin: () => Promise<void>;
  /**
   * Commits `file` (default `<branch>.txt`) on `branch` and pushes it to origin,
   * as a session finishing its work would; returns the worktree it committed in.
   * Without `from`, that is a new worktree of the clone under `.claude/worktrees/`
   * on a `--no-track` branch from origin/main; the folder is the branch's name, with
   * `worktree-<name>` placed at `<name>` as `claude --worktree` lays it out (`/` becomes
   * `-` otherwise). With `from`, the given worktree, already on `branch`. `force` pushes `+branch`.
   */
  readonly pushBranch: (branch: string, opts?: PushBranchOptions) => Promise<string>;
}

export interface PushBranchOptions {
  readonly from?: string;
  readonly file?: string;
  readonly force?: boolean;
}

/** Bare origin + a clone with origin/HEAD set, like any real `git clone`. */
export async function makeGitFixture(base: string): Promise<GitFixture> {
  const barePath = join(base, "origin.git");
  const seedPath = join(base, "seed");
  const root = join(base, "repos");
  await mkdir(root, { recursive: true });

  await run(["git", "init", "--bare", "-b", "main", barePath]);
  await run(["git", "init", "-b", "main", seedPath]);
  await Bun.write(join(seedPath, "README.md"), "# fixture\n");
  await run(["git", ...GIT_ID, "add", "."], seedPath);
  await run(["git", ...GIT_ID, "commit", "-m", "initial"], seedPath);
  await run(["git", "remote", "add", "origin", barePath], seedPath);
  await run(["git", "push", "origin", "main"], seedPath);

  const clonePath = join(root, "myrepo");
  await run(["git", "clone", barePath, clonePath]);
  await run(["git", "config", "user.email", "test@seance.local"], clonePath);
  await run(["git", "config", "user.name", "Seance Test"], clonePath);
  // scan stores kernel-canonical paths (macOS tmpdir is a /var → /private/var
  // symlink) — hand tests the same form so path assertions compare equal
  const repoPath = await realpath(clonePath);

  let counter = 0;
  const advanceOrigin = async (): Promise<void> => {
    counter += 1;
    await Bun.write(join(seedPath, `file-${counter}.txt`), `${counter}\n`);
    await run(["git", ...GIT_ID, "add", "."], seedPath);
    await run(["git", ...GIT_ID, "commit", "-m", `advance ${counter}`], seedPath);
    await run(["git", "push", "origin", "main"], seedPath);
  };

  const branchWorktree = async (branch: string): Promise<string> => {
    const folder = branch.startsWith("worktree-") ? branch.slice("worktree-".length) : branch;
    const path = join(repoPath, ".claude", "worktrees", folder.replaceAll("/", "-"));
    await run(["git", "worktree", "add", "-q", "--no-track", "-b", branch, path, "origin/main"], repoPath);
    return path;
  };

  const pushBranch = async (branch: string, opts: PushBranchOptions = {}): Promise<string> => {
    const worktree = opts.from ?? (await branchWorktree(branch));
    const file = opts.file ?? `${basename(branch)}.txt`;
    await writeFile(join(worktree, file), `${file}\n`);
    await run(["git", ...GIT_ID, "add", file], worktree);
    await run(["git", ...GIT_ID, "commit", "-q", "-m", `add ${file}`], worktree);
    await run(["git", "push", "-q", "origin", opts.force === true ? `+${branch}` : branch], worktree);
    return worktree;
  };

  return { root: await realpath(root), repoPath, barePath: await realpath(barePath), advanceOrigin, pushBranch };
}

/** A local clone with one commit — `git worktree add` needs one to branch from. Returns its canonical path. */
export async function makeClone(root: string, rel: string): Promise<string> {
  const repo = join(root, rel);
  await mkdir(repo, { recursive: true });
  await run(["git", "init", "-q", "-b", "main"], repo);
  await run(["git", ...GIT_ID, "commit", "-q", "--allow-empty", "-m", "init"], repo);
  return realpath(repo);
}

/** Like `makeClone`, but with its git dir at `gitDir` and only a pointer file at `.git`. */
export async function makeSeparateGitDirClone(root: string, rel: string, gitDir: string): Promise<string> {
  const repo = join(root, rel);
  await mkdir(dirname(gitDir), { recursive: true }); // git won't create the git dir's parent
  await run(["git", "init", "-q", "-b", "main", "--separate-git-dir", gitDir, repo]);
  await run(["git", ...GIT_ID, "commit", "-q", "--allow-empty", "-m", "init"], repo);
  return realpath(repo);
}

/** A linked worktree of `main` at `path`, on a new branch named after it. */
export async function addWorktree(main: string, path: string, ...config: readonly string[]): Promise<void> {
  await run(["git", ...config, "worktree", "add", "-q", "-b", `wt-${basename(path)}`, path], main);
}

export interface ClaudeStub {
  /** Wrapper that records its argv to `argvFile`, titles its pane like a started claude, and stays alive. */
  readonly ok: string;
  /** Like `ok` but never titles the pane — a claude parked on a startup dialog. */
  readonly stuck: string;
  /** Wrapper that prints an error and exits nonzero — the claude_died case. */
  readonly failing: string;
  /**
   * A titled claude already showing the worktree exit prompt (`EXIT_PROMPT_SCREEN`):
   * Enter exits 0, as Keep does; Esc cancels back to an idle screen and stays up.
   */
  readonly exitPrompt: string;
  /** An idle claude that takes keys the way the real one does — see tui-stub.ts. */
  readonly repl: string;
  /** A wedged claude: ignores every key and SIGHUP. */
  readonly deaf: string;
  /** Overwritten on every `ok` launch — rm it before a spawn whose argv the test reads. */
  readonly argvFile: string;
  /** Written only when stdin is redirected, i.e. when a spawn carried a seed prompt. */
  readonly stdinFile: string;
  /** Polls for the record (pane startup can lag the spawn), then returns the argv. */
  readonly argv: () => Promise<readonly string[]>;
  /** SEANCE_MACHINE_TAG as the launch saw it, null when unset. Read alongside `argv`, which it waits on. */
  readonly machineTag: () => Promise<string | null>;
  /** SEANCE_AUTONOMY as the launch saw it, null when unset. Read like `machineTag`. */
  readonly autonomy: () => Promise<string | null>;
  /** SEANCE_LINEAGE as the launch saw it, null when unset. Read like `machineTag`. */
  readonly lineage: () => Promise<string | null>;
  /** Polls for the record, then returns everything the launch was fed on stdin. */
  readonly stdin: () => Promise<string>;
  /**
   * Has the `ok`/`stuck` stub in `pane` run `command` under `sh -c` as its own child, on the pane's tty, so a
   * test process sits where a session's tool would (the daemon binds it by its parent walk to that pane). Not
   * `respawn-pane -k`: that opens a new pty, which macOS fails now and then (`PTY_RACE` in `src/tmux.ts`) after the
   * pane's process is already killed; this opens none.
   */
  readonly runInPane: (pane: string, command: string) => Promise<void>;
}

const WARM_FLAG = "--stub-warm";

export { EXIT_PROMPT_SCREEN } from "./exit-prompt-screen.ts";

const TUI_STUB = join(import.meta.dir, "tui-stub.ts");
const STUB_BIN = join(import.meta.dir, "bin", "stub");

/**
 * An executable at `<dir>/<name>` that runs `body` under bash with the caller's
 * argv, pid and fds (`exec`). Writing a script per stub put a first-exec macOS
 * scan behind each one (.claude/rules/testing.md): nine in one `beforeAll` queued
 * 15s past its timeout under the full suite. Each stub is instead a hard link
 * to the committed `bin/stub`, whose scan verdict persists across runs, and the
 * body a plain file bash reads. Nothing writes or chmods through the link, and
 * a copy stands in where a link can't reach. Linking is safe here as it is not
 * for bun (`bunNamed`): a script's links measured immune to syspolicyd's kill
 * at exec (0 of 2000 execs, under link churn that killed bun's). The warm-up
 * pays the one scan a fresh checkout owes, so the first call belongs in
 * `beforeAll`.
 */
export async function scriptStub(dir: string, name: string, body: string): Promise<string> {
  const path = join(dir, name);
  await rm(path, { force: true });
  await link(STUB_BIN, path).catch(async () => {
    await Bun.write(path, Bun.file(STUB_BIN));
    await chmod(path, 0o755);
  });
  await writeFile(`${path}.sh`, `${body}\n`);
  const warmed = await exec([path, WARM_FLAG]);
  if (warmed.exitCode !== 0) throw new Error(`stub ${name} failed to start: ${warmed.stderr}`);
  return path;
}

/**
 * The running bun as a file of its own named `name`: what `processNames` (and tmux) read as that process's name on both
 * Linux (argv[0]) and macOS (the executable's basename, which a symlink would resolve away). Exec it, never write or
 * chmod through it.
 *
 * Never a hard link of the installed bun. At each exec macOS's syspolicyd reads the new process's file by the path the
 * kernel reports for its vnode, which for a hard-linked inode is whichever link any process looked up last; when that
 * link was just deleted the read fails and syspolicyd SIGKILLs the exec ("Terminating process due to Malware
 * rejection": exit 137, empty stderr). Suites that linked bun's inode and removed the link in teardown so killed bun
 * execs anywhere on the machine, under any name, the installed path included.
 *
 * So each name is a copy with one link, kept per machine and bun build under the temp dir and never deleted by a test.
 * It is published by renaming its directory, so the file has that one name from its first exec on, and a writer racing
 * another keeps the winner's rather than replacing a file someone may be exec'ing. A copy is a new inode, which macOS
 * scans on its first exec (.claude/rules/testing.md): the warm-up pays that here, once per machine and build, never in a
 * test's timed window, so call it from `beforeAll`.
 */
export async function bunNamed(name: string): Promise<string> {
  const builds = join(tmpdir(), "seance-test-bun", Bun.revision);
  const home = join(builds, name);
  const path = join(home, name);
  if (!(await Bun.file(path).exists())) {
    await mkdir(builds, { recursive: true });
    const staging = await mkdtemp(join(builds, ".staging-"));
    try {
      await Bun.write(join(staging, name), Bun.file(process.execPath));
      await chmod(join(staging, name), 0o755);
      await rename(staging, home).catch((err: unknown) => {
        if (!(err instanceof Error && "code" in err && (err.code === "ENOTEMPTY" || err.code === "EEXIST"))) throw err;
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    // Never removed here: a writer that lost the rename can't tell a stale directory from one a winner just published.
    if (!(await Bun.file(path).exists())) throw new Error(`${home} exists without ${name} in it: remove it`);
  }
  const warmed = await exec([path, "-e", ""]);
  if (warmed.exitCode !== 0) throw new Error(`${name} failed to start: ${execFailure(warmed)}`);
  return path;
}

/**
 * The reference adapter (`bin/reference-adapter.ts`) linked into `dir` and exec'd once, for the first-exec reason above:
 * call it from `beforeAll`. A copy stands in where a link can't reach (a tmpdir on another filesystem).
 */
export async function linkReferenceAdapter(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "reference-adapter.ts");
  await link(REFERENCE_ADAPTER, path).catch(async () => {
    await Bun.write(path, Bun.file(REFERENCE_ADAPTER));
    await chmod(path, 0o755);
  });
  const warmed = await exec([path, "--warm"]);
  if (warmed.exitCode !== 0) throw new Error(`reference adapter failed to start: ${warmed.stderr}`);
  return path;
}

const REFERENCE_ADAPTER = join(import.meta.dir, "bin", "reference-adapter.ts");

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * A shell command that runs `body` (under `sh -c`) as a child of a `claude`-named process, which writes its own pid to
 * `pidFile` first and stays until `body` ends: the shape of a session whose MCP server and inbox listener are its
 * children. Without `body`, `claude` just sleeps, as a bare session does.
 */
export function underClaude(claude: string, opts: { readonly body?: string; readonly pidFile?: string } = {}): string {
  const script = [
    opts.pidFile === undefined ? "" : `await Bun.write(${JSON.stringify(opts.pidFile)}, String(process.pid));`,
    opts.body === undefined
      ? "await Bun.sleep(600_000);"
      : `await Bun.spawn(["sh", "-c", ${JSON.stringify(opts.body)}], { stdio: ["inherit", "inherit", "inherit"] }).exited;`,
  ].join(" ");
  return `${shellQuote(claude)} -e ${shellQuote(script)}`;
}

/**
 * Reproduces what tmux sees of a real claude on each host. The native
 * installer keeps the binary under a versioned filename and execs it through a
 * `claude` symlink: macOS tmux reports the resolved basename ("2.1.267"), Linux
 * tmux reports argv[0] ("claude"). Bun under the name "9.9.9", exec'd with
 * `-a claude`, shows both faces. Registration is the pane title claude sets
 * once its TUI is up — the sleeper sets one a beat after starting, or never,
 * so the alive-but-unregistered path is reachable without a real dialog.
 */
export async function makeClaudeStub(base: string): Promise<ClaudeStub> {
  const dir = join(base, "stub");
  await mkdir(dir, { recursive: true });

  // The running bun under its version's name, never a hard link of the installed one (`bunNamed` says why).
  const versioned = await bunNamed("9.9.9");

  const sleeper = join(dir, "sleeper.ts");
  // `runInPane`'s drop box: one file per pane, named by the `TMUX_PANE` tmux gives every pane's process.
  const runDir = join(dir, "run");
  await mkdir(runDir, { recursive: true });
  await Bun.write(
    sleeper,
    [
      'import { readFileSync, rmSync } from "node:fs";',
      `const order = ${JSON.stringify(runDir)} + "/" + (process.env["TMUX_PANE"] ?? "none");`,
      "const poll = setInterval(() => {",
      "  let command;",
      '  try { command = readFileSync(order, "utf8"); } catch { return; }',
      "  rmSync(order, { force: true });",
      "  clearInterval(poll);",
      "  ran = true;",
      // Untitled again, as respawn-pane used to leave the pane: what runs there now is no registered session.
      '  process.stdout.write("\\x1b]2;\\x1b\\\\");',
      '  Bun.spawn(["sh", "-c", command], { stdio: ["inherit", "inherit", "inherit"] });',
      "}, 50);",
      "poll.unref();",
      "let ran = false;",
      'if (Bun.argv[2] === "titled") {',
      "  await Bun.sleep(300);",
      '  if (!ran) process.stdout.write("\\x1b]2;\u2733 stub\\x1b\\\\");',
      "}",
      "await Bun.sleep(120_000);",
      "",
    ].join("\n"),
  );

  // Each wrapper is new, so each pays macOS's first-exec scan (.claude/rules/testing.md;
  // ~0.2s idle, seconds behind a busy queue). The warm-up below pays it here, in setup,
  // rather than inside the first spawn's registration budget; the flag exits
  // before the tag or argv record is touched.
  const head = `#!/bin/bash\n[ "$1" = ${WARM_FLAG} ] && exit 0\n`;

  const ok = join(dir, "claude");
  const argvFile = `${ok}.argv`;
  const tagFile = `${ok}.tag`;
  const autonomyFile = `${ok}.autonomy`;
  const lineageFile = `${ok}.lineage`;
  const stdinFile = `${ok}.stdin`;
  // NUL separators: seed prompts carry newlines, so a line-based record would lie.
  // The tag is written first, so a complete argv record implies it landed.
  // The `-t 0` guard is what keeps an unseeded spawn from hanging on `cat`: those
  // panes hand claude the tty, and only a seeded one redirects a file onto stdin.
  await Bun.write(
    ok,
    head +
      [
        `rm -f "${tagFile}" "${autonomyFile}" "${lineageFile}"`,
        `if [ -n "\${SEANCE_MACHINE_TAG+x}" ]; then printf '%s' "$SEANCE_MACHINE_TAG" > "${tagFile}"; fi`,
        `if [ -n "\${SEANCE_AUTONOMY+x}" ]; then printf '%s' "$SEANCE_AUTONOMY" > "${autonomyFile}"; fi`,
        `if [ -n "\${SEANCE_LINEAGE+x}" ]; then printf '%s' "$SEANCE_LINEAGE" > "${lineageFile}"; fi`,
        `printf '%s\\0' "$@" > "${argvFile}"`,
        `if [ ! -t 0 ]; then cat > "${stdinFile}"; fi`,
        `exec -a claude "${versioned}" "${sleeper}" titled`,
        "",
      ].join("\n"),
  );
  await chmod(ok, 0o755);

  const stuck = join(dir, "claude-stuck");
  await Bun.write(stuck, `${head}exec -a claude "${versioned}" "${sleeper}" untitled\n`);
  await chmod(stuck, 0o755);

  const failing = join(dir, "claude-failing");
  // real claude takes >100ms to fail and reports errors on the pty's stdout;
  // instant exit + stderr would lose the output race and the capture
  await Bun.write(failing, `${head}sleep 0.3\necho "boom: untrusted workspace"\nexit 2\n`);
  await chmod(failing, 0o755);

  // Keyed TUIs (tui-stub.ts says what each mode does); argv passes through, so
  // `--worktree` and `--stub-record` reach the stub.
  const tui = async (mode: string): Promise<string> => {
    const wrapper = join(dir, `claude-${mode}`);
    await Bun.write(wrapper, `${head}exec -a claude "${versioned}" "${TUI_STUB}" ${mode} "$@"\n`);
    await chmod(wrapper, 0o755);
    return wrapper;
  };
  const [exitPrompt, repl, deaf] = await Promise.all([tui("exit-prompt"), tui("repl"), tui("deaf")]);

  await Promise.all([
    run([versioned, "--version"]),
    ...[ok, stuck, failing, exitPrompt, repl, deaf].map((wrapper) => run([wrapper, WARM_FLAG])),
  ]);

  const argv = async (): Promise<readonly string[]> => {
    // the redirect creates the file before printf writes a byte, so existence is
    // not the signal: a read inside that window returns "" and a `not.toContain`
    // assertion passes vacuously. The trailing NUL is what says the write landed.
    const written = async (): Promise<boolean> => {
      const record = await Bun.file(argvFile)
        .text()
        .catch(() => "");
      return record.endsWith("\0");
    };
    await pollUntil(written, `claude stub argv at ${argvFile}`);
    return (await Bun.file(argvFile).text()).split("\0").slice(0, -1);
  };
  const machineTag = async (): Promise<string | null> => {
    await argv();
    return Bun.file(tagFile)
      .text()
      .catch(() => null);
  };
  const autonomy = async (): Promise<string | null> => {
    await argv();
    return Bun.file(autonomyFile)
      .text()
      .catch(() => null);
  };
  const lineage = async (): Promise<string | null> => {
    await argv();
    return Bun.file(lineageFile)
      .text()
      .catch(() => null);
  };
  // Non-empty, not merely present: `cat` creates the file before it has copied
  // anything, so existence alone can hand a test the empty prefix.
  const stdin = async (): Promise<string> => {
    let text = "";
    await pollUntil(async () => {
      text = await Bun.file(stdinFile)
        .text()
        .catch(() => "");
      return text.length > 0;
    }, `claude stub stdin at ${stdinFile}`);
    return text;
  };
  const runInPane = async (pane: string, command: string): Promise<void> => {
    // Renamed into place, so the stub never reads half a command.
    const order = join(runDir, pane);
    await Bun.write(`${order}.tmp`, command);
    await rename(`${order}.tmp`, order);
  };
  return {
    ok,
    stuck,
    failing,
    exitPrompt,
    repl,
    deaf,
    argvFile,
    stdinFile,
    argv,
    machineTag,
    autonomy,
    lineage,
    stdin,
    runInPane,
  };
}

/** One test's view of the `gh` stub: its own files, so a call from another test's late child never lands in them. */
export interface GhRun {
  /** NUL-separated argv of the latest call; overwritten per call. */
  readonly argvFile: string;
  /** `GH_PROMPT_DISABLED` as the latest call saw it, empty when unset. */
  readonly promptFile: string;
  /** Calls so far: one byte appended per call, so the count is the file's size. */
  readonly calls: () => Promise<number>;
  /** Calls so far, once none has landed for a short while: a child spawned just before a `stop()` is still starting. */
  readonly settledCalls: () => Promise<number>;
  /** Calls that were told to wait (`setReply`'s `delaySeconds`) and have started waiting. */
  readonly delayed: () => Promise<number>;
  /** The latest call's argv; polls until the first call has landed. */
  readonly argv: () => Promise<readonly string[]>;
  /** Every call's argv, in order. */
  readonly argvs: () => Promise<readonly (readonly string[])[]>;
  /** What the next calls print and exit with, after waiting `delaySeconds`, until set again. Data files only: the script is never rewritten. */
  readonly setReply: (stdout: string, code: number, delaySeconds?: number) => Promise<void>;
  /** The same for the calls whose query selects `isRequired` (the blocked-state read); those answer `setReply`'s until this is set. */
  readonly setBlockedReply: (stdout: string, code: number, delaySeconds?: number) => Promise<void>;
  /** The same for the `call`th call of the run (1-based), whatever its query; wins over the two above. */
  readonly setCallReply: (call: number, stdout: string, code: number) => Promise<void>;
}

export interface GhStub {
  readonly path: string;
  /** A new run: the stub's files for one test. Later calls (and children spawned after it) answer to it alone. */
  readonly fresh: () => Promise<GhRun>;
}

/**
 * A `gh` that records what it was asked and answers from data files, so one
 * executable serves every test (`makeClaudeStub`'s warm-up note applies: it is
 * written and executed once, in `beforeAll`). The files live in the directory
 * `SEANCE_GH_STUB_RUN` names *when the call starts*: `fresh()` points it at a
 * new one per test, and a child spawned before the switch keeps writing to the
 * old one, so a previous test's late call cannot move this test's counts.
 */
export async function makeGhStub(base: string): Promise<GhStub> {
  const dir = join(base, "gh-stub");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "gh");
  // reply (reply.blocked for a call selecting isRequired, reply.call<n> for the nth call, which wins): first line the exit code, second the delay in seconds, the rest stdout; replaced by
  // rename, so a poll running while a test changes the reply sees the old one or the new, never a mix.
  await Bun.write(
    path,
    [
      "#!/bin/bash",
      '[ "$1" = --stub-warm ] && exit 0',
      'run="$SEANCE_GH_STUB_RUN"',
      '[ -n "$run" ] || exit 99',
      'printf \'%s\' "$GH_PROMPT_DISABLED" > "$run/prompt"',
      'printf \'%s\\0\' "$@" > "$run/argv"',
      "{ printf '%s\\0' \"$@\"; printf '\\n'; } >> \"$run/argv.log\"",
      'printf x >> "$run/count"',
      'reply="$run/reply"',
      'case "$*" in *isRequired*) [ -f "$run/reply.blocked" ] && reply="$run/reply.blocked" ;; esac',
      'n=$(wc -c < "$run/count" | tr -d " ")',
      '[ -f "$run/reply.call$n" ] && reply="$run/reply.call$n"',
      'exec 3< "$reply"',
      "IFS= read -r code <&3",
      "IFS= read -r delay <&3",
      'if [ "$delay" != 0 ]; then printf x >> "$run/delayed"; sleep "$delay"; fi',
      "cat <&3",
      'exit "$code"',
      "",
    ].join("\n"),
  );
  await chmod(path, 0o755);
  await run([path, "--stub-warm"]);

  const fresh = async (): Promise<GhRun> => {
    const runDir = await mkdtemp(join(dir, "run-"));
    const file = (name: string): string => join(runDir, name);
    const setReply = async (stdout: string, code: number, delaySeconds = 0): Promise<void> => {
      await Bun.write(file("reply.next"), `${code}\n${delaySeconds}\n${stdout}`);
      await rename(file("reply.next"), file("reply"));
    };
    const setBlockedReply = async (stdout: string, code: number, delaySeconds = 0): Promise<void> => {
      await Bun.write(file("reply.blocked.next"), `${code}\n${delaySeconds}\n${stdout}`);
      await rename(file("reply.blocked.next"), file("reply.blocked"));
    };
    const setCallReply = async (call: number, stdout: string, code: number): Promise<void> => {
      await Bun.write(file(`reply.call${call}.next`), `${code}\n0\n${stdout}`);
      await rename(file(`reply.call${call}.next`), file(`reply.call${call}`));
    };
    await setReply("{}", 0);
    process.env["SEANCE_GH_STUB_RUN"] = runDir;

    const size = async (name: string): Promise<number> =>
      Bun.file(file(name))
        .text()
        .then((text) => text.length)
        .catch(() => 0);
    const calls = (): Promise<number> => size("count");
    const settledCalls = async (): Promise<number> => {
      let seen = await calls();
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- sampling in sequence is the point
        await Bun.sleep(150);
        // oxlint-disable-next-line no-await-in-loop -- as above
        const now = await calls();
        if (now === seen) return now;
        seen = now;
      }
    };
    const argv = async (): Promise<readonly string[]> => {
      await pollUntil(
        async () =>
          (
            await Bun.file(file("argv"))
              .text()
              .catch(() => "")
          ).endsWith("\0"),
        `gh stub argv at ${file("argv")}`,
      );
      return (await Bun.file(file("argv")).text()).split("\0").slice(0, -1);
    };
    const argvs = async (): Promise<readonly (readonly string[])[]> => {
      const log = await Bun.file(file("argv.log"))
        .text()
        .catch(() => "");
      return log
        .split("\n")
        .filter((record) => record !== "")
        .map((record) => record.split("\0").slice(0, -1));
    };
    return {
      argvFile: file("argv"),
      promptFile: file("prompt"),
      calls,
      settledCalls,
      delayed: () => size("delayed"),
      argv,
      argvs,
      setReply,
      setBlockedReply,
      setCallReply,
    };
  };
  return { path, fresh };
}

/**
 * Blocks until a directory watch armed on `dir` is actually delivering events.
 *
 * macOS brings an `fs.watch` FSEvents stream up asynchronously, so `watch()`
 * returning does not mean it is live — a write landing in that window is
 * dropped outright, measured at ~20% under a saturated `--parallel` run and 0%
 * unloaded. No deadline recovers it: the event is never delivered at all, which
 * is what made these look like slow tests rather than lost ones. The daemon
 * never meets this in production (it arms the watch at startup and edits arrive
 * long afterwards); tests edit microseconds later, so they wait here first.
 *
 * A second watcher on the same directory is the signal: it is armed after the
 * one under test, so once it delivers, the earlier one is live too. Its own
 * sentinel writes reach the supervisor as changes it deep-equals away.
 */
export async function awaitWatcherLive(dir: string): Promise<void> {
  const sentinel = join(dir, ".watch-probe");
  const poke = (): void => void writeFile(sentinel, String(Date.now())).catch(() => {});
  let probe: ReturnType<typeof watch> | null = null;
  // Poked repeatedly rather than once: the stream comes up at some unobservable
  // point, and only a change *after* that is delivered.
  const poking = setInterval(poke, 10);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no watch event from ${dir} in 5s — fs.watch is not working here`)),
        5_000,
      );
      probe = watch(dir, () => {
        clearTimeout(timer);
        resolve();
      });
      poke();
    });
  } finally {
    clearInterval(poking);
    (probe as ReturnType<typeof watch> | null)?.close();
    await rm(sentinel, { force: true });
  }
}

export interface PrivateTmux {
  readonly dispose: () => Promise<void>;
}

/**
 * Points SEANCE_TMUX_SOCKET at a private server for one suite. tmux never
 * unlinks its socket, so it goes in a directory something else removes: the
 * run dir scripts/test.ts sweeps (which also kills a server whose suite never
 * reached teardown), else `base`, which the suite removes itself — never the
 * shared `tmux-$UID` dir. `label` keeps suites apart when `--parallel` gives
 * several the same pid, and the call count keeps one suite's reruns apart
 * (`--rerun-each`): `kill-server` returns before the server is gone, so a
 * rerun on the same path reaches the dying one ("server exited unexpectedly").
 * Keep it short: macOS caps a socket path at 104 bytes and its tmpdir alone
 * is ~48.
 */
let privateTmuxCalls = 0;

export function usePrivateTmux(base: string, label: string): PrivateTmux {
  privateTmuxCalls += 1;
  const name = `${label}-${process.pid}-${privateTmuxCalls}.sock`;
  process.env["SEANCE_TMUX_SOCKET"] = join(process.env[TEST_RUN_DIR_ENV] ?? base, name);
  return {
    dispose: async () => {
      await tmux(["kill-server"]);
      delete process.env["SEANCE_TMUX_SOCKET"];
    },
  };
}

const EXPLAIN_BUDGET_MS = 5_000;

/**
 * The whole lines of a JSON-lines file another process is still appending to; none when it is not there yet. A read can
 * land inside an append, so what follows the last newline is a line still being written, for the next poll to see.
 */
export async function jsonLines(file: string): Promise<readonly Record<string, unknown>[]> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text
    .split("\n")
    .slice(0, -1)
    .filter((line) => line !== "")
    .map((line): Record<string, unknown> => JSON.parse(line));
}

/**
 * Replaces a fixed sleep before a *positive* assertion, which is a latent flake:
 * the sleep has to outlast the slowest machine, asserts nothing about what it
 * waited for, and reports a timeout rather than the thing that never happened.
 * A sleep before a *negative* assertion is fine — a non-event can't be polled.
 */
export async function pollUntil(
  ready: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
  /**
   * What the timeout's message should also say: the state that would name why it never happened (a
   * task's route decision, a subprocess's log). A flake seen once in CI is diagnosed from this or not at all.
   */
  explain?: () => Promise<string>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await ready()) return;
    if (Date.now() >= deadline) {
      const message = `timed out after ${timeoutMs}ms waiting for ${label}`;
      if (explain === undefined) throw new Error(message);
      // Bounded: what it reads may be the very thing that stalled, and the timeout must still report.
      const context = await Promise.race([
        explain().catch((err: unknown) => `(explain failed: ${String(err)})`),
        Bun.sleep(EXPLAIN_BUDGET_MS).then(() => `(explain gave no answer in ${EXPLAIN_BUDGET_MS}ms)`),
      ]);
      throw new Error(`${message}\n${context}`);
    }
    await Bun.sleep(10);
  }
}

const DEATH_STAMP_BUDGET_MS = 15_000;
const NUDGE_INTERVAL_MS = 100;
/** Budget, plus the test's setup and `describePaneDeath`'s own tmux and `ps` calls. */
export const DEATH_STAMP_TEST_TIMEOUT_MS = DEATH_STAMP_BUDGET_MS + 20_000;

/**
 * Waits for tmux to stamp a dead pane's `pane_dead_time`. tmux 3.4 (Ubuntu
 * 24.04, so CI) now and then misses the pane's SIGCHLD: the pty is closed, so
 * `pane_dead` is 1, but the shell sits unreaped and unstamped until some other
 * child of the server exits — waiting longer alone never ends it. A `run-shell`
 * is that other child; its exit makes tmux reap every zombie it holds.
 *
 * Its own budget, longer than `pollUntil`'s default: the wait also covers the
 * pane's command chain getting as far as exiting (a nested `tmux wait-for`, the
 * stub's own startup), which is bounded by runner load, not by anything the
 * test controls. And a timeout names which of the two it was: the nudge not
 * working on a pane tmux already holds dead, or a process that was still
 * running — one failure (CI, 2026-10-15) could not be told apart from here.
 * A caller's test needs a timeout of `DEATH_STAMP_TEST_TIMEOUT_MS`: under the
 * runner's per-test default the test dies first and the diagnosis never prints.
 */
export async function untilDeathStamped(paneId: string): Promise<void> {
  try {
    await pollUntil(
      async () => {
        if ((await listPanes()).some((pane) => pane.paneId === paneId && pane.deadAt !== null)) return true;
        await tmux(["run-shell", "true"]);
        // Each nudge forks a tmux client and a shell; at `pollUntil`'s 10ms pace that is
        // hundreds of processes over the budget, on exactly the loaded runner it exists for.
        await Bun.sleep(NUDGE_INTERVAL_MS);
        return false;
      },
      `tmux to stamp ${paneId}'s death time`,
      DEATH_STAMP_BUDGET_MS,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${message} — ${await describePaneDeath(paneId)}`, { cause: err });
  }
}

/** What tmux and the kernel say about the pane's process when the stamp never came. */
async function describePaneDeath(paneId: string): Promise<string> {
  // A missing pane is a non-zero exit on some versions and every field empty
  // on others (3.7 prints `||`); a separator rather than a space because
  // `pane_dead_time` is empty until set.
  const format = ["#{pane_dead}", "#{pane_pid}", "#{pane_dead_time}"].join(FIELD_SEP);
  const shown = await tmux(["display-message", "-p", "-t", paneId, format]);
  if (shown.timedOut) return `pane ${paneId} unknown: tmux ${execFailure(shown)}`;
  const [dead, pid, deadTime] = shown.stdout.trim().split(FIELD_SEP);
  if (shown.exitCode !== 0 || !dead) return `pane ${paneId} gone${shown.stderr.trim() && `: ${shown.stderr.trim()}`}`;
  const stamp = `pane_dead=${dead} pane_dead_time=${deadTime || "unset"}`;
  if (!pid) return `${stamp} pane_pid unset`;
  // `ps` reports a reaped process as absent and an unreaped one as `Z`, which is
  // the distinction that matters: `Z` with `pane_dead=1` is tmux missing the
  // SIGCHLD; a live state is the command still running.
  const ps = await exec(["ps", "-o", "stat=,command=", "-p", pid], { timeoutMs: 5_000 });
  if (ps.timedOut) return `${stamp} process ${pid} unknown: ps ${execFailure(ps)}`;
  const state = ps.stdout.trim();
  return `${stamp} ${ps.exitCode === 0 && state !== "" ? `process ${pid}: ${state}` : `process ${pid} gone`}`;
}

export interface ConfigTrigger {
  /** Stands in for `watchConfigFile`: keeps the callback instead of arming `fs.watch`. */
  readonly watch: typeof watchConfigFile;
  /** Delivers one change, as the real watcher would once its debounce elapsed. */
  readonly fire: () => void;
  /** False before the supervisor arms and after it unwatches. */
  readonly watching: () => boolean;
}

/**
 * The supervisor's config-watch seam, driven by the test instead of by the
 * filesystem. Everything about *reacting* to a config change — the deep-equal
 * guard, the bad-edit and rollback paths — is then exercised with no timing at
 * all: write the file, fire, and `current()` resolves when the reload is done.
 * Only tests about the watcher itself need the real thing (and
 * `awaitWatcherLive` with it).
 */
export function makeConfigTrigger(): ConfigTrigger {
  let onChange: (() => void) | null = null;
  return {
    watch: (cb) => {
      onChange = cb;
      return (): void => {
        onChange = null;
      };
    },
    fire: (): void => {
      if (onChange === null) throw new Error("fire() before the supervisor armed its watch");
      onChange();
    },
    watching: (): boolean => onChange !== null,
  };
}

/** Captures both streams — `log.ts` splits `error` onto console.error. The body sees the lines so far, to wait on one. */
export async function captureLog(body: (lines: readonly string[]) => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const capture = (...args: unknown[]): void => {
    lines.push(args.map(String).join(" "));
  };
  const realLog = console.log;
  const realError = console.error;
  console.log = capture;
  console.error = capture;
  try {
    await body(lines);
  } catch (err) {
    // A wait that timed out inside the body is the failure the lines explain: keep them in its message.
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${message}\n--- captured log ---\n${lines.join("\n")}`, { cause: err });
  } finally {
    console.log = realLog;
    console.error = realError;
  }
  return lines;
}

// Bun 1.4.4 regression, still present in 1.4.5: the relay socket dies with close 1002 "Received new
// message inside a fragmented message" in six store tests (queue-store, settings-store). All six
// answer a store frame via the fake relay's `replyNextStore`, but other `replyNextStore` tests pass
// and the exact trigger is unidentified. CI pins 1.4.2. Exact versions, not a floor, so a fixed Bun
// runs them again: add each new broken release, and drop the list once one fixes it.
const BUN_FRAGMENTED_FRAME_BROKEN: readonly string[] = ["1.4.4", "1.4.5"];
export const bunFragmentedFrameBroken: boolean = BUN_FRAGMENTED_FRAME_BROKEN.includes(Bun.version);

/** `procStart` as Claude Code writes it on this platform (S3): Linux's tick string, macOS's start second as UTC ctime. */
export function procStartOf(pid: number): string {
  const start = processStart(pid);
  if (start === null) throw new Error(`no start time for ${pid}`);
  if (process.platform === "linux") return start;
  const d = new Date(Number(start.split(".")[0]) * 1000);
  const two = (n: number): string => String(n).padStart(2, "0");
  const text = `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]} ${
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]
  } ${String(d.getUTCDate()).padStart(2, " ")} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
  if (ctimeUtcSeconds(text) === null) throw new Error(`unparseable ctime ${text}`);
  return text;
}

/** The `<configDir>/sessions/<pid>.json` Claude Code writes for a live `claude` process, its `sessions/` made if missing. */
export async function writeAgentSessionFile(
  configDir: string,
  pid: number,
  sessionId: string = crypto.randomUUID(),
  extra: Readonly<Record<string, unknown>> = {},
): Promise<void> {
  await mkdir(join(configDir, "sessions"), { recursive: true });
  await writeFile(
    join(configDir, "sessions", `${pid}.json`),
    JSON.stringify({ pid, sessionId, procStart: procStartOf(pid), ...extra }),
  );
}

const CODEX_STUB = join(import.meta.dir, "codex-stub.ts");

/** One request a `--listen` stub server took (`codex-stub.ts`). */
export interface CodexRpc {
  readonly method: string;
  readonly params: unknown;
}

/** What one call of the Codex stub saw (`codex-stub.ts`). */
export interface CodexCall {
  readonly argv: readonly string[];
  readonly codexHome: string | null;
  readonly cwd: string;
  readonly credentials: boolean;
}

export interface CodexStub {
  /**
   * The executable: a `scriptStub` running `codex-stub.ts` under a bun named `codex` (`bunNamed`), so a server it
   * runs is a `codex` process, as `sessionOf` and a session's server check (`codex/sessions.ts`) require.
   */
  readonly path: string;
  /** Replaces the scenario every later call reads (`codex-stub.ts`'s `Scenario`). */
  readonly scenario: (scenario: Record<string, unknown>) => Promise<void>;
  readonly calls: () => Promise<readonly CodexCall[]>;
  /** The requests a `--listen` server took, in order. */
  readonly rpc: () => Promise<readonly CodexRpc[]>;
  /** Forgets the calls so far. */
  readonly reset: () => Promise<void>;
}

/** A `codex` for the Codex login's tests; make it in `beforeAll`, which pays its first exec. */
export async function makeCodexStub(dir: string): Promise<CodexStub> {
  await mkdir(dir, { recursive: true });
  const scenarioPath = join(dir, "codex.json");
  const callsPath = `${scenarioPath}.calls`;
  const rpcPath = `${scenarioPath}.rpc`;
  const lines = async (path: string): Promise<readonly string[]> =>
    (
      await Bun.file(path)
        .text()
        .catch(() => "")
    )
      .split("\n")
      .filter((line) => line !== "");
  await writeFile(scenarioPath, "{}");
  const bun = await bunNamed("codex");
  const path = await scriptStub(dir, "codex", `exec "${bun}" "${CODEX_STUB}" "${scenarioPath}" "$@"`);
  // The warm-up stops at the stub's own flag; this first real call pays bun's start before any timed probe.
  await exec([path, "--version"]);
  await rm(callsPath, { force: true });
  return {
    path,
    scenario: (scenario) => writeFile(scenarioPath, JSON.stringify(scenario)),
    calls: async () => (await lines(callsPath)).map((line): CodexCall => JSON.parse(line)),
    rpc: async () => (await lines(rpcPath)).map((line): CodexRpc => JSON.parse(line)),
    reset: async () => {
      await rm(callsPath, { force: true });
      await rm(rpcPath, { force: true });
      await rm(`${scenarioPath}.slot`, { force: true });
      await rm(`${scenarioPath}.clients`, { force: true });
    },
  };
}
