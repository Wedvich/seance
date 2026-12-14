import { describe, expect, test } from "bun:test";
import { CAPABILITIES, type Capability, type Machine, type SessionEntry, type Task } from "@seance/shared";
import { fakeRelay, machine } from "../test/fake-app-relay.ts";
import { LazyRelay } from "./app-relay.ts";
import { findAuto } from "./cli-auto.ts";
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
