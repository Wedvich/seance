import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord, parseTags, SCHEDULER_ID, type Plain, type SessionEntry } from "@seance/shared";
import type { SessionBackend } from "../src/backend.ts";
import { openSubscriptions } from "../src/adapter-subscriptions.ts";
import { createConversations, SETTLE_MS, type Conversations } from "../src/conversations.ts";
import type { Exclave } from "../src/exclaves.ts";
import { createHandler, type HandlerContext } from "../src/handlers.ts";
import { createSessionDigests } from "../src/session-digest.ts";
import { SESSION_EVENT_KIND, SESSION_EVENT_VERSION } from "../src/session-event-frame.ts";
import {
  createSessionEvents,
  EndedTasks,
  listPanePids,
  type SessionEventDeps,
  type SessionEvents,
} from "../src/session-events.ts";
import { tmuxOk } from "../src/tmux.ts";
import { bunNamed, pollUntil, procStartOf, underClaude, usePrivateTmux, type PrivateTmux } from "./fixtures.ts";

/**
 * Session identity with real processes (DESIGN.md, "Session identity"): `claude`-named processes in panes of a private tmux server,
 * reporting as the peer the socket would name, and `sessions/<pid>.json` files written as Claude Code writes them. The
 * socket's own peer lookup is `session-events.test.ts`'s; here `handle` is called with the process's pid.
 */

let base: string;
let dirA: string;
let dirB: string;
let claude: string;
let privateTmux: PrivateTmux | undefined;
let exclaves: readonly Exclave[];
const launches = new Map<string, string>();
const tables: Conversations[] = [];
const ingests: SessionEvents[] = [];
let table: Conversations;
let events: SessionEvents;

const id = (n: number): string => `${String(n).padStart(8, "0")}-1c2d-4e5f-8a9b-0c1d2e3f4a5b`;

function shq(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A fresh table and its ingest: what a daemon (re)start builds. */
function boot(
  opts: {
    readonly hostNamesPeers?: boolean;
    readonly store?: string;
    readonly viewEvents?: SessionEventDeps["viewEvents"];
  } = {},
): {
  readonly table: Conversations;
  readonly events: SessionEvents;
} {
  const conversations = createConversations({
    configDirs: () => [dirA, dirB],
    launchSession: (taskId) => launches.get(taskId),
    panes: listPanePids,
    ...(opts.store === undefined ? {} : { store: openSubscriptions(opts.store) }),
  });
  const ingest = createSessionEvents({
    panes: listPanePids,
    exclaves: () => exclaves,
    forward: () => {},
    ended: new EndedTasks(),
    coalesceMs: 0,
    conversations,
    ...(opts.hostNamesPeers === false ? { hostNamesPeers: () => false } : {}),
    ...(opts.viewEvents === undefined ? {} : { viewEvents: opts.viewEvents }),
  });
  tables.push(conversations);
  ingests.push(ingest);
  return { table: conversations, events: ingest };
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "seance-conv-")));
  dirA = join(base, ".claude");
  dirB = join(base, ".claude-work");
  await mkdir(join(dirA, "sessions"), { recursive: true });
  await mkdir(join(dirB, "sessions"), { recursive: true });
  exclaves = [{ id: "default", root: base, configDir: dirA, configFile: join(base, ".claude.json") }];
  claude = await bunNamed("claude");
  privateTmux = usePrivateTmux(base, "conv");
  await tmuxOk(["new-session", "-d", "-s", "conv", "-c", base, "sleep", "600"]);
  ({ table, events } = boot());
});

afterAll(async () => {
  for (const ingest of ingests) ingest.stop();
  for (const each of tables) each.stop();
  await privateTmux?.dispose();
  await rm(base, { recursive: true, force: true });
});

let windows = 0;

/** A pane running `command` under `sh -c`, tagged with `taskId` before anything can report. */
async function pane(command: string, taskId?: string): Promise<string> {
  const name = `w${++windows}`;
  const go = join(base, `${name}.go`);
  const script = `while [ ! -e ${shq(go)} ]; do sleep 0.05; done; ${command}`;
  const paneId = (
    await tmuxOk([
      "new-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      "conv:",
      "-n",
      name,
      "-c",
      base,
      "sh",
      "-c",
      script,
    ])
  ).trim();
  if (taskId !== undefined) await tmuxOk(["set-option", "-p", "-t", paneId, "@seance-task", taskId]);
  await writeFile(go, "");
  return paneId;
}

async function pidIn(file: string): Promise<number> {
  await pollUntil(async () => (await Bun.file(file).exists()) && (await readFile(file, "utf8")) !== "", `${file}`);
  return Number(await readFile(file, "utf8"));
}

/** A pane whose `claude` sleeps: a hand-started (or, with `taskId`, a launched) session. */
async function claudePane(taskId?: string): Promise<{ readonly pane: string; readonly pid: number }> {
  const pidFile = join(base, `claude-${++windows}.pid`);
  const paneId = await pane(underClaude(claude, { pidFile }), taskId);
  return { pane: paneId, pid: await pidIn(pidFile) };
}

async function writeSessionFile(pid: number, sessionId: string, opts: { dir?: string; bridge?: string } = {}) {
  const record = {
    pid,
    sessionId,
    procStart: procStartOf(pid),
    ...(opts.bridge === undefined ? {} : { bridgeSessionId: opts.bridge }),
  };
  await writeFile(join(opts.dir ?? dirA, "sessions", `${pid}.json`), JSON.stringify(record));
}

function report(
  pid: number | null,
  frame: object,
  ingest: SessionEvents = events,
): ReturnType<SessionEvents["handle"]> {
  return ingest.handle({ v: SESSION_EVENT_VERSION, kind: SESSION_EVENT_KIND, ...frame }, pid);
}

const claim = (session: string, extra: object = {}): object => ({
  state: "busy",
  agent: { kind: "claude", session },
  ...extra,
});

/** The pane's current conversation claim, as `process` shows it. */
const sessionOf = (paneId: string, on: Conversations = table) => on.process(paneId)?.session ?? null;

describe("verification", () => {
  test("a claim the launch ledger made is verified while no file exists", async () => {
    launches.set("t-ledger", id(1));
    const { pane: p, pid } = await claudePane("t-ledger");
    await report(pid, claim(id(1)));
    await pollUntil(() => sessionOf(p)?.verified === true, "the ledger to verify the claim");
    expect(table.tagsFor(p)?.["agent.session"]).toEqual({
      value: id(1),
      at: expect.any(Number),
      scope: "conversation",
      verified: true,
    });
    expect(table.tagsFor(p)?.["agent.kind"]).toEqual({
      value: "claude",
      at: expect.any(Number),
      scope: "conversation",
    });
  });

  test("a claim the process's own file names is verified", async () => {
    const { pane: p, pid } = await claudePane();
    await writeSessionFile(pid, id(2));
    await report(pid, claim(id(2)));
    await pollUntil(() => sessionOf(p)?.verified === true, "the file to verify the claim");
  });

  test("a claim with no file and no launch stays unverifiable", async () => {
    const { pane: p, pid } = await claudePane();
    await report(pid, claim(id(3)));
    await pollUntil(() => sessionOf(p) !== null, "the claim to be retained");
    // A non-event: nothing would ever verify it.
    await Bun.sleep(SETTLE_MS + 100);
    expect(sessionOf(p)).toEqual({ id: id(3), verified: false, conflict: false });
    expect(table.tagsFor(p)?.["agent.session"]?.verified).toBeUndefined();
  });

  test("a claim the file refutes is dropped at the window's end, and counts toward no conflict", async () => {
    const liar = await claudePane();
    const other = await claudePane();
    await writeSessionFile(liar.pid, id(4));
    await report(other.pid, claim(id(5)));
    await pollUntil(() => sessionOf(other.pane) !== null, "the other claim");
    await report(liar.pid, claim(id(5)));
    await pollUntil(() => sessionOf(liar.pane) !== null, "the liar's claim, settling");
    // Settling counts while the file may still catch up.
    expect(sessionOf(other.pane)?.conflict).toBe(true);
    await pollUntil(() => sessionOf(liar.pane) === null, "the refutation", SETTLE_MS * 4);
    expect(table.tagsFor(liar.pane)?.["agent.session"]).toBeUndefined();
    expect(sessionOf(other.pane)).toEqual({ id: id(5), verified: false, conflict: false });
  });

  for (const how of ["resume", "clear"]) {
    test(`a ${how} report the file catches up with inside the window is verified`, async () => {
      const { pane: p, pid } = await claudePane();
      await writeSessionFile(pid, id(6));
      await report(pid, claim(id(6)));
      await pollUntil(() => sessionOf(p)?.verified === true, "the first conversation");
      // The SessionStart hook's report lands before Claude Code rewrites the file (S1).
      await report(pid, { state: "idle", agent: { kind: "claude", session: id(7) } });
      await pollUntil(() => sessionOf(p)?.id === id(7), "the new claim");
      expect(sessionOf(p)?.verified).toBe(false);
      await Bun.sleep(50);
      await writeSessionFile(pid, id(7));
      await pollUntil(() => sessionOf(p)?.verified === true, "the file to catch up", SETTLE_MS * 2);
    });
  }

  test("a report the file never catches up with is refuted only at the window's end", async () => {
    const { pane: p, pid } = await claudePane();
    await writeSessionFile(pid, id(8));
    const at = Date.now();
    await report(pid, claim(id(9)));
    await pollUntil(() => sessionOf(p)?.id === id(9), "the claim");
    await pollUntil(() => sessionOf(p) === null, "the refutation", SETTLE_MS * 4);
    expect(Date.now() - at).toBeGreaterThanOrEqual(SETTLE_MS);
  });

  test("two config dirs whose files both match verify nothing", async () => {
    launches.set("t-two-dirs", id(10));
    const { pane: p, pid } = await claudePane("t-two-dirs");
    await writeSessionFile(pid, id(10), { dir: dirA });
    await writeSessionFile(pid, id(10), { dir: dirB });
    await report(pid, claim(id(10)));
    await pollUntil(() => sessionOf(p) !== null, "the claim");
    // The ledger agrees, but a file exists and cannot say which: no fallback past it.
    await Bun.sleep(100);
    expect(sessionOf(p)?.verified).toBe(false);
  });

  test("two live claimants of one id are a conflict, which an act answers ambiguous", async () => {
    const one = await claudePane();
    const two = await claudePane();
    await report(one.pid, claim(id(11)));
    await report(two.pid, claim(id(11)));
    await pollUntil(() => sessionOf(one.pane)?.conflict === true, "the conflict");
    expect(sessionOf(two.pane)?.conflict).toBe(true);
    expect(await table.atAct(id(11))).toEqual({ ok: false, code: "ambiguous" });
  });

  test("a claim bound through the frame's pane is never verified and never counted", async () => {
    const fallback = boot({ hostNamesPeers: false });
    launches.set("t-fallback", id(12));
    const { pane: p } = await claudePane("t-fallback");
    expect(await report(null, { ...claim(id(12)), pane: p }, fallback.events)).toEqual({ ok: true });
    await pollUntil(() => sessionOf(p, fallback.table) !== null, "the fallback claim");
    await Bun.sleep(100);
    expect(sessionOf(p, fallback.table)).toEqual({ id: id(12), verified: false, conflict: false });
    expect(await fallback.table.atAct(id(12))).toEqual({ ok: false, code: "ended" });
  });

  test("a /clear in a tasked pane demotes the ledger's id at the next act, until the file agrees", async () => {
    launches.set("t-clear", id(13));
    const { pane: p, pid } = await claudePane("t-clear");
    await report(pid, claim(id(13)));
    await pollUntil(() => sessionOf(p)?.verified === true, "the ledger's verification");
    expect(await table.atAct(id(13))).toMatchObject({ ok: true, pane: p, pid });
    // `/clear`: Claude Code writes the file for the new conversation; no report has come yet.
    await writeSessionFile(pid, id(14));
    expect(await table.atAct(id(13))).toEqual({ ok: false, code: "unverified" });
    expect(sessionOf(p)?.verified).toBe(false);
    await pollUntil(() => sessionOf(p) === null, "the ledger's id refuted", SETTLE_MS * 4);
    await report(pid, claim(id(14)));
    await pollUntil(() => sessionOf(p)?.verified === true, "the file's verification of the new id");
    expect(await table.atAct(id(14))).toMatchObject({ ok: true, pane: p, pid });
  });
});

describe("a daemon restart", () => {
  test("relearns a conversation from the next report, and an idle pane's from its own read", async () => {
    const busy = await claudePane();
    const idle = await claudePane();
    await writeSessionFile(busy.pid, id(15));
    await writeSessionFile(idle.pid, id(16), { bridge: "session_01IdleBridge" });
    const restarted = boot();
    expect(restarted.table.process(busy.pane)).toBeNull();
    await report(busy.pid, claim(id(15)), restarted.events);
    await pollUntil(() => sessionOf(busy.pane, restarted.table)?.verified === true, "the report's verification");
    await restarted.table.sweep();
    expect(sessionOf(idle.pane, restarted.table)).toEqual({ id: id(16), verified: true, conflict: false });
    expect(restarted.table.tagsFor(idle.pane)?.["agent.remote"]).toEqual({
      value: "session_01IdleBridge",
      at: expect.any(Number),
      scope: "process",
    });
  });
});

describe("retention", () => {
  test("is kept for a hand-started pane's claude, tasked or not", async () => {
    const { pane: p, pid } = await claudePane();
    await report(pid, { state: "idle", turnEnded: true, agent: { kind: "claude", remote: "session_01Hand" } });
    await pollUntil(() => table.process(p)?.state === "idle", "the state retained");
    expect(table.process(p)?.remote).toBe("session_01Hand");
    expect(table.process(p)?.taskId).toBeNull();
  });

  test("is none for a shell's child with no claude on its chain", async () => {
    const pidFile = join(base, "shell-child.pid");
    const p = await pane(`sleep 600 & echo $! > ${shq(pidFile)}; wait`);
    const pid = await pidIn(pidFile);
    expect(await report(pid, claim(id(17)))).toEqual({ ok: true });
    // A non-event: there is nothing to poll for.
    await Bun.sleep(150);
    expect(table.process(p)).toBeNull();
    expect(table.tagsFor(p)).toBeUndefined();
  });

  test("a claude restarted under the same shell starts with no process tags", async () => {
    const first = join(base, "first.pid");
    const second = join(base, "second.pid");
    const p = await pane(`${underClaude(claude, { pidFile: first })}; ${underClaude(claude, { pidFile: second })}`);
    const firstPid = await pidIn(first);
    await report(firstPid, { state: "busy", agent: { kind: "claude", remote: "session_01First" } });
    await pollUntil(() => table.process(p)?.remote === "session_01First", "the first claude's remote");
    process.kill(firstPid, "SIGKILL");
    const secondPid = await pidIn(second);
    await report(secondPid, { state: "idle" });
    await pollUntil(() => table.process(p)?.pid === secondPid, "the second claude's report");
    expect(table.process(p)?.remote).toBeNull();
    expect(table.tagsFor(p)?.["agent.remote"]).toBeUndefined();
  });

  test("the remoteSession field is agent.remote's fallback", async () => {
    const { pane: p, pid } = await claudePane();
    await report(pid, { state: "busy", remoteSession: "session_01Legacy" });
    await pollUntil(() => table.process(p)?.remote === "session_01Legacy", "the fallback remote");
    await report(pid, { state: "busy", remoteSession: "session_01Legacy", agent: { remote: "session_01New" } });
    await pollUntil(() => table.process(p)?.remote === "session_01New", "agent.remote first");
  });
});

describe("SessionEntry.tags", () => {
  test("ride an app's sessions reply and never a scheduler-sealed one", async () => {
    const { pane: p, pid } = await claudePane();
    await writeSessionFile(pid, id(18));
    await report(pid, claim(id(18)));
    await pollUntil(() => sessionOf(p)?.verified === true, "the claim verified");
    const entry: SessionEntry = { id: p, window: "w", repo: null, path: base };
    const backend: SessionBackend = {
      spawn: () => Promise.reject(new Error("not in this suite")),
      sessions: () => Promise.resolve([entry]),
      doctor: () => Promise.resolve([]),
    };
    const ctx: HandlerContext = {
      backend,
      getRepos: () => [],
      rescan: () => Promise.resolve([]),
      auditSink: () => {},
      tasks: new EndedTasks(),
      conversations: table,
    };
    /** The first entry's `tags` as the wire carries them. */
    const ask = async (from: string): Promise<unknown> => {
      const request: Plain = { id: crypto.randomUUID(), ts: Date.now(), op: "sessions", payload: {} };
      const payload = (await createHandler(ctx)(request, from))?.payload;
      const sessions = isRecord(payload) ? payload["sessions"] : undefined;
      const first: unknown = Array.isArray(sessions) ? sessions[0] : undefined;
      if (!isRecord(first)) throw new Error("no session entry in the reply");
      return first["tags"];
    };
    expect(parseTags(await ask("app"), { scope: "session" })?.["agent.session"]).toEqual({
      value: id(18),
      at: expect.any(Number),
      scope: "conversation",
      verified: true,
    });
    expect(await ask(SCHEDULER_ID)).toBeUndefined();
  });
});

describe("SessionEntry.live", () => {
  test("rides an app's sessions reply as the table holds it, never a scheduler-sealed one", async () => {
    const quiet = await claudePane();
    const { pane: p, pid } = await claudePane();
    const backend: SessionBackend = {
      spawn: () => Promise.reject(new Error("not in this suite")),
      sessions: () =>
        Promise.resolve([
          { id: p, window: "w", repo: null, path: base },
          { id: quiet.pane, window: "q", repo: null, path: base },
        ]),
      doctor: () => Promise.resolve([]),
    };
    const ctx: HandlerContext = {
      backend,
      getRepos: () => [],
      rescan: () => Promise.resolve([]),
      auditSink: () => {},
      tasks: new EndedTasks(),
      conversations: table,
    };
    /** Each entry's `live` as the wire carries it, by pane. */
    const ask = async (from: string): Promise<ReadonlyMap<unknown, unknown>> => {
      const request: Plain = { id: crypto.randomUUID(), ts: Date.now(), op: "sessions", payload: {} };
      const payload = (await createHandler(ctx)(request, from))?.payload;
      const sessions = isRecord(payload) ? payload["sessions"] : undefined;
      if (!Array.isArray(sessions)) throw new Error("no sessions in the reply");
      return new Map(sessions.filter(isRecord).map((entry) => [entry["id"], entry["live"]]));
    };
    const liveOf = async (): Promise<unknown> => (await ask("app")).get(p);

    await report(pid, { state: "needs-input", reason: "permission" });
    await pollUntil(() => table.process(p)?.state === "needs-input", "the needs-input retained");
    const since = table.process(p)?.since;
    expect(await liveOf()).toEqual({ state: "needs-input", since, reason: "permission" });

    await report(pid, { state: "idle", turnEnded: true });
    await pollUntil(() => table.process(p)?.state === "idle", "the idle retained");
    expect(await liveOf()).toEqual({ state: "idle", since: table.process(p)?.since, turnEnded: true });

    await report(pid, { state: "busy" });
    await pollUntil(() => table.process(p)?.state === "busy", "the busy retained");
    expect(await liveOf()).toEqual({ state: "busy", since: table.process(p)?.since });

    // A pane whose claude never sent a frame has no state to show: `live` is left out, never guessed.
    const app = await ask("app");
    expect(app.has(quiet.pane)).toBe(true);
    expect(app.get(quiet.pane)).toBeUndefined();
    const scheduler = await ask(SCHEDULER_ID);
    expect([...scheduler.values()]).toEqual([undefined, undefined]);
  });
});

describe("the owner's label (session-tag)", () => {
  let stores = 0;
  /** A table and ingest over a conversations file of their own. */
  const labelled = (): ReturnType<typeof boot> & { readonly path: string } => {
    const path = join(base, `conversations-${++stores}.json`);
    return { ...boot({ store: path }), path };
  };
  /** A hand-started session whose claim of `session` its own file verifies. */
  const verified = async (
    on: ReturnType<typeof boot>,
    session: string,
  ): Promise<{ readonly pane: string; readonly pid: number }> => {
    const started = await claudePane();
    await writeSessionFile(started.pid, session);
    await report(started.pid, claim(session), on.events);
    await pollUntil(() => sessionOf(started.pane, on.table)?.verified === true, "the claim verified");
    return started;
  };

  test("an app on the relay leg names a verified, untasked conversation; anyone else is refused", async () => {
    const on = labelled();
    const { pane: p } = await verified(on, id(30));
    const lines: string[] = [];
    const ctx: HandlerContext = {
      backend: {
        spawn: () => Promise.reject(new Error("not in this suite")),
        sessions: () => Promise.resolve([]),
        doctor: () => Promise.resolve([]),
      },
      getRepos: () => [],
      rescan: () => Promise.resolve([]),
      auditSink: (line) => void lines.push(line),
      conversations: on.table,
      sessionTag: on.table.label,
    };
    const ask = async (value: string, from: string, origin: "relay" | "local" = "relay"): Promise<unknown> => {
      const payload = { pane: p, session: id(30), key: "label", value };
      const request: Plain = { id: crypto.randomUUID(), ts: Date.now(), op: "session-tag", payload };
      return (await createHandler(ctx, origin)(request, from))?.payload;
    };
    expect(await ask("from the scheduler", SCHEDULER_ID)).toMatchObject({ ok: false, code: "refused" });
    expect(await ask("from the local socket", "app", "local")).toMatchObject({ ok: false, code: "refused" });
    expect(on.table.tagsFor(p)?.["owner.label"]).toBeUndefined();
    expect(await ask("release notes", "app")).toEqual({ ok: true, value: "release notes" });
    expect(on.table.tagsFor(p)?.["owner.label"]).toEqual({
      value: "release notes",
      at: expect.any(Number),
      scope: "conversation",
    });
    expect(await ask("", "app")).toEqual({ ok: true, value: "" });
    expect(on.table.tagsFor(p)?.["owner.label"]).toBeUndefined();
    // No pane, id or label in a line: the key count and the outcome alone.
    expect(lines.filter((line) => line.startsWith("audit session-tag"))).toEqual([
      "audit session-tag origin=relay key-count=0 outcome=refused",
      "audit session-tag origin=local key-count=0 outcome=refused",
      "audit session-tag origin=relay key-count=1 outcome=set",
      "audit session-tag origin=relay key-count=1 outcome=cleared",
    ]);
    for (const line of lines) expect(line).not.toContain("release notes");
  });

  test("a tasked session, another conversation in the pane, an unverified claim, two claimants and a gone pane are refused", async () => {
    const on = labelled();
    launches.set("t-label", id(31));
    const tasked = await claudePane("t-label");
    await report(tasked.pid, claim(id(31)), on.events);
    await pollUntil(() => sessionOf(tasked.pane, on.table)?.verified === true, "the ledger's verification");
    expect(await on.table.label(tasked.pane, id(31), "x")).toEqual({ ok: false, code: "tasked" });

    const { pane: p } = await verified(on, id(32));
    expect(await on.table.label(p, id(33), "x")).toEqual({ ok: false, code: "moved" });

    const unverifiable = await claudePane();
    await report(unverifiable.pid, claim(id(34)), on.events);
    await pollUntil(() => sessionOf(unverifiable.pane, on.table) !== null, "the claim retained");
    expect(await on.table.label(unverifiable.pane, id(34), "x")).toEqual({ ok: false, code: "unverified" });

    const twin = await claudePane();
    await report(twin.pid, claim(id(32)), on.events);
    await pollUntil(() => sessionOf(p, on.table)?.conflict === true, "the conflict");
    expect(await on.table.label(p, id(32), "x")).toEqual({ ok: false, code: "ambiguous" });

    expect(await on.table.label("%999999", id(35), "x")).toEqual({ ok: false, code: "ended" });
    expect(await readFile(on.path, "utf8").catch(() => null)).toBeNull();
  });

  test("a label shows only while its conversation's one claimant is verified", async () => {
    const on = labelled();
    await openSubscriptions(on.path).setLabel(id(36), "kept");
    // The table reads its file at boot: one booted before the write would not see it.
    const fresh = boot({ store: on.path });
    const { pane: p, pid } = await claudePane();
    await report(pid, claim(id(36)), fresh.events);
    await pollUntil(() => sessionOf(p, fresh.table) !== null, "the claim retained");
    // A claimer no file or ledger backs is shown under its own name, never the label.
    expect(fresh.table.tagsFor(p)?.["owner.label"]).toBeUndefined();
    await writeSessionFile(pid, id(36));
    await report(pid, claim(id(36)), fresh.events);
    await pollUntil(() => fresh.table.tagsFor(p)?.["owner.label"]?.value === "kept", "the label once verified");
    const twin = await claudePane();
    await report(twin.pid, claim(id(36)), fresh.events);
    await pollUntil(() => sessionOf(p, fresh.table)?.conflict === true, "the conflict");
    expect(fresh.table.tagsFor(p)?.["owner.label"]).toBeUndefined();
    expect(fresh.table.tagsFor(twin.pane)?.["owner.label"]).toBeUndefined();
  });

  test("a tasked process claiming a labelled id carries no label: its name is its task's", async () => {
    const on = labelled();
    await openSubscriptions(on.path).setLabel(id(40), "scratch");
    const fresh = boot({ store: on.path });
    launches.set("t-resumed", id(40));
    const tasked = await claudePane("t-resumed");
    await report(tasked.pid, claim(id(40)), fresh.events);
    await pollUntil(() => sessionOf(tasked.pane, fresh.table)?.verified === true, "the ledger's verification");
    expect(fresh.table.tagsFor(tasked.pane)?.["agent.session"]?.verified).toBe(true);
    expect(fresh.table.tagsFor(tasked.pane)?.["owner.label"]).toBeUndefined();
  });

  test("a daemon restart keeps the label", async () => {
    const on = labelled();
    const { pane: p } = await verified(on, id(37));
    expect(await on.table.label(p, id(37), "kept across")).toEqual({ ok: true });
    const restarted = boot({ store: on.path });
    // The idle pane's own read verifies it again, with no report.
    await restarted.table.sweep();
    expect(restarted.table.tagsFor(p)?.["owner.label"]?.value).toBe("kept across");
  });
});

describe("the session digest", () => {
  const plan = {
    steps: [
      { text: "Read the spec", status: "done" },
      { text: "Write the parser", status: "active" },
    ],
  };
  const tool = { name: "Bash", class: "shell", summary: "Run the tests", status: "running" };

  /** A handler over this table, with a git that fails: the digest outside a scanned repo never runs one. */
  function sessionDigestCtx(sessions: readonly SessionEntry[]): HandlerContext {
    const backend: SessionBackend = {
      spawn: () => Promise.reject(new Error("not in this suite")),
      sessions: () => Promise.resolve(sessions),
      doctor: () => Promise.resolve([]),
    };
    return {
      backend,
      getRepos: () => [],
      rescan: () => Promise.resolve([]),
      auditSink: () => {},
      tasks: new EndedTasks(),
      conversations: table,
      sessionDigest: createSessionDigests({
        sessions: () => backend.sessions([]),
        repos: () => [],
        sessionDigest: table.sessionDigest,
        sweep: table.sweep,
        background: events.background,
        stackedOn: () => undefined,
        git: () => Promise.reject(new Error("no git outside a repo")),
      }).read,
    };
  }
  const ask = async (
    ctx: HandlerContext,
    op: "sessions" | "session-digest",
    payload: object,
    from: string,
  ): Promise<unknown> => {
    const request: Plain = { id: crypto.randomUUID(), ts: Date.now(), op, payload };
    return (await createHandler(ctx)(request, from))?.payload;
  };
  const planOf = async (ctx: HandlerContext, p: string, from: string): Promise<unknown> => {
    const payload = await ask(ctx, "sessions", {}, from);
    const sessions = isRecord(payload) ? payload["sessions"] : undefined;
    if (!Array.isArray(sessions)) throw new Error("no sessions in the reply");
    return sessions.filter(isRecord).find((entry) => entry["id"] === p)?.["plan"];
  };

  test("a digest-only frame is held: its counts ride an app's sessions, its text the app's session-digest alone", async () => {
    const { pane: p, pid } = await claudePane();
    const ctx = sessionDigestCtx([{ id: p, window: "w", repo: null, path: base }]);
    await report(pid, claim(id(40)));
    await report(pid, { sessionDigest: { plan, tool } });
    await pollUntil(() => (table.sessionDigest(p)?.tool ?? null) !== null, "the digest retained");
    expect(table.process(p)?.plan).toEqual([1, 2]);
    expect(table.process(p)?.state).toBe("busy");

    expect(await planOf(ctx, p, "app")).toEqual([1, 2]);
    expect(await planOf(ctx, p, SCHEDULER_ID)).toBeUndefined();

    const reply = await ask(ctx, "session-digest", { pane: p }, "app");
    expect(reply).toMatchObject({ ok: true, sessionDigest: { agent: "claude", plan, tool } });
    // Outside a scanned repo git never runs, so the reply carries no stat.
    expect(isRecord(reply) && isRecord(reply["sessionDigest"]) && "git" in reply["sessionDigest"]).toBe(false);
    expect(await ask(ctx, "session-digest", { pane: p }, SCHEDULER_ID)).toMatchObject({ ok: false, code: "refused" });
    expect(await ask(ctx, "session-digest", { pane: "%999999" }, "app")).toMatchObject({
      ok: false,
      code: "not_found",
    });

    // Each frame's snapshot replaces the held one whole: a part left out is none, and an empty plan is none.
    await report(pid, { sessionDigest: { plan, tool: { ...tool, status: "ok" } } });
    await pollUntil(() => table.sessionDigest(p)?.tool?.status === "ok", "the tool replaced");
    await report(pid, { sessionDigest: { plan: { steps: [] } } });
    await pollUntil(() => table.sessionDigest(p)?.plan === null, "the plan cleared");
    expect(table.process(p)?.plan).toBeNull();
    expect(table.sessionDigest(p)?.tool).toBeNull();
    expect(await planOf(ctx, p, "app")).toBeUndefined();

    // Cut steps count by kind: 30 open steps cut to 24 are still none done of 30.
    const open = Array.from({ length: 24 }, (_, i) => ({ text: `step ${i}`, status: "pending" }));
    await report(pid, { sessionDigest: { plan: { steps: open, moreOpen: 6 } } });
    await pollUntil(() => table.process(p)?.plan !== null, "the long plan retained");
    expect(table.process(p)?.plan).toEqual([0, 30]);

    // Ended, the process and its digest are gone.
    await report(pid, { state: "ended" });
    await pollUntil(() => table.sessionDigest(p) === null, "the digest dropped at ended");
    expect(await ask(ctx, "session-digest", { pane: p }, "app")).toMatchObject({ ok: false, code: "not_found" });
  });

  test("a digest bound through the frame's pane is dropped, and a pane that never reported has none", async () => {
    const fallback = boot({ hostNamesPeers: false });
    const { pane: p } = await claudePane();
    expect(await report(null, { ...claim(id(41)), pane: p, sessionDigest: { plan, tool } }, fallback.events)).toEqual({
      ok: true,
    });
    await pollUntil(() => sessionOf(p, fallback.table) !== null, "the fallback claim");
    expect(fallback.table.sessionDigest(p)).toMatchObject({ plan: null, tool: null });
    expect(fallback.table.process(p)?.plan).toBeNull();

    const quiet = await claudePane();
    const ctx = sessionDigestCtx([{ id: quiet.pane, window: "q", repo: null, path: base }]);
    expect(await ask(ctx, "session-digest", { pane: quiet.pane }, "app")).toMatchObject({
      ok: false,
      code: "not_found",
    });
  });
});

describe("the live view's events", () => {
  const batchOf = [
    { kind: "turn-start", turn: "t1", seq: 7, at: 1 },
    { kind: "message", role: "user", text: "secret prompt", turn: "t1", part: "final", seq: 8, at: 1 },
  ];

  test("a peer-bound frame's state and events reach the views; a fallback bind's events never do", async () => {
    const seen: [string, unknown[], string][] = [];
    const viewEvents: SessionEventDeps["viewEvents"] = (target, batch, source) =>
      void seen.push([target, [...batch], source]);
    const bound = boot({ viewEvents });
    const { pane: viewed, pid } = await claudePane();
    expect(await report(pid, { state: "busy", events: batchOf }, bound.events)).toEqual({ ok: true });
    expect(seen).toEqual([
      [viewed, [{ kind: "state", state: "busy" }], "daemon"],
      [viewed, batchOf, "frame"],
    ]);

    seen.length = 0;
    const fallback = boot({ hostNamesPeers: false, viewEvents });
    expect(
      await report(
        null,
        { state: "idle", turnEnded: true, asks: true, pane: viewed, events: batchOf },
        fallback.events,
      ),
    ).toEqual({ ok: true });
    expect(seen).toEqual([[viewed, [{ kind: "state", state: "idle", asks: true }], "daemon"]]);

    // A task report is no state a view shows.
    seen.length = 0;
    await report(pid, { state: "done" }, bound.events);
    expect(seen).toEqual([]);
  });

  test("a frame from a process in the pane with no claude on its chain shows its state, never its events", async () => {
    const seen: [string, unknown[], string][] = [];
    const viewEvents: SessionEventDeps["viewEvents"] = (target, batch, source) =>
      void seen.push([target, [...batch], source]);
    const bound = boot({ viewEvents });
    const pidFile = join(base, "view-shell-child.pid");
    const shell = await pane(`sleep 600 & echo $! > ${shq(pidFile)}; wait`);
    const pid = await pidIn(pidFile);
    expect(await report(pid, { state: "busy", events: batchOf }, bound.events)).toEqual({ ok: true });
    // Published before the reply, so the reply is the signal.
    expect(seen).toEqual([[shell, [{ kind: "state", state: "busy" }], "daemon"]]);
  });
});
