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

| Term                          | Code                                                                       | Meaning                                                                                                               | Not                                                                                     |
| ----------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Fleet                         | `fleet`                                                                    | Every machine sharing one pre-shared key, with the accounts signed in on them and the roles they hold                 | Not one machine's view, not the relay                                                   |
| Machine                       | `Machine`, `deviceId`; wire code `host_failed` kept (older peers parse it) | One computer running the daemon (`seanced`), registered at the relay under its `deviceId`                             | Not "box", "host" or "device" in text a person reads: "device" is the phone in Settings |
| Daemon                        | `seanced`, `daemon/`                                                       | The per-machine process: registers, spawns, reports status, may hold a role                                           | Not the machine itself                                                                  |
| Exclave                       | `ExclaveInfo`, `exclave`                                                   | A tree at `~/<name>` whose Claude Code config dir `~/.claude-<name>` is signed into one account; `default` is `~`     | Not an account: an account can be signed in on several exclaves                         |
| Account                       | `accountId`                                                                | A Claude (or Codex) login, the unit quota and routing count against; `accountId` is its routing id                    | Not its alias, which is display-only                                                    |
| Alias                         | `alias`                                                                    | The owner's display name for an account; never routes, binds or places                                                |                                                                                         |
| Codex login                   | `AgentLogin`, `logins`                                                     | A machine's Codex account: an account, not an exclave                                                                 |                                                                                         |
| Agent                         | `agent`, `AgentDriver`                                                     | What a session runs: Claude Code or Codex                                                                             | See **Open**: also a tag namespace and a subagent                                       |
| Session                       | `SessionEntry`                                                             | One running agent in a tmux pane on a machine, a task's or started by hand                                            | Not the pane or window it sits in; "conversation" is Claude Code's transcript           |
| Task                          | `Task`, `taskId`                                                           | A unit of work in the relay's store: queued, placed by the leader on a machine and account, run as a session          | Not a session: a hand-started session has no task                                       |
| Queue                         | `queue`, `get_queue`, `QueueState`, `refreshQueue`                         | The leader's list of tasks not yet ended                                                                              | Not the Work screen, which also lists sessions                                          |
| Leader                        | `SchedulerLeader`, `leader.ts`                                             | The one daemon running the scheduler for the fleet, under a term                                                      |                                                                                         |
| Scheduler                     | `scheduler/`                                                               | The routing and task-state library the leader hosts                                                                   | Not the daemon hosting it (the leader)                                                  |
| Role                          | `DAEMON_ROLES`, `register.roles`                                           | What a daemon may be for the fleet, read by the relay: `scheduler` (may lead), `archivist`, `fallback`                | Not a capability                                                                        |
| Capability                    | `CAPABILITIES`                                                             | A flag a daemon advertises sealed, saying which op or field it understands; clients offer only what a peer advertises | Not a trait                                                                             |
| Trait                         | `traits`                                                                   | An ability the owner declares in a machine's `config.json` (a tool, a credential), that a task can require            | Not a capability                                                                        |
| Archivist                     | `archivist/`, `ArchivistInfo`                                              | The fleet's optional history service, on one machine                                                                  |                                                                                         |
| Custodian                     | `custodian-*`                                                              | A machine's periodic round that tidies its sessions and worktrees                                                     |                                                                                         |
| Relay                         | `relay/`                                                                   | The Cloudflare Worker and Durable Object that routes ciphertext; blind to content                                     |                                                                                         |
| Open for work / close / drain | `availability` (machine), `pause`/`hold` (account)                         | Whether the scheduler places new tasks there; a drain also moves running ones off a closed machine                    | See **Open**: two mechanisms under one switch                                           |
| Pass                          | `pass_task`, `pass_to_successor`, `successor`                              | End a running task and queue a successor carrying its record                                                          | Not a hand-off                                                                          |
| Hand off                      | `hand_off_task`, `handoff.ts`                                              | A session gives its PR to the scheduler to watch to merge                                                             | Not a pass. Spelled "hand off" (verb), "hand-off" (noun), `handoff` in code             |
| Continue                      | `continue_task`, `mode: "continue"`                                        | Resume an ended task's session in its worktree                                                                        |                                                                                         |
| Tag                           | `tags`                                                                     | A namespaced label on a task or session (`owner.*`, `self.*`, `creator.*`)                                            | The UI says "Label…" (see **Open**)                                                     |
| Mod                           | `claude-mods/`, `seance mod`                                               | A Claude Code plugin Séance installs (inbox, session-events)                                                          | "Plugin" is Claude Code's word for the format                                           |
| Adapter                       | `adapter-*.ts`, `seance adapter`                                           | A process bridging an outside tool into session messages                                                              | Not ports-and-adapters (`leader-adapters.ts`, see **Open**)                             |
| Prompt screen                 | `Screen` `"prompt"`, `PromptScreen`, `prompt-screen.tsx`                   | Where a task is written and queued                                                                                    | Not the Spawn screen or spawn form (retired): "spawn" is a daemon starting a session    |
| Work screen                   | `Screen` `"work"`, `WorkScreen`, `work-view.ts`, `WorkCard`                | Tasks and live sessions, by state (docs/work.md)                                                                      | Not "Queue screen" (retired)                                                            |
| Fleet screen                  | `Screen` `"fleet"`, `FleetScreen`, `fleet-view.ts`                         | Machines, accounts and the archivist, with load, quota and history                                                    | Not "Machines" (retired)                                                                |
| Machine card                  | `MachineCard`                                                              | One machine's card on the Fleet screen: gauges, sign-in rows, sessions, custodian                                     |                                                                                         |
| Account card                  | `AccountCard`                                                              | One account's card on the Fleet screen: quota and its machines                                                        |                                                                                         |

## How they relate

The terms above as a graph: what holds, runs or names what. A change that adds a relation (a session that
belongs to two tasks, an account without an exclave) changes this section with it.

- A **fleet** has machines, shares one pre-shared key and talks through one **relay**.
- A **machine** runs one **daemon**, has one or more **exclaves**, declares **traits**, and its daemon advertises
  **capabilities** and may hold **roles**.
- An **exclave** is signed into one **account**; an **account** may be signed in on exclaves of several machines.
  A **Codex login** is an account held by a machine directly.
- The **leader** is the daemon with role `scheduler` the relay nominated; it hosts the **scheduler** and owns the
  **queue**.
- A **task** is placed by the leader on one machine and account, and runs as one **session** at a time. A **pass**
  ends it for a successor task; **continue** resumes its session; a **hand off** gives its PR to the leader.
- A **session** runs one **agent** on one machine; it carries **tags** and may belong to no task.
- The **Prompt screen** creates tasks, the **Work screen** shows tasks and sessions, the **Fleet screen** shows
  machines (machine cards), accounts (account cards) and the archivist.

## Open

Clashes found 2026-12-02 and not yet decided. Each resolution is its own change; until then, keep to the
current spelling and don't add a third.

| Clash                         | Where                                                                                                                       | Candidate                                                      |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Two `Fleet` interfaces        | `scheduler/src/ports.ts` (the scheduler's machines), `daemon/src/fleet.ts` (a CLI/MCP connection lease)                     | Rename the lease                                               |
| Seat, three ways              | Claude Team seat tier (`seatTier`, `seats`), the custodian's seat, the archivist's relay seat                               | Keep the tier; rename the other two                            |
| Open for work, two mechanisms | Machine `availability` vs account `pause`/`hold`; "Closed to new work until its quota resets" is a quota hold               | One name for the account's close, distinct from the quota hold |
| Agent, four ways              | Claude/Codex; the `agent.*` tag namespace; `BACKGROUND_KINDS` `"agent"` (a subagent); `custodian-agent.ts`                  | Keep Claude/Codex; rename the rest                             |
| Adapter, two ways             | Messaging adapters vs `leader-adapters.ts` (ports-and-adapters)                                                             | Rename `leader-adapters.ts`                                    |
| Presence, two ways            | DESIGN.md "Presence & identity" (online) vs docs/presence.md (`self.doing`)                                                 | One of them                                                    |
| Tag vs label                  | UI "Label…", code and docs `tags`                                                                                           | One of them                                                    |
| Close vs despawn vs end       | UI "Close session", CLI `despawn`, MCP "End a Claude Code session"                                                          | One verb                                                       |
| Limits                        | UI "Session limit", MCP/CLI "concurrency limit", docs "routing caps", "fleet limit"                                         | One name                                                       |
| Hand-off, two ways            | Hand off (a PR to the scheduler) vs docs/scheduler.md's "Handoff" (the preamble a dependent task gets from its predecessor) | Rename the preamble                                            |

## Retired

Old names a test refuses outside DESIGN.md (which keeps history) and this file. `Pattern` is matched
literally, case-sensitive.

| Retired         | Use           | Since      | Pattern                |
| --------------- | ------------- | ---------- | ---------------------- |
| Machines screen | Fleet screen  | 2026-12-02 | `Machines screen`      |
| Machines card   | machine card  | 2026-12-02 | `Machines card`        |
| Machines row    | machine card  | 2026-12-02 | `Machines row`         |
| machines screen | Fleet screen  | 2026-12-02 | `machines screen`      |
| MachinesScreen  | FleetScreen   | 2026-12-02 | `MachinesScreen`       |
| MachinesView    | FleetView     | 2026-12-02 | `MachinesView`         |
| machines-view   | fleet-view    | 2026-12-02 | `machines-view`        |
| openMachines    | openFleet     | 2026-12-02 | `openMachines`         |
| Queue screen    | Work screen   | 2026-12-02 | `Queue screen`         |
| queue screen    | Work screen   | 2026-12-02 | `queue screen`         |
| Queue card      | Work card     | 2026-12-02 | `Queue card`           |
| QueueScreen     | WorkScreen    | 2026-12-02 | `QueueScreen`          |
| QueueRow        | WorkRow       | 2026-12-02 | `QueueRow`             |
| QueueCard       | WorkCard      | 2026-12-02 | `QueueCard`            |
| deriveQueue     | deriveWork    | 2026-12-02 | `deriveQueue`          |
| openQueue       | openWork      | 2026-12-02 | `openQueue`            |
| queue-view      | work-view     | 2026-12-02 | `queue-view`           |
| queue.tsx       | work.tsx      | 2026-12-02 | `components/queue.tsx` |
| Spawn screen    | Prompt screen | 2026-12-02 | `Spawn screen`         |
| spawn screen    | Prompt screen | 2026-12-02 | `spawn screen`         |
| SpawnScreen     | PromptScreen  | 2026-12-02 | `SpawnScreen`          |
| spawn-screen    | prompt-screen | 2026-12-02 | `spawn-screen`         |
| SpawnActions    | PromptActions | 2026-12-02 | `SpawnActions`         |
