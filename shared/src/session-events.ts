import { isRecord } from "./parse.ts";
import { AGENT_KINDS, displayLine } from "./tags.ts";
import {
  trimPlan,
  PLAN_STEP_BYTES,
  PLAN_STEP_STATUSES,
  PLAN_STEPS_MAX,
  TOOL_CLASSES,
  TOOL_NAME_BYTES,
  TOOL_STATUSES,
  TOOL_SUMMARY_BYTES,
  type PlanStepStatus,
  type ToolClass,
  type ToolStatus,
} from "./tool-summary.ts";
import {
  BACKGROUND_COUNT_MAX,
  BACKGROUND_KINDS,
  NEEDS_INPUT_REASONS,
  SESSION_DIGEST_ERROR_CODES,
  SESSION_STATES,
  type BackgroundWork,
  type SessionDigestGit,
  type NeedsInputReason,
  type SessionDigest,
  type SessionDigestRequest,
  type SessionDigestResponse,
  SESSION_VIEW_ERROR_CODES,
  SESSION_VIEW_OPS,
  type SessionViewEvent,
  type SessionViewRequest,
  type SessionViewResponse,
} from "./types.ts";

/**
 * The agent-neutral model of what a session does (docs/session-events.md SE1): one event shape that each agent's adapter
 * maps onto once, so every reader reads one shape. Level 0 (`state`, the turns) is today's frame and travels as it
 * does; level 1 (`plan`, the last `tool`, `diff`) is the session digest, coalesced, the latest of each kind kept by the
 * daemon in memory only; level 2 (every `tool`, `message`) travels only while a view is open, and nobody keeps it.
 *
 * Every text here is prompt-derived (SE4): sealed on every relay leg, held only in memory, never logged, audited,
 * persisted, put in argv, a status, a store record, a push, the archive, a scheduler-sealed reply, MCP or a custodian
 * round. Each parser below makes a fresh value and scrubs the text as it reads it.
 */

export interface PlanStep {
  readonly text: string;
  readonly status: PlanStepStatus;
}

/**
 * A plan: the whole list each time, at most `PLAN_STEPS_MAX` steps. `more` counts the done steps cut to fit and
 * `moreOpen` the open ones (`trimPlan`), so `[done, total]` stays exact however long the plan.
 */
export interface Plan {
  readonly steps: readonly PlanStep[];
  readonly more?: number;
  readonly moreOpen?: number;
}

export interface ToolReading {
  /** The agent's own name (`Bash`, `commandExecution`). */
  readonly name: string;
  readonly class: ToolClass;
  /** D2.2's summary, never a raw input. */
  readonly summary?: string;
  readonly status: ToolStatus;
}

/**
 * `sessionDigest` on a `session-event` frame (SE5): the session's own claim of its level-1 reading, its whole snapshot
 * each time, replacing what the daemon held (a part it leaves out is none). Display-only: it binds, routes, moves,
 * settles and alerts nothing.
 */
export interface SessionDigestClaim {
  readonly plan?: Plan;
  readonly tool?: ToolReading;
}

const TURN_ID = /^[\w.:-]{1,128}$/u;
const TURN_END_STATUSES = ["completed", "interrupted", "failed"] as const;
const MESSAGE_ROLES = ["user", "assistant"] as const;
const MESSAGE_PARTS = ["delta", "final"] as const;
const DIFF_FIELDS = ["files", "insertions", "deletions", "ahead", "dirty"] as const;
const TOOL_ID = /^[\w.:-]{1,128}$/u;

/** SE3's caps on level 2. */
export const MESSAGE_TEXT_BYTES = 4096;
export const EVENT_BATCH_BYTES = 32_768;
export const EVENT_BATCH_MAX = 64;
const CUT_MARK = " […]";

type Base = { readonly seq: number; readonly at: number };

export type SessionModelEvent =
  | (Base & {
      readonly kind: "state";
      readonly state: Exclude<(typeof SESSION_STATES)[number], "done">;
      readonly reason?: NeedsInputReason;
      readonly tool?: string;
      readonly asks?: true;
    })
  | (Base & { readonly kind: "turn-start"; readonly turn: string })
  | (Base & {
      readonly kind: "turn-end";
      readonly turn: string;
      readonly status: (typeof TURN_END_STATUSES)[number];
    })
  | (Base & { readonly kind: "plan" } & Plan)
  | (Base & { readonly kind: "tool"; readonly id: string } & ToolReading)
  | (Base & {
      readonly kind: "message";
      readonly role: (typeof MESSAGE_ROLES)[number];
      readonly text: string;
      readonly turn: string;
      readonly part: (typeof MESSAGE_PARTS)[number];
    })
  | (Base & { readonly kind: "diff" } & Readonly<Record<(typeof DIFF_FIELDS)[number], number>>);

function oneOf<T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find((v) => v === value);
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** A step's or name's text through `displayLine` to its cap; null when nothing printable is left. */
function line(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const kept = displayLine(value, max);
  return kept === "" ? null : kept;
}

/**
 * A plan held to its caps: each step's text one display line of at most `PLAN_STEP_BYTES`, a step with no printable
 * text or an unknown status dropped alone. Past `PLAN_STEPS_MAX`, done steps go first, counted in `more`, then the
 * last open ones, in `moreOpen`. Null when `raw` is not a plan.
 */
export function parsePlan(raw: unknown): Plan | null {
  if (!isRecord(raw) || !Array.isArray(raw["steps"])) return null;
  const steps: PlanStep[] = [];
  for (const step of raw["steps"]) {
    if (!isRecord(step)) continue;
    const text = line(step["text"], PLAN_STEP_BYTES);
    const status = oneOf(PLAN_STEP_STATUSES, step["status"]);
    if (text !== null && status !== undefined) steps.push({ text, status });
  }
  return trimPlan(steps, PLAN_STEPS_MAX, {
    ...(isCount(raw["more"]) ? { more: raw["more"] } : {}),
    ...(isCount(raw["moreOpen"]) ? { moreOpen: raw["moreOpen"] } : {}),
  });
}

/** A tool reading held to its caps; null for a name `displayLine` leaves empty or an unknown class or status. */
export function parseToolReading(raw: unknown): ToolReading | null {
  if (!isRecord(raw)) return null;
  const name = line(raw["name"], TOOL_NAME_BYTES);
  const cls = oneOf(TOOL_CLASSES, raw["class"]);
  const status = oneOf(TOOL_STATUSES, raw["status"]);
  if (name === null || cls === undefined || status === undefined) return null;
  const summary = line(raw["summary"], TOOL_SUMMARY_BYTES);
  return { name, class: cls, status, ...(summary === null ? {} : { summary }) };
}

/**
 * A frame's `digest` (SE5): `plan` and `tool`, each kept as its parser holds it and dropped alone otherwise; any other
 * key is ignored. Undefined when nothing is kept, never a reason to drop the frame.
 */
export function parseSessionDigestClaim(raw: unknown): SessionDigestClaim | undefined {
  if (!isRecord(raw)) return undefined;
  const plan = raw["plan"] === undefined ? null : parsePlan(raw["plan"]);
  const tool = raw["tool"] === undefined ? null : parseToolReading(raw["tool"]);
  if (plan === null && tool === null) return undefined;
  return { ...(plan === null ? {} : { plan }), ...(tool === null ? {} : { tool }) };
}

const utf8 = new TextEncoder();

/** C0 and C1 controls but `\n` and `\t`, bidi overrides and isolates, and lone surrogates: what `message.text` loses (SE4). */
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const MESSAGE_UNSAFE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F‪-‮⁦-⁩]|\p{Cs}/gu;

/**
 * A message's text as a view may render it: the unsafe characters dropped, line breaks kept, cut on a code point to
 * `MESSAGE_TEXT_BYTES` with the cut marked. Rendered as text, never HTML or markdown (docs/session-view.md D5).
 */
export function messageText(raw: string): string {
  const clean = raw.replace(MESSAGE_UNSAFE, "");
  if (utf8.encode(clean).length <= MESSAGE_TEXT_BYTES) return clean;
  const room = MESSAGE_TEXT_BYTES - utf8.encode(CUT_MARK).length;
  let bytes = 0;
  let out = "";
  for (const char of clean) {
    const size = utf8.encode(char).length;
    if (bytes + size > room) break;
    bytes += size;
    out += char;
  }
  return out + CUT_MARK;
}

function parseOne(raw: unknown): SessionModelEvent | null {
  if (!isRecord(raw)) return null;
  const { seq, at, kind } = raw;
  if (!isCount(seq) || !isCount(at)) return null;
  const base = { seq, at };
  switch (kind) {
    case "state": {
      const state = oneOf(SESSION_STATES, raw["state"]);
      // `done` is a report a session sends, never a state it rests in.
      if (state === undefined || state === "done") return null;
      const reason = state === "needs-input" ? oneOf(NEEDS_INPUT_REASONS, raw["reason"]) : undefined;
      const tool = reason === "permission" ? line(raw["tool"], TOOL_NAME_BYTES) : null;
      return {
        ...base,
        kind,
        state,
        ...(reason === undefined ? {} : { reason }),
        ...(tool === null ? {} : { tool }),
        ...(state === "idle" && raw["asks"] === true ? { asks: true } : {}),
      };
    }
    case "turn-start": {
      const turn = raw["turn"];
      return typeof turn === "string" && TURN_ID.test(turn) ? { ...base, kind, turn } : null;
    }
    case "turn-end": {
      const turn = raw["turn"];
      const status = oneOf(TURN_END_STATUSES, raw["status"]);
      if (typeof turn !== "string" || !TURN_ID.test(turn) || status === undefined) return null;
      return { ...base, kind, turn, status };
    }
    case "plan": {
      const plan = parsePlan(raw);
      return plan === null ? null : { ...base, kind, ...plan };
    }
    case "tool": {
      const id = raw["id"];
      const tool = parseToolReading(raw);
      if (typeof id !== "string" || !TOOL_ID.test(id) || tool === null) return null;
      return { ...base, kind, id, ...tool };
    }
    case "message": {
      const role = oneOf(MESSAGE_ROLES, raw["role"]);
      const part = oneOf(MESSAGE_PARTS, raw["part"]);
      const { text, turn } = raw;
      if (role === undefined || part === undefined || typeof text !== "string") return null;
      if (typeof turn !== "string" || !TURN_ID.test(turn)) return null;
      return { ...base, kind, role, part, turn, text: messageText(text) };
    }
    case "diff": {
      const counts: Partial<Record<(typeof DIFF_FIELDS)[number], number>> = {};
      for (const field of DIFF_FIELDS) {
        const value = raw[field];
        if (!isCount(value)) return null;
        counts[field] = value;
      }
      const { files = 0, insertions = 0, deletions = 0, ahead = 0, dirty = 0 } = counts;
      return { ...base, kind, files, insertions, deletions, ahead, dirty };
    }
    default:
      return null;
  }
}

/**
 * A level-2 batch (SE3, SE5): at most `EVENT_BATCH_MAX` events and `EVENT_BATCH_BYTES` of JSON, each parsed into a
 * fresh value and dropped alone when malformed, in the order sent. Null for anything that is not a batch within its
 * caps. Read off a `session-event` frame's `events` (a Claude pane's, E4) and a `session-view-event` (at a client).
 */
export function parseSessionEvents(raw: unknown): readonly SessionModelEvent[] | null {
  if (!Array.isArray(raw) || raw.length > EVENT_BATCH_MAX) return null;
  if (utf8.encode(JSON.stringify(raw)).length > EVENT_BATCH_BYTES) return null;
  const events: SessionModelEvent[] = [];
  for (const item of raw) {
    const event = parseOne(item);
    if (event !== null) events.push(event);
  }
  return events;
}

/** A tmux pane id, as `SessionEntry.id` carries it. */
const PANE_ID = /^%\d{1,10}$/u;

/** `session-digest`, at the daemon: exactly `{ pane }`, a pane id. Null for anything else, an extra field included. */
export function parseSessionDigestRequest(value: unknown): SessionDigestRequest | null {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "pane")) return null;
  const { pane } = value;
  return typeof pane === "string" && PANE_ID.test(pane) ? { pane } : null;
}

/** `SessionEntry.plan` at a client: `[done, total]` with `done <= total`, else undefined. */
export function parsePlanCounts(value: unknown): readonly [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [done, total] = value;
  return isCount(done) && isCount(total) && done <= total ? [done, total] : undefined;
}

function parseGit(raw: unknown): SessionDigestGit | undefined {
  if (!isRecord(raw)) return undefined;
  const { files, insertions, deletions, ahead, dirty, at } = raw;
  if (![files, insertions, deletions, ahead, dirty, at].every(isCount)) return undefined;
  return {
    files: Number(files),
    insertions: Number(insertions),
    deletions: Number(deletions),
    ahead: Number(ahead),
    dirty: Number(dirty),
    at: Number(at),
  };
}

function parseBackground(raw: unknown): BackgroundWork | undefined {
  if (!isRecord(raw)) return undefined;
  const work: BackgroundWork = {};
  for (const kind of BACKGROUND_KINDS) {
    const count = raw[kind];
    if (isCount(count) && count > 0 && count <= BACKGROUND_COUNT_MAX) work[kind] = count;
  }
  return work;
}

/**
 * A `session-digest` answer at a client: every text re-held to its cap as the daemon held it, each part dropped alone
 * when malformed; a code it does not know reads as a failure (null).
 */
export function parseSessionDigestResponse(value: unknown): SessionDigestResponse | null {
  if (!isRecord(value)) return null;
  if (value["ok"] === false) {
    const code = oneOf(SESSION_DIGEST_ERROR_CODES, value["code"]);
    const message = value["message"];
    return code === undefined || typeof message !== "string" ? null : { ok: false, code, message };
  }
  const raw = value["sessionDigest"];
  if (value["ok"] !== true || !isRecord(raw)) return null;
  const agent = oneOf(AGENT_KINDS, raw["agent"]);
  if (!isCount(raw["at"]) || agent === undefined) return null;
  const planAt = isRecord(raw["plan"]) ? raw["plan"]["at"] : undefined;
  const plan = isCount(planAt) ? parsePlan(raw["plan"]) : null;
  const toolAt = isRecord(raw["tool"]) ? raw["tool"]["at"] : undefined;
  const tool = isCount(toolAt) ? parseToolReading(raw["tool"]) : null;
  const git = parseGit(raw["git"]);
  const background = parseBackground(raw["background"]);
  const sessionDigest: SessionDigest = {
    at: raw["at"],
    agent,
    ...(plan === null || !isCount(planAt) ? {} : { plan: { ...plan, at: planAt } }),
    ...(tool === null || !isCount(toolAt) ? {} : { tool: { ...tool, at: toolAt } }),
    ...(git === undefined ? {} : { git }),
    ...(background === undefined ? {} : { background }),
  };
  return { ok: true, sessionDigest };
}

/** A lease id: the app's own random pick, never a secret (it is in every frame of the stream). */
const LEASE_ID = /^[\w-]{16,64}$/u;

/** `session-view`, at the daemon: exactly `{ pane, op, lease }`. Null for anything else, an extra field included. */
export function parseSessionViewRequest(value: unknown): SessionViewRequest | null {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "pane" && key !== "op" && key !== "lease")) {
    return null;
  }
  const { pane, lease } = value;
  const op = oneOf(SESSION_VIEW_OPS, value["op"]);
  if (typeof pane !== "string" || !PANE_ID.test(pane) || op === undefined) return null;
  return typeof lease === "string" && LEASE_ID.test(lease) ? { pane, op, lease } : null;
}

/** Whether `value` reads as a lease id: what a client mints (`crypto.randomUUID()` qualifies) and the daemon takes. */
export function isSessionViewLease(value: unknown): value is string {
  return typeof value === "string" && LEASE_ID.test(value);
}

/**
 * A `session-view` answer at a client: the digest re-held as `parseSessionDigestResponse` holds it, dropped alone when
 * malformed; a code it does not know reads as a failure (null).
 */
export function parseSessionViewResponse(value: unknown): SessionViewResponse | null {
  if (!isRecord(value)) return null;
  if (value["ok"] === false) {
    const code = oneOf(SESSION_VIEW_ERROR_CODES, value["code"]);
    const message = value["message"];
    return code === undefined || typeof message !== "string" ? null : { ok: false, code, message };
  }
  if (value["ok"] !== true) return null;
  const seq = value["seq"];
  const digest =
    value["sessionDigest"] === undefined
      ? null
      : parseSessionDigestResponse({ ok: true, sessionDigest: value["sessionDigest"] });
  return {
    ok: true,
    ...(isCount(seq) ? { seq } : {}),
    ...(digest !== null && digest.ok ? { sessionDigest: digest.sessionDigest } : {}),
  };
}

/** A `session-view-event` at a client: its lease, pane and batch under the batch's caps; null for anything else. */
export function parseSessionViewEvent(value: unknown): SessionViewEvent | null {
  if (!isRecord(value)) return null;
  const { lease, pane } = value;
  if (!isSessionViewLease(lease) || typeof pane !== "string" || !PANE_ID.test(pane)) return null;
  const events = parseSessionEvents(value["events"]);
  return events === null ? null : { lease, pane, events };
}
