# Session events — an agent-neutral model

**Status: draft 2026-12-02; E1 and E2 built 2026-12-07 (Claude level 1, DESIGN.md "Session events", "The session
digest"); E3 built 2026-12-08 (Codex level 1, DESIGN.md "Codex session events"); E4 and E5 built 2026-12-16 (level 2 for Claude and Codex, DESIGN.md "Session events", "The live view").** This spec covers one event model for what a session does, and the two
adapters that feed it: Claude Code's session-events mod, and Codex's app-server notifications. Its first reader is
docs/session-view.md: the progress digest (v1) and the full on-demand session view. The owner asked for the model
before the view on 2026-12-02. This file is the working record until the code
lands; each part folds into DESIGN.md ("Session events", "Codex session events") as it is built.

## Why one model

Today a session's events reach the daemon by two paths with one shape: a state (`busy`, `idle`, `needs-input`,
`ended`) plus a few claims.

- **Claude Code.** The `claude-mods/session-events` mod watches engine events (`turn.start`, `turn.complete`,
  `tool.check`, `tool.call`, `session.end`). It reports through the `session-event` frame, adding `reason`, `tool`,
  `turnEnded`, `asks`, `prUrl` and `agent`. Settings hooks add the `Stop` note (`background`, `stopError`). See DESIGN.md,
  "Session events".
- **Codex.** `codexSignals` maps its own app-server's notifications onto the same states and enters the same
  `ingest`. See DESIGN.md, "Codex session events".

Everything downstream reads only that state, including the scheduler, alerts, the Work screen and the custodian.
Neither reader branches on the agent. A view needs more: messages, each tool call, the plan, a diff. Today
both adapters drop all of that ("Anything else … is nothing"). Without a model, each new field would be added
twice, once per adapter, and every reader would learn both shapes. With one model, each adapter maps onto it once
and every reader reads one shape. A third agent (docs/agents.md) is then one more adapter.

## SE1. The model

An event is `{ seq, at, kind, …fields }`. `seq` rises by one per session per daemon process, so a reader detects
a gap. `at` is the daemon's clock at ingest. The kinds:

| Kind         | Fields                                                                                                                  | Level |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- | ----- |
| `state`      | `state` (`busy`, `idle`, `needs-input`, `ended`), `reason?` (`question`, `permission`, `elicitation`), `tool?`, `asks?` | 0     |
| `turn-start` | `turn` (an opaque id, at most 128 of `[\w.:-]`)                                                                         | 0     |
| `turn-end`   | `turn`, `status` (`completed`, `interrupted`, `failed`), `background?`, `stopError?`                                    | 0     |
| `plan`       | `steps: [{ text, status }]`, status `pending`, `active` or `done`; the whole list each time                             | 1     |
| `tool`       | `id`, `name`, `class`, `summary?`, `status` (`running`, `ok`, `error`, `denied`)                                        | 1, 2  |
| `message`    | `role` (`user`, `assistant`), `text`, `turn`, `part` (`delta` or `final`)                                               | 2     |
| `diff`       | `files`, `insertions`, `deletions`, `ahead`, `dirty`                                                                    | 1     |

- **`turn-start` and `turn-end` add no traffic.** The daemon derives them from today's level-0 frames: a `busy`
  after an `idle` starts a turn, and an `idle` with `turnEnded` (with the `Stop` note joined) ends it. The turn id
  comes from Codex's `turn/started`, or from the mod's `turnId` once E2 adds it to the state frame.
- **`state` is today's frame, unchanged.** `needs-input` keeps the reasons and the single-tool rule it has now
  (`NEEDS_INPUT_REASONS`, mod 0.5.0), and an `idle` that ends a turn keeps `asks`, set when the turn's answer asks
  the person something in prose (mod 0.7.0; DESIGN.md, "A turn that ends asking"). Level 0 is everything the scheduler reads, and it travels exactly as it does
  today. This spec moves no part of it.
- **`tool.class`** is one of `shell`, `edit`, `read`, `search`, `web`, `agent`, `mcp`, `other`, so a reader draws
  a tool row without knowing either agent's names. `name` is the agent's own name (`Bash`, `commandExecution`).
  `summary` is the fixed grammar in docs/session-view.md D2.2, and is never a raw input.
- **`diff` comes from git, not from an adapter.** The daemon reads it in the worktree, the same way for both
  agents (docs/session-view.md D2.3). The model's slot is there so the view gets it on the same stream.
- **Left out on purpose: reasoning.** Claude's thinking and Codex's `item/reasoning/*` are not modelled (open
  question 3).
- **Levels decide when an event travels.** Level 0 always does, as today. Level 1 (the digest) always travels too,
  but coalesced, and the daemon keeps only the latest of each kind. Level 2 travels **only while a view is open**
  (SE3), and nobody keeps it.

## SE2. The adapters

| Model                   | Claude Code (session-events mod, engine events)                                                                                  | Codex (app-server notifications, 0.172.0 schema)                                                                                                                                                                                                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `state`                 | built (DESIGN.md, "Session events")                                                                                              | built (`thread/status/changed`, `codexSignals`)                                                                                                                                                                                                                                                                    |
| `needs-input` `reason`  | `tool.check` ask/person (`permission`), `AskUserQuestion` (`question`), `Elicitation` settings hook                              | `waitingOnApproval` (`permission`), `waitingOnUserInput` (`question`)                                                                                                                                                                                                                                              |
| `idle` `asks`           | the mod classifies `turn.complete`'s answer on Haiku (DESIGN.md, "A turn that ends asking")                                      | none yet: a classifier would run in the daemon (docs/codex.md)                                                                                                                                                                                                                                                     |
| `turn-start`            | `turn.start` (`turnId`), main loop only                                                                                          | `turn/started`                                                                                                                                                                                                                                                                                                     |
| `turn-end`              | `turn.complete`. `status` is `completed`. `interrupted`/`failed` are read from `StopFailure`'s note where present                | `turn/completed`, with its own status                                                                                                                                                                                                                                                                              |
| `plan`                  | `tool.call` of `TaskCreate`/`TaskUpdate`/`TaskList` from any loop; `TodoWrite` (older models) from the main loop alone (built)   | `turn/plan/updated` (`plan: [{step, status}]`, `inProgress` becomes `active`, `completed` `done`) (built)                                                                                                                                                                                                          |
| `tool`                  | `tool.call`: `running` before `next`, settled after it. Classed by name                                                          | `item/started` (`running`) and `item/completed` (`failed`/`interrupted` `error`, `declined` `denied`, else `ok`) of `commandExecution`, `fileChange`, `mcpToolCall`, `dynamicToolCall`, `webSearch`, `collabAgentToolCall`, `imageView`. Named by item type; a late completion never covers a running item (built) |
| `message` `user`        | `turn.start`'s prompt text (the turn's typed prompt; empty on a continuation)                                                    | `item/completed` with a `userMessage` item                                                                                                                                                                                                                                                                         |
| `message` `assistant`   | `turn.complete`'s `text` (the turn's answer, `final`). Interim text from `turn.step`'s streamed chunks is **unverified** (below) | `item/agentMessage/delta` (`delta`), then `item/completed` with an `agentMessage` item (`final`)                                                                                                                                                                                                                   |
| `turn-end` `background` | the `Stop` settings hook's note (built)                                                                                          | none: Codex reports no background work; absent                                                                                                                                                                                                                                                                     |
| `ended`                 | `session.end` (not `clear`/`resume`)                                                                                             | `thread/closed`                                                                                                                                                                                                                                                                                                    |

**What was checked.**

- _Claude Code 2.1.334._ `turn.complete` carries `text` (the answer), `turn.start` carries `turnId`, and
  `turn.step` wraps each model request and its streamed chunks. That much is read from the shipped engine's
  event table. Whether a plain mod may observe `turn.step` is **unverified**: it is listed beside `process.spawn`
  in a separate engine set (`Ols`), which may mean it is privileged. The Claude plan tools are off by default in
  interactive sessions on current models (docs/session-view.md, "What `claude` exposes").
- _The E2 spike, 2026-12-07 (Claude Code 2.1.337's tool types)._ `TaskCreate`'s result is `{ task: { id, subject } }`;
  `TaskUpdate`'s is `{ success, taskId, updatedFields, statusChange? }`, its input carrying `status` (`deleted`
  removes the task) and `subject`; `TaskList`'s is `{ tasks: [{ id, subject, status, … }] }`, the whole list;
  `TodoWrite`'s is `{ oldTodos, newTodos: [{ content, status }] }`. The Task tools share one list across the main
  loop and its subagents, so the mod tracks them from any loop; a subagent's `TodoWrite` list is its own, so only
  the main loop's counts. `turnId` stays out of level 1: no digest needs it, and E4 takes it with level 2.
- _Codex 0.172.0._ Every Codex row was read from `codex app-server generate-json-schema`: the `ThreadItem`
  variants and the notification names.
- _E3, 2026-12-08 (Codex 0.171.0's schema)._ `TurnPlanUpdatedNotification` is `{ threadId, turnId, explanation?,
  plan: [{ step, status }] }`, status `pending`, `inProgress` or `completed`. `item/started` and `item/completed` carry
  `{ threadId, turnId, item }`; the item statuses are `inProgress`, `completed`, `failed` and `declined` (a command,
  a file change), `failed` with no `declined` (MCP, dynamic), `interrupted` too (collab), and none at all
  (`webSearch`, `imageView`). A file change's `changes` are `[{ path, kind, diff }]`; a collab call's `tool` is a
  constant enum (`spawnAgent`, `wait`, …). A first turn's plan and items can arrive before the thread is attached, so
  the registry holds them as it holds the first states (DESIGN.md, "Codex session events", "Order").

**Claude interim text.** If `turn.step` is not open to a mod, a Claude turn's assistant text arrives once, at the
turn's end, while its tool rows stream. This is weaker than Codex, but it is honest, and the view says so: a
turn in progress shows "answer at turn end". The build spike settles it (build step E4).

## SE3. Transport and cost

**Codex** needs no new channel. The daemon already holds the connection and receives every notification (the
`codex/sessions.ts` registry). It maps level 1 always. It maps level 2 only while a view of that pane is open, and
drops level 2 otherwise. This is bound by construction, as the states are today.

**Claude, levels 0 and 1.** These use today's path: `bun …/main.ts session-event`, one Bun start per send (11 ms
on macOS, DESIGN.md "Session events"). Level 1 is coalesced in the mod. It keeps one in flight and a trailing
slot, sends at most one frame per 10 s (`SESSION_DIGEST_MIN_INTERVAL_MS`), and rides along on a state report that is due
anyway. Even a busy session adds at most six Bun starts a minute.

**Claude, level 2** needs two things: the mod has to learn that a view is open, and it needs a cheaper way to
send.

- _Learning._ The session-events mod gains a long-lived child, `seance session-feed`, the same pattern as the
  inbox mod's `seance inbox` (`claude-mods/inbox/hooks/register.ts`, `runChild`: one child per registration,
  backoff, killed on a final `session.end`). The daemon binds the child by peer pid on its first frame. Its stdout
  carries one line kind, `{"viewers": n}`, sent on bind and whenever the pane's open-view count changes. The
  child is silent otherwise: its stdout is a data channel (CLAUDE.md, "Some stdouts are data channels").
- _Sending._ While `viewers > 0`, the mod batches level-2 events every 500 ms into one `session-event` frame
  carrying `events: [...]`. If `$.process.spawn` exposes a writable stdin, the child carries them instead, with no
  Bun start per batch. _The E4 spike (2026-12-16, engine 2.1.348) found it does not: a spawned child is read, never
  written, and no `turn.step` hook exists, so the frame path is built and the answer arrives at the turn's end._ Either way, a session nobody watches costs nothing beyond level 1.
- When `viewers` drops to 0, the mod discards anything not yet sent. Nothing is held for a later viewer.

**Caps.** A `message` text is at most 4 KiB per event; a longer `final` is cut, the cut marked, with the full
answer in claude.ai/code. Deltas are re-batched to at most 4 KiB. A batch is at most 32 KiB and 64 events. The
daemon accepts at most 4 batches a second per session and drops the rest with a `gap` marker (`seq` jumps), and
the view shows "events skipped". Plan: 24 steps of 120 bytes. Tool `summary`: 96 bytes.

## SE4. Text

`message.text`, plan step text, tool summaries and paths are prompt-derived. They follow the "Text never reaches
a log" rule:

- sealed on every relay leg;
- held only in memory: the latest level-1 reading in the process entry, level 2 not at all past the view's
  frame;
- never logged, audited, persisted, put in argv, `MachineStatus`, a store record, a push, the archive, a
  scheduler-sealed reply, MCP or a custodian round;
- scrubbed by `displayLine` except `message.text`, which keeps line breaks. For that text, the scrub drops
  C0/C1 controls other than `\n` and `\t`, bidi overrides and lone surrogates. The PWA renders it as text, never
  HTML or markdown (docs/session-view.md D5).

## SE5. Wire

- **`session-event` frame**: gains `sessionDigest: { plan?, tool? }` (level 1, a whole snapshot each time) and `events: Event[]` (level 2). Either
  may come alone. The `seance session-event` CLI path carries both (unlike `self`, which docs/doing.md reserves for
  MCP). Both are **bound by peer pid only**, as docs/doing.md's `self` is. On a platform that names no peer, or for a null
  pid, they are dropped while a `state` beside them keeps its fallback. They are kept against the innermost
  `claude` on the peer's chain (`claudeProcessOf`) and parsed into fresh values (`parseSessionDigestClaim`,
  `parseSessionEvents`). A daemon that predates them ignores the unknown fields.
- **New frame kind `session-feed`**: the child's bind. It is bound by peer pid, refused `unbound` like `inbox`,
  and its only act is to receive `viewers` counts. One per pane, closed when the pane's task or process changes.
- **`CAPABILITIES.sessionDigest`** (level 1, read through docs/session-view.md's `session-digest` op) and
  **`CAPABILITIES.sessionView`** (level 2 and the view stream). The mod needs no gate. It sends `sessionDigest` freely
  (an older daemon ignores it), and sends `events` only after a daemon told it `viewers > 0`, which only a daemon
  with `sessionView` does.

## SE6. Threat model

Recorded in DESIGN.md, Threat model, and `.claude/rules/local-socket.md` in the same change.

- **New claims (`sessionDigest`, `events`) and a new frame kind (`session-feed`) on the local socket.** All are
  display-only: they bind, route, move, settle and alert nothing. No scheduler, custodian, drain or alert reads
  them. A same-uid process can forge a pane's events, as it can the pane's state today. It deceives only a
  viewer, who sees them labelled as the session's own report.
- **`session-feed` hands a number out**, never text. It tells a session whether it is being watched, which a
  session could not learn before. Accepted: it changes only what the mod sends, and a session that behaves
  differently when watched is visible either way in claude.ai/code. Open question 4.
- **Raw tool input never leaves the `claude` process tree.** The mod extracts `summary` itself.

## Rejected

- **The Agent SDK as the Claude adapter.** This is ruled out: Claude stays the real `claude
  --remote-control` in tmux.
- **Tailing the transcript JSONL** as the Claude adapter. That format is undocumented and changes, it would put
  the whole transcript in the daemon's hands, and the mod already sees each event as it happens.
- **A level-2 stream that is always on**, buffered in the daemon for a later viewer. That is a history, and the
  owner ruled one out. It would also cost every session, watched or not.
- **Per-agent shapes on the wire**, mapped in the PWA. Every reader would have to learn both agents.

## Build plan

- **E1. Shared** (built 2026-12-07). The event types, `parseSessionEvents`, `parseSessionDigestClaim`, the caps and the classes. No wire
  yet.
- **E2. Claude level 1** (built 2026-12-07; `CAPABILITIES.sessionDigest`, with docs/session-view.md V1). Start with a spike: the
  `TaskCreate`/`TaskList` result shapes. Then the mod's plan tracker, the tool summary and the 10 s coalescing, and
  the daemon's ingest and retention.
- **E3. Codex level 1** (built 2026-12-08; DESIGN.md "Codex session events", "The session digest, from Codex").
  `turn/plan/updated` and the tool items in `codex/events.ts`, held and coalesced in `codex/sessions.ts` as the mod
  does (the whole snapshot on every state report, a digest-only one at most every 10 s), into the same retention.
- **E4. Claude level 2** (built 2026-12-16; `CAPABILITIES.sessionView`, with V2a; DESIGN.md "The live view"). Start with a spike: can a mod observe `turn.step`,
  and does `$.process.spawn` take stdin writes? Then `seance session-feed`, the `viewers` line and batching.
- **E5. Codex level 2** (built 2026-12-16, `codexViewEvents`). Messages and tool items, mapped only while a view is open.

## Open questions

1. **Claude's plan tools on tasked spawns** (`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` in the spawn's environment)?
   Without it, the `plan` kind is empty for nearly every Claude session. _Decided 2026-12-07 by the owner:_ on for every Claude
   session through Claude settings `env`, set outside Séance; Séance sets nothing, and README's setup says the
   digest shows no plan without it (docs/session-view.md, open question 1)._
2. **Claude interim text, if `turn.step` is closed to mods**: accept "answer at turn end", or ask upstream for a
   mod-visible message event? _Decided 2026-12-16 by the owner:_ accept "answer at turn end", and do not ask
   upstream. The live stream never tails the transcript (v3's backfill on open is docs/session-view.md's question 5)._
3. **Reasoning in the model?** Codex streams reasoning summaries, but Claude's thinking is not in any event a mod
   sees. _Decided 2026-12-16 by the owner:_ no. It would be the one asymmetric field, and it is the transcript's job._
4. **Should a session be told it is watched** (`session-feed`'s count)? It is the cheapest way to make level 2
   cost nothing when unwatched. _Decided 2026-12-16 by the owner:_ yes, the mod's child receives the count._
5. **Which `seq` gap rule?** A view could re-open on a gap to get a fresh snapshot, or show "events skipped" and
   carry on. _Decided 2026-12-16 by the owner:_ show it and carry on. A re-open costs a snapshot read for no gain._
