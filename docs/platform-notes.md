# Platform notes

The rough edges of running `seanced` as a service, by platform, plus a one-time
catch-up for machines installed before certain fixes.

## Linux

On a fresh headless machine the systemd user instance may not exist until linger is
enabled. If `seance install`'s preflight says so, run it once and re-run `install`:

```sh
sudo loginctl enable-linger <user>
```

### Sessions under the user manager

A tmux built with systemd support (Debian's is) moves each pane into a
`tmux-spawn-*.scope` under the user manager whenever its server can reach the user bus
(`XDG_RUNTIME_DIR`): always under a user unit, and under a system unit whenever a login
shell rather than the daemon started the server. `systemctl --user list-units
'tmux-spawn-*'` shows whether a machine does it. Those panes — and, under a user unit, the
daemon too — die with `user@<uid>.service`, and systemd runs the manager at
`oom_score_adj` 100, which outranks any process under about a tenth of memory. On a machine
at its memory limit, where each claude is a small slice of it, the manager is the OOM
killer's pick, and one kill ends every session (an LXC on 2026-10-23, WSL on 2026-12-02).
`seance doctor` warns while the running manager sits above 0. Take it out of line with a
drop-in; it applies from the manager's next start, so set the running one by hand rather
than restart it (that would end every session too):

```sh
sudo mkdir -p /etc/systemd/system/user@<uid>.service.d
printf '[Service]\nOOMScoreAdjust=0\n' | sudo tee /etc/systemd/system/user@<uid>.service.d/oom.conf
sudo systemctl daemon-reload
echo 0 | sudo tee /proc/$(systemctl show -p MainPID --value user@<uid>.service)/oom_score_adj
```

The daemon's user unit then needs nothing more: it carries `OOMScoreAdjust=0` itself
(2026-12-16), where the manager would start it at 100 and make it the kernel's pick over
every session process under a tenth of memory. Until the manager is at 0, systemd keeps
the 100 it cannot lower and starts the unit anyway. A unit written earlier gains the line
like any unit change: at the restart of the update after the one that ships it, or at once
with `seance install` then `seance restart` (install's `enable --now` leaves a running daemon
on its old definition). `cat /proc/$(systemctl --user show -p MainPID --value seanced)/oom_score_adj`
shows the running value.

### Out-of-memory kills

When a task session dies of SIGKILL (status 137), the daemon checks the kernel's `oom_kill`
count in `memory.events` for the cgroup the session's process lived in, sampled while it was
alive, and the PWA and `get_queue` then say "out of memory" or "not by the kernel's OOM killer"
instead of "possibly out of memory" (DESIGN.md, Daemon, "Exit status"). It needs cgroup v2 with
the memory controller, which a pure-v2 systemd machine has; no root. Where the sessions' cgroup is:
under a `--system` unit, the unit's own (`/system.slice/seanced.service`), shared by every
session and the daemon; under a user unit, `seanced.service` in the user manager's `app.slice`,
or a `tmux-spawn-*.scope` per pane with a systemd-built tmux. `cat /proc/<pane pid>/cgroup`
shows it (`tmux list-panes -a -F '#{pane_pid}'` for the pid). A hybrid v1/v2 host, or WSL
without systemd, has no count to read, and the wording stays "possibly".

Only the pane's own cgroup is read, so a per-pane `tmux-spawn-*.scope` (removed once its last
process exits, and so usually gone by the time the death is found) leaves the verdict unknown and
the wording "possibly". A confirmed "out of memory" also needs the sample within ten minutes
before the death and the check within ten minutes after, which the leader's two-minute sweep
keeps. The daemon builds no probe when its own `/proc/self/cgroup` path does not resolve to a
`memory.events` under `/sys/fs/cgroup` — a container in its own cgroup namespace without a
matching cgroup mount would otherwise read another cgroup's count. Verified on a 7.0 kernel; an
older kernel may count a global OOM kill differently.

### System unit with a delivered credential (systemd ≥ 256)

Where the PSK lives in a TPM-sealed blob and systemd is ≥ 256, the daemon must run as
a **system** unit so PID 1 can unseal and deliver the key (`LoadCredentialEncrypted=`
— why in docs/psk.md). `seance install --system` writes and enables it:

```sh
seance uninstall                                   # if a user unit is installed
sudo --preserve-env=PATH "$(command -v seance)" install --system
# or: sudo env PATH="$PATH" seance install --system
```

Both halves of that prefix are load-bearing. `"$(command -v seance)"` is the full path
because sudo looks the command up in `secure_path` whatever `--preserve-env` says, and
`secure_path` never holds `~/.local/bin`, so a bare `sudo seance …` dies with
`sudo: seance: command not found`. `--preserve-env=PATH` then controls the PATH the command
sees: everything the unit records is written out literally — a `User=` system unit
inherits nothing from your shell — and under a plain `sudo` that PATH is `secure_path`,
which holds no mise shim, no `~/.local/bin` and so neither bun (the `env bun` shebang
needs it too) nor claude. `install --system` refuses rather than write a unit that
starts and then fails every spawn. Where sudoers refuses `--preserve-env`, the
`sudo env PATH="$PATH" seance …` form gets the same result: sudo only has to find
`env`, which `secure_path` holds, and `env` then finds seance and bun on your PATH.

A preserved PATH can still arrive holding root's paths. When a version manager's shim
(mise, asdf) is first on it, the `env bun` shebang runs that shim as root, which resolves
root's bun and prepends root's own install dir before seanced reads PATH — a unit
recording it fails 203/EXEC, since the user can't reach `/root`. So the install keeps only
the PATH entries the unit's user can search, and resolves bun, git, tmux and claude from
what is left, checked by a probe run as that user (`setpriv`, supplementary groups
included) rather than by root's `access()`, which says yes to everything. Its result
names what it left out. Usually your own shim dir is still there and bun resolves to
the shim; where it isn't, the refusal names `--path`, which takes your dirs explicitly:
`--path "<dir holding your bun>:$PATH"`.

What it resolves for you, all from the target user (`SUDO_USER`, or `--user <name>`)
rather than from root: home and uid/gid via `getent`, the state dir
(`<home>/.local/state/seance`, or an absolute `--state-dir`, which is also written into
the unit as `SEANCE_STATE_DIR=` so the daemon resolves the same path) — chowned along
with every parent it has to create, or a fresh account is left a root-owned `~/.local`
it can never put a `~/.local/bin` in — the log file, pre-created and chowned because
systemd's `append:` opens it as root before dropping privileges, and the sealed blob, if
there is one. `%` is doubled in every value, since systemd expands `%` specifiers.

It refuses in four more cases, each naming its remedy: not root; a target user that is
absent or resolves to uid 0 — `root` by name, a second uid-0 account like `toor`, or a
gid of 0, since the daemon must never run as root; a `--state-dir` or `--path` the unit
cannot carry (relative, or holding a quote or newline), refused before anything is
created; and a user unit still installed for that user — two units means two daemons
against one state dir, one log and one relay identity, and the user one is what
`selfRestart` rewrites. `install` refuses the mirror case, and `doctor` warns when both
exist.

Three fields deliberately differ from the user unit, and `systemd.ts` now enforces them
rather than trusting a hand-written file. `User=` is added. `Restart=always` where the
user unit says `on-failure` is load-bearing, not taste: under a system unit the daemon
can neither rewrite `/etc/systemd/system` nor reach the system manager, so `selfRestart`
exits cleanly and leaves the relaunch to the supervisor's policy — under `on-failure` a
clean exit stays down and the first auto-update would take the machine offline for good.
And `WantedBy` is `multi-user.target`, the system-scope counterpart of `default.target`.

The sealed blob and the unit are installed independently, in either order.
`LoadCredentialEncrypted=` is only written for a blob that exists **and** decrypts as
root, because a credential systemd can't load fails the unit at start — worse than a
unit that comes up and reports no key. So installing before sealing is fine: it says so
in a note, and re-running `install --system` after the seal adds the line. `doctor`
warns if a blob is sitting there undelivered.

What the user-unit flow still does that this doesn't:

- The unit definition never self-rewrites — `selfRestart` under a system unit exits for
  `Restart=always` to relaunch it, and it cannot regenerate a root-owned file. So the
  "definitions lag the code" catch-up below is `sudo --preserve-env=PATH "$(command -v seance)" install --system` here, and
  `doctor` reports the drift by comparing the installed unit against what this checkout
  would write. That replaces the manual `ExecStart=` re-check this section used to ask
  for.
- Linger is irrelevant to the daemon — system units outlive sessions by nature — and
  `doctor` says so instead of probing user scope. The sessions it spawns can still
  depend on the user manager: see "Sessions under the user manager" above.

`seance restart` works without root here, so `seance update` (or `git pull && seance restart`) is the same
update as on a user unit. It can't ask the system manager to restart the unit, so it
reads the unit's `MainPID` (a read-only query anyone may make), SIGTERMs that process —
it runs as you — and waits for `Restart=always` to relaunch it, about five seconds
(`RestartSec`). Two cases still need `sudo systemctl restart seanced.service`, and it says
so: a unit that isn't running (no process to signal), and a daemon installed with
`--user` for a different account (the signal is refused). Like the self-update, it
can't apply a changed unit definition.

`doctor` and `seance status` both report the system unit correctly now: which scope owns
the daemon, whether it is active, the bun path resolved against the unit's _own_ recorded
PATH, and the key as delivered. `sudo --preserve-env=PATH "$(command -v seance)" uninstall --system` removes the unit,
leaving the sealed blob (a TPM blob can't be recreated from a backup) and the `seanced`
name on PATH, which belongs to a user whose PATH root can't see.

The scope is **detected, never persisted**: a recorded scope goes stale against a hand-edited
unit, which is the machine being served. The daemon reads it from `/proc/self/cgroup`, where
`selfRestart` needs it and no flag reaches (the unit files would answer "system" for a
user-manager daemon on a machine carrying both, and that exit under `on-failure` stays down);
the CLI reads it from the unit files and asks `is-active` which of the two is live rather than
trusting file order. Rejected: shelling out to `sudo` from the CLI (a password prompt through
`Bun.spawn`, whose tty `exec.ts` withholds, and a half-root command with no coherent recovery
point), which is why `--system` refuses unless euid 0 and resolves the target from `SUDO_USER`,
never root's own environment; dropping PATH entries under root's home by prefix (it misses every
other dir only root reaches and every group grant the user holds); and keeping the runbook as
printed instructions, which is what the docs already were.

### Pushing a task's branch (passing to a successor)

`seance pass` and the app's **Pass to successor** make the task's machine run `git push` of its
branch to `origin`. That push uses the operator's own git credentials (their git config and
credential helper or ssh agent, non-interactive: `GIT_TERMINAL_PROMPT=0`), the same ones the daemon
already uses to fetch; séance holds no extra credential. On a Linux service the unit must be able to
reach them (an ssh agent or a helper that works without a login session), or the pass is refused
`push_failed` and nothing ends. An SSH key held only in a login session's agent fails under launchd and systemd:
`sshBatchEnv` forces nothing for a daemon with no controlling terminal, so ssh has no terminal or askpass and the push
fails, bounded by its 45 s timeout and process-group kill. `GCM_INTERACTIVE=never` is set on Windows and WSL when the
environment leaves it unset. The push refuses a repo-local `remote.*.pushurl` and
`url.*.pushinsteadof`, as the fetch path does.

### The archivist's units

`seance-archivist install --system` (README, step 9) writes three system units, all
`User=` the archivist's own account:

- `seance-archivist.service` — `run`, the only one with `LoadCredentialEncrypted=`
  (docs/psk.md, "A second service: the archivist"), `Restart=always` with `RestartSec=5`,
  and `WantedBy=multi-user.target`, so it needs no linger. It logs to the journal
  (`journalctl -u seance-archivist`), not an `append:` file, so the log-owner trap below
  does not apply to it.
- `seance-archivist-update.path` — watches `~/.local/state/seance-archivist/update-requested`
  and starts the update unit when it changes.
- `seance-archivist-update.service` — a oneshot running `update --requested`: fetch,
  fast-forward, `bun install --frozen-lockfile`, restart. It loads no credential, and
  has no start limit (`StartLimitIntervalSec=0`): under the default one a crash loop
  would fail it, and then the path unit with it.

The split exists because the process that holds the key must never run anything. The
running archivist neither execs git nor restarts itself (DESIGN.md, Threat model, item 2).
When the fleet announces a new build, or when it takes its seat (at most every 30 minutes,
to catch an announce it slept through), it writes the request file, and systemd starts the
update unit. The update restarts the service the way `seanced`'s does under a system
unit: it SIGTERMs the service's `MainPID`, which it may as the same user, and
`Restart=always` brings it back on the new code.

One update runs at a time (`update.lock` in the state dir), so a hand `update` and this unit
never overlap. Neither process rewrites a unit file, since neither is root. A change to the units
themselves (a new directive, a moved checkout, another PATH) lands only when root re-runs
`install --system`, which rewrites all three and restarts the service if its definition
changed. `uninstall --system` stops and removes the three, leaving the state dir: both
databases, the identity and the sealed blob.

## WSL

`systemd=true` under `[boot]` in `/etc/wsl.conf` is a prerequisite, not a tweak:
`seance install` needs a systemd user instance. Flipping it takes a
`wsl.exe --shutdown`, which kills every session on the machine — so do it before anything
else.

`install` also registers a `SeanceWslPin` scheduled task via `schtasks.exe`. It starts
the distro at Windows logon and pins the VM so the idle timeout never takes the daemon
offline. If registration is denied, `install` prints the exact command to run from a
Windows shell instead.

The machine is offline while no Windows user is logged in — the same class of
limitation as a launchd agent, which is also per-login.

## The log file's owner, and why it can go wrong

`StandardOutput=append:` is opened by the manager before it drops to `User=`, so under a
**system** unit root creates the log and the daemon's own user is left unable to append
to it. That breaks half the audit trail without breaking the daemon: the daemon keeps
writing through its redirect, while `seance spawn` — a separate process with no
redirect — fails its append, prints one line to stderr and spawns anyway, unrecorded.

`install --system` pre-creates and chowns the log for exactly this reason, and the daemon
now re-checks it on every start: it creates the file 0600 if it is missing and tightens
the mode if it is loose, in place — never renaming or rotating, which would leave the
daemon's redirect writing to the old inode while the CLI appended to a new one. What an
unprivileged daemon cannot do is take back a file root owns, so there it warns instead,
and `seance doctor` fails the check naming the fix:

```sh
sudo chown <user> ~/.local/state/seance/seanced.log
sudo chmod 600 ~/.local/state/seance/seanced.log
```

The same shape applies to launchd on macOS — `StandardOutPath` is a redirect the manager
opens — but there the agent is per-login and the opener is already the user, so only the
mode is ever wrong.

`seanced.log`, `state.json`, `runtime.json` and `metrics.sqlite` (with its `-wal` and `-shm`)
are 0600, joining `config.json` and the sealed PSK blobs: the log records repo paths, device ids
and window titles verbatim, `state.json` lists every repo the machine scanned, and
`metrics.sqlite` is the machine's activity history. Machines installed earlier keep the old
0644 until each file is next written — the log on the next daemon start, `state.json` and
`runtime.json` on the next write of theirs; `metrics.sqlite` was 0600 from the start; nothing has to be re-run. The modes are set on the
files themselves rather than with a `UMask=` in the unit, because the daemon may have
cold-booted the tmux server as its child and a unit umask would follow into every file a
Claude session writes.

## Service definitions lag the code

An update restarts the daemon from new code, but the service definition already on
disk is not rewritten in step: launchd caches job definitions, so the plist changes
only when you run `seance install`, and systemd's unit is rewritten by the update's
own restart — one update cycle behind the code that generates it. A systemd **system**
unit is never rewritten at all, since the daemon lacks the privilege: `doctor` reports
the drift, and `sudo --preserve-env=PATH "$(command -v seance)" install --system` clears it — rewriting the file _and_
restarting the unit, since `enable --now` leaves an already-running one on its old
definition.

On macOS that includes the plist's `ExitTimeOut` (30 s, added 2026-11-11). A plist written
earlier sets none, so launchd's 5 s default SIGKILLs the daemon partway through its
15 s shutdown drain. `doctor` warns until `seance install` rewrites it. That reloads the
agent, so run it when no task launch is in flight.

## One-time catch-up for pre-2026-08-04 installs

Before that date the daemon recorded bun by resolved path rather than by PATH name, so
both the service definition and the Claude MCP entry named a specific bun build — one
a runtime upgrade can delete. Machines installed earlier still carry those paths. Run
this once per machine, and before the next `brew upgrade bun`:

```sh
bun daemon/src/main.ts mcp install    # re-record the MCP command
bun daemon/src/main.ts install        # rewrite the plist/unit and reload it
```

`seance doctor` flags a machine that still needs it. Once every machine you own is
clean, this section can go.
