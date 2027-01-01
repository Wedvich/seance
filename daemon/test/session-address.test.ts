import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITIES, isRecord, MESSAGE_RATE, type MessageReceiptRequest } from "@seance/shared";
import { messageAudit } from "../src/audit.ts";
import { createConversations, type Conversations } from "../src/conversations.ts";
import { LaunchLedger } from "../src/launch-ledger.ts";
import { createMessageRouter } from "../src/leader-messages.ts";
import type { InboxLine, MessageReply } from "../src/message-frame.ts";
import { createMessages, type ListenerSink, type Messages } from "../src/messages.ts";
import { processStart } from "../src/peer.ts";
import { SESSION_EVENT_KIND, SESSION_EVENT_VERSION } from "../src/session-event-frame.ts";
import { createSessionEvents, EndedTasks, listPanePids, type SessionEvents } from "../src/session-events.ts";
import { tmuxOk } from "../src/tmux.ts";
import { machine } from "./fake-app-relay.ts";
import {
  bunNamed,
  pollUntil,
  underClaude,
  usePrivateTmux,
  writeAgentSessionFile,
  type PrivateTmux,
} from "./fixtures.ts";

/**
 * A message to a session by its own id (DESIGN.md, "Session messages", "By the session's own id") with real processes:
 * `claude`-named processes in panes of a private tmux server, the `sessions/<pid>.json` Claude Code writes for each, the
 * real conversation table and message surface, and listeners bound by their `claude` process. What Claude Code does to
 * the two ids (`/clear` moves the conversation and keeps the bridge, a restart with `--resume` the reverse, a Remote
 * Control disconnect drops the bridge) is written to those files as it was measured (docs/tags.md, "Spikes").
 */

let base: string;
let claude: string;
let privateTmux: PrivateTmux | undefined;
let ended: EndedTasks;
const clock = { now: 5_000_000 };
const audits: string[] = [];
const stops: (() => unknown)[] = [];

const conv = (n: number): string => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-eeeeeeeeeeee`;
const bridge = (n: number): string => `session_01${String(n).padStart(22, "a")}`;
const shq = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

interface Daemon {
  readonly configDir: string;
  readonly table: Conversations;
  readonly events: SessionEvents;
  readonly messages: Messages;
}

/** A daemon whose sessions' files are under `configDir`: two of them are two machines, each seeing only its own files. */
function boot(name = "box", route?: Parameters<typeof createMessages>[0]["route"]): Daemon {
  const configDir = join(base, `.claude-${name}`);
  const table = createConversations({
    configDirs: () => [configDir],
    launchSession: (id) => ended.launchSession(id),
    panes: listPanePids,
  });
  const events = createSessionEvents({
    panes: listPanePids,
    exclaves: () => [{ id: "default", root: base, configDir, configFile: join(base, ".claude.json") }],
    forward: () => {},
    ended,
    coalesceMs: 0,
    conversations: table,
  });
  const messages = createMessages({
    panes: listPanePids,
    windowName: (pane) => Promise.resolve(names.get(pane) ?? null),
    launchedAt: (id) => ended.launchedAt(id),
    adopt: (id) => ended.adopt(id),
    machine: name,
    deviceId: `d-${name}`,
    audit: messageAudit((line) => void audits.push(line)),
    conversations: table,
    now: () => clock.now,
    // No receipt comes unless a test sends one, so a routed send is answered at once.
    receiptWaitMs: 0,
    ...(route === undefined ? {} : { route }),
  });
  stops.push(events.stop, table.stop, messages.stop);
  return { configDir, table, events, messages };
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "seance-session-address-")));
  claude = await bunNamed("claude");
  privateTmux = usePrivateTmux(base, "sessionaddress");
  await tmuxOk(["new-session", "-d", "-s", "sessionaddress", "-c", base, "sleep", "600"]);
  ended = new EndedTasks(LaunchLedger.memory(() => clock.now));
});

afterEach(() => {
  // Neither id, of any session a test made, may reach an audit line.
  for (const line of audits) expect(line).not.toMatch(/aaaa-4bbb-8ccc|session_01/u);
  audits.length = 0;
});

afterAll(async () => {
  for (const stop of stops.toReversed()) await stop();
  await privateTmux?.dispose();
  await rm(base, { recursive: true, force: true });
});

const names = new Map<string, string>();
let windows = 0;

interface Session {
  readonly pane: string;
  readonly pid: number;
  readonly name: string;
}

/** A pane whose `claude` (the child of its shell) sleeps: a hand-started session, or with `taskId` a launched one. */
async function claudePane(taskId?: string): Promise<Session> {
  const name = `w${++windows}`;
  const go = join(base, `${name}.go`);
  const pidFile = join(base, `${name}.pid`);
  const script = `while [ ! -e ${shq(go)} ]; do sleep 0.05; done; ${underClaude(claude, { pidFile })}; exec sleep 600`;
  const args = ["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "sessionaddress:", "-n", name, "-c", base];
  const pane = (await tmuxOk([...args, "sh", "-c", script])).trim();
  names.set(pane, name);
  if (taskId !== undefined) await tmuxOk(["set-option", "-p", "-t", pane, "@seance-task", taskId]);
  await writeFile(go, "");
  await pollUntil(async () => (await readFile(pidFile, "utf8").catch(() => "")) !== "", `${name}'s claude`);
  return { pane, pid: Number(await readFile(pidFile, "utf8")), name };
}

/** What Claude Code's own file says of `s` from now on; no bridge is Remote Control off. */
const file = (d: Daemon, s: Session, conversation: string, remote?: string): Promise<void> =>
  writeAgentSessionFile(d.configDir, s.pid, conversation, remote === undefined ? {} : { bridgeSessionId: remote });

/** `s` reports its ids, as the mod does at each turn, and the table has settled what it makes of them. */
async function report(d: Daemon, s: Session, conversation: string, remote?: string): Promise<void> {
  const agent = { kind: "claude", session: conversation, ...(remote === undefined ? {} : { remote }) };
  await d.events.handle({ v: SESSION_EVENT_VERSION, kind: SESSION_EVENT_KIND, state: "idle", agent }, s.pid);
  await pollUntil(() => d.table.process(s.pane)?.session?.id === conversation, `${s.name}'s claim`);
}

/** A hand-started session known to the daemon under both ids. */
async function session(d: Daemon, conversation: string, remote: string, taskId?: string): Promise<Session> {
  const s = await claudePane(taskId);
  await file(d, s, conversation, remote);
  await report(d, s, conversation, remote);
  return s;
}

interface Inbox {
  readonly lines: () => readonly InboxLine[];
  readonly close: () => void;
}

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
  await d.messages.listen({ v: 1, kind: "inbox" }, s.pid, sink);
  return {
    lines: () =>
      written.flatMap((raw): InboxLine[] => {
        const line: unknown = JSON.parse(raw);
        return isRecord(line) && typeof line["push"] === "string" ? [line as unknown as InboxLine] : [];
      }),
    close: () => gone.abort(),
  };
}

const TEXT = "an incident needs handing over";
const send = (d: Daemon, from: Session, toSession: string, extra: object = {}): Promise<MessageReply> =>
  d.messages.send({ v: 1, kind: "message", toSession, messageKind: "question", text: TEXT, ...extra }, from.pid);

const DELIVERED = { ok: true, outcome: "delivered" } as const;
/** The messages themselves among a pane's lines, without the receipts' notes. */
const messagesIn = (inbox: Inbox): number => inbox.lines().filter((line) => line.push.includes(TEXT)).length;

describe("a session on this machine", () => {
  test("is reached by its conversation id and by its link's id, tasked or not, and can answer", async () => {
    const d = boot();
    const sender = await session(d, conv(1), bridge(1));
    const asked = await listen(d, sender);
    const task = "task-sa-1";
    const settle = await ended.launch(task);
    await settle(true, { site: { repo: "proj", worktree: base, session: conv(3) } });
    for (const [n, taskId] of [
      [2, undefined],
      [3, task],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one session at a time
      const target = await session(d, conv(n), bridge(n), taskId);
      // oxlint-disable-next-line no-await-in-loop -- as above
      const inbox = await listen(d, target);
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect(await send(d, sender, conv(n))).toMatchObject(DELIVERED);
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect(await send(d, sender, bridge(n))).toMatchObject(DELIVERED);
      expect(inbox.lines()).toHaveLength(2);
      const [first] = inbox.lines();
      expect(first?.push).toContain(`an untasked session "${sender.name}" on \`box\`, message \`${first?.id}\``);
      expect(first?.push).toContain(TEXT);

      const before = asked.lines().length;
      const answer = { v: 1, kind: "message", messageKind: "note", text: "taken", inReplyTo: first?.id };
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect(await d.messages.send(answer, target.pid)).toMatchObject(DELIVERED);
      expect(asked.lines()).toHaveLength(before + 1);
      expect(asked.lines().at(-1)?.wake).toBe(true);
    }
    expect(audits[0]).toBe(
      `audit message origin=message dir=out from=untasked to="session" kind=question bytes=${TEXT.length} outcome=delivered`,
    );
  });

  test("a task sending names itself by its id, title and machine", async () => {
    const d = boot();
    const task = "task-sa-2";
    const settle = await ended.launch(task);
    await settle(true, { site: { repo: "proj", worktree: base, session: conv(5) } });
    const sender = await session(d, conv(5), bridge(5), task);
    const target = await session(d, conv(6), bridge(6));
    const inbox = await listen(d, target);
    expect(await send(d, sender, conv(6))).toMatchObject(DELIVERED);
    expect(inbox.lines()[0]?.push).toContain(`task \`${task}\`, "${sender.name}", on \`box\``);
  });

  test("after /clear the old conversation id is refused, reported or not, and the link still reaches the session", async () => {
    const d = boot();
    const sender = await session(d, conv(10), bridge(10));
    const target = await session(d, conv(11), bridge(11));
    const inbox = await listen(d, target);
    // The file has moved and no report has come yet: the read at the act is what refuses.
    await file(d, target, conv(12), bridge(11));
    expect(await send(d, sender, conv(11))).toEqual({ ok: false, code: "unverified" });
    await report(d, target, conv(12), bridge(11));
    expect(await send(d, sender, conv(11))).toEqual({ ok: false, code: "ended" });
    expect(inbox.lines()).toEqual([]);
    expect(await send(d, sender, conv(12))).toMatchObject(DELIVERED);
    expect(await send(d, sender, bridge(11))).toMatchObject(DELIVERED);
  });

  test("after a restart with --resume the old link is refused and the conversation id reaches the new process", async () => {
    const d = boot();
    const sender = await session(d, conv(20), bridge(20));
    const first = await session(d, conv(21), bridge(21));
    const start = processStart(first.pid);
    process.kill(first.pid, "SIGKILL");
    await pollUntil(() => processStart(first.pid) !== start, "the first claude to be gone");
    // Its file stays behind a SIGKILL: only the process it names is what makes it stale.
    const second = await session(d, conv(21), bridge(22));
    const inbox = await listen(d, second);
    expect(await send(d, sender, bridge(21))).toEqual({ ok: false, code: "ended" });
    expect(await send(d, sender, conv(21))).toMatchObject(DELIVERED);
    expect(inbox.lines()).toHaveLength(1);
  });

  test("a session disconnected from Remote Control is no longer reached by its link", async () => {
    const d = boot();
    const sender = await session(d, conv(30), bridge(30));
    const target = await session(d, conv(31), bridge(31));
    const inbox = await listen(d, target);
    await file(d, target, conv(31));
    expect(await send(d, sender, bridge(31))).toEqual({ ok: false, code: "unverified" });
    expect(inbox.lines()).toEqual([]);
  });

  test("an id two live sessions hold is refused, and one a session only inherited is not its own", async () => {
    const d = boot();
    const sender = await session(d, conv(40), bridge(40));
    const one = await session(d, conv(41), bridge(41));
    const two = await session(d, conv(41), bridge(41));
    const inboxes = [await listen(d, one), await listen(d, two)];
    expect(await send(d, sender, conv(41))).toEqual({ ok: false, code: "ambiguous" });
    expect(await send(d, sender, bridge(41))).toEqual({ ok: false, code: "ambiguous" });
    // `two` still reports the id it inherited, but its own file names another: only `one` holds it.
    await file(d, two, conv(42), bridge(42));
    await report(d, two, conv(42), bridge(41));
    expect(await send(d, sender, bridge(41))).toMatchObject(DELIVERED);
    expect(inboxes.map((inbox) => inbox.lines().length)).toEqual([1, 0]);
  });

  test("is never held for: with no listener connected now nothing is kept for the next one", async () => {
    const d = boot();
    const sender = await session(d, conv(50), bridge(50));
    const target = await session(d, conv(51), bridge(51));
    (await listen(d, target)).close();
    // Within the listener grace, where a message by task id would wait for the reconnect.
    expect(await send(d, sender, conv(51))).toEqual({ ok: false, code: "ended", reason: "nolistener" });
    const back = await listen(d, target);
    expect(back.lines()).toEqual([]);
    expect(await send(d, sender, conv(51))).toMatchObject(DELIVERED);
  });

  test("counts against the sender's one rate limit, and a part of an id is no address", async () => {
    const d = boot();
    const sender = await session(d, conv(60), bridge(60));
    for (const part of [conv(60).slice(0, 13), bridge(60).slice(0, 7), sender.pane, sender.name]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal at a time
      expect(await send(d, sender, part)).toEqual({ ok: false, code: "invalid" });
    }
    for (let i = 0; i < MESSAGE_RATE.perMinute; i++) {
      // oxlint-disable-next-line no-await-in-loop -- sends in order
      expect(await send(d, sender, conv(61))).toEqual({ ok: false, code: "ended" });
    }
    expect(await send(d, sender, conv(61))).toEqual({ ok: false, code: "rate_limited" });
  });
});

describe("a session on another machine", () => {
  test("is reached through the leader by both ids and answers back; a stale id is refused there", async () => {
    const capabilities = [
      CAPABILITIES.messages,
      CAPABILITIES.messageRoute,
      CAPABILITIES.messageReply,
      CAPABILITIES.messageSession,
    ];
    const receipts: MessageReceiptRequest[] = [];
    const daemons = new Map<string, Daemon>();
    const at = (deviceId: string): Messages => {
      const found = daemons.get(deviceId);
      if (found === undefined) throw new Error(`no daemon ${deviceId}`);
      return found.messages;
    };
    const router = createMessageRouter({
      resolve: () => ({ kind: "unknown" }),
      sentFrom: () => "here",
      machines: () => ["thad", "wsl"].map((name) => machine({ deviceId: `d-${name}`, name, capabilities })),
      selfDeviceId: "d-leader",
      deliver: (deviceId, request) => at(deviceId).deliverRouted(request),
      receipt: (deviceId, request) => {
        receipts.push(request);
        return at(deviceId).receipt(request);
      },
      warn: () => {},
    });
    for (const name of ["thad", "wsl"]) {
      daemons.set(
        `d-${name}`,
        boot(name, (message) => Promise.resolve(router.onSessionMessage(message, `d-${name}`))),
      );
    }
    const thad = daemons.get("d-thad");
    const wsl = daemons.get("d-wsl");
    if (thad === undefined || wsl === undefined) throw new Error("no daemons");
    const sender = await session(thad, conv(70), bridge(70));
    const asked = await listen(thad, sender);
    const target = await session(wsl, conv(71), bridge(71));
    const inbox = await listen(wsl, target);
    const route = { route: "send", device: "d-wsl" };

    for (const [n, id] of [conv(71), bridge(71)].entries()) {
      // oxlint-disable-next-line no-await-in-loop -- one message at a time
      expect(await send(thad, sender, id, route)).toMatchObject({ ok: true, outcome: "routed" });
      // oxlint-disable-next-line no-await-in-loop -- as above
      await pollUntil(() => receipts.length === n + 1, `receipt ${n + 1}`);
      expect(receipts[n]).toMatchObject({ outcome: "delivered", session: true });
    }
    const [first] = inbox.lines();
    expect(messagesIn(inbox)).toBe(2);
    expect(first?.push).toContain(`an untasked session "${sender.name}" on \`thad\``);
    await pollUntil(() => asked.lines().length === 2, "both receipts' notes");
    for (const line of asked.lines()) expect(line.push).toContain("to a session by its own id was delivered");

    const answer = { v: 1, kind: "message", messageKind: "note", text: "taken", inReplyTo: first?.id, route: "send" };
    expect(await wsl.messages.send(answer, target.pid)).toMatchObject({ ok: true, outcome: "routed" });
    await pollUntil(() => asked.lines().some((line) => line.push.includes("taken")), "the answer");

    // The sender's lookup is older than the /clear: the machine that has the session decides.
    await file(wsl, target, conv(72), bridge(71));
    const before = receipts.length;
    expect(await send(thad, sender, conv(71), route)).toMatchObject({ ok: true, outcome: "routed" });
    await pollUntil(() => receipts.length > before && receipts.at(-1)?.session === true, "the refusal's receipt");
    expect(receipts.at(-1)?.outcome).toBe("unverified");
    expect(messagesIn(inbox)).toBe(2);
  });
});
