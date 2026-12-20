import {
  APP_ID,
  CAPABILITIES,
  codexNeedsCheckpointLeader,
  isCodexFamily,
  codexNeedsMaxLeader,
  codexNeedsSteerLeader,
  codexRefusalText,
  codexSpecRefusal,
  isRecord,
  isTaskId,
  MACHINES_ID,
  parseAmendDraft,
  repeatSurfaceAllowed,
  parseQueueRequest,
  parseTaskRef,
  sendAmend,
  parseTaskSpec,
  queuedTask,
  quote,
  RequestFailure,
  type DespawnRequest,
  type FailureReason,
  type SpawnClient,
  type SpawnRequest,
  withAutonomy,
} from "@seance/shared";
import { appRelayClient, importAppKeys, LazyRelay, type AppKeys, type AppRelay } from "./app-relay.ts";
import { accountCaches } from "./account-cache.ts";
import { AMEND_DEPS_UNSUPPORTED, CODEX_FAMILIES_UNSUPPORTED, advertises, continueGateError } from "./auto.ts";
import { brokerAudit, enqueueAudit, type AuditSink, type EnqueueOutcome } from "./audit.ts";
import {
  BROKER_VERSION,
  brokerFail,
  brokerFrameId,
  brokerOk,
  isBrokerEnqueueClient,
  isBrokerOp,
  isBrokerSchedulerOp,
  type BrokerErrorCode,
  type BrokerReply,
  type BrokerRequest,
  type RelayFailureTarget,
} from "./broker-protocol.ts";
import type { Config } from "./config.ts";
import { isDespawnRequest, isSpawnRequest } from "./handlers.ts";
import { log } from "./log.ts";

/**
 * The daemon side of the fleet broker: a keyless `seance mcp` or `seance spawn`
 * on this machine asks for the registry, for one of three ops on one other
 * machine, or for the scheduler's enqueue, queue, cancel, run-now and account read, and
 * the daemon makes that app-role request itself with the key it already holds.
 *
 * Why a separate app-role connection: the daemon's own relay socket is
 * daemon-role — it registers, receives ops and answers them, and the relay never
 * pushes it the registry or routes its envelopes to another daemon. Reaching
 * another machine means being an app, so the broker is a fourth app-role client
 * beside the PWA, Raycast and `seance mcp`, built over the shared one.
 *
 * What it is not: a crypto oracle, a relay forwarder or a key export. The peer
 * names an action and a deviceId; the daemon decides the address, builds the
 * payload from validated fields, seals with its own key and dials its own
 * configured relay. There is no frame that returns the key, seals or opens
 * arbitrary bytes, addresses `"machines"`, or overwrites a record: an enqueue is
 * a create at `expect: 0` of a task the daemon builds from a parsed spec, with
 * its own `createdAt`.
 *
 * Built only by a daemon whose key is service-delivered (`run-capabilities.ts`): elsewhere
 * `seance mcp` reads the key itself, and the broker would add authority, not reach.
 */

/**
 * Generous for one human's Claude sessions; small enough that a runaway local
 * process cannot pile up spawns behind a slow relay. Counts every action but
 * `machines` and `fleet`: those are answered from the connection's cached
 * registry, and every tool call of a keyless peer opens with one, so slow
 * scheduler calls (a cancel waits up to 25 s) filling this pool must not turn the
 * next call's lease open into `busy`. They take no slot at all — not even while
 * parked on a cold dial (up to the connect timeout plus the registry settle),
 * which every waiter shares, and which ends them all together — since a slot
 * counted there would turn a burst of lease opens into `busy`. Once the
 * connection is up a read is a map lookup and one audit line.
 */
const MAX_IN_FLIGHT = 16;

export interface BrokerOpts {
  /** This daemon's own deviceId. A request aimed here belongs on the local op path, not a relay round trip back to itself. */
  readonly selfDeviceId: string;
  readonly relay: LazyRelay;
  readonly auditSink: AuditSink;
  readonly maxInFlight?: number;
  /** Stamps a brokered task's `createdAt`, so a peer cannot back- or forward-date one; tests pin it. */
  readonly now?: () => number;
}

export interface Broker {
  /** Never rejects: every failure, a crash included, is a structured reply the peer can render. */
  readonly handle: (raw: unknown) => Promise<BrokerReply>;
  /** Hangs up the app-role socket; in-flight requests fail, new ones are refused as `shutting_down`. */
  readonly stop: () => void;
}

/**
 * The broker's relay connection, over the PSK the daemon already resolved —
 * never a second store lookup: on a credential-delivered machine nothing but this
 * process can read the key, and a second lookup would be a second chance to get
 * it wrong. Both keys derive here (`importAppKeys`), on the first dial, so the
 * account HMAC key exists only in a daemon that brokers. Lazy and idle-closing
 * like `seance mcp`'s, so a machine nobody brokers through holds no extra socket.
 */
export function brokerRelay(config: Pick<Config, "relayUrl" | "bearerToken">, psk: string): LazyRelay {
  let keys: Promise<AppKeys> | undefined;
  // A rejected derivation is not cached: the next dial tries again instead of failing the same way for good.
  const appKeys = (): Promise<AppKeys> => {
    keys ??= importAppKeys(psk).catch((err: unknown) => {
      keys = undefined;
      throw err;
    });
    return keys;
  };
  return new LazyRelay({
    create: async () => appRelayClient(config, await appKeys(), (line) => log.info(line)),
  });
}

type Parsed = { readonly request: BrokerRequest } | { readonly code: BrokerErrorCode; readonly message: string };

/**
 * Stamped by the broker, never copied from the peer, for `request` ops: a
 * same-uid process could otherwise make the target's audit line read as the
 * PWA. What reaches the target is always `client="mcp"`, as for a direct MCP
 * spawn. (A scheduler enqueue keeps the peer's `mcp` or `cli` instead — see
 * `parseSchedulerRequest`.)
 */
const BROKER_CLIENT: SpawnClient = "mcp";

/**
 * Rebuilt from validated fields rather than forwarded: whatever else a peer put
 * in the payload — its `client` included — never reaches the wire.
 */
function cleanSpawn(p: SpawnRequest): SpawnRequest {
  const clean: SpawnRequest = {
    repo: p.repo,
    mode: p.mode,
    ...(p.prompt === undefined ? {} : { prompt: p.prompt }),
    ...(p.title === undefined ? {} : { title: p.title }),
    ...(p.model === undefined ? {} : { model: p.model }),
    ...(p.effort === undefined ? {} : { effort: p.effort }),
    ...(p.plan === undefined ? {} : { plan: p.plan }),
    ...(p.autonomy === undefined ? {} : { autonomy: p.autonomy }),
    client: BROKER_CLIENT,
  };
  // The target may predate `autonomy`: a bare `steer` must still reach it as plan mode. Never null past `isSpawnRequest`.
  return withAutonomy(clean) ?? clean;
}

function cleanDespawn(p: DespawnRequest): DespawnRequest {
  return {
    id: p.id,
    ...(p.force === undefined ? {} : { force: p.force }),
    client: BROKER_CLIENT,
  };
}

/**
 * What a scheduler frame may carry. An enqueue's spec is parsed into a fresh
 * value of known fields and bounded as the leader's own parser bounds it; it may
 * not set `lineage` or `base` (neither client sends them), and its `client` is
 * `mcp` or `cli` — the peer's unverifiable claim, since the daemon cannot tell
 * the two apart, kept in the record and audited as `claimed_client`. It may
 * continue a task (`mode: "continue"` with `continues`, paired by the parser), and defer one (`notBefore`, carried as the parser keeps it). Never
 * `pwa`, `raycast` or `scheduler`, and never `repeat`, `series` or `failures`, at create or by amend (B4). `cancel`, `run-now` and `pass` take a task id alone (a leader
 * without `runNow` or `successor` refuses that op as unknown, so it needs no gate here), `amend` a
 * draft held to the leader's own checks (`parseAmendDraft`), `queue` an optional `tasks` filter
 * (`parseQueueRequest`), `accounts` no payload, and
 * whatever else the frame carries is never forwarded.
 */
/**
 * B4: the broker's peer is any keyless local process, whose claimed client it cannot verify, so it carries no repeat,
 * by the same allowlist every surface checks (`REPEAT_SURFACES`).
 */
const REPEAT_NOT_BROKERED: Parsed = {
  code: "invalid_request",
  message: "repeat is not brokered: start a repeating task from the app, or from a shell that holds the key",
};

/** Whether the verified leader takes `QueueRequest.remote`: an older one would ignore it and answer its capped list. */
function queueRemoteAdvertised(client: Pick<AppRelay, "getState">): boolean {
  const { machines, scheduler } = client.getState();
  return advertises(machines, scheduler, CAPABILITIES.queueRemote);
}

function parseSchedulerRequest(raw: Record<string, unknown>, id: string): Parsed {
  const schedulerOp = raw["schedulerOp"];
  if (!isBrokerSchedulerOp(schedulerOp)) {
    return { code: "op_not_allowed", message: `scheduler op ${quote(String(schedulerOp))} is not brokered` };
  }
  const head = { v: BROKER_VERSION, kind: "broker", id, action: "scheduler" } as const;
  if (schedulerOp === "accounts") return { request: { ...head, schedulerOp } };
  if (schedulerOp === "queue") {
    // The leader's own parser, so the filter is bounded as the leader bounds it: an unreadable one is refused,
    // never read as "everything".
    const filter = parseQueueRequest({ tasks: raw["tasks"], remote: raw["remote"] });
    if (filter === null) {
      return {
        code: "invalid_request",
        message: "tasks is not a list of task ids, or remote is not a remote session id",
      };
    }
    return { request: { ...head, schedulerOp, ...filter } };
  }
  const { taskId } = raw;
  if (schedulerOp === "cancel" || schedulerOp === "run-now" || schedulerOp === "pass") {
    const ref = parseTaskRef({ taskId });
    if (ref === null) return { code: "invalid_request", message: "taskId is not a task id" };
    return { request: { ...head, schedulerOp, taskId: ref.taskId } };
  }
  if (schedulerOp === "amend") {
    const amend = parseAmendDraft(raw["amend"]);
    if (amend === null) return { code: "invalid_request", message: "malformed amendment" };
    if (amend.repeat !== undefined && !repeatSurfaceAllowed("broker")) return REPEAT_NOT_BROKERED;
    return { request: { ...head, schedulerOp, amend } };
  }
  if (!isTaskId(taskId)) return { code: "invalid_request", message: "taskId is not a task id" };
  const spec = parseTaskSpec(raw["spec"]);
  if (spec === null) return { code: "invalid_request", message: "malformed task spec" };
  // The spec parse drops a tag whose key or value fails its parser, so a peer's bad ref would queue the task untagged
  // and be told it queued: refuse a count that changed (`specError` does the same for the keyed MCP path).
  const rawSpec = raw["spec"];
  const rawTags = isRecord(rawSpec) ? rawSpec["tags"] : undefined;
  if (isRecord(rawTags) && Object.keys(rawTags).length !== Object.keys(spec.tags ?? {}).length) {
    return { code: "invalid_request", message: "tags: a key is unknown or its value is invalid" };
  }
  if (spec.lineage !== undefined || spec.base !== undefined) {
    return { code: "invalid_request", message: "lineage and base are not brokered" };
  }
  const repeating = spec.repeat !== undefined || spec.series !== undefined || spec.failures !== undefined;
  if (repeating && !repeatSurfaceAllowed("broker")) return REPEAT_NOT_BROKERED;
  // As `specError`'s: the leader would hold it and place it nowhere, so it is refused before a write.
  const unsupported = codexSpecRefusal(spec);
  if (unsupported !== null) {
    return { code: "invalid_request", message: codexRefusalText(unsupported) };
  }
  if (!isBrokerEnqueueClient(spec.client)) {
    return { code: "invalid_request", message: "a brokered task's client must be mcp or cli" };
  }
  return { request: { ...head, schedulerOp, taskId, spec } };
}

/** Fails closed: every field is checked, and anything not named here is refused. */
export function parseBrokerRequest(raw: unknown, selfDeviceId: string): Parsed {
  if (!isRecord(raw)) return { code: "invalid_request", message: "not a broker frame" };
  const id = brokerFrameId(raw);
  if (id === null) return { code: "invalid_request", message: "missing id" };
  if (raw["v"] !== BROKER_VERSION) {
    return { code: "unsupported", message: `broker protocol version ${String(raw["v"])} is not spoken here` };
  }
  const action = raw["action"];
  if (action === "machines" || action === "fleet")
    return { request: { v: BROKER_VERSION, kind: "broker", id, action } };
  if (action === "scheduler") return parseSchedulerRequest(raw, id);
  if (action !== "request") {
    return { code: "unsupported", message: `action ${quote(String(action))} is not brokered` };
  }

  const remoteOp = raw["remoteOp"];
  if (!isBrokerOp(remoteOp)) {
    return { code: "op_not_allowed", message: `op ${quote(String(remoteOp))} is not brokered to other machines` };
  }
  const deviceId = raw["deviceId"];
  if (typeof deviceId !== "string" || deviceId === "") {
    return { code: "invalid_request", message: "deviceId must be a non-empty string" };
  }
  if (deviceId === APP_ID || deviceId === MACHINES_ID) {
    return { code: "invalid_target", message: `${quote(deviceId)} is a routing address, not a machine` };
  }
  if (deviceId === selfDeviceId) {
    return { code: "self_target", message: "that is this machine — its ops go to the local op socket, not the relay" };
  }

  const payload = raw["payload"];
  let clean: unknown;
  if (remoteOp === "sessions") clean = {};
  else if (remoteOp === "spawn") {
    if (!isSpawnRequest(payload)) return { code: "invalid_request", message: "malformed spawn request" };
    // `cleanSpawn` drops `continues`, so a brokered continue would arrive half-formed; only the scheduler continues.
    if (payload.mode !== "worktree" && payload.mode !== "here") {
      return { code: "invalid_request", message: "a brokered spawn's mode must be worktree or here" };
    }
    clean = cleanSpawn(payload);
  } else {
    if (!isDespawnRequest(payload)) return { code: "invalid_request", message: "malformed despawn request" };
    clean = cleanDespawn(payload);
  }
  return { request: { v: BROKER_VERSION, kind: "broker", id, action, deviceId, remoteOp, payload: clean } };
}

function clientOf(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const client = payload["client"];
  return typeof client === "string" ? client : undefined;
}

export function createBroker(opts: BrokerOpts): Broker {
  const audit = brokerAudit(opts.auditSink);
  const maxInFlight = opts.maxInFlight ?? MAX_IN_FLIGHT;
  const now = opts.now ?? Date.now;
  // One listing budget for every keyless process on the machine: the relay allows each socket four a minute.
  const cacheOf = accountCaches();
  let inFlight = 0;
  let stopped = false;

  const fail = async (
    id: string,
    code: BrokerErrorCode,
    message: string,
    reason?: FailureReason,
    target?: RelayFailureTarget,
  ): Promise<BrokerReply> => {
    await audit.failed(id, code, reason);
    return brokerFail(id, code, message, reason, target);
  };

  /**
   * A relay-side failure as the peer can rebuild it. A stop mid-request fails it
   * as "dropped" — it was already on the wire, so the peer must hear that it may
   * have landed, not that it never left. The peer's side words the "may have landed".
   */
  const relayFailed = (id: string, err: unknown): Promise<BrokerReply> => {
    if (!(err instanceof RequestFailure)) throw err;
    if (stopped) return fail(id, "stopped_in_flight", "the daemon stopped while the request was out");
    // `daemon` is minted peer-side only; whatever this process's client blames, the wire carries machine or relay.
    return fail(id, "request_failed", err.message, err.reason, err.target === "relay" ? "relay" : "machine");
  };

  const serveScheduler = async (
    client: AppRelay,
    request: Extract<BrokerRequest, { readonly action: "scheduler" }>,
  ): Promise<BrokerReply> => {
    const { id } = request;
    try {
      if (request.schedulerOp === "enqueue") {
        const surface = request.spec.client;
        // Parsed already; this keeps the type honest without a cast.
        if (!isBrokerEnqueueClient(surface)) return await fail(id, "invalid_request", "client must be mcp or cli");
        // A leader that cannot route `mode: "continue"` holds the record unreadable, so none is written to it.
        if (request.spec.continues !== undefined) {
          const { machines, scheduler } = client.getState();
          const gate = continueGateError(scheduler, advertises(machines, scheduler, CAPABILITIES.continueTask));
          if (gate !== null) return await fail(id, "invalid_request", gate);
        }
        // `requires` to a leader that cannot route it would place the task anywhere (it drops the field on its first write).
        if (request.spec.requires !== undefined) {
          const { machines, scheduler } = client.getState();
          if (!advertises(machines, scheduler, CAPABILITIES.traits)) {
            return await fail(
              id,
              "invalid_request",
              "the scheduler's leader does not route on requires yet, or no verified scheduler is leading",
            );
          }
        }
        // A manifest to a leader that cannot take files is held unreadable (`ATTACHMENTS_DEP_SENTINEL`), so none is written to one.
        if (request.spec.attachments !== undefined) {
          const { machines, scheduler } = client.getState();
          if (!advertises(machines, scheduler, CAPABILITIES.attachments)) {
            return await fail(
              id,
              "invalid_request",
              "the scheduler's leader does not take attachments yet, or no verified scheduler is leading",
            );
          }
        }
        // An older leader holds a Codex record unreadable (`AGENT_DEP_SENTINEL`), so none is written to one, or to none.
        if (request.spec.agent !== undefined) {
          const { machines, scheduler } = client.getState();
          if (!advertises(machines, scheduler, CAPABILITIES.codex)) {
            return await fail(
              id,
              "invalid_request",
              "the scheduler's leader does not run Codex tasks yet, or no verified scheduler is leading",
            );
          }
          if (isCodexFamily(request.spec.model) && !advertises(machines, scheduler, CAPABILITIES.codexFamilies)) {
            return await fail(id, "invalid_request", CODEX_FAMILIES_UNSUPPORTED);
          }
          // An older leader refuses `continues` beside `agent` and would hold the record forever.
          if (request.spec.continues !== undefined && !advertises(machines, scheduler, CAPABILITIES.codexContinue)) {
            return await fail(
              id,
              "invalid_request",
              "the scheduler's leader does not continue Codex tasks yet, or no verified scheduler is leading",
            );
          }
          // An older leader holds a Codex task at `checkpoint` and places it nowhere.
          if (
            codexNeedsCheckpointLeader(request.spec) &&
            !advertises(machines, scheduler, CAPABILITIES.codexCheckpoint)
          ) {
            return await fail(
              id,
              "invalid_request",
              "the scheduler's leader runs Codex tasks only at autonomy auto, or no verified scheduler is leading",
            );
          }
          // An older leader refuses `max` beside `agent` and would hold the record forever.
          if (codexNeedsMaxLeader(request.spec) && !advertises(machines, scheduler, CAPABILITIES.codexMax)) {
            return await fail(
              id,
              "invalid_request",
              "the scheduler's leader runs no Codex task at effort max yet, or no verified scheduler is leading",
            );
          }
          // An older leader refuses `steer` beside `agent` and would hold the record forever.
          if (codexNeedsSteerLeader(request.spec) && !advertises(machines, scheduler, CAPABILITIES.codexSteer)) {
            return await fail(
              id,
              "invalid_request",
              "the scheduler's leader runs no Codex task at autonomy steer yet, or no verified scheduler is leading",
            );
          }
          // An older leader refuses `attachments` beside `agent` and would hold the record forever.
          if (
            request.spec.attachments !== undefined &&
            !advertises(machines, scheduler, CAPABILITIES.codexAttachments)
          ) {
            return await fail(
              id,
              "invalid_request",
              "the scheduler's leader does not give Codex tasks files yet, or no verified scheduler is leading",
            );
          }
        }
        // A client's create seals `creator.*` alone (the leader drops anything else from a version-1 record), so refuse
        // rather than store dead text, and only to a leader that takes tags: an older one holds the record unreadable.
        if (request.spec.tags !== undefined) {
          if (Object.keys(request.spec.tags).some((key) => !key.startsWith("creator."))) {
            return await fail(id, "invalid_request", "a task is created with creator tags only");
          }
          const { machines, scheduler } = client.getState();
          if (!advertises(machines, scheduler, CAPABILITIES.taskTags)) {
            return await fail(
              id,
              "invalid_request",
              "the scheduler's leader does not take task tags yet, or no verified scheduler is leading",
            );
          }
        }
        // Built here, never taken from the peer: its id and spec, this daemon's clock.
        const task = queuedTask(request.spec, now(), request.taskId);
        const audited = enqueueAudit(opts.auditSink, "local-broker", surface);
        let reply: Awaited<ReturnType<AppRelay["createTask"]>>;
        try {
          reply = await client.createTask(task);
        } catch (err) {
          // A try that never left this daemon cannot have stored anything, so it is no line to audit (as `enqueueAuto`).
          if (!(err instanceof RequestFailure && err.reason === "disconnected")) {
            await audited(task, { kind: "unanswered" });
          }
          return await relayFailed(id, err);
        }
        const outcome: EnqueueOutcome =
          reply === null
            ? { kind: "unanswered" }
            : reply.ok
              ? { kind: "queued", landedEarlier: reply.landedEarlier }
              : { kind: "refused", code: reply.code };
        await audited(task, outcome);
        return brokerOk(id, reply);
      }
      if (request.schedulerOp === "pass" || request.schedulerOp === "amend") {
        // A verified leader that does not advertise it answers an unknown op `invalid_request`: say why instead.
        // With none, the client's own refusal (`no_leader`, `leader_unverified`) is the plainer answer.
        const { machines, scheduler } = client.getState();
        const pass = request.schedulerOp === "pass";
        if (
          scheduler.kind === "ready" &&
          !advertises(machines, scheduler, pass ? CAPABILITIES.successor : CAPABILITIES.amend)
        ) {
          return await fail(
            id,
            "invalid_request",
            `the scheduler's leader cannot ${pass ? "pass a task to a successor" : "amend a queued task"} yet — its daemon needs \`seance update\``,
          );
        }
        // An older leader would refuse the key anyway (`parseAmendRequest` is strict); unsent, the answer says why.
        if (
          request.schedulerOp === "amend" &&
          request.amend.deps !== undefined &&
          scheduler.kind === "ready" &&
          !advertises(machines, scheduler, CAPABILITIES.amendDeps)
        ) {
          return await fail(id, "invalid_request", AMEND_DEPS_UNSUPPORTED);
        }
        // An older leader seals a family with no `CODEX_FAMILY_DEP_SENTINEL` and launches it as a literal model id.
        if (
          request.schedulerOp === "amend" &&
          isCodexFamily(request.amend.model) &&
          !advertises(machines, scheduler, CAPABILITIES.codexFamilies)
        ) {
          return await fail(id, "invalid_request", CODEX_FAMILIES_UNSUPPORTED);
        }
      }
      const data =
        request.schedulerOp === "queue"
          ? await client.queue({
              ...(request.tasks === undefined ? {} : { tasks: request.tasks }),
              // Offer only what the leader advertises: a lookup filters the capped list itself.
              ...(request.remote === undefined || !queueRemoteAdvertised(client) ? {} : { remote: request.remote }),
            })
          : request.schedulerOp === "cancel"
            ? await client.cancel(request.taskId)
            : request.schedulerOp === "run-now"
              ? await client.runNow(request.taskId)
              : request.schedulerOp === "pass"
                ? await client.pass(request.taskId)
                : request.schedulerOp === "amend"
                  ? await sendAmend(client, request.amend)
                  : // Only a pin's resolution asks (labels never come through here), so the label hold does not apply.
                    await cacheOf(client).read();
      await audit.ok(id);
      return brokerOk(id, data);
    } catch (err) {
      return relayFailed(id, err);
    }
  };

  const serve = async (request: BrokerRequest): Promise<BrokerReply> => {
    const { id } = request;
    let client: AppRelay;
    try {
      client = await opts.relay.acquire();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return stopped ? fail(id, "shutting_down", "the daemon is stopping") : fail(id, "relay_unavailable", message);
    }
    try {
      if (request.action === "machines") {
        await audit.ok(id);
        return brokerOk(id, client.getState().machines);
      }
      if (request.action === "fleet") {
        await audit.ok(id);
        const { machines, scheduler } = client.getState();
        return brokerOk(id, { machines, scheduler });
      }
      if (request.action === "scheduler") return await serveScheduler(client, request);
      // Only machines this daemon's key can read: a registry entry that did not
      // decrypt is not a machine this fleet owns, whatever its id says.
      if (!client.getState().machines.some((machine) => machine.deviceId === request.deviceId)) {
        return fail(id, "unknown_target", `no machine with deviceId ${quote(request.deviceId)} in the registry`);
      }
      try {
        const data = await client.request<unknown>(request.deviceId, request.remoteOp, request.payload);
        await audit.ok(id);
        return brokerOk(id, data);
      } catch (err) {
        return await relayFailed(id, err);
      }
    } finally {
      opts.relay.release();
    }
  };

  const handle = async (raw: unknown): Promise<BrokerReply> => {
    const id = brokerFrameId(raw) ?? "";
    try {
      const parsed = parseBrokerRequest(raw, opts.selfDeviceId);
      if ("code" in parsed) {
        // Logged with what was asked for, quoted: a refusal is the line worth
        // having when something local starts probing what the broker will do.
        const action = isRecord(raw) ? String(raw["action"]) : "";
        const op = isRecord(raw) ? String(raw[action === "scheduler" ? "schedulerOp" : "remoteOp"]) : "";
        log.warn(`broker: refused action=${quote(action)} op=${quote(op)} id=${quote(id)} reason=${parsed.code}`);
        return await fail(id, parsed.code, parsed.message);
      }
      const { request } = parsed;
      if (request.action === "machines") await audit.machines(id);
      else if (request.action === "fleet") await audit.fleet(id);
      else if (request.action === "scheduler") {
        const task = "taskId" in request ? request.taskId : "amend" in request ? request.amend.taskId : undefined;
        await audit.scheduler(
          id,
          request.schedulerOp,
          task,
          request.schedulerOp === "enqueue" ? request.spec.client : undefined,
          request.schedulerOp === "enqueue" ? request.spec.continues?.task : undefined,
        );
      } else await audit.request(id, request.remoteOp, request.deviceId, clientOf(request.payload));
      if (stopped) return await fail(id, "shutting_down", "the daemon is stopping");
      // Reads take no slot (see MAX_IN_FLIGHT).
      if (request.action === "machines" || request.action === "fleet") return await serve(request);
      if (inFlight >= maxInFlight) {
        return await fail(id, "busy", `${maxInFlight} brokered requests already in flight`);
      }
      inFlight += 1;
      try {
        return await serve(request);
      } finally {
        inFlight -= 1;
      }
    } catch (err) {
      log.error(`broker: request ${quote(id)} crashed: ${String(err)}`);
      return brokerFail(id, "internal_error", String(err));
    }
  };

  return {
    handle,
    stop: (): void => {
      stopped = true;
      opts.relay.stop();
    },
  };
}
