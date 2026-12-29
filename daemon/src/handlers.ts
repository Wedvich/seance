import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import type {
  AgentLoginKind,
  DespawnRequest,
  DespawnResponse,
  ErrorResponse,
  MetricsReply,
  MetricsRequest,
  MetricsSeries,
  PassCloseResponse,
  SessionDigestResponse,
  SessionViewRequest,
  SessionViewResponse,
  AvailabilityResponse,
  CustodianRequest,
  CustodianResponse,
  DeliverMessageResponse,
  MessageReceiptResponse,
  Plain,
  PushBranchErrorCode,
  PushBranchResponse,
  RepoEntry,
  RescanResponse,
  SessionEntry,
  SessionsResponse,
  SessionTagResponse,
  OwnerReplyResponse,
  SpawnRequest,
  SpawnResponse,
  TaskProgress,
  UpdateAvailable,
  UsageReply,
  UsageRequest,
  UsageResponse,
  WatchEventResponse,
} from "@seance/shared";
import {
  AGENT_NAMES,
  isMetricsRequest,
  isRecord,
  isAutonomyLevel,
  httpsUrl,
  isBranchName,
  isTaskId,
  parseAttachmentManifest,
  parseSpawnRef,
  parseDeliverMessageRequest,
  parseMessageReceiptRequest,
  parseWatchEvent,
  parsePassCloseRequest,
  parseAvailabilityRequest,
  parseCustodianRequest,
  parsePushBranchRequest,
  parseSessionDigestRequest,
  parseSessionViewRequest,
  parseSessionTagRequest,
  parseOwnerReplyRequest,
  parseUsageRequest,
  quote,
  REPLY_JSON_BUDGET,
  SCHEDULER_CLIENT,
  APP_ID,
  SCHEDULER_ID,
  withAutonomy,
  CARRIED_BRANCHES_MAX,
  prInRepo,
  prRepoKey,
} from "@seance/shared";
import {
  despawnAudit,
  passCloseAudit,
  availabilityAudit,
  custodianOwnerAudit,
  pushAudit,
  ownerReplyAudit,
  sessionViewAudit,
  type SessionViewAudit,
  sessionTagAudit,
  spawnAudit,
  type AuditSink,
  type OwnerReplyAudit,
  type CustodianOwnerAudit,
  type DespawnAudit,
  type PushAudit,
  type SpawnAudit,
  type SpawnOrigin,
} from "./audit.ts";
import {
  DespawnFailure,
  SpawnFailure,
  type Continuation,
  type DespawnResult,
  type SessionAttachments,
  type SessionBackend,
  type SpawnOutcome,
} from "./backend.ts";
import { AttachmentUnavailable } from "./attachments.ts";
import { canonical } from "./gitdir.ts";
import { log } from "./log.ts";
import type { Messages } from "./messages.ts";
import type { Watches } from "./watches.ts";
import type { Conversations, SessionTagsSource } from "./conversations.ts";
import { appSessionView, type SessionAccountOf } from "./session-view.ts";
import { PUSH_START_DEADLINE_MS, pushTaskBranch, type PushOptions } from "./push-branch.ts";
import { resolveCarried, type CarriedWant } from "./carried.ts";
import { LaunchesClosed, type SettleLaunch } from "./session-events.ts";
import type { AvailabilityOutcome, CloseMode } from "./state.ts";
import { isUpdateAvailable } from "./update-notice.ts";

export interface HandlerContext {
  readonly backend: SessionBackend;
  readonly getRepos: () => readonly RepoEntry[];
  /** Scan now, persist, re-register if the set changed; returns the fresh list. */
  readonly rescan: () => Promise<readonly RepoEntry[]>;
  /**
   * Where the audit trail goes — the daemon's stdout in production. Only the
   * transport is injectable: the formatter is applied below, and the origin is
   * a parameter of `createHandler` rather than of the context, so nothing a
   * wire-supplied payload can carry will make a spawn quiet or relabel it as
   * the human at the keyboard.
   */
  readonly auditSink: AuditSink;
  /** The local metrics store's read; absent, a `metrics` request is answered with a code, not dropped. */
  readonly metrics?: (request: MetricsRequest) => readonly MetricsSeries[];
  /** The token-usage store's page read; absent, a `usage` request is answered with a code, not dropped. */
  readonly usage?: (request: UsageRequest) => UsageResponse;
  /**
   * Task launches (`EndedTasks`): a spawn with a task id is recorded here before
   * it runs, and the `sessions` reply's `ended`, `ledgerSince` and `interrupted` come from it.
   * Absent, spawns record nothing and neither field is sent.
   */
  readonly tasks?: TaskLaunches;
  /** Present only when self-update is wired; a broadcast with no consumer is dropped here. */
  readonly updateAvailable?: (notice: UpdateAvailable) => void;
  /** Fetching a spawn's attachments (`attachments.ts`); absent, a spawn carrying any is refused. */
  readonly attachments?: TaskAttachments;
  /**
   * The leader's `pass-close` (`SessionEvents.armPassClose`): its commit point for a session's pass is
   * written, so the pane carrying the task may close at its turn's end. Absent, answered `unsupported`.
   */
  readonly armPassClose?: (taskId: string) => Promise<PassCloseResponse>;
  /**
   * The leader's `deliver-message` and `message-receipt` (`Messages.deliverRouted`, `Messages.receipt`): a routed
   * session message placed in a pane's inbox here, and the receipt for one a task here sent. Absent, answered
   * `unsupported`.
   */
  readonly messages?: Pick<Messages, "deliverRouted" | "receipt">;
  /** The watch table's intake for the leader's `watch-event` (`Watches.onEvent`). Absent, answered `unsupported`. */
  readonly watches?: Pick<Watches, "onEvent">;
  /** Session identity and tags (`conversations.ts`), for an app's `sessions` only; absent, no entry carries `tags`. */
  readonly conversations?: SessionTagsSource;
  /** The account a session runs under (`sessionAccountOf`), for an app's `SessionEntry.accountId`; absent, none. */
  readonly accountOf?: SessionAccountOf;
  /**
   * The owner's label on an untasked conversation (`Conversations.label`), for the `session-tag` op; absent, answered
   * `unsupported`. Throws when the pane listing or `conversations.json` cannot be written.
   */
  readonly sessionTag?: Conversations["label"];
  /**
   * The owner's reply into a live session (`Messages.deliverAsOwner`), for the `owner-reply` op; absent, answered
   * `unsupported`. It writes its own audit line once it has the request.
   */
  readonly ownerReply?: Messages["deliverAsOwner"];
  /**
   * The owner's read of one pane's session digest (`SessionDigests.read`), for the `session-digest` op; absent,
   * answered `unsupported`. Session text: an app alone gets it.
   */
  readonly sessionDigest?: (pane: string) => Promise<SessionDigestResponse>;
  /**
   * The owner's live view's leases (`SessionViews.request`), for the `session-view` op; absent, answered
   * `unsupported`. Its stream is session text and goes to an app alone.
   */
  readonly sessionView?: (request: SessionViewRequest) => Promise<SessionViewResponse>;
  /** Closed-to-new-work state (docs/drain.md); absent, `availability` answers `unsupported` and no spawn is gated. */
  readonly availability?: MachineAvailability;
  /**
   * The owner's acts on this machine's custodian seat (`custodian-owner.ts`), one at a time; absent, the `custodian`
   * op answers `unsupported`. Audits through the given trail; throws when a control file cannot be written.
   */
  readonly custodian?: CustodianControl;
}

export interface CustodianControl {
  readonly act: (request: CustodianRequest, audit: CustodianOwnerAudit) => Promise<CustodianResponse>;
}

export interface MachineAvailability {
  readonly closed: () => number | null;
  /** Persists, then refreshes status; `outcome` `unchanged` when nothing changed. Throws when the write fails. */
  readonly set: (
    open: boolean,
    mode: CloseMode,
  ) => Promise<{ readonly closed: number | null; readonly outcome: AvailabilityOutcome }>;
}

/** What the handlers need of `attachments.ts`, bound to the daemon's own relay origin, token and key. */
export interface TaskAttachments {
  /** Fetches, verifies and writes them; throws `AttachmentUnavailable`, leaving nothing behind. */
  readonly fetch: (taskId: string, refs: NonNullable<SpawnRequest["attachments"]>) => Promise<SessionAttachments>;
  /** Notes the worktree the task's session landed in. Best effort. */
  readonly landed: (taskId: string, worktree: string) => Promise<void>;
  /** The directories earlier tasks in `worktree` fetched, for a continuation. */
  readonly dirsFor: (worktree: string) => Promise<readonly string[]>;
}

/** What the handlers need of `EndedTasks` (`session-events.ts`). */
export interface TaskLaunches {
  /** Write-ahead: throws when the task cannot be recorded, and the spawn then must not run. */
  readonly launch: (taskId: string) => Promise<SettleLaunch>;
  /** The ledger holds the task as launched here, and no launch of it is in flight. */
  readonly launched: (taskId: string) => boolean;
  /**
   * Where the ledger noted `taskId`'s worktree, for `push-branch`; `refused` says why there is none.
   * Never from the wire: the request names a task, this machine says where it ran.
   */
  readonly worktree: (
    taskId: string,
  ) => { readonly repo: string; readonly path: string } | { readonly refused: string };
  /** The PR this launch noted (`EndedTasks.prUrl`): a pass reads its repo to tell the worktree's own from a carried one's. */
  readonly prUrl?: (taskId: string) => string | undefined;
  /**
   * Where the ledger noted `taskId`'s worktree and the session id it ran under, for a
   * continuation; `refused` says why there is none. Never from the wire: the request names a
   * task, this machine says where it ran and which conversation it was.
   */
  readonly continuation: (taskId: string) =>
    | {
        readonly repo: string;
        readonly path: string;
        readonly session: string;
        readonly exit?: number;
        readonly vanished?: true;
        readonly handedOff?: true;
        readonly continuedPr?: string;
        readonly branch?: string;
        readonly stackedOn?: string;
        /** The agent that ran it, absent for Claude: the continuation must name the same. */
        readonly agent?: AgentLoginKind;
      }
    | { readonly refused: string };
  /**
   * The daemon is about to close this task's pane itself; never judged vanished. `cancelled`: the scheduler
   * ends it by hand, so a continuation of it inherits no PR.
   */
  readonly closing: (taskId: string, cancelled?: boolean) => Promise<void>;
  /** Resolves once no launch is in flight. */
  readonly settled: () => Promise<void>;
  /**
   * Taken once a launch is accepted; the returned release is called when the spawn's reply is out, so a
   * restart's drain waits for the reply too. Absent, the drain ends with the launch.
   */
  readonly hold?: () => () => void;
  /** What the ledger holds of each launched task's PR and branch, for the scheduler's `sessions`. */
  readonly progress: () => readonly TaskProgress[];
  /**
   * Notes each dead task pane's exit status, then closes the pane (`exit-status.ts`).
   * Never throws. Absent, a dead pane stays until reap.
   */
  readonly harvestExits?: () => Promise<void>;
  /** A listing showed live panes carrying these ids: the ledger keeps their launches while they run. */
  readonly keepLive?: (carried: ReadonlySet<string>) => void;
  readonly report: (carried: ReadonlySet<string>) => {
    readonly ended: readonly string[];
    readonly ledgerSince: number;
    /** The part of `ended` a past process died launching (`SessionsResponse.interrupted`). */
    readonly interrupted?: readonly string[];
  };
}

export function isSpawnRequest(payload: unknown): payload is SpawnRequest {
  if (typeof payload !== "object" || payload === null) return false;
  const obj = payload as Record<string, unknown>;
  if (typeof obj["repo"] !== "string" || obj["repo"] === "") return false;
  if (obj["mode"] !== "worktree" && obj["mode"] !== "here" && obj["mode"] !== "continue") return false;
  for (const key of ["prompt", "title", "model", "effort", "client"]) {
    if (obj[key] !== undefined && typeof obj[key] !== "string") return false;
  }
  const { plan, autonomy } = obj;
  if (plan !== undefined && typeof plan !== "boolean") return false;
  // A closed set: the level reaches the window's environment, so only a literal of ours may.
  if (autonomy !== undefined && !isAutonomyLevel(autonomy)) return false;
  // `plan` beside a level it contradicts says two things at once; neither wins silently.
  if (withAutonomy({ autonomy, plan }) === null) return false;
  // Bounded, not just typed: it is written to the pane and echoed into every session list.
  if (obj["taskId"] !== undefined && !isTaskId(obj["taskId"])) return false;
  // Held to git's `check-ref-format` rules, and only beside worktree mode: dropped, or beside a mode
  // that makes no worktree, the session would silently start from the default branch — the hazard
  // the `baseBranch` capability exists for. Who may send it is `baseBranchRefusal`'s.
  if (obj["baseBranch"] !== undefined && (!isBranchName(obj["baseBranch"]) || obj["mode"] !== "worktree")) return false;
  // Only ever `true`, and it says the opposite of a base: both at once says two things, neither wins.
  if (obj["noBase"] !== undefined && (obj["noBase"] !== true || obj["baseBranch"] !== undefined)) return false;
  // Malformed is never dropped: a session must not start without the files it was given. A
  // continuation carries none — it finds its directories by worktree.
  if (
    obj["attachments"] !== undefined &&
    (parseAttachmentManifest(obj["attachments"]) === null || obj["mode"] === "continue")
  )
    return false;
  // `continues` is the one field of a continuation and only of one. It is a ledger key: the
  // worktree comes from this machine's own record of that task, never from the request.
  if (obj["continues"] !== undefined && !isTaskId(obj["continues"])) return false;
  // Only ever `true`: it is the drain-capable leader's word that it routes a `machine_closed` again.
  if (obj["routesClosed"] !== undefined && obj["routesClosed"] !== true) return false;
  // `codex` only: Claude is the field's absence, and anything else is refused, never started as Claude. A leader
  // sends it only to a daemon advertising `CAPABILITIES.codex` (docs/codex.md, "Phase 2"); the spawn path refuses it
  // on a machine with no `codex` block, and the driver what V1 cannot run (`codexRequestRefusal`).
  if (obj["agent"] !== undefined && obj["agent"] !== "codex") return false;
  if (
    obj["requireReportTool"] !== undefined &&
    (obj["requireReportTool"] !== true || obj["agent"] !== "codex" || obj["taskId"] === undefined)
  )
    return false;
  // The rules a well-formed continuation can still break (the scheduler's client, a task id, not itself)
  // are `continuationRefusal`'s: a malformed request answers `internal_error`, a transport code that
  // leaves the leader's task reserved, where `not_continuable` settles it.
  return (obj["mode"] === "continue") === (obj["continues"] !== undefined);
}

/** Shape only: what the id may name is the backend's to decide, and it does. */
export function isDespawnRequest(payload: unknown): payload is DespawnRequest {
  if (typeof payload !== "object" || payload === null) return false;
  const obj = payload as Record<string, unknown>;
  if (typeof obj["id"] !== "string" || obj["id"] === "") return false;
  if (obj["force"] !== undefined && typeof obj["force"] !== "boolean") return false;
  if (obj["client"] !== undefined && typeof obj["client"] !== "string") return false;
  return true;
}

/**
 * The spawn worked and the process is alive, yet it never registered: the
 * fingerprint of a startup gate no remote can answer (a trust or approval
 * dialog), which otherwise reaches the phone as a machine that simply has no
 * sessions. The screen is the only place that says *which* gate, so it rides
 * back on the ack — and only there: the seed prompt renders in that pane, and
 * prompt text is never logged.
 */
async function stuckNote(ctx: HandlerContext, handle: string | undefined): Promise<string> {
  const base = "started but never registered — it may be waiting on a prompt on that machine";
  if (handle === undefined || ctx.backend.capture === undefined) return base;
  const screen = await ctx.backend.capture(handle).catch(() => null);
  return screen === null ? base : `${base}:\n${screen}`;
}

/**
 * The list a spawn or despawn ack carries. The op already ran, so a read that
 * fails costs the list, never the answer: an error there would read as the op
 * having failed, or (a transport code) as maybe never having run.
 */
async function sessionsAfter(ctx: HandlerContext, op: string): Promise<readonly SessionEntry[]> {
  try {
    return await ctx.backend.sessions(ctx.getRepos());
  } catch (err) {
    log.warn(`${op} ran, but the session list after it could not be read: ${String(err)}`);
    return [];
  }
}

/**
 * A scheduler spawn for a task the ledger holds as launched here (DESIGN.md,
 * threat model, "Relay compromise"). A leader re-dispatches a task only on this
 * machine's proof that it never landed, so a second spawn is a dispatch made
 * from a record a relay rolled back, and nothing runs. A session still carrying
 * the id is answered `task_running` as the spawn itself would, so the leader
 * records where it runs rather than failing it.
 */
async function relaunchRefusal(
  ctx: HandlerContext,
  request: SpawnRequest,
): Promise<Extract<SpawnResponse, { readonly ok: false }> | null> {
  const { taskId } = request;
  if (request.client !== SCHEDULER_CLIENT || taskId === undefined || ctx.tasks?.launched(taskId) !== true) return null;
  const running = (await ctx.backend.sessions(ctx.getRepos())).find((s) => s.taskId === taskId);
  if (running !== undefined) {
    return { ok: false, code: "task_running", message: `task ${taskId} is already running`, id: running.id };
  }
  log.warn(`spawn refused: task ${quote(taskId)} already launched here — not run again`);
  return {
    ok: false,
    code: "task_launched",
    message: `task ${taskId} already ran on this machine, so it was not started again`,
  };
}

type SpawnRefusal = Extract<SpawnResponse, { readonly ok: false }>;

/**
 * A scheduler spawn to a machine a person closed. After the relaunch refusals, so a re-dispatch of a
 * task running here still answers `task_running` and never routes a twin elsewhere; and a live pane
 * carrying the id is looked for whatever the ledger says, for the same reason. Before anything is
 * fetched or recorded. A leader that routes `machine_closed` says so (`routesClosed`); an older one
 * would fail the task on an unknown code, so it gets `internal_error` unrecorded, as the restart
 * gate answers: the task stays reserved until its TTL, whose `sessions` read proves it never landed.
 */
async function closedRefusal(
  ctx: HandlerContext,
  request: SpawnRequest,
  scheduler: boolean,
): Promise<(SpawnRefusal & { readonly id?: string }) | null> {
  if (!scheduler || request.client !== SCHEDULER_CLIENT) return null;
  if (ctx.availability === undefined || ctx.availability.closed() === null) return null;
  const { taskId } = request;
  if (taskId !== undefined) {
    const running = (await ctx.backend.sessions(ctx.getRepos())).find((s) => s.taskId === taskId);
    if (running !== undefined) {
      return { ok: false, code: "task_running", message: `task ${taskId} is already running`, id: running.id };
    }
  }
  if (request.routesClosed === true) {
    return { ok: false, code: "machine_closed", message: "this machine is closed to new scheduled work" };
  }
  return { ok: false, code: "internal_error", message: "this machine is closed to new scheduled work" };
}

function attachmentUnavailable(message: string): SpawnRefusal {
  return { ok: false, code: "attachment_unavailable", message };
}

/**
 * Who may hand a session files: the scheduler's own task spawn, the same gate as a
 * continuation. Before anything is read, fetched or recorded.
 */
function attachmentsRefusal(ctx: HandlerContext, request: SpawnRequest, scheduler: boolean): SpawnRefusal | null {
  if (request.attachments === undefined) return null;
  if (!scheduler || request.client !== SCHEDULER_CLIENT)
    return attachmentUnavailable("only the scheduler hands a session attachments");
  if (request.taskId === undefined)
    return attachmentUnavailable("attachments need the id of the task that carries them");
  if (ctx.attachments === undefined) return attachmentUnavailable("this daemon cannot fetch attachments");
  return null;
}

/**
 * The PR a successor's spawn inherited, when the scheduler's own task spawn names it: a worktree spawn
 * sealed from the scheduler (or its own process), `client: SCHEDULER_CLIENT`, with a task id to note it
 * under. Anything else, another sender or mode included, drops the claim, never refuses it: the spawn then
 * runs as an older daemon runs it, and its session's hand-off answers `prless`. Never logs the URL.
 */
function inheritedPrOf(request: SpawnRequest, scheduler: boolean): string | undefined {
  const { inheritedPr, taskId } = request;
  if (inheritedPr === undefined) return undefined;
  const taken = scheduler && request.client === SCHEDULER_CLIENT && taskId !== undefined && request.mode === "worktree";
  // Held exact, as the ledger's reader holds `continuedPr`; a value this build reads otherwise is dropped, never refused.
  if (taken && typeof inheritedPr === "string" && httpsUrl(inheritedPr) === inheritedPr) return inheritedPr;
  log.warn(
    `spawn: ignored an inherited pull request this daemon does not take${taskId === undefined ? "" : ` (task ${quote(taskId)})`}`,
  );
  return undefined;
}

/**
 * The ref a task's spawn carries (`SpawnRequest.ref`): from the scheduler's own task spawn alone, sealed from the
 * scheduler (or its own process), `client: SCHEDULER_CLIENT`, with a task id to note it under, in any mode. Anything
 * else, or a value `parseSpawnRef` does not hold, drops the claim, never refuses it: it is display text, and the spawn
 * runs as an older daemon runs it. Never logs the value.
 */
function refOf(request: SpawnRequest, scheduler: boolean): { readonly ref: string; readonly url?: string } | undefined {
  if (request.ref === undefined) return undefined;
  const { taskId } = request;
  const held =
    scheduler && request.client === SCHEDULER_CLIENT && taskId !== undefined ? parseSpawnRef(request.ref) : undefined;
  if (held !== undefined) return held;
  log.warn(`spawn: ignored a ref this daemon does not take${taskId === undefined ? "" : ` (task ${quote(taskId)})`}`);
  return undefined;
}

/**
 * Who may start a session from another branch: the scheduler's own task spawn, the gate attachments and an
 * inherited PR have. Refused, never dropped: dropped, the session would start from the default branch.
 */
function baseBranchRefusal(request: SpawnRequest, scheduler: boolean): SpawnRefusal | null {
  if (request.baseBranch === undefined) return null;
  if (!scheduler || request.client !== SCHEDULER_CLIENT || request.taskId === undefined) {
    return { ok: false, code: "launch_error", message: "only the scheduler starts a task from another branch" };
  }
  return null;
}

function notContinuable(message: string): SpawnRefusal {
  return { ok: false, code: "not_continuable", message };
}

/**
 * Who may continue, and what a continuation names: only the scheduler's own task spawn, which
 * always carries its task id, and never the task it continues. Before the ledger is read or
 * anything recorded.
 */
function continuationRefusal(request: SpawnRequest, scheduler: boolean): SpawnRefusal | null {
  if (!scheduler || request.client !== SCHEDULER_CLIENT)
    return notContinuable("only the scheduler continues a session");
  if (request.taskId === undefined) return notContinuable("a continuation needs the id of the task that carries it");
  if (request.continues === request.taskId) return notContinuable("a task cannot continue itself");
  return null;
}

const MISSING = "\0missing";

/**
 * Whether a gone worktree's parent is the clone's own canonical `.claude/worktrees`, or is missing under a
 * canonical clone and `.claude` (a re-add creates the directories, which only land inside the clone then).
 */
async function goneSiteParentOk(clone: string, worktrees: string, path: string): Promise<boolean> {
  // Exactly `<worktrees>/<one plain name>`: not `..`, `.`, a trailing slash or a doubled separator, which git
  // would normalise to somewhere else than the path the session and its trust entry are keyed by.
  if (dirname(path) !== worktrees || path !== join(worktrees, basename(path))) return false;
  const real = (target: string): Promise<string | null> =>
    realpath(target).catch((err: unknown) =>
      err instanceof Error && "code" in err && err.code === "ENOENT" ? MISSING : null,
    );
  const parent = await real(worktrees);
  if (parent !== MISSING) return parent === worktrees;
  if ((await real(clone)) !== clone) return false;
  const dot = join(clone, ".claude");
  const dotReal = await real(dot);
  return dotReal === MISSING || dotReal === dot;
}

/**
 * The worktree a continuation resumes in, from this machine's launch ledger and checked
 * before anything is recorded or run (DESIGN.md, Daemon, "Continuing a session"): the
 * clone `repo` resolved to is the one the ledger noted, and the path is canonical and under
 * that clone's `.claude/worktrees/`, so a ledger written by anything else cannot aim a
 * session at an arbitrary directory. A gone path passes only as a direct child of a canonical
 * `.claude/worktrees/` with a noted branch, for `spawnContinued` to re-add.
 */
async function continuationSite(
  ctx: HandlerContext,
  request: SpawnRequest,
  repos: readonly RepoEntry[],
): Promise<Continuation | SpawnRefusal> {
  const site = request.continues === undefined ? undefined : ctx.tasks?.continuation(request.continues);
  if (site === undefined) return notContinuable("this machine keeps no launch record to continue from");
  if ("refused" in site) return notContinuable(site.refused);
  const entry = repos.find((r) => r.name === request.repo);
  if (entry === undefined) {
    return { ok: false, code: "repo_not_found", message: `no repo named "${request.repo}" — try a rescan` };
  }
  if (entry.path !== site.repo) {
    return notContinuable(`it ran in another clone of ${request.repo} (${site.repo}), not this one`);
  }
  // A continuation keeps its task's agent: the ledger says which ran, so a thread id never reaches `claude --resume`
  // and a Claude session id never reaches `thread/resume`, whatever the spawn's `agent` says.
  if (request.agent !== site.agent) {
    return notContinuable(
      `it ran as ${site.agent === undefined ? "Claude" : AGENT_NAMES[site.agent]}; a continuation keeps its agent`,
    );
  }
  const worktrees = join(entry.path, ".claude", "worktrees");
  const real = await canonical(site.path);
  const present = await stat(real).then(
    (info) => info.isDirectory(),
    () => false,
  );
  if (!present) {
    // `canonical` hands a missing path back unchanged, so the leaf's parent carries the symlink check; a
    // re-add (`spawnContinued`) puts the worktree back at this path, only ever a direct child of `worktrees`.
    if (!(await goneSiteParentOk(entry.path, worktrees, site.path))) {
      return notContinuable(`its noted path ${site.path} is not a worktree of ${request.repo}`);
    }
    if (site.branch === undefined) {
      return notContinuable(
        `its worktree ${site.path} is gone (removed or reaped), and no branch of it was noted to re-add it from`,
      );
    }
  } else if (real !== site.path || !real.startsWith(worktrees + sep)) {
    return notContinuable(`its noted path ${site.path} is not a worktree of ${request.repo}`);
  }
  return {
    path: site.path,
    session: site.session,
    ...(site.exit === undefined ? {} : { exit: site.exit }),
    ...(site.vanished === true ? { vanished: true as const } : {}),
    ...(site.handedOff === true ? { handedOff: true as const } : {}),
    ...(site.continuedPr === undefined ? {} : { continuedPr: site.continuedPr }),
    ...(site.branch === undefined ? {} : { branch: site.branch }),
    ...(site.stackedOn === undefined ? {} : { stackedOn: site.stackedOn }),
    ...(site.agent === undefined ? {} : { agent: site.agent }),
  };
}

async function handleSpawn(
  ctx: HandlerContext,
  audit: SpawnAudit,
  payload: unknown,
  scheduler: boolean,
  /** Settles once the transport has sent (or given up on) this reply; absent, the handler's return is as far as the hold goes. */
  replied?: Promise<unknown>,
): Promise<SpawnResponse> {
  if (!isSpawnRequest(payload)) {
    await audit.rejected("malformed request");
    return { ok: false, code: "internal_error", message: "malformed spawn request" };
  }
  await audit.request(payload);
  // `from` says who sealed the request; `client` is free text anyone can write, so it is not the gate.
  if (payload.requireReportTool === true && !scheduler) {
    await audit.rejected("only the scheduler can require a task's done tool");
    return { ok: false, code: "internal_error", message: "only the scheduler can require a task's done tool" };
  }
  if (payload.mode === "continue") {
    const refusal = continuationRefusal(payload, scheduler);
    if (refusal !== null) {
      await audit.failed("not_continuable");
      return refusal;
    }
  }
  const gate = attachmentsRefusal(ctx, payload, scheduler) ?? baseBranchRefusal(payload, scheduler);
  if (gate !== null) {
    await audit.failed(gate.code);
    return gate;
  }
  const refused = await relaunchRefusal(ctx, payload);
  if (refused !== null) {
    await audit.failed(refused.code, refused.id);
    return refused;
  }
  const closed = await closedRefusal(ctx, payload, scheduler);
  if (closed !== null) {
    await audit.failed(closed.code, closed.id);
    return closed;
  }
  // Read once: a rescan in between must not pair the spawn with another clone.
  const repos = ctx.getRepos();
  let continuation: Continuation | undefined;
  if (payload.mode === "continue") {
    const site = await continuationSite(ctx, payload, repos);
    if ("code" in site) {
      await audit.failed(site.code);
      return site;
    }
    continuation = site;
  }
  const inherited = inheritedPrOf(payload, scheduler);
  const ref = refOf(payload, scheduler);
  // Before the write-ahead record: a refused or abandoned fetch then leaves no ledger entry, and
  // the leader's TTL check proves the task never landed. Past its deadline nothing launches.
  let attachments: SessionAttachments | undefined;
  if (payload.attachments !== undefined && payload.taskId !== undefined && ctx.attachments !== undefined) {
    try {
      attachments = await ctx.attachments.fetch(payload.taskId, payload.attachments);
    } catch (err) {
      const message = err instanceof AttachmentUnavailable ? err.message : String(err);
      log.warn(`spawn refused: task ${quote(payload.taskId)} ${message}`);
      await audit.failed("attachment_unavailable");
      return attachmentUnavailable(message);
    }
  } else if (continuation !== undefined && ctx.attachments !== undefined) {
    // None found is no refusal: the transcript holds the paths, still there or reaped.
    const dirs = await ctx.attachments.dirsFor(continuation.path).catch(() => []);
    if (dirs.length > 0) attachments = { dirs, files: [] };
  }
  let settle: SettleLaunch | undefined;
  let unhold: (() => void) | undefined;
  if (payload.taskId !== undefined && ctx.tasks !== undefined) {
    try {
      settle = await ctx.tasks.launch(payload.taskId);
      unhold = ctx.tasks.hold?.();
    } catch (err) {
      // A restart in progress is no refusal: `internal_error` is a transport code, which a leader leaves
      // reserved to the TTL (`launch_error` would settle the task `failed`). Nothing was recorded or run.
      if (err instanceof LaunchesClosed) {
        await audit.failed("internal_error");
        return { ok: false, code: "internal_error", message: err.message };
      }
      // Launched unrecorded, a lost reply could later read as proof it never ran.
      log.error(`spawn refused: could not record task ${quote(payload.taskId)} before launching it: ${String(err)}`);
      await audit.failed("launch_error");
      return {
        ok: false,
        code: "launch_error",
        message: `could not record the task before launching it: ${String(err)}`,
      };
    }
  }
  try {
    let outcome: SpawnOutcome;
    try {
      outcome = await ctx.backend.spawn(payload, repos, continuation, attachments);
    } catch (err) {
      // A refusal launched nothing, except `task_running`: its session is an earlier launch of this task.
      // Neither it nor a crash starts a note: the earlier launch's stays. A crash is no verdict — a window
      // may exist — so the ledger marks it interrupted instead of reading it as ran-and-ended.
      if (err instanceof SpawnFailure) await settle?.(err.code === "task_running");
      else await settle?.(true, undefined, { unknown: true });
      throw err;
    }
    // Only a worktree has a branch of its own to watch; `here` runs in the clone itself.
    // A continuation watches the worktree it resumed, under its new task id.
    const continuedPr = continuation?.continuedPr ?? inherited;
    const stackedOn = continuation?.stackedOn ?? outcome.stackedOn;
    const entry = payload.mode !== "here" ? repos.find((r) => r.name === payload.repo) : undefined;
    await settle?.(true, {
      ...(entry === undefined
        ? {}
        : {
            site: {
              repo: entry.path,
              worktree: outcome.path,
              ...(outcome.session === undefined ? {} : { session: outcome.session }),
              ...(outcome.agent === undefined ? {} : { agent: outcome.agent }),
              ...(continuedPr === undefined ? {} : { continuedPr }),
              ...(stackedOn === undefined ? {} : { stackedOn }),
            },
          }),
      ...(outcome.server === undefined ? {} : { server: outcome.server }),
      ...(ref === undefined ? {} : { ref }),
    });
    // A continuation finds the directory by this note; `here` has no worktree, and the age prune covers it.
    if (payload.attachments !== undefined && payload.taskId !== undefined && payload.mode === "worktree") {
      await ctx.attachments?.landed(payload.taskId, outcome.path).catch((err: unknown) => {
        log.warn(`could not note the worktree of task ${quote(payload.taskId ?? "")}'s attachments: ${String(err)}`);
      });
    }
    await audit.ok(outcome);
    // The app writes this list straight into its cache, so it is read only now,
    // after the backend has watched the new window register (or give up): a
    // list sampled before that is short by the very window this ack announces.
    const found = outcome.registered;
    const sessions = await sessionsAfter(ctx, "spawn");
    const notes = [outcome.note, found ? undefined : await stuckNote(ctx, outcome.handle)];
    const note = notes.filter((n) => n !== undefined).join("\n\n");
    // Field by field rather than a spread: `handle` is backend-scoped and must not reach the wire.
    return {
      ok: true,
      window: outcome.window,
      path: outcome.path,
      ...(note === "" ? {} : { note }),
      ...(found ? {} : { pending: true as const }),
      sessions,
    };
  } catch (err) {
    if (err instanceof SpawnFailure) {
      await audit.failed(err.code, err.id);
      return { ok: false, code: err.code, message: err.message, ...(err.id === undefined ? {} : { id: err.id }) };
    }
    log.error(`spawn crashed: ${String(err)}`);
    return { ok: false, code: "internal_error", message: String(err) };
  } finally {
    // The drain waits through the reply's send where the transport says when that was.
    if (unhold !== undefined) {
      if (replied === undefined) unhold();
      else void replied.then(unhold, unhold);
    }
  }
}

/**
 * `scheduler`: sealed from the scheduler, or its own process. Such a despawn that names itself the scheduler's
 * is its cancel or mark-done (`#endSession` is its only despawn), which the ledger notes `cancelled`; any
 * other sender's claim of it only costs the continuation of that task its PR, the safe way round.
 */
async function handleDespawn(
  ctx: HandlerContext,
  audit: DespawnAudit,
  payload: unknown,
  scheduler: boolean,
): Promise<DespawnResponse> {
  if (!isDespawnRequest(payload)) {
    await audit.rejected("malformed request");
    return { ok: false, code: "internal_error", message: "malformed despawn request" };
  }
  await audit.request(payload);
  if (ctx.backend.despawn === undefined) {
    await audit.failed("internal_error");
    return { ok: false, code: "internal_error", message: "this machine's session backend cannot despawn" };
  }
  let result: DespawnResult;
  const tasks = ctx.tasks;
  const byScheduler = scheduler && payload.client === SCHEDULER_CLIENT;
  try {
    result = await ctx.backend.despawn(payload.id, {
      force: payload.force === true,
      ...(tasks === undefined ? {} : { closing: (id: string) => tasks.closing(id, byScheduler) }),
    });
  } catch (err) {
    if (err instanceof DespawnFailure) {
      await audit.failed(err.code);
      return { ok: false, code: err.code, message: err.message };
    }
    log.error(`despawn crashed: ${String(err)}`);
    await audit.failed("internal_error");
    return { ok: false, code: "internal_error", message: String(err) };
  }
  await audit.ok(result);
  // After the outcome, so the list the caller caches no longer holds the window.
  // Outside the try: a listing that fails must not audit a done despawn as failed.
  const sessions = await sessionsAfter(ctx, "despawn");
  return { ok: true, window: result.window, outcome: result.outcome, sessions };
}

/**
 * `push-branch` (DESIGN.md, "Passing to a successor"): the scheduler asking the machine that ran a task to push its
 * worktree branch. Only the scheduler's seal, and only for a task this machine's own launch ledger noted a worktree
 * of, in a clone it still scans and under that clone's `.claude/worktrees/` — so a request names a task, never a
 * path, a repo or a remote. Replies and audit lines carry codes and a short tip, never a branch or a URL.
 */
async function handlePushBranch(
  ctx: HandlerContext,
  audit: PushAudit,
  payload: unknown,
  scheduler: boolean,
): Promise<PushBranchResponse> {
  if (!scheduler) return { ok: false, code: "invalid_request", message: "only the scheduler pushes a task's branch" };
  const request = parsePushBranchRequest(payload);
  if (request === null) {
    await audit.malformed();
    return { ok: false, code: "invalid_request", message: "malformed push-branch request" };
  }
  return pushForTask(
    ctx,
    audit,
    request.taskId,
    {
      ...(request.expect === undefined ? {} : { expect: request.expect }),
      startDeadlineMs: PUSH_START_DEADLINE_MS,
    },
    request.carried ?? [],
  );
}

/**
 * `push-branch`'s body, shared by the scheduler's request and a session's own pass (`pass_to_successor`):
 * the task's worktree is the one its launch ledger noted, found again under its repo's worktrees, never a
 * path from the wire. `audit` names who asked.
 */
export async function pushForTask(
  ctx: Pick<HandlerContext, "tasks" | "getRepos">,
  audit: PushAudit,
  taskId: string,
  options: Omit<PushOptions, "carried">,
  wants: readonly CarriedWant[] = [],
): Promise<PushBranchResponse> {
  const refuse = async (code: PushBranchErrorCode, message: string): Promise<PushBranchResponse> => {
    await audit.refused(taskId, code);
    return { ok: false, code, message };
  };
  const site = ctx.tasks?.worktree(taskId);
  if (site === undefined || "refused" in site)
    return refuse("not_launched", "the task has no worktree on this machine");
  const entry = ctx.getRepos().find((r) => r.path === site.repo);
  if (entry === undefined) return refuse("not_launched", "the task's repo is no longer scanned here");
  const real = await canonical(site.path);
  if (real !== site.path || !real.startsWith(join(entry.path, ".claude", "worktrees") + sep)) {
    return refuse("not_launched", "the task's worktree is not under its repo's worktrees");
  }
  if (wants.length > CARRIED_BRANCHES_MAX)
    return refuse("too_many_branches", "the pass carries more branches than it may");
  const resolved = resolveCarried(ctx.getRepos(), entry, wants);
  if (!resolved.ok) {
    await audit.refused(taskId, resolved.code);
    const message =
      resolved.code === "branch_ambiguous"
        ? "more than one clone could hold a carried branch"
        : resolved.code === "invalid_request"
          ? "two carried branches name the same repo"
          : "a carried branch's repo is not on this machine";
    return { ok: false, code: resolved.code, message, ...(resolved.repo === undefined ? {} : { repo: resolved.repo }) };
  }
  // A PR the launch noted in another repo is a carried branch's, not this worktree's: its branch needs no upstream here.
  const notedPr = ctx.tasks?.prUrl?.(taskId);
  const notedRepo = notedPr === undefined ? null : prRepoKey(notedPr);
  const ownPr =
    options.hasPr === true && (notedRepo === null || entry.origin === undefined || prInRepo(notedRepo, entry.origin));
  const reply = await pushTaskBranch(
    { repo: entry.name, path: real },
    { ...options, hasPr: ownPr, ...(resolved.sites.length === 0 ? {} : { carried: resolved.sites }) },
  );
  const nameOf = (repo: string): string => {
    const clone = resolved.sites.find((carried) => carried.repo === repo)?.clone;
    return ctx.getRepos().find((r) => r.path === clone)?.name ?? "-";
  };
  if (!reply.ok) {
    await audit.done(taskId, reply.repo === undefined ? entry.name : nameOf(reply.repo), reply.code, undefined);
    return reply;
  }
  await audit.done(
    taskId,
    entry.name,
    reply.remoteBranch === undefined ? "skipped" : reply.pushed ? "pushed" : "unchanged",
    reply.tip,
  );
  for (const pushed of reply.carried ?? []) {
    // oxlint-disable-next-line no-await-in-loop -- one audit line per site, in order
    await audit.done(taskId, nameOf(pushed.repo), pushed.pushed ? "pushed" : "unchanged", pushed.tip);
  }
  return reply;
}

/**
 * `pass-close`: only the scheduler may say a session's pass reached its commit point. The close is the
 * daemon's own, at that pane's turn end (`session-events.ts`), so nothing here names a pane or runs a command.
 */
async function handlePassClose(
  ctx: HandlerContext,
  audit: ReturnType<typeof passCloseAudit>,
  payload: unknown,
  scheduler: boolean,
): Promise<PassCloseResponse> {
  if (!scheduler) return { ok: false, code: "invalid_request", message: "only the scheduler arms a pass's close" };
  const request = parsePassCloseRequest(payload);
  if (request === null) {
    await audit(null, "invalid_request");
    return { ok: false, code: "invalid_request", message: "malformed pass-close request" };
  }
  if (ctx.armPassClose === undefined) {
    return { ok: false, code: "unsupported", message: "this daemon runs no session-event ingest" };
  }
  const reply = await ctx.armPassClose(request.taskId);
  await audit(request.taskId, reply.ok ? "armed" : reply.code);
  return reply;
}

/**
 * `deliver-message`: only the scheduler may forward a session message here. The pane is found through this
 * daemon's own pane map and launch ledger (`Messages.deliverRouted`), never from the wire, and the text is audited
 * nowhere.
 */
async function handleDeliverMessage(
  ctx: HandlerContext,
  payload: unknown,
  scheduler: boolean,
): Promise<DeliverMessageResponse> {
  if (!scheduler) return { ok: false, code: "invalid_request", message: "only the scheduler delivers messages" };
  const request = parseDeliverMessageRequest(payload);
  if (request === null) return { ok: false, code: "invalid_request", message: "malformed deliver-message request" };
  if (ctx.messages === undefined) return { ok: false, code: "unsupported", message: "this daemon runs no messaging" };
  return ctx.messages.deliverRouted(request);
}

/** `message-receipt`: only the scheduler may say what became of a message this machine's task sent. */
async function handleMessageReceipt(
  ctx: HandlerContext,
  payload: unknown,
  scheduler: boolean,
): Promise<MessageReceiptResponse> {
  if (!scheduler) return { ok: false, code: "invalid_request", message: "only the scheduler sends receipts" };
  const request = parseMessageReceiptRequest(payload);
  if (request === null) return { ok: false, code: "invalid_request", message: "malformed message-receipt request" };
  if (ctx.messages === undefined) return { ok: false, code: "unsupported", message: "this daemon runs no messaging" };
  return ctx.messages.receipt(request);
}

/**
 * `watch-event`: only the scheduler tells a daemon what became of a GitHub target one of its sessions watches. The
 * sender and the shape are checked here; the watch table (`watches.ts`) binds each event to a pane by the watch id it
 * minted, places the note and answers which ids it delivered. A daemon with no table answers `unsupported`, so the
 * leader keeps every event unacknowledged.
 */
async function handleWatchEvent(
  ctx: HandlerContext,
  payload: unknown,
  scheduler: boolean,
): Promise<WatchEventResponse> {
  if (!scheduler) return { ok: false, code: "invalid_request", message: "only the scheduler sends watch events" };
  const parsed = parseWatchEvent(payload);
  if (parsed === null) return { ok: false, code: "invalid_request", message: "malformed watch-event request" };
  if (ctx.watches === undefined) return { ok: false, code: "unsupported", message: "this daemon keeps no watches" };
  return ctx.watches.onEvent(parsed);
}

/**
 * `availability`: close this machine to new scheduled work, or reopen it. Only an app may say so, on the
 * relay leg: never the scheduler (a leader must not close a machine), never the local socket. It writes the
 * machine's own sticky `closed` and refreshes `status`. A plain close starts the drain; `soft` closes without one (a later
 * plain close then starts it, outcome `drain_started`); `now` moves the drain ask's interrupt deadline to now. Both are ignored on an open.
 */
async function handleAvailability(
  ctx: HandlerContext,
  audit: ReturnType<typeof availabilityAudit>,
  payload: unknown,
  from: string | undefined,
  origin: SpawnOrigin,
): Promise<AvailabilityResponse> {
  if (origin !== "relay" || from !== APP_ID) {
    await audit(null, "refused");
    return { ok: false, code: "refused", message: "only an app may open or close a machine" };
  }
  const request = parseAvailabilityRequest(payload);
  if (request === null) {
    await audit(null, "invalid_request");
    return { ok: false, code: "invalid_request", message: "malformed availability request" };
  }
  if (ctx.availability === undefined) {
    await audit(request.open, "unsupported", request.now, request.soft);
    return { ok: false, code: "unsupported", message: "this daemon cannot be closed" };
  }
  try {
    const mode: CloseMode = request.soft === true ? "soft" : request.now === true ? "now" : "drain";
    const { closed, outcome } = await ctx.availability.set(request.open, mode);
    await audit(request.open, outcome, request.now, request.soft);
    return { ok: true, closed };
  } catch (err) {
    await audit(request.open, "internal_error", request.now, request.soft);
    log.error(`availability: could not save state: ${String(err)}`);
    return { ok: false, code: "internal_error", message: "could not save this machine's state" };
  }
}

/**
 * `custodian`: round now, pause or resume this machine's custodian seat (docs/custodian.md C45, C47). The owner's act,
 * as `availability` is: only an app, on the relay leg, never the scheduler or the local socket (the shell has its own
 * verbs, `seance custodian round | pause | resume`, which run the same code from files).
 */
async function handleCustodian(
  ctx: HandlerContext,
  audit: CustodianOwnerAudit,
  payload: unknown,
  from: string | undefined,
  origin: SpawnOrigin,
): Promise<CustodianResponse> {
  if (origin !== "relay" || from !== APP_ID) {
    await audit.refused(null, "refused");
    return { ok: false, code: "refused", message: "only an app may control the custodian" };
  }
  const request = parseCustodianRequest(payload);
  if (request === null) {
    await audit.refused(null, "invalid_request");
    return { ok: false, code: "invalid_request", message: "malformed custodian request" };
  }
  if (ctx.custodian === undefined) {
    await audit.refused(request.act, "unsupported");
    return { ok: false, code: "unsupported", message: "this daemon has no custodian control" };
  }
  try {
    return await ctx.custodian.act(request, audit);
  } catch (err) {
    await audit.refused(request.act, "internal_error");
    log.error(`custodian: could not write its control files: ${String(err)}`);
    return { ok: false, code: "internal_error", message: "could not write the custodian's control files" };
  }
}

const SESSION_TAG_MESSAGES = {
  unsupported: "this daemon keeps no session labels",
  ended: "that session is gone",
  tasked: "a session running a task is named by its task",
  moved: "that pane now holds another session",
  unverified: "that session's conversation is not verified",
  ambiguous: "more than one session claims that conversation",
} as const;

/**
 * `session-tag`: the owner names (or, with `""`, unnames) an untasked conversation (DESIGN.md, "Session identity", "The owner's label"). The owner's
 * act, as `availability` is: only an app, on the relay leg, never the scheduler, the local socket or MCP. The act
 * re-checks the pane and the conversation's one verified claimant (`Conversations.label`).
 */
async function handleSessionTag(
  ctx: HandlerContext,
  audit: ReturnType<typeof sessionTagAudit>,
  payload: unknown,
  from: string | undefined,
  origin: SpawnOrigin,
): Promise<SessionTagResponse> {
  if (origin !== "relay" || from !== APP_ID) {
    await audit(false, "refused");
    return { ok: false, code: "refused", message: "only an app may name a session" };
  }
  const request = parseSessionTagRequest(payload);
  if (request === null) {
    await audit(false, "invalid_request");
    return { ok: false, code: "invalid_request", message: "malformed session-tag request" };
  }
  if (ctx.sessionTag === undefined) {
    await audit(true, "unsupported");
    return { ok: false, code: "unsupported", message: SESSION_TAG_MESSAGES.unsupported };
  }
  try {
    const outcome = await ctx.sessionTag(request.pane, request.session, request.value);
    if (!outcome.ok) {
      await audit(true, outcome.code);
      return { ok: false, code: outcome.code, message: SESSION_TAG_MESSAGES[outcome.code] };
    }
    await audit(true, request.value === "" ? "cleared" : "set");
    return { ok: true, value: request.value };
  } catch (err) {
    await audit(true, "internal_error");
    // The error is a pane listing's or a file write's; neither carries the label.
    log.error(`session-tag: could not act: ${String(err)}`);
    return { ok: false, code: "internal_error", message: "could not save the session's label" };
  }
}

const OWNER_REPLY_MESSAGES = {
  unsupported: "this daemon runs no messaging",
  unknown: "no such session here",
  ended: "that session has ended",
  starting: "that session is still starting: try again in a moment",
  tasked: "that session runs a task: reply to it by its task",
  moved: "that pane now holds another session",
  unverified: "that session's conversation is not verified",
  ambiguous: "more than one session claims that conversation",
  too_long: "the reply is longer than 8 KiB",
  rate_limited: "too many replies to this machine: wait a minute",
  stopping: "this daemon is stopping",
} as const;

/**
 * `owner-reply`: the owner's text into one live session here (docs/pwa-reply.md). The owner's sealed act, as
 * `session-tag` is: only an app, on the relay leg, never the scheduler, the local socket, the broker or MCP; parsed into
 * a fresh value. Delivery, its re-checks, the rate and the de-duplication are `Messages.deliverAsOwner`'s.
 */
async function handleOwnerReply(
  ctx: HandlerContext,
  audit: OwnerReplyAudit,
  payload: unknown,
  from: string | undefined,
  origin: SpawnOrigin,
): Promise<OwnerReplyResponse> {
  if (origin !== "relay" || from !== APP_ID) {
    await audit({ to: null, bytes: null, waiting: null, outcome: "refused" });
    return { ok: false, code: "refused", message: "only an app may reply to a session" };
  }
  const request = parseOwnerReplyRequest(payload);
  if (request === null) {
    await audit({ to: null, bytes: null, waiting: null, outcome: "invalid_request" });
    return { ok: false, code: "invalid_request", message: "malformed owner-reply request" };
  }
  const to = "task" in request.target ? request.target.task : "untasked";
  if (ctx.ownerReply === undefined) {
    await audit({ to, bytes: null, waiting: null, outcome: "unsupported" });
    return { ok: false, code: "unsupported", message: OWNER_REPLY_MESSAGES.unsupported };
  }
  try {
    const outcome = await ctx.ownerReply(request);
    if (outcome.ok) return outcome;
    return { ...outcome, message: OWNER_REPLY_MESSAGES[outcome.code] };
  } catch (err) {
    await audit({ to, bytes: null, waiting: null, outcome: "internal_error" });
    // Its class alone: a pane listing's or a session file's message could carry tmux's text or a path.
    log.error(`owner-reply: could not act (${err instanceof Error ? err.name : typeof err})`);
    return { ok: false, code: "internal_error", message: "could not deliver the reply" };
  }
}

/**
 * `session-digest`: one pane's session digest for the owner (docs/session-view.md V1). A read, not an act, that hands
 * session text out, so only an app on the relay leg gets it, never the scheduler, the local socket or MCP. Audited by
 * the request line alone (`auditRequest`): nothing about the pane or the reply goes on it.
 */
async function handleSessionDigest(
  ctx: HandlerContext,
  payload: unknown,
  from: string | undefined,
  origin: SpawnOrigin,
): Promise<SessionDigestResponse> {
  if (origin !== "relay" || from !== APP_ID) {
    return { ok: false, code: "refused", message: "only an app may read a session's digest" };
  }
  const request = parseSessionDigestRequest(payload);
  if (request === null) return { ok: false, code: "invalid_request", message: "malformed session-digest request" };
  if (ctx.sessionDigest === undefined) {
    return { ok: false, code: "unsupported", message: "this daemon keeps no session digests" };
  }
  try {
    return await ctx.sessionDigest(request.pane);
  } catch (err) {
    // Its class alone: a message could carry a pane's or tmux's text, and text never reaches a log.
    log.error(`session-digest: could not read (${err instanceof Error ? err.name : typeof err})`);
    return { ok: false, code: "internal_error", message: "could not read the session's digest" };
  }
}

/**
 * The owner's live view (docs/session-view.md D4): open, renew or close one lease on a pane's level-2 stream. The
 * owner's sealed act: honoured only sealed `from: "app"` on the relay leg, parsed fresh, audited without a pane or
 * lease. It decides only whether a pane's events are sent to the app; it binds, routes, moves and settles nothing.
 */
async function handleSessionView(
  ctx: HandlerContext,
  audit: SessionViewAudit,
  payload: unknown,
  from: string | undefined,
  origin: SpawnOrigin,
): Promise<SessionViewResponse> {
  if (origin !== "relay" || from !== APP_ID) {
    await audit({ op: null, outcome: "refused" });
    return { ok: false, code: "refused", message: "only an app may open a session's view" };
  }
  const request = parseSessionViewRequest(payload);
  if (request === null) {
    await audit({ op: null, outcome: "invalid_request" });
    return { ok: false, code: "invalid_request", message: "malformed session-view request" };
  }
  if (ctx.sessionView === undefined) {
    await audit({ op: request.op, outcome: "unsupported" });
    return { ok: false, code: "unsupported", message: "this daemon streams no session views" };
  }
  let reply: SessionViewResponse;
  try {
    reply = await ctx.sessionView(request);
  } catch (err) {
    // Its class alone: a message could carry a pane's or tmux's text, and text never reaches a log.
    log.error(`session-view: could not answer (${err instanceof Error ? err.name : typeof err})`);
    reply = { ok: false, code: "internal_error", message: "could not answer the view request" };
  }
  if (request.op !== "renew" || !reply.ok) await audit({ op: request.op, outcome: reply.ok ? "ok" : reply.code });
  return reply;
}

/**
 * One decimal: the units are whole percent, MiB and KiB/s, and a rollup's
 * average otherwise serializes to seventeen digits — a third of the reply.
 */
function roundedPoint([ts, value]: readonly [number, number]): readonly [number, number] {
  return [ts, Math.round(value * 10) / 10];
}

function rounded(series: readonly MetricsSeries[]): readonly MetricsSeries[] {
  return series.map((s) => ({ ...s, points: s.points.map(roundedPoint) }));
}

function handleMetrics(ctx: HandlerContext, payload: unknown): MetricsReply {
  if (!isMetricsRequest(payload)) {
    return { ok: false, code: "invalid_request", message: "malformed metrics request" };
  }
  if (ctx.metrics === undefined) {
    return { ok: false, code: "internal_error", message: "this daemon keeps no metrics" };
  }
  return { series: rounded(ctx.metrics(payload)) };
}

/** A read of the daemon's own usage rows (DESIGN.md, Daemon, "Token usage"): rows only, never a path or a line. */
function handleUsage(ctx: HandlerContext, payload: unknown): UsageReply {
  const request = parseUsageRequest(payload);
  if (request === null) return { ok: false, code: "invalid_request", message: "malformed usage request" };
  if (ctx.usage === undefined) return { ok: false, code: "internal_error", message: "this daemon keeps no usage" };
  return ctx.usage(request);
}

/**
 * Every op, not just spawn: with a stolen PSK, "something enumerated my
 * sessions at 3am" is the same signal as "something spawned" — and the origin
 * is on this line for the same reason it is on the spawn lines.
 */
async function auditRequest(ctx: HandlerContext, origin: SpawnOrigin, op: string, id: string): Promise<void> {
  await ctx.auditSink(`audit request origin=${origin} op=${quote(op)} id=${quote(id)}`);
}

/**
 * `ended` is reckoned from this reply's own `sessions`, not a second tmux read:
 * a session ending between two reads would otherwise be in neither, which is
 * what proves a spawn never landed. `interrupted` is the part of `ended` a past
 * process died launching, and goes with it.
 *
 * Only the scheduler waits out a launch in flight, which is what makes the two
 * fields a proof (DESIGN.md, "Session events"), and only it gets them. A spawn
 * can run for a minute; a PWA refresh or an MCP `get_sessions` behind it would
 * time out at `OP_TIMEOUT_MS.sessions` for fields it never reads. `progress`
 * is the leader's to read too, and is sent on the same side, trimmed to fit.
 *
 * Dead task panes are harvested after the listing and before `progress` is
 * read, for every caller. A dead pane is not listed (tmux gives it no cwd), so
 * a pane dying before the listing is harvested, its exit in `progress`; one
 * dying after was listed alive. Harvested first instead, a pane dying between
 * the two reads would be in neither — the leader would settle it `done`.
 */
async function listSessions(ctx: HandlerContext, scheduler: boolean): Promise<SessionsResponse> {
  if (scheduler) await ctx.tasks?.settled();
  const sessions = await ctx.backend.sessions(ctx.getRepos());
  const carried = new Set(sessions.flatMap((s) => s.taskId ?? []));
  // Every caller's listing, not only the scheduler's sweep: a session outliving its task's record still gets listed.
  ctx.tasks?.keepLive?.(carried);
  await ctx.tasks?.harvestExits?.();
  const at = Date.now();
  // Tags and `live` never on a scheduler-sealed reply: the leader has no use for them, and they would reach no one
  // else through it.
  if (!scheduler) return { sessions: await withTags(ctx.conversations, sessions, ctx.accountOf), at };
  if (ctx.tasks === undefined) return { sessions, at };
  const { ended, ledgerSince, interrupted } = ctx.tasks.report(carried);
  const base: SessionsResponse = {
    sessions,
    at,
    ...(ended.length === 0 ? {} : { ended }),
    ledgerSince,
    ...(interrupted === undefined || interrupted.length === 0 ? {} : { interrupted }),
  };
  return fitProgress(base, ctx.tasks.progress());
}

async function withTags(
  source: SessionTagsSource | undefined,
  sessions: readonly SessionEntry[],
  accountOf: SessionAccountOf | undefined,
): Promise<readonly SessionEntry[]> {
  // Tags and live state are display: a failed sweep shows what the table already held, never fails the reply.
  await source?.sweep().catch(() => {});
  return appSessionView(source, sessions, accountOf);
}

const PROGRESS_KEY_BYTES = Buffer.byteLength(',"progress":[]', "utf8");
const TRIMMED_KEY_BYTES = Buffer.byteLength(',"progressTrimmed":', "utf8");

/**
 * `base` with `progress`, dropped to fit `budget` and the count recorded in
 * `progressTrimmed`. `at` is the last change, not the last look, so an open PR
 * untouched for days has the oldest `at` and is what a takeover needs most:
 * merged entries go first (finished; a missed one costs a re-read), then the
 * rest oldest first. Survivors keep their order.
 */
export function fitProgress(
  base: SessionsResponse,
  progress: readonly TaskProgress[],
  budget: number = REPLY_JSON_BUDGET,
): SessionsResponse {
  if (progress.length === 0) return base;
  const sized = progress.map((entry, index) => ({
    entry,
    index,
    bytes: Buffer.byteLength(JSON.stringify(entry), "utf8"),
  }));
  const baseBytes = Buffer.byteLength(JSON.stringify(base), "utf8");
  let kept = sized.length;
  let sum = sized.reduce((total, item) => total + item.bytes, 0);
  let dropped = 0;
  const total = (): number =>
    baseBytes +
    (kept === 0 ? 0 : PROGRESS_KEY_BYTES + sum + kept - 1) +
    (dropped === 0 ? 0 : TRIMMED_KEY_BYTES + String(dropped).length);
  const order = sized.toSorted(
    (a, b) => Number(b.entry.merged === true) - Number(a.entry.merged === true) || a.entry.at - b.entry.at,
  );
  const gone = new Set<number>();
  for (const item of order) {
    if (total() <= budget) break;
    gone.add(item.index);
    kept -= 1;
    sum -= item.bytes;
    dropped += 1;
  }
  const survivors = progress.filter((_, index) => !gone.has(index));
  return {
    ...base,
    ...(survivors.length === 0 ? {} : { progress: survivors }),
    ...(dropped === 0 ? {} : { progressTrimmed: dropped }),
  };
}

/** The ops the scheduler dispatches, typed, for a caller inside this process. */
export interface LocalOps {
  readonly sessions: () => Promise<SessionsResponse | ErrorResponse>;
  readonly spawn: (payload: unknown) => Promise<SpawnResponse | ErrorResponse>;
  readonly despawn: (payload: unknown) => Promise<DespawnResponse | ErrorResponse>;
  readonly pushBranch: (payload: unknown) => Promise<PushBranchResponse | ErrorResponse>;
  readonly passClose: (payload: unknown) => Promise<PassCloseResponse | ErrorResponse>;
  readonly deliverMessage: (payload: unknown) => Promise<DeliverMessageResponse | ErrorResponse>;
  readonly messageReceipt: (payload: unknown) => Promise<MessageReceiptResponse | ErrorResponse>;
  readonly watchEvent: (payload: unknown) => Promise<WatchEventResponse | ErrorResponse>;
}

/**
 * The leader reaching its own machine (`termFleet` in `leader-adapters.ts`): the same validation,
 * backend and audit lines as `createHandler`, under the caller's origin. No
 * `Plain` goes in, so nothing but these ops (spawn, despawn, push-branch, pass-close, deliver-message, message-receipt, watch-event)
 * can be asked for.
 */
export function createLocalOps(ctx: HandlerContext, origin: SpawnOrigin): LocalOps {
  const audit = spawnAudit(origin, ctx.auditSink);
  const despawnTrail = despawnAudit(origin, ctx.auditSink);
  const pushTrail = pushAudit(origin, ctx.auditSink);
  const passCloseTrail = passCloseAudit(origin, ctx.auditSink);
  // No `Plain` id to join on: a spawn's request line carries its task id, which the
  // spawn lines after it and the scheduler's task both name; the rest get a fresh one.
  const run = async <T>(op: string, id: string, body: () => Promise<T>): Promise<T | ErrorResponse> => {
    await auditRequest(ctx, origin, op, id);
    return guarded(op, body);
  };
  return {
    // Every caller of these is the scheduler: `termFleet` in `leader-adapters.ts` is the only one.
    sessions: () => run("sessions", crypto.randomUUID(), () => listSessions(ctx, true)),
    spawn: (payload) => {
      const taskId = isRecord(payload) && isTaskId(payload["taskId"]) ? payload["taskId"] : crypto.randomUUID();
      // The reply is a return value here: handed over once the handler is done.
      const replied = Promise.withResolvers<void>();
      return run("spawn", taskId, () => handleSpawn(ctx, audit, payload, true, replied.promise)).finally(() =>
        replied.resolve(),
      );
    },
    despawn: (payload) => run("despawn", crypto.randomUUID(), () => handleDespawn(ctx, despawnTrail, payload, true)),
    pushBranch: (payload) =>
      run("push-branch", crypto.randomUUID(), () => handlePushBranch(ctx, pushTrail, payload, true)),
    passClose: (payload) =>
      run("pass-close", crypto.randomUUID(), () => handlePassClose(ctx, passCloseTrail, payload, true)),
    deliverMessage: (payload) =>
      run("deliver-message", crypto.randomUUID(), () => handleDeliverMessage(ctx, payload, true)),
    messageReceipt: (payload) =>
      run("message-receipt", crypto.randomUUID(), () => handleMessageReceipt(ctx, payload, true)),
    watchEvent: (payload) => run("watch-event", crypto.randomUUID(), () => handleWatchEvent(ctx, payload, true)),
  };
}

/** A handler that throws still answers, with a code — for the relay leg and local ops alike. */
async function guarded<T>(op: string, body: () => Promise<T>): Promise<T | ErrorResponse> {
  try {
    return await body();
  } catch (err) {
    log.error(`handler for ${quote(op)} crashed: ${String(err)}`);
    return { ok: false, code: "internal_error", message: String(err) };
  }
}

/**
 * Routes decrypted request ops to their implementations and wraps the reply.
 * `origin` tags everything this handler audits; the daemon builds one per
 * inbound surface over a single shared context, so the relay and the local op
 * socket run the same code and stay distinguishable in the log. `from` is the
 * envelope's sealer, AAD-bound: the relay leg passes it, and the local socket,
 * which no scheduler reaches, has none.
 */
export function createHandler(
  ctx: HandlerContext,
  origin: SpawnOrigin = "relay",
): (plain: Plain, from?: string, replied?: Promise<unknown>) => Promise<Plain | null> {
  const audit = spawnAudit(origin, ctx.auditSink);
  const despawnTrail = despawnAudit(origin, ctx.auditSink);
  const pushTrail = pushAudit(origin, ctx.auditSink);
  const passCloseTrail = passCloseAudit(origin, ctx.auditSink);
  const availabilityTrail = availabilityAudit(origin, ctx.auditSink);
  const custodianTrail = custodianOwnerAudit(origin, ctx.auditSink);
  const sessionTagTrail = sessionTagAudit(origin, ctx.auditSink);
  const ownerReplyTrail = ownerReplyAudit(ctx.auditSink);
  const sessionViewTrail = sessionViewAudit(ctx.auditSink);
  return async (plain: Plain, from?: string, replied?: Promise<unknown>): Promise<Plain | null> => {
    await auditRequest(ctx, origin, plain.op, plain.id);

    const reply = (payload: unknown): Plain => ({
      id: crypto.randomUUID(),
      ts: Date.now(),
      op: plain.op,
      re: plain.id,
      payload,
    });

    // Null is "no reply at all"; anything else is wrapped as the op's answer.
    const answer = async (): Promise<{ readonly payload: unknown } | null> => {
      switch (plain.op) {
        case "sessions":
          return { payload: await listSessions(ctx, from === SCHEDULER_ID) };
        case "spawn":
          return { payload: await handleSpawn(ctx, audit, plain.payload, from === SCHEDULER_ID, replied) };
        case "despawn":
          return { payload: await handleDespawn(ctx, despawnTrail, plain.payload, from === SCHEDULER_ID) };
        case "push-branch":
          return { payload: await handlePushBranch(ctx, pushTrail, plain.payload, from === SCHEDULER_ID) };
        case "pass-close":
          return { payload: await handlePassClose(ctx, passCloseTrail, plain.payload, from === SCHEDULER_ID) };
        case "deliver-message":
          return { payload: await handleDeliverMessage(ctx, plain.payload, from === SCHEDULER_ID) };
        case "message-receipt":
          return { payload: await handleMessageReceipt(ctx, plain.payload, from === SCHEDULER_ID) };
        case "watch-event":
          return { payload: await handleWatchEvent(ctx, plain.payload, from === SCHEDULER_ID) };
        case "availability":
          return { payload: await handleAvailability(ctx, availabilityTrail, plain.payload, from, origin) };
        case "custodian":
          return { payload: await handleCustodian(ctx, custodianTrail, plain.payload, from, origin) };
        case "session-tag":
          return { payload: await handleSessionTag(ctx, sessionTagTrail, plain.payload, from, origin) };
        case "owner-reply":
          return { payload: await handleOwnerReply(ctx, ownerReplyTrail, plain.payload, from, origin) };
        case "session-digest":
          return { payload: await handleSessionDigest(ctx, plain.payload, from, origin) };
        case "session-view":
          return { payload: await handleSessionView(ctx, sessionViewTrail, plain.payload, from, origin) };
        case "metrics":
          return { payload: handleMetrics(ctx, plain.payload) };
        case "usage":
          return { payload: handleUsage(ctx, plain.payload) };
        case "rescan": {
          const repos = await ctx.rescan();
          const payload: RescanResponse = { repos, scannedAt: Date.now() };
          return { payload };
        }
        case "update-available": {
          // Fire-and-forget: never replied to. The payload is advisory — the
          // updater verifies against its own origin — so shape is all to check.
          if (isUpdateAvailable(plain.payload)) ctx.updateAvailable?.(plain.payload);
          else log.warn("dropped malformed update-available payload");
          return null;
        }
        default:
          log.warn(`ignoring unknown op ${quote(plain.op)}`);
          return null;
      }
    };
    const out = await guarded(plain.op, answer);
    if (out === null) return null;
    return reply("payload" in out ? out.payload : out);
  };
}
