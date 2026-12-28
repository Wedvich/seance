import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adapterAudit,
  admitAudit,
  auditLogChecks,
  availabilityAudit,
  brokerAudit,
  cliSink,
  custodianAudit,
  despawnAudit,
  drainAskAudit,
  ensureAuditLog,
  enqueueAudit,
  queueAudit,
  repeatAudit,
  messageAudit,
  watchAudit,
  spawnAudit,
  traitRefusalAudit,
  type AuditSink,
} from "./audit.ts";
import { logPath } from "./paths.ts";

const modeOf = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;
/** Only root can write a file it has no write bit on, so the unwritable cases can't be exercised as root. */
const unprivileged = process.getuid?.() !== 0;

const collected: string[] = [];
const collect: AuditSink = (line) => void collected.push(line);
const emitted = (): string => collected.join("\n");

let stateDir: string | undefined;
let realStateDir: string | undefined;
let realError: typeof console.error;
const errors: string[] = [];

beforeEach(async () => {
  collected.length = 0;
  errors.length = 0;
  realStateDir = process.env["SEANCE_STATE_DIR"];
  stateDir = await mkdtemp(join(tmpdir(), "seance-audit-"));
  process.env["SEANCE_STATE_DIR"] = stateDir;
  realError = console.error;
  console.error = (line: string): void => void errors.push(line);
});

afterEach(async () => {
  console.error = realError;
  if (realStateDir === undefined) delete process.env["SEANCE_STATE_DIR"];
  else process.env["SEANCE_STATE_DIR"] = realStateDir;
  if (stateDir !== undefined) await rm(stateDir, { recursive: true, force: true });
});

describe("spawn audit lines", () => {
  const audit = spawnAudit("relay", collect);

  test("the prompt is a length and a hash, never the text", async () => {
    await audit.request({ repo: "myrepo", mode: "worktree", prompt: "deploy the thing" });
    expect(emitted()).toContain("promptLen=16");
    expect(emitted()).toMatch(/promptSha=[0-9a-f]{8}/u);
    expect(emitted()).not.toContain("deploy the thing");
  });

  test("the same prompt hashes the same way, so repeats are recognisable", async () => {
    await audit.request({ repo: "myrepo", mode: "here", prompt: "same" });
    await audit.request({ repo: "myrepo", mode: "here", prompt: "same" });
    const [first, second] = collected;
    expect(first).toBe(second);
  });

  test("an absent prompt reads as none rather than as a hash of nothing", async () => {
    await audit.request({ repo: "myrepo", mode: "here" });
    expect(emitted()).toContain("prompt=none");
  });

  test("defaults are recorded as they will be applied, not as absent", async () => {
    await audit.request({ repo: "myrepo", mode: "here" });
    expect(emitted()).toContain('model="opus" effort="medium"');
  });

  test("a Codex spawn says so, with Codex's default model, and a Claude one stays byte-identical", async () => {
    await audit.request({ repo: "myrepo", mode: "worktree", agent: "codex", prompt: "p" });
    expect(emitted()).toContain('agent=codex repo="myrepo"');
    expect(emitted()).toContain('model="gpt-6.2-sol"');
    collected.length = 0;
    await audit.request({ repo: "myrepo", mode: "worktree", prompt: "p" });
    expect(emitted()).not.toContain("agent=");
  });

  test("a despawn of a Codex pane names its agent; a Claude one's line is unchanged", async () => {
    const despawn = despawnAudit("relay", collect);
    await despawn.ok({ window: "w", outcome: "killed", agent: "codex" });
    expect(emitted()).toBe('audit despawn origin=relay ok window="w" outcome=killed agent=codex');
    collected.length = 0;
    await despawn.ok({ window: "w", outcome: "exited" });
    expect(emitted()).toBe('audit despawn origin=relay ok window="w" outcome=exited');
  });

  test("origin separates a spawn typed at the machine from one that arrived over the relay", async () => {
    await spawnAudit("cli", collect).request({ repo: "myrepo", mode: "here" });
    await spawnAudit("relay", collect).request({ repo: "myrepo", mode: "here" });
    expect(collected[0]).toContain("origin=cli");
    expect(collected[1]).toContain("origin=relay");
  });

  test("client separates which app-role client formed the request, and stays quotable free text", async () => {
    await audit.request({ repo: "myrepo", mode: "here", client: "mcp" });
    expect(emitted()).toContain('origin=relay client="mcp" repo="myrepo"');
  });

  test("a request without a client — an older sender — carries no client field at all", async () => {
    await audit.request({ repo: "myrepo", mode: "here" });
    expect(emitted()).not.toContain("client=");
    expect(emitted()).toContain('origin=relay repo="myrepo"');
  });

  test("plan mode is recorded, so the log says which spawns started constrained", async () => {
    await audit.request({ repo: "myrepo", mode: "here", plan: true });
    expect(emitted()).toContain("plan=true");
  });

  test("a spawn that did not ask for plan mode carries no plan field at all", async () => {
    await audit.request({ repo: "myrepo", mode: "here", plan: false });
    expect(emitted()).not.toContain("plan=");
  });

  test("a level is recorded when the request names one, and only then", async () => {
    await audit.request({ repo: "myrepo", mode: "here", autonomy: "auto" });
    expect(emitted()).toContain("autonomy=auto ");
  });

  test("a spawn naming no level carries no autonomy field, so ordinary lines stay byte-identical", async () => {
    await audit.request({ repo: "myrepo", mode: "here" });
    expect(emitted()).not.toContain("autonomy=");
  });
});

describe("availability audit lines", () => {
  test("one line per request: origin, the asked state, the outcome; an unparsed request says `open=-`", async () => {
    const out: string[] = [];
    const audit = availabilityAudit("relay", (line) => void out.push(line));
    await audit(false, "closed");
    await audit(true, "reopened");
    await audit(null, "invalid_request");
    expect(out).toEqual([
      "audit availability origin=relay open=false outcome=closed",
      "audit availability origin=relay open=true outcome=reopened",
      "audit availability origin=relay open=- outcome=invalid_request",
    ]);
  });

  test("soft=true is appended after now, only when set", async () => {
    const out: string[] = [];
    const audit = availabilityAudit("relay", (line) => void out.push(line));
    await audit(false, "closed", undefined, true);
    await audit(true, "reopened", false, true);
    await audit(false, "unchanged", false, false);
    expect(out).toEqual([
      "audit availability origin=relay open=false outcome=closed soft=true",
      "audit availability origin=relay open=true outcome=reopened soft=true",
      "audit availability origin=relay open=false outcome=unchanged",
    ]);
  });

  test("now=true is appended only when it was set, so every other line is byte-identical", async () => {
    const out: string[] = [];
    const audit = availabilityAudit("relay", (line) => void out.push(line));
    await audit(false, "closed", true);
    await audit(false, "closed", false);
    await audit(false, "unchanged", undefined);
    expect(out).toEqual([
      "audit availability origin=relay open=false outcome=closed now=true",
      "audit availability origin=relay open=false outcome=closed",
      "audit availability origin=relay open=false outcome=unchanged",
    ]);
  });
});

describe("drain ask audit lines", () => {
  test("one line per act: origin drain, the quoted task, the outcome, and never a pane or text", async () => {
    const out: string[] = [];
    const audit = drainAskAudit((line) => void out.push(line));
    await audit("t-1", "typed");
    await audit('t"2', "interrupted");
    await audit("t-3", "skipped");
    expect(out).toEqual([
      'audit drain origin=drain task="t-1" outcome=typed',
      'audit drain origin=drain task="t\\"2" outcome=interrupted',
      'audit drain origin=drain task="t-3" outcome=skipped',
    ]);
  });
});

describe("repeat audit lines", () => {
  test("one line per act: origin repeat, the quoted run and series, an enumerated reason, never a slot or zone", async () => {
    const out: string[] = [];
    const audit = repeatAudit((line) => void out.push(line));
    await audit({ op: "minted", task: "first.abc", series: "first" });
    await audit({ op: "ended", task: 't"2', series: "s", reason: "cancelled" });
    await audit({ op: "refused", task: "s.x", series: "s", reason: "create_failed" });
    expect(out).toEqual([
      'audit repeat origin=repeat op=minted task="first.abc" series="first"',
      'audit repeat origin=repeat op=ended task="t\\"2" series="s" reason=cancelled',
      'audit repeat origin=repeat op=refused task="s.x" series="s" reason=create_failed',
    ]);
  });
});

describe("custodian audit lines", () => {
  test("start, kill and end: origin custodian, the quoted exclave, pane ids and enumerated reasons only", async () => {
    const out: string[] = [];
    const audit = custodianAudit((line) => void out.push(line));
    await audit.start('ex"1', "%7", "started");
    await audit.start("default", null, "launch_failed");
    await audit.kill("%7", "deadline", "killed");
    await audit.end("%7", "failed", "deadline");
    await audit.end(null, "failed", "lost");
    await audit.kill("%7", "done", "exited");
    await audit.end("%7", "healthy", "done");
    expect(out).toEqual([
      'audit custodian origin=custodian op=start exclave="ex\\"1" pane=%7 outcome=started',
      'audit custodian origin=custodian op=start exclave="default" pane=- outcome=launch_failed',
      "audit custodian origin=custodian op=kill pane=%7 reason=deadline outcome=killed",
      "audit custodian origin=custodian op=end pane=%7 outcome=failed reason=deadline",
      "audit custodian origin=custodian op=end pane=- outcome=failed reason=lost",
      "audit custodian origin=custodian op=kill pane=%7 reason=done outcome=exited",
      "audit custodian origin=custodian op=end pane=%7 outcome=healthy reason=done",
    ]);
  });

  test("close and worktree lines: pane, task and an enumerated outcome, never a path or text", async () => {
    const out: string[] = [];
    const audit = custodianAudit((line) => void out.push(line));
    await audit.close("%7", "t-1", "exited");
    await audit.close("%8", null, "busy");
    await audit.close("%9", null, "not_custodian");
    await audit.removedWorktree("%7", "t-1", "origin");
    await audit.keptWorktree("%7", "t-2", "dirty");
    expect(out).toEqual([
      "audit custodian origin=custodian op=close pane=%7 task=t-1 outcome=exited",
      "audit custodian origin=custodian op=close pane=%8 task=- outcome=busy",
      "audit custodian origin=custodian op=close pane=%9 task=- outcome=not_custodian",
      "audit custodian origin=custodian op=worktree pane=%7 task=t-1 outcome=removed how=origin",
      "audit custodian origin=custodian op=worktree pane=%7 task=t-2 outcome=kept why=dirty",
    ]);
  });
});

describe("custodian refusal line", () => {
  test("the seat declining to start rounds: one op, one enumerated reason, nothing else", async () => {
    const out: string[] = [];
    const audit = custodianAudit((line) => void out.push(line));
    await audit.refused("sandbox_undrilled");
    await audit.refused("toolchain");
    expect(out).toEqual([
      "audit custodian origin=custodian op=refused reason=sandbox_undrilled",
      "audit custodian origin=custodian op=refused reason=toolchain",
    ]);
  });
});

describe("message audit lines", () => {
  test("one shape per sender: a task, an untasked session, and a sender no pane could be found for; never text", async () => {
    const out: string[] = [];
    const audit = messageAudit((line) => void out.push(line));
    await audit({ dir: "out", from: "t-1", to: "t-2", kind: "note", bytes: 12, outcome: "delivered" });
    await audit({ dir: "in", from: null, to: "t-2", kind: "request", bytes: 7, outcome: "nolistener" });
    await audit({ dir: "out", from: undefined, to: 't"3', kind: "question", bytes: 0, outcome: "unbound" });
    expect(out).toEqual([
      'audit message origin=message dir=out from="t-1" to="t-2" kind=note bytes=12 outcome=delivered',
      'audit message origin=message dir=in from=untasked to="t-2" kind=request bytes=7 outcome=nolistener',
      'audit message origin=message dir=out from=- to="t\\"3" kind=question bytes=0 outcome=unbound',
    ]);
  });

  test("a routed send, a refused route and a receipt each have a line; a receipt carries no byte count", async () => {
    const out: string[] = [];
    const audit = messageAudit((line) => void out.push(line));
    await audit({ dir: "out", from: "t-1", to: "t-2", kind: "note", bytes: 12, outcome: "routed" });
    await audit({ dir: "out", from: "t-1", to: "t-2", kind: "note", bytes: 12, outcome: "no_leader" });
    await audit({ dir: "receipt", from: "t-1", to: "t-2", kind: "note", outcome: "offline" });
    expect(out).toEqual([
      'audit message origin=message dir=out from="t-1" to="t-2" kind=note bytes=12 outcome=routed',
      'audit message origin=message dir=out from="t-1" to="t-2" kind=note bytes=12 outcome=no_leader',
      'audit message origin=message dir=receipt from="t-1" to="t-2" kind=note bytes=- outcome=offline',
    ]);
  });
});

describe("enqueue audit lines", () => {
  const task = { id: "t-1", createdAt: 42 };

  test("a surface writes its own origin and client, and the line is unchanged for the direct path", async () => {
    await enqueueAudit(collect, "mcp")(task, { kind: "queued", landedEarlier: false });
    await enqueueAudit(collect, "cli")(task, { kind: "unanswered" });
    expect(collected).toEqual([
      'audit enqueue origin=mcp client=mcp task="t-1" createdAt=42 queued',
      'audit enqueue origin=cli client=cli task="t-1" createdAt=42 unanswered',
    ]);
  });

  test("the leader's amend line names notBefore as a field, never the time", async () => {
    await queueAudit(collect).amended(
      "req-1",
      { id: "t-1", spec: {} },
      {
        taskId: "t-1",
        notBefore: 1_900_123_456_789,
      },
    );
    expect(collected).toEqual(['audit queue origin=relay op=amend id="req-1" task="t-1" fields=notBefore ok']);
    expect(emitted()).not.toContain("1900123456789");
  });

  test("a deferred enqueue carries notBefore=1 and never the time", async () => {
    await enqueueAudit(collect, "cli")(
      { ...task, spec: { notBefore: 1_900_123_456_789 } },
      { kind: "queued", landedEarlier: false },
    );
    expect(collected).toEqual(['audit enqueue origin=cli client=cli task="t-1" notBefore=1 createdAt=42 queued']);
    expect(emitted()).not.toContain("1900123456789");
  });

  test("the broker's line says claimed_client: the peer's word, never client=", async () => {
    await enqueueAudit(collect, "local-broker", "cli")(task, { kind: "queued", landedEarlier: true });
    await enqueueAudit(collect, "local-broker", "mcp")(task, { kind: "refused", code: 'rate"limited' });
    expect(collected).toEqual([
      'audit enqueue origin=local-broker claimed_client=cli task="t-1" createdAt=42 queued landedEarlier=true',
      'audit enqueue origin=local-broker claimed_client=mcp task="t-1" createdAt=42 refused code="rate\\"limited"',
    ]);
    expect(emitted()).not.toContain(" client=");
  });
});

describe("trait audit lines", () => {
  test("the leader's admit line counts avoid, requires and pin and names none of them", async () => {
    await admitAudit(collect)({
      id: "t-1",
      createdAt: 42,
      state: "ready",
      spec: { client: "mcp", avoid: ["device-secret"], requires: ["atlas", "gpu"], pin: { deviceId: "device-x" } },
    });
    await admitAudit(collect)({ id: "t-2", createdAt: 43, state: "ready", spec: {} });
    expect(collected).toEqual([
      'audit queue origin=leader op=admit task="t-1" client="mcp" createdAt=42 state=ready avoid=1 requires=2 pin=1 notBefore=0',
      'audit queue origin=leader op=admit task="t-2" createdAt=43 state=ready avoid=0 requires=0 pin=0 notBefore=0',
    ]);
    await admitAudit(collect)({ id: "t-3", createdAt: 44, state: "ready", spec: { notBefore: 1_900_123_456_789 } });
    expect(collected.at(-1)).toBe(
      'audit queue origin=leader op=admit task="t-3" createdAt=44 state=ready avoid=0 requires=0 pin=0 notBefore=1',
    );
    expect(emitted()).not.toContain("1900123456789");
    expect(emitted()).not.toMatch(/atlas|gpu|secret|device-x/u);
  });

  test("a refused enqueue is one line under the surface's origin, with counts only", async () => {
    await traitRefusalAudit(collect, "mcp")("unknown_trait", 2, 1);
    await traitRefusalAudit(collect, "cli")("unreachable_trait", 3, 2);
    await traitRefusalAudit(collect, "cli")("unreachable_trait", 2, 0, true);
    expect(collected).toEqual([
      "audit enqueue origin=mcp client=mcp refused=unknown_trait requires=2 unknown=1",
      "audit enqueue origin=cli client=cli refused=unreachable_trait requires=3 missing=2",
      "audit enqueue origin=cli client=cli refused=unreachable_trait requires=2 missing=0 split=1",
    ]);
  });
});

describe("broker audit lines", () => {
  test("fleet and scheduler lines carry metadata only, every wire value quoted", async () => {
    const audit = brokerAudit(collect);
    await audit.fleet("f1");
    await audit.scheduler("s1", "enqueue", "t-1", "mcp");
    await audit.scheduler("s2", "queue", undefined, undefined);
    await audit.scheduler("s3", "cancel", 't" injected=1', undefined);
    await audit.scheduler("s4", "enqueue", "t-2", "cli", 't-1" x=1');
    expect(collected).toEqual([
      'audit broker origin=local-broker action=fleet id="f1"',
      'audit broker origin=local-broker action=scheduler op="enqueue" task="t-1" claimed_client="mcp" id="s1"',
      'audit broker origin=local-broker action=scheduler op="queue" id="s2"',
      'audit broker origin=local-broker action=scheduler op="cancel" task="t\\" injected=1" id="s3"',
      'audit broker origin=local-broker action=scheduler op="enqueue" task="t-2" claimed_client="cli" continues="t-1\\" x=1" id="s4"',
    ]);
  });
});

describe("spawnAudit ok", () => {
  test("a re-added worktree says so, and any other spawn's line carries nothing extra", async () => {
    const lines: string[] = [];
    const audit = spawnAudit("local", (line) => {
      lines.push(line);
      return Promise.resolve();
    });
    await audit.ok({ window: "W", path: "/repos/myrepo/.claude/worktrees/w", registered: true });
    await audit.ok({ window: "W", path: "/repos/myrepo/.claude/worktrees/w", registered: true, readded: true });
    expect(lines).toEqual([
      'audit spawn origin=local ok window="W" path="/repos/myrepo/.claude/worktrees/w"',
      'audit spawn origin=local ok window="W" path="/repos/myrepo/.claude/worktrees/w" readded=true',
    ]);
  });
});

describe("cliSink", () => {
  test("appends to the same log the daemon writes, in the daemon's format", async () => {
    await spawnAudit("cli", cliSink).request({ repo: "myrepo", mode: "here", title: "Local" });
    await spawnAudit("cli", cliSink).ok({ window: "Local", path: "/repos/myrepo", registered: true });
    const written = await Bun.file(logPath()).text();
    expect(written).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z info audit spawn origin=cli repo="myrepo"/mu);
    expect(written).toContain('audit spawn origin=cli ok window="Local"');
    expect(written.trimEnd().split("\n")).toHaveLength(2);
  });

  test("an unwritable log complains but does not fail the spawn the human asked for", async () => {
    process.env["SEANCE_STATE_DIR"] = "/dev/null/not-a-directory";
    await spawnAudit("cli", cliSink).request({ repo: "myrepo", mode: "here" });
    expect(errors.join("\n")).toContain("could not write the audit log");
  });

  test("a log it creates is owner-only — it records repo paths and window titles", async () => {
    await spawnAudit("cli", cliSink).request({ repo: "myrepo", mode: "here" });
    expect(await modeOf(logPath())).toBe(0o600);
  });
});

describe("ensureAuditLog", () => {
  test("creates the log 0600 before anything appends to it", async () => {
    expect(await ensureAuditLog()).toBeNull();
    expect(await modeOf(logPath())).toBe(0o600);
  });

  test("tightens the mode a service redirect left, keeping the file the daemon already holds open", async () => {
    await writeFile(logPath(), "an earlier line\n");
    await chmod(logPath(), 0o644);

    expect(await ensureAuditLog()).toBeNull();

    expect(await modeOf(logPath())).toBe(0o600);
    // Repaired in place: rotating it would strand the daemon's redirect on the old inode.
    expect(await Bun.file(logPath()).text()).toBe("an earlier line\n");
  });

  test("recovers a log left unwritable, rather than waiting for a reinstall to chown it", async () => {
    await writeFile(logPath(), "");
    await chmod(logPath(), 0o444);

    expect(await ensureAuditLog()).toBeNull();

    expect(await modeOf(logPath())).toBe(0o600);
  });

  test("degrades with a message instead of throwing when the state dir cannot exist", async () => {
    process.env["SEANCE_STATE_DIR"] = "/dev/null/not-a-directory";
    expect(await ensureAuditLog()).toContain("could not prepare the audit log");
  });
});

describe("auditLogChecks — what doctor renders", () => {
  test("says nothing at all before a log exists", async () => {
    expect(await auditLogChecks()).toEqual([]);
  });

  test.if(unprivileged)("fails on a log the owner cannot append to — the state doctor used to miss", async () => {
    await writeFile(logPath(), "");
    await chmod(logPath(), 0o444);

    const checks = await auditLogChecks();

    expect(checks[0]?.level).toBe("fail");
    expect(checks[0]?.message).toContain("spawns typed at this machine go unrecorded");
    expect(checks[0]?.message).toContain("sudo chown");
    // No size `ok` under the fail — a passing verdict on the same broken file
    // reads as re-checked-and-passed.
    expect(checks).toHaveLength(1);
  });

  test("warns while the mode is looser than 0600, naming the command that tightens it", async () => {
    await writeFile(logPath(), "");
    await chmod(logPath(), 0o644);

    const [first] = await auditLogChecks();

    expect(first?.level).toBe("warn");
    expect(first?.message).toContain("0644");
    expect(first?.message).toContain("seance restart");
  });

  test("a writable 0600 log reports only its size", async () => {
    await ensureAuditLog();
    expect(await auditLogChecks()).toEqual([{ level: "ok", message: `log 0KB (${logPath()})` }]);
  });
});

describe("adapterAudit", () => {
  test("lifecycle lines carry the name, an argv count and argv[0]'s basename, never another word", async () => {
    const audit = adapterAudit(collect);
    await audit.start("tg", ["/opt/tg/bin/tg", "--token", "secret-value"], 4242);
    await audit.exit("tg", 3, "exited");
    await audit.exit("tg", "SIGKILL", "stopped");
    await audit.exit("tg", null, "spawn");
    await audit.restart("tg", 2000);
    await audit.refused("tg", "protocol");
    await audit.failed("tg", 5);
    await audit.stop("tg");
    expect(collected).toEqual([
      'audit adapter origin=adapter op=start name=tg argv=3 argv0="tg" pid=4242',
      "audit adapter origin=adapter op=exit name=tg code=3 reason=exited",
      "audit adapter origin=adapter op=exit name=tg code=SIGKILL reason=stopped",
      "audit adapter origin=adapter op=exit name=tg code=- reason=spawn",
      "audit adapter origin=adapter op=restart name=tg delay=2000ms",
      "audit adapter origin=adapter op=refused name=tg reason=protocol",
      "audit adapter origin=adapter op=failed name=tg exits=5",
      "audit adapter origin=adapter op=stop name=tg",
    ]);
    expect(emitted()).not.toContain("secret-value");
  });

  test("text in and out: ids, kind, bytes and an outcome, never text, a label, a message or conversation id", async () => {
    const audit = adapterAudit(collect);
    await audit.deliver("tg", { to: "t-1", kind: "question", bytes: 12, outcome: "delivered" });
    await audit.deliver("tg", { to: "session", kind: "note", bytes: 3, outcome: "refused", code: "kind" });
    await audit.deliver("tg", { to: "reply", kind: "note", bytes: 3, outcome: "nolistener" });
    await audit.message("tg", { from: "t-1", kind: "request", bytes: 40, outcome: "delivered", subscribed: true });
    await audit.message("tg", { from: null, kind: "note", bytes: 2, outcome: "refused", subscribed: false });
    await audit.message("tg", { from: undefined, kind: "note", bytes: 2, outcome: "unbound", subscribed: false });
    expect(collected).toEqual([
      'audit adapter origin=adapter op=deliver name=tg dir=in to="t-1" kind=question bytes=12 outcome=delivered',
      'audit adapter origin=adapter op=deliver name=tg dir=in to="session" kind=note bytes=3 outcome=refused code=kind',
      'audit adapter origin=adapter op=deliver name=tg dir=in to="reply" kind=note bytes=3 outcome=nolistener',
      'audit adapter origin=adapter op=message name=tg dir=out from="t-1" kind=request bytes=40 outcome=delivered subscribed=true',
      "audit adapter origin=adapter op=message name=tg dir=out from=untasked kind=note bytes=2 outcome=refused subscribed=false",
      "audit adapter origin=adapter op=message name=tg dir=out from=- kind=note bytes=2 outcome=unbound subscribed=false",
    ]);
  });
});

describe("watchAudit", () => {
  test("each op is one line of closed values, with - for what is absent", async () => {
    const audit = watchAudit(collect);
    await audit({ op: "add", kind: "pr", outcome: "ok" });
    await audit({ op: "add", outcome: "too_many" });
    await audit({ op: "remove", outcome: "unknown" });
    await audit({ op: "event", kind: "run", event: "completed", outcome: "delivered" });
    await audit({ op: "end", kind: "pr", reason: "terminal" });
    await audit({ op: "declare", kind: "repo", outcome: "ok" });
    expect(collected).toEqual([
      "audit watch origin=watch op=add kind=pr event=- reason=- outcome=ok",
      "audit watch origin=watch op=add kind=- event=- reason=- outcome=too_many",
      "audit watch origin=watch op=remove kind=- event=- reason=- outcome=unknown",
      "audit watch origin=watch op=event kind=run event=completed reason=- outcome=delivered",
      "audit watch origin=watch op=end kind=pr event=- reason=terminal outcome=-",
      "audit watch origin=watch op=declare kind=repo event=- reason=- outcome=ok",
    ]);
  });
});
