import {
  CAPABILITIES,
  creatorTaskTags,
  displayLine,
  formatNotBefore,
  localTimeZone,
  nextSlot,
  refTags,
  repeatFromFlags,
  repeatText,
  resolveNotBefore,
  withAutonomy,
  type AmendDraft,
  type DrainStuck,
  type SessionsResponse,
} from "@seance/shared";
import { setAccountOpen, setMachineOpen, waitForDrain, type AvailabilityOutcome } from "./availability-client.ts";
import { appRelayClient, importAppKeys, LazyRelay } from "./app-relay.ts";
import { cliSink, traitRefusalAudit, type AuditSink } from "./audit.ts";
import {
  advertises,
  continueAuto,
  enqueueAuto,
  passAuto,
  amendAuto,
  pinAccountGateError,
  placementInputError,
  placementNeedsPinAccount,
  NOW_HINT,
  resolveOrigin,
  resolvePlacement,
  specError,
  startAuto,
  startGateError,
  startQueuedAuto,
  taskTagsGateError,
  codexGateError,
  repeatGateError,
  traitsGateError,
  requiresCheck,
  type AutoEnqueued,
  type AutoSpec,
  type PlacementInput,
  type PlacementNames,
} from "./auto.ts";
import type { ContinueCliArgs, PassCliArgs, SpawnCliArgs, StartCliArgs } from "./cli.ts";
import { BrokerError, type BrokerCallOpts } from "./broker-client.ts";
import { findAnswerText, findSession } from "./find-session.ts";
import { loadConfig, loadPsk, type Config } from "./config.ts";
import {
  brokerFailureText,
  brokerFleet,
  ownDeviceId,
  relayFleet,
  SCHEDULER_NEEDS_NEWER_DAEMON,
  type FleetConnection,
  type FleetLease,
} from "./fleet.ts";
import type { PskStore } from "./psk-store.ts";

// `seance spawn`: queue the spawn for the scheduler as an app-role
// client, as `seance mcp`'s `spawn_session` does — a sealed task `store-put` at
// `expect: 0`, so it queues with no leader up. A shell that can read the PSK
// dials the relay itself; one that cannot (a credential-delivered machine, where
// only the service sees the key) asks the daemon's broker, which seals and
// sends it. `seance spawn --now` stays relay-free.

export interface AutoFleetOpts {
  /** Tests point these at stores that cannot exist. */
  readonly stores?: readonly PskStore[];
  readonly connectTimeoutMs?: number;
  /** Where the broker's socket is, for a shell with no key; tests point it at a double. */
  readonly broker?: BrokerCallOpts;
  /** This machine's deviceId, for the broker's traits gate (`brokerFleet`); tests pin it rather than read state.json. */
  readonly self?: () => Promise<string | null>;
}

/**
 * The direct app-role fleet over this shell's own key, or the daemon's broker
 * when it has none. `keyless` says which, so a failure can start from the key
 * this shell could not read rather than from the broker's reason alone.
 */
export async function autoFleet(
  config: Config,
  opts: AutoFleetOpts = {},
): Promise<{ readonly fleet: FleetConnection; readonly keyless: boolean }> {
  const resolved = await loadPsk(config, opts.stores);
  if (resolved === null) return { fleet: brokerFleet(opts.broker, opts.self), keyless: true };
  const keys = await importAppKeys(resolved.psk);
  const relay = new LazyRelay({
    // The wire log is the client's per-frame chatter; the outcome line is this command's answer.
    create: () => appRelayClient(config, keys, () => {}),
    ...(opts.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: opts.connectTimeoutMs }),
  });
  return { fleet: relayFleet(relay), keyless: false };
}

const failed = (text: string): AutoEnqueued => ({ ok: false, text });

const CLI_PLACEMENT_NAMES: PlacementNames = { machine: "--machine", account: "--account", avoid: "--not" };

/** The word `--machine` and `--not` take for this machine, resolved to its deviceId. */
const HERE = "here";

/**
 * `here` as this machine's deviceId — the registry's own key for it, so a name
 * another machine shares cannot misdirect it. Any other ref passes as given.
 */
async function hereResolved(
  args: SpawnCliArgs,
  self: () => Promise<string | null>,
): Promise<{ readonly input: PlacementInput } | { readonly error: string }> {
  const refs = [args.machine, ...(args.not ?? [])];
  if (!refs.some((ref) => ref?.toLowerCase() === HERE)) {
    return { input: { machine: args.machine, account: args.account, avoid: args.not } };
  }
  const deviceId = await self();
  if (deviceId === null) {
    return {
      error: "`here` names this machine, which has no seanced state yet — start the daemon once, or give its name",
    };
  }
  const swap = (ref: string): string => (ref.toLowerCase() === HERE ? deviceId : ref);
  return {
    input: {
      machine: args.machine === undefined ? undefined : swap(args.machine),
      account: args.account,
      avoid: args.not?.map(swap),
    },
  };
}

export interface SpawnAutoOpts {
  /** What `here` resolves to; tests stand in for the state file. */
  readonly self?: () => Promise<string | null>;
  /** This shell read no key, so the fleet is the daemon's broker (`autoFleet`). */
  readonly keyless?: boolean;
  /** `--start`'s reads while it waits for the task to be ready; tests shorten them. */
  readonly startPolls?: { readonly pollMs?: number; readonly polls?: number };
}

/**
 * The broker is this shell's only way to the relay when it read no key, so its
 * failure is the end of the road for the queued spawn: say that first, then
 * why. `--now` needs none of key, relay or daemon, so it closes every case.
 */
function keylessNotQueued(why: string): string {
  return `spawn: not queued — this shell could not read the PSK, so the daemon's broker was the only way to the scheduler, and it failed: ${why}. ${NOW_HINT}`;
}

/** `--at` / `--in` as `resolveNotBefore` takes them: only the ones given. */
function withTime(args: { readonly at?: string; readonly in?: string }): { at?: string; in?: string } {
  return { ...(args.at === undefined ? {} : { at: args.at }), ...(args.in === undefined ? {} : { in: args.in }) };
}

/**
 * The spec from the CLI's flags — repo, mode, title, prompt, the fields both
 * forms share — resolved to the origin the scheduler keys repos by, and the
 * placement flags to the ids the spec stores.
 */
export async function spawnAuto(
  args: SpawnCliArgs,
  fleet: FleetConnection,
  audit: AuditSink,
  opts: SpawnAutoOpts = {},
): Promise<AutoEnqueued> {
  const now = Date.now();
  const deferred = args.at === undefined && args.in === undefined ? null : resolveNotBefore(withTime(args), now);
  if (deferred !== null && !deferred.ok) return failed(`spawn refused: ${deferred.error}`);
  const repeated =
    args.repeat === undefined ? null : repeatFromFlags(args.repeat, deferred?.at ?? now, localTimeZone(), now);
  if (repeated !== null && !repeated.ok) return failed(`spawn refused: ${repeated.error}`);
  const repeat = repeated?.repeat;
  // The broker takes no repeat (B4): say so here, not after the round trip it would refuse.
  if (repeat !== undefined && opts.keyless === true) {
    return failed("spawn refused: a repeating task needs this shell to read the PSK — the daemon's broker queues none");
  }
  // `--every` with no `--at` runs first now; every other schedule's first run is its first slot from then on.
  const firstRun =
    repeat === undefined || (args.repeat?.every !== undefined && deferred === null)
      ? deferred?.at
      : (nextSlot(repeat, (deferred?.at ?? now) - 1) ?? undefined);
  const written = args.ref === undefined ? null : creatorTaskTags(refTags(args.ref, args.refUrl));
  if (written?.ok === false) {
    return failed("spawn refused: --ref must be source:id (e.g. linear:ENG-123) and --ref-url an https: URL");
  }
  const refFields: Pick<AutoSpec, "tags"> =
    written?.ok === true && Object.keys(written.tags).length > 0 ? { tags: written.tags } : {};
  const fields: AutoSpec = {
    repo: args.repo,
    mode: args.here ? "here" : "worktree",
    ...(args.title === undefined ? {} : { title: args.title }),
    ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
    ...(args.autonomy === undefined ? {} : { autonomy: args.autonomy }),
    ...(args.agent === undefined ? {} : { agent: args.agent }),
    ...(args.requires === undefined ? {} : { requires: args.requires }),
    ...refFields,
    ...(firstRun === undefined ? {} : { notBefore: firstRun }),
    ...(repeat === undefined ? {} : { repeat }),
  };
  // `steer` is sealed with `plan: true`, for a leader that drops `autonomy`. Never null: the CLI takes no `plan`.
  const spec = withAutonomy(fields) ?? fields;
  // Refused before the relay is dialled: no round trip to learn the prompt is too long.
  const invalid = specError(spec, "cli");
  if (invalid !== null) return failed(`spawn refused: ${invalid}`);
  const placement = await hereResolved(args, opts.self ?? ownDeviceId);
  if ("error" in placement) return failed(`spawn refused: ${placement.error}`);
  const placementInvalid = placementInputError(placement.input, CLI_PLACEMENT_NAMES);
  if (placementInvalid !== null) return failed(`spawn refused: ${placementInvalid}`);
  let lease: FleetLease;
  try {
    lease = await fleet.open();
  } catch (err) {
    const why = err instanceof BrokerError ? brokerFailureText(err) : err instanceof Error ? err.message : String(err);
    return failed(opts.keyless === true ? keylessNotQueued(why) : `spawn: not queued — ${why}. ${NOW_HINT}`);
  }
  try {
    if (lease.scheduler === null) return failed(`spawn unavailable: ${SCHEDULER_NEEDS_NEWER_DAEMON}. ${NOW_HINT}`);
    const leg = { machines: lease.machines, scheduler: lease.scheduler };
    // Before the create: a start that cannot be sent should not leave a task queued behind it.
    const startGate = args.start === true ? startGateError(leg) : null;
    if (startGate !== null) return failed(`spawn refused: --start: ${startGate}`);
    // Before any account listing: a leader that cannot route on them never gets the fields.
    if (placementNeedsPinAccount(placement.input)) {
      const gate = pinAccountGateError(leg, "--account / --not");
      if (gate !== null) return failed(gate);
    }
    const traitsGate = args.requires === undefined ? null : traitsGateError(leg, "--requires");
    if (traitsGate !== null) return failed(traitsGate);
    const tagsGate = spec.tags === undefined ? null : taskTagsGateError(leg, "spawn", "--ref");
    if (tagsGate !== null) return failed(tagsGate);
    const codexGate = spec.agent === undefined ? null : codexGateError(leg, "spawn", "--agent", spec);
    if (codexGate !== null) return failed(codexGate);
    const repeatGate = repeat === undefined ? null : repeatGateError(leg, "spawn", "--every/--daily/--rrule/--cron");
    if (repeatGate !== null) return failed(repeatGate);
    const placed = await resolvePlacement(leg.machines, leg.scheduler.accounts, placement.input, CLI_PLACEMENT_NAMES);
    if ("error" in placed) return failed(`spawn refused: ${placed.error}`);
    const resolved = resolveOrigin(placed.machines, args.repo, placed.scope);
    if ("error" in resolved) return failed(`spawn refused: ${resolved.error}`);
    const resolvedSpec: AutoSpec = { ...spec, repo: resolved.origin, ...placed.fields };
    const longOrigin = specError(resolvedSpec, "cli");
    if (longOrigin !== null) return failed(`spawn refused: ${longOrigin}`);
    const refused = args.requires === undefined ? null : requiresCheck(resolvedSpec, leg.machines);
    if (refused !== null) {
      await traitRefusalAudit(audit, "cli")(refused.kind, args.requires?.length ?? 0, refused.count, refused.split);
      return failed(`spawn refused: --requires: ${refused.text}`);
    }
    const id = crypto.randomUUID();
    const enqueued = await enqueueAuto(lease.scheduler, resolvedSpec, audit, "cli", id);
    if (!enqueued.ok) return enqueued;
    const started = args.start === true ? (await startQueuedAuto(leg, id, "cli", opts.startPolls)).text : null;
    const schedule =
      repeat === undefined
        ? null
        : `repeats ${repeatText(repeat)}; first run ${firstRun === undefined ? "now" : formatNotBefore(firstRun, repeat.timeZone, { withOffset: true })}`;
    return {
      ...enqueued,
      text: [enqueued.text, schedule, placed.echo, started].filter((line) => line !== null).join("\n"),
    };
  } finally {
    lease.release();
  }
}

/**
 * `seance continue`: the same gates and enqueue as MCP's `continue_task` (`continueAuto`), under
 * this shell's own origin. A continuation is a scheduler task or nothing, so there is no `--now`.
 */
export async function continueTaskAuto(
  args: ContinueCliArgs,
  fleet: FleetConnection,
  audit: AuditSink,
  opts: { readonly keyless?: boolean } = {},
): Promise<AutoEnqueued> {
  const deferred = args.at === undefined && args.in === undefined ? null : resolveNotBefore(withTime(args), Date.now());
  if (deferred !== null && !deferred.ok) return failed(`continue refused: ${deferred.error}`);
  let lease: FleetLease;
  try {
    lease = await fleet.open();
  } catch (err) {
    const why = err instanceof BrokerError ? brokerFailureText(err) : err instanceof Error ? err.message : String(err);
    return failed(
      opts.keyless === true
        ? `continue: not queued — this shell could not read the PSK, so the daemon's broker was the only way to the scheduler, and it failed: ${why}`
        : `continue: not queued — ${why}`,
    );
  }
  try {
    if (lease.scheduler === null) return failed(`continue unavailable: ${SCHEDULER_NEEDS_NEWER_DAEMON}`);
    return await continueAuto(
      {
        machines: lease.machines,
        scheduler: lease.scheduler,
        sessions: (deviceId) => lease.request<SessionsResponse>(deviceId, "sessions", {}),
      },
      args.taskId,
      args.prompt,
      audit,
      "cli",
      deferred === null ? undefined : deferred.at,
    );
  } finally {
    lease.release();
  }
}

/** `seance start`: MCP's `start_task` (`startAuto`) from this shell, through its key or the daemon's broker. */
export async function startTaskAuto(
  args: StartCliArgs,
  fleet: FleetConnection,
  opts: { readonly keyless?: boolean } = {},
): Promise<AutoEnqueued> {
  let lease: FleetLease;
  try {
    lease = await fleet.open();
  } catch (err) {
    const why = err instanceof BrokerError ? brokerFailureText(err) : err instanceof Error ? err.message : String(err);
    return failed(
      opts.keyless === true
        ? `start: not sent — this shell could not read the PSK, so the daemon's broker was the only way to the scheduler, and it failed: ${why}`
        : `start: not sent — ${why}`,
    );
  }
  try {
    if (lease.scheduler === null) return failed(`start unavailable: ${SCHEDULER_NEEDS_NEWER_DAEMON}`);
    return await startAuto({ machines: lease.machines, scheduler: lease.scheduler }, args.taskId, "cli");
  } finally {
    lease.release();
  }
}

/** `seance pass`: MCP's `pass_task` (`passAuto`) from this shell, through its key or the daemon's broker. */
export async function passTaskAuto(
  args: PassCliArgs,
  fleet: FleetConnection,
  opts: { readonly keyless?: boolean } = {},
): Promise<AutoEnqueued> {
  let lease: FleetLease;
  try {
    lease = await fleet.open();
  } catch (err) {
    const why = err instanceof BrokerError ? brokerFailureText(err) : err instanceof Error ? err.message : String(err);
    return failed(
      opts.keyless === true
        ? `pass: not sent — this shell could not read the PSK, so the daemon's broker was the only way to the scheduler, and it failed: ${why}`
        : `pass: not sent — ${why}`,
    );
  }
  try {
    if (lease.scheduler === null) return failed(`pass unavailable: ${SCHEDULER_NEEDS_NEWER_DAEMON}`);
    return await passAuto({ machines: lease.machines, scheduler: lease.scheduler }, args.taskId, "cli");
  } finally {
    lease.release();
  }
}

/** `seance amend`: MCP's `amend_task` (`amendAuto`) from this shell, through its key or the daemon's broker. */
export async function amendTaskAuto(
  draft: AmendDraft,
  fleet: FleetConnection,
  opts: { readonly keyless?: boolean } = {},
): Promise<AutoEnqueued> {
  let lease: FleetLease;
  try {
    lease = await fleet.open();
  } catch (err) {
    const why = err instanceof BrokerError ? brokerFailureText(err) : err instanceof Error ? err.message : String(err);
    return failed(
      opts.keyless === true
        ? `amend: not sent — this shell could not read the PSK, so the daemon's broker was the only way to the scheduler, and it failed: ${why}`
        : `amend: not sent — ${why}`,
    );
  }
  try {
    if (lease.scheduler === null) return failed(`amend unavailable: ${SCHEDULER_NEEDS_NEWER_DAEMON}`);
    return await amendAuto({ machines: lease.machines, scheduler: lease.scheduler }, draft, "cli");
  } finally {
    lease.release();
  }
}

export async function cmdAmendAuto(draft: AmendDraft): Promise<void> {
  const config = await loadConfig();
  const built = await autoFleet(config);
  const outcome = await amendTaskAuto(draft, built.fleet, { keyless: built.keyless }).finally(() => built.fleet.stop());
  if (!outcome.ok) {
    console.error(outcome.text);
    process.exit(1);
  }
  console.log(outcome.text);
  process.exit(0);
}

/** `seance close` / `seance open`: always through the relay as app-role (`setMachineOpen`), so a keyless machine refuses. */
export async function availabilityViaFleet(
  machine: string | null,
  open: boolean,
  now: boolean,
  fleet: FleetConnection,
  self: () => Promise<string | null> = ownDeviceId,
  wait = false,
  drain = false,
): Promise<AvailabilityOutcome> {
  const verb = open ? "open" : "close";
  let lease: FleetLease;
  try {
    lease = await fleet.open();
  } catch (err) {
    const why = err instanceof BrokerError ? brokerFailureText(err) : err instanceof Error ? err.message : String(err);
    return failed(`${verb}: not sent — ${why}`);
  }
  try {
    // Before anything is sent, so a command that cannot wait never closes the machine.
    if (
      wait &&
      lease.scheduler !== null &&
      !advertises(lease.machines, lease.scheduler.availability(), CAPABILITIES.drainPass)
    ) {
      return failed(NO_WAIT_TEXT);
    }
    if (wait && lease.scheduler === null) return failed(NO_WAIT_TEXT);
    return await setMachineOpen({
      ref: machine,
      selfId: machine === null ? await self() : null,
      open,
      now,
      drain,
      lease,
    });
  } finally {
    lease.release();
  }
}

/** `seance close|open --account`: over the relay as app-role (`setAccountOpen`), so a keyless machine refuses. */
export async function accountAvailabilityViaFleet(
  account: string,
  open: boolean,
  fleet: FleetConnection,
): Promise<AutoEnqueued> {
  let lease: FleetLease;
  try {
    lease = await fleet.open();
  } catch (err) {
    const why = err instanceof BrokerError ? brokerFailureText(err) : err instanceof Error ? err.message : String(err);
    return failed(`${open ? "open" : "close"}: not sent — ${why}`);
  }
  try {
    return await setAccountOpen({ ref: account, open, lease });
  } finally {
    lease.release();
  }
}

export async function cmdAccountAvailabilityAuto(account: string, open: boolean): Promise<void> {
  const config = await loadConfig();
  const built = await autoFleet(config);
  const outcome = await accountAvailabilityViaFleet(account, open, built.fleet).finally(() => built.fleet.stop());
  (outcome.ok ? console.log : console.error)(outcome.text);
  process.exit(outcome.ok ? 0 : 1);
}

const NO_WAIT_TEXT =
  "not closed — --wait needs the scheduler's leader to drain closed machines; update seanced on the leader's machine";

export async function cmdAvailabilityAuto(
  machine: string | null,
  open: boolean,
  now: boolean,
  wait: boolean,
  drain: boolean,
): Promise<void> {
  const config = await loadConfig();
  const built = await autoFleet(config);
  const outcome = await availabilityViaFleet(machine, open, now, built.fleet, undefined, wait, drain).catch(
    (err: unknown) => {
      built.fleet.stop();
      throw err;
    },
  );
  if (!outcome.ok) {
    built.fleet.stop();
    console.error(outcome.text);
    process.exit(1);
  }
  console.log(outcome.text);
  if (!wait || outcome.closed === undefined) {
    built.fleet.stop();
    process.exit(0);
  }
  const drained = await waitForDrain({
    fleet: built.fleet,
    deviceId: outcome.closed.deviceId,
    closedAt: outcome.closed.at,
    draining: outcome.closed.draining,
    print: (line) => console.log(line),
    label: drainStuckLabel,
  }).finally(() => built.fleet.stop());
  (drained.code === 0 ? console.log : console.error)(drained.text);
  process.exit(drained.code);
}

/**
 * What a `--wait` line names an item by: a task by its id, an untasked session by its window. Never `displayName`:
 * any process holding the app keys can run `seance close --wait`, a session included, so the CLI keeps to what
 * `get_sessions` gives an agent and never prints `owner.label` or the session-chosen `self.name` (DESIGN.md, "The
 * join and the name"). JSON-quoted, so a quote or an empty name stays unambiguous.
 */
export function drainStuckLabel(stuck: DrainStuck): string {
  if (stuck.session === undefined) return stuck.taskId ?? "-";
  return `window ${JSON.stringify(displayLine(stuck.session.window))}`;
}

/** `seance find`: the lookup over the same fleet `seance pass` opens. */
export async function findAuto(
  link: string,
  fleet: FleetConnection,
  opts: { readonly keyless?: boolean } = {},
): Promise<AutoEnqueued> {
  let lease: FleetLease;
  try {
    lease = await fleet.open();
  } catch (err) {
    const why = err instanceof BrokerError ? brokerFailureText(err) : err instanceof Error ? err.message : String(err);
    return failed(
      opts.keyless === true
        ? `find: could not search — this shell could not read the PSK, so the daemon's broker was the only way to the fleet, and it failed: ${why}`
        : `find: could not search — ${why}`,
    );
  }
  try {
    const outcome = await findSession(lease, link, "cli");
    return outcome.ok ? { ok: true, text: findAnswerText(outcome.answer, "cli") } : failed(outcome.text);
  } finally {
    lease.release();
  }
}

export async function cmdFindAuto(link: string): Promise<void> {
  const config = await loadConfig();
  const built = await autoFleet(config);
  const outcome = await findAuto(link, built.fleet, { keyless: built.keyless }).finally(() => built.fleet.stop());
  if (!outcome.ok) {
    console.error(outcome.text);
    process.exit(1);
  }
  console.log(outcome.text);
  process.exit(0);
}

export async function cmdPassAuto(args: PassCliArgs): Promise<void> {
  const config = await loadConfig();
  const built = await autoFleet(config);
  const outcome = await passTaskAuto(args, built.fleet, { keyless: built.keyless }).finally(() => built.fleet.stop());
  if (!outcome.ok) {
    console.error(outcome.text);
    process.exit(1);
  }
  console.log(outcome.text);
  process.exit(0);
}

export async function cmdStartAuto(args: StartCliArgs): Promise<void> {
  const config = await loadConfig();
  const built = await autoFleet(config);
  const outcome = await startTaskAuto(args, built.fleet, { keyless: built.keyless }).finally(() => built.fleet.stop());
  if (!outcome.ok) {
    console.error(outcome.text);
    process.exit(1);
  }
  console.log(outcome.text);
  process.exit(0);
}

export async function cmdContinueAuto(args: ContinueCliArgs): Promise<void> {
  const config = await loadConfig();
  const built = await autoFleet(config);
  const outcome = await continueTaskAuto(args, built.fleet, cliSink, { keyless: built.keyless }).finally(() =>
    built.fleet.stop(),
  );
  if (!outcome.ok) {
    console.error(outcome.text);
    process.exit(1);
  }
  console.log(outcome.text);
  process.exit(0);
}

export async function cmdSpawnAuto(args: SpawnCliArgs): Promise<void> {
  const config = await loadConfig();
  const built = await autoFleet(config);
  const outcome = await spawnAuto(args, built.fleet, cliSink, { keyless: built.keyless }).finally(() =>
    built.fleet.stop(),
  );
  if (!outcome.ok) {
    console.error(outcome.text);
    process.exit(1);
  }
  console.log(outcome.text);
  // As `seance mcp` exits explicitly: a socket stuck closing must not hold the shell.
  process.exit(0);
}
