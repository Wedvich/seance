# Fleet usage — spec

**Status: collection and the snapshot import built (2026-12-02), the screen ahead.** Drafted 2026-12-02 from a
gap analysis against `main` at `39b36bb7` and from the owner's answers that day, which are marked **Decided**.
Collection is built and its design folded into DESIGN.md: the daemon reads usage (Daemon, "Token usage"), and
the archivist pulls and backfills it (Archivist, "Usage", A38); `seance usage import` adds the interim
snapshots' older days (Daemon, "Token usage", the snapshot import). The query op and the screen ("Ahead") are
spec.
Until it is built, `scripts/usage-report/` produces the numbers as a claude.ai dashboard from snapshots
collected by hand. Its README is the runbook. The screen described below is that dashboard. As parts land,
their decisions move into DESIGN.md and their text here goes.

## Goal

The owner wants a **Fleet usage** screen in the PWA that replaces the interim dashboard. It covers every
machine, account and harness:

- Tokens, list-price cost and sessions, for today, 7 days, 30 days, 90 days and 6 months, each with its change
  against the period before.
- Daily activity split by machine, model, project, provider, harness or account.
- A ranked list for each of those dimensions.
- What the numbers leave out (below).

Séance already knows the fleet's machines, exclaves and logins, and since 2026-12-02 every daemon counts its
machine's tokens and the archivist keeps them forever.

## What séance has now

Every machine on a build with `CAPABILITIES.usage` counts its own token usage, and the archivist keeps every
machine's in `usage.sqlite` (DESIGN.md, Daemon, "Token usage"; Archivist, "Usage"). What the screen needs and
where it stands:

| The screen needs                                       | Where it is                                                                                                |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Tokens: input, output, 5m/1h cache writes, cache reads | `usage_hourly`, per machine and UTC hour                                                                   |
| Cost                                                   | Not yet: tokens × list price needs a price table (open question below)                                     |
| Model served                                           | The model id per response (`claude-opus-5-5`)                                                              |
| Day, machine, account                                  | Hours sum into any whole-hour time zone's days; accounts as `account:` store keys (A15)                    |
| Project                                                | The repo's origin, worktrees folded in, else a bucket (`(home)`, `(séance)`, `(tmp)`, ...)                 |
| Harness                                                | Claude Code's `entrypoint`, Codex's `originator`                                                           |
| Provider                                               | The row's agent, `claude` or `codex`                                                                       |
| Sessions                                               | Each counted once, in its first hour, under its most-used model                                            |
| Codex                                                  | Séance's home and the owner's `~/.codex/sessions`, one account when they share one                         |
| History                                                | From each machine's first read: what was on disk (~30 days of Claude Code), plus its snapshot's older days |

**Decided while building**, recorded in DESIGN.md with their reasons:

- **Hourly UTC rows, not daily:** a day in the viewer's time zone can't be cut from UTC days.
- **Every Claude Code config dir in home is read**, `~/.claude` and each `~/.claude-<id>`, an exclave or not:
  this closes the open question this spec had.
- **The own Codex login's account comes from its logs' `session_meta`**, not a probe with `CODEX_HOME` at
  `~/.codex`, which the threat model forbids. Its creator ids are the ones the probe keys Séance's login by,
  so the owner's login and Séance's are one account when they share one (**Decided**, 2026-12-02).
- **The interim snapshots import into the same rows**, not a table of their own: each day at its noon hour, under
  the store's names, replacing an agent's day, every config dir together, only where the snapshot counted more (`seance usage import`, run by hand on
  each machine; the report's README has the step).

## Ahead

1. **An `archive-usage` query op**, built the way `archive-metrics` is: sealed `from: "app"`, its own parser, a
   bounded read of `usage_hourly`, grouped by the dimension asked for.
2. **The Fleet usage screen** in the PWA, on that op, replacing the interim dashboard.
   - Cost needs a price table: list prices per model in USD per million tokens, today the interim
     `pricing.csv`.

## Open questions

- **Prices.** Where does the price table live, and who updates it when a model ships?
- **Other harnesses.** Copilot CLI and others leave their own logs. `collect.ts` only reports that their
  folders exist.

## Transcript retention

Claude Code deletes a transcript once it has gone untouched for `cleanupPeriodDays`. When the setting is unset,
that is **30 days**. The minimum is 1, and the setting also prunes debug and MCP logs (checked against Claude
Code 2.1.334).

**Now that the daemon reads usage, the default is enough.** The daemon reads each transcript within moments of it
being written, and the archive keeps the roll-up forever. A longer retention would add only three things:

- resuming or searching older sessions;
- re-deriving a breakdown the roll-up didn't keep;
- a deeper backfill on the first run. The first run reads whatever is still on disk, so it backfilled 30 days
  by default.

The interim report's snapshots keep the days before that, as long as they were refreshed at most about 30 days
apart, until a machine runs a build that reads usage; `seance usage import` puts them in its store.

Longer retention is cheap on a large disk but not small. Measured on 2026-12-02 on the owner's machines:

| Machine                | Transcripts per 30 days        | How it was found                       |
| ---------------------- | ------------------------------ | -------------------------------------- |
| One machine            | 2.5 GB (about 45 KB a request) | Measured                               |
| The other two machines | 3–4 GB each                    | Scaled by each machine's request count |

At 365 days that comes to 30–50 GB per machine, about 115 GB in all, at today's rate.
