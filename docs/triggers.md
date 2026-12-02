# Repeating tasks and hooks — spec

**Status: draft, nothing built.** Repeat is a spec to build from (B1–B5 below decided by the owner 2026-12-02); hooks are spec only,
not to be built. Drafted 2026-12-02 from the T3 Code comparison (one of the specs indexed in docs/t3-borrows.md), revised the same day on
the owner's steering.

## Decided by the owner (2026-12-02)

- **Repeat (recurring not-before): build it.** "Recurring not-before: OK to build." The first half of this file is
  the build spec; its blocking questions are B1–B5.
- **Hooks (webhook triggers): spec only.** "Webhook triggers: spec only (relay plaintext payload, new public
  endpoint, conflicts with Q9/Q14)." Q9 and Q14 are docs/orchestrator.md's: the leader holds no tracker key (#18
  withdrawn 2026-11-26), and whether an orchestrator is a message target a tracker adapter can nudge. The second half
  stays as the record of what hooks would take; nothing of it is built.

Vocabulary. T3 calls both "triggers"; Séance already uses `trigger` for what starts a pass (`"quota"`, `"drain"`;
.claude/rules/scheduler.md, "Successors and passes"), so this file says **repeat** and **hook**, and no code may name
either `trigger`. A **run** is one task of a **series**. T3's "settle a thread" is not Séance's settle (a task's end).
"Coalesce" in the hooks half is a hook's window, not the coalesced wakes of docs/doing.md. T3's "workflow" is
the docs/durable-orchestrator.md spec's word.

## Problem

Séance starts work only when someone asks: a person (PWA, `seance spawn`), a session (`spawn_session`,
`queue_batch`), the leader passing a task on, or a merged PR releasing a dep. Two things the owner does by hand have
no seam:

- **Work on a clock.** "Every morning, triage new CI failures", "every 6 h, sweep the dependency bot's PRs". Today
  that is a task whose last act queues the next one with `not_before`, which dies the first time a run fails, or a
  person re-queuing it. It is also docs/orchestrator.md Q12's "a round on a timer".
- **Work on an event elsewhere.** "When a Linear issue moves to Ready, queue it." Today that is a person, or a
  session polling a tracker's MCP. Decided: stays that way (hooks are spec only).

## What T3 does

Verified against T3's docs (`docs/user/project-settings.md`, `docs/user/workflows.md`) and PR #15085, read
2026-12-02; _unverified_ where neither says.

- **Schedules:** recurring fixed-time (in the target environment's zone), **Once** (the user's zone; "runs on
  reconnect if offline") and **On webhook**; the PR says the list already had `interval` and `fixed_time` kinds. No
  cron. Missed recurring runs: _unverified_ for scheduled tasks; a workflow's `daily` is "skipped if missed by >10
  minutes while offline". Overlap: _unverified_.
- **Destinations:** a new thread each run; one thread, continuing the conversation; one thread, a fresh session each
  run.
- **Webhooks:** `/api/hooks/:taskId/:token`, constant-time token, unknown and wrong both `404`; a public URL needs
  T3's tunnel (T3 Connect), which can hold deliveries 24 h while offline. HMAC-SHA256 over the raw body ("Require
  signature", unsigned `401`). Values wrapped in `<webhook-data-…>` tags, "`$`/`@`/leading `/` tokens are
  neutralized" (how: _unverified_). A duplicate key ignores repeats for 7 days; a coalesce key runs once with the
  latest payload after 10–3600 s (default 120); 60 a minute (`429`); body cap 1 MiB. Only GitHub's headers are
  documented; Gitea, GitLab and Linear handling is _unverified_.
- **Rule of thumb** (workflows.md): a scheduled task for a single prompt, a workflow for multi-stage pipelines.

## What Séance has

- **Not before** (DESIGN.md, Scheduler, "Not before"): `TaskSpec.notBefore` epoch ms; the leader routes a task no
  earlier than its first pass after that time and ticks for it; Start now skips it; `amend` sets, moves or clears it;
  a successor and a continuation never copy it.
- **The durable queue** (DESIGN.md, "The queue store"): records sealed under `task:` survive a leader change, and "an
  app can enqueue with no leader at all", so a client's create never passes through the leader. `MAX_TASKS` is 128
  (`shared/src/types.ts:396`).
- **The one task sealer** and its dep sentinels (.claude/rules/task-records.md).
- **The leader creating a task on its own**: a successor, created through the leader's app-role leg at `expect: 0`,
  `successor` written only after the create; a closed machine's drain pass behind a write-ahead `Task.drained` stamp
  (.claude/rules/scheduler.md, "Successors and passes"). Repeat's precedents.
- **`successorSpec`** (`shared/src/successor.ts:107`): the copy of a spec a leader-made task takes.
- **Task ids** are any `ROUTING_ID_PATTERN` string up to 64 chars (`shared/src/types.ts:33-38`); an `expect: 0` create
  of an existing id conflicts.
- **`Task`** (`shared/src/types.ts:3874`) has no finish time, so anything computed "from the finish" must be stamped.
- **Amend** (`Scheduler.amend`): only `queued`, `blocked`, `ready` with no spawn out (`AMENDABLE`,
  `scheduler/src/scheduler.ts:231`), except `ownerTags`, in any state. `parseAmendRequest` refuses an unknown key, so
  an older leader answers a new field `invalid_request` and applies nothing.
- **Admission** (`scheduler/src/deps.ts:93`) judges `queued` and `blocked` tasks and can fail one with a code.
- **The seed**: a task's prompt reaches Claude in a file on stdin after Séance's preamble (`seedText`,
  `daemon/src/spawn.ts:299`), never argv.

Nothing of repeat or hooks exists.

# Part 1: Repeat (to build)

A repeating task is an ordinary task carrying `repeat`. When a run finishes, the leader creates the next run, a fresh
task waiting on its `notBefore`. No schedule record, no new store prefix, no clock outside the leader.

## The field

`TaskSpec.repeat`, sealed: **a recurrence rule, the one stored form** (B5, decided by the owner 2026-12-02). It is a
subset of RFC 5545's RRULE, what calendars store, written as RFC 8984's JSON (JSCalendar) with its property names and
without its `@type` markers:

```ts
repeat: {
  start: "2026-12-02T09:00:00", // local, in timeZone: the anchor every interval counts from
  timeZone: "Europe/Oslo",
  recurrenceRules: [{ frequency: "hourly", interval: 5 }], // 1–4 rules; any rule's slot is a slot
}
```

Every schedule is stored this way, whichever surface made it: the PWA's pickers, `seance spawn`'s flags, a cron
expression and an RRULE string are all converted on the client. The leader and the parser know only the rule, so a
richer picker later needs no wire change while it stays inside the subset.

- **Why not cron:** cron matches clock and calendar fields and has no anchor, so no number of expressions says every
  5 h, every 3 days, every other Monday or the last Friday of a month. An anchor and an interval say all four.
- **`start`**: a local date-time (`YYYY-MM-DDTHH:MM:00`) in `timeZone`. It is the anchor intervals count from, and
  the default for a rule's hour, weekday and day of month. Every slot is at `start`'s minute.
- **`timeZone`**: an IANA name the client takes from the device (`Intl.DateTimeFormat().resolvedOptions().timeZone`),
  checked by constructing an `Intl.DateTimeFormat` with it.
- **`recurrenceRules`**: 1 to 4 rules. A rule's keys, and what each does per `frequency`:

  | Key          | Values                                       | hourly | daily  | weekly | monthly |
  | ------------ | -------------------------------------------- | ------ | ------ | ------ | ------- |
  | `frequency`  | `hourly`, `daily`, `weekly`, `monthly`       |        |        |        |         |
  | `interval`   | 1–999, default 1                             | hours  | days   | weeks  | months  |
  | `byHour`     | a list of 0–23                               | limit  | expand | expand | expand  |
  | `byDay`      | a list of `{ day: "mo"…"su", nthOfPeriod? }` | limit  | limit  | expand | expand  |
  | `byMonthDay` | a list of 1–31 or −31…−1                     | —      | —      | —      | expand  |
  | `byMonth`    | a list of `"1"`…`"12"`                       | limit  | limit  | limit  | limit   |
  - _Expand_ makes slots (each listed hour of a day, each listed weekday of a week); _limit_ keeps only the slots in
    the listed values; an absent expanding key takes `start`'s value. These are RFC 5545's rules, cut to these keys.
  - `nthOfPeriod` (±1…±5: the 2nd Tuesday, the last Friday) only in a monthly rule. A monthly rule takes `byMonthDay`
    or `byDay`, never both: their union is two rules. A month without the day (the 31st in April, a 5th Monday) has no
    slot that month, as in RFC 5545.
  - Weeks start on Monday (`firstDayOfWeek` fixed at `mo`), which matters only to a weekly rule with `interval` above 1.

- **The 1 h floor.** No key sets the minute, so slots are an hour or more apart. Where a DST change brings two closer
  (02:30 skipped runs at 03:00, beside a 03:30 slot), the mint skips the second: it never places a run less than 1 h
  after its predecessor's slot (below).
- **Not in the subset, refused:** `yearly`, `minutely`, `secondly`; `byMinute`, `bySecond`, `bySetPosition`,
  `byYearDay`, `byWeekNo`, `rscale`, `skip`; `count` and `until` (a series ends by cancel, clear or failures: B1, B3);
  excluded rules and dates; any unknown key. Adding one later is a parser change behind a new capability flag, which
  an older leader's strict parser refuses rather than misreads.
- **What the clients convert** (client code, never the record; `start` is the first slot unless stated):

  | Surface                                    | Rule                                                           |
  | ------------------------------------------ | -------------------------------------------------------------- |
  | every N h, from now                        | `hourly`, `interval` N, `start` now                            |
  | every N days at HH:MM                      | `daily`, `interval` N                                          |
  | daily at HH:MM                             | `daily`                                                        |
  | weekdays at HH:MM                          | `weekly`, `byDay` mo–fr                                        |
  | weekly on some days, every N weeks         | `weekly`, `interval` N, `byDay`                                |
  | monthly on day D, or on the nth weekday    | `monthly`, `byMonthDay` [D], or `byDay` [{ day, nthOfPeriod }] |
  | an RRULE string (`FREQ=HOURLY;INTERVAL=5`) | the same keys, inside the subset                               |
  | a cron expression                          | below                                                          |

  A cron expression converts when its minute field is a single number, which becomes `start`'s minute. Its hours
  become `byHour` and its months `byMonth`. Day of month alone gives a monthly `byMonthDay` rule, day of week alone a
  weekly `byDay` rule, neither a daily rule; both, which cron joins by "either" (Vixie), give two rules. `*/5` in the
  hour field is `byHour` [0, 5, 10, 15, 20], as cron means it, not every 5 h. The converter is one module in `shared/`,
  used by the CLI and the PWA.

- The PWA shows a stored rule back as its picker when one matches, else as its RRULE text, with the next three slots
  either way.

Beside it, on a run the leader creates: `TaskSpec.series` (the first run's task id) and `TaskSpec.failures`
(consecutive failed runs before this one, 0–2). A client's create carries neither, and a record carrying `failures`
without `series` is malformed. A client could still write `series`, since the parser cannot tell who sealed a spec. That
buys it nothing: the mint takes `series` only from the run it finishes and checks what it finds at the id (step 2).

Refused at parse (`repeat_invalid`; the spec is nulled as malformed, which is what an unreadable spec already gets):

- a rule outside the subset above, or one no date satisfies (`byMonth` ["2"] with `byMonthDay` [30]);
- an unknown `timeZone` or a `start` that is not a local date-time;
- `repeat` beside `attachments` (B4);
- `repeat` on a task whose id is longer than 55 characters (the series id must leave room for a run id, below).

## The slot and the run id

`nextSlot(repeat, after)` in `scheduler/src/repeat.ts` gives the first slot strictly after `after` and not before
`start`, the earliest across the rules. It is pure, the library takes an injected clock, and it is our own code beside
the parser, with no new dependency: an RRULE library would be one for a grammar whose most parts we refuse. It
searches 8 years ahead, which a leap day needs (2100 skips one), and answers none past that. The parse stays free of
the clock, so a record never reads differently a year later: a client refuses a repeat with no slot in that window, and
the mint ends a series that runs out (`no_slot`, below).

- **Hourly counts elapsed time**: slots are `start` plus multiples of `interval` hours, so every 5 h stays 5 h apart
  across a DST change and its clock times move by the change. Its `byHour`, `byDay` and `byMonth` read local time.
- **Daily and longer count the calendar in `timeZone`**: a 09:00 slot stays at 09:00 across a change. A local time
  skipped by the change runs at the first instant after the gap; a repeated one runs at its first occurrence.

A run's id is `<series>.<slot>`, `slot` the slot's epoch minutes in base 36 (8 chars until year 5000), so at most
55 + 1 + 8 = 64.

## The mint

On the leader's write that finishes a run carrying `repeat` as `done` or `failed`, and only that write:

1. **Stamp, write-ahead.** The same write sets `Task.repeatNext = { slot }` (`slot` the first slot after now and at least 1 h after the finishing run's own slot), or
   `Task.repeatEnd = reason` when the series ends here (below). Like `Task.drained`, the stamp is what makes the mint
   repeatable: computed once, read thereafter.
2. **Create** the next run through the leader's app-role leg at `expect: 0`, sealed through the one task sealer, id
   `<series>.<slot>`, `notBefore: slot`, `series`, `failures` (incremented on `failed`, 0 on `done`). Its spec is
   `successorSpec`'s copy (prompt, title, repo, model, effort, autonomy or plan, skill, `until`, `requires`, agent,
   `creator.*` tags) plus `repeat`, keeping the run's own `mode` (`here` or `worktree`). Never `deps`, `batch`, a pin,
   `avoid`, `continues`, `succeeds` or attachments. On `conflict` the leader reads the record at that id: carrying the same `series` and `repeat`, it is a takeover's
   earlier create and counts as made; anything else ends the series `collision` (audited), never overwritten.
3. **Link**: `Task.repeatNext.task = <id>`, written only after the create, as `successor` is.

A leader taking over finds every finished run with `repeatNext` and no `task` and resumes at step 2 with the stamped
slot, so the id is the same and a double create conflicts. Prune keeps a finished run until its link is written or it
carries `repeatEnd` (as `named` keeps a dep).

**The first run** is the task the client creates: no `series` (its own id is the series), `notBefore` the first slot
or none to run now. Its `deps` are its own; runs after it have none.

**Successors.** A run `superseded` by a pass mints nothing; `successorSpec` gains `repeat`, `series` and `failures`, so
its successor carries the series and mints at its finish. A continuation never carries `repeat`.

## What follows from it

- **No overlap**: the next run exists only once the last has finished.
- **Missed slots**: a waiting run whose `notBefore` passed while no leader was up runs once when one returns, and the
  run after it lands on the first slot after _that_ finish. At most one late run, never a burst (B2).
- **A run longer than its interval** skips the slots it covered.
- **Routing is unchanged**: a run is a fresh, unpinned task under caps, quotas, closed machines and traits; the run
  that waits on `notBefore` is visible on the Work screen like any not-before task.

## The series' end

The write that finishes a run sets `Task.repeatEnd` instead of `repeatNext`, and nothing is created, when:

- `cancelled`: a person cancelled a run (B1). A cancel of the waiting run ends the series with nothing to mint; a
  cancel of a running run finishes it `cancelled`, and no run follows.
- `cleared`: `repeat` was cleared (B1).
- `collision`: the run's id was already held by a record not of this series (step 2).
- `no_slot`: `nextSlot` found no slot in its 8 years (a rule whose last date has passed, or never matches its anchor).
- `failures`: the run failed and `failures` was already 2, so three in a row (B3). The run's failure pushes a
  notification as any failure does; no new push kind.

**The cap.** At most 16 live series (unfinished tasks carrying `repeat`). A client create does not pass through the
leader, so admission enforces it: a first run admitted while 16 live series exist fails `repeat_limit`. Minted runs
are never counted against it (their series is already live).

## Amend

`amend` gains `repeat`: a new value, or `null` to clear. Unlike the other fields it is taken in any unfinished state,
as `ownerTags` is (B1), since it changes only what the next mint does; the write re-seals through the one sealer,
audited `fields=repeat`, no time on the line. Sent by a client only to a verified leader advertising
`CAPABILITIES.repeat` (an older leader would answer `invalid_request` anyway).

## Wire

All gated: nothing goes out unless the leader advertises `CAPABILITIES.repeat`.

| Change                                                           | Gate                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------- |
| `TaskSpec.repeat`, `series`, `failures`                          | `REPEAT_DEP_SENTINEL`, `CAPABILITIES.repeat`            |
| `Task.repeatNext`, `Task.repeatEnd` (leader-written)             | the same record; an older leader never reads the record |
| `amend`'s `repeat`                                               | `CAPABILITIES.repeat`                                   |
| Codes `repeat_invalid`, `repeat_limit` in the task-failure codes | carried in `failure.code`, already free text to clients |
| A successor of a run carries `repeat` and the sentinel           | created by the same leader, which advertises `repeat`   |

`REPEAT_DEP_SENTINEL` is `{ task: "", after: "repeat" }`: the sealer appends it beside `repeat`, the parser drops it
only beside `repeat` and nulls the spec over the sentinel without it, so an older leader refuses the record rather
than run it once and stop. Clients write `repeat` only to a verified leader advertising the flag.

## Threat model

A new act, recorded in DESIGN.md's threat model in step 1: **the leader creates a task nobody asked for at that
moment**, from a spec a person sealed earlier. It extends the successor's (leader-made, `expect: 0`, link after) to a
clock. Bounds: the mint copies only the sealed spec, never anything a session wrote since; no client but the owner's
surfaces offers `repeat` (B4); the failure stop and the 16-series cap bound standing work; every mint is audited.

**Audit**: a new origin `repeat` (.claude/rules/audit.md) for the leader's mint lines: `op=minted|ended|refused`, the
run and series ids, a reason enum; never the slot time, zone or prompt.

## Clients

- **`seance spawn`**: `--every 5h | 3d`, `--daily 09:00 [--days mon-fri]`, `--rrule '<RRULE>'` and `--cron '<expr>'`,
  each converted to the rule as the pickers are. The zone comes from the machine. Refused beside `--start` and
  attachments. `seance amend <id> --repeat none`, or any of those flags. The confirmation line names the schedule and
  the first slot.
- **PWA**: a **Repeat** control beside Not before on the Prompt screen: off, every N hours, every N days at HH:MM, daily or
  weekdays at HH:MM, weekly on some days every N weeks, monthly on a day or the nth weekday, or cron or RRULE text,
  each converted to the rule and shown with its next three slots. The Work row shows the schedule and, on a waiting
  run, its slot; the cancel confirm on any run says it ends the series; the row's menu has "Stop repeating" (amend
  `repeat: null`). Offered only to a verified leader advertising `repeat`.
- **Not on MCP or the broker** (B4).

## Build plan

Each step one PR, mixed-version safe, record first, tests admitted (CLAUDE.md, Testing: the slot clock injected,
never a real-time window). No deploys.

1. **The record and the leader.** `repeat`, `series`, `failures`, the sentinel, parser and sealer; `nextSlot`; the
   stamp, mint and link with the takeover resume; the series' end; the cap at admission; prune's hold; `amend`'s
   `repeat`; `successorSpec`'s copy; `CAPABILITIES.repeat`; audit origin `repeat`; the cron and RRULE-text converter
   in `shared/`; `seance spawn`/`amend` flags; DESIGN.md (Scheduler, a "Repeating tasks" section; the threat model's
   new act); .claude/rules/scheduler.md and task-records.md (the mint's rules and the sentinel). Tests: a failover
   between stamp and create (one run), between create and link, a missed slot (one late run), a long run, DST forward
   and back in a zone for an hourly and a daily rule, the 1 h floor across a skipped hour, the 31st and the last
   Friday of a month, a weekly rule every 2 weeks, a cron with both day fields (two rules), every refused key, the
   three-failure stop, a cancel of a running and of a waiting run, the cap, an older-leader parse.
2. **The PWA.** The Repeat control, the Work row's schedule and slot, the cancel confirm, Stop repeating.

## Blocking questions (B1–B5): decided by the owner (2026-12-02)

Answered in one round; each line is the owner's answer and what it changes above.

- **B1. Stopping a series.** _Decided: as recommended._ Cancelling any run ends the series (a running run is stopped
  too, as cancel does now), and "Stop repeating" (amend `repeat: null`, allowed in any unfinished state) lets the
  current run finish and mints nothing after it. Skipping one run is moving the waiting run's `notBefore`.
- **B2. A run missed while no leader was up.** _Decided: as recommended._ Run it once, late; never a burst, never
  silently skipped.
- **B3. Failures.** _Decided: as recommended._ Three consecutive failed runs end the series; each failure pushes as
  today; a `done` resets the count.
- **B4. Who may start a series.** _Decided: the owner's surfaces only (PWA, `seance spawn`), built so MCP is easy to
  add later._ So the refusal on `spawn_session`, `queue_batch` and the broker is one check at the request's entry
  (one allowlist of surfaces that may carry `repeat`), never a parser or record difference: the field, its parser,
  sealer, sentinel and `CAPABILITIES.repeat` are surface-neutral, and adding MCP later is the tool schema's field plus
  that allowlist entry (and its threat-model line). `repeat` stays refused beside attachments.
- **B5. Shapes and bounds.** _Decided: one stored form, a subset of RFC 5545's RRULE._ The owner first added cron as
  a third shape, then asked for one stored form under every surface ("cron should be the underlying stored data
  anyway"), so pickers and raw entry share one record and richer support needs no wire change. Told that cron has no
  anchor, so no set of cron expressions says every 5 h or every 3 days, the owner chose RRULE, as JSCalendar JSON,
  over cron plus an interval form. Cron stays an input the clients convert. "The field" above holds the subset, the
  1 h floor and the conversions. At most 16 live series, as before.

## Questions that do not block repeat

- **N1. "One thread, continuing" as a destination** (each run a continuation of the last, T3's second mode)?
  _Recommend:_ no. It pins a series to one machine and worktree, inherits `continue_expired`, and grows the
  conversation without end; a run that needs memory reads its predecessor's PR or notes. T3's third mode ("one thread,
  a fresh session each run") has no Séance thing to be the thread.
- **N2. `repeat` on MCP later**, for the orchestrator's round on a timer (orchestrator Q12)? _Recommend:_ decide with
  Q12–Q13 on milestone 3's evidence, not now.
- **N3. Hooks**, if ever revisited: see Part 2's own questions.

# Part 2: Hooks (spec only, decided not to build)

Kept as the record of what a webhook trigger would take in Séance, so a later proposal starts from here.

## Why not now

The owner's reasons (2026-12-02):

- **Relay plaintext payload.** The report's shape, a relay endpoint, holds the payload in clear at the relay; the
  relay holds no PSK, so it can neither open a sealed template nor seal the delivery. It would also break the pinned
  rule that no relay code reads a body (`relay/test/layering.test.ts`; DESIGN.md, "The relay: R2 and the routes").
- **A new public endpoint.** Today every Séance component dials out; a hook is an internet-facing write path.
- **It conflicts with orchestrator Q9 and Q14.** Q9: the leader holds no tracker key, and Séance gets no tracker
  interface (Q11). Q14: the decided way for a tracker to push is an adapter nudging an orchestrator session, once that
  session is a message target, so a person or an agent with a fence decides what runs (docs/messaging.md Q5).

This spec's own analysis agrees on the first and reaches the rest: the design below avoids the relay (a daemon-local
receiver), but still needs a public endpoint (the owner's tunnel), still holds the payload in clear on that machine,
still keeps a tool's signing secret in the daemon (near Q9's "no tracker key"), and still lets an outside party queue
work without a session deciding (against Q5 and Q14). The use case it served, "a Linear issue moved to Ready", is
covered without it by a repeating sweep task (Part 1) that reads the tracker through its MCP, or later by Q14's nudge.

## The design, as it would be

- **Declared** in one machine's `config.json` `hooks` (strict, like `adapters`; at most 8; never from a frame, the PWA
  or MCP): `{ provider, repo, title, prompt, model?, effort?, autonomy?, match?, fields, dedupe, coalesce?,
  maxOpen? }`; `provider` one of `github | gitea | gitlab | linear | generic`; autonomy `checkpoint` or lower, `auto`
  failing the load.
- **The listener**: a loopback port the owner's tunnel exposes (Séance ships none, as T3 needs T3 Connect).
  `POST /hook/<name>/<token>`, 256-bit token compared in constant time, unknown and wrong both `404`; 256 KiB body cap.
- **Signature, always**: the URL token leaks into the sender's delivery logs, so it gates noise, not trust. GitHub
  `X-Hub-Signature-256` (verified in T3's docs); Gitea `X-Gitea-Signature`, Linear `Linear-Signature` with
  `webhookTimestamp` within 60 s, GitLab `X-Gitlab-Token` (a shared secret, not an HMAC): from memory, _unverified_.
  Token and secret in the machine's credential store (docs/psk.md), set by `seance hook add` from stdin. A relay or
  tunnel that cannot sign cannot forge a delivery.
- **Untrusted text**: placeholders filled only from selected JSON paths (strings, numbers, booleans, 2 KiB each),
  rendered JSON-encoded inside one `<hook-data>` block so no value starts a word with `/`, `@`, `!` or `$` and none can
  close the block; the preamble says the block is data. Whether Claude Code's stdin seed expands `@path` mid-text is
  _unverified_ and would need a spike.
- **Dedupe is the store**: task id `h.` + HMAC(hook key HKDF'd from the PSK, name and dedupe value), created at
  `expect: 0`, so a retry or a second machine declaring the same hook conflicts, for as long as the record or its
  30-day tombstone lasts. **Coalesce** in daemon memory. **Limits**: 60 a minute per hook, `maxOpen` unfinished tasks
  per hook by a `creator.hook` tag. **No leader** needs nothing (the create waits in the store); relay unreachable
  answers `503`; the machine down loses what the sender does not retry.
- **Wire**: none beyond `creator.hook` under `CAPABILITIES.taskTags`; a display-only `CAPABILITIES.hooks`. Threat
  model: a new act (an outside party queues a task), a new listening socket, and Q5's reversal.
- **Rejected inside the design**: the relay route (above), and an adapter that enqueues (decided against 2026-11-17).

## Its questions, if hooks are revisited

- **H1.** Unsigned mode for tools that cannot sign? _Recommend:_ no; such a tool goes through a signing proxy.
- **H2.** Deliveries while the hook's machine is down? _Recommend:_ accept the loss; a repeating sweep is the backstop.
- **H3.** Declared in `config.json` or a sealed record the PWA edits? _Recommend:_ `config.json`, as adapters are.

# Rejected alternatives (repeat)

- **A schedule record** (`schedule:` prefix minting runs): a new prefix with its own store policy, sealer and reader,
  and a second place a task's spec lives. The task-carried `repeat` gets the same durability from the queue.
- **The relay's alarm as the clock**: the relay cannot create a sealed record, only nudge, and the leader already
  ticks for `notBefore`.
- **Pre-minting runs** (the next N slots): fills the 128-record store, allows overlap, makes catch-up a burst.
- **Computing the slot at the create**: a takeover would compute a different slot and a different id; the
  write-ahead stamp makes it one id.
- **Cron as the stored form**: B5's first answer. It has no anchor, so it cannot say every 5 h or every 3 days; it
  stays an input syntax.
- **Cron plus an interval form** (`{ every, from }`, as AWS EventBridge's `rate()` beside `cron()` and Temporal
  Schedules' intervals beside calendars): two stored forms, and still no last Friday of a month or several weekdays
  every other week.
- **ISO 8601 repeating intervals** (`R/<start>/PT5H`): a fixed step only, with no weekdays.
- **An RRULE library**: a dependency for a grammar whose most parts we refuse.

# Seams with the other T3 specs

- **docs/durable-orchestrator.md** owns multi-stage work (gates, graphs, the stateless round). A repeat queues one task
  spec and nothing more; a repeating round is theirs to adopt (agreed by message 2026-12-02).
- **docs/watch-comments.md** owns GitHub events Séance already polls (`watch_github`, the PR poller).
- **docs/variants.md** owns one prompt to many tasks; a run is one task.
- **docs/session-view.md**: a daily digest is a natural repeating task; its content is theirs.
