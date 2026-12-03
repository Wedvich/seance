# What Séance borrows from T3 Code — index

**Status: index of drafts (2026-12-02). Nothing built.** Repeat (docs/triggers.md, Part 1) is the one spec the owner
cleared to build; every other spec waits on its open questions. This file holds the owner's decisions on the T3 Code
comparison and points at the specs. Each spec is the record for its own design.

## The comparison

T3 Code (`pingdotgg/t3code`) replaces the session UI: it drives Claude through the Agent SDK and Codex through
`codex app-server`, and renders every turn itself. Séance spawns the real `claude` in tmux and keeps Remote Control and
the official apps. The overlap is in what sits around a session: what the owner sees, what starts work and what ends
it. The report (2026-12-02, researcher's notes, not kept in the repo) suggested eight borrows. Each spec restates and
checks against T3's docs only the T3 behaviour it uses. The report's code-level claims are second-hand, and it calls
two points unverified: whether `--remote-control` works under T3's launch (most likely not), and whether T3's Codex
threads show in the ChatGPT app.

## Decided by the owner (2026-12-02)

- **Specs first.** Each borrow gets a spec (a `docs/*.md` with owner questions) before any code, and anything on the
  wire is gated on a `CAPABILITIES` flag.
- **The event model comes first.** One agent-neutral model: message, tool start and end, todos, diff, needs-input with
  its reason, turn end. Claude's adapter is the session-events mod; Codex's is its app-server's notifications. The
  progress digest is v1 of a full on-demand session view, not a substitute for one: sealed, streamed only while open,
  stored nowhere. Cards show the account and the agent, and deep links are account-aware.
- **Streaming output and replying from the PWA are back in scope.** Remote Control reaches one account, and the fleet
  runs three. A reply goes through message delivery, never tmux keys, and approvals stay out (DESIGN.md, "Streaming
  output is back in scope" and the Autonomy level's AskUserQuestion bullet).
- **The orchestrator spec is input to docs/orchestrator.md's Q12–Q18 only.** Milestones 4 and 5 are still not to be
  built.
- **Repeat may be built; hooks are spec only.** A hook needs a plaintext payload at the relay and a new public
  endpoint, and conflicts with orchestrator Q9 and Q14. Repeat's B1–B5 are decided (docs/triggers.md): cancel ends the
  series, a missed slot runs once late, three failures in a row end it, owner surfaces only (MCP addable later by one
  allowlist check), and **one stored form, a subset of RFC 5545's RRULE as JSCalendar JSON**. Unlike cron it has an
  anchor, so every 5 h and every 3 days fit; the pickers, cron and RRULE text are converted to it on the client.
- **At the limit**, snooze-until-reset uses the row's own account's reset, and an unpinned task is offered a pass to a
  successor instead. **Undo** is a delayed send in the PWA, not a server-side revert.
- **Fan-out goes on `queue_batch`**, may mix agents, and ends with an explicit discard of the losers, never an
  implied one.
- **The Cmd+K palette** searches account and agent fields, not message text.
- **A T3 backend is not started** (docs/agents.md, "T3 Code as a backend").

**Kept out**, as the report advised: the Agent SDK for Claude (it forfeits Remote Control and the apps), a central
transcript store or third-party telemetry, T3's Full-access default (Séance's stays `checkpoint`), a vendor relay for
push, and tracking T3's churn.

## The specs

| Report item                            | Spec                         | State                    | Open Qs | Flags it adds                                                       |
| -------------------------------------- | ---------------------------- | ------------------------ | ------- | ------------------------------------------------------------------- |
| 1. Settlement model, Undo; 7. palette  | docs/work-lifecycle.md       | draft                    | 12      | `sessionShelf`, `taskIfState`, `ownerKeepOpen`                      |
| 2. Progress digest: the model          | docs/session-events.md       | draft                    | 5       | `sessionDigest`, `sessionView` (levels 1 and 2)                     |
| 2. Progress digest: v1 digest, v2 view | docs/session-view.md         | draft                    | 8       | `sessionDigest`, `sessionAccount`, `sessionView`, `sessionBackfill` |
| (owner's addition) Reply from the PWA  | docs/pwa-reply.md            | draft                    | 7       | `ownerReply`                                                        |
| 3. Durable orchestrator                | docs/durable-orchestrator.md | input to Q12–Q18 only    | 9       | `gates` (a proposal)                                                |
| 4. Recurring and webhook triggers      | docs/triggers.md             | repeat: build; hooks: no | 0 block | `repeat`; `hooks` (not to be built)                                 |
| 5. Fan-out across models               | docs/variants.md             | draft                    | 11      | `variants`, `continueVariant` (if its Q3 is taken)                  |
| 6. PR-watch stop rules                 | docs/watch-comments.md       | draft                    | 6       | `watchComments`                                                     |
| 8. T3 backend adapter                  | docs/agents.md               | not started              | —       | —                                                                   |

Repeat's remaining questions (N1–N3) and hooks' (H1–H3) block nothing.

## Seams

- **Events → view → reply.** docs/session-events.md is the model; docs/session-view.md reads it (the digest, then the
  live view); docs/pwa-reply.md's composer sits in the view's footer (session-view D7). The reply's confirmation is the
  model's `message` event, so the PWA keeps no echo.
- **The Work screen.** docs/work-lifecycle.md owns a row's states and sections; docs/session-view.md adds the account,
  agent and digest to the row; docs/watch-comments.md's watch holds would feed an "idle but waiting" line
  (work-lifecycle Q4); docs/variants.md's discarded members land as ordinary finished tasks.
- **Starting work.** docs/triggers.md's `repeat` can carry the orchestrator's round in place of a self-requeue
  (durable-orchestrator, PR 4 of its build table). No round is ever started by a hook.
- **Diffs.** One daemon-side diffstat (session-view D2.3) serves the digest and the variant compare. A finished
  variant keeps its own record field, since a digest dies with its session.

## Gaps

- **Resume at reset** (prompt a session again once its account's limit lifts, as T3 offers): no spec owns it.
  docs/work-lifecycle.md §4.4 has the reset time and the row; a repeat mints a new task and cannot wake one. At
  `auto` the leader already passes on quota (`trigger: "quota"`).
