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
 * reader that sees it change knows the sequence started over. The daemon and `seance usage import` both write it: each
 * write is one immediate transaction that takes the sequence on from the file's own highest `q`, never a count held in
 * memory, so neither process reuses a number the other wrote and a reader's cursor skips nothing.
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

/** A row `replaceDays` writes: its key within its day's agent, and its counters. */
export interface ImportRow {
  readonly h: number;
  readonly x: string;
  readonly ac: string;
  readonly e: string;
  readonly m: string;
  readonly p: string;
  readonly input: number;
  readonly output: number;
  readonly cw5: number;
  readonly cw1: number;
  readonly cr: number;
  readonly req: number;
  readonly ses: number;
}

/**
 * One day of one agent from a snapshot, every config dir of it together: its hours `[from, to)` and its rows, each at
 * an hour inside. Never one dir alone: the report and the daemon can file one response under different dirs (a
 * session copied between them, each counting it where it read it first), so only the agent's whole day compares.
 */
export interface ImportDay {
  readonly ag: string;
  readonly from: number;
  readonly to: number;
  readonly rows: readonly ImportRow[];
}

/** Tokens the store held for the day and the snapshot's, and whether the snapshot's replaced them. */
export interface ImportOutcome {
  readonly held: number;
  readonly snapshot: number;
  readonly replaced: boolean;
}

/** An account's rows in one agent's config dir: the first and last hour it was seen there. */
export interface AccountSpan {
  readonly ag: string;
  readonly x: string;
  readonly ac: string;
  readonly from: number;
  readonly to: number;
}

const tokensOf = (row: ImportRow): number => row.input + row.output + row.cw5 + row.cw1 + row.cr;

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
    // The other writer's transactions are short: wait them out rather than fail the round or the import.
    db.exec("PRAGMA busy_timeout = 5000");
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

  /** Inside a write's transaction: the sequence goes on from the file's highest `q`, another process's included. */
  #syncSeq(): void {
    const top = this.#db.query<{ q: number | null }, []>("SELECT max(q) AS q FROM usage").get()?.q ?? 0;
    this.#seq = Math.max(this.#seq, top);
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
    this.#db
      .transaction(() => {
        this.#syncSeq();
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
      })
      .immediate();
    return counted;
  }

  /**
   * A snapshot's days in place of what the store counted for them (DESIGN.md, Daemon, "Token usage", the import): an
   * agent's day whose snapshot holds more tokens than the store's rows in its hours, across every config dir, replaces
   * all of them, since the transcripts behind the difference were deleted before the first read. Each held row is zeroed, never deleted, and every write takes a new
   * `q`, so a reader that already pulled the old rows takes the change. A day the store holds as much of is kept, which
   * makes a second import a no-op. One immediate transaction decides and writes, so no round slips in between;
   * `dryRun` decides alone.
   */
  replaceDays(days: readonly ImportDay[], dryRun: boolean): ImportOutcome[] {
    const run = (): ImportOutcome[] => {
      this.#syncSeq();
      const total = this.#db.query<{ t: number }, [string, number, number]>(
        `SELECT coalesce(sum(input + output + cw5 + cw1 + cr), 0) AS t FROM usage
         WHERE ag = ? AND h >= ? AND h < ?`,
      );
      const held = this.#db.query<SessionRow & { readonly x: string }, [string, number, number]>(
        `SELECT h, x, ac, e, m, p FROM usage
         WHERE ag = ? AND h >= ? AND h < ? AND input + output + cw5 + cw1 + cr + req + ses > 0
         ORDER BY h, x`,
      );
      const zero = this.#db.query<void, [number, ...RowKey]>(
        `UPDATE usage SET input = 0, output = 0, cw5 = 0, cw1 = 0, cr = 0, req = 0, ses = 0, q = ?1
         WHERE h = ?2 AND ag = ?3 AND x = ?4 AND ac = ?5 AND e = ?6 AND m = ?7 AND p = ?8`,
      );
      const put = this.#db.query<void, [...RowKey, ...Counts]>(
        `INSERT INTO usage (h, ag, x, ac, e, m, p, input, output, cw5, cw1, cr, req, ses, q)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT (h, ag, x, ac, e, m, p) DO UPDATE SET
           input = ?8, output = ?9, cw5 = ?10, cw1 = ?11, cr = ?12, req = ?13, ses = ?14, q = ?15`,
      );
      return days.map((day) => {
        const span = [day.ag, day.from, day.to] as const;
        const outcome = {
          held: total.get(...span)?.t ?? 0,
          snapshot: day.rows.reduce((sum, row) => sum + tokensOf(row), 0),
        };
        if (outcome.snapshot <= outcome.held) return { ...outcome, replaced: false };
        if (dryRun) return { ...outcome, replaced: true };
        for (const row of held.all(...span)) {
          this.#seq++;
          zero.run(this.#seq, row.h, day.ag, row.x, row.ac, row.e, row.m, row.p);
        }
        for (const row of day.rows) {
          if (row.h < day.from || row.h >= day.to) throw new Error("import row outside its day");
          this.#seq++;
          const { input, output, cw5, cw1, cr, req, ses } = row;
          put.run(row.h, day.ag, row.x, row.ac, row.e, row.m, row.p, input, output, cw5, cw1, cr, req, ses, this.#seq);
        }
        return { ...outcome, replaced: true };
      });
    };
    const transaction = this.#db.transaction(run);
    return dryRun ? transaction.deferred() : transaction.immediate();
  }

  /** Which account each agent's config dir filed rows under, and when: the import files a snapshot's days by it. */
  accountSpans(): AccountSpan[] {
    return this.#db
      .query<AccountSpan, []>(
        `SELECT ag, x, ac, min(h) AS "from", max(h) AS "to" FROM usage
         WHERE input + output + cw5 + cw1 + cr > 0 GROUP BY ag, x, ac`,
      )
      .all();
  }

  /** Every project the store has a row for. */
  projects(): string[] {
    return this.#db
      .query<{ p: string }, []>("SELECT DISTINCT p FROM usage")
      .all()
      .map((row) => row.p);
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
