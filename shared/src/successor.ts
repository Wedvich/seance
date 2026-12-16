import type { Machine } from "./app-client.ts";
import { autonomyOf } from "./autonomy.ts";
import { codexNeedsCheckpointLeader } from "./codex.ts";
import { statesIn } from "./task-phase.ts";
import { carriesBranches, taskPrs } from "./task-prs.ts";
import { chainTags, displayLine, taskTagEntries } from "./tags.ts";
import { REPORT_DONE_INSTRUCTION } from "./task-record.ts";
import {
  CAPABILITIES,
  REPEAT_LIMITS,
  SUCCESSOR_PROMPT_BYTES,
  TASK_REQUEST_LIMITS,
  type Assignment,
  type CarriedBranch,
  type SuccessorTrigger,
  type Task,
  type TaskSpec,
} from "./types.ts";

/**
 * Passing a running task to a successor (DESIGN.md, Scheduler, "Passing to a successor"): the
 * one rule for who may be offered it, the spec of the task that carries on, and the prompt that
 * tells it where the work stands. Imports nothing that logs, since `seance mcp` reaches it.
 */

export type PassOffer = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Whether `task` can be passed now: the one rule the PWA's button, MCP's `pass_task` and `seance
 * pass` share, as `continueOffer` is for Continue, so they cannot drift. The leader checks the
 * same things again with what it alone knows (the old exclave's account, the PR's head).
 * `leaderSuccessor` is whether the verified leader advertises `CAPABILITIES.successor`: an older
 * one answers an unknown op `invalid_request`, never a timeout. A Codex task also needs `leaderCodexPass` (the
 * verified leader advertises `CAPABILITIES.codexPass`) and its machine advertising it: an older leader refuses it
 * `successor_unsupported`, and an older daemon could not close or ask its session over its connection. A Codex task
 * at `checkpoint` also needs `leaderCodexCheckpoint`: its successor keeps the level, and a leader without
 * `CAPABILITIES.codexCheckpoint` places it nowhere. A task with work in another repo (`carriesBranches`) also needs
 * `leaderCarried` (the verified leader advertises `CAPABILITIES.successorCarried`) and its machine advertising it: an
 * older leader or daemon pushes the task's own branch alone (DESIGN.md, "Carried branches").
 *
 * Only a `running` task: a task waiting on a person is never moved from under them (the person can
 * answer or cancel first), and `lost` has no live session to push from. A finished task and a reserved
 * one get their own words, as the leader answers them (`finished`, `dispatching`).
 */
export function passOffer(
  task: Task,
  machines: readonly Machine[],
  leaderSuccessor: boolean,
  leaderCodexPass = false,
  leaderCodexCheckpoint = false,
  leaderCarried = false,
): PassOffer {
  if (task.successor !== undefined) return { ok: false, reason: "it has already been passed to a successor" };
  if (statesIn("finished").includes(task.state)) return { ok: false, reason: "it has already finished" };
  if (task.state === "reserved") {
    return { ok: false, reason: "it is still being started on a machine; try again in a moment" };
  }
  if (task.state === "needs-input") {
    return { ok: false, reason: "it is waiting for you; answer it or cancel it before passing it on" };
  }
  if (task.state !== "running") return { ok: false, reason: "only a running task can be passed to a successor" };
  if (task.spec.mode === "here") {
    return { ok: false, reason: "a task run in place has no branch of its own to pass on" };
  }
  const codex = task.spec.agent !== undefined;
  const { assignment } = task;
  if (assignment === undefined) return { ok: false, reason: "the task was never placed on a machine" };
  if (!leaderSuccessor) {
    return { ok: false, reason: "the scheduler's leader can't pass tasks to a successor yet (needs seance update)" };
  }
  if (codex && !leaderCodexPass) {
    return {
      ok: false,
      reason: "the scheduler's leader can't pass a Codex task to a successor yet (needs seance update)",
    };
  }
  if (codexNeedsCheckpointLeader(task.spec) && !leaderCodexCheckpoint) {
    return {
      ok: false,
      reason: "the scheduler's leader can't run a Codex task at checkpoint yet (needs seance update)",
    };
  }
  // An older leader reads a PR elsewhere as the task's own and refuses `branch_mismatch` after a round trip.
  const carries = carriesBranches(task);
  if (carries && !leaderCarried) {
    return {
      ok: false,
      reason: "it has work in another repo, which the scheduler's leader can't pass on yet (needs seance update)",
    };
  }
  const machine = machines.find((m) => m.deviceId === assignment.deviceId);
  if (machine === undefined) return { ok: false, reason: "the machine it runs on is no longer listed" };
  if (!machine.connected) return { ok: false, reason: "the machine it runs on is not connected" };
  if (machine.capabilities?.includes(CAPABILITIES.successor) !== true) {
    return { ok: false, reason: "the machine it runs on can't push for a successor yet (needs seance update)" };
  }
  if (codex && machine.capabilities?.includes(CAPABILITIES.codexPass) !== true) {
    return { ok: false, reason: "the machine it runs on can't pass a Codex task yet (needs seance update)" };
  }
  if (carries && machine.capabilities?.includes(CAPABILITIES.successorCarried) !== true) {
    return {
      ok: false,
      reason:
        "it has work in another repo, which the machine it runs on can't push for a successor yet (needs seance update)",
    };
  }
  return { ok: true };
}

/**
 * The spec of the task that carries `task`'s work on. Carries what shapes the session (repo, model,
 * effort, skill, autonomy, plan, title), what it needs of a machine (`requires`: the work depends on the
 * capability, so the successor must land where the old task could), what settles it (`until`, `linear`, `avoid`) and its
 * `creator.*` tags (the leader copies `owner.*` at admission, since this create is version 1 and a client's create seals
 * `creator.*` alone; never `scheduler.*`), its series (`repeat`, `series` — the first run's id — `failures`, and the
 * series' prompt as `seriesPrompt`, since its own prompt is the pass's), and
 * nothing that places or orders it: no `pin` (an account pin is the old account by definition),
 * `deps` (already satisfied), `batch`, `lineage`, `base`, `continues`, `attachments` or `notBefore`
 * (DESIGN.md, "Not before"). The mode is
 * a plain worktree spawn, so no daemon needs to know about successors to run one. `succeeds` names
 * the predecessor, its account and where it ran (display; nothing routes on its clone).
 *
 * A `steer` task's successor runs at `checkpoint`, without plan mode: the plan was approved. `auto`
 * and `checkpoint` stay as they are, so an unattended failover does not stop at its first choice.
 * The exception is a drain: it passes `steer` tasks unasked, often at the plan-approval prompt, so
 * the successor keeps `steer` and plans again for approval. The caller stamps `client`.
 */
export function successorSpec(
  task: Task & { readonly assignment: Assignment },
  account: string,
  trigger: SuccessorTrigger,
  prompt?: string,
  since?: number,
  carried?: readonly CarriedBranch[],
): TaskSpec {
  const { spec, assignment } = task;
  const steered = autonomyOf(spec) === "steer" && trigger !== "drain";
  const creator = chainTags(spec.tags, "creator");
  return {
    repo: spec.repo,
    mode: "worktree",
    ...(prompt === undefined ? {} : { prompt }),
    ...(spec.title === undefined ? {} : { title: spec.title }),
    ...(spec.model === undefined ? {} : { model: spec.model }),
    ...(spec.effort === undefined ? {} : { effort: spec.effort }),
    ...(steered
      ? { autonomy: "checkpoint" }
      : {
          ...(spec.plan === undefined ? {} : { plan: spec.plan }),
          ...(spec.autonomy === undefined ? {} : { autonomy: spec.autonomy }),
        }),
    ...(spec.skill === undefined ? {} : { skill: spec.skill }),
    ...(spec.avoid === undefined ? {} : { avoid: spec.avoid }),
    ...(spec.requires === undefined ? {} : { requires: spec.requires }),
    ...(spec.until === undefined ? {} : { until: spec.until }),
    ...(spec.linear === undefined ? {} : { linear: spec.linear }),
    ...(creator === undefined ? {} : { tags: creator }),
    // Never another agent: a successor runs what its predecessor ran, and routing places a Codex one only where `codexPass` is.
    ...(spec.agent === undefined ? {} : { agent: spec.agent }),
    // The series goes on with the work: the successor mints the next run at its finish, from the series' own prompt.
    ...(spec.repeat === undefined
      ? {}
      : {
          repeat: spec.repeat,
          series: spec.series ?? task.id,
          ...(spec.failures === undefined ? {} : { failures: spec.failures }),
          ...(seriesPromptOf(spec) === undefined ? {} : { seriesPrompt: seriesPromptOf(spec) }),
        }),
    succeeds: {
      task: task.id,
      account,
      at: { deviceId: assignment.deviceId, exclave: assignment.exclave, clone: assignment.clone },
      trigger,
      ...(trigger === "quota" && since !== undefined ? { since } : {}),
    },
    // Routing places the successor only where a clone of each is (`carried_absent`); its prompt says what to do there.
    ...(carried === undefined || carried.length === 0 ? {} : { carried }),
  };
}

/** The prompt a repeating task's next run copies: a successor's `seriesPrompt`, else its own. */
export function seriesPromptOf(spec: TaskSpec): string | undefined {
  return spec.seriesPrompt ?? spec.prompt;
}

/** What a successor prompt is built from. `record` is what the old session wrote (the self path, not built here). */
export interface SuccessorPromptInput {
  readonly task: Task;
  /**
   * The branch on `origin` holding the work in the task's own repo: validated by the caller (`isBranchName`). Absent,
   * with `tip`, when the pass pushed none there (it held nothing of its own beside a carried branch).
   */
  readonly remoteBranch?: string;
  /** The commit it holds. */
  readonly tip?: string;
  /** The branches of other repos the pass pushed (DESIGN.md, "Carried branches"), each validated by its parser. */
  readonly carried?: readonly CarriedBranch[];
  readonly record?: string;
}

export interface SuccessorPrompt {
  readonly prompt: string;
  /** The record had to be cut (the old prompt is cut first and is not reported). */
  readonly recordCut: boolean;
}

const RECORD_HEAD = "\n\nThe previous session wrote this record for you:\n";
const OLD_PROMPT_HEAD = "\n\nThe original task prompt:\n";
const RECORD_CUT_NOTE =
  "\n[The record was too long and its end was cut; the branch and the pull request hold the rest.]";
const OLD_PROMPT_CUT_NOTE = "\n[The rest of the original prompt was cut to fit.]";

/** One word for git, whatever a branch name holds: a name is a ref's, not a shell's, and may carry `$`, `;` or a quote. */
function quoted(value: string): string {
  return /^[A-Za-z0-9._/@+:-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The fixed part of every successor prompt, never cut. It names the remote branch `<r>`, never the old
 * local branch, and tells the successor to keep its fresh worktree and its own branch, put it on the
 * pushed work and track it (nothing is lost, the worktree is fresh), never to check `<r>` out under its
 * own name (a local branch of that name may be checked out in an older worktree), to rebuild where the
 * work stands from git and each pull request, and to push back to `<r>` into the existing pull request.
 * With an inherited pull request it says the successor may hand it off with `hand_off_task` (never under
 * `until: "reported"`, which settles on the report).
 */
export function successorPreamble(
  input: Pick<SuccessorPromptInput, "task" | "remoteBranch" | "tip" | "carried">,
): string {
  const { task, remoteBranch, tip } = input;
  const carried = input.carried ?? [];
  const prs = taskPrs(task).map((pr) => pr.url);
  const own =
    remoteBranch === undefined || tip === undefined
      ? [
          `You continue task ${task.id}, which an earlier session began. It pushed nothing of its own in this repo: your fresh worktree, on origin's default branch, is where its work here starts.`,
        ]
      : [
          `You continue task ${task.id}, which an earlier session began. It pushed its work to the branch ${quoted(remoteBranch)} on origin at ${tip}.`,
          "",
          "Keep your own fresh worktree and its own new branch. Do these first, in order:",
          `1. git fetch origin ${quoted(remoteBranch)}`,
          `2. git reset --hard ${quoted(`origin/${remoteBranch}`)} (nothing is lost: the worktree is fresh)`,
          `3. git branch --set-upstream-to=${quoted(`origin/${remoteBranch}`)}`,
          "Never check that branch out under its own name: a local branch of that name may be checked out in an older worktree.",
        ];
  const lines = [
    ...own,
    ...carriedLines(carried),
    "",
    "Then rebuild where the work stands from `git log`, `git diff origin/HEAD...`" +
      (prs.length === 0 ? "." : ` and \`gh pr view <url>\` for each pull request: ${prs.join(" ")}`),
    "",
    (remoteBranch === undefined
      ? "Push work in this repo on a branch of your own. "
      : `Push with \`git push origin ${quoted(`HEAD:${remoteBranch}`)}\`. `) +
      (prs.length === 0
        ? "Open a pull request once there is something to review."
        : "Keep the existing pull request and never open a second one for the same work."),
  ];
  if (prs.length > 0) {
    // The leader's dispatch carries the PR to the successor's daemon (`SpawnRequest.inheritedPr`), which then
    // accepts `hand_off_task`; an older daemon answers `prless`, whose text says to keep watching it.
    lines.push(
      "",
      task.spec.until === "reported"
        ? // After a hand-off no session is left to report, and a merge alone settles nothing under `reported`.
          "Do not call hand_off_task: this task settles only on your report, never on a merge alone. " +
            "Keep the pull request open, carry it through yourself and report done."
        : "Once the pull request is ready and what merges it is in place (auto-merge armed, or a reviewer asked), " +
            "call hand_off_task last; the scheduler then settles this task when it merges. " +
            "If that is refused, keep the pull request open and carry it through yourself.",
    );
  }
  if (task.spec.attachments !== undefined) {
    lines.push("", "The original task had attached files; they are not available to you.");
  }
  return lines.join("\n");
}

/**
 * The carried branches' block: each repo, its pushed branch, the tip and its pull request, and the one way to take them
 * up. The session makes those worktrees itself: the daemon places a successor in its own repo only.
 */
function carriedLines(carried: readonly CarriedBranch[]): readonly string[] {
  if (carried.length === 0) return [];
  return [
    "",
    "It also pushed work in other repos. For each, in your clone of that repo (beside this one, or found by its origin):",
    "fetch the branch, add a worktree under that clone's .claude/worktrees on a new branch of your own tracking",
    "origin/<branch>, and push back with `git push origin HEAD:<branch>`. Never check the branch out under its own name,",
    "and never switch, stash or reset the clone's own checkout. If you pass this task on, list each in pass_to_successor's branches.",
    ...carried.map(
      (c) =>
        `- ${c.repo}: branch ${quoted(c.remoteBranch)} at ${c.tip}` +
        (c.pr === undefined ? "" : `, pull request ${c.pr}`),
    ),
  ];
}

export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * The longest prefix of `text`, cut at a code point, that fits the room left under both bounds.
 * A lone surrogate counts the three bytes it encodes to.
 */
function prefixWithin(text: string, units: number, bytes: number): string {
  let usedUnits = 0;
  let usedBytes = 0;
  let end = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const width = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (usedUnits + ch.length > units || usedBytes + width > bytes) break;
    usedUnits += ch.length;
    usedBytes += width;
    end += ch.length;
  }
  return text.slice(0, end);
}

/**
 * The successor's prompt: the preamble, the record when one was written, the old prompt, the Linear
 * key and, for an `until: "reported"` task, the report instruction. Pure and deterministic. Two bounds
 * hold it, both after substitution: `TASK_REQUEST_LIMITS.prompt` in UTF-16 units and
 * `SUCCESSOR_PROMPT_BYTES` in UTF-8 bytes (the size a create is built for with two-byte text;
 * three-byte text would pass the unit bound and come back `too_large` only after the push). The old
 * prompt is cut first, from its end; a record only when it and the preamble still pass a bound, from
 * its end, and the prompt then says so. The preamble and the report instruction are never cut: the
 * preamble's values are each bounded by their own limits, so it always fits, and the instruction is
 * how the successor settles itself. The old prompt carries the same instruction when it was built with
 * `withReportInstruction`; it is moved to the end rather than cut with the old prompt.
 */
export function successorPrompt(input: SuccessorPromptInput): SuccessorPrompt {
  const { task, record } = input;
  const preamble = successorPreamble(input);
  const reportTail = `\n\n${REPORT_DONE_INSTRUCTION}`;
  const prompt = task.spec.prompt ?? "";
  const reported = task.spec.until === "reported";
  const bare = reported && prompt.endsWith(reportTail) ? prompt.slice(0, -reportTail.length) : prompt;
  const old = bare === "" ? undefined : bare;
  const ref = taskTagEntries(task.spec, 0)["creator.ref"]?.value;
  const refLine = ref === undefined ? "" : `\n\nRef: ${displayLine(ref)}`;
  const tail = reported ? reportTail : "";
  // A repeating successor also carries the series' prompt (`seriesPrompt`) in the one create: the two share a budget.
  const series = task.spec.repeat === undefined ? undefined : seriesPromptOf(task.spec);
  const bytes =
    series === undefined ? SUCCESSOR_PROMPT_BYTES : Math.max(0, REPEAT_LIMITS.successorBytes - utf8Length(series));
  const room = (fixed: string): { readonly units: number; readonly bytes: number } => ({
    units: Math.max(0, TASK_REQUEST_LIMITS.prompt - fixed.length),
    bytes: Math.max(0, bytes - utf8Length(fixed)),
  });
  const fits = (text: string): boolean => text.length <= TASK_REQUEST_LIMITS.prompt && utf8Length(text) <= bytes;
  const compose = (recordText: string | undefined, oldText: string | undefined): string =>
    preamble +
    (recordText === undefined ? "" : RECORD_HEAD + recordText) +
    (oldText === undefined ? "" : OLD_PROMPT_HEAD + oldText) +
    refLine +
    tail;
  const whole = compose(record, old);
  if (fits(whole)) return { prompt: whole, recordCut: false };

  // The old prompt first: whatever room is left once everything else is whole.
  const withoutOld = compose(record, undefined);
  if (fits(withoutOld)) {
    if (old === undefined) return { prompt: withoutOld, recordCut: false };
    const left = room(compose(record, "") + OLD_PROMPT_CUT_NOTE);
    const kept = prefixWithin(old, left.units, left.bytes);
    return { prompt: compose(record, kept === "" ? undefined : kept + OLD_PROMPT_CUT_NOTE), recordCut: false };
  }

  // Then the record's end, with the old prompt gone and the preamble untouched. No record means there is
  // nothing to cut: the fixed part alone is too long, and saying a record was cut would be false.
  if (record === undefined) return { prompt: compose(undefined, undefined), recordCut: false };
  const left = room(compose("", undefined) + RECORD_CUT_NOTE);
  const kept = prefixWithin(record, left.units, left.bytes);
  return { prompt: compose(kept + RECORD_CUT_NOTE, undefined), recordCut: true };
}
