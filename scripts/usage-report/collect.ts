// The usage report's collector (README.md beside it): this machine's Claude Code transcripts and Codex
// session logs, rolled up per day, harness, account, model and project, as compact JSON.
//
//   bun collect.ts --machine <name> --out <file> [--tz <IANA zone>] [--send <taskId>] [--seance <path>] [--probe]
//
// Reads usage counters, model names, cwds (resolved to repo names), session ids, each Claude config dir's
// cleanupPeriodDays and each Codex login's account and user id, which leave only as a hash. Never prompt or
// message text. Imports nothing outside node and Bun on purpose: the hub hands this one file to the other
// machines as a note.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/** The column order of `rows`; build.ts refuses a snapshot with any other. */
export const COLUMNS = "day,h,a,m,p,in,out,cw5,cw1,cr,msgs,sess";
/** A séance note's text cap is larger; a part this size leaves room for its header. */
const NOTE_CHUNK = 24_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function parse(line: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(line);
    return isRecord(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function walk(dir: string, suffix: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e);
    try {
      if (statSync(p).isDirectory()) walk(p, suffix, out);
      else if (e.endsWith(suffix)) out.push(p);
    } catch {
      continue;
    }
  }
  return out;
}

// --- cwd -> project: the origin's owner/repo, worktrees folded into their repo

function originOf(gitDir: string): string | undefined {
  try {
    const url = /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/u.exec(readFileSync(join(gitDir, "config"), "utf8"))?.[1];
    if (url === undefined) return undefined;
    const parts = url
      .replace(/\.git$/u, "")
      .replace(/\/_git\//u, "/")
      .split(/[/:]/u)
      .filter(Boolean);
    return parts.slice(-2).join("/");
  } catch {
    return undefined;
  }
}

function gitDirFor(root: string, home: string): string | undefined {
  for (let d = root; d.length > 1 && d !== home; d = dirname(d)) {
    const g = join(d, ".git");
    if (!existsSync(g)) continue;
    try {
      if (statSync(g).isDirectory()) return g;
      const wt = /gitdir:\s*(.+)/u.exec(readFileSync(g, "utf8"))?.[1]?.trim();
      if (wt === undefined) return undefined;
      const common = join(wt, "commondir");
      return existsSync(common) ? join(wt, readFileSync(common, "utf8").trim()) : wt;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function projectNamer(home: string): (cwd: string | undefined) => string {
  const cache = new Map<string, string>();
  // A cwd whose checkout is gone (an ad-hoc worktree such as ~/ws/web-perf or ~/ws/.wt-web-otel): match it to a
  // live sibling repo by name prefix or `wt-<suffix>-`, else keep its first two levels. build.ts's `projects`
  // rules name what this cannot.
  const guessDeleted = (rel: string): string => {
    const [ws = "", dir] = rel.split("/");
    if (dir === undefined) return `~/${ws}`;
    let siblings: string[] = [];
    try {
      siblings = readdirSync(join(home, ws)).filter((s) => existsSync(join(home, ws, s, ".git")));
    } catch {
      siblings = [];
    }
    const byPrefix = siblings
      .filter((s) => dir === s || dir.startsWith(`${s}-`))
      .toSorted((a, b) => b.length - a.length)[0];
    const wt = /^\.?wt-([a-z]+)-/u.exec(dir)?.[1];
    const byWt = wt === undefined ? undefined : siblings.find((s) => s === wt || s.endsWith(`-${wt}`));
    const hit = byPrefix ?? byWt;
    const g = hit === undefined ? undefined : gitDirFor(join(home, ws, hit), home);
    return (g === undefined ? undefined : originOf(g)) ?? `~/${ws}/${dir}`;
  };
  const name = (root: string): string => {
    const g = gitDirFor(root, home);
    const origin = g === undefined ? undefined : originOf(g);
    if (origin !== undefined) return origin;
    if (root === home) return "~ (home)";
    if (root.startsWith("/tmp") || root.startsWith("/private/") || root.startsWith("/var/folders")) return "(tmp)";
    if (root.includes("/.seance-custodian")) return "(séance custodian)";
    if (root.includes("/.local/state/seance/")) return "(séance internals)";
    return root.startsWith(`${home}/`) ? guessDeleted(root.slice(home.length + 1)) : basename(root);
  };
  return (cwd) => {
    if (cwd === undefined || cwd === "") return "(unknown)";
    const root = cwd.replace(/\/\.claude\/worktrees\/.*$/u, "").replace(/\/\.worktrees\/.*$/u, "");
    const hit = cache.get(root);
    if (hit !== undefined) return hit;
    const named = name(root);
    cache.set(root, named);
    return named;
  };
}

// --- the rollup

interface Counters {
  in: number;
  out: number;
  cw5: number;
  cw1: number;
  cr: number;
  msgs: number;
  sess: number;
}

interface Session {
  first: string;
  readonly harness: string;
  readonly account: string;
  project: string;
  readonly byModel: Map<string, number>;
}

const SEP = "\u0001";

class Rollup {
  readonly rows = new Map<string, Counters>();
  readonly sessions = new Map<string, Session>();

  constructor(private readonly dayOf: (ts: string) => string) {}

  add(key: readonly string[], d: Partial<Counters>): void {
    const k = key.join(SEP);
    const r = this.rows.get(k) ?? { in: 0, out: 0, cw5: 0, cw1: 0, cr: 0, msgs: 0, sess: 0 };
    r.in += d.in ?? 0;
    r.out += d.out ?? 0;
    r.cw5 += d.cw5 ?? 0;
    r.cw1 += d.cw1 ?? 0;
    r.cr += d.cr ?? 0;
    r.msgs += d.msgs ?? 0;
    r.sess += d.sess ?? 0;
    this.rows.set(k, r);
  }

  noteSession(id: string, ts: string, s: Omit<Session, "first" | "byModel">, model: string, tokens: number): void {
    let session = this.sessions.get(id);
    if (session === undefined) {
      session = { ...s, first: ts, byModel: new Map() };
      this.sessions.set(id, session);
    }
    if (ts < session.first) {
      session.first = ts;
      session.project = s.project;
    }
    session.byModel.set(model, (session.byModel.get(model) ?? 0) + tokens);
  }

  /** Each session counts once: on its first day, under its most-used model. */
  countSessions(): void {
    for (const s of this.sessions.values()) {
      let best = "(unknown)";
      let max = -1;
      for (const [m, t] of s.byModel) {
        if (t <= max) continue;
        best = m;
        max = t;
      }
      this.add([this.dayOf(s.first), s.harness, s.account, best, s.project], { sess: 1 });
    }
  }
}

// --- Claude Code

const HARNESS_BY_ENTRY: Readonly<Record<string, string>> = {
  cli: "Claude Code",
  "claude-vscode": "Claude Code (IDE)",
  "claude-desktop": "Claude Desktop",
};

function harnessOf(entry: string | undefined): string {
  if (entry === undefined) return "Claude Code";
  return HARNESS_BY_ENTRY[entry] ?? (entry.startsWith("sdk") ? "Claude Agent SDK" : `Claude (${entry})`);
}

/** Reads every `~/.claude*` config dir; returns each account's cleanupPeriodDays, null when unset (30 days). */
function readClaude(
  home: string,
  rollup: Rollup,
  projectOf: (cwd: string | undefined) => string,
  dayOf: (ts: string) => string,
) {
  const keep: Record<string, number | null> = {};
  const seen = new Set<string>();
  let files = 0;
  const dirs = readdirSync(home)
    .filter((e) => /^\.claude(-[\w.-]+)?$/u.test(e))
    .map((e) => join(home, e))
    .filter((d) => existsSync(join(d, "projects")));
  for (const cfg of dirs) {
    const b = basename(cfg);
    const account = b === ".claude" ? "default" : b.slice(".claude-".length);
    let days: unknown;
    try {
      days = parse(readFileSync(join(cfg, "settings.json"), "utf8"))?.["cleanupPeriodDays"];
    } catch {
      days = undefined;
    }
    keep[account] = typeof days === "number" && Number.isFinite(days) ? days : null;
    for (const f of walk(join(cfg, "projects"), ".jsonl")) {
      files++;
      let text: string;
      try {
        text = readFileSync(f, "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
        const d = parse(line);
        const timestamp = str(d?.["timestamp"]);
        const m = rec(d?.["message"]);
        if (d?.["type"] !== "assistant" || !isRecord(m["usage"]) || timestamp === undefined) continue;
        const model = str(m["model"]) ?? "(unknown)";
        if (model === "<synthetic>") continue;
        // A resumed session copies earlier turns into its new file: one request, counted once.
        const key = `${String(m["id"])}:${String(d["requestId"])}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const u = m["usage"];
        const cc = isRecord(u["cache_creation"]) ? u["cache_creation"] : undefined;
        const c = {
          in: count(u["input_tokens"]),
          out: count(u["output_tokens"]),
          cw5: cc === undefined ? count(u["cache_creation_input_tokens"]) : count(cc["ephemeral_5m_input_tokens"]),
          cw1: count(cc?.["ephemeral_1h_input_tokens"]),
          cr: count(u["cache_read_input_tokens"]),
        };
        const harness = harnessOf(str(d["entrypoint"]));
        const project = projectOf(str(d["cwd"]));
        rollup.add([dayOf(timestamp), harness, account, model, project], { ...c, msgs: 1 });
        const sessionId = str(d["sessionId"]);
        if (sessionId !== undefined)
          rollup.noteSession(
            `cc:${sessionId}`,
            timestamp,
            { harness, account, project },
            model,
            c.in + c.out + c.cw5 + c.cw1 + c.cr,
          );
      }
    }
  }
  return { keep, files, responses: seen.size };
}

// --- Codex

/** A hash of the login's ChatGPT account and user, so build.ts can merge two logins of one account. */
function codexLogin(codexHome: string): string | null {
  try {
    const tokens = rec(parse(readFileSync(join(codexHome, "auth.json"), "utf8"))?.["tokens"]);
    const account = str(tokens["account_id"]);
    const payload = str(tokens["id_token"])?.split(".")[1];
    if (account === undefined || payload === undefined) return null;
    const auth = rec(parse(Buffer.from(payload, "base64url").toString("utf8"))?.["https://api.openai.com/auth"]);
    const user = str(auth["chatgpt_user_id"]) ?? str(auth["user_id"]);
    return user === undefined ? null : sha256(`codex:${account}:${user}`).slice(0, 16);
  } catch {
    return null;
  }
}

function readCodex(
  home: string,
  rollup: Rollup,
  projectOf: (cwd: string | undefined) => string,
  dayOf: (ts: string) => string,
) {
  const stateHome = process.env["XDG_STATE_HOME"] ?? join(home, ".local", "state");
  const homes = [
    { dir: process.env["CODEX_HOME"] ?? join(home, ".codex"), account: "codex (own)" },
    { dir: join(stateHome, "seance", "codex", "home"), account: "codex (séance)" },
  ];
  const logins: Record<string, string | null> = {};
  const seen = new Set<string>();
  let files = 0;
  for (const { dir, account } of homes) {
    if (!existsSync(dir)) continue;
    logins[account] = codexLogin(dir);
    for (const f of walk(join(dir, "sessions"), ".jsonl")) {
      files++;
      try {
        readCodexLog(readFileSync(f, "utf8"), f, account, seen, rollup, projectOf, dayOf);
      } catch {
        continue;
      }
    }
  }
  return { logins, files, responses: seen.size };
}

function readCodexLog(
  text: string,
  file: string,
  account: string,
  seen: Set<string>,
  rollup: Rollup,
  projectOf: (cwd: string | undefined) => string,
  dayOf: (ts: string) => string,
): void {
  // Newer logs record each response; older ones only a running total, read as its increments.
  const hasRecords = text.includes('"token_usage_record"');
  let model = "(unknown)";
  let cwd: string | undefined;
  let sessionId: string | undefined;
  let lastTotal = -1;
  for (const line of text.split("\n")) {
    const d = line === "" ? undefined : parse(line);
    if (d === undefined) continue;
    const p = rec(d["payload"]);
    if (d["type"] === "session_meta") {
      sessionId = str(p["session_id"]) ?? str(p["id"]);
      cwd = str(p["cwd"]) ?? cwd;
      continue;
    }
    if (d["type"] === "turn_context") {
      model = str(p["model"]) ?? model;
      cwd = str(p["cwd"]) ?? cwd;
      continue;
    }
    let u: Record<string, unknown> | undefined;
    if (hasRecords && d["type"] === "token_usage_record") {
      const id = str(p["response_id"]);
      if (id !== undefined && seen.has(id)) continue;
      if (id !== undefined) seen.add(id);
      u = rec(p["usage"]);
    } else if (!hasRecords && d["type"] === "event_msg" && p["type"] === "token_count" && isRecord(p["info"])) {
      const total = count(rec(p["info"]["total_token_usage"])["total_tokens"]);
      if (total <= lastTotal) continue;
      lastTotal = total;
      u = rec(p["info"]["last_token_usage"]);
    }
    const timestamp = str(d["timestamp"]);
    if (u === undefined || timestamp === undefined) continue;
    const cached = count(u["cached_input_tokens"]);
    const c = {
      in: Math.max(0, count(u["input_tokens"]) - cached),
      out: count(u["output_tokens"]),
      cw5: count(u["cache_write_input_tokens"]),
      cr: cached,
    };
    const project = projectOf(cwd);
    rollup.add([dayOf(timestamp), "Codex", account, model, project], { ...c, msgs: 1 });
    rollup.noteSession(
      `cx:${sessionId ?? file}`,
      timestamp,
      { harness: "Codex", account, project },
      model,
      c.in + c.out + c.cr,
    );
  }
}

/** Other agent harnesses whose usage this does not parse yet: only that they exist is reported. */
const OTHER_HARNESSES: readonly (readonly [string, string])[] = [
  [".gemini/tmp", "Gemini CLI"],
  [".local/share/opencode", "OpenCode"],
  [".cursor", "Cursor"],
  [".aider.chat.history.md", "Aider"],
  [".factory", "Factory Droid"],
  [".config/amp", "Amp"],
  [".qwen", "Qwen Code"],
  [".copilot", "Copilot CLI"],
  ["Library/Application Support/Cursor", "Cursor"],
];

export function collect(machine: string, tz: string, home = homedir()): string {
  const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const dayOf = (ts: string): string => dayFmt.format(new Date(ts));
  const rollup = new Rollup(dayOf);
  const projectOf = projectNamer(home);
  const claude = readClaude(home, rollup, projectOf, dayOf);
  const codex = readCodex(home, rollup, projectOf, dayOf);
  rollup.countSessions();

  const dicts: Record<"h" | "a" | "m" | "p", string[]> = { h: [], a: [], m: [], p: [] };
  const idx = (d: string[], v: string): number => {
    const i = d.indexOf(v);
    return i >= 0 ? i : d.push(v) - 1;
  };
  const rows: (string | number)[][] = [];
  for (const [k, r] of [...rollup.rows].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    const [day = "", h = "", a = "", m = "", p = ""] = k.split(SEP);
    rows.push([
      day,
      idx(dicts.h, h),
      idx(dicts.a, a),
      idx(dicts.m, m),
      idx(dicts.p, p),
      r.in,
      r.out,
      r.cw5,
      r.cw1,
      r.cr,
      r.msgs,
      r.sess,
    ]);
  }
  const json = JSON.stringify({
    v: 1,
    machine,
    tz,
    at: new Date().toISOString(),
    other: [...new Set(OTHER_HARNESSES.filter(([p]) => existsSync(join(home, p))).map(([, n]) => n))],
    keep: claude.keep,
    codex: codex.logins,
    cols: COLUMNS,
    ...dicts,
    rows,
  });
  console.error(
    `${machine}: ${claude.files} Claude files, ${codex.files} Codex files, ${claude.responses + codex.responses} responses, ` +
      `${rollup.sessions.size} sessions, ${rows.length} rows, ${json.length} bytes, sha256 ${sha256(json).slice(0, 16)}`,
  );
  return json;
}

/** The parts `collect` sends for one JSON payload; reassemble.ts joins them back. */
export function usageNotes(machine: string, json: string, probe = false): string[] {
  const sha = sha256(json).slice(0, 16);
  const parts: string[] = [];
  if (probe) parts.push("(probe: send path works)");
  else for (let i = 0; i < json.length; i += NOTE_CHUNK) parts.push(json.slice(i, i + NOTE_CHUNK));
  return parts.map((part, i) => `USAGE-DATA machine=${machine} sha=${sha} part=${i + 1}/${parts.length}\n${part}`);
}

/**
 * Sends each text as a séance note to a task through this session's own `seance mcp`, which the daemon binds to
 * the calling claude by peer pid: no agent retypes a payload. Throws on the first note that is not sent.
 */
export async function sendNotes(to: string, texts: readonly string[], seance = "seance"): Promise<void> {
  const proc = Bun.spawn([seance, "mcp"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const pending = new Map<number, { resolve: (reply: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  void (async () => {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of proc.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const msg = parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        const id = msg?.["id"];
        if (msg === undefined || typeof id !== "number") continue;
        pending.get(id)?.resolve(msg);
        pending.delete(id);
      }
    }
    for (const p of pending.values()) p.reject(new Error("seance mcp exited before it answered"));
    pending.clear();
  })();
  let nextId = 1;
  const write = (frame: object): void => {
    void proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
    void proc.stdin.flush();
  };
  const rpc = (method: string, params: unknown): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      write({ id, method, params });
    });
  try {
    await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "usage-report", version: "1" },
    });
    write({ method: "notifications/initialized" });
    for (const [i, text] of texts.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- one note at a time, in order
      const reply = await rpc("tools/call", { name: "send_message", arguments: { to, kind: "note", text } });
      const failed = reply["error"] !== undefined || rec(reply["result"])["isError"] === true;
      console.error(
        `note ${i + 1}/${texts.length}: ${failed ? "FAILED " : ""}${JSON.stringify(reply["result"] ?? reply["error"]).slice(0, 300)}`,
      );
      if (failed) throw new Error(`note ${i + 1} of ${texts.length} was not sent`);
    }
  } finally {
    void proc.stdin.end();
    proc.kill();
  }
}

export function argOf(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.main) {
  const machine = argOf("--machine");
  const out = argOf("--out");
  if (machine === undefined || out === undefined) throw new Error("--machine and --out are required");
  const json = collect(machine, argOf("--tz") ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  writeFileSync(out, json);
  const to = argOf("--send");
  if (to !== undefined)
    await sendNotes(to, usageNotes(machine, json, process.argv.includes("--probe")), argOf("--seance"));
}
