import {
  isRecord,
  RequestFailure,
  type AmendDraft,
  type ErrorResponse,
  type Machine,
  type SchedulerAvailability,
} from "@seance/shared";
import {
  BROKER_VERSION,
  brokerDeadlineMs,
  brokerSchedulerDeadlineMs,
  parseBrokerReply,
  parseMachines,
  parseSchedulerAvailability,
  type BrokerErrorCode,
  type BrokerOp,
  type BrokerRequest,
  type BrokerRequestOut,
  type EnqueueSpecOut,
} from "./broker-protocol.ts";
import { exchange, LocalConnectionLost, LocalTimedOut, LocalUnavailable, RESTART_GRACE_MS } from "./local-client.ts";
import { socketPath } from "./paths.ts";

/**
 * The peer side of the fleet broker — what a keyless `seance mcp` uses to reach
 * other machines through the daemon on its own machine. Nothing here logs: this runs
 * inside the MCP server, whose stdout is JSON-RPC.
 */

/** The daemon's own codes, plus what can go wrong between this process and the daemon. */
export type BrokerClientCode =
  | BrokerErrorCode
  /** Nothing listening: no daemon, or no socket. Nothing was sent. */
  | "daemon_unreachable"
  /** Connected, then lost without an answer — a daemon stopping, or one that predates the broker. */
  | "daemon_closed"
  | "daemon_timeout"
  /** An answer that was not a broker reply to this request. */
  | "bad_reply";

export class BrokerError extends Error {
  constructor(
    readonly code: BrokerClientCode,
    message: string,
  ) {
    super(message);
    this.name = "BrokerError";
  }
}

/**
 * Codes that can arrive after the daemon may already have sent the request on.
 * For a side-effecting op they must not read as "it did not happen", or the
 * model's natural next move is a duplicate spawn. `shutting_down` is not here:
 * it is only ever a refusal before anything was sent. The daemon's own messages
 * for these codes never claim it, so the line is added here exactly once.
 */
const UNCERTAIN: ReadonlySet<BrokerClientCode> = new Set<BrokerClientCode>([
  "daemon_closed",
  "daemon_timeout",
  "stopped_in_flight",
  "internal_error",
  "reply_too_large",
  "bad_reply",
  // A `request_failed` without a reason this build reads is a newer daemon's: a relay failure, so a write may have gone out.
  "request_failed",
]);

/** Whether a code may follow a request the daemon already sent on — what `RequestFailure("dropped")` means. */
export function isUncertainBrokerCode(code: BrokerClientCode): boolean {
  return UNCERTAIN.has(code);
}

const MAY_HAVE_LANDED = " — the request may have landed anyway; check get_sessions before retrying";

export interface BrokerCallOpts {
  readonly path?: string;
  /** Defaults to the op's deadline (`brokerDeadlineMs`, `brokerSchedulerDeadlineMs`); tests shorten it. */
  readonly timeoutMs?: number;
  /** How long a frame safe to send again waits out a daemon restart (`exchange`); defaults to `RESTART_GRACE_MS`. */
  readonly restartGraceMs?: number;
}

/**
 * Sends one broker frame and returns the reply's data, or throws a `BrokerError` / the `RequestFailure` the direct path would have.
 * `resendable`: the frame does nothing new when sent twice, so a daemon restart under it is waited out rather than reported.
 */
async function call(
  frame: BrokerRequestOut,
  deadlineMs: number,
  opts: BrokerCallOpts,
  resendable: boolean,
): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? deadlineMs;
  let raw: unknown;
  try {
    raw = await exchange(frame, {
      path: opts.path ?? socketPath(),
      timeoutMs,
      timeoutText: `the daemon did not answer within ${timeoutMs}ms`,
      restartGraceMs: resendable ? (opts.restartGraceMs ?? RESTART_GRACE_MS) : 0,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    // Order matters: LocalConnectionLost is a LocalUnavailable.
    if (err instanceof LocalConnectionLost) throw new BrokerError("daemon_closed", detail);
    if (err instanceof LocalUnavailable) throw new BrokerError("daemon_unreachable", detail);
    if (err instanceof LocalTimedOut) throw new BrokerError("daemon_timeout", detail);
    throw new BrokerError("bad_reply", detail);
  }
  const reply = parseBrokerReply(raw);
  if (reply === null || reply.re !== frame.id) {
    throw new BrokerError("bad_reply", "the daemon's answer was not a broker reply to this request");
  }
  if (reply.ok) return reply.data;
  // Rebuilt rather than wrapped, so a brokered failure renders through
  // `failureReasonText` exactly as the same failure on the direct path does.
  if (reply.code === "request_failed" && reply.reason !== undefined)
    throw new RequestFailure(reply.reason, reply.message, reply.target);
  throw new BrokerError(reply.code, reply.message);
}

/**
 * The registry as the daemon's app-role connection sees it. Side-effect free,
 * which is why it is also the probe for "does this daemon broker at all": a
 * daemon older than the broker drops the frame and closes, and that reading is
 * safe only for a request that cannot have done anything.
 */
export async function brokerMachines(opts: BrokerCallOpts = {}): Promise<readonly Machine[]> {
  const frame: BrokerRequest = { v: BROKER_VERSION, kind: "broker", id: crypto.randomUUID(), action: "machines" };
  let data: unknown;
  try {
    data = await call(frame, brokerDeadlineMs(null), opts, true);
  } catch (err) {
    if (err instanceof BrokerError && err.code === "daemon_closed") {
      throw new BrokerError(
        "daemon_closed",
        `${err.message} — a seanced older than the fleet broker answers this way; update it and \`seance restart\``,
      );
    }
    throw err;
  }
  const machines = parseMachines(data);
  if (machines === null) throw new BrokerError("bad_reply", "the daemon's machine list was not readable");
  return machines;
}

/**
 * The registry and the scheduler's availability in one round trip — what a
 * lease opens on. Falls back to `machines` (no scheduler view) on a daemon that
 * predates brokered scheduler access: it answers `unsupported` to the unknown
 * action, and one older still drops the frame and closes. The `daemon_closed`
 * reading is safe only because `fleet` is side-effect free; a `scheduler` frame
 * never falls back, since there a close may follow a request already sent.
 */
export async function brokerFleetState(
  opts: BrokerCallOpts = {},
): Promise<{ readonly machines: readonly Machine[]; readonly scheduler: SchedulerAvailability | null }> {
  const frame: BrokerRequest = { v: BROKER_VERSION, kind: "broker", id: crypto.randomUUID(), action: "fleet" };
  let data: unknown;
  try {
    data = await call(frame, brokerDeadlineMs(null), opts, true);
  } catch (err) {
    // `fleet` changes nothing, so a daemon that predates it or hung up mid-restart is asked for `machines` instead.
    // Not `reply_too_large`: the fleet answer is the registry plus a few bytes, so `machines` would be too large as well.
    if (err instanceof BrokerError && (err.code === "unsupported" || err.code === "daemon_closed")) {
      return { machines: await brokerMachines(opts), scheduler: null };
    }
    throw err;
  }
  const machines = isRecord(data) ? parseMachines(data["machines"]) : null;
  if (!isRecord(data) || machines === null) {
    throw new BrokerError("bad_reply", "the daemon's fleet state was not readable");
  }
  return { machines, scheduler: parseSchedulerAvailability(data["scheduler"]) };
}

/** What a scheduler frame carries beyond its envelope: the op and only the fields that op takes. */
export type SchedulerCall =
  | { readonly schedulerOp: "enqueue"; readonly taskId: string; readonly spec: EnqueueSpecOut }
  | { readonly schedulerOp: "cancel" | "run-now" | "pass"; readonly taskId: string }
  | { readonly schedulerOp: "amend"; readonly amend: AmendDraft }
  | { readonly schedulerOp: "queue"; readonly tasks?: readonly string[] }
  | { readonly schedulerOp: "accounts" };

/** Repeats that change nothing: reads, and an enqueue, whose second create of the same task id reads `landedEarlier`. */
const RESENDABLE_SCHEDULER_OPS: ReadonlySet<SchedulerCall["schedulerOp"]> = new Set(["enqueue", "queue", "accounts"]);

/**
 * One scheduler op, answered with the reply's raw data. Throws a `BrokerError`,
 * or the `RequestFailure` the direct path would have thrown. Never falls back,
 * and only a `RESENDABLE_SCHEDULER_OPS` frame is sent again across a daemon
 * restart: a lost `cancel` or `run-now` may follow a request already sent.
 */
export function brokerSchedulerCall(request: SchedulerCall, opts: BrokerCallOpts = {}): Promise<unknown> {
  const frame: BrokerRequestOut = {
    v: BROKER_VERSION,
    kind: "broker",
    id: crypto.randomUUID(),
    action: "scheduler",
    ...request,
  };
  return call(
    frame,
    brokerSchedulerDeadlineMs(request.schedulerOp),
    opts,
    RESENDABLE_SCHEDULER_OPS.has(request.schedulerOp),
  );
}

/**
 * One of the three allowlisted ops on one other machine, by exact deviceId. Only `sessions` is sent
 * again, across a daemon restart; a spawn or despawn is never retried — not here, not by the caller.
 */
export async function brokerRequest<T>(
  deviceId: string,
  op: BrokerOp,
  payload: unknown,
  opts: BrokerCallOpts = {},
): Promise<T | ErrorResponse> {
  const frame: BrokerRequest = {
    v: BROKER_VERSION,
    kind: "broker",
    id: crypto.randomUUID(),
    action: "request",
    deviceId,
    remoteOp: op,
    payload,
  };
  try {
    // The reply's data is the target daemon's own response payload, typed by
    // the op exactly as the app-role client's `request<T>` types it.
    return (await call(frame, brokerDeadlineMs(op), opts, op === "sessions")) as T | ErrorResponse;
  } catch (err) {
    if (op !== "sessions" && err instanceof BrokerError && UNCERTAIN.has(err.code)) {
      throw new BrokerError(err.code, `${err.message}${MAY_HAVE_LANDED}`);
    }
    throw err;
  }
}
