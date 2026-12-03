# Variant sets — one prompt, several models, keep one

**Status: draft, nothing built.** Written 2026-12-02 from the T3 Code comparison (one of the specs indexed in docs/t3-borrows.md). Revised the same day for the owner's steering below. Open questions at the end, each with a recommendation.

**Decided by the owner (2026-12-02):** "Fan-out on queue_batch, across harnesses too; explicit discard for losers."

- **D1. The surface is `queue_batch`.** A variant set is queued through `queue_batch` (MCP) and through the PWA's batch path, never as a separate tool. The wire form stays this spec's (§1, "Why a sealed field under a batch").
- **D2. A set may span agents**: Claude Code and Codex members in one set (§3 says what that needs).
- **D3. Losers are discarded explicitly.** Keeping one never cancels the others; discarding is its own act (§5, §6).

## Problem

The owner sometimes wants the same piece of work tried several ways at once: Fable and Opus, Claude and Codex, or the same model on two accounts, then to keep the best result and drop the rest. Séance can run each attempt today, but only by hand: queue N tasks with one prompt, remember which belong together, open each to compare, cancel the losers, and re-point by hand any task meant to follow "whichever wins". Missing:

1. **A name for the group.** Nothing says "these N tasks are alternatives". A batch is a group by origin with no order or bound (DESIGN.md, Scheduler, "Batches").
2. **"After the winner".** A task queued `after` one attempt fails `dependency_failed` the moment that attempt is cancelled (DESIGN.md, "Admission and dependencies"). No edge means "after whichever is kept".
3. **A cheap comparison.** Every attempt that opens a PR costs CI and the leader's GitHub budget on each poll (`.claude/rules/github.md`, "The leader's reads"), for work most of which is thrown away.

## Vocabulary

- **Variant**: one task in a variant set. **Variant set**: N tasks queued from one prompt as alternatives.
- **Keep**: the owner's choice of one variant; it points the set's dependents at it. **Discard**: the separate, explicit act that ends a variant the owner does not want. **Kept** / **discarded**: a variant after either act.
- **Not "settle".** Séance settles a task at its end (`done`, `failed`, `cancelled`; DESIGN.md, "Done detection"), and T3 uses "settled" for a thread state. Keeping is not settling: a kept variant may still be running. A discarded unfinished variant is settled `cancelled` by the existing cancel.
- **Batch** keeps its meaning: a variant set always lives inside one batch, beside other members or alone.

## What T3 does

Verified against T3's user docs (`docs/user/thread-sidebar.md`, `composer.md`, `project-settings.md`, `multi-repo-projects.md` on `main`, read 2026-12-02):

- **Fan-out.** "`Shift`-click models in a new thread's model picker to select several. Sending starts a separate thread and worktree for each model." Web and desktop, Git projects only.
- **Cmd+Enter** on a new thread submits it and opens another draft with the same workspace mode and base branch ("background start"). It is not a queue; T3's queue holds follow-ups for a running thread's next turn.
- **Worktree cleanup** is a separate setting, off by default (inactive days, days after settlement, merged PRs, no commits past the default branch), never touching active sessions or uncommitted changes.
- **PRs** come from a manual Git action per thread; the server links open PRs whose branch matches.

**Not in T3's docs, so not verified:** any compare view, keep-one or discard action; whether the N threads stay grouped; which providers one multi-model send may mix; whether branches go with worktrees. As far as the docs show, T3 fans out and leaves N ordinary threads. Keep and discard here are Séance's own.

## What Séance has

| Need                      | What exists                                                                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N tasks in one call       | `queue_batch`, 16 members a call (`BATCH_TASKS_MAX`, `daemon/src/mcp.ts:1005`), `after` by `ref` between members                                                  |
| The PWA's batch path      | none today: the form stopped authoring batches 2026-10-29 (docs/scheduler.md; `pwa/src/persist.ts:102`); it still reads and shows them (`work-view.ts:712`)       |
| A worktree per task       | the default spawn mode, Claude and Codex alike (README, "Worktree mode"; docs/codex.md, "The worktree is the daemon's own `git worktree add`")                    |
| Model and agent per task  | `TaskRequest.model`; `spec.agent: "codex"`, `CODEX_MODELS` (`shared/src/types.ts:109`); the PWA's model sheet groups both agents (`prompt-screen.tsx:592`)        |
| Account per task          | `spec.pin.account`, agent-neutral (docs/codex.md, "Codex tasks"), written only to a leader advertising `CAPABILITIES.pinAccount`                                  |
| End on the session's word | `until: "reported"`; the client appends the report instruction (`withReportedPrompt`); Codex sessions have `report_task_done` too (docs/codex.md, "The session")  |
| Discard                   | `cancel`: a waiting task leaves the queue, a running one's session is closed first (worktree kept), an `awaiting-merge` one is cancelled with no session to close |
| Re-point a dependent      | `amend` with `deps` on a waiting task (`CAPABILITIES.amendDeps`; DESIGN.md, "Amending a waiting task")                                                            |
| Mark a finished task      | a tags-only `amend` with `ownerTags`, in any state, display only (DESIGN.md, "Task tags")                                                                         |
| A pass mid-variant        | `succeeds`; a dependent resolves `superseded → successor` up to `SUCCESSOR_CHAIN_MAX` hops; Codex passes behind `CAPABILITIES.codexPass`                          |
| Leftovers                 | closing a session keeps the worktree; reap removes a clean worktree whose tip is on `origin` after 4 days, deletes merged branches only (README, "reap")          |
| New record field          | the one task sealer `taskRecordAtRest` (`shared/src/task-record.ts:90`) with a dep sentinel an older leader refuses                                               |

A variant set is mostly a client feature over these. The leader lacks one edge shape.

## Proposal

### 1. On the wire: batch members carrying `spec.variant`

Every variant is an ordinary batch member (`spec.batch: { id, index }`) that also carries:

```ts
/** A task's place in a variant set. No set record exists, as for a batch. */
export interface VariantMembership {
  /** `TASK_ID_PATTERN`, minted by the client; not the batch id (a batch may hold several sets and plain tasks). */
  readonly id: string;
  /** 0-based, below `of`. */
  readonly index: number;
  /** The set's size at create, 2 to `VARIANTS_MAX`: a reader tells a member not yet written from one never written. */
  readonly of: number;
}
// TaskSpec.variant?: VariantMembership — only beside TaskSpec.batch
export const VARIANT_DEP_SENTINEL = { task: "", after: "variant" } as const;
export const VARIANTS_MAX = 4;
```

Sealed through `taskRecordAtRest`, which appends `VARIANT_DEP_SENTINEL`, as `AGENT_DEP_SENTINEL` is for `agent`: an older leader's dep parser refuses the empty task id and the unknown `after`, so it holds a variant record unreadable rather than re-seal it without the field. This build's parser drops the sentinel only beside `variant`, and refuses `variant` without `batch`. A client writes it only to a verified leader advertising `CAPABILITIES.variants`.

**Why a sealed field under a batch, not a batch marker** (reconciling D1). The surface is the batch; the membership cannot be a key inside `batch`. `parseBatch` accepts and drops unknown keys ("Batches", "Mixed versions"), so a `batch.variant` written today would be erased by the next write of any leader that predates it, and the set would turn silently into a plain batch, its dependents' set edges then naming nothing. A separate field gets its own sentinel, which a batch key cannot. A set's members carry both: `batch` for grouping and routing order, `variant` for the alternatives and the set edge.

Members of one set share `repo`, `prompt`, `mode: "worktree"`, `autonomy`, `until: "reported"`, `ref`, `title` stem, `tags`, `deps` and batch id, and take consecutive batch indices. They differ only in `agent`, `model`, `effort` and `pin.account`. Each title is `<title> · <model label>` (`modelLabel`), so get_queue, the Work screen and the tmux window tell them apart.

### 2. The surfaces: `queue_batch` and the PWA's batch path

- **MCP `queue_batch`.** A member may carry `variants: [{ model, agent?, effort?, account? }]`, 2 to `VARIANTS_MAX` entries; the server expands it into that many tasks in the batch, minting the set id. Expanded tasks count toward `BATCH_TASKS_MAX` (16). Another member's `after: { ref }` naming the variant member's `ref` writes a set edge (§4). `spawn_session` gains nothing: a single fan-out is a one-member `queue_batch`. `get_queue` shows `variant: { set, index, of }`, `kept` or `discarded` where marked, and a set edge as `after: [{ set, when }]`.
- **PWA.** A "Compare" switch on the Prompt screen makes the model sheet multi-select across both agent groups, 2 to `VARIANTS_MAX` picks, each with its own effort, plus "spread across accounts" (§8) and the comparison mode (§7). Start writes one batch of N records: the PWA's only batch authoring, brought back for this. Offered only when the verified leader advertises `variants`.
- **CLI.** None in V1 (Q8).

### 3. Across agents: what a mixed set needs

A Codex member is an ordinary Codex task, so every Codex rule applies per member (docs/codex.md, "Codex tasks"). The client checks them all before writing any member, and refuses the whole set rather than queue part of it:

- **Agent support.** A Codex member needs a verified leader advertising `codex`, and some machine with a Codex login; otherwise it is placed nowhere (`agent_unsupported`). The PWA offers Codex picks only where it offers them today.
- **Autonomy is the set's, not the member's.** At `checkpoint` (the default) a Codex member needs `CAPABILITIES.codexCheckpoint`; without it the set is refused (MCP's text already says to retry at `auto`). A set never mixes levels: comparing a checkpoint Claude run against an auto Codex run compares the level, not the model. `steer` (plan mode) is refused for any set holding a Codex member.
- **Effort.** Per member, from `OFFERED_EFFORTS_BY_AGENT`; `max` refused beside `agent: "codex"`.
- **Model.** A Codex member names one of `CODEX_MODELS` or takes `DEFAULT_CODEX_MODEL`; the model never chooses the agent, so each entry states its agent explicitly (MCP's `agent`, the PWA's grouped picks).
- **Attachments.** Allowed only when every member's agent may take them: Codex needs `codexAttachments`.
- **Passes and continues.** A Codex member is passed only where `codexPass` is advertised, continued only where `codexContinue` is (Q3). Where not, it is never passed; if it then fails, `failed` counts toward the set edge's all-gone rule (§4).
- **Reporting.** Codex sessions call `report_task_done` through the same peer-pid binding, so `until: "reported"` works for both. `branch-state` needs no hook: it watches every task branch the daemon launched in worktree mode by local git (`daemon/src/branch-state.ts`), so a Codex variant's push is seen as a Claude one's.

Nothing in the set edge or keep looks at the agent: they read task states and ids.

### 4. The set edge: "after the kept one"

`TaskDep` gains a second shape:

```ts
type TaskDep =
  | { readonly task: string; readonly after: DepAfter } // today
  | { readonly set: string; readonly after: DepAfter }; // new: a variant set's id
```

An older leader's dep parser refuses a dep with no `task`, so the set edge is its own sentinel: a dependent carrying one is unreadable to that leader, never re-sealed without it. Written only to a leader advertising `variants`.

The leader judges it in `deps.ts`, beside the successor resolution, over held members with `spec.variant.id === set`, each resolved through `superseded → successor` first:

- **It never releases.** A set edge is waiting until a keep replaces it with a plain edge to the kept task (§5). No member's finish, PR or merge releases it, and neither does discarding all but one (D3: no keep by elimination; Q2).
- **Failed `dependency_failed`** when every member is `cancelled` or `failed`: nothing is left to keep.
- **`dependency_missing`** past `DEP_MISSING_GRACE_MS` when the store holds no member. Fewer held than `of` waits.
- `named()` keeps every held member of a set a waiting dependent names, so pruning cannot take them under it.
- The dependent reads as waiting for a keep: `get_queue` and the Work screen say "waits for you to keep a variant", since no machine event can end that wait.

After the keep the dependent is an ordinary one: today's rules release it on the kept task's `opened`, `merged` or `done`, and its worktree stacks on the kept variant's pushed branch (`stackedOn`, `base`).

### 5. Keep

Keep, for set S and member K, from the PWA or MCP (`keep_variant { task: K }`):

1. **Re-point dependents.** For each waiting task with a set edge on S: `amend` its `deps`, replacing `{ set: S, after }` with `{ task: K, after }` (`amendDeps`, the existing `basis` check).
2. **Mark it.** From the PWA, a tags-only `amend` on K, `owner.variant: "kept"`. MCP sends no owner tags today; Q5.
3. **Optionally continue K** (Q3): when K settled `done` by its report, queue a continuation carrying the owner's follow-up ("open the PR"), in K's worktree and conversation.

Keep cancels nothing. The other variants run on, finish or wait for the owner's discard. Keeping a second member of a set already kept is refused by the client (its dependents' edges are no longer set edges); the PWA offers "keep instead" as discard-then-amend of those dependents by hand. Each step is an op the owner and MCP can already make, so keep adds no new act; each is idempotent against a retry (an edge already plain is skipped).

### 6. Discard

Discard, for one member D, from the PWA or MCP (`discard_variant { task: D }`), always named per variant:

- **Unfinished D**: `cancel`. A running one's session is closed with its worktree kept, so nothing is lost.
- **Finished D** (it reported `done`): a tags-only `amend`, `owner.variant: "discarded"` (PWA). A finished record cannot be cancelled, and the mark changes nothing the leader routes.

The PWA's Keep sheet ends with a separate **Discard the others** button listing each remaining member and what it leaves behind ("2 branches stay on origin"), never pre-selected and never folded into Keep. A discard does not keep: discarding all but one leaves dependents waiting (§4). Leftovers after a discard are docs/work-lifecycle.md's: agreed by message (2026-12-02), a discarded variant is an ordinary cancelled task there (Finished, then Older, worktree reaped by today's reap). Neither spec closes a PR or deletes a remote branch: that would be Séance's first GitHub write for the owner beyond `pushTaskBranch` (`.claude/rules/github.md`), a threat-model decision of its own.

### 7. What each variant is told, and comparing

The client prefixes the shared prompt with a fixed preamble, as `withReportedPrompt` appends the report instruction:

> You are variant k of N of the same task, each run by a different model; the owner will keep one. Work as you would alone. When done: commit, push your branch, do **not** open a pull request, and report the task done with a short summary of your approach and anything left undone.

Branch-only is the default (Q1): no PR means no CI on PR-triggered workflows and nothing in the leader's polled PR set; `branch-state` already reports `branch` and `pushed`. A draft-PR mode swaps the last sentence for "open a draft pull request", costing N PRs, N CI runs and N task PRs in the leader's reads. The mode is prompt text, so no wire field.

The Work screen groups a set's members, one row each: agent badge, model, account, state, elapsed, a GitHub compare link built from the repo and the recorded branch (no `gh` read), the PR where one exists, and, while the session lives, docs/session-view.md's `TaskDigest` (agreed by message): its `git` block (files, +/−, commits ahead, dirty) is the diffstat, from the digest's one collector. The digest dies with its session, so a closed variant shows only its compare link (Q7). Keep and Discard buttons per row.

### 8. Placement and quota

Each variant is placed as any task. Spreading quota is the client's job in V1: with "spread across accounts" on, the PWA assigns `pin.account` round-robin over the accounts of each member's agent (Claude exclaves for Claude members, Codex logins, one per machine, for Codex members), so N variants bill N accounts. A leader-side spread is a routing change and rejected for V1 (Q4). The session limit, when set, counts each variant; the PWA warns when N exceeds the free slots.

### 9. Passes, continues, limits

- **A passed variant** stays in its set: `successorSpec` copies `variant` (and the batch, so it stays grouped), and the set edge and keep resolve through the successor. Keep and discard act on the newest task of the chain.
- **A continued failed variant** does not rejoin: `continuationSpec` drops `variant`.
- **N ≤ 4.** Cost is linear in N: quota, worktrees, pushed branches. Store: N of `MAX_TASKS` (128) records.
- **GitHub.** Branch mode adds no leader PR reads. Draft-PR mode adds N polled PRs until each task is cancelled (a cancelled task is read once more, then never) or merged. Repos running CI on every branch push pay N runs either way.

## Wire and threat-model changes

- **`TaskSpec.variant`**, only beside `batch`, through the one sealer with `VARIANT_DEP_SENTINEL`. Display and dependency judgement only: never routes, binds, places or settles. Not a new act.
- **The set edge** `{ set, after }` in `TaskDep`, recorded in DESIGN.md ("Admission and dependencies", and a "Variant sets" entry beside "Batches"). It releases nothing on its own, so it can never start work early; only an `amend`, an existing owner op, turns it into a releasable edge.
- **`CAPABILITIES.variants`**: the leader parses `variant` and set edges and copies `variant` through a pass. Every client write of either is gated on it; Codex members are gated as today (`codex`, `codexCheckpoint`, `codexAttachments`, `codexPass`, `codexContinue`).
- **Keep and discard** are composed of `amend` (deps, tags-only) and `cancel`, sealed `from: "app"` and guarded as today. No new op, no new audit origin. MCP's `keep_variant` and `discard_variant` make calls MCP already exposes (`amend_task`, `cancel_task`), so a session gains no power it lacks (Q6 asks whether it should keep it).
- **If Q3 is taken**, `continue` of a `done` kept variant is a new act: only by `from: "app"` (and MCP's `continue_task`), in the worktree the ledger noted, gated `CAPABILITIES.continueVariant`, recorded in DESIGN.md.
- **If Q9 is taken** (a merge keeps), the leader amends dependents nobody asked it to: a new leader act with its own audit origin (`variant-keep`). It never discards (D3).
- The preamble and a variant's report are prompt and report text; neither reaches a log.

## Rejected alternatives

- **A key inside `batch`** (`batch.variant`). Erased by the next write of a leader that predates it (§1).
- **A separate tool or op for fan-out.** D1: the surface is `queue_batch`.
- **Keep cancels the rest.** D3. It also made a mis-tap on Keep destroy N−1 running sessions' context.
- **Keep by elimination** (release a set edge when one member is left). D3 read both ways: discarding is not keeping. Left as Q2 in case the owner wants it.
- **A set record in the store** (`variants:<id>` with the decision). A new prefix against `MAX_RECORDS` headroom (docs/messaging.md's arithmetic) and a new delete policy, for a choice the dependents' records can carry.
- **Recording the keep on members for the leader to read.** A discarded member may be finished, and "a finished task is never written" (DESIGN.md, "Done detection"); tags are display only. The waiting dependent carries the choice.
- **A PR per variant by default.** N× CI and budget for discarded work, and N open PRs invite merging the wrong one.
- **Mixed autonomy in one set.** Confounds the comparison (§3).
- **Auto-picking a winner** (first green CI, smallest diff, an LLM judge). The owner's judgement; Séance shows.
- **The Agent SDK or a central diff store** for side-by-side diffs. Out by the report's constraints; GitHub's compare view, by link, is the diff viewer.

## Build plan

Each step one PR, gated so an older peer never sees what it cannot read.

1. **Record and edge (leader).** `VariantMembership`, `VARIANT_DEP_SENTINEL`, the set edge's parse and judgement in `scheduler/src/deps.ts` (with `named()`), the waiting-for-a-keep reason, `successorSpec` copying `variant` and `batch`, `continuationSpec` dropping `variant`, `CAPABILITIES.variants`. Tests: wait, fail, missing; through a successor; an older parser refusing both; a mixed set. DESIGN.md as above.
2. **MCP.** `queue_batch`'s `variants` with the mixed-set checks of §3 in `specError`, the preamble, set edges by `ref`, `get_queue`'s fields, `keep_variant`, `discard_variant`. Gated on `variants` and `amendDeps`. README's MCP list.
3. **PWA.** The Compare switch and multi-select sheet, the batch write, spread across accounts, the grouped Work rows, the Keep sheet with its separate Discard. Gated on `variants` (and `taskTags` for the marks).
4. **Continue the kept variant** (if Q3), `CAPABILITIES.continueVariant`.
5. **A merge keeps** (if Q9), own audit origin, leader capability only.

Steps 1–3 deliver the feature; 4 and 5 are independent.

## Open questions for the owner

1. **Default comparison mode: branch only, or draft PRs?** _Recommendation:_ branch only, draft PR opt-in.
2. **Should discarding all but one release dependents as a keep?** _Recommendation:_ no (§4): D3 makes each act explicit, and one explicit Keep tap is cheap.
3. **The kept variant already reported done: widen `continue` to it?** _Recommendation:_ yes (step 4): it resumes the conversation that did the work, and `continue` already re-adds a reaped worktree from the local branch.
4. **Spread across accounts in the client or the leader?** _Recommendation:_ client pins in V1.
5. **How does a keep from MCP show?** MCP sends no owner tags, so a set kept by a session has no `kept` mark; only its re-pointed dependents show it. (a) leave it; (b) let `keep_variant` write `owner.variant`; (c) the leader writes a `scheduler.variant` tag, which needs a leader op. _Recommendation:_ (a) in V1: a set with no dependents needs no keep, and the owner keeps from the PWA.
6. **May an agent discard, or only the owner?** D3 says "explicit", not "owner only". `cancel_task` already lets a session cancel any task. _Recommendation:_ agents may keep and discard through MCP (an orchestrating session, docs/orchestrator.md, is the natural user), but `discard_variant` refuses a running member unless asked with `running: true`, so a running variant's context is never thrown away by default; its audit origin names MCP.
7. **A closed variant's diffstat.** The digest dies with the session. _Recommendation:_ the compare link in V1, and the preamble asks the variant to put its diffstat in its report; a sealed `Task.diffstat` only if needed later.
8. **A CLI surface** (`seance batch` with variants)? _Recommendation:_ not in V1; the CLI has no batch path today.
9. **Should a member's merge into the default branch keep it automatically?** It re-points dependents and discards nothing. _Recommendation:_ yes, as step 5: the merge is the owner's choice already made on GitHub.
10. **`VARIANTS_MAX` = 4?** _Recommendation:_ 4; it fits a phone's sheet and "two agents × two models".
11. **Name.** _Recommendation:_ "variant" in code and UI, "Compare" as the switch's label; never "settle".
