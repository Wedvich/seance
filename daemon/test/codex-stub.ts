/**
 * A `codex` stand-in for the Codex login's tests (`codexStub`, fixtures.ts): `--version`, `app-server` on stdio and
 * `login`/`logout`, each answering from a scenario file the test rewrites between probes. Like the real 0.170.0, the
 * app-server answers line by line and exits at EOF on stdin without answering what is still pending (docs/codex.md,
 * "Quota"). Every call appends what it saw to `<scenario>.calls`: argv, `CODEX_HOME`, cwd and whether
 * `CREDENTIALS_DIRECTORY` reached it.
 *
 * For a Codex session's launch (`agents/codex.ts`) it is also `app-server --listen unix://PATH`, which, as the real
 * one, listens in a 0700 directory of its own and links PATH to that socket, appending each request it takes to
 * `<scenario>.rpc`; and `resume --remote unix://PATH -- <thread>`, the TUI, which titles its pane and idles.
 *
 * With `turn` set, the first turn runs as the real 0.170.0's did in the item 7 spike: `thread/status/changed` to
 * active, `turn/started`, `account/rateLimits/updated` (to every connection, as the real server's per-thread
 * subscription would), then by `turn`: `complete` updates its plan, runs two command items in parallel
 * and an agent message's delta, then goes idle and `turn/completed`; `approval` waits on an approval,
 * sending the server request no daemon may answer; `hold` stays busy. `turn/steer` is taken only into the running
 * turn it names. `turn/interrupt` ends a running turn
 * `interrupted`. Each turn also announces a decoy: another thread's approval wait, which no reader may take as its own.
 * With `answer`, a `complete` turn ends on that agent message. An ephemeral `thread/start` (the turn-end classifier's)
 * starts a thread of its own, never the session's, whose turn answers `{"label": <label>}` and completes, as the real
 * 0.171.0 did in S10; `thread/unsubscribe` is taken.
 * `thread/resume` subscribes its connection and answers the thread's status; on a server that has started no thread it
 * loads the one named, as the real server loads a thread from the home's store for a continuation (`resumeError`
 * answers an error instead, a store that lost it). `thread/turns/list` answers the turn. A reply to a server request
 * is logged as `(response)`.
 *
 * Remote control, as the real 0.170.0 did in the item 9 spike: `remoteControl/*` answers only a connection whose
 * `initialize` opted into `experimentalApi` (as `turn/start`'s `collaborationMode` does, plan mode's spike on 0.172.0); `enable` turns it on for this server, `connected` while no other server on
 * the home holds the backend's one connection (`<scenario>.slot` names the holder's pid) and `errored` while one does;
 * `disable` turns it off and frees the slot, as the server's exit does. Pairing needs it on; `pairing/status` reads
 * claimed (unless `remote.unclaimed`) and adds the phone `cli_new` to the environment's clients (`<scenario>.clients`,
 * seeded from `remote.clients`); `client/revoke` removes one.
 */
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

type Label = "ASKS" | "DONE" | "hang";

interface Scenario {
  readonly version?: string;
  /** `--version` exits with this instead of printing. */
  readonly versionExit?: number;
  /** The answer to `account/read`: a result or an error, as the wire carries it. */
  readonly account?: unknown;
  readonly rateLimits?: unknown;
  /** Never answer `account/rateLimits/read`: the probe's timeout ends it. */
  readonly hang?: boolean;
  /** Write this many bytes of notification lines before answering. */
  readonly flood?: number;
  readonly loginExit?: number;
  /** `--listen`'s own directory's mode (0o700 as the real one's by default): a test of the daemon's ownership check. */
  readonly listenDirMode?: number;
  /** The `codexHome` `initialize` answers, instead of the `CODEX_HOME` the server runs under. */
  readonly codexHome?: string;
  /** `thread/start` answers this error code. */
  readonly threadStartError?: number;
  /** `thread/start` answers this thread id instead of a fresh UUIDv7. */
  readonly threadId?: string;
  /** `thread/resume` answers this error. */
  readonly resumeError?: { readonly code: number; readonly message: string; readonly data?: unknown };
  readonly reportTool?: boolean;
  /** `--listen` exits at once, binding nothing. */
  readonly listenExit?: number;
  /** How the first turn runs on the listening server; absent, it announces nothing. */
  readonly turn?: "complete" | "hold" | "approval";
  /** A `complete` turn's final agent message, before its end: what the turn-end classifier reads. */
  readonly answer?: string;
  /**
   * The classifier's label on an ephemeral thread's turn (`codex/asks.ts`), or one per call in order (the last
   * repeating); `hang` never ends that turn.
   */
  readonly label?: Label | readonly Label[];
  readonly remote?: {
    /** `enable` answers an error. */
    readonly refuse?: boolean;
    /** `pairing/status` never reads claimed. */
    readonly unclaimed?: boolean;
    /** The environment's clients before any pairing. */
    readonly clients?: readonly string[];
  };
}

const [scenarioPath = "", ...args] = process.argv.slice(2);
const scenario: Scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
appendFileSync(
  `${scenarioPath}.calls`,
  `${JSON.stringify({
    argv: args,
    codexHome: process.env["CODEX_HOME"] ?? null,
    cwd: process.cwd(),
    credentials: process.env["CREDENTIALS_DIRECTORY"] !== undefined,
  })}\n`,
);

const write = (message: unknown): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

if (args[0] === "--version") {
  if (scenario.versionExit !== undefined) process.exit(scenario.versionExit);
  process.stdout.write(`codex-cli ${scenario.version ?? "0.170.0"}\n`);
  process.exit(0);
}

if (args[0] === "login" || args[0] === "logout") {
  process.stdout.write(`stub ${args[0]}\n`);
  process.exit(scenario.loginExit ?? 0);
}

if (args[0] === "resume") {
  // The TUI's join: titled as the real one titles its pane (its thread's name), so the pane registers. Like the real
  // one (0.170.0) it outlives a hangup: only the launch script's own `TERM` ends it.
  process.on("SIGHUP", () => undefined);
  process.stdout.write("\u001B]2;codex\u0007stub tui\n");
  setInterval(() => undefined, 60_000);
} else if (args[0] === "app-server" && args[1] === "--listen") {
  await listen(args[2] ?? "");
} else if (args[0] === "app-server") {
  await stdio();
} else {
  process.exit(2);
}

async function listen(url: string): Promise<void> {
  if (scenario.listenExit !== undefined) process.exit(scenario.listenExit);
  const link = url.replace(/^unix:\/\//u, "");
  // Short and fixed under `/tmp`, as the real `/tmp/codex-daemon-<uid>/`: a socket path has ~104 bytes on macOS.
  const own = mkdtempSync("/tmp/seance-cxstub-");
  chmodSync(own, scenario.listenDirMode ?? 0o700);
  const socket = join(own, "s.sock");
  const cleanup = (): void => {
    rmSync(own, { recursive: true, force: true });
  };
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      cleanup();
      process.exit(0);
    });
  }
  process.on("exit", cleanup);
  const peers = new Set<{ send: (text: string) => unknown }>();
  const experimental = new WeakSet<object>();
  const slotPath = `${scenarioPath}.slot`;
  const clientsPath = `${scenarioPath}.clients`;
  const ENVIRONMENT = "env_stub";
  let remote = false;
  const holdsSlot = (): boolean => existsSync(slotPath) && readFileSync(slotPath, "utf8") === String(process.pid);
  const freeSlot = (): void => {
    if (holdsSlot()) rmSync(slotPath, { force: true });
  };
  process.on("exit", freeSlot);
  const remoteStatus = (): object => {
    if (!remote) return { status: "disabled", serverName: "stub", installationId: "inst", environmentId: null };
    if (!existsSync(slotPath)) writeFileSync(slotPath, String(process.pid));
    return {
      status: holdsSlot() ? "connected" : "errored",
      serverName: "stub",
      installationId: "inst",
      environmentId: ENVIRONMENT,
    };
  };
  const clients = (): string[] =>
    existsSync(clientsPath) ? JSON.parse(readFileSync(clientsPath, "utf8")) : [...(scenario.remote?.clients ?? [])];
  const setClients = (next: readonly string[]): void => writeFileSync(clientsPath, JSON.stringify(next));
  const announce = (method: string, params: unknown): void => {
    for (const peer of peers) peer.send(JSON.stringify({ method, params }));
  };
  let thread = "";
  let classifier = "";
  let classified = 0;
  /** The classifier's turn, as the real one: its status, its message, then its completion, all naming its own thread. */
  const classify = (): void => {
    const labels = Array.isArray(scenario.label) ? scenario.label : [scenario.label ?? "DONE"];
    const label: Label = labels[Math.min(classified, labels.length - 1)] ?? "DONE";
    classified += 1;
    if (label === "hang") return;
    const turn = { threadId: classifier, turnId: "turn-c" };
    announce("thread/status/changed", { threadId: classifier, status: { type: "active", activeFlags: [] } });
    announce("item/completed", {
      ...turn,
      item: { type: "agentMessage", id: "mc", text: JSON.stringify({ label }) },
    });
    announce("thread/status/changed", { threadId: classifier, status: { type: "idle" } });
    announce("turn/completed", { threadId: classifier, turn: { id: "turn-c", status: "completed" } });
  };
  let status: { type: string; activeFlags?: string[] } = { type: "idle" };
  let turnStatus = "completed";
  const setStatus = (next: typeof status): void => {
    status = next;
    announce("thread/status/changed", { threadId: thread, status });
  };
  const endTurn = (how: string): void => {
    turnStatus = how;
    setStatus({ type: "idle" });
    announce("turn/completed", { threadId: thread, turn: { id: "turn-1", status: how } });
  };
  const runTurn = (): void => {
    if (scenario.turn === undefined) return;
    turnStatus = "inProgress";
    setStatus({ type: "active", activeFlags: [] });
    announce("turn/started", { threadId: thread, turn: { id: "turn-1", status: "inProgress" } });
    announce("thread/status/changed", {
      threadId: "019a0000-0000-7000-8000-000000000000",
      status: { type: "active", activeFlags: ["waitingOnApproval"] },
    });
    announce("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: { usedPercent: 9 } } });
    if (scenario.turn === "complete") {
      // The session digest's level 1 (E3): a plan, then two commands in parallel, the first failing first.
      const command = (id: string, cmd: string, itemStatus: string) => ({
        type: "commandExecution",
        id,
        command: cmd,
        commandActions: [],
        cwd: process.cwd(),
        status: itemStatus,
      });
      const plan = [
        { step: "Read the spec", status: "completed" },
        { step: "Run the tests", status: "inProgress" },
      ];
      announce("turn/plan/updated", { threadId: thread, turnId: "turn-1", explanation: null, plan });
      announce("item/started", {
        threadId: thread,
        turnId: "turn-1",
        item: command("c1", "bun run test", "inProgress"),
      });
      announce("item/started", { threadId: thread, turnId: "turn-1", item: command("c2", "git status", "inProgress") });
      announce("item/completed", {
        threadId: thread,
        turnId: "turn-1",
        item: command("c1", "bun run test", "failed"),
      });
      announce("item/completed", {
        threadId: thread,
        turnId: "turn-1",
        item: command("c2", "git status", "completed"),
      });
      announce("item/agentMessage/delta", { threadId: thread, turnId: "turn-1", itemId: "m1", delta: "never kept" });
      if (scenario.answer !== undefined) {
        announce("item/completed", {
          threadId: thread,
          turnId: "turn-1",
          item: { type: "agentMessage", id: "m1", text: scenario.answer, phase: "final_answer" },
        });
      }
      setTimeout(() => endTurn("completed"), 50);
    }
    if (scenario.turn === "approval") {
      setStatus({ type: "active", activeFlags: ["waitingOnApproval"] });
      for (const peer of peers) {
        peer.send(
          JSON.stringify({
            id: 900,
            method: "item/commandExecution/requestApproval",
            params: { threadId: thread, turnId: "turn-1", itemId: "i-1", command: "git commit" },
          }),
        );
      }
    }
  };
  Bun.serve({
    unix: socket,
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("websocket only", { status: 400 })),
    websocket: {
      open: (ws) => {
        // Before any `thread/resume`: the real server sends a thread's status to any client, its turns only to one
        // subscribed. The stub's simplification is to subscribe the launch's connection from the start.
        if (peers.size === 0) peers.add(ws);
      },
      close: (ws) => {
        peers.delete(ws);
      },
      message: (ws, data) => {
        const message = JSON.parse(String(data));
        if (typeof message.id !== "number") return;
        appendFileSync(
          `${scenarioPath}.rpc`,
          `${JSON.stringify({ method: message.method ?? "(response)", params: message.params })}\n`,
        );
        if (message.method === undefined) return;
        const reply = (body: object): void => {
          ws.send(JSON.stringify({ id: message.id, ...body }));
        };
        // As the real one: remote control, and a turn's `collaborationMode`, only for a connection that opted in.
        const experimentalOnly =
          (typeof message.method === "string" && message.method.startsWith("remoteControl/")) ||
          (message.method === "turn/start" && message.params?.collaborationMode !== undefined);
        if (experimentalOnly && !experimental.has(ws)) {
          reply({ error: { code: -32_600, message: `${message.method} requires experimentalApi capability` } });
        } else if (message.method === "initialize") {
          if (message.params?.capabilities?.experimentalApi === true) experimental.add(ws);
          reply({ result: { userAgent: "stub", codexHome: scenario.codexHome ?? process.env["CODEX_HOME"] ?? null } });
        } else if (message.method === "remoteControl/enable") {
          if (scenario.remote?.refuse === true) {
            reply({ error: { code: -32_603, message: "stub refused" } });
          } else {
            remote = true;
            reply({ result: remoteStatus() });
          }
        } else if (message.method === "remoteControl/disable") {
          remote = false;
          freeSlot();
          reply({ result: remoteStatus() });
        } else if (message.method === "remoteControl/status/read") {
          reply({ result: remoteStatus() });
        } else if (message.method === "remoteControl/pairing/start") {
          reply(
            remote
              ? {
                  result: {
                    pairingCode: "1234567890",
                    manualPairingCode: "STUB-CODE",
                    environmentId: ENVIRONMENT,
                    expiresAt: Math.floor(Date.now() / 1000) + 600,
                  },
                }
              : { error: { code: -32_600, message: "remote control pairing requires remote control to be enabled" } },
          );
        } else if (message.method === "remoteControl/pairing/status") {
          const claimed = scenario.remote?.unclaimed !== true;
          if (claimed && !clients().includes("cli_new")) setClients([...clients(), "cli_new"]);
          reply({ result: { claimed } });
        } else if (message.method === "remoteControl/client/list") {
          reply({
            result: { data: clients().map((clientId) => ({ clientId, deviceType: "phone" })), nextCursor: null },
          });
        } else if (message.method === "remoteControl/client/revoke") {
          setClients(clients().filter((id) => id !== message.params?.clientId));
          reply({ result: {} });
        } else if (message.method === "thread/start" && message.params?.ephemeral === true) {
          classifier = Bun.randomUUIDv7();
          reply({ result: { thread: { id: classifier, ephemeral: true } } });
        } else if (message.method === "turn/start" && classifier !== "" && message.params?.threadId === classifier) {
          reply({ result: { turn: { id: "turn-c", status: "inProgress" } } });
          setTimeout(classify, 10);
        } else if (message.method === "thread/unsubscribe") {
          reply({ result: { status: "unsubscribed" } });
        } else if (message.method === "thread/start") {
          thread = scenario.threadId ?? Bun.randomUUIDv7();
          reply(
            scenario.threadStartError === undefined
              ? { result: { thread: { id: thread } } }
              : { error: { code: scenario.threadStartError, message: "stub refused" } },
          );
        } else if (message.method === "mcpServerStatus/list") {
          const tools = scenario.reportTool === true ? { report_task_done: { name: "report_task_done" } } : {};
          reply({ result: { data: [{ name: "seance", tools }], nextCursor: null } });
        } else if (message.method === "turn/start") {
          reply({ result: { turn: { id: "turn-1", status: "inProgress" } } });
          runTurn();
        } else if (message.method === "turn/steer") {
          // As the real one: taken only into the running turn it names, else an error the caller falls back on.
          reply(
            turnStatus === "inProgress" && message.params?.expectedTurnId === "turn-1"
              ? { result: { turnId: "turn-1" } }
              : { error: { code: -32600, message: "no active turn to steer" } },
          );
        } else if (message.method === "thread/inject_items") {
          // As the real one (spike 2026-12-01): appended to the thread's history, no turn started.
          reply({ result: {} });
        } else if (message.method === "thread/resume") {
          if (scenario.resumeError !== undefined) {
            reply({ error: scenario.resumeError });
            return;
          }
          if (thread === "") thread = String(message.params?.threadId);
          peers.add(ws);
          reply({ result: { thread: { id: message.params?.threadId, status } } });
        } else if (message.method === "thread/turns/list") {
          reply({ result: { data: [{ id: "turn-1", status: turnStatus }], nextCursor: null } });
        } else if (
          message.method === "turn/interrupt" &&
          classifier !== "" &&
          message.params?.threadId === classifier
        ) {
          reply({ result: {} });
        } else if (message.method === "turn/interrupt") {
          reply({ result: {} });
          if (turnStatus === "inProgress") endTurn("interrupted");
        } else if (message.method === "account/rateLimits/read") {
          reply(scenario.rateLimits ?? { result: null });
        } else {
          reply({ error: { code: -32601, message: "unknown" } });
        }
      },
    },
  });
  symlinkSync(socket, link);
  // Held until the pane's hangup: the real server outlives no TUI either.
  setInterval(() => undefined, 60_000);
}

async function stdio(): Promise<void> {
  // The real server announces state unprompted; a reader must skip what carries no id.
  write({ method: "remoteControl/status/changed", params: { status: "disabled" } });
  if (scenario.flood !== undefined) {
    const line = `${JSON.stringify({ method: "noise", params: { pad: "x".repeat(1000) } })}\n`;
    for (let sent = 0; sent < scenario.flood; sent += line.length) process.stdout.write(line);
  }

  const answer = (id: number, body: unknown): void => {
    write({ id, ...(typeof body === "object" && body !== null ? body : { result: body }) });
  };

  let pending = "";
  for await (const chunk of process.stdin) {
    pending += String(chunk);
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      const message = JSON.parse(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
      if (message.method === "initialize") answer(message.id, { result: { userAgent: "stub" } });
      if (message.method === "account/read") answer(message.id, scenario.account ?? { result: null });
      if (message.method === "account/rateLimits/read" && scenario.hang !== true) {
        answer(message.id, scenario.rateLimits ?? { result: null });
      }
    }
  }
  process.exit(0);
}
