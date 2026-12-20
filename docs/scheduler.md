# Séance scheduler — plan

**Status: plan, M1, M2 and M3 done.** Drafted 2026-10-14 from a planning transcript, a task-router
heuristics note, and an interview; placement revised 2026-10-15 (below). Folds into DESIGN.md
(new section "Scheduler") as each milestone lands; until then this file is the working record and
DESIGN.md describes what exists. M1 (visibility: exclaves, telemetry, the `status` frame, the
`metrics` op, the PWA's Fleet screen) folded in on 2026-10-15, M2 (routing, leadership,
`auto`) on 2026-10-16, and M3 (the durable queue) on 2026-10-18; their plan text is gone from
here — DESIGN.md is the record for anything they built. What is left ahead of code is M4.

## Glossary

One word per thing. The wire names in `shared/src/types.ts` are older than this table and
stay as they are; the table says which word each one means.

| Term    | Meaning                                                                                                                                                                                                                                                                                                                                             | On the wire / in code                                                                       |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| machine | A machine running one `seanced`: the unit of presence, pressure and dispatch                                                                                                                                                                                                                                                                        | `deviceId` is its routing key, `MachineInfo` its blob                                       |
| exclave | A tree at `~/<name>` whose Claude Code config dir is `~/.claude-<name>`, signed into one account; `default` is `~` with `~/.claude`. Séance depends on those three attributes and the `~/.exclaves` contract below, nothing else an exclave carries (git identity, browser profile) is its business. Never "workspace", which is a Bun package here | `exclaves[]` in the register blob, `exclave` on a clone                                     |
| account | The billed Claude identity an exclave is signed into; the 5h/7d quota attaches here. Never "subscription", which is the plan that account is on, and never the email                                                                                                                                                                                | `accountId` = `organizationUuid:accountUuid`; `account:<hmac>` its record in the store (M4) |
| repo    | A repository as a logical thing, the same across machines: what a task names. Keyed by normalized `origin`, basename when there is no remote                                                                                                                                                                                                        | `TaskSpec.repo`, `RepoEntry.origin`                                                         |
| clone   | One machine's checkout of a repo, inside one exclave, under a machine-local, collision-disambiguated name. What `spawn` takes                                                                                                                                                                                                                       | `RepoEntry`, `spawn { repo }` (historical name)                                             |
| session | One Claude Code process in one tmux pane, spawned in a clone                                                                                                                                                                                                                                                                                        | pane id, `sessions` op                                                                      |
| task    | A unit of queued work: repo + prompt + spawn opts, with deps and a state. Becomes a session when dispatched                                                                                                                                                                                                                                         | `task:<id>` in the store, `taskId` on spawn                                                 |
| leader  | The daemon currently nominated to run the scheduler loop                                                                                                                                                                                                                                                                                            | `lead`/`follow`, `scheduler:term`                                                           |

## Decisions (from the interview, placement revised 2026-10-15)

| Topic             | Decision                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Placement         | **Queue lives in the relay's DO as sealed blobs; the loop runs on a relay-nominated daemon.** No standalone process, no new PSK holder. `scheduler/` is a pure library the daemon hosts behind two adapter interfaces, so it can move to a fixed machine later without a rewrite                                                                                                            |
| Exclave           | Derived: `default` (`~/.claude`) + one per line of `~/.exclaves` (`~/<name>`, `~/.claude-<name>`). Reported per repo in the register blob, and as the blob's `MachineInfo.exclaves` list (account, auth, skills); a repo's location decides its config dir, so `spawn` is unchanged                                                                                                         |
| Spawn contract    | Unchanged apart from optional `baseBranch` and `taskId`. Scheduler resolves "repo X" → (machine, clone) and calls the existing `spawn`                                                                                                                                                                                                                                                      |
| Account id        | `organizationUuid:accountUuid` from `<configDir>/.claude.json` (`~/.claude.json` for `default`) — never the email                                                                                                                                                                                                                                                                           |
| Quota telemetry   | One source, the config dir's `cachedUsageUtilization` (M1's), which the daemon refreshes through `claude --safe-mode -p /usage` once it is stale (M4) → last value + `resets_at` floor. M4 retires M2's session-reported `rate_limits` and replaces the planned OAuth poll                                                                                                                  |
| Task              | Free-form (repo + prompt + spawn opts), optional Linear link                                                                                                                                                                                                                                                                                                                                |
| Deps              | Per edge `after: opened` (stacked, default) or `after: merged`; Linear relations + hand-declared                                                                                                                                                                                                                                                                                            |
| Done signal       | Layered: PR merged (leader, forge: GitHub via `gh`) / PR merged (daemon, local git) / Linear Done → session ended → manual                                                                                                                                                                                                                                                                  |
| Quota exhausted   | Spill into credits, loudly (Web Push), with pause: until resume / until next reset                                                                                                                                                                                                                                                                                                          |
| Concurrency       | Global max, per-account max by tier (2026-10-29); a batch is a group with no bound or order (2026-10-26); asleep or idle-at-prompt tasks hold no slot past a grace (18, 20); `run-now` lifts both for one task (2026-10-27)                                                                                                                                                                 |
| Alerts            | Web Push (VAPID) from the leader to subscribed PWAs (built; DESIGN.md, _Scheduler_, "Web Push")                                                                                                                                                                                                                                                                                             |
| Needs input       | `needs-input` state, alert, keeps its slot; idle timeout escalates, never kills                                                                                                                                                                                                                                                                                                             |
| Event ingest      | New ingest-only `session-event` frame kind on the local socket, after the fleet broker's precedent (threat-model widening, recorded)                                                                                                                                                                                                                                                        |
| Proxmox           | Machine pressure = the container's own cgroup and PSI view, read by the LXC daemon and folded into its own `status`; no Proxmox API or token (decided 2026-10-20, M4 #17)                                                                                                                                                                                                                   |
| Telemetry         | Current snapshot (pressure + latest quota) rides the relay as a sealed `status` frame held on the daemon's socket attachment and pushed to apps + the leader; the relay keeps the last one with the registry entry when the socket goes (M2), so quota outlives a sleeping observer. History stays on each daemon behind a `metrics` op; neither the relay nor the scheduler stores history |
| At rest           | The queue is sealed envelopes in DO storage: the relay holds id, version and ciphertext, nothing else. No second at-rest scheme                                                                                                                                                                                                                                                             |
| Skills            | Hard filter on a declared skill or any `/name` token in the prompt that the fleet's inventory knows (unknown names pass); project skills count only from the task's own repo; PWA autocompletes from it                                                                                                                                                                                     |
| Clients           | PWA in v1; op set designed so MCP, Raycast and CLI attach later without protocol change                                                                                                                                                                                                                                                                                                     |
| Manual spawn      | Both: `auto` → scheduler; picking a machine → direct to daemon (works with no leader)                                                                                                                                                                                                                                                                                                       |
| Handoff           | Dependent task gets a preamble: predecessor title (else its window or branch slug — its prompt is gone once it finishes, Settled defaults 16), branch, PR URL; the transcript path is proposed dropped from v1 (M4, _Stacking_)                                                                                                                                                             |
| AI dep classifier | Later; dependency sources are pluggable                                                                                                                                                                                                                                                                                                                                                     |
| Slicing           | M1 visibility → M2 routing + leadership → M3 durable queue → M4 refinement (in waves: its items depend on each other, M4 below)                                                                                                                                                                                                                                                             |

### Why the relay holds the queue and a daemon runs it

The first draft placed a standalone scheduler in a Proxmox LXC holding the PSK, a SQLite queue
and three more secrets. It was the fifth kind of PSK holder and the first to act on its own —
by the draft's own risk list, the most valuable machine in the system — plus a deployment, an
installer path and an at-rest sealing scheme of its own. Splitting the two things it did
removes all of that:

- **Storing the queue** needs no trust. The relay already keeps one long-lived sealed blob per
  machine (the register `info`) that the PWA opens hours after it was sealed. A task is the same
  shape. The relay learns how many tasks exist and when they change — the metadata class
  DESIGN.md already concedes — and nothing else.
- **Running the queue** needs the PSK (every input is sealed: `status`, exclaves, task bodies,
  `branch-state`), so a PSK holder must do it. Daemons already hold it, already dial out, and
  one of them is up whenever any work could run. So the scheduler is a _role_ a daemon takes:
  the relay nominates one, and the queue's liveness equals the fleet's. If the leading machine
  sleeps, the role moves; as long as there is a daemon, there is a scheduler.

The relay stays blind, and the one judgement it makes to nominate — connectedness — is the one
DESIGN.md already allows it ("the one check a blind relay can make").

Rejected: plaintext task metadata (state, deps) so the relay could drive alarms itself — the
work graph is an activity timeline, and the leader's own timers cost nothing. Rejected: every
daemon running the loop with the DO serialising writes — duplicate alerts and polls, and N
readers of the whole queue every tick, for no availability gain over re-nomination.

## Topology

```
PWA ──/app──┐                ┌──/daemon── seanced (mac)   ◄─ leader: scheduler/ loop + app-role leg
            ├── Relay (DO) ──┼──/daemon── seanced (wsl)
            │   task:<id>    └──/daemon── seanced (lxc-*)       each: tmux ── claude (+ mod hooks → local socket)
            │   {version, env}
            └── scheduler:term
```

No new kind of PSK holder. The leader is an ordinary daemon with two extra legs: a store
client on its daemon socket and an app-role client (the fleet broker's precedent) to receive
registry and `status` pushes and to address other daemons. That client is the leader's own
and long-lived, not the broker's idle-closing `LazyRelay` (DESIGN.md _Scheduler_, "The leader").

## Wire changes

M1–M3's wire is built, and DESIGN.md is its record: _Wire protocol_ (the frames, Layer 2's
scheduler ops, the frame→module table) and _Scheduler_ ("The store", "Task records and the app's
store leg", "The queue store", "The leader"). All shapes land in `shared/src/types.ts` first, the
schema of record; where a sketch here disagrees with it, `types.ts` wins. What M4 adds:

- **Store ops** (M3; DESIGN.md _Scheduler_, "The store"). Who may write is a rule per key
  prefix, applied by the relay; store rules v2 (M4 wave 0, below) put every policy on the
  prefix's `STORE_PREFIXES` entry and added M4's prefixes:

  | Prefix            | Create                         | Overwrite                            | Delete      | Term-fenced | Cap | Lands   |
  | ----------------- | ------------------------------ | ------------------------------------ | ----------- | ----------- | --- | ------- |
  | `task:<id>`       | any app                        | leader only                          | leader only | yes         | 128 | M3      |
  | `queue:pause`     | leader only                    | leader only                          | never       | yes         | 1   | M3      |
  | `settings:<name>` | leader only                    | leader only                          | never       | yes         | 8   | M4      |
  | `account:<hmac>`  | any app, any registered daemon | any app, any registered daemon (CAS) | never       | no          | 64  | M4      |
  | `quota:fleet`     | any registered daemon          | any registered daemon (CAS)          | never       | no          | 1   | M4      |
  | `stars:repos`     | any app                        | any app (CAS)                        | never       | no          | 1   | 2026-12 |

  No daemon writes `stars:repos` (`daemonWrite: false`), and the leader's daemon socket is never nudged for it
  (app-role legs still hear `store-changed`; it hides no write timing): the owner's starred repos are the PWA's alone (DESIGN.md, "Starred repos").

  Only `task:` tombstones. App-writable records exist for state a person edits from any client
  with no leader up — an account's alias first. Push subscriptions need no prefix of their own:
  they live in the leader's one settings record, `settings:main`.

- **Version binding** — the reader's rules (`bindTaskRecord`) are DESIGN.md _Scheduler_, "Task
  records and the app's store leg". They close rollback against a token holder, not the relay
  (DESIGN.md Threat model, item 4).
- **Stored blobs are an at-rest format, not live frames.** M4's `account`, `quota` and
  `settings` ops and record types are in `AT_REST_OPS` (DESIGN.md _Security model_). The
  `account` record is sealed to `"app"` and, like `task` and `pause-state`, opened only through
  `openAtRest` (`openAccountRecord`, `shared/src/account-record.ts`), never on a live routing path.
- **Daemon → scheduler** (M2, M3): `session-event` and `branch-state`, and the `sessions`
  reply's `ended` and `progress` that back them up, are DESIGN.md Local op socket ("Session
  events") and _Scheduler_ ("Branch state", "Done detection"). M4's exit status is
  `TaskProgress.exit`, acted on by `failed` from exit status (M4 below, **Done**; DESIGN.md
  _Daemon_, "Exit status").
- **`SpawnRequest.baseBranch?`**, `base_not_found` and the `"baseBranch"` capability are in the
  schema (DESIGN.md _Wire protocol_, Layer 2, `spawn`), with `noBase?`. Built (Stacking, below):
  DESIGN.md _Scheduler_, "Stacking" and _Daemon_, "Stacked worktrees".
- **App → scheduler ops**: DESIGN.md _Wire protocol_, Layer 2, `push-subscribe` and
  `push-unsubscribe` included. `enqueue` stays a `store-put`, never a leader op.

## Daemon changes

What M1–M3 built (and the drain's outside pass, "The drain's outside pass" under "Closing a machine") is DESIGN.md's: _Daemon_ (exclaves, telemetry), Local op socket ("Session
events"), and _Scheduler_ ("The leader", "The queue store", "Branch state"). M4 adds:

- `daemon/src/usage-refresh.ts` (not `shared/src/quota.ts`, the fleet fold readers share): runs
  `claude --safe-mode --no-session-persistence --output-format json -p /usage` for an exclave whose cached utilization is
  stale, so Claude Code refreshes its own cache and the existing `cache` collector reads the
  result. The daemon holds no token and calls no endpoint (M4 item "`/usage` refresh"). **Done**
  (DESIGN.md, _Daemon_, "Usage refresh").
- Collectors not yet built — LXC PSI and cgroup views, macOS I/O rates
  (DESIGN.md _Daemon_, "Telemetry").

## Scheduler (`scheduler/`)

**A pure library, no I/O of its own**, behind two interfaces the host supplies — `QueueStore`
and `Fleet` — so the placement decision stays reversible: moving the scheduler to a fixed machine
later is two new adapters (SQLite store, own app-role client) and no change here. DESIGN.md
_Scheduler_ is the record of what exists: "The library" for the interfaces, routing, states,
takeover and `lost`, "The leader" for the daemon hosting it, "The queue store" for the adapter on
the relay's store. This section keeps only what M4 changes. Labels code comments cite, and where
they now live:

- **Routing** (filter, score, stickiness, reserve, record) — DESIGN.md "The library", "One
  routing function" through "Reserve, then dispatch"; what is ahead is below.
- **Missing quota is unknown, never 0%** — the DESIGN.md bullet of that name.
- **Quota freshness** (the observation's, not the status's) — DESIGN.md "One routing
  function": pressure only from a live, unstale status, quota from every status by its own
  `at`. Why there is no age cap: _Settled defaults_ 7.
- **Task states**, **Takeover** and **Done detection** — DESIGN.md "States", "Admission and
  dependencies", "Batches", "Done detection", "Pruning", "`lost`" and "What takeover settles",
  with `scheduler/src/task.ts` the table that runs; the store's half of takeover is "The queue
  store".
- **The store adapter** and **Records** — DESIGN.md "The queue store"; what a leader change loses
  is the library's in-memory view, listed in "What takeover settles".

**Routing, ahead.** M4 adds:

- Filters (the per-account cap, gone again 2026-11-17, and `skill_absent` are DESIGN.md "Session limit" and "Skills
  filter"; the per-batch bound M3 built went 2026-10-26, "Batches"): a daemon that cannot stack (`base_unsupported`, built,
  DESIGN.md "Stacking"; the sketched `base_unpushed` is never emitted, since an `opened` edge
  releases only on a pushed branch); auth expired (M4, _Auth health_); trait absent or unhealthy (built, DESIGN.md "Traits filter").
- Score: `dependencyDistance` reads the stacking predecessor's placement (built, DESIGN.md
  "Stacking"; `TaskSpec.base` stays unwritten). The LXC
  pressure view (M4) reaches `machinePressure` folded into the LXC daemon's own `status`, so the
  library reads it as any other pressure.
- Projected usage: the fixed per-task estimate (_Settled defaults_ 8), to be tuned from observed
  deltas per task.

**Credits spill:** detected, logged, pushed and shown in the PWA (DESIGN.md "Credits spill", "Web
Push") at two levels: a forecast once projected usage crosses the line, and spending once a window
already reads full (2026-11-11). An account whose credits are spent to the monthly cap is never
spilled into (DESIGN.md, Routing).

**Done detection, ahead.** The forge is built: the leader reads each GitHub PR with its own `gh` and settles a merge (DESIGN.md, "PR status"). Linear Done (M4, if linked, polled). A session that ends with no PR
and a nonzero exit is `failed` since M4's _`failed` from exit status_, which fails its
dependents; a PR-less end with a clean or unknown exit is still `done` by `session`.

**Secrets (M4).** The first draft gave a fixed machine a Linear key, a VAPID key and a Proxmox
token. Under a moving leader there is no Proxmox token at all (M4 #17: the LXC daemons read
only their own container); the VAPID keypair and Linear key live in the store
(`settings:main`; DESIGN.md, _Scheduler_, "Settings record"). Linear polling is optional from day one, since the leader's forge read and daemon-local merge detection are the
primary done signals.

## Milestones

Each milestone ships something usable on its own and is cut into PR-sized tasks in the order
listed — the order is the dependency graph. _Exit_ is what proves it done, phrased as tests
where a test can say it. _Gaps_ are what the milestone deliberately leaves manual or broken, so
nobody files them as bugs. _Record_ names the DESIGN.md sections it folds into; the plan text it
replaces is deleted here in the same PR.

| M   | Ships                                               | One line                                            |
| --- | --------------------------------------------------- | --------------------------------------------------- |
| M1  | Visibility across machines, exclaves and accounts   | See pressure and quota everywhere; no scheduler yet |
| M2  | Routing + leadership                                | "spawn this in repo X" without picking a machine    |
| M3  | Durable queue                                       | Queue a block of work with deps and walk away       |
| M4  | Stacking, `/usage`, skills, Proxmox, alerts, Linear | Refinement, in waves                                |

### M1 — visibility (done 2026-10-15)

From the PWA, every machine with its exclaves and accounts, current pressure, the newest quota
observation per account, and history charts — without a scheduler. Landed as #71 (schema), #72
(exclaves), #73 (telemetry), #74 (`status`), #75 (`metrics`) and #77 (PWA), with fixes after.
Recorded in DESIGN.md _Presence & identity_, _Wire protocol_, _Daemon_ and _PWA_. Every exit
criterion has a test — pressure from the first registry push, a `status` gone with its socket,
the size and rate floors, a stray `~/.exclaves` line costing one exclave, an old daemon with no
`exclaves` still rendering, and `status` through the real DO — with two real daemons, each
status indexing its own blob and one account folded across both machines.

**Gaps, until later milestones close them.** No scheduler: you pick the exclave by hand and read
the pressure yourself. Quota comes only from Claude Code's own cached utilization per config dir
(session reports are M2, the `/usage` refresh M4), so an exclave shows whatever its last Claude
session left, with its observed-at — and nothing at all until one has run there. Proxmox node
view absent (M4); an LXC reports what `/proc` shows inside the container, with no cgroup or PSI
read yet.

### M2 — routing and leadership (done 2026-10-16)

A PWA spawn on `auto` lands on the machine and exclave the scheduler chose, with the decision
explained, and the role survives the leading machine going away. Landed by item ("M2 item N"
in commits and code comments):

| Item | What                                                                                                                                       | PR        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| 1    | The `scheduler/` library                                                                                                                   | #115      |
| 2    | Relay leadership: signed `roles`, nomination, `scheduler:term`, the term fence                                                             | #114      |
| 3    | `leader.ts`, the scheduler role                                                                                                            | #117      |
| 4    | `taskId` on `spawn`, `task_running`, `taskId` in `sessions`                                                                                | #112      |
| 5    | Session events and the `session-events` mod                                                                                                | #118      |
| 6    | The leader answering `queue` and `route-preview`, closing gap A (part 1); M2's `submit`, closing gap B (part 2); the PWA's `auto` (part 3) | #120–#122 |
| 7    | The kept `status`                                                                                                                          | #113      |

After it: gaps 1 and 4 (#127), M3's gate (#124), and MCP's `auto` on M2's `submit` (#131).
Recorded in DESIGN.md _Scheduler_ (leadership, the leader, requests, the library, `lost`),
_Wire protocol_ (Layer 2's scheduler ops, the frame table), _Local op socket_ ("Session
events"), _Presence & identity_ (the kept `status`), _Daemon_ ("Task ids"), _PWA_ (`auto`) and
_Threat model_ (signed `roles`, leader capture and the reader check).

Every exit criterion has a test: two real daemons and an `auto` spawn landing where its record
says, with the other machine's rejection in it, and a bearer-token holder's squatting socket read
as "leader unverified" with nothing sent to it (e2e — since M3's gate a squatter is never
nominated, so the case is a listed machine's seed without the PSK); a stopped leader replaced within one sweep
under a higher term, with `auto` greying and returning (relay + e2e); `not_leader` for a demoted
leader's dispatch and an unsigned `roles` never nominated (relay); `task_running` for a duplicate
task id (daemon + e2e); a session event reaching the leader's state, bound to the sender's own
pane (daemon + e2e); the leader's leg outliving `LazyRelay`'s idle window and nothing of it
surviving `follow` (daemon); and every filter reason, score component, stickiness case and
`quota unknown` rule over fixtures, with the layering test (scheduler).

**Gaps, until later milestones close them.** (The queue was in memory on the leader — a
leader change forgot `auto` tasks not yet dispatched. M3 item 3 closed that: the queue is the
relay's and the next leader takes it over; item 6 moved the PWA and MCP onto `store-put`.)
Deps, batches, caps, `pause` and the escalation and spill alerts have landed (items 4a and 5);
the PWA hears `queue-changed` and keeps a bounded poll as its fallback (item 6). An account nothing has observed yet is `quota unknown` and
gets no `auto` work until a reading lands: M4's `/usage` refresh timer (`daemon/src/usage-refresh.ts`)
gives every signed-in exclave one once its cache is stale, with no session needed.
Leader capture was visible, not prevented: a squatter's term held `auto` unavailable until its
socket went. M3's gate (Risks, _Leader capture_) has since closed it with the relay's
`SCHEDULER_LEADERS` allowlist.

The gaps cited by label elsewhere (A and B were item 3's):

- **Gap A** (closed, item 6 part 1): a term the daemon ended on its own — its leg's token
  rejected — stayed named at the relay, so `auto` looked available while nothing answered. The
  daemon now hands the role back (DESIGN.md _Scheduler_, "The leader").
- **Gap B** (closed, item 6 part 2): a placed task on a machine that stopped answering read
  `running` forever. It is now `lost` (DESIGN.md _Scheduler_, "The library", "`lost`").
- **Gap 1** (closed, #127): a reserved task whose machine disconnected before answering went
  back to `ready`, a possible twin. It is now `lost`, and back to `ready` only on that
  machine's launch-ledger proof (same bullet, and _Local op socket_, "Session events").
- **Gap 2** (looked at, open as a watch): terms climbing fast — deploy churn, not a nomination
  bug (Risks, _Leader churn_).
- **Gap 3** (closed, M3 item 6): a `submit` whose reply was lost could not be reconciled — the
  verdict said it may have queued and offered no retry. Enqueue is now a `store-put` of an
  app-minted id, so the retry re-sends the same task and a `version_conflict` reads as queued.
- **Gap 4** (closed, #127): a `lost` task waited for its own machine indefinitely, with no
  way to give up on it; it can now be cancelled (DESIGN.md "`lost`"), and since 2026-10-18 it
  fails `lost_expired` after 7 days lost (Settled defaults 14).

### M3 — durable queue (done 2026-10-18)

Queue a block of work with dependencies and leave: it runs, survives leader changes, and
finishes without anyone watching. Landed by item ("M3 item N" in commits and code comments):

| Item  | What                                                                                                      | PR         |
| ----- | --------------------------------------------------------------------------------------------------------- | ---------- |
| Gate  | `SCHEDULER_LEADERS`: the relay nominates only listed daemons                                              | #124       |
| 0, 0b | The schema: store frames, task records, the M3 ops, dependency semantics, record bounds                   | #130, #135 |
| Port  | The store port: unreadable records as values, write failures named, the pause slot, `refresh`             | #149       |
| 1     | The relay store: term-fenced writes, tombstones, caps, `store-changed`                                    | #165       |
| 2     | Task records sealed at rest, version binding, the app's store leg                                         | #161       |
| 4a    | The library's M3 states: admission, deps, batches, done detection, pruning                                | #164, #166 |
| 4b    | The daemon's `branch-state` emitter and `sessions` progress                                               | #168, #172 |
| Split | `leader.ts` split into adapters, requests and the term lifecycle                                          | #174       |
| 5     | Caps, `pause`/`resume`, `needs-input` escalation, credits-spill alerts                                    | #177       |
| 3     | The `QueueStore` adapter on the relay store, takeover over sealed records; expiry and the leader-kill e2e | #179, #180 |
| 6     | The PWA's Work screen, enqueue by `store-put` from the PWA and MCP, M2's `submit` removed                 | #183       |

After it: MCP's `cancel_task` wording (#181), the leader and builds in `list_machines` and the
PWA (#184), the relay logging only failures for scheduler traffic (#186), and the leader in the PWA's
Machines header (#188). Recorded in
DESIGN.md _Scheduler_ ("Leadership", "The store", "Task records and the app's store leg", "The
queue store", "The leader", "The library": states, deps, batches, caps, pause, done detection,
expiry, "Branch state"), _Wire protocol_ (the store frames, Layer 2's scheduler ops), _PWA_ ("The Work screen"), _MCP server_, _Security model_ and _Threat model_ (the
leader allowlist, the bearer token's store acts, prompts at rest, the term fence that is not a
PSK check, rollback closed by version binding and tombstones against token holders, not the
relay).

Every exit criterion below has a test, with the tier named in each; the takeover's merged half
and the verified leader running an unverified-era task were added at close-out.

**Exit.**

- Enqueue with no leader, then start a daemon: it leads, reconciles, and runs the task (e2e).
- Kill the leader between `spawn` and its verdict: the next leader finds the session by
  `taskId` and does not spawn again (e2e, 2026-10-18).
- Put an old sealed blob back at the current version: the reader rejects it on the inner
  version (scheduler + relay).
- A put with a stale term is refused `not_leader`; a bearer-token-only client can list and
  create but not overwrite or delete (relay).
- `after: opened` releases on the first `branch-state pushed` with a PR, `after: merged` only
  on `merged`; `pause` stops dispatch and keeps running sessions; `resume` continues (scheduler).
- A task that does not decrypt, or whose version mismatches, is skipped and reported, never
  fatal, and is still in the store after the takeover (scheduler).
- A leader that takes over after a gap settles a task whose session ended with an open PR as
  `awaiting-merge`, and one whose branch merged meanwhile as `done` (scheduler + daemon).
- A `failed` or `cancelled` predecessor fails its dependents; a cycle fails every member
  (scheduler).
- A create past the create cap is `too_large`; a leader write that would not fit cuts the
  decision and lands (relay + scheduler).
- `relay/test/layering.test.ts` still passes with the store in place (relay).
- An app enqueues by `store-put` with the leader unverified or absent, and the task shows
  `queued` and is run by the next verified leader; the leader's `queue-changed` reaches an app
  and one an app seals does not (e2e, pwa + relay).
- `mark-done` finishes a running task as `manual` and closes its session first; `pause` and `resume`
  show as `holds` in `queue` (e2e). A leader's nudge, an app's `queue`
  fetch it prompts, the leader's answer and its dispatch log no `wire` line (relay).

**Gaps.** No stacking: every task starts from the default branch, and `TaskSpec.base` stays
unset. Linear is not consulted; done comes from local
merge detection, the session ending, or manual marking. Quota is still session-reported (until
M4's `/usage` refresh; closed 2026-10-20).
Batches and hand-declared deps have no authoring surface: the library, the record and the leader
support them, but neither the PWA nor MCP writes them. A full `task:` listing in one frame is
unchecked on the iOS WKWebView app leg (DESIGN.md, "The store", _Send size_); paging through the
reserved `after`/`next` is the fallback.

**Record.** DESIGN.md _Scheduler_ (store, states, takeover), _Security model_ and _Threat
model_ (the bearer token's app-leg store access, prompts at rest, rollback closed by version
binding against token holders), _Wire protocol_ rows, _Presence & identity_ (each machine's build and last update
report now reach apps, #184; the registry push's shape is otherwise unchanged).

### M4 — refinement

M4's items are **not independent**. The M3 review (2026-10-18) found four real dependencies in
the code, so M4 runs in waves:

- Auth health needed the `/usage` refresh to spike its signal; the spike (2026-11-12) moved the
  signal to the credential store, so it now needs only Web Push.
- Web Push and Linear need `settings`.
- Stacking and Linear need an authoring surface. Built (wave 1, 2026-10-23): MCP and the PWA
  write `deps`, `batch` and `linear` (below).
- The disk and auth alerts need Web Push (built).

Each item still lands as its own PR with its own DESIGN.md subsection. Budget one follow-up PR per
item: every M3 item needed one within hours.

**Every _Decided_ entry below was settled by the owner on 2026-10-20** (the M3 review's R8). Each
started as the review's recommendation; where the owner chose otherwise, the entry says so. The
numbers (#) are the review's owner-decision list; #7 and #13 lapsed with the OAuth poll, #1, #2
and #20 were settled earlier, and #21 was added in the same session. #22 (junk under `account:`,
found after store rules v2 landed) was settled by the owner on 2026-11-12.

**Order.** Wave 0 settles the seams the items share. Wave 1 is the items nothing else in M4 has to
precede. Wave 2 waits on the wave-1 item named. _Later_ is deferred by the owner (2026-10-25),
not blocked: nothing in M4 waits on it, and whether it is built at all is decided once the rest
of M4 has landed.

| Wave  | Item                                                               | Depends on                                                             | Size                     |
| ----- | ------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------------ |
| 0     | Store rules v2 (relay) — **Done**                                  | the review's S4 store bounds; #29                                      | —                        |
| 0     | One schema PR for every M4 shape — **Done**                        | the owner's calls below                                                | —                        |
| 0     | Daemon seams and test infrastructure — **Done**                    | the review's splits of `scheduler.ts`, the PWA store and MCP's enqueue | —                        |
| 0     | #28 (the seed prompt on stdin) and #29 (relay security) — **Done** | —                                                                      | —                        |
| 1     | Authoring surface (new) — **Done**                                 | —                                                                      | M                        |
| 1     | `/usage` refresh (was: OAuth quota poll) — **Done** (PR #249)      | — (spiked 2026-10-20)                                                  | S–M                      |
| 1     | Skills filter — **Done**                                           | —                                                                      | S; M with project skills |
| 1     | Account records — **Done**                                         | store rules v2                                                         | M                        |
| 1     | Fleet quota record — **Done**                                      | store rules v2                                                         | M                        |
| 1     | CLI `auto` — **Done**                                              | MCP's enqueue split out                                                | S–M                      |
| 1     | `failed` from exit status (new) — **Done**                         | —                                                                      | S–M                      |
| 1     | Asleep machines on the Work screen (new) — **Done**                | —                                                                      | S                        |
| 2     | Spawn defaults to the scheduler (**Done**)                         | account pins (PR #303); keyless `auto` for MCP (**Done**)              | M–L                      |
| 2     | Stacking — **Done**                                                | authoring surface; #28                                                 | L                        |
| 2     | Auth health — **Done**                                             | Web Push (built); spiked 2026-11-12                                    | M                        |
| 2     | Traits: core — **Done** (#406)                                     | auth health's status lists (shape to copy)                             | M–L                      |
| 2     | Traits: probes — **Done** (#409)                                   | traits core                                                            | M                        |
| 2     | Traits: keep free — **Done** (#414)                                | traits core                                                            | S                        |
| 2     | Linear — **Withdrawn** (2026-11-26, docs/orchestrator.md §2)       | settings; authoring surface                                            | L                        |
| 2     | Successor (new) — **Done** (#408, #416, #425, #429)                | account records; fleet quota record; Web Push                          | M–L                      |
| 2     | Not before (new) — **Done**                                        | amending a waiting task (built)                                        | M                        |
| Later | LXC pressure view (was: Proxmox node view)                         | —                                                                      | S                        |
| Later | Proxmox node view (follow-up)                                      | LXC pressure view; reopens #17                                         | M                        |

**Wave 0.** Owned by the review's relay and daemon sessions, not planned here in full:

- **Store rules v2** — **Done**, one relay PR before any new prefix:
  - a per-prefix tombstone flag, off for deterministic keys;
  - per-prefix caps sized so caps plus singletons fit `MAX_RECORDS`;
  - a delete policy per prefix;
  - the write floor (creates, and overwrites where the term fence does not cover them) on the
    daemon leg for any prefix that is not term-fenced, with store frames handled only after
    register;
  - singleton prefixes (`queue:`, `quota:`) accept one key (`queue:pause`, `quota:fleet`), so a
    cap of one cannot be squatted;
  - `store-changed` fanned out to apps for app-writable prefixes (today it reaches only the
    leader);
  - the new prefixes.

  M4's first app-side `store-list` (`account:` on open) means any `store-list` rate bucket must be
  per prefix, or it throttles that list against takeover.

  _As built (2026-10-20):_ each `STORE_PREFIXES` rule carries `appCreate`, `appWrite`,
  `termFenced`, `daemonCreate`, `deletes` (`leader` | `never`), `tombstone` and `cap`, and
  `relay/src/store.ts` names no prefix. New prefixes `settings:` (leader only, #9), `account:`
  (apps and registered daemons, #14) and `quota:` (registered daemons); deletes refused on all but
  `task:` (#8). Caps: 128 / 1 / 8 / 64 / 1 (`task:`, `queue:`, `settings:`, `account:`,
  `quota:`), 202 of 256. Store frames on `/daemon` before an accepted register are
  `forbidden`, reads included. `store-changed` goes to the leader for any write its term socket
  did not make, and to other apps for `account:` writes, which the PWA's account store re-reads
  on. Both list floors are per prefix, and the bucket's refill moved 4 s → 8 s so
  every prefix listed full stays about half the free daily reads. The ciphertext caps were
  already measured in bytes on the relay since #29; nothing else enforces them on untrusted
  input. Residual: with deletes refused, a token holder's junk under `account:` or `quota:` holds
  its slots until an operator edits the DO's storage (DESIGN.md Threat model, item 3).
  DESIGN.md _Scheduler_, "The store", is the record.

- **One schema PR**, every M4 shape in `types.ts` and `parse.ts` at once. **Done** 2026-10-20;
  DESIGN.md _Wire protocol_ ("M4's shapes landed ahead of their items") records each shape and
  what an older peer does with it. Where it differs from the sketch here:
  - the stacked base's branch is not a `TaskSpec` field: decided #4 makes it the predecessor's
    own `Task.branch`, so `TaskSpec.base` stays a placement and the leader holds that branch to
    `isBranchName` before it sends `baseBranch`;
  - the exit status rides `TaskProgress.exit` (the `sessions` reply's `progress` and the launch
    ledger), not `ended` or the session event, whose hook runs before the pane dies;
  - auth in `MachineStatus` is `ax`, the expired exclaves' indices, never trimmed;
  - `push-subscribe` is in `SCHEDULER_OPS` (10 s `OP_TIMEOUT_MS`); a leader that predates it
    answers `invalid_request`;
  - push subscriptions, the VAPID key pair and the Linear key are one `settings` record.

  Store rules v2, above, accepts the prefixes.

- **Daemon seams.**
  - An injectable `httpFetch` and clock through `startDaemon`, the leader and telemetry. Without them
    auth health, push, Linear and Proxmox can be tested only at the unit tier.
    **Done** — `now`, `httpFetch` and `probe` in `RunOpts` (DESIGN.md, Daemon, "Seams").
  - `probe` passed through `startDaemon` to telemetry. **Done**, with the clock.
  - `run.ts`'s wiring split into a capabilities list and a collector registry. **Done**
    (DESIGN.md, Daemon, "Wiring"). The registry reaches into `telemetry.ts` too: each source is one
    `TELEMETRY_COLLECTORS` entry, so the Proxmox readers are each one more. (The `/usage` refresh
    adds none: it refreshes the file the `cache` collector already reads.)
  - `e2e/e2e.test.ts` split by area. **Done** — one file per area behind `startSuite` (docs/development.md).
  - A credentials fixture, a helper that pushes a feature branch to the fixture's origin, and a
    push-endpoint stub. **Done** (docs/development.md).

**Items.**

- **Authoring surface (new, M3 review R3) — Done (2026-10-23).** MCP and PWA fields for `deps`,
  `batch` and a Linear link. The library, the record and the leader supported all three, and the
  app client bounds a batch index at `createTask`; this item is the clients that write them. MCP:
  `spawn_session`'s `after`, `until`, `linear`, `pin` (a machine, an account or both — the M2
  placement restriction; added 2026-10-23, the account form replacing the exclave one 2026-10-25)
  and `avoid` (machines to keep it off), and `queue_batch`; `seance spawn` takes the
  same placement as `--machine`, `--account` and `--not` (DESIGN.md "`pin` and `avoid` on a spawn"). PWA: the
  auto form's AFTER tile (and, until 2026-10-29, a BATCH tile), the settle-on-report switch (and, until 2026-10-27, a Linear field), and Follow
  up on queue rows. DESIGN.md records both ("MCP server", "PWA"). Exit, met in `e2e/authoring.test.ts`: a task enqueued from MCP
  with an `after: opened` dep and a batch, and one from the PWA with the dep, is stored with them
  and held `blocked` until its predecessor is done.
  Linear's own relations are not read yet: that is the Linear item below.
  - _Decided (#21), done by self-report:_ a task can stay open past its merge until its own
    session says it is done — "after X is in prod" is X's session merging, watching the deploy
    and then reporting. Three shapes, all in the schema PR:
    - a `done` session-event state, bound to the sender's pane by peer pid like every session
      event, so a session can finish only its own task;
    - a per-task `until: "merged" | "reported"` (default `merged`). Under `reported` a merge is
      recorded but does not settle the task; its session's `done` report, `mark-done`, Linear Done, or a session ending clean with no PR does;
    - `after: "done"` beside `opened` and `merged`, released by the predecessor's `done`
      whatever settled it.

    The authoring surface writes all three, and a client writes `until` or a `done` edge only
    to a leader advertising `CAPABILITIES.reportedDone`. It is the first act session events
    gain beyond ingest, so it is a threat-model change: DESIGN.md records it (_Local op socket_,
    "Session events", and _Threat model_). The daemon notes the report in its launch ledger and
    forwards it whatever the task's `until`; the leader settles a `reported` task, or (amended
    2026-11-17) a `merged` one holding no PR, from the machine it was placed on, and ignores it
    otherwise. The slot is freed at the report while the
    session may still run, and a session that cannot call the tool (a permission prompt, plan
    mode) is settled by `mark-done`. A session that lies about being done can do no more than one
    that exits. `mark-done` stays the manual override.
- **`failed` from exit status (new, M3 review R3).** Today a session that crashes with no PR
  settles `done` by `session`, and `done` releases every edge (`released` in
  `scheduler/src/deps.ts`). Under stacking its dependents would start on a branch with nothing
  pushed. The daemon already sets `remain-on-exit` on a spawned window, so `pane_dead_status` is a
  cheap source. Carry it in the launch ledger or in `ended`, so the event path and the sweep
  agree. Exit: a session that exits nonzero with no PR is `failed` and fails its dependents; one
  that exits zero is `done` (scheduler + daemon).

  _As built (2026-10-21):_ **Done.** The premise was half right: `remain-on-exit` was on only
  while a spawn waited for registration, then off, so a registered session's pane closed with its
  status. A task window now keeps `remain-on-exit failed` (changed to `on` on 2026-10-27, below); the status rides the ledger and
  `progress` (`TaskProgress.exit`), noted before the dead pane is closed by every `sessions`
  reply. The leader settles a PR-less `ended` from a machine advertising `exitStatus` by that
  machine's next answer, asked at once and then every pass until the session is gone (at most
  `endingTimeoutMs`, 5 min, then it settles as if no exit were known — once a check out has
  answered and a read begun after it still lists the session; a machine that is not connected
  settles on the deadline alone, never `lost` at the defaults), so the event path and the sweep are one path; a nonzero exit (a signal death as `128 + signal`) fails the task `session_failed`. DESIGN.md, _Daemon_, "Exit
  status", records the rest and what was rejected. _Follow-up (2026-10-26):_ the failure carries
  the status as `failure.exit`, so the PWA and `get_queue` say how the session ended — "killed
  (SIGKILL), possibly out of memory" for 137, a signal's name for the others macOS and Linux number
  alike ("ended on SIGTERM (status 143)": only SIGKILL claims a kill), "exited with status N" otherwise —
  instead of "exited with an error". Under `until: "reported"` it says "did not report done" for "reported no pull request".
  _Follow-up (2026-10-26):_ on Linux with cgroup v2 the daemon checks a 137 against the
  kernel's `oom_kill` count for the session's own cgroup, sampled while it lived, and the failure
  carries the verdict as `failure.oomKill`: "out of memory (the kernel's OOM killer fired as it
  died)" (only when sampled and judged within ten minutes of the death) or "not by the kernel's
  OOM killer" in place of "possibly out of memory", which stays for macOS, an unreadable or
  vanished cgroup (a per-pane tmux scope), a rise with a stale sample or a late check, another pane's
  sample, and older daemons.
  DESIGN.md, _Daemon_, "Exit status", records what the count proves on a shared cgroup.
  _Follow-up (2026-10-27), landed:_ a window closed from outside (`kill-pane`, `kill-window`,
  `kill-server`, a reboot) no longer settles `done`. The window keeps `remain-on-exit on`, so a clean
  exit's 0 is noted too, and a per-pane `pane-died` hook records the status server-side before it closes a
  clean exit's pane. A launched task whose pane is in no listing, with no exit and no close of the
  daemon's own, is noted `vanished` (`TaskProgress.vanished`), and the leader settles it `failed`,
  `session_closed` when no PR, merge or report is known; its dependents fail and Continue is offered.
  No capability: an older leader reads it as `done`, as before. DESIGN.md, _Daemon_, "Window closed from
  outside", records the tmux behaviour verified, why no global hook, and the residuals.

  _Gaps found 2026-10-22, closed (follow-up, 2026-11-12):_
  - The deadline and disconnect settles call `ended(task, undefined)`, so a PR the daemon noted
    in the ledger (`progress.prUrl`) but the leader never recorded settled `done` by `session`,
    not `awaiting-merge`, and released `after: "merged"` dependents early. The recorded fix
    direction, settling from the machine's last `progress` entry read, proved unnecessary: every
    read that answers for a live session already absorbs its `progress.prUrl` into the record
    (`settlePlaced` → `progressed`), so no read the leader keeps could hold a PR it lacks. The hole
    was narrower than "the PR rode one event": the claude mod already re-sends its last seen PR on
    `ended` (`lastPrUrl`, `claude-mods/session-events/hooks/register.ts`), so the daemon's `ended`
    lacked the PR only when the event that carried it was lost (a relay hiccup, a failover) and the
    mod's `ended` carried none (its tracker is per hooks-worker process, so a respawned worker
    holds no `lastPrUrl`). An `ended` the hook never sent at all reaches the leader only as the
    pane-gone backstop, which carries no PR and which this fix does not touch. The PR-less `ended`
    was then deferred for the exit and the machine went before any read. _As built:_ the daemon's `ended` now carries the PR its pane's own launch
    noted (`EndedTasks.notedPr`; the session's own report, never a continuation's `continuedPr`), so
    the leader settles `awaiting-merge` on the event, never deferring. No wire or leader change: an
    older leader already settles an `ended` carrying a PR that way, a PR it holds is no write, and a
    task that fell back to an older of several PRs keeps it (`reportedPr`). An older daemon's machine
    keeps the gap until it updates.
  - A spawn that times out before claude registers and then dies untitled got no status (harvest
    takes only titled panes; reap closes it). Found already closed: the `pane-died` hook of
    2026-10-27 is set by `armTask`, which runs after a timed-out registration too, so the death is
    recorded server-side and harvest notes it from there; reap's close (`closing` first) keeps it.
    A test pins it (`daemon/test/spawn.test.ts`).

- **Continue a failed task (new, 2026-10-26; widened 2026-10-27).** A task that failed `session_failed` (an OOM
  kill) leaves its worktree and its conversation on disk, and the only remedy was a new task from
  scratch. A **Continue** action queues a new task that resumes the conversation (`claude --resume <id>`)
  in the same worktree.
  - _Decided:_ a new task linked by `TaskSpec.continues { task, at }` (the old task stays `failed`,
    and its dependents stay failed); a new mode value `"continue"` as the forward-compat gate (an
    older leader's parser refuses it, so the record is held unreadable instead of spawned as a fresh
    worktree); exact-target routing (only the `(deviceId, exclave, clone)` of the old assignment, only on
    a daemon advertising `continueTask`); the cwd resolved from the daemon's own launch ledger, never from
    the wire; a spawn sealed by the scheduler only (the local socket and every other `from` refused
    `not_continuable`); a brokered enqueue allowed, so keyless `seance mcp` works; a CLI,
    `seance continue <task-id> [--prompt …]`, that enqueues through the scheduler (a hand-run
    `claude --resume` is untracked by design); a stale worktree lock in Claude's own
    `claude session … (pid N start …)` form with a dead pid unlocked, any other lock refused; manual only, for
    `session_failed` alone (not `here` runs, not an automatic continue after an OOM kill). Surfaces: the
    PWA's failed card, MCP's `continue_task`, the CLI.
  - _Follow-up (2026-10-27), landed:_ a `ready` continuation expires `continue_expired` after 4 days, a task
    cancelled after placement is continuable (`continueCancelled`), the offer moves to the newest landed
    continuation and the daemon refuses an older task whose worktree a later launch noted, and the seed is
    worded from the old note's exit. A continuation still waiting withholds the offer and shows on the old
    card ("Continuing as … · waiting"), client-side from the listed tasks' `continues`.
  - _Fix (2026-10-27), landed:_ `--continue` missed a worktree spawn's conversation (Claude can file it
    under the clone's project), so every task spawn now runs `--session-id <uuid>` of the daemon's own,
    noted in the launch ledger, and a continuation runs `--resume <that id>`; gated on
    `continueSession`.
  - _As built:_ DESIGN.md, _Daemon_, "Continuing a session", records it and what was rejected.

- **Asleep machines on the Work screen (new, 2026-10-26) — Done.** A task placed on a laptop whose
  lid closes keeps reading "It's waiting for input on laptop · default" until
  `lostAfterMs`, then "Lost on … — its machine went away 16m ago" under _Needs you_, though
  nothing is lost and nothing can be answered: the machine is asleep. Decided with the design
  session of 2026-10-26; lands as one PWA PR, and DESIGN.md _PWA_, "The Work screen", takes it
  over.
  - _Decided, a derived view, not a state:_ the leader's states stay as they are (`lost` after
    15 min, Settled defaults 10). The PWA derives "asleep" per row from the task's machine: a
    `reserved`, `running`, `needs-input` or `lost` task whose assigned (or reserved) machine is
    listed and not `connected` says so in its headline — "It's waiting for input on laptop
    Pro · default — its machine went to sleep 14m ago" (`running`: "It's running …",
    `reserved`: "Starting …", each with the same clause; `formatSeen` words the age, as the
    `lost` line does today). A `lost` task on such a machine is headlined "Asleep on laptop
    Pro · default — its machine went to sleep 22m ago", with the body "Settles when its machine
    wakes; cancel or mark done to give up on it" — the leader's `lost` is that very judgement,
    and its one remedy from the phone is giving up. "Lost" stays for a `lost` task whose machine
    is listed and `connected` — "Lost on … — its machine is back but hasn't answered for it
    yet", true both of a machine genuinely back (its next `sessions` pass settles the task) and
    of a dark wake's zombie socket (a failed delivery re-marks it within seconds) — and for one
    whose machine is no longer in the registry, which keeps today's wording from `absentSince`.
    `awaiting-merge` carries no clause: the leader reads the merge with its own `gh`. Rejected: a
    new task state, or a per-pass `absentSince` on running tasks — a store write per absent task
    per pass, for a label, where the leader's absence clock is in memory by design (DESIGN.md
    "`lost`"); a PWA-side hysteresis on `connected` — per device and per reload, it delays the
    truth for the person who just opened the lid while the Fleet screen beside it has already
    flipped.
  - _Decided, the signal:_ `Machine.connected` as the PWA's own `RelayClient` derives it (the
    relay's live-socket flag, overridden by this client's proven-offline marks) — the signal the
    machine card's "asleep" already reads, never the relay flag alone. Why: `connected` is held
    per app-role client, and a client's marks come only from its own failed deliveries, so the
    leader, the daemon's broker (`list_machines`) and the PWA can disagree for minutes (DESIGN.md
    _Presence & identity_, "Every app-role client holds its own marks"). The leader's
    `#connectedIds` is not on the wire, exporting it is a per-pass write, and the PWA's own view
    is the one that agrees with the rest of its screen. Accepted: a dark wake — a laptop
    registering, or sending one `status` beat, and sleeping again; measured 2026-10-26 at
    14:04:48 and 14:21:45 UTC — clears every reader's mark, so the clause disappears for the
    moments until a delivery fails (the leader: ≤ 10 s) or the sweep closes the zombie socket
    (≤ ~2.5 min); the machine card flickers identically, and the fix for that is not in the
    PWA.
  - _Decided, "since":_ when the machine was last heard from — `lastHeardAt(machine)`, the later
    of `lastSeen` and the kept `status.at` (`shared/src/status-reader.ts`, beside `liveStatus`),
    shared by the Work card, the machine card's "asleep · last seen" and the machine picker's
    "offline · <age> ago". The sweep stamps `lastSeen` with the last heartbeat, so once the
    socket is closed it is within one beat of the sleep; but while the relay still lists a slept
    socket — the window a proven-offline mark exists for — `lastSeen` is the register's time,
    hours or days old on a machine that was simply up, and today's card says "last seen 3d ago"
    of a machine that slept three minutes ago. The daemon's `status` beat, kept with the entry
    when the socket goes, is at most a beat older than the sleep in both windows. Not
    `absentSince`: the leader's clock starts a pass after its own view flipped (minutes after
    the sleep), exists only on `lost`, and reading it for one state and `lastSeen` for another
    makes the same card change its mind at the 15-minute mark.
  - _Decided, Needs you:_ an asleep task stays in _Needs you_ — opening the lid is the action,
    and "Running" would read as progress — ranked after what can be answered from the phone now:
    escalated and live, `needs-input` and live, `needs-input` on an asleep machine, then `lost`.
    Rejected: an "Asleep" section — sleep is the machine's property, shown on the Fleet
    screen, and a section that empties the moment the lid opens moves every row mid-glance. The
    header's attention dot and the row's dot are unchanged, and so is `get_queue`: it lists raw
    `state` and placement, and a model reads `connected` from `list_machines`.
    _Reversed after use (2026-10-26):_ ranked low in Needs you, an asleep row still read as
    something to answer now. Asleep tasks now get their own collapsed "Asleep" section below
    Waiting, and leave the running count and the attention dot.

  _As built (2026-10-26):_ **Done**, in two PWA changes: #316 built `lastHeardAt` beside
  `liveStatus`, `machineAsleep` and the headlines in `pwa/src/decision-view.ts`, the body and
  ranks in `pwa/src/work-view.ts`; the follow-up replaced the ranks with the collapsed Asleep
  section (`work-view.ts`, `components/work.tsx`) and `needsAttention`. DESIGN.md _PWA_,
  "Asleep machines on the Work screen", is the record.

- **"Last seen" off the PWA (new, 2026-10-26) — Done.** Raycast's cached-list age and every
  `seance mcp` "last seen" (`list_machines`' `lastSeen`, the despawn not-connected refusal,
  `auto`'s offline-pin note) still read the register's `lastSeen`, so they said "3d ago" of a
  machine that slept minutes ago. Exit: they read `lastHeardAt` like the PWA.

  _As built (2026-10-26):_ **Done.** `daemon/src/mcp.ts` and `auto.ts` format `lastHeardAt`;
  `list_machines` keeps the `lastSeen` key, its value now the heard time (the tool description
  says so). The brokered path carries `status` (`parseMachines`), so it agrees. Raycast's
  `PickerMachine` takes the live `status`, and the registry cache folds `lastHeardAt` into its
  existing `lastSeen` key rather than storing `status`, so an older cached entry still parses.

- **Stacking** — **Done** (2026-11-16). A dependent task's worktree starts from its predecessor's
  branch; an unresolvable base fails `base_not_found`. DESIGN.md is the record: _Scheduler_,
  "Stacking" for the leader's half (#4's predecessor, #15's leader hop, `base_unsupported`,
  `noBase`, the distance score, the failure), and _Daemon_, "Stacked worktrees" for the daemon's
  (#3's worktree, the fetch keyed by branch, #15's daemon hop, the preamble). #5 stands: no
  transcript path, the PR is the handoff. Gap: a rebase after the predecessor changes is manual
  ("Stacked rebases", below).
- **`/usage` refresh** (decided 2026-10-20; replaces the OAuth quota poll, whose proposals #7 and
  #13 lapse with it; **Done** 2026-10-20 (PR #249), recorded in DESIGN.md, _Daemon_, "Usage refresh") — `daemon/src/usage-refresh.ts` runs
  `claude --safe-mode --no-session-persistence --output-format json -p /usage` with the exclave's config dir, and Claude
  Code refreshes `cachedUsageUtilization` in place. The daemon reads no token, calls no endpoint
  and never refreshes a login: Claude Code does all three under its own rules, so the
  rotating-refresh-token hazard that made the poll read-only is gone. Measured on 2.1.304:
  - _Free._ `total_cost_usd: 0`, zero tokens, `num_turns: 0`. It does write a transcript, though (an earlier
    note here said none): one per run under `projects/<home slug>/`, about 135 a day per exclave,
    89–96% of every machine's transcripts by 2026-11-11 and swamping `/resume` and every transcript
    tool. Hence `--no-session-persistence` (2.1.322: the cache still moves, no file lands).
  - _Debounced by Claude Code._ `/usage` answers from the cache while `fetchedAtMs` is under 60s
    old and asks the endpoint only past that, so concurrent refreshes of one config dir reach the
    endpoint at most once a minute.
  - _But a process is not cheap._ About 330–390 MiB peak and 5–8s wall with `--safe-mode`,
    about 490 MiB and 7.5–8.5s without (hooks and MCP servers start). Even a run the debounce
    answers from the cache costs the whole process. Hence the rules below.

  Rules:
  - **Never spawn inside the debounce.** The daemon reads `fetchedAtMs` itself (the `cache`
    collector already does, memoized on mtime) and spawns only when it is older than
    `quota.staleAfter`, never under 60s. `fetchedAtMs` is the debounce marker; there is no second
    one of ours.
  - **`--safe-mode` always**: smaller, faster, and no user hook, plugin or mod runs — including
    session-events, which would otherwise report from a process that is not a session.
  - **`--no-session-persistence` always**: a refresh is not a conversation, so it leaves no
    transcript. The result is the cache file, never the session.
  - **One spawn at a time per daemon**, with a timeout and a kill: an LXC cannot carry ten
    400 MiB processes.
  - **Triggers**: a session event from the exclave (a session there has spent quota) and a
    `quota.staleAfter` timer for an exclave with none, both subject to the staleness check.
  - **A built env, never the daemon's**: `HOME`, `PATH`, `USER`, `LOGNAME` and
    `CLAUDE_CONFIG_DIR` for a non-default exclave. Without `USER`/`LOGNAME` the macOS keychain
    lookup fails silently and `/usage` prints the `/cost` view with `is_error: false`. The
    service-delivered credential stays out as in `exec.ts`; `claude` is argv-array exec,
    resolved by bare name.
  - **The cache file is the result, not stdout.** A run past the debounce that leaves
    `fetchedAtMs` unchanged failed, whatever it printed; the daemon logs it once and backs off to
    the timer. Failure is quiet and non-fatal.
  - **Retire the `session` source in the same work.** The cache becomes the one source: drop the
    mod's `session.measure` tap, `SessionQuota` and `session-quota.json`, and stop emitting
    `s: "session"` (and drop the never-emitted `oauth`). Parsers keep accepting `session` until
    every daemon has updated: a status from an older daemon still carries it, and refusing it
    would cost that machine its quota. DESIGN.md "Session events" and _Daemon_ "Telemetry" are
    rewritten with it.

  Exit: an idle signed-in exclave's quota is never older than `staleAfter` while the daemon
  runs; no exclave is spawned for twice inside 60s; a failing refresh is quiet (daemon, with a
  `claude` stub that writes or leaves the cache).

  As built: `quota.staleAfter` is the config key `quota.staleAfterMinutes` (default 10; under 1
  refused, the repo's unit-in-the-name convention, like `reap.intervalHours`); the timer checks
  every minute, so a healthy exclave is at most `staleAfter` plus a minute plus a run old — plus the runs queued ahead of it on the process-wide lane (each up to the
  timeout, 60 s, then SIGKILL after 5 s) — and unbounded while its runs fail (backed off for
  `staleAfter` per attempt, state process-wide so a config reload does not reset it, nor shorten
  a backoff already running: its `retryAt` was set from the old `staleAfter`).
  `session-quota.json` is left on disk unread rather than deleted.

- **Skills — Done (2026-10-25).** Hard filter on a declared skill or any `/name` token the
  inventory knows, project skills (`<repo>/.claude/skills/`) on `RepoEntry` checked clone ×
  skill, unknown names passing (#19, revised 2026-10-25: any `/name` token counts, and prompt
  detection stays beside a declared skill; every known token is required); recorded in DESIGN.md, _Scheduler_ "Skills filter" and
  _Daemon_ "Exclaves". The autocomplete landed first (PR #167; DESIGN.md, PWA). Still out:
  plugin skills (`plugin:name`) and legacy `commands/*.md`, which pass as unknown names.
  _Decided (#20):_ #128 (penalise the default exclave's account) is parked, to be redone as a
  flag on the account record once those land.
- **LXC pressure view** (was: Proxmox node view; S, was M–L) — read by the LXC daemons, folded
  into their own `status`. An injectable `HostProbe` reaches telemetry through `startDaemon`;
  missing are the cgroup and PSI readers, each one more `TELEMETRY_COLLECTORS` entry.
  _Decided (#17):_ no Proxmox API and no token — only what the container itself sees (its cgroup
  limits and PSI). The review proposed a read-only PVEAuditor token with a pinned certificate;
  the owner chose to hold no Proxmox credential at all, at the cost of a node-wide view:
  pressure from neighbouring containers is invisible except as this one's PSI.
  - _Deferred (2026-10-25)_ to the end of M4, with the node view below. The owner has not
    decided whether to build it at all; that is decided then.
  - Keep its `status` fields container-scoped (this container's limit, usage, PSI), never named
    as the host's, so a node view lands beside them instead of repurposing them under older
    daemons.
  - _Follow-up, not decided: a Proxmox node view._ What only the API adds is which neighbour
    and the node's headroom, for routing across nodes. It reopens #17: a read-only PVEAuditor
    token with a pinned certificate held somewhere, which is a threat-model change (where the
    token lives, what a leak reveals: the node's whole inventory). Open with it: who polls — one
    daemon per node or the leader, not every LXC — and where a node-level reading lives, since
    `MachineStatus` is one machine reporting itself.
- **Linear** — key in `settings`; relation-derived deps and Done as a done signal. Needs settings
  and the authoring surface. _Withdrawn by the owner (2026-11-26), before any of it was built:_ an
  orchestrator session holding the tracker's tools writes the edges from the issue's relations, keeps them
  current with amend deps (which a read at admission could not), and marks a task done when its issue
  closes, so the leader holds no tracker key (docs/orchestrator.md §1, §2). `SettingsRecord.linearKey` stays
  an unused slot and `doneBy: "linear"` a value the parser knows and nothing writes. What was decided
  (#18), kept for the record:
  - Only `blocks` / `blocked by` count; `related` and `duplicate` carry no order.
  - A blocks B maps to B `after: "done"` on A (#21; the authoring surface now writes the edge and
    `until`), so a block behind a deploy works when A is `until: "reported"`, and is a merge otherwise. Not `opened` (every block would stack) nor
    `merged` (a deploy could not be waited on).
  - Linear Done against an open PR settles the task as a manual mark-done would, with a new
    `doneBy: "linear"`: a person closed the issue, so its dependents release. A later merge
    changes nothing.
  - The leader reads relations once, at admission, and writes them into `deps`. A relation added
    or removed in Linear afterwards does not move a queued task, which keeps one write path for
    deps.
- **Account records — Done (2026-10-25).** `account:<hmac>` in the store, app-writable, holding
  `{ accountId, alias }` sealed to `"app"` under op `account`; the PWA's account card renames, and
  every client shows alias, else email, else short id. The key derivation, the reader's rules
  (version bound to the relay's, `accountId` hashed to the key), the rename's compare-and-set and
  what the key reveals are DESIGN.md _Scheduler_, "Account records". Exit, met in
  `e2e/accounts.test.ts`: an alias set in one client shows in another through `store-changed`, a
  record whose `accountId` does not hash to its key is ignored, and an old blob put back reads
  unreadable rather than as the old name. `seance mcp` and Raycast show them too: DESIGN.md "Account listings" and the Raycast "Scope is spawn" note.
  - _Correction (R2), deleting an alias:_ the relay tombstoned every prefix apps could create
    into, and a standing tombstone refuses every put for 30 days. Account keys are a deterministic
    HMAC, so under those rules a token holder's delete would have blocked that alias for 30 days.
    Store rules v2 resolved it by #8 below: no delete, no tombstone; `account:` is accepted.
  - _Decided (#8):_ refuse deletes on `account:`, `quota:` and `settings:` as on `queue:`, with no
    tombstone; clear by overwrite.
  - _Decided (#14):_ DESIGN.md records the HKDF salt, label and input. `termFenced: false` gives
    every `/daemon` socket an app's rights on `account:` — create and overwrite, never delete
    (#8) — and that is accepted: a daemon socket needs a signed register on top of the bearer
    token, so it is harder to open than the app leg that already has those rights, and a writer
    without the PSK writes only records whose `accountId` does not hash to their key.
  - _Decided (#22) by the owner, 2026-11-12: (c)_, junk under `account:`. A bearer-token holder
    can create junk keys under `account:` up to its cap of 64, and with deletes refused (#8)
    nothing in the product removes them, so while they stand the fleet can alias no account it
    has not named already (DESIGN.md _Threat model_, item 3, records it as an accepted residual). `task:` has `discard` for the same junk (M3
    review S2); `queue:` and `quota:` take one key each, so they cannot be squatted. Records
    sealed under an old PSK are unreadable the same way, and stay for the same reason: a PSK
    rotation orphans every `account:` record (it no longer opens), each holding a cap slot that
    deletes cannot free, and the account key derived from the new PSK maps to new keys. Options:
    - **(a) a leader-only purge op** for unreadable `account:` records, shaped like `discard`:
      sealed `from: "app"`, parsed by its own parser, checked against `schedulerGuard`, at the
      version an app listed it under, audited. It refuses every readable record (`conflict` if
      the record changed since) and writes no tombstone. The relay's `account:` rule then allows
      a delete on the leader's term socket only, so this reopens the deterministic-key delete #8
      avoided. It also reopens rollback: a deleted key restarts at version 1, so an old genuine
      version-1 blob a token holder kept (each ciphertext is listable while it is current, so a
      holder can keep every one) then reads as the
      current record, where today's put-back lands at a higher version and reads
      `version_mismatch`. The rollback protection holds only while no key's version history is
      reset. A tombstone would only block the key's real account for 30 days. Cost: one relay
      rule change, one leader op, a PWA action, and that rollback exposure, which for a
      display-only alias may be acceptable but is a decision, not a given.
    - **(b) a larger cap.** Raises the cost of the squat without removing it, and every app pays
      for the larger list it reads on open.
    - **(c) accept it and rotate the token.** Rotation stops new junk and clears none, so the
      taken slots stay taken.
    - _Decided:_ (c). The fleet has 3 accounts against a cap of 64, so only a leaked bearer token
      or about 20 PSK rotations would fill the slots. (a) costs a relay rule change, a new leader
      op, a PWA action and a weaker rollback guarantee (a purged key restarts at version 1, so a
      kept version-1 blob reads as current) for a problem that does not exist yet. (a) is
      rejected for now; the review had recommended it as the only option that clears the squat,
      reusing `discard`'s shape and its guard.
    - _Revisit when_ unreadable `account:` records take a meaningful share of the cap, or a token
      is known to have leaked.
- **Fleet quota record — Done (2026-10-25).** One record of each account's newest reading,
  written by every daemon by read-open-compare-`expect` on a 5-min cadence, folded with the
  statuses by every reader. Needed, not just nice: the kept status holds an account's quota only
  while some machine's own snapshot does, so a `forget`, a reinstall or a retired machine took the
  fleet's newest reading with it. One record, not one per account: per-account writes would tell
  the relay when each account is in use. DESIGN.md _Scheduler_, "Fleet quota record" records the
  writer as built (its register gate, bounds and the unreadable-record rule) and its readers.
  `status` shrinking to pressure, the other payoff, is not done.
- **Auth health** — **Done** (DESIGN.md "Auth health"; PR #402). `authOk` says only that `.claude.json` names an
  `oauthAccount`: a revoked or lapsed login still reads as signed in, and the `auth_missing`
  filter routes to an exclave that cannot start a session. Per exclave `ok | expiring | expired |
  unknown`, carried in `status`, not the register blob (a change there re-registers and drops the
  status, #102). The filter widens to "missing **or expired**"; `expiring` and `unknown` route
  (`unknown` is every exclave of an older daemon, and any the daemon could not read).
  - _Spiked (2026-11-12, claude 2.1.322, Linux), the `/usage` signal is dead:_ the refresh's
    fixed argv (now with `--no-session-persistence`, #376) exits 0 with `is_error: false` on a
    lapsed refresh token, an expired access token with a bogus refresh token, a revoked access
    token, and no `.credentials.json` at all — printing the `/cost` view or "You are currently
    using your subscription…", never an auth error. Nothing in its output tells a lapsed login
    from a fresh one, so it is not a signal.
  - _What the spike found instead:_ on any of those, Claude Code rewrites its stored credentials to
    `accessToken: ""`, `refreshToken: ""`, `expiresAt: 0`, keeping `refreshTokenExpiresAt` and
    leaving `oauthAccount` in `.claude.json` (so `authOk` stays true). Its own "Your login expires
    in N days" reads `claudeAiOauth.refreshTokenExpiresAt` (ms; a login's refresh token lives
    ~30 days), shown when 0 < left ≤ 3 days and suppressed when `expiresAt` is past
    `refreshTokenExpiresAt` + 3 days.
  - _Decided (owner, 2026-11-12), the signal:_ the daemon reads each signed-in exclave's
    credential store and keeps two values: `lapsed` (both tokens empty) and
    `refreshTokenExpiresAt` (null under Claude Code's own suppression rule). Expired is `lapsed`
    or that time past; expiring is within 3 days of it (Claude Code's threshold). Linux/WSL read
    `<configDir>/.credentials.json`; macOS reads the login keychain item Claude Code names
    `Claude Code-credentials` (plus `-` and the first 8 hex of the config dir's SHA-256 for a named
    exclave, account the login name), falling back to the file when the item is absent, and to
    `unknown` on any other failure — never a prompt. The macOS naming is read from the binary and
    still needs a check on a Mac, so the keychain read is **off by default**: until the owner sets
    `authHealth.keychain: true` in `config.json` after that check, a macOS exclave reads `unknown`
    and nothing is read (Claude Code keeps a Mac's login in the keychain and uses its file only
    when there is no item, so a file found beside a keychain login can be a stale leftover and
    would read as a false `expired`; with the read on, the file is read only after exit 44).
  - _Decided (owner, 2026-11-12), the daemon never holds a token:_ the read runs in a short-lived
    `bun -e` child running one constant script, the file handed over as a descriptor (macOS: the
    child runs `security -w` itself), bare env, 5 s timeout. It prints only
    `{"lapsed":bool,"refreshExpiresAt":number|null}`; the daemon takes exactly that shape, else
    `unknown`, and logs only a fixed reason code. Rejected: parsing in the daemon (the token
    strings would sit in a long-lived process's heap), a shell pipeline (breaks argv-array exec).
  - _Cadence:_ checked every 60 s; an exclave is re-read when its credentials file's stamp moves
    (the macOS keychain has no stamp, and `.claude.json` is rewritten constantly while sessions
    run, so neither is watched), after each `/usage` run on it, on a rescan that changed it, and at
    the latest hourly (macOS: every 10 min); never twice in 60 s, one child at a time. A `/login`
    therefore clears `expired` within a minute on Linux/WSL, and within 10 min on macOS.
    The `/usage` refresh skips an exclave read as expired.
  - _Decided (#6), the wire:_ the compact, never-trimmed lists in `status`: `ax` (expired
    indices), `ae` (`[index, expiry unix seconds]`, expiring within 3 days) and `au` (unreadable),
    disjoint, 16 entries combined; an exclave in none is `ok` on a daemon advertising
    `CAPABILITIES.authHealth` and `unknown` on any other. A reader treats an `ae` time already past
    as expired. No per-exclave observed-at: a reading is at most the re-read interval old, and the
    status's `at` bounds the rest — rejected as bytes in a field that is never trimmed.
  - _Alerts:_ a Web Push beside the disk alert, for `expired` ("A Claude login needs /login.") and
    `expiring` ("A Claude login expires within 3 days."), ids only, held in the settings record's
    `authAlerts` so a new leader does not repeat one; escalation only (expiring then expired
    alerts twice, the reverse not at all), cleared when the exclave reads `ok`. PWA: "needs
    /login" or "login expires in 2d" on the exclave row; `unknown` shows nothing. MCP
    `list_machines`: `auth` per exclave, `loginExpiresAt` when expiring.
  - Exit: a lapsed exclave is filtered `auth_expired` and clears after `/login`; a read that fails
    for any reason reads `unknown`, never `expired`; no token string reaches the daemon's memory,
    logs or wire (a test with fake tokens).
  - _Not handled:_ an exclave on a `claude setup-token` token (`CLAUDE_CODE_OAUTH_TOKEN`) stores
    nothing and reads `unknown`; a session that dies on auth mid-run (no hook reports it).
- **Traits** (new, 2026-11-12) — what a machine or exclave can do that the scheduler cannot see:
  a CLI signed in on one machine only (a cloud CLI, `az`), an MCP server configured there (ms365), the
  iOS simulator, tailnet reach. Today the owner routes around these by hand, and sessions placed
  elsewhere stall or ask for an OAuth callback (6 times on WSL in 30 days). A machine or exclave
  declares named **traits**, a task names the ones it **requires**, and placement considers only
  candidates that have them all. The word is "trait": "capability" already means a daemon
  protocol feature (`CAPABILITIES`), and "tag" means the tmux machine tag. Decided by the planner
  with the code in front of it (2026-11-12); the owner may revisit any entry before the build.
  - _Decided, where a trait is declared:_ only in the machine's own `config.json` (`configDir()`),
    never over the wire, never by the PWA or another machine:
    `"traits": { "<name>": { "exclaves"?: ["<id>", …], "probe"?: { "argv": ["…"], "everyMinutes"?: 30, "timeoutSeconds"?: 10 }, "keepFree"?: true } }`.
    A name is `^[a-z0-9][a-z0-9-]{0,31}$`, at most 16 per machine; `exclaves` absent means every
    exclave; a strict parse (unknown keys refused, as `quota` and `reap` are) fails the config
    load with a message, never silently drops a trait. Advertised as `ExclaveInfo.traits` (the
    names that apply to that exclave), in the register blob: traits change when the file does,
    which is when a re-register is due anyway. Rejected: declaring traits from the PWA or MCP (a
    remote writer could make any machine claim anything, and the config file is already where a
    machine says what it is); detecting tools automatically (`which az` says installed, not
    signed in, and an MCP server's login state is not visible from outside).
  - _Decided, health probes:_ a trait may name a probe — an argv array from that file only, never
    a shell string and never a frame field — run with the session's env (the daemon's, less
    `CREDENTIALS_DIRECTORY`, plus `CLAUDE_CONFIG_DIR` for an exclave-scoped trait; a bare env was
    the first draft, and a keyring-backed CLI fails in one, so a probe would say failing for a trait a
    session reaches), stdio ignored and never logged, one probe at a time per daemon, every
    `everyMinutes` (at least 5, at most 1440, default 30; a failing or unknown one reruns at the
    5-minute floor) and killed after `timeoutSeconds` (1–30, default 10), and its process group killed when it exits on its own, so it leaves nothing running. Exit 0 is healthy, any other exit is
    failing, a timeout or spawn error is unknown. Failing is carried in `status` as
    `tf: [[exclaveIndex, traitIndex], …]` (at most 16, never trimmed, like `ax`); unknown routes,
    as for auth. Every probe runs once at daemon start, and a trait not yet probed is carried as
    unknown (a `tu` list beside `tf`), never as healthy. Unknown routes, so a restart routes to a
    failing trait only for the seconds before its first run ends, not for `everyMinutes`. Rejected: probes from the wire (remote code execution by definition), probes on
    every routing pass (a slow `az account show` would load the machine and stall the leader), and
    a per-probe cadence below 5 minutes.
  - _Decided, where a task says what it requires:_ one spelling per client, as #390 did for
    autonomy: `requires` (a list of names) on `spawn_session` and each `queue_batch` member;
    `--requires <name>` (repeatable) on `seance spawn`; a REQUIRES field on the PWA form offering
    the traits the fleet advertises. `TaskSpec.requires`, at most 4 names. Not on `--now`
    (the direct spawn bypasses routing) — refused there with a message. Not in Raycast for v1. A
    continuation inherits its task's `requires`; a route preview carries it. A client refuses a
    name no machine advertises at enqueue, listing the known ones, so a typo never waits forever,
    and refuses a spec no exclave it can reach could satisfy (the traits split across exclaves, or
    held only by machines the machine pin, the account pin or `avoid` rules out), naming where each
    trait is: one waiting forever would be the same typo by another route. Built in PR 1.
  - _Decided, what an older peer does:_ an older **leader** must refuse the task rather than place
    it anywhere. Every task record carrying `requires` is sealed through the one task sealer
    (`taskRecordAtRest`), which appends `REQUIRES_DEP_SENTINEL` (`{ task: "", after: "opened" }`)
    to its deps; an older parser fails `isTaskId` on it and holds the record unreadable, as
    `ATTACHMENTS_DEP_SENTINEL` does. The current parser drops it before the deps bound, only beside
    `requires`, and nulls the spec over a sentinel without `requires` — never over `requires`
    without the sentinel, since `parseTaskSpec`/`parseTask` also read specs that never pass the
    sealer (a brokered enqueue, the CLI's spec check, `queue`/`cancel` replies, the PWA's
    persisted cache): exactly the attachments rule. A client writes `requires` only to a verified leader advertising
    `CAPABILITIES.traits`. An older **daemon** needs nothing: it advertises no traits, so it is
    never a candidate for a task that requires one. Rejected: letting an older leader place it
    (the whole point is that the wrong machine stalls), and a new record version (every reader
    would need a migration).
  - _Decided, what routing says:_ two reasons, `trait_absent { trait }` (no such trait on this
    exclave) and `trait_unhealthy { trait }` (its probe is failing). `get_queue` gives each task
    with `requires` a `requires: [{ trait, machines: [names that have it] }]`; the PWA's waiting
    text leaves trait-rejected candidates out of its list as it does pin mismatches, and adds one
    line: "Needs registry (on laptop)", "Needs registry (laptop's probe is failing)", or "Needs registry
    — no machine has it". An unpinned task requiring a trait no machine has waits without a bound,
    as an unpinned `repo_absent` one does (_Settled defaults_ 21: out of scope on purpose); the
    enqueue check is what keeps that rare.
  - _Decided, "keep me free":_ a trait may say `keepFree: true` — "prefer not to place tasks here
    that don't need this". Built as a score component, never a filter: a candidate exclave with a
    `keepFree` trait the task does not require scores worse (a `keepFree` component of 1, weight 8,
    beside machine load: its total rises by 8, and a lower total wins), so a kept-free machine fills last
    instead of never. Binary: several kept-free traits still cost one. The trade-off, stated honestly:
    8 is `globalMax`'s worth of `queuePressure` (a kept-free machine loses to one carrying up to 7 in-flight
    tasks), a competitor near 74% memory (two fully loaded machines until 2026-12-16), or a competitor's account near 74%
    projected at the start of a window, a little more later in it (account pressure is scaled by the
    window still to run; 80% at the halfway point); ties go by deviceId. A weight of 4 was
    rejected: another machine carrying four tasks is normal load, and the kept-free machine would take work then,
    so it would not stay free. `keepFree` covers only the standing "only when nothing better
    is free"; `avoid` stays the owner's explicit "not here this time" for a batch (ahead of a reboot,
    before closing the lid for a commute), which no config preference can know.
    Advertised as `ExclaveInfo.keepFree` (names). An older leader drops `ExclaveInfo.keepFree`
    (`parseExclaveInfo`) and places as before; an older reader's `parseScore` drops the component. Rejected: a filter (a busy fleet would then refuse work the
    kept-free machine could take), and a per-task "prefer not" list (that is `avoid` again).
  - _PRs:_ (1) core — **built** (#406; DESIGN.md "Traits filter"); config, `ExclaveInfo.traits`, `TaskSpec.requires` with the sentinel, the
    filter and both reasons (`trait_unhealthy` parsed and worded, emitted by PR 2), MCP/CLI/PWA authoring, `get_queue`/PWA text, `CAPABILITIES.traits`;
    (2) probes — **built** (#409; DESIGN.md "Trait probes"): `tf`/`tu` in status, `trait_unhealthy`; (3) `keepFree` — **built** (#414; DESIGN.md "Traits filter", "Keep free"). Each with its DESIGN.md
    subsection and threat-model entry (probes run operator-configured commands: a new exec
    surface, audited under its own origin `probe`).
- **Offline machines and the caps** (checked 2026-11-12; already decided, no change) — a task in
  flight on a machine that went away holds its global and account slot, and its projected usage,
  until the machine has been absent `slotReleaseAfterMs` (2 min, _Settled defaults_ 18), counted
  from when the connected read lapses (~2.5 min), so about 4.5 min in all; `lost` (15 min) is
  never counted. A reservation keeps its slot until its 240 s TTL. A new leader re-holds an away
  machine's tasks for up to 2 min, since `#absentSince` is memory only. A session idle at its
  prompt 10 min holds none either (_Settled defaults_ 20). On return or resume they count again
  and the fleet may sit over its cap — accepted; `run-now` is uncapped by design. The "9 in flight
  against 8" seen on 12 November is display, not routing: the PWA header counts only
  reserved/running, the `cap_reached` text is the leader's own count, but `get_queue` listed
  in-flight states with no sign that a task's machine was away or its session idle-released.
  Fixed with Auth health's PR: `get_queue` marks such tasks `away` or `idle` and says they hold
  no slot.
- **What to measure** (auth health and traits) — from the leader's log, which already carries
  every alert, plus three new lines; no new store record.
  - Auth: `scheduler: login expired|expiring: device= exclave=` per alert, and
    `scheduler: login restored: device= exclave= after=<m>m` when it clears — alerts per week and
    time to re-login. Also the daemon's `auth: … state=unknown why=…` lines per platform: how
    often the read fails, macOS above all.
  - Traits: one leader line per task per trait the first time it is held
    (`trait_absent`/`trait_unhealthy`), and one per client refusal of an unknown trait (logged by
    the client); tasks held, for how long, and by which trait.
  - `avoid`: the leader logs, per admitted task, whether it carries `avoid`, `requires` or a pin
    (counts only, no ids or names); the share of tasks with `avoid` before `keepFree` ships and a
    month after it does says how much of `avoid` was standing in for "keep this machine free". It is
    not a target to drive to zero: `avoid` for a reboot or a commute is meant to go on. The counts exist only from the traits-core
    deploy (#406), so "before" is the window between that deploy and the `keepFree` deploy; there is no
    pre-traits baseline (earlier admit lines carry no counts, and no earlier line records `avoid`; the command skips them, or the
    months before the deploy would read 100%). Owner,
    monthly, on every machine that has led the scheduler; not a pass/fail gate:

    ```sh
    grep -h ' op=admit ' ~/.local/state/seance/seanced.log \
    | awk '$0 !~ / avoid=[0-9]/ { next }  # admitted before #406: no counts, so neither numerator nor denominator
           { match($0, /task="[^"]*"/); id=substr($0,RSTART,RLENGTH); if (seen[id]++) next;
             month=substr($1,1,7); total[month]++; if ($0 ~ / avoid=[1-9]/) avoid[month]++ }
           END { for (m in total) printf "%s admitted=%d with_avoid=%d share=%.0f%%\n", m, total[m], avoid[m], 100*avoid[m]/total[m] }' \
    | sort
    ```

    To count across leaders, feed the logs of all of them into the `grep` (e.g. `ssh <machine> cat
    …/seanced.log`), so a task admitted under two leaders counts once. The "after" share is the month
    starting a month after the `keepFree` deploy; the drop, if any, is the part of `avoid` that was
    standing in for "keep this machine free", and what remains is deliberate.

- **Spawn defaults to the scheduler** — **Done** (owner, 2026-10-25; PRs #309, #310 and #311): every
  spawn is a task, a machine or an account is a pin on it, and a task's pin and `avoid` show on
  its Work card. DESIGN.md is the record ("CLI spawn", "MCP server", "PWA", "Fleet broker").
  - _Follow-up:_ `route-preview` takes a pin. It drops one today (`parseTaskRequest`), so the
    PWA's placement preview is shown with both pickers on `auto` only.
  - _Follow-up:_ drop `spawn` from `LOCAL_OPS` and `BROKER_OPS` once no pre-PR-1 `seance mcp` can
    still be running — a threat-model change, recorded in DESIGN.md with it.

- **Keyless `auto`** — **Done**: MCP's `auto` and `seance spawn` on a machine that cannot
  read the key go through the daemon's fleet broker (DESIGN.md "Fleet broker", "The scheduler
  actions").

  Raycast `auto` attaches the same way as the keyed CLI's — **Done** (2026-11-09): an app-role
  `createTask` with the key it already reads (DESIGN.md, Raycast extension).

- **Batches are a group** — **Done** (owner, 2026-10-26). A batch is where a set of tasks came
  from, shown and acted on together, never a scheduling primitive: `sequential` and `parallel`
  went from the scheduler, `queue_batch` and the PWA, so order is `after` edges and concurrency
  the global and per-account caps (since 2026-11-17 the one session limit, none by default). #318's carve-out (a batch bound counting members on an asleep
  machine) went with them. DESIGN.md "Batches" is the record, with both strategies as rejected
  alternatives.
  The `strategy` field left the wire 2026-10-27; the parser still drops a stored one.

- **Removing another device's push subscription** — _Decided_ by the owner, 2026-10-26. Any PWA
  frees another device's slot in `settings:main` (at most `PUSH_MAX_SUBSCRIPTIONS`) with the
  existing `push-unsubscribe { endpoint }`: no new op, no opaque device id, no "remove all
  others". No opaque id: every PSK holder already reads every endpoint from `settings:main`, so an
  id under a PSK-derived key would hide nothing. No "remove all others": it also kills live
  devices, and the per-row Remove covers the lost-device case. The Notifications card lists every entry once its reading succeeded: the entry's
  `label` (the browser's "Browser · OS", sent with `push-subscribe`, optional and display-only)
  or, for one without, the push service's vendor and "added before labels"; `addedAt` (the
  leader's clock) when known; "This device" for its own row, which has no Remove. Remove sits
  behind a tap-again confirm, and no endpoint is ever rendered, logged or persisted. A device
  still in use re-subscribes on its next load, since its re-sync cannot tell a removal from a 410
  prune. Accepted over keeping a list of removed endpoints in the record. The card says so, and
  Turn off on that device is what keeps it off. Follow-up, not built: the list on a browser whose
  card never reads the record (`unsupported`, `denied`).

- **PR hand-off** — _Decided_ by the owner, 2026-11-11; steps 1-5 built. A session that opened its PR
  and armed what merges it hands the PR to the scheduler and exits, rather than staying alive to
  watch CI and merge. A 30-day transcript sample across one fleet found that pattern in over half of
  its sessions, at thousands of sleep and poll calls, with p90 lifetimes of 8 h and 20 h on two
  machines. The scheduler already tracks the PR once the session ends (`awaiting-merge`, "PR status"
  in DESIGN.md); what it lacks is noticing when the PR is stuck.
  1. **A session can end itself** — **Done**: `hand_off_task`, DESIGN.md "Session events",
     `handoff`. A workflow calls it last, only for one open PR that is not stacked, on a repo where a
     required check gates auto-merge or a review is required.
  2. **A wider PR read** (`daemon/src/pr-status.ts`) — **Done** 2026-11-12, as a second query next to
     the merge query, not selection added to it (DESIGN.md "PR status", "A separate blocked-state
     read"). On the head commit: `oid`, each required check's
     name and conclusion (`statusCheckRollup.contexts`, `isRequired(pullRequestNumber:)`, first 50,
     only the failing names kept, at most 5 of 100 characters), plus `mergeStateStatus` and whether
     auto-merge is armed. Today's rollup counts optional checks too, so it cannot be the trigger.
  3. **A `pr-blocked` alert** — **Done** 2026-11-12 (DESIGN.md, Scheduler alerts, "PR blocked"). Reason
     `checks`, `conflict` (`DIRTY`), `behind` (`BEHIND`, which blocks only on a repo whose ruleset
     requires an up-to-date branch; raised on `mergeStateStatus` `BEHIND` and nothing else — not on a base
     that merely moved — so a repo that turns "require up to date" on later is covered with no
     change; the read's tests pin that) or `unarmed` (the required checks pass and nothing will merge
     it: no auto-merge, no merge queue, no review requested). Raised with the reading's own write
     for an `awaiting-merge` task, not under `until: "reported"`, with no continuation waiting or
     placed anywhere in its chain. Deduped on reason plus head oid, persisted on the task as
     `prAlert` as `spillAlert` is, so a fix that fails again alerts again. Pushed as a new
     `PushAlert` kind carrying the reason and ids only (the reason is state, which replaces "ids
     only" for this kind), fixed wording per reason in `push-sw.js`, and a click opening `/?task=<id>`. A
     true one-tap Continue is out of reach: the service worker holds no PSK, and a URL that enqueues on
     open would let any same-origin link start a session.
  4. **Continue from `awaiting-merge`** while the PR is blocked — **Done** 2026-11-12 (DESIGN.md
     "Continuing a session", "Blocked PR"). `continueOffer` allows it (the ledger reason holds for
     `merge_expired`, not for a live `awaiting-merge` inside its 7 days), behind a new
     `CAPABILITIES.continueHandoff` on the leader and the machine. The continuation's prompt is fixed
     text plus the PR URL, the reason and the failing check names, never logs; the session reads those
     with `gh`. A fourth `continuePreamble` wording covers a session that ended by handing off
     (`TaskNote.handedOff`). The session resumed is the one the leader's `Task.continuedBy` pointer
     names (the newest landed continuation), and it can hand the PR off again though it opened none:
     its note carries `continuedPr`, copied by the daemon from the continued launch (any with a PR but one
     the scheduler cancelled: that one is noted `cancelled`). The original task
     keeps the PR and its `after: "merged"` dependents, and the continuation ends `done` by `session`.
     A continuation that lands clears the alert stamp, so a fix that fails again on the same head
     alerts again; the chain's finished links are kept from pruning while the root awaits its merge.
  5. **PWA**: Continue as the primary action on a blocked `awaiting-merge` card, and the chip names the
     reason — **Done** 2026-11-12 (the chip: a word beside the CI dot, and in its title; MCP's
     `get_queue` carries `prBlocked` the same way; the button: `WorkRow.inlinePrimary`).
  - _Later:_ a hand-off whose close fails. The session was told `ok`, so it ended its turn and waits
    at its prompt; the failure is audited (`origin=handoff`, the `DespawnFailure` code) but nothing
    retries or tells anyone, and the task sits `running` until someone closes the window. Retry once
    at the next end of turn, or surface it as a needs-input alert. Rare: the graceful despawn fails
    only on a pane that will not take `/exit`.
  - _Later:_ marks that never fire. A mark lives in memory until the pane's end of turn, `ended`,
    or reuse by another task; a pane killed with no further event (tmux server gone, a window closed
    by hand that the mod never reports) leaves its entry until the daemon restarts. Bounded by the
    panes one daemon ever ran, a few bytes each, so not worth a sweep until something reads the map.
  - _Built 2026-11-12:_ several PRs per task (`Task.prs`, DESIGN.md "PR status", "Several PRs"):
    the task stands on its newest PR not read closed. _Later:_ one alert per PR.
  - _Built 2026-12-20:_ a task with several PRs settles `done` by `merged` only on the merge that leaves none open
    (each merged or closed unmerged; DESIGN.md, "Settled once none is open"), not on its primary's: an earlier merge
    sets `TaskPr.merged` and the task moves to its newest PR still open. No sentinel or capability (an older leader
    settles on its primary, as before). The PWA and `get_queue` (`openPrs`) count the PRs it still waits on.
  - _Built 2026-11-12:_ a blocked task's "Continuing as …" line names a continuation waiting on its newest
    landed link (`continuingOf` looks from `Task.continuedBy`, not the task). A failed or cancelled task
    has no pointer and its line still looks one level down: its button moves to the taker, so none is lost.
  - _Later:_ alert and Continue for `until: "reported"` tasks. They are excluded from the blocked-state
    read, the chip and the alert for now (they do not wait on the merge).
  - _Later:_ stacked PRs, once Stacking lands. A `reviewDecision` chip, with `CHANGES_REQUESTED` as a
    `pr-blocked` reason. GitHub's native stacks (`gh stack`) merge the whole stack in the same second
    when the top PR merges (seen on #302/#304 and #352–#358), so a child needs a restack only when a
    branch below it is force-pushed, never because its parent merged.
  - _Landing, decided 2026-11-12:_ no repo the fleet works in requires an up-to-date branch
    (`strict_required_status_checks_policy` is false on every repo the owner checked,
    this one included), so `behind` is not expected to fire. No ruleset change
    and no merge queue: main-CI failure rates run 1–10%, mostly flakes. `behind` stays a reason for a repo that turns strict on later.
  - _Deferred:_ the leader writing to GitHub. `gh pr update-branch` is no longer wanted for `behind`
    (above); re-running a flaky job is the remaining reason. That is the leader's first write there,
    so a threat-model change. Should a repo turn strict, prefer a ruleset change (drop "require up to
    date", or a merge queue) to an alert on every `behind`.
  - _Rejected for now:_ automatic continue on `pr-blocked`, which DESIGN.md "Continuing a session"
    rejects in general. Revisit once the alerts show how often a tap does the obvious thing.
  - _Measure:_ sleep and poll calls per session, p90 session lifetime, and merges without auto-merge,
    against the 30-day baseline. Also `awaiting-merge` → merged time, `merge_expired` count,
    `pr-blocked` by reason, Continue taps per alert, and continuations that end merged.

- **Autonomy level** — **Wire, daemon and MCP done** (2026-11-11). A task says how much its session
  decides on its own: `steer`, `checkpoint` (the default) or `auto`. The record is DESIGN.md's
  "Autonomy level". Follow-ups:
  - **Done** (2026-11-12): the PWA. A three-way AUTONOMY sheet on the form (starts at `checkpoint`
    on every load and after every queued task, never remembered), the level as a chip on the Queue
    card off the default, and "Answer in Claude" (the claude.ai link) as the primary button on a
    `needs-input` card.
  - **Done** (2026-11-12): one spelling per client. `seance spawn --autonomy <level>` (queued or
    `--now`; the no-op `--auto` is gone), an Autonomy dropdown in Raycast that starts at
    `checkpoint` on every open, and MCP's `plan` input removed, with every tool's input strict so a
    stale `plan` is refused by name instead of stripped. The wire `plan` stays for older readers.
  - **Done** (2026-11-12, reverses the earlier rejection): a question reaches the phone at once.
    The levels send every real choice through AskUserQuestion, and those are the waits to hear
    about first. The 2-minute debounce exists for auto mode's flicker, which a question cannot
    do. The mod reports `reason: "question"` beside `needs-input`, and the leader raises the first
    alert in the write that applies it, pushed as "A task is asking you a question". The
    30-minute escalation and every other needs-input's 2-minute alert stand. The record is
    DESIGN.md's "Session events" ("The wait reason") and "Needs input".
  - **Done** (2026-12-02): a turn ending on a plain-text question reaches the phone too. The mod
    classifies the main loop's final answer on Haiku and marks its idle `asks`; the leader pushes "A
    task is asking you a question" once per stay and the Work screen lists it under Needs you. The
    task stays `running` and idle for everything else but the custodian, which leaves it to its owner
    as it leaves a dialog. The record is DESIGN.md's "Session events" ("A
    turn that ends asking") and "Needs input".
  - _Not built,_ and only if a re-cut of the transcripts shows that confirmations survive the preamble: a mod that,
    at `checkpoint` or `auto`, answers a turn ending on a plain-text "shall I proceed?" with one
    nudge to proceed or ask it properly. First check that an engine hook can continue a turn.

- **Successor** — _Decided_ by the owner, 2026-11-12 (O1–O3 below); the outside path (2a) and the
  session's own (2b) and the automatic trigger (3) are built (2026-11-12). A task
  running on an account that runs out of usage passes its work to a **successor**: a new task, free
  to land on another account, that starts from the old task's pushed branch and a written record of
  where it stood. Quota failover is the reason: a task that is half done when its account's 5-hour
  or 7-day window fills stalls until the reset, while other accounts on the fleet have headroom.
  Continue cannot help, since it resumes the Claude conversation in the same worktree, on the same
  machine and account (DESIGN.md "Continuing a session"). This is not PR hand-off (`hand_off_task`,
  above), which closes a session whose work is finished and whose PR awaits merge. A pass moves work
  that is not finished. No identifier of this feature may contain the hand-off's names; the act is a
  **pass**, the new task the **successor**, the old one **`superseded`**. The record is DESIGN.md's
  "Passing to a successor".
  1. **Spec** — **Done** (this item and DESIGN.md), PR 1.
  2. **Manual path**, in two PRs. A person or the session itself passes a running task. The old
     machine's daemon pushes the clean branch, the leader creates the successor and links the two,
     and the old session is closed.
     - **2a, from outside** — **Done** (2026-11-12): the PWA's "Pass to successor" on a running card,
       `seance pass <task-id>` and MCP `pass_task { taskId }`. One scheduler op, `pass`, behind all
       three; the successor's prompt is the fallback one (below).
     - **2b, from the session** — **Done** (2026-11-12): MCP `pass_to_successor { record }`. The session commits
       and calls it last; its daemon pushes at once and the session's `record` becomes the
       successor's prompt. The daemon closes the session at the end of that turn, once the leader
       has confirmed the successor. It has its own capability, `successorSelf`, so a session never
       pushes against a 2a leader that would drop its event (D13).
     - **A successor's own `hand_off_task` for the PR it inherited** — **Done** (2026-11-12): the
       leader's dispatch carries the successor record's `prUrl` as `SpawnRequest.inheritedPr`
       (never under `until: "reported"`), which the daemon notes as the launch's `continuedPr` only
       when the spawn is sealed from the scheduler, so the tool is taken instead of answering
       `prless`. The leader already settles an ended task whose record holds a PR `awaiting-merge`.
     - **Carried branches** — **Done** (2026-12-17; designed 2026-12-11, owner's O4; DESIGN.md "Carried
       branches"): a pass also pushes the session's clean branches in other clones (a hub session's PRs in
       sibling repos) and lists them in the successor's prompt as repo/branch tuples; routing places the
       successor only where every repo has a clone. Built: the session's own path (`pass_to_successor`'s
       `branches`), the leader's checks, `push-branch`'s `carried` (one capability, `successorCarried`,
       gates both paths, so they ship together), routing and the prompt; then the outside path's surfaces
       (`passOffer` refuses a task with work in another repo by name under an older leader or machine, and
       `pass_task`, `seance pass` and the PWA say what a pass pushes) and an end-to-end test of a session's
       own pass carrying a second clone's branch.
  3. **Automatic trigger** — **Done** (2026-11-12), as specced below. What the build decided:
     - **"Newest fresh reading"** is routing's own fold (`newestQuotaByAccount`, the fleet record
       included, so the trigger, the Fleet screen and routing read one number), taken only while
       the machine that observed the newest reading is connected and its status is not `isStatusStale`. A
       reading whose observer is gone or asleep never moves a task; older windows merged into that reading
       (`mergeQuota`) are not checked against their own observers. A reading inside a fresh
       status can itself be minutes old; _Settled defaults_ 7 (no age cap) stands.
     - **"Full"** is `fullWindow`'s rule at zero projected usage, so a projection can never count; a
       window inside `resetGraceMs` of its reset reads empty, as routing treats it. It holds whether
       or not the exclave is spilling into credits: an auto task is moved off credits too (the log
       line carries `spending=1` for those, so the measure can tell). _Decided_ (owner): an auto task on a full
       window is passed even while its exclave spills into credits, **but only when routing would place
       its successor now**. The guard routes the spec `successorSpec` would build (`succeeds.trigger:
       "quota"`, `succeeds.account` the old account, the predecessor's slot released) through `route`
       itself, with the prompt the real successor will carry (routing reads `/skill` tokens from it), and needs
       a chosen candidate, so a successor held by `quota_over_line` (a successor never
       spills), `predecessor_account`, auth, a model its tier lacks, a skill, traits, the repo or a cap is not
       passed: it would strand `ready`, and the task alerts like any other level instead, once per window.
       No routing rule is restated in a second place. _Decided: an auto task alerted for lack of room is
       stamped `waiting` and its successor's placement is re-checked on every later tick of the window (one
       route per such task), because the reasons routing says no are often transient (a stale status, a cap,
       a pause) and credits would otherwise run to the reset, up to 7 days; it is passed once routing would
       place it, with no second alert._ _Decided: at most one automatic pass is out per slot its successor
       would take (the machine and the account routing chose), because judged one by one, several tasks
       filling at once would all count the one free slot; the rest are judged on a later tick, when routing
       counts the first successor. A simple bound, not a second copy of the caps._
     - **The dedupe** is `Task.quotaExhausted`, keyed on account id, window label and reset (within
       `resetGraceMs`; with no reset, one span of the window), written before the pass or the alert so a
       new leader repeats neither. It is dropped, never fatal, when malformed, and on finishing.
     - **"Retried once per reset"** is one retry after `quotaPassRetryMs` (5 min, _Settled defaults_ 22)
       within the same window, for a refusal that can pass (`push_failed`, `pr_unreadable`,
       `successor_unsupported`, ...). The retry's own refusal raises one reason-less `quota-exhausted`
       alert, so an auto task never sits at 100% silently; a retry that comes due while no pass can run
       (no successor placeable, the machine no longer offered) raises the same alert. A pass that throws
       counts as a refusal that can pass. A refusal waiting cannot clear (`default_branch`,
       `detached_head`, `not_launched`, `push_rejected`, `pr_not_open`, `account_unknown`, `here`) alerts at
       once with reason `refused`, no retry. Every attempt is stamped before `pass` is called, so a
       takeover mid-pass never attempts twice. `succeeds.since` is the newest reading's time at the
       attempt; the stamp keeps its `since` across the retry, so a retry counts from the first attempt's
       reading. A trigger that waited for a machine to qualify or for room undercounts "time from limit to successor running".
     - **One push per event.** A task whose dispatch routing spilled onto this very full window already
       raised the spending spill alert; the window's `quota-exhausted` alert is then written to the stamp
       and logged (`outcome=spill_alerted`) but not pushed. _Decided: the spill alert stands, because it
       already says the window is full and spending, and a second push would only suggest undoing the
       spill routing chose; passing it is one tap in the PWA._ A forecast spill alert does not count. With no reset on either side the spill alert covers one span of
       the window, as a stamp does. A retry that gives up with no pass to run is not suppressed: it says the
       automatic pass failed, which the spill alert did not.
     - **Not offered, not touched.** A `here` task is skipped entirely: it cannot be passed, and an alert
       offering a pass would be refused. A task whose machine is offline or cannot push for a successor
       (`passOffer`) is left alone and looked at each tick, so it acts once the machine qualifies.
       `needs_input`, `not_running` and `conflict` outcomes clear the stamp written ahead while the task is
       not finished and carries no `successor`, so it is looked at again once it is back in `running` (a
       `conflict` is a task that moved mid-push, a `needs-input` answered meanwhile among them);
       `finished` and `not_found` leave it. A `conflict` after the successor's create (an orphan admission
       fails `pass_abandoned`) keeps the stamp and alerts, so no second successor is made; a `pass_failed` after a
       create that landed unseen is retried under the same successor id, so none is made then either. A reading that
       gains a reset after a stamp written without one is the same window unless that reset puts the
       window's start after the stamp (the span rule applies while either side has none).
     - **Capability.** The daemon advertises `successorAuto`; nothing gates on it yet, it marks the
       leader's version in `status`. An older leader holds a `quota` successor unreadable
       (`parseSucceeds`), the intended gate.
     - **Not decided from here.** Which session state Claude Code's hooks report at the usage limit
       (`needs-input` would keep the trigger from ever seeing the task, `eligible` wants `running`) is not
       established by any test; check it with the opportunistic dev check and record the answer here.
     - **Audit.** The automatic pass has no `audit queue origin=...` line of its own: the scheduler's
       `audit pass ... trigger=quota` (and `audit pass refused`) line is its record, and the push, spawn
       and despawn it causes audit under their own origins. It is a leader-internal act, not a new surface.
     - **Session-pass refusals.** A session's own pass the leader refuses with a code other than `conflict`,
       `finished` or `not_found` raises a `pass-refused` alert, once per task per term (in memory: a new
       leader may alert once more). The session itself is told every refusal (2026-11-16): the leader keeps
       it ten minutes and `queue` lists it (`passRefused`), which `pass_to_successor` reads after its push; a
       task already finished (its merge settled it under `until: "merged"`) is refused before the push
       (DESIGN.md, MCP server, `pass_to_successor`, and Scheduler, "Done detection").
     - _The spec this was built from:_
     - **Trigger.** The leader evaluates it every tick from what it already holds: `quotaOf`'s
       windows, `creditsSpent` and the spill notion (`Candidate.spill.spending`). An account is
       **exhausted** by its newest fresh reading (not `isStatusStale`) when (a) a window the task is
       judged on reads 100% and its credits are `spending`, or the exclave cannot spill, or (b) its
       credits are spent to the cap. It fires for each `running` task placed on an exclave of that
       account (not `needs-input`, `lost` or `reserved`).
     - **A forecast never acts.** An over-the-line projection, or a `spill` without `spending`
       (the forecast of #382), may at most raise the existing spill alert. It never passes a task
       or alerts "pass now".
     - **By autonomy.** An `auto` task is passed by the leader itself: `pass` with
       `trigger: "quota"` and `succeeds.since` set to the reading's time, through the same
       in-flight guard (D15), and its successor avoids the old account (`predecessor_account`, D9).
       Every other level gets a new `PushAlert` kind, `quota-exhausted { taskId, at, window }`, with
       fixed wording in `push-sw.js` and its `window` shown only as one of the known `5h` and `7d`, as
       a spill's is (scoped windows carry other labels, which are omitted); its tap opens
       `/?task=<id>`, where Pass to successor is offered. Each alert or pass is deduped per task per window reset, persisted on the task as
       `spillAlert` is.
     - **Never move a person's wait.** A `needs-input` task is skipped, and reconsidered only after
       it returns to `running`.
     - **Refusals.** `dirty_worktree` and `branch_mismatch` make the leader alert instead, with the
       same kind and a reason `dirty` or `branch`. Any other refusal is logged and retried once per
       reset.
     - **Close.** An automatic pass closes like an outside pass, at once: the session is out of
       usage and cannot finish a turn.
     - **Rollout.** `"quota"` and `since` need a second capability, `successorAuto`; an older leader
       refuses a `"quota"` record under PR 2's parser (D7).
  - _Decided_ by the owner, 2026-11-12:
    - **O1. The record is the successor's prompt.** The session writes it through
      `pass_to_successor`; it is dropped at finish by the existing `forgetPrompt` (`superseded`
      joins the finished states), so there is no new storage and nothing on the branch. The record is
      at most `SUCCESSOR_RECORD_MAX` (7 168) UTF-16 units (the tool counts them itself, and refuses
      before any push) and the preamble's fixed wording at most `SUCCESSOR_PREAMBLE_MAX` (1 024). The
      substituted values (the remote branch up to five times, a PR URL, the sha) are each held by their
      own limit, so the whole preamble stays under about 4 500 units and a record of about 3 700
      always fits beside it. The composed prompt is held to `TASK_REQUEST_LIMITS.prompt` (8 192
      units) and to `SUCCESSOR_PROMPT_BYTES` (16 384 UTF-8 bytes, so three-byte text cannot pass the
      unit bound and come back `too_large` after the push): the old prompt is cut first, then the
      record's end, with a fixed closing line and a log line `pass record cut`; the preamble never.
      With no record (every outside pass, or a session that sends none) the leader composes the
      prompt: the preamble, the old prompt (cut to fit), the remote branch, the PR URLs and the
      Linear key. The preamble tells the successor that it continues task `<old id>`, which an
      earlier session began and pushed to `origin/<r>` at `<sha>`; that it is in a fresh
      worktree on its own new branch, which it keeps; to run `git fetch origin <r>`,
      `git reset --hard origin/<r>` (the worktree is fresh, nothing is lost) and
      `git branch --set-upstream-to=origin/<r>`; to rebuild state from `git log`,
      `git diff origin/HEAD...` and `gh pr view` for each PR; and to push with
      `git push origin HEAD:<r>`, keep the existing PR and never open a second (and, without
      `until: "reported"`, call `hand_off_task` last once what merges it is in place). It never says
      `git switch`: a local branch of that name may be checked out in an older worktree.
      _Rejected:_ a state file committed on the branch; switching the successor's worktree to `<r>`.
    - **O2. The daemon pushes, on a clean tree only.** The old task's daemon pushes the worktree's
      local branch `<b>` to its **remote branch** `<r>` on `origin`: argv only, never forced, only
      `<b>`'s tip sha to `refs/heads/<r>`. `<r>` is the branch's configured upstream when
      `branch.<b>.remote` is exactly `origin` (daemon worktrees sit on `worktree-<name>` while
      sessions push `HEAD:<user>/…`, so `<b>` alone would leave a stray branch beside the PR's),
      else, for a branch with no upstream (an upstream on another remote counts as none): the PR head
      the leader read, when origin's tip of it is an ancestor of the local tip and of no default
      branch's tip, the default fetched with it (else `branch_mismatch`, nothing pushed; the default
      branch itself is `default_branch`, and a fetch that fails for a reason other than a missing
      branch, or a clone with no `origin/HEAD`, is `push_failed`), or, with no PR head, `<b>` (Q7 below).
      A push refused as a non-fast-forward is `push_rejected`, unless origin's branch moved on past a
      tip already in it (a GitHub "Update branch"): then the pass goes on with origin's tip, nothing
      pushed. A dirty tree refuses `dirty_worktree`; the
      daemon makes no WIP commits. This is the daemon's first write to GitHub, so a threat-model
      change (D12). _Rejected:_ daemon WIP commits; never pushing; always pushing to `<b>`.
    - **O3. The automatic trigger was specced first and built after** (stage 3, built).
  - _Decided_ (the plan's, recorded 2026-11-12; DESIGN.md has the wire detail):
    - **D1. Ordering is leader-driven and the same for every trigger.** Guard against a second pass
      (D15), validate, read the PR's head and state (D14a), push (outside path: the leader asks the old machine
      with `push-branch { taskId, expect }`; self path: the daemon pushed before the event), create
      the successor `queued`, then the **commit point**: note the pass in `#passing`, then overwrite
      the old task with `successor: <new id>`. Then close the old session (D6) and settle the old task `superseded`.
      Failure before the create leaves nothing but a harmless pushed branch. A failed write of
      `successor` leaves an orphan, held `blocked` and failed `pass_abandoned` once its predecessor
      finishes any other way (D5), and no close is armed. A failed close answers `ok` with the old
      task still `running` and `successor` set; the deadline and reconcile retry it. A takeover
      between the commit point and the settle is finished by reconcile.
    - **D2. The leader creates the successor through its per-term app-role leg**, sealed
      `from: "app"` at `expect: 0`. _Rejected:_ the daemon leg: the relay forbids daemon-leg creates
      under `task:` (M3 review S4), a rule that existed because a fenced prefix has no create floor.
      The app leg meets the app write floor, so the reason does not apply and no store rule changes.
    - **D3. A new terminal state, `superseded`.** An older reader holds a record in an unknown state
      unreadable, so an older leader's admission makes the old task's dependents wait. _Rejected:_
      `failed` with a code `superseded`, which fails them `dependency_failed`; `done` with
      `doneBy: "successor"`, which releases them as if the work were finished.
    - **D4. `Task.successor`** is written only by the leader. Once set, every way the old task would
      finish becomes `superseded` (the despawn's `ended`, a sweep finding no session, `lost` expiry
      with `leftRunning`), except a merge, the session's own `done` report, or a manual `cancel` or
      `mark-done`, which win and fail an unfinished successor `pass_abandoned` (a merge settles it
      `done`, D5). `advance` keeps `successor` only into `running`, `needs-input`, `lost` and
      `superseded`, the states `parseTask` accepts it on, so a task a winner finishes drops it, and
      no write produces a record every reader would hold unreadable. A cancel or mark-done wins over
      the despawn's own `ended`: `#yieldToCancel` holds a `superseded` settle as it holds a `failed`
      one, and `markDone` of a task carrying `successor`, or whose pass is in flight (it may commit
      while the despawn runs), counts in `#cancelling` for its call, so
      neither answers `superseded` or lets the successor run after the person said stop. The other
      order wins too: a pass refuses `conflict` while a `cancel` or `mark-done` is out (`#stopping`), at
      its start, after the push and inside the commit write. A stop whose despawn fails writes
      nothing: a pass it raced stands and is closed at its grace; a mark-done asked again before
      then wins.
    - **D5. The successor waits for its predecessor.** It is released only when the predecessor is
      `superseded` naming it; `blocked` while the predecessor is unfinished, unreadable, or missing
      inside `DEP_MISSING_GRACE_MS`; `done` by `merged` when the predecessor was merged (the same answer
      D16 gives from the successor's own reading, so a merge in the pass's window has one outcome);
      failed `pass_abandoned` when the predecessor finished any other way, names another successor,
      or is missing past the grace. This stops two sessions working
      one remote branch. _Rejected:_ keeping the old session open until the successor is placed,
      which leaves two sessions able to write one branch and holds a full account busy.
    - **D6. Closing.** An outside pass closes through the leader's `#endSession` at once, as
      `cancel` does. The self path is closed by the **daemon** at the pane's next `idle` carrying
      `turnEnded` (a later `busy` or `needs-input` frame clears the flag, so a turn begun after an
      unconfirmed pass is not cut), and only once the leader has confirmed the commit point with a new
      scheduler → daemon request, `pass-close`. The leader's 2-minute `PASS_CLOSE_GRACE_MS` deadline
      is a backstop: `#passing` is noted before the commit write, kept until the task leaves the pass
      states (a failed close retries each tick), and reconcile, which skips tasks in `#passing` or in
      flight, re-sends `pass-close` for a session-triggered or unreadable successor and closes any
      other at once. A `pass-close` answered `no_pane` (the session is already gone, so no turn's end
      is coming) sets the entry's deadline to now, and the re-ask is not awaited by the tick. Work
      committed after the push is not carried (the worktree is kept); the tool
      tells the session to end its turn whatever it answers, an unanswered call (a timeout past the
      daemon's push window, or a lost connection) included, which it words as "may have gone through"
      and never as a refusal. An interrupted call is fail-closed: the call's cancellation closes the
      daemon connection and the daemon sends no pass for a caller that is gone. A pane carries one
      close: a pass outranks a hand-off. _Rejected:_
      the leader closing at an `idle` event (`turnEnded` never reaches it, and a respawn's idle
      would close mid-turn); despawning at once on the self path (it interrupts the final message);
      the daemon deferring a `despawn` reply; the daemon closing on the `pass` frame alone (it would
      close a session whose pass the leader then refused).
    - **D7. The successor's spec** (`successorSpec`, `shared/src/successor.ts`) carries `repo`,
      `mode: "worktree"`, `title`, `model`, `effort`, `until`, `linear`, `skill`, `avoid`, `requires`,
      `autonomy` and `plan`, the last two as `continuationSpec` carries them: `auto` and `checkpoint` stay, so an
      unattended failover does not stop at its first choice, and `steer` becomes
      `autonomy: "checkpoint"` with `plan` dropped, since the plan was approved. It drops `pin` (an
      account pin is the old account by definition), `deps`, `batch`, `lineage`, `base`, `continues`
      and `attachments`. `succeeds: { task, account, at, trigger }` links back, `trigger` being
      `"session"`, `"manual"` or `"quota"` (the last written by the leader alone, with `since`, the
      reading's time in ms). The task also carries the old
      `prUrl` and `prs`, so the PR chip and poller follow.
    - **D8. A forward-compat gate.** `SUCCESSOR_DEP_SENTINEL`, an empty-task-id dep, is appended by
      the one task sealer whenever `succeeds` is present, as `ATTACHMENTS_DEP_SENTINEL` and
      `REQUIRES_DEP_SENTINEL` are, so an older leader holds the record unreadable; its `after` is
      `done`, against `merged` and `opened`, so the parser ties each sentinel to its own field when a
      successor also carries `requires` (a copy of the old task's, D7); a new leader's `openTaskRecord` holds a stored one
      carrying `succeeds` without it `malformed` (not `parseTask`, which also reads unsealed replies).
      _Rejected:_ a new `mode`: the spawn is a plain
      worktree spawn and no daemon needs to know about successors to run one.
    - **D9. Placement.** Any clone is a candidate, the old one included: the successor never checks
      out the remote branch under its own name, so no local branch is shared across worktrees.
      _Decided_ by the orchestrator (Q1): the old account is rejected (`predecessor_account`) only
      for `trigger: "quota"`; a manual or session pass relies on the quota filter, and is also how a
      long session gives a fresh context to an account with headroom. A successor never spills into
      credits: in `judgeAccount` the spill branch becomes `quota_over_line`, so it holds `ready`
      with reasons rather than spending money the owner did not choose to spend (Q3). The successor
      carries the old task's `requires` (D7), so the traits filter applies as to any task: only
      exclaves declaring them are candidates, and none ready holds it `ready` with `trait_absent`.
    - **D10. Dependents follow the chain.** Admission resolves a predecessor through
      `superseded → successor` links, at most `SUCCESSOR_CHAIN_MAX` (8) hops, before judging
      `released`; a chain too long or looping reads `blocked`. Pruning keeps every link a waiting
      dependent reads through, and the `succeeds.task` of every unfinished task, which a waiting
      successor reads and which is no dep.
    - **D11. Refusals** are structured codes, the same on every outside surface: `task_not_found`,
      `finished`, `dispatching`, `not_running`, `needs_input`, `here`, `offline`,
      `successor_unsupported`, `account_unknown`, `pr_unreadable`, `pr_not_open`, `branch_mismatch`,
      `dirty_worktree`, `detached_head`, `default_branch`, `push_rejected`, `push_failed`,
      `not_launched`, `pass_failed` (the successor's create was refused, or went unanswered and was not
      seen; the task's next pass, the quota retry included, creates under the same id, so a successor that
      landed unseen is found and named, not duplicated), `conflict` and `internal_error` (the library's `unrecorded`, as for `cancel`); a `push-branch`
      that gets no answer is `push_failed`, and a push is not started past 30 s after the daemon began it
      (`push_failed`, nothing pushed). A refusal is the request audit line's outcome, as for `cancel`. A task that
      already carries `successor` is not refused: it answers `ok` with it. A `needs-input` task is
      refused on the outside paths in v1 (Q2): the person can answer or cancel first, and widening is
      cheap later. The self path accepts it: a session calling a tool is waiting on nobody, and the
      leader's view can lag its answer by an event. The self path's own refusal, `no_upstream`, is
      answered by its daemon (Q7).
    - **D12. The threat-model delta** (DESIGN.md "Threat model"): the daemon writes to GitHub, only
      by that push, never forced, never to the default branch, through `networkGit`, never from a
      session frame; the daemon closes a session on the scheduler's word (2b); the leader reads a PR's
      head with its own `gh`; the leader creates tasks; and `record` is a new carried claim, prompt
      text for a session the same person runs. Weighed against today: any PSK holder can already
      create a task with any prompt, a session can already `git push` itself, and the daemon gains no
      credential.
    - **D13. Two capabilities.** `successor` (2a): as a daemon it answers `push-branch`; as a leader
      it answers `pass` and routes and admits `succeeds`. `successorSelf` (2b): as a daemon it ingests
      the `pass` frame and answers `pass-close`; as a leader it ingests `session-pass`. One would let a
      2b session pass the gate of a 2a leader, which drops `session-pass`, so `pass_to_successor`
      gates on `successorSelf` and `pass_task` on `successor`. Clients check the verified leader; the
      leader checks the old machine.
    - **D14. Measures** are read from audit and leader logs, with no new storage (_Measure_ below).
    - **D14a. The PR head cross-check.** The leader reads the primary PR's `headRefName`,
      `isCrossRepository` and `state` with its own `gh` (`readPrHead`), before any push. A fork is
      `branch_mismatch`, an unreadable PR `pr_unreadable`, a merged or closed one `pr_not_open` (its
      head branch may be gone, and the push would recreate it); a non-GitHub URL skips the check.
    - **D15. One pass per task at a time**, for every trigger. A second `pass` of a task while one is
      in flight waits for the first and answers its result, so a client retrying after a timeout
      gets the real outcome. A task already carrying `successor` answers `ok` with it: no push, no
      create. _Rejected:_ a `passing` refusal code, which makes every client handle a retry for
      nothing.
    - **D16. A waiting successor's PR is read.** The poller also reads a `waiting` task carrying
      `succeeds` and a `prUrl`. A merge into the default branch settles it `done` (`doneBy:
      "merged"`) without spawning, so dependents release through the chain and no session is
      started to fetch a deleted branch; under `until: "reported"` a merge is only recorded. A
      closed, unmerged PR is recorded and moves nothing, and the successor still places. This takes
      `prChange`'s `isPrReadable` early return letting a waiting successor through, beside the wider
      `wantsPrReading`. This and admission's settle of a successor whose predecessor merged (`judgeSuccessor`) are the two
      exceptions to "`done` from `queued`, `blocked` or `ready` is `mark-done`'s alone".
    - **Q4. The pin is dropped** (D7): `repo_absent` already covers a repo present on one machine
      only. **Q5.** `PASS_CLOSE_GRACE_MS` is 120 000. **Q6.** `SUCCESSOR_RECORD_MAX` stays 7 168 (what a session may
      send; a record that does not fit beside the preamble is cut at its end, O1), and the
      preamble stays in the prompt: moving it into the daemon's seed, as `continuePreamble` is,
      needs a daemon-side spawn change this item avoids.
    - **Q7. No upstream, PR open on another branch.** A rate-limited session cannot set its own
      upstream, so refusing would strand the case the feature exists for. When the branch has no
      upstream on `origin` (an upstream on another remote counts as none) and the scheduler-sealed
      `push-branch` carries `expect` (the PR head the leader read), the daemon validates it with the
      same ref-format rule, fetches it with the default branch, and pushes `<tip sha>:refs/heads/<expect>`
      only if that remote tip is an ancestor of the local tip and not already in the default branch:
      the PR head is this worktree's own line of work. A head that is the default branch is
      `default_branch`; otherwise `branch_mismatch`, nothing pushed (a fetch that fails for any other
      reason than a missing branch is `push_failed`).
      A branch with no upstream and no PR pushes to `<b>`. An upstream that is set always wins and
      is never overridden by `expect`. The value comes only from a request the scheduler sealed,
      never a session frame. The self path has no `expect` (the daemon has no PR head), but its
      session is live and can set its upstream: a task whose ledger holds a PR URL and whose branch
      has no upstream on `origin` is refused `no_upstream` before any push, with the wording to run
      `git push -u origin HEAD:<pr branch>` and call again. Only a PR the session never reported
      leaves the leader's comparison to refuse after the push, at worst leaving a stray remote
      branch.
  - _Later:_
    - an inline Pass button on a card whose account is exhausted (today the alert's tap opens the card,
      where Pass to successor is offered);
    - an out-of-usage note for a `here` task, if wanted (it is skipped: it cannot be passed);
    - a note on the outside path (the `pass` op takes a `TaskRef` only, so an outside pass always
      uses the fallback prompt);
    - attachments carried to a successor (the fallback prompt says the old task had some and that
      they are not available);
    - a successor that opens its own PR when the old one was closed;
    - a PWA "passed to" link on the finished card;
    - a `seance doctor` line for push credentials: a remote whose SSH key lives only in a login
      session's agent fails under launchd or systemd as `push_failed` (ssh has no terminal to prompt on);
    - a Queue-screen mark for a session pass the leader refused (the push alert, `pass-refused`, and
      telling the session why, `QueueResponse.passRefused`, are built);
    - stacking, once it lands: a successor on a `baseBranch` instead of a reset to the remote branch;
  - _Deferred:_ moving a `needs-input` task on any path (Q2); a forecast-only spill for a successor
    (Q3).
  - _Rejected for now:_ automatic continue of the old session: it cannot cross accounts.
  - _Measure_, all from audit and leader log lines, no new storage:
    - **Passes per week by trigger**: the leader's `audit pass task=… successor=… trigger=<t>`
      lines, counted by week and `trigger` (`manual`, `session`, `quota`), and `audit pass refused …
      trigger=quota outcome=<code>` for the automatic ones that did not go through.
    - **Time from limit to successor running**: stage 3 stamps `succeeds.since` (the reading's
      time); the leader logs `successor placed task=<id> after=<ms> from=since|created` each time the
      successor moves from `reserved` to `running` or `needs-input`, counted from `since` for a quota
      pass, or from the successor's `createdAt` for a manual or session pass, which has no limit time,
      so for those it is the pass to the start. Read as a median and p90 by trigger.
    - **Successors that end merged**: the leader logs `successor settled task=<id> state=<s>[ doneBy=<d>][ failure=<code>]` when
      a task carrying `succeeds` finishes; read as the share of settled successors with
      `state=done doneBy=merged`, against `pass_abandoned`, `failed` and `cancelled`, over the ids an `audit pass …
      successor=<id>` line names only: an orphan (a create that landed unseen, or one whose commit never landed)
      never ran, and its settle would count as a merge it did not carry.
    - Also: refusals by code (the request audit line's outcome), and successors that wait past an hour on
      `quota_over_line`, which says whether never spilling costs more than it saves.
- **Amending a waiting task** — **Done** (owner, 2026-11-12; DESIGN.md, Scheduler, "Amending a
  waiting task"). A stack learns as it runs: what session 1 finds may change what sessions 6, 8 and 9
  should do, and cancelling and requeuing them would break every `after` naming them. One scheduler op,
  `amend`, changes a waiting task's prompt, title, model and effort under its own id.
  - _Owner's choices:_ both an append and a replace, by explicit `mode`; each names a `basis` (the
    hash of the prompt read), so a stale edit is `prompt_changed` and a replayed append cannot land
    twice. A successor takes append only. V1's fields are those four.
  - _Amending deps_ — **Done** (owner, 2026-11-12; specced and decided 2026-11-26, docs/orchestrator.md milestone
    1; built 2026-11-26). A task gains, loses or swaps a dependency when what comes up at step 3 changes what step 6
    or 7 waits on. The whole list against a basis; unknown, unreadable, ended and self edges, loops and a
    successor's edges refused before writing (never failing the task `dependency_cycle`); `ready`/`blocked`
    re-evaluated in the same write; the sentinels the sealer's; under `CAPABILITIES.amendDeps`. V1's parser refuses
    unknown keys, so an older leader refuses a deps amend instead of applying half of it. DESIGN.md, "Amending a
    waiting task", has the detail. `repo`, `pin`, `avoid`, `requires` and attachments stay a cancel and requeue's
    job until they're needed.
  - Accepted only while `queued`, `blocked` or `ready` with no spawn out; a reservation or dispatch wins
    with a structured code (`dispatching`, `placed`), and a reservation routed on the old spec declines.
  - Surfaces: MCP `amend_task` and `seance amend` (append by default, replace on request), through
    the broker when keyless. Offered only to a verified leader advertising `CAPABILITIES.amend`. No
    PWA surface in V1 (owner): amending is asked for from an orchestration session, through MCP.
  - _Measure:_ the leader's `audit queue op=amend` lines, by `fields` and `mode`, against cancels of
    waiting tasks followed by an enqueue from the same client: whether amend replaced the workaround.

- **Not before** (new) — **Built 2026-11-17, recorded in DESIGN.md, "Not before".** _Decided_ by the owner, 2026-11-17. "Do this in 2 hours", "do this at 21:30
  tomorrow": a task carries a time before which the scheduler does not place it. Today the owner holds
  such work back by hand, or queues it later.
  - _Decided, the field:_ `TaskSpec.notBefore`, epoch ms, a positive safe integer. The client turns
    what the person typed ("in 2h", "21:30 tomorrow") into that number at submit time, in its own
    local time zone. The record holds the instant, never a zone or a relative offset. The leader
    compares it with its own clock. Clock skew is accepted, as it is for `createdAt`.
  - _Decided, no rollout guard (owner):_ every daemon updates together, so this is baseline. No
    sentinel in `deps` and no `CAPABILITIES` entry. Clients write the field to any leader.
    Accepted risk (owner): a deferred task queued while an older leader still runs mid-update may
    start at once. Rejected: the `requires`-style sentinel, which only an older leader needs.
  - _Decided, no maximum horizon (owner):_ any future time is accepted, since the PWA shows it on
    the task (below). A time already past is not refused by the leader: the task is placeable at once.
    A client turns a bare clock time into its next occurrence, so `21:30` typed at 22:00 means tomorrow.
    A client refuses an explicit date-time that has already passed, because that is a typo, not a wish.
  - _Decided, where it holds:_ at placement, not at admission. Admission runs as today: the task goes
    `queued → blocked/ready` on its deps. "Reserve, then dispatch" skips a `ready` task while
    `now < notBefore`. It is routed no earlier than the first pass after its time. The leader ticks
    every 30 s, so a start up to 30 s late is accepted, and no timer is armed. Holding it `queued`
    instead would run into `ADMIT_MAX_AGE_MS` (`isExpired`) for a time past 29 days. A skipped task
    gets no `decision` write: why it waits is read from the spec itself, so a long wait costs no store
    writes. Once its time comes it is routed in the existing oldest-first order (by `createdAt`).
  - _Decided, dependencies:_ a deferred task's dependents wait on it as on any unfinished task. A
    dependent with its own `notBefore` waits for both its deps and its time.
  - _Decided, expiry:_ the `continue_expired` and `pin_expired` clocks (`continueExpiryMs`,
    `pinExpiryMs`) run from `max(createdAt, notBefore)`, not `createdAt`. Without that, a continuation
    deferred 5 days would fail before it could ever start. `lost` and merge expiry are untouched: they
    run after a placement.
  - _Decided, Start now skips it (owner):_ `run-now` (`RouteInput.runNow`) leaves out the not-before
    check as it leaves out the cap and the whole-queue pause. It is one-shot like the rest: nothing is
    written to the record, so a takeover between the route and the write leaves the task waiting for
    its time, and a person can tap again. The Prompt screen's Start now, `start_task`, `seance start`,
    `spawn_session`'s `start` and `seance spawn --start` all get it through that same op. A spawn
    asking for both `start` and a not-before time is refused by the client as contradictory.
  - _Decided, amendable (owner):_ `amend` gains `notBefore`, to set, move or clear (`null`) it. This
    works under amend's existing rule: only while `queued`, `blocked` or `ready` with no spawn out
    (`dispatching`, `placed` otherwise). It needs no `basis`: the last write wins, as with title, model
    and effort. Audited `fields=notBefore` with no time on the line. The `.claude/rules/scheduler.md` invariant listing
    what amend may change ("prompt, title, model and effort") grows by this field.
  - _Decided, not inherited (owner):_ a successor (any trigger: manual, quota, drain or the session's
    own pass) and a continuation never copy the predecessor's `notBefore`. A continuation may carry
    its own if the person asks for one when continuing.
  - Surfaces:
    - MCP: `spawn_session`, `queue_batch` (per task) and `continue_task` take `not_before`, ISO 8601
      with an offset, since the model resolves "in 2 hours" itself. `amend_task` takes it, or `null`
      to clear. `get_queue` shows it as ISO 8601 UTC.
    - CLI: `seance spawn` and `seance continue` take `--at <HH:MM | ISO date-time>` and
      `--in <duration>` (`90m`, `2h`, `1d2h`), one or the other, never both. `seance amend` takes the
      same flags, plus `--not-before none` to clear. The spawn's confirmation line repeats the
      resolved local time. The CLI has no queue listing to show it in.
    - Broker: a keyless enqueue and amend carry the field like any other spec field.
    - PWA: the Prompt form gets an optional **Not before** control: quick choices (in 1 h, in 2 h,
      tonight, tomorrow morning) and a date-time picker, showing the resolved local time under it. The
      Work screen shows a deferred task as waiting with "until Tue 18 Nov, 21:30" in the viewer's
      local time, in the tile and the task view. That visibility is the owner's condition for having no
      horizon. Start now stays offered for it. Changing the time from the PWA: none in V1 (owner,
      2026-11-17), MCP and the CLI are enough, as for amend's other fields.
    - Raycast spawns only, at once: no surface.
  - Record and archive: one number on the spec, negligible against `STORE_MAX_CT_LENGTH`. The
    worst-case record fixtures carry it anyway. The archivist keeps it on the task row: it is
    neither a prompt nor an account id.
  - _Measure:_ the leader's `audit queue` enqueue lines with a not-before time (a flag, not the time)
    against tasks queued and then started by hand: whether deferral replaced holding work back by hand.

## Settled defaults (interview, 2026-10-15)

Nothing below is open. An implementer who wants a different value changes this section in the
same PR, with the reason.

1. **Leader** = earliest-connected capable daemon on the relay's `SCHEDULER_LEADERS`
   allowlist, ties by `deviceId`, except that a current leader still eligible keeps the role —
   even across its own reconnect; nomination only, no voting. Capable is signed `roles`; the
   allowlist is a Worker secret, and unset or empty nominates nobody. Readers still ignore a
   leader whose entry does not open (Risks, _Leader capture_).
2. **Enqueue needs no leader.** Apps create tasks in the store at `expect: 0`; everything else
   waits for one. Matters only for old daemons and the re-nomination gap — immediate on a clean
   close, up to ~150s for a leader that vanishes silently (90s of silence, then up to a 60s
   sweep, `relay/src/hub.ts`) — and costs nothing (a token holder could already fill the
   registry with junk).
3. **Audit** as `origin=relay client=scheduler`, not a new origin — the daemon-side surface is
   still the relay, and `client` is what already tells the PWA, MCP and Raycast apart. The
   exception is the leader's own machine, which it reaches in process, not through the relay:
   `origin=leader client=scheduler`, since a new surface adds an origin (DESIGN.md _Scheduler_,
   "The leader").
4. **Quota line: 90% hard, 10% reserved**, either window. Matches the router note's
   `reserve_pct: 10` and the knee of its convex cost, `(u/(1-u))²`: 16 at 80%, 81 at 90%,
   361 at 95% — the score already pushes work away before the line, the filter only adds the
   guarantee. Two sub-rules, so nobody reads them as bugs: the line applies to _projected_
   usage (current + this task's estimate + reservations), so with the v1 estimates (5% of a 5h
   window, 1% of a week) a new task is refused from ~85% current in 5h and ~89% in 7d; and a window that resets within 15 min counts as empty for the
   filter, since a task started then runs almost entirely after the reset.
5. **`needs-input` alerts**: a first alert after 2 min (`needsInputAlertMs`, the debounce against
   auto mode's per-call needs-input flicker; at once for a session waiting on an AskUserQuestion,
   which cannot flicker, 2026-11-12), then one escalation after 30 min
   (`needsInputEscalateMs`, built with M3 item 5): keep the slot, never kill. Each is a leader log
   line and a push, and each is persisted on the record (`inputAlerted`, `escalated`) so a new
   leader repeats neither.
6. **Disk is a floor, not a load.** Under 1 GiB free (`status.free`) filters the machine out;
   above it disk adds nothing to the score. A fill level says how much upkeep a machine needs,
   not how busy it is — scored, an 85%-full idle disk would read as 85% busy and push work off
   it. The same series feeds the disk push alert and the Fleet screen's Disk gauge.
7. **No age cap on a quota reading** beyond the reset rule. The 5h window bounds itself — a
   reading older than 5h is past its reset and reads 0% — so only the 7d window can drift, and
   only through use the fleet does not see. Fleet accounts are used almost only inside the
   fleet (the owner, 2026-10-16); the rare cloud session is a blip the next
   `/usage` refresh (M4) overwrites. A cap would fail every time a machine sleeps past it, and on the
   account with the most headroom; no cap fails only on unseen use, for one dispatch, until the
   next reading corrects it — the `/usage` refresh a session's events or the minute timer
   trigger (M4; before it, the session's own `rate_limits` report). Revisit with a 7d-only cap (~24h) if
   out-of-fleet use becomes routine.
8. **Score weights and the rest of `SchedulerConfig`** (set with the library, 2026-10-16;
   `scheduler/src/config.ts` is the copy that runs): weights account 1, cpu 2, memory 1,
   dependency 4, queue 1, keepFree 8 (a flat 0/1, added with traits, 2026-11-12: `globalMax`'s
   worth of in-flight tasks on a competitor, a competitor near 74% memory); a memory ceiling of 92%
   (`mem_high`). _Owner, 2026-12-16:_ CPU and memory score apart, CPU a linear fraction and memory the
   account's convex cost, replacing `machine 4` on `max(cpu, mem)`: memory is what has killed sessions
   and machines since the disk growth was fixed, while CPU is rarely high for long; sticky bonus 2; per-task estimate 5% of a 5h window and 1% of a
   weekly (all-models or per-model); no cap on in-flight tasks unless the owner sets the session limit
   (2026-11-17: a stored record set from the PWA, DESIGN.md "Session limit"; a constant global max of 8
   until then); a reservation's TTL 240 s
   (`reservationTtlMs`; 120 s, twice the replay window, until attachments (DESIGN.md, 2026-10-28)
   put a download of up to 120 s before launch: it outlives the leader's 210 s wait for a spawn
   reply, so no launch can start after the TTL check has proved the task never landed). The estimate is per span
   (owner, 2026-10-18): one number for both added a task's 5h share to every week, so a
   standard tier (then ×6.25, item 17) at 41% weekly with one task in flight projected 104% and
   scored ~8000× worse than any other account. 1% is a guess at a week's share; tune both
   from observed deltas. Account and memory pressure are the convex cost (1 at 50%, 16 at 80%) while the others
   are fractions or counts, so the weights put a pegged CPU, or the farthest base, on
   the scale of an account near 60%. First guesses, to tune from decision records; nothing
   observed yet argues for them. _The per-account cap that follows went 2026-11-17 with the session
   limit (owner): an account is bounded by its quota line alone, and the queue runs free by default._
   **Per-account max 4** in-flight tasks (`accountMax`, added
   with M3 item 5, 2026-10-17): half the global max, so one account cannot take every slot,
   and an account's parallel sessions draw on its 5h window together — at the 5% estimate, four
   already project +20%. A fleet on one account therefore runs at most four `auto` tasks at
   once; raise it here if that bites. **2 on a standard tier** (owner, 2026-10-29): the cap is
   per tier (`TierProfile.accountMax`), since a standard task projects 25% of its 5h window
   (item 17) and four would fill it; a premium tier and an unknown tier keep 4.
9. **An unreported `free` is not under the disk floor.** The floor guards a disk known to
   be full; read as unknown-therefore-filtered, a machine with no statfs answer would never
   get work. Unlike quota, nothing about a missing disk reading makes it the risky choice.
10. **A running task is `lost` after 15 min absent** (`lostAfterMs`, set with item 6,
    2026-10-16). Long enough that a laptop lid closed for a coffee does not flip its task, short
    enough that a forgotten machine's task stops reading `running` the same session. Recoverable
    either way: the machine's own `sessions` settles it when it returns, so a short bound costs a
    label, never a twin.
11. **Task records stay small** (owner, 2026-10-17): a task prompt is at most 8,192 characters
    (`TASK_REQUEST_LIMITS.prompt`), a record's ciphertext 40 KiB (`STORE_MAX_CT_LENGTH`) and a
    create's 28 KiB (`STORE_CREATE_MAX_CT_LENGTH`), and `task:` holds 128 (`MAX_TASKS`), so the
    whole queue lists in one frame with no paging (checked in production 2026-10-18, and in headless Chromium and Firefox 2026-10-18 with a 5.13 MB
    frame intact; WKWebView open; DESIGN.md "The store", Send size). A task names its work ("implement this
    Linear issue, and here are the details") and the session gathers the rest with tools; 8K
    characters is far more than that takes. A direct spawn is not bound by it. Raised from 32 KiB
    on 2026-10-17 (the M2 review), so a full create leaves the leader room for its own fields;
    the measurements are DESIGN.md's (_Scheduler_, "The store", "Versions").
12. **Running tasks are checked against their machines every 2 min** (`sweepIntervalMs`, set
    with the M2 review, 2026-10-17): the backstop for an `ended` event that never arrived,
    whose task would otherwise hold its slot for good; `awaiting-merge` tasks ride the same
    sweep, for a merge event that never arrived. One `sessions` per connected machine
    holding running or `awaiting-merge` tasks, shared with the pass's other checks; a lost event costs at most
    two minutes of a slot, where a sweep every pass would cost a call per busy machine per
    status beat.
13. **Fifty finished tasks are kept** (`keepFinished`, set with M3 item 4a, 2026-10-17; M2's
    leader kept the same number as `KEEP_FINISHED`): enough for `queue` to show recent
    history, and with M2's 64 unfinished at most still under `MAX_TASKS` (128). Pruned oldest
    first (ties by id), never one an unfinished task names. A pass or takeover prunes only at
    `pruneAt` (96) records, which narrows the window in which a finished task an app is about to
    name in `deps` is gone before the leader hears of the create; it does not close it. M2's leader
    also pruned on every submit, bypassing `pruneAt`, until 2026-10-18.
14. **A task `lost` over 7 days fails `lost_expired`** (`lostExpiryMs`, set 2026-10-18, owner).
    Why: never pruned, it counted toward `MAX_TASKS` and persisted across terms. It ages
    from `absentSince`, else `createdAt`. A task whose machine is connected is left to its own
    `sessions` check. Cost: a machine asleep past it may still run the session, untracked
    (DESIGN.md "Expiry").
15. **A task `awaiting-merge` over 7 days fails `merge_expired`** (`mergeExpiryMs`, set
    2026-10-18, owner). It ages from `endedAt`, or `createdAt` on older records. Its
    `after: "merged"` dependents fail with it. Seven days is the launch ledger's own age bound:
    past it no machine can report the merge, and a `here` task's merge is never read back, so
    it needs mark-done before then.
16. **A finished task keeps no prompt** (owner, 2026-10-18). The leader drops it on the write
    that finishes the task (`forgetPrompt` in `#update`), and strips finished records that still
    hold one in its next passes (`#forgetPrompts`, 8 a pass). Nothing keeps a finished
    prompt: the transcript on the machine is the copy from when the task ran, and a task that
    never ran (cancelled or marked done while waiting, expired, a failed dependency, a spawn
    refused before launch) has none. Slugs derived from it (window, branch) stay as labels
    (DESIGN.md, Scheduler, "The library").
17. **Tiers differ, so a percentage does not compare across them** (owner, 2026-10-18). A Team
    premium tier (`seatTier` `team_tier_1`) has 5× a standard tier's (`team_standard`)
    limits (Anthropic's Team plan page; 6.25× is premium against an individual Pro plan, until
    2026-10-19 misread as against standard, which is itself 1.25× Pro), and only premium covers Fable from quota; on standard Fable is billed to credits.
    So a Fable task never goes to a tier that doesn't include it — `model_not_included`, a hard
    filter that extra usage does not spill past — and the per-task estimate (8) is scaled by
    the tier's `capacity`: 5% / 1% (5h / 7d) on premium, 25% / 5% on standard, which keeps heavy work off the
    small tier through the existing line and score, with no task-size field. Premium's own
    Fable allowance is not modelled separately; its `7d Fable` window is what routing reads,
    and only for Fable tasks — a full Fable week leaves other models' work free.
    The table is `tiers` in `scheduler/src/config.ts`, keyed by the tier string the daemon
    reads from `.claude.json` — mapped, not set per account, so it needs no account records
    (M4). A tier the table doesn't name, or none (an older daemon, a non-Team account), keeps
    today's estimate but includes no gated model: an unknown tier may bill Fable to credits.
18. **A machine asleep 2 min holds no concurrency slot** (`slotReleaseAfterMs`, owner,
    2026-10-26). Its in-flight tasks stop counting toward the session limit (then `globalMax` and `accountMax`) and projected
    usage, with no change of state; on return they count again and the fleet may sit over a cap
    until work drains. A blip or relay reconnect frees nothing, and a dark wake restarts the clock, so after each one
    the slots come back only after the connected-read window (~2.5 min, DESIGN.md) plus the grace; `lostAfterMs` (10)
    stays 15 min, because `lost` writes records and settles reservations. Nothing else counts them:
    the batch-bound carve-out went with batch strategies (2026-10-26). DESIGN.md "Session limit" has the rule and the rejected alternative.

19. **A continuation `ready` over 4 days fails `continue_expired`** (`continueExpiryMs`, owner,
    2026-10-27). Without it an unplaceable continuation (target re-keyed, clone gone, daemon rolled back)
    waits until cancelled by hand. Fixed in `DEFAULT_CONFIG`, not per machine: expiry runs in the leader and
    leadership moves. Not tied to reap's `minAgeDays`, which is about worktrees, not queue entries. The
    ceiling is the launch ledger's age (7 days): past it the target daemon refuses the continuation anyway,
    so failing earlier is never premature; a test pins the relation. A continuation expires at this bound
    pinned or not; a pin without `continues` has its own (21).

20. **A session idle at its prompt 10 min holds no concurrency slot** (`idleReleaseAfterMs`, owner,
    2026-10-27). A `running` task whose own machine reported `idle` (main turn ended, no dialog open)
    and nothing since stops counting toward `globalMax`, `accountMax` and projected usage, its state
    unchanged — the "done, want a follow-up?" session that was never settled. Its next state counts it
    again, over a cap or not, as item 18's do on return. `needs-input` keeps its slot: a dialog is
    mid-task, so work resumes for certain when it is answered. Detected from the mod's `idle`, never
    from what the session wrote. A release outlives a leader change (2026-11-13): the leader stamps
    it on the task record once it begins, and a new leader reads the stamp on takeover. DESIGN.md
    "Session limit" has the rule and the residuals.

21. **A pinned task `ready` over 30 days fails `pin_expired`** (`pinExpiryMs`, owner, 2026-10-27).
    A pin (`pin.deviceId` or `pin.account`) to a machine retired or re-keyed, or an account signed out for
    good, otherwise waits forever: never pruned, counted toward `MAX_TASKS`, holding a place in the
    20-task `queue` reply, and liable to start a stale prompt if its machine ever returns. 30 days is
    the tombstone's life (`STORE_TOMBSTONE_MS`), the month `queue_expired` names, by choice (admission
    stops a day short of it for clock skew); from `createdAt`, as 19 is. A pin released from `blocked`
    already past it fails before dispatch rather than launching. One bound and one code for
    machine and account pins, the message saying which. Pins only: an unpinned `ready` task no machine can
    take (a fleet-wide `repo_absent`, `avoid` of every machine) is out of scope on purpose, since a bound
    there also fails tasks held only by quota or caps; decided separately. Rejected: hand cancel only,
    ranking long-waiting pins below finished tasks, a shorter account-pin bound, a leader-written `readyAt`.
    DESIGN.md "Expiry" has the record.

22. **An automatic quota pass refused for a reason that can pass is retried once, 5 min later**
    (`quotaPassRetryMs`, the stage 3 plan, 2026-11-12). The retry waits so it does not fire on the next 30 s tick
    into the same failure (a push that failed, a PR that could not be read); a SSH-agent or network
    blip passes in that time, a missing credential does not. One retry per window reset, then the
    leader alerts and stops: a task that cannot be passed needs a person. DESIGN.md "The automatic
    trigger" has the record.

## Risks / unknowns

- **Bearer-token blast radius grows, by one act.** Today a token holder can register junk and
  delete registry entries, which DESIGN.md calls harmless because the daemon rebuilds them.
  Queued tasks are not rebuilt: a token holder can list the queue (ciphertext) and create junk
  (the leader skips what doesn't decrypt, as the PWA does for the registry). It still cannot
  read a prompt, forge a task, roll one back (version binding), or replay a deleted one
  (tombstones and the 30-day admit rule, M3 item 0). Accepted: what is lost is a
  pointer to work, never the work or the repo it lives in; the remedy is the one that already
  exists (rotate) — which stops new junk but clears none: junk stays until removed by hand, and
  a full `task:` refuses every enqueue until a person clears the unreadable records from the Work screen (`discard`; DESIGN.md Threat model, item 3, M3 review S2). DESIGN.md's "destroys nothing that exists" paragraph has this caveat since
  M3 item 1 landed (2026-10-17): the token cannot delete a task, only add junk within the caps.
  M4's account records add a smaller one: being app-writable, a token holder can overwrite an
  alias with junk that readers skip — but not read or forge one, and not delete it, since
  `account:` refuses deletes (#8); the next real edit overwrites the junk. Nor can it roll one
  back (an old blob put back lands at a higher version and reads `version_mismatch`), which
  holds only while `account:` refuses deletes and no key's version history is reset: an operator
  reset of `account:` storage with the PSK unchanged (a DO migration, `deleted_classes`, a redeploy
  to a fresh worker) reopens it, so rotate the PSK or bump `ACCOUNT_KEY_HKDF_INFO` then. It can also create
  junk account keys up to the prefix's cap, which nothing in the product removes (DESIGN.md
  Threat model, item 3). Holding the leader's term would be a larger act — next item.
- **Leader capture** (decided 2026-10-16, M2 and M3's gate; built). A bearer-token holder could
  mint a capable id and outlast a real leader's socket. The relay now nominates only
  `SCHEDULER_LEADERS`, a Worker secret, and apps believe a nominee only with its `lead-proof`. The
  record, rejected options and what remains (the allowlist's own trust, a listed machine's
  stolen seed) are DESIGN.md _Scheduler_, "Leadership", and _Threat model_, item 3.

- **Prompts at rest on Cloudflare.** Sealed under the PSK like `info`, and ciphertext length is
  unpadded, so the relay bounds prompt length — the same concession as live frames. At rest
  only while the task is unfinished (Settled defaults 16).
- **`/usage` is Claude Code's behaviour, not a contract.** The 60s debounce, the cache shape,
  the zero cost and the `--safe-mode` flag were read off 2.1.304 (2026-10-20), `--no-session-persistence`
  leaving the cache write alone off 2.1.322 (2026-11-11); an update can move
  any of them. The cache file staying the result is what keeps a change visible: a refresh that
  stops moving `fetchedAtMs` logs, and the reading ages into the reset floor rather than lying.
  Its memory (~350 MiB a run) is the other cost, bounded by one spawn at a time and the
  staleness check. Each refresh is also a full Claude Code process that writes the exclave's
  `.claude.json` alongside live sessions, so it inherits Claude Code's own concurrent-writer
  behaviour for that file.
- **Session `rate_limits` cadence** — retired with the source (2026-10-20): the `/usage`
  refresh's timer covers an exclave no session is active in.
- **Stacked rebases**: when A changes in review, B's branch drifts. v1 does nothing
  automatic; the dependent's preamble names the base so the session can rebase.
- **Leader churn is mostly deploys** (looked at 2026-10-16, M2's gap 2). Term 31 within ~6h of
  leadership landing (13:57Z). The term bumps on every leader change, every new socket of the
  leader, and every move to or from no leader, so a relay deploy — which drops every socket —
  costs about two terms, and each merge's self-update restarts every daemon, the leader among
  them. That day had seven relay deploys after 13:57Z (CI deploys the relay on any `shared/`
  change, which most M2 PRs touched), and a laptop's socket also dropped on sleep and network
  changes (`pong deadline missed`, close 1006), handing the role to another machine by design
  (stickiness holds only across a reconnect the relay sees before the old close). No nomination
  or socket bug found. It matters from M3: every change is a takeover — a full store list, plus
  one `sessions` read per machine with an in-flight task — so churn costs reads, never tasks.
  Revisit if terms keep climbing on a quiet day: the relay logs every change as
  `scheduler term=<n> leader=<id|none>`, kept by Workers observability, so a day's history is in
  the dashboard without `wrangler tail`.
- **Daemons on old versions** report no `exclaves`/`origin`/`taskId`. The scheduler treats
  such a machine as ineligible for `auto` (it can't know which account a spawn would bill,
  and can't dedupe a re-dispatch), while `seance spawn --now`, the only direct path left, keeps working. Self-update makes
  this a short window.
- **An admitted task the leader never placed** (resolved 2026-11-17; seen 2026-11-12 and twice more since). On ubuntu CI (run
  43224839001, attempt 1) `e2e/mcp.test.ts`'s pinned task logged `op=admit` and then nothing for
  20s: no reservation, no spawn, no store timeout, no refused write, the daemon's socket up
  throughout. The likeliest reading is a route that chose no machine on the admitting pass, then no
  registry change, nudge or 30s tick inside the test's wait. In the same suite the broker's app-role
  connect failed `relay_unavailable` twice (10s each) while the daemon's own socket still answered
  store reads, so the remote machine never listed. One cause in the shared client's registry
  settling would explain both, but nothing proves it. Not reproduced locally: 12 runs, idle, under
  CPU load and as a full suite. The test's timeout messages now carry the route decision and the
  remote daemon's log, so the next occurrence names the mechanism. If it was a route rejection that
  cleared on its own, a placement that waits on the 30s tick is a product gap, not only a test one.
  _Follow-up (2026-11-12):_ no such wait found in code. Admission and routing run in one pass
  (`scheduler.ts`, the admit then route), and every routing input the relay delivers starts a pass
  when it changes: a new `machines` array from `#rebuildMachines` (`sameMachine` compares status,
  exclaves, capabilities, `connected` and the info fields, so a register, each status beat, a
  connect or a disconnect), a `fleetQuota` change, a `task:` `store-changed` (`daemon/src/leader.ts`).
  Exclaves arrive in the register blob, not the status, and the relay holds a status behind a
  pending register (`relay/src/hub.ts`), so neither can land unticked. Only time-driven inputs (a
  slot freed by an idle task, a `until: reset` hold lifting, a quota window resetting) wait for the
  30s timer, and none applies to that test. Unproven alternative: a term change after the admit
  (its writes then throw `StoreRevoked`, cutting the pass before the reserve) — the CI job log holds
  only the failure, not the daemon's lines, so it can't be checked there. That run's test also died
  at bun's 15s timeout before its 20s poll could report; #400's 90s budget lets the next one print
  the decision. Still open.
  _Resolved (2026-11-17):_ a race in the shared client, not a missing pass. The decision, caught by
  probes on a looped ubuntu job (2 of ~325 full-suite runs, both in `e2e/amend.test.ts`), was
  `status_stale` on every pass while the test's own client held a current status. A daemon registers
  twice at boot (the rescan re-registers), and the leader's leg connected between the two: its first
  push carried the first register's status, whose decrypt was still pending when the second
  register's push and the current status frame landed. The slow open then settled last and overwrote
  the current status in `#statuses`; `#rebuildMachines` dropped it for its scan, so the machine read
  as having no status until the next beat, 30 to 60s out. `#decryptStatus` now lands an open only
  while it is still the newest status asked for that machine (`#statusWanted`, reset with each push),
  and `#decryptLeadProof` the same for the lead proof, whose slow open could leave a new term's
  leader `unverified` until the next push. `pwa/test/client.test.ts` holds each open at WebCrypto
  to pin both orders. The mcp occurrence's log is gone, so it is matched by signature only.
- **A second `replaced`** (2026-11-18, found and fixed). Twice on the Ubuntu CI runner (runs 44321272872 and
  44325388961), and twice in local full runs on macOS, the adapter feed's re-tag test (`daemon/test/adapters.test.ts`)
  saw a `session-gone replaced` it should not have. The feed's read joined the pane list with facts read after it (the
  conversation table's sweep lists panes again; the claude descent is a later `ps`), so a pane tagged or re-tagged in
  between paired one listing's task with a process found under another: a record of a session that never existed, then
  `replaced`. Forced by holding a tag write until a feed listing had passed it and delaying `ps` (10/10 before, 20/20
  after). A read now lists the panes again after its last fact and is thrown away as torn when a pane both lists hold
  moved (`read` in `daemon/src/adapter-feed.ts`); `daemon/src/adapter-feed.test.ts` stands in at tmux and `ps` to hold it.
- **Reversibility is only as real as the adapter boundary.** If daemon code starts reaching into
  `scheduler/` internals, or the library grows an import from `daemon/`, the move to a fixed
  machine becomes the rewrite this design exists to avoid. Enforced the way `raycast/` enforces
  its layering: `scheduler/test/layering.test.ts` fails on either import direction, and proves
  its detector catches each.
