# Taxonomy

**Status:** draft (2026-12-02). The agreed terms are the ones in **Terms**; **Open** lists clashes not yet decided.

One name per concept, the same in the UI, CLI and MCP text, docs and code. A person or an agent meeting two
names for one thing assumes two things, and a word with two meanings gets read wrong silently: so a synonym
is a bug, not a matter of style.

- **Use the term below.** Code says it as the identifier (`FleetScreen`, `fleet-view.ts`), the UI as the
  label, the docs as written. Where code can't (a wire field older peers parse, a stored key), the row
  says so and why.
- **Rename on sight** where a change already touches the text. A rename of a whole concept is a change of
  its own, recorded in DESIGN.md beside the concept's entry, with the old name added to **Retired**.
- **Add a term once it is agreed**, here, not in a doc or a rules file. A doc defines its subsystem's
  internals (the custodian's round, the drain's phases); this file holds what crosses subsystems or
  reaches a person.
- `scripts/taxonomy.test.ts` fails on any **Retired** pattern outside DESIGN.md and this file.

## Terms

| Term                          | Code                                                                             | Meaning                                                                                                                                                 | Not                                                                                                                          |
| ----------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Fleet                         | `fleet`                                                                          | Every machine sharing one pre-shared key, with the accounts signed in on them and the roles they hold                                                   | Not one machine's view, not the relay                                                                                        |
| Machine                       | `Machine`, `deviceId`; wire code `host_failed` kept (older peers parse it)       | One computer running the daemon (`seanced`), registered at the relay under its `deviceId`                                                               | Not "box", "host" or "device" in text a person reads: "device" is the phone in Settings                                      |
| Daemon                        | `seanced`, `daemon/`                                                             | The per-machine process: registers, spawns, reports status, may hold a role                                                                             | Not the machine itself                                                                                                       |
| Presence                      | DESIGN.md "Presence & identity"                                                  | Whether a machine's daemon is online at the relay                                                                                                       | Not what a session is doing (doing)                                                                                          |
| Fleet connection              | `FleetConnection`, `relayFleet`, `brokerFleet`, `selectFleet`                    | A CLI or MCP call's way to the fleet: direct to the relay or through the daemon's broker                                                                | Not the scheduler's `Fleet` port (its view of the machines)                                                                  |
| Exclave                       | `ExclaveInfo`, `exclave`                                                         | A tree at `~/<name>` whose Claude Code config dir `~/.claude-<name>` is signed into one account; `default` is `~`                                       | Not an account: an account can be signed in on several exclaves                                                              |
| Account                       | `accountId`                                                                      | A Claude (or Codex) login, the unit quota and routing count against; `accountId` is its routing id                                                      | Not its alias, which is display-only                                                                                         |
| Tier                          | `TierProfile`, `tiers`; Claude's own field `seatTier` kept                       | An account's Claude Team plan level (premium, standard): its quota's size and the gated models it covers                                                | Not a seat                                                                                                                   |
| Alias                         | `alias`                                                                          | The owner's display name for an account; never routes, binds or places                                                                                  |                                                                                                                              |
| Star (a repo)                 | `stars:repos`, `StarredReposRecord`, `toggleStar`                                | The owner's mark that keeps a repo, by origin, at the top of the Repository picker on every device; display order only                                  | Not a pin (a task's machine or account, "Pinned to"), not a favourite or bookmark                                            |
| Codex login                   | `AgentLogin`, `logins`                                                           | A machine's Codex account: an account, not an exclave                                                                                                   |                                                                                                                              |
| Agent                         | `agent`, `AgentDriver`                                                           | What a session runs: Claude Code or Codex                                                                                                               | Not a subagent: `BACKGROUND_KINDS` `"agent"` is one, and text says "subagent" (key kept, older peers parse it). See **Open** |
| Session                       | `SessionEntry`                                                                   | One running agent in a tmux pane on a machine, a task's or started by hand                                                                              | Not the pane or window it sits in; "conversation" is Claude Code's transcript                                                |
| Lineage                       | `SEANCE_LINEAGE`, `lineage.ts`                                                   | A session's mark in its pane's environment, inherited by every process it starts; one no live pane carries is an ended session's                        | Not a tag or label: never shown, never sent                                                                                  |
| Leftover process              | `leftovers.ts`, `Leftover`                                                       | A process a closed session left running (dev server, MCP server, watcher), ended by the daemon                                                          | Not a session, a worktree or anything on disk: only processes are ended                                                      |
| Close (a session)             | `despawn`, `despawn_session`, `seance despawn` (ids kept)                        | Stop a running session and its window                                                                                                                   | Not "end" or "despawn" in text a person reads                                                                                |
| Session limit                 | `SchedulerLimits.fleet`, `cap_reached`, `set-limits` (stored and wire keys kept) | How many tasks the queue runs at once across the fleet, set by the owner; none by default                                                               | Not "concurrency limit", "fleet limit" or "routing caps"                                                                     |
| Task                          | `Task`, `taskId`                                                                 | A unit of work in the relay's store: queued, placed by the leader on a machine and account, run as a session                                            | Not a session: a hand-started session has no task                                                                            |
| Queue                         | `queue`, `get_queue`, `QueueState`, `refreshQueue`                               | The leader's list of tasks not yet ended                                                                                                                | Not the Work screen, which also lists sessions                                                                               |
| Leader                        | `SchedulerLeader`, `leader.ts`                                                   | The one daemon running the scheduler for the fleet, under a term                                                                                        |                                                                                                                              |
| Scheduler                     | `scheduler/`                                                                     | The routing and task-state library the leader hosts                                                                                                     | Not the daemon hosting it (the leader)                                                                                       |
| Role                          | `DAEMON_ROLES`, `register.roles`                                                 | What a daemon may be for the fleet, read by the relay: `scheduler` (may lead), `archivist`, `fallback`                                                  | Not a capability                                                                                                             |
| Seat                          | `seat-record.ts`, `custodian-seat.ts`                                            | Where one daemon holds a role, one at a time: the archivist's seat at the relay, a machine's custodian seat                                             | Not a tier                                                                                                                   |
| Capability                    | `CAPABILITIES`                                                                   | A flag a daemon advertises sealed, saying which op or field it understands; clients offer only what a peer advertises                                   | Not a trait                                                                                                                  |
| Trait                         | `traits`                                                                         | An ability the owner declares in a machine's `config.json` (a tool, a credential), that a task can require                                              | Not a capability                                                                                                             |
| Archivist                     | `archivist/`, `ArchivistInfo`                                                    | The fleet's optional history service, on one machine                                                                                                    |                                                                                                                              |
| Token usage                   | `usage` op, `UsageRow`, `UsageStore`, `usage.sqlite`, `usage-collect.ts`         | Tokens model responses cost, read from a machine's transcripts, kept by UTC hour, account, model and project; not quota, a share of an allowance        |
| Custodian                     | `custodian-*`                                                                    | A machine's periodic round that tidies its sessions and worktrees                                                                                       |                                                                                                                              |
| Relay                         | `relay/`                                                                         | The Cloudflare Worker and Durable Object that routes ciphertext; blind to content                                                                       |                                                                                                                              |
| Open for work / close / drain | `availability` (machine), `pause`/`hold` (account)                               | Whether the scheduler places new tasks on a machine or account; the owner closes and opens either. A drain also moves running ones off a closed machine | Not the quota wait: an account held until its quota resets is waiting, never closed or paused                                |
| Claude link                   | `parseClaudeLink`, `find_session`, `seance find`                                 | A claude.ai/code link to a session, `session_…` or a `cshk_…` share key; looked up, never trusted                                                       | Not the remote session id it names (`remoteSession`, `agent.remote`)                                                         |
| Pass                          | `pass_task`, `pass_to_successor`, `successor`                                    | End a running task and queue a successor carrying its record                                                                                            | Not a hand-off                                                                                                               |
| Carried branch                | `CarriedBranch`, `TaskSpec.carried`, `branches` on `pass_to_successor`           | A branch in another of the task's repos that a pass pushes and names to the successor                                                                   | Not a hub or a spoke: Séance models neither                                                                                  |
| Hand off                      | `hand_off_task`, `handoff.ts`                                                    | A session gives its PR to the scheduler to watch to merge                                                                                               | Not a pass. Spelled "hand off" (verb), "hand-off" (noun), `handoff` in code                                                  |
| Continue                      | `continue_task`, `mode: "continue"`                                              | Resume an ended task's session in its worktree                                                                                                          |                                                                                                                              |
| Tag                           | `tags`                                                                           | A namespaced label on a task or session (`owner.*`, `self.*`, `creator.*`)                                                                              | Not a label, which is one tag                                                                                                |
| Label                         | `owner.label`                                                                    | The owner's name for a task, set from "Label…"                                                                                                          | Not tags in general                                                                                                          |
| Doing                         | `self.doing`                                                                     | A one-line note a session declares about what it is doing (docs/doing.md, not built)                                                                    | Not presence                                                                                                                 |
| Session digest                | `SessionDigest`, `session-digest`, `sessionDigest`                               | Where a session is, read when its row opens: plan, last tool, diff stat, background (docs/session-view.md V1)                                           | Not a hash; never a bare "digest" in new code. Not doing                                                                     |
| Live view                     | `sessionView`, `session-view`, `SessionViewSheet`, `ViewLease`                   | One session's turns streamed to the owner's open panel, under a lease, with the composer in its footer (docs/session-view.md V2)                        | Not the session digest, which is read once; not a transcript, which nothing keeps                                            |
| Mod                           | `claude-mods/`, `seance mod`                                                     | A Claude Code plugin Séance installs (inbox, session-events)                                                                                            | "Plugin" is Claude Code's word for the format                                                                                |
| Adapter                       | `adapter-*.ts`, `seance adapter`                                                 | A process bridging an outside tool into session messages                                                                                                | Not ports-and-adapters (`leader-adapters.ts`, see **Open**)                                                                  |
| Prompt screen                 | `Screen` `"prompt"`, `PromptScreen`, `prompt-screen.tsx`                         | Where a task is written and queued                                                                                                                      | Not the Spawn screen or spawn form (retired): "spawn" is a daemon starting a session                                         |
| Machine · Account             | `SheetKind` `"machineAccount"`, `machineAccountTile`, `MachineAccountSheet`      | The Prompt screen's tile and sheet that pin where a task runs: a Machine list and an Account list side by side, each starting on Auto                   | One picker, two halves; never "Placement" (the preview's word for where the scheduler would start it)                        |
| Model · Effort                | `SheetKind` `"modelEffort"`, `modelEffortTile`, `ModelEffortSheet`               | The Prompt screen's tile and sheet for the model and its effort: a row per model, a cell per effort                                                     | Not "reasoning" or "thinking"; effort is the word everywhere                                                                 |
| More options                  | `SheetKind` `"more"`, `OPTION_SHEETS`, `moreRows`                                | The Prompt screen's sheet for the options off its grid: Autonomy, After, Not before, Repeat, Requires, Ref                                              | Not "Advanced" or "Settings" (the app's own screen); not the Queue chevron's "More ways to start"                            |
| Option chip                   | `optionChips`, `OptionRow` (also a More options row)                             | One option set away from its default, under the prompt card, as "Name: value"                                                                           | Not an attachment chip; never the bare value ("Auto" is also the Machine · Account picker's)                                 |
| Work screen                   | `WorkScreen`, `work-view.ts`, `WorkCard`                                         | Tasks and live sessions, by state (docs/work.md)                                                                                                        | Not "Queue screen" (retired)                                                                                                 |
| Work toggle                   | `WorkToggle`, `toggleWork`, `workColumn`, `WorkDrawer`                           | The control that shows and hides the Work screen: a desk's column, the phone's drawer from the left                                                     | Not a menu row; "sidebar" is the pair in prose, never an identifier                                                          |
| Fleet screen                  | `Screen` `"fleet"`, `FleetScreen`, `fleet-view.ts`                               | Machines, accounts and the archivist, with load, quota and history                                                                                      | Not "Machines" (retired)                                                                                                     |
| Machine card                  | `MachineCard`                                                                    | One machine's card on the Fleet screen: gauges, sign-in rows, sessions, custodian                                                                       |                                                                                                                              |
| Account card                  | `AccountCard`                                                                    | One account's card on the Fleet screen: quota and its machines                                                                                          |                                                                                                                              |

## How they relate

The terms above as a graph: what holds, runs or names what. A change that adds a relation (a session that
belongs to two tasks, an account without an exclave) changes this section with it.

- A **fleet** has machines, shares one pre-shared key and talks through one **relay**.
- A **machine** runs one **daemon**, has one or more **exclaves**, declares **traits**, and its daemon advertises
  **capabilities** and may hold **roles**, a role held one daemon at a time being a **seat**. Its daemon's
  **presence** is whether it is online.
- An **exclave** is signed into one **account**; an **account** may be signed in on exclaves of several machines.
  A **Codex login** is an account held by a machine directly. A Claude Team account has one **tier**.
- The **leader** is the daemon with role `scheduler` the relay nominated; it hosts the **scheduler** and owns the
  **queue**.
- A **task** is placed by the leader on one machine and account, and runs as one **session** at a time. A **pass**
  ends it for a successor task; **continue** resumes its session; a **hand off** gives its PR to the leader.
- A **session** runs one **agent** on one machine; it carries **tags** (a **label** among them, `self.doing` its
  **doing**) and may belong to no task. The owner **closes** it. The **session limit** bounds the tasks in flight.
  An account or machine is **open for work** or closed, and an account at its quota's line waits for its reset.
- A machine's daemon counts its **token usage** per account, model and project, whatever ran it (a task's session,
  one started by hand, a desktop app); the **archivist** keeps every machine's.
- The **Prompt screen** creates tasks, the **Work screen** shows tasks and sessions, the **Fleet screen** shows
  machines (machine cards), accounts (account cards) and the archivist.

## Open

Clashes found 2026-12-02 and not yet decided. Each resolution is its own change; until then, keep to the
current spelling and don't add a third.

| Clash              | Where                                                                                                                       | Candidate                          |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Agent, three ways  | Claude/Codex; the `agent.*` tag namespace; `custodian-agent.ts`                                                             | Keep Claude/Codex; rename the rest |
| Adapter, two ways  | Messaging adapters vs `leader-adapters.ts` (ports-and-adapters)                                                             | Rename `leader-adapters.ts`        |
| Usage, two ways    | Token usage (`usage-collect.ts`, the `usage` op) vs the usage refresh (`usage-refresh.ts`), which refreshes a quota reading | Call the refresh quota refresh     |
| Hand-off, two ways | Hand off (a PR to the scheduler) vs docs/scheduler.md's "Handoff" (the preamble a dependent task gets from its predecessor) | Rename the preamble                |

## Retired

Old names a test refuses outside DESIGN.md (which keeps history) and this file. `Pattern` is matched
literally, case-sensitive.

| Retired           | Use                         | Since      | Pattern                     |
| ----------------- | --------------------------- | ---------- | --------------------------- |
| Machines screen   | Fleet screen                | 2026-12-02 | `Machines screen`           |
| Machines card     | machine card                | 2026-12-02 | `Machines card`             |
| Machines row      | machine card                | 2026-12-02 | `Machines row`              |
| machines screen   | Fleet screen                | 2026-12-02 | `machines screen`           |
| MachinesScreen    | FleetScreen                 | 2026-12-02 | `MachinesScreen`            |
| MachinesView      | FleetView                   | 2026-12-02 | `MachinesView`              |
| machines-view     | fleet-view                  | 2026-12-02 | `machines-view`             |
| openMachines      | openFleet                   | 2026-12-02 | `openMachines`              |
| Queue screen      | Work screen                 | 2026-12-02 | `Queue screen`              |
| queue screen      | Work screen                 | 2026-12-02 | `queue screen`              |
| Queue card        | Work card                   | 2026-12-02 | `Queue card`                |
| QueueScreen       | WorkScreen                  | 2026-12-02 | `QueueScreen`               |
| QueueRow          | WorkRow                     | 2026-12-02 | `QueueRow`                  |
| QueueCard         | WorkCard                    | 2026-12-02 | `QueueCard`                 |
| deriveQueue       | deriveWork                  | 2026-12-02 | `deriveQueue`               |
| openQueue         | openWork                    | 2026-12-02 | `openQueue`                 |
| queue-view        | work-view                   | 2026-12-02 | `queue-view`                |
| queue.tsx         | work.tsx                    | 2026-12-02 | `components/queue.tsx`      |
| Spawn screen      | Prompt screen               | 2026-12-02 | `Spawn screen`              |
| spawn screen      | Prompt screen               | 2026-12-02 | `spawn screen`              |
| SpawnScreen       | PromptScreen                | 2026-12-02 | `SpawnScreen`               |
| spawn-screen      | prompt-screen               | 2026-12-02 | `spawn-screen`              |
| SpawnActions      | PromptActions               | 2026-12-02 | `SpawnActions`              |
| End a session     | Close a session             | 2026-12-02 | `End a Claude Code session` |
| concurrency limit | session limit               | 2026-12-02 | `concurrency limit`         |
| fleet limit       | session limit               | 2026-12-02 | `fleet limit`               |
| Routing caps      | Session limit               | 2026-12-02 | `Routing caps`              |
| setFleetLimit     | setSessionLimit             | 2026-12-02 | `setFleetLimit`             |
| SeatProfile       | TierProfile                 | 2026-12-02 | `SeatProfile`               |
| unknownSeat       | unknownTier                 | 2026-12-02 | `unknownSeat`               |
| docs/presence.md  | docs/doing.md               | 2026-12-02 | `docs/presence.md`          |
| account is paused | account is closed / waiting | 2026-12-02 | `account is paused`         |
