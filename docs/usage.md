# Fleet usage — spec

**Status: draft spec, nothing built.** Drafted 2026-12-02 from a gap analysis against `main` at `39b36bb7`
and from the owner's answers that day, which are marked **Decided**. Until it is built,
`scripts/usage-report/` produces the same numbers as a claude.ai dashboard from snapshots collected by hand.
Its README is the runbook. The screen described below is that dashboard. As parts land, their decisions move
into DESIGN.md and their text here goes.

## Goal

The owner wants a **Fleet usage** screen in the PWA that replaces the interim dashboard. It covers every
machine, account and harness:

- Tokens, list-price cost and sessions, for today, 7 days, 30 days, 90 days and 6 months, each with its change
  against the period before.
- Daily activity split by machine, model, project, provider, harness or account.
- A ranked list for each of those dimensions.
- What the numbers leave out (below).

Séance already knows the fleet's machines, exclaves and logins. The archivist already keeps history forever.
Neither one reads a token yet.

## What séance has today

**Nothing in séance reads token usage.** No module in `daemon/`, `archivist/`, `scheduler/`, `relay/`, `shared/`
or `pwa/` touches a transcript's `usage` block. The archive (DESIGN.md, "Archivist") holds:

- `archive.sqlite`:
  - finished tasks, with repo, machine, account, outcome and the model the task asked for;
  - accounts, machines, and presence events.
- `metrics.sqlite`, from 2026-10-15:
  - machine gauges, including `sessions`, the number of live sessions per exclave;
  - per-account quota percentages (5-hour, 7-day, 7-day per model, credits), the Codex login's too.

| The screen needs                                       | In the archive?                                                                                    | Gap                                                              |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Tokens: input, output, 5m/1h cache writes, cache reads | No                                                                                                 | Collected nowhere                                                |
| Cost                                                   | No                                                                                                 | Tokens × list price, so it needs the tokens and a price table    |
| Model served                                           | A task's requested model (an alias such as `opus`, absent for the default); quota per model family | The model id per request (`claude-opus-5-5`)                     |
| Day, machine, account                                  | For tasks                                                                                          | Sessions that are not tasks                                      |
| Project                                                | A task's repo                                                                                      | Hand-started sessions, custodian rounds, sessions outside a repo |
| Harness                                                | No                                                                                                 | The transcript's `entrypoint` (CLI, desktop, IDE, Agent SDK)     |
| Provider                                               | A task's `agent`                                                                                   | Sessions that are not tasks                                      |
| Sessions                                               | Finished tasks only; the `sessions` gauge counts concurrency, not starts                           | Hand-started and desktop sessions                                |
| Codex                                                  | The séance login's quota                                                                           | Tokens; the user's own login                                     |
| History past 30 days                                   | Yes, kept forever                                                                                  | None: what the archive is for                                    |

Today the archive can approximate two things:

- **Each account's weekly burn**, from the rises in `quota_7d_pct` (and per model family). It is a share of the
  week's allowance, not tokens or dollars, and it can't be split by project, machine or harness.
- **Task counts** per repo, machine, account and day.

## Design sketch

1. **The daemon reads usage.**
   - **Sources:**
     - each exclave's config dir (`exclaves.ts`) and its `projects/**/*.jsonl`;
     - séance's Codex home (`codex/home.ts`), `sessions/**/*.jsonl` only;
     - **Decided:** the user's own Codex login as well (`$CODEX_HOME`, else `~/.codex`), its `sessions/` only.
   - **Reading:** tail incrementally, with an offset stored per file. A full scan is about 2,000 files per
     machine; `scripts/usage-report/collect.ts` is that scan, and shows how both formats parse.
   - **Deduplication:**
     - Claude Code: key each request on `message.id:requestId`, since a resumed session copies earlier turns
       into its new file. Skip the `<synthetic>` model.
     - Codex: key on `token_usage_record`'s `response_id`. An older log has only a running total, so read its
       increments.
   - **Roll-up:** one row per day, account, model, entrypoint and repo, with seven counters (input, output,
     cache write 5m and 1h, cache read, requests, sessions started).
     - Each session counts once, on its first day, under its most-used model.
     - The repo comes from `cwd`, resolved against the scan set (else a fixed bucket). The row never carries the
       path: a worktree path holds the prompt-derived slug the archive strips from `branch` and `window`.
   - **Logging:** counts only, never text (the recurring rule "Text never reaches a log").
2. **A Codex login is named by its account.**
   - **Decided:** two logins of one account are one account. If the user's own login has the same key as
     séance's, `codex:<account>:<user>` (DESIGN.md, "Codex login"), their usage merges into that account.
     Otherwise it is its own.
   - Séance's login gets its key from the probe (`account/rateLimits/read`, `account/read`). The own login
     must get its key the same way: a probe with `CODEX_HOME` set to the user's home.
   - The daemon never opens either `auth.json`, so a "second credential store, never opened" holds for both.
     The interim collector does read two fields from each `auth.json`, as its README says. That is acceptable
     for a script the owner runs, and never acceptable for the daemon.
3. **The archivist pulls it.** It uses a new app-sealed pull op beside `metrics`, into a table of its own.
   - The tiered metric store is the wrong home: it averages on roll-up, and usage is counters.
   - **Key:** machine, day, account store key (A15), model, harness and repo.
   - **Open days:** a day's total only grows while the day is open, so a pull replaces the row. It is never
     added to what was there.
   - **Retention:** rows are kept forever. A day deleted before its first pull is lost, which A20 already
     accepts for metrics.
4. **The PWA reads it.** It uses an `archive-usage` query op, built the way `archive-metrics` is, for the Fleet
   usage screen.
   - Cost needs a price table: list prices per model in USD per million tokens, today the interim
     `pricing.csv`.
5. **Recorded as a threat-model change.** The following go into DESIGN.md in the same change ("A new act is a
   threat-model change"):
   - a new op;
   - a new kind of archived data (repo and model names per account per day);
   - the daemon reading the user's own Codex home.

## Open questions

- **Claude config dirs that are not exclaves.** Should the daemon read them? `collect.ts` reads every
  `~/.claude*`.
- **Prices.** Where does the price table live, and who updates it when a model ships?
- **Other harnesses.** Copilot CLI and others leave their own logs. `collect.ts` only reports that their
  folders exist.

## Transcript retention

Claude Code deletes a transcript once it has gone untouched for `cleanupPeriodDays`. When the setting is unset,
that is **30 days**. The minimum is 1, and the setting also prunes debug and MCP logs (checked against Claude
Code 2.1.334).

**Once the daemon reads usage, the default is enough.** The daemon reads each transcript within moments of it
being written, and the archive keeps the roll-up forever. A longer retention would add only three things:

- resuming or searching older sessions;
- re-deriving a breakdown the roll-up didn't keep;
- a deeper backfill on the first run. The first run reads whatever is still on disk, so it backfills 30 days
  by default.

Until then, the interim report's snapshots keep history, as long as refreshes are at most about 30 days apart.

Longer retention is cheap on a large disk but not small. Measured on 2026-12-02 on the owner's machines:

| Machine                | Transcripts per 30 days        | How it was found                       |
| ---------------------- | ------------------------------ | -------------------------------------- |
| One machine            | 2.5 GB (about 45 KB a request) | Measured                               |
| The other two machines | 3–4 GB each                    | Scaled by each machine's request count |

At 365 days that comes to 30–50 GB per machine, about 115 GB in all, at today's rate.
