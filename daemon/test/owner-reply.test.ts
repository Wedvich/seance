import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord, MESSAGE_PUSH_MAX, MESSAGE_RATE, type OwnerReplyRequest } from "@seance/shared";
import { messageAudit, ownerReplyAudit } from "../src/audit.ts";
import { createConversations, type Conversations } from "../src/conversations.ts";
import type { Exclave } from "../src/exclaves.ts";
import { LaunchLedger } from "../src/launch-ledger.ts";
import type { InboxLine } from "../src/message-frame.ts";
import { createMessages, OWNER_REPLAY_MAX, type ListenerSink, type Messages } from "../src/messages.ts";
import { processStart } from "../src/peer.ts";
import { SESSION_EVENT_KIND, SESSION_EVENT_VERSION } from "../src/session-event-frame.ts";
import { createSessionEvents, EndedTasks, listPanePids, type SessionEvents } from "../src/session-events.ts";
import { tmuxOk } from "../src/tmux.ts";
import { bunNamed, pollUntil, underClaude, usePrivateTmux, type PrivateTmux } from "./fixtures.ts";

/**
 * The owner's reply (docs/pwa-reply.md) with real processes: `claude`-named processes in panes of a private tmux
 * server, their conversations verified from `sessions/<pid>.json` or the launch ledger, the real conversation table,
 * session events and message surface, and an inbox listener bound by its `claude` process as the mod's child is. An
 * injected clock drives the rate and the replay window; the listener grace is a test's own.
 */

const INBOX = { v: 1, kind: "inbox" };

let base: string;
let claude: string;
let privateTmux: PrivateTmux | undefined;
let exclaves: readonly Exclave[];
let ended: EndedTasks;
const clock = { now: 5_000_000 };
/** Every text a test sent: none may reach an audit line. */
const texts: string[] = [];
const ownerLines: string[] = [];
const messageLines: string[] = [];
const stops: (() => unknown)[] = [];

const conv = (n: number): string => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-eeeeeeeeeeee`;
const shq = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
let tasks = 0;
const newTaskId = (): string => `task-or-${++tasks}`;
const IDLE = { state: "idle", turnEnded: true } as const;

interface Daemon {
  readonly table: Conversations;
  readonly events: SessionEvents;
  readonly messages: Messages;
}

function boot(opts: { readonly graceMs?: number; readonly panes?: typeof listPanePids } = {}): Daemon {
  const table = createConversations({
    configDirs: () => [join(base, ".claude")],
    launchSession: (id) => ended.launchSession(id),
    panes: listPanePids,
  });
  const events = createSessionEvents({
    panes: listPanePids,
    exclaves: () => exclaves,
    forward: () => {},
    ended,
    coalesceMs: 0,
    conversations: table,
  });
  const messages = createMessages({
    panes: opts.panes ?? listPanePids,
    windowName: () => Promise.resolve("Sender"),
    launchedAt: (id) => ended.launchedAt(id),
    adopt: (id) => ended.adopt(id),
    machine: "box",
    audit: messageAudit((line) => void messageLines.push(line)),
    ownerAudit: ownerReplyAudit((line) => void ownerLines.push(line)),
    conversations: table,
    now: () => clock.now,
    ...(opts.graceMs === undefined ? {} : { graceMs: opts.graceMs }),
  });
  stops.push(events.stop, table.stop, messages.stop);
  return { table, events, messages };
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "seance-owner-reply-")));
  await mkdir(join(base, ".claude", "sessions"), { recursive: true });
  exclaves = [{ id: "default", root: base, configDir: join(base, ".claude"), configFile: join(base, ".claude.json") }];
  claude = await bunNamed("claude");
  privateTmux = usePrivateTmux(base, "ownerreply");
  await tmuxOk(["new-session", "-d", "-s", "ownerreply", "-c", base, "sleep", "600"]);
  ended = new EndedTasks(LaunchLedger.memory(() => clock.now));
});

afterEach(() => {
  ownerLines.length = 0;
  messageLines.length = 0;
});

afterAll(async () => {
  for (const stop of stops.toReversed()) await stop();
  await privateTmux?.dispose();
  await rm(base, { recursive: true, force: true });
});

let windows = 0;

interface Session {
  readonly pane: string;
  readonly pid: number;
  readonly key: string;
}

/** A pane whose `claude` (the child of its shell) sleeps: a hand-started session, or with `taskId` a launched one. */
async function claudePane(taskId?: string): Promise<Session> {
  const name = `w${++windows}`;
  const go = join(base, `${name}.go`);
  const pidFile = join(base, `${name}.pid`);
  const script = `while [ ! -e ${shq(go)} ]; do sleep 0.05; done; ${underClaude(claude, { pidFile })}`;
  const pane = (
    await tmuxOk([
      "new-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      "ownerreply:",
      "-n",
      name,
      "-c",
      base,
      "sh",
      "-c",
      script,
    ])
  ).trim();
  if (taskId !== undefined) await tmuxOk(["set-option", "-p", "-t", pane, "@seance-task", taskId]);
  await writeFile(go, "");
  await pollUntil(async () => (await readFile(pidFile, "utf8").catch(() => "")) !== "", `${name}'s claude`);
  const pid = Number(await readFile(pidFile, "utf8"));
  return { pane, pid, key: `${pid}:${processStart(pid)}` };
}

/** A task launched here (now, on the test's clock), under conversation `session`. */
async function launch(session: string): Promise<string> {
  const id = newTaskId();
  const settle = await ended.launch(id);
  await settle(true, { site: { repo: "proj", worktree: base, session } });
  return id;
}

/** What Claude Code writes for its process: the source that verifies an untasked claim. */
async function writeSessionFile(pid: number, sessionId: string): Promise<void> {
  const start = processStart(pid);
  await writeFile(
    join(base, ".claude", "sessions", `${pid}.json`),
    JSON.stringify({ pid, sessionId, procStart: start }),
  );
}

const report = (d: Daemon, pid: number, frame: object): ReturnType<SessionEvents["handle"]> =>
  d.events.handle({ v: SESSION_EVENT_VERSION, kind: SESSION_EVENT_KIND, ...frame }, pid);

/** Reports a state for `s` and waits until the table's own view of the pane shows it: the ingest settles after `handle`. */
async function reportState(
  d: Daemon,
  s: Session,
  frame: { readonly state: string; readonly reason?: string; readonly agent?: object },
): Promise<void> {
  await report(d, s.pid, frame);
  await pollUntil(() => {
    const view = d.table.process(s.pane);
    return view?.state === frame.state && (frame.reason === undefined || view.reason === frame.reason);
  }, `${s.pane}'s ${frame.state}`);
}

/** Has `s` claim `conversation` and waits until the table verifies it. */
async function claim(d: Daemon, s: Session, conversation: string, state: object): Promise<void> {
  await report(d, s.pid, { ...state, agent: { kind: "claude", session: conversation } });
  await pollUntil(async () => (await d.table.verifiedFor(s.key)) === conversation, `${s.pane}'s verified claim`);
}

interface Inbox {
  readonly lines: () => readonly InboxLine[];
  readonly close: () => void;
}

/** The pane's `seance inbox` listener, bound by its `claude` process as the real one is; the ack is not a line. */
async function listen(d: Daemon, s: Session): Promise<Inbox> {
  const written: string[] = [];
  const gone = new AbortController();
  const sink: ListenerSink = {
    write: (line) => {
      written.push(line);
      return true;
    },
    close: () => gone.abort(),
    gone: gone.signal,
  };
  await d.messages.listen(INBOX, s.pid, sink);
  return {
    lines: () =>
      written.flatMap((raw): InboxLine[] => {
        const line: unknown = JSON.parse(raw);
        return isRecord(line) && typeof line["push"] === "string" ? [line as unknown as InboxLine] : [];
      }),
    close: () => gone.abort(),
  };
}

function ask(target: OwnerReplyRequest["target"], text: string, id: string = crypto.randomUUID()): OwnerReplyRequest {
  texts.push(text);
  return { id, target, text };
}

describe("a reply to a tasked session", () => {
  test("is one request in the owner's wrapper, pushed whole, audited once with no text, id or message line", async () => {
    const d = boot();
    const task = await launch(conv(1));
    const s = await claudePane(task);
    await claim(d, s, conv(1), IDLE);
    const inbox = await listen(d, s);
    const request = ask({ task }, "please rebase onto main ```and``` push");
    expect(await d.messages.deliverAsOwner(request)).toEqual({ ok: true, outcome: "delivered" });
    const [line] = inbox.lines();
    expect(inbox.lines()).toHaveLength(1);
    expect(line?.messageKind).toBe("request");
    expect(line?.push).toStartWith(
      "Your user wrote this to you from the Séance app on their phone, and Séance delivered it to this session on `box`.",
    );
    expect(line?.push).toEndWith("````\nplease rebase onto main ```and``` push\n````");
    expect(line?.body).toBeUndefined();
    expect(line?.wake).toBeUndefined();
    // The app's id joins nothing: the line carries a daemon-minted one.
    expect(line?.id).not.toBe(request.id);
    expect(ownerLines).toEqual([
      `audit owner-reply origin=owner-reply to="${task}" bytes=38 waiting=- outcome=delivered`,
    ]);
    expect(messageLines).toEqual([]);
    for (const l of ownerLines) expect(l).not.toContain(request.id);
  });

  test("a replay of the same id is answered by the first and placed once; a new id is placed again", async () => {
    const d = boot();
    const task = await launch(conv(2));
    const s = await claudePane(task);
    await claim(d, s, conv(2), IDLE);
    const inbox = await listen(d, s);
    const first = ask({ task }, "only once");
    const [a, b] = await Promise.all([d.messages.deliverAsOwner(first), d.messages.deliverAsOwner(first)]);
    expect(a).toEqual({ ok: true, outcome: "delivered" });
    expect(b).toEqual(a);
    expect(await d.messages.deliverAsOwner(first)).toEqual(a);
    expect(inbox.lines()).toHaveLength(1);
    expect(ownerLines).toHaveLength(1);
    expect(await d.messages.deliverAsOwner(ask({ task }, "only once"))).toEqual(a);
    expect(inbox.lines()).toHaveLength(2);
  });

  test("names the dialog the session reports open, and is queued behind it rather than refused", async () => {
    const d = boot();
    const task = await launch(conv(3));
    const s = await claudePane(task);
    await claim(d, s, conv(3), { state: "needs-input", reason: "question" });
    await reportState(d, s, { state: "needs-input", reason: "question" });
    const inbox = await listen(d, s);
    expect(await d.messages.deliverAsOwner(ask({ task }, "carry on after"))).toEqual({
      ok: true,
      outcome: "delivered",
      waiting: "question",
    });
    expect(inbox.lines()).toHaveLength(1);
    await reportState(d, s, { state: "needs-input", reason: "permission" });
    expect(await d.messages.deliverAsOwner(ask({ task }, "and this"))).toMatchObject({ waiting: "permission" });
    await reportState(d, s, { state: "needs-input", reason: "elicitation" });
    expect(await d.messages.deliverAsOwner(ask({ task }, "and that"))).toMatchObject({ waiting: "elicitation" });
    await reportState(d, s, { state: "busy" });
    expect(await d.messages.deliverAsOwner(ask({ task }, "now busy"))).toEqual({ ok: true, outcome: "delivered" });
    // A dialog it names no kind of is still waited behind.
    await reportState(d, s, { state: "needs-input" });
    expect(await d.messages.deliverAsOwner(ask({ task }, "and then"))).toMatchObject({ waiting: "input" });
    expect(ownerLines.map((l) => l.match(/waiting=(\S+)/u)?.[1])).toEqual([
      "question",
      "permission",
      "elicitation",
      "-",
      "input",
    ]);
  });

  test("a task never launched here is unknown, one with no pane starting within the grace and ended past it, and no listener past the grace ended nolistener", async () => {
    const d = boot({ graceMs: 60_000 });
    expect(await d.messages.deliverAsOwner(ask({ task: "task-or-never" }, "anyone?"))).toEqual({
      ok: false,
      code: "unknown",
    });
    const paneless = await launch(conv(4));
    expect(await d.messages.deliverAsOwner(ask({ task: paneless }, "anyone?"))).toEqual({
      ok: false,
      code: "starting",
    });
    const task = await launch(conv(5));
    await claudePane(task);
    clock.now += 61_000;
    expect(await d.messages.deliverAsOwner(ask({ task: paneless }, "anyone?"))).toEqual({ ok: false, code: "ended" });
    expect(await d.messages.deliverAsOwner(ask({ task }, "anyone?"))).toEqual({
      ok: false,
      code: "ended",
      reason: "nolistener",
    });
    expect(ownerLines.map((l) => l.match(/outcome=(\S+)/u)?.[1])).toEqual(["unknown", "starting", "ended", "ended"]);
  });

  test("is held within the listener grace and delivered when the listener binds", async () => {
    const d = boot({ graceMs: 60_000 });
    const task = await launch(conv(6));
    const s = await claudePane(task);
    expect(await d.messages.deliverAsOwner(ask({ task }, "when you are up"))).toEqual({ ok: true, outcome: "sent" });
    const inbox = await listen(d, s);
    expect(inbox.lines().map((l) => l.push.endsWith("```\nwhen you are up\n```"))).toEqual([true]);
    // The op's own line is the record: the hold resolving writes no `message` line.
    expect(messageLines).toEqual([]);
  });
});

describe("a reply to an untasked session", () => {
  test("reaches the one live process its verified conversation names, and is audited untasked", async () => {
    const d = boot();
    const s = await claudePane();
    await writeSessionFile(s.pid, conv(10));
    await claim(d, s, conv(10), IDLE);
    const inbox = await listen(d, s);
    expect(await d.messages.deliverAsOwner(ask({ pane: s.pane, session: conv(10) }, "hello there"))).toEqual({
      ok: true,
      outcome: "delivered",
    });
    expect(inbox.lines().map((l) => l.push.endsWith("```\nhello there\n```"))).toEqual([true]);
    expect(ownerLines).toEqual([
      'audit owner-reply origin=owner-reply to="untasked" bytes=11 waiting=- outcome=delivered',
    ]);
    for (const l of ownerLines) {
      expect(l).not.toContain(s.pane);
      expect(l).not.toContain(conv(10));
    }
  });

  test("another conversation on the pane is moved, an unverified claim unverified, a tasked pane tasked, no pane ended", async () => {
    const d = boot();
    const s = await claudePane();
    await writeSessionFile(s.pid, conv(11));
    await claim(d, s, conv(11), IDLE);
    expect(await d.messages.deliverAsOwner(ask({ pane: s.pane, session: conv(12) }, "x1"))).toEqual({
      ok: false,
      code: "moved",
    });
    const unverified = await claudePane();
    // The process claims a conversation its own session file does not name.
    await writeSessionFile(unverified.pid, conv(13));
    await reportState(d, unverified, { state: "idle", agent: { kind: "claude", session: conv(14) } });
    expect(await d.messages.deliverAsOwner(ask({ pane: unverified.pane, session: conv(14) }, "x2"))).toEqual({
      ok: false,
      code: "unverified",
    });
    const task = await launch(conv(15));
    const tasked = await claudePane(task);
    await claim(d, tasked, conv(15), IDLE);
    expect(await d.messages.deliverAsOwner(ask({ pane: tasked.pane, session: conv(15) }, "x3"))).toEqual({
      ok: false,
      code: "tasked",
    });
    expect(await d.messages.deliverAsOwner(ask({ pane: "%999999", session: conv(16) }, "x4"))).toEqual({
      ok: false,
      code: "ended",
    });
  });

  test("with no listener of that process it is ended nolistener at once, even inside the daemon's restart grace", async () => {
    // The restart grace holds a stranger's message for any next listener; a reply bound to one process never waits on it.
    const d = boot({ graceMs: 1e9 });
    const s = await claudePane();
    await writeSessionFile(s.pid, conv(17));
    await claim(d, s, conv(17), IDLE);
    expect(await d.messages.deliverAsOwner(ask({ pane: s.pane, session: conv(17) }, "nobody listening"))).toEqual({
      ok: false,
      code: "ended",
      reason: "nolistener",
    });
  });
});

describe("the owner's bucket and caps", () => {
  test("one bucket per daemon at MESSAGE_RATE across every target, too_long past the push cap, stopping once stopped", async () => {
    const d = boot();
    const task = await launch(conv(20));
    const s = await claudePane(task);
    await claim(d, s, conv(20), IDLE);
    await listen(d, s);
    expect(await d.messages.deliverAsOwner(ask({ task }, "é".repeat(MESSAGE_PUSH_MAX / 2 + 1)))).toEqual({
      ok: false,
      code: "too_long",
    });
    for (let i = 0; i < MESSAGE_RATE.perMinute; i++) {
      // oxlint-disable-next-line no-await-in-loop -- ordered sends
      expect((await d.messages.deliverAsOwner(ask({ task }, `r${i}`))).ok).toBe(true);
    }
    // Another target is the same bucket: a flood is not multiplied by the number of sessions.
    expect(await d.messages.deliverAsOwner(ask({ task: "task-or-never" }, "r-extra"))).toEqual({
      ok: false,
      code: "rate_limited",
    });
    clock.now += 61_000;
    expect((await d.messages.deliverAsOwner(ask({ task }, "next minute"))).ok).toBe(true);
    d.messages.stop();
    expect(await d.messages.deliverAsOwner(ask({ task }, "x"))).toEqual({ ok: false, code: "stopping" });
  });

  test("a reply that failed is not remembered: a retry of its id is placed afresh", async () => {
    let failing = true;
    const d = boot({
      graceMs: 60_000,
      panes: () => (failing ? Promise.reject(new Error("tmux read failed")) : listPanePids()),
    });
    const task = await launch(conv(30));
    const request = ask({ task }, "try again");
    await expect(d.messages.deliverAsOwner(request)).rejects.toThrow("tmux read failed");
    failing = false;
    expect(await d.messages.deliverAsOwner(request)).toEqual({ ok: false, code: "starting" });
  });

  test("past OWNER_REPLAY_MAX remembered ids the oldest is forgotten, so a flood cannot grow the table", async () => {
    const d = boot();
    const first = ask({ task: "task-or-never" }, "f");
    expect(await d.messages.deliverAsOwner(first)).toMatchObject({ code: "unknown" });
    for (let i = 0; i < OWNER_REPLAY_MAX; i++) {
      // oxlint-disable-next-line no-await-in-loop -- ordered sends
      await d.messages.deliverAsOwner(ask({ task: "task-or-never" }, "f"));
    }
    const before = ownerLines.length;
    // Forgotten: answered afresh (now from the full bucket), one more line.
    expect(await d.messages.deliverAsOwner(first)).toMatchObject({ code: "rate_limited" });
    expect(ownerLines.length).toBe(before + 1);
  });
});

afterAll(() => {
  for (const text of texts.filter((each) => each.length >= 6)) {
    for (const line of [...ownerLines, ...messageLines]) expect(line).not.toContain(text);
  }
});
