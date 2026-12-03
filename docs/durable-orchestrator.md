# The durable orchestrator: a project's run as data, not a script — input to Q12–Q18

**Status: draft, nothing built (2026-12-02). Spec input to docs/orchestrator.md's Q12–Q18 only, not a plan to
build.** Written from the T3 Code comparison (one of the specs indexed in docs/t3-borrows.md). It proposes answers to Q12, Q14, Q15
and Q16 and narrows Q13, Q17 and Q18. These are inputs for the owner's decision on those questions, weighed with
milestone 3's evidence. Every decided question (Q1–Q11) stands as decided.

**Decided by the owner (2026-12-02):** "Orchestrator-as-workflow: spec input to orchestrator.md Q12–Q18 only;
milestones 4–5 must not be built yet." The same steering decided two trigger questions this file depends on (the
docs/triggers.md's spec holds them):

- **Recurring not-before (`repeat`) may be built.**
- **Webhook triggers stay spec only.** They mean a plaintext payload at the relay and a new public endpoint, and they
  conflict with Q9 and Q14.

So a round started by `repeat` can exist one day, a round started by a hook is out, and nothing below is built now.

Milestones are named in full, as in docs/orchestrator.md. Vocabulary: **settle** keeps its Séance meaning, a task
reaching `done` (DESIGN.md:754, #21). T3 uses "settle" for a thread going idle, which this file never does.
**Run** here means a project's work in flight, not a T3 workflow run. **Gate** is the new step kind (§3).

## Problem

docs/orchestrator.md §3 leaves an orchestrator as a **long-lived** session that holds the project's plan, and lists
the costs it would have to pay: context fills, liveness, a pass of its own. The research report names the deeper
problem. A plan held in one conversation is state that only that conversation has. A successor inherits a summary,
not the plan, and a crash loses whatever had not reached the tracker or the queue. T3 answers this with durable
workflows: deterministic code checkpoints every step and calls agents as steps. The report recommends a "project run"
record in the relay that holds steps, state and a pending human question, all sealed, with a cheap agent proposing the
steps and code executing them.

Three things have to hold whatever the shape:

1. **Survive leader changes and relay deploys.** Both are routine ("Leadership", `scheduler:term`; every daemon
   self-update). A run must not live in one daemon's memory or on one machine's disk.
2. **Ask the owner durably.** "Approve the release" must wait days if it has to, reach the owner's phone, and be
   answered from the PWA. It must not be a `needs-input` prompt in a session that may be gone by then.
3. **Keep the plan out of a single context.** Whatever proposes steps must be able to restart cold.

## What T3 does

Verified 2026-12-02 against `docs/user/workflows.md`, `skills/t3-workflows/SKILL.md` and `docs/user/project-settings.md`
in pingdotgg/t3code on `main`. Where neither page says something, the bullet says so.

- **Workflows (Labs), off by default.** `.ts` files in `~/.t3/workflows/`, hot-reloaded, run with Node's type
  stripping on Effect v4's `effect/workflow`. `T3`, `Effect`, `Schema` and others are injected globals, and `node:*`
  built-ins can be imported. Neither page makes any sandbox claim.
- **Steps and triggers.** `step` (code, journalled), `agent` (a thread), `sleep`, `wait` (a signal),
  `pullRequests.wait`, `invoke`/`start` (child runs, fan-out), `ask` (choices, a timeout returning `None`); triggers
  `every`, `daily`, `webhook`, `issues.opened`/`pullRequests.opened` (polled about once a minute).
- **Durability by replay.** Every step's result is stored, and the body re-runs from the top after a wait or a
  restart, with completed steps returning their stored values. Code between calls "must be deterministic", and a step
  may run more than once, so effects should be idempotent. Runs advance only while the server that started them is
  online. The store's backing technology is not documented.
- **The human.** Questions appear under **Needs you** in **Open workflows** (web, desktop) and in `t3 workflow
  questions`/`signal`. _Not verified:_ whether one pushes to a phone.
- **Rule of thumb** (workflows page): a scheduled task for a single prompt on a timer or webhook, and a workflow for
  multi-stage pipelines.
- **Single machine.** The pages never say "single machine", but runs advance only on the server that started them,
  and a linked environment runs only the agent thread remotely. The report's claim reads as correct.

## What Séance has

Most of T3's step vocabulary already exists in Séance as task-record fields, and those records are durable in exactly
the way requirement 1 asks.

| T3 primitive                       | Séance today                                                                                                                           |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| durable store, survives restart    | `task:` records in the relay DO, sealed, overwritten only by the term-fenced leader (`STORE_PREFIXES.task`, `shared/src/types.ts:426`) |
| executor survives its machine      | the leader role moves with nomination, and a new term re-reads the store (DESIGN.md, "Leadership", "The leader")                       |
| `agent(...)` step                  | a task, an ordinary `claude --remote-control` session                                                                                  |
| step ordering, join                | `spec.deps`, `after: opened \| merged \| done` (`DEP_AFTER`, `shared/src/types.ts:3155`), 16 edges                                     |
| `pullRequests.wait(until: merged)` | `after: "merged"`, or `until: "merged"` on the task itself                                                                             |
| `sleep`, `daily`                   | `notBefore` on a task (DESIGN.md, Scheduler, "Not before"); recurrence is docs/triggers.md's                                           |
| change the plan mid-run            | `amend`, deps included (milestone 1, DESIGN.md "Amending a waiting task")                                                              |
| `t3 workflow list/show`            | `get_queue`, and `find_tasks` by ref or batch (milestone 2, spec)                                                                      |
| `cancel`                           | `cancel_task`; dependents fail `dependency_failed`                                                                                     |
| a long step outgrowing its context | the successor pass, carrying the record's `creator.*` tags (`chainTags`)                                                               |
| a session waiting on GitHub        | `watch_github` (docs/gh-watch.md); it is bound to a live pane, so it cannot outlive its session                                        |
| `ask` (a durable human question)   | **missing.** `needs-input` lives in a session and dies with it                                                                         |
| `step` (owner code between agents) | **missing, deliberately** (§5)                                                                                                         |
| the run as one thing               | **missing.** A batch cannot grow; refs group per issue (orchestrator.md Q7)                                                            |

The fleet already runs workflows this way by hand. A live batch on 2026-12-02 queued an implementation task per issue,
with a reviewer and a QA task each on `after: "done"` and the next issue's work on `after: "merged"`, all as sealed
records that will survive the next deploy. What is missing is the human gate, and a way to tend the graph without one
session holding it.

## Proposal

### 1. The run is the task graph; there is no workflow engine

A project's run is the set of task records that carry its refs. That is the state T3 journals, and Séance already
keeps it sealed in the relay, written only by the leader that holds the term. Nothing new holds "the run": no
`run:` prefix, no executor beside the scheduler. The scheduler already does the executing T3's engine does (dispatch
when deps are met, hold until `notBefore`, release on merge, fail dependents of a failure). It does this from the
store on every term, so a leader change or relay deploy costs a run nothing beyond what it costs any task today.

What the report called "code executes the steps" is the scheduler's existing deterministic code. What it called "a
cheap agent proposes the steps" is §2.

### 2. The orchestrator is a round, and a round is an ordinary task

Proposed answer to **Q12: a round on a timer, not a standing session.** It also takes docs/orchestrator.md's last
alternative over §3's "long-lived" shape.

- **A round** is a task with `until: "reported"`, short-lived, on a model the owner picks (a cheap one can propose;
  the brief says when to ask instead). It starts cold from a brief, the same text every round. It reads the
  project in the tracker (the Linear connector, per Q11, with no tracker in Séance), reads the run with `find_tasks` by
  the project's refs, and then writes the difference: `queue_batch` / `spawn_session` with `after` and `ref`, `amend`
  (deps included), `cancel_task`, gates (§3). Then it calls `report_task_done`. It holds no state between rounds. Its
  memory is the tracker plus the store, which is milestone 3's "keeps its state in Linear and the queue, so it can be
  cleared and restarted" made the only mode.
- **What starts a round** is docs/triggers.md's `repeat` series, which the owner allowed to be built
  (2026-12-02). A hook is out, by the same decision. Without `repeat`, a round queues the next round with
  `not_before` (now plus the cadence) and its own ref (`seance:round:<project>`). Before it does, it checks with `find_tasks` that no later round is already waiting, so two rounds racing cannot
  start two chains. A broken chain shows as a project with no waiting round. Q2 asks who notices it, and whether the
  requeue comes first or last in a round.
- **Event-driven rounds come free.** A round may queue the next round with `after` edges instead of a time, for
  example "after the review task is `done`". AND-only deps mean one edge per round. Any-of needs docs/triggers.md.

What this buys, against §3's list:

- _Context fills_: it never does, because a round is one pass over the project.
- _Liveness_: a round is a task, so the custodian already watches it (stuck, idle, flagged; C-rules unchanged).
  **Proposed for Q16: yes, through tasks, with no new scope.**
- _Accounting_: a round holds a slot and pays its account like any task, routed by placement. **Proposed for Q15: the
  account placement picks, reserved like any task. Nothing new.** A standing session that took no slot was the
  hard case, and it is gone.
- _Messages_: a round has a task id while it runs, so it is addressable for its few minutes. A worker that has
  something to say to the orchestrator says it in the tracker or its PR, which the next round reads. **Proposed for
  Q14: no new addressing.** A tracker adapter's nudge would be a hook, which the owner ruled out (2026-12-02).
- _No new role_: no not-a-task session, pane option, audit origin or seat. This drops most of §3, which the owner left
  open for exactly this evidence. Milestone 3 tells whether rounds lose too much accumulated judgement. If they do,
  the standing session comes back with the evidence in hand (Q1).

### 3. The gate: a durable owner question

The one new primitive, and the T3 `ask` analogue.

**Shape.** A gate is a task record whose spec carries `gate: { choices: "approve" }`. The leader never places it: no
routing, no spawn, no slot. It sits `ready`, with the decision text "waiting for the owner". Its `title` is the
question, its prompt is the context the owner reads, and its `ref` ties it to the run. Dependents name it with
`after: "done"`, like any edge.

**Answers reuse acts that exist.**

- **Approve** is `mark-done` (`Scheduler.markDone`), which already settles a waiting task "as it stands"
  (DESIGN.md:2325) and releases `after: "done"` dependents. It is an app-sealed op reached from the PWA today. It is
  on no MCP tool, broker action or `seance` verb (grep of `daemon/src/{mcp,broker,cli}.ts`), so a session cannot
  approve its own gate. The record gains `doneBy: "manual"` as now.
- **Reject** is `cancel`. Dependents fail `dependency_failed`, the next round reads that and plans around it (a
  rejected release is a stopped branch, not a failed run). A session may cancel a gate (`cancel_task` is on MCP). That
  is the safe direction, and accepted.
- **Revise** is `amend` on the gate's prompt (the round re-asks with more context), with no new op.

**Durability.** It is a `task:` record, so it survives leader changes and deploys, as requirement 1 asks. It holds
one of the 128 slots under `MAX_TASKS`, which Q4 weighs.

**Reaching the owner.** A new push kind, `gate`, from the leader when a gate becomes `ready`. Its text is fixed ("A
run is waiting for your approval"), because the service worker holds no PSK and push carries ids and state only, never
a tag or a title (`.claude/rules/push.md`). It opens `/?task=<id>`. On the Work screen a gate is a row in
Needs you (docs/work.md, WS2) with **Approve** and **Reject** buttons, which are mark-done and cancel under
the gate's own wording. docs/work-lifecycle.md and docs/session-view.md own how the Work screen and any digest
present it. This spec only requires that a gate is shown as waiting on the owner.

**What a gate refuses.** `run-now` (it ignores `notBefore` and would dispatch: DESIGN.md:2337) is refused
`gate_not_runnable`. So is a pass, a continue, `pin`, `avoid`, `requires`, `agent` and attachments on a gate. A gate
carries no `until` and no `autonomy`. `amend` may change its title and prompt, and its `deps` (a gate can itself wait
on work: "approve once QA is done").

**Bounded choices, deliberately.** T3's `ask` takes arbitrary choices plus data. A gate's answer is one bit, because
mark-done and cancel carry one bit and a richer answer is free text from the owner into a prompt, which is a new
input channel. Q3 asks whether to widen it.

**With no code.** A gate can be approximated with a task whose `notBefore` is far away and whose prompt tells a
session to do nothing; the owner mark-dones or cancels it. Two hazards: **Start now** dispatches it, and a dispatched
session's `report_task_done` approves it. Milestone 3's decided scope (Q8's runbook) does not include this, so whether
its run tries it is open question 9.

### 4. The fence, as far as it can be one

**Q13, narrowed.** docs/orchestrator.md §3 wants a fence on what an orchestrator may queue. One fact bounds every
design: **a round on a keyed machine is a PSK holder** (DESIGN.md, "Fleet broker": on a config-field or user-unsealed key, `seance mcp`
"reads the key itself and goes direct"). So the leader cannot tell a round's creates from the owner's. A fence the leader enforces on a
tag (say `creator.project`) is defeated by leaving the tag off, and making a tag act would break the "nothing acts on
a ref" invariant (Q6) for no security gain. So:

- **Hard bounds stay where they are:** the owner-only `set-limits` (fleet and per-account caps, `settings:scheduler`,
  on no MCP tool or broker action), quota, and the custodian.
- **The round's fence is its brief:** repos, caps on in-flight and per-day tasks, autonomy, and "gate before X". It is
  cooperative, and stated as such.
- **What a gate adds is the real fence for consequential steps.** A release, a merge to a protected branch or a deploy
  goes behind a gate, and only the owner's PWA can open it. That is the bound an injected issue cannot talk its way
  past.
- A round on a **keyless** machine reaches the queue only through the broker, which could enforce a per-machine cap.
  That is left to Q5, because no keyless orchestrator is planned.

### 5. No user code runs in the leader

T3's `step` runs owner-written TypeScript in the server process with `node:*` imports. In Séance the equivalent is
code the leader runs, and the leader moves to whichever eligible daemon nomination picks. So a script would have to be
in the store (any PSK holder could then write code every leader runs, which is fleet-wide code execution from a bearer
secret) or on each machine's disk (single-machine like T3, and a leader change runs whichever copy the next leader
has). Both are rejected.

The branching T3 writes as code ("if review failed, queue a fix") is the round's judgement in Séance, and a round's
outputs are ordinary queue ops that the leader parses and checks as it does today. If a run needs a deterministic
check ("did CI pass"), that is a task whose definition of done is the check, or an `after: "merged"` edge on a PR
whose required checks gate the merge. Milestone 3 already says "CI is a worker's definition of done".

### 6. Grouping the run

**Q17 and Q18, narrowed.** A run is found by its refs (Q7), and rounds and gates carry the same refs. A project key
waits for evidence (Q7 stands). If the owner wants the run as one row on the Work screen, a third `creator.*` key
(`creator.project`) fits `TASK_TAG_BUDGET.creator` with no record change. It stays display-only, and the Work-screen
grouping is docs/work-lifecycle.md's. For Q18, a run whose next round queues only the next ready window (the
brief says how wide) keeps a project's footprint near its in-flight width plus its gates. That is a brief rule, not
code.

## Wire and threat-model changes

Only §3 adds anything. §1, §2, §4 and §6 are ops and fields that exist.

**Wire** (`shared/`):

- `TaskSpec.gate: { choices: "approve" }`, parsed strictly. Written through the one task sealer with
  `GATE_DEP_SENTINEL = { task: "", after: "gate" }` appended to deps. `after: "gate"` is outside `DEP_AFTER`, so an
  older leader's parser refuses the record, as `TAGS_DEP_SENTINEL` does (`shared/src/types.ts:3304`). The parser drops
  the sentinel only beside `gate`, and nulls the spec over the sentinel without it, or over `gate` beside any field §3
  refuses.
- `CAPABILITIES.gates`: a client writes `gate` only to a verified leader advertising it.
- `SCHEDULER_ERROR_CODES`: `gate_not_runnable` (`run-now`, pass, continue). `gate_invalid` is folded into the
  existing create refusal.
- An alert kind `gate`: `{ kind: "gate", taskId }`, ids only.
- MCP: `spawn_session` and `queue_batch` gain `gate: true`, offered only under `gates`. The tool description says a gate
  is answered only by the owner, in the app. `seance spawn --gate`. No MCP or broker path to mark-done is added.

**Leader** (`scheduler/`): `admission` holds a gate out of routing (a `decision` and never a candidate). `runNow`,
the pass and continue paths refuse it. Expiry does not age it out: an unpinned `ready` task has no clock today, and a
gate keeps that. Audit lines are unchanged in shape: the create, mark-done and cancel are audited as now, with a
`gate=1` field on the create's line and never its title.

**Threat model** (DESIGN.md, Threat model, a new paragraph under the scheduler):

- **A new act**: a task the leader holds without placing, and an app-sealed `mark-done` now releases owner-approved
  work. Mark-done already did that for any waiting task. What changes is that rounds will rely on it as the approval
  boundary, so **mark-done must stay off MCP, the broker and `LOCAL_OPS`**. That becomes an invariant in
  `.claude/rules/scheduler.md`, where today it is only true by omission.
- **A PSK holder can approve a gate**, as it can mark any task done. This is the same trust as every owner act (the
  recurring rule "The owner's sealed act"). The gate does not claim to resist a PSK-holding session, only a session
  reaching the fleet through MCP or the broker. Stated, not hidden.
- **Prompt injection from the tracker** (docs/orchestrator.md, Threat-model notes) is unchanged in kind. Rounds read
  issue text and write prompts. Gates are the mitigation the owner controls, and the brief says what must be gated.
- **No new store prefix, no relay change, no new secret.** The relay stays blind: a gate is a sealed `task:` record
  like any other.

## Alternatives rejected

- **A `run:` record in the relay** (the report's recommendation) holding steps, state and the pending question. It
  duplicates what `task:` records already hold, needs a new prefix (write floor, cap, term fence, a relay deploy), and
  needs either the leader to execute it (§5's problem) or a session to (back to one context). Its one unique content,
  the pending question, is a gate. Kept as the fallback if milestone 3 shows rounds need durable notes beyond what the
  tracker holds (Q6).
- **Workflow scripts in the leader** (T3's model). §5: fleet-wide code execution from a bearer secret, or
  single-machine semantics on a role that moves.
- **Workflow scripts as a declarative DSL** (a JSON graph with conditionals, no code). Safer than scripts, but it is a
  second graph language beside `deps`, and its conditionals are exactly the judgement a round exists for. Rejected
  until rounds prove too unreliable for branching.
- **A standing orchestrator with a pass of its own** (docs/orchestrator.md §3). This is what the report says a
  successor cannot fully inherit. Kept only if milestone 3 shows rounds lose essential judgement.
- **The gate as a `needs-input` session** (dies with it, holds a slot) **or a new task state** (every reader of
  `TASK_STATES` changes for what `ready` plus a held decision expresses).
- **Free-text answers to a gate.** A new owner-to-prompt channel. Q3.

## What building would take, once the owner decides

Not a plan to build: milestones 4 and 5 must not be built yet (owner, 2026-12-02). If the owner later decides Q12–Q18
along these lines, the work would split into these PRs, each mixed-version safe, every new wire field and op gated on
`CAPABILITIES` (or refused by an older peer through the sentinel), no relay deploy.

| PR  | What                                                                                                                             | Gating                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| 1   | `TaskSpec.gate`, the sentinel, the leader's hold, `gate_not_runnable`, the invariant that mark-done stays off MCP and the broker | `CAPABILITIES.gates`, the sentinel |
| 2   | MCP `gate: true` on `spawn_session` / `queue_batch`, `seance spawn --gate`                                                       | client gates on a verified `gates` |
| 3   | Push kind `gate` (fixed text, `/?task=<id>`), the PWA's Approve / Reject on the row, its wording                                 | PWA offers it only under `gates`   |
| 4   | A round as a `repeat` series (docs/triggers.md) instead of a self-requeue: a brief change, no code here                          | `CAPABILITIES.repeat`              |
| 5   | (Milestone 5) autonomous intake: a round that also picks the project, behind gates on anything not in the brief                  | an owner decision; no code         |

PR 3 needs a PWA deploy. Tests, admitted per docs/development.md: the sentinel and an older leader's refusal, the hold
and every refused path, a gate surviving a takeover (`e2e/`, ended through `cancelTask`), the fixed push text. PR 1
would update DESIGN.md (Scheduler, "Gates"; the Threat model), docs/orchestrator.md (Q12–Q16, §3), and
`.claude/rules/{scheduler,task-records,push}.md`.

## Seams with the other T3 specs

- **docs/triggers.md**: everything that _starts_ a round. Agreed
  2026-12-02: its `TaskSpec.repeat` (a recurrence rule, docs/triggers.md B5; the leader mints the next run as an ordinary task, one
  waiting per series, no overlap) can carry a repeating round in place of the self-requeue. The owner allowed `repeat`
  to be built and kept its hooks spec only, so no round is ever started by a hook. Neither runs user code, creates
  gates or builds graphs: those stay here.
- **docs/variants.md**: parallel steps are tasks sharing deps. Any new fan-out primitive is theirs, and rounds would use it.
- **docs/watch-comments.md**: a session's own wait on GitHub. A run never relies on a watch (it dies with its pane). It
  relies on `after: "merged"` edges.
- **docs/work-lifecycle.md / docs/session-view.md**: how a gate and a run appear on the Work screen and in any digest.

## Questions for the owner

1. **Rounds over a standing orchestrator (Q12)?** Recommend rounds, decided once milestone 3 has reported: the
   standing session stays only if its log shows that a cold start loses judgement (re-asking what is decided,
   losing a cross-issue constraint) that the tracker cannot hold.
2. **Who notices a run with no waiting round?** Recommend the round's brief makes the next round its first act, not
   its last, and the custodian's existing stuck-task rule covers a round that hangs. No new watcher until a broken
   chain is seen.
3. **Gate answers: one bit, or choices?** Recommend one bit (approve = mark-done, reject = cancel) for PR 1. Choices
   would need a new owner op carrying an enum index, never free text, and only if milestone 3 shows a need.
4. **Do gates count against `MAX_TASKS`?** Recommend yes, as any record. A run rarely holds more than one or two, and
   a separate cap is a relay change.
5. **A per-run cap the broker enforces for keyless rounds?** Recommend not now: no keyless orchestrator is planned, and
   the fleet's `set-limits` bounds it.
6. **A `run:` notes record if rounds need durable memory beyond the tracker?** Recommend no until milestone 3 shows
   the tracker cannot hold it. The tracker is the owner's, readable, and already where the plan lives.
7. **`creator.project` for display (Q7, Q17)?** Recommend deferring to docs/work-lifecycle.md's grouping
   decision. If it is added, it stays display-only under Q6's invariant.
8. **Write "mark-done stays off MCP, the broker and `LOCAL_OPS`" as an invariant?** Recommend yes, in PR 1 if gates
   are ever built. It is true today only by omission, and gates would make it load-bearing.
9. **Should milestone 3's run try rounds, or the no-code gate (§3)?** Neither is in its decided scope (Q8's runbook
   describes one session restarted from its brief). Recommend trying rounds, since they are only a way of running
   that brief and yield the evidence Q12 needs. Recommend against the no-code gate, because of its two hazards; the
   runbook's "ask the owner first" covers the same need in words.
