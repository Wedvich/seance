import {
  chainTags,
  nextSlot,
  REPEAT_FLOOR_MS,
  REPEAT_LIMITS,
  repeatRunId,
  sameRepeat,
  seriesPromptOf,
  type RepeatEnd,
  type TaskSpec,
} from "@seance/shared";
import { FINISHED, type Task } from "./task.ts";

/**
 * The leader's half of repeating tasks (DESIGN.md, Scheduler, "Repeating tasks"; docs/triggers.md, "The mint"):
 * what the write that finishes a run stamps, and the next run it creates. Pure; `Scheduler` does the writes.
 * `nextSlot` itself lives in `shared/` because clients name slots too.
 */

export { nextSlot };

/** The slot a run held: its `notBefore`, or when it was created for a first run that ran at once. */
function runSlot(task: Task): number {
  return task.spec.notBefore ?? task.createdAt;
}

/** Why the series ends at this finish, or null when it goes on. */
function endOf(task: Task): RepeatEnd | null {
  if (task.state === "cancelled") return "cancelled";
  if (task.state !== "failed") return null;
  if (task.failure?.code === "repeat_limit") return "limit";
  return (task.spec.failures ?? 0) >= REPEAT_LIMITS.failures ? "failures" : null;
}

/**
 * `after` with the mint's write-ahead stamp, when it is the write that finishes a run carrying `repeat` (from an
 * unfinished `before`) and the run was not passed: `repeatEnd` when the series ends here, else `repeatNext` with the
 * first slot after `now` and at least `REPEAT_FLOOR_MS` after the run's own slot, or `repeatEnd: "no_slot"` when
 * there is none in the horizon. Every other write is returned as it is, so the stamp is computed once and read
 * thereafter, whichever path finished the run (a verdict, a cancel, admission, expiry).
 */
export function repeatStamp(before: Task, after: Task, now: number): Task {
  const { repeat } = after.spec;
  if (repeat === undefined || FINISHED.includes(before.state) || !FINISHED.includes(after.state)) return after;
  // A pass carries the series on: its successor mints at its own finish.
  if (after.state === "superseded" || after.repeatNext !== undefined || after.repeatEnd !== undefined) return after;
  const ended = endOf(after);
  if (ended !== null) return { ...after, repeatEnd: ended };
  const slot = nextSlot(repeat, Math.max(now, runSlot(after) + REPEAT_FLOOR_MS - 1));
  return slot === null ? { ...after, repeatEnd: "no_slot" } : { ...after, repeatNext: { slot } };
}

/** The series a run belongs to: its `series`, or its own id on a first run. */
export function seriesOf(task: Task): string {
  return task.spec.series ?? task.id;
}

/**
 * The next run's spec, from the finished `run` and its stamped `slot`: what shapes the session (prompt — the series'
 * own, `seriesPromptOf` — title, repo, mode, model, effort, autonomy or plan, skill), what it needs (`requires`,
 * `agent`), what settles it (`until`), its `creator.*` tags, and the series (`repeat`, `series`, `failures` counted
 * on a failure and reset by a `done`). Never what places or orders a run (`deps`, `batch`, a pin, `avoid`, `lineage`,
 * `base`, `continues`, `succeeds`) nor attachments. `client` is the scheduler's.
 */
export function repeatRunSpec(run: Task, slot: number, client: string): TaskSpec {
  const { spec } = run;
  const prompt = seriesPromptOf(spec);
  const creator = chainTags(spec.tags, "creator");
  const failures = run.state === "failed" ? (spec.failures ?? 0) + 1 : 0;
  return {
    repo: spec.repo,
    mode: spec.mode === "here" ? "here" : "worktree",
    ...(prompt === undefined ? {} : { prompt }),
    ...(spec.title === undefined ? {} : { title: spec.title }),
    ...(spec.model === undefined ? {} : { model: spec.model }),
    ...(spec.effort === undefined ? {} : { effort: spec.effort }),
    ...(spec.plan === undefined ? {} : { plan: spec.plan }),
    ...(spec.autonomy === undefined ? {} : { autonomy: spec.autonomy }),
    ...(spec.skill === undefined ? {} : { skill: spec.skill }),
    ...(spec.requires === undefined ? {} : { requires: spec.requires }),
    ...(spec.until === undefined ? {} : { until: spec.until }),
    ...(creator === undefined ? {} : { tags: creator }),
    ...(spec.agent === undefined ? {} : { agent: spec.agent }),
    client,
    notBefore: slot,
    ...(spec.repeat === undefined ? {} : { repeat: spec.repeat }),
    series: seriesOf(run),
    ...(failures === 0 ? {} : { failures }),
  };
}

/** The next run's id: `<series>.<slot>`, the same on every leader, so a takeover's create meets the first one's. */
export function repeatRunIdOf(run: Task, slot: number): string {
  return repeatRunId(seriesOf(run), slot);
}

/**
 * Whether the record found at a run's id is this series' next run (a takeover's earlier create, or ours landed
 * unseen): the same `series` and `repeat`. Anything else is a collision, never overwritten.
 */
export function isSeriesRun(found: Task, run: Task): boolean {
  return found.spec.series === seriesOf(run) && sameRepeat(found.spec.repeat, run.spec.repeat);
}
