import {
  AGENT_DEP_SENTINEL,
  CAPABILITIES,
  parseAccountRecord,
  parseQueueReply,
  parsePassReply,
  sendAmend,
  type AmendDraft,
  parseTaskReply,
  RequestFailure,
  type AccountRecord,
  type ErrorResponse,
  type Machine,
  type QueueReply,
  type QueueRequest,
  type SchedulerAvailability,
  type StoreRefusal,
  type Task,
  type TaskCreated,
  type PassReply,
  type PauseReply,
  type PauseRequest,
  type ResumeRequest,
  type TaskReply,
} from "@seance/shared";
import { accountCaches } from "./account-cache.ts";
import type { LazyRelay } from "./app-relay.ts";
import {
  BrokerError,
  brokerFleetState,
  brokerMachines,
  brokerRequest,
  brokerSchedulerCall,
  isUncertainBrokerCode,
  type BrokerCallOpts,
  type BrokerClientCode,
  type SchedulerCall,
} from "./broker-client.ts";
import { parseTaskCreated, type BrokerOp } from "./broker-protocol.ts";
import type { Check } from "./check.ts";
import { readState } from "./state.ts";

/**
 * How `seance mcp` reaches machines other than its own. Two transports behind
 * one shape, so the four tools — name resolution, repo pre-check, rendering,
 * `client: "mcp"` — exist once:
 *
 * - **direct**: this process resolved the PSK itself and dials the relay as an
 *   app, exactly as the PWA does. macOS, WSL and any Linux whose store this
 *   user can read.
 * - **broker**: it could not, so it asks the running daemon, which holds the key
 *   (`broker.ts`). A credential-delivered machine, where only the unit sees the key.
 *
 * Self-targeted ops never come through here — the local op socket serves them
 * on every platform, relay or no relay.
 *
 * Nothing here logs: stdout is the MCP server's JSON-RPC channel.
 */

/**
 * The scheduler, asked as an app: `queue`, `cancel` and `runNow` as `RelayClient` has
 * them — refused before sending unless a verified leader is nominated
 * (`no_leader`, `leader_unverified`) — and `enqueue`, a store-put the relay
 * answers itself, which needs no leader (`availability` says whether one will
 * pick the task up).
 */
export interface SchedulerLeg {
  /**
   * Set only by a broker leg whose own daemon does not advertise `CAPABILITIES.traits`: the text a spec
   * carrying `requires` is refused with. That daemon parses the spec with a parser that drops `requires`,
   * so the task would queue unrestricted, and its stripped registry view would make every trait read unknown.
   */
  readonly staleDaemonRequires?: string;
  readonly enqueue: (task: Task) => Promise<TaskCreated | StoreRefusal | null>;
  readonly availability: () => SchedulerAvailability;
  /** `request.tasks` narrows the reply to those ids; a leader or broker daemon predating the filter answers its newest. */
  readonly queue: (request?: QueueRequest) => Promise<QueueReply | null>;
  readonly cancel: (taskId: string) => Promise<TaskReply | null>;
  /** `run-now`: only to a leader advertising `CAPABILITIES.runNow`, which the caller checks. */
  readonly runNow: (taskId: string) => Promise<TaskReply | null>;
  /** `pass`: only to a leader advertising `CAPABILITIES.successor`, which the caller checks. Never retried: a lost answer may follow a successor already created. */
  readonly pass: (taskId: string) => Promise<PassReply | null>;
  /**
   * `amend` through `sendAmend`, which reads the task for `basis` when the draft names none: only to a
   * leader advertising `CAPABILITIES.amend`, which the caller checks. A lost answer is never retried.
   */
  readonly amend: (draft: AmendDraft) => Promise<TaskReply | null>;
  /**
   * The readable account records, cached per socket (`AccountCache`); null when a listing was
   * refused or lost. `label` is a display read: it honours the cache's hold on a null answer,
   * where a pin's resolution asks again. Through the broker a label read is always null.
   */
  readonly accounts: (options?: { readonly label?: boolean }) => Promise<readonly AccountRecord[] | null>;
  /**
   * `pause` and `resume`, which the broker does not carry (`BROKER_OPS` is not widened for them, as for
   * `availability`): present only on a leg with a key of its own, so a keyless machine has no way to send one.
   */
  readonly holds?: {
    readonly pause: (request: PauseRequest) => Promise<PauseReply | null>;
    readonly resume: (request: ResumeRequest) => Promise<PauseReply | null>;
  };
}

/** One tool call's view of the fleet: the registry it resolves names against, and the way to send. */
export interface FleetLease {
  readonly machines: readonly Machine[];
  /** As `RelayClient.request`: any op may answer with an `ErrorResponse`. */
  readonly request: <T>(deviceId: string, op: BrokerOp, payload: unknown) => Promise<T | ErrorResponse>;
  /**
   * A request over the relay as app-role, for an op the broker and the local socket do not carry
   * (`availability`). Present only on a lease with a key of its own: absent, there is no such path.
   */
  readonly appRequest?: <T>(deviceId: string, op: "availability", payload: unknown) => Promise<T | ErrorResponse>;
  /**
   * Null only through the broker, and only when this machine's daemon could not
   * say: it predates brokered scheduler access (DESIGN.md "Fleet broker") or was
   * restarting, so it answered `fleet` with `unsupported`, or not at all, and
   * there is nothing to send `auto` through. A non-null leg whose availability
   * is `none` is a different thing: the daemon answered, and no leader is verified.
   */
  readonly scheduler: SchedulerLeg | null;
  /** Ends the call; the direct transport's idle clock starts from here. */
  readonly release: () => void;
}

export interface FleetConnection {
  /** Throws when the fleet cannot be reached at all; a lease that opens must be released. */
  readonly open: () => Promise<FleetLease>;
  readonly stop: () => void;
}

export function relayFleet(relay: LazyRelay): FleetConnection {
  const cacheOf = accountCaches();
  return {
    open: async (): Promise<FleetLease> => {
      const client = await relay.acquire();
      return {
        machines: client.getState().machines,
        request: <T>(deviceId: string, op: BrokerOp, payload: unknown): Promise<T | ErrorResponse> =>
          client.request<T>(deviceId, op, payload),
        appRequest: <T>(deviceId: string, op: "availability", payload: unknown): Promise<T | ErrorResponse> =>
          client.request<T>(deviceId, op, payload),
        scheduler: {
          enqueue: (task) => client.createTask(task),
          availability: () => client.getState().scheduler,
          queue: (request) => client.queue(request),
          cancel: (taskId) => client.cancel(taskId),
          runNow: (taskId) => client.runNow(taskId),
          pass: (taskId) => client.pass(taskId),
          amend: (draft) => sendAmend(client, draft),
          accounts: (options) => cacheOf(client).read({ hold: options?.label === true }),
          holds: { pause: (request) => client.pause(request), resume: (request) => client.resume(request) },
        },
        release: (): void => relay.release(),
      };
    },
    stop: (): void => relay.stop(),
  };
}

/**
 * Why a keyless machine has no `auto`, in one place for MCP and the CLI. Not "the
 * daemon is old": a `daemon_closed` fallback during a daemon restart lands here
 * too, so the text names both.
 */
export const SCHEDULER_NEEDS_NEWER_DAEMON =
  "this machine's daemon predates brokered auto, or was restarting — try again; if it persists, `seance update`, then `seance restart` if it did not restart itself";

/**
 * A daemon-side fault after the request may have gone on (`bad_reply`,
 * `internal_error`). `dropped`, so it words as "may have landed" — but `enqueueAuto`
 * does not retry it: a retry meets the same fault, and the daemon's own message
 * is the answer, not a connection loss.
 */
export class DaemonFault extends RequestFailure {
  constructor(message: string) {
    super("dropped", message, "daemon");
    this.name = "DaemonFault";
  }
}

/** Codes where the fault is the daemon's own, so a repeat would hit it again. */
const DAEMON_FAULTS: ReadonlySet<BrokerClientCode> = new Set<BrokerClientCode>(["bad_reply", "internal_error"]);

/**
 * A broker failure as the failure the direct path would have thrown, with the
 * broker's own words kept (`target: "daemon"`): the fixed "lost the relay
 * connection" line would misdescribe a daemon that timed out, hung up or crashed.
 */
function brokerFailure(err: BrokerError): RequestFailure {
  const text = brokerFailureText(err);
  if (DAEMON_FAULTS.has(err.code)) return new DaemonFault(text);
  return new RequestFailure(isUncertainBrokerCode(err.code) ? "dropped" : "refused", text, "daemon");
}

/**
 * The scheduler through the daemon's broker. `availability` is the snapshot the
 * lease opened on, the same lifetime as its `machines`.
 *
 * Every failure leaves as a `RequestFailure`, never a bare `BrokerError`:
 * `enqueueAuto` retries `dropped` with the same id (an enqueue is idempotent by
 * id) and treats anything else as final, and `cancel`'s text words `dropped` as
 * "may have landed". So a code that can follow a request already sent is
 * `dropped` (a `DaemonFault` when retrying is pointless), and a pre-send refusal
 * (no daemon, busy, stopping, not brokering) is `refused` — it must not read as
 * "may have landed".
 */
export function brokerScheduler(
  availability: SchedulerAvailability,
  opts: BrokerCallOpts = {},
  staleDaemonRequires?: string,
): SchedulerLeg {
  /** `read` answers undefined for data that is not a reply to this op. */
  const send = async <T>(request: SchedulerCall, read: (data: unknown) => T | undefined): Promise<T> => {
    try {
      const data = await brokerSchedulerCall(request, opts);
      const reply = read(data);
      if (reply === undefined) throw new BrokerError("bad_reply", "the daemon's answer was not readable");
      return reply;
    } catch (err) {
      if (!(err instanceof BrokerError)) throw err;
      throw brokerFailure(err);
    }
  };
  return {
    availability: () => availability,
    ...(staleDaemonRequires === undefined ? {} : { staleDaemonRequires }),
    enqueue: (task) => {
      // The gates refuse first; this keeps a caller that skipped them from sending a `requires` the daemon would drop.
      if (task.spec.requires !== undefined && staleDaemonRequires !== undefined) {
        return Promise.reject(new RequestFailure("refused", staleDaemonRequires, "daemon"));
      }
      if (task.spec.agent === undefined) {
        return send({ schedulerOp: "enqueue", taskId: task.id, spec: task.spec }, parseTaskCreated);
      }
      // The sentinel the sealer would append, sent ahead: a daemon older than the field nulls the spec over it
      // ("malformed task spec") where it would otherwise drop `agent` and queue the task for Claude.
      const spec = { ...task.spec, deps: [...(task.spec.deps ?? []), AGENT_DEP_SENTINEL] };
      return send({ schedulerOp: "enqueue", taskId: task.id, spec }, parseTaskCreated).catch((err: unknown) => {
        if (err instanceof RequestFailure && err.message === MALFORMED_SPEC) {
          throw new RequestFailure("refused", OLDER_DAEMON_CODEX, "daemon");
        }
        throw err;
      });
    },
    queue: (request) =>
      // An older broker reads `tasks` alone and answers the capped list, which a lookup filters itself.
      send(
        {
          schedulerOp: "queue",
          ...(request?.tasks === undefined ? {} : { tasks: request.tasks }),
          ...(request?.remote === undefined ? {} : { remote: request.remote }),
        },
        (data) => (data === null ? null : (parseQueueReply(data) ?? undefined)),
      ),
    cancel: (taskId) =>
      send({ schedulerOp: "cancel", taskId }, (data) => (data === null ? null : (parseTaskReply(data) ?? undefined))),
    runNow: (taskId) =>
      send({ schedulerOp: "run-now", taskId }, (data) => (data === null ? null : (parseTaskReply(data) ?? undefined))),
    pass: (taskId) =>
      send({ schedulerOp: "pass", taskId }, (data) => (data === null ? null : (parsePassReply(data) ?? undefined))),
    // The broker's daemon reads the task for `basis`: this end holds no key to read it with.
    amend: (draft) =>
      send({ schedulerOp: "amend", amend: draft }, (data) =>
        data === null ? null : (parseTaskReply(data) ?? undefined),
      ).catch((err: unknown) => {
        // A daemon older than `amendDeps` refuses the unknown key in its strict parse, so nothing went on.
        if (draft.deps !== undefined && err instanceof RequestFailure && err.message === MALFORMED_AMENDMENT) {
          throw new RequestFailure("refused", OLDER_DAEMON_AMEND_DEPS, "daemon");
        }
        throw err;
      }),
    accounts: async (options) => {
      // Labels never ask the broker: its `accounts` frame cannot say label from pin, so the daemon
      // reads it as a pin (no hold), and each call is a `local-broker` audit line (DESIGN.md "Fleet broker").
      if (options?.label === true) return null;
      try {
        const data = await brokerSchedulerCall({ schedulerOp: "accounts" }, opts);
        if (!Array.isArray(data)) return null;
        const records: AccountRecord[] = [];
        for (const candidate of data) {
          const record = parseAccountRecord(candidate);
          // One unreadable record makes the listing untrustworthy: an alias could be missing from it.
          if (record === null) return null;
          records.push(record);
        }
        return records;
      } catch {
        // As the direct cache reads it: aliases unavailable right now, not a failed enqueue.
        return null;
      }
    },
  };
}

/**
 * A fresh `fleet` per call rather than a cached registry: the daemon's
 * connection is the one that stays warm, and asking it is a local round trip.
 * It is also what makes an MCP session that outlives a daemon restart recover
 * on its own — there is nothing here to go stale. One round trip per lease; a
 * daemon that predates brokered scheduler access answers `unsupported`, and the
 * lease falls back to `machines` with no scheduler (`SCHEDULER_NEEDS_NEWER_DAEMON`).
 */
export function brokerFleet(
  opts: BrokerCallOpts = {},
  self: () => Promise<string | null> = ownDeviceId,
): FleetConnection {
  // A machine's deviceId never changes once it exists, so a hit is kept and only a miss (no state yet) asks again.
  let known: string | null = null;
  const selfOnce = async (): Promise<string | null> => (known ??= await self());
  return {
    open: async (): Promise<FleetLease> => {
      const state = await brokerFleetState(opts);
      const stale = await staleDaemonOf(state.machines, selfOnce);
      return {
        machines: state.machines,
        request: <T>(deviceId: string, op: BrokerOp, payload: unknown): Promise<T | ErrorResponse> =>
          brokerRequest<T>(deviceId, op, payload, opts),
        scheduler: state.scheduler === null ? null : brokerScheduler(state.scheduler, opts, stale),
        release: (): void => {},
      };
    },
    stop: (): void => {},
  };
}

export const OLDER_DAEMON_TRAITS =
  "this machine's daemon is older than this seanced: restart or update it (seance update)";
export const OLDER_DAEMON_CODEX =
  "this machine's daemon is older than this seanced and does not carry a Codex task's agent: restart or update it (seance update)";
export const OLDER_DAEMON_AMEND_DEPS =
  "this machine's daemon is older than this seanced and does not carry a change to what a task waits on, so nothing changed: restart or update it (seance update)";
/** The broker's refusal of a draft `parseAmendDraft` refuses: what an older one answers for `deps`. */
const MALFORMED_AMENDMENT = "malformed amendment";
/** The broker's refusal of a spec its parser nulls (`parseSchedulerRequest`): what an older one answers for `AGENT_DEP_SENTINEL`. */
const MALFORMED_SPEC = "malformed task spec";
export const UNCONFIRMED_DAEMON_TRAITS =
  "this machine is not in the fleet registry yet, so its daemon cannot be confirmed to carry traits: start seanced, or restart it (seance update)";

/** This machine's deviceId from its state file; null before the daemon's first run. */
export async function ownDeviceId(): Promise<string | null> {
  return (await readState())?.deviceId ?? null;
}

/**
 * Why a spec carrying `requires` cannot go through the daemon this peer brokers through, or undefined when it
 * can. Older: its own registry entry does not advertise traits. Unconfirmed: no state or no entry, which fails
 * closed because sending `requires` to a daemon that drops it is the failure. A registry where every machine
 * advertises traits needs no lookup of who "self" is.
 */
async function staleDaemonOf(
  machines: readonly Machine[],
  self: () => Promise<string | null>,
): Promise<string | undefined> {
  const advertises = (m: Machine): boolean => m.capabilities?.includes(CAPABILITIES.traits) === true;
  if (machines.length > 0 && machines.every(advertises)) return undefined;
  const deviceId = await self();
  const entry = deviceId === null ? undefined : machines.find((m) => m.deviceId === deviceId);
  if (entry === undefined) return UNCONFIRMED_DAEMON_TRAITS;
  return advertises(entry) ? undefined : OLDER_DAEMON_TRAITS;
}

/**
 * The daemon reads its key from a store this user can read too, so it does not
 * broker — the fix is on this side, never "update seanced".
 */
const NOT_BROKERING =
  "this daemon's key is not service-delivered, so it does not broker — this process has to read the PSK itself";
const WHY_KEYLESS =
  "run `seance doctor` from this shell to see why it cannot (a locked keychain, a refused TPM unseal, an empty psk field — fill the field or run `seance psk-import`)";

/** What a broker failure needs added for the reader to act on it. */
export function brokerFailureText(err: BrokerError): string {
  if (err.code === "daemon_unreachable") return `${err.message} — is seanced running? try \`seance status\``;
  if (err.code === "relay_unavailable") return `the daemon could not reach the relay: ${err.message}`;
  if (err.code === "broker_disabled") return `${NOT_BROKERING}; ${WHY_KEYLESS}`;
  return err.message;
}

const NO_KEY = "no PSK is readable by this process, so other machines are reached through the seanced daemon";
const LOCAL_STILL_WORKS =
  "Listing and ending sessions on this machine needs neither; a spawn queues through the relay, so it does.";
// Local ops ride the same daemon's op socket, so a daemon that is not there takes them down too.
const LOCAL_NEEDS_IT_TOO = "Ops on this machine go through that same daemon, so they fail too until it is running.";

/**
 * `up`: the daemon answered, so its op socket serves local ops. `down`: nothing
 * listens. `unknown`: it took the connection and then went silent or hung up.
 */
export type LocalOutlook = "up" | "down" | "unknown";

function localOutlook(cause: unknown): LocalOutlook {
  if (!(cause instanceof BrokerError)) return "up";
  if (cause.code === "daemon_unreachable") return "down";
  if (cause.code === "daemon_timeout" || cause.code === "daemon_closed") return "unknown";
  return "up";
}

/** What the reader can do about this cause — each broker code fails for a different reason. */
function unreachableAdvice(cause: unknown): string {
  if (!(cause instanceof BrokerError))
    return `${NO_KEY}, which could not be used (${String(cause)}). ${LOCAL_STILL_WORKS}`;
  const { code, message } = cause;
  switch (code) {
    case "daemon_unreachable":
      return (
        `${NO_KEY}, and none is reachable: it is not running, or too old to have the socket (${message}). ` +
        "Check it with `seance status` — is seanced running? Where only the seanced service can read the key it must be " +
        "running; elsewhere fill the psk field in config.json or run `seance psk-import`. " +
        LOCAL_NEEDS_IT_TOO
      );
    case "relay_unavailable":
      return `${NO_KEY}. The daemon is running but could not reach the relay (${message}). ${LOCAL_STILL_WORKS}`;
    case "broker_disabled":
      return `${NO_KEY}, but ${NOT_BROKERING}; ${WHY_KEYLESS}. ${LOCAL_STILL_WORKS}`;
    case "busy":
      return `${NO_KEY}. The daemon is busy (${message}) — try again in a moment. ${LOCAL_STILL_WORKS}`;
    case "daemon_timeout":
      // The peer's deadline outlasts the daemon's whole relay budget, so a slow
      // relay comes back as relay_unavailable; silence means the daemon itself.
      return (
        `${NO_KEY}. The daemon accepted the connection but never answered (${message}), and it answers even a ` +
        "relay failure well inside that time, so the daemon itself is stuck. Ops on this machine go through it too " +
        "and will likely hang the same way — check `seance status`, and `seance restart` if it stays stuck."
      );
    case "daemon_closed":
      // A stopping daemon and a pre-broker one both close; `brokerMachines` names the second in `message`.
      return (
        `${NO_KEY}. The daemon dropped the connection without answering (${message}). If it was stopping or ` +
        "restarting, ops on this machine fail too until it is back — check `seance status`."
      );
    case "bad_reply":
      return `${NO_KEY}. The daemon's answer was not readable (${message}) — a mismatched seanced version? ${LOCAL_STILL_WORKS}`;
    default:
      return `${NO_KEY}. The daemon refused (${code}: ${message}). ${LOCAL_STILL_WORKS}`;
  }
}

/**
 * Neither transport is available: no PSK in this process, and no daemon to
 * broker for it. Distinct from a direct-path failure, which is the relay's and
 * says so in its own words.
 */
export class FleetUnreachable extends Error {
  /** What the failure says about local ops, which ride the same daemon — so a caller never contradicts the message. */
  readonly localOps: LocalOutlook;
  constructor(cause: unknown) {
    super(unreachableAdvice(cause));
    this.name = "FleetUnreachable";
    this.localOps = localOutlook(cause);
  }
}

/**
 * Doctor's line on how `seance mcp` would reach other machines from this
 * shell. Never resolves a key of its own — the caller says whether its own
 * `loadPsk` found one — and probes the broker only where it would be used,
 * with `machines`, which cannot change anything.
 */
export async function mcpFleetChecks(keyReadable: boolean, opts: BrokerCallOpts = {}): Promise<readonly Check[]> {
  if (keyReadable) {
    return [{ level: "ok", message: "MCP reaches other machines directly — this user can read the PSK" }];
  }
  try {
    const machines = await brokerMachines(opts);
    return [
      {
        level: "ok",
        message: `MCP reaches other machines through the daemon's broker — no PSK readable here, ${machines.length} machine(s) in the registry`,
      },
    ];
  } catch (err) {
    const prefix = "no PSK readable here, so MCP reaches other machines through the daemon — ";
    if (!(err instanceof BrokerError)) return [{ level: "warn", message: `${prefix}${String(err)}` }];
    if (err.code === "daemon_unreachable") {
      return [
        {
          level: "warn",
          message: `${prefix}and no daemon is listening; nothing is reachable until seanced runs, this machine included — its ops ride the same daemon`,
        },
      ];
    }
    if (err.code === "broker_disabled") {
      return [
        {
          level: "warn",
          message: `no PSK readable here, and ${NOT_BROKERING} (the key-store lines above say why it cannot); only this machine is reachable until then, and only to list and end its sessions: a spawn queues through the relay`,
        },
      ];
    }
    return [{ level: "warn", message: `${prefix}but it could not: ${brokerFailureText(err)}` }];
  }
}

/**
 * Long enough that a keyless machine does not re-run a refused TPM unseal on every
 * tool call; short enough that a keychain unlocked mid-session is picked up.
 */
const KEY_RETRY_MS = 60_000;

export interface SelectFleetOpts<K> {
  /**
   * This process's own key, or null when nothing it can read holds one — the
   * typed signal for "use the daemon", never inferred from an error's text. A
   * key that exists but is unusable throws, and that error is the answer.
   */
  readonly key: () => Promise<K | null>;
  readonly direct: (key: K) => FleetConnection;
  readonly broker: FleetConnection;
  readonly keyRetryMs?: number;
  readonly now?: () => number;
}

/**
 * Direct when this process holds a key, the broker when it holds none. The
 * choice is made before anything is sent and never revisited for a call in
 * flight: a direct failure — a bad token, a dead relay — is surfaced as itself,
 * never retried through the daemon, since a spawn that may have landed must not
 * be fired twice.
 */
export function selectFleet<K>(opts: SelectFleetOpts<K>): FleetConnection {
  const now = opts.now ?? Date.now;
  const retryMs = opts.keyRetryMs ?? KEY_RETRY_MS;
  let direct: FleetConnection | null = null;
  let keylessUntil = 0;
  let resolving: Promise<K | null> | null = null;

  const resolveKey = async (): Promise<void> => {
    if (direct !== null || now() < keylessUntil) return;
    // Concurrent tool calls share one lookup: a keychain prompt or a TPM
    // refusal once, not once per call.
    resolving ??= opts.key().finally(() => {
      resolving = null;
    });
    const key = await resolving;
    if (direct !== null) return;
    if (key === null) keylessUntil = now() + retryMs;
    else direct = opts.direct(key);
  };

  return {
    open: async (): Promise<FleetLease> => {
      await resolveKey();
      if (direct !== null) return direct.open();
      try {
        return await opts.broker.open();
      } catch (err) {
        throw new FleetUnreachable(err);
      }
    },
    stop: (): void => {
      direct?.stop();
      opts.broker.stop();
    },
  };
}
