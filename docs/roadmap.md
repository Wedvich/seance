# Roadmap: the 2026-12 specs — index

**Status: index of drafts (2026-12-02).** Repeat (docs/triggers.md, Part 1) is the one spec the owner cleared to
build; both its steps are built (2026-12-07): the record, the leader and the CLI (#651), then the PWA (#654). The owner decided
docs/watch-comments.md on 2026-12-10 (its recommendations all taken); its leader and daemon halves are built, and
its PR-shipping-skill change outside this repo is applied. Every other spec waits on its open questions. This file holds the owner's decisions that span these
specs and points at them. Each spec is the record for its own design.

## Scope

Séance spawns the real `claude` in tmux and keeps Remote Control and the official apps. These specs cover what sits
around a session: what the owner sees, what starts work and what ends it.

## Decided by the owner (2026-12-02)

- **Specs first.** Each area gets a spec (a `docs/*.md` with owner questions) before any code, and anything on the
  wire is gated on a `CAPABILITIES` flag.
- **The event model comes first.** One agent-neutral model: message, tool start and end, todos, diff, needs-input with
  its reason, turn end. Claude's adapter is the session-events mod; Codex's is its app-server's notifications. The
  progress digest is v1 of a full on-demand session view, not a substitute for one: sealed, streamed only while open,
  stored nowhere. Cards show the account and the agent, and deep links are account-aware.
- **Streaming output and replying from the PWA are back in scope.** Remote Control reaches one account, and the fleet
  runs three. A reply goes through message delivery, never tmux keys, and never answers a dialog (DESIGN.md, "Streaming
  output is back in scope" and the Autonomy level's AskUserQuestion bullet). **Amended 2026-12-08:** a reply carries
  the user's full authority, approvals included, the forged-approval risk accepted (docs/pwa-reply.md, Q1).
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
- **A third-party orchestrator as a backend is not started** (docs/agents.md, "Another orchestrator as a backend").

## Decided by the owner (2026-12-16)

- **The session view's and session events' open questions are all decided** (docs/session-view.md and
  docs/session-events.md, "Open questions"): no tool output in v2 (maybe later); v3 backfills both agents; the leases
  and caps as written; Claude's answer arrives at turn end, without asking upstream; no reasoning; a session is told
  its viewer count; a `seq` gap shows "events skipped" and carries on. V2 (live view) may be built.

**Kept out:** the Agent SDK for Claude (it forfeits Remote Control and the apps), a central transcript store or
third-party telemetry, a Full-access default (Séance's stays `checkpoint`), and a vendor relay for push.

## The specs

| Area                                  | Spec                         | State                    | Open Qs | Flags it adds                                                       |
| ------------------------------------- | ---------------------------- | ------------------------ | ------- | ------------------------------------------------------------------- |
| Work lifecycle, Undo, Cmd+K palette   | docs/work-lifecycle.md       | draft                    | 12      | `sessionShelf`, `taskIfState`, `ownerKeepOpen`                      |
| Session events: the model             | docs/session-events.md       | E1–E5 built; decided     | 0       | `sessionDigest`, `sessionView` (levels 1 and 2)                     |
| Session view: v1 digest, v2 live view | docs/session-view.md         | V1, V2 built; decided    | 0       | `sessionDigest`, `sessionAccount`, `sessionView`, `sessionBackfill` |
| Reply from the PWA                    | docs/pwa-reply.md            | built                    | 0       | `ownerReply`                                                        |
| Durable orchestrator                  | docs/durable-orchestrator.md | input to Q12–Q18 only    | 9       | `gates` (a proposal)                                                |
| Overlapping work and conflicts        | docs/overlap.md              | draft                    | 8       | `footprints` (a proposal)                                           |
| Repeat and hooks                      | docs/triggers.md             | repeat: built; hooks: no | 0 block | `repeat` (built); `hooks` (not to be built)                         |
| Fan-out across models                 | docs/variants.md             | draft                    | 11      | `variants`, `continueVariant` (if its Q3 is taken)                  |
| PR-watch stop rules                   | docs/watch-comments.md       | built (outside repo too) | 0       | `watchComments`                                                     |
| Another orchestrator as a backend     | docs/agents.md               | not started              | —       | —                                                                   |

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

- **Resume at reset** (prompt a session again once its account's limit lifts): no spec owns it.
  docs/work-lifecycle.md §4.4 has the reset time and the row; a repeat mints a new task and cannot wake one. At
  `auto` the leader already passes on quota (`trigger: "quota"`).
