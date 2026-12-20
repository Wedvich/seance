# Overlapping work — plan

**Status: draft (2026-12-20), nothing decided or built; O1–O8 open for the owner.** Drafted from a replay of the
PRs merged since 2026-11-01 and the owner's ask of 2026-12-20: fewer conflicts before a merge, with no hard locks. The
planning half is a rule, not a feature: it is CLAUDE.md's "Parallel work" and belongs in the orchestrator's brief
(docs/orchestrator.md, milestone 3). This file covers only what Séance itself would sense and do.

## Problem

Most PRs land cleanly, but about one in four needs its conflicts resolved first, then CI again, and the rate is
rising. Each round costs a session's turn and CI time, and a PR that is not merged first does it again.

The replay put each merged PR's change back on `main` as it stood at the PR's first commit (`git merge-tree`, base
the squash commit's parent), so it counts conflicts a session met while building, not only those GitHub showed:

- **Rate.** 347 PRs merged 2026-11-01 to 2026-12-20; 26% conflicted (20% counting from when the PR opened instead).
  By half-month: 23%, 25%, 30%, 33%. Half of all PRs merge within 15 minutes of opening; p90 is 7.6 hours.
- **Where.** DESIGN.md in 46 of the 246 PRs touching it (the threat model 17, "The map" 14, "Claude Code mods" 10, the
  scheduler library 6), and 73 of December's 95 commits touch it. CLAUDE.md in 30 of 114 through November, then 2 of 9
  after the rules moved to `.claude/rules/`. `shared/src/types.ts` in 16, at least 10 of them in `CAPABILITIES`.
  `daemon/src/mcp.ts` in 11. Of the 91 PRs that conflicted, 41 changed only docs.
- **Who with.** A PR in a series (titled N/10, item N, step N, the condense and rename runs) conflicted 59% of the time
  (44 of 75); any other PR 17% (47 of 272). For 73 conflicting PRs the replay found the one PR it collided with: within
  two PR numbers for 42, within five for 57. The collisions are work planned together, not chance.
- **When.** In 25 of those pairs the later PR's first commit came before the earlier one opened: built side by side.
  In 48 it came after: stacked (`after: "opened"`) or simply sequential. A stacked PR whose predecessor squash-merges
  needs only a mechanical `git rebase --onto`, so the replay overstates those; the restack is still a round of work
  nobody automates (docs/scheduler.md, "Stacked rebases").

Done already, with no change to Séance:

- **Repo shape**, the hotspots that conflict whatever lines change: MCP descriptions one sentence per line (#731), "The
  map" as a list (#732), `CAPABILITIES` sorted with each flag's paragraph on its key and a test holding the order.
- **The planning rule** (#732): shared edits in one first task, the rest side by side after it merges, and `after`
  only between tasks that rewrite the same section. Chaining a whole series with `after: "opened"` makes it run one
  task after another, since each waits for its predecessor's PR.

What is left is what neither a rule nor a planner can see: what each running task is actually changing, and the
moment one task's merge makes another's branch stale.

## What exists

- **Branch state** (DESIGN.md, "Branch state"): each daemon reads every worktree task it launched once a minute (work
  tip, fork point, own work) and fetches origin every 5 minutes while a pushed task is unmerged.
- **PR status** (docs/scheduler.md, "PR hand-off"): a handed-off PR that cannot merge raises `pr-blocked` with a reason
  (`checks`, `conflict`, `behind`, `unarmed`), and a person's Continue resumes the session to fix it. Automatic continue
  is "rejected for now. Revisit once the alerts show how often a tap does the obvious thing."
- **Watches** (docs/gh-watch.md): a session watching its own PR is woken by a `conflict` note.
- **Stacking** (DESIGN.md, Scheduler, "Stacking", and Daemon, "Stacked worktrees"): an `after: "opened"` task starts
  from its predecessor's pushed branch, `Task.stack` records it, and a restack is not built.
- **Amend deps** (docs/orchestrator.md, milestone 1, built): a planner can add or drop a waiting task's `after` edges.

Nothing tells a session, or a planner, that another task is changing the same file until GitHub reports a conflict.

## Proposal

Judgment stays with the planner (an orchestrator session, or the owner queueing from the app): which tasks wait, which
run side by side, what goes in a shared first task. Séance supplies the facts it alone holds, and acts at the moments
it alone sees. Nothing here refuses an edit, a push or a dispatch.

### 1. Footprints

A task's **footprint** (proposed name) is the set of paths its worktree changes against its fork point.

- **Read on the branch-state pass**, for each task it already checks: the committed change (`git diff --name-only -z
  <fork point> <work tip>`, memoized on both, like the own-work answer) and, while a live session carries the task, the
  uncommitted one (`git diff --name-only -z HEAD` and `git ls-files --others --exclude-standard -z`). Under
  `GIT_OPTIONAL_LOCKS=0`, since an index refresh moves the mtime reap reads as activity. About two git runs per live
  task per minute, none for a quiet one.
- **Bounded**: at most `FOOTPRINT_PATHS_MAX` paths (64 proposed) and a `truncated` flag.
- **Sent on change** in `branch-state`, and held by the leader in memory only: no task-record field, no store change. A
  new leader has none until each daemon re-sends its footprints on seeing the new term (O8).
- **Display-only**, like a ref: it never routes, binds, places or settles anything. The paths are git's text, so they
  never reach a log or an audit line.
- **Gated** on a daemon advertising `CAPABILITIES.footprints`.

### 2. Overlaps, for the planner

Two unfinished tasks in one repo **overlap** (proposed name) when their footprints share a path.

- The leader intersects footprints per repo on each change.
- `get_queue` (MCP and the app's `queue`) gives each task its `overlaps`: the other task's id and up to 8 shared paths,
  with a count of the rest. That is one more item for docs/orchestrator.md's list of what Séance owes a planner ("a
  queue surface complete enough to keep a graph true"): with it, a planner sees two tasks colliding and amends a waiting
  one to wait, or lets them run knowing.
- An overlap is not a conflict. DESIGN.md is in most branches, and two tasks editing different sections merge cleanly.
  So overlaps go to the planner, who can judge them, and only predicted conflicts (§3) reach a session.
- The Work screen could mark both rows (docs/work.md); O3.

### 3. Predicted conflicts

Once both branches of an overlap are pushed, git can answer exactly: `git merge-tree --write-tree --name-only
--no-messages <tip> origin/<other branch>` (git 2.38 or later) lists the paths that would conflict, in milliseconds,
without touching a worktree.

- The leader asks the daemon holding the later-started task to check it against the earlier task's branch (a new
  scheduler-to-machine request, `overlap-check`); the daemon runs it after its next fetch and answers the conflicting
  paths, capped like a footprint.
- Re-checked when either tip or the default branch moves, while both tasks are unfinished.

### 4. A note to the later task

When a pair first predicts a conflict, the later-started task's session gets one note: the other task's id and title,
the conflicting paths, whether that PR is open, and fixed advice (keep the change in those files small and local,
don't rewrap or reorder around it, and rebase once the other merges).

- The daemon renders it from ids, paths and the title, as it renders a watch note, and delivers it through the inbox
  mod to a live pane carrying that task, under the inbox's rules. A note never wakes an idle session.
- Once per pair and set of paths. Warn-only: nothing waits on it.

### 5. A rebase nudge at the merge

When a task's PR merges, each unfinished task overlapping it with a running session gets a note: that PR merged and
touched these paths; rebase onto the default branch before the next push. For a task stacked on the merged one it
names the exact restack, `git rebase --onto origin/<default> <start>`, where `<start>` is the commit its worktree
started from, which its own daemon recorded (`TaskNote.stackedOn`), so only its own commits are replayed. A
handed-off task with no session is §6's.

### 6. Continue on conflict

Today a handed-off PR that conflicts raises `pr-blocked` (`conflict`), and a person taps Continue. Proposed: for
`conflict` only, the leader continues the task itself, with a fixed prompt naming the PR that merged and, for a
stacked task, the restack command.

- At most once per task and default-branch commit, and 3 times per task; only while its account is open and under its
  quota line.
- Not for `checks`, which needs judgment, nor `behind` or `unarmed`.
- Its own audit origin (`auto-continue`), since a new surface never reuses one.
- This reverses a rejection, so it is the owner's call (O6), after counting Continue taps per `conflict` alert, which
  docs/scheduler.md's measure list already names.

### 7. Restacks

§5 (running) and §6 (handed off) close docs/scheduler.md's "Stacked rebases" gap for the merge case: the session runs
the restack, told exactly what to run. The daemon never rebases a worktree itself, since it never writes a task's
history (reap only deletes, `pushTaskBranch` only pushes). A predecessor force-pushed in review stays the session's to
notice.

## Threat-model changes

Each is recorded in DESIGN.md in the change that builds it.

- **Footprints**: git's text on a new `branch-state` field, sealed to the scheduler, dropped from `from: "app"` like the
  rest of `branch-state`, memory only at the leader, never logged or audited, display-only.
- **Overlaps in `get_queue`**: paths from one machine's worktrees reach every session holding Séance's MCP and every
  app. One owner's fleet, but wider than today, where a session sees other tasks' titles and prompt previews, not the
  files they change.
- **`overlap-check`**: a scheduler-sealed request that makes a daemon run git against a branch the leader names.
  Argv-array; the name is checked as a ref of that task's own clone (`refs/remotes/origin/<b>` exists), never a path.
  `merge-tree --write-tree` writes objects to the clone's store and no ref.
- **The notes**: daemon-rendered fixed text around ids, paths and a title, fenced as every non-owner body is, delivered
  only to a live pane carrying the task, and sent only for a leader frame sealed `from` the scheduler. A stacked
  task's start (`TaskNote.stackedOn`, today never on the wire nor shown to the session) appears only in the note its
  own daemon renders, and still never crosses the wire.
- **Continue on conflict**: the leader spends an account's quota with no person in the loop, bounded by §6's caps.

## Not proposed

- **A lock**, hard or soft-but-blocking: nothing refuses an edit, a push or a dispatch (the owner, 2026-12-20).
- **A warn-only edit hook** (a mod asking before each Edit whether another task has the file): it needs every
  machine's footprints on every machine, adds a round trip to every edit, and §4 arrives within a minute or two of the
  first commit anyway (O7).
- **Planning in Séance**: which tasks wait on which stays the planner's.
- **A merge queue, or the leader writing to GitHub**: still deferred (docs/scheduler.md).

## Alternatives

- **Hard checkouts** (an issue label and a comment listing files, or a directory per role): the owner ruled out hard
  locks. In two repos seen doing it, the file lists were free text: filled in for about 60% of tasks in one, never
  cleared in the other.
- **GitHub's merge queue**: offered only to organization-owned repos, and this one is a user's.
- **`merge=union` in `.gitattributes`**: GitHub ignores it server-side.
- **Footprints declared in a task's prompt**: the planner's guess, where observed footprints are what happened. A
  declared list could seed §2 before the first edit, as a later step.
- **Chaining every series with `after: "opened"`**: the tasks then run one after another.

## Milestones

1. Footprints and overlaps in `get_queue` (§1, §2): one flag, no record change.
2. Predicted conflicts, the note and the rebase nudge (§3–§5).
3. Continue on conflict (§6), if O6 says so.

## Questions for the owner

- **O1. Measure first?** Recommended: rerun the replay two weeks after the repo-shape PRs land, and build milestone 1
  only if the rate stays above about 15%.
- **O2. Uncommitted changes in footprints?** Recommended: yes. Committed only is cheaper but sees a task's work only
  at its first commit, often near the end.
- **O3. Where overlaps show.** Recommended: `get_queue` first; a Work screen marker once a planner has used them.
- **O4. What reaches a session.** Recommended: predicted conflicts only (§3), never a bare file overlap.
- **O5. The rebase nudge at a merge** (§5). Recommended: yes.
- **O6. Continue on conflict** (§6), reversing "rejected for now". Recommended: yes, after the Continue-tap count, with
  §6's caps.
- **O7. A warn-only edit hook.** Recommended: no, unless §4 proves too late.
- **O8. Footprints after a leader change.** Recommended: daemons re-send on a new term, rather than carrying footprints
  in `progress`, whose reply budget (44 000 bytes) they would crowd.
