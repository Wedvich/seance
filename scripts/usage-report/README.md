# Fleet usage report: runbook

**Status:** an interim tool, run by hand; nothing runs it on a schedule. It builds a token-usage dashboard as a
claude.ai Data dashboard artifact from every machine's Claude Code transcripts and Codex session logs. It
stands in until séance gathers usage itself: docs/usage.md is that spec, and what this report shows is the
screen it describes. First built 2026-12-02.

The dashboard shows tokens, list-price cost and sessions per day, by machine, model, project, account,
harness and provider. The collector reads only usage counters, model names, repo names, session ids, each
Claude config dir's `cleanupPeriodDays` and a hash of each Codex login's account. It never reads prompt or
message text.

## Files

The code is here. The data lives in a **data directory** outside the repo (`<data>` below, e.g.
`~/fleet-usage-report`) on the machine that runs the refresh, the **hub**. The repo is public, and the data
names accounts, repos and the dashboard, so it is never committed.

| Here            | What it is                                                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `collect.ts`    | Per-machine collector. Writes one machine's daily rollup as JSON and can send it to a task as séance notes (`--send`). Self-contained, because it travels to the other machines as one note. |
| `send-file.ts`  | Sends a file to a task as one séance note through the calling session's `seance mcp`. The hub hands `collect.ts` over with it.                                                               |
| `reassemble.ts` | Joins the `USAGE-DATA` notes the hub's session received back into `usage-<machine>.json`, and checks each one's sha256.                                                                      |
| `build.ts`      | Merges **every** snapshot into the two datasets and fills the page (`<data>/out/`).                                                                                                          |
| `check.ts`      | Runs the built page's calcs on the built CSVs offline (d3 from the root `package.json`), so a broken page or dataset shows up before upload.                                                 |
| `build.test.ts` | Tests the merge, naming, page text and reassembly (`bun run test scripts/usage-report/build.test.ts`).                                                                                       |
| `page.html`     | The dashboard page. `build.ts` fills its placeholders `SNAPSHOT_AT` and `SNAPSHOT_OTHERS`.                                                                                                   |
| `pricing.csv`   | Claude API list prices in USD per million tokens (the `pricing` dataset).                                                                                                                    |

| In `<data>`        | What it is                                                                                                                                                                                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.json`      | `artifact` (the dashboard's URL), `hub` and `tz` (the machine and IANA zone days are counted in), `accounts` (an exclave's name, or a Codex login's hash, mapped to the name shown) and `projects` (ordered `{match, name}` rules naming a deleted worktree's path, `$1` for a group). |
| `snapshots/<day>/` | Every collection, one `usage-<machine>.json` each. **Keep them all.** Once Claude Code deletes a transcript, a snapshot is the only copy of its days. Back the directory up.                                                                                                           |
| `out/`             | The last build: what is uploaded.                                                                                                                                                                                                                                                      |

## Refreshing it

Run the refresh as a **séance task on the hub**: the other machines' collectors address their notes to its
task id, and `send-file.ts` binds to its session. Queue `spawn_session` with repo `github.com/wedvich/seance`,
the hub as machine, autonomy `auto`, and the prompt "Refresh the fleet usage report by following
scripts/usage-report/README.md, data in `<data>`". The task changes nothing in the repo. That session then
works from the repo root:

1. **Set up.** Your task id is in your seed (`Séance task <id>`). Today's directory is
   `<data>/snapshots/<YYYY-MM-DD>`, today's date in `tz`. Run `bun install` if `node_modules` is missing. Run
   `list_machines` and note which machines are connected. A machine that is asleep keeps its last snapshot, and
   the page's Snapshot line then gives each machine's own date.

2. **The hub, locally.** Run
   `bun scripts/usage-report/collect.ts --machine <hub> --tz <tz> --out <data>/snapshots/<day>/usage-<hub>.json`.

3. **The other machines.** Get the hash with `sha256sum scripts/usage-report/collect.ts`. Queue one task per
   machine with `spawn_session`: repo `github.com/wedvich/seance`, that machine, autonomy `auto`,
   `start: true` and title `usage-collect-<machine>`. Use this prompt, with `<MACHINE>`, `<HUB>` (your task
   id), `<SHA>` and `<TZ>` filled in:

   > Data collection for a usage report. Task <HUB> is refreshing the user's token-usage report across their
   > machines; you are its collector on <MACHINE>. Change nothing in this repo: no edits, commits or pushes. No
   > worktree setup is needed.
   >
   > 1. Send task <HUB> a `question` with send_message: "ready for the collector script (<MACHINE>)". Its reply
   >    is a note holding a Bun script between the lines `-----BEGIN collect.ts-----` and
   >    `-----END collect.ts-----` (it may arrive as a stub: pull it with read_messages).
   > 2. Save the script's exact text (everything strictly between the two marker lines, ending with one
   >    trailing newline) with the Write tool to `collect.ts` in your scratchpad directory, which is outside the
   >    repo so no formatter touches it. Check it with `sha256sum <file>` (`shasum -a 256` on macOS): it must be
   >    <SHA>. If it differs, re-copy it carefully; after two failures, send the task a note with the hash you
   >    got and stop.
   > 3. Run: `bun <scratchpad>/collect.ts --machine <MACHINE> --tz <TZ> --out <scratchpad>/usage.json --send <HUB>`
   >    (allow it a few minutes). It reads only usage counters, model names, repo names, session ids, each Claude
   >    config dir's cleanupPeriodDays and a hash of each Codex login's account, never prompt text, and sends
   >    the aggregate to that task as notes through `seance mcp`, printing one line per note. If `seance` is not
   >    on PATH, find it (the seance MCP server's command in `claude mcp list`, or ~/.bun/bin, ~/.local/bin,
   >    /opt/homebrew/bin) and add `--seance <path>`.
   > 4. If any step fails, send the task a note with the error output (no transcript content), then stop.
   > 5. Once every note is sent, call report_task_done, then end.

   The prompt must stay under séance's 8,192-character cap. That is why the script travels by note and not in
   the prompt.

4. **Hand the script over.** When a collector asks "ready for the collector script (<MACHINE>)", answer with
   `bun scripts/usage-report/send-file.ts --to <its task id> --file scripts/usage-report/collect.ts --name collect.ts`.
   The task id is the one `spawn_session` returned.

5. **Receive.** Each machine sends `USAGE-DATA machine=<m> sha=<16 hex> part=<i>/<n>` notes. They arrive as
   stubs, so pull each with `read_messages`. Never copy their text anywhere: rebuild them from what your session
   saved, with `bun scripts/usage-report/reassemble.ts --out <data>/snapshots/<day> --recent 6`. Every machine
   must print `OK`. On a missing part or a `MISMATCH`, ask that collector to run its step 3 again. A `--probe`
   send is skipped, as it should be.

6. **Build.** `bun scripts/usage-report/build.ts --data <data>`. It reads every snapshot. For each machine,
   account and day the newest snapshot holding that day whole wins, and older snapshots supply the days newer
   ones have lost to deletion. `retention.csv`'s `complete_from` is where that chain of whole days starts.

7. **Check offline.** `bun scripts/usage-report/check.ts --data <data>`. Read the KPIs for anything
   implausible. Its last line lists models with no price. Codex and GPT models are expected there. A Claude model
   there needs a row in `pricing.csv` (from the `claude-api` skill's pricing table): build again, and upload
   `pricing.csv` as well (step 8).

8. **Upload.** Every call goes to the `artifact` URL in `config.json`.
   1. Run `ArtifactData list` on `datasets` and on `files`. Note each document's `version`, and the old
      `/_blob/<id>` in `usage` and in `retention`.
   2. Upload `<data>/out/fleet-usage.csv` and `<data>/out/retention.csv` with
      `Artifact {action: publish, url, asset: true, file_path}`, one call each, since a CSV can't share a call.
      Each result gives a `/_blob/<id>`.
   3. Write them in one `ArtifactData batch`, each entry pinned with `if_version`. `<machines>` is the list of
      machines collected:
      ```json
      [
        {"op": "set", "collection": "datasets", "doc_id": "usage", "if_version": <v>, "data": {
          "title": "Token usage by day",
          "description": "Tokens per day, machine, harness, account, model and project, read from Claude Code transcripts and Codex session logs on <machines>.",
          "source": {"kind": "file", "url": "/_blob/<new usage id>", "name": "fleet-usage.csv", "format": "csv"},
          "updated": {"at": "<now, ISO 8601 UTC>", "by": "Claude"}, "fixed": true}},
        {"op": "set", "collection": "datasets", "doc_id": "retention", "if_version": <v>, "data": {
          "title": "Transcript retention",
          "description": "How many days Claude Code keeps transcripts for each account on each machine (cleanupPeriodDays, 30 when unset), and the first day whose history is whole.",
          "source": {"kind": "file", "url": "/_blob/<new retention id>", "name": "retention.csv", "format": "csv"},
          "updated": {"at": "<now>", "by": "Claude"}, "fixed": true}},
        {"op": "set", "collection": "files", "doc_id": "index.html", "if_version": <v>, "file_path": "<data>/out/index-doc.json"}
      ]
      ```
      Every file write needs `updated`, or readers see a staleness warning. Keep `fixed: true`: the data
      can't be a live query.
   4. Once the batch has succeeded, delete the two replaced uploads with
      `Artifact {action: delete, url, path: <old id>}`. The id is the 32-hex part, without `/_blob/`. Delete
      nothing else.

9. **Verify.** Open the artifact with `Artifact {action: open, url}`, because the page judges itself only in a
   tab that has it open. Then run `ArtifactData get` on `data/users/me` / `check`. It should read `passed`,
   with an `at` after your batch. A `failed` result names what broke under `page`. Also read `runs`, which
   exists only while something is wrong. If no tab opened, `check` won't move; say that the offline check
   (step 7) is what you have.

10. **Report.** Tell the user the 7-day and 30-day tokens, cost and sessions, new against old (`check.ts`
    before and after, or the page). Name any machine you skipped and any note you had to re-send.
    `get_queue` should show every collector ended; each calls `report_task_done` itself.

**The first time** there is no dashboard. Run `Artifact {action: quickstart, intent: other}` and start one
from the Data dashboard type it names. Do steps 8.2–8.3 without `if_version`, and also set `datasets/pricing`
from `pricing.csv` (title "Pricing"). Put its URL in `config.json`.

## Into séance's own store

Séance counts usage itself now (docs/usage.md), from the transcripts still on disk when each machine's daemon
first read them. The days before that live only in these snapshots, so put them in séance's store once per
machine; the Fleet usage screen will read them from there. On each machine, once it runs a build with `seance usage` and
its daemon has logged `usage: first whole read of this machine's transcripts done`:

1. **Get the files there**: that machine's snapshots and `config.json` (for its `projects` rules). A snapshot's
   `machine` must be the machine's séance name (`--machine` in steps 2–3), or the import refuses it.
2. **Dry run.** `seance usage import <snapshot> --projects <config.json> --dry-run` lists each day it would
   replace, with the store's tokens and the snapshot's: a day whose snapshot holds more than the store does.
3. **Import.** The same without `--dry-run`. Do it for each of the machine's snapshots, in any order: per day
   the larger count wins, for an agent's whole day across its config dirs, so a second run, or an older snapshot, changes nothing the store already holds whole.

Each day lands at its noon hour, under séance's names for harness, account and project. A project séance knows no
repo for is filed under `(other)`, never by its path. DESIGN.md, Daemon, "Token usage", has the decisions.

## What the numbers are (caveats)

- **History is bounded by transcript retention.** Claude Code deletes a transcript that has gone untouched for
  `cleanupPeriodDays`, 30 days when unset. The snapshots stretch the report back past that, but only to the
  first snapshot, and only with no more than about 30 days between refreshes. A longer gap starts the chain
  again, and the page then shows no change for any period that reaches back past it. docs/usage.md, "Transcript
  retention", says why raising the setting isn't needed.
- **Cost is the list price, not the bill.** It is what the same tokens would cost on the Claude API. The
  subscriptions don't bill per token. Fast mode costs twice as much, but the transcripts don't record it, so it
  is priced at the standard rate. Codex and GPT models have no price: they are left out of cost and still
  counted in tokens.
- **Codex accounts** are named by login. Each Codex login (your own `~/.codex`, and séance's) shows as one
  account. Two logins of one ChatGPT account and user (same hash) are merged into one account, shown as
  "Codex". To read that hash, `collect.ts` opens each login's `auth.json` and reads two fields: `account_id`
  and the id token's user id. Only their hash leaves the machine, never a token. The daemon may not do this
  (DESIGN.md, "A second credential store, never opened").
- **Not read.** Copilot CLI and the other harnesses `collect.ts` lists. It reports only that their folders
  exist (`other`), and the page names them. Chats on claude.ai and in the Claude apps leave no transcript on
  the machines.
- **Sessions** count once, on the day each started, under its most-used model. **Days** are in `tz`.
- **Projects** are the repo's origin `owner/repo`, with worktrees folded into their repo. A deleted worktree
  is matched to a live sibling repo by name if one exists. Otherwise it is named by `config.json`'s `projects`
  rules, or kept as its path.

## Changing it

- **A new account or exclave:** add its name to `accounts` in `config.json`. An account without one shows its
  exclave name.
- **A new machine:** add a collector for it in step 3. `--machine` names it on the page.
- **New prices:** edit `pricing.csv`, upload it, and set `datasets/pricing` the same way as step 8.
- **The page:** edit `page.html`, keeping both placeholders. Build, run `check.ts`, and upload
  `files/index.html` (step 8.3 with only that entry). First read the Data dashboard type's
  `artifact-type/reference/one-writer.md` (`Artifact read` on the type the quickstart names). The page's
  marks, calcs and drawings follow its rules.
- **The code:** run `bun run test scripts/usage-report/build.test.ts`, then build from the existing snapshots
  and compare `out/` with the previous build before uploading. A change to `collect.ts`'s output must keep
  older snapshots readable: they are never collected again.
