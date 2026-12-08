import { describe, expect, test } from "bun:test";
import {
  SESSION_DIGEST_MAX_BYTES,
  type PlanStep,
  type RepoEntry,
  type SessionDigest,
  type SessionEntry,
} from "@seance/shared";
import type { SessionDigestView } from "./conversations.ts";
import type { ExecResult } from "./exec.ts";
import {
  baseOf,
  createSessionDigests,
  SESSION_DIGEST_GIT_CACHE_MS,
  fitSessionDigest,
  shortstat,
} from "./session-digest.ts";

const APP: RepoEntry = { name: "app", path: "/src/app", defaultBranch: "main" };
const REPOS: readonly RepoEntry[] = [APP];
const SHA = "a".repeat(40);

const entry = (extra: Partial<SessionEntry> = {}): SessionEntry => ({
  id: "%1",
  window: "w",
  repo: "app",
  path: "/src/app/.claude/worktrees/t",
  ...extra,
});

const view: SessionDigestView = {
  kind: "claude",
  plan: { steps: [{ text: "Write it", status: "active" }], at: 5 },
  tool: { name: "Bash", class: "shell", summary: "Run the tests", status: "ok", at: 6 },
};

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, signal: null });

/** A git double answering each of the four runs by its first distinguishing argument. */
function fakeGit(
  answers: { branch?: string; ahead?: string; dirty?: string; untracked?: string; fail?: boolean } = {},
) {
  const calls: { cwd: string; args: readonly string[] }[] = [];
  const git = (cwd: string, args: readonly string[]): Promise<ExecResult> => {
    calls.push({ cwd, args });
    if (answers.fail === true) return Promise.resolve({ ...ok(""), exitCode: 128 });
    if (args[0] === "rev-list") return Promise.resolve(ok(answers.ahead ?? "3\n"));
    if (args[0] === "ls-files") return Promise.resolve(ok(answers.untracked ?? ""));
    const range = args.at(-2);
    return Promise.resolve(
      ok(
        range === "HEAD"
          ? (answers.dirty ?? "")
          : (answers.branch ?? " 2 files changed, 7 insertions(+), 1 deletion(-)\n"),
      ),
    );
  };
  return { git, calls };
}

function digests(opts: {
  readonly sessions?: readonly SessionEntry[];
  readonly view?: SessionDigestView | null;
  readonly git?: ReturnType<typeof fakeGit>["git"];
  readonly clock?: { t: number };
  readonly stackedOn?: string;
  readonly background?: SessionDigest["background"];
  readonly refusal?: string | null;
  readonly sweep?: () => Promise<void>;
}) {
  const clock = opts.clock ?? { t: 1_000 };
  return createSessionDigests({
    sessions: () => Promise.resolve(opts.sessions ?? [entry()]),
    repos: () => REPOS,
    sessionDigest: () => (opts.view === undefined ? view : opts.view),
    sweep: opts.sweep ?? (() => Promise.resolve()),
    refusal: () => Promise.resolve(opts.refusal ?? null),
    background: () => opts.background,
    stackedOn: () => opts.stackedOn,
    git: opts.git ?? fakeGit().git,
    now: () => clock.t,
  });
}

describe("createSessionDigests", () => {
  test("joins the held readings, a stat read now against the task's default branch, and background counts", async () => {
    const { git, calls } = fakeGit({ dirty: " 1 file changed, 1 insertion(+)\n", untracked: "new.ts\0dir/two.ts\0" });
    const reply = await digests({ sessions: [entry({ taskId: "t-1" })], git, background: { shell: 1 } }).read("%1");
    expect(reply).toEqual({
      ok: true,
      sessionDigest: {
        at: 1_000,
        agent: "claude",
        plan: view.plan ?? undefined,
        tool: view.tool ?? undefined,
        // One tracked file changed and two untracked ones.
        git: { files: 2, insertions: 7, deletions: 1, ahead: 3, dirty: 3, at: 1_000 },
        background: { shell: 1 },
      },
    });
    expect(calls.map((call) => call.cwd)).toEqual(Array.from({ length: 4 }, () => entry().path));
    // No external diff driver or textconv runs: the worktree's config is the session's to write.
    for (const call of calls.filter((each) => each.args[0] === "diff")) {
      expect(call.args).toContain("--no-ext-diff");
      expect(call.args).toContain("--no-textconv");
    }
    expect(calls.map((call) => call.args.at(-2))).toEqual(["origin/main...HEAD", "origin/main..HEAD", "HEAD", "-z"]);
    for (const call of calls) expect(call.args.at(-1)).toBe("--");
  });

  test("a failed git omits the stat and nothing else; a pane outside a scanned repo runs no git", async () => {
    const failing = fakeGit({ fail: true });
    const reply = await digests({ git: failing.git }).read("%1");
    expect(reply).toMatchObject({ ok: true, sessionDigest: { agent: "claude", plan: view.plan } });
    expect("ok" in reply && reply.ok && "git" in reply.sessionDigest).toBe(false);

    const unscanned = fakeGit();
    const outside = await digests({ sessions: [entry({ repo: null })], git: unscanned.git }).read("%1");
    expect(outside).toMatchObject({ ok: true });
    expect(unscanned.calls).toEqual([]);

    const garbled = await digests({ git: fakeGit({ ahead: "lots\n" }).git }).read("%1");
    expect("ok" in garbled && garbled.ok && "git" in garbled.sessionDigest).toBe(false);

    // A repo whose own config could make git run a command (a filter driver among them) runs no git at all.
    const refused = fakeGit();
    const unsafe = await digests({ git: refused.git, refusal: "filter.*" }).read("%1");
    expect(unsafe).toMatchObject({ ok: true, sessionDigest: { agent: "claude" } });
    expect("ok" in unsafe && unsafe.ok && "git" in unsafe.sessionDigest).toBe(false);
    expect(refused.calls).toEqual([]);
  });

  test("sweeps exited processes before it reads, and a failed sweep is no failure", async () => {
    const order: string[] = [];
    let gone = false;
    const reader = createSessionDigests({
      sessions: () => Promise.resolve([entry({ repo: null })]),
      repos: () => REPOS,
      sessionDigest: () => {
        order.push("read");
        return gone ? null : view;
      },
      sweep: () => {
        order.push("sweep");
        gone = true;
        return Promise.resolve();
      },
      background: () => undefined,
      stackedOn: () => undefined,
    });
    expect(await reader.read("%1")).toMatchObject({ ok: false, code: "not_found" });
    expect(order).toEqual(["sweep", "read"]);
    const failing = digests({ sweep: () => Promise.reject(new Error("tmux gone")), sessions: [entry({ repo: null })] });
    expect(await failing.read("%1")).toMatchObject({ ok: true, sessionDigest: { plan: view.plan } });
  });

  test("reuses one worktree's stat within the cache window and reads again after it", async () => {
    const clock = { t: 1_000 };
    const { git, calls } = fakeGit();
    const reader = digests({ git, clock });
    await Promise.all([reader.read("%1"), reader.read("%1")]);
    expect(calls).toHaveLength(4);
    clock.t += SESSION_DIGEST_GIT_CACHE_MS - 1;
    await reader.read("%1");
    expect(calls).toHaveLength(4);
    clock.t += 1;
    await reader.read("%1");
    expect(calls).toHaveLength(8);
  });

  test("is not_found for a pane not live, one with no reporting process, or one whose agent is unknown", async () => {
    const notFound = { ok: false, code: "not_found" };
    expect(await digests({}).read("%9")).toMatchObject(notFound);
    expect(await digests({ view: null }).read("%1")).toMatchObject(notFound);
    expect(await digests({ view: { ...view, kind: null } }).read("%1")).toMatchObject(notFound);
    // Nothing held but the agent: a digest with no plan or tool, never an invented one.
    const bare = await digests({ view: { kind: "claude", plan: null, tool: null }, sessions: [entry({ repo: null })] });
    expect(await bare.read("%1")).toEqual({ ok: true, sessionDigest: { at: 1_000, agent: "claude" } });
  });
});

describe("baseOf", () => {
  test("a stacked task's start commit, else the task's default branch, else origin/HEAD", () => {
    expect(baseOf(entry({ taskId: "t" }), REPOS, SHA)).toBe(SHA);
    expect(baseOf(entry({ taskId: "t" }), REPOS, undefined)).toBe("origin/main");
    expect(baseOf(entry(), REPOS, undefined)).toBe("origin/HEAD");
    expect(baseOf(entry({ repo: null }), REPOS, SHA)).toBeNull();
  });

  test("never puts an option, a range or a malformed commit in argv", () => {
    expect(baseOf(entry({ taskId: "t" }), REPOS, "--output=/tmp/x")).toBe("origin/main");
    for (const defaultBranch of ["-x", "a..b", "a b", "main@{1}"]) {
      expect(baseOf(entry({ taskId: "t" }), [{ ...APP, defaultBranch }], undefined)).toBe("origin/HEAD");
    }
  });
});

describe("shortstat", () => {
  test("reads git's one line, singular and plural, and no change as zeroes", () => {
    expect(shortstat(" 1 file changed, 1 insertion(+), 1 deletion(-)\n")).toEqual({
      files: 1,
      insertions: 1,
      deletions: 1,
    });
    expect(shortstat(" 12 files changed, 40 deletions(-)\n")).toEqual({ files: 12, insertions: 0, deletions: 40 });
    expect(shortstat("")).toEqual({ files: 0, insertions: 0, deletions: 0 });
  });
});

describe("fitSessionDigest", () => {
  test("cuts done steps first, oldest first, and counts each cut in more", () => {
    const step = (i: number, status: PlanStep["status"]): PlanStep => ({ text: `${i} ${"x".repeat(180)}`, status });
    const steps = [...Array.from({ length: 30 }, (_, i) => step(i, "done")), step(30, "active"), step(31, "pending")];
    const sessionDigest: SessionDigest = { at: 1, agent: "claude", plan: { steps, more: 2, at: 1 } };
    const fitted = fitSessionDigest(sessionDigest);
    expect(new TextEncoder().encode(JSON.stringify(fitted)).length).toBeLessThanOrEqual(SESSION_DIGEST_MAX_BYTES);
    const kept = fitted.plan?.steps ?? [];
    expect(kept.at(-1)).toEqual(step(31, "pending"));
    expect(kept.at(-2)).toEqual(step(30, "active"));
    expect(kept[0]?.text.startsWith(`${steps.length - kept.length}`)).toBe(true);
    expect(fitted.plan?.more).toBe(2 + steps.length - kept.length);
    expect(fitted.plan?.moreOpen).toBeUndefined();
    const small: SessionDigest = { at: 1, agent: "claude", plan: { steps: steps.slice(0, 2), at: 1 } };
    expect(fitSessionDigest(small)).toBe(small);
  });
});
