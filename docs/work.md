# The Work screen: sessions beside tasks

**Status: built and folded into DESIGN.md (Order steps 1 to 3, all 2026-11-24; WS10 and WS11 since, from
docs/session-view.md).** The owner's brief (2026-11-23): the
session list, then the task queue, also lists sessions that are not tasks. This is the place #567 left open when it took
the session list off the machine card "until its place is decided" (DESIGN.md, "Tags and session identity", "The PWA's
per-namespace view"). Step 3 renamed the screen from Queue to Work. Every built choice, its rejected alternatives and its
threat model are recorded in DESIGN.md (index below); what stays here is the owner's decisions.

## Owner's decisions (2026-11-23)

- **WS1. One list.** The Work screen lists every live session a machine reports beside the queue's tasks: a session
  carrying a task folds into that task's row, one carrying none is a row of its own.
- **WS2. Placed by live state.** An untasked row sits in Needs you, Running or Idle by its session's live state, marked
  as not a task, never in a section of its own. This needs the state on the wire; a stateless "Sessions" section was
  the rejected alternative.
- **WS3. The screen is renamed Work.** Its sections still say what each row is (Waiting and Finished hold only tasks).
- **WS4. Live state places task rows too.** A running task whose session's `live` was read is placed by it: Idle the
  moment its turn ends, not `idleReleaseAfterMs` (10 minutes) later. The leader's idle list (`QueueResponse.idle`) stays
  what frees a slot and what the drain's soft view reads; the screen falls back to it for a task whose machine sends no
  `live` or whose sessions are unread. One rule for both row kinds, so a tasked and an untasked session at rest read alike.
- **WS5. No push alert for an untasked session waiting on you** in this spec. The leader never sees one, so it would be a
  new, daemon-side push sender: later, decided on its own.
- **WS6. `live` stays off MCP.** `get_sessions` does not carry it. What one session may learn of another's state is
  docs/doing.md's question (its `status` answered from `doing`), decided there, not leaked here first.
- **WS7. The drain row links to the session.** Each "Not a task" line on a closed machine's card names the session
  (`displayName`) and opens its Work row, where Close is (only when the daemon sends the pane id). A task's stuck line
  opens the task's row the same way.
- **WS9. A turn that ends asking is under Needs you (2026-12-02).** A session whose last turn ended on a question in
  prose (`SessionLive.asks`, or for a task with no `live` read the leader's `IdleTaskRef.asks`) is placed as a
  `needs-input` one is, tasked or not, worded "Waiting on you: a question since …", and a task row gets the Answer
  link. It stays idle everywhere else but the custodian, which neither closes nor nudges it (DESIGN.md, "Session
  events", "A turn that ends asking").
- **WS8. Cards read alike (2026-12-02).** An untasked session's card carries the green dot a placed task's does (it had
  none). A running task's meta line names its machine and the account it bills with that agent's logo ("Thad · Claude
  One"), not "It's running on Thad · Claude One": the section already says it runs. The account stays because its logo
  is the card's only sign of a Codex task. A sleeping machine's running task keeps the sentence, which says it slept; the
  verdict and After sheets keep it too (`cardHeadline` vs `taskHeadline`, `pwa/src/decision-view.ts`).
- **WS10. Every card names its agent and account, and every link its account (2026-12-07, docs/session-view.md D6).**
  An untasked session's meta line carries its agent's logo and account after its machine and repo
  (`SessionEntry.accountId`, from a machine advertising `CAPABILITIES.sessionAccount`): a Codex session the machine's
  Codex login, a Claude session the login of the exclave its folder lies in, said "by folder" ("Thad · seance ·
  Claude One, by folder"), and none while its agent is unknown. A link
  reaches a Claude session only from an app signed into its account, which the PWA cannot see, so the links name it:
  "Open in Claude · Claude One", "Answer in Claude · Claude One". No per-device "signed into" setting (the owner).
- **WS11. Progress in a row's details, and the plan's `n/m` (2026-12-08, docs/session-view.md V1c).** A row whose
  session's machine advertises `CAPABILITIES.sessionDigest` folds a Progress block above its Tags: opening it reads the
  session digest once (never polled; each opening reads afresh, nothing kept after it closes) and shows the plan's
  steps, the last tool's summary, the diff stat and background work, each only when present. The meta line carries
  the plan's `n/m` from `SessionEntry.plan`.

## Where each part is recorded

- The wire (step 1): `SessionEntry.live`, `MachineStatus.sg`, `CAPABILITIES.sessionLive`, their rejected alternatives
  and threat model: DESIGN.md, "Tags and session identity", "Live state and the session generation", and the surface
  table above it ("PWA (Work, task details)", "`sessions` op to an app").
- The reversed rejection of a per-pane state on `sessions`: DESIGN.md, "The drain's outside pass", "Soft or draining".
- The screen (step 2 and the rename): what a session that is not a task is, the reads, the join, the row kinds, the
  sections, the order within one, Close on a tasked row, and the `Screen` key, `"work"` from 2026-12-02 until the Work toggle made the screen a sidebar (2026-12-16, DESIGN.md, "The Work toggle"): DESIGN.md, PWA, "The
  Work screen" (the bullet before "The Work screen", which still describes the task rows).
- Account and agent on the cards, and the links' labels (WS10): DESIGN.md, "Tags and session identity", "A session's
  account", and PWA, "Account and agent on every card".
- Progress and the plan count (WS11): DESIGN.md, PWA, "Progress on a row, and its plan count".
- Reply on a task or session row (docs/pwa-reply.md step 3): DESIGN.md, PWA, "Reply on a row".
- The live view from a task or session row (docs/session-view.md V2b): DESIGN.md, PWA, "The live view on a row".
- The drain row's links (WS7), `seance close --wait`'s naming and `list_machines`' `window` and `pane`: DESIGN.md,
  "The drain's outside pass", "Surfaces".
- Close as the graceful despawn: DESIGN.md, Daemon, "Despawn".

## Open questions

None: WS4–WS7 settled the brief's (2026-11-24, the owner taking the recommendations).

## Order

1. Daemon: `SessionEntry.live`, `MachineStatus.sg`, `CAPABILITIES.sessionLive`. Built 2026-11-24.
2. PWA: the join, untasked rows and task rows by `live` (WS4), the reads and `sg` refresh. Built 2026-11-24.
3. PWA: the drain row's links (WS7) and the rename to Work. Built 2026-11-24.
