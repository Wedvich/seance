# Watch stop rules and review activity for `watch_github`

**Status: built (steps 1 to 3); step 4, outside this repo, applied.** Drafted 2026-12-02, one of the specs
indexed in docs/roadmap.md. The owner took all six recommendations on 2026-12-10 (below). Build steps 1 (spike S5) and
2 (shared and leader) were built 2026-12-10, recorded in DESIGN.md ("PR status", "Review activity"); step 3 (daemon and
MCP) 2026-12-11, recorded in "Watches", "Review activity, the daemon's half", and "MCP server". S5
changed the key from a `databaseId` to a time (P1, "The key"). Most of the stop
rules a PR watch needs already hold in Séance. The one real gap is that a watch never wakes a session on review
activity, so there is nothing for a "comment-only wakes" rule to count yet. This spec adds an opt-in `comments` event
to PR watches and a cap on comment-only wakes. Every other rule is either built or argued against below. The record of
the watch as built is docs/gh-watch.md (W1–W11) and DESIGN.md (Daemon, "Watches"; Scheduler, "PR status").

## What Séance has today

| Rule                       | Séance today                                                                                                                                                                                                                                 | Where                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Poll pace                  | 60 s, one clock shared with tasks' PR reads. No faster pace for watches, by decision.                                                                                                                                                        | DESIGN.md "PR status", "One clock"                            |
| Wake on failed/passed CI   | `checks:<head>:fail` / `pass` over every context of the head. Not required-only (S2). A run watch gets `completed:<attempt>`.                                                                                                                | "What a watch's events are"                                   |
| Wake on conflict           | `conflict:<head>` on `DIRTY` or `CONFLICTING`.                                                                                                                                                                                               | same                                                          |
| Wake on merge/close        | `merged`, `closed`. Both are terminal and end the watch once the note is placed.                                                                                                                                                             | `isTerminalKey`, `shared/src/watch.ts`; "Watches", Events     |
| Wake on comments/reviews   | **None.** The event grammar has no such kind (`WATCH_KEY`, `shared/src/watch.ts`). The blocked read reads only `reviewRequests{ totalCount }`.                                                                                               | `shared/src/watch.ts`; "PR status", blocked read              |
| Wake on merge-queue drop   | **None.** The blocked read reads `isInMergeQueue` into `armed` for a task's chip, but no watch event uses it.                                                                                                                                | "PR status", Fields                                           |
| Stop after merge           | Built (terminal key).                                                                                                                                                                                                                        | as above                                                      |
| Stop after N read failures | Per target: an alias that answers `null` on two polls in a row is `unreadable`, which is terminal. Fleet-wide (`limited`, `reserve`, `failed`, `unauthenticated`, `missing`): `suspended:<reason>`, told once per reason. The watch is kept. | "Suspended and unreadable"                                    |
| Stop by hand               | `unwatch_github`, or a replacing add.                                                                                                                                                                                                        | DESIGN.md "MCP server"                                        |
| TTL                        | 24 h (`WATCH_TTL_MS`, `daemon/src/watch-frame.ts:11`), with an `expired` note that wakes the session. A replacing add restarts it (`daemon/src/watches.ts:441`).                                                                             |                                                               |
| Stop with the session      | The watch ends with its session (`claude` gone, pane gone or respawned), a task change, `ended`, or a note no listener took.                                                                                                                 | `.claude/rules/watches.md`                                    |
| Spent budget               | Waited out until the reset (`limitedDelay`). Under 500 points `remaining`, watches are read for nothing (the reserve for tasks). The fleet is capped at 100 PRs and 100 runs, 64 per device, 8 per session.                                  | "A spent budget is waited out", "Reserve for tasks", registry |
| Hold the session open      | See "The seam with docs/work-lifecycle.md" below. The custodian's `close` is already held.                                                                                                                                                   | `daemon/src/pane-holds.ts:29-30`                              |

So: merge, close and manual stops are built. Per-target read failures end a watch after 2 polls. Fleet-wide failures
deliberately do not end it. The 24 h TTL bounds every watch. **The gap is review activity.**

## The proposal

### P1. An opt-in `comments` event on a PR watch

`watch_github` gains `comments?: boolean`, for PR watches only (a run has no comments). With it set, the leader also
reads the PR's review activity. It sends one `comments` event whenever there is activity from someone other than the
fleet's own GitHub user that is newer than the watch.

- **What counts.**
  - Counted: issue comments (`comments`) and submitted reviews (`reviews`). Every inline review comment and reply
    belongs to a review, so reading reviews also covers review threads. **Confirmed by S5** (below).
  - Not counted: edits and reactions.
  - Not counted: anything whose author login equals the leader's own `viewer{ login }`. The fleet's sessions all post
    as that one user (DESIGN.md "Watches", the opening bullet), so their own replies would otherwise wake the session
    that wrote them. That user is also the owner, though: decision 2 accepts it.
- **New since when.** The set entry gains `since` (the watch's creation time in ms, which the daemon already keeps as
  its made time). An item counts only when its `createdAt` / `submittedAt` is at or after `since`.
  - A new leader holds no baseline (the registry is soft state, W9). Carrying `since` in the set means a takeover
    neither re-baselines nor repeats anything.
  - A replacing add sends a new `since`. That is right: the session has just acted.
- **The key.** `comments:<at>`, where `<at>` is the newest counted item's `createdAt` or `submittedAt` in unix ms
  (1–16 digits). The event is level-triggered like the others: it is due while the reading holds an item later than
  every `comments:` key in the watch's `seen` and its acknowledged keys. A key is not terminal.
  - _Drafted as the largest `databaseId`; S5 refuted that._ Issue comments and reviews number their ids apart, so a
    new issue comment can carry a lower id than a review already told, and a pending review keeps the id it got when
    started, so a human's review begun before a bot's and submitted after it carries the lower id. A time has neither
    fault. **Accepted:** an item in the same second as the newest told one, read by a poll in between, waits for the
    next activity.
  - Step 3: the daemon keeps the newest `comments:` key in `seen` however many keys follow it. With only the last 8,
    a few pushes after a comment drop it, and a new leader would count from `since` again.
- **The note** stays a fixed text built only from enums, counts and the rebuilt PR URL. Example: "Automated note from
  séance…: watch w on <PR URL>: new review activity: 2 comments, 1 review (changes requested). Read it with `gh pr view
  --comments`." As built (step 2) it names two reads, since `gh pr view --comments` shows no inline review comment:
  that one, and `gh api repos/<o>/<r>/pulls/<n>/comments`. Review states come from GitHub's closed enum (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`,
  `DISMISSED`). **No comment body, author login or path ever goes into the note**: they are third parties' text on the
  way to a model. The session reads them itself with its own `gh`, which costs one or two reads per wake, under the cap in P2.
- **The query.** A fifth alias run, `m<i>`, in runs of `BLOCKED_CHUNK` (10), only for watches with `comments` set. It
  runs after the watch-only blocked reads and under the same reserve rule:
  `pullRequest(number:){ comments(last:20){ nodes{ createdAt author{ login } } } reviews(last:20){ nodes{
  submittedAt state author{ login } } } }`, plus `viewer{ login }` and `rateLimit{…}` once per query. As built it
  reads only PRs this poll read open or draft, and selects no `databaseId` (the key is a time).
  - Variables and alias-only query text, as today.
  - `last:20` truncation is harmless: a burst larger than that still raises the largest id.
  - A failed or limited run gives no comment reading this poll. It never suspends the watch or changes a poller class
    (the watch-only rule in "Watched targets"), and `limited` ends the poll as anywhere.
  - It is not folded into the blocked read (`b<i>`). That read is already the slow one (3–8 s for 50), and its failure
    drops the watch's checks reading. Comments must not cost a CI wake.
- **Cost: spike S5 (2026-12-10), beside S1.** One read each, the query as drafted (with `databaseId`), on this
  repo's newest PRs: **10 aliases cost 1 point (0.6 s), 50 cost 1 point (0.8 s)**, as GitHub's node-count formula
  predicts and as a blocked read of 10 does (S1). Coverage, on a public PR with three review threads, each replied to
  (one read): every inline comment, each reply included, named a `pullRequestReview` that `reviews` listed. A reply
  is its own `COMMENTED` review, `submittedAt` its own time, so the `reviews` read sees it. A pending review's
  comments are created before its `submittedAt`, which is the time that counts. Ids from that read: issue comments
  near 4.4e9, reviews near 5.7e9, the evidence for "The key" above. Four reads in all (two finding a PR with
  threads), spaced 30 s or more.

### P2. The comment-only stop rule: mute comments, don't end the watch

- The daemon's table entry gains `commentRun`, saved in `watches.json`. It counts placed notes whose events were all
  `comments`.
- Any other event placed in a note resets it: `checks`, `conflict`, or a `suspended` that wakes. A replacing add starts
  a new entry at 0. The usual pattern is a push after a review comment, which brings a new head and then a `checks`
  event, so a session that acts on feedback never reaches the cap.
- At `WATCH_COMMENT_RUN_MAX` (10, decision 3), the daemon:
  - places a fixed `comments_muted` note, with wake, once;
  - clears `comments` on the entry, so the next set leaves the field out and the leader stops the `m<i>` read for it.
- The watch keeps its checks, conflict and merge events. `comments_muted` is a local kind, like `fleet_full`, and never
  goes into `seen`.
- **Why the daemon counts, not the leader.** The daemon places the notes and owns the durable entry. The leader's state
  is soft and would lose the count at every takeover.
- **Why mute and not end the whole watch.** Ending it would drop the merge and CI events the session still
  waits on. The session would then fall back to polling `gh` itself, which is the cost the watch exists to remove
  (W1–W3). The point of the rule is to stop a reviewer bot and the session from looping. Muting does that.

### P3. Rules not adopted

- **Stop after N read failures.** Séance already ends a watch whose own target cannot be read (two `null` polls,
  `unreadable`). A fleet-wide failure (a spent budget, `gh` logged out) is a property of the poller, not of the watch.
  Ending every watch on it would push every waiting session back to its own `gh` polling. That polling would run
  against the same failing token or empty budget, the 2026-11-17 outage in reverse. The single `suspended` note already
  tells the session, and the 24 h TTL bounds the custodian hold. **No change** (decision 4).
- **A 2-minute pace.** Séance's 60 s single clock is decided ("One clock"). A comment read on that clock is bounded by
  the 100-PR fleet cap and the reserve, so the pace does not need to change.
- **Wake on "passed required checks" only.** Séance's `pass` judges every context (S2), which is deliberate: an
  optional failing check still interests a session babysitting its PR. **No change.**
- **Merge-queue drops.** This is adjacent, not a stop rule. A `dequeued:<head>` event (`isInMergeQueue` going from true
  to false with the PR still open) would read a field the blocked read already selects. It is left out of this spec
  because I could not find a fleet repo that uses a merge queue (they use auto-merge, `gh pr merge --auto`).
  Deferred (decision 5).

### The seam with docs/work-lifecycle.md

**Vocabulary.** **Settle** here always means a task's end: done by merge, report, exit, `mark-done` or
`merge_expired` (`scheduler/src/done.ts`). It never means putting an idle session or row away.

- **A watch must never block a task's settle.** A merge is the watch's own terminal event, and `report_task_done` is
  the session's own act. That act ends the session's watches (`reason=ended`), which is correct.
- **What a watch does hold is the custodian's `close` of an idle session.** That is built: a live watch makes
  `awaitsWake` true (`daemon/src/pane-holds.ts:29-30`), so `close` answers `busy` and the seat counts no round due
  (`.claude/rules/watches.md`, the custodian hold).
- **What is not built is showing it.** Neither the Work screen nor `self.doing` knows a session is waiting on a watch
  (docs/work.md and docs/doing.md never mention watches). That display, and any "idle but waiting" state, is
  **docs/work-lifecycle.md's**. Its source would be `Watches.holds(pane, taskId)` and a per-session count. This spec
  adds nothing there; that spec has the seam.

## Wire and threat-model changes

- **`watch` frame** (`watch-frame.ts`): gains `comments?: true`. `parseWatchFrame` refuses it on a run and refuses any
  value but `true`.
- **`watch-set` entry** (`WatchSetEntry`, `shared/src/types.ts`): gains `comments?: true` and `since?: number` (both
  present or both absent). An older leader's `parseEntry` refuses an unknown key (`ENTRY_KEYS`). The entry is then
  refused `invalid`, and the daemon would end the watch. So a daemon sends either field only to a verified leader that
  advertises `CAPABILITIES.watchComments`, and an add with `comments` is refused `unsupported` without it.
- **`watch-event` body**: a new kind, `comments`, with `{ at: <unix ms>, comments: <0..20>, reviews: <0..20>, states:
  <the counted reviews' distinct states, in enum order> }`, at least one item in all and `states` empty exactly when
  `reviews` is 0. The key grammar gains `comments:[1-9][0-9]{0,15}` (built, step 2). A leader sends this kind only for
  a watch whose set asked for it, so only to a daemon that sent `comments`. No second sentinel is needed.
- **Daemon-local kind** `comments_muted`: never on the wire and never in `seen`.
- **`watches.json`** gains `comments` and `commentRun`. An older daemon's loader (`savedEntry`,
  `daemon/src/watches-store.ts:50`) ignores unknown fields. But it drops a whole entry whose `seen` holds a key that
  `isWatchKey` does not know, so after a rollback every watch that was told a `comments:<at>` is lost (decision 6).
- **MCP** `watch_github` gains `comments`. The gate (`watchGate`) adds the capability check.

**Threat model.** This is a new act, so it is a threat-model change, recorded in DESIGN.md in the same change.

- **Who can wake a session.** Today only CI results and the PR's own state can. With P1, anyone who can comment on a
  watched PR can (on a public repo, anyone with an account), and only through a fixed note of counts and enums. P2
  bounds the result: at most `WATCH_COMMENT_RUN_MAX` wakes, then silence.
- **No third-party text reaches the note.** Bodies, logins and paths are read only to compare (the login against the
  viewer, in memory) and are never logged, put in a frame or stored. The invariant "A watch's target reaches GitHub
  only through the leader's poller…" gains: the comment read is read-only, bound to the watched PR's parsed parts, and
  passes nothing but ids, counts and the review-state enum.
- **The `viewer` login** is read by the leader's `gh` and held in memory for the term. It is never logged, and never
  sent (the `MachineStatus.gh` user id stays the only identity the fleet carries).
- Nothing changes in binding (peer pid), caps, the reserve or the relay. The relay still sees only sealed frames.

## Rejected alternatives

- **Putting the comment text in the note.** It saves the session one read, but it carries attacker-reachable text into
  a model's context with wake. The check-name sanitising (`watchNote`) shows how much care a few bounded names already
  need, and a comment is unbounded markdown.
- **Comments on every PR watch by default.** A PR-shipping skill's watches wait for CI and merge. Comment reads would cost budget for
  every one of them, and the wakes would interrupt sessions that do not act on review.
- **Excluding the fleet's own comments by a signature in the body.** That means reading bodies and trusting text
  anyone can type.
- **The leader counting comment-only wakes.** Its state is soft and resets on every takeover (W9).
- **Ending the watch at the cap.** See P2.
- **Reading comments inside the blocked read.** See P1, The query.

## Build plan

Each step is one PR and updates DESIGN.md ("Watches", "PR status", Threat model, "MCP server") and docs/gh-watch.md's
index.

1. **Spike S5 (no product code). Done 2026-12-10** (P1, "Cost"). Measure the `m<i>` query's cost for 10 and 50 PRs, and that `reviews` covers inline
   replies. Do it once, with `rateLimit{ cost }` and a single read. Record the result beside S1.
2. **Shared and leader. Built 2026-12-10** (DESIGN.md, "PR status", "Review activity"). `watchNote`'s `comments`
   paragraph came with it, since the formatter's switch is exhaustive; `comments_muted` stays step 3's.
   - `shared/src/watch.ts`: the key, body, set fields and parsers; `CAPABILITIES.watchComments`.
   - `watch-registry.ts`: due rule, `since`.
   - `pr-status.ts`: the `m<i>` run, `viewer`, reserve.
   - The leader advertises the capability. Daemons still send nothing new, so behaviour is unchanged.
3. **Daemon and MCP. Built 2026-12-11** (DESIGN.md, "Watches", "Review activity, the daemon's half"). The note that
   reaches the cap carries the `comments_muted` paragraph itself, so the mute costs no second wake.
   - The frame field, the entry fields and the store.
   - `commentRun` and the mute, the `comments` and `comments_muted` notes in `watchNote`, and the audit's event enum.
   - `watch_github`'s `comments`, gated on the leader's `CAPABILITIES.watchComments` and this daemon's.
   - Admit the new tests (`--rerun-each=20 --randomize`, under load). The mute's count is driven by placed notes, not by
     time, so it races no clock.
4. **Outside this repo. Applied.** In the owner's own setup, the PR-shipping skill watches its own PRs with `comments: true` and its
   deploy-run watch without `comments`. A team repo whose role sessions all post as one GitHub account stays without
   `comments`: the fleet's own user never counts (decision 2), so its reviewers' verdicts could never wake a worker.

## Decided by the owner (2026-12-10)

All six recommendations were taken.

1. **Build it.** Review from another GitHub account, a GitHub App reviewer bot or a human colleague, is the case it
   serves, and the opt-in costs the rest nothing. Review between sessions that share the fleet's account can wake no
   one (decision 2) and goes by `send_message`.
2. **"From others" excludes the viewer.** That also excludes the owner's own review comments and another session's,
   since the fleet is one GitHub user. `watch_github`'s description says agent-to-agent review goes by `send_message`
   (step 3). Counting everyone would let a session wake itself and lean entirely on the cap.
3. **`WATCH_COMMENT_RUN_MAX` = 10.** At Séance's pace that is at least 10 minutes of back-and-forth with no push.
4. **Watches do not end after a long fleet-wide suspension** (P3). Revisit only if the custodian hold is seen keeping
   idle sessions open for a whole 24 h TTL behind a dead token.
5. **Merge-queue drops (`dequeued:<head>`) are deferred** until a repo uses a merge queue. It is one key and no new
   read.
6. **A rollback ending opted-in comment watches is accepted.** An older daemon drops an entry whose `seen` holds a
   `comments:` key, so a rollback ends those watches at restart without a note. It hits only watches that opted in,
   during a rollback; the fix (an older loader skipping unknown keys) would loosen a parser that exists to refuse a
   hand-edited file.
