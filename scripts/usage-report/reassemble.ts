// Joins each machine's USAGE-DATA notes (collect.ts --send) back into usage-<machine>.json and checks its hash.
//
//   bun reassemble.ts --out <dir> --recent <hours>
//   bun reassemble.ts --out <dir> <files...>
//
// The notes are read where the hub session's inbox reads left them, never retyped: its transcript (*.jsonl, whose
// tool results are searched as decoded strings) and its tool-results/*.txt (where a large read_messages result is
// saved instead). `--recent <hours>` searches every ~/.claude*/projects transcript and tool result written in the
// last <hours>. A part runs from its `USAGE-DATA machine=<m> sha=<16 hex> part=<i>/<n>` line to the next "\n```"
// (how the inbox shows a note) or the string's end. A machine is written only when every part is present and the
// hash matches; of several complete snapshots of one machine, the one collected last wins.
import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { argOf } from "./collect.ts";

const HEAD = /USAGE-DATA machine=(\S+) sha=([0-9a-f]{16}) part=(\d+)\/(\d+)\n/gu;

function* strings(v: unknown): Generator<string> {
  if (typeof v === "string") yield v;
  else if (Array.isArray(v)) for (const x of v) yield* strings(x);
  else if (typeof v === "object" && v !== null) for (const x of Object.values(v)) yield* strings(x);
}

function* texts(path: string): Generator<string> {
  const raw = readFileSync(path, "utf8");
  if (!path.endsWith(".jsonl")) {
    yield raw;
    return;
  }
  for (const line of raw.split("\n")) {
    if (!line.includes("USAGE-DATA")) continue;
    try {
      yield* strings(JSON.parse(line));
    } catch {
      continue;
    }
  }
}

function recent(hours: number): string[] {
  const since = Date.now() - hours * 3_600_000;
  const home = homedir();
  const found: string[] = [];
  for (const cfg of readdirSync(home).filter((e) => e.startsWith(".claude"))) {
    const projects = join(home, cfg, "projects");
    let paths: string[];
    try {
      paths = [...new Bun.Glob("{*/*.jsonl,*/*/tool-results/*.txt}").scanSync({ cwd: projects })];
    } catch {
      continue;
    }
    for (const p of paths) {
      try {
        if (statSync(join(projects, p)).mtimeMs >= since) found.push(join(projects, p));
      } catch {
        continue;
      }
    }
  }
  console.error(`searching ${found.length} file(s) written in the last ${hours} h`);
  return found;
}

export interface Reassembled {
  /** machine -> the newest complete, verified snapshot's JSON */
  readonly snapshots: ReadonlyMap<string, string>;
  readonly log: readonly string[];
}

export function reassemble(sources: Iterable<string>): Reassembled {
  const parts = new Map<string, Map<number, string>>();
  const totals = new Map<string, number>();
  const log: string[] = [];
  for (const text of sources) {
    for (const m of text.matchAll(HEAD)) {
      const [, machine = "", sha = "", part = "", total = ""] = m;
      const start = m.index + m[0].length;
      const end = text.indexOf("\n```", start);
      let chunk = end < 0 ? text.slice(start) : text.slice(start, end);
      const key = `${machine} ${sha}`;
      totals.set(key, Number(total));
      const got = parts.get(key) ?? new Map<number, string>();
      const prev = got.get(Number(part));
      if (prev !== undefined && prev !== chunk) {
        log.push(`${key} part ${part}: two different copies; keeping the longer`);
        if (prev.length > chunk.length) chunk = prev;
      }
      got.set(Number(part), chunk);
      parts.set(key, got);
    }
  }
  const complete = new Map<string, { at: string; body: string }>();
  for (const [key, got] of [...parts].toSorted(([x], [y]) => (x < y ? -1 : 1))) {
    const [machine = "", sha = ""] = key.split(" ");
    const n = totals.get(key) ?? 0;
    const missing = Array.from({ length: n }, (_, i) => i + 1).filter((i) => !got.has(i));
    if (missing.length > 0) {
      log.push(`${key}: missing parts ${missing.join(", ")} of ${n}`);
      continue;
    }
    const body = Array.from({ length: n }, (_, i) => got.get(i + 1) ?? "").join("");
    if (body.startsWith("(probe")) {
      log.push(`${key}: a --probe send, skipped`);
      continue;
    }
    const digest = new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 16);
    if (digest !== sha) {
      log.push(`${key}: ${n} parts, sha ${digest} MISMATCH`);
      continue;
    }
    const parsed: unknown = JSON.parse(body);
    const at = typeof parsed === "object" && parsed !== null && "at" in parsed ? String(parsed.at) : "";
    log.push(`${key}: ${n} parts, ${Buffer.byteLength(body)} bytes, collected ${at}, OK`);
    const prior = complete.get(machine);
    if (prior === undefined || at > prior.at) complete.set(machine, { at, body });
  }
  const snapshots = new Map<string, string>();
  for (const [machine, { body }] of complete) snapshots.set(machine, body);
  return { snapshots, log };
}

if (import.meta.main) {
  const out = argOf("--out");
  const hours = argOf("--recent");
  const files = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));
  if (out === undefined || (hours === undefined && files.length === 0))
    throw new Error("usage: bun reassemble.ts --out <dir> (--recent <hours> | <files...>)");
  const paths = hours === undefined ? files : recent(Number(hours));
  const result = reassemble(paths.flatMap((p) => Array.from(texts(p))));
  for (const line of result.log) console.log(line);
  mkdirSync(out, { recursive: true });
  for (const [machine, body] of result.snapshots) {
    writeFileSync(join(out, `usage-${machine}.json`), body);
    console.log(`wrote ${join(out, `usage-${machine}.json`)}`);
  }
}
