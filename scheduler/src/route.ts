import {
  CAPABILITIES,
  codexFamilyVersion,
  codexNeedsMaxLeader,
  codexNeedsSteerLeader,
  codexSpecRefusal,
  isCodexFamily,
  codexVersionFloor,
  DEFAULT_CODEX_MODEL,
  DEFAULT_MODEL,
  exclaveAuth,
  loginHealth,
  versionAtLeast,
  type AgentLogin,
  type AgentLoginKind,
  type TaskSpec,
  isQuotaTrimmed,
  isSkillName,
  isStatusStale,
  liveStatus,
  newestQuotaByAccount,
  QUOTA_SPAN_MS,
  quotaPressure,
  quotaWindows,
  sameCreditMonth,
  SKILL_TOKEN,
  trimSkillName,
  windowAppliesTo,
  type Candidate,
  type Decision,
  type ExclaveInfo,
  type FleetQuotaEntry,
  type Machine,
  type MachineStatus,
  type NewestQuota,
  type PauseHold,
  type QuotaBasis,
  type QuotaReading,
  type QuotaWindow,
  type Reason,
  type RepoEntry,
  type SchedulerLimits,
  type ScoreComponents,
} from "@seance/shared";
import type { SchedulerConfig, TierProfile } from "./config.ts";
import { codeUnitOrder } from "./order.ts";
import { accountPause, activeHolds, queuePause } from "./pause.ts";
import { mayStack, stackOf } from "./stack.ts";
import { IN_FLIGHT, type Placement, type Task } from "./task.ts";
import { traitFilter } from "./traits.ts";

// The decision record is a wire type — `route-preview` and `queue` carry it —
// so its shapes live in the schema of record.
export type { Candidate, Decision, QuotaBasis, Reason, ReasonCode, Score, ScoreComponents } from "@seance/shared";

/**
 * Filter → score → sticky over one snapshot, as one pure function
 * (docs/scheduler.md, "Routing"). Every candidate is a (machine, exclave)
 * pair; each is either rejected with every reason that applies, or scored
 * with every component, so the record explains the choice and each loser.
 */
export interface RouteInput {
  readonly task: Task;
  readonly machines: readonly Machine[];
  /** Every task the scheduler holds; only in-flight ones other than `task` count. */
  readonly tasks: readonly Task[];
  readonly now: number;
  readonly config: SchedulerConfig;
  /** What holds dispatch (`queue:pause`); expired ones are ignored here. */
  readonly holds?: readonly PauseHold[];
  /** The fleet quota record's entries (`Fleet.fleetQuota`), folded with every status. */
  readonly fleetQuota?: readonly FleetQuotaEntry[];
  /**
   * Ids of in-flight tasks that hold no slot and no projected usage here: the
   * leader's to say why (`Scheduler`'s `#released` — a machine asleep, a
   * session idle at its prompt).
   */
  readonly released?: ReadonlySet<string>;
  /** What a person set to bound the queue (`settings:scheduler`); absent, or a part absent, is no limit. */
  readonly limits?: SchedulerLimits;
  /**
   * A person's `run-now`: the session limit (`cap_reached`) and the whole-queue pause do not apply; an
   * account's hold and every other filter do.
   */
  readonly runNow?: boolean;
  /**
   * The whole-queue hold is the fail-closed stand-in for an unreadable `queue:pause`
   * (`PauseRecord.unread`): `runNow` keeps it, since no person's pause is there to lift.
   */
  readonly pauseUnread?: boolean;
  /**
   * Route as though the task carried attachments: `route-preview`'s flag, since a
   * preview has no manifest. A task's own `spec.attachments` applies regardless.
   */
  readonly attachments?: boolean;
}

export const SPAN_MS = QUOTA_SPAN_MS;

type AccountQuota =
  | { readonly known: true; readonly newest: NewestQuota; readonly windows: readonly QuotaWindow[] }
  | { readonly known: false; readonly why: "unobserved" | "trimmed" };

/** What every candidate of one routing pass is judged against. */
interface Pass {
  readonly task: Task;
  readonly now: number;
  readonly config: SchedulerConfig;
  readonly inFlight: readonly Task[];
  readonly quotaOf: (accountId: string) => AccountQuota;
  readonly accountAt: (placement: Placement, agent: AgentLoginKind | undefined) => string | null;
  readonly capReached: Reason | null;
  readonly holds: readonly PauseHold[];
  /** The task's skills the inventory knows, in prompt order: each restricts. Empty when nothing does. */
  readonly skills: readonly string[];
  /** Where the work it builds on lives: `spec.base`, else its stacking predecessor's machine. */
  readonly base: Placement | undefined;
}

export function route(input: RouteInput): Decision {
  const { task, machines, now, config } = input;
  const inFlight = holdingSlots(input.tasks, input.released).filter((t) => t.id !== task.id);
  const newest = newestQuotaByAccount(machines, input.fleetQuota);
  const fleetMax = input.limits?.fleet;
  const pass: Pass = {
    task,
    now,
    config,
    inFlight,
    quotaOf: cached((accountId) => accountQuota(accountId, machines, newest)),
    accountAt: (placement, agent) => accountOfPlacement(machines, placement, agent),
    capReached:
      input.runNow !== true && fleetMax !== undefined && inFlight.length >= fleetMax
        ? { code: "cap_reached", inFlight: inFlight.length, max: fleetMax }
        : null,
    holds: activeHolds(input.holds ?? [], now),
    skills: knownSkills(task, machines),
    base: task.spec.base ?? stackedAt(task, input.tasks),
  };
  const liftsPause = input.runNow === true && input.pauseUnread !== true;
  const caps = [liftsPause ? null : queuePause(pass.holds), pass.capReached].filter((r) => r !== null);
  const attached = input.attachments === true || task.spec.attachments !== undefined;

  const candidates: Candidate[] = [];
  for (const machine of machines) {
    const machineReasons = [
      ...machineFilter(machine, now, config),
      ...continueFilter(task, machine),
      ...attachmentsFilter(attached, machine),
      ...agentFilter(task, machine, now, attached),
      ...stackFilter(task, machine),
      ...caps,
    ];
    if (machine.exclaves === undefined || machine.exclaves.length === 0) {
      candidates.push({ deviceId: machine.deviceId, machine: machine.name, exclave: null, rejected: machineReasons });
      continue;
    }
    machine.exclaves.forEach((exclave, index) => {
      candidates.push(judge(pass, machine, machineReasons, exclave, index));
    });
  }

  const scored = candidates
    .filter((c) => c.score !== undefined)
    .toSorted(
      (a, b) =>
        (a.score?.total ?? 0) - (b.score?.total ?? 0) ||
        // Code-unit order, not localeCompare: a decision must reproduce on any leader's locale.
        codeUnitOrder(a.deviceId, b.deviceId) ||
        codeUnitOrder(a.exclave ?? "", b.exclave ?? ""),
    );
  const best = scored[0];
  const chosen =
    best === undefined || best.exclave === null || best.clone === undefined
      ? null
      : { deviceId: best.deviceId, exclave: best.exclave, clone: best.clone };
  return { at: now, chosen, candidates: [...scored, ...candidates.filter((c) => c.score === undefined)] };
}

/** One (machine, exclave): rejected with every reason that applies, else scored. */
function judge(
  pass: Pass,
  machine: Machine,
  machineReasons: readonly Reason[],
  exclave: ExclaveInfo,
  index: number,
): Candidate {
  const { task, config, inFlight } = pass;
  const { skills } = pass;
  const clones = machine.repos.filter((r) => r.exclave === exclave.id && r.origin === task.spec.repo);
  // A continuation resumes one worktree, in one clone: the daemon's own check wants the very clone it ran in.
  const at = task.spec.continues?.at;
  // An exclave's skill serves any clone, so only a skill the exclave lacks picks among clones: the first
  // clone that, with the exclave, has every required skill; none does, the first match.
  const lacking = (r: RepoEntry | undefined): string | undefined =>
    skills.find((s) => !exclave.skills.includes(s) && r?.skills?.includes(s) !== true);
  const clone =
    at === undefined
      ? (clones.find((r) => lacking(r) === undefined) ?? clones[0])
      : clones.find((r) => r.name === at.clone);
  // A Codex task bills the machine's Codex login, never the exclave's Claude one; the exclave supplies only the clone.
  const { agent } = task.spec;
  const accountId = accountOf(machine, exclave, agent);
  const rejected: Reason[] = [...machineReasons, ...placementFilter(task, machine, accountId)];
  // Once per candidate: another machine already carries it from `continueFilter`.
  if (at !== undefined && exclave.id !== at.exclave && !rejected.some((r) => r.code === "continue_elsewhere")) {
    rejected.push({ code: "continue_elsewhere" });
  }
  // Elsewhere already says why; `repo_absent` there would read as this machine lacking a clone it may well have.
  const elsewhere = rejected.some((r) => r.code === "continue_elsewhere");
  if (clone === undefined && !elsewhere)
    rejected.push({ code: at === undefined ? "repo_absent" : "continue_clone_gone" });
  // DESIGN.md, "Carried branches": the successor takes up each carried branch in its own clone of that repo, here.
  const carried = task.spec.carried ?? [];
  if (carried.some((c) => !machine.repos.some((r) => r.exclave === exclave.id && r.origin === c.repo))) {
    rejected.push({ code: "carried_absent" });
  }
  // The skill inventory, tiers and gated models are Claude's: none applies to a Codex task, whose login's own
  // health is `agentFilter`'s (machine-wide, since every exclave shares the one login).
  if (agent === undefined) {
    const missing = lacking(clone);
    if (missing !== undefined) rejected.push({ code: "skill_absent", skill: missing });
  }
  rejected.push(...traitFilter(task, machine, exclave, index, pass.now));
  // One code per exclave: signed out says everything an expired login would. Only `expired` filters —
  // `expiring` and `unknown` (an older daemon, an unreadable store) still route.
  if (agent === undefined) {
    if (!exclave.authOk || exclave.accountId === null) rejected.push({ code: "auth_missing" });
    else if (exclaveAuth(machine, index, pass.now).state === "expired") rejected.push({ code: "auth_expired" });
  }
  const tier = agent === undefined ? tierProfile(config, exclave.seatTier) : config.unknownTier;
  const gated = agent === undefined ? gatedModel(task.spec.model ?? DEFAULT_MODEL, config) : null;
  if (gated !== null && !tier.includes.includes(gated)) rejected.push({ code: "model_not_included", model: gated });
  const sharing = accountId === null ? 0 : accountInFlight(pass, accountId);
  const credits = spillsInto(machine, exclave, agent);
  const account = accountId === null ? null : judgeAccount(pass, credits, accountId, sharing, tier.capacity);
  if (account?.reason !== undefined) rejected.push(account.reason);
  const paused = accountId === null ? null : accountPause(pass.holds, accountId);
  if (paused !== null) rejected.push(paused);

  const base: Candidate = {
    deviceId: machine.deviceId,
    machine: machine.name,
    exclave: exclave.id,
    rejected,
    ...(clone === undefined ? {} : { clone: clone.name }),
    ...(account?.quota === undefined ? {} : { quota: account.quota }),
    ...(account?.spill === undefined ? {} : { spill: account.spill }),
  };
  // machineFilter has rejected every machine without a usable status; the check narrows it.
  const status = liveStatus(machine);
  if (rejected.length > 0 || status === undefined || account === null) return base;

  const placement = { deviceId: machine.deviceId, exclave: exclave.id };
  // A penalty, never a filter: a kept-free exclave still takes the task when nothing cheaper can. Binary, so
  // three kept-free traits are not three times as avoided; omitted at 0 so a record without one is unchanged.
  const required = task.spec.requires ?? [];
  const keepFree = (exclave.keepFree ?? []).some((trait) => !required.includes(trait)) ? 1 : 0;
  // Scored apart, recorded joint (`ScoreComponents.machinePressure`). An unreported cpu or mem counts 0
  // (machineFilter refuses a status with neither); mem is under `memHighPct` here, and the clamp keeps
  // the convex cost finite should a config raise it to 100.
  const cpuPressure = (status.cpu ?? 0) / 100;
  const mem = Math.min(status.mem ?? 0, 99) / 100;
  const memPressure = (mem / (1 - mem)) ** 2;
  const components: ScoreComponents = {
    accountPressure: account.pressure,
    machinePressure: Math.max(status.cpu ?? 0, status.mem ?? 0) / 100,
    dependencyDistance: distance(pass.base, placement),
    queuePressure: inFlight.filter((t) => (t.assignment ?? t.reservation)?.deviceId === machine.deviceId).length,
    ...(keepFree === 0 ? {} : { keepFree }),
  };
  const sticky = samePlacement(task.spec.lineage, placement) ? config.stickyBonus : 0;
  const { weights } = config;
  const total =
    weights.accountPressure * components.accountPressure +
    weights.cpuPressure * cpuPressure +
    weights.memPressure * memPressure +
    weights.dependencyDistance * components.dependencyDistance +
    weights.queuePressure * components.queuePressure +
    weights.keepFree * keepFree -
    sticky;
  return { ...base, score: { components, sticky, total } };
}

interface AccountJudgement {
  readonly reason?: Reason;
  readonly quota?: QuotaBasis;
  readonly spill?: Candidate["spill"];
  readonly pressure: number;
}

/**
 * What the session limit and projected usage count: in flight, and not released. A
 * released task that counts again is counted over the limit or not.
 */
function holdingSlots(tasks: readonly Task[], released: ReadonlySet<string> = new Set()): Task[] {
  return tasks.filter((t) => IN_FLIGHT.includes(t.state) && !released.has(t.id));
}

/**
 * In-flight tasks billed to `accountId`, by where each is placed and its own agent: what
 * projected usage counts. A running Codex task counts against the machine's Codex account,
 * never its exclave's Claude one. A task whose machine has left
 * the registry has no account to read, so it counts toward neither.
 */
function accountInFlight(pass: Pick<Pass, "inFlight" | "accountAt">, accountId: string): number {
  return pass.inFlight.filter((t) => {
    const at = t.assignment ?? t.reservation;
    return at !== undefined && pass.accountAt(at, t.spec.agent) === accountId;
  }).length;
}

/** The account a task of `agent` placed at `placement` bills (`accountOf`); null when the machine or exclave is gone. */
export function accountOfPlacement(
  machines: readonly Machine[],
  placement: Placement,
  agent: AgentLoginKind | undefined,
): string | null {
  const machine = machines.find((m) => m.deviceId === placement.deviceId);
  const exclave = machine?.exclaves?.find((x) => x.id === placement.exclave);
  return machine === undefined || exclave === undefined ? null : accountOf(machine, exclave, agent);
}

/**
 * The account a candidate bills (docs/codex.md, "Routing a Codex task"): the exclave's Claude login for a Claude
 * task, the machine's own login of `agent` for any other, whatever exclave supplies the clone. Null when signed out,
 * unidentified, or (for an agent) the machine has no such login. A Claude task never reads `logins`.
 */
export function accountOf(machine: Machine, exclave: ExclaveInfo, agent: AgentLoginKind | undefined): string | null {
  if (agent === undefined) return exclave.accountId;
  return loginOf(machine, agent)?.login.accountId ?? null;
}

/** The machine's login of `agent` and its index in `logins` (what `lq`, `lx`, `lu` and `lb` index). */
function loginOf(
  machine: Machine,
  agent: AgentLoginKind,
): { readonly login: AgentLogin; readonly index: number } | undefined {
  const index = machine.logins?.findIndex((l) => l.agent === agent) ?? -1;
  const login = machine.logins?.[index];
  return login === undefined ? undefined : { login, index };
}

/** Whether past the quota line the account may spill into credits: Claude's extra usage, a Codex login's credits. */
function spillsInto(machine: Machine, exclave: ExclaveInfo, agent: AgentLoginKind | undefined): boolean {
  if (agent === undefined) return exclave.extraUsageEnabled === true;
  return loginOf(machine, agent)?.login.credits === true;
}

/** The model a task runs, by its agent's default when it names none: what its quota windows are matched against. */
function modelOf(spec: Pick<TaskSpec, "model" | "agent">): string {
  return spec.model ?? (spec.agent === undefined ? DEFAULT_MODEL : DEFAULT_CODEX_MODEL);
}

/**
 * A task carrying `agent`, judged per machine (docs/codex.md, "Routing a Codex task"): what V1 refuses beside it, or a
 * daemon that does not launch it (or, for a successor, does not pass one: `codexPass`; or its files:
 * `codexAttachments`, `attached` as `attachmentsFilter` reads it; or effort `max`: `codexMax`; or `steer`:
 * `codexSteer`), is `agent_unsupported` (so a record carrying a refused field stays readable and is placed nowhere); then
 * the login's presence, version floor (`codexVersionFloor`) and health, one auth code per candidate as for Claude.
 * `unknown` health (no probe yet, a stale status) still routes, as an exclave's does. A Claude task: nothing.
 */
function agentFilter(task: Task, machine: Machine, now: number, attached: boolean): Reason[] {
  const { agent } = task.spec;
  if (agent === undefined) return [];
  if (codexSpecRefusal(task.spec) !== null || machine.capabilities?.includes(CAPABILITIES.codex) !== true) {
    return [{ code: "agent_unsupported" }];
  }
  if (isCodexFamily(task.spec.model) && !machine.capabilities?.includes(CAPABILITIES.codexFamilies)) {
    return [{ code: "agent_unsupported" }];
  }
  if (task.spec.until === "reported" && !machine.capabilities?.includes(CAPABILITIES.codexReportTool)) {
    return [{ code: "agent_unsupported" }];
  }
  // Files only where the launch takes them (docs/codex.md, item 13): an older Codex daemon refuses the spawn.
  if (attached && machine.capabilities?.includes(CAPABILITIES.codexAttachments) !== true) {
    return [{ code: "agent_unsupported" }];
  }
  // Effort `max` only where the launch takes it: an older Codex daemon refuses the spawn.
  if (codexNeedsMaxLeader(task.spec) && machine.capabilities?.includes(CAPABILITIES.codexMax) !== true) {
    return [{ code: "agent_unsupported" }];
  }
  // `steer` only where the launch opens plan mode: an older Codex daemon would run the session without it.
  if (codexNeedsSteerLeader(task.spec) && machine.capabilities?.includes(CAPABILITIES.codexSteer) !== true) {
    return [{ code: "agent_unsupported" }];
  }
  // A Codex successor only where a pass of it can follow (docs/codex.md, item 11): a daemon of the Codex build before
  // it would run the session but refuse its own pass and the drain's ask.
  if (task.spec.succeeds !== undefined && machine.capabilities?.includes(CAPABILITIES.codexPass) !== true) {
    return [{ code: "agent_unsupported" }];
  }
  const found = loginOf(machine, agent);
  if (found === undefined) return [{ code: "login_absent" }];
  const reasons: Reason[] = [];
  // Below `max`'s floor a model may lack it, and the server would take it silently; below `steer`'s, plan mode is unspiked.
  if (found.login.version === undefined || !versionAtLeast(found.login.version, codexVersionFloor(task.spec)))
    reasons.push({ code: "login_outdated" });
  const health = loginHealth(machine, found.index, now);
  if (health === "signed_out" || health === "unidentified") reasons.push({ code: "auth_missing" });
  else if (health === "expired") reasons.push({ code: "auth_expired" });
  else if (health === "blocked") reasons.push({ code: "login_blocked" });
  return reasons;
}

/**
 * Projected usage counts this task and every in-flight one on the same account
 * (`sharing`), each at the estimate scaled to the tier's `capacity`.
 */
function judgeAccount(
  pass: Pass,
  extraUsage: boolean,
  accountId: string,
  sharing: number,
  capacity: number,
): AccountJudgement {
  const account = pass.quotaOf(accountId);
  if (!account.known) return { reason: { code: "quota_unknown", why: account.why }, pressure: 0 };
  const { spec } = pass.task;
  const model = modelOf(spec);
  // Placement can account for every possible version. Exhaustion cannot use
  // that approximation to close a session whose exact model is unknown.
  const windows = account.windows.filter(
    (w) =>
      windowAppliesTo(w, model) ||
      (spec.agent === "codex" && w.model !== undefined && codexFamilyVersion(w.model, model) !== undefined),
  );
  // Only another model's weekly was read: nothing says how full this task's windows are.
  if (windows.length === 0) return { reason: { code: "quota_unknown", why: "unobserved" }, pressure: 0 };
  const { observation, deviceId } = account.newest;
  const quota = { observedAt: observation.at, observer: deviceId, source: observation.s };
  const added = estimate(pass.config, capacity, sharing + 1);
  const pressure = quotaPressure(windows, added, pass.now);
  const over = overLine(windows, added, pass.now, pass.config);
  if (over === null) return { quota, pressure };
  // Spent credits can't take the spill. Unknown credits (a daemon that predates `c`) still may: refusing them would
  // stop every spill until the fleet upgrades.
  const spent = creditsSpent(observation, pass.now);
  // A successor is on the account because the old one ran out: it waits for headroom, it never bills credits for it.
  if (extraUsage && !spent && pass.task.spec.succeeds === undefined) {
    // Past the line is a forecast: the estimate is a fixed guess, and credits bill only once a window is full.
    const full = fullWindow(windows, added, pass.now, pass.config);
    return { quota, spill: full === null ? over : { ...full, spending: true }, pressure };
  }
  return {
    reason: { code: "quota_over_line", ...over, ...(extraUsage ? { creditsSpent: true } : {}) },
    quota,
    pressure,
  };
}

/**
 * From the amounts when they came: `c` rounds for the card, so $49.80 of $50
 * reads 100 there while credits remain. Only a daemon that predates the
 * amounts leaves the percent to decide. Last month's spend is unknown, not spent.
 */
function creditsSpent({ c, cu, cl, at }: QuotaReading, nowMs: number): boolean {
  if (!sameCreditMonth(at, nowMs / 1000)) return false;
  if (cu !== undefined && cl !== undefined) return cu >= cl;
  return (c ?? 0) >= 100;
}

/**
 * Pressure describes the machine now, so only a live, fresh status may answer
 * it; a kept status (an offline machine's) never does. Quota is judged
 * elsewhere, from every status alike.
 */
function machineFilter(machine: Machine, now: number, config: SchedulerConfig): Reason[] {
  const reasons: Reason[] = [];
  const status = liveStatus(machine);
  if (!machine.connected) reasons.push({ code: "offline" });
  else if (status === undefined || isStatusStale(status, now)) reasons.push({ code: "status_stale" });
  else {
    // Its launch gate refuses a spawn `internal_error`, which leaves the task reserved for the whole TTL.
    if (status.drn === true) reasons.push({ code: "draining" });
    // A person closed it; its daemon refuses a scheduler spawn `machine_closed` meanwhile.
    if (status.cl !== undefined) reasons.push({ code: "closed" });
    // An absent `free` is a host with no statfs answer — unknown, and the floor guards a known-full disk only.
    if (status.free !== undefined && status.free < config.minFreeMib)
      reasons.push({ code: "disk_low", freeMib: status.free });
    if (status.cpu === undefined && status.mem === undefined) reasons.push({ code: "pressure_unknown" });
    if (status.mem !== undefined && status.mem >= config.memHighPct)
      reasons.push({ code: "mem_high", memPct: status.mem });
  }
  if (machine.capabilities?.includes(CAPABILITIES.taskId) !== true) reasons.push({ code: "task_id_unsupported" });
  // A real daemon always lists `default`, so an empty list is a blob it did not write — as unknown as none.
  if (machine.exclaves === undefined || machine.exclaves.length === 0) reasons.push({ code: "exclaves_unknown" });
  return reasons;
}

/**
 * A continue task (DESIGN.md, Daemon, "Continuing a session") has one
 * acceptable target, in the clone and exclave `judge` checks. Here, the machine:
 * another is `continue_elsewhere`, and the target must be a daemon that spawns
 * the mode at all, or it would refuse the request as malformed, and one that
 * resumes the session id it noted: an older one runs `--continue`, which misses
 * a worktree spawn's conversation. A Codex continuation also wants `codexContinue`.
 */
function continueFilter(task: Task, machine: Machine): Reason[] {
  const at = task.spec.continues?.at;
  if (at === undefined) return [];
  const reasons: Reason[] = [];
  if (machine.deviceId !== at.deviceId) reasons.push({ code: "continue_elsewhere" });
  const caps = machine.capabilities;
  // A daemon without `codexContinue` refuses a Codex continuation `not_continuable` (never runs it as Claude): it waits.
  if (
    caps?.includes(CAPABILITIES.continueTask) !== true ||
    !caps.includes(CAPABILITIES.continueSession) ||
    (task.spec.agent !== undefined && !caps.includes(CAPABILITIES.codexContinue))
  )
    reasons.push({ code: "continue_unsupported" });
  return reasons;
}

/**
 * Only a daemon advertising the capability fetches a manifest; any other would
 * refuse the spawn as malformed. A pin on such a machine waits, as on one offline.
 */
/** A daemon that cannot stack would drop `baseBranch` and start from the default branch silently. */
function stackFilter(task: Task, machine: Machine): Reason[] {
  if (!mayStack(task.spec) || machine.capabilities?.includes(CAPABILITIES.baseBranch) === true) return [];
  return [{ code: "base_unsupported" }];
}

/** Where its stacking predecessor ran, while it stacks on that one's branch: its clone may already hold it. */
function stackedAt(task: Task, tasks: readonly Task[]): Placement | undefined {
  if (!mayStack(task.spec)) return undefined;
  const stack = stackOf(task, new Map(tasks.map((t) => [t.id, t])));
  return stack.on === "branch" ? stack.at : undefined;
}

function attachmentsFilter(attached: boolean, machine: Machine): Reason[] {
  if (!attached || machine.capabilities?.includes(CAPABILITIES.attachments) === true) return [];
  return [{ code: "attachments_unsupported" }];
}

/**
 * The names a task may mean (DESIGN.md, Scheduler, "Skills filter"): declared,
 * else every `/name` token of the prompt in order — any one is actionable, as
 * the seed carries the prompt after a preamble, so none is claude's first token.
 */
function skillCandidates(task: Task): readonly string[] {
  if (task.spec.skill !== undefined) return [task.spec.skill];
  // `/name` tokens by the rule the PWA picker completes (shared/src/skill-token.ts).
  return [...(task.spec.prompt ?? "").matchAll(SKILL_TOKEN)]
    .map((m) => trimSkillName(m[1] ?? ""))
    .filter((name) => isSkillName(name));
}

/**
 * The task's skills are the candidates the inventory knows, each required of a
 * candidate; unknown ones (a built-in, a plugin's, a typo) pass, and so does a
 * task with only those. The inventory is every exclave's skills, offline
 * machines included as the autocomplete counts them, plus the project skills of
 * this task's repo only: one in another repo cannot be what `/name` means here,
 * and counting it would hold back a same-named command.
 */
function knownSkills(task: Task, machines: readonly Machine[]): readonly string[] {
  const known = (skill: string): boolean =>
    machines.some(
      (m) =>
        m.exclaves?.some((x) => x.skills.includes(skill)) === true ||
        m.repos.some((r) => r.origin === task.spec.repo && r.skills?.includes(skill) === true),
    );
  return [...new Set(skillCandidates(task).filter(known))];
}

/**
 * The task's own restrictions: its pin, and the machines it avoids. `accountId` is the account the candidate bills
 * (`accountOf`); one signed in to no account matches no account pin.
 */
function placementFilter(task: Task, machine: Machine, accountId: string | null): Reason[] {
  const { pin, avoid } = task.spec;
  const reasons: Reason[] = [];
  if (pin?.deviceId !== undefined && pin.deviceId !== machine.deviceId)
    reasons.push({ code: "pin_mismatch", field: "deviceId" });
  if (pin?.account !== undefined && pin.account !== accountId) reasons.push({ code: "pin_mismatch", field: "account" });
  if (avoid?.includes(machine.deviceId) === true) reasons.push({ code: "avoided" });
  // The successor of a task whose account ran out never lands on that account, whatever its headroom reads.
  const { succeeds } = task.spec;
  if (succeeds?.trigger === "quota" && succeeds.account === accountId) {
    reasons.push({ code: "predecessor_account" });
  }
  return reasons;
}

/**
 * docs/scheduler.md, "Missing quota is unknown, never 0%": scored only on a
 * reading the account actually has. Unknown when nothing carries it, or when a
 * trimmed status from a host of it does not carry it and nothing newer than
 * that status does — the trim may have dropped exactly the reading that said
 * it was full.
 */
function accountQuota(
  accountId: string,
  machines: readonly Machine[],
  newest: ReadonlyMap<string, NewestQuota>,
): AccountQuota {
  const found = newest.get(accountId);
  for (const machine of machines) {
    const status = machine.status;
    if (status === undefined || !isQuotaTrimmed(status)) continue;
    if (!hosts(machine, accountId) || carries(machine, status, accountId)) continue;
    if (found === undefined || found.observation.at < status.at) return { known: false, why: "trimmed" };
  }
  if (found === undefined) return { known: false, why: "unobserved" };
  const windows = quotaWindows(found.observation);
  return windows.length === 0 ? { known: false, why: "unobserved" } : { known: true, newest: found, windows };
}

/**
 * When `accountId`'s quota next frees it, ms, by its newest reading: what a
 * `pause { until: "reset" }` lifts at. All-models windows only: a full
 * per-model weekly holds back that model's tasks, which routing still filters
 * once the pause lifts, not the account. Over the line in any window (one more
 * task's estimate on top of every in-flight one, judged as routing does —
 * `overLine`), the latest reset among those, since
 * an earlier one would lift the hold into a window still full; otherwise the
 * earliest reset still ahead. Null when no reading says — the account unknown
 * (`quota_unknown`'s rules), a deciding window with no reset, or every reset
 * already past, whose next one would be a guess.
 */
export function accountResetAt(
  accountId: string,
  machines: readonly Machine[],
  tasks: readonly Task[],
  now: number,
  config: SchedulerConfig,
  fleetQuota: readonly FleetQuotaEntry[] = [],
  released: ReadonlySet<string> = new Set(),
): number | null {
  const account = accountQuota(accountId, machines, newestQuotaByAccount(machines, fleetQuota));
  if (!account.known) return null;
  const resetMs = (w: QuotaWindow): number[] =>
    w.resetsAt !== undefined && w.resetsAt * 1000 > now ? [w.resetsAt * 1000] : [];
  const sharing = accountInFlight(
    {
      inFlight: holdingSlots(tasks, released),
      accountAt: (placement, agent) => accountOfPlacement(machines, placement, agent),
    },
    accountId,
  );
  const { capacity } = tierProfile(config, tierOfAccount(machines, accountId));
  const windows = account.windows.filter((w) => w.model === undefined);
  const added = estimate(config, capacity, sharing + 1);
  const over = windows.filter((w) => overLine([w], added, now, config) !== null);
  if (over.length > 0) {
    const resets = over.flatMap(resetMs);
    return resets.length === over.length ? Math.max(...resets) : null;
  }
  const resets = windows.flatMap(resetMs);
  return resets.length === 0 ? null : Math.min(...resets);
}

/** The reset of one window (a `Candidate.spill` label) on `accountId`'s newest reading, unix seconds. */
export function windowResetOf(
  accountId: string,
  machines: readonly Machine[],
  window: string,
  fleetQuota: readonly FleetQuotaEntry[] = [],
): number | undefined {
  const account = accountQuota(accountId, machines, newestQuotaByAccount(machines, fleetQuota));
  return account.known ? account.windows.find((w) => w.label === window)?.resetsAt : undefined;
}

/** What an exhausted account reads, for the leader's automatic trigger. */
export interface Exhaustion {
  readonly accountId: string;
  /** The window's label, as `Candidate.spill` carries it. */
  readonly window: string;
  /** The window's reset, ms; 0 when the reading gave none. */
  readonly reset: number;
  /** The deciding reading's time, ms, never after `now`. */
  readonly since: number;
  /** The exclave is billing credits now (extra usage on, none spent to the cap). */
  readonly spending: boolean;
}

/**
 * Whether the account `task` runs on has run out: a window the task is judged on reads full
 * (`fullWindow` at zero projected usage, so a forecast never counts), whether or not the exclave
 * spills into credits. Decided from routing's own fold (`newestQuotaByAccount`, the fleet record
 * included), and only while the machine that observed the newest reading is connected and not stale:
 * a reading whose observer is gone or asleep never moves a task (older windows merged in by
 * `mergeQuota` are not checked against their own observers). Null when unknown, trimmed or fresh.
 */
export function exhaustion(
  task: Task,
  machines: readonly Machine[],
  now: number,
  config: SchedulerConfig,
  fleetQuota: readonly FleetQuotaEntry[] = [],
): Exhaustion | null {
  const { assignment } = task;
  if (assignment === undefined) return null;
  const machine = machines.find((m) => m.deviceId === assignment.deviceId);
  const exclave = machine?.exclaves?.find((x) => x.id === assignment.exclave);
  if (machine === undefined || exclave === undefined) return null;
  const accountId = accountOf(machine, exclave, task.spec.agent);
  if (accountId === null) return null;
  const account = accountQuota(accountId, machines, newestQuotaByAccount(machines, fleetQuota));
  if (!account.known) return null;
  const observer = machines.find((m) => m.deviceId === account.newest.deviceId);
  const status = observer === undefined ? undefined : liveStatus(observer);
  if (status === undefined || isStatusStale(status, now)) return null;
  const windows = account.windows.filter((w) => windowAppliesTo(w, modelOf(task.spec)));
  const full = fullWindow(windows, () => 0, now, config);
  if (full === null) return null;
  const { observation } = account.newest;
  const resetsAt = windows.find((w) => w.label === full.window)?.resetsAt;
  return {
    accountId,
    window: full.window,
    reset: resetsAt === undefined ? 0 : resetsAt * 1000,
    since: Math.min(observation.at * 1000, now),
    spending: spillsInto(machine, exclave, task.spec.agent) && !creditsSpent(observation, now),
  };
}

/** `seatTier` is daemon-reported, so only the table's own keys answer — never one off its prototype. */
function tierProfile(config: SchedulerConfig, tier: string | undefined): TierProfile {
  return (
    (tier !== undefined && Object.hasOwn(config.tiers, tier) ? config.tiers[tier] : undefined) ?? config.unknownTier
  );
}

/** The tier any exclave signed into `accountId` reports: one account, one tier. */
function tierOfAccount(machines: readonly Machine[], accountId: string): string | undefined {
  for (const machine of machines) {
    const tier = machine.exclaves?.find((x) => x.accountId === accountId && x.seatTier !== undefined)?.seatTier;
    if (tier !== undefined) return tier;
  }
  return undefined;
}

/** The `gatedModels` family `model` names (an alias like `fable`, or an id like `claude-fable-5-1[1m]`), else null. */
function gatedModel(model: string, config: SchedulerConfig): string | null {
  const lower = model.toLowerCase();
  return config.gatedModels.find((family) => lower.includes(family)) ?? null;
}

/** An exclave or an agent login of the machine is signed in to it: the ids are disjoint by construction. */
function hosts(machine: Machine, accountId: string): boolean {
  return (
    machine.exclaves?.some((x) => x.accountId === accountId) === true ||
    machine.logins?.some((l) => l.accountId === accountId) === true
  );
}

function carries(machine: Machine, status: MachineStatus, accountId: string): boolean {
  return (
    (status.quota ?? []).some((q) => machine.exclaves?.[q.x]?.accountId === accountId) ||
    (status.lq ?? []).some((q) => machine.logins?.[q.x]?.accountId === accountId)
  );
}

/** Percent `tasks` add to a window on a tier of `capacity`: the span's estimate, scaled to the tier. */
function estimate(config: SchedulerConfig, capacity: number, tasks: number): (w: QuotaWindow) => number {
  return (w) => (config.taskEstimatePct[w.span] / capacity) * tasks;
}

/** The worst window whose projected usage crosses the line. */
function overLine(
  windows: readonly QuotaWindow[],
  added: (w: QuotaWindow) => number,
  now: number,
  config: SchedulerConfig,
): WorstWindow | null {
  return worstWindow(windows, added, now, config, (_, projectedPct) => projectedPct > config.quotaLinePct);
}

/** The worst window already reading full: an account with extra usage on spends credits there now. */
function fullWindow(
  windows: readonly QuotaWindow[],
  added: (w: QuotaWindow) => number,
  now: number,
  config: SchedulerConfig,
): WorstWindow | null {
  return worstWindow(windows, added, now, config, (readingPct) => readingPct >= 100);
}

interface WorstWindow {
  readonly window: string;
  readonly projectedPct: number;
}

/** The highest-projected window `crosses` admits; one resetting within the grace reads as empty. */
function worstWindow(
  windows: readonly QuotaWindow[],
  added: (w: QuotaWindow) => number,
  now: number,
  config: SchedulerConfig,
  crosses: (readingPct: number, projectedPct: number) => boolean,
): WorstWindow | null {
  let worst: WorstWindow | null = null;
  for (const w of windows) {
    const resetsSoon = w.resetsAt !== undefined && w.resetsAt * 1000 - now <= config.resetGraceMs;
    const readingPct = resetsSoon ? 0 : w.pct;
    const projectedPct = readingPct + added(w);
    if (crosses(readingPct, projectedPct) && (worst === null || projectedPct > worst.projectedPct)) {
      worst = { window: w.label, projectedPct };
    }
  }
  return worst;
}

/** 0 where the base lives, 0.25 on its machine in another exclave, 0.5 elsewhere (it must be pushed). */
function distance(base: Placement | undefined, at: Placement): number {
  if (base === undefined || samePlacement(base, at)) return 0;
  return base.deviceId === at.deviceId ? 0.25 : 0.5;
}

function samePlacement(a: Placement | undefined, b: Placement): boolean {
  return a !== undefined && a.deviceId === b.deviceId && a.exclave === b.exclave;
}

function cached<T>(fn: (key: string) => T): (key: string) => T {
  const cache = new Map<string, T>();
  return (key) => {
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const value = fn(key);
    cache.set(key, value);
    return value;
  };
}
