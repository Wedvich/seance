import { Database } from "bun:sqlite";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { REPLY_JSON_BUDGET, USAGE_LIMITS, type UsageResponse, type UsageRow } from "@seance/shared";
import { stateDir } from "./paths.ts";

/**
 * The daemon's token-usage history (DESIGN.md, Daemon, "Token usage"): one row per UTC hour, agent, config dir,
 * account, harness, model and project, summed from what the collector read out of this machine's transcripts. Rows are
 * kept forever: a transcript Claude Code or Codex deletes later loses nothing already counted. Each row write takes the
 * next change sequence (`q`), so a reader pages everything changed since its last page; `epoch` names this file, so a
 * reader that sees it change knows the sequence started over.
 */

/** How long a response's dedup key is kept, and how far back a read skips, once the first whole read is done. */
export const USAGE_SEEN_KEEP_S = 90 * 86_400;
const PRUNE_EVERY_S = 86_400;
/** What the reply's own fields cost beside its rows, rounded well up. */
const REPLY_OVERHEAD = 256;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS usage (
    h INTEGER NOT NULL, ag TEXT NOT NULL, x TEXT NOT NULL, ac TEXT NOT NULL, e TEXT NOT NULL, m TEXT NOT NULL,
    p TEXT NOT NULL,
    input INTEGER NOT NULL, output INTEGER NOT NULL, cw5 INTEGER NOT NULL, cw1 INTEGER NOT NULL, cr INTEGER NOT NULL,
    req INTEGER NOT NULL, ses INTEGER NOT NULL, q INTEGER NOT NULL,
    PRIMARY KEY (h, ag, x, ac, e, m, p)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS usage_q ON usage (q);
  CREATE TABLE IF NOT EXISTS seen (k INTEGER PRIMARY KEY, ts INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS seen_ts ON seen (ts);
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, h INTEGER NOT NULL, ac TEXT NOT NULL, e TEXT NOT NULL, p TEXT NOT NULL, m TEXT NOT NULL,
    last INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS sessions_last ON sessions (last);
  CREATE TABLE IF NOT EXISTS session_models (
    id TEXT NOT NULL, m TEXT NOT NULL, tokens INTEGER NOT NULL, PRIMARY KEY (id, m)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS files (
    path TEXT PRIMARY KEY, root TEXT NOT NULL, ident TEXT NOT NULL, offset INTEGER NOT NULL, state TEXT
  ) WITHOUT ROWID;
`;

/** Where a file's read stands: its identity (`dev:ino`), the bytes already read, and a reader's own state. */
export interface FileMark {
  readonly ident: string;
  readonly offset: number;
  readonly state: string | null;
}

/** One response placed in its row: the row key, the counters, and what dedup and session counting need. */
export interface UsageRecord {
  readonly ts: number;
  readonly ag: string;
  readonly x: string;
  readonly ac: string;
  readonly e: string;
  readonly m: string;
  readonly p: string;
  readonly key: string | null;
  readonly session: string | null;
  readonly in: number;
  readonly out: number;
  readonly cw5: number;
  readonly cw1: number;
  readonly cr: number;
}

interface Delta {
  input: number;
  output: number;
  cw5: number;
  cw1: number;
  cr: number;
  req: number;
  ses: number;
}

type RowKey = readonly [h: number, ag: string, x: string, ac: string, e: string, m: string, p: string];
type Counts = [
  input: number,
  output: number,
  cw5: number,
  cw1: number,
  cr: number,
  req: number,
  ses: number,
  q: number,
];

interface SessionRow {
  readonly h: number;
  readonly ac: string;
  readonly e: string;
  readonly p: string;
  readonly m: string;
}

const hourOf = (ts: number): number => ts - (ts % 3600);

/** 64 bits of the key, signed as SQLite stores an integer: collisions at a fleet's request counts are negligible. */
const seenKey = (key: string): bigint => BigInt.asIntN(64, Bun.hash.wyhash(key));

export function usagePath(): string {
  return join(stateDir(), "usage.sqlite");
}

export class UsageStore {
  readonly #db: Database;
  readonly #epoch: string;
  #seq: number;
  #backfilled: number | null;
  #horizon: number;
  #pruned: number;

  private constructor(db: Database) {
    this.#db = db;
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.transaction(() => {
      db.exec(SCHEMA);
      db.query<void, [string]>("INSERT INTO meta (k, v) VALUES ('epoch', ?) ON CONFLICT DO NOTHING").run(
        crypto.randomUUID(),
      );
    })();
    this.#epoch = this.#meta("epoch") ?? "";
    this.#seq = db.query<{ q: number | null }, []>("SELECT max(q) AS q FROM usage").get()?.q ?? 0;
    const backfilled = Number(this.#meta("backfilled") ?? Number.NaN);
    this.#backfilled = Number.isFinite(backfilled) ? backfilled : null;
    this.#horizon = Number(this.#meta("horizon") ?? 0) || 0;
    this.#pruned = Number(this.#meta("pruned") ?? 0) || 0;
  }

  /** Owner-only, created at that mode before SQLite opens it, as `MetricsStore.open` is (its WAL takes the mode). */
  static async open(path: string = usagePath()): Promise<UsageStore> {
    await mkdir(dirname(path), { recursive: true });
    try {
      await writeFile(path, "", { mode: 0o600, flag: "wx" });
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
    }
    return new UsageStore(new Database(path, { create: false, strict: true }));
  }

  /** Tests only: a daemon whose state dir refuses the file keeps no usage, rather than history that dies with it. */
  static memory(): UsageStore {
    return new UsageStore(new Database(":memory:", { strict: true }));
  }

  #meta(k: string): string | null {
    return this.#db.query<{ v: string }, [string]>("SELECT v FROM meta WHERE k = ?").get(k)?.v ?? null;
  }

  #setMeta(k: string, v: string): void {
    this.#db
      .query<void, [string, string]>(
        "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
      )
      .run(k, v);
  }

  get epoch(): string {
    return this.#epoch;
  }

  /** Whether one whole read of every source has landed: until then nothing is skipped as too old. */
  get backfilled(): boolean {
    return this.#backfilled !== null;
  }

  markBackfilled(now: number): void {
    if (this.#backfilled !== null) return;
    this.#setMeta("backfilled", String(now));
    this.#backfilled = now;
  }

  mark(path: string): FileMark | null {
    return (
      this.#db.query<FileMark, [string]>("SELECT ident, offset, state FROM files WHERE path = ?").get(path) ?? null
    );
  }

  /**
   * Forgets the marks of files under `root` that its last whole walk did not find: their responses are counted, and a
   * file back at the same path is read from its start, its responses deduplicated like a resumed session's.
   */
  forgetMissing(root: string, present: ReadonlySet<string>): number {
    const known = this.#db.query<{ path: string }, [string]>("SELECT path FROM files WHERE root = ?").all(root);
    const gone = known.filter(({ path }) => !present.has(path));
    if (gone.length === 0) return 0;
    const forget = this.#db.query<void, [string]>("DELETE FROM files WHERE path = ?");
    this.#db.transaction(() => {
      for (const { path } of gone) forget.run(path);
    })();
    return gone.length;
  }

  /**
   * One read of one file, in one transaction: its records counted (each response once, by its key; once the first
   * whole read is done, none from before the horizon, which a resumed session copied), its sessions placed, and its
   * mark moved, so a crash re-reads the whole slice or none of it. Returns the records counted.
   */
  apply(path: string, root: string, mark: FileMark, records: readonly UsageRecord[]): number {
    let counted = 0;
    this.#db.transaction(() => {
      const deltas = new Map<string, { readonly key: RowKey; readonly delta: Delta }>();
      const deltaOf = (key: RowKey): Delta => {
        const id = JSON.stringify(key);
        const held = deltas.get(id);
        if (held !== undefined) return held.delta;
        const delta: Delta = { input: 0, output: 0, cw5: 0, cw1: 0, cr: 0, req: 0, ses: 0 };
        deltas.set(id, { key, delta });
        return delta;
      };
      const moveSession = (key: RowKey, by: 1 | -1): void => {
        deltaOf(key).ses += by;
      };
      const insertSeen = this.#db.query<void, [bigint, number]>(
        "INSERT INTO seen (k, ts) VALUES (?, ?) ON CONFLICT DO NOTHING",
      );
      for (const record of records) {
        if (this.#backfilled !== null && record.ts < this.#horizon) continue;
        if (record.key !== null && insertSeen.run(seenKey(record.key), record.ts).changes === 0) continue;
        counted++;
        const h = hourOf(record.ts);
        const delta = deltaOf([h, record.ag, record.x, record.ac, record.e, record.m, record.p]);
        delta.input += record.in;
        delta.output += record.out;
        delta.cw5 += record.cw5;
        delta.cw1 += record.cw1;
        delta.cr += record.cr;
        delta.req++;
        if (record.session !== null) this.#placeSession(record, h, moveSession);
      }
      const upsert = this.#db.query<void, [...RowKey, ...Counts]>(
        `INSERT INTO usage (h, ag, x, ac, e, m, p, input, output, cw5, cw1, cr, req, ses, q)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, max(0, ?14), ?15)
         ON CONFLICT (h, ag, x, ac, e, m, p) DO UPDATE SET
           input = input + ?8, output = output + ?9, cw5 = cw5 + ?10, cw1 = cw1 + ?11, cr = cr + ?12,
           req = req + ?13, ses = max(0, ses + ?14), q = ?15`,
      );
      for (const { key, delta } of deltas.values()) {
        const { input, output, cw5, cw1, cr, req, ses } = delta;
        if (input + output + cw5 + cw1 + cr + req === 0 && ses === 0) continue;
        this.#seq++;
        upsert.run(...key, input, output, cw5, cw1, cr, req, ses, this.#seq);
      }
      this.#db
        .query<void, [string, string, string, number, string | null]>(
          `INSERT INTO files (path, root, ident, offset, state) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (path) DO UPDATE SET root = excluded.root, ident = excluded.ident, offset = excluded.offset,
             state = excluded.state`,
        )
        .run(path, root, mark.ident, mark.offset, mark.state);
    })();
    return counted;
  }

  /**
   * A session counts once, in the row of its first hour under the model that has served most of its tokens so far;
   * when either moves, its count moves with it. The rest of its row key is its first response's.
   */
  #placeSession(record: UsageRecord, h: number, move: (key: RowKey, by: 1 | -1) => void): void {
    const id = `${record.ag}\u001F${record.x}\u001F${record.session ?? ""}`;
    const tokens = record.in + record.out + record.cw5 + record.cw1 + record.cr;
    this.#db
      .query<void, [string, string, number]>(
        `INSERT INTO session_models (id, m, tokens) VALUES (?, ?, ?)
         ON CONFLICT (id, m) DO UPDATE SET tokens = tokens + excluded.tokens`,
      )
      .run(id, record.m, tokens);
    const held = this.#db.query<SessionRow, [string]>("SELECT h, ac, e, p, m FROM sessions WHERE id = ?").get(id);
    if (held === null) {
      this.#db
        .query<void, [string, number, string, string, string, string, number]>(
          "INSERT INTO sessions (id, h, ac, e, p, m, last) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, h, record.ac, record.e, record.p, record.m, record.ts);
      move([h, record.ag, record.x, record.ac, record.e, record.m, record.p], 1);
      return;
    }
    const top =
      this.#db
        .query<{ m: string }, [string]>("SELECT m FROM session_models WHERE id = ? ORDER BY tokens DESC, m LIMIT 1")
        .get(id)?.m ?? held.m;
    const first = Math.min(held.h, h);
    if (top !== held.m || first !== held.h) {
      move([held.h, record.ag, record.x, held.ac, held.e, held.m, held.p], -1);
      move([first, record.ag, record.x, held.ac, held.e, top, held.p], 1);
    }
    this.#db
      .query<void, [number, string, number, string]>(
        "UPDATE sessions SET h = ?, m = ?, last = max(last, ?) WHERE id = ?",
      )
      .run(first, top, record.ts, id);
  }

  /**
   * Rows changed after `after`, oldest change first, within `USAGE_LIMITS.page` and the reply budget; `more` while
   * any remain. A page never splits a change, since each row write took a sequence number of its own.
   */
  page(after: number): UsageResponse {
    const rows = this.#db
      .query<
        {
          h: number;
          ag: string;
          x: string;
          ac: string;
          e: string;
          m: string;
          p: string;
          input: number;
          output: number;
          cw5: number;
          cw1: number;
          cr: number;
          req: number;
          ses: number;
          q: number;
        },
        [number, number]
      >(
        `SELECT h, ag, x, ac, e, m, p, input, output, cw5, cw1, cr, req, ses, q FROM usage WHERE q > ?
         ORDER BY q LIMIT ?`,
      )
      .all(after, USAGE_LIMITS.page + 1);
    const out: UsageRow[] = [];
    let size = REPLY_OVERHEAD + Buffer.byteLength(this.#epoch, "utf8");
    for (const { input, output, ...rest } of rows) {
      if (out.length === USAGE_LIMITS.page) break;
      const row: UsageRow = { ...rest, in: input, out: output };
      size += Buffer.byteLength(JSON.stringify(row), "utf8") + 1;
      if (size > REPLY_JSON_BUDGET && out.length > 0) break;
      out.push(row);
    }
    return { epoch: this.#epoch, rows: out, more: out.length < rows.length };
  }

  /**
   * Once a day after the first whole read: dedup keys and sessions older than `USAGE_SEEN_KEEP_S` go, and the horizon
   * moves up to where they went, so a copy of an older response is skipped rather than counted again. Returns whether
   * it pruned.
   */
  prune(now: number): boolean {
    if (this.#backfilled === null || now - this.#pruned < PRUNE_EVERY_S) return false;
    const horizon = now - USAGE_SEEN_KEEP_S;
    this.#db.transaction(() => {
      this.#db.query<void, [number]>("DELETE FROM seen WHERE ts < ?").run(horizon);
      this.#db
        .query<void, [number]>("DELETE FROM session_models WHERE id IN (SELECT id FROM sessions WHERE last < ?)")
        .run(horizon);
      this.#db.query<void, [number]>("DELETE FROM sessions WHERE last < ?").run(horizon);
      this.#setMeta("horizon", String(Math.max(horizon, this.#horizon)));
      this.#setMeta("pruned", String(now));
    })();
    this.#horizon = Math.max(horizon, this.#horizon);
    this.#pruned = now;
    return true;
  }

  close(): void {
    this.#db.close();
  }
}
