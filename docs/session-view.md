# The session view — spec

**Status: draft 2026-12-02; V1a built 2026-12-07 (the session digest's daemon side, DESIGN.md "Session events",
"The session digest"); V1b (D6: account and agent on every card, account-aware links) built 2026-12-07; V1c (the Progress block
and `n/m`, DESIGN.md PWA "Progress on a row, and its plan count") built 2026-12-08; V2a built 2026-12-16 (the leases and the stream, DESIGN.md "Session events", "The live view"); V2b built 2026-12-16 (the panel, DESIGN.md PWA "The live view on a row").** This spec covers an on-demand view of one session in the PWA, built on
docs/session-events.md's event model. The target is the full view. The progress digest is its first step (v1).
It follows the owner's steering of 2026-12-02. This file is the working record until the code lands; each part folds into DESIGN.md as it is built.

**Vocabulary.** "Progress" is taken: `TaskProgress` is the scheduler's branch facts (`shared/src/types.ts`).
"Task" is Séance's scheduler task, so Claude's own `TaskCreate` list is **the plan**, never "tasks" or "todos".
"Settle" is not used. "Digest" means a hash in `identity.ts`/`amend.ts`; here it names only the v1 reading and
its op (open question 8). "Agent" is Claude Code or Codex (TAXONOMY.md; `agent.kind`, `AgentLoginKind` in code), never a subagent.

## The problem

The Work screen shows a row's state (busy, idle, needs you), its PR chip and its age. To learn what a session is
doing, the person opens its agent's app. With three Claude accounts that often fails: a `claude.ai/code` link
opened in an app signed into another account does not reach the session (the owner's finding). Codex has no
per-session link at all (D6). So the PWA, which reaches every session through the PSK whatever account runs it,
needs a view of its own. It must keep Séance's constraints:

- no central transcript store, and no third-party telemetry;
- the relay stays blind;
- Claude stays the real `claude --remote-control`.

The view shows shell commands, edits, searches and tool calls as expandable rows, the diff and the plan,
rendered from events streamed only while it is open.

## What Séance has

| Field                 | Today                                                                                      | Gap                                 |
| --------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------- |
| Waiting on you        | `SessionEntry.live` with `reason` (DESIGN.md, "Live state and the session generation")     | none                                |
| Background work       | the `Stop` note; on `IdleTaskRef` for tasks only (DESIGN.md, "Settings hooks")             | untasked sessions                   |
| PR, checks            | `Task.pr`, read by the leader (DESIGN.md, "PR status")                                     | none for tasks                      |
| Pushed, merged        | `TaskProgress`, to the scheduler only (DESIGN.md, "Branch state")                          | the app never sees it; no diff stat |
| Declared line         | `self.doing` (docs/doing.md; vocabulary built, `shared/src/tags.ts:116`; setter not built) | docs/doing.md PR 1                  |
| Plan, tools, messages | nothing: both adapters drop them                                                           | docs/session-events.md              |
| Agent on the card     | agent badge for Codex tasks (docs/codex.md item 8); untasked sessions since V1b            | none                                |
| Account on the card   | a placed task's meta line; untasked sessions' since V1b (`SessionEntry.accountId`)         | none                                |

**What `claude` exposes (checked, Claude Code 2.1.334).** The plan tools are `TaskCreate`, `TaskUpdate`,
`TaskList` and `TaskGet`; `TodoWrite` is legacy. They are enabled when `CLAUDE_CODE_ENABLE_TASKS !== false` and
any one of these holds: print/SDK mode, a host opt-in, an older model on a fixed list, or
`CLAUDE_CODE_ENABLE_TODO_TOOLS=1`. **An interactive session on a current model has none.** This session (Opus
5.5, spawned by Séance) has neither `TaskCreate` nor `TodoWrite`. The owner turns them on for every Claude session
through Claude settings `env` `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, outside Séance (open question 1).

## The target: the full view

One panel per session, opened from its Work row:

- **Header**: agent, account (D6), machine, live state, the plan's counts, and the PR chip. It also carries
  the pane id plus the task id, or the verified `agent.session`, so the composer addresses a reply without a
  second read (agreed with docs/pwa-reply.md).
- **Timeline**: turns. Each turn holds its user message, tool rows (`class` icon, `summary`, status, duration;
  no output), plan changes, needs-input markers with their reason, and the assistant's answer.
- **Side facts**: the plan as a checklist, the diff stat, background work, `self.doing`, and the account-aware
  link.
- **Footer**: the reply composer, which is docs/pwa-reply.md's (D7).

**Its rules (the owner's):**

- **Sealed.** Every frame is PSK-sealed, and the relay sees ciphertext of a size.
- **Streamed only while open.** The daemon streams level 2 events for a pane only while some app holds an open
  lease on it (D4).
- **Stores nothing.** There is no relay store, no history and no daemon buffer. Closing the panel drops
  everything. Opening it again starts from the v1 snapshot, plus whatever the agent's own local history gives
  (D5, open question 5).
- It is **never a reader of decisions**: no scheduler, custodian, alert or push reads it.

## What each version ships

| Version   | Ships                                                                                                                                                  | Gate                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| **v1**    | The digest: snapshot read on open (plan, last tool, diff stat, background). The row's `n/m`. Account and agent on every card, account-aware links (D6) | `CAPABILITIES.sessionDigest`, `CAPABILITIES.sessionAccount` |
| **v2**    | The live timeline: level 2 streamed while open, from the moment of opening                                                                             | `CAPABILITIES.sessionView`                                  |
| **v3**    | Backfill on open from the agent's own local history (open question 5)                                                                                  | `CAPABILITIES.sessionBackfill`                              |
| (sibling) | The composer in the footer                                                                                                                             | docs/pwa-reply.md's `CAPABILITIES.ownerReply`               |

v1 shows where a session is. The full view shows how it got there, while someone watches. Neither replaces
claude.ai/code where that link reaches the session.

## V1: the digest

### D1. Held by the daemon, read on demand

The latest level-1 reading lives only in the daemon's memory. It is kept in the process entry
`daemon/src/conversations.ts` keeps per bound `claude` (or Codex server) process, the same entry docs/doing.md D1.3
puts `self.doing` in. It shares that entry's clearing rule: the process gone, the pane gone, `ended`, a different
task, or a daemon restart. An app reads it with `session-digest { pane }` when a row's details open. Nothing
pulls it otherwise, and it is never pushed.

```ts
interface SessionDigest {
  readonly at: number;
  readonly agent: "claude" | "codex";
  readonly plan?: {
    readonly steps: readonly PlanStep[];
    readonly more?: number;
    readonly moreOpen?: number;
    readonly at: number;
  };
  readonly tool?: {
    readonly name: string;
    readonly class: ToolClass;
    readonly summary?: string;
    readonly status: ToolStatus;
    readonly at: number;
  };
  readonly git?: {
    readonly files: number;
    readonly insertions: number;
    readonly deletions: number;
    readonly ahead: number;
    readonly dirty: number;
    readonly at: number;
  };
  readonly background?: BackgroundWork;
}
```

`live`, `self.doing` and the PR are not restated: the row already holds them. **The list carries numbers only:**
`SessionEntry.plan?: [done, total]`, and a change in either count bumps `MachineStatus.sg`. No step text, tool name
or path is ever on `sessions`.

### D2. Collection and cost

**D2.1 The plan** is docs/session-events.md's `plan` kind. Claude's comes from the mod's `tool.call` on the plan
tools, Codex's from `turn/plan/updated`. Neither costs an extra process. A Claude session without plan tools
has no plan, and `self.doing` stands in (open question 1, decided: the owner sets the env, Séance nothing).

**D2.2 The last tool's summary** never carries a raw input:

- **Bash**: the call's own `description`, else a fixed-grammar extract. The command is split on `&&`, `||`, `;`
  and `|` into at most three segments. Each segment drops leading `NAME=value` and the wrappers `env`, `sudo`,
  `timeout N` and `nice`, and keeps the program's basename. One or two following words are kept only when the
  program is a known subcommand tool (`git`, `gh`, `bun`, `pnpm`, `npm`, `cargo`, `go`, `docker`, `kubectl`, `az`,
  `make`, `seance`) and the word matches `[a-z][a-z0-9:_-]{0,23}`. So `gh pr checks 512 --watch` becomes
  `gh pr checks`, and `curl -H "Authorization: …"` becomes `curl`.
- **Edit, Write, Read**: the path relative to the cwd.
- **Agent**: the subagent type.
- **Grep, Glob, web tools and MCP tools**: the name alone.
- **Codex**: a `commandExecution` gets the same grammar, and a `fileChange` its first path.

The extract runs in the mod, so the raw command stays in the `claude` process tree. Level 1 is coalesced to one
frame per 10 s (docs/session-events.md SE3).

**D2.3 The diff stat** is read only on a `session-digest` read or an open view, never on a timer. It is cached per
worktree for 15 s. A worktree whose config `repoConfigRefusal` refuses gets no git run and no stat: a `filter.*`
clean or process driver runs on `diff HEAD`, and neither `hardenedGit` nor `--no-textconv` turns it off. Otherwise
each read is four runs through `hardenedGit` with `--no-ext-diff --no-textconv`, because a worktree's config and
`.gitattributes` are session-writable and a driver is a command:

- `diff --shortstat <base>...HEAD`;
- `rev-list --count <base>..HEAD`;
- `diff --shortstat HEAD`;
- `ls-files --others --exclude-standard -z`, its names counted into `dirty` beside the changed files, never read.

Each run has a 5 s timeout, and a failure omits `git`. The base is the launch's base from the ledger (for a
stacked task, the start commit the ledger noted, `stackedOn`, on the parent's branch), else `origin/<default>`. An untasked session uses `origin/HEAD`. The reply
carries numbers only. The branch-state pass is untouched.

**D2.4 Background** is the daemon's held `Stop` note, copied into the reply.

**D2.5 PR and checks** are not collected. A daemon reads a forge only for reap (`.claude/rules/github.md`), and the
leader already reads every task's PR. The panel shows `Task.pr`.

### D3. Caps

- The plan holds 24 steps of 120 bytes each.
- A tool name is at most 64 bytes, a summary 96 and a path 120.
- `displayLine` is applied throughout, and every cut falls on a code point.
- The reply is at most 8 KiB. Past that, done steps are cut first and counted in `more`, then open steps from the
  end, counted in `moreOpen`.

## V2: the live view

### D4. Opening, the lease and the stream

- **`session-view { pane, op: "open" | "renew" | "close", lease }`**: an app-only op (sealed `from: "app"`). A
  scheduler-sealed one is refused `forbidden`. It is not on `LOCAL_OPS`, `BROKER_OPS` or MCP. `open` answers the
  v1 snapshot plus the current `seq`. `lease` is a random id the app picks; it names this opening in every frame.
- **The lease lasts 60 s.** The app renews it every 20 s while the panel is open and the page is visible, and
  closes it on hide. A phone that sleeps or drops off lets it lapse, and the stream stops by itself. Each daemon
  allows at most 4 open leases per pane and 16 in total.
- **Frames.** The daemon sends `session-view-event { lease, pane, events }`, sealed `to: "app"`, batched every
  500 ms. While a pane has any lease open, it tells that pane's adapter `viewers > 0`. For Claude that goes over
  `session-feed`; for Codex it is in-process (docs/session-events.md SE3).
- **Broadcast.** An app-bound envelope reaches every open app socket (DESIGN.md, "App-bound envelopes broadcast
  to every open app socket"). Every app already holds the PSK, so this exposes nothing new. A tab that did not
  open the lease drops the frame. The cost is bandwidth times the number of app sockets, which the caps bound: at
  most 32 KiB per batch and 2 batches a second per lease, with the rest dropped as a `seq` gap.
- **Nothing kept.** The daemon forwards and forgets. The PWA holds the timeline in component state only, never
  in `localStorage` or IndexedDB, and drops it on close.

### D5. Rendering

- Text is rendered as text (Preact escapes it), never markdown or HTML: a model's answer could carry a link or
  markup aimed at the viewer. Line breaks are kept, and long answers fold.
- Each tool row shows `class`, `summary`, status and duration, and never output.
- A `seq` gap shows "events skipped".
- A Claude turn whose interim text no mod event carries shows "answer at turn end" (docs/session-events.md SE2).
- A needs-input marker names its reason. Answering is the agent app's job, or the composer's for messages. The
  view never answers approvals.

## D6. Cards: account, agent and account-aware links (v1)

**Every Work row and view header shows the agent and the account.**

- **Agent**: from `agent.kind` (any session) or `Task.spec.agent`, shown as the agent's logo before the account, the
  existing mark of a running task's meta line (docs/work.md WS8): Codex's or Claude's.
- **Account, tasked**: `Task.assignment.exclave` resolved against that machine's `ExclaveInfo` (a Codex task: the
  machine's Codex login), as the card's meta line already does.
- **Account, untasked**: new `SessionEntry.accountId`, the account itself, not the exclave. The daemon resolves it:
  `exclaveOf(path)`, the rule spawns and the clone scan use (`daemon/src/exclaves.ts`), then that exclave's
  `ExclaveInfo.accountId`. The rule is by folder, so a hand-started `claude` that overrides `CLAUDE_CONFIG_DIR` would
  be mislabelled. The card therefore says "by folder" for untasked Claude sessions ("Thad · seance · Claude One, by
  folder"). Accepted, since the daemon cannot read another process's environment on macOS. Only for a session whose
  `agent.kind` is known: a Codex pane of ours before its first event has none yet, and by folder would read as Claude.
  The PWA reads it only from a machine advertising `sessionAccount`, and only an id that machine's own sealed blob
  lists in the source the entry's `agent.kind` names (an exclave for Claude, that agent's login otherwise); otherwise
  the card names no account.
- **Codex**: the machine's one Codex login (`AgentLogin.accountId`, sent the same way), never by folder.
- **Labels**: an untasked card and every link name the account the way the app names it everywhere
  (`accountDisplayName`: the alias, else the email, else a short id). A Codex task's link names none: a claude.ai link
  reaches no Codex account.

**What a link can do:**

| Agent  | Signed into the session's account                                                                                                                             | Signed into another account                 | Not signed in / no app         |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------ |
| Claude | `claude.ai/code/<agent.remote>` reaches the session (Remote Control)                                                                                          | **does not reach it** (the owner's finding) | the sign-in page, then as left |
| Codex  | no per-session URL. ChatGPT's remote control reaches only the machine's slot session, from the phone paired to that login (DESIGN.md, "Codex remote control") | nothing                                     | nothing                        |

- **Séance cannot choose the account a link opens under.** No URL parameter that selects a claude.ai account was
  found; this is **not verified** either way. So the link's label names its account: "Open in Claude ·
  `<account>`" (the menu item and the title link's tooltip), and "Answer in Claude · `<account>`". Where the account
  is unknown the label is the bare verb.
- **The PWA cannot see which account a device's Claude app is signed into**, so it never guesses: there is no
  per-device setting, and every link names its account instead (open question 6, decided 2026-12-07).
- **Codex** shows "In ChatGPT" only on the session holding the slot while `paired` (`AgentLogin.paired`), as a
  marker, not a link. Whether ChatGPT offers a per-session URL is **not verified**.

**When the link cannot reach the session, the card offers what travels through the PSK and works for any
account:**

- the view (v1 snapshot, v2 timeline);
- the reply composer (docs/pwa-reply.md), where the session can take one;
- Close (the graceful despawn, as now);
- the machine and window name, for a terminal.

## D7. The composer seam (docs/pwa-reply.md)

The composer, its op (`owner-reply`, sealed `from: "app"`, sent straight to the machine's daemon, never through
the view's stream), message kinds and `CAPABILITIES.ownerReply` are all docs/pwa-reply.md's (docs/pwa-reply.md).
Approvals are left out. The view gives only:

- a footer slot;
- the header's addressing (pane, plus the task id or the verified `agent.session`);
- `canReply`: the machine advertises `ownerReply`, the pane is live, and either its task is in the machine's
  ledger or its `agent.session` is verified.

A sent reply comes back on the timeline as the next turn's `message` (`role: "user"`), with the daemon's owner
wrapper. The view adds no echo of its own.

## Wire changes

- New op `session-digest { pane }` (v1): app-only, refused when scheduler-sealed. It answers `SessionDigest` or
  `not_found`. Gated by `CAPABILITIES.sessionDigest`.
- `SessionEntry.plan?: [number, number]` (v1). It bumps `sg`. Gated by `sessionDigest`.
- `SessionEntry.accountId?: string` (v1), display-only, on an app's `sessions` only (never
  scheduler-sealed, stripped from MCP `get_sessions`). It moves `sg` with the rest of the app's view. Gated by
  `CAPABILITIES.sessionAccount`, which every daemon of the build advertises. Built 2026-12-07.
- New op `session-view` and app-bound frame `session-view-event` (v2), gated by `CAPABILITIES.sessionView`.
- docs/session-events.md SE5 lists the local-socket side.
- The PWA offers each piece only to a machine advertising its flag. An older daemon answers no op it does not
  know, and the PWA never sends one.

## Threat model

New ops are a threat-model change. They are recorded in DESIGN.md, Threat model, and in
`.claude/rules/local-socket.md` in the same change.

- **`session-digest` and `session-view` hand session text to an app.** These are reads, not acts: they bind,
  route, move, settle and alert nothing. They give an app no more than `agent.remote` gives it, and less, since
  they carry no tool output. Anyone with the PSK can call them, including a session that reads the daemon's
  state. That is the same residual as `sessions`' tags. MCP has no tool for either.
- **The stream reaches every app socket.** All of them hold the PSK. Leases and caps bound the volume.
- **An app's read runs git in a session-writable worktree.** It runs none where `repoConfigRefusal` refuses the
  worktree's config (a filter driver among them). Otherwise it is bounded by `hardenedGit`, no external diff or
  textconv, the 5 s timeout and the 15 s cache.
- **The leases are a new state the app sets**, and they decide only whether events are sent. A hostile app could
  keep every pane streaming, which costs bandwidth within the caps. It acts on nothing.
- **`SessionEntry.accountId`** names an account id the app already sees in every machine's blob. It is a read,
  binds and routes nothing, and MCP's `get_sessions` strips it, so no session learns another's account from it.
- **Secrets.** Commands are reduced to a grammar in the mod. A `message` text or Bash `description` can hold
  anything the model wrote. It gets the "Text never reaches a log" handling (docs/session-events.md SE4) and is
  rendered as text.

## Rejected

- **A relay-store digest or timeline.** Every change would be a fenced write and a push, and it would outlive the
  session: a transcript store in all but name.
- **The leader's memory.** The leader never holds session text (docs/doing.md D1.5a).
- **On `MachineStatus` or every `sessions` reply.** That sends text on every tick whether or not anyone looks.
- **A daemon ring buffer of recent events**, so a viewer sees the last minutes on open. That is history, and the
  owner ruled it out. The agent's own local history (v3) is the backfill, if any.
- **Opening links through a redirect that picks an account.** Séance cannot sign a browser in.
- **Answering approvals in the view.** That is out of scope, per the owner.

## Build plan

1. **V1a, daemon** (built 2026-12-07 with E1 and E2; Codex's source, E3, built 2026-12-08) (`sessionDigest`): ingest and retention, the
   `session-digest` op, the git read, `SessionEntry.plan`, and the DESIGN.md and rules text.
2. **V1b, accounts** (`sessionAccount`): `SessionEntry.accountId`, the cards' agent and account, and the link labels.
   **Built 2026-12-07.** Not built with it: the Codex "In ChatGPT" marker (D6), left for the view's header.
3. **V1c, PWA**: the Progress block in the row details (`<details>`, beside `session-tags` in
   `pwa/src/components/work.tsx`), and the `n/m` count. **Built 2026-12-08.**
4. **V2a, daemon** (`sessionView`, with E4 and E5): the leases and the stream. _Built 2026-12-16._
5. **V2b, PWA**: the panel, the timeline and the composer slot. _Built 2026-12-16._
6. **V3** (`sessionBackfill`; open question 5 decided both agents).

## Seams

- **docs/pwa-reply.md**: owns the composer and `owner-reply` (D7). The slot shape is agreed.
- **docs/work-lifecycle.md**: owns the row's states and sections. This spec adds the details block, `n/m`, the account
  and agent labels, and the panel.
- **docs/watch-comments.md**: owns PR and check babysitting. The view shows `Task.pr` as is.
- **docs/variants.md**: its daemon diffstat is D2.3's reading (agreed). A finished variant needs fan-out's own record
  field, because the digest dies with its session.

## Open questions

1. **Turn Claude's plan tools on for tasked spawns** (`CLAUDE_CODE_ENABLE_TODO_TOOLS=1`)? Without it, the plan is
   empty for nearly every Claude row. _Decided 2026-12-07 by the owner:_ on for every Claude session through Claude settings `env`,
   set outside Séance. V1d is dropped: Séance sets nothing, and README's setup says the digest shows no plan without
   it. This also settles docs/session-events.md open question 1. Settled in practice since 2026-12-11: the owner's
   dotfiles setup writes `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` into every exclave's settings._
2. **Keep the last tool, and summarise Bash by its `description` first?** docs/doing.md rejected tool-derived status
   for `doing`. The digest never shows as `doing`, and a raw input never leaves the process tree.
   _Decided 2026-12-07 by the owner:_ keep it, with `description` first and the grammar as the fallback._
3. **Show tool output in v2?** _Decided 2026-12-16 by the owner:_ no, not in v2. Output is where secrets and bulk
   live, and it is claude.ai/code's job. It may be wanted later, as its own gated step._
4. **The custodian or peer sessions** (docs/doing.md §2): should they get plan counts? _Decided 2026-12-07 by the owner:_ not in
   v1. MCP's `get_sessions` strips `plan`._
5. **v3 backfill.** Should opening the view backfill from the agent's own local history? For Codex that is
   `thread/turns/list` on the held connection, a documented call. For Claude it is the transcript JSONL, an
   undocumented format. Neither keeps a copy. _Decided 2026-12-16 by the owner:_ both, behind `sessionBackfill`:
   Codex through `thread/turns/list`, Claude from its transcript JSONL, read on open and never kept. The reader of an
   undocumented format is accepted as one that can break on a Claude Code update. V3 is its own step, after V2._
6. **The per-device "signed into" setting**: keep it as a `localStorage` convenience? **Decided 2026-12-07
   (owner): no.** The PWA cannot know which account the phone's Claude app is signed into, so every link names its
   account instead, and D6 has no setting and nothing that reads one.
7. **Lease length and caps** (60 s; 4 per pane; 16 per daemon; 32 KiB per batch, 2 batches a second).
   _Decided 2026-12-16 by the owner:_ as written, then measured on the WSL machine with three viewers._
8. **The name "digest"**, which also means a hash in code. _Decided 2026-12-07 by the owner:_ "session digest": `SessionDigest`,
   op `session-digest`, `CAPABILITIES.sessionDigest`. New code never uses a bare `digest` for it; TAXONOMY.md has
   the term._
