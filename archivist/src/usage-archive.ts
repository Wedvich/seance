import { Database } from "bun:sqlite";
import { writeFile } from "node:fs/promises";
import type { UsageRow } from "@seance/shared";

/**
 * Entry `n` takes the file from `PRAGMA user_version` n to n + 1, in the transaction that opens it.
 *
 * `usage` is every machine's rows as its daemon last sent them, per store file (`epoch`): a daemon whose
 * `usage.sqlite` was lost starts a new epoch and reads again only the transcripts still on disk, so the old epoch's
 * rows stay beside the new one's rather than being overwritten by smaller counts. `usage_epochs` is each epoch's
 * cursor, the change sequence of the newest row taken, numbered in the order this archive first saw them.
 * `usage_hourly` is the one reading: per machine and hour, the epoch holding the most tokens (on a tie, the newest),
 * whose rows never double a count when two builds named a project or an account apart (A38).
 */
const MIGRATIONS: readonly ((db: Database) => void)[] = [
  (db) => {
    db.exec(`
      CREATE TABLE usage (
        machine TEXT NOT NULL,
        epoch TEXT NOT NULL,
        h INTEGER NOT NULL,
        ag TEXT NOT NULL,
        x TEXT NOT NULL,
        ac TEXT NOT NULL,
        e TEXT NOT NULL,
        m TEXT NOT NULL,
        p TEXT NOT NULL,
        input INTEGER NOT NULL,
        output INTEGER NOT NULL,
        cw5 INTEGER NOT NULL,
        cw1 INTEGER NOT NULL,
        cr INTEGER NOT NULL,
        req INTEGER NOT NULL,
        ses INTEGER NOT NULL,
        q INTEGER NOT NULL,
        PRIMARY KEY (machine, epoch, h, ag, x, ac, e, m, p)
      ) WITHOUT ROWID;
      CREATE INDEX usage_h ON usage (h);
      CREATE TABLE usage_epochs (
        machine TEXT NOT NULL,
        epoch TEXT NOT NULL,
        seq INTEGER NOT NULL,
        first_seen INTEGER NOT NULL,
        q INTEGER NOT NULL,
        PRIMARY KEY (machine, epoch)
      ) WITHOUT ROWID;
      CREATE VIEW usage_hourly AS
        WITH totals AS (
          SELECT machine, epoch, h, sum(input + output + cw5 + cw1 + cr) AS tokens
          FROM usage GROUP BY machine, epoch, h
        ),
        ranked AS (
          SELECT t.machine, t.epoch, t.h,
            row_number() OVER (PARTITION BY t.machine, t.h ORDER BY t.tokens DESC, e.seq DESC) AS rank
          FROM totals t JOIN usage_epochs e ON e.machine = t.machine AND e.epoch = t.epoch
        )
        SELECT u.machine, u.h, u.ag, u.x, u.ac, u.e, u.m, u.p, u.input, u.output, u.cw5, u.cw1, u.cr, u.req, u.ses
        FROM usage u JOIN ranked r ON r.machine = u.machine AND r.epoch = u.epoch AND r.h = u.h
        WHERE r.rank = 1;`);
  },
];

export const USAGE_ARCHIVE_SCHEMA_VERSION = MIGRATIONS.length;

type Key = [h: number, ag: string, x: string, ac: string, e: string, m: string, p: string];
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

/** Where a machine's pull continues: its newest epoch, and how far into it. */
export interface UsageMark {
  readonly epoch: string;
  readonly q: number;
}

/**
 * The archivist's `usage.sqlite` (DESIGN.md, Archivist, A38): each machine's token usage by hour, as its daemon
 * counted it from its transcripts, accounts only as their `account:` store keys. Its own file, as `metrics.sqlite`
 * is, and like `archive.sqlite` no statement here removes a row: a row is replaced only by a later version of itself
 * from the same epoch.
 */
export class UsageArchive {
  readonly #db: Database;
  readonly #upsert;
  readonly #epoch;
  readonly #advance;
  readonly #latest;
  readonly #known;
  readonly #count;

  private constructor(db: Database) {
    this.#db = db;
    try {
      db.exec("PRAGMA busy_timeout = 2000");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.transaction(() => {
        const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
        if (version > USAGE_ARCHIVE_SCHEMA_VERSION) {
          throw new Error(
            `usage.sqlite is at schema ${version}, newer than this build's ${USAGE_ARCHIVE_SCHEMA_VERSION} — update the archivist`,
          );
        }
        for (const migrate of MIGRATIONS.slice(version)) migrate(db);
        if (version < USAGE_ARCHIVE_SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${USAGE_ARCHIVE_SCHEMA_VERSION}`);
      })();
      this.#upsert = db.query<void, [string, string, ...Key, ...Counts]>(
        `INSERT INTO usage (machine, epoch, h, ag, x, ac, e, m, p, input, output, cw5, cw1, cr, req, ses, q)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
         ON CONFLICT (machine, epoch, h, ag, x, ac, e, m, p) DO UPDATE SET
           input = excluded.input, output = excluded.output, cw5 = excluded.cw5, cw1 = excluded.cw1,
           cr = excluded.cr, req = excluded.req, ses = excluded.ses, q = excluded.q
         WHERE excluded.q > usage.q`,
      );
      this.#epoch = db.query<void, [string, string, number]>(
        // `WHERE true`: SQLite reads an upsert's `ON` after a bare `FROM` as a join's.
        `INSERT INTO usage_epochs (machine, epoch, seq, first_seen, q)
         SELECT ?1, ?2, coalesce(max(seq), 0) + 1, ?3, 0 FROM usage_epochs WHERE true
         ON CONFLICT (machine, epoch) DO NOTHING`,
      );
      this.#advance = db.query<void, [number, string, string]>(
        "UPDATE usage_epochs SET q = max(q, ?) WHERE machine = ? AND epoch = ?",
      );
      this.#latest = db.query<{ epoch: string; q: number }, [string]>(
        "SELECT epoch, q FROM usage_epochs WHERE machine = ? ORDER BY seq DESC LIMIT 1",
      );
      this.#known = db.query<{ q: number }, [string, string]>(
        "SELECT q FROM usage_epochs WHERE machine = ? AND epoch = ?",
      );
      this.#count = db.query<{ n: number }, []>("SELECT count(*) AS n FROM usage");
    } catch (err) {
      db.close();
      throw err;
    }
  }

  /** Owner-only, created at that mode before SQLite opens it, so the WAL and shared-memory files take it too. */
  static async open(path: string): Promise<UsageArchive> {
    try {
      await writeFile(path, "", { mode: 0o600, flag: "wx" });
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
    }
    return new UsageArchive(new Database(path, { create: false, strict: true }));
  }

  static memory(): UsageArchive {
    return new UsageArchive(new Database(":memory:", { strict: true }));
  }

  /** The machine's newest epoch and its cursor; null for a machine never pulled. */
  mark(machine: string): UsageMark | null {
    return this.#latest.get(machine) ?? null;
  }

  /** Where a pull of `epoch` continues: its cursor if this archive has seen the epoch, else its start. */
  cursorOf(machine: string, epoch: string): number {
    return this.#known.get(machine, epoch)?.q ?? 0;
  }

  /**
   * One page, in one transaction with its epoch's cursor: a page half written would leave the cursor past rows
   * that never landed. `rows` carry accounts already as store keys. `at` (unix seconds) dates an epoch seen first
   * here.
   */
  write(machine: string, epoch: string, rows: readonly UsageRow[], at: number): void {
    this.#db.transaction(() => {
      this.#epoch.run(machine, epoch, at);
      let q = 0;
      for (const row of rows) {
        this.#upsert.run(
          machine,
          epoch,
          row.h,
          row.ag,
          row.x,
          row.ac,
          row.e,
          row.m,
          row.p,
          row.in,
          row.out,
          row.cw5,
          row.cw1,
          row.cr,
          row.req,
          row.ses,
          row.q,
        );
        q = Math.max(q, row.q);
      }
      this.#advance.run(q, machine, epoch);
    })();
  }

  rowCount(): number {
    return this.#count.get()?.n ?? 0;
  }

  close(): void {
    this.#db.close();
  }
}
