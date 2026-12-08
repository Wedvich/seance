// The session digest's tool classes, caps and summary grammar (docs/session-view.md D2.2, D3; docs/session-events.md
// SE1). Copied byte for byte to `claude-mods/session-events/hooks/tool-summary.ts`, since a mod imports nothing from
// outside its own folder: `tool-summary.test.ts` holds the two equal, so this file imports nothing either.

/** What a reader draws a tool row by, without knowing any agent's tool names. */
export const TOOL_CLASSES = ["shell", "edit", "read", "search", "web", "agent", "mcp", "other"] as const;

export type ToolClass = (typeof TOOL_CLASSES)[number];

export const TOOL_STATUSES = ["running", "ok", "error", "denied"] as const;

export type ToolStatus = (typeof TOOL_STATUSES)[number];

export const PLAN_STEP_STATUSES = ["pending", "active", "done"] as const;

export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];

/** Steps a plan holds; past it, done steps go first, counted in `more`, then the last open ones, in `moreOpen`. */
export const PLAN_STEPS_MAX = 24;
/** UTF-8 bytes of one step's text. */
export const PLAN_STEP_BYTES = 120;
export const TOOL_NAME_BYTES = 64;
export const TOOL_SUMMARY_BYTES = 96;
/** A path in a summary keeps its tail: the file name is what says the most. */
export const TOOL_PATH_BYTES = 120;
/** The mod sends a digest-only frame at most this often; one riding a state report that is due anyway is free. */
export const SESSION_DIGEST_MIN_INTERVAL_MS = 10_000;

/**
 * At most `max` steps: done steps cut first, oldest first, then from the end. Order kept. The mod cuts its frame and
 * the daemon its copy with this one function, so the two never disagree on which steps a long plan shows.
 */
export function fitPlan<T extends { readonly status: PlanStepStatus }>(steps: readonly T[], max: number): readonly T[] {
  if (steps.length <= max) return steps;
  let over = steps.length - max;
  const kept = steps.filter((step) => {
    if (over > 0 && step.status === "done") {
      over -= 1;
      return false;
    }
    return true;
  });
  return kept.slice(0, max);
}

/** A cut plan: the steps kept, and what was cut counted by kind so a reader's `[done, total]` stays exact. */
export interface TrimmedPlan<T> {
  readonly steps: readonly T[];
  /** Done steps cut. */
  readonly more?: number;
  /** Open (pending or active) steps cut. */
  readonly moreOpen?: number;
}

/** `fitPlan`, counting what it cut onto what an earlier cut (`carried`) already counted. */
export function trimPlan<T extends { readonly status: PlanStepStatus }>(
  steps: readonly T[],
  max: number,
  carried: { readonly more?: number; readonly moreOpen?: number } = {},
): TrimmedPlan<T> {
  const kept = fitPlan(steps, max);
  const doneOf = (list: readonly T[]): number => list.filter((step) => step.status === "done").length;
  const cutDone = doneOf(steps) - doneOf(kept);
  const more = (carried.more ?? 0) + cutDone;
  const moreOpen = (carried.moreOpen ?? 0) + steps.length - kept.length - cutDone;
  return { steps: kept, ...(more > 0 ? { more } : {}), ...(moreOpen > 0 ? { moreOpen } : {}) };
}

/** Claude Code's and Codex's own tool names, by class; an MCP tool is classed by its prefix, anything else `other`. */
const CLASS_OF: ReadonlyMap<string, ToolClass> = new Map([
  ["Bash", "shell"],
  ["PowerShell", "shell"],
  ["commandExecution", "shell"],
  ["Edit", "edit"],
  ["MultiEdit", "edit"],
  ["Write", "edit"],
  ["NotebookEdit", "edit"],
  ["fileChange", "edit"],
  ["Read", "read"],
  ["imageView", "read"],
  ["Grep", "search"],
  ["Glob", "search"],
  ["LS", "search"],
  ["ToolSearch", "search"],
  ["WebFetch", "web"],
  ["WebSearch", "web"],
  ["webSearch", "web"],
  ["Agent", "agent"],
  ["Task", "agent"],
  ["collabAgentToolCall", "agent"],
  ["mcpToolCall", "mcp"],
]);

export function toolClassOf(name: string): ToolClass {
  if (name.startsWith("mcp__")) return "mcp";
  return CLASS_OF.get(name) ?? "other";
}

/** Programs whose first words name what they do (`gh pr checks`), and the only ones whose words are kept. */
const SUBCOMMAND_TOOLS: ReadonlySet<string> = new Set([
  "git",
  "gh",
  "bun",
  "pnpm",
  "npm",
  "cargo",
  "go",
  "docker",
  "kubectl",
  "az",
  "make",
  "seance",
]);

const SUBCOMMAND_WORD = /^[a-z][a-z0-9:_-]{0,23}$/u;
/** A program's basename worth naming; anything else (a quoted or expanded word) names nothing. */
const PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/u;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const DURATION = /^\d+(?:\.\d+)?[smhd]?$/u;
const SEGMENTS_MAX = 3;

interface Word {
  readonly text: string;
  /** Any part of it was quoted or escaped: never a program or a subcommand word. */
  readonly quoted: boolean;
}

type Piece = { readonly word: Word } | { readonly op: string };

/**
 * A command's words and its `&&`, `||`, `;`, `|` and newline separators, quote-aware: a separator or a space inside
 * quotes or after a backslash is part of a word, so nothing quoted is ever split into something that reads as a
 * program. Not a shell parser: what it misreads can only drop a segment's name, never keep text the grammar refuses.
 */
function piecesOf(command: string): readonly Piece[] {
  const pieces: Piece[] = [];
  let text = "";
  let quoted = false;
  let open = false;
  let quote: "'" | '"' | null = null;
  const flush = (): void => {
    if (open) pieces.push({ word: { text, quoted } });
    text = "";
    quoted = false;
    open = false;
  };
  const chars = [...command];
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i] ?? "";
    if (quote !== null) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && i + 1 < chars.length) {
        i += 1;
        text += chars[i] ?? "";
      } else text += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      quoted = true;
      open = true;
      continue;
    }
    if (char === "\\" && i + 1 < chars.length) {
      i += 1;
      text += chars[i] ?? "";
      quoted = true;
      open = true;
      continue;
    }
    const next = chars[i + 1];
    if ((char === "&" && next === "&") || (char === "|" && next === "|")) {
      flush();
      pieces.push({ op: char + next });
      i += 1;
      continue;
    }
    if (char === ";" || char === "|" || char === "\n") {
      flush();
      pieces.push({ op: char === "\n" ? ";" : char });
      continue;
    }
    if (/\s/u.test(char)) {
      flush();
      continue;
    }
    text += char;
    open = true;
  }
  flush();
  return pieces;
}

/** Drops leading assignments and the wrappers `env`, `sudo`, `timeout N` and `nice`, each with its own options. */
function unwrapped(words: readonly Word[]): readonly Word[] {
  let i = 0;
  for (;;) {
    while (i < words.length && ASSIGNMENT.test(words[i]?.text ?? "")) i += 1;
    const head = words[i];
    if (head === undefined || head.quoted) return words.slice(i);
    const name = head.text.split("/").at(-1) ?? "";
    if (name !== "env" && name !== "sudo" && name !== "timeout" && name !== "nice") return words.slice(i);
    i += 1;
    while (i < words.length && (words[i]?.text ?? "").startsWith("-")) {
      const flag = words[i]?.text ?? "";
      i += 1;
      // The options that take a separate argument: `sudo -u bob`, `nice -n 5`, `env -u NAME`, `timeout -s KILL`.
      if (["-u", "-g", "-n", "-s", "-k", "-C", "-h", "-p"].includes(flag)) i += 1;
    }
    if (name === "timeout" && DURATION.test(words[i]?.text ?? "")) i += 1;
  }
}

/** One segment's name: the program's basename, and its subcommand words when it is a known subcommand tool. */
function segmentName(words: readonly Word[]): string | null {
  const [program, ...rest] = unwrapped(words);
  if (program === undefined || program.quoted) return null;
  const base = program.text.split("/").at(-1) ?? "";
  if (!PROGRAM.test(base)) return null;
  if (!SUBCOMMAND_TOOLS.has(base)) return base;
  const kept = [base];
  for (const word of rest.slice(0, 2)) {
    if (word.quoted || !SUBCOMMAND_WORD.test(word.text)) break;
    kept.push(word.text);
  }
  return kept.join(" ");
}

/**
 * A shell command reduced to D2.2's fixed grammar: at most three segments, each its program's basename (plus one or
 * two subcommand words for a known tool), joined by the separators between them. `gh pr checks 512 --watch` is
 * `gh pr checks`; `curl -H "Authorization: …"` is `curl`. No argument, path, quoted word or expansion survives.
 * Empty when nothing in the command names a program.
 */
export function commandSummary(command: string): string {
  const out: string[] = [];
  let words: Word[] = [];
  let op = "";
  let segments = 0;
  let more = false;
  const close = (): void => {
    const name = segmentName(words);
    words = [];
    if (name === null) return;
    if (segments === SEGMENTS_MAX) {
      more = true;
      return;
    }
    if (out.length > 0) out.push(op === ";" ? "; " : ` ${op} `);
    out.push(name);
    segments += 1;
  };
  for (const piece of piecesOf(command)) {
    if ("word" in piece) {
      words.push(piece.word);
      continue;
    }
    if (words.length > 0) {
      close();
      if (segments > 0) op = piece.op;
    }
  }
  if (words.length > 0) close();
  return fitBytes(`${out.join("")}${more ? " …" : ""}`, TOOL_SUMMARY_BYTES);
}

const utf8 = new TextEncoder();

/** Cut to `max` UTF-8 bytes on a code point; `fromEnd` keeps the tail and marks the cut with `…`. */
export function fitBytes(text: string, max: number, fromEnd = false): string {
  if (utf8.encode(text).length <= max) return text;
  const chars = fromEnd ? [...text].toReversed() : [...text];
  let bytes = fromEnd ? utf8.encode("…").length : 0;
  const kept: string[] = [];
  for (const char of chars) {
    const size = utf8.encode(char).length;
    if (bytes + size > max) break;
    bytes += size;
    kept.push(char);
  }
  return fromEnd ? `…${kept.toReversed().join("")}` : kept.join("");
}

/** A path relative to `cwd` when inside it, its tail kept within `TOOL_PATH_BYTES`. */
export function pathSummary(path: string, cwd: string): string {
  const root = cwd.replace(/\/+$/u, "");
  const relative = root !== "" && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  return fitBytes(relative, TOOL_PATH_BYTES, true);
}

function stringField(input: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * A Claude tool call's summary (D2.2), never a raw input: a Bash call's own `description` first, else the command's
 * grammar; an edit, write or read its path relative to `cwd`; a subagent call its type; anything else none (the name
 * alone says it). `input` is the call's arguments as the engine spread them.
 */
export function toolSummary(tool: string, input: Readonly<Record<string, unknown>>, cwd: string): string | undefined {
  switch (tool) {
    case "Bash":
    case "PowerShell": {
      const description = stringField(input, "description");
      if (description !== undefined) return fitBytes(description.trim(), TOOL_SUMMARY_BYTES);
      const command = stringField(input, "command");
      const summary = command === undefined ? "" : commandSummary(command);
      return summary === "" ? undefined : summary;
    }
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "Read": {
      const path = stringField(input, "file_path");
      return path === undefined ? undefined : pathSummary(path, cwd);
    }
    case "NotebookEdit": {
      const path = stringField(input, "notebook_path");
      return path === undefined ? undefined : pathSummary(path, cwd);
    }
    case "Agent":
    case "Task": {
      const type = stringField(input, "subagent_type");
      return type === undefined ? undefined : fitBytes(type, TOOL_SUMMARY_BYTES);
    }
    default:
      return undefined;
  }
}
