import {
  CAPABILITIES,
  ENVELOPE_MAX_CT_LENGTH,
  FLEET_QUOTA_INTERVAL_MS,
  importPsk,
  ReplayGuard,
  STATUS_INTERVAL_MS,
  type CustodianStatus,
  type Envelope,
  type MachineInfo,
  type UpdateAvailable,
  type UsageRequest,
} from "@seance/shared";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { daemonSink, ensureAuditLog, reapAudit } from "./audit.ts";
import { tmuxHarvestPanes } from "./exit-status.ts";
import { createBackend } from "./backend-default.ts";
import type { SessionBackend } from "./backend.ts";
import { loadConfig, loadPsk, QUOTA_DEFAULTS, type Config, type ResolvedPsk } from "./config.ts";
import { pskFingerprint, runnableProblems } from "./config-checks.ts";
import { exclaveInfoEqual, scanExclaves, tagExclaves, type ExclaveScan } from "./exclaves.ts";
import { appRelayClient } from "./app-relay.ts";
import type { BranchStateDeps } from "./branch-state.ts";
import { UPDATE_DRAIN_MS } from "./drain-limits.ts";
import { attachmentsRoot, taskAttachments } from "./attachments.ts";
import {
  createHandler,
  createLocalOps,
  type CustodianControl,
  type HandlerContext,
  type MachineAvailability,
} from "./handlers.ts";
import { createFleetQuotaWriter, newestReadings } from "./fleet-quota.ts";
import type { SeatView } from "./custodian-control.ts";
import { ownerAct } from "./custodian-owner.ts";
import { readRounds } from "./custodian-rounds.ts";
import { seatEnabled, type CustodianSeatOpts } from "./custodian-seat.ts";
import { custodianRoundsPath, stateDir } from "./paths.ts";
import { createLeader, type Leader, type QueueStore, type SchedulerConfig } from "./leader.ts";
import { startLocalSocket } from "./local-socket.ts";
import { log } from "./log.ts";
import { sealMachineInfo } from "./machine-info.ts";
import { MetricsStore } from "./metrics-store.ts";
import { startUsageCollector } from "./usage-collect.ts";
import { UsageStore } from "./usage-store.ts";
import { procOomProbe } from "./oom-kill.ts";
import { peerPidSupported } from "./peer.ts";
import type { PrPollerOpts } from "./pr-status.ts";
import { RelayClient } from "./relay-client.ts";
import { createAuthHealth, type AuthHealthDeps } from "./auth-health.ts";
import { graphqlResetOf, startGithubRate, type GithubRateOpts } from "./github-rate.ts";
import { codexRunnable, startCodex, type CodexAccountOpts } from "./codex/account.ts";
import { codexSessions } from "./codex/sessions.ts";
import { codexHome } from "./codex/home.ts";
import { createTraitProbes, hasProbe, type TraitProbesDeps } from "./trait-probes.ts";
import { createLateDrainAsk } from "./drain-ask.ts";
import { createDrainEmptyWatch, watchedSessions } from "./drain-empty.ts";
import { createSessionDigests } from "./session-digest.ts";
import { createSessionViews } from "./session-views.ts";
import { appSessionView, createSessionGeneration, sessionAccountOf } from "./session-view.ts";
import { createLeadFallback } from "./lead-fallback.ts";
import {
  adaptersSettled,
  paneActivitySettled,
  startCapabilities,
  subscriptionsSettled,
  watchesSettled,
  type CustodianHost,
  type SessionDigestSource,
} from "./run-capabilities.ts";
import { startStatusLoop } from "./run-collectors.ts";
import { repoSetsEqual, scanRepos } from "./scan.ts";
import { checkoutRoot, readSource } from "./selfsource.ts";
import { EndedTasks, peerBindingProblem } from "./session-events.ts";
import { LaunchLedger, launchLedgerPath } from "./launch-ledger.ts";
import { VersionFloor, versionFloorPath } from "./version-floor.ts";
import type { Fetch } from "./seams.ts";
import type { HostProbe, Registered } from "./telemetry.ts";
import { createUpdater, type UpdateEffects, type Updater } from "./update.ts";
import { createUsageRefresh, type UsageRefreshOpts } from "./usage-refresh.ts";
import { unmatchedTraitExclaves, withTraits } from "./traits.ts";
import {
  availabilityChange,
  closedOf,
  custodianSeatOf,
  drainingOf,
  identityOfState,
  loadOrInitState,
  saveState,
  type CloseMode,
  withoutClosed,
  writeRuntime,
  type State,
} from "./state.ts";

export interface DaemonHandle {
  readonly client: RelayClient;
  /**
   * Tears down at once, then settles once every state.json write already begun has landed: the next
   * daemon (a reload's, or a restart's) reads that file, and a caller removing the state dir must not
   * race a rename into it.
   */
  readonly stop: () => Promise<void>;
  /** Null unless self-update is wired; tests await its `settled()` instead of sleeping. */
  readonly updater: Updater | null;
  /** Where the local op socket bound, or null when it could not — see `local-socket.ts`. */
  readonly localSocket: string | null;
  /** The scheduler role, as far as anything outside the daemon needs it: tests read its term and await its takeover. */
  readonly leader: Pick<Leader, "term" | "settled">;
}

export interface RunOpts {
  readonly config?: Config;
  readonly pingIntervalMs?: number;
  readonly pongTimeoutMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** The session backend; defaults to `createBackend(config)`. Tests inject one with a tighter pane-death budget. */
  readonly backend?: SessionBackend;
  readonly rescanIntervalMs?: number;
  /** Where `.exclaves` and the config dirs live; defaults to `homedir()`. Tests point it at a fixture. */
  readonly home?: string;
  /** How often the reap schedule asks whether a run is due; tests shorten it. */
  readonly reapCheckIntervalMs?: number;
  /** Telemetry sample period; defaults to the `status` cadence. Tests shorten it. */
  readonly telemetryIntervalMs?: number;
  /** How long after a sent status the loop holds a gate-change refresh; defaults to the relay's floor. Tests only. */
  readonly statusFloorMs?: number;
  /**
   * A psk the caller already resolved, to skip re-reading the platform store.
   * The supervisor passes it so a reload spawns one `security`/DPAPI read
   * instead of three, and so a rollback restores the exact key the running
   * daemon imported rather than whatever the store holds mid-failure.
   */
  readonly resolvedPsk?: ResolvedPsk;
  /**
   * Enables the self-update protocol: an announce when the sha changed since
   * the last run, and a checked pipeline on every register. Off unless
   * supplied — tests and embedders must not reach the network by surprise;
   * main.ts passes `{}`.
   */
  readonly selfUpdate?: SelfUpdateOpts;
  /**
   * Enables the `/usage` refresh (`usage-refresh.ts`): a stale exclave's quota
   * cache is refreshed by a `claude -p /usage` run. Off unless supplied — tests
   * run against a real home and must not spawn claude by surprise; main.ts
   * passes `{}`.
   */
  readonly usageRefresh?: UsageRefreshOpts;
  /**
   * Enables auth health (`auth-health.ts`): each signed-in exclave's login state, read from its
   * credential store by a short-lived child, in the `status` and the `authHealth` capability. Off
   * unless supplied, as `usageRefresh` is — tests run against a real home and must not spawn a
   * child by surprise; main.ts passes `{}`. `keychain` defaults to the config's `authHealth.keychain`.
   */
  readonly authHealth?: Partial<Omit<AuthHealthDeps, "scan" | "home">>;
  /**
   * Enables the GitHub budget reader (`github-rate.ts`): this machine's own `gh`'s rate limits, read on a timer, in
   * the status's `gh`. Off unless supplied, as `authHealth` is — tests must not run the developer's `gh` by surprise;
   * main.ts passes `{}`.
   */
  readonly githubRate?: GithubRateOpts;
  /**
   * Enables the Codex login (`codex/account.ts`) when the config has a `codex` block: the home's `config.toml` written
   * at start, the probe on its timer, the blob's `logins` and the status's `lq`/`lx`/`lu`/`lb`. Off unless supplied,
   * as `githubRate` is — tests must not run the developer's `codex` by surprise; main.ts passes `{}`. Without it, or
   * without the block, `logins` is `[]`. `stateDir` is a test seam; the rest are the account's own.
   */
  readonly codex?: CodexAccountOpts & { readonly stateDir?: string };
  /**
   * Enables the custodian seat's side of this process (`custodian-seat.ts`): with a `custodian` key in the config it
   * advertises the capability and starts rounds, and without one it closes any round a seat left. Off unless supplied, as `authHealth` is — a test daemon must never start a real round in a developer's
   * tmux; main.ts passes `{}`. The rest are test seams.
   */
  readonly custodian?: CustodianSeatOpts;
  /**
   * Enables token usage (`usage-collect.ts`): `usage.sqlite`, the collector reading every transcript under `home`
   * into it, the `usage` op and its capability. Off unless supplied, as `githubRate` is — a test daemon must never
   * read the developer's transcripts; main.ts passes `{}`. The rest are test seams.
   */
  readonly usage?: {
    readonly path?: string;
    readonly intervalMs?: number;
    readonly startDelayMs?: number;
  };
  /**
   * Seams only — probes run whenever `config.traits` declares one (`trait-probes.ts`), unlike the
   * opt-in children above: a probe exists only because this machine's own config file named it, and a
   * test writes its own config. The supervisor sets `via` on a reload.
   */
  readonly traitProbes?: Partial<Pick<TraitProbesDeps, "audit" | "checkIntervalMs" | "now" | "via">>;
  /**
   * Tests seed one store across terms and shorten the tick; absent, the leader
   * runs on the relay store.
   */
  readonly leader?: {
    readonly store?: QueueStore;
    readonly tickIntervalMs?: number;
    readonly takeoverRetryMs?: number;
    /** Tests shorten the drain's grace and retry; production runs `DEFAULT_CONFIG`. */
    readonly config?: SchedulerConfig;
    /** Tests point the PR poller at a `gh` stub; production runs its defaults. */
    readonly prStatus?: PrPollerOpts;
  };
  /** Tests only: the branch-state emitter's intervals, which are constants in production. */
  readonly branchState?: Pick<BranchStateDeps, "intervalMs" | "fetchStaleMs">;
  /**
   * The clock wiring reads — scan stamps, runtime.json, the reap schedule —
   * and the leader and telemetry inherit; defaults to `Date.now`. A sealed
   * envelope's `ts` stays on the wall clock: replay windows judge it. The
   * leader's clock also judges records peers stamped with theirs (task
   * `created_ahead`, admission age), so a test that queues tasks must keep it
   * near wall time.
   */
  readonly now?: () => number;
  /** Outbound HTTP for the leader and telemetry; defaults to the global `fetch`. */
  readonly httpFetch?: Fetch;
  /** Writes state.json; defaults to `saveState`. Tests hold a write here to prove `stop` drains it. */
  readonly writeState?: (state: State) => Promise<void>;
  /** The host telemetry samples; defaults to `hostProbe`. */
  readonly probe?: HostProbe;
  /** Tests only: the fleet quota writer's cadence, `FLEET_QUOTA_INTERVAL_MS` in production. */
  readonly fleetQuota?: { readonly intervalMs?: number };
}

export interface SelfUpdateOpts {
  /** Checkout to announce and update; defaults to this one. Tests point it at a fixture. */
  readonly root?: string;
  readonly debounceMs?: number;
  readonly effects?: UpdateEffects;
}

/** Every scan, not once: the line nags until the file is fixed, which is the point. */
function warnRejected(scan: ExclaveScan): void {
  if (scan.rejected.length === 0) return;
  log.warn(`~/.exclaves: skipped ${scan.rejected.map((line) => JSON.stringify(line)).join(", ")}`);
}

/**
 * One per ledger file per process: a config reload restarts `startDaemon` in
 * process while the outgoing instance may still be mid-spawn, and two ledgers
 * over one file would each overwrite the other's launches — or answer
 * `sessions` without waiting for the other's spawn.
 */
const endedTasksByLedger = new Map<string, Promise<EndedTasks>>();

/**
 * Every envelope `to: "scheduler"` this process opens — each term's leg and the
 * `not_leader` answer — goes through this one guard. The relay chooses which
 * term an envelope reaches, so a guard per term, or per reload, would let it
 * hand an app's request to each in turn and run the one prompt once each.
 */
const schedulerGuard = new ReplayGuard();

/** Exported so a test can hold a launch open on the very instance a daemon's updater drains. */
export function endedTasksFor(path: string): Promise<EndedTasks> {
  let tasks = endedTasksByLedger.get(path);
  if (tasks === undefined) {
    tasks = LaunchLedger.open(path).then(
      (ledger) => new EndedTasks(ledger, Date.now, tmuxHarvestPanes(reapAudit("harvest", daemonSink)), procOomProbe()),
    );
    endedTasksByLedger.set(path, tasks);
  }
  return tasks;
}

/**
 * Holds task launches on every ledger this process opened and waits up to
 * `timeoutMs` for those in flight: the SIGTERM/SIGINT path, which cannot reach
 * the `EndedTasks` a daemon holds — it is per process across config reloads.
 * True once all drained. Never rejects. Not for tests: a shard process hosts
 * several daemons, and this closes every one.
 */
export async function drainTaskLaunches(timeoutMs: number): Promise<boolean> {
  try {
    const all = await Promise.all([...endedTasksByLedger.values()]);
    const drained = await Promise.all(all.map((tasks) => tasks.drain(timeoutMs, { final: true })));
    return drained.every(Boolean);
  } catch (err) {
    log.warn(`could not drain task launches: ${String(err)}`);
    return false;
  }
}

/**
 * The leader's version floor, one per file per process for `schedulerGuard`'s
 * reason: a floor per term, or per reload, would let the relay roll a record
 * back under whichever one had not seen it yet.
 */
const floorsByPath = new Map<string, Promise<VersionFloor>>();

function versionFloorFor(path: string): Promise<VersionFloor> {
  let floor = floorsByPath.get(path);
  if (floor === undefined) {
    floor = VersionFloor.open(path);
    floorsByPath.set(path, floor);
  }
  return floor;
}

/** Wires config/state/scan/handlers into a running relay client. */
export async function startDaemon(opts: RunOpts = {}): Promise<DaemonHandle> {
  const config = opts.config ?? (await loadConfig());
  const resolved = opts.resolvedPsk ?? (await loadPsk(config));
  const problems = runnableProblems(config, resolved?.psk ?? null);
  // `resolved === null` is already in `problems`; naming it here narrows the
  // type so the import below needs no assertion.
  if (problems.length > 0 || resolved === null) {
    for (const problem of problems) log.error(`config: ${problem}`);
    throw new Error("config is not runnable — fix the problems above");
  }

  // Before the first audit line, and on every start: the service redirect
  // creates the log as whoever opened it (root, under a system unit) at that
  // manager's umask, and only the daemon runs often enough to put it back.
  const logProblem = await ensureAuditLog();
  if (logProblem !== null) log.warn(logProblem);

  let state: State = await loadOrInitState();
  // One write at a time, each of the latest `state`: two overlapping renames could land an older snapshot last and drop a close.
  let saving: Promise<void> = Promise.resolve();
  const writeState = opts.writeState ?? saveState;
  const persistState = (): Promise<void> => {
    const run = saving.then(() => writeState(state));
    saving = run.catch(() => {});
    return run;
  };
  const identity = await identityOfState(state);
  const key = await importPsk(resolved.psk);
  const now = opts.now ?? Date.now;
  const httpFetch: Fetch = opts.httpFetch ?? ((input, init) => fetch(input, init));
  const startedAt = now();

  // Read once per process: this is the code actually running, not whatever a
  // later `git pull` puts on disk. The previous run's sha decides the announce
  // below — captured before the stamp overwrites it.
  const root = opts.selfUpdate?.root ?? checkoutRoot();
  const source = await readSource(root);
  const previousSha = state.lastRunSha;
  if (source !== null && previousSha !== source.sha) {
    state = { ...state, lastRunSha: source.sha };
    await persistState();
  }

  // Read with the repos, so the blob's `exclaves` and each repo's `exclave`
  // come from one reading of `.exclaves`: a status quota entry indexes into
  // this list, and the cached repos get re-tagged here so the instant register
  // below can't pair a stale tag with a fresh list.
  // One home for the scan and the backend, so a spawn pre-trusts the repo in
  // the config dir of the exclave the scan placed it in.
  const home = opts.home ?? homedir();
  let exclaveScan = await scanExclaves(home);
  warnRejected(exclaveScan);
  state = { ...state, repos: tagExclaves(state.repos, exclaveScan.exclaves) };

  // The stamp and exclave list of the blob last registered, which every
  // `status` names as its `scan` and indexes into: `state.scannedAt` moves on
  // every hourly rescan while a re-register happens only on a changed set, and
  // a reader drops a status whose stamp disagrees with the blob it holds
  // (DESIGN.md, Presence & identity). Committed only once the frame has left —
  // keyed by the blob, so two overlapping registers each commit their own.
  let registered: Registered = { scan: 0, exclaves: exclaveScan, logins: [] };
  // One predicate for the capability bit and the seat, so they cannot disagree. Read per startDaemon, like the rest of the config.
  const custodianOn = seatEnabled(config, opts.custodian, process.platform);
  // Read per startDaemon, so a config reload's new daemon takes a changed `authHealth.keychain`.
  const authHealth =
    opts.authHealth === undefined
      ? null
      : createAuthHealth({
          keychain: config.authHealth?.keychain === true,
          // Late-bound: the status loop is built after this. A routing field changed, as the launch gate does.
          onChange: () => status.refresh(),
          ...opts.authHealth,
          scan: () => exclaveScan,
          home,
        });
  const githubRate = opts.githubRate === undefined ? null : startGithubRate(opts.githubRate);
  if (githubRate !== null) void githubRate.readNow();
  const codexAccount = await startCodex(config, opts.codex, home, {
    // Late-bound: the client and the status loop are built below, and the account starts only after both.
    onInfoChange: () => void client.reRegister(),
    onStatusChange: () => status.refresh(),
    onPairedChange: () => codexSessions.remoteChanged(),
  });
  const traitProbes = hasProbe(config.traits)
    ? createTraitProbes({
        // Late-bound, as auth health's: the status loop is built after this.
        onChange: () => status.refresh(),
        ...opts.traitProbes,
        allTraits: config.traits ?? {},
        scan: () => exclaveScan,
        home,
      })
    : null;
  const candidates = new WeakMap<Envelope, Registered>();
  let lastSizeReport: string | null = null;
  const instance = crypto.randomUUID();
  const buildInfo = async (): Promise<Envelope> => {
    const info: MachineInfo = {
      instance,
      name: config.name,
      platform: process.platform,
      repos: state.repos,
      scannedAt: state.scannedAt ?? 0,
      // Declared in this machine's config only. Never dropped by `sealMachineInfo` (16 names of 32
      // characters an exclave at most): only project skills are, so a trait is never lost to size.
      exclaves: withTraits(exclaveScan.info, config.traits),
      // Configured logins only, in a fixed order: `lq`, `lx`, `lu` and `lb` index this list.
      logins: codexAccount === null ? [] : [codexAccount.login()],
      source,
      lastUpdate: state.lastUpdate ?? null,
      capabilities: [
        CAPABILITIES.metrics,
        CAPABILITIES.taskId,
        CAPABILITIES.baseBranch,
        CAPABILITIES.exitStatus,
        CAPABILITIES.reportedDone,
        CAPABILITIES.pinAccount,
        CAPABILITIES.continueTask,
        CAPABILITIES.continueCancelled,
        CAPABILITIES.continueSession,
        CAPABILITIES.continueHandoff,
        CAPABILITIES.runNow,
        CAPABILITIES.runNowPaused,
        CAPABILITIES.attachments,
        CAPABILITIES.traits,
        CAPABILITIES.successor,
        CAPABILITIES.successorSelf,
        // Both halves: this daemon pushes carried branches, and as leader checks and records them.
        CAPABILITIES.successorCarried,
        CAPABILITIES.successorAuto,
        CAPABILITIES.amend,
        // Unconditional, a leader's half only: any daemon may lead, and this build takes `AmendRequest.deps`.
        CAPABILITIES.amendDeps,
        // Unconditional, a leader's half only: this build stamps, mints and links a repeating task's runs.
        CAPABILITIES.repeat,
        CAPABILITIES.limits,
        CAPABILITIES.close,
        CAPABILITIES.drain,
        CAPABILITIES.drainPass,
        // Unconditional: the daemon honours `soft` and reports `dr` whether or not an ask is wired, and any daemon may lead.
        CAPABILITIES.softClose,
        // Unconditional: any daemon may lead, and receiving a forward binds no peer (the leader checks `messages` too).
        CAPABILITIES.messageRoute,
        // Unconditional: any daemon may lead and poll watches, and keeps the table of its own sessions' watches
        // (`watches.ts`: the `watch` frame, the set it states to the leader, the notes it places for a `watch-event`).
        // It was advertised from step 2, before the frame existed: a daemon of that build closes a `watch` frame as
        // malformed, which a client reads as `unsupported` (DESIGN.md, "Watches").
        CAPABILITIES.watches,
        // Unconditional: any daemon may lead, and this build's registry takes a set entry's `comments` and `since` and
        // its poller reads review activity; its table takes the `watch` frame's `comments` and mutes a run of
        // comment-only notes (docs/watch-comments.md, steps 2 and 3). A step 2 daemon advertised it too with no frame
        // field, and refuses such an add `invalid`, which `watch_github` words as an update to make.
        CAPABILITIES.watchComments,
        // Both halves in one build: its poller reads repositories, its table takes a repository's URL and `declare`.
        CAPABILITIES.watchRepos,
        // Unconditional, a leader's half only: this build's `queue` takes `QueueRequest.remote`.
        CAPABILITIES.queueRemote,
        // Unconditional: any daemon may lead, and any takes `SpawnRequest.ref` (display text, noted in its ledger).
        CAPABILITIES.taskTags,
        // A host that cannot name a socket's peer, or whose binding fails its probe, refuses every inbox listener,
        // so it could not receive.
        // `messageReply` beside it: the handle tables and the untasked ack bind by the same peer pid, and one gate
        // is simpler than two (a leader whose host cannot bind refuses replies, which no host in the fleet is).
        ...(peerPidSupported() && (await peerBindingProblem()) === null
          ? // `ownerReply` too (docs/pwa-reply.md): its delivery is the same listener's, Claude's and Codex's alike, and an
            // untasked target's check is the conversation table, which always runs.
            // `messageSession` as well: the same listener and the same table, for a session named by its own id.
            [CAPABILITIES.messages, CAPABILITIES.messageReply, CAPABILITIES.messageSession, CAPABILITIES.ownerReply]
          : []),
        // Only where an ask is wired (`sessionEvents` wires none without a despawn): the clients' wording and
        // "Drain now" promise an action.
        // `codexPass` beside it: a Codex pane's own pass closes through the despawn, and its ask is wired with this one.
        ...(handlerCtx.backend.despawn === undefined ? [] : [CAPABILITIES.drainAsk, CAPABILITIES.codexPass]),
        ...(authHealth === null ? [] : [CAPABILITIES.authHealth]),
        ...(custodianOn ? [CAPABILITIES.custodian] : []),
        // Unconditional: session events always run, and a host whose frames cannot bind verifies no conversation,
        // which is all the PWA offers a rename for.
        CAPABILITIES.sessionTag,
        // Unconditional, a leader's half only: any daemon may lead, and this build places a Codex task at `checkpoint`
        // (docs/codex.md, build order item 9). Whether a machine runs Codex at all is `codex` below.
        CAPABILITIES.codexCheckpoint,
        CAPABILITIES.codexFamilies,
        CAPABILITIES.codexReportTool,
        // A Codex session's states, close and tools are this build's (docs/codex.md, build order item 7): offered
        // while the login could run one, so the scheduler routes none to a machine signed out or below the floor.
        ...(codexAccount !== null && codexRunnable(codexAccount.login()) ? [CAPABILITIES.codex] : []),
        // Unconditional: its leader half routes a Codex continuation whatever this machine's own login, and `codex`
        // already says whether a Codex task is placed here at all (docs/codex.md, build order item 10).
        CAPABILITIES.codexContinue,
        // Unconditional, as `codexContinue`: this build launches a Codex spawn carrying files, and its leader places one
        // (docs/codex.md, build order item 13).
        CAPABILITIES.codexAttachments,
        // Unconditional, as `codexAttachments`: this build launches a Codex spawn at effort `max`, and its leader places
        // one where the model and the login take it.
        CAPABILITIES.codexMax,
        // Unconditional, as `codexMax`: this build opens a Codex `steer` launch in plan mode, and its leader places one
        // where the login takes it.
        CAPABILITIES.codexSteer,
        // As `sessionTag`: `live` and `sg` read the same table, which always runs.
        CAPABILITIES.sessionLive,
        // As `sessionLive`: the digest and `SessionEntry.plan` read the same table; before it starts, `not_found`.
        CAPABILITIES.sessionDigest,
        // As `sessionDigest`: the leases and the stream always run; a session's events come once session events do.
        CAPABILITIES.sessionView,
        // Unconditional: every app `sessions` reply joins `accountId` from the scan this daemon always holds.
        CAPABILITIES.sessionAccount,
        ...(usageStore === null ? [] : [CAPABILITIES.usage]),
      ],
    };
    const candidate: Registered = { scan: info.scannedAt, exclaves: exclaveScan, logins: info.logins ?? [] };
    const { sealed, droppedSkills, oversized } = await sealMachineInfo(key, state.deviceId, info);
    // Once per size-deciding content (the exclave set among it, so the trait warning too): `scannedAt` and
    // `lastUpdate` change every rescan without changing the size, and a line after each hourly rescan and
    // reconnect would say nothing new.
    const content = JSON.stringify({ repos: info.repos, exclaves: info.exclaves });
    if (content !== lastSizeReport) {
      lastSizeReport = content;
      for (const { trait, exclaves } of unmatchedTraitExclaves(exclaveScan.info, config.traits)) {
        log.warn(
          `config traits.${trait}.exclaves names ${exclaves.join(", ")}, not among this machine's exclaves ` +
            `(${exclaveScan.info.map((e) => e.id).join(", ")}) — ${trait} is not declared there`,
        );
      }
      if (droppedSkills) log.warn(`register blob over ${ENVELOPE_MAX_CT_LENGTH} chars — sent without project skills`);
      if (oversized)
        log.error(
          `register blob over ${ENVELOPE_MAX_CT_LENGTH} chars with nothing left to drop — the relay will refuse it`,
        );
    }
    candidates.set(sealed, candidate);
    return sealed;
  };

  let stopped = false;

  const scanOnce = async (): Promise<State["repos"]> => {
    const [repos, exclaves] = await Promise.all([
      scanRepos(config.repoRoots, state.repos),
      scanExclaves(home, exclaveScan.info),
    ]);
    const scanned = tagExclaves(repos, exclaves.exclaves);
    if (stopped) return scanned;
    warnRejected(exclaves);
    // A sign-in or a new line in `.exclaves` re-registers like a new clone does:
    // the blob is the only place apps learn either from.
    const changed = !repoSetsEqual(scanned, state.repos) || !exclaveInfoEqual(exclaves.info, exclaveScan.info);
    // A changed exclave (a sign-in, a new line) may hold a changed login: re-read it.
    exclaves.exclaves.forEach((exclave, x) => {
      const before = exclaveScan.info[x];
      if (before === undefined || JSON.stringify(before) !== JSON.stringify(exclaves.info[x])) {
        authHealth?.poke(exclave.id);
      }
    });
    exclaveScan = exclaves;
    // Same blob list, fresh paths: a moved exclave root is counted where it now
    // is without a register, since every index still means the same exclave.
    if (exclaveInfoEqual(exclaves.info, registered.exclaves.info)) registered = { ...registered, exclaves };
    state = { ...state, repos: scanned, scannedAt: now() };
    await persistState();
    if (changed) {
      log.info(
        `repo set or exclaves changed (${scanned.length} repos, ${exclaves.info.length} exclaves) — re-registering`,
      );
      await client.reRegister();
    }
    return scanned;
  };
  // One scan at a time, each begun after the last has registered. Two in flight
  // (the boot or hourly one, and an app's) diff against and commit to the same
  // `state`: the one begun first, blind to a clone made since, could land last
  // and take the clone back out — and a register built between the two commits
  // carried whichever was current, so the app's own rescan never re-registered.
  let scanning: Promise<unknown> = Promise.resolve();
  const rescan = (): Promise<State["repos"]> => {
    const next = scanning.then(scanOnce);
    scanning = next.catch(() => undefined);
    return next;
  };

  const updateRuntime = (connected: boolean): Promise<void> =>
    // Unawaited but by `stop`, so its rejection has to land somewhere: `status` reading a
    // stale runtime.json is a nuisance, an unhandled rejection is the daemon.
    writeRuntime({
      pid: process.pid,
      startedAt,
      connected,
      connectedSince: connected ? now() : null,
      sha: source?.sha ?? null,
      root,
    }).catch((err: unknown) => log.warn(`could not write runtime.json: ${String(err)}`));

  // Created after the client (its report re-registers); the closures below
  // read it late through this let. One announce per process: the wave must
  // not re-fire on every reconnect.
  let updater: Updater | null = null;
  let announcedHere = false;
  let announcePending =
    opts.selfUpdate !== undefined && source !== null && previousSha !== undefined && previousSha !== source.sha;

  // Sampling from the first start on, whether or not anything asks: the history
  // the `metrics` op serves has to predate the chart that opens it. A state dir
  // that refuses the file costs the history, never the daemon.
  const metrics = await MetricsStore.open().catch((err: unknown) => {
    log.warn(`metrics store unavailable (${String(err)}) — keeping history in memory`);
    return MetricsStore.memory();
  });
  // No memory fallback, unlike metrics: rows kept only until a restart would read as history that later vanished.
  // Without the file the daemon advertises no `usage`, and the archivist pulls nothing from it.
  const usageStore =
    opts.usage === undefined
      ? null
      : await UsageStore.open(opts.usage.path).catch((err: unknown) => {
          const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : "error";
          log.warn(`usage store unavailable (${code}) — keeping no usage`);
          return null;
        });

  // Session events (the session-events mod): ended tasks fold into the `sessions`
  // reply, and task sessions' states go to the leader. Built before the handler
  // context, which reads the store.
  const endedTasks = await endedTasksFor(launchLedgerPath());

  // One context, a handler per inbound surface. The relay leg and the local op
  // socket share the backend, the repo set and the audit sink, and differ only
  // in the origin they are tagged with — which is what keeps "every spawn path
  // audits through one formatter" true as surfaces are added.
  // Read late: session events start after the handler context, and a `pass-close` can only arrive once they run.
  const passClose: { arm?: NonNullable<HandlerContext["armPassClose"]> } = {};
  // And the leader's forwarded messages and receipts: the messaging that serves them starts with session events.
  // And the owner's replies (`owner-reply`), which place through the same messaging.
  const routedMessages: {
    current?: NonNullable<HandlerContext["messages"]> & {
      readonly deliverAsOwner: NonNullable<HandlerContext["ownerReply"]>;
    };
  } = {};
  // And the leader's `watch-event`: the watch table that places its notes starts with session events as well.
  const routedWatches: { current?: NonNullable<HandlerContext["watches"]> } = {};
  // And the session tags an app's `sessions` carries: the table that holds them starts with session events too.
  const sessionTags: {
    current?: NonNullable<HandlerContext["conversations"]> & {
      readonly label: NonNullable<HandlerContext["sessionTag"]>;
    };
  } = {};
  // And the session digest's held parts, from the same table and the session events' held `Stop` notes.
  const sessionDigestSource: { current?: SessionDigestSource } = {};
  // Read late for the same reason: a close can land before the session events start, and `start()` covers it.
  // A `now` landing before the wiring is replayed there, since `start()` asks without it.
  const drainAsk = createLateDrainAsk();
  // §12's time to empty, fed by the status loop's own sessions read below.
  const drainEmpty = createDrainEmptyWatch({ now });
  // §6's "Later": closed and empty, it leads only while no other nominee can. `client` is declared below; a change
  // can only come from a sessions read, which the status loop starts once the client has registered.
  const leadFallback = createLeadFallback({
    launching: () => endedTasks.launching,
    changed: (active, cl): void => {
      log.info(
        active
          ? `scheduler: closed and empty (cl=${cl}), registering as a fallback leader`
          : `scheduler: no longer closed at cl=${cl}, claiming the scheduler role plainly`,
      );
      void client.reRegister();
    },
  });
  // `status` is declared below: `set` runs only from a request, and those start once the relay does.
  // One set at a time: a second request reads `was` only once the first is durable (or rolled back), so the reply and the audit line match what the disk holds.
  let setting: Promise<unknown> = Promise.resolve();
  const setOpen = async (open: boolean, mode: CloseMode): ReturnType<MachineAvailability["set"]> => {
    const { next, outcome } = availabilityChange(state, open, mode, now());
    if (outcome === "unchanged") return { closed: closedOf(state), outcome };
    const previous = state.closed;
    state = next;
    try {
      await persistState();
    } catch (err) {
      // Only the close field: a concurrent rescan's repos stay.
      state = previous === undefined ? withoutClosed(state) : { ...state, closed: previous };
      throw err;
    }
    status.refresh();
    return { closed: closedOf(state), outcome };
  };
  const availability: MachineAvailability = {
    closed: () => closedOf(state),
    set: (open, mode) => {
      // After the write is durable, inside the serialized chain; an unchanged close still reaches the ask, so `now` applies to an already-draining machine.
      const run = setting.then(async () => {
        const result = await setOpen(open, mode);
        const d = drainingOf(state);
        if (!open && mode !== "soft" && d !== null) drainAsk.drain(d.cl, mode === "now");
        else if (open && result.outcome === "reopened") {
          drainAsk.reopened();
          // At once, not at the next sessions read (a refresh waits out the status floor).
          leadFallback.observe(null, 0);
        }
        return result;
      });
      setting = run.catch(() => {});
      return run;
    },
  };
  // Read late: the seat starts with the capabilities, after the handler context.
  const custodianSeat: {
    poke?: () => void;
    host?: () => CustodianHost;
    status?: (now: number) => CustodianStatus | null;
  } = {};
  // What the daemon itself knows of its seat, as the file view the shell reads: that file is stale once a failed
  // seat stopped writing it, and says nothing while the seat's checks still run.
  const liveSeatView = (): Promise<SeatView | null> => {
    const at = now();
    const host = custodianSeat.host?.() ?? "starting";
    if (host === "starting") return Promise.resolve(null);
    const view = host === "failed" ? null : (custodianSeat.status?.(at) ?? null);
    return Promise.resolve({
      s: view?.s ?? "failing",
      ...(view?.e === undefined ? {} : { e: view.e }),
      ...(view?.n === undefined ? {} : { n: view.n }),
      at,
      failed: host === "failed",
      version: source?.sha ?? "unknown",
    });
  };
  // The op's acts one at a time in this process. The shell's verbs are another process and are not serialised with
  // these: each write is one whole-file atomic rename of a file that holds only the pause, so the later owner act wins
  // (DESIGN.md, "The custodian's status and the machine card").
  let acting: Promise<unknown> = Promise.resolve();
  const custodian: CustodianControl = {
    act: (request, audit) => {
      const run = acting.then(async () => {
        const reply = await ownerAct(
          request,
          {
            now,
            configured: () => Promise.resolve(config.custodian !== undefined),
            seatView: liveSeatView,
            seatReady: () => (custodianSeat.host?.() ?? "starting") !== "starting",
            seatRecord: () => Promise.resolve(custodianSeatOf(state)),
            rounds: () => readRounds(custodianRoundsPath()),
          },
          audit,
        );
        // So the row follows within the status floor rather than at the seat's next minute.
        if (reply.ok) custodianSeat.poke?.();
        return reply;
      });
      acting = run.catch(() => {});
      return run;
    },
  };
  // Late-bound: a rescan replaces `exclaveScan`, and the Codex login changes as it signs in and out.
  const sessionAccount = sessionAccountOf(
    () => exclaveScan,
    () => codexAccount?.login() ?? null,
  );
  const sessionDigests = createSessionDigests({
    sessions: () => handlerCtx.backend.sessions(state.repos),
    repos: () => state.repos,
    sessionDigest: (pane) => sessionDigestSource.current?.sessionDigest(pane) ?? null,
    sweep: () => sessionDigestSource.current?.sweep() ?? Promise.resolve(),
    background: (pane, taskId) => sessionDigestSource.current?.background(pane, taskId),
    stackedOn: (taskId) => {
      const site = endedTasks.continuation(taskId);
      return "refused" in site ? undefined : site.stackedOn;
    },
  });
  // The owner's live view (docs/session-view.md D4): leases and the stream, memory only, fed by session events.
  const sessionViews = createSessionViews({
    livePane: async (pane) => (await handlerCtx.backend.sessions(state.repos)).some((entry) => entry.id === pane),
    sessionDigest: sessionDigests.read,
    send: (event) => client.sendViewEvent(event),
    now,
  });
  const handlerCtx: HandlerContext = {
    availability,
    // Only where this daemon runs a seat: elsewhere the op answers `unsupported`, never an act nothing reads.
    ...(custodianOn ? { custodian } : {}),
    armPassClose: (taskId) =>
      passClose.arm?.(taskId) ??
      Promise.resolve({ ok: false, code: "unsupported", message: "this daemon runs no session-event ingest" }),
    messages: {
      deliverRouted: (request) =>
        routedMessages.current?.deliverRouted(request) ??
        Promise.resolve({ ok: false, code: "unsupported", message: "this daemon runs no messaging" }),
      receipt: (request) =>
        routedMessages.current?.receipt(request) ??
        Promise.resolve({ ok: false, code: "unsupported", message: "this daemon runs no messaging" }),
    },
    watches: {
      onEvent: (request) =>
        routedWatches.current?.onEvent(request) ??
        Promise.resolve({ ok: false, code: "unsupported", message: "this daemon keeps no watches" }),
    },
    ownerReply: (request) =>
      routedMessages.current?.deliverAsOwner(request) ?? Promise.resolve({ ok: false, code: "unsupported" }),
    conversations: {
      sweep: () => sessionTags.current?.sweep() ?? Promise.resolve(),
      tagsFor: (pane) => sessionTags.current?.tagsFor(pane),
      process: (pane) => sessionTags.current?.process(pane) ?? null,
    },
    // Advertised from register on, so before the table starts it is a retryable failure (`internal_error`), not "unsupported".
    sessionTag: (pane, id, value) =>
      sessionTags.current?.label(pane, id, value) ?? Promise.reject(new Error("session events have not started")),
    backend: opts.backend ?? createBackend(config, { home }),
    getRepos: () => state.repos,
    accountOf: sessionAccount,
    rescan,
    auditSink: daemonSink,
    metrics: (request) => metrics.query(request),
    ...(usageStore === null ? {} : { usage: (request: UsageRequest) => usageStore.page(request.after) }),
    tasks: endedTasks,
    sessionDigest: sessionDigests.read,
    sessionView: sessionViews.request,
    attachments: taskAttachments({
      relayUrl: config.relayUrl,
      bearerToken: config.bearerToken,
      key,
      root: attachmentsRoot(),
    }),
    ...(opts.selfUpdate !== undefined && source !== null
      ? {
          updateAvailable: (notice: UpdateAvailable): void => {
            // The sha we already run is the wave stopping, not a nudge.
            if (notice.sha !== source.sha) updater?.check("announce");
          },
        }
      : {}),
  };

  // The status's `sg`, over the app's view of the status loop's own sessions read (the table late-bound, as above).
  const sessionGeneration = createSessionGeneration({
    seed: now(),
    view: (sessions) => appSessionView(handlerCtx.conversations, sessions, sessionAccount),
    prepare: async () => {
      await handlerCtx.conversations?.sweep();
    },
  });
  // The seat starts with the capabilities, after the loop it reports to: read late, like `drainAsk`.
  // Created before the client, whose every register samples at once; reads it late.
  const status = startStatusLoop(
    metrics,
    {
      config,
      registered: () => registered,
      sessions: watchedSessions(
        () => handlerCtx.backend.sessions(state.repos),
        () => closedOf(state),
        {
          observe: (cl, panes) => {
            drainEmpty.observe(cl, panes);
            leadFallback.observe(cl, panes);
          },
        },
      ),
      sessionGen: sessionGeneration.observe,
      now,
      httpFetch,
      draining: () => endedTasks.draining,
      closed: () => closedOf(state),
      drainAt: () => drainingOf(state)?.drainAt ?? null,
      custodian: () => custodianSeat.status?.(now()) ?? null,
      ...(authHealth === null ? {} : { auth: () => authHealth.view() }),
      ...(githubRate === null ? {} : { github: () => githubRate.view() }),
      ...(traitProbes === null ? {} : { traits: (scan) => traitProbes.statusLists(scan) }),
      ...(codexAccount === null ? {} : { logins: () => new Map([["codex", codexAccount.view()] as const]) }),
      ...(opts.probe === undefined ? {} : { probe: opts.probe }),
    },
    {
      intervalMs: opts.telemetryIntervalMs ?? STATUS_INTERVAL_MS,
      ...(opts.statusFloorMs === undefined ? {} : { floorMs: opts.statusFloorMs }),
      connected: () => client.connected,
      send: (snapshot, current) => client.sendStatus(snapshot, current),
      // Late-bound: the writer is built after the loop it reads.
      onSample: () => fleetQuota.sampled(),
    },
  );
  // So the leader stops routing here while launches are refused, rather than reserving into the gate for a TTL.
  const stopGateWatch = endedTasks.onGate(() => status.refresh());

  // Every daemon may be nominated; this is what runs if it is. Its app-role leg
  // is built per term over the key imported above, never the broker's.
  const leader = createLeader({
    selfDeviceId: state.deviceId,
    createRelay: (term, onEvent) =>
      appRelayClient(
        config,
        key,
        (line) => log.info(line),
        { term, onEvent, guard: schedulerGuard },
        FLEET_QUOTA_INTERVAL_MS,
      ),
    local: createLocalOps(handlerCtx, "leader"),
    // Late-bound: the client below is built after the leader it hands frames to.
    reply: (to, response) => client.reply(to, response),
    resign: () => void client.resign(),
    floor: await versionFloorFor(versionFloorPath()),
    // Production leads on the relay store, over this daemon's own socket (the
    // term fence is that socket); tests seed one store across terms instead.
    ...(opts.leader?.store !== undefined
      ? { store: opts.leader.store }
      : { storeLeg: { store: (frame) => client.store(frame) }, key }),
    ...(opts.leader?.tickIntervalMs === undefined ? {} : { tickIntervalMs: opts.leader.tickIntervalMs }),
    ...(opts.leader?.takeoverRetryMs === undefined ? {} : { takeoverRetryMs: opts.leader.takeoverRetryMs }),
    ...(opts.leader?.config === undefined ? {} : { config: opts.leader.config }),
    now,
    httpFetch,
    // The relay's own origin: a contact the push services can show, and no person's address.
    pushSubject: `https://${new URL(config.relayUrl).host}`,
    prStatus: {
      // The machine's own budget reading, never a second one: a limited poll's reset when no in-query one is ahead.
      ...(githubRate === null ? {} : { graphqlReset: () => graphqlResetOf(githubRate.view()) }),
      ...opts.leader?.prStatus,
    },
  });

  // Over this daemon's own socket, which `quota:` needs registered, not fenced.
  // Late-bound to the client like the leader; started once the client is.
  const fleetQuota = createFleetQuotaWriter({
    leg: { store: (frame) => client.store(frame) },
    key,
    deviceId: state.deviceId,
    observations: () => newestReadings(status.latest(), registered.scan, registered.exclaves.info, registered.logins),
    ready: () => client.registered,
    now,
    ...(opts.fleetQuota?.intervalMs === undefined ? {} : { intervalMs: opts.fleetQuota.intervalMs }),
  });

  const client = new RelayClient({
    url: config.relayUrl,
    bearerToken: config.bearerToken,
    identity,
    key,
    buildInfo,
    fallback: leadFallback.active,
    handle: createHandler(handlerCtx),
    onLead: (term) => leader.lead(term),
    onFollow: () => leader.follow("the relay moved the role elsewhere"),
    onScheduler: (env) => leader.deliver(env),
    onStoreChanged: (storeKey, version) => leader.onStoreChanged(storeKey, version),
    schedulerGuard,
    onRegister: (info): void => {
      registered = candidates.get(info) ?? registered;
      status.sampleNow();
      fleetQuota.registered();
    },
    onConnect: (): void => {
      void updateRuntime(true);
      announcedHere = false;
      if (announcePending && source !== null) {
        const notice: UpdateAvailable = { sha: source.sha, commitTs: source.commitTs };
        // Spent only once it is actually on the wire: a socket that dropped
        // during the seal would otherwise burn the single announce this
        // process ever makes, and no one would re-fire it.
        void client.broadcast("update-available", notice).then((sent) => {
          if (!sent) return;
          announcePending = false;
          announcedHere = true;
        });
      }
      // Every register, not just boot: the daemon survives sleep, and a woken
      // machine's redial is the only moment it can learn what it missed.
      updater?.check("register");
    },
    // On the wire is not delivered: the relay drops the announce along with a
    // register it refuses, so the redial that registers sends it again.
    onRefused: () => {
      if (announcedHere) announcePending = true;
    },
    onDisconnect: () => {
      void updateRuntime(false);
      // The term belongs to this socket: replies to the leader arrive on it, and
      // the relay re-nominates — under a new term — once the redial registers.
      leader.follow("the daemon's relay socket dropped");
    },
    ...(opts.pingIntervalMs !== undefined ? { pingIntervalMs: opts.pingIntervalMs } : {}),
    ...(opts.pongTimeoutMs !== undefined ? { pongTimeoutMs: opts.pongTimeoutMs } : {}),
    ...(opts.baseBackoffMs !== undefined ? { baseBackoffMs: opts.baseBackoffMs } : {}),
    ...(opts.maxBackoffMs !== undefined ? { maxBackoffMs: opts.maxBackoffMs } : {}),
  });

  if (opts.selfUpdate !== undefined && source !== null) {
    const su = opts.selfUpdate;
    updater = createUpdater({
      ...(su.root !== undefined ? { root: su.root } : {}),
      ...(su.debounceMs !== undefined ? { debounceMs: su.debounceMs } : {}),
      ...(su.effects !== undefined ? { effects: su.effects } : {}),
      sink: daemonSink,
      last: state.lastUpdate ?? null,
      // A restart would cut off a spawn mid-flight, which then settles `done` with no session.
      quiesce: async () => {
        await endedTasks.drain(UPDATE_DRAIN_MS);
        return () => endedTasks.reopen();
      },
      report: async (report) => {
        state = { ...state, lastUpdate: report };
        await persistState();
        // The register blob carries lastUpdate, so the app-visible record
        // refreshes without waiting for the next reconnect.
        await client.reRegister();
      },
    });
  }

  // Which key we came up with, so a half-rotated PSK reads as a mismatch in the
  // log instead of a silent stream of undecryptable frames. On a credential-
  // delivered machine nothing outside the unit can read the key, so this line is
  // the only place its fingerprint can come from.
  log.info(
    `seanced starting — device ${state.deviceId}, ${state.repos.length} cached repos, ` +
      `psk ${await pskFingerprint(resolved.psk)} (${resolved.source})`,
  );
  client.start();
  fleetQuota.start();
  // The first sample waits for no socket: history starts with the process.
  status.sampleNow();

  try {
    await handlerCtx.backend.start?.();
  } catch (err) {
    log.warn(`backend start failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const capabilities = startCapabilities({
    config,
    resolved,
    key,
    deviceId: state.deviceId,
    instance,
    client,
    leader,
    sessionViews,
    backend: handlerCtx.backend,
    endedTasks,
    repos: () => state.repos,
    exclaveScan: () => exclaveScan,
    authHealth,
    traitProbes,
    custodian: opts.custodian ?? null,
    quotaReadings: () => newestReadings(status.latest(), registered.scan, registered.exclaves.info),
    custodianSeat: () => custodianSeatOf(state),
    custodianSaved: async (record) => {
      state = { ...state, custodian: record };
      await persistState();
    },
    usageRefresh:
      opts.usageRefresh === undefined
        ? null
        : createUsageRefresh({
            // Read per startDaemon, so a config reload's new daemon takes a changed value.
            staleAfterMs: (config.quota ?? QUOTA_DEFAULTS).staleAfterMinutes * 60_000,
            ...opts.usageRefresh,
            scan: () => exclaveScan,
            home,
            expired: (id) => authHealth?.expired(id) ?? false,
            onRan: (id) => authHealth?.poke(id),
          }),
    rescan,
    lastReapAt: () => state.lastReapAt,
    reaped: async (at) => {
      state = { ...state, lastReapAt: at };
      await persistState();
    },
    stopped: () => stopped,
    closed: () => closedOf(state),
    draining: () => drainingOf(state),
    refreshStatus: () => status.refresh(),
    version: source?.sha ?? null,
    now,
    httpFetch,
    ...(opts.rescanIntervalMs === undefined ? {} : { rescanIntervalMs: opts.rescanIntervalMs }),
    ...(opts.reapCheckIntervalMs === undefined ? {} : { reapCheckIntervalMs: opts.reapCheckIntervalMs }),
    ...(opts.branchState === undefined ? {} : { branchState: opts.branchState }),
  });

  passClose.arm = capabilities.armPassClose;
  routedMessages.current = capabilities.messages;
  routedWatches.current = capabilities.watches;
  sessionTags.current = capabilities.conversations;
  sessionDigestSource.current = capabilities.sessionDigest;
  if (capabilities.custodianPoke !== undefined) custodianSeat.poke = capabilities.custodianPoke;
  if (capabilities.custodianHost !== undefined) custodianSeat.host = capabilities.custodianHost;
  custodianSeat.status = capabilities.custodianStatus;
  drainAsk.wire(capabilities.drainAsk, drainingOf(state)?.cl ?? null);
  // After the client and the status loop its changes reach: a probe answers in under a second.
  if (!stopped) codexAccount?.start();
  // Its first round waits out the start; every round reads only what grew since the last.
  const usageCollector =
    usageStore === null || stopped
      ? null
      : startUsageCollector({
          store: usageStore,
          home,
          stateDir: stateDir(),
          codexHome: codexAccount?.home ?? codexHome(opts.codex?.stateDir),
          codexAccount: () => codexAccount?.login().accountId ?? null,
          repos: () => state.repos,
          exclaveRoots: () => exclaveScan.exclaves.map((exclave) => exclave.root),
          ...(opts.usage?.intervalMs === undefined ? {} : { intervalMs: opts.usage.intervalMs }),
          ...(opts.usage?.startDelayMs === undefined ? {} : { startDelayMs: opts.usage.startDelayMs }),
        });
  // After session events, whose step a Codex session's states reach: the launch's sessions report there from now,
  // and the ones a previous daemon process left running are re-joined (DESIGN.md, Daemon, "Codex session events").
  const codexState = capabilities.codexState;
  if (!stopped && codexAccount !== null && codexState !== undefined) {
    const codexHomeReal = await realpath(codexAccount.home).catch(() => null);
    if (codexHomeReal !== null && !stopped) {
      codexSessions.configure({
        sink: { state: codexState, rateLimits: codexAccount.observe },
        home: codexHomeReal,
        launchSession: (taskId) => endedTasks.launchSession(taskId),
        // Messages into a session reach it as turns (DESIGN.md, "Session messages", "A Codex session").
        ...(capabilities.messages === undefined ? {} : { inbox: capabilities.messages.attachCodex }),
        paired: codexAccount.paired,
        viewers: sessionViews.viewers,
      });
      void codexSessions.reconnectAll().catch((err: unknown) => log.warn(`codex: reconnect failed (${String(err)})`));
    }
  }

  // After the relay leg, because the local surface is the optional one: it never
  // throws, and a machine that cannot bind it still serves every phone.
  const local = await startLocalSocket({ handle: createHandler(handlerCtx, "local"), ...capabilities.local });
  if (!stopped) capabilities.afterLocal();

  return {
    client,
    localSocket: local.path,
    stop: async (): Promise<void> => {
      stopped = true;
      stopGateWatch();
      status.stop();
      githubRate?.stop();
      codexAccount?.stop();
      // The connections only: each session runs on in its pane, for the next daemon process to re-join.
      codexSessions.stop();
      fleetQuota.stop();
      handlerCtx.backend.stop?.();
      capabilities.stop();
      sessionViews.stop();
      // Its leg, timer and loop go with the handle too, before the client it hears terms on.
      leader.stop();
      // Before the relay client, so a reload's stop→start sequence has the path
      // free by the time the incoming daemon binds it.
      local.stop();
      // Before the client: a check racing the swap must not report through a
      // stale `state` and clobber what the incoming daemon already saved.
      updater?.stop();
      client.stop();
      // Last, after every timer that writes: a tick still in flight fails its
      // write into the warn above rather than a closed-handle throw elsewhere.
      metrics.close();
      // Its round in flight finishes its slice first: the store closes under no write.
      await usageCollector?.stop();
      usageStore?.close();
      const runtime = updateRuntime(false);
      // A scan past its `stopped` check has its save queued already, and nothing queues one after
      // it but work begun before stop; drain until the chain stands still.
      const drain = async (): Promise<void> => {
        const tail = saving;
        await tail;
        if (tail !== saving) await drain();
      };
      await drain();
      // The custodian's seat released the tracker above, which wrote at once whatever was waiting out its delay.
      await paneActivitySettled();
      await adaptersSettled();
      // A restart's reload reads `watches.json`: this process's last writes land first.
      await watchesSettled();
      // After the adapters and watches, whose last acts can still change a subscription.
      await subscriptionsSettled();
      await runtime;
    },
    updater,
    leader,
  };
}
