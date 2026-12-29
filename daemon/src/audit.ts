import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, appendFile, chmod, mkdir, open, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname } from "node:path";
import {
  amendedFields,
  DEFAULT_EFFORT,
  DEFAULT_CODEX_MODEL,
  DEFAULT_MODEL,
  quote,
  type AmendRequest,
  type DespawnRequest,
  type AdapterDeliveryOutcome,
  type AdapterResultCode,
  type AdapterResultOutcome,
  type FailureReason,
  type FlagReason,
  type MessageKind,
  type OwnerReplyWaiting,
  type SpawnClient,
  type SpawnRequest,
  type SuccessorTrigger,
  type UpdateOutcome,
  type WatchKind,
  type WatchNoteBody,
} from "@seance/shared";
import type { DespawnResult, SpawnOutcome } from "./backend.ts";
import type { BrokerErrorCode, BrokerSchedulerOp } from "./broker-protocol.ts";
import type { Check } from "./check.ts";
import type { CloseRefusal, CustodianReplyCode, KeptWhy } from "./custodian-frame.ts";
import type { KeepOpenReplyCode } from "./keep-open-frame.ts";
import { fingerprintText } from "./hash.ts";
import type { Ended } from "./lineage.ts";
import { formatLine, log } from "./log.ts";
import { logPath } from "./paths.ts";
import type { WatchReplyCode } from "./watch-frame.ts";

/**
 * The first question when a line looks unfamiliar. `cli` at 2pm is the human at
 * the keyboard; `relay` at 3am with the phone in a drawer is not. `local` is
 * neither: something on this machine drove the daemon over its op socket without
 * touching the relay — in practice a Claude session holding the MCP server, so
 * the `client` tag beside it is the rest of the answer. `leader` is this
 * daemon's own scheduler loop dispatching to this machine, which it reaches in
 * process rather than through the relay (`leader.ts`). `handoff` is a session
 * closing itself through `hand_off_task` (`handoff.ts`): despawn only. `successor` is a session passing
 * its own task through `pass_to_successor`: the push it asked for and, once the leader confirms, the
 * close at its turn's end (`handoff.ts`), never anything else.
 */
export type SpawnOrigin = "relay" | "cli" | "local" | "leader" | "handoff" | "successor";

export type AuditSink = (line: string) => void | Promise<void>;

/**
 * A close's leftover processes (`leftovers.ts`): counts and reason enums only, never a pid's argv, cwd or environment,
 * which hold paths and text a session wrote. `sigkill` is how many outlived SIGTERM.
 */
export function leftoversNote(ended: Ended | null | undefined): string {
  if (ended === null || ended === undefined || ended.count === 0) return "";
  const reasons = Object.entries(ended.reasons)
    .map(([reason, count]) => `${reason}:${count}`)
    .join(",");
  return ` processes=${ended.count} sigkill=${ended.killed} reasons=${reasons}`;
}

/**
 * Owner-only, like config.json and the sealed PSK blobs — this is the file that
 * records repo paths, device ids and window titles unhashed, and 0644 was only
 * ever the default umask answering for it.
 */
export const AUDIT_LOG_MODE = 0o600;

/** The daemon's stdout — launchd redirects it into the file the CLI appends to. */
export const daemonSink: AuditSink = (line) => log.info(line);

/**
 * `seance spawn` is a separate process with no launchd redirect, so it appends
 * to the log itself. Never throws: an unwritable log must not fail a spawn the
 * human asked for. Two independent writers is safe while nothing rotates the
 * file — a rename-and-recreate would leave the daemon on the old inode.
 */
export const cliSink: AuditSink = async (line) => {
  const path = logPath();
  try {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${formatLine("info", line)}\n`, { mode: AUDIT_LOG_MODE });
  } catch (err) {
    console.error(`could not write the audit log at ${path}: ${String(err)}`);
  }
};

/**
 * Names the state observed in production: a log the daemon's own user cannot
 * append to, so `seance spawn` records nothing and the both-paths-audit
 * invariant holds only for `origin=relay`.
 */
export function unwritableLogMessage(path: string, user: string): string {
  return (
    `the audit log at ${path} is not writable by ${user} — spawns typed at this machine go unrecorded. ` +
    `This is what a service redirect opened as root leaves behind: sudo chown ${user} ${path} && sudo chmod 600 ${path}`
  );
}

/**
 * Makes the log exist, owner-only and appendable, before anything writes to it.
 * Returns null when it is, otherwise what the operator has to run — the daemon
 * warns and keeps serving, matching `cliSink`'s posture: a broken audit trail
 * is not a reason to take the machine offline.
 *
 * Repair rather than reinstall, because `install --system` chowns the log once
 * and systemd re-creates it as root — `StandardOutput=append:` is opened before
 * the drop to `User=` — every time it goes missing afterwards. What is not
 * repairable from an unprivileged daemon is the ownership of someone else's
 * file, hence the message.
 *
 * Never renames or truncates: the daemon's redirect holds an fd on this inode
 * and the CLI appends to it by name, so rotating it under them would split the
 * trail across two files (see `cliSink`).
 */
export async function ensureAuditLog(path: string = logPath()): Promise<string | null> {
  try {
    await mkdir(dirname(path), { recursive: true });
    const info = await stat(path).catch(() => null);
    if (info === null) {
      // Created 0600 outright rather than written and chmod'd, as the PSK blobs
      // are; "a" is what makes creating it safe on a file that already exists.
      await (await open(path, "a", AUDIT_LOG_MODE)).close();
    } else if (ownedByUs(info.uid) && (info.mode & 0o777) !== AUDIT_LOG_MODE) {
      // The redirect creates it at the manager's umask, so tightening it is the
      // daemon's job on every start, not the installer's once.
      await chmod(path, AUDIT_LOG_MODE);
    }
  } catch (err) {
    return `could not prepare the audit log at ${path}: ${String(err)} — spawns typed at this machine go unrecorded`;
  }
  return (await writable(path)) ? null : unwritableLogMessage(path, userInfo().username);
}

/** Doctor's audit-log section: writability first — size was never the question worth asking. */
export async function auditLogChecks(path: string = logPath()): Promise<readonly Check[]> {
  const info = await stat(path).catch(() => null);
  if (info === null) return [];
  if (!(await writable(path))) {
    // No size line under the fail: an `ok` verdict on the same broken file reads
    // as re-checked-and-passed — and "consider truncating" a file the user can't
    // write is not advice.
    return [{ level: "fail", message: unwritableLogMessage(path, userInfo().username) }];
  }
  const checks: Check[] = [];
  if ((info.mode & 0o777) !== AUDIT_LOG_MODE) {
    const mode = (info.mode & 0o777).toString(8).padStart(4, "0");
    const exposure = `log is ${mode}, and it records repo paths and window titles`;
    // `seance restart` repairs the mode only on a file the daemon owns
    // (ensureAuditLog); on someone else's file the honest fix is the chown pair.
    checks.push({
      level: "warn",
      message: ownedByUs(info.uid)
        ? `${exposure} — \`seance restart\` tightens it to 0600`
        : `${exposure} — owned by another user, so restart can't tighten it: ` +
          `sudo chown ${userInfo().username} ${path} && sudo chmod 600 ${path}`,
    });
  }
  const size = info.size;
  checks.push(
    size > 10 * 1024 * 1024
      ? { level: "warn", message: `log is ${Math.round(size / 1024 / 1024)}MB — consider truncating (${path})` }
      : { level: "ok", message: `log ${Math.round(size / 1024)}KB (${path})` },
  );
  return checks;
}

function ownedByUs(uid: number): boolean {
  const me = process.getuid?.();
  return me === undefined || me === uid;
}

async function writable(path: string): Promise<boolean> {
  return access(path, constants.W_OK).then(
    () => true,
    () => false,
  );
}

export interface SpawnAudit {
  readonly request: (request: SpawnRequest) => Promise<void>;
  readonly ok: (outcome: SpawnOutcome) => Promise<void>;
  /** `id`: the session a `task_running` refusal points at. */
  readonly failed: (code: string, id?: string) => Promise<void>;
  readonly rejected: (reason: string) => Promise<void>;
}

/**
 * Every spawn path audits through here so they never drift into formats that
 * need three greps. The prompt is recorded as a length plus eight hex of SHA-256,
 * never quoted — the log is plaintext at rest, and a hash still answers "was
 * that mine?" without turning it into a transcript of everything ever asked.
 */
export function spawnAudit(origin: SpawnOrigin, sink: AuditSink): SpawnAudit {
  const emit = async (rest: string): Promise<void> => {
    await sink(`audit spawn origin=${origin} ${rest}`);
  };
  return {
    request: async (request: SpawnRequest): Promise<void> => {
      const prompt = request.prompt ?? "";
      const promptNote =
        prompt === "" ? "prompt=none" : `promptLen=${prompt.length} promptSha=${await fingerprintText(prompt)}`;
      // First when present, so `origin=relay client=…` reads as one attribution.
      const clientNote = request.client === undefined ? "" : `client=${quote(request.client)} `;
      // Only when on, so every ordinary spawn's line stays byte-identical.
      const planNote = request.plan === true ? "plan=true " : "";
      // Only when not Claude, as `plan`; a constant word of `AGENT_LOGIN_KINDS`, never wire text.
      const agentNote = request.agent === undefined ? "" : `agent=${request.agent} `;
      const model = request.model ?? (request.agent === "codex" ? DEFAULT_CODEX_MODEL : DEFAULT_MODEL);
      const autonomyNote = request.autonomy === undefined ? "" : `autonomy=${request.autonomy} `;
      const taskNote = request.taskId === undefined ? "" : `task=${quote(request.taskId)} `;
      const continuesNote = request.continues === undefined ? "" : `continues=${quote(request.continues)} `;
      // Presence only: the URL names a private repo, and the log is plaintext at rest.
      const inheritedNote = request.inheritedPr === undefined ? "" : "inheritedPr=true ";
      // Presence only, as push-branch audits no branch: a name is a slug of a prompt more often than not.
      const baseNote =
        request.baseBranch !== undefined ? "baseBranch=true " : request.noBase === true ? "noBase=true " : "";
      // Counts only: names are treated as prompt text, and ids and hashes say nothing an operator needs.
      const files = request.attachments;
      const attachmentsNote =
        files === undefined
          ? ""
          : `attachments=${files.length} attachmentBytes=${files.reduce((sum, file) => sum + file.size, 0)} `;
      await emit(
        `${clientNote}${agentNote}repo=${quote(request.repo)} mode=${request.mode} title=${quote(request.title ?? "")} ` +
          `model=${quote(model)} effort=${quote(request.effort ?? DEFAULT_EFFORT)} ` +
          planNote +
          autonomyNote +
          taskNote +
          continuesNote +
          inheritedNote +
          baseNote +
          attachmentsNote +
          promptNote,
      );
    },
    ok: async (outcome: SpawnOutcome): Promise<void> => {
      // Only when set, so every other spawn's line stays byte-identical.
      const readdedNote = outcome.readded === true ? " readded=true" : "";
      await emit(`ok window=${quote(outcome.window)} path=${quote(outcome.path)}${readdedNote}`);
    },
    failed: async (code: string, id?: string): Promise<void> => {
      await emit(`failed code=${code}${id === undefined ? "" : ` target=${quote(id)}`}`);
    },
    rejected: async (reason: string): Promise<void> => {
      await emit(`rejected ${reason}`);
    },
  };
}

export interface DespawnAudit {
  readonly request: (request: DespawnRequest) => Promise<void>;
  readonly ok: (result: DespawnResult) => Promise<void>;
  readonly failed: (code: string) => Promise<void>;
  readonly rejected: (reason: string) => Promise<void>;
}

/**
 * Despawns audit like spawns — same origins, same sink — since closing a session
 * is as much "something used my machine" as starting one. The id and window
 * name are both wire text, so both are quoted, as spawn's title is.
 */
export function despawnAudit(origin: SpawnOrigin, sink: AuditSink): DespawnAudit {
  const emit = async (rest: string): Promise<void> => {
    await sink(`audit despawn origin=${origin} ${rest}`);
  };
  return {
    request: async (request: DespawnRequest): Promise<void> => {
      const clientNote = request.client === undefined ? "" : `client=${quote(request.client)} `;
      const forceNote = request.force === true ? " force=true" : "";
      await emit(`${clientNote}target=${quote(request.id)}${forceNote}`);
    },
    ok: async (result: DespawnResult): Promise<void> => {
      const agentNote = result.agent === undefined ? "" : ` agent=${result.agent}`;
      await emit(
        `ok window=${quote(result.window)} outcome=${result.outcome}${agentNote}${leftoversNote(result.processes)}`,
      );
    },
    failed: async (code: string): Promise<void> => {
      await emit(`failed code=${code}`);
    },
    rejected: async (reason: string): Promise<void> => {
      await emit(`rejected ${reason}`);
    },
  };
}

/**
 * A `push-branch`: which task's worktree, in which repo, and what came of it — a code, `pushed` or `unchanged`
 * (origin already held the tip) — with the first seven characters of the tip. Never the branch, its remote name or a
 * URL: they are the user's own text (DESIGN.md, "Passing to a successor"). `malformed`: a scheduler-sealed request
 * that did not parse, so it names no task.
 */
export interface PushAudit {
  readonly malformed: () => Promise<void>;
  readonly refused: (taskId: string, outcome: string) => Promise<void>;
  readonly done: (taskId: string, repo: string, outcome: string, tip: string | undefined) => Promise<void>;
}

export function pushAudit(origin: SpawnOrigin, sink: AuditSink): PushAudit {
  return {
    malformed: async () => {
      await sink(`audit push origin=${origin} task=- outcome=invalid_request`);
    },
    refused: async (taskId, outcome) => {
      await sink(`audit push origin=${origin} task=${quote(taskId)} outcome=${outcome}`);
    },
    done: async (taskId, repo, outcome, tip) => {
      const tipNote = tip === undefined ? "" : ` tip=${tip.slice(0, 7)}`;
      await sink(`audit push origin=${origin} task=${quote(taskId)} repo=${quote(repo)} outcome=${outcome}${tipNote}`);
    },
  };
}

/**
 * A `pass-close` the scheduler sent: whether it armed a pane's close at its turn end. Names the task, never a pane;
 * `null` for one that did not parse (`task=-`).
 */
export function passCloseAudit(
  origin: SpawnOrigin,
  sink: AuditSink,
): (taskId: string | null, outcome: string) => Promise<void> {
  return async (taskId, outcome) => {
    await sink(`audit pass-close origin=${origin} task=${taskId === null ? "-" : quote(taskId)} outcome=${outcome}`);
  };
}

/**
 * An `availability` request: whether a person closed or reopened this machine, one line so a
 * count of `open=false` is a count of closes (docs/drain.md). `open` is `-` for one that did not parse.
 */
export function availabilityAudit(
  origin: SpawnOrigin,
  sink: AuditSink,
): (opened: boolean | null, outcome: string, now?: boolean, soft?: boolean) => Promise<void> {
  return async (opened, outcome, now, soft) => {
    const notes = `${now === true ? " now=true" : ""}${soft === true ? " soft=true" : ""}`;
    await sink(
      `audit availability origin=${origin} open=${opened === null ? "-" : String(opened)} outcome=${outcome}${notes}`,
    );
  };
}

/**
 * A `session-tag` request: the owner labelling (or clearing the label of) an untasked conversation. No pane, session
 * id or label reaches the line, only how many keys the request named (`0` for one that did not parse) and the outcome.
 */
export function sessionTagAudit(
  origin: SpawnOrigin,
  sink: AuditSink,
): (parsed: boolean, outcome: string) => Promise<void> {
  return async (parsed, outcome) => {
    await sink(`audit session-tag origin=${origin} key-count=${parsed ? 1 : 0} outcome=${outcome}`);
  };
}

export interface QueueAudit {
  readonly markedDone: (id: string, task: { readonly id: string }) => Promise<void>;
  /** A `run-now` that reserved the task past the session limit and the queue's pause. */
  readonly ranNow: (id: string, task: { readonly id: string }) => Promise<void>;
  readonly cancelled: (id: string, task: { readonly id: string; readonly leftRunning?: boolean }) => Promise<void>;
  /** A `pass` that created `successor` for `task`. The branch and the PR stay out: they are the user's own text. */
  readonly passed: (
    id: string,
    task: { readonly id: string },
    successorId: string,
    trigger: SuccessorTrigger,
  ) => Promise<void>;
  /** A `discard` that deleted the unreadable record at `task` and `version`. */
  readonly discarded: (id: string, taskId: string, version: number) => Promise<void>;
  /**
   * An `amend` answered with `task`: the fields it named and, beside the prompt, its mode and the
   * prompt's length after, beside deps the new list's length (`edges`) — never a field's value, the prompt and the
   * amendment least of all, nor an id but the amended task's.
   */
  readonly amended: (
    id: string,
    task: { readonly id: string; readonly spec: { readonly prompt?: string } },
    request: AmendRequest,
  ) => Promise<void>;
  readonly refused: (
    op:
      | "cancel"
      | "mark-done"
      | "run-now"
      | "pass"
      | "amend"
      | "pause"
      | "resume"
      | "set-limits"
      | "discard"
      | "push-subscribe"
      | "push-unsubscribe",
    id: string,
    code: string,
    /** What the request named: a `cancel`, `mark-done` or `run-now`'s task, a `pause` or `resume`'s account (absent: the whole queue). */
    subject?: { readonly taskId?: string; readonly account?: string },
  ) => Promise<void>;
  /** A `pause` or `resume` answered with the holds; `account` absent is the whole queue. */
  readonly held: (op: "pause" | "resume", id: string, account: string | undefined) => Promise<void>;
  /** A `set-limits` answered with the limits now in force; `fleet` undefined is none. */
  readonly limited: (id: string, fleet: number | undefined) => Promise<void>;
  /** A `push-subscribe` that is now held (added, or already was). Names no endpoint, host or key: the endpoint is the subscription's secret. */
  readonly subscribed: (id: string) => Promise<void>;
  /** A `push-unsubscribe` answered: the endpoint is no longer held (removed, or never was). Names no endpoint, as `subscribed`. */
  readonly unsubscribed: (id: string) => Promise<void>;
}

/**
 * An app's request that changed, or tried to change, this leader's queue. Always
 * `origin=relay`: apps reach the scheduler only through it. `id` is the
 * request's, so the app's side can be found; `task` is what joins the line to
 * the `task=` on the spawn it leads to, on whichever machine runs it. Never the
 * prompt — that spawn line fingerprints it. The restrictions it carries are counted,
 * never named (`avoid`, `requires` as numbers, `pin` as 0 or 1): what the measurement
 * of placement wants, and a machine, account or trait name is the task's own business.
 */
export function queueAudit(sink: AuditSink): QueueAudit {
  const emit = async (rest: string): Promise<void> => {
    await sink(`audit queue origin=relay ${rest}`);
  };
  return {
    markedDone: (id, task) => emit(`op=mark-done id=${quote(id)} task=${quote(task.id)} ok`),
    ranNow: (id, task) => emit(`op=run-now id=${quote(id)} task=${quote(task.id)} ok`),
    cancelled: (id, task) =>
      emit(
        `op=cancel id=${quote(id)} task=${quote(task.id)} ok${task.leftRunning === true ? " leftRunning=true" : ""}`,
      ),
    passed: (id, task, successorId, trigger) =>
      emit(`op=pass id=${quote(id)} task=${quote(task.id)} successor=${quote(successorId)} trigger=${trigger} ok`),
    discarded: (id, taskId, version) => emit(`op=discard id=${quote(id)} task=${quote(taskId)} version=${version} ok`),
    amended: (id, task, request) => {
      const prompt =
        request.prompt === undefined ? "" : ` mode=${request.prompt.mode} chars=${task.spec.prompt?.length ?? 0}`;
      const edges = request.deps === undefined ? "" : ` edges=${request.deps.list.length}`;
      return emit(
        `op=amend id=${quote(id)} task=${quote(task.id)} fields=${amendedFields(request).join(",")}${prompt}${edges} ok`,
      );
    },
    held: (op, id, account) =>
      emit(`op=${op} id=${quote(id)}${account === undefined ? "" : ` account=${quote(account)}`} ok`),
    limited: (id, fleet) => emit(`op=set-limits id=${quote(id)} fleet=${fleet ?? "none"} ok`),
    subscribed: (id) => emit(`op=push-subscribe id=${quote(id)} ok`),
    unsubscribed: (id) => emit(`op=push-unsubscribe id=${quote(id)} ok`),
    refused: (op, id, code, subject) =>
      emit(
        `op=${op} id=${quote(id)}${subject?.taskId === undefined ? "" : ` task=${quote(subject.taskId)}`}${subject?.account === undefined ? "" : ` account=${quote(subject.account)}`} refused code=${code}`,
      ),
  };
}

/**
 * The leader taking an app's create into the queue — its first write to the
 * record, which leaves it `ready`, `blocked`, or `failed` at admission. The only
 * line an enqueue leaves on the leader: an app's create is a store write the
 * relay answers, never a request. `client` is the record's own (`TaskSpec.client`),
 * a PSK holder's word; `createdAt` is the app's clock. `notBefore` is a flag, never the time. Never the prompt.
 */
export function admitAudit(sink: AuditSink): (task: {
  readonly id: string;
  readonly createdAt: number;
  readonly state: string;
  readonly spec: {
    readonly client?: string;
    readonly avoid?: readonly unknown[];
    readonly requires?: readonly unknown[];
    readonly pin?: unknown;
    readonly notBefore?: number;
  };
}) => Promise<void> {
  return async (task) => {
    const client = task.spec.client === undefined ? "" : ` client=${quote(task.spec.client)}`;
    const counts = `avoid=${task.spec.avoid?.length ?? 0} requires=${task.spec.requires?.length ?? 0} pin=${task.spec.pin === undefined ? 0 : 1} notBefore=${task.spec.notBefore === undefined ? 0 : 1}`;
    await sink(
      `audit queue origin=leader op=admit task=${quote(task.id)}${client} createdAt=${task.createdAt} state=${task.state} ${counts}`,
    );
  };
}

/** How an enqueue ended: stored, refused by the relay with a code, or unanswered after every try. */
export type EnqueueOutcome =
  | { readonly kind: "queued"; readonly landedEarlier: boolean }
  | { readonly kind: "refused"; readonly code: string }
  | { readonly kind: "unanswered" };

/**
 * Who enqueued, as both the line's origin and its client: `seance mcp`, or
 * `seance spawn` typed at this machine — the CLI's own origin, since
 * `audit enqueue` already tells the act apart from its `audit spawn`.
 */
export type EnqueueSurface = Extract<SpawnClient, "mcp" | "cli">;

/**
 * Where an enqueue line was written: the surface's own, or the daemon's when it
 * made the enqueue for a keyless peer. The broker's line labels the client
 * `claimed_client` — the peer's word, which the daemon cannot verify.
 */
export type EnqueueOrigin = EnqueueSurface | BrokerOrigin;

export type EnqueueAuditLine = (
  task: {
    readonly id: string;
    readonly createdAt: number;
    readonly spec?: { readonly continues?: { readonly task: string }; readonly notBefore?: number };
  },
  outcome: EnqueueOutcome,
) => Promise<void>;

/**
 * An app-role process on this machine enqueuing on `auto` with the key itself
 * (`relayFleet`): a store write that reaches no daemon, so this line, under its
 * surface's origin, is the enqueuing machine's only record of it; the leader's
 * `op=admit` is the other end. A keyless peer's enqueue leaves two: its
 * surface's, and the daemon's under `local-broker`, whose `createdAt` is the
 * daemon's stamp. Never the prompt.
 */
export function enqueueAudit(sink: AuditSink, surface: EnqueueSurface): EnqueueAuditLine;
export function enqueueAudit(sink: AuditSink, origin: BrokerOrigin, claimedClient: EnqueueSurface): EnqueueAuditLine;
export function enqueueAudit(sink: AuditSink, origin: EnqueueOrigin, claimedClient?: EnqueueSurface): EnqueueAuditLine {
  // A surface's origin is its client; only the daemon writing for a peer has a client that is not its own origin.
  const client = claimedClient ?? origin;
  return async (task, outcome) => {
    const how =
      outcome.kind === "queued"
        ? `queued${outcome.landedEarlier ? " landedEarlier=true" : ""}`
        : outcome.kind === "refused"
          ? // The relay's word, so quoted: a line it shaped could otherwise read as more fields.
            `refused code=${quote(outcome.code)}`
          : "unanswered";
    const who = origin === "local-broker" ? "claimed_client" : "client";
    // Only a continuation has one, so every other line is unchanged.
    const continued = task.spec?.continues?.task;
    const continues = continued === undefined ? "" : ` continues=${quote(continued)}`;
    // A flag, never the time.
    const deferred = task.spec?.notBefore === undefined ? "" : " notBefore=1";
    await sink(
      `audit enqueue origin=${origin} ${who}=${client} task=${quote(task.id)}${continues}${deferred} createdAt=${task.createdAt} ${how}`,
    );
  };
}

/** Why an enqueue was refused before it was written, for the trait checks (`requiresCheck`). */
export type TraitRefusalKind = "unknown_trait" | "unreachable_trait";

/**
 * An enqueue refused locally for what it requires (`requiresCheck`): one line per refusal, under the
 * surface's own origin, the same shape as `enqueueAudit`'s so the measurement reads both. Counts
 * only — `requires` is how many traits it asked for, `count` how many were unknown (or, for
 * `unreachable_trait`, missing from every place it could go), and `split=1` when each trait is on some
 * place it could go but none has them all (`missing=0` alone would read as no reason). The names are
 * user-typed free text and stay out, as a prompt does.
 */
export function traitRefusalAudit(
  sink: AuditSink,
  surface: EnqueueSurface,
): (refusal: TraitRefusalKind, requested: number, count: number, split?: boolean) => Promise<void> {
  return async (refusal, requested, count, split = false) => {
    const counted = refusal === "unknown_trait" ? "unknown" : "missing";
    await sink(
      `audit enqueue origin=${surface} client=${surface} refused=${refusal} requires=${requested} ${counted}=${count}${split ? " split=1" : ""}`,
    );
  };
}

/**
 * Something on this machine asked the daemon to reach *another* machine, or the
 * scheduler, for it over the op socket — a keyless `seance mcp` or `seance
 * spawn`. Its own origin, never `local`: a
 * `local` line means this machine's tmux was touched, and a brokered spawn touches
 * someone else's. The target daemon audits the spawn itself as `origin=relay`.
 */
export type BrokerOrigin = "local-broker";

export interface BrokerAudit {
  readonly machines: (id: string) => Promise<void>;
  readonly fleet: (id: string) => Promise<void>;
  /**
   * `task` and `client` only where the op carries them; `client` is the peer's claim, never verified.
   * `continues` is the old task id of an enqueued continue spec.
   */
  readonly scheduler: (
    id: string,
    op: BrokerSchedulerOp,
    task: string | undefined,
    client: string | undefined,
    continues?: string,
  ) => Promise<void>;
  readonly request: (id: string, op: string, deviceId: string, client: string | undefined) => Promise<void>;
  readonly ok: (id: string) => Promise<void>;
  readonly failed: (id: string, code: BrokerErrorCode, reason?: FailureReason) => Promise<void>;
}

/**
 * Metadata only: which action, which op, which machine, which client. Never the
 * payload — a spawn's carries the prompt, and the target daemon's own line
 * already fingerprints it; a scheduler enqueue's spec is never logged either.
 * Every wire-supplied value is quoted.
 */
export function brokerAudit(sink: AuditSink, origin: BrokerOrigin = "local-broker"): BrokerAudit {
  const emit = async (rest: string): Promise<void> => {
    await sink(`audit broker origin=${origin} ${rest}`);
  };
  return {
    machines: (id) => emit(`action=machines id=${quote(id)}`),
    fleet: (id) => emit(`action=fleet id=${quote(id)}`),
    scheduler: (id, op, task, client, continues) =>
      emit(
        `action=scheduler op=${quote(op)}${task === undefined ? "" : ` task=${quote(task)}`}${client === undefined ? "" : ` claimed_client=${quote(client)}`}${continues === undefined ? "" : ` continues=${quote(continues)}`} id=${quote(id)}`,
      ),
    request: (id, op, deviceId, client) =>
      emit(
        `action=request op=${quote(op)} target=${quote(deviceId)}${client === undefined ? "" : ` client=${quote(client)}`} id=${quote(id)}`,
      ),
    ok: (id) => emit(`ok id=${quote(id)}`),
    failed: (id, code, reason) =>
      emit(`failed code=${code}${reason === undefined ? "" : ` reason=${reason}`} id=${quote(id)}`),
  };
}

/**
 * What ran a reap: the human at the keyboard (`cli`), the daemon's own timer
 * (`schedule`), or the daemon closing a dead task pane after noting its exit
 * status (`harvest`, `exit-status.ts`). A new surface, so a new origin — never
 * `cli` reused for the timer, which would make a 3am cleanup read as someone at the desk.
 */
export type ReapOrigin = "cli" | "schedule" | "harvest";

export interface ReapAudit {
  readonly start: (repos: number) => Promise<void>;
  /** `how` is the nothing-lost rule's fixed passing reason (a merge kind, `origin` or `pr`): a removal is not always a merge. */
  readonly removedWorktree: (
    repo: string,
    path: string,
    branch: string | null,
    head: string,
    how: string,
  ) => Promise<void>;
  /** The full tip sha is the recovery: `git branch <name> <sha>` brings the branch back. */
  readonly deletedBranch: (repo: string, name: string, sha: string, reason: string) => Promise<void>;
  readonly closedPane: (paneId: string, window: string, reason: string) => Promise<void>;
  /** A `git fsmonitor--daemon` asked to stop (`stop`) or signalled (`signal`); pid null when unmapped. */
  readonly stoppedMonitor: (path: string, pid: number | null, how: string, reason: string) => Promise<void>;
  /** A task's fetched attachments (`pruneAttachments`); `task` is a staging directory's name for `staging`. */
  readonly removedAttachments: (task: string, reason: string) => Promise<void>;
  /** Leftover processes ended (`leftovers.ts`): one line per sweep, counts and reasons only. */
  readonly endedProcesses: (ended: Ended) => Promise<void>;
  readonly done: (counts: {
    readonly worktrees: number;
    readonly branches: number;
    readonly panes: number;
    readonly monitors: number;
    readonly attachments: number;
    readonly processes: number;
  }) => Promise<void>;
}

/**
 * Reap audits what it destroyed, one line per thing, through the same sink as
 * spawns. Only actions: a dry run changes nothing and records nothing. Paths,
 * branch and window names are quoted — a branch name is whatever a session
 * pushed, and a window name is wire text.
 */
export function reapAudit(origin: ReapOrigin, sink: AuditSink): ReapAudit {
  const emit = async (rest: string): Promise<void> => {
    await sink(`audit reap origin=${origin} ${rest}`);
  };
  return {
    start: (repos) => emit(`start repos=${repos}`),
    removedWorktree: (repo, path, branch, head, how) =>
      emit(
        `removed-worktree repo=${quote(repo)} path=${quote(path)} branch=${quote(branch ?? "(detached)")} head=${head} reason=${how}`,
      ),
    deletedBranch: (repo, name, sha, reason) =>
      emit(`deleted-branch repo=${quote(repo)} branch=${quote(name)} sha=${sha} reason=${reason}`),
    closedPane: (paneId, window, reason) => emit(`closed-pane pane=${paneId} window=${quote(window)} reason=${reason}`),
    stoppedMonitor: (path, pid, how, reason) =>
      emit(`stopped-fsmonitor path=${quote(path)} pid=${pid ?? "(unknown)"} how=${how} reason=${reason}`),
    removedAttachments: (task, reason) => emit(`removed-attachments task=${quote(task)} reason=${reason}`),
    endedProcesses: (ended) => emit(`ended-processes${leftoversNote(ended)}`),
    done: (counts) =>
      emit(
        `done worktrees=${counts.worktrees} branches=${counts.branches} panes=${counts.panes} monitors=${counts.monitors} attachments=${counts.attachments} processes=${counts.processes}`,
      ),
  };
}

/** What triggered a self-update check: a fleet announce, this daemon's own register, or `seance update`. */
export type UpdateOrigin = "announce" | "register" | "cli";

export interface UpdateAudit {
  readonly checking: (sha: string) => Promise<void>;
  readonly outcome: (outcome: UpdateOutcome, detail?: string) => Promise<void>;
}

/** Self-updates audit like spawns — same sink, one formatter — so "what changed my machine at 3am" is one grep. */
export function updateAudit(origin: UpdateOrigin, sink: AuditSink): UpdateAudit {
  const emit = async (rest: string): Promise<void> => {
    await sink(`audit update origin=${origin} ${rest}`);
  };
  return {
    checking: (sha: string): Promise<void> => emit(`checking head=${sha.slice(0, 12)}`),
    outcome: (outcome: UpdateOutcome, detail?: string): Promise<void> =>
      emit(`outcome=${outcome}${detail === undefined ? "" : ` detail=${quote(detail)}`}`),
  };
}

/**
 * What ran a trait probe: only ever the daemon itself, on its own cadence, from the argv its own
 * `config.json` names (`trait-probes.ts`). Not a spawn, but an exec surface, and a new surface
 * adds an origin, never reuses one.
 */
export type ProbeOrigin = "probe";

/** Why this daemon is arming: a process start, or a config reload swapping the daemon in place. */
export type ProbeVia = "start" | "reload";

/** The unit a line is about. A trait name and an exclave id both passed their name rules, so they are written bare. */
export interface ProbeUnitAudit {
  readonly trait: string;
  readonly exclave?: string;
  readonly everyMinutes: number;
  readonly timeoutSeconds: number;
  readonly argv: readonly string[];
}

export type ProbeOutcomeAudit =
  | { readonly state: "healthy" }
  | { readonly state: "failing"; readonly exit: number }
  | { readonly state: "unknown"; readonly why: string };

export interface ProbeAudit {
  readonly armed: (unit: ProbeUnitAudit, via: ProbeVia) => Promise<void>;
  readonly result: (unit: ProbeUnitAudit, outcome: ProbeOutcomeAudit) => Promise<void>;
}

/**
 * The argv is never written: a word count, a SHA-256 prefix that says "the command changed", and the
 * program's basename (the one word an operator needs to tell two probes apart) stand for it. A token
 * pasted into an argv word must not reach the log, and neither may anything the probe printed (its
 * stdio is ignored, never read).
 */
export function probeAudit(sink: AuditSink): ProbeAudit {
  const emit = async (rest: string): Promise<void> => {
    await sink(`audit probe origin=probe ${rest}`);
  };
  const who = (unit: ProbeUnitAudit): string =>
    `trait=${unit.trait}${unit.exclave === undefined ? "" : ` exclave=${unit.exclave}`}`;
  return {
    armed: (unit, via) =>
      emit(
        `op=armed ${who(unit)} every=${unit.everyMinutes}m timeout=${unit.timeoutSeconds}s argv=${unit.argv.length} ` +
          `argvSha=${createHash("sha256").update(unit.argv.join("\0")).digest("hex").slice(0, 12)} ` +
          `argv0=${quote(basename(unit.argv[0] ?? ""))} via=${via}`,
      ),
    result: (unit, outcome) => {
      const detail =
        outcome.state === "failing"
          ? ` exit=${outcome.exit}`
          : outcome.state === "unknown"
            ? ` why=${outcome.why}`
            : "";
      return emit(`op=result ${who(unit)} state=${outcome.state}${detail}`);
    },
  };
}

/** The daemon typing its constant drain prompt or Esc into a pane of a closed machine (`drain-ask.ts`). */
export type DrainOrigin = "drain";

export type DrainAskOutcome = "typed" | "interrupted" | "skipped";

/** One line per act, naming the task and what happened, never the text typed or a pane. */
export function drainAskAudit(sink: AuditSink): (taskId: string, outcome: DrainAskOutcome) => Promise<void> {
  const origin: DrainOrigin = "drain";
  return async (taskId, outcome) => {
    await sink(`audit drain origin=${origin} task=${quote(taskId)} outcome=${outcome}`);
  };
}

/** The leader minting, ending and refusing a repeating task's runs (`Scheduler`'s `onRepeat`). */
export type RepeatOrigin = "repeat";

/**
 * One line per repeat act: the run and its series by id, the act, and an end's or refusal's enum. Never the slot, the
 * rule, the zone or the prompt: a schedule is the owner's business, as a prompt is.
 */
export function repeatAudit(
  sink: AuditSink,
): (event: {
  readonly op: "minted" | "ended" | "refused";
  readonly task: string;
  readonly series: string;
  readonly reason?: string;
}) => Promise<void> {
  const origin: RepeatOrigin = "repeat";
  return async (event) => {
    const reason = event.reason === undefined ? "" : ` reason=${event.reason}`;
    await sink(
      `audit repeat origin=${origin} op=${event.op} task=${quote(event.task)} series=${quote(event.series)}${reason}`,
    );
  };
}

/**
 * The daemon's own leftover sweep timer (`leftovers.ts`, `run-capabilities.ts`): processes of sessions that ended with no
 * close of Séance's own (a `/exit` typed in the pane, a crash). A new surface, so a new origin: never `schedule`, which
 * is reap's timer and runs only where reap is configured.
 */
export type SweepOrigin = "sweep";

export function sweepAudit(sink: AuditSink): (ended: Ended) => Promise<void> {
  const origin: SweepOrigin = "sweep";
  return async (ended) => {
    await sink(`audit sweep origin=${origin} op=ended${leftoversNote(ended)}`);
  };
}

/** The daemon starting, killing and ending the custodian seat's round (`custodian-seat.ts`). */
export type CustodianOrigin = "custodian";

export interface CustodianAudit {
  readonly start: (exclave: string, pane: string | null, outcome: "started" | "launch_failed") => Promise<void>;
  readonly kill: (
    pane: string,
    reason: "deadline" | "stray" | "off" | "exited" | "done" | "unreachable",
    outcome: "exited" | "killed" | "gone",
  ) => Promise<void>;
  readonly end: (
    pane: string | null,
    outcome: "healthy" | "failed",
    reason: "done" | "deadline" | "exited" | "lost" | "start_failed",
  ) => Promise<void>;
  /** The seat declined to start rounds on this host, for a fixed reason (`run-capabilities.ts`). */
  readonly refused: (reason: "sandbox_undrilled" | "toolchain") => Promise<void>;
  /** A `close` the round asked for, refused or done (`custodian-verbs.ts`). */
  readonly close: (
    pane: string,
    taskId: string | null,
    outcome: "exited" | "killed" | "harvested" | CloseRefusal | "not_custodian" | "internal",
    processes?: Ended,
  ) => Promise<void>;
  /**
   * A flag, by the round's `flag` verb (`by=round`, refused or taken) or the daemon's own after a close kept a
   * worktree (`by=daemon`, `unsent` when nothing took the event: the entry stays and a later `sessions` sends it again).
   * There is no parameter for the note, so none can be passed by mistake; a reason the
   * round sent that is not a `FlagReason` is written as `-`.
   */
  readonly flag: (
    pane: string,
    taskId: string | null,
    reason: FlagReason | "-",
    outcome: "ok" | "unsent" | CustodianReplyCode,
    by: "round" | "daemon",
  ) => Promise<void>;
  /** A `nudge` (C26), taken (`delivered`, or `sent`: held for the pane's listener) or refused. Never the text. */
  readonly nudge: (
    pane: string,
    taskId: string | null,
    outcome: "delivered" | "sent" | CustodianReplyCode,
  ) => Promise<void>;
  /** An `interrupt` (C27): `sent` when tmux took the one Escape, else the refusal. */
  readonly interrupt: (pane: string, taskId: string | null, outcome: "sent" | CustodianReplyCode) => Promise<void>;
  readonly removedWorktree: (pane: string, taskId: string, how: string) => Promise<void>;
  readonly keptWorktree: (pane: string, taskId: string, why: KeptWhy) => Promise<void>;
}

/**
 * One line per round start, kill and end, and per `close`, `flag`, `nudge`, `interrupt` and worktree decision the round's
 * verbs make. A round has no task id, so a start, kill and end name none; the verbs' lines name the session's task.
 * Nothing read from a pane, the seed, the notes, the summary, a nudge's text or the agent's text reaches a line, and no
 * path or branch does.
 */
export function custodianAudit(sink: AuditSink): CustodianAudit {
  const origin: CustodianOrigin = "custodian";
  return {
    start: async (exclave, pane, outcome) => {
      await sink(
        `audit custodian origin=${origin} op=start exclave=${quote(exclave)} pane=${pane ?? "-"} outcome=${outcome}`,
      );
    },
    kill: async (pane, reason, outcome) => {
      await sink(`audit custodian origin=${origin} op=kill pane=${pane} reason=${reason} outcome=${outcome}`);
    },
    end: async (pane, outcome, reason) => {
      await sink(`audit custodian origin=${origin} op=end pane=${pane ?? "-"} outcome=${outcome} reason=${reason}`);
    },
    refused: async (reason) => {
      await sink(`audit custodian origin=${origin} op=refused reason=${reason}`);
    },
    close: async (pane, taskId, outcome, processes) => {
      await sink(
        `audit custodian origin=${origin} op=close pane=${pane} task=${taskId ?? "-"} outcome=${outcome}${leftoversNote(processes)}`,
      );
    },
    flag: async (pane, taskId, reason, outcome, by) => {
      await sink(
        `audit custodian origin=${origin} op=flag pane=${pane} task=${taskId ?? "-"} reason=${reason} outcome=${outcome} by=${by}`,
      );
    },
    nudge: async (pane, taskId, outcome) => {
      await sink(`audit custodian origin=${origin} op=nudge pane=${pane} task=${taskId ?? "-"} outcome=${outcome}`);
    },
    interrupt: async (pane, taskId, outcome) => {
      await sink(`audit custodian origin=${origin} op=interrupt pane=${pane} task=${taskId ?? "-"} outcome=${outcome}`);
    },
    removedWorktree: async (pane, taskId, how) => {
      await sink(`audit custodian origin=${origin} op=worktree pane=${pane} task=${taskId} outcome=removed how=${how}`);
    },
    keptWorktree: async (pane, taskId, why) => {
      await sink(`audit custodian origin=${origin} op=worktree pane=${pane} task=${taskId} outcome=kept why=${why}`);
    },
  };
}

/**
 * The owner's acts on the custodian (`custodian-owner.ts`): `seance custodian pause | resume | round` under the `cli`
 * origin like every command typed at this machine, and the `custodian` app op under `relay`. `status` and `log` are
 * reads and write nothing. No text from a file or a payload reaches a line: only the pause's end, and a fixed outcome.
 */
export type CustodianOwnerOutcome = "requested" | "unconfigured" | "failed" | "running" | "starting" | "too_soon";

export interface CustodianOwnerAudit {
  readonly pause: (until: number | null) => Promise<void>;
  readonly resume: () => Promise<void>;
  readonly round: (outcome: CustodianOwnerOutcome) => Promise<void>;
  /** An op request that acted on nothing: `act` null for one that did not parse. */
  readonly refused: (
    act: "round" | "pause" | "resume" | null,
    outcome: "refused" | "invalid_request" | "unsupported" | "internal_error",
  ) => Promise<void>;
}

export function custodianOwnerAudit(origin: SpawnOrigin, sink: AuditSink): CustodianOwnerAudit {
  return {
    pause: async (until) => {
      await sink(
        `audit custodian origin=${origin} op=pause until=${until === null ? "none" : new Date(until).toISOString()}`,
      );
    },
    resume: async () => {
      await sink(`audit custodian origin=${origin} op=resume`);
    },
    round: async (outcome) => {
      await sink(`audit custodian origin=${origin} op=round outcome=${outcome}`);
    },
    refused: async (act, outcome) => {
      await sink(`audit custodian origin=${origin} op=${act ?? "-"} outcome=${outcome}`);
    },
  };
}

/** A session's message to another session on this machine (`messages.ts`). */
export type MessageOrigin = "message";

/**
 * `out` outcomes are the sender's answer (`sent`: held for a listener that has not connected; `held`: the task has
 * no pane yet, nothing kept); `in` outcomes are what became of the message at the receiving pane. `dropped` is a
 * daemon-inbox cap drop, which the record's three `in` outcomes do not cover. `routed` is a send handed to the
 * scheduler leader and `no_leader` one that could not be; a `receipt` line carries what the leader reported (so also
 * `offline` and `unsupported`), never text.
 */
export type MessageOutcome =
  | "routed"
  | "no_leader"
  | "offline"
  | "unsupported"
  | "delivered"
  | "sent"
  | "held"
  | "ended"
  | "nolistener"
  | "dropped"
  | "unknown"
  | "unverified"
  | "ambiguous"
  | "too_long"
  | "rate_limited"
  | "unbound";

/** The custodian round's nudge as a message's sender (`deliverAsCustodian`): no task, no pane, the daemon's own. */
export const CUSTODIAN_SENDER = { custodian: true } as const;
export type CustodianSender = typeof CUSTODIAN_SENDER;

export type MessageAudit = (line: {
  readonly dir: "out" | "in" | "receipt";
  /**
   * A task id; null for an untasked sender; undefined when the sender could not be bound at all; `CUSTODIAN_SENDER` for
   * a custodian nudge (written `from=custodian`).
   */
  readonly from: string | null | undefined | CustodianSender;
  readonly to: string;
  readonly kind: MessageKind;
  /** Absent on a `receipt` line, which carries no text of its own. */
  readonly bytes?: number;
  readonly outcome: MessageOutcome;
}) => Promise<void>;

/** The daemon running an adapter this machine's `config.json` names (`adapter-host.ts`; DESIGN.md, "Adapters"). */
export type AdapterOrigin = "adapter";

/** What became of a session's message to an adapter. */
export type AdapterMessageOutcome =
  | "delivered"
  | "unknown"
  | "ended"
  | "refused"
  | "too_long"
  | "rate_limited"
  | "unbound"
  | "stopping";

/**
 * Why an adapter's process went or is held: `exited` on its own, `stopped` with the daemon, `invalid` too many malformed lines, `unread` it stopped
 * reading its stdin, `handshake` no valid `hello` in time, `spawn` it could not be started, `restarted` the owner's
 * `seance adapter restart` ended it; `protocol` it speaks no
 * major this daemon does, `name` its `hello` named another adapter.
 */
export type AdapterReason =
  | "exited"
  | "stopped"
  | "invalid"
  | "unread"
  | "handshake"
  | "spawn"
  | "restarted"
  | "protocol"
  | "name";

export interface AdapterAudit {
  /** A start, with what the argv may say: its word count and `argv[0]`'s basename, never another word. */
  readonly start: (name: string, argv: readonly string[], pid: number) => Promise<void>;
  /** The process ended or was ended; `code` its exit code, or the signal's name. */
  readonly exit: (name: string, code: number | string | null, reason: AdapterReason) => Promise<void>;
  readonly restart: (name: string, delayMs: number) => Promise<void>;
  /** Stopped and never restarted: a protocol or name refusal. */
  readonly refused: (name: string, reason: AdapterReason) => Promise<void>;
  /** Held after `exits` exits in the window, until the next daemon start or `seance adapter restart`. */
  readonly failed: (name: string, exits: number) => Promise<void>;
  readonly stop: (name: string) => Promise<void>;
  /**
   * One `deliver` answered, or its later fate (`delivery`): `to` is a task id or the constant `session` or `reply`,
   * never a conversation or message id; `code` beside `refused` or a listener-less `ended`.
   */
  readonly deliver: (
    name: string,
    line: {
      readonly to: string;
      readonly kind: MessageKind;
      readonly bytes: number;
      readonly outcome: AdapterResultOutcome | AdapterDeliveryOutcome;
      readonly code?: AdapterResultCode;
    },
  ) => Promise<void>;
  /** A session's message to this adapter: its task (null untasked, undefined unbound) and whether it subscribed. */
  readonly message: (
    name: string,
    line: {
      readonly from: string | null | undefined;
      readonly kind: MessageKind;
      readonly bytes: number;
      readonly outcome: AdapterMessageOutcome;
      readonly subscribed: boolean;
    },
  ) => Promise<void>;
}

/**
 * The name (held to `ADAPTER_NAME_PATTERN`, so written bare), a code and a reason for the lifecycle; ids, kind, a byte
 * count and an outcome for text in and out. Never anything the adapter printed or sent, message text, a `from` label, a
 * message or conversation id, nor an argv word but `argv[0]`'s basename.
 */
export function adapterAudit(sink: AuditSink): AdapterAudit {
  const origin: AdapterOrigin = "adapter";
  const emit = async (op: string, name: string, rest = ""): Promise<void> => {
    await sink(`audit adapter origin=${origin} op=${op} name=${name}${rest === "" ? "" : ` ${rest}`}`);
  };
  return {
    start: (name, argv, pid) =>
      emit("start", name, `argv=${argv.length} argv0=${quote(basename(argv[0] ?? ""))} pid=${pid}`),
    exit: (name, code, reason) => emit("exit", name, `code=${code ?? "-"} reason=${reason}`),
    restart: (name, delayMs) => emit("restart", name, `delay=${delayMs}ms`),
    refused: (name, reason) => emit("refused", name, `reason=${reason}`),
    failed: (name, exits) => emit("failed", name, `exits=${exits}`),
    stop: (name) => emit("stop", name),
    deliver: (name, line) =>
      emit(
        "deliver",
        name,
        `dir=in to=${quote(line.to)} kind=${line.kind} bytes=${line.bytes} outcome=${line.outcome}${line.code === undefined ? "" : ` code=${line.code}`}`,
      ),
    message: (name, line) => {
      const from = line.from === undefined ? "-" : line.from === null ? "untasked" : quote(line.from);
      return emit(
        "message",
        name,
        `dir=out from=${from} kind=${line.kind} bytes=${line.bytes} outcome=${line.outcome} subscribed=${line.subscribed}`,
      );
    },
  };
}

/**
 * The owner's `seance adapter add | remove | restart` (`adapter-cli.ts`), under the `cli` origin like every command
 * typed at this machine: the name, counts and booleans, and `argv[0]`'s basename as the daemon's `op=start` writes it.
 * Never another argv word, the directory, the commit or anything read from the manifest but its name.
 */
export interface AdapterOwnerAudit {
  readonly add: (
    name: string,
    line: {
      readonly argv: readonly string[];
      readonly kinds: readonly MessageKind[];
      readonly repos: number | null;
      readonly commit: boolean;
      readonly replaced: boolean;
    },
  ) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
  readonly restart: (name: string, outcome: "requested" | "not_running") => Promise<void>;
}

export function adapterOwnerAudit(sink: AuditSink): AdapterOwnerAudit {
  const origin: SpawnOrigin = "cli";
  const emit = async (op: string, name: string, rest = ""): Promise<void> => {
    await sink(`audit adapter origin=${origin} op=${op} name=${name}${rest === "" ? "" : ` ${rest}`}`);
  };
  return {
    add: (name, line) =>
      emit(
        "add",
        name,
        `argv=${line.argv.length} argv0=${quote(basename(line.argv[0] ?? ""))} kinds=${line.kinds.join(",")} repos=${line.repos ?? "all"} commit=${line.commit} replaced=${line.replaced}`,
      ),
    remove: (name) => emit("remove", name),
    restart: (name, outcome) => emit("restart", name, `outcome=${outcome}`),
  };
}

export const CODEX_OWNER_OPS = ["login", "logout", "status", "pair", "unpair"] as const;
export type CodexOwnerOp = (typeof CODEX_OWNER_OPS)[number];

/**
 * Why a `seance codex` verb ended as it did: its own word (`ok`, `failed`, a refusal) or, for `status`, the health the
 * probe read. A closed set, so no line can carry what Codex printed.
 */
export const CODEX_OWNER_OUTCOMES = [
  "ok",
  "failed",
  "no_config",
  "missing",
  "outdated",
  "no_home",
  "signed_out",
  "expired",
  "unknown",
  // `pair` and `unpair`: a code that lapsed unclaimed, a Ctrl-C, nothing to unpair.
  "lapsed",
  "cancelled",
  "not_paired",
] as const;
export type CodexOwnerOutcome = (typeof CODEX_OWNER_OUTCOMES)[number];

/**
 * The owner's `seance codex login | logout | status | pair | unpair` (`codex/codex-cli.ts`), under the `cli` origin like
 * every command typed at this machine: the verb and its outcome only, never the device code, the pairing code, an
 * email, an account, environment or client id, or anything Codex printed.
 */
export function codexOwnerAudit(sink: AuditSink): (op: CodexOwnerOp, outcome: CodexOwnerOutcome) => Promise<void> {
  const origin: SpawnOrigin = "cli";
  return async (op, outcome) => {
    await sink(`audit codex origin=${origin} op=${op} outcome=${outcome}`);
  };
}

/**
 * The owner's `seance usage import` (`usage-cli.ts`), each run that reached the store but a dry run: counts alone,
 * never the snapshot's path, its machine or a day, account or project it names.
 */
export function usageImportAudit(sink: AuditSink): (days: number, replaced: number, tokens: number) => Promise<void> {
  const origin: SpawnOrigin = "cli";
  return async (days, replaced, tokens) => {
    await sink(`audit usage origin=${origin} op=import days=${days} replaced=${replaced} tokens=${tokens}`);
  };
}

/** Ids, kind and a byte count, never text, a title, a message id or a pane. */
export function messageAudit(sink: AuditSink): MessageAudit {
  const origin: MessageOrigin = "message";
  return async (line) => {
    const from =
      line.from === undefined
        ? "-"
        : line.from === null
          ? "untasked"
          : typeof line.from === "string"
            ? quote(line.from)
            : "custodian";
    await sink(
      `audit message origin=${origin} dir=${line.dir} from=${from} to=${quote(line.to)} kind=${line.kind} bytes=${line.bytes ?? "-"} outcome=${line.outcome}`,
    );
  };
}

export type OwnerReplyOrigin = "owner-reply";

/** One `owner-reply` line: who it was for, never the text, the app's id, a pane or a conversation id. */
export type OwnerReplyAudit = (line: {
  /** A task id, the constant `untasked` (a conversation id is a reader's handle), or null before the target parsed. */
  readonly to: string | null;
  readonly bytes: number | null;
  readonly waiting: OwnerReplyWaiting | null;
  /** `delivered`, `sent`, or the error code answered. */
  readonly outcome: string;
}) => Promise<void>;

/** The owner's reply (docs/pwa-reply.md): one line per reply on the target daemon, none for a replay. */
export function ownerReplyAudit(sink: AuditSink): OwnerReplyAudit {
  const origin: OwnerReplyOrigin = "owner-reply";
  return async (line) => {
    const to = line.to === null ? "-" : quote(line.to);
    await sink(
      `audit owner-reply origin=${origin} to=${to} bytes=${line.bytes ?? "-"} waiting=${line.waiting ?? "-"} outcome=${line.outcome}`,
    );
  };
}

export type SessionViewOrigin = "session-view";

/** One `session-view` line: the op and its outcome, never a pane, a lease, the app's id or anything the view shows. */
export type SessionViewAudit = (line: {
  /** The op, or null when the request did not parse. */
  readonly op: "open" | "renew" | "close" | null;
  /** `ok`, or the error code answered. */
  readonly outcome: string;
}) => Promise<void>;

/**
 * The owner's live view (docs/session-view.md D4): one line per `open` and `close` and per refusal. A renewal that
 * holds writes none: one every 20 s per open view would bury every other line.
 */
export function sessionViewAudit(sink: AuditSink): SessionViewAudit {
  const origin: SessionViewOrigin = "session-view";
  return async (line) => {
    await sink(`audit session-view origin=${origin} op=${line.op ?? "-"} outcome=${line.outcome}`);
  };
}

export type WatchOrigin = "watch";

/** Why a watch left the table (`watches.ts`), the closed set `op=end` writes. */
export type WatchEndReason =
  | "terminal"
  | "unreadable"
  | "session"
  | "task"
  | "ended"
  | "expired"
  | "invalid"
  | "replaced"
  | "nolistener"
  | "dropped"
  | "restart";

export interface WatchAuditLine {
  readonly op: "add" | "remove" | "declare" | "event" | "end";
  readonly kind?: WatchKind;
  /** A note's kind: a `watch-event` body's, or `no_leader`, `expired`, `invalid`, `fleet_full`, `comments_muted`. */
  readonly event?: WatchNoteBody["kind"];
  readonly reason?: WatchEndReason;
  /** `ok` or a refusal's code for an add or remove; `delivered` or `sent` for a note. */
  readonly outcome?: WatchReplyCode | "ok" | "delivered" | "sent";
}

export type WatchAudit = (line: WatchAuditLine) => Promise<void>;

/**
 * A watch's lifecycle (DESIGN.md, "Watches"): every value is from a closed set above, so there is nothing to quote and
 * nothing user-supplied to leak. Never a URL, owner, repo, number, head, check name or watch id.
 */
export function watchAudit(sink: AuditSink): WatchAudit {
  const origin: WatchOrigin = "watch";
  return async (line) => {
    await sink(
      `audit watch origin=${origin} op=${line.op} kind=${line.kind ?? "-"} event=${line.event ?? "-"} reason=${line.reason ?? "-"} outcome=${line.outcome ?? "-"}`,
    );
  };
}

export type KeepOpenOrigin = "keep-open";

export interface KeepOpenAuditLine {
  /** `hold` and `release` are a session's own frames; `end` is the daemon dropping a hold whose session is gone. */
  readonly op: "hold" | "release" | "end";
  /** `ok` or a refusal's code for a frame; absent for an `end`. */
  readonly outcome?: KeepOpenReplyCode | "ok";
}

export type KeepOpenAudit = (line: KeepOpenAuditLine) => Promise<void>;

/** A session's hold on the custodian (DESIGN.md, "Keep open"): closed values only, never a pane, task or session id. */
export function keepOpenAudit(sink: AuditSink): KeepOpenAudit {
  const origin: KeepOpenOrigin = "keep-open";
  return async (line) => {
    await sink(`audit keep-open origin=${origin} op=${line.op} outcome=${line.outcome ?? "-"}`);
  };
}
