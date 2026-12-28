import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WATCH_REPLY_CODES } from "./watch-frame.ts";
import { declareGithubWrite, unwatchGithub, watchGithub, type WatchGate } from "./watch-github.ts";

const dir = await mkdtemp(join(tmpdir(), "seance-watchgh-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

const PR = "https://github.com/acme/widgets/pull/42";
const RUN = "https://github.com/acme/widgets/actions/runs/123456789";
const REPO = "https://github.com/acme/widgets";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const ID = "5f0c1c1e-8a5f-4d3a-9d6e-0a3f4a2b7c11";

const open: WatchGate = () => Promise.resolve({ ok: true });

/**
 * A daemon double on a unix socket: records each frame and answers one line, hangs up when `answer` is null, or never
 * answers when it is `"silent"`.
 */
function daemon(name: string, answer: string | null | "silent"): { path: string; frames: unknown[]; stop: () => void } {
  const path = join(dir, name);
  const frames: unknown[] = [];
  const server = Bun.listen<{ buf: string }>({
    unix: path,
    socket: {
      open: (sock) => {
        sock.data = { buf: "" };
      },
      data: (sock, chunk) => {
        sock.data.buf += chunk.toString("utf8");
        const end = sock.data.buf.indexOf("\n");
        if (end === -1) return;
        frames.push(JSON.parse(sock.data.buf.slice(0, end)));
        sock.data.buf = "";
        if (answer === "silent") return;
        if (answer === null) sock.end();
        else sock.write(`${answer}\n`);
      },
    },
  });
  return { path, frames, stop: () => server.stop(true) };
}

async function withDaemon<T>(
  name: string,
  answer: string | null | "silent",
  fn: (fake: { path: string; frames: unknown[] }) => Promise<T>,
): Promise<T> {
  const fake = daemon(name, answer);
  try {
    return await fn(fake);
  } finally {
    fake.stop();
  }
}

const refusal = (code: string): string => JSON.stringify({ ok: false, code });

describe("watchGithub", () => {
  test("sends exactly the add frame, `head` only when given, and tells the session to end its turn", async () => {
    await withDaemon("add.sock", JSON.stringify({ ok: true, id: ID, kind: "pr" }), async (fake) => {
      const made = await watchGithub({ url: PR, head: HEAD }, open, { path: fake.path });
      expect(made.ok).toBe(true);
      expect(made.id).toBe(ID);
      expect(made.kind).toBe("pr");
      expect(made.text).toContain(ID);
      expect(made.text).toContain("End your turn");
      expect(made.text).toContain("Do not poll");
      await watchGithub({ url: RUN }, open, { path: fake.path });
      expect(fake.frames).toEqual([
        { v: 1, kind: "watch", op: "add", url: PR, head: HEAD },
        { v: 1, kind: "watch", op: "add", url: RUN },
      ]);
    });
  });

  test("`comments` asks the gate for review activity, goes in the frame, and is named in the answer", async () => {
    const needs: unknown[] = [];
    const gate: WatchGate = (need) => {
      needs.push(need);
      return Promise.resolve({ ok: true });
    };
    await withDaemon("comments.sock", JSON.stringify({ ok: true, id: ID, kind: "pr" }), async (fake) => {
      const made = await watchGithub({ url: PR, head: HEAD, comments: true }, gate, { path: fake.path });
      expect(made.ok).toBe(true);
      expect(made.text).toContain("with review activity from others");
      const plain = await watchGithub({ url: PR, comments: false }, gate, { path: fake.path });
      expect(plain.text).not.toContain("review activity");
      expect(needs).toEqual([
        { comments: true, repo: false },
        { comments: false, repo: false },
      ]);
      expect(fake.frames).toEqual([
        { v: 1, kind: "watch", op: "add", url: PR, head: HEAD, comments: true },
        { v: 1, kind: "watch", op: "add", url: PR },
      ]);
    });
  });

  test("a repository asks the gate for it, takes no head or comments, and says to read it after and declare writes", async () => {
    await withDaemon("repo.sock", JSON.stringify({ ok: true, id: ID, kind: "repo" }), async (fake) => {
      const needs: unknown[] = [];
      const gate: WatchGate = (need) => {
        needs.push(need);
        return Promise.resolve({ ok: true });
      };
      const made = await watchGithub({ url: REPO }, gate, { path: fake.path });
      expect(made).toMatchObject({ ok: true, id: ID, kind: "repo" });
      expect(made.text).toContain("Read the repository's state now");
      expect(made.text).toContain("declare_github_write");
      expect(made.text).toContain("end your turn");
      expect((await watchGithub({ url: REPO, head: HEAD }, gate, { path: fake.path })).ok).toBe(false);
      expect((await watchGithub({ url: REPO, comments: true }, gate, { path: fake.path })).ok).toBe(false);
      expect(needs).toEqual([{ comments: false, repo: true }]);
      expect(fake.frames).toEqual([{ v: 1, kind: "watch", op: "add", url: REPO }]);
    });
    const closed: WatchGate = () => Promise.resolve({ ok: false, text: "no leader" });
    const refused = await watchGithub({ url: REPO }, closed);
    expect(refused.text).toContain("gh api 'repos/acme/widgets/issues?state=all&sort=updated&per_page=30'");
    expect(refused.text).not.toContain("--watch");
  });

  test("a daemon that refuses `comments` as invalid is told apart, with the way to watch without it", async () => {
    const result = await withDaemon("comments-invalid.sock", refusal("invalid"), (fake) =>
      watchGithub({ url: PR, comments: true }, open, { path: fake.path }),
    );
    expect(result.ok).toBe(false);
    expect(result.text).toContain("does not take `comments` yet");
    expect(result.text).toContain("without `comments`");
  });

  test("a URL, a head on a run or a short head is refused before the gate or the daemon is asked", async () => {
    let gated = 0;
    const gate: WatchGate = () => {
      gated += 1;
      return Promise.resolve({ ok: true });
    };
    await withDaemon("local.sock", JSON.stringify({ ok: true, id: ID, kind: "pr" }), async (fake) => {
      const opts = { path: fake.path };
      const foreign = await watchGithub({ url: "https://gitlab.com/acme/widgets/-/merge_requests/1" }, gate, opts);
      expect(foreign.ok).toBe(false);
      expect(foreign.text).toContain("not a GitHub pull request");
      const runHead = await watchGithub({ url: RUN, head: HEAD }, gate, opts);
      expect(runHead.text).toContain("pull request only");
      const shortHead = await watchGithub({ url: PR, head: "abc123" }, gate, opts);
      expect(shortHead.text).toContain("full commit sha");
      const runComments = await watchGithub({ url: RUN, comments: true }, gate, opts);
      expect(runComments.text).toContain("`comments` is for a pull request only");
      expect(gated).toBe(0);
      expect(fake.frames).toEqual([]);
    });
  });

  test("a refused gate sends nothing and says how to wait instead, rebuilt from the parsed URL", async () => {
    const gate: WatchGate = () => Promise.resolve({ ok: false, text: "no verified scheduler is leading" });
    await withDaemon("gate.sock", JSON.stringify({ ok: true, id: ID, kind: "pr" }), async (fake) => {
      const pr = await watchGithub({ url: PR }, gate, { path: fake.path });
      expect(pr).toEqual({
        ok: false,
        text: "not watched: no verified scheduler is leading; wait on it yourself instead, in the background: `gh pr checks 42 -R acme/widgets --watch -i 30 --fail-fast` (never more often than every 30 s)",
      });
      const run = await watchGithub({ url: `${RUN}/attempts/2` }, gate, { path: fake.path });
      expect(run.text).toContain("`gh run watch 123456789 -R acme/widgets -i 30 --exit-status`");
      const thrown = await watchGithub({ url: PR }, () => Promise.reject(new Error("relay down")), {
        path: fake.path,
      });
      expect(thrown.text).toStartWith("not watched: relay down; ");
      expect(fake.frames).toEqual([]);
    });
  });

  test("every refusal code has its own words and ends with the fallback", async () => {
    const texts = new Map<string, string>();
    for (const code of WATCH_REPLY_CODES) {
      // oxlint-disable-next-line no-await-in-loop -- one double per code, in turn
      const result = await withDaemon(`code-${code}.sock`, refusal(code), (fake) =>
        watchGithub({ url: PR }, open, { path: fake.path }),
      );
      expect(result.ok).toBe(false);
      expect(result.text).toStartWith("not watched: ");
      expect(result.text).toContain("gh pr checks 42 -R acme/widgets --watch -i 30 --fail-fast");
      texts.set(code, result.text);
    }
    expect(new Set(texts.values()).size).toBe(WATCH_REPLY_CODES.length);
    expect(texts.get("nolistener")).toContain("inbox mod");
    expect(texts.get("too_many")).toContain("unwatch_github");
    expect(texts.get("no_leader")).toContain("no scheduler leader");
    expect(texts.get("unbound")).toContain("tmux pane");
    expect(texts.get("stopping")).toContain("call again");
  });

  test("a dropped connection or an answer that is no watch reply reads as unsupported", async () => {
    const unsupported = await withDaemon("code-unsupported-ref.sock", refusal("unsupported"), (fake) =>
      watchGithub({ url: PR }, open, { path: fake.path }),
    );
    const closed = await withDaemon("closed.sock", null, (fake) => watchGithub({ url: PR }, open, { path: fake.path }));
    expect(closed).toEqual(unsupported);
    expect(closed.text).toContain("gh pr checks");
    for (const answer of ["not json", JSON.stringify({ ok: true }), JSON.stringify({ ok: false, code: "nope" })]) {
      // oxlint-disable-next-line no-await-in-loop -- one double per answer, in turn
      const odd = await withDaemon("odd.sock", answer, (fake) => watchGithub({ url: PR }, open, { path: fake.path }));
      expect(odd).toEqual(unsupported);
    }
  });

  test("no daemon and no answer keep their own words", async () => {
    const none = await watchGithub({ url: PR }, open, { path: join(dir, "absent.sock") });
    expect(none.ok).toBe(false);
    expect(none.text).toStartWith("not watched: the local daemon is not running");
    expect(none.text).not.toContain("may or may not");
    const silent = await withDaemon("silent.sock", "silent", (fake) =>
      watchGithub({ url: PR }, open, { path: fake.path, timeoutMs: 100 }),
    );
    expect(silent.ok).toBe(false);
    expect(silent.text).toContain("may or may not have been made");
    expect(silent.text).toContain("replaces it");
  });
});

describe("declareGithubWrite", () => {
  const writes = [{ number: 48, changes: ["body"] }];

  test("sends exactly the declare frame, ungated, and says what still wakes", async () => {
    await withDaemon("declare.sock", JSON.stringify({ ok: true }), async (fake) => {
      const declared = await declareGithubWrite({ id: ID, writes }, { path: fake.path });
      expect(declared.ok).toBe(true);
      expect(declared.text).toContain("Anything else that changed");
      expect(fake.frames).toEqual([{ v: 1, kind: "watch", op: "declare", id: ID, writes }]);
    });
  });

  test("a bad id or write sends nothing, and every refusal has its words", async () => {
    await withDaemon("declare-bad.sock", JSON.stringify({ ok: true }), async (fake) => {
      expect((await declareGithubWrite({ id: "w-1", writes }, { path: fake.path })).text).toContain("not a watch id");
      const bad = await declareGithubWrite({ id: ID, writes: [{ number: 48 }] }, { path: fake.path });
      expect(bad.ok).toBe(false);
      expect(bad.text).toContain("not readable");
      expect(fake.frames).toEqual([]);
    });
    for (const code of WATCH_REPLY_CODES) {
      // oxlint-disable-next-line no-await-in-loop -- one double per code, in turn
      const refused = await withDaemon(`declare-${code}.sock`, refusal(code), (fake) =>
        declareGithubWrite({ id: ID, writes }, { path: fake.path }),
      );
      expect(refused.ok).toBe(false);
      expect(refused.text).toStartWith("not declared: ");
    }
    const none = await declareGithubWrite({ id: ID, writes }, { path: join(dir, "absent.sock") });
    expect(none.text).toContain("expect a note for this write");
  });
});

describe("unwatchGithub", () => {
  test("sends exactly the remove frame and is not gated", async () => {
    await withDaemon("remove.sock", JSON.stringify({ ok: true }), async (fake) => {
      expect(await unwatchGithub(ID, { path: fake.path })).toEqual({ ok: true, text: `watch ${ID} removed` });
      expect(fake.frames).toEqual([{ v: 1, kind: "watch", op: "remove", id: ID }]);
    });
  });

  test("a malformed id sends nothing; unknown, a dropped connection and no daemon are worded", async () => {
    await withDaemon("remove-bad.sock", JSON.stringify({ ok: true }), async (fake) => {
      expect((await unwatchGithub("w-1", { path: fake.path })).text).toContain("not a watch id");
      expect(fake.frames).toEqual([]);
    });
    const unknown = await withDaemon("remove-unknown.sock", refusal("unknown"), (fake) =>
      unwatchGithub(ID, { path: fake.path }),
    );
    expect(unknown.ok).toBe(false);
    expect(unknown.text).toContain("no such watch");
    const closed = await withDaemon("remove-closed.sock", null, (fake) => unwatchGithub(ID, { path: fake.path }));
    expect(closed.text).toContain("keeps no watches");
    const none = await unwatchGithub(ID, { path: join(dir, "absent.sock") });
    expect(none.text).toBe("the local daemon is not running; nothing was sent");
  });
});
