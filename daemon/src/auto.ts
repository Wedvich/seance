import {
  AMEND_CLIENT_REFUSALS,
  amendedFields,
  repeatSurfaceAllowed,
  repeatText,
  parseAmendDraft,
  type AmendDraft,
  CAPABILITIES,
  codexNeedsCheckpointLeader,
  isCodexFamily,
  codexNeedsMaxLeader,
  codexNeedsSteerLeader,
  codexRefusalText,
  codexSpecRefusal,
  withAutonomy,
  offeredSpec,
  continueOffer,
  failureReasonText,
  formatNotBefore,
  httpsUrl,
  isTaskId,
  isTransportError,
  passOffer,
  parseTaskSpec,
  parseTaskTags,
  TASK_TAG_BUDGET,
  queuedTask,
  RequestFailure,
  QUEUE_MAX_TASKS,
  schedulerErrorText,
  schedulerRefusal,
  storeErrorText,
  TRAIT_NAME_PATTERN,
  unknownTraits,
  unknownTraitsText,
  unreachableTraits,
  unreachableTraitsText,
  TASK_PHASES,
  TASK_REQUEST_LIMITS,
  TASK_SPEC_LIMITS,
  type AccountRecord,
  type Capability,
  type Machine,
  type SchedulerAvailability,
  type SpawnClient,
  type ErrorResponse,
  type ListedSessions,
  type SessionsResponse,
  type Task,
  type TaskRequest,
  type TaskSpec,
  lastHeardAt,
} from "@seance/shared";
import { enqueueAudit, type AuditSink, type EnqueueSurface, type TraitRefusalKind } from "./audit.ts";
import { DaemonFault, type SchedulerLeg } from "./fleet.ts";
import { originQuery } from "./scan.ts";
import { queueWithTask } from "./queue-read.ts";

/**
 * Enqueuing on `auto` as an app-role client does it — which origin a repo
 * names, whether a request fits the scheduler's bounds, and the create itself
 * — apart from the MCP SDK and zod, so another client (the CLI's spawn, Raycast)
 * can reuse it. `mcp.ts` wraps the answers as tool results.
 */

/** How an enqueue ended, as a line for whoever asked: `ok` false is an error for them to see. */
export interface AutoEnqueued {
  readonly ok: boolean;
  readonly text: string;
}

const done = (text: string): AutoEnqueued => ({ ok: true, text });
const failed = (text: string): AutoEnqueued => ({ ok: false, text });

/**
 * `auto`'s `repo` as the scheduler keys it, `RepoEntry.origin`. Callers hold
 * clone names from `list_machines`, so either is accepted: an origin in any
 * form `originQuery` keys (a pasted URL, mixed case), or a clone name —
 * matched exactly, since it is a directory name — whose clones all share one
 * origin. Failing any exact name, a bare basename matches the `parent/base`
 * form the scan gives colliding clones: a machine with a clone per exclave
 * lists only `acme/backend`, while an agent reads the basename
 * off an origin or a path. Clone names are machine-local, so two unrelated
 * repos can share one — picking between them would run the task in the wrong
 * repo, so that is an error naming each. A pinned task passes only the pin's
 * machines and clones (`scope` names them), so a name is read as the pinned
 * machine lists it.
 */
export function resolveOrigin(
  machines: readonly Machine[],
  repo: string,
  scope = "the fleet",
): { readonly origin: string } | { readonly error: string } {
  const origins = new Set<string>();
  /** origin → the machines whose clone of it is named `repo` */
  const named = new Map<string, string[]>();
  /** origin → the machines whose clone of it is named `<parent>/repo` */
  const based = new Map<string, string[]>();
  /** Machines whose clone named `repo` (or `<parent>/repo`) reports no origin: an older daemon the scheduler cannot route to. */
  const unkeyed: string[] = [];
  const note = (into: Map<string, string[]>, origin: string, on: string): void => {
    const list = into.get(origin) ?? [];
    if (!list.includes(on)) list.push(on);
    into.set(origin, list);
  };
  for (const machine of machines) {
    for (const entry of machine.repos) {
      const exact = entry.name === repo;
      const base = !exact && entry.name.endsWith(`/${repo}`);
      if (entry.origin === undefined) {
        if (exact || base) unkeyed.push(machine.name);
        continue;
      }
      origins.add(entry.origin);
      if (exact) note(named, entry.origin, machine.name);
      if (base) note(based, entry.origin, machine.name);
    }
  }
  const key = originQuery(repo).find((candidate) => origins.has(candidate));
  if (key !== undefined) return { origin: key };
  const matched = named.size > 0 ? named : based;
  const [only, ...rest] = matched.keys();
  if (only !== undefined && rest.length === 0) return { origin: only };
  if (only !== undefined) {
    const each = [...matched].map(([origin, on]) => `${origin} (on ${on.join(", ")})`).join("; ");
    return { error: `"${repo}" names clones of more than one repo — pass the origin instead: ${each}` };
  }
  const known = [...origins].toSorted().join(", ");
  const stale =
    unkeyed.length === 0
      ? ""
      : ` (${unkeyed.join(", ")} has a clone by that name, but its daemon reports no origin, so the scheduler cannot route to it)`;
  return {
    error: `no repo "${repo}" for ${scope}${stale} — known origins: ${known === "" ? "(none reported)" : known}`,
  };
}

/** The way past the prompt bound other than shortening: a direct spawn is not bound by the scheduler's. MCP has none. */
const PROMPT_BOUND_ESCAPE: Readonly<Record<EnqueueSurface, string | null>> = {
  mcp: null,
  cli: "pass --now to spawn here directly",
};

/**
 * Past a bound `createTask` refuses the enqueue locally as a bare
 * `invalid_request`, before any store write — so it is refused here, naming
 * the bound, as the PWA does.
 */
function overBound(
  field: keyof typeof TASK_REQUEST_LIMITS,
  value: string | undefined,
  surface: EnqueueSurface,
): string | null {
  const limit = TASK_REQUEST_LIMITS[field];
  if (value === undefined || value.length <= limit) return null;
  const escape = PROMPT_BOUND_ESCAPE[surface];
  const fix =
    field === "prompt"
      ? ` — shorten it (the session can gather the rest with tools)${escape === null ? "" : `, or ${escape}`}`
      : "";
  return `the ${field} is ${value.length} characters; a queued spawn takes at most ${limit}${fix}`;
}

/** What an `auto` enqueue may carry beyond a request: the authoring fields (M4), a pin and avoid, never lineage or base. */
export type AutoSpec = TaskRequest &
  Pick<
    TaskSpec,
    "deps" | "batch" | "until" | "linear" | "pin" | "avoid" | "continues" | "requires" | "notBefore" | "tags" | "repeat"
  >;

/**
 * `machine` is the human name from the target's config, resolved against the
 * live registry; a deviceId is accepted as the exact-match escape hatch for
 * names that collide. Misses come back with the candidates, because the model
 * on the other end of this tool can correct itself from a good error.
 */
export function resolveMachine(
  machines: readonly Machine[],
  ref: string,
): { readonly machine: Machine } | { readonly error: string } {
  const byId = machines.find((machine) => machine.deviceId === ref);
  if (byId !== undefined) return { machine: byId };
  const named = machines.filter((machine) => machine.name.toLowerCase() === ref.toLowerCase());
  const [only] = named;
  if (named.length === 1 && only !== undefined) return { machine: only };
  if (named.length > 1) {
    const ids = named.map((machine) => `${machine.name} (${machine.deviceId})`).join(", ");
    return { error: `"${ref}" names more than one machine — use a deviceId: ${ids}` };
  }
  const known = machines.map((machine) => machine.name).join(", ");
  return { error: `no machine named "${ref}" — known machines: ${known === "" ? "(none registered)" : known}` };
}

/**
 * Where an `auto` task may run, as a person names it: a machine by name or
 * deviceId, an account by alias, email or accountId, machines to avoid by name
 * or deviceId. Each surface spells the fields its own way (`fieldNames`).
 */
export interface PlacementInput {
  readonly machine?: string | undefined;
  readonly account?: string | undefined;
  readonly avoid?: readonly string[] | undefined;
}

/** How a surface names each restriction in its refusals: MCP's fields, the CLI's flags. */
export interface PlacementNames {
  readonly machine: string;
  readonly account: string;
  readonly avoid: string;
}

export const MCP_PLACEMENT_NAMES: PlacementNames = { machine: "pin.machine", account: "pin.account", avoid: "avoid" };

/** What the input needs before the fleet is known, refused before anything dials the relay. */
export function placementInputError(input: PlacementInput, names: PlacementNames = MCP_PLACEMENT_NAMES): string | null {
  if (input.machine === "") return `${names.machine} is empty`;
  if (input.machine !== undefined && input.machine.length > TASK_SPEC_LIMITS.placement) {
    return `${names.machine} is ${input.machine.length} characters; at most ${TASK_SPEC_LIMITS.placement}`;
  }
  if (input.account?.trim() === "") return `${names.account} is empty`;
  const avoid = input.avoid ?? [];
  if (avoid.some((ref) => ref === "")) return `${names.avoid} names an empty machine`;
  if (new Set(avoid).size > TASK_SPEC_LIMITS.avoid) {
    return `${names.avoid} names ${new Set(avoid).size} machines; a task avoids at most ${TASK_SPEC_LIMITS.avoid}`;
  }
  return null;
}

/** Whether the input needs a leader that routes on `pin.account` and `avoid` (`CAPABILITIES.pinAccount`). */
export function placementNeedsPinAccount(input: PlacementInput): boolean {
  return input.account !== undefined || (input.avoid ?? []).length > 0;
}

/** The account an input resolved to, with what it was matched by for the answer. */
interface AccountMatch {
  readonly accountId: string;
}

/** Each account a registry entry reports signed in, with where and every email a machine reports for it. */
interface SignedIn {
  readonly places: string[];
  readonly emails: Set<string>;
}

function signedInAccounts(machines: readonly Machine[]): ReadonlyMap<string, SignedIn> {
  const accounts = new Map<string, SignedIn>();
  for (const machine of machines) {
    for (const exclave of machine.exclaves ?? []) {
      if (exclave.accountId === null) continue;
      const held = accounts.get(exclave.accountId) ?? { places: [], emails: new Set<string>() };
      held.places.push(`${machine.name}/${exclave.id}`);
      if (exclave.email) held.emails.add(exclave.email);
      accounts.set(exclave.accountId, held);
    }
  }
  return accounts;
}

/**
 * One account as a refusal lists it: the full accountId — two orgs can hold
 * the same person, so the email and the account half alone may read alike —
 * its alias and email where known, and where it is signed in.
 */
function describeAccount(
  accountId: string,
  signedIn: ReadonlyMap<string, SignedIn>,
  records: readonly AccountRecord[] | null,
): string {
  const alias = records?.find((r) => r.accountId === accountId)?.alias ?? null;
  const held = signedIn.get(accountId);
  const named = [alias === null ? null : `alias "${alias}"`, ...(held?.emails ?? [])];
  const where = held === undefined ? "signed in nowhere" : `on ${held.places.join(", ")}`;
  return `${accountId} (${[...named, where].join(", ")})`;
}

/**
 * An account by its `accountId`, then email (what the registry's exclaves
 * report), then alias (account records), each case-blind. Alias last: it is
 * free text from a record the relay may serve stale, so it must never take a
 * string that names another account by id or email. Only an account some sealed
 * registry entry reports signed in can match: an alias record names any id a
 * PSK holder wrote, and the relay may serve a stale one, so the registry is the
 * authority on which accounts exist. `records` null is a listing that failed:
 * aliases are unavailable, an email or id still resolves. Only the accountId
 * leaves here; the email is for the person reading the answer.
 */
export function resolveAccount(
  machines: readonly Machine[],
  records: readonly AccountRecord[] | null,
  input: string,
  name = "pin.account",
): AccountMatch | { readonly error: string } {
  const signedIn = signedInAccounts(machines);
  const wanted = input.trim().toLowerCase();
  const pick = (ids: readonly string[], by: string): AccountMatch | { readonly error: string } | null => {
    const distinct = [...new Set(ids)];
    const [only] = distinct;
    if (only === undefined) return null;
    if (distinct.length > 1) {
      const each = distinct.map((id) => describeAccount(id, signedIn, records)).join("; ");
      return { error: `${name}: "${input}" is the ${by} of more than one account — give its id: ${each}` };
    }
    if (!signedIn.has(only)) {
      return {
        error: `${name}: "${input}" names ${describeAccount(only, signedIn, records)}, which no machine reports signed in, so the scheduler could never place it`,
      };
    }
    return { accountId: only };
  };
  const aliased = (records ?? []).filter((r) => r.alias?.trim().toLowerCase() === wanted).map((r) => r.accountId);
  // A stale record holding the alias must not make a live one ambiguous: narrow to signed-in accounts first.
  const live = aliased.filter((id) => signedIn.has(id));
  const byAlias = live.length > 0 ? live : aliased;
  const byEmail = [...signedIn]
    .filter(([, held]) => [...held.emails].some((email) => email.toLowerCase() === wanted))
    .map(([id]) => id);
  // Case-blind like alias and email: an id typed in another case must not fall through to an alias squatting it.
  const byId = [...signedIn.keys(), ...(records ?? []).map((r) => r.accountId)].filter(
    (id) => id.toLowerCase() === wanted,
  );
  const found = pick(byId, "id") ?? pick(byEmail, "email") ?? pick(byAlias, "alias");
  if (found !== null) return found;
  if (records === null) {
    return {
      error: `${name}: aliases unavailable: the account listing is unavailable right now, and "${input}" is not an email or id a machine reports — give the account's email or id: ${listAccounts(signedIn, null)}`,
    };
  }
  return { error: `${name}: no account "${input}" — the fleet's accounts: ${listAccounts(signedIn, records)}` };
}

function listAccounts(signedIn: ReadonlyMap<string, SignedIn>, records: readonly AccountRecord[] | null): string {
  const each = [...signedIn.keys()].toSorted().map((id) => describeAccount(id, signedIn, records));
  return each.length === 0 ? "(none signed in on any machine)" : each.join("; ");
}

/** A placement resolved at submit time: what the spec stores, the repo scope, and what to tell the person. */
export interface ResolvedPlacement {
  readonly fields: Pick<AutoSpec, "pin" | "avoid" | "continues">;
  /** The machines a repo name is read against: the pinned one (or all), its clones cut to the pinned account's exclaves. */
  readonly machines: readonly Machine[];
  /** What `resolveOrigin` names the scope by. */
  readonly scope: string;
  /** What the answer adds: the account a pin resolved to (accountId and email), and that a pinned machine is offline so the task waits; one line, null with neither. */
  readonly echo: string | null;
}

/**
 * The input as the spec stores it: deviceIds (a name is neither stable nor
 * unique) and an accountId, never an alias or an email. A machine reporting no
 * exclaves is never a candidate (`exclaves_unknown`), so a pin to it is
 * refused; so is an account signed in nowhere in the pin's scope, and an avoid
 * list naming the pinned machine — each could never place. Avoiding every
 * other machine is allowed: the task waits, as a pin to an offline machine does.
 * `avoid` does not narrow the repo scope, for the same reason. `accounts` is
 * asked only for an account pin.
 */
export async function resolvePlacement(
  machines: readonly Machine[],
  accounts: () => Promise<readonly AccountRecord[] | null>,
  input: PlacementInput,
  names: PlacementNames = MCP_PLACEMENT_NAMES,
): Promise<ResolvedPlacement | { readonly error: string }> {
  let target: Machine | undefined;
  if (input.machine !== undefined) {
    const resolved = resolveMachine(machines, input.machine);
    if ("error" in resolved) return { error: `${names.machine}: ${resolved.error}` };
    target = resolved.machine;
    if ((target.exclaves ?? []).length === 0) {
      return {
        error: `${names.machine}: ${target.name} (${target.deviceId}) reports no exclaves, so the scheduler cannot place there — its daemon needs \`seance update\``,
      };
    }
  }
  const scoped = target === undefined ? machines : [target];
  let account: string | undefined;
  const notes: string[] = [];
  if (target !== undefined && !target.connected) {
    notes.push(
      `${target.name} is offline (last seen ${new Date(lastHeardAt(target)).toISOString()}); the task waits for it`,
    );
  }
  if (input.account !== undefined) {
    const records = await accounts();
    const matched = resolveAccount(machines, records, input.account, names.account);
    if ("error" in matched) return matched;
    account = matched.accountId;
    const signedIn = signedInAccounts(machines);
    if (target !== undefined && !(target.exclaves ?? []).some((x) => x.accountId === account)) {
      return {
        error: `${names.account}: ${describeAccount(account, signedIn, records)} is signed in on no exclave of ${target.name} (${target.deviceId})`,
      };
    }
    const emails = [...(signedIn.get(account)?.emails ?? [])];
    notes.push(`pinned to account ${account} (${emails.length === 0 ? "no email reported" : emails.join(", ")})`);
  }
  const avoid: string[] = [];
  for (const ref of input.avoid ?? []) {
    const resolved = resolveMachine(machines, ref);
    if ("error" in resolved) return { error: `${names.avoid}: ${resolved.error}` };
    const { deviceId, name } = resolved.machine;
    if (deviceId === target?.deviceId) {
      return {
        error: `${names.avoid} names ${name} (${deviceId}), the machine the task is pinned to — it could never run`,
      };
    }
    if (!avoid.includes(deviceId)) avoid.push(deviceId);
  }
  if (avoid.length > TASK_SPEC_LIMITS.avoid) {
    return { error: `${names.avoid} names ${avoid.length} machines; a task avoids at most ${TASK_SPEC_LIMITS.avoid}` };
  }
  if (account !== undefined) {
    const reporting = machines.filter((m) => (m.exclaves ?? []).some((x) => x.accountId === account));
    if (reporting.length > 0 && reporting.every((m) => avoid.includes(m.deviceId))) {
      return {
        error: `${names.avoid} covers every machine signed in to account ${account} (${reporting.map((m) => m.name).join(", ")}), so the scheduler could never place it`,
      };
    }
  }
  // Strict, as the scheduler's clone match is: a clone from a daemon predating exclaves is in no account.
  const inAccount = (machine: Machine): Machine => {
    if (account === undefined) return machine;
    const homes = new Set((machine.exclaves ?? []).filter((x) => x.accountId === account).map((x) => x.id));
    return {
      ...machine,
      repos: machine.repos.filter((entry) => entry.exclave !== undefined && homes.has(entry.exclave)),
    };
  };
  const pin = {
    ...(target === undefined ? {} : { deviceId: target.deviceId }),
    ...(account === undefined ? {} : { account }),
  };
  const where = [target?.name, account === undefined ? undefined : `account ${account}`].filter((w) => w !== undefined);
  return {
    fields: {
      ...(target === undefined && account === undefined ? {} : { pin }),
      ...(avoid.length === 0 ? {} : { avoid }),
    },
    machines: scoped.map(inAccount),
    scope: where.length === 0 ? "the fleet" : `a task pinned to ${where.join(", ")}`,
    echo: notes.length === 0 ? null : notes.join("; "),
  };
}

export function taskRequestError(request: TaskRequest, surface: EnqueueSurface = "mcp"): string | null {
  return (
    overBound("prompt", request.prompt, surface) ??
    overBound("title", request.title, surface) ??
    overBound("model", request.model, surface) ??
    overBound("effort", request.effort, surface) ??
    overBound("repo", request.repo, surface) ??
    (withAutonomy(request) === null
      ? `plan: ${request.plan} contradicts autonomy: ${request.autonomy}; steer is plan mode`
      : null)
  );
}

/**
 * `createTask` refuses a record `parseTaskSpec` would null as a bare
 * `invalid_request`, which tells an agent nothing: every bound it can cross is
 * named here first, and the parser itself is the backstop for the rest.
 */
export function specError(spec: AutoSpec, surface: EnqueueSurface = "mcp"): string | null {
  const request = taskRequestError(spec, surface);
  if (request !== null) return request;
  const { deps, linear, pin, avoid, requires, tags } = spec;
  if (pin !== undefined && pin.deviceId === undefined && pin.account === undefined) {
    return "pin names neither a machine nor an account";
  }
  // The leader would hold such a record readable and place it nowhere (`agent_unsupported`): say why before a write.
  const unsupported = codexSpecRefusal(spec);
  if (unsupported !== null) return codexRefusalText(unsupported);
  if (tags !== undefined) {
    if (Object.keys(tags).some((key) => !key.startsWith("creator.")))
      return "tags: only creator tags are set at create";
    const kept = parseTaskTags(tags);
    if (kept === null || kept === undefined || Object.keys(kept).length !== Object.keys(tags).length) {
      return `tags: at most ${TASK_TAG_BUDGET.creator} creator tags; ref must be source:id (a-z, 0-9, - for the source; letters, digits and ._#/- for the id, at most 64), ref-url an https: URL`;
    }
  }
  if (requires !== undefined) {
    if (requires.length === 0) return "requires is empty; leave it out to require nothing";
    if (requires.length > TASK_SPEC_LIMITS.requires) {
      return `requires names ${requires.length} traits; a task requires at most ${TASK_SPEC_LIMITS.requires}`;
    }
    const stray = requires.find((trait) => !TRAIT_NAME_PATTERN.test(trait));
    if (stray !== undefined) {
      return `requires: ${JSON.stringify(stray.slice(0, 64))} is not a trait name (a-z, 0-9, -; at most 32 characters)`;
    }
    if (new Set(requires).size !== requires.length) return "requires names a trait twice";
  }
  if (avoid !== undefined && avoid.length > TASK_SPEC_LIMITS.avoid) {
    return `avoid names ${avoid.length} machines; a task avoids at most ${TASK_SPEC_LIMITS.avoid}`;
  }
  if (deps !== undefined) {
    if (deps.length > TASK_SPEC_LIMITS.deps) {
      return `after lists ${deps.length} tasks; a task waits on at most ${TASK_SPEC_LIMITS.deps}`;
    }
    const stray = deps.find((dep) => !isTaskId(dep.task));
    if (stray !== undefined) return `after: ${JSON.stringify(stray.task.slice(0, 64))} is not a task id from get_queue`;
  }
  if (linear !== undefined) {
    if (linear.issue.trim() === "") return "linear.issue is empty";
    if (linear.issue.length > TASK_SPEC_LIMITS.linearIssue) {
      return `linear.issue is ${linear.issue.length} characters; at most ${TASK_SPEC_LIMITS.linearIssue}`;
    }
    if (linear.url !== undefined && httpsUrl(linear.url) === null) return "linear.url must be an https: URL";
  }
  // `client` is left out: every caller's name fits its bound, so the spec parses as the record will.
  return parseTaskSpec(spec) === null ? "invalid task spec" : null;
}

/** Whether the spec needs a leader that understands `until: "reported"` or `after: "done"` (`CAPABILITIES.reportedDone`). */
export function usesReported(spec: Pick<AutoSpec, "until" | "deps">): boolean {
  return spec.until === "reported" || spec.deps?.some((dep) => dep.after === "done") === true;
}

/**
 * The rollout gate: the verified leader's own advertisement. An older leader strips `until` on its first
 * write and holds a `done` edge unreadable, so neither is written to one — or to none, which cannot say.
 */
export function leaderTakesReported(lease: SchedulerLease): boolean {
  return leaderAdvertises(lease, CAPABILITIES.reportedDone);
}

interface SchedulerLease {
  readonly machines: readonly Machine[];
  readonly scheduler: SchedulerLeg;
  /** A machine's `sessions`, for continuing a task still read as placed (`OfferContext.listed`); absent, none is read. */
  readonly sessions?: (deviceId: string) => Promise<SessionsResponse | ErrorResponse>;
}

/**
 * A fresh read of a still-placed task's machine, for the offer's `listed`; undefined when the task is not still
 * placed, its machine is offline or unlisted, or the read failed — the offer then refuses, saying why.
 */
async function listedFor(lease: SchedulerLease, task: Task): Promise<ListedSessions | undefined> {
  if (task.state !== "running" && task.state !== "needs-input" && task.state !== "lost") return undefined;
  const deviceId = task.assignment?.deviceId;
  const machine = lease.machines.find((m) => m.deviceId === deviceId);
  if (deviceId === undefined || lease.sessions === undefined || machine?.connected !== true) return undefined;
  try {
    const reply = await lease.sessions(deviceId);
    return "ok" in reply ? undefined : { deviceId, sessions: reply.sessions };
  } catch {
    return undefined;
  }
}

/** Whether the verified leader advertises `capability`; none, or an unverified one, cannot say, so it is false. */
export function leaderAdvertises(lease: SchedulerLease, capability: Capability): boolean {
  return advertises(lease.machines, lease.scheduler.availability(), capability);
}

/** `leaderAdvertises` over a registry and a leader's availability, for a caller with no `SchedulerLeg` (the broker). */
export function advertises(
  machines: readonly Machine[],
  leader: SchedulerAvailability,
  capability: Capability,
): boolean {
  if (leader.kind !== "ready") return false;
  const machine = machines.find((m) => m.deviceId === leader.deviceId);
  return machine?.capabilities?.includes(capability) === true;
}

/** The submit-time gate for a continue task: the leader must route `mode: "continue"`, or it holds the record unreadable. */
export function continueGateError(availability: SchedulerAvailability, advertised: boolean): string | null {
  if (advertised) return null;
  return availability.kind === "ready"
    ? "the scheduler's leader cannot continue a session yet — its daemon needs `seance update`"
    : "no verified scheduler is leading, so it cannot be confirmed to continue a session — try again once one leads";
}

/**
 * Queues a task that resumes the session of a task whose session ended, whatever ended it, or of a blocked
 * `awaiting-merge` task (DESIGN.md, Daemon, "Continuing a session"): the same gates as the app's Continue button — the leader and the machine it
 * ran on advertise `continueTask` (and `continueCancelled` for a cancelled task, `continueHandoff` for an
 * `awaiting-merge` one), `continueOffer` allows the task (a still-placed one on a fresh `sessions` read of its machine) — then a create
 * like `spawn_session`'s. `label` names the caller in refusals. Never logs, as `enqueueAuto`.
 */
export async function continueAuto(
  lease: SchedulerLease,
  taskId: string,
  prompt: string | undefined,
  audit: AuditSink,
  surface: EnqueueSurface,
  notBefore?: number,
): Promise<AutoEnqueued> {
  const label = surface === "mcp" ? "continue_task" : "continue";
  const shown = JSON.stringify(taskId.slice(0, 64));
  if (!isTaskId(taskId)) return failed(`${label} refused: ${shown} is not a task id`);
  const availability = lease.scheduler.availability();
  const gate = continueGateError(availability, leaderAdvertises(lease, CAPABILITIES.continueTask));
  if (gate !== null) return failed(`${label} refused: ${gate}`);
  let reply: Awaited<ReturnType<SchedulerLeg["queue"]>>;
  try {
    reply = await queueWithTask(lease.scheduler, taskId);
  } catch (err) {
    const why =
      err instanceof RequestFailure ? failureReasonText(err) : err instanceof Error ? err.message : String(err);
    return failed(`${label} failed: ${why}`);
  }
  if (reply === null)
    return failed(`${label} failed: the scheduler's answer was unreadable (a seanced version mismatch?)`);
  if ("ok" in reply) return failed(`${label} failed (${reply.code}): ${schedulerErrorText(reply.code)}`);
  const task = reply.tasks.find((t) => t.id === taskId);
  if (task === undefined) {
    return failed(
      `${label} refused: task ${taskId} is not in the leader's list (pruned, or past the ${QUEUE_MAX_TASKS} most relevant)`,
    );
  }
  const listed = await listedFor(lease, task);
  const offer = continueOffer(task, lease.machines, reply.tasks, {
    ...(listed === undefined ? {} : { listed }),
    now: reply.at,
    leaderHandoff: leaderAdvertises(lease, CAPABILITIES.continueHandoff),
    leaderCodexContinue: leaderAdvertises(lease, CAPABILITIES.codexContinue),
    leaderCodexCheckpoint: leaderAdvertises(lease, CAPABILITIES.codexCheckpoint),
  });
  if (!offer.ok) return failed(`${label} refused: ${offer.reason}`);
  // Tags are dropped, not refused, under a leader without `taskTags`: nobody asked for them on a continue.
  const copied = offeredSpec(task, offer, prompt, leaderAdvertises(lease, CAPABILITIES.taskTags));
  // `notBefore` is its own, never the continued task's: `offeredSpec` carries none.
  const spec: AutoSpec = { ...copied, ...(notBefore === undefined ? {} : { notBefore }) };
  const invalid = specError(spec, surface);
  if (invalid !== null) return failed(`${label} refused: ${invalid}`);
  // No unknown-name check: the target is exact and the names came from the stored task. A leader that
  // cannot route on them would drop them and resume wherever the target happens to lack the trait.
  const traitsGate = spec.requires === undefined ? null : traitsGateError(lease, "requires", label);
  if (traitsGate !== null) return failed(traitsGate);
  const enqueued = await enqueueAuto(lease.scheduler, spec, audit, surface);
  return enqueued.ok ? { ...enqueued, text: `continuing task ${taskId}\n${enqueued.text}` } : enqueued;
}

/**
 * The submit-time half of the `pinAccount` gate (the record's `PIN_SENTINEL`
 * is the other): null when the verified leader routes on `pin.account` and
 * `avoid`, else why nothing is written. `fields` names them as the surface does.
 */
export function pinAccountGateError(lease: SchedulerLease, fields: string): string | null {
  if (leaderAdvertises(lease, CAPABILITIES.pinAccount)) return null;
  return lease.scheduler.availability().kind === "ready"
    ? `spawn refused: the scheduler's leader does not route on ${fields} yet — its daemon needs \`seance update\``
    : `spawn refused: no verified scheduler is leading, so it cannot be confirmed to route on ${fields} — try again once one leads`;
}

/**
 * The submit-time half of the `traits` gate (the record's `REQUIRES_DEP_SENTINEL` is the other): an older
 * leader drops `requires` on its first write and so would place the task anywhere, so nothing is written
 * to one — or to none, which cannot say. `field` names it as the surface does.
 */
export function traitsGateError(lease: SchedulerLease, field: string, label = "spawn"): string | null {
  // First: a stripped registry from an older daemon would otherwise read as "no machine declares any traits".
  if (lease.scheduler.staleDaemonRequires !== undefined)
    return `${label} refused: ${lease.scheduler.staleDaemonRequires}`;
  if (leaderAdvertises(lease, CAPABILITIES.traits)) return null;
  return lease.scheduler.availability().kind === "ready"
    ? `${label} refused: the scheduler's leader does not route on ${field} yet — its daemon needs \`seance update\``
    : `${label} refused: no verified scheduler is leading, so it cannot be confirmed to route on ${field} — try again once one leads`;
}

/**
 * The submit-time half of the `taskTags` gate (the record's `TAGS_DEP_SENTINEL` is the other): an older leader holds a
 * tagged record unreadable, so nothing is written to one — or to none, which cannot say. Unlike `traits` there is no
 * stale-daemon check: a tag routes nothing, so an older broker daemon that drops it only loses display data.
 */
export function taskTagsGateError(lease: SchedulerLease, label: string, field: string): string | null {
  if (leaderAdvertises(lease, CAPABILITIES.taskTags)) return null;
  return lease.scheduler.availability().kind === "ready"
    ? `${label} refused: the scheduler's leader does not take task tags yet — its daemon needs \`seance update\`; retry without ${field}`
    : `${label} refused: no verified scheduler is leading, so it cannot be confirmed to take task tags — try again once one leads, or retry without ${field}`;
}

/**
 * B4's one check at a request's entry (docs/triggers.md): `repeat` only from a surface `REPEAT_SURFACES` lists. Every
 * enqueue and amend this daemon's clients make passes here, so adding MCP later is that list's entry (and its tool
 * schema's field), never a second check.
 */
export function repeatSurfaceError(repeat: unknown, surface: EnqueueSurface): string | null {
  if (repeat === undefined || repeatSurfaceAllowed(surface)) return null;
  return "repeat is offered only from the app and `seance spawn`/`seance amend`";
}

/**
 * The submit-time half of the `repeat` gate (the record's `REPEAT_DEP_SENTINEL` is the other): an older leader holds a
 * repeating record unreadable, so `repeat` is written only to a verified leader advertising `CAPABILITIES.repeat`.
 */
export function repeatGateError(lease: SchedulerLease, label: string, field: string): string | null {
  if (leaderAdvertises(lease, CAPABILITIES.repeat)) return null;
  return lease.scheduler.availability().kind === "ready"
    ? `${label} refused: the scheduler's leader cannot repeat a task yet — its daemon needs \`seance update\`; retry without ${field}`
    : `${label} refused: no verified scheduler is leading, so it cannot be confirmed to repeat tasks — try again once one leads, or retry without ${field}`;
}

/**
 * The submit-time half of the `codex` gate (the record's `AGENT_DEP_SENTINEL` is the other): an older leader holds a
 * Codex record unreadable, so `agent` is written only to a verified leader advertising `CAPABILITIES.codex` — never to
 * none, which cannot say. A Codex task at `checkpoint` (`codexNeedsCheckpointLeader`, the default level) also needs
 * `CAPABILITIES.codexCheckpoint`: an item 8 leader would hold it and place it nowhere; one at effort `max`
 * (`codexNeedsMaxLeader`) `CAPABILITIES.codexMax`, and one at `steer` (`codexNeedsSteerLeader`) `CAPABILITIES.codexSteer`,
 * for the same reason. `field` names it as the surface does.
 */
export function codexGateError(
  lease: SchedulerLease,
  label: string,
  field: string,
  spec: Pick<AutoSpec, "agent" | "plan" | "autonomy" | "model" | "effort">,
): string | null {
  const ready = lease.scheduler.availability().kind === "ready";
  if (!leaderAdvertises(lease, CAPABILITIES.codex)) {
    return ready
      ? `${label} refused: the scheduler's leader does not run Codex tasks yet — its daemon needs \`seance update\`; retry without ${field}`
      : `${label} refused: no verified scheduler is leading, so it cannot be confirmed to run Codex tasks — try again once one leads, or retry without ${field}`;
  }
  if (isCodexFamily(spec.model) && !leaderAdvertises(lease, CAPABILITIES.codexFamilies))
    return `${label} refused: ${CODEX_FAMILIES_UNSUPPORTED}`;
  if (codexNeedsMaxLeader(spec) && !leaderAdvertises(lease, CAPABILITIES.codexMax)) {
    return ready
      ? `${label} refused: the scheduler's leader runs no Codex task at effort max yet — its daemon needs \`seance update\`; retry with effort xhigh`
      : `${label} refused: no verified scheduler is leading, so it cannot be confirmed to run Codex tasks at effort max — try again once one leads, or retry with effort xhigh`;
  }
  if (codexNeedsSteerLeader(spec) && !leaderAdvertises(lease, CAPABILITIES.codexSteer)) {
    return ready
      ? `${label} refused: the scheduler's leader runs no Codex task at autonomy steer yet — its daemon needs \`seance update\`; retry with autonomy checkpoint`
      : `${label} refused: no verified scheduler is leading, so it cannot be confirmed to run Codex tasks at steer — try again once one leads, or retry with autonomy checkpoint`;
  }
  if (!codexNeedsCheckpointLeader(spec) || leaderAdvertises(lease, CAPABILITIES.codexCheckpoint)) return null;
  return ready
    ? `${label} refused: the scheduler's leader runs Codex tasks only at autonomy auto — its daemon needs \`seance update\`; retry with autonomy auto`
    : `${label} refused: no verified scheduler is leading, so it cannot be confirmed to run Codex tasks at checkpoint — try again once one leads, or retry with autonomy auto`;
}

/** A refused `requires`: the line to show, and what to count in its audit line. */
export interface RequiresCheckRefusal {
  readonly kind: TraitRefusalKind;
  readonly text: string;
  /** Unknown names, or for `unreachable_trait` the required traits no reachable exclave carries. */
  readonly count: number;
  /** `unreachable_trait` with every trait on some reachable exclave, no one exclave on all: `count` is 0. */
  readonly split: boolean;
}

/**
 * The enqueue-time checks on `requires`, over the fleet as the registry shows it (offline machines count):
 * a name no machine declares is a typo, listed with the names that exist; and a task whose pin, account
 * pin and `avoid` leave no single exclave carrying every trait could never place, so it would wait until
 * `pin_expired` (or forever, unpinned). One check for MCP, the CLI and `seance continue`'s neighbours;
 * `spec` is the whole spec with its pin and avoid already resolved to ids, not just `requires`.
 */
export function requiresCheck(
  spec: Pick<TaskSpec, "requires" | "pin" | "avoid">,
  machines: readonly Machine[],
): RequiresCheckRefusal | null {
  const requires = spec.requires ?? [];
  const unknown = unknownTraits(requires, machines);
  if (unknown.length > 0) {
    return { kind: "unknown_trait", text: unknownTraitsText(unknown, machines), count: unknown.length, split: false };
  }
  const reach = unreachableTraits(spec, machines);
  if (reach.reachable) return null;
  return {
    kind: "unreachable_trait",
    text: unreachableTraitsText(spec, machines),
    count: reach.missing.length,
    split: reach.missing.length === 0,
  };
}

/** The submit-time gate for a start: a leader without `runNow` refuses the op as unknown. */
export function startGateError(lease: SchedulerLease): string | null {
  if (leaderAdvertises(lease, CAPABILITIES.runNow)) return null;
  return lease.scheduler.availability().kind === "ready"
    ? "the scheduler's leader cannot start a task past the queue yet — its daemon needs `seance update`"
    : "no verified scheduler is leading, so nothing can start a task now — try again once one leads";
}

/** What a start's reply leaves to check when it was lost: the run-now may have reserved the task anyway. */
const START_CHECK: Readonly<Record<EnqueueSurface, string>> = {
  mcp: "check get_queue",
  cli: "check the app's queue",
};

/** Where a task is going, by registry name where this lease has it. */
function reservedWhere(lease: SchedulerLease, task: Task): string {
  const target = task.reservation ?? task.assignment;
  if (target === undefined) return "";
  const name = lease.machines.find((m) => m.deviceId === target.deviceId)?.name ?? target.deviceId;
  return ` on ${name}/${target.exclave}`;
}

/** A start's answer; `not_waiting` apart, since `startQueuedAuto` reads on for a task not admitted yet. */
type StartAnswer = { readonly kind: "answered"; readonly result: AutoEnqueued } | { readonly kind: "not_waiting" };

async function sendRunNow(lease: SchedulerLease, taskId: string, surface: EnqueueSurface): Promise<StartAnswer> {
  const label = surface === "mcp" ? "start_task" : "start";
  const mayHave = `the start may have landed anyway — ${START_CHECK[surface]}`;
  const answered = (result: AutoEnqueued): StartAnswer => ({ kind: "answered", result });
  let reply: Awaited<ReturnType<SchedulerLeg["runNow"]>>;
  try {
    reply = await lease.scheduler.runNow(taskId);
  } catch (err) {
    if (!(err instanceof RequestFailure)) {
      const detail = err instanceof Error ? err.message : String(err);
      return answered(failed(`${label}: ${detail} — ${mayHave}`));
    }
    // Lost after it left (a timeout or a drop, the daemon's own fault included): it may have reserved the task.
    if (err.reason === "timeout" || err.reason === "dropped") {
      return answered(failed(`${label}: no answer from the scheduler (${err.message}) — ${mayHave}`));
    }
    return answered(failed(`${label} failed: ${failureReasonText(err)}`));
  }
  if (reply === null) {
    return answered(
      failed(`${label}: the scheduler's answer was unreadable (a seanced version mismatch?) — ${mayHave}`),
    );
  }
  if ("ok" in reply) {
    if (reply.code === "not_waiting") return { kind: "not_waiting" };
    // The transport swaps only a successful reply for `too_large`: the task was reserved.
    if (reply.code === "too_large") return answered(done(`task ${taskId}: started (its answer was too large to show)`));
    return answered(failed(`${label} refused (${reply.code}): ${schedulerErrorText(reply.code)}`));
  }
  return answered(done(`task ${taskId}: started past the queue${reservedWhere(lease, reply.task)}`));
}

/**
 * `start_task` / `seance start`: the Work screen's Start now — one `run-now` for a task already
 * queued, placing it past the session limit and the queue's pause and nothing else (DESIGN.md "Run now
 * lifts the cap for one task"). Sent once, never retried: a lost answer may have reserved it. Never logs; the
 * leader's own `op=run-now` audit line, and the broker's where it carried it, are the record.
 */
export async function startAuto(lease: SchedulerLease, taskId: string, surface: EnqueueSurface): Promise<AutoEnqueued> {
  const label = surface === "mcp" ? "start_task" : "start";
  const shown = JSON.stringify(taskId.slice(0, 64));
  if (!isTaskId(taskId)) return failed(`${label} refused: ${shown} is not a task id`);
  const gate = startGateError(lease);
  if (gate !== null) return failed(`${label} refused: ${gate}`);
  const answer = await sendRunNow(lease, taskId, surface);
  if (answer.kind === "answered") return answer.result;
  return failed(`${label} refused (not_waiting): ${schedulerErrorText("not_waiting")}`);
}

/** What a pass's reply leaves to check when it was lost: the branch may be pushed and the successor created anyway. */
const PASS_CHECK: Readonly<Record<EnqueueSurface, string>> = {
  mcp: "check get_queue",
  cli: "check the app's queue",
};

/**
 * `pass_task` / `seance pass`: the Work screen's "Pass to successor" — one `pass` for a running
 * task, which pushes its branch, closes the session and queues the task that carries on (DESIGN.md
 * "Passing to a successor"). The queue is read once first and the shared `passOffer` rule applied,
 * so a task the leader would refuse is refused here with the same words. A task the read shows
 * already passed is answered with its successor and nothing is sent (the leader answers it `ok` too).
 * Sent once, never retried: a lost answer may follow a push and a created successor, and passing
 * again is safe. Never logs; the leader's own `op=pass` audit line, and the broker's where it
 * carried it, are the record.
 */
export async function passAuto(lease: SchedulerLease, taskId: string, surface: EnqueueSurface): Promise<AutoEnqueued> {
  const label = surface === "mcp" ? "pass_task" : "pass";
  const shown = JSON.stringify(taskId.slice(0, 64));
  if (!isTaskId(taskId)) return failed(`${label} refused: ${shown} is not a task id`);
  if (!leaderAdvertises(lease, CAPABILITIES.successor)) {
    return failed(
      `${label} refused: ${
        lease.scheduler.availability().kind === "ready"
          ? "the scheduler's leader cannot pass a task to a successor yet — its daemon needs `seance update`"
          : "no verified scheduler is leading, so nothing can be passed on now — try again once one leads"
      }`,
    );
  }
  let queue: Awaited<ReturnType<SchedulerLeg["queue"]>>;
  try {
    queue = await queueWithTask(lease.scheduler, taskId);
  } catch (err) {
    const why =
      err instanceof RequestFailure ? failureReasonText(err) : err instanceof Error ? err.message : String(err);
    return failed(`${label} failed: could not read the queue: ${why}`);
  }
  if (queue === null) {
    return failed(`${label} failed: the scheduler's answer was unreadable (a seanced version mismatch?)`);
  }
  if ("ok" in queue) return failed(`${label} failed (${queue.code}): ${schedulerErrorText(queue.code)}`);
  const task = queue.tasks.find((t) => t.id === taskId);
  if (task === undefined) {
    return failed(
      `${label} refused: task ${taskId} is not in the leader's list (pruned, or past the ${QUEUE_MAX_TASKS} most relevant)`,
    );
  }
  // Before `passOffer`, which refuses it: after a lost answer a retry gets the successor's id, not a refusal.
  if (task.successor !== undefined) {
    return done(`task ${taskId} was already passed to successor ${task.successor}; nothing was sent`);
  }
  const offer = passOffer(
    task,
    lease.machines,
    true,
    leaderAdvertises(lease, CAPABILITIES.codexPass),
    leaderAdvertises(lease, CAPABILITIES.codexCheckpoint),
    leaderAdvertises(lease, CAPABILITIES.successorCarried),
  );
  if (!offer.ok) return failed(`${label} refused: ${offer.reason}`);
  const mayHave = `the pass may have landed anyway — ${PASS_CHECK[surface]}, or pass it again: a task already passed answers with its successor`;
  let reply: Awaited<ReturnType<SchedulerLeg["pass"]>>;
  try {
    reply = await lease.scheduler.pass(taskId);
  } catch (err) {
    if (!(err instanceof RequestFailure)) {
      const detail = err instanceof Error ? err.message : String(err);
      return failed(`${label}: ${detail} — ${mayHave}`);
    }
    if (err.reason === "timeout" || err.reason === "dropped") {
      return failed(`${label}: no answer from the scheduler (${err.message}) — ${mayHave}`);
    }
    return failed(`${label} failed: ${failureReasonText(err)}`);
  }
  if (reply === null) {
    return failed(`${label}: the scheduler's answer was unreadable (a seanced version mismatch?) — ${mayHave}`);
  }
  if ("ok" in reply) {
    const said = `${label} refused (${reply.code}): ${schedulerErrorText(reply.code)}`;
    // A transport error judges the reply, not the request: the work may have been done.
    return failed(isTransportError(reply.code) ? `${said} — ${mayHave}` : said);
  }
  return done(
    `task ${taskId} passed to successor ${reply.successorId}; its branch is pushed and this session is ending`,
  );
}

/** The leader's refusal of an amend its parser refuses: what a leader older than `amendDeps` answers for `deps`. */
const LEADER_MALFORMED_AMEND = "malformed amend request";

const AMEND_DEPS_OLDER_LEADER = `the scheduler's leader is older than this change (it does not take ${CAPABILITIES.amendDeps}; another daemon may have taken the lead), so nothing changed — try again once an updated daemon leads`;

/** What an amend's reply leaves to check when it was lost: it may have landed, and an append sent again would land twice. */
const AMEND_CHECK: Readonly<Record<EnqueueSurface, string>> = {
  mcp: "check get_queue before amending again",
  cli: "check the app's queue before amending again",
};

/**
 * A deps change offered to a verified leader that does not advertise `CAPABILITIES.amendDeps`: refused unsent, since
 * an older leader refuses the key (`parseAmendRequest` is strict). The broker words its own refusal the same.
 */
export const CODEX_FAMILIES_UNSUPPORTED = "update the scheduler's leader to select a Codex model by family";
export const AMEND_DEPS_UNSUPPORTED = `the scheduler's leader cannot change what a task waits on yet (it does not advertise ${CAPABILITIES.amendDeps}) — its daemon needs \`seance update\`; nothing was sent`;

/** Why `draft` would be refused as malformed, in a caller's words, or null. The leader's parser is the authority. */
export function amendDraftError(draft: AmendDraft): string | null {
  const limits = TASK_REQUEST_LIMITS;
  const { prompt, title, model, effort, notBefore, deps, repeat } = draft;
  if (
    repeat === undefined &&
    deps === undefined &&
    prompt === undefined &&
    title === undefined &&
    model === undefined &&
    effort === undefined &&
    notBefore === undefined
  ) {
    return "nothing to amend: give a prompt, title, model, effort, not-before time, dependency change or repeat";
  }
  const waitingOnly =
    deps !== undefined ||
    prompt !== undefined ||
    title !== undefined ||
    model !== undefined ||
    effort !== undefined ||
    notBefore !== undefined;
  if (repeat !== undefined && waitingOnly) {
    return "a repeat change goes alone: it is taken in any unfinished state, the other fields only while the task waits";
  }
  if (prompt !== undefined && prompt.text.length > limits.prompt) {
    return `the prompt text is past the ${limits.prompt}-character bound`;
  }
  if (prompt?.mode === "append" && prompt.text.trim() === "") return "an append needs text";
  if (typeof title === "string" && title.length > limits.title) {
    return `the title is past the ${limits.title}-character bound`;
  }
  for (const [name, value, max] of [
    ["model", model, limits.model],
    ["effort", effort, limits.effort],
  ] as const) {
    if (typeof value === "string" && (value === "" || value.length > max)) {
      return `${name} must be 1 to ${max} characters (null restores the default)`;
    }
  }
  return parseAmendDraft(draft) === null ? "the amendment is malformed" : null;
}

/**
 * `amend_task` / `seance amend`: one `amend` for a task still waiting in
 * the queue (DESIGN.md "Amending a waiting task"). An append (or a replace without a `basis`) is made
 * against the prompt the store holds when it is sent (`sendAmend`). Sent once, never retried after a
 * lost answer: an append sent twice lands twice. Never logs; the leader's own `op=amend` audit line,
 * and the broker's where it carried it, are the record.
 */
export async function amendAuto(
  lease: SchedulerLease,
  draft: AmendDraft,
  surface: EnqueueSurface,
): Promise<AutoEnqueued> {
  const label = surface === "mcp" ? "amend_task" : "amend";
  const { taskId } = draft;
  const shown = JSON.stringify(taskId.slice(0, 64));
  if (!isTaskId(taskId)) return failed(`${label} refused: ${shown} is not a task id`);
  const malformed = amendDraftError(draft);
  if (malformed !== null) return failed(`${label} refused: ${malformed}`);
  const offSurface = repeatSurfaceError(draft.repeat, surface);
  if (offSurface !== null) return failed(`${label} refused: ${offSurface}`);
  if (!leaderAdvertises(lease, CAPABILITIES.amend)) {
    return failed(
      `${label} refused: ${
        lease.scheduler.availability().kind === "ready"
          ? "the scheduler's leader cannot amend a queued task yet — its daemon needs `seance update`"
          : "no verified scheduler is leading, so nothing can be amended now — try again once one leads"
      }`,
    );
  }
  if (draft.deps !== undefined && !leaderAdvertises(lease, CAPABILITIES.amendDeps)) {
    return failed(`${label} refused: ${AMEND_DEPS_UNSUPPORTED}`);
  }
  // An older leader seals a family with no `CODEX_FAMILY_DEP_SENTINEL` and launches it as a literal model id.
  if (isCodexFamily(draft.model) && !leaderAdvertises(lease, CAPABILITIES.codexFamilies)) {
    return failed(`${label} refused: ${CODEX_FAMILIES_UNSUPPORTED}`);
  }
  const repeatGate = draft.repeat === undefined ? null : repeatGateError(lease, label, "the repeat change");
  if (repeatGate !== null) return failed(repeatGate);
  const mayHave = `the amend may have landed anyway — ${AMEND_CHECK[surface]}`;
  let reply: Awaited<ReturnType<SchedulerLeg["amend"]>>;
  try {
    reply = await lease.scheduler.amend(draft);
  } catch (err) {
    if (!(err instanceof RequestFailure)) {
      const detail = err instanceof Error ? err.message : String(err);
      return failed(`${label}: ${detail} — ${mayHave}`);
    }
    if (err.reason === "timeout" || err.reason === "dropped") {
      return failed(`${label}: no answer from the scheduler (${err.message}) — ${mayHave}`);
    }
    return failed(`${label} failed: ${failureReasonText(err)}`);
  }
  if (reply === null) {
    return failed(`${label}: the scheduler's answer was unreadable (a seanced version mismatch?) — ${mayHave}`);
  }
  if ("ok" in reply) {
    // Refused before any leader was asked: the store read failed, or the task's agent refuses the effort.
    // A leader older than `amendDeps` that took over after the gate: its strict parse refused the key, writing nothing.
    if (draft.deps !== undefined && reply.code === "invalid_request" && reply.message === LEADER_MALFORMED_AMEND) {
      return failed(`${label} refused: ${AMEND_DEPS_OLDER_LEADER}`);
    }
    const read = Object.entries(AMEND_CLIENT_REFUSALS).find(([code]) => code === reply.code)?.[1];
    const said = `${label} refused (${reply.code}): ${read ?? schedulerErrorText(reply.code)}`;
    return failed(isTransportError(reply.code) ? `${said} — ${mayHave}` : said);
  }
  const fields = amendedFields(draft).join(", ");
  // The resolved instant, with its zone: `--at 21:30` on a UTC host is 21:30 UTC, and the field name alone hides that.
  const timing =
    draft.notBefore === undefined
      ? ""
      : draft.notBefore === null
        ? ", not-before time cleared"
        : `, not before ${formatNotBefore(draft.notBefore, undefined, { withOffset: true })}`;
  // The edge count, never an id: the reply's list is the leader's, so it is what the task now waits on.
  const edges = reply.task.spec.deps?.length ?? 0;
  const waits = draft.deps === undefined ? "" : `, it now waits on ${edges} ${edges === 1 ? "task" : "tasks"}`;
  const state = draft.deps === undefined ? `it is still ${reply.task.state}` : `it is ${reply.task.state}`;
  if (draft.repeat !== undefined) {
    return done(
      draft.repeat === null
        ? `task ${taskId}: stops repeating; it is ${reply.task.state}, and no run follows it`
        : `task ${taskId}: repeats ${repeatText(draft.repeat)}; it is ${reply.task.state}`,
    );
  }
  return done(`task ${taskId}: amended (${fields})${timing}${waits}; ${state} and starts with the amended spec`);
}

/** The reads between a `--start` spawn's create and its `run-now`, as the PWA's Start now waits for `ready`. */
export const START_POLL_MS = 2_000;
export const START_POLLS = 15;

/**
 * The Prompt screen's Start now for `spawn_session start` / `seance spawn --start`: the task just
 * created waits for the leader to admit it (`run-now` before `ready` is refused `not_waiting`),
 * so this reads the queue until it is `ready`, then sends `run-now` once. A task a pass placed
 * meanwhile needs nothing; a spent budget leaves it queued, which the answer says. Always `ok`:
 * the task is queued either way, so only the text says whether it started — a failed exit would
 * invite a retry that queues it twice.
 */
export async function startQueuedAuto(
  lease: SchedulerLease,
  taskId: string,
  surface: EnqueueSurface,
  opts: { readonly pollMs?: number; readonly polls?: number } = {},
): Promise<AutoEnqueued> {
  const polls = opts.polls ?? START_POLLS;
  for (let poll = 0; poll < polls; poll += 1) {
    // oxlint-disable-next-line no-await-in-loop -- the wait between reads
    if (poll > 0) await Bun.sleep(opts.pollMs ?? START_POLL_MS);
    let reply: Awaited<ReturnType<SchedulerLeg["queue"]>>;
    try {
      // oxlint-disable-next-line no-await-in-loop -- each read follows the one before
      reply = await queueWithTask(lease.scheduler, taskId);
    } catch {
      // A lost read changes nothing; the next one may land.
      continue;
    }
    if (reply === null || "ok" in reply) continue;
    const task = reply.tasks.find((t) => t.id === taskId);
    // Not in the leader's view yet: it reads the store on the create's nudge.
    if (task === undefined || task.state === "queued" || task.state === "blocked") continue;
    if (task.state !== "ready") {
      return done(
        TASK_PHASES[task.state] === "finished"
          ? `not started: it finished first (${task.state})`
          : `the scheduler had already placed it (${task.state})`,
      );
    }
    // oxlint-disable-next-line no-await-in-loop -- the one send this loop exists for
    const answer = await sendRunNow(lease, taskId, surface);
    if (answer.kind === "not_waiting") continue;
    // A refusal is the start's, not the enqueue's: the task is queued, so it is said, not failed.
    return done(answer.result.text);
  }
  const again = surface === "mcp" ? `start_task ${taskId}` : `\`seance start ${taskId}\``;
  const waited = Math.round((polls * (opts.pollMs ?? START_POLL_MS)) / 1000);
  return done(`not started: it was not ready to start within ${waited} s; it stays queued — ${again} tries again`);
}

/** Tries at one create: each re-sends the same task, so a lost reply can never queue it twice. */
const ENQUEUE_ATTEMPTS = 3;
const ENQUEUE_RETRY_MS = 1_000;

/** Only on failures where nothing was queued: after a "may have queued" one it would run the task twice. */
export const NOW_HINT = "`seance spawn --now` spawns on this machine without the relay, the key or the daemon.";

/** Where each surface's reader looks next: a shell user cannot call MCP's tools, so the CLI names the app's queue. */
const FOLLOW_UP: Readonly<
  Record<
    EnqueueSurface,
    {
      readonly placed: string;
      readonly check: string;
      readonly leaderless: string | null;
      /** Appended to a failure that provably left nothing queued; a shell user has the direct path, MCP does not. */
      readonly cleanFailure: string;
    }
  >
> = {
  mcp: {
    placed:
      "The scheduler places it as soon as a machine and account can take it; get_queue shows where it lands and why, and cancel_task takes it out.",
    check: "check get_queue",
    leaderless: null,
    cleanFailure: "",
  },
  cli: {
    placed:
      "The scheduler places it as soon as a machine and account can take it; the app's queue shows where it lands and why, and cancels it.",
    check: "check the app's queue",
    leaderless:
      "This task runs once a scheduler leads, so `seance spawn --now` now would start a second session; for a spawn that must not wait, use `--now` instead of queuing.",
    cleanFailure: `. ${NOW_HINT}`,
  },
};

/**
 * Enqueues by `store-put` — the relay answers it itself, so no leader is needed:
 * with none (or an unverified one) the task waits in the relay's queue until one
 * leads. A lost reply (timeout, dropped socket) or no socket is tried again with
 * the same task, since a repeat create reads `landedEarlier`; every try lost says
 * so and names the id. Never logs: `seance mcp`'s stdout is its JSON-RPC
 * channel. `surface` is the record's `client` and the audit line's origin, and
 * picks the follow-up text.
 */
export async function enqueueAuto(
  scheduler: SchedulerLeg,
  request: AutoSpec,
  audit: AuditSink,
  surface: EnqueueSurface,
  id?: string,
): Promise<AutoEnqueued> {
  const offSurface = repeatSurfaceError(request.repeat, surface);
  if (offSurface !== null) return failed(`spawn refused: ${offSurface}`);
  const task = queuedTask({ ...request, client: surface satisfies SpawnClient }, Date.now(), id);
  const audited = enqueueAudit(audit, surface);
  const followUp = FOLLOW_UP[surface];
  // Whether any try left this process: a socket that was never open sent nothing, so nothing can have queued.
  let sent = false;
  // Who the last lost try blamed, so the closing line names what stayed silent: through the broker it is the daemon, not the relay.
  let lastLostTarget: RequestFailure["target"] = "relay";
  for (let attempt = 1; attempt <= ENQUEUE_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      // oxlint-disable-next-line no-await-in-loop -- the wait between tries
      await Bun.sleep(ENQUEUE_RETRY_MS);
    }
    let reply: Awaited<ReturnType<SchedulerLeg["enqueue"]>>;
    try {
      // oxlint-disable-next-line no-await-in-loop -- each try follows the one before
      reply = await scheduler.enqueue(task);
    } catch (err) {
      // A daemon fault is final, not lost: a repeat meets it again.
      const lost =
        err instanceof RequestFailure &&
        !(err instanceof DaemonFault) &&
        (err.reason === "timeout" || err.reason === "dropped" || err.reason === "disconnected");
      if (lost) {
        if (!(err instanceof RequestFailure && err.reason === "disconnected")) sent = true;
        if (err instanceof RequestFailure) lastLostTarget = err.target;
        continue;
      }
      // A daemon fault's message is the daemon's own words (`boom`), not a verdict on whether it landed; the line below says that.
      const why =
        err instanceof DaemonFault
          ? err.message
          : err instanceof RequestFailure
            ? failureReasonText(err)
            : err instanceof Error
              ? err.message
              : String(err);
      // A fault after the send left the daemon may have stored it, as a lost earlier try may have.
      if (sent || err instanceof DaemonFault) {
        // An earlier try may have stored it, so this is no clean failure: audit it as the lost path does.
        // oxlint-disable-next-line no-await-in-loop -- the last thing this try does: it returns
        await audited(task, { kind: "unanswered" });
        return failed(`spawn failed: ${why} — task ${task.id} may have queued; ${followUp.check} before retrying`);
      }
      return failed(`spawn failed: ${why}${followUp.cleanFailure}`);
    }
    if (reply === null) {
      sent = true;
      continue;
    }
    if (!reply.ok) {
      // oxlint-disable-next-line no-await-in-loop -- the last thing this try does: it returns
      await audited(task, { kind: "refused", code: reply.code });
      return failed(`spawn refused (${reply.code}): ${storeErrorText(reply.code)}`);
    }
    // oxlint-disable-next-line no-await-in-loop -- as above
    await audited(task, { kind: "queued", landedEarlier: reply.landedEarlier });
    const deferred =
      request.notBefore === undefined
        ? ""
        : `, not before ${formatNotBefore(request.notBefore, undefined, { withOffset: true })}`;
    const lines = [
      `task ${task.id}: queued${deferred}${reply.landedEarlier ? " (an earlier try had already stored it)" : ""}`,
      followUp.placed,
    ];
    if (schedulerRefusal(scheduler.availability()) !== null) {
      lines.push(
        "No scheduler is leading right now (or its leader is unverified); the task waits in the relay's queue until one does.",
      );
      // Only with no nominee at all: an unverified one may be a healthy leader whose lead-proof has not arrived yet, and --now beside it runs the task twice.
      if (followUp.leaderless !== null && scheduler.availability().kind === "none") lines.push(followUp.leaderless);
    }
    return done(lines.join("\n"));
  }
  if (!sent) {
    return failed(
      `spawn: not queued — the relay was unreachable after ${ENQUEUE_ATTEMPTS} tries; try again${followUp.cleanFailure}`,
    );
  }
  await audited(task, { kind: "unanswered" });
  return failed(
    `spawn: no answer from ${lastLostTarget === "daemon" ? "this machine's daemon" : "the relay"} after ${ENQUEUE_ATTEMPTS} tries — task ${task.id} may have queued; ${followUp.check} before retrying`,
  );
}
