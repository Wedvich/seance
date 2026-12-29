import { afterAll, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  CAPABILITIES,
  codexRefusalText,
  CODEX_MODELS,
  isRecord,
  depsBasis,
  promptBasis,
  QUEUE_MAX_TASKS,
  SUCCESSOR_RECORD_MAX,
  CARRIED_BRANCHES_MAX,
  RequestFailure,
  SCHEDULER_ID,
  TASK_FAILURE_LIMITS,
  TASK_REQUEST_LIMITS,
  storeErrorText,
  taskFailureText,
  withReportInstruction,
  type AccountRecord,
  type Capability,
  type Decision,
  type ExclaveInfo,
  type Machine,
  type MachineStatus,
  type QueueResponse,
  type RequestOp,
  type SessionEntry,
  type Task,
  type TaskSpec,
} from "@seance/shared";
import { startBrokerDouble } from "../test/broker-double.ts";
import { fakeRelay, machine, type FakeRelay } from "../test/fake-app-relay.ts";
import { pollUntil } from "../test/fixtures.ts";
import { LazyRelay } from "./app-relay.ts";
import type { AuditSink } from "./audit.ts";
import { BrokerError } from "./broker-client.ts";
import { brokerFail, brokerOk } from "./broker-protocol.ts";
import { resolveMachine, resolveOrigin, resolvePlacement, type PlacementInput } from "./auto.ts";
import { brokerFleet, relayFleet, SCHEDULER_NEEDS_NEWER_DAEMON, selectFleet, type FleetConnection } from "./fleet.ts";
import { LocalUnavailable } from "./local-client.ts";
import type { handOff, passToSuccessor, reportDone } from "./report-done.ts";
import type { RouteGate, sendMessage } from "./send-message.ts";
import {
  buildMcpServer,
  messageRouteGate,
  decisionText,
  isLocalRef,
  mcpBunPath,
  mcpScriptCheck,
  mcpScriptPath,
  ACCOUNT_LABEL_DEADLINE_MS,
  type LocalMachine,
  type PassPoll,
  type WatchClient,
  watchGate,
} from "./mcp.ts";
import type { keepSessionOpen } from "./keep-session-open.ts";
import type { WatchGate } from "./watch-github.ts";

interface FakeLocal extends LocalMachine {
  requests: { op: RequestOp; payload: unknown }[];
}

function fakeLocal(
  respond: (op: RequestOp, payload: unknown) => unknown = () => ({}),
  overrides: Partial<LocalMachine> = {},
): FakeLocal {
  const requests: { op: RequestOp; payload: unknown }[] = [];
  return {
    deviceId: "device-1",
    name: "Laptop",
    platform: "darwin",
    repos: () => Promise.resolve([{ name: "seance", path: "/repos/seance", defaultBranch: "main" }]),
    requests,
    request: <T>(op: RequestOp, payload: unknown): Promise<T> => {
      requests.push({ op, payload });
      return Promise.resolve(respond(op, payload) as T);
    },
    reachable: () => Promise.resolve(true),
    ...overrides,
  };
}

/** A bare `LazyRelay` is the direct transport, which is what most of these tests drive. */
async function connectedClient(
  relay: LazyRelay | FleetConnection,
  local: LocalMachine | null = null,
  audit: AuditSink = () => {},
  report?: typeof reportDone,
  handOffTask?: typeof handOff,
  passOwnTask?: typeof passToSuccessor,
  passPoll?: PassPoll,
  sendMsg?: typeof sendMessage,
  ownPane: () => string | undefined = () => undefined,
  watchClient?: WatchClient,
  keepOpen?: typeof keepSessionOpen,
): Promise<Client> {
  const fleet = relay instanceof LazyRelay ? relayFleet(relay) : relay;
  // Pinned, not auto: a fallback to the 2025 era would pass silently, and the
  // point of pinning is that these tests prove the modern era is served. That
  // requires serving through the same entry the daemon uses — serveStdio with
  // an injected transport — because a bare server.connect() is 2025-era only.
  const client = new Client(
    { name: "test", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  serveStdio(
    () =>
      buildMcpServer(
        fleet,
        local,
        audit,
        report,
        handOffTask,
        passOwnTask,
        passPoll,
        sendMsg,
        ownPane,
        watchClient,
        keepOpen,
      ),
    { transport: serverTransport },
  );
  await client.connect(clientTransport);
  return client;
}

function toolText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as { type: string; text: string }[];
  return content.map((entry) => entry.text).join("\n");
}

describe("mcpBunPath", () => {
  test("reads the Command: line out of `claude mcp get` output", () => {
    const output = [
      "seance:",
      "  Scope: User config (available in all your projects)",
      "  Status: ✔ Connected",
      "  Type: stdio",
      "  Command: /opt/homebrew/bin/bun",
      "  Args: /repos/seance/daemon/src/main.ts mcp",
      "",
      "To remove this server, run: claude mcp remove seance -s user",
    ].join("\n");
    expect(mcpBunPath(output)).toBe("/opt/homebrew/bin/bun");
  });

  test("output without a Command line is null, not a finding", () => {
    expect(mcpBunPath("seance:\n  Type: http\n")).toBeNull();
    expect(mcpBunPath("")).toBeNull();
  });
});

describe("mcpScriptPath", () => {
  test("reads the script out of the Args: line, without the subcommand", () => {
    expect(mcpScriptPath("  Command: /opt/homebrew/bin/bun\n  Args: /repos/seance/daemon/src/main.ts mcp\n")).toBe(
      "/repos/seance/daemon/src/main.ts",
    );
    expect(mcpScriptPath("  Args: /My Repos/seance/daemon/src/main.ts mcp\n")).toBe(
      "/My Repos/seance/daemon/src/main.ts",
    );
  });

  test("output without an Args line ending in mcp is null, not a finding", () => {
    expect(mcpScriptPath("seance:\n  Type: http\n")).toBeNull();
    expect(mcpScriptPath("  Args: /repos/seance/daemon/src/main.ts serve\n")).toBeNull();
  });
});

describe("mcpScriptCheck", () => {
  let base = "";
  afterAll(async () => {
    if (base !== "") await rm(base, { recursive: true, force: true });
  });

  /** A checkout's main.ts, realpath'd as `resolvedMain()` returns it, plus a symlink to the checkout. */
  const checkout = async (): Promise<{ readonly main: string; readonly linked: string }> => {
    base = await realpath(await mkdtemp(join(tmpdir(), "seance-mcp-script-")));
    const src = join(base, "seance", "daemon", "src");
    await mkdir(src, { recursive: true });
    await writeFile(join(src, "main.ts"), "");
    await symlink(join(base, "seance"), join(base, "linked"));
    return { main: join(src, "main.ts"), linked: join(base, "linked", "daemon", "src", "main.ts") };
  };

  test("an entry running this checkout is fine, even through a symlinked path", async () => {
    const { main, linked } = await checkout();
    expect(await mcpScriptCheck(main, "default", main)).toBeNull();
    expect(await mcpScriptCheck(linked, "default", main)).toBeNull();
  });

  test("an entry running another clone warns, naming the exclave, both paths and the remedy", async () => {
    const { main } = await checkout();
    const other = "/Users/someone/work/seance/daemon/src/main.ts";
    const check = await mcpScriptCheck(other, "work", main);
    expect(check?.level).toBe("warn");
    expect(check?.message).toContain("(work)");
    expect(check?.message).toContain(other);
    expect(check?.message).toContain(main);
    expect(check?.message).toContain("`seance mcp install` repoints it");
  });

  test("no parsable script is no finding", async () => {
    expect(await mcpScriptCheck(null, "default", "/x/daemon/src/main.ts")).toBeNull();
  });
});

describe("resolveMachine", () => {
  const machines = [
    machine(),
    machine({ deviceId: "device-2", name: "homelab" }),
    machine({ deviceId: "device-3", name: "twin" }),
    machine({ deviceId: "device-4", name: "Twin" }),
  ];

  test("resolves a name case-insensitively", () => {
    const result = resolveMachine(machines, "laptop");
    expect("machine" in result && result.machine.deviceId).toBe("device-1");
  });

  test("a deviceId is an exact-match escape hatch", () => {
    const result = resolveMachine(machines, "device-2");
    expect("machine" in result && result.machine.name).toBe("homelab");
  });

  test("an ambiguous name lists the colliding deviceIds", () => {
    const result = resolveMachine(machines, "twin");
    expect("error" in result && result.error).toContain("device-3");
    expect("error" in result && result.error).toContain("device-4");
  });

  test("a miss lists the known machines so the caller can self-correct", () => {
    const result = resolveMachine(machines, "nope");
    expect("error" in result && result.error).toContain("homelab");
  });
});

describe("mcp tools", () => {
  test("list_machines reports the registry with ISO times and repo names", async () => {
    const lazy = new LazyRelay({ create: () => fakeRelay([machine()]) });
    const client = await connectedClient(lazy);
    const result = await client.callTool({ name: "list_machines", arguments: {} });
    const listed: Record<string, unknown>[] = JSON.parse(toolText(result));
    expect(listed).toEqual([
      {
        name: "Laptop",
        closed: null,
        deviceId: "device-1",
        platform: "darwin",
        connected: true,
        lastSeen: new Date(2_000).toISOString(),
        repos: ["seance"],
        local: false,
      },
    ]);
    lazy.stop();
  });

  test("list_machines reports a slept machine's last status beat, not its days-old register, as lastSeen", async () => {
    const slept = machine({ connected: false, lastSeen: 2_000, status: { at: 90_000, scan: 1_000 } });
    const lazy = new LazyRelay({ create: () => fakeRelay([slept]) });
    const client = await connectedClient(lazy);
    const listed: Record<string, unknown>[] = JSON.parse(
      toolText(await client.callTool({ name: "list_machines", arguments: {} })),
    );
    expect(listed[0]?.["lastSeen"]).toBe(new Date(90_000_000).toISOString());
    lazy.stop();
  });

  test("list_machines lists each machine's exclaves with the account signed in there, and none for a machine that reports none", async () => {
    const signedOut: ExclaveInfo = { ...exclave("spare"), accountId: null };
    const machines = [
      machine({ exclaves: [exclave("default"), { ...exclave("work"), email: "owner@example.com" }, signedOut] }),
      machine({ deviceId: "device-2", name: "Old Box" }),
    ];
    const lazy = new LazyRelay({ create: () => fakeRelay(machines) });
    const client = await connectedClient(lazy);
    const [updated, old]: Record<string, unknown>[] = JSON.parse(
      toolText(await client.callTool({ name: "list_machines", arguments: {} })),
    );
    expect(updated?.exclaves).toEqual([
      { id: "default", accountId: "org:default", account: "acct default", auth: "unknown" },
      { id: "work", accountId: "org:work", email: "owner@example.com", account: "owner@example.com", auth: "unknown" },
      { id: "spare" },
    ]);
    expect(old).not.toHaveProperty("exclaves");
    lazy.stop();
  });

  test("list_machines names each account by its alias, from one listing across calls", async () => {
    const machines = [
      machine({ exclaves: [signedIn("default", PERSONAL)] }),
      machine({ deviceId: "device-2", name: "Linux Box", exclaves: [signedIn("work", EMPLOYER)] }),
    ];
    const fake = fakeRelay(machines);
    fake.accounts = [{ accountId: PERSONAL, alias: "personal", version: 1 }];
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    for (let call = 0; call < 2; call += 1) {
      // oxlint-disable-next-line no-await-in-loop -- the second call is the point: it must not list again
      const listed: { exclaves: unknown[] }[] = JSON.parse(
        toolText(await client.callTool({ name: "list_machines", arguments: {} })),
      );
      expect(listed.map((entry) => entry.exclaves)).toEqual([
        [{ id: "default", accountId: PERSONAL, email: EMAIL, account: "personal", alias: "personal", auth: "unknown" }],
        // The unaliased twin keeps its org tag, as the PWA draws it.
        [{ id: "work", accountId: EMPLOYER, email: EMAIL, account: `${EMAIL} (org org-b)`, auth: "unknown" }],
      ]);
    }
    expect(fake.accountLists).toBe(1);
    lazy.stop();
  });

  test("list_machines falls back to the email or short id when the aliases cannot be read, and never fails", async () => {
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      const cases: [string, FakeRelay["accounts"]][] = [
        ["refused", { ok: false, code: "rate_limited" }],
        ["unreadable", null],
        ["no account key", new RequestFailure("unsupported", "this install has no account key", "relay")],
        ["a bug", new Error("boom")],
      ];
      for (const [label, accounts] of cases) {
        const fake = fakeRelay([machine({ exclaves: [signedIn("default", PERSONAL), exclave("spare")] })]);
        fake.accounts = accounts;
        const lazy = new LazyRelay({ create: () => fake });
        // oxlint-disable-next-line no-await-in-loop -- one client per failure
        const result = await (await connectedClient(lazy)).callTool({ name: "list_machines", arguments: {} });
        expect(result.isError, label).toBeFalsy();
        const [listed]: { exclaves: unknown[] }[] = JSON.parse(toolText(result));
        expect(listed?.exclaves, label).toEqual([
          { id: "default", accountId: PERSONAL, email: EMAIL, account: EMAIL, auth: "unknown" },
          { id: "spare", accountId: "org:spare", account: "acct spare", auth: "unknown" },
        ]);
        lazy.stop();
      }
      // Only the bug is worth a line, and it goes to stderr: stdout is the JSON-RPC channel.
      expect(stderr).toHaveBeenCalledTimes(1);
    } finally {
      stderr.mockRestore();
    }
  });

  test("list_machines answers within the label deadline with email labels when the listing never answers", async () => {
    const fake = fakeRelay([machine({ exclaves: [signedIn("default", PERSONAL)] })]);
    fake.accounts = () => new Promise(() => {});
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const started = Date.now();
    const result = await client.callTool({ name: "list_machines", arguments: {} });
    expect(Date.now() - started).toBeLessThan(ACCOUNT_LABEL_DEADLINE_MS + 1_000);
    const [listed]: { exclaves: unknown[] }[] = JSON.parse(toolText(result));
    expect(listed?.exclaves).toEqual([
      { id: "default", accountId: PERSONAL, email: EMAIL, account: EMAIL, auth: "unknown" },
    ]);
    lazy.stop();
  });

  test("concurrent list_machines calls share one listing, and the late answer reaches the next call", async () => {
    const fake = fakeRelay([machine({ exclaves: [signedIn("default", PERSONAL)] })]);
    let answer: (listing: Awaited<ReturnType<typeof fake.listAccounts>>) => void = () => {};
    fake.accounts = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const call = (): ReturnType<typeof client.callTool> => client.callTool({ name: "list_machines", arguments: {} });
    const both = Promise.all([call(), call()]);
    await pollUntil(() => fake.accountLists > 0, "the first listing to be sent");
    await both;
    expect(fake.accountLists).toBe(1);
    // Past the deadline the listing was still running: its answer fills the cache.
    answer({
      ok: true,
      accounts: [{ key: "account:x", record: { accountId: PERSONAL, alias: "personal", version: 1 } }],
      unreadable: [],
    });
    await pollUntil(async () => {
      const [listed]: { exclaves: { account: string }[] }[] = JSON.parse(toolText(await call()));
      return listed?.exclaves[0]?.account === "personal";
    }, "the late listing to name the account");
    expect(fake.accountLists).toBe(1);
    lazy.stop();
  });

  test("list_machines spends no listing when no machine reports an account", async () => {
    const fake = fakeRelay([machine({ exclaves: [{ ...exclave("spare"), accountId: null }] }), machine()]);
    fake.accounts = ALIASES;
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    await client.callTool({ name: "list_machines", arguments: {} });
    expect(fake.accountLists).toBe(0);
    lazy.stop();
  });

  test("through the broker, list_machines and get_queue label by email and never ask the daemon for accounts", async () => {
    const machines = [machine({ exclaves: [signedIn("default", PERSONAL)] })];
    const queue = {
      tasks: [
        task({ id: "t-1", state: "ready", spec: { repo: ORIGIN, mode: "worktree", pin: { account: PERSONAL } } }),
      ],
      at: 6_000,
    };
    // A daemon whose cache holds an alias: answering `accounts` would put it in the labels.
    const double = await startBrokerDouble((raw, id) => {
      if (!isRecord(raw)) return brokerFail(id, "invalid_request", "not a frame");
      if (raw["action"] === "fleet") {
        return brokerOk(id, { machines, scheduler: { kind: "ready", deviceId: "device-1", term: 1 } });
      }
      if (raw["schedulerOp"] === "queue") return brokerOk(id, queue);
      if (raw["schedulerOp"] === "accounts") return brokerOk(id, ALIASES);
      return brokerFail(id, "unsupported", "not in this double");
    });
    try {
      const fleet = selectFleet({
        key: () => Promise.resolve(null),
        direct: () => {
          throw new Error("no key, so no direct path");
        },
        broker: brokerFleet({ path: double.path }),
      });
      const client = await connectedClient(fleet, null);
      const [listed]: { exclaves: unknown[] }[] = JSON.parse(
        toolText(await client.callTool({ name: "list_machines", arguments: {} })),
      );
      expect(listed?.exclaves).toEqual([
        { id: "default", accountId: PERSONAL, email: EMAIL, account: EMAIL, auth: "unknown" },
      ]);
      const parsed = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} })));
      expect(parsed.tasks[0].pin).toEqual({ account: EMAIL, accountId: PERSONAL });
      expect(double.frames.some((frame) => isRecord(frame) && frame["schedulerOp"] === "accounts")).toBe(false);
    } finally {
      await double.stop();
    }
  });

  // A leader on an older build is what made the queue look wrong; this is how it shows.
  test("list_machines names each machine's build and marks the scheduler leader only once its proof verified", async () => {
    const source = { sha: "0123456789abcdef".repeat(2) + "01234567", commitTs: 1_700_000_000_000, branch: "main" };
    const lastUpdate = { at: 1_700_000_500_000, outcome: "skipped_dirty" as const, detail: "1 file" };
    const machines = [machine({ source, lastUpdate }), machine({ deviceId: "device-2", name: "Linux Box" })];
    const cases = [
      [{ kind: "ready", deviceId: "device-1", term: 3 }, ["leader", undefined]],
      [{ kind: "unverified", deviceId: "device-2", term: 4 }, [undefined, "unverified"]],
      [{ kind: "none" }, [undefined, undefined]],
    ] as const;
    for (const [scheduler, marks] of cases) {
      const fake = fakeRelay(machines);
      fake.setState({ scheduler });
      const lazy = new LazyRelay({ create: () => fake });
      // oxlint-disable-next-line no-await-in-loop -- one client per leader state
      const client = await connectedClient(lazy);
      // oxlint-disable-next-line no-await-in-loop -- one client per leader state
      const listed: Record<string, unknown>[] = JSON.parse(
        toolText(await client.callTool({ name: "list_machines", arguments: {} })),
      );
      expect(listed.map((entry) => entry["scheduler"])).toEqual([...marks]);
      expect(listed[0]?.["source"]).toEqual({
        sha: source.sha.slice(0, 12),
        committed: new Date(source.commitTs).toISOString(),
        branch: "main",
      });
      expect(listed[0]?.["lastUpdate"]).toEqual({
        at: new Date(lastUpdate.at).toISOString(),
        outcome: "skipped_dirty",
      });
      expect(listed[1]).not.toHaveProperty("source");
      expect(listed[1]).not.toHaveProperty("lastUpdate");
      lazy.stop();
    }
  });

  test("get_sessions resolves the machine by name and returns its sessions", async () => {
    const sessions = [{ window: "fix-bug", repo: "seance", path: "/repos/seance" }];
    const fake = fakeRelay([machine()], (op) => (op === "sessions" ? { sessions, at: 3_000 } : {}));
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const result = await client.callTool({ name: "get_sessions", arguments: { machine: "Laptop" } });
    expect(JSON.parse(toolText(result))).toEqual(sessions);
    expect(fake.requests[0]?.deviceId).toBe("device-1");
    lazy.stop();
  });

  test("get_sessions never passes a session's live state or account, and cuts its tags to the allowlist (WS6)", async () => {
    const entry = { id: "%3", window: "fix-bug", repo: "seance", path: "/repos/seance" };
    const sessions = [
      {
        ...entry,
        tags: {
          "agent.kind": { value: "claude", at: 1, scope: "conversation" },
          "self.doing": { value: "secret plans", at: 1, scope: "process" },
        },
        live: { state: "needs-input", since: 2_000, reason: "question" },
        accountId: "org:work",
      },
    ];
    const fake = fakeRelay([machine()], (op) => (op === "sessions" ? { sessions, at: 3_000 } : {}));
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const result = await client.callTool({ name: "get_sessions", arguments: { machine: "Laptop" } });
    expect(JSON.parse(toolText(result))).toEqual([
      { ...entry, tags: { "agent.kind": { value: "claude", at: 1, scope: "conversation" } } },
    ]);
    lazy.stop();
  });
});

describe("isLocalRef", () => {
  const local = fakeLocal();

  test("matches this machine by name, case-insensitively, and by deviceId exactly", () => {
    expect(isLocalRef(local, "Laptop")).toBe(true);
    expect(isLocalRef(local, "laptop")).toBe(true);
    expect(isLocalRef(local, "device-1")).toBe(true);
  });

  test("does not match another machine", () => {
    expect(isLocalRef(local, "Linux Box")).toBe(false);
    expect(isLocalRef(local, "device-2")).toBe(false);
  });
});

describe("the local short circuit", () => {
  test("a self-targeted get_sessions answers locally", async () => {
    const sessions = [{ window: "fix-bug", repo: "seance", path: "/repos/seance" }];
    const fake = fakeRelay([machine()]);
    const local = fakeLocal(() => ({ sessions, at: 3_000 }));
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy, local);

    const result = await client.callTool({ name: "get_sessions", arguments: { machine: "device-1" } });
    expect(JSON.parse(toolText(result))).toEqual(sessions);
    expect(local.requests[0]?.op).toBe("sessions");
    expect(fake.requests).toHaveLength(0);
    lazy.stop();
  });

  test("a remote target still goes through the relay", async () => {
    const remote = machine({ deviceId: "device-2", name: "Linux Box" });
    const fake = fakeRelay([machine(), remote], () => ({ sessions: [], at: 1 }));
    const local = fakeLocal();
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy, local);

    await client.callTool({ name: "get_sessions", arguments: { machine: "Linux Box" } });
    expect(fake.requests[0]?.deviceId).toBe("device-2");
    expect(local.requests).toHaveLength(0);
    lazy.stop();
  });

  test("a remote machine sharing this one's name loses to local; its deviceId still reaches it", async () => {
    const twin = machine({ deviceId: "device-2", name: "Laptop" });
    const fake = fakeRelay([machine(), twin], () => ({ sessions: [], at: 1 }));
    const local = fakeLocal(() => ({ sessions: [], at: 1 }));
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy, local);

    // By name: local wins, where `resolveMachine` would have refused as ambiguous.
    await client.callTool({ name: "get_sessions", arguments: { machine: "Laptop" } });
    expect(local.requests).toHaveLength(1);
    expect(fake.requests).toHaveLength(0);

    // By deviceId: the escape hatch reaches the twin.
    await client.callTool({ name: "get_sessions", arguments: { machine: "device-2" } });
    expect(local.requests).toHaveLength(1);
    expect(fake.requests[0]?.deviceId).toBe("device-2");
    lazy.stop();
  });

  test("no local daemon reports that, rather than silently paying a round trip", async () => {
    const fake = fakeRelay([machine()]);
    const local = fakeLocal(() => {
      throw new LocalUnavailable("no daemon listening at /run/seanced.sock (ENOENT)");
    });
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy, local);

    const result = await client.callTool({ name: "get_sessions", arguments: { machine: "Laptop" } });
    expect(result.isError).toBe(true);
    // The remediation is attached here, not baked into the thrown message, so it
    // reads the same for a socket that closed mid-request as for one never there.
    expect(toolText(result)).toContain("no daemon listening at /run/seanced.sock (ENOENT)");
    expect(toolText(result)).toContain("is seanced running? try `seance status`");
    expect(fake.requests).toHaveLength(0);
    lazy.stop();
  });

  test("a handler that failed, or a reply too large to send, reads as an error, not an empty session list", async () => {
    // `ErrorResponse` is what a throwing handler answers with, and what the
    // transport sends in place of an oversized reply; neither client treats it
    // as a failure, so an unchecked reply renders as `undefined`.
    const failures = [
      { ok: false, code: "internal_error", message: "tmux is not installed" },
      { ok: false, code: "too_large", message: "reply would seal to 70000 chars, over 65536" },
    ];
    for (const failure of failures) {
      for (const via of ["local", "relay"] as const) {
        const local = via === "local" ? fakeLocal(() => failure) : null;
        const lazy = new LazyRelay({ create: () => fakeRelay([machine()], () => failure) });
        const client = await connectedClient(lazy, local);
        const result = await client.callTool({ name: "get_sessions", arguments: { machine: "Laptop" } });
        expect(result.isError).toBe(true);
        expect(toolText(result)).toBe(`get_sessions failed (${failure.code}): ${failure.message}`);
        lazy.stop();
      }
    }
  });

  test("list_machines marks which entry is this machine", async () => {
    const remote = machine({ deviceId: "device-2", name: "Linux Box" });
    const lazy = new LazyRelay({ create: () => fakeRelay([machine(), remote]) });
    const client = await connectedClient(lazy, fakeLocal());
    const listed = JSON.parse(toolText(await client.callTool({ name: "list_machines", arguments: {} }))) as {
      name: string;
      local: boolean;
    }[];
    expect(listed.map((entry) => [entry.name, entry.local])).toEqual([
      ["Laptop", true],
      ["Linux Box", false],
    ]);
    lazy.stop();
  });

  test("an unreachable relay still lists this machine, so a keyless machine is not blind", async () => {
    const lazy = new LazyRelay({ create: () => fakeRelay([], () => ({}), "rejected") });
    const client = await connectedClient(lazy, fakeLocal());
    const result = await client.callTool({ name: "list_machines", arguments: {} });
    const listed: { machines: Record<string, unknown>[]; note: string } = JSON.parse(toolText(result));
    expect(listed.machines).toEqual([expect.objectContaining({ local: true, connected: true })]);
    expect(listed.machines[0]).not.toHaveProperty("exclaves");
    expect(listed.note).toContain("get_sessions and despawn_session still work here");
    expect(listed.note).toContain("without its exclaves");
    lazy.stop();
  });

  test("relay and daemon both down on the direct path: this machine is listed, but not as reachable", async () => {
    const lazy = new LazyRelay({ create: () => fakeRelay([], () => ({}), "rejected") });
    const client = await connectedClient(lazy, fakeLocal(undefined, { reachable: () => Promise.resolve(false) }));
    const listed = JSON.parse(toolText(await client.callTool({ name: "list_machines", arguments: {} }))) as {
      machines: { local: boolean; connected: boolean }[];
      note: string;
    };
    expect(listed.machines).toEqual([expect.objectContaining({ local: true, connected: false })]);
    expect(listed.note).toContain("relay is unreachable");
    expect(listed.note).toContain("no op on this machine works until seanced is running");
    lazy.stop();
  });

  test("no PSK and no daemon: every op fails, and nothing claims local ones still work", async () => {
    // A credential-delivered machine whose daemon is down. The broker and the local
    // op path share one socket, so neither answers — and the advice must not send
    // the model off to spawn locally, which fails for the same reason.
    const local = fakeLocal(undefined, {
      request: () => Promise.reject(new LocalUnavailable("no daemon listening at /run/s.sock (ENOENT)")),
      reachable: () => Promise.resolve(false),
    });
    let lookups = 0;
    const fleet = selectFleet({
      key: () => {
        lookups += 1;
        return Promise.resolve(null);
      },
      direct: () => {
        throw new Error("no key, so no direct path");
      },
      broker: {
        open: () =>
          Promise.reject(new BrokerError("daemon_unreachable", "no daemon listening at /run/s.sock (ENOENT)")),
        stop: () => {},
      },
    });
    const client = await connectedClient(fleet, local);

    const localResult = await client.callTool({ name: "get_sessions", arguments: { machine: "Laptop" } });
    expect(localResult.isError).toBe(true);
    expect(toolText(localResult)).toContain("is seanced running?");
    // Local work never even asks for a key.
    expect(lookups).toBe(0);

    // A spawn always queues, so even for this machine it needs the fleet — and says why it has none.
    const localSpawn = await client.callTool({
      name: "spawn_session",
      arguments: { machine: "Laptop", repo: "seance" },
    });
    expect(localSpawn.isError).toBe(true);
    expect(toolText(localSpawn)).toContain("no PSK");
    expect(lookups).toBe(1);

    const remoteResult = await client.callTool({
      name: "spawn_session",
      arguments: { machine: "Linux Box", repo: "seance" },
    });
    expect(remoteResult.isError).toBe(true);
    expect(toolText(remoteResult)).toContain("no PSK");
    expect(toolText(remoteResult)).toContain("is seanced running?");
    expect(toolText(remoteResult)).toContain("fail too");
    expect(toolText(remoteResult)).not.toContain("needs neither");

    const listed = JSON.parse(toolText(await client.callTool({ name: "list_machines", arguments: {} }))) as {
      machines: { local: boolean; connected: boolean }[];
      note: string;
    };
    expect(listed.machines).toEqual([expect.objectContaining({ local: true, connected: false })]);
    expect(listed.note).toContain("no daemon listening");
    expect(listed.note).toContain("fail too");
    // The advice already names the fix; the note must not say it twice.
    expect(listed.note.split("seance status").length).toBe(2);
  });

  test("list_machines takes the broker's word on the local daemon rather than probing it again", async () => {
    // The daemon answered the broker moments ago on the socket local ops use; a
    // second probe racing a restart must not contradict that in the same answer.
    let probes = 0;
    const local = fakeLocal(undefined, {
      reachable: () => {
        probes += 1;
        return Promise.resolve(false);
      },
    });
    const fleet = selectFleet({
      key: () => Promise.resolve(null),
      direct: () => {
        throw new Error("no key, so no direct path");
      },
      broker: {
        open: () => Promise.reject(new BrokerError("relay_unavailable", "relay said no")),
        stop: () => {},
      },
    });
    const client = await connectedClient(fleet, local);
    const listed = JSON.parse(toolText(await client.callTool({ name: "list_machines", arguments: {} }))) as {
      machines: { local: boolean; connected: boolean }[];
      note: string;
    };
    expect(listed.machines).toEqual([expect.objectContaining({ local: true, connected: true })]);
    expect(listed.note).toContain("needs neither");
    expect(probes).toBe(0);
  });

  test("with no local machine at all, every target is remote", async () => {
    const fake = fakeRelay([machine()], () => ({ sessions: [], at: 1 }));
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy, null);
    await client.callTool({ name: "get_sessions", arguments: { machine: "Laptop" } });
    expect(fake.requests[0]?.deviceId).toBe("device-1");
    lazy.stop();
  });
});

describe("despawn_session", () => {
  test("reaches a remote machine through the relay, tagged as the mcp client, and reports the outcome", async () => {
    const fake = fakeRelay([machine()], () => ({ ok: true, window: "task", outcome: "exited", sessions: [] }));
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const result = await client.callTool({ name: "despawn_session", arguments: { machine: "Laptop", id: "%12" } });
    expect(result.isError).toBeFalsy();
    expect(toolText(result)).toBe("exited task on Laptop");
    expect(fake.requests[0]?.op).toBe("despawn");
    // Nobody asked for force, so it must not ride along.
    expect(fake.requests[0]?.payload).toEqual({ id: "%12", client: "mcp" });
    lazy.stop();
  });

  test("a despawn on a disconnected machine is refused with when it was last heard from", async () => {
    const slept = machine({ connected: false, lastSeen: 2_000, status: { at: 90_000, scan: 1_000 } });
    const fake = fakeRelay([slept]);
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const result = await client.callTool({ name: "despawn_session", arguments: { machine: "Laptop", id: "%12" } });
    expect(result.isError).toBe(true);
    expect(toolText(result)).toBe(`Laptop is not connected — last seen ${new Date(90_000_000).toISOString()}`);
    expect(fake.requests).toHaveLength(0);
    lazy.stop();
  });

  test("a self-targeted despawn goes to the daemon on this machine and never dials the relay", async () => {
    const fake = fakeRelay([machine()]);
    const local = fakeLocal(() => ({ ok: true, window: "task", outcome: "killed", sessions: [] }));
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy, local);
    const result = await client.callTool({
      name: "despawn_session",
      arguments: { machine: "Laptop", id: "%12", force: true },
    });
    expect(toolText(result)).toBe("killed task on Laptop");
    expect(local.requests).toEqual([{ op: "despawn", payload: { id: "%12", client: "mcp", force: true } }]);
    expect(fake.requests).toHaveLength(0);
    lazy.stop();
  });

  test("a structured failure surfaces its code, so the model knows to fetch a fresh id", async () => {
    const local = fakeLocal(() => ({ ok: false, code: "session_not_found", message: "no session in pane %12" }));
    const lazy = new LazyRelay({ create: () => fakeRelay([machine()]) });
    const client = await connectedClient(lazy, local);
    const result = await client.callTool({ name: "despawn_session", arguments: { machine: "Laptop", id: "%12" } });
    expect(result.isError).toBe(true);
    expect(toolText(result)).toContain("despawn failed (session_not_found)");
    lazy.stop();
  });
});

describe("set_account_open", () => {
  const WORK = "org-1:acct-work";
  const HOST = machine({
    exclaves: [
      { id: "work", accountId: WORK, email: "me@work.example", extraUsageEnabled: null, authOk: true, skills: [] },
    ],
  });
  const LEADS = { kind: "ready", deviceId: "device-1", term: 3 } as const;

  async function call(fake: FakeRelay, args: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy, fakeLocal());
    const result = await client.callTool({ name: "set_account_open", arguments: args });
    lazy.stop();
    return { text: toolText(result), error: result.isError === true };
  }

  test("a close pauses that account until resumed, by alias; a reopen resumes it, by email", async () => {
    const fake = fakeRelay([HOST], (op, payload) =>
      op === "pause" ? { holds: [{ ...(isRecord(payload) ? payload : {}), at: 1 }] } : { holds: [] },
    );
    fake.setState({ scheduler: LEADS });
    fake.accounts = [{ version: 1, accountId: WORK, alias: "work" }];
    const closed = await call(fake, { account: "work", open: false });
    expect(closed.error).toBe(false);
    expect(closed.text).toStartWith(`work (${WORK}) is closed to new scheduled work`);
    expect(closed.text).toContain("running sessions keep going");
    const opened = await call(fake, { account: "ME@work.example", open: true });
    expect(opened.text).toBe(`work (${WORK}) is open for work`);
    expect(fake.requests.map(({ deviceId, op, payload }) => ({ deviceId, op, payload }))).toEqual([
      { deviceId: SCHEDULER_ID, op: "pause", payload: { until: "resume", account: WORK } },
      { deviceId: SCHEDULER_ID, op: "resume", payload: { account: WORK } },
    ]);
  });

  test("an account no machine reports, no leader, or a refusal is an error, and the first two send nothing", async () => {
    const fake = fakeRelay([HOST], () => ({ ok: false, code: "conflict", message: "kept changing" }));
    expect((await call(fake, { account: "nobody", open: false })).text).toContain('no account "nobody"');
    const leaderless = await call(fake, { account: WORK, open: false });
    expect(leaderless.error).toBe(true);
    expect(fake.requests).toEqual([]);
    fake.setState({ scheduler: LEADS });
    const refused = await call(fake, { account: WORK, open: false });
    expect(refused.error).toBe(true);
    expect(refused.text).toStartWith("close failed (conflict)");
  });

  test("a keyless machine (the broker) refuses, points to the PWA, and sends nothing", async () => {
    const double = await startBrokerDouble((raw, id) =>
      isRecord(raw) && raw["action"] === "fleet"
        ? brokerOk(id, { machines: [HOST], scheduler: LEADS })
        : brokerFail(id, "unsupported", "not in this double"),
    );
    try {
      const fleet = selectFleet({
        key: () => Promise.resolve(null),
        direct: () => {
          throw new Error("no key, so no direct path");
        },
        broker: brokerFleet({ path: double.path }, () => Promise.resolve("device-1")),
      });
      const client = await connectedClient(fleet, fakeLocal());
      const result = await client.callTool({ name: "set_account_open", arguments: { account: WORK, open: false } });
      expect(result.isError).toBe(true);
      expect(toolText(result)).toContain("PWA");
      expect(double.frames.every((frame) => isRecord(frame) && frame["action"] === "fleet")).toBe(true);
    } finally {
      await double.stop();
    }
  });
});

describe("set_machine_open", () => {
  const LEADER = machine({ capabilities: ["drain"] });
  const TARGET = machine({ deviceId: "device-2", name: "homelab", capabilities: ["close"] });
  const LEADS = { kind: "ready", deviceId: "device-1", term: 3 } as const;

  async function call(
    fake: FakeRelay,
    args: { machine: string; open: boolean; now?: unknown; drain?: unknown; [key: string]: unknown },
  ): Promise<{ readonly text: string; readonly error: boolean }> {
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy, fakeLocal());
    const result = await client.callTool({ name: "set_machine_open", arguments: args });
    lazy.stop();
    return { text: toolText(result), error: result.isError === true };
  }

  test("a close to a machine that answers it, under a leader that routes around it, sends availability and says so", async () => {
    const fake = fakeRelay([LEADER, TARGET], () => ({ ok: true, closed: 1_763_000_000_000 }));
    fake.setState({ scheduler: LEADS });
    const { text, error } = await call(fake, { machine: "homelab", open: false });
    expect(error).toBe(false);
    expect(text).toBe("homelab is closed to new work; running work finishes where it is");
    expect(fake.requests).toEqual([{ deviceId: "device-2", op: "availability", payload: { open: false } }]);
  });

  test("closing the verified leader adds the leader note on its own line, fresh or already closed; a reopen does not", async () => {
    const leading = machine({ deviceId: "device-2", name: "homelab", capabilities: ["close", "drain"] });
    const note = "homelab runs the queue: while it is down, the queue stops unless another machine can take over.";
    const fake = fakeRelay([LEADER, leading], () => ({ ok: true, closed: 1_763_000_000_000 }));
    fake.setState({ scheduler: { kind: "ready", deviceId: "device-2", term: 4 } });
    const { text } = await call(fake, { machine: "homelab", open: false });
    expect(text).toBe(`homelab is closed to new work; running work finishes where it is\n${note}`);

    const already = machine({
      deviceId: "device-2",
      name: "homelab",
      capabilities: ["close", "drain"],
      status: { at: 1, scan: 1, cl: 1_763_000_000_000 },
    });
    const again = fakeRelay([LEADER, already], () => ({ ok: true, closed: 1_763_000_000_000 }));
    again.setState({ scheduler: { kind: "ready", deviceId: "device-2", term: 4 } });
    expect((await call(again, { machine: "homelab", open: false })).text.endsWith(`\n${note}`)).toBe(true);

    const reopen = fakeRelay([LEADER, leading], () => ({ ok: true, closed: null }));
    reopen.setState({ scheduler: { kind: "ready", deviceId: "device-2", term: 4 } });
    expect((await call(reopen, { machine: "homelab", open: true })).text).toBe("homelab is open for work");
  });

  describe("the drain's session ask", () => {
    const ASKS = machine({ deviceId: "device-2", name: "homelab", capabilities: ["close", "drainAsk"] });
    const PASSING = machine({ capabilities: ["drain", "drainPass"] });

    test("now goes only to a target that advertises drainAsk, as { open: false, now: true }", async () => {
      const fake = fakeRelay([LEADER, ASKS], () => ({ ok: true, closed: 1_763_000_000_000 }));
      fake.setState({ scheduler: LEADS });
      const { text, error } = await call(fake, { machine: "homelab", open: false, now: true });
      expect(error).toBe(false);
      expect(text).toBe(
        "homelab is closed to new work; its sessions are asked to pass themselves at their next pause (interrupted now)",
      );
      expect(fake.requests).toEqual([
        { deviceId: "device-2", op: "availability", payload: { open: false, now: true } },
      ]);
    });

    test("an asks target says it asks, with the 10 minute pass under a drainPass leader, and no now is sent without one", async () => {
      const fake = fakeRelay([PASSING, ASKS], () => ({ ok: true, closed: 1_763_000_000_000 }));
      fake.setState({ scheduler: LEADS });
      const { text } = await call(fake, { machine: "homelab", open: false });
      expect(text).toBe(
        "homelab is closed to new work; its sessions are asked to pass themselves at their next pause (interrupted after 5 minutes); any left are passed to other machines in 10 minutes unless you reopen it",
      );
      expect(fake.requests).toEqual([{ deviceId: "device-2", op: "availability", payload: { open: false } }]);
    });

    test("now to a target without drainAsk is refused before anything is sent, and the old wording stands without it", async () => {
      const fake = fakeRelay([LEADER, TARGET], () => ({ ok: true, closed: 1_763_000_000_000 }));
      fake.setState({ scheduler: LEADS });
      const refused = await call(fake, { machine: "homelab", open: false, now: true });
      expect(refused.error).toBe(true);
      expect(refused.text).toBe("homelab cannot drain now yet — its daemon needs `seance update`");
      expect(fake.requests).toEqual([]);
      const plain = await call(fake, { machine: "homelab", open: false });
      expect(plain.text).toBe("homelab is closed to new work; running work finishes where it is");
    });

    test("an already-closed asks target with now says its sessions are being interrupted", async () => {
      const closedAsks = machine({
        deviceId: "device-2",
        name: "homelab",
        capabilities: ["close", "drainAsk"],
        status: { at: 1, scan: 1, cl: 1_763_000_000_000 },
      });
      const fake = fakeRelay([LEADER, closedAsks], () => ({ ok: true, closed: 1_763_000_000_000 }));
      fake.setState({ scheduler: LEADS });
      const now = await call(fake, { machine: "homelab", open: false, now: true });
      expect(now.text).toBe(
        `homelab was already closed (since ${new Date(1_763_000_000_000).toISOString()}); its sessions are being interrupted now`,
      );
      const plain = await call(fake, { machine: "homelab", open: false });
      expect(plain.text).toBe(`homelab was already closed (since ${new Date(1_763_000_000_000).toISOString()})`);
    });

    test("now on a reopen is not sent, and an unknown key is still refused", async () => {
      const fake = fakeRelay([LEADER, ASKS], () => ({ ok: true, closed: null }));
      fake.setState({ scheduler: LEADS });
      await call(fake, { machine: "homelab", open: true, now: true });
      expect(fake.requests).toEqual([{ deviceId: "device-2", op: "availability", payload: { open: true } }]);
      const lazy = new LazyRelay({ create: () => fake });
      const client = await connectedClient(lazy, fakeLocal());
      const result = await client.callTool({
        name: "set_machine_open",
        arguments: { machine: "homelab", open: false, nowish: true },
      });
      lazy.stop();
      expect(result.isError).toBe(true);
      expect(fake.requests).toHaveLength(1);
    });
  });

  describe("the soft close", () => {
    const SOFT = ["close", "drain", "drainAsk", "drainPass", "softClose"];
    const SOFT_LEADER = machine({ capabilities: SOFT });
    const SOFT_TARGET = machine({ deviceId: "device-2", name: "homelab", capabilities: SOFT });
    const soft = (machines = [SOFT_LEADER, SOFT_TARGET]): FakeRelay => {
      const fake = fakeRelay(machines, () => ({ ok: true, closed: 1_763_000_000_000 }));
      fake.setState({ scheduler: LEADS });
      return fake;
    };

    test("is the default under the gate, and says the tasks keep going", async () => {
      const fake = soft();
      const { text, error } = await call(fake, { machine: "homelab", open: false });
      expect(error).toBe(false);
      expect(text).toBe(
        "homelab is closed to new work; its running tasks keep going until they finish or you drain it",
      );
      expect(fake.requests).toEqual([
        { deviceId: "device-2", op: "availability", payload: { open: false, soft: true } },
      ]);
    });

    test("drain sends today's close; now implies drain", async () => {
      const fake = soft();
      await call(fake, { machine: "homelab", open: false, drain: true });
      await call(fake, { machine: "homelab", open: false, now: true });
      expect(fake.requests.map((r) => r.payload)).toEqual([{ open: false }, { open: false, now: true }]);
    });

    test("no soft close without softClose on the target or the leader", async () => {
      const oldTarget = soft([SOFT_LEADER, { ...SOFT_TARGET, capabilities: ["close", "drainAsk"] }]);
      await call(oldTarget, { machine: "homelab", open: false });
      const oldLeader = soft([machine({ capabilities: ["drain", "drainPass"] }), SOFT_TARGET]);
      await call(oldLeader, { machine: "homelab", open: false });
      expect([...oldTarget.requests, ...oldLeader.requests].map((r) => r.payload)).toEqual([
        { open: false },
        { open: false },
      ]);
    });

    test("drain and now are true only, and the input is strict", async () => {
      const fake = soft();
      for (const args of [
        { machine: "homelab", open: false, drain: false },
        { machine: "homelab", open: false, now: false },
        { machine: "homelab", open: false, soft: true },
      ]) {
        expect((await call(fake, args)).error).toBe(true);
      }
      expect(fake.requests).toEqual([]);
    });

    test("closing the verified leader softly carries the leader note", async () => {
      const fake = soft([SOFT_LEADER, SOFT_TARGET]);
      fake.setState({ scheduler: { kind: "ready", deviceId: "device-2", term: 4 } });
      const { text } = await call(fake, { machine: "homelab", open: false });
      expect(text.split("\n")).toEqual([
        "homelab is closed to new work; its running tasks keep going until they finish or you drain it",
        "homelab runs the queue: while it is down, the queue stops unless another machine can take over.",
      ]);
    });
  });

  test("a close without a leader that advertises drain is refused, and nothing is sent", async () => {
    const old = fakeRelay([machine({ capabilities: [] }), TARGET]);
    old.setState({ scheduler: LEADS });
    const refused = await call(old, { machine: "homelab", open: false });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("predates closing machines");
    const none = fakeRelay([LEADER, TARGET]);
    expect((await call(none, { machine: "homelab", open: false })).error).toBe(true);
    expect(old.requests).toEqual([]);
    expect(none.requests).toEqual([]);
  });

  test("a reopen needs only the target, so a close can always be undone", async () => {
    const fake = fakeRelay([machine({ capabilities: [] }), TARGET], () => ({ ok: true, closed: null }));
    const { text, error } = await call(fake, { machine: "homelab", open: true });
    expect(error).toBe(false);
    expect(text).toBe("homelab is open for work");
    expect(fake.requests).toEqual([{ deviceId: "device-2", op: "availability", payload: { open: true } }]);
  });

  test("a target that does not advertise close is refused", async () => {
    const fake = fakeRelay([LEADER, machine({ deviceId: "device-2", name: "homelab" })]);
    fake.setState({ scheduler: LEADS });
    const { text, error } = await call(fake, { machine: "homelab", open: false });
    expect(error).toBe(true);
    expect(text).toContain("needs `seance update`");
    expect(fake.requests).toEqual([]);
  });

  test("this machine goes through the relay as well, never the local socket", async () => {
    const self = machine({ capabilities: ["close", "drain"] });
    const fake = fakeRelay([self], () => ({ ok: true, closed: 7_000 }));
    fake.setState({ scheduler: LEADS });
    const local = fakeLocal();
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy, local);
    const result = await client.callTool({
      name: "set_machine_open",
      arguments: { machine: "Laptop", open: false },
    });
    expect(result.isError).toBeFalsy();
    expect(fake.requests).toEqual([{ deviceId: "device-1", op: "availability", payload: { open: false } }]);
    expect(local.requests).toEqual([]);
    lazy.stop();
  });

  test("a daemon's refusal surfaces its code", async () => {
    const fake = fakeRelay([LEADER, TARGET], () => ({ ok: false, code: "unsupported", message: "cannot" }));
    fake.setState({ scheduler: LEADS });
    const { text, error } = await call(fake, { machine: "homelab", open: false });
    expect(error).toBe(true);
    expect(text).toContain("close failed (unsupported): cannot");
  });

  test("a keyless machine (the broker) refuses, points to the PWA, and sends nothing", async () => {
    const double = await startBrokerDouble((raw, id) =>
      isRecord(raw) && raw["action"] === "fleet"
        ? brokerOk(id, { machines: [LEADER, TARGET], scheduler: LEADING })
        : brokerFail(id, "unsupported", "not in this double"),
    );
    try {
      const fleet = selectFleet({
        key: () => Promise.resolve(null),
        direct: () => {
          throw new Error("no key, so no direct path");
        },
        broker: brokerFleet({ path: double.path }, () => Promise.resolve("device-1")),
      });
      const client = await connectedClient(fleet, fakeLocal());
      const result = await client.callTool({
        name: "set_machine_open",
        arguments: { machine: "homelab", open: false },
      });
      expect(result.isError).toBe(true);
      expect(toolText(result)).toContain("PWA");
      expect(double.frames.every((frame) => isRecord(frame) && frame["action"] === "fleet")).toBe(true);
    } finally {
      await double.stop();
    }
  });

  test("list_machines shows when a machine was closed, from its status", async () => {
    const closed = machine({ status: { at: 1, scan: 1, cl: 1_763_000_000_000 } });
    const lazy = new LazyRelay({ create: () => fakeRelay([closed]) });
    const client = await connectedClient(lazy);
    const listed: { closed: string | null }[] = JSON.parse(
      toolText(await client.callTool({ name: "list_machines", arguments: {} })),
    );
    expect(listed[0]?.closed).toBe(new Date(1_763_000_000_000).toISOString());
    lazy.stop();
  });
});

const ORIGIN = "github.com/m/seance";
const LEADING = { kind: "ready", deviceId: "device-1", term: 3 } as const;

function autoMachines(): Machine[] {
  return [
    machine({
      deviceId: "device-1",
      name: "Laptop",
      repos: [{ name: "seance", path: "/repos/seance", defaultBranch: "main", origin: ORIGIN }],
    }),
    machine({
      deviceId: "device-2",
      name: "Linux Box",
      repos: [{ name: "seance", path: "/src/seance", defaultBranch: "main", origin: ORIGIN }],
    }),
  ];
}

const decision: Decision = {
  at: 5_000,
  chosen: { deviceId: "device-2", exclave: "work", clone: "seance" },
  candidates: [
    {
      deviceId: "device-2",
      machine: "Linux Box",
      exclave: "work",
      clone: "seance",
      rejected: [],
      score: {
        components: { accountPressure: 0.1, machinePressure: 0.2, dependencyDistance: 0, queuePressure: 0 },
        sticky: 0,
        total: 0.3,
      },
    },
    { deviceId: "device-1", machine: "Laptop", exclave: "default", rejected: [{ code: "auth_missing" }] },
  ],
};

function task(overrides: Partial<Task> = {}): Task {
  return { id: "t-1", spec: { repo: ORIGIN, mode: "worktree" }, state: "ready", createdAt: 4_000, ...overrides };
}

describe("decisionText", () => {
  test("a record the leader cut says how many candidates it left out, after the ones it kept", () => {
    expect(decisionText({ ...decision, candidates: decision.candidates.slice(0, 1), trimmed: 3 })).toBe(
      "chose Linux Box/work (lowest score, 0.30); 3 more candidates not shown",
    );
    expect(decisionText({ ...decision, trimmed: 1 })).toBe(
      "chose Linux Box/work (lowest score, 0.30); Laptop/default: not signed in; 1 more candidate not shown",
    );
    expect(decisionText({ at: 5_000, chosen: null, candidates: [], trimmed: 4 })).toBe(
      "no candidate can take it now; 4 more candidates not shown",
    );
  });

  test("a chosen spill says spending only for a full window; past the line alone is a forecast", () => {
    const [chosen, ...rest] = decision.candidates;
    if (chosen === undefined) throw new Error("fixture has a chosen candidate");
    const spilling = (spill: NonNullable<(typeof chosen)["spill"]>): string =>
      decisionText({ ...decision, candidates: [{ ...chosen, spill }, ...rest] });
    expect(spilling({ window: "5h", projectedPct: 93 })).toStartWith(
      "chose Linux Box/work (lowest score, 0.30), may spill into credits (5h);",
    );
    expect(spilling({ window: "7d", projectedPct: 101, spending: true })).toStartWith(
      "chose Linux Box/work (lowest score, 0.30), spending credits (7d);",
    );
  });
});

const running = task({
  state: "running",
  decision,
  assignment: { deviceId: "device-2", exclave: "work", clone: "seance", window: "fix-it" },
});

/** A relay with a verified leader: each `queue` answers from `queues` in turn, the last one repeating. */
function leaderRelay(
  queues: readonly unknown[] = [],
  machines: readonly Machine[] = autoMachines(),
): ReturnType<typeof fakeRelay> {
  let polled = 0;
  const fake = fakeRelay(machines, (op) => {
    if (op === "queue") return queues[Math.min(polled++, queues.length - 1)] ?? { tasks: [], at: 6_000 };
    return new Error(`unexpected ${op}`);
  });
  fake.setState({ scheduler: LEADING });
  return fake;
}

async function callAuto(
  fake: ReturnType<typeof fakeRelay>,
  args: Record<string, unknown> = {},
): Promise<{ text: string; error: boolean; audited: readonly string[] }> {
  const lazy = new LazyRelay({ create: () => fake });
  const audited: string[] = [];
  const client = await connectedClient(lazy, null, (line) => {
    audited.push(line);
  });
  try {
    const result = await client.callTool({
      name: "spawn_session",
      arguments: { machine: "auto", repo: "seance", prompt: "fix it", ...args },
    });
    return { text: toolText(result), error: result.isError === true, audited };
  } finally {
    lazy.stop();
  }
}

describe("resolveOrigin", () => {
  test("an origin passes as itself, and a clone name maps to the one origin behind it", () => {
    expect(resolveOrigin(autoMachines(), ORIGIN)).toEqual({ origin: ORIGIN });
    expect(resolveOrigin(autoMachines(), "seance")).toEqual({ origin: ORIGIN });
  });

  test("an origin pasted in another case or as a remote URL finds the key; a clone name stays exact", () => {
    for (const pasted of ["github.com/M/Seance", "https://github.com/M/seance.git", "git@github.com:m/Seance.git"]) {
      expect(resolveOrigin(autoMachines(), pasted)).toEqual({ origin: ORIGIN });
    }
    const resolved = resolveOrigin(autoMachines(), "Seance");
    if (!("error" in resolved)) throw new Error("expected an error");
    expect(resolved.error).toContain('no repo "Seance" for the fleet');
  });

  test("a listed origin with a port resolves as listed, not as scp host:path", () => {
    const ported = "git.example:2222/team/repo";
    const machines = [
      machine({
        deviceId: "device-1",
        name: "Laptop",
        repos: [{ name: "repo", path: "/repos/repo", defaultBranch: "main", origin: ported }],
      }),
    ];
    expect(resolveOrigin(machines, ported)).toEqual({ origin: ported });
  });

  test("a clone name behind two origins is ambiguous, and the error names each with its machines", () => {
    const machines = [
      ...autoMachines(),
      machine({
        deviceId: "device-3",
        name: "Work",
        repos: [{ name: "seance", path: "/w/seance", defaultBranch: "main", origin: "github.com/fork/seance" }],
      }),
    ];
    const resolved = resolveOrigin(machines, "seance");
    if (!("error" in resolved)) throw new Error("expected an error");
    expect(resolved.error).toContain('"seance" names clones of more than one repo');
    expect(resolved.error).toContain(`${ORIGIN} (on Laptop, Linux Box)`);
    expect(resolved.error).toContain("github.com/fork/seance (on Work)");
  });

  test("a bare basename finds clones the scan named parent/base on collision, and an exact name wins over it", () => {
    const backend = "github.com/acme/backend";
    const machines = [
      machine({
        deviceId: "device-1",
        name: "Mac",
        repos: [
          { name: "acme/backend", path: "/a/backend", defaultBranch: "main", origin: backend },
          { name: "acme2/backend", path: "/b/backend", defaultBranch: "main", origin: backend },
          { name: "work/api", path: "/w/api", defaultBranch: "main", origin: "github.com/work/api" },
          { name: "fork/api", path: "/f/api", defaultBranch: "main", origin: "github.com/fork/api" },
          { name: "tools", path: "/t/tools", defaultBranch: "main", origin: "github.com/acme/tools" },
          { name: "x/tools", path: "/x/tools", defaultBranch: "main", origin: "github.com/x/tools" },
        ],
      }),
    ];
    expect(resolveOrigin(machines, "backend")).toEqual({ origin: backend });
    expect(resolveOrigin(machines, "tools")).toEqual({ origin: "github.com/acme/tools" });
    const api = resolveOrigin(machines, "api");
    if (!("error" in api)) throw new Error("expected an error");
    expect(api.error).toContain('"api" names clones of more than one repo');
    expect(api.error).toContain("github.com/work/api (on Mac)");
    expect(api.error).toContain("github.com/fork/api (on Mac)");
    // A partial last segment is no basename.
    const partial = resolveOrigin(machines, "end");
    if (!("error" in partial)) throw new Error("expected an error");
    expect(partial.error).toContain('no repo "end"');
  });

  test("an unknown name lists the known origins, and says when an older daemon has a clone by that name", () => {
    const machines = [
      ...autoMachines(),
      machine({ deviceId: "device-3", name: "Old", repos: [{ name: "legacy", path: "/l", defaultBranch: "main" }] }),
    ];
    expect(resolveOrigin(machines, "nope")).toEqual({
      error: `no repo "nope" for the fleet — known origins: ${ORIGIN}`,
    });
    const legacy = resolveOrigin(machines, "legacy");
    if (!("error" in legacy)) throw new Error("expected an error");
    expect(legacy.error).toContain("Old has a clone by that name, but its daemon reports no origin");
  });
});

describe("spawn_session on auto", () => {
  test("stores a queued task for the origin through the relay and answers with its id; no scheduler request is made", async () => {
    const fake = leaderRelay();
    const stdout = spyOn(console, "log");
    try {
      const { text, error, audited } = await callAuto(fake, {
        title: "Fix it",
        mode: "here",
        model: "",
        autonomy: "steer",
      });
      expect(error).toBe(false);
      expect(fake.creates).toHaveLength(1);
      const [created] = fake.creates;
      expect(text).toStartWith(`task ${created?.id}: queued`);
      // The machine's own record of an enqueue no daemon saw; never the prompt.
      expect(audited).toEqual([
        `audit enqueue origin=mcp client=mcp task="${created?.id}" createdAt=${created?.createdAt} queued`,
      ]);
      expect(text).toContain("get_queue shows where it lands and why");
      expect(text).not.toContain("No scheduler is leading");
      // Nothing reachable from `seance mcp` writes to stdout: it is the JSON-RPC channel.
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
    }
    const [created] = fake.creates;
    expect(created?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
    expect(created?.state).toBe("queued");
    // The record names its client, for the leader's admit line; an empty model means default.
    expect(created?.spec).toEqual({
      repo: ORIGIN,
      mode: "here",
      prompt: "fix it",
      title: "Fix it",
      autonomy: "steer",
      plan: true,
      client: "mcp",
    } satisfies TaskSpec);
    // The scheduler places it; this process neither asked it anything nor spawned on a machine itself.
    expect(fake.requests).toEqual([]);
  });

  test("an autonomy level is stored on the task; steer is sealed with plan for a leader that drops the level", async () => {
    const auto = leaderRelay();
    expect((await callAuto(auto, { autonomy: "auto" })).error).toBe(false);
    expect(auto.creates[0]?.spec.autonomy).toBe("auto");
    expect(auto.creates[0]?.spec).not.toHaveProperty("plan");

    const steer = leaderRelay();
    expect((await callAuto(steer, { autonomy: "steer" })).error).toBe(false);
    expect(steer.creates[0]?.spec).toMatchObject({ autonomy: "steer", plan: true });
  });

  test("an unknown key at any level is a tool error naming it, and nothing is stored", async () => {
    const fake = leaderRelay();
    const cases: [Record<string, unknown>, string][] = [
      // The spelling the level replaced: refused, never stripped into a checkpoint task.
      [{ plan: true }, 'Unrecognized key: "plan"'],
      [{ autonomy: "auto", promt: "typo" }, 'Unrecognized key: "promt"'],
      [{ pin: { machine: "Linux Box", acount: "work" } }, 'pin: Unrecognized key: "acount"'],
      [{ after: [{ task: PRED, wehn: "merged" }] }, 'after.0: Unrecognized key: "wehn"'],
      // The Linear field `ref` replaced: refused, never stripped into a task with no link.
      [{ linear: { issue: "ENG-1" } }, 'Unrecognized key: "linear"'],
      [{ ref: { ref: "linear:ENG-1" } }, "expected string"],
    ];
    for (const [extra, text] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one call each
      const answer = await callAuto(fake, extra);
      expect(answer.error).toBe(true);
      expect(answer.text).toContain("Invalid arguments for tool spawn_session");
      expect(answer.text).toContain(text);
    }
    expect(fake.creates).toEqual([]);
  });

  test("a lost reply re-sends the same task, and a store that had it says so", async () => {
    const fake = leaderRelay();
    let tries = 0;
    fake.onCreate = () => {
      tries += 1;
      return tries === 1
        ? new RequestFailure("timeout", "no reply within 10000ms", "relay")
        : { ok: true, landedEarlier: true };
    };
    const { text, error } = await callAuto(fake);
    expect(error).toBe(false);
    expect(fake.creates).toHaveLength(2);
    expect(fake.creates[1]).toBe(fake.creates[0]);
    expect(text).toStartWith(`task ${fake.creates[0]?.id}: queued (an earlier try had already stored it)`);
  });

  test("three lost tries say the task may have queued, naming its id, and stop there", async () => {
    const fake = leaderRelay();
    fake.onCreate = () => new RequestFailure("dropped", "the relay socket closed", "relay");
    const { text, error, audited } = await callAuto(fake);
    expect(error).toBe(true);
    expect(fake.creates).toHaveLength(3);
    expect(new Set(fake.creates.map((t) => t.id)).size).toBe(1);
    expect(audited).toEqual([expect.stringMatching(/ task="[^"]+" createdAt=\d+ unanswered$/u)]);
    expect(text).toBe(
      `spawn: no answer from the relay after 3 tries — task ${fake.creates[0]?.id} may have queued; check get_queue before retrying`,
    );
  }, 10_000);

  test("three tries lost through the daemon's broker blame the daemon, not the relay", async () => {
    const fake = leaderRelay();
    fake.onCreate = () => new RequestFailure("dropped", "the daemon did not answer within 40000ms", "daemon");
    const { text, error } = await callAuto(fake);
    expect(error).toBe(true);
    expect(fake.creates).toHaveLength(3);
    expect(text).toBe(
      `spawn: no answer from this machine's daemon after 3 tries — task ${fake.creates[0]?.id} may have queued; check get_queue before retrying`,
    );
  }, 10_000);

  test("three tries that never left the process say it was not queued, not that it may have been", async () => {
    const fake = leaderRelay();
    fake.onCreate = () => new RequestFailure("disconnected", "the relay socket is not open", "relay");
    const { text, error, audited } = await callAuto(fake);
    expect(error).toBe(true);
    expect(fake.creates).toHaveLength(3);
    expect(text).toBe("spawn: not queued — the relay was unreachable after 3 tries; try again");
    // Nothing left this process, so nothing is recorded as enqueued.
    expect(audited).toEqual([]);
    expect(text).not.toContain("may have queued");
  }, 10_000);

  test("a store refusal is worded, and not retried", async () => {
    const fake = leaderRelay();
    fake.onCreate = () => ({ ok: false, code: "store_full" });
    const { text, error, audited } = await callAuto(fake);
    expect(error).toBe(true);
    expect(fake.creates).toHaveLength(1);
    expect(text).toBe(`spawn refused (store_full): ${storeErrorText("store_full")}`);
    expect(audited).toEqual([expect.stringMatching(/ refused code="store_full"$/u)]);
  });

  test("with no leader, or an unverified one, the task still queues and the answer says it waits for one", async () => {
    for (const scheduler of [{ kind: "none" }, { kind: "unverified", deviceId: "device-9", term: 2 }] as const) {
      const fake = leaderRelay();
      fake.setState({ scheduler });
      // oxlint-disable-next-line no-await-in-loop -- one fake each
      const { text, error } = await callAuto(fake);
      expect(error).toBe(false);
      expect(fake.creates).toHaveLength(1);
      expect(text).toContain(
        "No scheduler is leading right now (or its leader is unverified); the task waits in the relay's queue until one does.",
      );
      expect(fake.requests).toEqual([]);
    }
  });

  test("a prompt over the scheduler's bound is refused here, before anything dials the relay", async () => {
    const fake = leaderRelay();
    const prompt = "x".repeat(TASK_REQUEST_LIMITS.prompt + 1);
    const { text, error } = await callAuto(fake, { prompt });
    expect(error).toBe(true);
    expect(text).toBe(
      `spawn refused: the prompt is ${prompt.length} characters; a queued spawn takes at most ${TASK_REQUEST_LIMITS.prompt} — shorten it (the session can gather the rest with tools)`,
    );
    expect(fake.started).toBe(0);
    expect(fake.creates).toEqual([]);
  });

  test("through a daemon that predates traits, requires is refused as an old daemon, before any check on what the stripped registry declares", async () => {
    const double = await startBrokerDouble((raw, id) =>
      isRecord(raw) && raw["action"] === "fleet"
        ? brokerOk(id, { machines: autoMachines(), scheduler: LEADING })
        : brokerFail(id, "unsupported", "not in this double"),
    );
    try {
      const fleet = selectFleet({
        key: () => Promise.resolve(null),
        direct: () => {
          throw new Error("no key, so no direct path");
        },
        // device-1's registry entry advertises no `traits`: its daemon is older than this seanced.
        broker: brokerFleet({ path: double.path }, () => Promise.resolve("device-1")),
      });
      const client = await connectedClient(fleet, fakeLocal());
      const result = await client.callTool({
        name: "spawn_session",
        arguments: { machine: "auto", repo: "seance", requires: ["atlas"] },
      });
      expect(result.isError).toBe(true);
      expect(toolText(result)).toContain("this machine's daemon is older than this seanced");
      expect(toolText(result)).not.toContain("no machine declares");
      expect(double.frames.every((frame) => isRecord(frame) && frame["action"] === "fleet")).toBe(true);
    } finally {
      await double.stop();
    }
  });

  test("an ambiguous repo is refused with the candidates, and nothing is stored", async () => {
    const machines = [
      ...autoMachines(),
      machine({
        deviceId: "device-3",
        name: "Work",
        repos: [{ name: "seance", path: "/w", defaultBranch: "main", origin: "github.com/fork/seance" }],
      }),
    ];
    const fake = leaderRelay([], machines);
    const { text, error } = await callAuto(fake);
    expect(error).toBe(true);
    expect(text).toContain("pass the origin instead");
    expect(fake.requests).toEqual([]);
    expect(fake.creates).toEqual([]);
  });

  test("through a daemon that predates brokered auto, the scheduler tools say to update it — and machines still list", async () => {
    // What a daemon from before the `fleet` action does: `unsupported`, then `machines` as ever.
    const double = await startBrokerDouble((raw, id) =>
      isRecord(raw) && raw["action"] === "machines"
        ? brokerOk(id, autoMachines())
        : brokerFail(id, "unsupported", "action is not brokered"),
    );
    try {
      const fleet = selectFleet({
        key: () => Promise.resolve(null),
        direct: () => {
          throw new Error("no key, so no direct path");
        },
        broker: brokerFleet({ path: double.path }),
      });
      const client = await connectedClient(fleet, fakeLocal());
      const tasks: Record<string, Record<string, unknown>> = {
        spawn_session: { machine: "auto", repo: "seance" },
        queue_batch: { tasks: [{ repo: "seance", prompt: "do it" }] },
        get_queue: {},
        cancel_task: { taskId: "t-1" },
        continue_task: { taskId: "t-1" },
      };
      for (const [name, args] of Object.entries(tasks)) {
        // oxlint-disable-next-line no-await-in-loop -- one tool at a time keeps the double's frame order readable
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).toBe(true);
        expect(toolText(result)).toContain(SCHEDULER_NEEDS_NEWER_DAEMON);
      }
      // No direct spawn remains to name as an alternative.
      expect(
        toolText(await client.callTool({ name: "spawn_session", arguments: { machine: "auto", repo: "seance" } })),
      ).not.toContain("name a machine");
      const listed = await client.callTool({ name: "list_machines", arguments: {} });
      expect(listed.isError).not.toBe(true);
      expect(toolText(listed)).toContain("Linux Box");
      // Nothing but the registry probes ever reached the daemon: no enqueue, no queue read, no request.
      const sent = double.frames.map((frame) => (isRecord(frame) ? frame["action"] : null));
      expect(sent.every((action) => action === "fleet" || action === "machines")).toBe(true);
    } finally {
      await double.stop();
    }
  });

  test("machine auto is no pin even when a machine is named Auto; its deviceId pins it, and neither touches the local daemon", async () => {
    const machines = autoMachines().map((m) =>
      m.deviceId === "device-1" ? machine({ ...m, name: "Auto", exclaves: [exclave("default")] }) : m,
    );
    const local = fakeLocal(() => ({}), { name: "Auto" });
    const fake = leaderRelay([], machines);
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy, local);
    const placed = await client.callTool({ name: "spawn_session", arguments: { machine: "AUTO", repo: "seance" } });
    expect(toolText(placed)).toContain(`task ${fake.creates[0]?.id}: queued`);
    expect(fake.creates[0]?.spec.pin).toBeUndefined();
    const pinned = await client.callTool({ name: "spawn_session", arguments: { machine: "device-1", repo: "seance" } });
    expect(toolText(pinned)).toContain(`task ${fake.creates[1]?.id}: queued`);
    expect(fake.creates[1]?.spec.pin).toEqual({ deviceId: "device-1" });
    expect(local.requests).toEqual([]);
    expect(fake.requests).toEqual([]);
    lazy.stop();
  });
});

/** The leader (device-1) advertises done reports, as a daemon of this build does. */
function reportingMachines(): Machine[] {
  const [leader, ...rest] = autoMachines();
  return [machine({ ...leader, capabilities: [CAPABILITIES.reportedDone] }), ...rest];
}

/** A leader that reports and takes task tags. */
function taggingMachines(): Machine[] {
  const [leader, ...rest] = autoMachines();
  return [machine({ ...leader, capabilities: [CAPABILITIES.reportedDone, CAPABILITIES.taskTags] }), ...rest];
}

/** A leader that reports, takes task tags and runs Codex tasks, advertising `more` too (`codexCheckpoint`, …). */
function codexMachines(...more: readonly Capability[]): Machine[] {
  const [leader, ...rest] = autoMachines();
  const capabilities = [
    CAPABILITIES.reportedDone,
    CAPABILITIES.taskTags,
    CAPABILITIES.codex,
    CAPABILITIES.codexFamilies,
    ...more,
  ];
  return [machine({ ...leader, capabilities }), ...rest];
}

async function callTool(
  fake: ReturnType<typeof fakeRelay>,
  name: string,
  args: Record<string, unknown>,
  local: LocalMachine | null = null,
): Promise<{ text: string; error: boolean }> {
  const lazy = new LazyRelay({ create: () => fake });
  const client = await connectedClient(lazy, local);
  try {
    const result = await client.callTool({ name, arguments: args });
    return { text: toolText(result), error: result.isError === true };
  } finally {
    lazy.stop();
  }
}

const PRED = "3f1c2b7e-9d4a-4c1e-8a55-0b6f2d9e7a10";

describe("spawn_session on auto, authoring fields", () => {
  test("after, until and ref reach the stored record; reported appends the instruction to the prompt", async () => {
    const fake = leaderRelay([], taggingMachines());
    const { error } = await callAuto(fake, {
      after: [{ task: PRED }, { task: PRED, when: "done" }],
      until: "reported",
      ref: "linear:ENG-123",
      ref_url: "https://linear.app/acme/issue/ENG-123",
    });
    expect(error).toBe(false);
    expect(fake.creates[0]?.spec).toEqual({
      repo: ORIGIN,
      mode: "worktree",
      prompt: withReportInstruction("fix it"),
      client: "mcp",
      deps: [
        { task: PRED, after: "opened" },
        { task: PRED, after: "done" },
      ],
      until: "reported",
      tags: { "creator.ref": "linear:ENG-123", "creator.ref-url": "https://linear.app/acme/issue/ENG-123" },
    } satisfies TaskSpec);
  });

  test("the default until is not written, and an empty ref url is left off", async () => {
    const fake = leaderRelay([], taggingMachines());
    const { error } = await callAuto(fake, { until: "merged", ref: "linear:ENG-1", ref_url: "" });
    expect(error).toBe(false);
    expect(fake.creates[0]?.spec).toEqual({
      repo: ORIGIN,
      mode: "worktree",
      prompt: "fix it",
      client: "mcp",
      tags: { "creator.ref": "linear:ENG-1" },
    } satisfies TaskSpec);
  });

  test("a ref is trimmed, a blank one is none, and a url with no ref is refused", async () => {
    const fake = leaderRelay([], taggingMachines());
    expect((await callAuto(fake, { ref: "  linear:ENG-7 " })).error).toBe(false);
    expect(fake.creates[0]?.spec.tags).toEqual({ "creator.ref": "linear:ENG-7" });
    expect((await callAuto(fake, { ref: "   " })).error).toBe(false);
    expect(fake.creates[1]?.spec).not.toHaveProperty("tags");
    const orphan = await callAuto(fake, { ref_url: "https://linear.app/x/issue/ENG-1" });
    expect(orphan.error).toBe(true);
    expect(orphan.text).toContain("ref_url needs ref");
    expect(fake.creates).toHaveLength(2);
  });

  test("a refused ref names only the field at fault and shows the shape to retry with", async () => {
    const fake = leaderRelay([], taggingMachines());
    // The two refusals a caller hit in practice: a URL alone, then a label for a ref.
    const orphan = await callAuto(fake, { ref_url: "https://github.com/o/r/pull/7" });
    const label = await callAuto(fake, { ref: "PR #7", ref_url: "https://github.com/o/r/pull/7" });
    for (const answer of [orphan, label]) {
      expect(answer.error).toBe(true);
      expect(answer.text).toContain('"github:owner/repo#12"');
      expect(answer.text).not.toContain("https: URL");
    }
    expect((await callAuto(fake, { ref: "github:o/r#7", ref_url: "https://github.com/o/r/pull/7" })).error).toBe(false);
    expect(fake.creates.map((create) => create.spec.tags)).toEqual([
      { "creator.ref": "github:o/r#7", "creator.ref-url": "https://github.com/o/r/pull/7" },
    ]);
  });

  test("a leader that does not take task tags refuses a ref, by field, and a spawn with none still queues", async () => {
    const fake = leaderRelay([], reportingMachines());
    const refused = await callAuto(fake, { ref: "linear:ENG-1" });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("does not take task tags yet");
    expect(refused.text).toContain("retry without ref");
    expect(fake.creates).toEqual([]);
    expect((await callAuto(fake, {})).error).toBe(false);
    expect(fake.creates).toHaveLength(1);
  });

  test("agent codex is written explicitly to a leader that runs Codex tasks, with the model as given", async () => {
    const fake = leaderRelay([], codexMachines());
    const { error } = await callAuto(fake, { agent: "codex", model: CODEX_MODELS[0], autonomy: "auto" });
    expect(error).toBe(false);
    expect(fake.creates[0]?.spec).toMatchObject({ agent: "codex", model: CODEX_MODELS[0], autonomy: "auto" });
    // A GPT model with no agent stays a Claude task: no client infers the agent from a model.
    expect((await callAuto(fake, { model: CODEX_MODELS[0] })).error).toBe(false);
    expect(fake.creates[1]?.spec).not.toHaveProperty("agent");
  });

  test("a leader that does not run Codex tasks refuses agent, by field, before any create", async () => {
    const fake = leaderRelay([], reportingMachines());
    const refused = await callAuto(fake, { agent: "codex", autonomy: "auto" });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("does not run Codex tasks yet");
    expect(refused.text).toContain("retry without agent");
    expect(fake.creates).toEqual([]);
  });

  test("checkpoint, the default level, goes only to a leader advertising codexCheckpoint", async () => {
    const older = leaderRelay([], codexMachines());
    const refused = await callAuto(older, { agent: "codex" });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("runs Codex tasks only at autonomy auto");
    expect(refused.text).toContain("retry with autonomy auto");
    expect(older.creates).toEqual([]);

    const fake = leaderRelay([], codexMachines(CAPABILITIES.codexCheckpoint));
    expect((await callAuto(fake, { agent: "codex", autonomy: "checkpoint" })).error).toBe(false);
    expect(fake.creates[0]?.spec).toMatchObject({ agent: "codex", autonomy: "checkpoint" });
  });

  test("effort max on a model that takes it goes only to a leader advertising codexMax", async () => {
    const older = leaderRelay([], codexMachines());
    const refused = await callAuto(older, { agent: "codex", autonomy: "auto", effort: "max" });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("runs no Codex task at effort max yet");
    expect(refused.text).toContain("retry with effort xhigh");
    expect(older.creates).toEqual([]);

    const fake = leaderRelay([], codexMachines(CAPABILITIES.codexMax));
    expect((await callAuto(fake, { agent: "codex", autonomy: "auto", effort: "max" })).error).toBe(false);
    expect(fake.creates[0]?.spec).toMatchObject({ agent: "codex", effort: "max" });
  });

  test("steer goes only to a leader advertising codexSteer", async () => {
    const older = leaderRelay([], codexMachines(CAPABILITIES.codexCheckpoint));
    const refused = await callAuto(older, { agent: "codex", autonomy: "steer" });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("runs no Codex task at autonomy steer yet");
    expect(refused.text).toContain("retry with autonomy checkpoint");
    expect(older.creates).toEqual([]);

    const fake = leaderRelay([], codexMachines(CAPABILITIES.codexSteer));
    expect((await callAuto(fake, { agent: "codex", autonomy: "steer" })).error).toBe(false);
    expect(fake.creates[0]?.spec).toMatchObject({ agent: "codex", autonomy: "steer" });
  });

  test("a Codex spawn V1 refuses is refused before the relay is dialled", async () => {
    const fake = leaderRelay([], codexMachines(CAPABILITIES.codexMax));
    const refused = await callAuto(fake, { agent: "codex", autonomy: "auto", effort: "max", model: "gpt-5-codex" });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain(codexRefusalText("effort max"));
    expect(fake.creates).toEqual([]);
  });

  test("a bound the scheduler would null the task on is refused here, by name, before the relay is dialled", async () => {
    const fake = leaderRelay([], reportingMachines());
    const cases: [Record<string, unknown>, string][] = [
      [{ after: [{ task: "not an id" }] }, 'after: "not an id" is not a task id from get_queue'],
      [{ after: Array.from({ length: 17 }, () => ({ task: PRED })) }, "expected array to have <=16 items"],
      [{ ref: "ENG-1" }, "ref must be source:id"],
      [{ ref: "linear:" + "E".repeat(65) }, "ref must be source:id"],
      [{ ref: "linear:ENG-1", ref_url: "http://linear.app/x" }, "ref_url must be an https: URL"],
      [{ ref_url: "https://linear.app/x" }, "ref_url needs ref"],
      [{ until: "reported", prompt: "" }, 'until "reported" needs a prompt'],
    ];
    for (const [extra, text] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one call each
      const answer = await callAuto(fake, extra);
      expect(answer.error).toBe(true);
      expect(answer.text).toContain(text);
    }
    expect(fake.started).toBe(0);
    expect(fake.creates).toEqual([]);
  });

  test("the appended instruction counts toward the prompt bound, and the refusal says so", async () => {
    const fake = leaderRelay([], reportingMachines());
    const prompt = "x".repeat(TASK_REQUEST_LIMITS.prompt - 5);
    const { text, error } = await callAuto(fake, { prompt, until: "reported" });
    expect(error).toBe(true);
    expect(text).toContain("a queued spawn takes at most");
    expect(text).toContain("the instruction to report is appended to the prompt and counts");
    expect(fake.creates).toEqual([]);
  });

  test("until reported and after done are written only to a leader that advertises them", async () => {
    for (const extra of [{ until: "reported" }, { after: [{ task: PRED, when: "done" }] }]) {
      const old = leaderRelay();
      // oxlint-disable-next-line no-await-in-loop -- one fake each
      const refused = await callAuto(old, extra);
      expect(refused.error).toBe(true);
      expect(refused.text).toContain("leader does not take until: reported / after: done yet");
      expect(old.creates).toEqual([]);

      const none = leaderRelay([], reportingMachines());
      none.setState({ scheduler: { kind: "none" } });
      // oxlint-disable-next-line no-await-in-loop -- one fake each
      const unknown = await callAuto(none, extra);
      expect(unknown.error).toBe(true);
      expect(unknown.text).toContain("no verified scheduler is leading");
      expect(none.creates).toEqual([]);

      const current = leaderRelay([], reportingMachines());
      // oxlint-disable-next-line no-await-in-loop -- one fake each
      expect((await callAuto(current, extra)).error).toBe(false);
      expect(current.creates).toHaveLength(1);
    }
    // Nothing the old leader cannot read: an ordinary dependency needs no capability.
    const old = leaderRelay();
    expect((await callAuto(old, { after: [{ task: PRED, when: "merged" }] })).error).toBe(false);
  });
});

const HQ = "github.com/acme/tool";
const HQ2 = "github.com/acme-work/tool";

function exclave(id: string): ExclaveInfo {
  return { id, accountId: `org:${id}`, extraUsageEnabled: false, authOk: true, skills: [] };
}

/** One person in two orgs: the same email, two accounts — the case an email cannot pick between. */
const PERSONAL = "org-a:me";
const EMPLOYER = "org-b:me";
const EMAIL = "owner@example.com";

function signedIn(id: string, accountId: string): ExclaveInfo {
  return { ...exclave(id), accountId, email: EMAIL };
}

const ALIASES: readonly AccountRecord[] = [
  { accountId: PERSONAL, alias: "personal", version: 1 },
  { accountId: EMPLOYER, alias: "employer", version: 1 },
  // A record for an account no machine reports: aliasable, never pinnable.
  { accountId: "org-c:gone", alias: "old", version: 1 },
];

/**
 * Desktop holds both orgs' clones, one per exclave and account; WSL and Mac each
 * call theirs plain `tool` — for different repos, so the bare name is
 * ambiguous across the fleet though each machine's own list is not. Desktop leads
 * where a test needs a leader that routes on accounts (`pinRelay`).
 */
function pinMachines(): Machine[] {
  return [
    machine({
      deviceId: "device-desktop",
      name: "Desktop",
      exclaves: [signedIn("default", PERSONAL), signedIn("work", EMPLOYER)],
      capabilities: [CAPABILITIES.pinAccount],
      repos: [
        { name: "acme/tool", path: "/t/a", defaultBranch: "main", exclave: "default", origin: HQ },
        { name: "acme-work/tool", path: "/t/b", defaultBranch: "main", exclave: "work", origin: HQ2 },
      ],
    }),
    machine({
      deviceId: "device-wsl",
      name: "WSL",
      exclaves: [signedIn("default", PERSONAL)],
      repos: [{ name: "tool", path: "/w", defaultBranch: "main", exclave: "default", origin: HQ }],
    }),
    machine({
      deviceId: "device-mac",
      name: "Mac",
      exclaves: [signedIn("default", EMPLOYER)],
      repos: [{ name: "tool", path: "/m", defaultBranch: "main", exclave: "default", origin: HQ2 }],
    }),
  ];
}

/** A leader that routes on accounts, with the aliases listed. */
function pinRelay(): FakeRelay {
  const fake = leaderRelay([], pinMachines());
  fake.setState({ scheduler: { kind: "ready", deviceId: "device-desktop", term: 3 } });
  fake.accounts = ALIASES;
  return fake;
}

/** The leader advertises done reports and routes on accounts, as a daemon of this build does. */
function reportingPinRelay(machines: readonly Machine[] = pinMachines()): FakeRelay {
  const withCaps = machines.map((m) =>
    m.deviceId === "device-desktop"
      ? machine({ ...m, capabilities: [CAPABILITIES.pinAccount, CAPABILITIES.reportedDone, CAPABILITIES.taskTags] })
      : m,
  );
  const fake = leaderRelay([], withCaps);
  fake.setState({ scheduler: { kind: "ready", deviceId: "device-desktop", term: 3 } });
  fake.accounts = ALIASES;
  return fake;
}

describe("spawn_session with a machine", () => {
  test("pins the task to the machine's deviceId, answers queued, and sends no spawn op", async () => {
    const fake = leaderRelay([], pinMachines());
    const { text, error } = await callAuto(fake, { machine: "wsl", repo: "tool" });
    expect(error).toBe(false);
    expect(fake.creates[0]?.spec).toEqual({
      repo: HQ,
      mode: "worktree",
      prompt: "fix it",
      client: "mcp",
      pin: { deviceId: "device-wsl" },
    } satisfies TaskSpec);
    expect(text).toStartWith(`task ${fake.creates[0]?.id}: queued`);
    expect(text).not.toContain("spawned window");
    expect(fake.requests).toEqual([]);
  });

  test("after, until reported and ref reach the record beside a named machine", async () => {
    const fake = reportingPinRelay();
    const { error } = await callAuto(fake, {
      machine: "wsl",
      repo: "tool",
      after: [{ task: PRED }],
      until: "reported",
      ref: "linear:ENG-1",
    });
    expect(error).toBe(false);
    expect(fake.creates[0]?.spec).toMatchObject({
      pin: { deviceId: "device-wsl" },
      until: "reported",
      deps: [{ task: PRED, after: "opened" }],
      tags: { "creator.ref": "linear:ENG-1" },
    });
  });

  test("a pin to an offline machine queues, and the answer says the task waits for it", async () => {
    const machines = pinMachines().map((m) => (m.deviceId === "device-wsl" ? machine({ ...m, connected: false }) : m));
    const fake = leaderRelay([], machines);
    const { text, error } = await callAuto(fake, { machine: "wsl", repo: "tool" });
    expect(error).toBe(false);
    expect(fake.creates).toHaveLength(1);
    expect(text).toContain("WSL is offline (last seen");
    expect(text).toContain("the task waits for it");
  });

  test("a local daemon named like the pinned machine is never asked to spawn", async () => {
    const local = fakeLocal(() => ({}), { deviceId: "device-wsl", name: "WSL" });
    const fake = leaderRelay([], pinMachines());
    const { error } = await callTool(fake, "spawn_session", { machine: "wsl", repo: "tool" }, local);
    expect(error).toBe(false);
    expect(fake.creates).toHaveLength(1);
    expect(local.requests).toEqual([]);
    expect(fake.requests).toEqual([]);
  });
});

describe("resolvePlacement", () => {
  const listed = (records: readonly AccountRecord[] | null = ALIASES) => {
    const calls = { n: 0 };
    return {
      calls,
      accounts: async (): Promise<readonly AccountRecord[] | null> => {
        calls.n += 1;
        return records;
      },
    };
  };
  const placed = async (input: PlacementInput, records?: readonly AccountRecord[] | null) => {
    const resolved = await resolvePlacement(pinMachines(), listed(records).accounts, input);
    if ("error" in resolved) throw new Error(resolved.error);
    return resolved;
  };
  const refused = async (input: PlacementInput, records?: readonly AccountRecord[] | null): Promise<string> => {
    const resolved = await resolvePlacement(pinMachines(), listed(records).accounts, input);
    if (!("error" in resolved)) throw new Error("expected an error");
    return resolved.error;
  };

  test("a machine name resolves to its deviceId in any case, and the account cuts its clones to that account's", async () => {
    for (const ref of ["desktop", "Desktop", "device-desktop"]) {
      // oxlint-disable-next-line no-await-in-loop -- one input each
      const resolved = await placed({ machine: ref, account: "employer" });
      expect(resolved.fields).toEqual({ pin: { deviceId: "device-desktop", account: EMPLOYER } });
      expect(resolved.machines.map((m) => m.repos.map((r) => r.name))).toEqual([["acme-work/tool"]]);
      expect(resolved.scope).toBe(`a task pinned to Desktop, account ${EMPLOYER}`);
    }
  });

  test("an offline pinned machine adds a waiting note, joined with the account line by a semicolon", async () => {
    const machines = pinMachines().map((m) =>
      m.deviceId === "device-desktop" ? machine({ ...m, connected: false }) : m,
    );
    const resolved = await resolvePlacement(machines, listed().accounts, { machine: "desktop", account: "employer" });
    if ("error" in resolved) throw new Error(resolved.error);
    expect(resolved.echo).toBe(
      `Desktop is offline (last seen ${new Date(2_000).toISOString()}); the task waits for it; pinned to account ${EMPLOYER} (${EMAIL})`,
    );
    expect(resolved.echo).not.toContain("\n");
    const online = await placed({ machine: "desktop" });
    expect(online.echo).toBeNull();
  });

  test("an offline pinned machine's note dates it by its last status beat when that is newer than its register", async () => {
    const machines = pinMachines().map((m) =>
      m.deviceId === "device-desktop" ? machine({ ...m, connected: false, status: { at: 90_000, scan: 1_000 } }) : m,
    );
    const resolved = await resolvePlacement(machines, listed().accounts, { machine: "desktop" });
    if ("error" in resolved) throw new Error(resolved.error);
    expect(resolved.echo).toContain(`Desktop is offline (last seen ${new Date(90_000_000).toISOString()})`);
  });

  test("an account by alias, by id, or by an email only it reports; the email never reaches the spec", async () => {
    for (const input of ["employer", "EMPLOYER", EMPLOYER]) {
      // oxlint-disable-next-line no-await-in-loop -- one input each
      const resolved = await placed({ account: input });
      expect(resolved.fields).toEqual({ pin: { account: EMPLOYER } });
      // Every machine, each cut to its clones where the account is signed in.
      expect(resolved.machines.flatMap((m) => m.repos.map((r) => r.path))).toEqual(["/t/b", "/m"]);
      expect(resolved.echo).toBe(`pinned to account ${EMPLOYER} (${EMAIL})`);
      expect(JSON.stringify(resolved.fields)).not.toContain(EMAIL);
    }
    const solo = [machine({ deviceId: "device-x", name: "X", exclaves: [{ ...exclave("default"), email: "x@a.no" }] })];
    const byEmail = await resolvePlacement(solo, listed().accounts, { account: "X@A.no" });
    expect(byEmail).toMatchObject({ fields: { pin: { account: "org:default" } } });
  });

  test("an email two orgs share is refused with each full accountId and where it is signed in", async () => {
    const error = await refused({ account: EMAIL });
    expect(error).toContain(`pin.account: "${EMAIL}" is the email of more than one account — give its id`);
    expect(error).toContain(`${PERSONAL} (alias "personal", ${EMAIL}, on Desktop/default, WSL/default)`);
    expect(error).toContain(`${EMPLOYER} (alias "employer", ${EMAIL}, on Desktop/work, Mac/default)`);
  });

  test("an unknown account lists the fleet's; one no machine reports, or not the pinned one, is refused", async () => {
    expect(await refused({ account: "nobody" })).toContain(
      `pin.account: no account "nobody" — the fleet's accounts: ${PERSONAL}`,
    );
    expect(await refused({ account: "old" })).toContain(
      'org-c:gone (alias "old", signed in nowhere), which no machine reports signed in',
    );
    expect(await refused({ machine: "WSL", account: "employer" })).toContain(
      `is signed in on no exclave of WSL (device-wsl)`,
    );
  });

  test("a failed listing says aliases are unavailable and asks for an email or id, which still resolve", async () => {
    const error = await refused({ account: "employer" }, null);
    expect(error).toContain("aliases unavailable: the account listing is unavailable right now");
    expect(error).toContain("give the account's email or id");
    expect(error).not.toContain("no account");
    expect((await placed({ account: EMPLOYER }, null)).fields).toEqual({ pin: { account: EMPLOYER } });
  });

  test("a stale record holding a live account's alias does not make it ambiguous", async () => {
    const records = [...ALIASES, { accountId: "org-c:gone", alias: "employer", version: 1 }];
    expect((await placed({ account: "employer" }, records)).fields).toEqual({ pin: { account: EMPLOYER } });
    // With no live match the alias still names an account signed in nowhere.
    expect(await refused({ account: "old" }, records)).toContain("which no machine reports signed in");
  });

  test("an alias equal to another account's id or email never redirects a pin that names it", async () => {
    const squatter = ALIASES.map((r) => (r.accountId === PERSONAL ? { ...r, alias: EMPLOYER.toUpperCase() } : r));
    for (const input of [EMPLOYER, EMPLOYER.toUpperCase()]) {
      // oxlint-disable-next-line no-await-in-loop -- one input each
      expect((await placed({ account: input }, squatter)).fields).toEqual({ pin: { account: EMPLOYER } });
    }
    const two = [
      machine({
        deviceId: "device-a",
        name: "A",
        exclaves: [{ ...exclave("default"), accountId: "org-a:x", email: "a@a.no" }],
      }),
      machine({
        deviceId: "device-b",
        name: "B",
        exclaves: [{ ...exclave("default"), accountId: "org-b:x", email: "b@b.no" }],
      }),
    ];
    const records = [{ accountId: "org-a:x", alias: "b@b.no", version: 1 }];
    expect(await resolvePlacement(two, listed(records).accounts, { account: "B@b.no" })).toMatchObject({
      fields: { pin: { account: "org-b:x" } },
    });
  });

  test("an account matches any email a machine reports for it", async () => {
    const mixed = [
      machine({ deviceId: "device-a", name: "A", exclaves: [{ ...exclave("default"), email: "first@a.no" }] }),
      machine({ deviceId: "device-b", name: "B", exclaves: [{ ...exclave("default"), email: "second@a.no" }] }),
    ];
    for (const email of ["first@a.no", "SECOND@a.no"]) {
      // oxlint-disable-next-line no-await-in-loop -- one input each
      const resolved = await resolvePlacement(mixed, listed().accounts, { account: email });
      expect(resolved).toMatchObject({ fields: { pin: { account: "org:default" } } });
    }
  });

  test("avoid covering every machine signed in to the pinned account is refused", async () => {
    const error = await refused({ account: "employer", avoid: ["Desktop", "Mac"] });
    expect(error).toContain(`avoid covers every machine signed in to account ${EMPLOYER} (Desktop, Mac)`);
    expect((await placed({ account: "employer", avoid: ["Desktop"] })).fields).toEqual({
      pin: { account: EMPLOYER },
      avoid: ["device-desktop"],
    });
  });

  test("avoid stores deviceIds once each; naming the pinned machine or an unknown one is refused, avoiding all others is not", async () => {
    const resolved = await placed({ avoid: ["wsl", "device-wsl", "Mac"] });
    expect(resolved.fields).toEqual({ avoid: ["device-wsl", "device-mac"] });
    // avoid narrows no repo scope: the task waits rather than reading a name elsewhere.
    expect(resolved.scope).toBe("the fleet");
    expect(await refused({ machine: "Desktop", avoid: ["desktop"] })).toContain(
      "avoid names Desktop (device-desktop), the machine the task is pinned to",
    );
    expect(await refused({ avoid: ["nope"] })).toContain('avoid: no machine named "nope"');
    expect((await placed({ machine: "Desktop", avoid: ["WSL", "Mac"] })).fields).toEqual({
      pin: { deviceId: "device-desktop" },
      avoid: ["device-wsl", "device-mac"],
    });
  });

  test("only an account pin lists accounts", async () => {
    const { calls, accounts } = listed();
    await resolvePlacement(pinMachines(), accounts, { machine: "Desktop", avoid: ["WSL"] });
    await resolvePlacement(pinMachines(), accounts, {});
    expect(calls.n).toBe(0);
    await resolvePlacement(pinMachines(), accounts, { account: "personal" });
    expect(calls.n).toBe(1);
  });

  test("a machine reporting no exclaves, or an unknown or shared name, is refused", async () => {
    const old = [machine({ deviceId: "device-old", name: "Old" })];
    expect(await resolvePlacement(old, listed().accounts, { machine: "Old" })).toEqual({
      error:
        "pin.machine: Old (device-old) reports no exclaves, so the scheduler cannot place there — its daemon needs `seance update`",
    });
    expect(await refused({ machine: "nope" })).toBe(
      'pin.machine: no machine named "nope" — known machines: Desktop, WSL, Mac',
    );
    const twins = [...pinMachines(), machine({ deviceId: "device-wsl2", name: "wsl", exclaves: [exclave("default")] })];
    const shared = await resolvePlacement(twins, listed().accounts, { machine: "WSL" });
    expect(shared).toMatchObject({ error: expect.stringContaining("WSL (device-wsl), wsl (device-wsl2)") });
  });
});

describe("spawn_session on auto, pinned", () => {
  test("a machine name is stored as its deviceId, and a repo name is read as the pinned machine lists it", async () => {
    // Fleet-wide, `tool` names two repos; on WSL it names one.
    const unpinned = await callAuto(leaderRelay([], pinMachines()), { repo: "tool" });
    expect(unpinned.error).toBe(true);
    expect(unpinned.text).toContain('"tool" names clones of more than one repo');

    // A machine pin needs no capability and spends no account listing.
    const fake = leaderRelay([], pinMachines());
    const { error } = await callAuto(fake, { repo: "tool", pin: { machine: "wsl" } });
    expect(error).toBe(false);
    expect(fake.creates[0]?.spec).toEqual({
      repo: HQ,
      mode: "worktree",
      prompt: "fix it",
      client: "mcp",
      pin: { deviceId: "device-wsl" },
    } satisfies TaskSpec);

    const mac = await callAuto(fake, { repo: "tool", pin: { machine: "device-mac" } });
    expect(mac.error).toBe(false);
    expect(fake.creates[1]?.spec).toMatchObject({ repo: HQ2, pin: { deviceId: "device-mac" } });
    expect(fake.accountLists).toBe(0);
  });

  test("an account pin stores only the accountId, narrows the names to its clones, and names the account in the answer", async () => {
    const fake = pinRelay();
    const work = await callAuto(fake, { repo: "acme-work/tool", pin: { machine: "Desktop", account: "employer" } });
    expect(work.error).toBe(false);
    expect(work.text).toContain(`pinned to account ${EMPLOYER} (${EMAIL})`);
    expect(fake.creates[0]?.spec).toMatchObject({ repo: HQ2, pin: { deviceId: "device-desktop", account: EMPLOYER } });
    expect(JSON.stringify(fake.creates[0])).not.toContain(EMAIL);
    expect(JSON.stringify(fake.creates[0])).not.toContain("employer");
    expect(work.audited.join("\n")).not.toContain(EMAIL);

    const elsewhere = await callAuto(fake, {
      repo: "acme-work/tool",
      pin: { machine: "Desktop", account: "personal" },
    });
    expect(elsewhere.error).toBe(true);
    expect(elsewhere.text).toContain(
      `no repo "acme-work/tool" for a task pinned to Desktop, account ${PERSONAL} — known origins: ${HQ}`,
    );

    const origin = await callAuto(fake, { repo: `https://${HQ}.git`, pin: { account: PERSONAL } });
    expect(origin.error).toBe(false);
    expect(fake.creates[1]?.spec).toMatchObject({ repo: HQ, pin: { account: PERSONAL } });
    expect(fake.creates).toHaveLength(2);
  });

  test("an unknown or ambiguous machine or account is refused with the choices, and nothing is stored", async () => {
    const fake = pinRelay();
    const cases: [Record<string, unknown>, string][] = [
      [{ machine: "nope" }, 'pin.machine: no machine named "nope"'],
      [{ account: EMAIL }, `${PERSONAL} (alias "personal"`],
      [{ machine: "WSL", account: "employer" }, "is signed in on no exclave of WSL (device-wsl)"],
      [{ account: "nobody" }, "the fleet's accounts:"],
    ];
    for (const [pin, text] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one call each
      const answer = await callAuto(fake, { repo: HQ, pin });
      expect(answer.error).toBe(true);
      expect(answer.text).toContain(text);
    }
    expect(fake.creates).toEqual([]);
  });

  test("a pin bypasses the label hold: a refused listing held for labels still resolves the alias at once", async () => {
    const fake = pinRelay();
    fake.accounts = { ok: false, code: "rate_limited" };
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    try {
      const listed = await client.callTool({ name: "list_machines", arguments: {} });
      expect(listed.isError).toBeFalsy();
      expect(fake.accountLists).toBe(1);
      fake.accounts = ALIASES;
      const result = await client.callTool({
        name: "spawn_session",
        arguments: { machine: "auto", repo: HQ, prompt: "fix it", pin: { account: "personal" } },
      });
      expect(result.isError).toBeFalsy();
      expect(fake.accountLists).toBe(2);
      expect(fake.creates[0]?.spec).toMatchObject({ pin: { account: PERSONAL } });
    } finally {
      lazy.stop();
    }
  });

  test("a refused account listing says aliases are unavailable, never that the account is unknown", async () => {
    const fake = pinRelay();
    fake.accounts = { ok: false, code: "rate_limited" };
    const alias = await callAuto(fake, { repo: HQ, pin: { account: "personal" } });
    expect(alias.error).toBe(true);
    expect(alias.text).toContain("aliases unavailable: the account listing is unavailable right now");
    expect(alias.text).toContain("give the account's email or id");
    const byId = await callAuto(fake, { repo: HQ, pin: { account: PERSONAL } });
    expect(byId.error).toBe(false);
    expect(fake.creates).toHaveLength(1);
  });

  test("pin.account and avoid are written only to a leader that advertises pinAccount", async () => {
    for (const extra of [{ pin: { account: "personal" } }, { avoid: ["WSL"] }]) {
      const old = leaderRelay([], pinMachines());
      old.accounts = ALIASES;
      // oxlint-disable-next-line no-await-in-loop -- one fake each
      const refused = await callAuto(old, { repo: HQ, ...extra });
      expect(refused.error).toBe(true);
      expect(refused.text).toContain("leader does not route on pin.account / avoid yet");
      expect(old.creates).toEqual([]);
      expect(old.accountLists).toBe(0);

      const none = pinRelay();
      none.setState({ scheduler: { kind: "none" } });
      // oxlint-disable-next-line no-await-in-loop -- one fake each
      const unknown = await callAuto(none, { repo: HQ, ...extra });
      expect(unknown.error).toBe(true);
      expect(unknown.text).toContain("no verified scheduler is leading");
      expect(none.creates).toEqual([]);

      const current = pinRelay();
      // oxlint-disable-next-line no-await-in-loop -- one fake each
      expect((await callAuto(current, { repo: HQ, ...extra })).error).toBe(false);
      expect(current.creates).toHaveLength(1);
    }
  });

  test("avoid is stored as deviceIds; naming the pinned machine is refused", async () => {
    const fake = pinRelay();
    const ok = await callAuto(fake, { repo: HQ, avoid: ["wsl", "device-mac"] });
    expect(ok.error).toBe(false);
    expect(fake.creates[0]?.spec).toMatchObject({ repo: HQ, avoid: ["device-wsl", "device-mac"] });
    expect(fake.creates[0]?.spec.pin).toBeUndefined();
    expect(fake.accountLists).toBe(0);
    const contradiction = await callAuto(fake, { repo: HQ, pin: { machine: "Desktop" }, avoid: ["Desktop"] });
    expect(contradiction.error).toBe(true);
    expect(contradiction.text).toContain("the machine the task is pinned to");
    expect(fake.creates).toHaveLength(1);
  });

  test("an empty pin, an empty machine or account, and too many avoided machines are refused before the relay is dialled", async () => {
    const fake = pinRelay();
    const cases: [Record<string, unknown>, string][] = [
      [{ pin: {} }, "pin names neither a machine nor an account"],
      [{ pin: { exclave: "work" } }, "exclave pins are gone — pin an account"],
      [{ pin: { account: "personal", exclave: "work" } }, "exclave pins are gone — pin an account"],
      [{ pin: { machine: "" } }, "pin.machine is empty"],
      [{ pin: { machine: "m".repeat(65) } }, "pin.machine is 65 characters; at most 64"],
      [{ pin: { account: " " } }, "pin.account is empty"],
      [{ avoid: [""] }, "avoid names an empty machine"],
      [{ avoid: ["a", "b", "c", "d", "e"] }, "avoid names 5 machines; a task avoids at most 4"],
    ];
    for (const [extra, text] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one call each
      const answer = await callAuto(fake, { repo: HQ, ...extra });
      expect(answer.error).toBe(true);
      expect(answer.text).toContain(`spawn refused: ${text}`);
    }
    // A top-level machine must not make an empty pin valid.
    const emptyBeside = await callAuto(fake, { machine: "wsl", repo: HQ, pin: {} });
    expect(emptyBeside.error).toBe(true);
    expect(emptyBeside.text).toContain("spawn refused: pin names neither a machine nor an account");
    expect(fake.started).toBe(0);
  });

  test("a machine beside pin.machine is refused as given twice; beside avoid or an account pin it queues", async () => {
    const both = pinRelay();
    const refused = await callAuto(both, { machine: "wsl", repo: "tool", pin: { machine: "mac" } });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("give the machine once");
    expect(both.started).toBe(0);
    expect(both.creates).toEqual([]);

    const avoided = await callAuto(pinRelay(), { machine: "wsl", repo: "tool", avoid: ["mac"] });
    expect(avoided.error).toBe(false);
    const accounted = pinRelay();
    const withAccount = await callAuto(accounted, {
      machine: "Desktop",
      repo: "acme-work/tool",
      pin: { account: "employer" },
    });
    expect(withAccount.error).toBe(false);
    expect(accounted.creates[0]?.spec.pin).toEqual({ deviceId: "device-desktop", account: EMPLOYER });
  });

  test("placement errors name machine, not pin.machine, when the top-level field was given", async () => {
    const unknown = await callAuto(pinRelay(), { machine: "nope", repo: "tool" });
    expect(unknown.error).toBe(true);
    expect(unknown.text).toStartWith("spawn refused: machine: ");
    const exclaveless = await callAuto(leaderRelay(), { machine: "device-1", repo: "seance" });
    expect(exclaveless.text).toStartWith("spawn refused: machine: Laptop (device-1) reports no exclaves");
  });

  test("queue_batch places each member on its own, and one bad pin refuses the batch before the first create", async () => {
    const fake = pinRelay();
    const ok = await callTool(fake, "queue_batch", {
      tasks: [
        { repo: "tool", prompt: "a", pin: { machine: "WSL" } },
        { repo: "acme-work/tool", prompt: "b", pin: { account: "employer" } },
        { repo: HQ, prompt: "c", avoid: ["Mac"] },
        { repo: HQ, prompt: "d", pin: { account: "personal" } },
      ],
    });
    expect(ok.error).toBe(false);
    expect(fake.creates.map((t) => [t.spec.repo, t.spec.pin, t.spec.avoid])).toEqual([
      [HQ, { deviceId: "device-wsl" }, undefined],
      [HQ2, { account: EMPLOYER }, undefined],
      [HQ, undefined, ["device-mac"]],
      [HQ, { account: PERSONAL }, undefined],
    ]);
    expect(ok.text).toContain(`task 2: pinned to account ${EMPLOYER} (${EMAIL})`);
    expect(ok.text).toContain(`task 4: pinned to account ${PERSONAL} (${EMAIL})`);
    // Two account members, one listing: the cache holds it for the batch.
    expect(fake.accountLists).toBe(1);

    for (const [pin, text] of [
      [{ machine: "nope" }, 'task 2: pin.machine: no machine named "nope"'],
      [{}, "task 2: pin names neither a machine nor an account"],
    ] as const) {
      const refused = pinRelay();
      // oxlint-disable-next-line no-await-in-loop -- one fake each
      const answer = await callTool(refused, "queue_batch", {
        tasks: [
          { repo: HQ, prompt: "a" },
          { repo: HQ, prompt: "b", pin },
        ],
      });
      expect(answer.error).toBe(true);
      expect(answer.text).toContain(`queue_batch refused: ${text}`);
      expect(refused.creates).toEqual([]);
    }
  });
});

/**
 * Desktop: atlas on its default exclave, az on its work one (never both on one); WSL carries both on its
 * one; Mac alone has gpu. So `atlas`+`az` places on WSL only, and pinned to Desktop it could never place.
 */
function traitMachines(leaderCaps: readonly string[] = [CAPABILITIES.pinAccount, CAPABILITIES.traits]): Machine[] {
  const declared: Record<string, readonly (readonly string[])[]> = {
    "device-desktop": [["atlas"], ["az"]],
    "device-wsl": [["atlas", "az"]],
    "device-mac": [["gpu"]],
  };
  return pinMachines().map((m) =>
    machine({
      ...m,
      // oxlint-disable-next-line no-map-spread -- a fixture, built once per test
      exclaves: (m.exclaves ?? []).map((e, i) => ({ ...e, traits: declared[m.deviceId]?.[i] ?? [] })),
      ...(m.deviceId === "device-desktop" ? { capabilities: leaderCaps } : {}),
    }),
  );
}

function traitRelay(leaderCaps?: readonly string[]): FakeRelay {
  const fake = leaderRelay([], traitMachines(leaderCaps));
  fake.setState({ scheduler: { kind: "ready", deviceId: "device-desktop", term: 3 } });
  fake.accounts = ALIASES;
  return fake;
}

describe("spawn_session requires", () => {
  test("is written only to a leader that advertises traits, before anything is created", async () => {
    const old = traitRelay([CAPABILITIES.pinAccount]);
    const refused = await callAuto(old, { repo: HQ, requires: ["atlas"] });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("leader does not route on requires yet");
    expect(old.creates).toEqual([]);

    const none = traitRelay();
    none.setState({ scheduler: { kind: "none" } });
    const unknown = await callAuto(none, { repo: HQ, requires: ["atlas"] });
    expect(unknown.error).toBe(true);
    expect(unknown.text).toContain("no verified scheduler is leading");
    expect(none.creates).toEqual([]);
  });

  test("a task that requires nothing meets no check and no gate, whatever the leader advertises", async () => {
    const old = traitRelay([CAPABILITIES.pinAccount]);
    const { error } = await callAuto(old, { repo: HQ });
    expect(error).toBe(false);
    expect(old.creates[0]?.spec.requires).toBeUndefined();
  });

  test("a trait no machine declares is refused with the ones that exist, audited by count and never by name", async () => {
    const fake = traitRelay();
    const { text, error, audited } = await callAuto(fake, { repo: HQ, requires: ["atlsa"] });
    expect(error).toBe(true);
    expect(text).toContain("no machine declares the trait atlsa — known: atlas, az, gpu");
    expect(fake.creates).toEqual([]);
    expect(audited).toEqual(["audit enqueue origin=mcp client=mcp refused=unknown_trait requires=1 unknown=1"]);
  });

  test("a known combination is stored as written, and the audit counts it without naming it", async () => {
    const fake = traitRelay();
    const { error, audited } = await callAuto(fake, { repo: HQ, requires: ["atlas", "az"] });
    expect(error).toBe(false);
    expect(fake.creates[0]?.spec.requires).toEqual(["atlas", "az"]);
    expect(audited.join("\n")).not.toContain("atlas");
  });

  test("bounds are the schema's: none empty, at most four", async () => {
    const fake = traitRelay();
    expect((await callAuto(fake, { repo: HQ, requires: [] })).error).toBe(true);
    expect((await callAuto(fake, { repo: HQ, requires: ["a", "b", "c", "d", "e"] })).error).toBe(true);
    expect(fake.creates).toEqual([]);
  });

  test("a pin to a machine whose exclaves each carry only one of the traits could never place, so it is refused", async () => {
    const fake = traitRelay();
    const { text, error, audited } = await callAuto(fake, {
      repo: HQ,
      pin: { machine: "Desktop" },
      requires: ["atlas", "az"],
    });
    expect(error).toBe(true);
    expect(text).toContain("no exclave this task can reach carries atlas and az together");
    // The two exclaves each carry one: named per exclave, not as "Desktop" having both.
    expect(text).toContain(
      "atlas is on Desktop/default, WSL (pinned elsewhere); az is on Desktop/work, WSL (pinned elsewhere)",
    );
    expect(fake.creates).toEqual([]);
    expect(audited).toEqual([
      "audit enqueue origin=mcp client=mcp refused=unreachable_trait requires=2 missing=0 split=1",
    ]);
  });

  test("avoiding the only machine that has the trait is refused; without the avoid it is accepted", async () => {
    const fake = traitRelay();
    const avoided = await callAuto(fake, { repo: HQ, requires: ["gpu"], avoid: ["Mac"] });
    expect(avoided.error).toBe(true);
    expect(avoided.text).toContain("no exclave this task can reach carries gpu");
    expect(avoided.text).toContain("Mac (avoided)");
    expect(fake.creates).toEqual([]);

    const open = await callAuto(fake, { repo: HQ, requires: ["gpu"] });
    expect(open.error).toBe(false);
    expect(fake.creates).toHaveLength(1);
  });

  test("an offline machine's trait still counts: the task waits for it", async () => {
    const offline = traitMachines().map((m) => (m.deviceId === "device-mac" ? machine({ ...m, connected: false }) : m));
    const fake = leaderRelay([], offline);
    fake.setState({ scheduler: { kind: "ready", deviceId: "device-desktop", term: 3 } });
    fake.accounts = ALIASES;
    expect((await callAuto(fake, { repo: HQ, requires: ["gpu"] })).error).toBe(false);
  });
});

describe("queue_batch requires", () => {
  const member = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    repo: HQ,
    prompt: "do it",
    ...extra,
  });

  test("one gate for the whole batch, before any create", async () => {
    const old = traitRelay([CAPABILITIES.pinAccount]);
    const { text, error } = await callTool(old, "queue_batch", { tasks: [member(), member({ requires: ["atlas"] })] });
    expect(error).toBe(true);
    expect(text).toContain("leader does not route on requires yet");
    expect(old.creates).toEqual([]);
  });

  test("a member's unknown trait refuses the whole batch, naming the member", async () => {
    const fake = traitRelay();
    const { text, error } = await callTool(fake, "queue_batch", {
      tasks: [member({ requires: ["atlas"] }), member({ requires: ["atlsa"] })],
    });
    expect(error).toBe(true);
    expect(text).toContain("queue_batch refused: task 2: no machine declares the trait atlsa");
    expect(fake.creates).toEqual([]);
  });

  test("a member that could never place refuses the batch; a placeable one is stored with its traits", async () => {
    const fake = traitRelay();
    const bad = await callTool(fake, "queue_batch", {
      tasks: [member(), member({ requires: ["atlas", "az"], pin: { machine: "Desktop" } })],
    });
    expect(bad.error).toBe(true);
    expect(bad.text).toContain("queue_batch refused: task 2: no exclave this task can reach carries atlas and az");
    expect(fake.creates).toEqual([]);

    const ok = await callTool(fake, "queue_batch", { tasks: [member({ requires: ["atlas", "az"] }), member()] });
    expect(ok.error).toBe(false);
    expect(fake.creates.map((c) => c.spec.requires)).toEqual([["atlas", "az"], undefined]);
  });
});

describe("traits in the tools' answers", () => {
  test("list_machines gives each exclave its traits, and none where there are none", async () => {
    const lazy = new LazyRelay({ create: () => traitRelay() });
    const client = await connectedClient(lazy);
    const machines: { name: string; exclaves: Record<string, unknown>[] }[] = JSON.parse(
      toolText(await client.callTool({ name: "list_machines", arguments: {} })),
    );
    const byName = new Map(machines.map((m) => [m.name, m.exclaves.map((e) => [e.id, e.traits])]));
    expect(byName.get("Desktop")).toEqual([
      ["default", ["atlas"]],
      ["work", ["az"]],
    ]);
    expect(byName.get("Mac")).toEqual([["default", ["gpu"]]]);
    lazy.stop();

    const plain = new LazyRelay({ create: () => leaderRelay([], pinMachines()) });
    const plainClient = await connectedClient(plain);
    const listed: { exclaves: Record<string, unknown>[] }[] = JSON.parse(
      toolText(await plainClient.callTool({ name: "list_machines", arguments: {} })),
    );
    for (const m of listed) for (const e of m.exclaves) expect(e).not.toHaveProperty("traits");
    plain.stop();
  });

  test("get_queue shows what a task requires and which machines declare each trait", async () => {
    const fake = leaderRelay(
      [
        {
          tasks: [
            task({
              id: "t-1",
              state: "ready",
              spec: { repo: ORIGIN, mode: "worktree", requires: ["atlas", "nosuch"] },
            }),
            task({ id: "t-2", state: "ready", spec: { repo: ORIGIN, mode: "worktree" } }),
          ],
          at: 6_000,
        },
      ],
      traitMachines(),
    );
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const { tasks } = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} })));
    expect(tasks[0].requires).toEqual([
      { trait: "atlas", machines: ["Desktop", "WSL"] },
      { trait: "nosuch", machines: [] },
    ]);
    expect(tasks[1]).not.toHaveProperty("requires");
    lazy.stop();
  });
});

describe("keepFree in list_machines", () => {
  test("an exclave advertising keepFree names them; one without shows no field", async () => {
    // oxlint-disable no-map-spread -- a fixture, built once per test
    const machines = traitMachines().map((m) =>
      m.deviceId === "device-wsl"
        ? { ...m, exclaves: (m.exclaves ?? []).map((e) => ({ ...e, keepFree: ["atlas"] })) }
        : m,
    );
    // oxlint-enable no-map-spread
    const fake = leaderRelay([], machines);
    fake.setState({ scheduler: { kind: "ready", deviceId: "device-desktop", term: 3 } });
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const listed: { name: string; exclaves: Record<string, unknown>[] }[] = JSON.parse(
      toolText(await client.callTool({ name: "list_machines", arguments: {} })),
    );
    const byName = new Map(listed.map((m) => [m.name, m.exclaves.map((e) => e.keepFree)]));
    expect(byName.get("WSL")).toEqual([["atlas"]]);
    expect(byName.get("Desktop")).toEqual([undefined, undefined]);
    lazy.stop();
  });
});

describe("trait probes", () => {
  /**
   * Desktop's atlas and az probes fail on `default`, but az is healthy on `work`, which also carries it; WSL's
   * atlas has not been read yet.
   */
  function probedMachines(): Machine[] {
    const at = Math.floor(Date.now() / 1000);
    const status: Record<string, MachineStatus> = {
      "device-desktop": {
        at,
        scan: 1,
        tf: [
          [0, 0],
          [0, 1],
        ],
      },
      "device-wsl": { at, scan: 1, tu: [[0, 0]] },
    };
    return traitMachines().map((m) =>
      machine({
        ...m,
        ...(m.deviceId === "device-desktop"
          ? {
              // oxlint-disable-next-line no-map-spread -- a fixture, built once per test
              exclaves: (m.exclaves ?? []).map((e) => ({
                ...e,
                traits: e.id === "default" ? ["atlas", "az"] : ["az"],
              })),
            }
          : {}),
        ...(status[m.deviceId] === undefined ? {} : { status: status[m.deviceId] }),
      }),
    );
  }

  test("get_queue names the machines whose probe fails on every exclave carrying the trait, and list_machines each exclave's failing and unchecked ones", async () => {
    const fake = leaderRelay(
      [
        {
          tasks: [
            task({ id: "t-1", state: "ready", spec: { repo: ORIGIN, mode: "worktree", requires: ["atlas", "az"] } }),
          ],
          at: 6_000,
        },
      ],
      probedMachines(),
    );
    fake.setState({ scheduler: { kind: "ready", deviceId: "device-desktop", term: 3 } });
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const { tasks } = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} })));
    expect(tasks[0].requires).toEqual([
      { trait: "atlas", machines: ["Desktop", "WSL"], failing: ["Desktop"] },
      { trait: "az", machines: ["Desktop", "WSL"] },
    ]);
    const listed: { name: string; exclaves: Record<string, unknown>[] }[] = JSON.parse(
      toolText(await client.callTool({ name: "list_machines", arguments: {} })),
    );
    const byName = new Map(
      listed.map((m) => [m.name, m.exclaves.map((e) => [e["id"], e["traitsFailing"], e["traitsUnchecked"]])]),
    );
    expect(byName.get("Desktop")).toEqual([
      ["default", ["atlas", "az"], undefined],
      ["work", undefined, undefined],
    ]);
    expect(byName.get("WSL")).toEqual([["default", undefined, ["atlas"]]]);
    lazy.stop();
  });

  test("list_machines lists no unchecked trait for an offline machine, a stale status or a trait without a probe", async () => {
    const at = Math.floor(Date.now() / 1000);
    const machines = traitMachines().map((m) => {
      if (m.deviceId === "device-desktop") return machine({ ...m, status: { at: at - 3600, scan: 1 } });
      if (m.deviceId === "device-wsl")
        return machine({ ...m, connected: false, status: { at, scan: 1, tu: [[0, 0]] } });
      return machine({ ...m, status: { at, scan: 1 } });
    });
    const fake = leaderRelay([], machines);
    fake.setState({ scheduler: { kind: "ready", deviceId: "device-desktop", term: 3 } });
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const listed: { name: string; exclaves: Record<string, unknown>[] }[] = JSON.parse(
      toolText(await client.callTool({ name: "list_machines", arguments: {} })),
    );
    for (const m of listed) {
      for (const e of m.exclaves) {
        expect(e).not.toHaveProperty("traitsUnchecked");
        expect(e).not.toHaveProperty("traitsFailing");
      }
    }
    expect(listed.map((m) => m.name).toSorted()).toEqual(["Desktop", "Mac", "WSL"]);
    lazy.stop();
  });
});

describe("queue_batch", () => {
  const member = (extra: Record<string, unknown> = {}) => ({ repo: "seance", prompt: "do it", ...extra });

  test("a member's agent is gated before any create: one Codex member refuses the batch to a leader without it", async () => {
    const tasks = [member(), member({ agent: "codex", autonomy: "auto" })];
    const refused = leaderRelay([], taggingMachines());
    const answer = await callTool(refused, "queue_batch", { tasks });
    expect(answer.error).toBe(true);
    expect(answer.text).toContain("queue_batch task 2 refused");
    expect(answer.text).toContain("does not run Codex tasks yet");
    expect(refused.creates).toEqual([]);

    const fake = leaderRelay([], codexMachines());
    expect((await callTool(fake, "queue_batch", { tasks })).error).toBe(false);
    expect(fake.creates.map((t) => t.spec.agent)).toEqual([undefined, "codex"]);

    // Every Codex member is gated, not only the first: a checkpoint one refuses the batch to a leader without it.
    const mixed = [member({ agent: "codex", autonomy: "auto" }), member({ agent: "codex" })];
    const older = leaderRelay([], codexMachines());
    const second = await callTool(older, "queue_batch", { tasks: mixed });
    expect(second.error).toBe(true);
    expect(second.text).toContain("queue_batch task 2 refused");
    expect(older.creates).toEqual([]);
  });

  test("a Codex member V1 refuses names its member, before any create", async () => {
    const fake = leaderRelay([], codexMachines());
    const answer = await callTool(fake, "queue_batch", {
      tasks: [member(), member({ agent: "codex", autonomy: "auto", effort: "max", model: "gpt-5-codex" })],
    });
    expect(answer.error).toBe(true);
    expect(answer.text).toContain(`queue_batch refused: task 2: ${codexRefusalText("effort max")}`);
    expect(fake.creates).toEqual([]);
  });

  test("queues the members in order under one batch, resolving refs to the ids it minted", async () => {
    const fake = leaderRelay([], taggingMachines());
    const { text, error } = await callTool(fake, "queue_batch", {
      tasks: [
        member({ ref: "schema", title: "Schema", external_ref: "linear:ENG-1" }),
        member({ ref: "api", after: [{ ref: "schema" }] }),
        member({ after: [{ ref: "api", when: "merged" }, { task: PRED }] }),
      ],
    });
    expect(error).toBe(false);
    const [first, second, third] = fake.creates;
    expect(fake.creates).toHaveLength(3);
    const batchId = first?.spec.batch?.id ?? "";
    expect(batchId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(fake.creates.map((t) => t.spec.batch)).toEqual([
      { id: batchId, index: 1 },
      { id: batchId, index: 2 },
      { id: batchId, index: 3 },
    ]);
    expect(first?.spec.deps).toBeUndefined();
    expect(first?.spec.tags).toEqual({ "creator.ref": "linear:ENG-1" });
    expect(second?.spec).not.toHaveProperty("tags");
    expect(second?.spec.deps).toEqual([{ task: first?.id ?? "", after: "opened" }]);
    expect(third?.spec.deps).toEqual([
      { task: second?.id ?? "", after: "merged" },
      { task: PRED, after: "opened" },
    ]);
    expect(text).toContain(`batch ${batchId}: 3 tasks queued\n`);
    expect(text).toContain(`task 1 (schema): ${first?.id}`);
    expect(text).toContain(`task 3: ${third?.id}`);
    expect(fake.requests).toEqual([]);
  });

  test("the batch's autonomy fills every member that chose no level; steer carries plan mode", async () => {
    const fake = leaderRelay([], reportingMachines());
    const { error } = await callTool(fake, "queue_batch", {
      autonomy: "steer",
      tasks: [member(), member({ autonomy: "checkpoint" }), member({ autonomy: "auto" })],
    });
    expect(error).toBe(false);
    expect(fake.creates.map((t) => [t.spec.autonomy, t.spec.plan])).toEqual([
      ["steer", true],
      ["checkpoint", undefined],
      ["auto", undefined],
    ]);
  });

  test("an unknown key in a member, its after or its pin refuses the batch by name before anything is stored", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ tasks: [member(), member({ plan: true })] }, 'tasks.1: Unrecognized key: "plan"'],
      [{ tasks: [member({ after: [{ task: PRED, after: "merged" }] })] }, 'tasks.0.after.0: Unrecognized key: "after"'],
      [
        { tasks: [member({ pin: { machine: "Linux Box", exclaves: "work" } })] },
        'tasks.0.pin: Unrecognized key: "exclaves"',
      ],
      [{ tasks: [member()], plan: true }, 'Unrecognized key: "plan"'],
    ];
    for (const [args, text] of cases) {
      const fake = leaderRelay([], reportingMachines());
      // oxlint-disable-next-line no-await-in-loop -- one call each
      const answer = await callTool(fake, "queue_batch", args);
      expect(answer.error).toBe(true);
      expect(answer.text).toContain("Invalid arguments for tool queue_batch");
      expect(answer.text).toContain(text);
      expect(fake.creates).toEqual([]);
    }
  });

  test("a caller still sending an order or a limit is refused, not given a plain group; auto or none is fine", async () => {
    for (const extra of [
      { strategy: "sequential" },
      { strategy: "parallel", max: 2 },
      { strategy: "bogus" },
      { max: 1 },
    ]) {
      const fake = leaderRelay();
      const refused = await callTool(fake, "queue_batch", { ...extra, tasks: [member(), member()] });
      expect(refused.error).toBe(true);
      expect(refused.text).toContain("no longer orders or limits");
      expect(refused.text).toContain("after");
      expect(fake.creates).toEqual([]);
    }
    const fake = leaderRelay();
    const ok = await callTool(fake, "queue_batch", { strategy: "auto", tasks: [member(), member()] });
    expect(ok.error).toBe(false);
    for (const t of fake.creates) expect(t.spec.batch).not.toHaveProperty("strategy");
  });

  test("a bad ref, a task waiting on itself, or an ambiguous edge refuses the whole batch before anything is stored", async () => {
    const cases: [Record<string, unknown>[], string][] = [
      [
        [member({ after: [{ ref: "later" }] }), member({ ref: "later" })],
        'task 1: after ref "later" is not the ref of an earlier task',
      ],
      [[member({ ref: "me", after: [{ ref: "me" }] })], 'task 1: after ref "me" is not the ref of an earlier task'],
      [[member({ ref: "a" }), member({ ref: "a" })], 'task 2: ref "a" is empty or already used'],
      [[member({ ref: "" })], 'task 1: ref "" is empty or already used'],
      [[member({ after: [{}] })], "task 1: each after entry names exactly one of task and ref"],
      [
        [member({ ref: "a" }), member({ after: [{ ref: "a", task: PRED }] })],
        "task 2: each after entry names exactly one",
      ],
      [[member(), member({ until: "reported", prompt: "" })], 'task 2: until "reported" needs a prompt'],
      [
        [member(), member({ external_ref: "linear:ENG-1", external_ref_url: "http://x" })],
        "task 2: external_ref_url must be an https: URL",
      ],
      [
        [member(), member({ external_ref: "PR #1", external_ref_url: "https://x.example/1" })],
        "task 2: external_ref must be source:id",
      ],
      [[member(), member({ external_ref_url: "https://x.example/1" })], "task 2: external_ref_url needs external_ref"],
    ];
    for (const [tasks, text] of cases) {
      const fake = leaderRelay([], reportingMachines());
      // oxlint-disable-next-line no-await-in-loop -- one fake each
      const answer = await callTool(fake, "queue_batch", { tasks });
      expect(answer.error).toBe(true);
      expect(answer.text).toContain(text);
      expect(fake.creates).toEqual([]);
      expect(fake.started).toBe(0);
    }
  });

  test("a leader that does not take task tags refuses the batch naming the member that carries one", async () => {
    const fake = leaderRelay([], reportingMachines());
    const { text, error } = await callTool(fake, "queue_batch", {
      tasks: [member(), member({ external_ref: "linear:ENG-1" })],
    });
    expect(error).toBe(true);
    expect(text).toContain("task 2 refused: the scheduler's leader does not take task tags yet");
    expect(text).toContain("retry without external_ref");
    expect(fake.creates).toEqual([]);
  });

  test("an unknown repo on any member refuses the batch before the first create", async () => {
    const fake = leaderRelay();
    const { text, error } = await callTool(fake, "queue_batch", {
      tasks: [member(), member({ repo: "nope" })],
    });
    expect(error).toBe(true);
    expect(text).toContain('task 2: no repo "nope" for the fleet');
    expect(fake.creates).toEqual([]);
  });

  test("a create that fails stops the batch and names the member, with the ids that had already queued", async () => {
    const fake = leaderRelay();
    fake.onCreate = () =>
      fake.creates.length === 2 ? { ok: false, code: "store_full" } : { ok: true, landedEarlier: false };
    const { text, error } = await callTool(fake, "queue_batch", {
      tasks: [member(), member(), member()],
    });
    expect(error).toBe(true);
    expect(fake.creates).toHaveLength(2);
    expect(text).toContain("queue_batch failed at task 2 of 3");
    expect(text).toContain(`already queued: ${fake.creates[0]?.id}`);
    expect(text).toContain(storeErrorText("store_full"));
  });

  test("a failed create keeps the account echoes of the members that had queued, and none for those that had not", async () => {
    const fake = pinRelay();
    fake.onCreate = () =>
      fake.creates.length === 2 ? { ok: false, code: "store_full" } : { ok: true, landedEarlier: false };
    const { text, error } = await callTool(fake, "queue_batch", {
      tasks: [
        { repo: HQ, prompt: "a", pin: { account: "personal" } },
        { repo: HQ, prompt: "b" },
        { repo: HQ, prompt: "c", pin: { account: "personal" } },
      ],
    });
    expect(error).toBe(true);
    expect(text).toContain("queue_batch failed at task 2 of 3");
    expect(text).toContain(`task 1: pinned to account ${PERSONAL} (${EMAIL})`);
    expect(text).not.toContain("task 3: pinned");
  });

  test("a failed auto create does not claim the task was pinned", async () => {
    const fake = pinRelay();
    fake.onCreate = () => ({ ok: false, code: "store_full" });
    const answer = await callAuto(fake, { repo: HQ, pin: { account: "personal" } });
    expect(answer.error).toBe(true);
    expect(answer.text).not.toContain("pinned to account");
  });

  test("reported tasks need a leader that advertises them, as spawn_session does", async () => {
    const old = leaderRelay();
    const { text, error } = await callTool(old, "queue_batch", {
      tasks: [member(), member({ until: "reported" })],
    });
    expect(error).toBe(true);
    expect(text).toContain("leader does not take until: reported / after: done yet");
    expect(old.creates).toEqual([]);

    const current = leaderRelay([], reportingMachines());
    const ok = await callTool(current, "queue_batch", {
      tasks: [member(), member({ until: "reported", after: [{ task: PRED, when: "done" }] })],
    });
    expect(ok.error).toBe(false);
    expect(current.creates[1]?.spec.prompt).toBe(withReportInstruction("do it"));
  });

  test("with no leader the batch still queues and says it waits", async () => {
    const fake = leaderRelay();
    fake.setState({ scheduler: { kind: "none" } });
    const { text, error } = await callTool(fake, "queue_batch", { tasks: [member()] });
    expect(error).toBe(false);
    expect(text).toContain("No scheduler is leading right now");
  });
});

describe("get_queue", () => {
  test("lists the leader's tasks with state, placement and the decision's one line", async () => {
    const fake = leaderRelay([
      { tasks: [running, task({ id: "t-2", spec: { repo: ORIGIN, mode: "worktree", prompt: "next" } })], at: 6_000 },
    ]);
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const result = await client.callTool({ name: "get_queue", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(toolText(result))).toEqual({
      at: new Date(6_000).toISOString(),
      holds: [],
      tasks: [
        {
          id: "t-1",
          state: "running",
          repo: ORIGIN,
          createdAt: new Date(4_000).toISOString(),
          placement: { machine: "Linux Box", deviceId: "device-2", exclave: "work", clone: "seance", window: "fix-it" },
          decision: "chose Linux Box/work (lowest score, 0.30); Laptop/default: not signed in",
        },
        { id: "t-2", state: "ready", repo: ORIGIN, prompt: "next", createdAt: new Date(4_000).toISOString() },
      ],
    });
    expect(fake.requests.map((r) => `${r.op}@${r.deviceId}`)).toEqual([`queue@${SCHEDULER_ID}`]);
    lazy.stop();
  });

  test("names a task's autonomy level only off the default, and reads plan alone as steer", async () => {
    const at = (id: string, fields: Pick<Task["spec"], "autonomy" | "plan">) =>
      task({ id, state: "ready", spec: { repo: ORIGIN, mode: "worktree", ...fields } });
    const fake = leaderRelay([
      {
        tasks: [
          at("t-1", { autonomy: "auto" }),
          at("t-2", { autonomy: "steer", plan: true }),
          at("t-3", { plan: true }),
          at("t-4", { autonomy: "checkpoint" }),
          at("t-5", {}),
        ],
        at: 6_000,
      },
    ]);
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const { tasks } = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} })));
    expect(tasks.map((t: { autonomy?: unknown }) => t.autonomy)).toEqual([
      "auto",
      "steer",
      "steer",
      undefined,
      undefined,
    ]);
    lazy.stop();
  });

  test("shows a task's pin and avoided machines, naming each machine where the fleet knows it and an account by email", async () => {
    const pinned = (id: string, pin: NonNullable<Task["spec"]["pin"]>, avoid?: readonly string[]) =>
      task({
        id,
        state: "ready",
        spec: { repo: ORIGIN, mode: "worktree", pin, ...(avoid === undefined ? {} : { avoid }) },
      });
    const [mac, linux] = autoMachines();
    const machines = [
      mac ?? machine(),
      machine({
        ...linux,
        exclaves: [{ ...exclave("work"), accountId: "org-b:acct-2", email: "owner@example.com" }],
      }),
    ];
    const fake = leaderRelay(
      [
        {
          tasks: [
            pinned("t-1", { deviceId: "device-2", account: "org-b:acct-2" }, ["device-1", "device-gone"]),
            pinned("t-2", { deviceId: "device-gone" }),
            pinned("t-3", { account: "org-z:0123456789ab" }),
            task({ id: "t-4", state: "ready" }),
            // Off the registry, but the decision's candidates still name it.
            {
              ...pinned("t-5", { deviceId: "device-lost" }),
              decision: {
                ...decision,
                candidates: [
                  {
                    deviceId: "device-lost",
                    machine: "Lost Box",
                    exclave: "default",
                    rejected: [{ code: "auth_missing" }],
                  },
                ],
              },
            },
          ],
          at: 6_000,
        },
      ],
      machines,
    );
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const { tasks } = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} })));
    expect(tasks.map((t: { pin?: unknown }) => t.pin)).toEqual([
      { machine: "Linux Box", deviceId: "device-2", account: "owner@example.com", accountId: "org-b:acct-2" },
      { deviceId: "device-gone" },
      // No machine reports it and no record names it: a short id.
      { account: "acct 01234567", accountId: "org-z:0123456789ab" },
      undefined,
      { machine: "Lost Box", deviceId: "device-lost" },
    ]);
    expect(tasks[0].avoid).toEqual([{ machine: "Laptop", deviceId: "device-1" }, { deviceId: "device-gone" }]);
    expect(tasks[1]).not.toHaveProperty("avoid");
    // Pins name accounts, so one listing; none is aliased here.
    expect(fake.accountLists).toBe(1);
    lazy.stop();
  });

  test("names a pinned or held account by its alias, and lists nothing for a queue that names no account", async () => {
    const machines = [machine({ exclaves: [signedIn("default", PERSONAL), signedIn("work", EMPLOYER)] })];
    const fake = leaderRelay(
      [
        {
          tasks: [
            task({ id: "t-1", state: "ready", spec: { repo: ORIGIN, mode: "worktree", pin: { account: PERSONAL } } }),
          ],
          holds: [{ account: EMPLOYER, until: "resume", at: 5_000 }],
          at: 6_000,
        },
      ],
      machines,
    );
    fake.accounts = [{ accountId: PERSONAL, alias: "personal", version: 1 }];
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const parsed = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} })));
    expect(parsed.tasks[0].pin).toEqual({ account: "personal", accountId: PERSONAL });
    expect(parsed.holds[0]).toMatchObject({ account: `${EMAIL} (org org-b)`, accountId: EMPLOYER });
    expect(fake.accountLists).toBe(1);
    lazy.stop();

    // A fresh socket, and a queue naming no account: no listing at all.
    const bare = leaderRelay([{ tasks: [task({ id: "t-2", state: "ready" })], at: 7_000 }], machines);
    bare.accounts = ALIASES;
    const bareLazy = new LazyRelay({ create: () => bare });
    await (await connectedClient(bareLazy)).callTool({ name: "get_queue", arguments: {} });
    expect(bare.accountLists).toBe(0);
    bareLazy.stop();
  });

  test("a finished task has no prompt key, and its placement's window still names it", async () => {
    const finished = task({
      id: "t-9",
      state: "done",
      doneBy: "session",
      assignment: { deviceId: "device-2", exclave: "work", clone: "seance", window: "fix-the-flaky-test" },
    });
    const fake = leaderRelay([{ tasks: [finished], at: 6_000 }]);
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const result = await client.callTool({ name: "get_queue", arguments: {} });
    const [listed] = JSON.parse(toolText(result)).tasks;
    expect(listed).not.toHaveProperty("prompt");
    expect(listed.placement.window).toBe("fix-the-flaky-test");
    lazy.stop();
  });

  test("a failed task's line words a scheduler code and keeps a daemon refusal's own message", async () => {
    const failed = (id: string, code: string, message: string) =>
      task({ id, state: "failed", failure: { code, message } });
    const fake = leaderRelay([
      {
        tasks: [
          failed("t-1", "dispatch_unconfirmed", "the launch ledger no longer reaches back to its reservation"),
          failed("t-2", "repo_not_found", "no such repo"),
          // The leader's own record: its exit status rides beside the message, so the line words it.
          task({
            id: "t-3",
            state: "failed",
            failure: {
              code: "session_failed",
              message: "its session exited with status 137 and reported no pull request",
              exit: 137,
            },
          }),
          // A closed window says all its message does, so the line is the wording alone.
          task({
            id: "t-5",
            state: "failed",
            failure: {
              code: "session_closed",
              message: "its window was closed before its session ended and it reported no pull request",
            },
          }),
          // With the machine's OOM verdict beside it, the line says what the kernel counted.
          task({
            id: "t-4",
            state: "failed",
            failure: {
              code: "session_failed",
              message: "its session exited with status 137 and reported no pull request",
              exit: 137,
              oomKill: true,
            },
          }),
        ],
        at: 6_000,
      },
    ]);
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const result = await client.callTool({ name: "get_queue", arguments: {} });
    const { tasks } = JSON.parse(toolText(result));
    expect(tasks.map((t: { failure: string }) => t.failure)).toEqual([
      `dispatch_unconfirmed: ${taskFailureText("dispatch_unconfirmed")} (the launch ledger no longer reaches back to its reservation)`,
      "repo_not_found: no such repo",
      "session_failed: its session was killed (SIGKILL), possibly out of memory, and reported no pull request",
      "session_closed: its session was gone before it exited (its window was closed, or its machine or tmux server stopped) and it reported no pull request",
      "session_failed: its session was killed (SIGKILL), out of memory (the kernel's OOM killer fired as it died), and reported no pull request",
    ]);
    lazy.stop();
  });

  test("shows what holds dispatch, and which tasks are escalated, waiting on someone, or marked done by hand", async () => {
    const [mac, linux] = autoMachines();
    // One person on two orgs: one email, one account half, so each label carries its org.
    const machines = [
      machine({ ...mac, exclaves: [{ ...exclave("default"), accountId: "org-c:acct-2", email: "owner@example.com" }] }),
      machine({ ...linux, exclaves: [{ ...exclave("work"), accountId: "org-b:acct-2", email: "owner@example.com" }] }),
    ];
    const fake = leaderRelay(
      [
        {
          tasks: [
            task({
              id: "t-1",
              state: "needs-input",
              escalated: true,
              needsInputSince: 4_500,
              inputReason: "permission",
              inputTool: "Bash",
            }),
            task({ id: "t-2", state: "done", doneBy: "manual" }),
            task({ id: "t-3", state: "done", doneBy: "session" }),
            task({
              id: "t-4",
              state: "ready",
              flag: { reason: "stuck", note: "the same error four times, SECRET-NOTE", at: 4_000 },
              spec: { repo: ORIGIN, mode: "worktree", pin: { account: "org-c:acct-2" } },
            }),
          ],
          holds: [
            { until: "resume", at: 5_000 },
            { account: "org-b:acct-2", until: "reset", at: 5_500, resumeAt: 9_000 },
            { account: "org-z:0123456789ab", until: "resume", at: 5_600 },
            { account: "org-y:0123456789cd", until: "resume", at: 5_700 },
          ],
          at: 6_000,
        },
      ],
      machines,
    );
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const parsed = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} })));
    expect(parsed.holds).toEqual([
      { until: "resume", since: new Date(5_000).toISOString() },
      {
        account: "owner@example.com (org org-b)",
        accountId: "org-b:acct-2",
        until: "reset",
        since: new Date(5_500).toISOString(),
        resumeAt: new Date(9_000).toISOString(),
      },
      // No machine reports either: short ids, tagged against each other.
      {
        account: "acct 01234567 (org org-z)",
        accountId: "org-z:0123456789ab",
        until: "resume",
        since: new Date(5_600).toISOString(),
      },
      {
        account: "acct 01234567 (org org-y)",
        accountId: "org-y:0123456789cd",
        until: "resume",
        since: new Date(5_700).toISOString(),
      },
    ]);
    const [stuck, manual, finished, pinned] = parsed.tasks;
    expect(stuck).toMatchObject({
      escalated: true,
      needsInputSince: new Date(4_500).toISOString(),
      inputReason: "permission",
    });
    // The closed kind only: a tool name is not carried into another agent's context.
    expect(stuck).not.toHaveProperty("inputTool");
    expect(manual).not.toHaveProperty("inputReason");
    // The custodian's flag by its closed reason only: the note is model-written from pane text.
    expect(pinned.flag).toBe("stuck");
    expect(JSON.stringify(parsed)).not.toContain("SECRET-NOTE");
    expect(manual).not.toHaveProperty("flag");
    expect(manual.doneBy).toBe("manual");
    expect(finished.doneBy).toBe("session");
    expect(pinned.pin).toEqual({ account: "owner@example.com (org org-c)", accountId: "org-c:acct-2" });
    // One listing for every label in the call: the PWA shares that budget.
    expect(fake.accountLists).toBe(1);
    lazy.stop();
  });

  test("shows a task's dependencies, stack, batch, reported settle and ref", async () => {
    const batch = { id: "b-1", index: 2 } as const;
    const fake = leaderRelay([
      {
        tasks: [
          task({
            id: "t-1",
            state: "blocked",
            spec: {
              repo: ORIGIN,
              mode: "worktree",
              until: "reported",
              batch,
              deps: [{ task: "t-0", after: "done" }],
              tags: {
                "creator.ref": "linear:ENG-9",
                "creator.ref-url": "https://linear.app/x/issue/ENG-9",
                "creator.secret-note": "SECRET-TAG",
                "owner.label": "mine",
                "scheduler.x": "SECRET-SCHED",
              },
            },
          }),
          task({ id: "t-2", state: "running", merged: true, stack: { task: "t-0", on: "branch" } }),
          task({ id: "t-3", state: "done", doneBy: "reported", stack: { task: "t-0", on: "nothing" } }),
        ],
        at: 6_000,
      },
    ]);
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const { tasks } = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} })));
    expect(tasks[0]).toMatchObject({
      until: "reported",
      after: [{ task: "t-0", when: "done" }],
      tags: { "creator.ref": "linear:ENG-9", "owner.label": "mine" },
    });
    // The allowlist alone: no URL, no opaque creator key, no scheduler key, in the serialized answer.
    const text = JSON.stringify(tasks[0]);
    for (const hidden of ["ref-url", "linear.app", "SECRET-TAG", "SECRET-SCHED"]) expect(text).not.toContain(hidden);
    expect(tasks[0]).not.toHaveProperty("linear");
    expect(tasks[0].batch).toEqual({ id: "b-1", index: 2 });
    expect(tasks[1].merged).toBe(true);
    // What its worktree started from: the predecessor's branch, or the default branch and why.
    expect(tasks[1].stackedOn).toEqual({ task: "t-0", base: "branch" });
    expect(tasks[2].stackedOn).toEqual({ task: "t-0", base: "nothing" });
    expect(tasks[0]).not.toHaveProperty("stackedOn");
    expect(tasks[2].doneBy).toBe("reported");
    expect(tasks[2]).not.toHaveProperty("until");
    lazy.stop();
  });

  test("with no leader it says so, and a refusal is worded", async () => {
    const none = fakeRelay(autoMachines());
    const lazy = new LazyRelay({ create: () => none });
    const client = await connectedClient(lazy);
    const result = await client.callTool({ name: "get_queue", arguments: {} });
    expect(result.isError).toBe(true);
    expect(toolText(result)).toStartWith("get_queue unavailable: no scheduler is leading");
    lazy.stop();

    const busy = leaderRelay([{ ok: false, code: "not_ready", message: "loading" }]);
    const lazyBusy = new LazyRelay({ create: () => busy });
    const busyClient = await connectedClient(lazyBusy);
    const refused = await busyClient.callTool({ name: "get_queue", arguments: {} });
    expect(toolText(refused)).toContain("get_queue failed (not_ready): the scheduler is still taking over");
    lazyBusy.stop();
  });

  test("both scheduler tools tell the agent the queue survives a leader change", async () => {
    const lazy = new LazyRelay({ create: () => fakeRelay([]) });
    const client = await connectedClient(lazy);
    const { tools } = await client.listTools();
    for (const name of ["spawn_session", "get_queue"]) {
      const description = tools.find((tool) => tool.name === name)?.description ?? "";
      expect(description).toContain("is held by the relay");
      expect(description).toContain("survives leader changes (every relay deploy and daemon self-update)");
      expect(description).not.toContain("backlog");
    }
    expect(tools.find((tool) => tool.name === "get_queue")?.annotations?.readOnlyHint).toBe(true);
    lazy.stop();
  });
});

describe("tool input schemas", () => {
  /** Every object schema in a JSON schema, with its path. */
  function objects(schema: unknown, path: string): { path: string; node: Record<string, unknown> }[] {
    if (typeof schema !== "object" || schema === null) return [];
    const node = Object.fromEntries(Object.entries(schema));
    const nested = Object.entries(node).flatMap(([key, value]) =>
      Array.isArray(value)
        ? value.flatMap((item, i) => objects(item, `${path}.${key}[${i}]`))
        : objects(value, `${path}.${key}`),
    );
    return node.type === "object" ? [{ path, node }, ...nested] : nested;
  }

  test("every tool lists additionalProperties: false at every object level, and none takes plan", async () => {
    const lazy = new LazyRelay({ create: () => fakeRelay([]) });
    const client = await connectedClient(lazy);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(10);
      const open = tools.flatMap((tool) =>
        objects(tool.inputSchema, tool.name)
          .filter(({ node }) => node.additionalProperties !== false)
          .map(({ path }) => path),
      );
      expect(open).toEqual([]);
      // Nested objects are checked too, not only the top level.
      const spawn = tools.find((tool) => tool.name === "spawn_session");
      expect(objects(spawn?.inputSchema, "spawn_session").map(({ path }) => path)).toEqual(
        expect.arrayContaining(["spawn_session.properties.pin", "spawn_session.properties.after.items"]),
      );
      expect(JSON.stringify(tools.map((tool) => tool.inputSchema))).not.toContain('"plan"');
    } finally {
      lazy.stop();
    }
  });

  test("a tool with no input refuses arguments as a tool error, not a protocol error", async () => {
    const lazy = new LazyRelay({ create: () => fakeRelay([]) });
    const client = await connectedClient(lazy);
    try {
      const result = await client.callTool({ name: "get_queue", arguments: { all: true } });
      expect(result.isError).toBe(true);
      expect(toolText(result)).toContain('Invalid arguments for tool get_queue: Unrecognized key: "all"');
    } finally {
      lazy.stop();
    }
  });
});

describe("report_task_done", () => {
  async function call(result: Awaited<ReturnType<typeof reportDone>>): Promise<{ text: string; error: boolean }> {
    const lazy = new LazyRelay({ create: () => fakeRelay([]) });
    const client = await connectedClient(
      lazy,
      null,
      () => {},
      () => Promise.resolve(result),
    );
    const reply = await client.callTool({ name: "report_task_done", arguments: {} });
    lazy.stop();
    return { text: toolText(reply), error: reply.isError === true };
  }

  test("is always offered, takes no input, and is not read-only", async () => {
    const lazy = new LazyRelay({ create: () => fakeRelay([]) });
    const client = await connectedClient(lazy);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "report_task_done");
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?.description).toContain("when the task's prompt asks you to");
    // A PR-less session whose work went to a task it queued is told to report too.
    expect(tool?.description).toContain("opened no pull request");
    lazy.stop();
  });

  test("an accepted report is a plain answer; a refusal or a missing daemon is a tool error carrying the reason", async () => {
    expect(await call({ ok: true, text: "reported to the scheduler" })).toEqual({
      text: "reported to the scheduler",
      error: false,
    });
    expect(
      await call({ ok: false, text: "this session runs no scheduler task, so there is nothing to report" }),
    ).toEqual({
      text: "this session runs no scheduler task, so there is nothing to report",
      error: true,
    });
    expect((await call({ ok: false, text: "the local daemon is not running" })).error).toBe(true);
  });
});

describe("send_message", () => {
  const TO = "t-0123456789abcdef";

  async function client(
    sendMsg: typeof sendMessage,
  ): Promise<{ readonly client: Awaited<ReturnType<typeof connectedClient>>; readonly stop: () => void }> {
    const lazy = new LazyRelay({ create: () => fakeRelay([]) });
    const connected = await connectedClient(lazy, null, () => {}, undefined, undefined, undefined, undefined, sendMsg);
    return { client: connected, stop: () => lazy.stop() };
  }

  test("is always offered, not read-only, and names the caps, the rate and the routing", async () => {
    const { client: c, stop } = await client(() => Promise.resolve({ ok: true, text: "" }));
    try {
      const { tools } = await c.listTools();
      const tool = tools.find((t) => t.name === "send_message");
      expect(tool?.annotations?.readOnlyHint).toBe(false);
      expect(tool?.description).toContain("8192");
      expect(tool?.description).toContain("65536");
      expect(tool?.description).toContain("40000 bytes once JSON-escaped");
      expect(tool?.description).toContain("receipt note");
      expect(tool?.description).toContain("through the scheduler");
      expect(tool?.description).not.toContain("never leaves the machine");
      expect(tool?.description).toContain("never logged");
      expect(tool?.description).toContain("20 messages a minute");
    } finally {
      stop();
    }
  });

  test("passes its arguments to the sender; a delivery is a plain answer and a refusal is a tool error", async () => {
    const seen: unknown[] = [];
    const answers = [
      { ok: true, text: "delivered to task" },
      { ok: false, text: "task is not running on this machine" },
    ];
    const { client: c, stop } = await client((message) => {
      seen.push(message);
      return Promise.resolve(answers.shift() ?? { ok: false, text: "unexpected" });
    });
    try {
      const sent = await c.callTool({
        name: "send_message",
        arguments: { to: TO, kind: "question", text: "what file are you in?", inReplyTo: "abc" },
      });
      expect(sent.isError).not.toBe(true);
      expect(toolText(sent)).toBe("delivered to task");
      const refused = await c.callTool({ name: "send_message", arguments: { to: TO, kind: "note", text: "hi" } });
      expect(refused.isError).toBe(true);
      expect(toolText(refused)).toBe("task is not running on this machine");
      // `inReplyTo` is carried only when given.
      expect(seen).toEqual([
        { to: TO, kind: "question", text: "what file are you in?", inReplyTo: "abc" },
        { to: TO, kind: "note", text: "hi" },
      ]);
    } finally {
      stop();
    }
  });

  test("the tool hands the sender a route gate that the verified leader's capability decides", async () => {
    const gates: (RouteGate | undefined)[] = [];
    const { client: c, stop } = await client((_message, opts) => {
      gates.push(opts?.routeGate);
      return Promise.resolve({ ok: true, text: "sent" });
    });
    try {
      await c.callTool({ name: "send_message", arguments: { to: TO, kind: "note", text: "hi" } });
      expect(gates).toHaveLength(1);
      expect(typeof gates[0]).toBe("function");
    } finally {
      stop();
    }
  });

  describe("messageRouteGate", () => {
    async function gate(
      machines: readonly Machine[],
      leading: boolean,
      need: Parameters<RouteGate>[0] = "route",
    ): Promise<Awaited<ReturnType<RouteGate>>> {
      const fake = fakeRelay(machines, () => new Error("unexpected op"));
      if (leading) fake.setState({ scheduler: LEADING });
      const lazy = new LazyRelay({ create: () => fake });
      try {
        return await messageRouteGate(relayFleet(lazy))(need);
      } finally {
        lazy.stop();
      }
    }
    const capable = (): Machine[] => {
      const [leader, box] = autoMachines();
      return [machine({ ...leader, capabilities: [CAPABILITIES.messageRoute] }), machine({ ...box })];
    };

    test("passes only when a verified leader advertises messageRoute", async () => {
      expect(await gate(capable(), true)).toEqual({ ok: true });
    });

    test("a leader without the capability is told to update, and nothing is sent", async () => {
      const [leader, box] = autoMachines();
      const result = await gate([machine({ ...leader }), machine({ ...box })], true);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.text).toContain("`seance update`");
        expect(result.text).toContain("nothing was sent");
      }
    });

    test("a reply needs messageReply, which messageRoute alone does not give, and the refusal says replies", async () => {
      const [leader, box] = autoMachines();
      const routeOnly = await gate(capable(), true, "reply");
      expect(routeOnly.ok).toBe(false);
      if (!routeOnly.ok) {
        expect(routeOnly.text).toContain("route replies");
        expect(routeOnly.text).toContain("`seance update`");
      }
      const both = [
        machine({ ...leader, capabilities: [CAPABILITIES.messageRoute, CAPABILITIES.messageReply] }),
        machine({ ...box }),
      ];
      expect(await gate(both, true, "reply")).toEqual({ ok: true });
      expect(await gate(both, true, "route")).toEqual({ ok: true });
      // A leader with only messageReply still cannot route a message by task.
      const replyOnly = [machine({ ...leader, capabilities: [CAPABILITIES.messageReply] }), machine({ ...box })];
      expect((await gate(replyOnly, true, "route")).ok).toBe(false);
      // Nor does either let a leader that predates it take a session's own id.
      const byId = await gate(both, true, "session");
      expect(byId).toMatchObject({ ok: false, text: expect.stringContaining("messages by a session's own id") });
      const newer = [machine({ ...leader, capabilities: [CAPABILITIES.messageSession] }), machine({ ...box })];
      expect(await gate(newer, true, "session")).toEqual({ ok: true });
    });

    test("no verified leader is its own refusal, and a capable machine that is not leading counts for nothing", async () => {
      const result = await gate(capable(), false);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.text).toContain("no verified scheduler is leading");
    });
  });

  test("`to` is optional, so a reply by handle is passed on with no `to` and a gate that asks for it", async () => {
    const seen: unknown[] = [];
    const { client: c, stop } = await client((message) => {
      seen.push(message);
      return Promise.resolve({ ok: true, text: "sent" });
    });
    try {
      const { tools } = await c.listTools();
      const tool = tools.find((t) => t.name === "send_message");
      expect(JSON.stringify(tool?.inputSchema)).toContain("inReplyTo");
      expect(tool?.inputSchema.required).not.toContain("to");
      expect(tool?.description).toContain("by `inReplyTo` alone");
      expect(tool?.description).not.toContain("only when this session has a task");
      const reply = await c.callTool({
        name: "send_message",
        arguments: { kind: "note", text: "src/a.ts", inReplyTo: "5f0c1c1e-8a5f-4d3a-9d6e-0a3f4a2b7c11" },
      });
      expect(reply.isError).not.toBe(true);
      expect(seen).toEqual([{ kind: "note", text: "src/a.ts", inReplyTo: "5f0c1c1e-8a5f-4d3a-9d6e-0a3f4a2b7c11" }]);
    } finally {
      stop();
    }
  });

  test("the strict schema refuses an unknown key, an unknown kind and empty text", async () => {
    const { client: c, stop } = await client(() => Promise.resolve({ ok: true, text: "sent" }));
    try {
      const extra = await c.callTool({
        name: "send_message",
        arguments: { to: TO, kind: "note", text: "hi", pane: "%1" },
      });
      expect(extra.isError).toBe(true);
      expect(toolText(extra)).toContain("Unrecognized key");
      const kind = await c.callTool({ name: "send_message", arguments: { to: TO, kind: "shout", text: "hi" } });
      expect(kind.isError).toBe(true);
      const empty = await c.callTool({ name: "send_message", arguments: { to: TO, kind: "note", text: "" } });
      expect(empty.isError).toBe(true);
    } finally {
      stop();
    }
  });
});

describe("watch_github and unwatch_github", () => {
  const PR = "https://github.com/acme/widgets/pull/42";
  const ID = "5f0c1c1e-8a5f-4d3a-9d6e-0a3f4a2b7c11";

  test("are always offered, and the watch's description says to end the turn, not poll, and what replaces it", async () => {
    const lazy = new LazyRelay({ create: () => fakeRelay([]) });
    try {
      const c = await connectedClient(lazy);
      const { tools } = await c.listTools();
      const watch = tools.find((t) => t.name === "watch_github");
      expect(watch?.annotations?.readOnlyHint).toBe(false);
      expect(watch?.annotations?.idempotentHint).toBe(false);
      expect(watch?.description).toContain("end your turn");
      expect(watch?.description).toContain("Do not poll the same target");
      expect(watch?.description).toContain("replaces its watch");
      expect(watch?.description).toContain("after 24 h");
      expect(watch?.description).toContain("inbox mod");
      // Review activity: opt-in, never the fleet's own user, so agents review each other by message.
      expect(watch?.description).toContain("`comments` (a PR only, opt-in)");
      expect(watch?.description).toContain("review between agents goes by `send_message`");
      expect(watch?.description).toContain("After 10 notes in a row");
      expect(watch?.inputSchema.required).toEqual(["url"]);
      expect(Object.keys(watch?.inputSchema.properties ?? {})).toEqual(["url", "head", "comments"]);
      // A whole repository: every account counts, so a session says which writes are its own.
      expect(watch?.description).toContain("Or a whole repository (https://github.com/<owner>/<repo>)");
      expect(watch?.description).toContain("your own GitHub user included");
      expect(watch?.description).toContain("at most every 5 minutes");
      const declare = tools.find((t) => t.name === "declare_github_write");
      expect(declare?.inputSchema.required).toEqual(["id", "writes"]);
      expect(declare?.description).toContain("exactly one change of that kind");
      expect(tools.find((t) => t.name === "unwatch_github")?.inputSchema.required).toEqual(["id"]);
    } finally {
      lazy.stop();
    }
  });

  test("pass their arguments and a gate to the client; a watch is a plain answer and a refusal a tool error", async () => {
    const adds: unknown[] = [];
    const gates: WatchGate[] = [];
    const removes: string[] = [];
    const declares: unknown[] = [];
    const client: WatchClient = {
      add: (request, gate) => {
        adds.push(request);
        gates.push(gate);
        return Promise.resolve(
          adds.length === 1 ? { ok: true, id: ID, kind: "pr", text: "watching" } : { ok: false, text: "not watched" },
        );
      },
      remove: (id) => {
        removes.push(id);
        return Promise.resolve({ ok: false, text: "no such watch" });
      },
      declare: (request) => {
        declares.push(request);
        return Promise.resolve(declares.length === 1 ? { ok: true, text: "declared" } : { ok: false, text: "no" });
      },
    };
    const lazy = new LazyRelay({ create: () => fakeRelay([]) });
    try {
      const c = await connectedClient(
        lazy,
        null,
        () => {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        client,
      );
      const made = await c.callTool({ name: "watch_github", arguments: { url: PR, head: "a".repeat(40) } });
      expect(made.isError).not.toBe(true);
      expect(toolText(made)).toBe("watching");
      const refused = await c.callTool({ name: "watch_github", arguments: { url: PR, comments: true } });
      expect(refused.isError).toBe(true);
      expect(toolText(refused)).toBe("not watched");
      await c.callTool({ name: "watch_github", arguments: { url: PR, comments: false } });
      expect(adds).toEqual([{ url: PR, head: "a".repeat(40) }, { url: PR, comments: true }, { url: PR }]);
      // With no daemon state here the tool's gate refuses before it opens the fleet.
      const gated = await gates[0]?.({ comments: false, repo: false });
      expect(gated?.ok).toBe(false);
      const removed = await c.callTool({ name: "unwatch_github", arguments: { id: ID } });
      expect(removed.isError).toBe(true);
      expect(removes).toEqual([ID]);
      const writes = [
        { number: 48, changes: ["body"] },
        { from: "a".repeat(40), to: "b".repeat(40) },
      ];
      const declared = await c.callTool({ name: "declare_github_write", arguments: { id: ID, writes } });
      expect(toolText(declared)).toBe("declared");
      expect(declares).toEqual([{ id: ID, writes }]);
      const undeclared = await c.callTool({ name: "declare_github_write", arguments: { id: ID, writes } });
      expect(undeclared.isError).toBe(true);
      const unknownChange = [{ number: 48, changes: ["comment"] }];
      await c.callTool({ name: "declare_github_write", arguments: { id: ID, writes: unknownChange } });
      expect(declares).toHaveLength(2);
      const extra = await c.callTool({ name: "watch_github", arguments: { url: PR, pane: "%1" } });
      expect(extra.isError).toBe(true);
      expect(toolText(extra)).toContain("Unrecognized key");
    } finally {
      lazy.stop();
    }
  });

  describe("watchGate", () => {
    async function gate(
      machines: readonly Machine[],
      leading: boolean,
      local: LocalMachine | null = fakeLocal(undefined, { deviceId: "device-2" }),
      comments = false,
      repo = false,
    ): Promise<Awaited<ReturnType<WatchGate>>> {
      const fake = fakeRelay(machines, () => new Error("unexpected op"));
      if (leading) fake.setState({ scheduler: LEADING });
      const lazy = new LazyRelay({ create: () => fake });
      try {
        return await watchGate(relayFleet(lazy), local)({ comments, repo });
      } finally {
        lazy.stop();
      }
    }
    /** device-1 leads when `leading`; this machine is device-2. */
    const fleetOf = (leaderWatches: boolean, ownWatches: boolean): Machine[] => {
      const [leader, box] = autoMachines();
      return [
        machine({ ...leader, capabilities: leaderWatches ? [CAPABILITIES.watches] : [] }),
        machine({ ...box, capabilities: ownWatches ? [CAPABILITIES.watches] : [] }),
      ];
    };
    /** As `fleetOf`, both advertising watches, and `watchComments` as given. */
    const commentsFleet = (leaderComments: boolean, ownComments: boolean): Machine[] => {
      const [leader, box] = autoMachines();
      const caps = (comments: boolean): string[] =>
        comments ? [CAPABILITIES.watches, CAPABILITIES.watchComments] : [CAPABILITIES.watches];
      return [
        machine({ ...leader, capabilities: caps(leaderComments) }),
        machine({ ...box, capabilities: caps(ownComments) }),
      ];
    };
    const refusedWith = async (result: Promise<Awaited<ReturnType<WatchGate>>>, words: string): Promise<void> => {
      const answer = await result;
      expect(answer.ok).toBe(false);
      if (!answer.ok) expect(answer.text).toContain(words);
    };

    test("passes only when this machine's daemon and the verified leader both advertise watches", async () => {
      expect(await gate(fleetOf(true, true), true)).toEqual({ ok: true });
    });

    test("`comments` needs `watchComments` from this machine's daemon and the verified leader alike", async () => {
      const local = fakeLocal(undefined, { deviceId: "device-2" });
      expect(await gate(commentsFleet(true, true), true, local, true)).toEqual({ ok: true });
      await refusedWith(
        gate(commentsFleet(true, false), true, local, true),
        "this machine's daemon does not read review",
      );
      await refusedWith(
        gate(commentsFleet(false, true), true, local, true),
        "the scheduler's leader does not read review",
      );
      // A watch without it is not held to the capability.
      expect(await gate(commentsFleet(false, false), true, local, false)).toEqual({ ok: true });
    });

    test("a repository needs `watchRepos` from this machine's daemon and the verified leader alike", async () => {
      const local = fakeLocal(undefined, { deviceId: "device-2" });
      const [leader, box] = autoMachines();
      const caps = (repos: boolean): string[] => [
        CAPABILITIES.watches,
        CAPABILITIES.watchComments,
        ...(repos ? [CAPABILITIES.watchRepos] : []),
      ];
      const fleet = (leads: boolean, own: boolean): Machine[] => [
        machine({ ...leader, capabilities: caps(leads) }),
        machine({ ...box, capabilities: caps(own) }),
      ];
      expect(await gate(fleet(true, true), true, local, false, true)).toEqual({ ok: true });
      await refusedWith(
        gate(fleet(true, false), true, local, false, true),
        "this machine's daemon does not watch whole repositories",
      );
      await refusedWith(
        gate(fleet(false, true), true, local, false, true),
        "the scheduler's leader does not watch whole repositories",
      );
      expect(await gate(fleet(false, false), true, local)).toEqual({ ok: true });
    });

    test("an unverified nominee is refused though its registry entry advertises watches", async () => {
      const fake = fakeRelay(fleetOf(true, true), () => new Error("unexpected op"));
      fake.setState({ scheduler: { kind: "unverified", deviceId: "device-1", term: 3 } });
      const lazy = new LazyRelay({ create: () => fake });
      try {
        await refusedWith(
          watchGate(relayFleet(lazy), fakeLocal(undefined, { deviceId: "device-2" }))({ comments: false, repo: false }),
          "no verified scheduler is leading",
        );
      } finally {
        lazy.stop();
      }
    });

    test("a leader without the capability is told to update", async () => {
      await refusedWith(gate(fleetOf(false, true), true), "the scheduler's leader keeps no watches yet");
    });

    test("no verified leader is its own refusal, whatever the machines advertise", async () => {
      await refusedWith(gate(fleetOf(true, true), false), "no verified scheduler is leading");
    });

    test("this machine's daemon must advertise it too, and be in the registry", async () => {
      await refusedWith(gate(fleetOf(true, false), true), "this machine's daemon keeps no watches yet");
      await refusedWith(
        gate(fleetOf(true, true), true, fakeLocal(undefined, { deviceId: "device-9" })),
        "not in the fleet's registry",
      );
    });

    test("no daemon state here refuses without opening the fleet", async () => {
      const fleet: FleetConnection = { open: () => Promise.reject(new Error("opened")), stop: () => {} };
      await refusedWith(watchGate(fleet, null)({ comments: false, repo: false }), "no daemon state");
    });

    test("a lease with no scheduler leg (a broker daemon that could not say) cannot confirm a leader", async () => {
      const fleet: FleetConnection = {
        open: () =>
          Promise.resolve({
            machines: fleetOf(true, true),
            request: () => Promise.reject(new Error("unexpected op")),
            scheduler: null,
            release: () => {},
          }),
        stop: () => {},
      };
      await refusedWith(
        watchGate(fleet, fakeLocal(undefined, { deviceId: "device-2" }))({ comments: false, repo: false }),
        "can't confirm",
      );
    });
  });
});

describe("keep_session_open", () => {
  test("is offered with one optional boolean, holds by default, releases on false, and a refusal is a tool error", async () => {
    const asked: boolean[] = [];
    const client: typeof keepSessionOpen = (keep) => {
      asked.push(keep);
      return Promise.resolve(asked.length < 3 ? { ok: true, text: `held=${keep}` } : { ok: false, text: "not held" });
    };
    const lazy = new LazyRelay({ create: () => fakeRelay([]) });
    try {
      const c = await connectedClient(
        lazy,
        null,
        () => {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        client,
      );
      const { tools } = await c.listTools();
      const tool = tools.find((t) => t.name === "keep_session_open");
      expect(tool?.annotations?.idempotentHint).toBe(true);
      expect(tool?.inputSchema.required ?? []).toEqual([]);
      expect(tool?.description).toContain("never to avoid being cleaned up");

      const held = await c.callTool({ name: "keep_session_open", arguments: {} });
      expect(held.isError).not.toBe(true);
      expect(toolText(held)).toBe("held=true");
      const released = await c.callTool({ name: "keep_session_open", arguments: { keep: false } });
      expect(toolText(released)).toBe("held=false");
      const refused = await c.callTool({ name: "keep_session_open", arguments: { keep: true } });
      expect(refused.isError).toBe(true);
      expect(asked).toEqual([true, false, true]);

      const extra = await c.callTool({ name: "keep_session_open", arguments: { pane: "%1" } });
      expect(extra.isError).toBe(true);
      expect(asked).toHaveLength(3);
    } finally {
      lazy.stop();
    }
  });
});

describe("hand_off_task", () => {
  test("is always offered, takes no input, and passes the sender's answer through as a result or an error", async () => {
    const lazy = new LazyRelay({ create: () => fakeRelay([]) });
    const answers = [
      { ok: true, text: "handed off" },
      { ok: false, text: "keep watching the PR yourself" },
    ];
    const client = await connectedClient(
      lazy,
      null,
      () => {},
      undefined,
      () => Promise.resolve(answers.shift() ?? { ok: false, text: "unexpected" }),
    );
    try {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "hand_off_task");
      expect(tool?.annotations?.readOnlyHint).toBe(false);
      expect(tool?.description).toContain("as the last tool call of the run");
      const ok = await client.callTool({ name: "hand_off_task", arguments: {} });
      expect([toolText(ok), ok.isError === true]).toEqual(["handed off", false]);
      const refused = await client.callTool({ name: "hand_off_task", arguments: {} });
      expect([toolText(refused), refused.isError === true]).toEqual(["keep watching the PR yourself", true]);
    } finally {
      lazy.stop();
    }
  });
});

describe("cancel_task", () => {
  async function callCancel(answer: () => unknown): Promise<{ text: string; error: boolean; fake: FakeRelay }> {
    const fake = fakeRelay(autoMachines(), (op) => (op === "cancel" ? answer() : new Error(`unexpected ${op}`)));
    fake.setState({ scheduler: LEADING });
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    try {
      const result = await client.callTool({ name: "cancel_task", arguments: { taskId: "t-1" } });
      return { text: toolText(result), error: result.isError === true, fake };
    } finally {
      lazy.stop();
    }
  }

  test("sends the task id to the scheduler and reports the task as it now stands", async () => {
    const { text, error, fake } = await callCancel(() => ({ task: { ...running, state: "cancelled" } }));
    expect(error).toBe(false);
    expect(text).toBe("task t-1: cancelled on Linux Box");
    expect(fake.requests).toEqual([{ deviceId: SCHEDULER_ID, op: "cancel", payload: { taskId: "t-1" } }]);
  });

  test("a lost task cancelled with its machine away says its session may still be running there", async () => {
    const lost = { ...running, state: "cancelled", leftRunning: true } satisfies Task;
    const { text } = await callCancel(() => ({ task: lost }));
    expect(text).toContain("nothing was stopped there — its session may still be running");
  });

  test("a task that finished first is said to have, and refusals and lost answers are worded", async () => {
    expect((await callCancel(() => ({ task: { ...running, state: "done" } }))).text).toContain(
      "It had already finished (done) before the cancel landed.",
    );
    const refused = await callCancel(() => ({ ok: false, code: "dispatching", message: "in flight" }));
    expect(refused).toMatchObject({
      error: true,
      text: expect.stringContaining("cancel_task failed (dispatching): the task is starting"),
    });
    const lost = await callCancel(() => new RequestFailure("timeout", "no reply within 10000ms"));
    expect(lost.text).toBe(
      "cancel_task: no answer from the scheduler (no reply within 10000ms) — the cancel may have landed anyway — check get_queue",
    );
    const dropped = await callCancel(() => new RequestFailure("dropped", "the relay socket closed"));
    expect(dropped.text).toContain("the cancel may have landed anyway — check get_queue");
  });

  test("a transport code shows the leader's message on one line, never 'may have landed'", async () => {
    const unrecorded = "its session may already have ended, but the cancel was not recorded";
    const crashed = await callCancel(() => ({ ok: false, code: "internal_error", message: unrecorded }));
    expect(crashed.error).toBe(true);
    expect(crashed.text).toStartWith("cancel_task failed (internal_error): ");
    expect(crashed.text).toContain(`${unrecorded} — the leader's message says whether the cancel landed`);
    const message = `Error: first line\n${"x".repeat(2000)}\r\n\tat stack frame\u2028end`;
    const long = await callCancel(() => ({ ok: false, code: "internal_error", message }));
    expect(long.text).not.toMatch(/[\n\r\t\u2028]/u);
    expect(long.text).toContain("Error: first line xxx");
    expect(long.text).not.toContain("x".repeat(TASK_FAILURE_LIMITS.message + 1));
    // Only a successful reply is swapped for `too_large`, so the cancel ran.
    const big = await callCancel(() => ({ ok: false, code: "too_large", message: "big" }));
    expect(big.error).toBe(true);
    expect(big.text).toContain("the leader took the cancel");
    expect(big.text).toContain("check get_queue");
    for (const { text } of [crashed, long, big]) expect(text).not.toContain("may have landed");
  });
});

describe("start_task", () => {
  /** The leader (device-1) advertising `runNow` unless held back. */
  function startingMachines(runNow = true): Machine[] {
    const [leader, box] = autoMachines();
    return [machine({ ...leader, ...(runNow ? { capabilities: [CAPABILITIES.runNow] } : {}) }), machine({ ...box })];
  }

  const reserved = task({
    state: "reserved",
    reservation: { deviceId: "device-2", exclave: "work", clone: "seance", expiresAt: 65_000 },
  });

  async function callStart(
    answer: () => unknown,
    machines: readonly Machine[] = startingMachines(),
  ): Promise<{ text: string; error: boolean; fake: FakeRelay }> {
    const fake = fakeRelay(machines, (op) => (op === "run-now" ? answer() : new Error(`unexpected ${op}`)));
    fake.setState({ scheduler: LEADING });
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    try {
      const result = await client.callTool({ name: "start_task", arguments: { taskId: "t-1" } });
      return { text: toolText(result), error: result.isError === true, fake };
    } finally {
      lazy.stop();
    }
  }

  test("sends run-now for the task and says where it is starting", async () => {
    const { text, error, fake } = await callStart(() => ({ task: reserved }));
    expect(error).toBe(false);
    expect(text).toBe("task t-1: started past the queue on Linux Box/work");
    expect(fake.requests).toEqual([{ deviceId: SCHEDULER_ID, op: "run-now", payload: { taskId: "t-1" } }]);
  });

  test("a leader without runNow, or none, is refused with nothing sent", async () => {
    const old = await callStart(() => ({ task: reserved }), startingMachines(false));
    expect(old).toMatchObject({ error: true, text: expect.stringContaining("its daemon needs `seance update`") });
    expect(old.fake.requests).toEqual([]);
  });

  test("refusals are worded, and a lost answer may have started it", async () => {
    const waiting = await callStart(() => ({ ok: false, code: "not_waiting", message: "not ready" }));
    expect(waiting).toMatchObject({ error: true, text: expect.stringContaining("start_task refused (not_waiting)") });
    const stuck = await callStart(() => ({ ok: false, code: "unplaceable", message: "held" }));
    expect(stuck.text).toContain("something besides the session limit");
    const lost = await callStart(() => new RequestFailure("timeout", "no reply within 10000ms"));
    expect(lost).toMatchObject({
      error: true,
      text: expect.stringContaining("the start may have landed anyway — check get_queue"),
    });
  });

  test("spawn_session start queues the task, reads it ready, then sends run-now for it", async () => {
    const fake = fakeRelay(startingMachines(), (op, payload) => {
      const created = fake.creates[0];
      if (created === undefined) return new Error("no create yet");
      if (op === "queue") return { tasks: [{ ...created, state: "ready" }], at: 6_000 };
      if (op === "run-now") {
        expect(payload).toEqual({ taskId: created.id });
        return { task: { ...reserved, id: created.id } };
      }
      return new Error(`unexpected ${op}`);
    });
    fake.setState({ scheduler: LEADING });
    const { text, error } = await callAuto(fake, { start: true });
    expect(error).toBe(false);
    const id = fake.creates[0]?.id;
    expect(text).toContain(`task ${id}: queued`);
    expect(text).toContain(`task ${id}: started past the queue on Linux Box/work`);
    expect(fake.requests.map((r) => r.op)).toEqual(["queue", "run-now"]);
  });

  test("spawn_session start with a leader that cannot start writes nothing", async () => {
    const fake = leaderRelay([], startingMachines(false));
    const { text, error } = await callAuto(fake, { start: true });
    expect(error).toBe(true);
    expect(text).toContain("spawn refused: start: the scheduler's leader cannot start a task past the queue yet");
    expect(fake.creates).toEqual([]);
  });
});

describe("find_session", () => {
  const REMOTE = "session_01MU7dw9PQHZ96pN87JEQ3Yf";

  test("answers the task a link names in MCP's own verbs, and refuses a link that names none", async () => {
    const [leader, box] = autoMachines();
    const fake = fakeRelay(
      [machine({ ...leader, capabilities: [CAPABILITIES.queueRemote] }), machine({ ...box })],
      (op) => {
        if (op === "queue") {
          return {
            tasks: [
              task({ id: "t-1", state: "failed", spec: { repo: ORIGIN, mode: "worktree" }, remoteSession: REMOTE }),
            ],
            at: 6_000,
          };
        }
        if (op === "sessions") return { sessions: [] };
        return new Error(`unexpected ${op}`);
      },
    );
    fake.setState({ scheduler: LEADING });
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    try {
      const found = await client.callTool({
        name: "find_session",
        arguments: { session: `https://claude.ai/code/${REMOTE}` },
      });
      expect(found.isError).not.toBe(true);
      expect(toolText(found)).toStartWith("task t-1: failed\n");
      expect(toolText(found)).toContain("continue_task once its session ended");
      const refused = await client.callTool({
        name: "find_session",
        arguments: { session: "https://claude.ai/chat/x" },
      });
      expect(refused.isError).toBe(true);
      expect(toolText(refused)).toStartWith("find_session refused: ");
      const { tools } = await client.listTools();
      expect(tools.find((t) => t.name === "find_session")?.annotations?.readOnlyHint).toBe(true);
    } finally {
      lazy.stop();
    }
  });
});

describe("pass_task", () => {
  const AT = { deviceId: "device-2", exclave: "work", clone: "seance" };
  const passing = task({
    id: "t-1",
    state: "running",
    spec: { repo: ORIGIN, mode: "worktree", prompt: "fix it" },
    assignment: { ...AT, window: "fix-it" },
  });

  /** The leader (device-1) and the task's machine (device-2), each advertising `successor` unless held back. */
  function passingMachines(opts: { readonly leader?: boolean; readonly box?: boolean } = {}): Machine[] {
    const [leader, box] = autoMachines();
    return [
      machine({ ...leader, ...(opts.leader === false ? {} : { capabilities: [CAPABILITIES.successor] }) }),
      machine({ ...box, ...(opts.box === false ? {} : { capabilities: [CAPABILITIES.successor] }) }),
    ];
  }

  async function callPass(
    answer: () => unknown,
    opts: { readonly machines?: readonly Machine[]; readonly tasks?: readonly Task[] } = {},
  ): Promise<{ text: string; error: boolean; fake: FakeRelay }> {
    const fake = fakeRelay(opts.machines ?? passingMachines(), (op) => {
      if (op === "queue") return { tasks: opts.tasks ?? [passing], at: 6_000 };
      if (op === "pass") return answer();
      return new Error(`unexpected ${op}`);
    });
    fake.setState({ scheduler: LEADING });
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    try {
      const result = await client.callTool({ name: "pass_task", arguments: { taskId: "t-1" } });
      return { text: toolText(result), error: result.isError === true, fake };
    } finally {
      lazy.stop();
    }
  }

  test("sends pass once for a running task and names the successor", async () => {
    const { text, error, fake } = await callPass(() => ({
      task: { ...passing, state: "superseded", successor: "t-2" },
      successorId: "t-2",
      successor: null,
    }));
    expect(error).toBe(false);
    expect(text).toContain("task t-1 passed to successor t-2");
    expect(fake.requests).toEqual([
      { deviceId: SCHEDULER_ID, op: "queue", payload: {} },
      { deviceId: SCHEDULER_ID, op: "pass", payload: { taskId: "t-1" } },
    ]);
  });

  test("a task already passed is answered with its successor, and nothing is sent", async () => {
    for (const state of ["running", "needs-input", "lost", "superseded"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one relay per case
      const { text, error, fake } = await callPass(() => new Error("must not be asked"), {
        tasks: [{ ...passing, state, successor: "t-2" }],
      });
      expect({ state, error }).toEqual({ state, error: false });
      expect(text).toContain("already passed to successor t-2");
      expect(fake.requests.map((r) => r.op)).toEqual(["queue"]);
    }
  });

  test("a task the shared rule refuses, or a leader or box that cannot, sends no pass", async () => {
    const cases = [
      [
        "a leader that predates it",
        { machines: passingMachines({ leader: false }) },
        "its daemon needs `seance update`",
      ],
      ["a machine that predates it", { machines: passingMachines({ box: false }) }, "can't push for a successor yet"],
      ["a task waiting on a person", { tasks: [{ ...passing, state: "needs-input" }] }, "waiting for you"],
      ["a task that is not running", { tasks: [{ ...passing, state: "ready" }] }, "only a running task"],
      ["a task not in the list", { tasks: [] }, "is not in the leader's list"],
    ] as const;
    for (const [name, opts, said] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one relay per case
      const result = await callPass(() => new Error("must not be asked"), opts);
      expect({ name, error: result.error, text: result.text }).toEqual({
        name,
        error: true,
        text: expect.stringContaining(said),
      });
      expect(result.fake.requests.map((r) => r.op)).not.toContain("pass");
    }
  });

  test("refusals are worded, and a lost or crashed answer may have landed", async () => {
    const dirty = await callPass(() => ({ ok: false, code: "dirty_worktree", message: "x" }));
    expect(dirty.error).toBe(true);
    expect(dirty.text).toContain("pass_task refused (dirty_worktree)");
    expect(dirty.text).not.toContain("may have landed");
    const lost = await callPass(() => new RequestFailure("timeout", "no reply within 180000ms"));
    expect(lost).toMatchObject({
      error: true,
      text: expect.stringContaining("the pass may have landed anyway — check get_queue, or pass it again"),
    });
    const big = await callPass(() => ({ ok: false, code: "too_large", message: "x" }));
    expect(big.text).toContain("the pass may have landed anyway");
  });

  test("get_queue marks a task that can be passed, one that was, and the one that carries on", async () => {
    const fake = leaderRelay(
      [
        {
          tasks: [
            passing,
            { ...passing, id: "t-0", state: "superseded", successor: "t-3" },
            {
              id: "t-3",
              state: "blocked",
              createdAt: 4_000,
              spec: {
                repo: ORIGIN,
                mode: "worktree",
                succeeds: { task: "t-0", account: "acct", at: AT, trigger: "manual" },
              },
            },
          ],
          at: 6_000,
        },
      ],
      passingMachines(),
    );
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    try {
      const listed = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} }))) as {
        tasks: Record<string, unknown>[];
      };
      const by = (id: string) => listed.tasks.find((t) => t["id"] === id);
      expect(by("t-1")).toMatchObject({ passable: true });
      expect(by("t-0")).toMatchObject({ passedTo: "t-3" });
      expect(by("t-0")).not.toHaveProperty("passable");
      expect(by("t-3")).toMatchObject({ succeeds: "t-0" });
    } finally {
      lazy.stop();
    }
  });
});

describe("not_before on spawn_session", () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();

  test("is stored on the spec and echoed with its offset; the audit line carries a flag, never the time", async () => {
    const fake = leaderRelay();
    const { text, error, audited } = await callAuto(fake, { not_before: future });
    expect(error).toBe(false);
    expect(fake.creates[0]?.spec.notBefore).toBe(Date.parse(future));
    expect(text).toMatch(/, not before .*(GMT|UTC)/u);
    expect(audited).toEqual([
      `audit enqueue origin=mcp client=mcp task="${fake.creates[0]?.id}" notBefore=1 createdAt=${fake.creates[0]?.createdAt} queued`,
    ]);
    expect(audited.join()).not.toContain(future);
  });

  test("with start, without an offset, malformed or in the past is refused and nothing is stored", async () => {
    for (const [args, text] of [
      [{ not_before: future, start: true }, "contradict"],
      [{ not_before: "2030-01-01T10:00:00" }, "with an offset"],
      [{ not_before: "tomorrow" }, "with an offset"],
      [{ not_before: "2020-01-01T10:00:00Z" }, "in the past"],
    ] as const) {
      const fake = leaderRelay();
      // oxlint-disable-next-line no-await-in-loop -- one case at a time keeps each answer readable
      const result = await callAuto(fake, args);
      expect(result.error).toBe(true);
      expect(result.text).toContain(text);
      expect(fake.creates).toEqual([]);
    }
  });
});

describe("get_queue, not before", () => {
  test("shows notBefore as ISO 8601 UTC, and nothing for a task without one", async () => {
    const at = Date.UTC(2030, 0, 2, 3, 4, 5);
    const fake = leaderRelay(
      [
        {
          tasks: [
            task({ id: "t-1", state: "ready", spec: { repo: ORIGIN, mode: "worktree", notBefore: at } }),
            task({ id: "t-2", state: "ready", spec: { repo: ORIGIN, mode: "worktree" } }),
          ],
          at: 6_000,
        },
      ],
      traitMachines(),
    );
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const { tasks } = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} })));
    expect(tasks[0].notBefore).toBe("2030-01-02T03:04:05.000Z");
    expect(tasks[1]).not.toHaveProperty("notBefore");
    lazy.stop();
  });

  test("leaves out a waiting task's stale decision while its time is ahead, keeps it after", async () => {
    const stale = {
      at: 1_000,
      chosen: { deviceId: "device-1", exclave: "default", clone: "seance" },
      candidates: [{ deviceId: "device-1", machine: "m", exclave: "default", rejected: [] }],
    };
    const later = Date.now() + 3_600_000;
    const fake = leaderRelay(
      [
        {
          tasks: [
            task({
              id: "t-1",
              state: "ready",
              decision: stale,
              spec: { repo: ORIGIN, mode: "worktree", notBefore: later },
            }),
            task({ id: "t-2", state: "ready", decision, spec: { repo: ORIGIN, mode: "worktree", notBefore: 1_000 } }),
          ],
          at: 6_000,
        },
      ],
      traitMachines(),
    );
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const { tasks } = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} })));
    expect(tasks[0]).not.toHaveProperty("decision");
    expect(tasks[1]).toHaveProperty("decision");
    lazy.stop();
  });
});

describe("amend_task", () => {
  const waiting = task({ id: "t-1", state: "queued", spec: { repo: ORIGIN, mode: "worktree", prompt: "fix it" } });
  // On a model `CODEX_MODEL_EFFORTS` does not name, so `max` is refused there.
  const codexWaiting = task({
    ...waiting,
    spec: { ...waiting.spec, agent: "codex", autonomy: "auto", model: "gpt-5-codex" },
  });

  function amendMachines(leader = true, deps = true): Machine[] {
    const [first, ...rest] = autoMachines();
    const capabilities = leader ? [CAPABILITIES.amend, ...(deps ? [CAPABILITIES.amendDeps] : [])] : [];
    return [machine({ ...first, capabilities }), ...rest];
  }

  async function callAmend(
    args: Record<string, unknown>,
    answer: () => unknown,
    opts: { readonly machines?: readonly Machine[]; readonly stored?: Task | null } = {},
  ): Promise<{ text: string; error: boolean; fake: FakeRelay }> {
    const fake = fakeRelay(opts.machines ?? amendMachines(), (op) =>
      op === "amend" ? answer() : new Error(`unexpected ${op}`),
    );
    fake.setState({ scheduler: LEADING });
    if (opts.stored !== null) fake.stored.set("t-1", opts.stored ?? waiting);
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    try {
      const result = await client.callTool({ name: "amend_task", arguments: { taskId: "t-1", ...args } });
      return { text: toolText(result), error: result.isError === true, fake };
    } finally {
      lazy.stop();
    }
  }

  test("the owner's tags are not a tool field: amend_task refuses them by name and sends nothing", async () => {
    const { text, error, fake } = await callAmend({ ownerTags: { label: "x" } }, () => new Error("never asked"));
    expect(error).toBe(true);
    expect(text).toContain('Unrecognized key: "ownerTags"');
    expect(fake.requests).toEqual([]);
  });

  test("an append is sent once, naming the basis of the prompt the store holds, and answers the state", async () => {
    const { text, error, fake } = await callAmend({ append: "also this", title: null }, () => ({
      task: { ...waiting, spec: { ...waiting.spec, prompt: "fix it\n\nalso this" } },
    }));
    expect(error).toBe(false);
    expect(text).toBe("task t-1: amended (prompt, title); it is still queued and starts with the amended spec");
    expect(fake.requests).toEqual([
      {
        deviceId: SCHEDULER_ID,
        op: "amend",
        payload: {
          taskId: "t-1",
          prompt: { mode: "append", text: "also this" },
          basis: await promptBasis("fix it"),
          title: null,
        },
      },
    ]);
  });

  test("not_before sets a time, or null clears it, with no basis and no store read", async () => {
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const set = await callAmend({ not_before: at }, () => ({ task: waiting }));
    expect(set.error).toBe(false);
    expect(set.text).toMatch(/amended \(notBefore\), not before .*(GMT|UTC)/u);
    expect(set.fake.requests[0]?.payload).toEqual({ taskId: "t-1", notBefore: Date.parse(at) });
    const cleared = await callAmend({ not_before: null }, () => ({ task: waiting }));
    expect(cleared.fake.requests[0]?.payload).toEqual({ taskId: "t-1", notBefore: null });
    expect(cleared.text).toContain("not-before time cleared");
    const past = await callAmend({ not_before: "2020-01-01T00:00:00Z" }, () => ({ task: waiting }));
    expect(past.error).toBe(true);
    expect(past.fake.requests).toEqual([]);
  });

  test("a prompt that moved between the read and the send is read again and resent; a lost answer never is", async () => {
    let asked = 0;
    const moved = await callAmend({ replacePrompt: "new" }, () =>
      asked++ === 0 ? { ok: false, code: "prompt_changed", message: "x" } : { task: waiting },
    );
    expect(moved.error).toBe(false);
    expect(moved.fake.requests.filter((r) => r.op === "amend")).toHaveLength(2);

    const lost = await callAmend({ append: "x" }, () => new RequestFailure("timeout", "no reply within 10000ms"));
    expect(lost).toMatchObject({
      error: true,
      text: expect.stringContaining("the amend may have landed anyway — check get_queue before amending again"),
    });
    expect(lost.fake.requests).toHaveLength(1);
  });

  test("refused before anything is sent: both prompt forms, nothing to amend, an older leader, a task the store lacks", async () => {
    const cases = [
      [{ append: "a", replacePrompt: "b" }, {}, "give append or replacePrompt, not both"],
      [{}, {}, "nothing to amend"],
      [{ append: "   " }, {}, "an append needs text"],
      [{ model: "" }, {}, "model must be 1 to"],
      [{ title: "t" }, { machines: amendMachines(false) }, "cannot amend a queued task yet"],
      [{ append: "x" }, { stored: null }, "amend_task refused (task_not_found)"],
      [{ effort: "max" }, { stored: codexWaiting }, `refused (agent_unsupported): ${codexRefusalText("effort max")}`],
      [{ effort: "max", append: "x" }, { stored: codexWaiting }, codexRefusalText("effort max")],
    ] as const;
    for (const [args, opts, said] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one relay per case
      const result = await callAmend(args, () => new Error("must not be asked"), opts);
      expect({ args, error: result.error, text: result.text }).toEqual({
        args,
        error: true,
        text: expect.stringContaining(said),
      });
      expect(result.fake.requests.map((r) => r.op)).not.toContain("amend");
    }
  });

  test("add_after is applied to the list the store holds and sent at its basis; the answer counts edges, never names them", async () => {
    const held = { ...waiting, spec: { ...waiting.spec, deps: [{ task: "t-0", after: "done" }] } } as const;
    const { text, error, fake } = await callAmend(
      { add_after: [{ task: "t-9", when: "merged" }] },
      () => ({
        task: {
          ...held,
          state: "blocked",
          spec: {
            ...held.spec,
            deps: [
              { task: "t-0", after: "done" },
              { task: "t-9", after: "merged" },
            ],
          },
        },
      }),
      { stored: held },
    );
    expect(error).toBe(false);
    expect(text).toBe(
      "task t-1: amended (deps), it now waits on 2 tasks; it is blocked and starts with the amended spec",
    );
    expect(fake.requests.find((r) => r.op === "amend")?.payload).toEqual({
      taskId: "t-1",
      deps: {
        list: [
          { task: "t-0", after: "done" },
          { task: "t-9", after: "merged" },
        ],
        basis: await depsBasis(held.spec.deps),
      },
    });
  });

  test("replace_after [] clears the list; drop_after removes an edge", async () => {
    const held = { ...waiting, spec: { ...waiting.spec, deps: [{ task: "t-0", after: "done" }] } } as const;
    const cleared = await callAmend({ replace_after: [] }, () => ({ task: waiting }), { stored: held });
    expect(cleared.text).toContain("it now waits on 0 tasks");
    expect(cleared.fake.requests.find((r) => r.op === "amend")?.payload).toMatchObject({ deps: { list: [] } });
    const dropped = await callAmend({ drop_after: ["t-0"] }, () => ({ task: waiting }), { stored: held });
    expect(dropped.fake.requests.find((r) => r.op === "amend")?.payload).toMatchObject({ deps: { list: [] } });
  });

  test("a deps change is refused unsent: malformed, replace beside add, or a leader without amendDeps", async () => {
    const cases = [
      [{ replace_after: [], drop_after: ["t-0"] }, {}, "give replace_after alone"],
      [{ add_after: [] }, {}, "the dependency change is malformed"],
      [{ add_after: [{ task: "t-0", when: "done" }], drop_after: ["t-0"] }, {}, "the dependency change is malformed"],
      [{ drop_after: ["t-0"] }, { machines: amendMachines(true, false) }, CAPABILITIES.amendDeps],
    ] as const;
    for (const [args, opts, said] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one relay per case
      const result = await callAmend(args, () => new Error("must not be asked"), opts);
      expect({ args, error: result.error, text: result.text }).toEqual({
        args,
        error: true,
        text: expect.stringContaining(said),
      });
      expect(result.fake.requests.map((r) => r.op)).not.toContain("amend");
    }
    // The same leader still takes an amend that changes no edge.
    const titled = await callAmend({ title: "t" }, () => ({ task: waiting }), { machines: amendMachines(true, false) });
    expect(titled.error).toBe(false);
  });

  test("a leader older than amendDeps that took the lead after the gate is answered as nothing changed", async () => {
    const result = await callAmend({ drop_after: ["t-0"] }, () => ({
      ok: false,
      code: "invalid_request",
      message: "malformed amend request",
    }));
    expect(result.error).toBe(true);
    expect(result.text).toContain("the scheduler's leader is older than this change");
    expect(result.text).toContain("nothing changed");
    expect(result.text).not.toContain("may have landed");
    // The same answer to an amend without deps is not reworded.
    const plain = await callAmend({ title: "t" }, () => ({
      ok: false,
      code: "invalid_request",
      message: "malformed amend request",
    }));
    expect(plain.text).not.toContain("older than this change");
  });

  test("the leader's deps refusals are worded, and none says it may have landed", async () => {
    for (const code of [
      "dep_self",
      "dep_unknown",
      "dep_unreadable",
      "dep_ended",
      "dep_cycle",
      "deps_successor",
      "deps_changed",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one relay per case
      const result = await callAmend({ drop_after: ["t-0"] }, () => ({ ok: false, code, message: "x" }));
      expect(result.error).toBe(true);
      expect(result.text).toContain(`amend_task refused (${code})`);
      expect(result.text).not.toContain("may have landed");
    }
  });

  test("the leader's refusals are worded, and none says it may have landed", async () => {
    for (const code of ["placed", "dispatching", "append_only", "prompt_too_long", "task_not_found"]) {
      // oxlint-disable-next-line no-await-in-loop -- one relay per case
      const result = await callAmend({ append: "x" }, () => ({ ok: false, code, message: "x" }));
      expect(result.error).toBe(true);
      expect(result.text).toContain(`amend_task refused (${code})`);
      expect(result.text).not.toContain("may have landed");
    }
  });
});

describe("continue_task", () => {
  const AT = { deviceId: "device-2", exclave: "work", clone: "seance" };
  const failedTask = task({
    id: "t-1",
    state: "failed",
    failure: { code: "session_failed", message: "the session ended with exit 137" },
    spec: { repo: ORIGIN, mode: "worktree", prompt: "fix it", title: "fix-it", model: "opus", effort: "high" },
    assignment: { ...AT, window: "fix-it" },
  });

  /** The leader (device-1) and the machine the task ran on (device-2), each advertising `continueTask` unless held back. */
  function continuingMachines(
    advertising: {
      readonly leader?: boolean;
      readonly box?: boolean;
      readonly cancelled?: boolean;
      readonly leaderHandoff?: boolean;
    } = {},
  ): Machine[] {
    const [leader, box] = autoMachines();
    const advertise = (m: Machine | undefined, on: boolean | undefined, cancelled = false, handoff = true): Machine =>
      machine({
        ...m,
        ...(on === false
          ? {}
          : {
              capabilities: [
                CAPABILITIES.continueTask,
                CAPABILITIES.continueSession,
                ...(handoff ? [CAPABILITIES.continueHandoff] : []),
                ...(cancelled ? [CAPABILITIES.continueCancelled] : []),
              ],
            }),
      });
    return [
      advertise(leader, advertising.leader, false, advertising.leaderHandoff),
      advertise(box, advertising.box, advertising.cancelled),
    ];
  }

  async function callContinue(
    queue: readonly Task[],
    machines: readonly Machine[] = continuingMachines(),
    args: Record<string, unknown> | undefined = undefined,
  ): Promise<{ text: string; error: boolean; fake: ReturnType<typeof fakeRelay>; audited: readonly string[] }> {
    const fake = leaderRelay([{ tasks: queue, at: 6_000 }], machines);
    const lazy = new LazyRelay({ create: () => fake });
    const audited: string[] = [];
    const client = await connectedClient(lazy, null, (line) => {
      audited.push(line);
    });
    try {
      const result = await client.callTool({ name: "continue_task", arguments: args ?? { taskId: "t-1" } });
      return { text: toolText(result), error: result.isError === true, fake, audited };
    } finally {
      lazy.stop();
    }
  }

  test("queues a task that continues the failed one, on exactly where it ran, with the shaping fields carried over", async () => {
    const { text, error, fake, audited } = await callContinue([failedTask], continuingMachines(), {
      taskId: "t-1",
      prompt: "  carry on with the tests  ",
    });
    expect(error).toBe(false);
    const created = fake.creates[0];
    expect(created?.spec).toEqual({
      repo: ORIGIN,
      mode: "continue",
      prompt: "carry on with the tests",
      title: "fix-it",
      model: "opus",
      effort: "high",
      continues: { task: "t-1", at: AT },
      client: "mcp",
    });
    expect(text).toStartWith("continuing task t-1\n");
    expect(text).toContain(`task ${created?.id}: queued`);
    expect(
      audited.some((line) => line.startsWith("audit enqueue origin=mcp") && line.includes('continues="t-1"')),
    ).toBe(true);
    // The leader is asked for the queue only: nothing is dispatched from here.
    expect(fake.requests.map((r) => r.op)).toEqual(["queue"]);
  });

  test("refuses, writing nothing, when the leader or the machine it ran on cannot continue yet", async () => {
    const old = await callContinue([failedTask], continuingMachines({ leader: false }));
    expect(old.error).toBe(true);
    expect(old.text).toContain("the scheduler's leader cannot continue a session yet");
    const oldBox = await callContinue([failedTask], continuingMachines({ box: false }));
    expect(oldBox.error).toBe(true);
    expect(oldBox.text).toContain("can't continue a session yet");
    for (const { fake } of [old, oldBox]) expect(fake.creates).toEqual([]);
    // No verified leader: the leader cannot be confirmed, so nothing is written either.
    const fake = fakeRelay(continuingMachines(), () => ({ tasks: [failedTask], at: 6_000 }));
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const none = await client.callTool({ name: "continue_task", arguments: { taskId: "t-1" } });
    expect(none.isError).toBe(true);
    expect(toolText(none)).toContain("no verified scheduler is leading");
    expect(fake.creates).toEqual([]);
    lazy.stop();
  });

  describe("an awaiting-merge task whose PR is blocked", () => {
    const stuckTask = (over: Partial<Task> = {}): Task =>
      task({
        ...failedTask,
        state: "awaiting-merge",
        failure: undefined,
        prUrl: "https://github.com/acme/app/pull/7",
        pr: { state: "open", required: "failing", failing: ["test (ubuntu)"], merge: "blocked", at: 1 },
        ...over,
      });

    test("queues a continuation of the session with the fixed brief, then the caller's note", async () => {
      const { text, error, fake } = await callContinue([stuckTask()], continuingMachines(), {
        taskId: "t-1",
        prompt: "mind the lockfile",
      });
      expect(error).toBe(false);
      const created = fake.creates[0];
      expect(created?.spec).toMatchObject({ mode: "continue", continues: { task: "t-1", at: AT }, client: "mcp" });
      expect(created?.spec.prompt).toContain("https://github.com/acme/app/pull/7");
      expect(created?.spec.prompt).toContain("test (ubuntu)");
      expect(created?.spec.prompt).toEndWith("mind the lockfile");
      expect(text).toStartWith("continuing task t-1\n");
    });

    test("resumes the session the leader's pointer names", async () => {
      const { error, fake } = await callContinue(
        [stuckTask({ continuedBy: { task: "t-9", createdAt: 5_000 } })],
        continuingMachines(),
      );
      expect(error).toBe(false);
      expect(fake.creates[0]?.spec).toMatchObject({ continues: { task: "t-9", at: AT } });
    });

    test("is refused, writing nothing, for a leader that lacks continueHandoff, a clean PR, until: reported, or a live pointer", async () => {
      const attempts = [
        await callContinue([stuckTask()], continuingMachines({ leaderHandoff: false })),
        await callContinue([stuckTask({ pr: { state: "open", merge: "clean", at: 1 } })]),
        await callContinue([stuckTask({ spec: { ...failedTask.spec, until: "reported" } })]),
        await callContinue([stuckTask({ continuedBy: { task: "t-9", createdAt: 5_000, live: true } })]),
      ];
      for (const attempt of attempts) {
        expect(attempt.error).toBe(true);
        expect(attempt.fake.creates).toEqual([]);
      }
    });
  });

  test("refuses a task the leader does not list, a task that is not a failed session, and a here run", async () => {
    const missing = await callContinue([], continuingMachines());
    expect(missing.error).toBe(true);
    expect(missing.text).toContain(`not in the leader's list (pruned, or past the ${QUEUE_MAX_TASKS} most relevant)`);
    const finished = await callContinue([
      task({ ...failedTask, state: "done", failure: undefined, doneBy: "reported" }),
    ]);
    expect(finished.text).toContain("its session reported it done; use Follow up to give it more work");
    const hereRun = await callContinue([task({ ...failedTask, spec: { repo: ORIGIN, mode: "here" } })]);
    expect(hereRun.text).toContain("no worktree of its own");
    const other = await callContinue([task({ ...failedTask, failure: { code: "queue_expired", message: "x" } })]);
    expect(other.error).toBe(true);
    for (const { fake } of [missing, finished, hereRun, other]) expect(fake.creates).toEqual([]);
  });

  test("a task still listed running is continued only once its machine, read now, lists no session for it", async () => {
    const listedRunning = task({ ...failedTask, state: "running", failure: undefined });
    const call = async (sessions: readonly SessionEntry[]) => {
      const fake = fakeRelay(continuingMachines(), (op, _payload, deviceId) => {
        if (op === "queue") return { tasks: [listedRunning], at: 6_000 };
        if (op === "sessions" && deviceId === AT.deviceId) return { sessions, at: 6_000 };
        return new Error(`unexpected ${op}`);
      });
      fake.setState({ scheduler: LEADING });
      const lazy = new LazyRelay({ create: () => fake });
      const client = await connectedClient(lazy, null, () => {});
      try {
        const result = await client.callTool({ name: "continue_task", arguments: { taskId: "t-1" } });
        return { text: toolText(result), error: result.isError === true, fake };
      } finally {
        lazy.stop();
      }
    };
    const alive = await call([{ id: "%3", window: "fix-it", repo: "seance", path: "/wt/fix-it", taskId: "t-1" }]);
    expect(alive.error).toBe(true);
    expect(alive.text).toContain('continue_task refused: its session in window "fix-it" is still alive');
    expect(alive.fake.creates).toEqual([]);
    const gone = await call([{ id: "%0", window: "revival", repo: "seance", path: "/r" }]);
    expect(gone.error).toBe(false);
    expect(gone.fake.creates[0]?.spec).toMatchObject({ mode: "continue", continues: { task: "t-1" } });
  });

  test("a task still listed running on an offline machine is refused: its session can't be checked", async () => {
    // The leader, then the machine the task ran on (`continuingMachines`), that one offline.
    const [leader, box] = continuingMachines();
    if (leader === undefined || box === undefined) throw new Error("no machines");
    const offline = [leader, { ...box, connected: false }];
    const { text, error, fake } = await callContinue(
      [task({ ...failedTask, state: "lost", failure: undefined })],
      offline,
    );
    expect(error).toBe(true);
    expect(text).toContain("its machine is offline, so whether its session is still alive can't be checked");
    expect(fake.creates).toEqual([]);
  });

  test("refuses a task something already continues, in any state past the queue, and queues nothing", async () => {
    const continuation = (state: Task["state"]): Task =>
      task({ id: "t-2", state, spec: { repo: ORIGIN, mode: "continue", continues: { task: "t-1", at: AT } } });
    for (const state of ["running", "needs-input", "lost", "awaiting-merge", "done"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one relay at a time
      const held = await callContinue([failedTask, continuation(state)]);
      expect(held.error, state).toBe(true);
      expect(held.text, state).toContain("already underway or finished");
      expect(held.fake.creates, state).toEqual([]);
    }
    // One still waiting withholds it too, and the refusal names it.
    const waiting = await callContinue([failedTask, continuation("queued")]);
    expect(waiting.error).toBe(true);
    expect(waiting.text).toContain("already continuing as task t-2, which is still waiting in the queue");
    expect(waiting.fake.creates).toEqual([]);
    // One the machine refused gives it back.
    const refused = await callContinue([
      failedTask,
      task({ ...continuation("failed"), failure: { code: "not_continuable", message: "x" } }),
    ]);
    expect(refused.error).toBe(false);
  });

  test("a note over the prompt bound is refused before anything is queued, and a malformed id is no task id", async () => {
    const long = await callContinue([failedTask], continuingMachines(), {
      taskId: "t-1",
      prompt: "x".repeat(TASK_REQUEST_LIMITS.prompt + 1),
    });
    expect(long.error).toBe(true);
    expect(long.text).toContain("the prompt is");
    expect(long.fake.creates).toEqual([]);
    const malformed = await callContinue([failedTask], continuingMachines(), { taskId: "a b" });
    expect(malformed.error).toBe(true);
    expect(malformed.text).toContain("is not a task id");
    expect(malformed.fake.requests).toEqual([]);
  });

  test("a keyless machine whose daemon predates the broker is told to update, as every scheduler tool is", async () => {
    const double = await startBrokerDouble((raw, id) =>
      isRecord(raw) && raw["action"] === "machines"
        ? brokerOk(id, autoMachines())
        : brokerFail(id, "unsupported", "action is not brokered"),
    );
    try {
      const fleet = selectFleet({
        key: () => Promise.resolve(null),
        direct: () => {
          throw new Error("no key, so no direct path");
        },
        broker: brokerFleet({ path: double.path }),
      });
      const client = await connectedClient(fleet, fakeLocal());
      const result = await client.callTool({ name: "continue_task", arguments: { taskId: "t-1" } });
      expect(result.isError).toBe(true);
      expect(toolText(result)).toContain(SCHEDULER_NEEDS_NEWER_DAEMON);
    } finally {
      await double.stop();
    }
  });

  test("get_queue marks a failed session continuable and names the task a continuation continues", async () => {
    // Refused by the machine: it never held the session, so the old task stays continuable.
    const continuing = task({
      id: "t-2",
      state: "failed",
      failure: { code: "not_continuable", message: "x" },
      spec: { repo: ORIGIN, mode: "continue", continues: { task: "t-1", at: AT } },
    });
    const fake = leaderRelay([{ tasks: [failedTask, continuing], at: 6_000 }], continuingMachines());
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const queue = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} }))) as {
      tasks: Record<string, unknown>[];
    };
    expect(queue.tasks.find((t) => t["id"] === "t-1")).toMatchObject({ continuable: true });
    expect(queue.tasks.find((t) => t["id"] === "t-1")).not.toHaveProperty("continues");
    expect(queue.tasks.find((t) => t["id"] === "t-2")).toMatchObject({ continues: "t-1" });
    expect(queue.tasks.find((t) => t["id"] === "t-2")).not.toHaveProperty("continuable");
    lazy.stop();
  });

  test("get_queue carries prBlocked on an awaiting-merge task's stuck PR, and on no other", async () => {
    const stuck = { state: "open", merge: "dirty", at: 1 } as const;
    const waiting = task({
      id: "t-3",
      state: "awaiting-merge",
      prUrl: "https://github.com/acme/app/pull/1",
      pr: stuck,
    });
    const reported = task({
      id: "t-4",
      state: "awaiting-merge",
      prUrl: "https://github.com/acme/app/pull/2",
      pr: stuck,
      spec: { repo: ORIGIN, mode: "worktree", until: "reported" },
    });
    const merged = task({
      id: "t-5",
      state: "awaiting-merge",
      prUrl: "https://github.com/acme/app/pull/3",
      pr: { state: "merged", at: 1 },
    });
    const fake = leaderRelay([{ tasks: [waiting, reported, merged], at: 6_000 }], continuingMachines());
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const queue = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} }))) as {
      tasks: Record<string, unknown>[];
    };
    expect(queue.tasks.find((t) => t["id"] === "t-3")).toMatchObject({ prBlocked: "conflict" });
    expect(queue.tasks.find((t) => t["id"] === "t-4")).not.toHaveProperty("prBlocked");
    expect(queue.tasks.find((t) => t["id"] === "t-5")).not.toHaveProperty("prBlocked");
    lazy.stop();
  });

  test("a cancelled task with an assignment is continued only on a machine advertising continueCancelled", async () => {
    const cancelled = task({ ...failedTask, state: "cancelled", failure: undefined });
    const queued = await callContinue([cancelled], continuingMachines({ cancelled: true }));
    expect(queued.error).toBe(false);
    expect(queued.fake.creates).toHaveLength(1);
    const refused = await callContinue([cancelled], continuingMachines());
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("continue a cancelled session");
    expect(refused.fake.creates).toEqual([]);
  });

  test("get_queue moves continuable to a continuation that failed after landing", async () => {
    const y = task({
      id: "t-2",
      state: "failed",
      failure: { code: "session_failed", message: "exit 137" },
      assignment: { ...AT, window: "fix-it" },
      spec: { repo: ORIGIN, mode: "continue", continues: { task: "t-1", at: AT } },
    });
    const fake = leaderRelay([{ tasks: [failedTask, y], at: 6_000 }], continuingMachines());
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy);
    const queue = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} }))) as {
      tasks: Record<string, unknown>[];
    };
    expect(queue.tasks.find((t) => t["id"] === "t-1")).not.toHaveProperty("continuable");
    expect(queue.tasks.find((t) => t["id"] === "t-2")).toMatchObject({ continuable: true });
    lazy.stop();
  });

  test("get_queue withdraws continuable while a continuation waits and once one has the session", async () => {
    for (const state of ["ready", "running"] as const) {
      const underway = task({
        id: "t-2",
        state,
        spec: { repo: ORIGIN, mode: "continue", continues: { task: "t-1", at: AT } },
      });
      const fake = leaderRelay([{ tasks: [failedTask, underway], at: 6_000 }], continuingMachines());
      const lazy = new LazyRelay({ create: () => fake });
      // oxlint-disable-next-line no-await-in-loop -- one relay at a time
      const client = await connectedClient(lazy);
      // oxlint-disable-next-line no-await-in-loop -- one relay at a time
      const queue = JSON.parse(toolText(await client.callTool({ name: "get_queue", arguments: {} }))) as {
        tasks: Record<string, unknown>[];
      };
      expect(
        queue.tasks.find((t) => t["id"] === "t-1"),
        state,
      ).not.toHaveProperty("continuable");
      lazy.stop();
    }
  });
});

describe("pass_to_successor", () => {
  const AT = { deviceId: "device-2", exclave: "work", clone: "seance" };
  const active = task({
    id: "t-1",
    state: "running",
    spec: { repo: ORIGIN, mode: "worktree", prompt: "fix it" },
    assignment: { ...AT, window: "fix-it" },
  });
  const ACK = { taskId: "t-1", remoteBranch: "feature/x", tip: "a".repeat(40), pushed: true };
  /**
   * Production's shape. The poll runs on a fake clock, so the window costs no wall time and a busy runner
   * cannot overrun it: the read count is exact.
   */
  const POLL: PassPoll = { windowMs: 30_000, everyMs: 1_000 };

  /** The leader (device-1), advertising `successorSelf` unless held back, and `successorCarried` when `carries`. */
  function leaderMachines(capable = true, carries = false): Machine[] {
    const [leader, box] = autoMachines();
    const capabilities = [
      ...(capable ? [CAPABILITIES.successorSelf] : []),
      ...(carries ? [CAPABILITIES.successorCarried] : []),
    ];
    return [machine({ ...leader, ...(capabilities.length === 0 ? {} : { capabilities }) }), machine({ ...box })];
  }

  async function callSelf(
    opts: {
      readonly record?: string;
      readonly branches?: readonly { readonly repo: string; readonly branch: string }[];
      readonly pass?: Awaited<ReturnType<typeof passToSuccessor>>;
      /** The queue read number n answers with this task list. */
      readonly queued?: (n: number) => readonly Task[];
      readonly machines?: readonly Machine[];
      readonly leading?: boolean;
      /** The queue read number n carries these refused session passes. */
      readonly refused?: (n: number) => QueueResponse["passRefused"];
      /** This box (`device-2`, the task's) and the session's pane, for the check before the push. */
      readonly pane?: string;
    } = {},
  ): Promise<{
    text: string;
    error: boolean;
    passed: string[];
    /** The branches each call to the daemon carried. */
    carried: (readonly { readonly repo: string; readonly branch: string }[])[];
    queueReads: number;
    signals: (AbortSignal | undefined)[];
  }> {
    let reads = 0;
    const signals: (AbortSignal | undefined)[] = [];
    const fake = fakeRelay(opts.machines ?? leaderMachines(), (op) => {
      if (op === "queue") {
        const n = reads++;
        const passRefused = opts.refused?.(n);
        return {
          tasks: opts.queued?.(n) ?? [active],
          at: 6_000,
          ...(passRefused === undefined ? {} : { passRefused }),
        };
      }
      return new Error(`unexpected ${op}`);
    });
    if (opts.leading !== false) fake.setState({ scheduler: LEADING });
    const passed: string[] = [];
    const carried: (readonly { readonly repo: string; readonly branch: string }[])[] = [];
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(
      lazy,
      opts.pane === undefined ? null : fakeLocal(undefined, { deviceId: AT.deviceId }),
      () => {},
      undefined,
      undefined,
      (record, passOpts, branches) => {
        passed.push(record);
        carried.push(branches ?? []);
        signals.push(passOpts?.signal);
        return Promise.resolve(opts.pass ?? { ok: true, text: "pushed", pass: ACK });
      },
      POLL,
      undefined,
      () => opts.pane,
    );
    // Faked only once connected, so the handshake runs on real time; the call's own timers then fire only
    // as the loop below moves the clock, one poll interval per step.
    jest.useFakeTimers();
    try {
      let settled = false;
      const call = client
        .callTool({
          name: "pass_to_successor",
          arguments: {
            record: opts.record ?? "done: a; left: b",
            ...(opts.branches === undefined ? {} : { branches: opts.branches }),
          },
        })
        .finally(() => {
          settled = true;
        });
      // Past the window with a step to spare: a poll that outlives it fails here, not as a test timeout.
      for (let step = 0; step <= POLL.windowMs / POLL.everyMs + 1; step += 1) {
        // oxlint-disable-next-line no-await-in-loop -- each step waits for the call's chain to land
        await settle();
        if (settled) break;
        jest.advanceTimersByTime(POLL.everyMs);
      }
      expect(settled).toBe(true);
      const result = await call;
      return { text: toolText(result), error: result.isError === true, passed, carried, queueReads: reads, signals };
    } finally {
      jest.useRealTimers();
      lazy.stop();
    }
  }

  /** Lets the call's promise chain land; no timer fires meanwhile, the clock being fake. */
  async function settle(): Promise<void> {
    for (let round = 0; round < 20; round += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each round is one turn of the event loop
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
  }

  test("is always offered, takes a record, and both pass tools point at the right one for their case", async () => {
    const lazy = new LazyRelay({ create: () => fakeRelay([]) });
    const client = await connectedClient(lazy);
    try {
      const { tools } = await client.listTools();
      const own = tools.find((t) => t.name === "pass_to_successor");
      const other = tools.find((t) => t.name === "pass_task");
      expect(own?.annotations?.readOnlyHint).toBe(false);
      expect(own?.description).toContain("`pass_task` is for other tasks");
      expect(other?.description).toContain("To pass your own task use `pass_to_successor`");
      expect(own?.inputSchema).toMatchObject({ required: ["record"] });
    } finally {
      lazy.stop();
    }
  });

  test("a record over the bound is refused before the daemon is asked, so nothing is pushed", async () => {
    const result = await callSelf({ record: "x".repeat(SUCCESSOR_RECORD_MAX + 1) });
    expect(result.error).toBe(true);
    expect(result.text).toContain("1 over the 7168 allowed");
    expect(result.text).toContain("Nothing was pushed");
    expect(result.passed).toEqual([]);
    expect(result.queueReads).toBe(0);
    // The bound itself is allowed.
    expect(
      (await callSelf({ record: "x".repeat(SUCCESSOR_RECORD_MAX), queued: () => [{ ...active, successor: "t-2" }] }))
        .error,
    ).toBe(false);
  });

  test("a leader that predates it, or none leading, refuses before the daemon pushes anything", async () => {
    const old = await callSelf({ machines: leaderMachines(false) });
    expect([old.error, old.passed]).toEqual([true, []]);
    expect(old.text).toContain("needs `seance update`");
    expect(old.text).toContain("Nothing was pushed");
    const none = await callSelf({ leading: false });
    expect([none.error, none.passed]).toEqual([true, []]);
    expect(none.text).toContain("no verified scheduler is leading");
  });

  test("branches go to the daemon only under a leader that carries them, and never more than a pass carries", async () => {
    const branches = [{ repo: "spoke", branch: "work/x" }];
    const old = await callSelf({ branches });
    expect([old.error, old.passed]).toEqual([true, []]);
    expect(old.text).toContain("cannot carry branches of other repos yet");
    expect(old.text).toContain("Nothing was pushed");

    const ack = {
      taskId: "t-1",
      pushed: true,
      carried: [{ repo: "github.com/acme/spoke", remoteBranch: "work/x", tip: "c".repeat(40), pushed: true }],
    };
    const carrying = await callSelf({
      branches,
      machines: leaderMachines(true, true),
      pass: { ok: true, text: "pushed", pass: ack },
      queued: () => [{ ...active, successor: "t-2" }],
    });
    expect(carrying.error).toBe(false);
    expect(carrying.carried).toEqual([branches]);

    const many = Array.from({ length: CARRIED_BRANCHES_MAX + 1 }, (_, i) => ({ repo: `r${i}`, branch: "x" }));
    const tooMany = await callSelf({ branches: many, machines: leaderMachines(true, true) });
    expect([tooMany.error, tooMany.passed]).toEqual([true, []]);
    expect(tooMany.text).toContain(`at most ${CARRIED_BRANCHES_MAX}`);

    const twice = await callSelf({
      branches: [
        { repo: "spoke", branch: "a" },
        { repo: "spoke", branch: "b" },
      ],
      machines: leaderMachines(true, true),
    });
    expect([twice.error, twice.passed]).toEqual([true, []]);
  });

  test("a refused pass names every branch it pushed, the carried ones included", async () => {
    const ack = {
      taskId: "t-1",
      pushed: true,
      carried: [{ repo: "github.com/acme/spoke", remoteBranch: "work/x", tip: "c".repeat(40), pushed: true }],
    };
    const result = await callSelf({
      branches: [{ repo: "spoke", branch: "work/x" }],
      machines: leaderMachines(true, true),
      pass: { ok: true, text: "pushed", pass: ack },
      refused: () => [{ taskId: "t-1", code: "branch_missing", sentAt: Number.MAX_SAFE_INTEGER, at: 0 }],
    });
    expect(result.error).toBe(true);
    expect(result.text).toContain("github.com/acme/spoke: work/x");
  });

  test("a refusal from the daemon is the tool's error, in the daemon's words", async () => {
    const result = await callSelf({
      pass: { ok: false, text: "commit your changes first; nothing was pushed" },
    });
    expect(result).toMatchObject({
      error: true,
      text: "pass_to_successor refused: commit your changes first; nothing was pushed",
      queueReads: 0,
    });
  });

  test("the daemon is asked with the call's cancellation, so an interrupted call is never passed later", async () => {
    const result = await callSelf({ queued: () => [{ ...active, successor: "t-2" }] });
    expect(result.signals).toHaveLength(1);
    expect(result.signals[0]).toBeInstanceOf(AbortSignal);
  });

  test("no answer from the daemon is never worded as a refusal: the pass may have gone through", async () => {
    const result = await callSelf({
      pass: { ok: false, text: "the daemon did not answer in time", unanswered: true },
    });
    expect(result.error).toBe(false);
    expect(result.text).not.toContain("refused");
    expect(result.text).toContain("may be pushed and the pass may have gone through");
    expect(result.text).toContain("check get_queue");
    expect(result.text).toContain("end your turn now");
    expect(result.queueReads).toBe(0);
  });

  test("a successor the leader recorded is named, and the session told to end its turn", async () => {
    const result = await callSelf({ queued: () => [{ ...active, state: "superseded", successor: "t-2" }] });
    expect(result.error).toBe(false);
    expect(result.text).toContain("passed: the scheduler recorded successor t-2 for task t-1");
    expect(result.text).toContain("end your turn now");
    expect(result.passed).toEqual(["done: a; left: b"]);
  });

  test("the confirmation is polled for, and found when it lands within the window", async () => {
    const result = await callSelf({
      queued: (n) => [n < 2 ? active : { ...active, successor: "t-2" }],
    });
    expect(result.text).toContain("recorded successor t-2");
    expect(result.queueReads).toBe(3);
  });

  test("no successor within the window is told as such, not as a failure, and still ends the turn", async () => {
    const result = await callSelf({ queued: () => [active] });
    expect(result.error).toBe(false);
    expect(result.text).toContain("the branch is pushed (feature/x)");
    expect(result.text).toContain("as of now no successor exists");
    expect(result.text).toContain("check get_queue");
    expect(result.text).toContain("end your turn now");
    // One read at the start and one per interval through the window's last instant.
    expect(result.queueReads).toBe(31);
  });

  test("a Codex task's own pass is refused before the push under a leader that cannot pass one (codexPass)", async () => {
    const codex: Task = {
      ...active,
      spec: { ...active.spec, agent: "codex", autonomy: "auto" },
      assignment: { ...AT, window: "fix-it", pane: "%7" },
    };
    const refused = await callSelf({ pane: "%7", queued: () => [codex] });
    expect(refused.error).toBe(true);
    expect(refused.passed).toEqual([]);
    expect(refused.queueReads).toBe(1);
    expect(refused.text).toContain("cannot pass a Codex task yet");
    expect(refused.text).toContain("Nothing was pushed");

    const [leader, box] = leaderMachines();
    const able = [
      machine({ ...leader, capabilities: [CAPABILITIES.successorSelf, CAPABILITIES.codexPass] }),
      machine({ ...box }),
    ];
    expect((await callSelf({ pane: "%7", queued: () => [codex], machines: able })).passed).toHaveLength(1);
    // A Claude task in the pane reads nothing of it.
    const claude = { ...codex, spec: active.spec };
    expect((await callSelf({ pane: "%7", queued: () => [claude] })).passed).toHaveLength(1);
  });

  describe("a task its merge settled while this session kept working", () => {
    const MERGED_PR = "https://github.com/m/seance/pull/186";
    const settled: Task = {
      ...active,
      state: "done",
      doneBy: "merged",
      leftRunning: true,
      prUrl: MERGED_PR,
      assignment: { ...AT, window: "fix-it", pane: "%7" },
    };

    test("is refused before the daemon pushes anything, saying why and what to do instead", async () => {
      const result = await callSelf({ pane: "%7", queued: () => [settled] });
      expect(result.error).toBe(true);
      expect(result.passed).toEqual([]);
      expect(result.queueReads).toBe(1);
      expect(result.text).toContain("pass_to_successor refused: no successor can be made");
      expect(result.text).toContain(`Task t-1 is already done: its pull request ${MERGED_PR} merged`);
      expect(result.text).toContain('until "merged"');
      expect(result.text).toContain("Nothing was pushed");
      expect(result.text).toContain("spawn_session");
      expect(result.text).not.toContain("end your turn now");
    });

    test("is left to the daemon and the leader when the pane is another's, unknown, or carries a live task", async () => {
      const elsewhere = await callSelf({ pane: "%8", queued: () => [settled] });
      expect(elsewhere.passed).toHaveLength(1);
      const unknown = await callSelf({ queued: () => [settled] });
      expect(unknown.passed).toHaveLength(1);
      // A continuation in the same pane: the live task is the one the pass is for.
      const live: Task = { ...active, id: "t-2", createdAt: settled.createdAt + 1, assignment: settled.assignment };
      const reused = await callSelf({ pane: "%7", queued: () => [settled, { ...live, successor: "t-3" }] });
      expect(reused.passed).toHaveLength(1);
    });

    test("found finished after the push (the merge read landed in between) is a plain refusal, not 'not confirmed'", async () => {
      const result = await callSelf({ queued: (n) => [n < 2 ? active : settled] });
      expect(result.passed).toHaveLength(1);
      expect(result.queueReads).toBe(3);
      expect(result.error).toBe(true);
      expect(result.text).toContain("pass_to_successor refused: no successor exists");
      expect(result.text).toContain("is already done: its pull request");
      expect(result.text).toContain("The branch was pushed (feature/x)");
      expect(result.text).toContain("This session is not closed and stays open");
      expect(result.text).not.toContain("end your turn now");
    });
  });

  describe("the leader's refusal of the pass", () => {
    test("reaches the session as an error naming the code, the pushed branch and what to do", async () => {
      const result = await callSelf({
        refused: (n) => (n < 1 ? undefined : [{ taskId: "t-1", code: "branch_mismatch", sentAt: Date.now() }]),
      });
      expect(result.queueReads).toBe(2);
      expect(result.error).toBe(true);
      expect(result.text).toContain("pass_to_successor refused: no successor exists — the scheduler refused the pass");
      expect(result.text).toContain("(branch_mismatch)");
      expect(result.text).toContain("push this work to the pull request's branch");
      expect(result.text).toContain("The branch is pushed (feature/x)");
      expect(result.text).toContain("not closed by the pass and stays open");
      expect(result.text).not.toContain("nothing was pushed");
    });

    test("an earlier pass's refusal, or another task's, is not this one's", async () => {
      const stale = await callSelf({ refused: () => [{ taskId: "t-1", code: "conflict", sentAt: 1 }] });
      expect(stale.error).toBe(false);
      expect(stale.text).toContain("as of now no successor exists");
      const stampless = await callSelf({ refused: () => [{ taskId: "t-1", code: "conflict" }] });
      expect(stampless.error).toBe(false);
      const other = await callSelf({
        refused: () => [{ taskId: "t-9", code: "conflict", sentAt: Date.now() + 60_000 }],
      });
      expect(other.error).toBe(false);
    });

    test("a successor in the same read wins over a refusal", async () => {
      const result = await callSelf({
        queued: () => [{ ...active, successor: "t-2" }],
        refused: () => [{ taskId: "t-1", code: "conflict", sentAt: Date.now() + 60_000 }],
      });
      expect(result.text).toContain("recorded successor t-2");
    });
  });

  test("an ok with no ack has nothing to confirm and says only that it was sent", async () => {
    const result = await callSelf({ pass: { ok: true, text: "pushed, and the pass was sent to the scheduler" } });
    expect(result.error).toBe(false);
    expect(result.text).toContain("pushed, and the pass was sent to the scheduler.");
    expect(result.queueReads).toBe(0);
  });
});

describe("list_machines drain and set_machine_open's wording under a drainPass leader", () => {
  const CL = 1_763_000_000_000;
  const LEADER = machine({ capabilities: ["drain", "drainPass"] });
  const LEADS = { kind: "ready", deviceId: "device-1", term: 3 } as const;
  const closedBox = machine({
    deviceId: "device-2",
    name: "homelab",
    capabilities: ["close"],
    status: { at: 1, scan: 1, cl: CL },
  });
  const mkTask = (id: string, fields: Partial<Task> = {}): Task => ({
    id,
    spec: { repo: "github.com/m/seance", mode: "worktree", prompt: "x" },
    state: "running",
    createdAt: 1,
    assignment: { deviceId: "device-2", exclave: "main", clone: "seance" },
    ...fields,
  });
  const pane = (taskId?: string): { window: string; repo: string; path: string; taskId?: string } => ({
    window: "w",
    repo: "seance",
    path: "/x",
    ...(taskId === undefined ? {} : { taskId }),
  });

  interface Listed {
    readonly name: string;
    readonly drain?: {
      readonly draining: boolean;
      readonly moving?: number;
      readonly running?: number;
      readonly idle?: number;
      readonly waitingOnYou: number;
      readonly moved: number;
      readonly stuck: readonly {
        readonly taskId?: string;
        readonly reason: string;
        readonly window?: string;
        readonly pane?: string;
      }[];
      readonly empty: boolean | null;
    };
  }

  async function list(fake: FakeRelay, local: LocalMachine | null = null): Promise<readonly Listed[]> {
    const lazy = new LazyRelay({ create: () => fake });
    try {
      const client = await connectedClient(lazy, local);
      return JSON.parse(toolText(await client.callTool({ name: "list_machines", arguments: {} })));
    } finally {
      lazy.stop();
    }
  }

  const drainRelay = (machines: readonly Machine[], queue: () => unknown, sessions: () => unknown): FakeRelay => {
    const fake = fakeRelay(machines, (op) => {
      if (op === "queue") return queue();
      if (op === "sessions") return sessions();
      return {};
    });
    fake.setState({ scheduler: LEADS });
    return fake;
  };

  test("a closed machine carries its drain's counts, stuck reasons and emptiness", async () => {
    const fake = drainRelay(
      [LEADER, closedBox],
      () => ({
        tasks: [
          mkTask("t1"),
          mkTask("t2", { state: "needs-input" }),
          mkTask("t3", { spec: { repo: "github.com/m/seance", mode: "here", prompt: "x" } }),
          mkTask("t4", { successor: "s1" }),
        ],
        at: 1,
      }),
      () => ({
        sessions: [
          pane("t1"),
          pane("t2"),
          pane("t3"),
          pane(),
          {
            ...pane(),
            id: "%7",
            tags: {
              "owner.label": { value: "owner's notes", at: 1, scope: "conversation" },
              "self.name": { value: "self chosen", at: 1, scope: "process" },
            },
          },
        ],
        at: 1,
      }),
    );
    const listed = await list(fake);
    // An untasked pane by its window and pane, never a label or `self.name`: this reaches an agent's context.
    expect(listed.find((m) => m.name === "homelab")?.drain).toEqual({
      draining: true,
      moving: 2,
      waitingOnYou: 1,
      moved: 1,
      stuck: [
        { taskId: "t3", reason: "Can't move: runs in the clone" },
        { reason: "Not a task: close it yourself", window: "w" },
        { reason: "Not a task: close it yourself", window: "w", pane: "%7" },
      ],
      empty: false,
    });
    expect(JSON.stringify(listed)).not.toMatch(/owner's notes|self chosen/u);
    expect(listed.find((m) => m.name === "Laptop")).not.toHaveProperty("drain");
  });

  test("a soft-closed machine says it is not draining, and what still runs there, idle or not", async () => {
    const soft = { ...closedBox, capabilities: ["close", "softClose"] };
    const fake = drainRelay(
      [LEADER, soft],
      () => ({
        tasks: [
          mkTask("t1"),
          mkTask("t2"),
          mkTask("t3", { state: "needs-input" }),
          mkTask("t4", { spec: { repo: "github.com/m/seance", mode: "here", prompt: "x" } }),
        ],
        at: 1,
        idle: [{ taskId: "t2", since: 1 }],
      }),
      () => ({ sessions: [pane("t1"), pane("t2"), pane("t3"), pane("t4")], at: 1 }),
    );
    expect((await list(fake)).find((m) => m.name === "homelab")?.drain).toEqual({
      draining: false,
      running: 2,
      idle: 1,
      waitingOnYou: 1,
      moved: 0,
      stuck: [],
      empty: false,
    });
  });

  test("a closed machine whose sessions cannot be read says empty is unknown", async () => {
    const fake = drainRelay(
      [LEADER, closedBox],
      () => ({ tasks: [mkTask("t1")], at: 1 }),
      () => ({ ok: false, code: "internal_error", message: "no" }),
    );
    expect((await list(fake)).find((m) => m.name === "homelab")?.drain).toMatchObject({ moving: 1, empty: null });
  });

  test("no drain under a leader without drainPass, for an open machine, or when the queue cannot be read", async () => {
    const old = drainRelay(
      [machine({ capabilities: ["drain"] }), closedBox],
      () => ({ tasks: [], at: 1 }),
      () => ({ sessions: [], at: 1 }),
    );
    expect((await list(old)).every((m) => m.drain === undefined)).toBe(true);
    const open = drainRelay(
      [LEADER, { ...closedBox, status: { at: 1, scan: 1 } }],
      () => ({ tasks: [], at: 1 }),
      () => ({ sessions: [], at: 1 }),
    );
    expect((await list(open)).every((m) => m.drain === undefined)).toBe(true);
    const unreadable = drainRelay(
      [LEADER, closedBox],
      () => ({ ok: false, code: "internal_error", message: "no" }),
      () => ({ sessions: [], at: 1 }),
    );
    expect((await list(unreadable)).every((m) => m.drain === undefined)).toBe(true);
  });

  test("this machine's own sessions are read from its local daemon, never as a relay request to itself", async () => {
    const own = machine({
      capabilities: ["drain", "drainPass", "close"],
      status: { at: 1, scan: 1, cl: CL },
    });
    const fake = drainRelay(
      [own],
      () => ({
        tasks: [mkTask("t1", { assignment: { deviceId: "device-1", exclave: "main", clone: "seance" } })],
        at: 1,
      }),
      () => ({ sessions: [pane("never")], at: 1 }),
    );
    const local = fakeLocal((op) => (op === "sessions" ? { sessions: [], at: 1 } : {}));
    const listed = await list(fake, local);
    expect(listed[0]?.drain?.empty).toBe(true);
    expect(local.requests.map((r) => r.op)).toEqual(["sessions"]);
    expect(fake.requests.some((r) => r.op === "sessions")).toBe(false);
  });

  test("a close under a drainPass leader says the running tasks will be passed on", async () => {
    const target = machine({ deviceId: "device-2", name: "homelab", capabilities: ["close"] });
    const fake = fakeRelay([LEADER, target], () => ({ ok: true, closed: CL }));
    fake.setState({ scheduler: LEADS });
    const lazy = new LazyRelay({ create: () => fake });
    const client = await connectedClient(lazy, fakeLocal());
    const result = await client.callTool({ name: "set_machine_open", arguments: { machine: "homelab", open: false } });
    lazy.stop();
    expect(toolText(result)).toBe(
      "homelab is closed to new work; its running tasks will be passed to other machines in 10 minutes unless you reopen it",
    );
  });
});
