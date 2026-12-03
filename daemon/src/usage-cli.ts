import { access, readFile } from "node:fs/promises";
import { cliSink, usageImportAudit } from "./audit.ts";
import { usageLine } from "./commands.ts";
import { loadConfig } from "./config.ts";
import { readSource } from "./selfsource.ts";
import { pidAlive, readRuntime, readState } from "./state.ts";
import { parseProjectRules, parseSnapshot, planImport, type ProjectRule } from "./usage-import.ts";
import { UsageStore, usagePath } from "./usage-store.ts";

/**
 * `seance usage import <snapshot> [--projects <config.json>] [--dry-run]` (DESIGN.md, Daemon, "Token usage", the
 * import): the interim report's snapshot of this machine into its usage store, for the days its transcripts were
 * deleted before the daemon's first read. Prints counts and dates, never a path or a project the snapshot named; its
 * audit line (`usageImportAudit`) carries counts alone.
 */

const USAGE = usageLine("usage");

export interface ImportArgs {
  readonly file: string;
  readonly projects?: string;
  readonly dryRun: boolean;
}

/** Exported for tests. Null on a usage error. */
export function parseImportArgs(args: readonly string[]): ImportArgs | null {
  let file: string | undefined;
  let projects: string | undefined;
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--projects") {
      projects = args[++i];
      if (projects === undefined || projects === "" || projects.startsWith("-")) return null;
    } else if (arg.startsWith("-") || file !== undefined) {
      return null;
    } else {
      file = arg;
    }
  }
  return file === undefined ? null : { file, dryRun, ...(projects === undefined ? {} : { projects }) };
}

const fail = (message: string): void => {
  console.error(message);
  process.exitCode = 1;
};

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Why a write must wait, or null: a running daemon of another build may hold its change sequence in memory, as one
 * older than the shared sequence did, and would reuse the numbers this writes.
 */
async function writerConflict(): Promise<string | null> {
  const runtime = await readRuntime();
  if (runtime === null || !pidAlive(runtime.pid)) return null;
  const own = (await readSource())?.sha ?? null;
  if (own !== null && runtime.sha === own) return null;
  const running = runtime.sha?.slice(0, 12) ?? "unknown";
  return `the running daemon (pid ${runtime.pid}) is build ${running}, not this checkout's ${own?.slice(0, 12) ?? "unknown"}: run \`seance update\` (or \`seance restart\` after a pull) first, or use --dry-run`;
}

const n = (value: number): string => value.toLocaleString("en-US");

async function importSnapshot(args: ImportArgs): Promise<void> {
  const snapshot = parseSnapshot(await readJson(args.file));
  if (snapshot === null) return fail("not a usage report snapshot (scripts/usage-report/collect.ts, v1)");
  const { name } = await loadConfig();
  if (snapshot.machine !== name) return fail(`the snapshot is ${snapshot.machine}'s; this machine is ${name}`);
  let rules: ProjectRule[] = [];
  if (args.projects !== undefined) {
    const parsed = parseProjectRules(await readJson(args.projects));
    if (parsed === null) return fail("--projects: no readable `projects` rules ({match, name}) in that file");
    rules = parsed;
  }
  const path = usagePath();
  try {
    await access(path);
  } catch {
    return fail("no usage store on this machine yet: start the daemon and let it read this machine's transcripts");
  }
  if (!args.dryRun) {
    const conflict = await writerConflict();
    if (conflict !== null) return fail(conflict);
  }
  const store = await UsageStore.open(path);
  try {
    // Before the first whole read, a day the store is still reading would look deleted.
    if (!store.backfilled) return fail("the daemon has not finished its first read of this machine's transcripts");
    const origins = ((await readState())?.repos ?? []).flatMap((repo) =>
      repo.origin === undefined ? [] : [repo.origin],
    );
    const plan = planImport(snapshot, {
      known: new Set([...store.projects(), ...origins]),
      spans: store.accountSpans(),
      rules,
    });
    if (plan === null)
      return fail(`${snapshot.tz}: a day there does not start on the hour, so hourly rows cannot hold it`);
    const outcomes = store.replaceDays(plan.days, args.dryRun);
    const verb = args.dryRun ? "would replace" : "replaced";
    let replaced = 0;
    let added = 0;
    for (const [i, outcome] of outcomes.entries()) {
      const day = plan.days[i];
      if (day === undefined || !outcome.replaced) continue;
      replaced++;
      added += outcome.snapshot - outcome.held;
      console.log(
        `${day.day}  ${day.ag}${day.x === "" ? "" : `:${day.x}`}  ${n(outcome.held)} -> ${n(outcome.snapshot)} tokens`,
      );
    }
    console.log(
      `${verb} ${replaced} of ${outcomes.length} days (${n(added)} tokens more); the rest the store already holds whole`,
    );
    if (plan.skipped > 0)
      console.log(`left out ${plan.skipped} rows naming a config dir or harness séance has no name for`);
    if (plan.other > 0) console.log(`${n(plan.other)} tokens of those days filed under (other): no known repo matched`);
    if (!args.dryRun) await usageImportAudit(cliSink)(outcomes.length, replaced, added);
  } finally {
    store.close();
  }
}

export async function cmdUsage(rest: readonly string[]): Promise<void> {
  const [verb, ...args] = rest;
  const parsed = verb === "import" ? parseImportArgs(args) : null;
  if (parsed === null) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  await importSnapshot(parsed);
}
