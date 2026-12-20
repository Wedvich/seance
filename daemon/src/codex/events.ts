import {
  commandSummary,
  fitBytes,
  isRecord,
  messageText,
  parsePlan,
  parseToolReading,
  pathSummary,
  toolClassOf,
  TOOL_SUMMARY_BYTES,
  type NeedsInputReason,
  type Plan,
  type PlanStepStatus,
  type SessionState,
  type ToolReading,
  type ToolStatus,
} from "@seance/shared";
import type { UnstampedEvent } from "../session-views.ts";
import type { CodexNotification } from "./client.ts";

/**
 * A Codex session's notifications read into session events (docs/codex.md, "State: the server's notifications";
 * DESIGN.md, Daemon, "Codex session events"). Pure: the registry (`codex/sessions.ts`) feeds it what its connection
 * hears, and hands what comes back to the session-event step.
 *
 * Bound by construction: `thread` is the id this daemon's own `thread/start` returned, and a notification naming any
 * other is dropped (S3 saw Codex's own ephemeral thread report on the same connection mid-turn). What is kept is a
 * state, a turn id, a rate-limit nudge and the session digest's level 1 (a plan, a tool reading: docs/session-events.md
 * SE2), each after a parse that requires it, and an agent message's last `ASKS_TAIL` characters for the turn-end
 * classifier alone (`codex/asks.ts`); never a reasoning, a command, or a tool's input or output.
 */

/** What one notification means for the session. */
export type CodexSignal =
  | {
      readonly kind: "state";
      readonly state: Exclude<SessionState, "done">;
      readonly turnEnded?: true;
      /** Beside `turnEnded`: the turn completed, never interrupted or failed, so its last answer may ask (`asks.ts`). */
      readonly completed?: true;
      readonly reason?: NeedsInputReason;
    }
  | { readonly kind: "turn"; readonly turn: string | null }
  /**
   * A completed agent message's tail, held by the registry until its turn ends, for the classifier alone: never logged,
   * reported or kept past that turn.
   */
  | { readonly kind: "answer"; readonly tail: string }
  /** `account/rateLimits/updated`: the login's reading moved; the registry reads it whole (`account/rateLimits/read`). */
  | { readonly kind: "rateLimits" }
  /** `turn/plan/updated`: the session's whole plan, held to the digest's caps (`parsePlan`). */
  | { readonly kind: "plan"; readonly plan: Plan }
  /**
   * A tool item's start or completion. `id` is the item's, so a late completion of an earlier item is told from the one
   * running now; `reading` is held to the digest's caps (`parseToolReading`).
   */
  | { readonly kind: "tool"; readonly id: string; readonly reading: ToolReading };

/**
 * The answer's tail the classifier reads, as the mod's `ASKS_TAIL` (claude-mods/session-events/hooks/register.ts): a
 * question to the person comes last, and a long report costs nothing more.
 */
export const ASKS_TAIL = 2_000;

/** A turn id as the registry holds it for `turn/interrupt`: bounded, printable, never logged. */
const TURN_ID_MAX = 128;
/** An item id, as the model's `tool.id` (SE1): what tells one tool item from another, never shown. */
const ITEM_ID = /^[\w.:-]{1,128}$/u;

/** Codex's plan step statuses onto the model's (SE2: `inProgress` becomes `active`). */
const PLAN_STATUS: ReadonlyMap<unknown, PlanStepStatus> = new Map([
  ["pending", "pending"],
  ["inProgress", "active"],
  ["completed", "done"],
]);

/**
 * The tool items (SE2), each named by its own type, which `toolClassOf` classes. Every other item (a message, a
 * reasoning, a plan, a compaction, a sub-agent's activity) is no tool.
 */
const TOOL_ITEMS: ReadonlySet<string> = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "webSearch",
  "collabAgentToolCall",
  "imageView",
]);

/**
 * A completed item's status onto the model's: `failed` and a collab call's `interrupted` are `error`, `declined` (an
 * approval refused) `denied`. A `webSearch` or `imageView` carries none, and its completion is `ok`.
 */
const COMPLETED_STATUS: ReadonlyMap<unknown, ToolStatus> = new Map([
  ["completed", "ok"],
  ["failed", "error"],
  ["interrupted", "error"],
  ["declined", "denied"],
]);

/** The session state a thread status reads as (the table's rows), else null: `notLoaded`, `systemError`, garbage. */
export function stateOfStatus(status: unknown): Extract<CodexSignal, { kind: "state" }> | null {
  if (!isRecord(status)) return null;
  const { type } = status;
  if (type === "idle") return { kind: "state", state: "idle" };
  if (type !== "active") return null;
  const flags = status["activeFlags"];
  if (!Array.isArray(flags)) return null;
  // Approval first: the turn waits on it whatever else it waits on, and `permission` is the stricter word.
  if (flags.includes("waitingOnApproval")) return { kind: "state", state: "needs-input", reason: "permission" };
  if (flags.includes("waitingOnUserInput")) return { kind: "state", state: "needs-input", reason: "question" };
  return { kind: "state", state: "busy" };
}

/** A turn's id as `turn/interrupt` takes it, else null. */
export function turnIdOf(turn: unknown): string | null {
  if (!isRecord(turn)) return null;
  const { id } = turn;
  return typeof id === "string" && id !== "" && id.length <= TURN_ID_MAX && /^[\w.:-]+$/u.test(id) ? id : null;
}

/**
 * One notification, for the session on `thread`, as the signals it carries (none for most: deltas, messages,
 * reasoning, MCP status). `cwd` is the pane's, which a tool summary's path is made relative to. `turn/completed`
 * follows the status's `idle` (S3, and the item 7 spike): the status's `idle` is an idle with no turn end, which an
 * idle after a `systemError` stays; the turn's completion is the idle a turn's own end raised (`turnEnded`), as
 * Claude's `Stop` is, whether it completed, failed or was interrupted.
 */
export function codexSignals(notification: CodexNotification, thread: string, cwd = ""): readonly CodexSignal[] {
  const { method, params } = notification;
  if (method === "account/rateLimits/updated") return [{ kind: "rateLimits" }];
  if (!isRecord(params) || params["threadId"] !== thread) return [];
  switch (method) {
    case "thread/status/changed": {
      const state = stateOfStatus(params["status"]);
      return state === null ? [] : [state];
    }
    case "turn/started":
      return [{ kind: "turn", turn: turnIdOf(params["turn"]) }];
    case "turn/completed": {
      const turn = params["turn"];
      const completed = isRecord(turn) && turn["status"] === "completed";
      return [
        { kind: "turn", turn: null },
        { kind: "state", state: "idle", turnEnded: true, ...(completed ? { completed } : {}) },
      ];
    }
    case "thread/closed":
      return [{ kind: "state", state: "ended" }];
    case "turn/plan/updated": {
      const plan = planOf(params["plan"]);
      return plan === null ? [] : [{ kind: "plan", plan }];
    }
    case "item/started":
    case "item/completed": {
      const item = params["item"];
      const tool = toolOf(item, method === "item/completed", cwd);
      if (tool !== null) return [tool];
      const tail = method === "item/completed" ? answerTail(item) : null;
      return tail === null ? [] : [{ kind: "answer", tail }];
    }
    default:
      return [];
  }
}

/** A completed agent message's last `ASKS_TAIL` characters, else null: any other item, or one with no text. */
export function answerTail(item: unknown): string | null {
  if (!isRecord(item) || item["type"] !== "agentMessage") return null;
  const text = item["text"];
  if (typeof text !== "string" || text.trim() === "") return null;
  return text.slice(-ASKS_TAIL);
}

/**
 * Whether a notification may carry a digest signal, read before its thread is known: a plan update or a tool item's
 * `item/*`, never a message's or a reasoning's (their text is never held).
 */
export function mayCarryDigest(notification: CodexNotification): boolean {
  const { method, params } = notification;
  if (method === "turn/plan/updated") return true;
  if (method !== "item/started" && method !== "item/completed") return false;
  const item = isRecord(params) ? params["item"] : undefined;
  return isRecord(item) && typeof item["type"] === "string" && TOOL_ITEMS.has(item["type"]);
}

/** `turn/plan/updated`'s `plan` (`[{step, status}]`) as the model's, a step with an unknown status dropped alone. */
export function planOf(raw: unknown): Plan | null {
  if (!Array.isArray(raw)) return null;
  const steps = raw.flatMap((step: unknown) => {
    if (!isRecord(step)) return [];
    const status = PLAN_STATUS.get(step["status"]);
    return status === undefined ? [] : [{ text: step["step"], status }];
  });
  return parsePlan({ steps });
}

/**
 * A tool item as the digest's last tool (docs/session-view.md D2.2), never its input: a command by the fixed grammar
 * (`commandSummary`), a file change or an image by its first path relative to `cwd`, an MCP or dynamic tool by its
 * server or namespace and its name, a collab call by its constant tool. A web search's query is the session's text and
 * is not kept: the name alone says it, as for Claude's web tools. Null for any other item, or a malformed one.
 */
export function toolOf(item: unknown, completed: boolean, cwd: string): Extract<CodexSignal, { kind: "tool" }> | null {
  if (!isRecord(item)) return null;
  const { type, id } = item;
  if (typeof type !== "string" || !TOOL_ITEMS.has(type) || typeof id !== "string" || !ITEM_ID.test(id)) return null;
  const status: ToolStatus = completed ? (COMPLETED_STATUS.get(item["status"]) ?? "ok") : "running";
  const summary = summaryOf(type, item, cwd);
  const reading = parseToolReading({
    name: type,
    class: toolClassOf(type),
    status,
    ...(summary === undefined ? {} : { summary }),
  });
  return reading === null ? null : { kind: "tool", id, reading };
}

/** The digest's last tool as the registry holds it: the reading, and the item it is of. */
export interface HeldTool {
  readonly id: string;
  readonly reading: ToolReading;
}

/**
 * The last tool after `signal`: any start, and the completion of the item held or of any item once nothing runs. A late
 * completion of an earlier item never covers one still running (Codex runs commands in parallel). Returns `held` itself
 * when nothing changes.
 */
export function nextTool(held: HeldTool | null, signal: Extract<CodexSignal, { kind: "tool" }>): HeldTool | null {
  const running = held?.reading.status === "running";
  if (signal.reading.status !== "running" && running && held?.id !== signal.id) return held;
  return { id: signal.id, reading: signal.reading };
}

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

function summaryOf(type: string, item: Readonly<Record<string, unknown>>, cwd: string): string | undefined {
  switch (type) {
    case "commandExecution": {
      const command = textOf(item["command"]);
      return command === undefined ? undefined : commandSummary(command);
    }
    case "fileChange": {
      const changes = item["changes"];
      const first: unknown = Array.isArray(changes) ? changes[0] : undefined;
      const path = isRecord(first) ? textOf(first["path"]) : undefined;
      return path === undefined ? undefined : pathSummary(path, cwd);
    }
    case "imageView": {
      const path = textOf(item["path"]);
      return path === undefined ? undefined : pathSummary(path, cwd);
    }
    case "mcpToolCall":
    case "dynamicToolCall": {
      const tool = textOf(item["tool"]);
      if (tool === undefined) return undefined;
      const owner = textOf(type === "mcpToolCall" ? item["server"] : item["namespace"]);
      return fitBytes(owner === undefined ? tool : `${owner}/${tool}`, TOOL_SUMMARY_BYTES);
    }
    case "collabAgentToolCall":
      return textOf(item["tool"]);
    default:
      return undefined;
  }
}

/** A level-2 event as the daemon stamps it (`session-views.ts`): `seq` and `at` are the stream's. */
export type CodexViewEvent = UnstampedEvent;

const TURN_END: ReadonlyMap<unknown, "completed" | "interrupted" | "failed"> = new Map([
  ["completed", "completed"],
  ["interrupted", "interrupted"],
  ["failed", "failed"],
]);

/** A user message's text: its `text` inputs joined, an image or a mention left out. */
function userText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((input: unknown) =>
      isRecord(input) && input["type"] === "text" && typeof input["text"] === "string" ? [input["text"]] : [],
    )
    .join("\n");
}

/**
 * One notification, for the session on `thread`, as the live view's events (docs/session-events.md E5): its turns,
 * plan, tool items, and the user's and the agent's completed messages, each held to the model's caps. Called only while
 * a view of the pane is open, so a message's text is read only then and goes only to the view's leases, never held or
 * logged. A delta, a reasoning and a tool's input or output are never mapped.
 */
export function codexViewEvents(notification: CodexNotification, thread: string, cwd = ""): readonly CodexViewEvent[] {
  const { method, params } = notification;
  if (!isRecord(params) || params["threadId"] !== thread) return [];
  switch (method) {
    case "turn/started": {
      const turn = turnIdOf(params["turn"]);
      return turn === null ? [] : [{ kind: "turn-start", turn }];
    }
    case "turn/completed": {
      const turn = turnIdOf(params["turn"]);
      const raw = params["turn"];
      const status = TURN_END.get(isRecord(raw) ? raw["status"] : undefined) ?? "completed";
      return turn === null ? [] : [{ kind: "turn-end", turn, status }];
    }
    case "turn/plan/updated": {
      const plan = planOf(params["plan"]);
      return plan === null ? [] : [{ kind: "plan", ...plan }];
    }
    case "item/started":
    case "item/completed": {
      const item = params["item"];
      const tool = toolOf(item, method === "item/completed", cwd);
      if (tool !== null) return [{ kind: "tool", id: tool.id, ...tool.reading }];
      if (method !== "item/completed" || !isRecord(item)) return [];
      const turn = typeof params["turnId"] === "string" ? turnIdOf({ id: params["turnId"] }) : null;
      if (turn === null) return [];
      const text =
        item["type"] === "agentMessage"
          ? typeof item["text"] === "string"
            ? item["text"]
            : ""
          : item["type"] === "userMessage"
            ? userText(item["content"])
            : "";
      const clean = messageText(text);
      if (clean.trim() === "") return [];
      const role = item["type"] === "agentMessage" ? "assistant" : "user";
      return [{ kind: "message", role, text: clean, turn, part: "final" }];
    }
    default:
      return [];
  }
}
