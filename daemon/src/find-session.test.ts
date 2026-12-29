import { describe, expect, test } from "bun:test";
import { CAPABILITIES, type Capability, type Machine, type SessionEntry, type Task } from "@seance/shared";
import { fakeRelay, machine } from "../test/fake-app-relay.ts";
import { LazyRelay } from "./app-relay.ts";
import { findAuto } from "./cli-auto.ts";
import { locateSession } from "./find-session.ts";
import { relayFleet } from "./fleet.ts";

const LEADING = { kind: "ready", deviceId: "device-1", term: 3 } as const;
const REMOTE = "session_01MU7dw9PQHZ96pN87JEQ3Yf";
const SECRET = "PjUi7LMdgjSDT7NDc98JsR";
const SHARE_LINK = `https://claude.ai/code/cshk_${REMOTE.slice("session_".length)}${SECRET}`;

const machines = (leader: readonly Capability[] = [CAPABILITIES.queueRemote]): Machine[] => [
  machine({ deviceId: "device-1", name: "Leader", capabilities: [...leader] }),
  machine({ deviceId: "device-2", name: "Linux Box" }),
  machine({ deviceId: "device-3", name: "WSL", connected: false }),
];

const task = (overrides: Partial<Task> = {}): Task => ({
  id: "t-1",
  state: "running",
  createdAt: 4_000,
  spec: { repo: "github.com/m/seance", mode: "worktree", title: "fix the flake" },
  assignment: { deviceId: "device-2", exclave: "default", clone: "seance", window: "fix-the-flake" },
  remoteSession: REMOTE,
  ...overrides,
});

const handStarted = (remote: string): SessionEntry => ({
  id: "%7",
  window: "zsh",
  repo: "seance",
  path: "/repos/seance",
  tags: { "agent.remote": { value: remote, at: 5_000, scope: "process" } },
});

/** Answers `queue` with `tasks` and each connected machine's `sessions` with `live[deviceId]`. */
async function find(
  link: string,
  opts: {
    readonly machines?: readonly Machine[];
    readonly tasks?: readonly Task[];
    readonly live?: Readonly<Record<string, readonly SessionEntry[]>>;
  } = {},
): Promise<{ ok: boolean; text: string; requests: { deviceId: string; op: string; payload: unknown }[] }> {
  const fake = fakeRelay(opts.machines ?? machines(), (op, _payload, deviceId) => {
    if (op === "queue") return { tasks: opts.tasks ?? [], at: 6_000 };
    if (op === "sessions") return { sessions: opts.live?.[deviceId] ?? [] };
    return new Error(`unexpected ${op}`);
  });
  fake.setState({ scheduler: LEADING });
  const lazy = new LazyRelay({ create: () => fake });
  try {
    const outcome = await findAuto(link, relayFleet(lazy));
    return { ...outcome, requests: fake.requests };
  } finally {
    lazy.stop();
  }
}

describe("seance find", () => {
  test("a session_ link names its task, asked of the leader by that id, with what to do next", async () => {
    const found = await find(`https://claude.ai/code/${REMOTE}`, { tasks: [task()] });
    expect(found.ok).toBe(true);
    expect(found.text).toStartWith('task t-1 "fix the flake": running on Linux Box\n');
    expect(found.text).toContain("seance pass while running");
    expect(found.requests.filter((r) => r.op === "queue").map((r) => r.payload)).toEqual([{ remote: REMOTE }]);
    // Only connected machines are asked for their sessions.
    expect(
      found.requests
        .filter((r) => r.op === "sessions")
        .map((r) => r.deviceId)
        .toSorted(),
    ).toEqual(["device-1", "device-2"]);
  });

  test("a cshk_ link is read by its body, and its secret reaches no request and no answer", async () => {
    const found = await find(SHARE_LINK, { tasks: [task()] });
    expect(found.ok).toBe(true);
    expect(found.text).toContain("task t-1");
    expect(found.text).toContain("read from the link's cshk_ key");
    expect(found.text).not.toContain(SECRET);
    expect(JSON.stringify(found.requests)).not.toContain(SECRET);
  });

  test("a leader without queueRemote is asked for its list, which is filtered here, and the answer says so", async () => {
    const found = await find(REMOTE, {
      machines: machines([]),
      tasks: [task({ id: "t-0", remoteSession: "session_01Other" }), task()],
    });
    expect(found.requests.filter((r) => r.op === "queue").map((r) => r.payload)).toEqual([{}]);
    expect(found.text).toStartWith("task t-1 ");
    expect(found.text).not.toContain("t-0");
    expect(found.text).toContain("only the tasks its list shows were searched");
  });

  test("a session started by hand is found on its connected machine by its agent.remote", async () => {
    const found = await find(REMOTE, { live: { "device-2": [handStarted("session_01Other"), handStarted(REMOTE)] } });
    expect(found.ok).toBe(true);
    expect(found.text).toStartWith('live session in window "zsh" (pane %7) on Linux Box: started by hand\n');
    expect(found.text).toContain("A session started by hand has no task");
  });

  test("a task's own live session is answered once, as the task", async () => {
    const found = await find(REMOTE, {
      tasks: [task()],
      live: { "device-2": [{ ...handStarted(REMOTE), taskId: "t-1" }] },
    });
    expect(found.text.split("\n").filter((line) => line.includes("t-1"))).toHaveLength(1);
    expect(found.text).not.toContain("More than one");
  });

  test("a task on a machine that is not connected says passing it waits for that machine", async () => {
    const found = await find(REMOTE, {
      tasks: [task({ assignment: { deviceId: "device-3", exclave: "default", clone: "seance" } })],
    });
    expect(found.text).toStartWith(
      'task t-1 "fix the flake": running on WSL (not connected: passing or continuing it waits for that machine)\n',
    );
  });

  test("two claimants are both answered, with a warning to check", async () => {
    const found = await find(REMOTE, { tasks: [task(), task({ id: "t-2" })] });
    expect(found.text).toContain("task t-1 ");
    expect(found.text).toContain("task t-2 ");
    expect(found.text).toContain("More than one claims this link");
  });

  test("nothing found names the machines that are not connected", async () => {
    const found = await find(REMOTE);
    expect(found.ok).toBe(true);
    expect(found.text).toStartWith(`no task, and no live session on a connected machine, holds ${REMOTE}\n`);
    expect(found.text).toContain("not connected: WSL.");
  });

  const CONVERSATION = "0b3f5e0a-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
  const coordinator = (verified: boolean): SessionEntry => ({
    ...handStarted(REMOTE),
    window: "secops-coordinator",
    tags: {
      ...handStarted(REMOTE).tags,
      "agent.session": { value: CONVERSATION, at: 1, scope: "conversation", ...(verified ? { verified } : {}) },
    },
  });

  test("a conversation id, bare or as an address, and a window's exact name each find the session, and never its link", async () => {
    for (const given of [CONVERSATION, `session:${CONVERSATION}`, "secops-coordinator"]) {
      // oxlint-disable-next-line no-await-in-loop -- one lookup at a time
      const found = await find(given, { live: { "device-2": [coordinator(true), handStarted("session_01Other")] } });
      expect(found.text).toStartWith(
        `live session in window "secops-coordinator" (pane %7) on Linux Box: started by hand, conversation session:${CONVERSATION}\n`,
      );
      expect(found.text).not.toContain(REMOTE);
    }
  });

  test("a conversation its machine did not verify is found without being offered as an address", async () => {
    const found = await find("secops-coordinator", { live: { "device-2": [coordinator(false)] } });
    expect(found.text).toContain("started by hand");
    expect(found.text).not.toContain(CONVERSATION);
  });

  test("a part of a window's name or of an id finds nothing", async () => {
    for (const part of ["secops", "Secops-coordinator", CONVERSATION.slice(0, 13)]) {
      // oxlint-disable-next-line no-await-in-loop -- one lookup at a time
      const found = await find(part, { live: { "device-2": [coordinator(true)] } });
      expect(found.text).toStartWith("no task, and no live session on a connected machine, has that exact window name");
    }
  });

  test("a task id finds its task, and two windows of one name are both answered", async () => {
    const taskId = "11111111-2222-4333-8444-555555555555";
    const byId = await find(taskId, { tasks: [task(), task({ id: taskId })] });
    expect(byId.text).toStartWith(`task ${taskId} `);
    expect(byId.text).not.toContain("t-1");
    const twice = await find("zsh", {
      live: { "device-1": [handStarted("session_01A")], "device-2": [handStarted("session_01B")] },
    });
    expect(twice.text).toContain("on Leader");
    expect(twice.text).toContain("on Linux Box");
    expect(twice.text).toContain("More than one has this window name");
  });

  test("a link that names no session is refused before anything is asked, without echoing it", async () => {
    for (const link of [`https://evil.example/code/${REMOTE}`, `cshk_abc_${SECRET}`]) {
      const found = await find(link);
      expect(found.ok).toBe(false);
      expect(found.text).toStartWith("find refused: ");
      expect(found.text).not.toContain(SECRET);
      expect(found.requests).toEqual([]);
    }
  });
});

describe("where a session message by its own id goes", () => {
  const BY_ID = [CAPABILITIES.queueRemote, CAPABILITIES.messageSession];
  const fleet = (box: readonly Capability[] = BY_ID): Machine[] => [
    machine({ deviceId: "device-1", name: "Leader", capabilities: [...BY_ID] }),
    machine({ deviceId: "device-2", name: "Linux Box", capabilities: [...box] }),
    machine({ deviceId: "device-3", name: "WSL", connected: false }),
  ];

  async function locate(
    opts: {
      readonly machines?: readonly Machine[];
      readonly tasks?: readonly Task[];
      readonly live?: Readonly<Record<string, readonly SessionEntry[]>>;
    } = {},
  ): Promise<Awaited<ReturnType<typeof locateSession>>> {
    const fake = fakeRelay(opts.machines ?? fleet(), (op, _payload, deviceId) =>
      op === "queue" ? { tasks: opts.tasks ?? [], at: 6_000 } : { sessions: opts.live?.[deviceId] ?? [] },
    );
    fake.setState({ scheduler: LEADING });
    const lazy = new LazyRelay({ create: () => fake });
    const lease = await relayFleet(lazy).open();
    try {
      return await locateSession(lease, REMOTE);
    } finally {
      lease.release();
      lazy.stop();
    }
  }

  test("to the one machine a live session claims it on, two claims there being that daemon's to settle", async () => {
    const there = { ok: true, deviceId: "device-2" } as const;
    expect(await locate({ live: { "device-2": [handStarted(REMOTE)] } })).toEqual(there);
    expect(await locate({ live: { "device-2": [handStarted(REMOTE), handStarted(REMOTE)] } })).toEqual(there);
  });

  test("two machines claiming it is refused, and so is a machine that predates it", async () => {
    const both = await locate({ live: { "device-1": [handStarted(REMOTE)], "device-2": [handStarted(REMOTE)] } });
    expect(both).toMatchObject({ ok: false, text: expect.stringContaining("more than one live session") });
    const old = await locate({ machines: fleet([]), live: { "device-2": [handStarted(REMOTE)] } });
    expect(old).toMatchObject({ ok: false, text: expect.stringContaining("Linux Box's daemon takes no message") });
  });

  test("none names the machines not searched, and the task to address instead when one held the link", async () => {
    const none = await locate({ tasks: [task({ state: "done" })] });
    expect(none.ok).toBe(false);
    if (none.ok) return;
    expect(none.text).toStartWith("no live session holds that id now");
    expect(none.text).toContain("Task t-1 (done) held that link: address it by its task id");
    expect(none.text).toContain("Not connected, so not searched: WSL");
    expect(none.text).not.toContain(REMOTE);
  });
});
