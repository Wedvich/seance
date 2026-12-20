# CLAUDE.md

Séance spawns remote-controlled Claude Code sessions on dev machines via a blind relay. Bun workspaces monorepo:
`daemon/` (seanced, one per machine), `relay/` (Cloudflare Worker + Durable Object), `pwa/` (Vite + Preact app),
`raycast/` (a local-only Raycast extension, spawn only), `shared/` (wire types, envelope crypto, the app-role
RelayClient), `scheduler/` (the scheduler as a pure library: routing, task state, reservations; no I/O, hosted only by
the leader's modules, `LEADER_MODULES` in `scheduler/test/layering.test.ts`), `archivist/` (`seance-archivist`, the
fleet's optional history service; it imports daemon modules by path, never copies them) and `e2e/` (full-stack tests,
no shipped code). `claude-mods/` is not a workspace: Claude Code function-hook plugins, installed by
`seance mod install` (DESIGN.md, "Claude Code mods").

## Where the record lives

**This file holds rules and pointers, never the record.** A decision, its history, its evidence or a feature's build
state goes in DESIGN.md or a doc; here goes only a rule an agent must not break, and where its record lives. A
subsystem's rule goes in its `.claude/rules/` file. `scripts/claude-md.test.ts` caps this file at 20 kB and checks
every rules file is listed below and every glob still matches a file.

Read a doc before changing what it covers. Each opens with a **Status** line (built, spec, draft, not to be built):
trust it over this list and over memory. A change to behavior a doc describes updates it in the same commit. Docs are
not auto-discovered, so a new one gets a line here.

- **README.md**: setup, deploy, update; the archivist's setup and move-the-seat runbook (step 9).
- **DESIGN.md**: the decision record: architecture, wire protocol, threat model, every rejected alternative. Protocol
  work starts at "The map: one spawn, end to end" (which module owns each frame); `shared/src/types.ts` is the schema
  of record, so a frame change touches both. Its "Archivist" section: before history, retention, registry roles or
  the Fleet screen's charts.
- **TAXONOMY.md**: one name per concept, in UI, docs and code. Before naming anything a person sees, or a new module,
  type or field; a retired name fails a test.
- **docs/development.md**: commands, local dev, deploy mechanics, test layering and the evidence behind the testing
  rules. Before running the suite, local dev or deploying.
- **docs/psk.md**: where the PSK lives per platform and how import keeps it off argv; the only prose home of both.
- **docs/platform-notes.md**: Linux/WSL services: linger, the Windows logon task, the service-definition lag. Before
  install, update or service code.
- **docs/scheduler.md**: the scheduler's plan and milestones. Before scheduler work.
- **docs/drain.md**: closing and draining a machine. Before scheduler routing or shutdown work.
- **docs/leaving.md**: the daemon's sealed `leaving` note. Before shutdown, presence or the systemd unit.
- **docs/messaging.md**: session messages and the adapter seam. With DESIGN.md's "Adapters", before a leader event op
  or an adapter.
- **docs/doing.md**: `self.doing`, `status` answered from it, coalesced wakes. Before `doing`, receipts or the inbox
  mod's delivery.
- **docs/gh-watch.md**: GitHub watches. Before the PR poller, `askGithub`, watches, or a new way to wait on GitHub.
- **docs/custodian.md**: the custodian. Before despawn, reap's merged check, a pane's tracked state, or anything that
  reads a live session's screen.
- **docs/agents.md** and **docs/codex.md**: agents other than Claude Code, and Codex as a first-class account. Both
  before any Codex work, a second agent, or making the launch path agent-neutral.
- **docs/orchestrator.md**: tracker projects as task graphs. Before amending deps, finding tasks by ref or batch,
  `archive-find`, anything that reads a tracker, or a non-task session.
- **docs/overlap.md**: tasks changing the same files: footprints, overlaps, conflict notes, continue on conflict.
  Before branch-state, `pr-blocked` or restack work.
- **docs/tags.md**: tags and session identity, with DESIGN.md's "Tags and session identity". Before a field that labels
  a session or task, session identity or adapter addressing.
- **docs/work.md**: the Work screen. Before the session list, `sessions`' reply or the Work screen's sections.
- **docs/usage.md**: token usage and its interim report (`scripts/usage-report/`). Before transcript reads, the usage
  ops or screen.
- **docs/roadmap.md**: index of the 2026-12 specs and the owner's decisions on them: the Work lifecycle, session
  events and view, the PWA reply, orchestrator input, repeat and hooks, variants, watch comments.

## Deploys

- **A merge to `main` is the deploy.** CI deploys the relay and the app by itself when a push to `main` touches them
  (`deploy-relay`, `deploy-pwa`; docs/development.md, "Deploying"), with no approval step. After a merge, never report
  a deploy as pending or as needing a go-ahead: watch the `main` run and report its deploy job. Never deploy either by
  hand after a merge, which races CI.
- Before any deploy by hand or other Cloudflare operation, confirm auth with `bun run wrangler whoami` from inside
  `relay/` or `pwa/` (mechanics in docs/development.md). If the output doesn't name an authenticated account, stop and
  ask the user to run `wrangler login` rather than discovering it mid-deploy.

## Parallel work

- **Queueing related tasks**: put the edits they share (a new `CAPABILITIES` flag, types, DESIGN.md stubs and map
  entries) in one first task, and queue the rest side by side after it with `after` `when: "merged"`. Chain with
  `after` only tasks that rewrite the same section: run side by side, they only turn the wait into a rebase.
- **Add an entry where it belongs, not at the end**: at its sorted place in a sorted list, else beside the entry it
  relates to. Two PRs appending to one list conflict, whatever each adds.

## Testing

Writing or changing a test: `.claude/rules/testing.md` loads with any test file. Every change:

- **A flaky test is a bug, not acceptable in a PR or on `main`.** Before a PR adds or changes a test, admit it
  (docs/development.md, "Admitting a test"): run its file with `bun run test <file> --rerun-each=20 --randomize`, then
  again under CPU load, and make sure every real-time window it races (a grace, a debounce, a timeout it does not
  drive) is driven by the test through an injected clock or a held boundary, or outlasts the test's own timeout,
  never sized to outlast a slow machine. Reruns and load alone miss a window lost only on a busy CI runner. Fix a flake
  by reproducing it first (the `/fix-flaky-test` method), never with `--retry`, a per-test `retry` or a longer timeout.
- Run the suite with `bun run test` (`scripts/test.ts`), never bare `bun test` or a top-level `bun test --parallel`:
  parallelism lives between shard processes, since `--isolate` resets the once-per-process memos, and booting workerd
  within ~100 ms of a dispose in the same process breaks its stdio. (`--parallel` inside the two daemon shards is fine.)
- Runner is `bun:test`, not Vitest, deliberately (DESIGN.md). The one exception is `claude-mods/`, whose tests only
  `claude plugin test` can run.

## Recurring rules

Stated once here; every subsystem rule assumes them.

- **Bound by peer pid, never by a field.** A local-socket frame that acts for a session (`session-event`, `message`,
  `inbox`, `watch`, `custodian`) is bound to its pane by the kernel-reported peer pid, never by anything it sends, and
  refused where the host names no peer (`peerPidSupported`) or the pid came back null; `session-event` alone falls
  back to its `pane` on a host that names no peer at all. Where a binding names a session it is the `claude` process
  (`<pid>:<start time>` of the innermost `claude` on the peer's chain), not the pane or its pid.
- **Some stdouts are data channels.** Nothing reachable from `seance mcp` (JSON-RPC), `inbox-cli.ts` (the inbox mod's)
  or `custodian-cli.ts` (the round's) may call `log.ts`; `daemon/test/message-layering.test.ts` holds it. That is why
  `readState` exists beside `loadOrInitState`.
- **The owner's sealed act.** An op only the owner may make (`availability`, `session-tag`, `custodian`, `owner-reply`) is honoured
  only sealed `from: "app"` on the relay leg, parsed into a fresh value by its own parser, audited without a payload,
  and is on none of `LOCAL_OPS`, `BROKER_OPS` or MCP, so a session can never make it. A client offers it only where
  its `CAPABILITIES` flag is advertised.
- **Offer only what the peer advertises.** A client sends a new field or op only to a _verified_ leader (and target
  machine) advertising its `CAPABILITIES` flag, since an older peer drops what it does not know and acts anyway. A new
  task-record field goes through the one task sealer with a marker (a dep sentinel) an older leader's parser refuses.
- **Text never reaches a log.** Prompt and message text, notes, labels, tags, task, PR and watch URLs, bearer-handle
  ids, credentials, and anything a pane, an adapter, `gh` or git wrote never reach a log or an audit line. Audit lines
  carry ids, counts, enums and outcomes, under an origin per surface.
- **Argv-array exec.** The one shell string is the tmux inner command, every wire-supplied value through `shq()`.
  `spawn` resolves repos by name against the cached scan set, never a path from a frame.
- **Every spawn, despawn and reap audits** through its one formatter under its own origin; a new surface adds an
  origin, never reuses one (`.claude/rules/audit.md` lists them).
- **A new act is a threat-model change.** Widening a frame's acts, an op allowlist, the broker, a verb or a seam is
  recorded in DESIGN.md in the same change, never a tweak.

## Path-scoped rules

Subsystem requirements live in `.claude/rules/`, each loading when you read or edit a file its `paths:` names.
DESIGN.md defers to them for the rule. When a change reaches a subsystem from a file outside its globs, read its rules
file yourself first.

| File                            | Covers                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------- |
| `.claude/rules/testing.md`      | Writing tests: waits, first execs, stubs, tmux, servers, relay doubles, e2e cleanup     |
| `.claude/rules/install.md`      | What outlives a command: units, plists, the MCP entry; `process.execPath`; root         |
| `.claude/rules/local-socket.md` | The local op socket and its allowlist, the fleet broker, `session-event`, session names |
| `.claude/rules/messages.md`     | `message` and `inbox` frames, replies by handle, cross-machine routing                  |
| `.claude/rules/watches.md`      | The daemon's GitHub watch table and its notes                                           |
| `.claude/rules/adapters.md`     | Adapters: config, supervision, state out, delivery, subscriptions, install verbs        |
| `.claude/rules/custodian.md`    | The custodian's round, sandbox, socket, verbs, owner verbs and controls                 |
| `.claude/rules/drain.md`        | Closing and draining a machine, the drain's session ask                                 |
| `.claude/rules/archivist.md`    | The archivist's key, ops, layering and archives                                         |
| `.claude/rules/raycast.md`      | The Raycast extension's layering, credentials, runtime and TypeScript pin               |
| `.claude/rules/audit.md`        | Audit origins, one per surface                                                          |
| `.claude/rules/credentials.md`  | Credentials in the daemon: `CREDENTIALS_DIRECTORY`, auth health                         |
| `.claude/rules/identity.md`     | Registry entries, `openAtRest`, lead-proof, signed register, nomination, the seat       |
| `.claude/rules/scheduler.md`    | Leader requests, launch ledger, continuations, version floor, passes, amend, limits     |
| `.claude/rules/task-records.md` | Reading task/account/quota records, the one task sealer and its sentinels, traits       |
| `.claude/rules/relay-store.md`  | The relay's store: prefixes, term fence, write floor, deletes                           |
| `.claude/rules/attachments.md`  | Attachment objects: relay routes, daemon fetch, PWA upload                              |
| `.claude/rules/github.md`       | `pushTaskBranch`, the leader's PR and watch reads, reap's check, the GitHub budget      |
| `.claude/rules/push.md`         | Web push endpoints, the service worker's fixed texts, deep links                        |

## Conventions

- Imports carry explicit `.ts` extensions; `shared/` is consumed as raw TS via `workspace:*`, with no build step
  anywhere except the pwa.
- A PostToolUse hook (`.claude/settings.json`) runs oxfmt on every file you write; don't add manual formatting steps.
- Errors that cross the wire are structured codes (`SPAWN_ERROR_CODES` in `shared/src/types.ts`), not free-text
  throws. Any op can also answer with an `ErrorResponse` (`TRANSPORT_ERROR_CODES`: a crashed handler, an oversized
  reply), so an op's code list spreads those, and every `request<T>` resolves to `T | ErrorResponse`: narrow it
  (`"ok" in reply`, or `reply.ok`) before reading a field.
- Comments state rationale and constraints, not narration; match that density and style.
- DESIGN.md's threat-model invariants are requirements, not observations. The ones any change can hit are the
  recurring rules above; the rest live in `.claude/rules/`, by area. Don't let changes drift from them.
- Every tmux call that opens a pty (`new-window`, `new-session`, `split-window`, `respawn-pane`, `respawn-window`) goes
  through `tmuxOk` (`daemon/src/tmux.ts`), in product code as in tests. tmux `-F` format strings use printable
  separators (tmux 3.4 mangles tabs), and sockets Bun dials into workerd set `perMessageDeflate: false`.
- **Two TypeScript versions on purpose**: the root is on TS 7, `raycast/` pins TS 5.9. Never unify them
  (`.claude/rules/raycast.md`).
