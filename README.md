# Séance

Spawn new Claude Code sessions on any of your machines, from your phone.

[Setup](#setup) · [Usage](#usage) · [Docs](#docs)

<p align="center">
  <img src="docs/images/spawn-form.png" width="320"
       alt="The Séance prompt form on a phone: a prompt, pickers for machine, repository, model and effort, a fresh-worktree toggle, and a Start button">
</p>

- **Starts sessions — doesn't just continue them.** Claude Code Remote Control
  resumes what already exists; Séance creates.
- **Every machine you own, with no pairing step.** macOS, Linux, WSL: a daemon
  holding the right token and key simply appears in the app.
- **A fresh worktree per session, by default.** Branched off `origin/<default>`,
  so a spawn neither inherits nor disturbs what you're in the middle of.
- **The relay is blind.** It routes ciphertext; the pre-shared key never leaves your
  own devices.
- **Free to run.** A Worker and a SQLite-backed Durable Object for the relay, a
  static-assets Worker for the app — all inside Cloudflare's free tier.
- **Daemons update themselves.** `seance update` on one machine; the rest
  fetch, fast-forward, and restart on their own.

## Why

Claude Code Remote Control lets you _continue_ sessions from your phone, but
can't _start_ new ones on a machine remotely. Keeping a persistent "god"
session alive just to run a spawn script works, but it's fragile and
awkward. Séance replaces it with a per-machine daemon that's always ready.

## Security

The relay is a router, not a participant: every payload crossing it is sealed with a
pre-shared key you mint yourself, so Cloudflare stores and forwards ciphertext it
cannot read. The bearer token only gates access to the relay — the PSK is the actual
trust boundary, and it belongs in a platform key store rather than a file
([docs/psk.md](docs/psk.md)). On the machine, spawns exec argv arrays — the one
shell string is the tmux command line, where every wire-supplied value is
shell-quoted and the prompt travels by temp file, never argv — repos resolve by
name against a cached scan set rather than by path, and
prompt text is never written to the log. DESIGN.md carries the full threat model,
including what this deliberately does not defend against.

## How it fits together

| Component | Where it runs                                                            | What it does                                                                                                                                                                                           |
| --------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `relay/`  | Cloudflare Worker + Durable Object                                       | Routes opaque encrypted blobs phone↔daemon, persists the machine registry (presence = discovery) and the scheduler's sealed queue                                                                      |
| `daemon/` | Each dev machine (Bun; launchd on macOS, systemd user unit on Linux/WSL) | Holds WebSocket to relay, scans repo roots, spawns `claude` in a named tmux session, reports load and quota every 30s and keeps its history; `seance mcp` serves the same reach to a local Claude Code |
| `pwa/`    | Cloudflare Worker (static assets)                                        | Prompt form, machine and repo pickers, spawn verdicts, per-machine counts of running sessions; a Fleet screen with load, quota and history                                                             |

See [DESIGN.md](DESIGN.md) for the full architecture and every decision with
its rationale.

## Setup

Everything runs from one dev machine — which can also be the first daemon
machine. There is no chicken-and-egg: the two secrets are minted by you before
anything exists, and the only other shared value (the relay URL) is _produced_
by step 2 and consumed by steps 3 and 4.

Prerequisites: [Bun](https://bun.sh), a Cloudflare account, and this repo cloned with
`bun install` run at the root. The relay is one Worker plus one SQLite-backed Durable
Object, so it fits the free tier — no paid plan needed. Each daemon machine (macOS,
Linux, or WSL) additionally needs `tmux`, `git`, and `claude` on PATH. Linux machines
need systemd for `seance install` — a standard Debian/Ubuntu machine, VM, or LXC
container (unprivileged is fine) qualifies; without systemd, run `seance run` under your
own supervisor (bare `seance` runs the daemon only under launchd or systemd; in a shell
it prints help). One daemon runs per state dir: a second start exits, naming the
running one's pid. **On WSL, enable systemd before anything else**: `systemd=true` under
`[boot]` in `/etc/wsl.conf`, which takes a `wsl.exe --shutdown` to apply and kills
every session on the machine ([docs/platform-notes.md](docs/platform-notes.md)).

### 1. Mint the shared secrets

```sh
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='   # bearer token
openssl rand -base64 32                               # PSK
```

Keep both in a password manager — every daemon and the phone get the same two
values. The bearer token must be base64url-safe because the app sends it as a
query parameter: a `+` decodes to a space and you get a silent 401 instead of
an error. The PSK is the actual trust boundary; the relay never sees it.

### 2. Deploy the relay

```sh
cd relay
bun run wrangler login                     # once
bun run wrangler secret put BEARER_TOKEN   # paste the bearer token
bun run wrangler r2 bucket create seance-attachments
bun run wrangler r2 bucket lifecycle add seance-attachments expire-30d --expire-days 30
bun run deploy                             # prints https://seance-relay.<subdomain>.workers.dev
```

The bucket holds attachments (files sent with a task), sealed under the PSK before
they leave the phone. The lifecycle rule deletes each object 30 days after upload:
nothing else ever does, and the relay's upload allowance assumes it (DESIGN.md,
"Attachments"). The relay binds the bucket by name (`seance-attachments`), so a deploy
fails until the bucket exists. Create both once, before the first deploy that binds it.
If `lifecycle add` prompts, accept. Don't let `bucket create` edit `wrangler.jsonc`: the
binding is already committed.

This first deploy is by hand; afterwards CI redeploys the relay on every push to
`main` that touches it, which needs a `CLOUDFLARE_API_TOKEN` repository secret and a
`CLOUDFLARE_ACCOUNT_ID` repository variable. The bearer token stays a Worker secret
and a CI deploy leaves it alone — as does `SCHEDULER_LEADERS`, the second secret,
set in step 4 once your machines have ids. Until it is set no machine leads the
scheduler, so **Auto** queues the task and it waits there until one does (no
preview, no placement); `seance spawn --now` doesn't need it.

Note the `<subdomain>` in the printed URL — steps 3 and 4 derive their URLs
from it.

The first deploy also mints the `workers.dev` hostname, which needs a few
minutes to route and get a certificate. Until it does, requests fail the TLS
handshake or return a 404 with body `error code: 1042` — propagation, not a
broken deploy. The edge caches those errors, so re-check with a cache-buster
(`curl -sI '<url>/?x=1'`) rather than the path you already probed.

### 3. Deploy the app

`VITE_RELAY_URL` is required: it pins the CSP's `connect-src` to your relay, so
a build without it fails rather than shipping a page that cannot connect. It
also means pointing the app at a different relay later requires a rebuild, not
just a settings edit.

```sh
cd pwa
VITE_RELAY_URL=wss://seance-relay.<subdomain>.workers.dev/app bun run deploy
```

Or put it in a gitignored `pwa/.env` (see `.env.example`) and just
`bun run deploy`. This first deploy is by hand; afterwards CI redeploys the app on
every push to `main` that touches it, which needs the same value as a `VITE_RELAY_URL`
repository variable on top of step 2's secret and variable. This hostname is new
too — the step 2 propagation note applies again.

### 4. Install seanced on each machine

Distribution is the git checkout itself: the service runs
`bun <checkout>/daemon/src/main.ts`, so updating is `git pull` + restart, which
`seance update` does for you.

```sh
git clone <this repo> && cd seance && bun install
bun daemon/src/main.ts init      # writes the ~/.config/seance/config.json skeleton
```

The CLI runs the same way, and to spare the typing:

```sh
bun daemon/src/main.ts link      # symlinks `seance` into a dir on your PATH
```

The link is a plain symlink to `main.ts` (executable, `bun` shebang), so it
tracks `git pull` and source edits with nothing to re-run. It prefers
`~/.local/bin`, or takes a dir explicitly (`link <dir>`); `seance unlink`
removes it, as does `uninstall`. A shell alias (`alias seance='bun
<checkout>/daemon/src/main.ts'`) works too. `doctor` and `install` warn when
the name doesn't resolve — or resolves into a different checkout, which
`link` repoints — though they can't see an alias. The CLI is `seance`; the
daemon it runs, its service, log and socket are `seanced`. A machine linked
before the CLI was renamed has a `seanced` link instead: `seanced link` (once,
under the old name) makes the `seance` one and removes the old.

zsh completes every command, verb, flag and flag value, and the repo names for
`spawn` from this machine's last scan. Add this to `~/.zshrc`, after `compinit`:

```sh
eval "$(seance completion zsh)"
```

The script is generated from the same table as `seance help` (and `seance help
<command>`), so a new command or flag completes with nothing else to update.

Edit `~/.config/seance/config.json`:

- `relayUrl` — `wss://seance-relay.<subdomain>.workers.dev/daemon` (must end
  in `/daemon`)
- `bearerToken` — from step 1
- `psk` — from step 1, or leave it empty and run `seance psk-import` to keep the key
  in the platform store instead (macOS login keychain / WSL DPAPI blob / Linux
  TPM-sealed blob), which is where it belongs — see [docs/psk.md](docs/psk.md). Linux
  without a usable TPM has no such store; there the PSK stays in `config.json`, which
  `init` creates 0600. On systemd ≥ 256 the sealed blob is instead sealed once as root
  and delivered to the unit by PID 1, which `psk-import` can't do — docs/psk.md has
  that runbook.
- `repoRoots` — directories to scan for repos. Only these are scanned, so if you use
  exclaves (below) the roots must cover their trees for the clones there to appear.
- `machineTag` — optional short tag naming this machine, suffixed onto the session name
  Claude Code registers, so the Claude UIs read `fix-the-thing (laptop)`. The tmux window
  name stays bare — locally the machine is never in question. Leave it empty for
  unsuffixed names.
- `reap` — optional: `{ "intervalHours": 24, "minAgeDays": 4 }` runs `seance reap`
  from the daemon every day, with its report in the log. Without `intervalHours` the
  schedule is off (the default); `minAgeDays` also sets the CLI's age gate. A machine whose
  config carries a `custodian` key (docs/custodian.md) defaults instead to every 6 hours and
  one day; any field set here still wins. `scratchpadMinAgeHours` (default 6) is the shorter gate for a merged worktree
  a session made in its own scratchpad.
- `custodian` — optional: `{ "model": "haiku", "effort": "low", "everyMinutes": 15,
  "closeAfterMinutes": 15, "roundTimeoutMinutes": 10, "maxNudges": 3, "interruptAfterMinutes": 30,
  "remoteControl": false }` (the defaults; every field optional, whole minutes 1 to 1440; `remoteControl: true` starts
  each round with Remote Control, for the machine card's `Open round` link, at the price of its "ready" push to your
  phone every round) turns on this machine's custodian seat
  (docs/custodian.md): a fresh, fenced Claude session per round that closes finished sessions and removes their
  worktrees when nothing would be lost (a worktree with unpushed or uncommitted work is kept), nudges a stuck task
  session with a message (at most `maxNudges` per session, one per round), sends one Escape to a session hung in a
  command for `interruptAfterMinutes`, and flags for you what it cannot settle. A session meant to stay open (a
  standing assistant, a long-lived watcher) is kept from its closes by calling MCP's `keep_session_open`. The round runs in a sandbox that has no network and masks the machine's own directories (home, state, config, repo and exclave roots, and the other acting sockets) from it, and its containment was drilled on macOS and on Linux in both bwrap modes (docs/custodian.md, item 4b, which lists what is still unverified); each
  exclave that hosts one needs its round directory trusted once (`seance doctor` names it:
  `mkdir -p <dir> && cd <dir> && claude`, accept the dialog), Linux needs `bubblewrap` and `socat`
  (`apt install bubblewrap socat`; on Linux, in a container or not, the round also runs under a seccomp filter that
  closes `AF_VSOCK`, x64 and arm64 only, and `doctor` says so on any other CPU), and a round only sees a session at rest when the `session-events` mod is
  installed in that session's Claude, and can nudge one only through its `inbox` mod (`seance mod install`;
  `doctor` warns when either is not). The round keeps notes
  in `custodian/notes.md` in the daemon's state dir (`seance custodian notes --clear` empties it) and its last 20
  rounds in `custodian/rounds.jsonl` beside it. At the shell, `seance custodian status` says what the seat is doing,
  `log` prints the last rounds (summaries included, which the Fleet screen never sees), `pause [--for 1h]` and
  `resume` hold and release it, and `round` asks for one now (honoured even while paused, refused while a round runs or
  within 15 minutes of the last round's start or end, and dropped if not taken within 10). The machine card shows a Custodian row
  for the machine, and its menu offers the same Run round now, Pause for 1 hour, Pause until resumed and Resume from
  the PWA; the thresholds, the model and on/off stay in this file.
- `quota` — optional: `{ "staleAfterMinutes": 10 }` (the default) is how old an
  account's cached quota may get before the daemon refreshes it with `claude -p /usage`.
  Values under 1 are refused: Claude Code debounces `/usage` for 60 s anyway.
- `authHealth` — optional: `{ "keychain": false }` (the default). The daemon reports whether each
  exclave's Claude login has expired or is about to, from its credential store, read by a
  short-lived child so the daemon never holds a token. On macOS the store is the login keychain:
  that read stays off until `"keychain": true`, which you set once you have checked on that Mac
  that it reads without a prompt. Until then a Mac's exclaves read as unknown and nothing is read,
  a `.credentials.json` in the config dir included: Claude Code keeps a Mac's login in the keychain.

- `traits` — optional: what this machine's exclaves can do that others cannot, as names you choose:
  `{ "registry": {}, "gpu": { "exclaves": ["work"] } }`. A trait with no `exclaves` is carried by
  every exclave on the machine; with them, only by those. A task that requires a trait
  (`seance spawn --requires registry`, the `requires` field in MCP, or Requires under More options in the app)
  is placed only on an exclave that carries all of them, and waits otherwise. Only this file
  declares a trait: nothing on the wire can. Names are lowercase letters, digits and `-`; a mistake
  fails the load. A trait may also name a health check:
  `"registry": { "probe": { "argv": ["/usr/local/bin/az", "account", "show"], "everyMinutes": 30, "timeoutSeconds": 10 } }`.
  The daemon runs the argv (no shell; stdout and stderr are discarded) at start and then every
  `everyMinutes` (5 to 1440), one probe at a time, with the environment a session gets. Exit 0 is
  healthy, any other exit is failing: a task requiring the trait is not placed on that exclave and
  waits, and `get_queue` and the app say so; a failing probe is retried every 5 minutes. A probe that
  times out or cannot start reads as unknown, which still routes. When the probe exits, the daemon
  kills whatever it left running in its process group, so a probe must not start an agent or any
  background process it expects to outlive it: wait for it in the probe, or the process is killed
  with the probe's exit. Prefer an absolute path for
  `argv[0]`: a bare name resolves through the daemon's own `PATH`, which a launchd or systemd service
  sets and a shell does not. Test the command as the installed service sees it, not only from your
  terminal: a CLI that keeps its login in the macOS keychain or a keyring (`az`, `gh`) can pass in a
  shell and fail in the service. Each probe is audited as `origin=probe` in the daemon log with a
  word count, a short hash and the program's name, never the arguments. A trait may also say
  `"keepFree": true`: tasks that don't require it prefer other machines, and it still takes work
  when nothing better is free (a score penalty, never a filter). Update the machine before setting
  it: an older daemon refuses the key.

Optional: `~/.exclaves` lists extra Claude Code accounts on the machine, one name per line.
Each name is a tree at `~/<name>` whose sessions use the config dir `~/.claude-<name>`;
`default` (`~`, `~/.claude`) is implied and never listed. A clone's location decides which
account a spawn there runs under. From each exclave's `.claude.json` the daemon reads the
account ids and Claude Code's cached usage figures — never a token or the email — and
reports them, sealed, alongside load.

A running daemon watches this file and reloads within a second of a save, so
edits need no restart — including ones made by a Claude Code session on the
box. A bad edit is refused with the reason in the log and the previous config
keeps running, so the machine never drops offline over a typo. Only a code
change still needs `seance restart`. A repo added _inside_ an existing root
needs nothing at all — the hourly rescan, the app's refresh, or `seance scan` on that machine
picks it up.

```sh
bun daemon/src/main.ts doctor    # preflight: config, tmux/git/claude, relay reachability
bun daemon/src/main.ts install   # macOS: launchd agent (RunAtLoad + KeepAlive)
                                 # Linux/WSL: systemd user unit + linger (+ a Windows logon task on WSL)
```

On systemd ≥ 256 with the PSK in a TPM-sealed blob the daemon needs a root-owned unit
instead, so PID 1 can unseal the key and hand it over —
`sudo --preserve-env=PATH "$(command -v seance)" install --system`, details in
[docs/psk.md](docs/psk.md) and [docs/platform-notes.md](docs/platform-notes.md).

Both platforms have sharp edges worth knowing about — linger on a headless Linux
machine, the WSL logon pin task, and what happens while no Windows user is logged in —
collected in [docs/platform-notes.md](docs/platform-notes.md).

`doctor` prints a PSK fingerprint — compare it across machines to confirm they
all hold the same key. (Not on a machine whose key is delivered to its unit by
systemd: nothing outside the unit can read it, so the fingerprint is in the
daemon's log instead.) A daemon with the right token and PSK simply appears in
the app; there is no pairing step.

**Let it lead the scheduler.** The relay nominates a scheduler leader — the daemon
that runs **Auto** — only from an allowlist: `SCHEDULER_LEADERS`, comma-separated
device ids, a Worker secret like the bearer token. Without it anyone holding the
bearer token could mint an id of their own and hold the role. Read the id off
`seance doctor` (the `deviceId` line under `state`), then from `relay/`:

```sh
bun run wrangler secret put SCHEDULER_LEADERS   # paste every leader's id, comma-separated
```

It replaces the whole value, so paste the ids already on it too. Unset or empty, no
machine leads. List the machines that are usually awake; the role moves between
them as they come and go. Putting a secret rolls a new relay version, so every
daemon and app drops and reconnects once.

Every machine on that list also needs [`gh`](https://cli.github.com) on the `PATH` that
`seance install` captured, and `gh auth login` run as the service's user (under
`--system`, that user), so the leader can read each task's PR status from GitHub: the
Work card's coloured chip, and a merged PR settling its task. On a Linux service with no
keyring or D-Bus session, `gh` must hold its token in `hosts.yml`
(`gh auth login --insecure-storage`), or the unit must carry `GH_TOKEN`; otherwise `gh`
reads as not logged in. Without `gh`, PR status does not show, the leader logs one
`pr-status:` warning, and nothing else breaks.

### 5. Set up the phone

Open `https://seance-pwa.<subdomain>.workers.dev`, add it to your home screen,
and in first-run setup enter the relay URL
(`wss://seance-relay.<subdomain>.workers.dev/app`), the bearer token, and the
PSK. Machines appear as their daemons register.

### 6. Optional: give local agents fleet access

#### Claude Code

On any machine that runs `seanced`:

```sh
seance mcp install    # registers the MCP server with Claude Code (user scope)
```

Claude Code sessions on that machine can then reach every other machine through the
relay — see [From another Claude Code session](#from-another-claude-code-session).
`seance mcp uninstall` removes it; `seance doctor` reports whether it is
registered.

The entry records bun by its PATH name, so upgrading bun doesn't break it. A
user-scope entry lives in one Claude config directory, so `mcp install` registers
it in every exclave's (`~/.claude`, plus `~/.claude-<name>` for each name in
`~/.exclaves`) and in the shell's own `CLAUDE_CONFIG_DIR` when no exclave owns it.
An exclave whose config directory doesn't exist yet is skipped: add an exclave
later and re-run it. A task that settles on its session's own done report
(`until: "reported"`) needs it in the exclave the session runs in, since the session
reports through this server's `report_task_done` tool, which must be allowed there
(`mcp__seance__report_task_done` in that exclave's permissions): a call stopped at a
permission prompt reports nothing, and the task then waits for **Mark done**. The
same goes for `hand_off_task` (`mcp__seance__hand_off_task`), which a session calls
last, once its PR is open and set to merge: the session closes when that turn ends,
and the task waits for the merge as **Awaiting merge** instead of the session
watching CI. If that PR gets stuck (a required check fails, a conflict, the branch falls
behind, or nothing is set to merge it), you are alerted and **Continue** resumes the
session to fix it; the resumed session may hand the PR off again. So may a
successor (below) for the PR it inherited, unless its task settles on its report.

`pass_to_successor` (`mcp__seance__pass_to_successor`) is the same kind of call, for a
session that is running out of usage: it commits, calls it last with a `record` of what is
done and left, and ends its turn. The daemon pushes the worktree's branch, the scheduler
queues a successor whose prompt carries the record, and the session is closed at the end
of its turn once the scheduler has recorded the pass. A session that also worked in other
clones lists those branches in `branches` (a repo's folder name or origin and a local branch, up to four): each is
pushed from a clean tree to its own clone's origin, and the successor is told to check them out. Allow it in the exclave the same way
(a call stopped at a permission prompt pushes nothing, and a drain's request to pass, below, stops
there too until the interrupt ends it), and keep `pass_task`, which passes
another task and closes it at once, for tasks that are not the caller's own.

`send_message` (`mcp__seance__send_message`) lets a session message another Séance session's task
on any machine in the fleet, through the scheduler leader, across Claude accounts (below, the **inbox** mod delivers it). A session you started by hand has no task,
so it is addressed by an id Claude knows it by: its conversation id (`session:<id>`, which `get_sessions` and
`find_session` show) or its claude.ai/code link. A conversation id stops working after `/clear` or `/resume`, a link after a
restart, and a stale one is refused. Any session also answers a message by that message's id
(`inReplyTo`, no `to`), on this machine or another, however old the message is, while both sessions still run
(a restart of either machine's daemon forgets it; use an id above then), and an answer to a question wakes the session.
Allow the tool in the exclave the same way, or a send stops at a permission prompt.

`watch_github` (`mcp__seance__watch_github`) lets a session wait on a GitHub pull request or Actions run without
polling: the scheduler leader reads it in its batched poll, and a note in the session's inbox wakes it when checks pass
or fail, a conflict appears, the PR is merged or closed, or the run completes. The session ends its turn after the call;
a watch lasts until the PR is merged or closed or the run completes, its session ends, or 24 h pass, and `unwatch_github` (`mcp__seance__unwatch_github`) stops
one early. It needs the **inbox** mod in the session's Claude account, and this machine's daemon and the scheduler's
leader on a build that keeps watches; otherwise it refuses and says how to wait with `gh` instead. With `comments: true`
(a PR only) it also wakes the session on new comments and reviews by anyone but the fleet's own GitHub user, as counts
and review states only; after 10 such notes in a row with nothing else between, the watch stops reading review
activity and says so.

Given `https://github.com/<owner>/<repo>` it watches the whole repository, for a session that coordinates work there:
issues and PRs opened (drafts too), closed, reopened or merged, an issue's title, body, labels or assignees, new commits
on an open PR, and the default branch moving. Changes by every account count, the fleet's own GitHub user included, so
the session says what it wrote itself with `declare_github_write` (`mcp__seance__declare_github_write`) and is woken
only by the rest. Changes are joined into one note at most every 5 minutes, and calling `watch_github` again before the
24 h are up carries on from the last note. The fleet watches at most 5 repositories at once, at about 120 of the 5000
GraphQL points an hour each. Allow all three tools in the exclave the same way.

#### Codex

On a machine running `seanced` with `codex` and `bun` on PATH, register the same MCP server for standalone Codex:

```sh
seance mcp install --codex
```

Start a new Codex session and use `/mcp` to confirm the connection. Ask Codex to run `list_machines` to check
fleet access. `spawn_session` queues Claude Code by default. Pass `agent: "codex"` to queue a Codex session.
Tools that act on the caller's own task, such as `report_task_done`, require a Séance-managed session.

The installer uses the current standalone `CODEX_HOME` (default `~/.codex`). It records any
`SEANCE_CONFIG_DIR`, `SEANCE_STATE_DIR`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME` overrides set in your shell.
`seance doctor` checks the entry against that shell. To repoint or re-enable an existing entry, edit
`[mcp_servers.seance]` in Codex's `config.toml` so you keep any custom tool approvals, environment and timeouts.
`seance mcp uninstall --codex` removes the standalone entry. Séance manages its own Codex home and writes its
MCP entry at daemon startup when Codex is configured and Bun is on PATH.

### 7. Optional: spawn from Raycast (macOS)

On a Mac with [Raycast](https://raycast.com) installed:

```sh
seance raycast install    # builds this checkout's extension and imports it
```

Séance then appears in Raycast as **Spawn Session** — a form that reaches every
paired machine, one hotkey away. It reads this machine's `config.json` and the
PSK from the login keychain, so there is no secret to enter and nothing to
configure; Raycast's extension preferences hold only which machine, model and
effort to preselect. Its Autonomy field starts at Checkpoint every time.

The install is a local one — the extension is deliberately never published to the
Raycast Store — so nothing updates it on its own: **re-run it after a `git
pull`**, which `seance doctor` reminds you of once the sources are newer than
the imported copy. `seance raycast uninstall` removes the import and the build
artifacts; Raycast keeps listing the extension until you also remove it in
**Manage Extensions** (⌘⇧E), which no command can do for you.

### 8. Optional: Claude Code mods — `/rename` and session reports

```sh
seance mod install    # installs this checkout's Claude Code mods (user scope, every exclave)
```

After a `/rename` in any Claude session in tmux — spawned or started by hand —
the remote-control name keeps this machine's ` (machineTag)` suffix (added when
you leave it out) and the tmux window takes the name without it, so
`/rename fix-auth` and `/rename fix-auth (laptop)` both name the session
`fix-auth (laptop)` and the window `fix-auth`. The daemon puts the tag in tmux's
global environment when it starts, so a shell opened before that (or before a
tag change) needs a new window. The mod is read in
place from the checkout, so a `git pull` reaches new sessions with nothing re-run
(running ones on `/reload-plugins`). `seance mod uninstall` removes it;
`seance doctor` reports whether it is installed from this checkout. Like
`mcp install`, it reaches every Claude config directory: plugins are per config
directory, so install, uninstall and doctor run once per exclave (`~/.claude`
plus each `~/.claude-<name>` listed in `~/.exclaves`), skipping any not set up yet.
An exclave created later needs `seance mod install` run again. Run it from the clone the daemon runs
from: an install from another clone would repoint every exclave's mods at that clone, so it is refused
while a daemon runs elsewhere.

The same command installs **session-events**. It tells this machine's daemon what
each session is doing (busy, idle, waiting on you, ended) and the PR it opened, which
is what the scheduler reads. Quota no longer comes from it: the daemon refreshes each
signed-in account's own cached reading with a `claude -p /usage` run once it is ten
minutes old, checking every minute and whenever a session there reports. It runs this
checkout's `daemon/src/main.ts session-event` with `bun` from PATH, so it needs no
`seance link`. A session started outside tmux reports nothing.

Beside the mods it writes a few **settings hooks** into each config directory's
`settings.json` (`SessionStart`, `Stop`, `StopFailure`, `Elicitation`,
`ElicitationResult`), running the same command with `--hook`. They fill gaps the mod can't
see: a fresh session's idle, an MCP server asking you something, and what a turn left
running when it ended. That last one lets the Work screen say an idle task is "waiting on
its background work (1 shell)", such as a CI watch, rather than just sitting at its prompt.
Only séance's own entries are touched, and `seance mod uninstall` removes them.

A session's row in the app can also show its **session digest**: its plan, its last tool and its diff stat. The
plan comes from Claude Code's plan tools, which an interactive session on a current model has only when its
settings turn them on. Set it once per config directory, in `settings.json`:
`"env": { "CLAUDE_CODE_ENABLE_TODO_TOOLS": "1" }`. Without it the digest shows no plan; séance sets nothing.

It also installs **inbox**, which delivers messages other Séance sessions send to
this one (`send_message`: a note, a question or a request, addressed by task id or by this session's own id, or an answer to something this
session sent) and adds a
`read_messages` tool for the long ones and for reading early. Questions and answers that come while the session
works are handed over together when its turn ends, without those it has already read. Each message reaches the session through the mod's own
calls, never as keystrokes, so it never touches what you are typing or answers a prompt. It runs
this checkout's `daemon/src/main.ts inbox` with `bun` from PATH, like session-events. A session
started outside tmux gets none, and sessions already running pick the mod up when they restart. Run
`seance mod install` on each machine: a self-update does not, and `seance doctor` warns per
exclave where it is missing.

### 9. Optional: the archivist (fleet history)

The relay prunes finished tasks and each daemon keeps 30 days of its own metrics. The
archivist keeps both for good, in SQLite, for the whole fleet: one service, one seat on
the relay, never load-bearing (DESIGN.md "Archivist" is the record, its decisions
included). It holds the PSK and acts on nothing. It runs as a systemd system unit on Linux,
as a Unix user of its own, never the daemon's, since sessions run as the daemon's user
and must not be able to read or change the archive.

The steps below set it up in an unprivileged Debian 13 LXC on Proxmox with the host's TPM
passed through. Any Linux machine with systemd ≥ 250 and a TPM works, beside a `seanced` or
alone.

**On the Proxmox host**, pass the TPM through (PID 1 in the container does the unseal,
so the bare device is enough):

```sh
pct set <ctid> --dev0 path=/dev/tpmrm0
```

**In the container, as root**, add the TPM runtime and the archivist's user:

```sh
apt install git unzip curl sqlite3 libtss2-dev    # tpm-udev's postinst may fail noisily; harmless here (docs/psk.md)
adduser --disabled-password --gecos '' archivist
```

**As `archivist`** (`su - archivist`), install bun, clone, and write the config. It is
the daemon's `relayUrl` (the `/daemon` URL) and bearer token, and a display name:

```sh
curl -fsSL https://bun.sh/install | bash
git clone <this repo> ~/seance
cd ~/seance && ~/.bun/bin/bun install --frozen-lockfile
mkdir -p -m 700 ~/.config/seance-archivist ~/.local/state/seance-archivist
(umask 077; cat > ~/.config/seance-archivist/config.json) <<'EOF'
{ "name": "archivist", "relayUrl": "wss://seance-relay.<subdomain>.workers.dev/daemon", "bearerToken": "<token>" }
EOF
```

**As root**, seal the PSK into `~archivist/.local/state/seance-archivist/psk.cred`
(docs/psk.md, "A second service: the archivist", which also says when copying a
`seanced` blob on the same machine is fine), then install the units from the archivist's
checkout:

```sh
/home/archivist/.bun/bin/bun /home/archivist/seance/archivist/src/main.ts \
  install --system --user archivist --path "/home/archivist/.bun/bin:/usr/local/bin:/usr/bin:/bin"
```

`install --system` takes `--user` and `--path` always and records nothing from root's
own or the sudo caller's environment: the unit's PATH is the `--path` you give, never
`$PATH`. It refuses root, the user a `seanced` unit on the machine runs as (and
`seance install --system` refuses the archivist's), a checkout that user does not own,
a missing config, a blob that is missing or doesn't decrypt, and any code the unit
would run that someone else could rewrite: the checkout's whole tree and the
directories above it, the resolved `bun` and `git`, and every `--path` entry must
belong to root or `archivist` and be writable by neither anyone else nor a group other
than root's or `archivist`'s. `--path` entries must be absolute. The check walks each
path component as the unit will resolve it, by `lstat` and never following a link
unchecked: a symlink, and the directory holding it, are checked before its target, so a
link in a directory the daemon's user can write is refused however safe its target
(a link out of the checkout is followed the same way, one inside it is not walked). That
is what keeps the daemon's user, whose sessions run arbitrary code, from swapping a
binary the key is delivered to. A group-writable `/usr/local/bin` (`root:staff` on
Debian before trixie, or wherever `/etc/staff-group-for-usr-local` exists) is refused for
that reason: put bun in `~archivist/.bun/bin`, as above. Two things it cannot see:
a POSIX ACL (`setfacl`) granting someone write, and a shared primary group such as
`users` that the daemon's user also belongs to (the archivist's own group is trusted, so
give the account a group of its own, as `adduser` does by default). It writes `seance-archivist.service` and two update units (docs/platform-notes.md,
"The archivist's units") and starts the service. `uninstall --system` removes them and
leaves the state dir.

Install and uninstall run the archivist's own checkout and bun as root, so what the
update unit pulls from origin runs as root the next time you run either. That is the
trade for a service account that updates itself. Before running `install --system`,
read what changed since the last sha you vetted, as `archivist` and not as root (git as
root refuses the archivist's repo as unsafe, and honouring its `.git/config` would run
whatever pager or diff driver that account configured, as root):
`su - archivist -c 'git --no-pager -C ~/seance log -p <vetted-sha>..HEAD'`. Removing the
units needs none of the archivist's code: `systemctl disable --now seance-archivist
seance-archivist-update.path; systemctl stop seance-archivist-update.service`, delete the
three files in `/etc/systemd/system`, and `systemctl daemon-reload`, which is all
`uninstall --system` does. The sudo form the refusals print names the archivist's own bun
by absolute path for the same reason: never one found on your PATH, which root would run.

**Give it the seat.** The relay closes an archivist's register until the `ARCHIVIST`
Worker secret names its device id, one id, never a list. The service mints its id on
first start. Read it in the container, as the archivist's user (the `device:` line):

```sh
su - archivist -c '~/.bun/bin/bun ~/seance/archivist/src/main.ts status'
```

then put it from `relay/` in your own checkout:

```sh
bun run wrangler secret put ARCHIVIST    # paste the device id
```

Like `SCHEDULER_LEADERS`, putting it rolls a new relay version, so everything reconnects
once. The archivist redials with backoff, up to a minute apart, and `status` then shows
`running: … connected`. `journalctl -u seance-archivist` is its log.

**Updating** needs nothing: the archivist follows the fleet's update announce like a
daemon, and also checks when it takes its seat. To update by hand, run
`… main.ts update` as `archivist`. The update remembers which sha it last restarted the
service onto (`served-sha` in the state dir, written only after an install succeeded),
so a checkout ahead of that, from a hand `git pull` or an install that failed after a
fast-forward, is installed again and restarted onto by the next `update`. With no
`served-sha` yet (the first run after an upgrade) the checkout is installed and the
service restarted once, since what it runs is unknown. One update runs at a time
(`update.lock` in the state dir): a hand `update` while the update unit works is refused,
and the unit exits quietly when a hand one holds the lock; the running one repeats for a
request that arrived meanwhile. A request landing in the instants after that last check
is picked up by the next register's check (at most 30 minutes) or announce. A change to the units themselves lands only when
root re-runs `install --system`; `update` prints a warning, and the update unit's journal
carries it, when the installed units differ from what the checkout would write.

An update may migrate `archive.sqlite` when the service next starts, in one transaction:
a failed migration leaves the file as it was. Migrations go one way only, because an
older build refuses a file at a newer schema, so pinning an older checkout is no way
back. An archivist that cannot start (a migration that keeps failing) restarts in a loop
and never takes its seat, so it never hears the next announce: once a fix is pushed, run
`… main.ts update` as `archivist` on the machine.

**Moving the seat** to another machine is manual. The TPM blob is machine-bound and the seat
is one id:

1. On the old machine: `systemctl disable --now seance-archivist seance-archivist-update.path`.
   A clean stop leaves no `-wal` or `-shm` beside the databases. If there are some,
   copy them too.
2. Set up the new machine as above, up to and including the config. Don't start the service
   yet.
3. Copy `archive.sqlite`, `metrics.sqlite` and `usage.sqlite` from the old state dir into
   `~archivist/.local/state/seance-archivist/` on the new machine, owned by `archivist`, mode 600.
   Copy no `state.json`: the new machine mints its own identity, so the old machine's copy can
   never claim the seat again.
4. Seal the PSK on the new machine and run `install --system` there.
5. Read the new id with `status` and put it on `ARCHIVIST`, as above.
6. Forget the old id. Its relay entry is no machine, so the app offers no forget button
   for it. From the new machine's checkout, as `archivist`, once the old service is down:

   ```sh
   cd ~/seance && OLD_ID=<old device id> ~/.bun/bin/bun -e '
     import { deregisterMachine } from "./daemon/src/deregister.ts";
     import { loadArchivistConfig } from "./archivist/src/config.ts";
     const config = await loadArchivistConfig(`${process.env.HOME}/.config/seance-archivist/config.json`);
     console.log(await deregisterMachine(config, process.env.OLD_ID));'
   ```

   It prints `{ kind: "forgotten" }` (or `absent`). `connected` means the old
   archivist is still online.

7. On the old machine, `… main.ts uninstall --system` as root. Keep or delete its state dir.

**Reading it.** Open the files read-only, as `archivist` or root. The service keeps
writing while you read, and WAL lets both run at once:

```sh
sqlite3 -readonly ~archivist/.local/state/seance-archivist/archive.sqlite
```

`archive.sqlite` (times in Unix milliseconds):

- `tasks`: one row per finished task, upserted by store `version`. `state` is `done`,
  `failed`, `cancelled` or `superseded` (passed to a successor), plus `repo`, `title`,
  `created_at`, `device_id`, `machine` (name), `account` (the `account:<hex>` key, never
  the raw id), `pr_url`, `pr_state`, `done_by`, `failure` (a code), `first_archived_at`,
  `archived_at`. `record` is the whole task as JSON, minus the prompt, the attachments,
  anything derived from them and any raw account id (a successor's `succeeds.account`
  reads `-`).
- `accounts`: `key`, the display-only `alias`, `version`, `first_seen_at`, `updated_at`.
- `machines`: `device_id`, `name`, `platform`, `build`, `connected`, `in_registry`,
  `first_seen_at`, `updated_at`.
- `events`: `at`, `kind` (`first_seen`, `connected`, `gone`, `build_changed`,
  `term_changed`), `device_id`, `name`, `build`/`previous_build`, `term`/`previous_term`.
- `meta`: key/value bookkeeping.

`metrics.sqlite` (times in Unix seconds): `series` (`id`, `metric`, `labels` as JSON,
with `machine` the observing daemon's device id and, on quota metrics, `account` the
`account:<hex>` key), and one table per resolution of `(series, ts, value)`: `raw`
(30 s, kept 48 h), `m5` (5 min, kept a year) and `h1` (hourly, kept for good). `m5` and
`h1` also carry `pulled`, set on a row the archivist pulled from a daemon rather than
rolled up from its own samples, and `pull_marks` (`machine`, `step`, `series`, `ts`) is
the newest point pulled per machine, tier and series. Metrics
are `cpu_pct`, `mem_pct`, `disk_pct`, `disk_free_mib`, `disk_read_kibs`,
`disk_write_kibs`, `sessions`, `quota_5h_pct`, `quota_7d_pct`, `quota_7d_model_pct`,
`quota_credits_pct` and `github_used_pct` (label `resource`: `core` or `graphql`).

`usage.sqlite` (times in Unix seconds) is every machine's token usage, as its daemon counted it
from transcripts. Read it through the view `usage_hourly`: one row per `machine` (device id), `h`
(the UTC hour's start), `ag` (`claude` or `codex`), `x` (the Claude Code config dir's id), `ac`
(the `account:<hex>` key, empty when unknown), `e` (harness: Claude Code's `entrypoint`, such as
`cli`, `claude-vscode`, `claude-desktop` or `sdk-ts`, or Codex's `originator`), `m` (model id) and
`p` (the repo's origin, or a bucket such as `(home)`), with `input`
(uncached), `output`, `cw5` and `cw1` (5-minute and 1-hour cache writes), `cr` (cache reads),
`req` (responses) and `ses` (sessions, each counted once in its first hour). The tables under
it, `usage` and `usage_epochs`, keep each daemon store's rows apart; summing them directly
counts an hour twice for a machine whose daemon store was replaced.

```sql
-- Finished tasks per repo and outcome, last 30 days
SELECT repo, state, count(*) FROM tasks
WHERE created_at > (unixepoch() - 30 * 86400) * 1000
GROUP BY repo, state ORDER BY count(*) DESC;

-- Failures by code and machine
SELECT failure, machine, count(*) FROM tasks WHERE state = 'failed' GROUP BY 1, 2 ORDER BY 3 DESC;

-- A machine's last day of comings and goings
SELECT datetime(at / 1000, 'unixepoch') AS at, kind, name, build FROM events
WHERE device_id = '<device id>' AND at > (unixepoch() - 86400) * 1000 ORDER BY at;

-- Hourly CPU per machine for the last week, with machine names
ATTACH 'file:/home/archivist/.local/state/seance-archivist/metrics.sqlite?mode=ro' AS m;
SELECT ma.name, datetime(h.ts, 'unixepoch') AS hour, round(h.value, 1) AS cpu
FROM m.h1 h JOIN m.series s ON s.id = h.series
JOIN machines ma ON ma.device_id = json_extract(s.labels, '$.machine')
WHERE s.metric = 'cpu_pct' AND h.ts > unixepoch() - 7 * 86400 ORDER BY ma.name, h.ts;

-- Tokens per day (UTC) and model over the last 30 days, every machine
ATTACH 'file:/home/archivist/.local/state/seance-archivist/usage.sqlite?mode=ro' AS u;
SELECT date(h, 'unixepoch') AS day, m, sum(input + output + cw5 + cw1 + cr) AS tokens, sum(ses) AS sessions
FROM u.usage_hourly WHERE h > unixepoch() - 30 * 86400 GROUP BY 1, 2 ORDER BY 1, 3 DESC;
```

The `file:` URI's `?mode=ro` keeps the attached file read-only on its own, whatever
the connection it is attached to was opened with. Run the queries as `archivist` or
root; the archivist's user is the files' only reader.

### 10. Optional: an adapter for a tool

An adapter is a program, in a repository of its own, that bridges this machine's
sessions and an outside tool (a chat, a hosted workspace, a notifier): the tool sees
the sessions and their tasks, and can put notes and questions into them. Séance never
names a tool; the adapter is the one piece that knows both (DESIGN.md "Adapters" is the
record). Each machine runs its own, set up on its own:

```bash
git clone <adapter repo> ~/src/seance-<tool>   # anywhere you keep code
(cd ~/src/seance-<tool> && bun install)         # plus the tool's own login or key, as its README says
seance adapter add ~/src/seance-<tool>          # reads its seance-adapter.json, writes adapters.<name> in config.json
seance adapter status                           # a running daemon reloads config.json and starts it; shows protocol, counts, last exit
```

**An adapter runs as you, with everything you can reach.** Séance cannot contain it: it
can read `state.json`, your keychain where it is unlocked and every worktree, and drive
tmux. Installing one trusts its code as much as an MCP server or a Claude Code plugin
you install. What séance bounds is what it grants: the adapter sees no prompt,
attachment, session-to-session message, account id or key; it can deliver only through
the `inbox` mod, within its `kinds` and rate limits; and nothing it sends is logged. It
also means:

- **The tool becomes a source of prompt text for every session on the machine.**
  Anyone who can write into the tool can put a note or a question in a session. A
  request (act on this) is off unless you add it: `--kinds note,question,request`.
  `--repo <name>` (repeatable) limits which sessions and tasks it sees and reaches.
- **What the adapter sees goes to the tool's server**: titles, repos, branches, PR
  URLs, states, and the text of messages sessions send it. Prompts never do.
- **A session that messages the adapter subscribes to it**, and the tool can reach that
  conversation until the session leaves (`send_message` with `leave`), 30 days pass
  without it running, or the adapter is added again or removed.

`add` records the checkout's commit, and `seance doctor` warns when the checkout has
moved since: a pulled update is new code running at the next start, so review it and run
`add` again. A self-update never pulls or rebuilds an adapter. `seance adapter restart
[<name>]` restarts a running one, and lifts one held after crashing five times in ten
minutes; `seance adapter remove <name>` takes it out of `config.json` (its own data
under `~/.local/state/seance/adapters/<name>` stays for you to delete). An adapter's
contract is a process, newline-delimited JSON on stdin and stdout, and the schema in
`shared/src/adapter-protocol.schema.json`; `daemon/test/bin/reference-adapter.ts` is the
template a new one starts from.

## Usage

### From the phone

Type what the session should do — or leave the prompt blank to start an empty one —
then pick where it runs. Three tiles open pickers: **Machine · Account**, **Model · Effort** and, across the
row below, **repository**. Machine · Account shows both lists side by side and stays open while you pick (a
machine the picked account isn't signed in on resets the account to Auto); **Done** closes it. Model · Effort
lists each model (Claude: Fable / Opus / Sonnet / Haiku; Codex) with a cell per effort (Low through Extra): tap a
cell for both, or the name to keep the effort. The rest —
**Autonomy**, **After**, **Not before**, **Repeat**, **Requires** and **Ref** — sit behind **More options**, the
full-width button under the tiles; each one set away from its default shows as a chip under the prompt card
("Autonomy: Auto"), which opens its picker and, where one act resets it, carries a ×, and the button counts them.
**Fresh worktree** is the switch under the repository list (on by default, and the
tile shows a `worktree` tag while it is; off runs the session in the repo as it stands). The form remembers
the choice per repository, so picking one again brings back what you last chose there. Then queue it — or, from the chevron beside **Queue**,
**Start now**, which queues it and asks the scheduler to place it at once, past its
session limit and a paused queue (shown only while the scheduler's leader supports it; a paused
account still holds it). **Not before** holds the task back until a time: in 1 or 2 hours,
tonight (21:00), tomorrow morning (08:00) or a picked date-time. The Queue shows it as waiting
until that time, and Start now is not offered beside it (it skips the wait from the Queue's card).
**Repeat** queues the next run each time one finishes: every N hours, every N
days, daily or weekdays, weekly on some days, monthly on a day or an nth weekday, or cron or RRULE
text, in this device's zone, with the next three runs shown. Every N hours runs first at once; the
others first at their first time (from Not before, if set). Cancelling any run ends the series; a
run's menu has **Stop repeating**, which lets that run finish and queues none after it. A repeat
can't carry files and isn't kept on the phone while offline (shown only while the scheduler's
leader supports it).

A running task's card menu has **Pass to successor**: it pushes the task's branch, ends its
session and queues a new task that picks the work up (two taps; shown only while the scheduler's
leader and the task's machine support it). A task with an open pull request in another repo, one a session in a
hub repo opened in a sibling clone, has that branch pushed too, from its own clean clone, and its successor runs only
on a machine with clones of both. `seance pass` and MCP `pass_task` do the same. An `auto` task whose account runs out of usage is passed automatically; any other task gets a notification whose tap opens its card.

**Attach** files to the task from the prompt card — the **ATTACH** picker, a pasted
screenshot, or a drop on desktop — or share them into Séance from Android's share sheet
(the app installed from Chrome only; after an update, Chrome picks the share target up
when it next refreshes the app, or on reinstall). Up to 10 files, 30 MB each and 100 MB in all, sent as
they are, never recompressed. Each is sealed under the PSK on the phone before it goes
to the relay's bucket, and the machine the task lands on fetches them and hands the
session their paths. With files attached the prompt takes at most 6,144 characters.
Offered only while the scheduler's leader supports it; a failed upload queues nothing,
and queuing again sends only the files that didn't make it.

Every spawn from the phone is a queued task: the app never starts a session on a machine
itself. The verdict names the task and follows it until it is running, then you continue
the session in the Claude app like any other. The header counts sessions across every
machine (`2 online · 1 asleep · 3 sessions`), and the footer says who places the task —
the scheduler, or the machine you pinned.

Lost the relay? Queue still works once the app has connected since it opened: the button
reads **Queue when connected**, and the task waits on the phone, listed above the tiles,
until the app reconnects (with the app open — nothing sends it in the background). One the
relay or the scheduler's leader then refuses stays there with the reason, to retry or
discard. Holding is for a dropped connection, not a long time offline: a task still held a
day after you queued it is dropped unsent, and the held card names it until you dismiss it.

A machine you have retired keeps its place in the picker with a stale last-seen —
the relay never expires an entry. The bin on an offline row deletes it there, so it
disappears on every device you use the app from, and returns only if that machine's
daemon connects again. `seance uninstall` deletes it for you on the way out; under
`--system` it can't (as root it would read the wrong user's config) and says so.

There is no title field: the daemon names the tmux window after the prompt.

Each machine's repo list comes from its daemon's last scan. **↻** beside the repository
picker's filter asks every connected machine to rescan at once (offline machines can't
answer it, and one rescan runs at a time); the picker names any machine that failed, and
that machine's row in the Machine · Account picker says it couldn't rescan.

The **Machine** and **Account** lists each start on **Auto**, which lets the scheduler
choose; picking a machine or an account pins the task to it. With both on Auto, the tile names where the task
would start now, once the placement preview has answered. The repository picker lists
repos by origin, across every machine that has a clone (narrowed to the picked machine and
account), and with both pickers on Auto a placement preview says where it would start and
why each other machine lost: in the Queue button's menu, above **Start now**, or under the
tiles where the scheduler offers no Start now. Starred repos come first in every device's
repository picker: long-press a row (or right-click it; on a desktop, the star on the hovered
row) and pick **Star**. Shown once the relay supports it. **Queue** (or **Queue on <machine>**) puts the
task in the relay's queue, and the queued verdict
shows the decision behind it, and why it waits while it does. With no scheduler leading
(no machine on the relay's `SCHEDULER_LEADERS` is connected — step 4), or one that
can't be verified (its registry entry doesn't open with your key), the task still
queues and waits there until one does; only the placement preview needs a leader.
Queuing is greyed only when the app isn't connected to the relay. A pinned task waits for
its machine or account when it is offline or over a limit, and says why; one still waiting
after 30 days fails, so a machine back later never runs a month-old prompt. Pinning an
account needs a leader that supports it, and says so otherwise. The **Work screen** (a column on
desktop, a drawer from the left on a phone, shown and hidden by the toggle before the leftmost title; named Queue until 2026-11-24) shows everything queued: what needs you, what
is running or waiting, and what finished, and beside the tasks every live session that is not one (a hand-started
`claude`), placed by its live state, with **Close**. A draining machine's drain row names each such session and opens
its row there. Each card shows its likeliest next step and keeps
every action behind its ⋯ menu, **Cancel** and **Mark done** included (each takes a second
tap when it would close a running session); the footer has **Pause** / **Resume**, for the
whole queue; a hold on one account shows with its own **Resume**. The queue
runs free by default: nothing bounds how many sessions run at once but each account's quota. To
bound it, tap the header's count (**5 running**) and set a **Session limit**, one number for the
whole fleet; it is kept in the relay's store, so it survives a change of leader, and the header
then reads **5/8 running**. Empty the field to lift it; **Start now** still goes past it. (Shown
only while the scheduler's leader supports it; an older leader keeps its built-in 8 and 4 per
account.) To stop new work on one
account, flip **Open for work** off in its card's ⋯ menu on the Fleet screen (or
`seance close --account <alias|email|id>`): nothing new is placed on it on any machine, a
task pinned to it waits, and its running sessions keep going; flip it back on (or
`seance open --account …`) to reopen. `seance spawn --now` starts a session directly on a machine,
with or without a scheduler.

Upgrading into the queue: until the machine leading the scheduler runs a build with
it, tasks an updated app or `seance mcp` queues sit unrun, and an older app's
`auto` is refused by an updated leader. Update the leader-capable machines first.

**Fleet** (a column on desktop, in the header menu on a phone; named Machines until 2026-12-02) shows every machine
with its exclaves and accounts, current CPU and memory pressure, the newest quota
reading per account, the build its daemon runs, and history charts drawn from each
daemon's own store — an asleep machine's history waits until it wakes. Its header
names who leads the scheduler and under which term, or says no machine does; the
leader's card carries a **Scheduler** badge, or **Unverified** while its claim to lead
doesn't check out with your key. Each card lists the machine's sessions by name, and a
session's **Tags** fold out to show every tag on it by namespace, with who wrote it, its
scope and its age.

<p align="center">
  <img src="docs/images/machine-sheet.png" width="260"
       alt="The machine picker: two machines online with their repo counts, one offline with when it was last seen (the screenshot predates the paired Machine · Account sheet)">
  <img src="docs/images/verdict.png" width="260"
       alt="The success verdict: it's running on studio, naming the tmux window it created">
</p>

### From the machine

```sh
seance spawn seance -t "flaky test" -p "fix the flaky spawn test"
#   task 3f2a…: queued — the scheduler picks the machine; needs the relay, and a PSK this shell or its daemon holds
seance spawn --machine here seance -p "fix the flaky spawn test"
#   pinned to this machine: it waits for a slot here rather than going elsewhere
seance spawn --account work --not here seance -p "rerun the slow suite"
#   pinned to an account (alias, email or id) and kept off this machine
seance spawn --requires registry seance -p "publish the nightly build"
#   runs only where an exclave declares the trait registry (repeat --requires for more, up to four)
seance spawn --in 2h seance -p "run the slow suite"
#   not placed before 2 hours from now (--at 21:30 or --at 2026-11-18T21:30, local time unless it ends in Z or an offset, instead; one of the two; Start now skips the wait)
seance spawn --every 5h seance -p "triage new issues"
#   repeats: a run now, then the next 5 h after each finishes (also --every 3d, --daily 07:30 [--days mon-fri], --rrule 'FREQ=WEEKLY;BYDAY=MO', --cron '0 7 * * 1-5'); cancelling any run ends the series, three failures in a row end it; needs this shell to hold the PSK
seance spawn --autonomy steer seance -p "plan the queue rewrite"
#   starts in plan mode and waits for approval; auto decides reversible choices itself
seance spawn --agent codex seance -p "bump the lint config"
#   runs on a machine's Codex login, at its default model; Codex runs at any level (steer opens Codex's plan mode, left from Codex's terminal or phone), and needs a leader that runs Codex
seance spawn --now seance -t "flaky test" -p "fix the flaky spawn test"
#   spawned 'flaky test' (~/repos/seance/.claude/worktrees/flaky-test)
seance spawn --now seance --here   # run in the checkout as it stands, no worktree
seance spawn --start seance -p "fix the flaky spawn test"
#   queued, then started as soon as the scheduler admits it, past its session limit and a paused queue (the app's Start now)
seance start 3f2a…           # start a task already waiting in the queue now, past the session limit and a paused queue
seance continue 3f2a…        # resume a failed (e.g. OOM-killed), cancelled or blocked-awaiting-merge task's conversation in its worktree, as a new task (--prompt <text> to add a note)
seance pass 3f2a…            # push a running task's branch, close its session and hand the work to a new task (a successor) on a fresh account's budget
seance find https://claude.ai/code/cshk_…  # which task, or which live session on a connected machine, a claude.ai/code link (session_… or cshk_…), a conversation or task id, or a window's exact name names; acts on nothing
seance close [machine] [--drain] [--now] [--wait]  # stop the scheduler placing new work on a machine (default: this one). Soft by default where the machine and the scheduler support it: running tasks keep going until they finish (--wait blocks until they have, and a task idle at its prompt never finishes: once only idle or waiting ones are left it says so, once, and points to --drain). --drain (or a daemon or scheduler too old for the soft close) also drains it, on a fresh or an already-closed machine: its daemon asks each running session to commit and pass itself at its next pause, interrupting a turn still running after 5 minutes (--now, which implies --drain: at once; refused for a daemon that does not ask yet, `seance update` it); a leader that supports it passes what is left to other machines after 10 minutes unless it reopens (--wait blocks until it is empty, exit 2 when only work that can't move is left); otherwise running sessions finish where they are. Over the relay as app-role, so a keyless machine refuses: use the PWA
seance open [machine]        # reopen it
seance amend 3f2a… "also cover the Windows path"   # add to a waiting task's prompt (--replace to replace it; --title, --model, --effort; --title "" or --model/--effort default clears; --at, --in or --not-before none for the not-before time; --after <id>[:opened|merged|done] and --drop-after <id> change what it waits on, --replace-after sets the whole list; --repeat none stops a series after the current run, --every and the other repeat flags set a new schedule)
seance sessions              # running claude windows: id, window, repo, path
seance despawn %12           # end one by id: asks claude to exit, kills the pane after ~5s (--force: now)
seance reap --dry-run        # what clean-up would remove: worktrees, branches, dead windows, fetched attachments
seance status                # this machine: service, relay, repo count, running vs on-disk sha
seance doctor                # preflight config, binaries, roots, relay, service
seance adapter status        # this machine's adapters: running, protocol, counts, last exit (setup step 10)
seance help                  # every command
```

With `--now`, `<repo>` is a _name_, matched exactly against the cached scan set and never
joined as a path — so it is whatever `seance scan` calls the repo (a bare basename, or
`parent/base` when two collide); a queued spawn resolves a clone name or origin across the
fleet, as below. Bare words after it become the prompt, which makes
`-p` optional: `seance spawn seance fix the flaky test` works.

`seance continue` queues a new task like a spawn does, so the scheduler tracks it. Running
`claude --resume` by hand in the worktree works too, but séance does not see that session.

A spawn queues for the scheduler, as the app's and MCP's do: `<repo>` is a clone name or
origin from any machine in the fleet (a bare basename finds a `parent/base` clone), and the task waits in the relay's queue until a leader
places it. It needs the relay: it reads the PSK itself, or on a machine where only the daemon can
(below) asks the running daemon to enqueue for it. The app's queue shows where it lands.
`--now` is the direct path: it spawns on this machine right away, with no relay, key, leader or
daemon, for a fleet nobody leads, a keyless machine or debugging over SSH; it takes no pin flags.
`--autonomy <steer|checkpoint|auto>` sets how much the session decides on its own, queued or
`--now` (below, under MCP); `steer` is plan mode. `--auto`, the old no-op spelling of the
default, is gone.

Worktree mode, the default, puts the session in `.claude/worktrees/<slug>` on a
`worktree-<slug>` branch. The daemon fetches `origin/<default>` first (5s at most),
then Claude Code branches from it, so what your checkout is on, and whether it is
clean, changes nothing and is left untouched. If origin can't be reached the spawn
still goes ahead on the last-fetched `origin/<default>`, and its reply carries a note
saying so and how old that fetch is. (A machine whose
`settings.json` sets `worktree.baseRef` to `"head"` branches from its checkout
instead; that is claude's setting, not séance's.) `--here` skips the worktree and runs
in the checkout you already have, as it is — the daemon never pulls it, but when it is
on the default branch and behind origin, the reply notes by how many commits.

`despawn` closes the window only. A worktree session is told to keep its worktree on
the way out, so the work stays where it was; cleaning up worktrees and branches is
`reap`'s job.

`reap` cleans up after sessions across every repo the daemon scans. It removes a
linked worktree only when no tmux pane is inside it, nothing has touched it for
four days (`--min-age-days` to change; six hours for a merged one a session made in its scratchpad,
where any write in the tree or any process using it counts as a touch), and nothing in it would be lost: it is clean, and
its tip is merged (including squash-merged, checked locally), or already on its branch on
`origin`, or in the head of a merged GitHub PR from that branch (read with your own `gh`).
Its branch stays until merged, but a task whose worktree reap removed can no longer be
continued. It deletes merged branches, closes séance windows
that are dead or sitting on claude's "keep or remove this worktree?" prompt, and
reports what it left: dirty worktrees, branches and worktrees whose upstream is gone but
which hold unpushed commits, worktrees on a never-pushed branch, detached worktrees with
commits on no branch, worktrees it could not check (no network, `gh` failing, a dry run that
would need a fetch), a count of young worktrees on a branch whose upstream is still live, and live sessions with the id `despawn` takes. Where git runs
`core.fsmonitor=true` daemons (macOS), it also stops every one with no tmux pane in its
checkout and an hour unused, and any on a directory gone or no longer a repo, reporting
the memory freed; git starts a new one when a repo next needs it. It also removes a task's fetched
attachments once its worktree is gone, or once they are 30 days old and no session is
using them. And it ends leftover processes (dev servers, MCP servers, watchers) of sessions
that have ended, and orphaned ones left in a worktree it removed or one already gone; it
kills processes only, never anything on disk. The daemon does the same at every close it
makes, and every 10 minutes for sessions that ended by themselves (DESIGN.md, "Leftover
processes"). Every deleted branch
is in the audit log with its sha, so `git branch <name> <sha>` brings it back. It acts
by default; run `--dry-run` first.

`status` reports the machine you run it on — including the sha the daemon is running
versus the one on disk, which is how you spot a `git pull` that still needs a
`restart`. The cross-machine view is the app, or `list_machines` over MCP.

### From another Claude Code session

With `seance mcp install` done (step 6), a local Claude Code can list machines,
query running sessions, and spawn and end sessions on other machines through the relay:
`list_machines`, `get_sessions`, `spawn_session`, `despawn_session`, `get_queue`, `find_session` (which task, or which live session, a claude.ai/code link (`session_…` or `cshk_…`), a conversation or task id, or a window's exact name names), `cancel_task`, `start_task` (start a queued task now, past the session limit and a paused queue — the app's Start now; `spawn_session`'s `start` does the same for a new one), `continue_task` (resume the session of a task whose session ended, whatever ended it, or of a blocked awaiting-merge task, in its worktree, as a new task; a task still listed running only once its machine lists no session for it), `set_machine_open` (close a machine to new scheduled work, or reopen it; the close is soft where the machine and the scheduler support it, leaving running tasks to finish, and `drain` also moves them off it, on a fresh or an already-closed machine; `now`, which implies `drain`, skips the 5-minute wait before its sessions are interrupted to pass themselves; `list_machines` shows when one was closed and, under a leader that passes its tasks on, whether it is draining and how that is going, or what still runs there), `set_account_open` (close an account to new scheduled work on every machine, or reopen it; its running sessions keep going), `pass_task` (push a running task's branch, close its session and queue a successor that picks it up — never for the calling session's own task, which passes itself with `pass_to_successor`), `amend_task` (change a waiting task's prompt, title, model, effort or not-before time — appending to the prompt by default), `queue_batch` (several tasks queued as one group, ordered only by the dependencies between them) and, for a session settling its own task, `report_task_done`, or handing its open PR to the scheduler and closing, `hand_off_task`, or passing its own task to a successor with its notes, `pass_to_successor`, or messaging another session's task (on this machine or, through the scheduler, another; a note, a question or a request; the receiver reads long ones with the inbox mod's `read_messages`), or answering a message by its id, which is how a session with no task is reached, `send_message`, or waiting on a GitHub PR or Actions run until a note wakes it, `watch_github` (on a whole repository too, with `declare_github_write` for its own writes; `unwatch_github` to stop), or, for a session meant to stay open, asking the custodian never to close it, `keep_session_open` (`keep: false` releases it). The server reads the daemon's own
config and speaks to the relay exactly like the phone does.

`spawn_session` always queues the task in the relay, as the app's **auto** does: it answers
at once with the task id and "queued", and `get_queue` lists
the scheduler's recent tasks with where each landed and why, and any pauses in force.
`repo` is a repo name from `list_machines` (or its origin, when the name means different
repos on different machines). `machine` is optional: a machine name or deviceId pins the task
there (`"auto"`, or leaving it out, pins nothing; it is the same as `pin.machine`, and giving
both is refused). `pin: { machine?, account? }` restricts where it may run — the
task waits for a slot there rather than going elsewhere — and `repo` is then the name as the
pinned machine (or the account's clones) list it; `account` is an alias, an email or an
accountId, and the answer names the account it resolved to. `avoid: [machine, …]` (at most 4)
keeps it off machines. An unknown or ambiguous machine or account, an account no machine reports
signed in, or a machine whose daemon reports no exclaves is refused; an account pin or `avoid`
also needs a scheduler leader on a build that routes on them. `autonomy` (`steer`, `checkpoint`,
the default, or `auto`) says how much the session decides on its own: `steer` is plan mode and
waits for approval, `auto` decides reversible choices itself and records them for review
(DESIGN.md, "Autonomy level"); `queue_batch` takes one for the whole batch, and a continuation
keeps its task's (a `steer` task's continues at `checkpoint`). `agent: "codex"` (on `spawn_session` and
each `queue_batch` member) runs the task on a machine's Codex login instead of Claude Code; a model
name never picks the agent. The Codex picker remembers Astra, Sol, Terra or Luna. On launch, Séance
asks the selected login for its newest advertised version of that family. MCP accepts the same family
names in lowercase (for example, `model: "astra"`) or an exact ID such as `gpt-6.2-astra` to pin a version.
It takes `max` effort only on an exact model ID that runs it, never on a family, and `max` or `steer` only under a leader on a build that runs them. At `steer` it opens in Codex's plan mode, which the owner leaves from Codex's own terminal or phone ("Yes, implement this plan", or Shift+Tab), not from Séance. It needs a scheduler leader on a build that runs Codex tasks (at `checkpoint`, one on a build that runs them there). `continue_task` resumes a Codex task's own thread, as Codex, on a leader and machine whose build continues Codex tasks. There is no separate `plan` input:
every tool refuses a key it does not know, naming it, rather than ignoring it. The queue is the relay's, so a task waiting for capacity
survives leadership moving — every relay deploy and daemon self-update — and so does one
queued while no scheduler leads: the next leader runs it.
On a machine where only the daemon can read the key (below), a spawn goes through the daemon.

On a Linux machine whose PSK is TPM-sealed and delivered only to the daemon's system unit,
the server can't read the key — so it asks the running daemon to make those requests
for it, over the same local socket, and the key never leaves the daemon. Every tool,
`spawn_session`, `get_queue`, `cancel_task`, `start_task`, `pass_task` and `amend_task` included, still works for every machine, with the same
registration; a server that started before the daemon was updated keeps the old "needs this machine's own
key" answer for spawns until its Claude session restarts. `seance doctor` says which
path MCP takes from your shell. Only such a daemon brokers: wherever the server can
read the key itself, the daemon runs no broker, so nothing gains fleet reach without
the key. See [docs/psk.md](docs/psk.md#mcp-on-a-credential-delivered-machine).

Naming _this_ machine in `get_sessions` or `despawn_session` skips the relay entirely: the request goes straight to the
local daemon over a unix socket in the state directory, so it costs no round trip and works with the relay down.
A spawn never takes it, since it is a queued task. It is the same daemon,
backend and audit trail either way — the log says `origin=local` instead of
`origin=relay`, and `seance status` and `doctor` report whether the socket is up.
If a remote machine shares this one's name, local wins; reach the remote one by its
`deviceId`.

Treat `spawn_session`, `despawn_session`, `set_machine_open` and `set_account_open` like the remotes they are: leave them
behind Claude Code's per-tool approval rather than allowlisting them.

## Updating

```sh
seance update    # daemon, on one machine, from any directory
```

`update` runs what a fleet announce runs, against the clone the live daemon serves
from: fetch, fast-forward its default branch, `bun install --frozen-lockfile`,
restart. It refuses a dirty, re-branched or diverged checkout exactly as the
self-update does, and exits non-zero saying which. When the checkout is already
current but the daemon still runs an older sha (a hand `git pull` with no restart),
it installs and restarts the daemon onto it.

Daemons self-propagate: the restarted daemon notices its version changed and
announces it over the relay, and every other machine fetches, fast-forwards
its default branch, runs `bun install --frozen-lockfile`, and restarts itself.
A machine that was asleep or offline catches up on its next reconnect. One
update is not transparent: the first daemon with a signed identity (October 2026) mints a key and a new `deviceId` for the machine, so the app lists the
old id as an offline stranger — forget it there; `seance status` shows the new
one. A machine whose id changes — that update, a reinstall, a lost `state.json` —
also drops off `SCHEDULER_LEADERS` until you put its new id there (step 4). A
checkout that is dirty, on another branch, or has local commits is skipped —
never forced — and reports why; `seance status` on that machine shows its version
and its last update outcome. The relay and the app deploy themselves from CI on a
push to `main` that touches them (`Deploy` in Actions also runs on demand, per
component), so deploying either by hand would race that.

The relay that brings in attachments (October 2026) binds the `seance-attachments` R2
bucket, so create the bucket and its lifecycle rule (step 2) **before** that deploy
lands, or CI's relay deploy fails until you do. The CI token (`CLOUDFLARE_API_TOKEN`)
must also be allowed to edit R2 (Cloudflare's _Edit Cloudflare Workers_ token template
includes Workers R2 Storage).

The relay that brought in the leader allowlist (October 2026) nominates nobody
until `SCHEDULER_LEADERS` is set, so put the secret (step 4) **before** that
deploy lands; set after, **Auto** still queues in between but no leader runs the
queue until the secret is set, and nothing else is affected.

The Raycast extension does not self-propagate: it is a built copy, so a machine
that has it needs `seance raycast install` re-run after the pull. `seance
doctor` flags one that is out of date.

Service definitions already on disk lag behind the code that writes them, and
machines installed before certain fixes need a one-time catch-up — both in
[docs/platform-notes.md](docs/platform-notes.md). `seance doctor` flags a machine
that still needs it.

## Docs

- [docs/psk.md](docs/psk.md) — where the pre-shared key lives on each platform, how to
  import it without it touching argv or shell history, and what the TPM path does and
  does not protect.
- [docs/platform-notes.md](docs/platform-notes.md) — WSL and Linux service specifics,
  plus the one-time catch-up for older installs.
- [docs/development.md](docs/development.md) — running the relay and app locally, and
  the test suite.

This is a personal project shared publicly rather than one looking for contributors:
issues and observations are welcome, but the roadmap is whatever I happen to need
next.

## License

[MIT](LICENSE)
