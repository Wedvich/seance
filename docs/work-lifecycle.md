# The Work screen's lifecycle: star, snooze, a Running fold, Undo

**Status: draft 2026-12-02, nothing built; revised the same day under the owner's steering (D1–D4, below).** One of six specs drawn from the T3 Code comparison (T3 Code,
`github.com/pingdotgg/t3code`, MIT, v0.1.13). This one brings T3's thread lifecycle to the PWA's Work screen
(docs/work.md). Most of what T3 calls auto-settle is already built in Séance under other names (§2), so the proposal
is mostly display: two owner-set row states carried in an owner tag, one fold, return-time order, an Undo toast and a
Cmd+K palette. The owner decides the open questions (§9).

**Decided by the owner (2026-12-02):**

- **D1. Snooze until reset reads the row's own account's reset**, never a fleet-wide reading, and **an unpinned task
  at its limit is passed to a successor rather than snoozed.** Consequences: §4.4.
- **D2. Undo is a delayed send in the PWA.** Nothing is sent until the window closes, so Undo drops the held act
  rather than sending an inverse. Consequences: §4.5 (inverse ops go; a state guard stays).
- **D3. The Cmd+K palette is this spec's** (the report's recommendation 7): tasks and sessions across the fleet,
  account and agent among the searchable fields, no message search. §4.7.
- **D4. Every new thing on the wire is gated on `CAPABILITIES`, and the spec comes before the code.** §5 names each gate.

Aligned with docs/session-view.md (2026-12-02): a row names its **account** and its **agent** (Claude Code or Codex),
and links out account-aware. That spec owns the card's words and the link; this one only adds the row states.

**Vocabulary.** Séance's _settle_ is a task reaching its end (`done`, `failed`, `cancelled`, `superseded`; "settles
`done` by `merged`", commit a98900f5). T3's _settle_ is "put an idle thread away". This spec never uses _settle_ in
T3's sense. T3's terms map as follows:

| T3                | Séance (this spec)                | Why not T3's word                                                                     |
| ----------------- | --------------------------------- | ------------------------------------------------------------------------------------- |
| thread            | row (a task row or a session row) | the Work screen already has two row kinds (DESIGN.md, PWA, "The Work screen")         |
| Pinned / pin      | **Starred** / **Star**            | `pin` already means a task pinned to a machine (`pin.machine`, DESIGN.md "Authoring") |
| Working           | **Running**, folded               | Running already exists as a section (`RUNNING_SECTION`, `pwa/src/work-view.ts:874`)   |
| Snoozed / snooze  | **Snoozed** / **Snooze**          | no clash (`grep -w snooze` DESIGN.md: 0)                                              |
| Wake thread       | **Show now**                      | _wake_ is taken: scheduled wake-ups, `awaitsWake`, docs/doing.md's coalesced wakes    |
| Settled           | **Finished** (and Older)          | already built, and _settle_ is taken                                                  |
| Never auto-settle | **Keep open** (owner's)           | already the session's own hold (DESIGN.md, "Keep open")                               |

## 1. The problem

The Work screen places every row by live state (WS1–WS4, docs/work.md): Needs you, Running, Idle, Waiting, Asleep,
Awaiting merge, Finished. It has three gaps. First, a row the owner means to come back to later still sits in Idle
or Running, among rows that want attention now. Nothing parks it, and nothing marks a row worth keeping at the top.
Second, inside a section, task rows keep the leader's order and session rows come after them, oldest in state first
(`deriveWork`, `work-view.ts:959-987`). The row that just finished its turn is not on top, which is what a person
coming back to the screen wants. Third, every action either acts at once or asks for a second tap. There is one
Undo on the whole app: clearing the prompt (DESIGN.md, PWA, "Clearing the prompt is undoable, not confirmed").

## 2. What T3 does, and what Séance already has

**T3** (verified against `docs/user/thread-sidebar.md`, `keybindings.md`, `t3-json.md` and `project-settings.md`,
read 2026-12-02):

- Sections are Pinned, Active, a Working section below Active, Snoozed and Settled. The docs never list one full
  order. Pinned stays above, and Snoozed and Settled below. Working is "Unpinned threads that are actively
  running—or waiting on subagents, watched PRs, or monitors". They "return to the top of Active when they finish,
  fail, or need input". While Working is on, "Active is sorted by most recent return". The fold is a per-device
  setting.
- Auto-settle: "after 7 days of inactivity or when their linked PR merges/closes (even while your apps are closed)",
  blocked by active work, pending questions and waited-on background work. Each thread can be exempted ("Auto-settle
  behavior → Never"). Settling "Closes idle terminals", stops `stopOnSettle` actions and runs `runOnSettle` in the
  worktree. Rules live per environment (server); "server-owned" is the report's word, not the docs'.
- Snooze: presets, Custom… or Indefinitely. A snoozed thread "Wakes early on approvals, questions, errors, or new
  messages". It offers **Snooze until reset** and **Resume at reset** when the provider reports a reset time.
- Undo: "Unpinning, settling, snoozing, archiving, or discarding a draft shows a 5-second **Undo** toast (`mod+z`)",
  which covers "consecutive actions of the same kind". Web and desktop only.
- **Not verified:** whether pins sync across devices (only "custom order syncs"), what wakes a "Snooze until reset"
  early, and whether "Resume at reset" is a snooze. Nothing here leans on those.

**Séance already has most of auto-settle, under other names:**

- **The merge ends the task.** Under `until: "merged"` (the default) a merge settles the task `done`. Since a98900f5
  an ended `until: "reported"` task settles on its merge too (`scheduler/src/done.ts`). `awaiting-merge` covers the
  gap between the session's end and the merge, and `merge_expired` covers the week after it. The leader does all of
  this, whether or not any app is open.
- **Idle sessions are closed, far sooner than 7 days.** The custodian closes a finished `ours` session after
  `closeAfterMinutes` (15) idle (DESIGN.md, "The custodian's seat", C14). It is held off by `needs-input`, background
  work or a cron (`awaitsWake`), a live GitHub watch (`Watches.holds`) and a session's own `keep_session_open`
  (DESIGN.md, "Keep open"). Those are the blockers T3 lists, and Séance already enforces them.
- **The worktree is cleaned.** `seance reap` removes a linked worktree when nothing would be lost (DESIGN.md, "Reap").
- **Settled ≈ Finished.** Finished, then the archive's Older, read from the archivist.
- **Quota readings exist.** `Task.quotaExhausted.reset` (`QuotaExhaustedStamp`, `shared/src/types.ts:3782`), the
  fleet quota record's per-account window resets (`FleetQuotaEntry`), and `PauseHold.resumeAt` for the queue's
  "pause until reset" (`PAUSE_UNTIL`, `types.ts:4104`). The Idle line already says "Stopped on an API error (rate
  limit) since …".
- **There is an owner-only, display-only, sealed write on both row kinds.** For a task, `owner.*` tags change only by
  the leader's write on an `amend` carrying `ownerTags`, which the PWA alone sends, in any task state, gated on
  `CAPABILITIES.taskTags` (DESIGN.md, "Task tags"). They merge per key (`amendSpec`, `shared/src/amend.ts`). An
  opaque `owner.*` suffix is already accepted (`owner.*`: "`label` known; any other suffix opaque", "Tags and session
  identity"). For an untasked session, the owner's `session-tag` is sealed `from: "app"`, at rest in the daemon's
  `conversations.json`, and today takes `key: "label"` only (`SessionTagRequest`, `types.ts:2361`).

What is **not** built is a way to park or star a row, return-time order, a Running fold, an Undo for anything but
the prompt, the owner's Keep open, and a time-based snooze tied to a quota reset.

## 3. What a row is

A row is what the Work screen shows: **a task row** (a task, with its one joined session, if any) or **a session
row** (an untasked session, or a second session of a task; DESIGN.md, "The Work screen"). Star and Snooze attach to
the thing that outlives the row's current state:

- For a **task row**: the task (task scope, the record). Continuations and successors copy `owner.*` at their first
  move (`scheduler/src/chain-tags.ts`), so a star follows the work.
- For an **untasked session row**: the conversation (`agent.session`, verified), beside the owner's label in
  `conversations.json`. A session row with no verified conversation can't be starred or snoozed, for the same reason
  it can't be renamed (`moved`, `unverified`, `ambiguous`).
- "Another session of a task" and "Task not listed" rows get neither. Their task is the thing to act on.

## 4. The proposal

### 4.1 Star and Snooze: one owner tag, `owner.shelf`

Both states live in **one opaque owner key, `owner.shelf`**. Star and Snooze exclude each other: snoozing a starred
row unstars it, as in T3, where a snoozed thread leaves Pinned. The value grammar is `shared/src/shelf.ts`, with a
strict parser:

- `star`
- `snooze:<until>:<at>[:reset]`. `until` is ms (0 means "until shown"). `at` is when it was snoozed, in ms on the
  same clock as `until`. `:reset` only changes the wording ("until the limit resets").

Both fit `TAG_VALUE_MAX` and `displayLine`. An unparseable value reads as no shelf, and the verdict's tag list
shows it as the opaque tag it is. The PWA hides a parsed `owner.shelf` from the tag chips.

**Why a tag.** The facts fit the tags model: display-only, owner-only, sealed `from: "app"`, and binding, routing,
placing, settling or alerting nothing (T1). They also reuse the whole path: the one task sealer, `TAGS_DEP_SENTINEL`,
the `taskTags` gate, the archivist's strip (it keeps only `creator.ref`/`-url`), `get_queue`'s allowlist (MCP never
sees it), and the "no tag in a log, audit or push" rule. **No leader change is needed for tasks.** A tag-aware leader
already keeps an opaque `owner.*` key. The cost: `TASK_TAG_BUDGET.owner` is 2, and label plus shelf fill it (Q6).

**Snooze is evaluated, not stored as a state.** All of these are computed in the PWA from persisted fields
(`deriveWork`), never from a device's own memory:

- A row is hidden as snoozed while `now < until` (or `until` is 0) **and** its return time (§4.2) is at or before
  `at`.
- So "wake early" needs no write. A snoozed row that enters Needs you, ends (`endedAt`), or ends a turn after `at`
  shows again on every device at once. T3's "wakes early on approvals, questions, errors, or new messages" is the
  return-time rule.
- `now` for a task row is the leader's clock (the reply's `skew`, as `NEEDS_INPUT_SCREEN_MS` already uses). For a
  session row it is the daemon clock its `live.since` is on. An expiry arms one store timer, as the needs-input
  debounce does, because the app has no periodic render.
- A snooze on a finished task means nothing. Finished never hides a row.
- **Snoozed** is a collapsed section above Finished. Each row says until when ("until 09:00 tomorrow", "until the
  limit resets, 14:05", "until shown") and offers **Show now**, which clears the key.
- Snooze presets for v1: 1 hour, this evening (18:00), tomorrow 09:00, Custom…, Until shown, and, where §4.4 offers
  it, Until the limit resets. Presets are per-device settings (Q5).

**Starred** is the first section. It holds starred rows that are not finished, except that a starred row needing
you shows in Needs you (Q2). Each row keeps its state line ("Idle since …", "Running"). Unstar is in the ⋯ menu.

### 4.2 Return time, and order within a section

A row's **return time** is when it last came back to the owner. It is computed from what the PWA already reads:

| Row now in    | Return time                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Needs you     | `Task.needsInputSince` (leader clock); a session row's `live.since` (`needs-input`); a turn that ended asking (WS9): its idle's since |
| Idle          | its `live.since` when read (WS4), else the leader's `IdleTaskRef` since; a session row's `live`                                       |
| Finished      | `Task.endedAt`                                                                                                                        |
| anything else | none (it hasn't come back)                                                                                                            |

**Idle** orders by return time, newest first, with task and session rows **interleaved**. This changes today's
"tasks first, then sessions" (DESIGN.md, "The Work screen", "Within a section"). **Needs you** keeps its urgency
order (escalated, then `needs-input` oldest first, then `lost`). A prompt Claude Code auto-denies in 120 s wants the
oldest on top, not the newest (Q1). **Running**, **Waiting** and **Finished** keep their order. Clocks: task rows
mix the leader's and a daemon's clock, and session rows use their daemon's. Skew of seconds between machines can
swap two rows that returned within those seconds. That's acceptable for display, and nothing acts on the order.

### 4.3 The Running fold

**Running** renders collapsed by default, like Asleep (`ASLEEP_SECTION`): one line, "Running · 4 (2 sessions)",
expanded on tap. Rows leave it when they come back (Idle, Needs you, Finished), so the screen's top is what returned.
The fold's open or closed state is per device (localStorage, `pwa/src/persist.ts`), as T3's setting is (Q3). The
header summary ("N/max running") is unchanged.

T3 folds "waiting on subagents, watched PRs, or monitors" into Working. In Séance, a task whose session ended with a
PR open is already its own section (Awaiting merge). An idle session waiting on background work already says so in
Idle ("waiting on its background work (1 shell, 2 scheduled wake-ups)"). A session waiting on a GitHub watch shows no
such line today: `live` and the idle note carry no watch (seam with docs/watch-comments.md, §7). Whether those
"idle but waiting" rows fold into Running is Q4.

### 4.4 At the limit: pass, or snooze until the account resets (D1)

The reset is the row's **own account's**: the window that stopped it, on the account it runs under (its placement's
`exclave` → `ExclaveInfo.accountId` on its machine), from `Task.quotaExhausted` (`accountId`, `reset`) when the leader
stamped one, else that machine's quota reading for that exclave. Never another account's, never the fleet quota
record's earliest reset. What the row offers at its limit depends on whether the work can move:

| Row at its limit                               | Offered                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| task, **unpinned** (no `pin.account`)          | **Pass** ("Carry on under another account"): the existing `pass` op via `passOffer`, under |
|                                                | `CAPABILITIES.successor`. No Snooze until reset (D1).                                      |
| task, **pinned to an account** (`pin.account`) | **Snooze until <account> resets** (it cannot move), and the plain presets                  |
| task pinned to a machine only (`pin.deviceId`) | as unpinned: Pass routes the successor to that machine's other accounts, if any            |
| **untasked session**                           | **Snooze until <account> resets**, only when its account is known (below)                  |

- **An unpinned task whose Pass can't be offered** (no verified leader or machine advertising `successor`, a `here`
  task, a Codex task without `codexPass`) gets the plain presets and the reason Pass is greyed (Q11 asks whether to
  offer its own account's reset as the fallback).
- **An untasked session's account** is not on the wire: `SessionEntry` carries no exclave. The PWA names it only when
  the machine reports exactly one account for the session's agent; otherwise it offers the plain presets. Carrying
  the exclave on `SessionEntry` is docs/session-view.md's (its cards show the account); once that lands, behind its
  capability, this row reads it.
- The PWA resolves the reset when the owner taps, as the leader resolves `PauseHold.resumeAt`, and writes
  `snooze:<reset>:<now>:reset`. A reset that moves wakes the row at the old time or on its return, whichever is first.
- Wording names the account: "Snoozed until Work's limit resets, 14:05".

**Resume at reset** (prompting the session again once the limit lifts) is not in this spec and has no spec yet:
docs/triggers.md left it out (a repeat mints a new task; this would wake one) and docs/t3-borrows.md lists it as a gap. For `auto` tasks
the leader already passes on its own (`trigger: "quota"`); at `checkpoint`, the default, it alerts and the row's Pass
is the owner's one tap.

### 4.5 Undo: a delayed send (D2)

There is one toast at a time, bottom of the screen: "Snoozed 'fix login' · Undo". It lasts **6 s**, the prompt's
Clear-Undo length (Q7). **mod+z** triggers the latest Undo, but only while focus is not in an editable field, where the
browser's own undo wins. The toast is announced through an `aria-live="polite"` region.

**The mechanism.** A held act is a `{ op, payload, rowId, shows }` the store keeps in memory, never persisted. During
the window the row shows the act's result from `shows` (starred, hidden as snoozed, "Cancelling…"), marked pending.
**Undo drops it**: nothing was sent, so nothing is reversed. The act is sent when the window closes, when a new toast
replaces it (the old act is sent first, so acts reach the leader in the order taken), or on
`pagehide`/`visibilitychange` to hidden (Q8). A send that fails is the notice it is today, and the row falls back to
what the leader says.

**What goes, under D2.** Inverse ops are no longer needed: the first draft's kind A (sent at once, undone by the
inverse) collapses into the held send. After the window an act is just done; taking it back is the ordinary opposite
act (Unstar, Show now, Resume), with its own toast.

**What stays: a state guard.** The window delays the send, so the act reaches the leader up to 6 s after the owner saw
the row. For display writes (shelf, label) and pause/resume that is harmless: last write wins, as for labels today.
For **Cancel** and **Mark done** it is not: a Cancel taken on a waiting task can land on a task dispatched during the
window and close its session without the second tap. `TaskRef` carries no expected state (`types.ts:4643`), and the
PWA's own read can't close the race. So the guard stays: an optional **`TaskRef.ifState`**, the state the row showed
(`queued`, `blocked`, `ready`, `awaiting-merge`, `lost`), which the leader refuses `state_changed` when the task has
left it. Sent only to a verified leader advertising **`CAPABILITIES.taskIfState`**. On refusal the toast becomes "It
started meanwhile: not cancelled". Under an older leader those two acts keep today's second tap, unheld.

**Which acts:**

- **Held, with Undo:** Star, Unstar, Snooze, Show now, Label set or clear, Pause and Resume (queue or account), Keep
  open and Let it close (§4.6), and, behind `taskIfState`, Cancel of a waiting task and Mark done of a task with no
  live session (`awaiting-merge`, `lost` once its machine says it is gone).
- **Second tap, sent at once, no Undo** (`Tap again to …`, four seconds, as today): anything that ends a live session
  (Cancel and Mark done of `running` or `needs-input`, Close, Drain now, closing a machine) and deletes (Clear
  unreadable records, a push subscription's Remove). Holding these would leave the session running under a toast that
  promises it ended.
- **Pass** stays a single tap, sent at once and never retried (`.claude/rules/scheduler.md`, "Successors and passes"):
  its branch push and the successor's create are not to be raced by a closing tab.

### 4.6 Keep open, set by the owner

T3's per-thread **Never** maps onto Séance's custodian, not onto task settlement. A task's end (merge, report, exit)
must not wait on the owner, and docs/watch-comments.md holds the same for watches. What the owner can't do today is
stop the custodian from closing a session the owner means to come back to. The session can (`keep_session_open`),
and DESIGN.md's "Keep open" records "a flag the owner sets … can come later and feed the same table" as the rejected
alternative.

The proposal is **Keep open** in a live row's ⋯ menu (task or session row on an `ours` pane). It is a new
owner-sealed op, `keep-open`, `{ pane, session, keep }`, the same shape as `session-tag`. It writes the daemon's
`KeepOpen` table with `by: "owner"`. A session's own `keep: false` releases only its own hold, never the owner's (Q9).
It holds exactly what a session's hold holds: the custodian's `close` and the seat's due check, nothing else. Like
the session's hold, it binds the `claude` process, so a restart drops it. The row shows "Kept open" with **Let it
close**, both held acts (§4.5).

### 4.7 The Cmd+K palette (D3)

One search box over every row the app can name, across the fleet. **Cmd+K** (Ctrl+K) opens it on desktop, and a
search button in the Work screen's header opens it on a phone. Typing filters; Enter opens the row (focus, as a drain
line's link does: `sessionRowId` for a session, the task's row for a task); a second action opens it on claude.ai, by
the account-aware link docs/session-view.md specs.

- **What it searches:** the leader's `queue` reply (tasks), every connected machine's `sessions` read (sessions), and,
  while the archivist is connected, the archive through the existing `archive-tasks` op (`title` and `account`, 20 at
  a time, as Older reads it).
- **Fields:** title, owner label, `self.name`/window name, repo, machine, **account** (by its name, never the raw id),
  **agent** (Claude Code or Codex: `Task.agent`, a session's `agent.kind`), `creator.ref`, PR number, state and
  section ("needs you", "snoozed", "starred"). Prefix filters for the structured ones: `account:`, `agent:`,
  `machine:`, `repo:`, `is:`.
- **Not searched:** message text, prompt text past the queue's cut preview, transcripts. No message search (D3), and
  no new read of a session's pane.
- **Wire:** none for live rows; it searches what the PWA already holds. The archive part uses `archive-tasks` as
  built, so an `agent:` filter applies only to live rows until the archive carries the agent (Q12).

## 5. Wire and threat model

- **`owner.shelf` on a task.** No new field, op or sentinel. The write is `AmendRequest.ownerTags` from the PWA, under
  the existing `taskTags` gate, and every reader already strips or allowlists it. Its audit line is the existing
  `fields=ownerTags`. **Not a new act**, because the owner already writes opaque `owner.*` keys. Still recorded in
  DESIGN.md ("Task tags", "Who writes what"): the PWA now _reads_ an opaque owner key with a strict parser to hide and
  order rows. That is display, inside T1's "no tag routes, binds, places, settles or alerts".
- **`owner.shelf` on a conversation.** `SessionTagRequest.key` widens to `"label" | "shelf"`. That widens an owner act,
  so it is a threat-model change, recorded under "A session's name is the owner's display write". An older daemon's
  `parseSessionTagRequest` refuses the unknown key (`invalid_request`), but a client offers it only to a machine
  advertising **`CAPABILITIES.sessionShelf`** (offer only what the peer advertises). `conversations.json` holds one
  more owner value per conversation, under the same caps. The audit line keeps `key-count`, adds
  `key=<label|shelf>`, and never carries the value.
- **The state guard** (`TaskRef.ifState` on `cancel` and `mark-done`). A narrowing: the leader acts on strictly fewer
  requests. A new field on an existing scheduler op, parsed by `parseTaskRef` into a fresh value, refused
  `state_changed` (a new code in the op's list), gated by **`CAPABILITIES.taskIfState`**. An older leader drops the
  field and acts, which is why the client may not send it there. MCP `cancel_task` and the CLI are unchanged.
- **The owner's Keep open** (`keep-open` from the app). **A new act**: the owner's sealed act rule applies. It is
  honoured only sealed `from: "app"` on the relay leg, parsed by its own parser, and audited under a new origin
  (`keep-open` already has `op=hold|release|end`; the owner's gets `origin=relay`). It is on none of `LOCAL_OPS`,
  `BROKER_OPS` or MCP, offered only where **`CAPABILITIES.ownerKeepOpen`** is advertised, and checked with `atAct`
  like `session-tag` (`moved`, `ended`). Recorded in DESIGN.md's threat model beside "Keep open". Its residual is
  `session-tag`'s: a process holding the PSK can seal `from: "app"` and keep one of its own windows open, which it
  could already do with a cron.
- **Undo (the held send), the fold, the order and the palette** are PWA-only. The palette's archive search uses
  `archive-tasks` as built.
- **What never moves:** no central transcript store, no telemetry, the relay sees only sealed payloads (the shelf
  rides inside the task record and the sealed `session-tag`), Claude stays `claude --remote-control` in tmux, and
  the default autonomy stays `checkpoint`. A snooze suppresses no push. Pushes are the leader's and stay as they are.

## 6. Rejected alternatives

- **Snooze and star in localStorage, per device.** Rejected because a row snoozed on the phone would sit at the top
  of the laptop. T3 keeps thread state on the server for this reason. Only the fold's open state and the presets stay
  per device.
- **New task fields (`Task.snoozedUntil`, `Task.starred`).** A sentinel, a new owner op and a new session store, for
  display data the tags model already carries with every guard.
- **The leader clearing a snooze on an early wake.** That would make the leader a writer of `owner.*`, which breaks
  T1's "namespace is writer". The return-time rule gets the same result from fields already written.
- **A server-side idle auto-close after N days** (T3's 7-day settle). The custodian already closes in 15 minutes
  with T3's own blockers, and the leader settles tasks on merge. A second, slower timer would only add a place to
  look.
- **`runOnSettle` / `stopOnSettle`** (a repo-file command run when the work is put away). It's a new exec surface
  driven by a repo file, where reap already removes the whole worktree once nothing would be lost. Not proposed.
- **Undo by an inverse op, sent at once** (the first draft's kind A). Superseded by D2: a held send needs no inverse,
  and an inverse races another device's write in a way a dropped act cannot.
- **A palette that searches messages or transcripts.** Out by D3; it would need a store of text Séance keeps nowhere
  (no central transcript store).
- **Undo for Close, Drain, or Cancel of a running task by holding the send.** The session keeps running under the
  toast, and one who leaves mid-toast can't tell whether it ended: worse than asking twice.

## 7. Seams with the other T3 specs

- **docs/triggers.md** does not own **Resume at reset** (a session prompted when its limit lifts), so no spec does yet
  (docs/t3-borrows.md, "Gaps"). §4.4 would give it the reset time and the row. This spec writes nothing that prompts a
  session.
- **docs/watch-comments.md** owns watches and their stop rules. Its note (2026-12-02): a watch already holds the
  custodian's close, and no surface shows "waiting on a watch". If the owner wants that line (Q4), the source is
  `Watches.holds(pane, taskId)` and a per-session watch count on `SessionLive`, a `sessionLive`-style wire field for
  that spec or a follow-up to carry. This spec only places it.
- **docs/variants.md** owns variant sets ("keep"/"decided") and now an **explicit discard** of the losers. The discard, and
  any PR or branch it closes, is that spec's act and threat-model entry; this spec adds no GitHub write. A discarded
  variant lands here as an ordinary finished task (Finished, then Older). Its discard button follows §4.5's rule by
  what it does: held with Undo if it ends no session, a second tap if it does.
- **docs/session-view.md** owns the agent-neutral event model, the on-demand session view, the card's account and
  agent text and the account-aware deep link (and the exclave on `SessionEntry`, if it carries it). This spec's rows
  reuse those words. Return time (§4.2) is the field a digest would group by, so it should reuse this spec's
  definition.
- **docs/durable-orchestrator.md**: no overlap. A starred or snoozed task is placed and settled exactly as before.

## 8. Build plan

One PR each; each folds its part into DESIGN.md. No step starts before this spec's questions are answered (D4).

1. **PWA: return-time order and the Running fold.** No wire change, no capability.
2. **PWA: the held send and its toast** (§4.5) for the acts that exist today: label set or clear and pause/resume.
   Includes the toast, mod+z, the aria-live region, and the prompt's Clear moved onto the same component.
3. **shared + PWA: Star and Snooze on task rows.** `shared/src/shelf.ts`, Starred and Snoozed sections, the snooze
   rule, the expiry timer, presets, and §4.4's limit offers (Pass first, Snooze until the account resets for a pinned
   task). Gated on the existing `CAPABILITIES.taskTags` (and `successor` for Pass, as today).
4. **PWA: the Cmd+K palette** (§4.7). No wire change.
5. **daemon + PWA: Star and Snooze on session rows.** `SessionTagRequest.key` widened, `CAPABILITIES.sessionShelf`.
6. **scheduler + PWA: the state guard** (`TaskRef.ifState`, `CAPABILITIES.taskIfState`), then held Cancel and Mark done.
7. **daemon + PWA: the owner's Keep open** (if Q9 says yes), `CAPABILITIES.ownerKeepOpen`.

Steps 1, 2 and 4 stand alone. Step 3 needs 2. Steps 5, 6 and 7 each need 2.

## 9. Open questions for the owner

1. **Needs you order.** Keep urgency (escalated, then oldest waiting first), or newest return first like Idle?
   _Recommend: keep urgency._ Claude Code auto-denies an unanswered prompt in 120 s, so the oldest is the one about to
   be lost.
2. **A starred row that needs you.** Does it show in Needs you or stay in Starred? _Recommend: Needs you._ Attention
   outranks the owner's arrangement, and Starred is for rows at rest.
3. **The Running fold's default.** Collapsed by default, per device? _Recommend: yes._ T3 makes the fold a per-device
   setting, and a phone gains most from it.
4. **Idle-but-waiting rows** (background work, a cron, a GitHub watch). Do they fold into Running as T3 does, or
   stay in Idle with their line? _Recommend: stay in Idle with their line._ They hold no slot under the session limit, and
   Idle already explains the wait. Revisit once docs/watch-comments.md carries a watch count.
5. **Snooze presets.** Fixed list per device, or synced in `settings:main`? _Recommend: fixed list in v1._ Syncing
   needs a leader-written settings field for a convenience.
6. **The owner tag budget.** Label plus shelf fill `TASK_TAG_BUDGET.owner` (2). Raise it to 3 now? _Recommend: no._
   The measured record bound has 1420 bytes spare at the leader's five keys ("Task tags", "The bound"). Raise it
   only when a third owner key is decided, and re-measure then.
7. **Undo length.** 6 s (the prompt's Clear) or T3's 5 s? _Recommend: 6 s._ That gives the app one window, and the
   prompt's is already built. Under D2 it is also how late every held act reaches the leader.
8. **A held act when the page hides.** Send at once, or drop? _Recommend: send._ A person who taps Cancel and
   switches apps believes it cancelled. Dropping it would leave a task they think is gone to run.
9. **The owner's Keep open** (§4.6). Build it, and should a session's release leave the owner's hold standing?
   _Recommend: build it as step 6, and yes._ The owner's word outlives the session's own change of mind. Only the
   owner's **Let it close** or the process ending drops it.
10. **Star on a finished task.** Ignore it (the row goes to Finished), or keep a Starred-finished row until pruned?
    _Recommend: ignore it._ Starred should hold work that still needs something, and Continue on a Finished row
    already brings it back.
11. **An unpinned task at its limit that can't be passed** (every other account full, or Pass not offered). Offer Snooze
    until its own account resets as the fallback, or only the plain presets? _Recommend: the fallback, worded with the
    account._ D1 prefers a pass; when none can happen, the reset is still the honest time to look again.
12. **Agent in the archive.** Add `agent` to the archived task and an `agent` filter to `archive-tasks` (behind an
    archivist capability), or keep `agent:` to live rows? _Recommend: live rows in v1._ The archive's fields are
    decided (DESIGN.md, "Archivist"), and Codex tasks are few so far.
