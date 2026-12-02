import { isRecord, USAGE_LIMITS } from "@seance/shared";
import { codexAccountId } from "./codex/probe.ts";

/**
 * Transcript lines into usage events (DESIGN.md, Daemon, "Token usage"): pure, so a test feeds it lines and a collector
 * feeds it what a file grew by. Only a response's counters, its model, its harness, its session id and its cwd leave
 * a line; never prompt or message text, which stays in the string the caller drops.
 */

/** One model response's usage, as its transcript recorded it; the cwd is named a project by the collector. */
export interface UsageEvent {
  /** Dedup key: a resumed session copies earlier responses into a new file. Null when the line names none. */
  readonly key: string | null;
  /** Unix seconds. */
  readonly ts: number;
  readonly model: string;
  readonly harness: string;
  readonly cwd: string | null;
  readonly session: string | null;
  /** The account the line itself names (a Codex session's creator); undefined leaves it to the source. */
  readonly account?: string;
  readonly in: number;
  readonly out: number;
  readonly cw5: number;
  readonly cw1: number;
  readonly cr: number;
}

export interface ReadResult<S> {
  readonly events: readonly UsageEvent[];
  readonly state: S;
  /** Lines that looked like usage but did not parse into an event: counted for the reader's warning, never shown. */
  readonly malformed: number;
}

export const UNKNOWN_MODEL = "(unknown)";
/** Claude Code writes `<synthetic>` for a turn no model served (an interrupted request, a local command). */
const SYNTHETIC_MODEL = "<synthetic>";
/** Claude Code's harness when a line names none: lines older than `entrypoint` came from the CLI. */
const DEFAULT_CLAUDE_HARNESS = "cli";
const DEFAULT_CODEX_HARNESS = "codex";

const PRINTABLE = /^[\u0021-\u007E]+$/u;

/** A label kept only when it is printable ASCII without spaces and short: a model id or a harness slug, never text. */
export function usageLabel(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max && PRINTABLE.test(value) ? value : null;
}

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function secondsOf(timestamp: unknown): number | null {
  if (typeof timestamp !== "string") return null;
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}

/**
 * A Claude Code transcript's complete lines (`projects/**\/*.jsonl`): one event per assistant response carrying
 * `usage`, keyed `message.id:requestId`. Lines that cannot carry usage are skipped before they are parsed.
 */
export function claudeEvents(text: string): ReadResult<null> {
  const events: UsageEvent[] = [];
  let malformed = 0;
  for (const line of text.split("\n")) {
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
    const d = parseLine(line);
    if (d === null) {
      malformed++;
      continue;
    }
    const message = d["message"];
    if (d["type"] !== "assistant" || !isRecord(message) || !isRecord(message["usage"])) continue;
    const ts = secondsOf(d["timestamp"]);
    if (ts === null) {
      malformed++;
      continue;
    }
    const rawModel = message["model"];
    if (rawModel === SYNTHETIC_MODEL) continue;
    const usage = message["usage"];
    const creation = isRecord(usage["cache_creation"]) ? usage["cache_creation"] : null;
    const id = str(message["id"]);
    const request = str(d["requestId"]);
    const uuid = str(d["uuid"]);
    let key: string | null = null;
    if (id !== null && request !== null) key = `cc:${id}:${request}`;
    else if (uuid !== null) key = `cc:line:${uuid}`;
    events.push({
      key,
      ts,
      model: usageLabel(rawModel, USAGE_LIMITS.model) ?? UNKNOWN_MODEL,
      harness: usageLabel(d["entrypoint"], USAGE_LIMITS.label) ?? DEFAULT_CLAUDE_HARNESS,
      cwd: str(d["cwd"]),
      session: str(d["sessionId"]),
      in: count(usage["input_tokens"]),
      out: count(usage["output_tokens"]),
      // Older lines carry only the total cache write, all of it 5-minute.
      cw5:
        creation === null ? count(usage["cache_creation_input_tokens"]) : count(creation["ephemeral_5m_input_tokens"]),
      cw1: count(creation?.["ephemeral_1h_input_tokens"]),
      cr: count(usage["cache_read_input_tokens"]),
    });
  }
  return { events, state: null, malformed };
}

/**
 * What a Codex session log has said so far, carried from one read of a growing file to the next: its header and
 * turn context come once, its usage lines later. `mode` is how it records usage: `records` (`token_usage_record`, one
 * per response) or `totals` (an older log's `token_count` events, read as their increments).
 */
interface CodexDraft {
  mode: "records" | "totals" | null;
  model: string | null;
  cwd: string | null;
  session: string | null;
  account: string | null;
  harness: string | null;
  lastTotal: number;
}

export type CodexFileState = Readonly<CodexDraft>;

export const CODEX_FILE_START: CodexFileState = {
  mode: null,
  model: null,
  cwd: null,
  session: null,
  account: null,
  harness: null,
  lastTotal: -1,
};

/** The persisted form is the daemon's own: anything it cannot read starts the file's state over. */
export function parseCodexFileState(text: string | null): CodexFileState {
  if (text === null) return CODEX_FILE_START;
  const value = parseLine(text);
  if (value === null) return CODEX_FILE_START;
  const mode = value["mode"] === "records" || value["mode"] === "totals" ? value["mode"] : null;
  const lastTotal = typeof value["lastTotal"] === "number" ? value["lastTotal"] : -1;
  return {
    mode,
    model: str(value["model"]),
    cwd: str(value["cwd"]),
    session: str(value["session"]),
    account: str(value["account"]),
    harness: str(value["harness"]),
    lastTotal,
  };
}

/**
 * A Codex session log's complete lines (`sessions/**\/*.jsonl`). The header names the session, its cwd, its harness
 * (`originator`) and the account that created it (`creator_account_id` and `creator_user_id`, the same two ids the
 * probe keys a login by); each turn's context names the model.
 */
export function codexEvents(text: string, start: CodexFileState): ReadResult<CodexFileState> {
  const events: UsageEvent[] = [];
  let malformed = 0;
  const state: CodexDraft = { ...start };
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const d = parseLine(line);
    if (d === null) {
      malformed++;
      continue;
    }
    const p = isRecord(d["payload"]) ? d["payload"] : {};
    if (d["type"] === "session_meta") {
      state.session = str(p["session_id"]) ?? str(p["id"]) ?? state.session;
      state.cwd = str(p["cwd"]) ?? state.cwd;
      state.harness = usageLabel(p["originator"], USAGE_LIMITS.label) ?? state.harness;
      state.account = codexAccountId(str(p["creator_account_id"]), str(p["creator_user_id"])) ?? state.account;
      continue;
    }
    if (d["type"] === "turn_context") {
      state.model = usageLabel(p["model"], USAGE_LIMITS.model) ?? state.model;
      state.cwd = str(p["cwd"]) ?? state.cwd;
      continue;
    }
    let usage: Record<string, unknown> | null = null;
    let key: string | null = null;
    if (d["type"] === "token_usage_record") {
      // A log that records responses also emits running totals for the same turns: from here on only the records count.
      state.mode = "records";
      const response = str(p["response_id"]);
      key = response === null ? null : `cx:${response}`;
      usage = isRecord(p["usage"]) ? p["usage"] : null;
    } else if (d["type"] === "event_msg" && p["type"] === "token_count" && isRecord(p["info"])) {
      if (state.mode === "records") continue;
      const info = p["info"];
      const total = count(isRecord(info["total_token_usage"]) ? info["total_token_usage"]["total_tokens"] : null);
      if (total <= state.lastTotal) continue;
      state.mode = "totals";
      state.lastTotal = total;
      // The running total is unique within a session, so a re-read file adds nothing twice.
      key = `cx:total:${state.session ?? ""}:${total}`;
      usage = isRecord(info["last_token_usage"]) ? info["last_token_usage"] : null;
    } else {
      continue;
    }
    const ts = secondsOf(d["timestamp"]);
    if (usage === null || ts === null) {
      malformed++;
      continue;
    }
    const cached = count(usage["cached_input_tokens"]);
    events.push({
      key,
      ts,
      model: state.model ?? UNKNOWN_MODEL,
      harness: state.harness ?? DEFAULT_CODEX_HARNESS,
      cwd: state.cwd,
      session: state.session,
      ...(state.account === null ? {} : { account: state.account }),
      // Codex counts cached input inside `input_tokens`; the row keeps them apart, as Claude's do.
      in: Math.max(0, count(usage["input_tokens"]) - cached),
      out: count(usage["output_tokens"]),
      cw5: count(usage["cache_write_input_tokens"]),
      cw1: 0,
      cr: cached,
    });
  }
  return { events, state, malformed };
}
