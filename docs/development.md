# Development

## Running locally

Put `BEARER_TOKEN=...` in a gitignored `relay/.dev.vars` (see `.dev.vars.example`),
then `bun run dev` in `relay/` and in `pwa/`. Add `SCHEDULER_LEADERS=<deviceId>` there
too — your daemon's id, off `seance doctor` — or no daemon is nominated and `auto`
stays unavailable. Outside production builds the app
defaults to `ws://127.0.0.1:8787/app`, so no `VITE_RELAY_URL` is needed for local
work.

Attachments (designed in DESIGN.md, built from its task 3 on) need no Cloudflare account locally. `wrangler dev` serves the `ATTACHMENTS`
R2 binding from a local simulation under `relay/.wrangler/state/`, so the bucket and its
lifecycle rule exist only in production. Nothing expires locally: delete
`relay/.wrangler/state/` to start empty. The app's uploads go to
`http://127.0.0.1:8787/attachments/<id>`. The dev server sends no CSP: only a build
writes `_headers`, and a build's `connect-src` names the relay's `https:` origin beside
its `wss:` one (DESIGN.md, "Attachments").

## Commands

| Command                  | What it does                                                          |
| ------------------------ | --------------------------------------------------------------------- |
| `bun run test`           | the whole suite, sharded into concurrent processes                    |
| `bun run typecheck`      | root `tsc --noEmit` plus each workspace's own                         |
| `bun run lint`           | oxlint (`lint:fix` to apply)                                          |
| `bun run format:check`   | oxfmt (`format` to apply)                                             |
| `bun run perf`           | PWA idle/resume cost, opt-in (see below)                              |
| `bun run adapter-schema` | regenerates `shared/src/adapter-protocol.schema.json` from its record |

The daemon CLI runs straight from source: `bun daemon/src/main.ts <command>` (`help`
lists the commands). So does the archivist's: `bun archivist/src/main.ts <command>`.

Narrow the suite to one shard by naming a file: `bun run test daemon/test/spawn.test.ts`.
A `-`-prefixed argument goes to every bun shard as a flag (`--rerun-each=20 --randomize`,
value after `=`; see "Admitting a test"). The runner is `scripts/test.ts`, which also raises bun's 5s hook timeout — the suites
that boot workerd need the headroom.

## Measuring the PWA

`bun run perf [A|B|C|D|all] [--runs N] [--duration S] [--cpu X] [--daemons N]`
(defaults: all, 2 runs, 60s, 4x, 4 daemons) is a developer tool for before/after
battery and CPU comparisons. It is not a test: `bun run test` and CI never run it.
One scenario (or `all`) per invocation; `--runs` and `--daemons` take whole numbers,
`--daemons` 1 to 5. `e2e/perf.ts` boots the e2e stack (`startSuite` plus second daemons), runs
`vite build` and `vite preview` of `pwa/` against that relay, and drives headless
Chromium through `playwright-core` under CPU throttling. Each run gets a fresh browser
context, signs in through Setup, and measures one window:

- **A**: idle on home.
- **B**: the verdict screen of a task held by a paused queue, leader up.
- **C**: 5s hidden, then 5s visible: one fixed 10s window, `--duration` does not apply.
- **D**: a verdict with no leader at all. The leaders are restarted afterwards and
  anything still queued is cancelled, so later runs start clean.

The build goes into `pwa/dist`, pinned to a throwaway relay, so the script refuses to
start while that directory exists. It moves the output into its own temp directory
right after the build and serves it from there, so `pwa/dist` is occupied only for the
build; the script removes it only if it made it. Chromium is a one-time
`bun x playwright-core install --only-shell chromium`, run from the repo root (elsewhere
`bun x` may fetch a different playwright-core than the one the harness drives; a no-op
once cached); set `PERF_CHROMIUM` to use another executable. Ctrl-C tears everything
down (a second one exits at once); a signal in the first moments of the relay's boot is
honoured once it is up.

Results go to stdout and logs go to stderr. A JSON block between `JSON_BEGIN` and
`JSON_END` holds every field, and a table follows it. The table's columns:

- `durationMs`: the measured window.
- `taskPct`: main-thread task time as a share of the window. `taskDurationS`,
  `scriptDurationS`, `layoutCount`, `recalcStyleCount` and `threadTimeS` come from CDP
  `Performance.getMetrics` deltas; a metric the browser did not report reads `-`
  (`null` in the JSON), never 0.
- `drawFrames` and `drawFramesPerSec`: compositor frames from the trace; `swaps`:
  `DrawAndSwap` events. `traceDataLoss` is `true` when the trace dropped events, and
  those counts then undercount.
- `ws*`: WebSocket frames and bytes over the whole window (C's hidden and visible
  halves are split out under its `phases` line); `wsCreated` counts sockets opened.
- `lsSetItem`: localStorage writes.

If restoring the leaders after D fails, later runs are skipped and the report says so
under `stopped`.

Read the numbers as comparisons, not absolutes. Run before and after a change on the
same machine:

- Headless Chromium renders in software, so frame and swap counts say how often the
  page paints, not what that costs a GPU.
- The CPU throttle scales timings off whatever machine runs it.
- C fakes a tab switch by overriding `document.visibilityState` and dispatching
  `visibilitychange`. It is not a mobile OS freezing or suspending the page.

## Deploying

`bun run deploy` in `relay/` and in `pwa/`; the pwa build fails without `VITE_RELAY_URL`
by design (it pins the CSP to your relay — see the README's setup walkthrough).

Wrangler is a per-workspace devDependency, not on PATH and not hoisted to the root —
bare `wrangler` and `bun run wrangler` from the repo root both fail; run
`bun run wrangler <cmd>` from inside `relay/` or `pwa/`. Auth is global
(`~/Library/Preferences/.wrangler` on macOS), so logging in from either workspace
answers for both; `bun run wrangler whoami` says where you stand.

Both also deploy from CI through one workflow, `.github/workflows/deploy.yml`, taking
the component as an input: manually via workflow_dispatch (from `main` only), and
automatically from a push to `main` whose changes touch the component's directory
(minus its `test/`), `shared/`, the root manifest, the lockfile or `deploy.yml` — CI's
`deploy-relay` and `deploy-pwa` jobs call it once checks and the test matrix pass, the
pwa after the relay so a wire change never reaches clients first. Which paths count is
decided by CI's `detect-changes` job, one `scripts/paths-changed.sh <name> <base>
<head> <path>...` call per component: the name becomes the job output a deploy gate
reads. The base is the last green CI run on `main`, not the push's parent, so a run
that failed or was replaced while pending leaves its changes for the next one. They
need the repo secret `CLOUDFLARE_API_TOKEN` plus the `CLOUDFLARE_ACCOUNT_ID`
repository variable; the pwa also needs the `VITE_RELAY_URL` variable. The relay's
`BEARER_TOKEN` secret is not CI's business — it stays a one-time `wrangler secret put`,
and a deploy leaves it in place.

`SCHEDULER_LEADERS` is the relay's other secret, for the same reason rather than
secrecy: the device ids the relay may nominate as scheduler leader, comma-separated.
A var in `wrangler.jsonc` would sit in git and be rewritten by every CI deploy; a
secret is neither. Unset or empty, nobody is nominated (fail closed — DESIGN.md,
"Leadership"); an entry outside the deviceId bounds is logged and ignored. A machine's
id is the `deviceId` line `seance doctor` prints under `state`. `bun run wrangler
secret put SCHEDULER_LEADERS` from `relay/` replaces the whole list and rolls a new
version, so every socket drops and re-registers. Set it before deploying a relay that
first reads it (October 2026): until it is set, no daemon leads, so `auto` only queues.
`ARCHIVIST` is a third, optional secret of the same kind: the one device id that may
register as the archivist (DESIGN.md, "Archivist"). One id, never a list; unset, blank or
anything else honours nobody, and a register claiming the role from another id is
closed `register role-refused` (DESIGN.md, "Leadership"). Nothing gates Durable Object migrations: a change to
`migrations` in `relay/wrangler.jsonc` is applied by the next deploy, so review one as
a production change. One that resets a class's storage (a dropped or renamed class,
`deleted_classes`, or deploying to a fresh worker or account) restarts every `account:`
key's version at 1, which reopens alias rollback unless the PSK changes too: rotate it
(or bump `ACCOUNT_KEY_HKDF_INFO`) with such a reset (DESIGN.md, "Account records").

## How the tests are layered

- **daemon** — a throwaway in-process relay, a private tmux server
  (`SEANCE_TMUX_SOCKET`), and a stub claude binary (`SEANCE_CLAUDE_BIN`). Needs real
  `tmux` and `git` on PATH. Codex is never needed: `scripts/test.ts` points
  `SEANCE_CODEX_BIN` at a path that does not exist, so no shard reaches a developer's
  own `codex`, and the Codex suites run `makeCodexStub` (`daemon/test/codex-stub.ts`). Suites (and e2e) get their server from `usePrivateTmux` in
  `daemon/test/fixtures.ts`, never by setting the env var by hand: tmux never unlinks
  its socket, so the helper puts it by path in the per-run directory `scripts/test.ts`
  creates (`SEANCE_TEST_RUN_DIR`). When the run ends — normally, on a shard crash, or
  on SIGINT/SIGTERM to the runner — the runner kills any server still behind a socket
  there and removes the directory, so a suite that never reached its teardown leaks
  nothing either. A ^C at a terminal reaches only the shard reading the tty (the pty
  wrapper puts it in raw mode); the rest finish and the sweep runs as usual.
  The runner also sets `SEANCE_GH_BIN` to a path that never exists, so a leader under test
  never runs the developer's authenticated `gh` against real GitHub; the PR-status suites pass
  their `makeGhStub` explicitly.
  The relay double (`daemon/test/harness.ts`) also carries a store double — term fence,
  tombstones, `store-changed` — for the leader's queue-store adapter and its term tests.
  For attachments it also serves `GET /attachments/<id>` from objects a test puts in
  directly. It is a double like the rest: the routes' real rules live in
  `relay/src/attachments.ts`, and e2e is where the two meet.
  Three fixtures stand in for what lies outside a machine, importable from daemon suites and e2e alike (no e2e file uses them yet):
  `makeSecurityShim` (`daemon/test/security-shim.ts`) puts a `security` first on PATH that
  serves keychain items from files, so a keychain read needs no keychain (the daemon calls
  it only on macOS; Raycast runs `/usr/bin/security` by absolute path, so its tests inject
  the read instead); `GitFixture.pushBranch` commits on a feature branch and pushes it to
  the fixture's origin, as a session finishing its work would; and `startPushEndpoint`
  (`daemon/test/push-endpoint.ts`) is a Web Push service on 127.0.0.1 that records each
  push and answers a chosen status, or holds the answer. Each has a self-test beside it. The
  leader's tests reach the stub through `createLeader`'s `httpFetch` option (the 6th parameter of
  `leaderOver` in `daemon/test/leader.test.ts`), which rewrites the subscription's allowlisted
  host to the stub's `endpoint(id)`: the sender's allowlist re-check still runs on the stored
  endpoint, and only the transport is redirected.
- **relay** and **pwa** — the real Worker and Durable Object under workerd via
  Miniflare, reading bindings from `wrangler.jsonc`, so config drift there fails tests
  by design. The app's relay client is exercised against the shipped relay rather than
  a double. `SCHEDULER_LEADERS` is fixed at boot as a deploy fixes it, so a suite that
  needs a leader mints its ids (`newDeviceId`) before `startRelay({ leaders })`; left
  out, the binding is unset and nobody leads. `startRelay({ archivist })` sets `ARCHIVIST`
  the same way; left out, nobody holds the seat. `startRelay({ tombstoneMs })` sets
  `STORE_TOMBSTONE_MS` for a suite that must watch a tombstone expire, and
  `startRelay({ schedulerReplyWindowMs })` sets `SCHEDULER_REPLY_WINDOW_MS` for one that must watch a
  scheduler reply credit lapse. Once the relay binds it, the `ATTACHMENTS` R2 bucket comes from `r2_buckets` in
  `wrangler.jsonc` as Miniflare's `r2Buckets`, in memory and empty at each boot. Never
  hand-roll a binding: drift from the config is what the harness exists to catch. The
  upload allowance's byte windows are unit-tested on `relay/src/allowance.ts` with an
  injected clock, since filling 1 GB under workerd is no test. Its upload count is
  reachable (301 empty uploads), so the relay suite proves the `429` end to end.
  `startRelay({ captureLogs })` collects the worker's
  console lines for `logs()`, which is how the relay and store suites prove ciphertext
  never reaches a log line; `relay/test/layering.test.ts` is the structural half of
  "the relay is blind" (DESIGN.md, _Security model_). A new suite file in
  the relay shard, which shares one process with `relay.test.ts`, settles 500 ms before
  booting and after disposing (as `store.test.ts` does), because workerd booted soon after
  a dispose breaks its stdio.
- **e2e** — all three real components at once: the daemon from `daemon/src`, the
  Worker + Durable Object under workerd, and the app's relay client and store. It runs
  the user flows end to end — machine discovery, the daemon's spawn op and its
  failures, PWA tasks (auto and pinned), rescan, daemon restart — and is what catches drift
  between the doubles and the real thing. One file per area (`app`, `mcp`, `leader`,
  `auto`, `authoring`), each booting the same stack of its own through `startSuite` in `e2e/suite.ts`,
  so a new area is a new file and never an edit to another's setup. The files share one
  process, so `startSuite` settles 500 ms around the relay's boot and dispose, as the inline
  sleeps in `relay.test.ts` and `store.test.ts` do; keep that shard off `--parallel`, which would rebuild the worker bundle per
  file. The fleet-broker and two-machine status flows
  need a second machine, so `stack.startSecondDaemon` boots a second real daemon as a
  subprocess (`e2e/remote-daemon.ts`): `stateDir()` comes from the environment, and two
  daemons in one process would share a deviceId and an op socket. Every daemon gets a
  fixture home (`home` in its run opts), so its exclaves and account are the test's, never
  the developer's `~/.exclaves` and `~/.claude.json`. The suite's own daemon starts with a
  credential-sourced `resolvedPsk`, since only such a daemon brokers. Every e2e daemon's
  `httpFetch` is `pushGuardFetch` (`e2e/push-guard.ts`): a request to an allowlisted push
  host is refused, and `stack.pushAttempts()` lists the hosts the suite's daemon tried, so a
  suite that subscribes a browser never POSTs to a real push service. Daemons mint
  their ids at first start, after the relay has booted, so `startStack` mints the
  suite daemon's — and each second daemon named in `secondLeaders` — through the
  daemon's own `loadOrInitState` first and lists them; the daemon then loads that
  state as its own. The leader leads on the real relay store: a test reads the queue with
  `stack.queue()` and puts a task where a previous term left it with `stack.seedTask`
  (written from the leader's own socket, so no `store-changed` — `restartDaemon` after it
  makes the next term take it over). A test waits for the suite's daemon to lead with
  `stack.waitForLead`, never a bare poll on `leader.term()`: the stack's relay keeps its
  console lines (`captureLogs`) rather than printing them, and that wait's timeout prints the
  daemon socket's state and the relay's last lines, the only record of why a register went
  unanswered. `startSecondDaemon({ env })` passes extra environment to the second daemon (its claude
  stub, and `SEANCE_E2E_SPAWN_WAIT_MS`, its spawn registration budget), and `beforeBoot` runs
  with its state dir before it boots (a pre-seeded launch ledger, say), so a test can hold a
  spawn mid-flight and still have the ledger prove what the next term needs.
  Attachments (`e2e/attachments.test.ts`) upload through the shared sealing helpers to
  the real relay's Miniflare R2, and the daemon fetches from it at `attachmentUrl` of its
  `ws://` config URL. Its refusal case is an id the bucket never held; a tampered object
  is the daemon suite's, against its double.
- **scheduler** — the library alone, over an in-memory `QueueStore` and the `Fleet`
  double in `scheduler/test/fixtures.ts`: every filter reason, score component and
  stickiness case as fixture decisions, the reserve/dispatch lifecycle on a fake clock,
  and the layering test. No tmux, git or workerd. The fixtures' statuses are stamped
  against a fixed clock, so a test that moves it past 90s calls `fleet.beat()` or every
  machine reads stale.
- **archivist** — one process, since its relay suite boots workerd and nothing else in it does.
  `run.test.ts` drives `startArchivist` against the daemon's relay double (a 4403 on demand
  through `refuseWith`), `relay.test.ts` against the real relay with `startRelay({ archivist })`,
  the seat's id minted first through the daemon's `loadOrInitState` as e2e mints its daemons'.
  Each test hands in its own config, state dir and credential file (`credentialPath`), never
  `$CREDENTIALS_DIRECTORY`. `layering.test.ts` walks the import closure of `archivist/src`, so a
  new daemon import that reaches a forbidden module fails there.
- **raycast** — the fastest shard: pure form/cache logic, plus drift guards that
  import the daemon's and the PWA's implementations alongside the extension's and
  assert they agree. No React harness — the relay client underneath is already
  covered by `shared/` and e2e. Running under Bun rather than under Raycast is
  what makes those cross-imports possible, and is why nothing in
  `raycast/src/lib/` may import `@raycast/api`.
- **scripts** — the repo's own tooling. Today that is `paths-changed.sh`, driven
  against throwaway git repos in a tmpdir, since its undiffable-base fallbacks are
  what stand between a skipped deploy and a deploy that reports success having
  shipped nothing.

- **claude-mods** — one shard per mod under `claude-mods/` (`MOD_FOLDERS` in
  `scripts/test.ts`), since `claude plugin test <dir>` takes one folder per call. Run by
  it rather than bun: a mod's tests import `claude-code/testing`, which only Claude Code
  provides. The kit stands in for the engine (`mock.env`, a `process.run` hook in place
  of tmux), so nothing real is touched. Skipped, and named as skipped in the total,
  where `claude` isn't on PATH — CI included. `claude plugin validate <dir>` is the
  quick check of what the engine will load.

No Cloudflare account is needed anywhere and no real `claude` outside the
claude-mods shards; `tmux` and `git` are.

## Why the testing rules hold

CLAUDE.md's Testing section and `.claude/rules/testing.md` state each rule; this is the evidence behind it.

- **Sharding, not `--parallel`.** `--parallel` implies `--isolate`, which re-evaluates modules per file:
  neither `globalThis` nor `process.env` carries across files, so no in-process cache (the relay's
  memoized worker bundle, `bunNamed`'s copy) survives it. Inside the two daemon shards it is fine; there
  are two because a GitHub-runner run stopped dead past ~64 KiB of output, probably the non-blocking-stdout
  drop `flush` now works around rather than `--parallel` (`SHARDS` in `scripts/test.ts` says more).
- **workerd boots.** `startRelay`'s worker bundle is memoized because `Bun.build` runs once per process,
  and every caller must `dispose()`: `bun test` fires no exit hooks, so an undisposed instance leaves its
  workerd running past the test process. An older note said the opposite, that disposing mid-process
  hangs the next boot. That scar is real, but sharding routes around it: the relay, pwa, e2e and
  archivist boots sit in four separate processes. Put them back together — a bare `bun test` over the
  whole tree — and the rate-limit suite fails, because booting workerd within ~100 ms of a previous
  instance's dispose makes Bun's `child_process` fail to wire up the new one's stdio (`Failed to
  connect`, ENOENT).
- **Independent chains.** A _positive_ assertion read straight after a wait on an independent chain (one
  stub's `requests()` after another stub's answer was acted on; two sends of one `send`) rides on
  `pollUntil`'s 10 ms pace: the chains finish within a fraction of a millisecond in either order.
  `push-sender.test.ts`'s prune test waits on `waitForRequests` instead.
- **e2e tasks.** A file's tests share one account under the leader's per-account cap (4), so a task left
  running starves later tests, and a killed window frees its slot only at the 120 s sweep. The leader
  refuses a task it still holds `reserved` with `dispatching` — a reply, not a throw — including just
  after the store shows it `running`, since the leader takes the write's ack after the store has it;
  `cancelTask` asks again on that. `auto.test.ts` and `leader.test.ts` assert `takeLeakedTasks()` empty
  so the test that leaked fails, not a later one; the mark-done test waits on `client.queue()`.
- **First exec.** macOS scans every never-executed file on first exec, one at a time machine-wide, so
  concurrent shards queue behind each other's stubs. GitHub's macOS runners measurably skip the scan,
  which is how this stays green in CI while failing every local run. `scriptStub` is a link to one
  committed file; `bunNamed` is a copy made once per machine and bun build. Removing a hard link of the
  installed bun makes macOS's syspolicyd SIGKILL bun execs anywhere on the machine (`bunNamed` says how;
  `bun-links.test.ts` holds it). A stub written in `beforeEach` is a new file every test
  (`raycast-cli.test.ts` passes per-test paths in by env instead).
- **SIGINT stubs.** macOS `/bin/sh` is bash 3.2: a SIGINT landing while it waits on a foreground child is
  ignored outright when untrapped, and lost now and then when trapped (after the child is reaped, before
  the handler is restored), so the stub runs on to its SIGKILL. The redirect keeps the outliving `sleep`
  off pipes the caller drains to EOF.
- **`~/.tmux.conf`.** A private tmux server still loads the developer's own config — product code boots
  it, and only `-f` skips the file — so local runs get its default-shell, hooks and
  `automatic-rename-format` while CI gets none. A window's automatic name on macOS is whatever tmux
  caught mid-exec (`kernel_task`, `tmux`, `""`); `spawn.ts` names its windows with `-n`.
- **The pty race.** macOS's pty allocator fails an open now and then, at any call site (`respawn-pane`,
  then `new-window`, hit it on GitHub's macOS runners): `fork failed: Device not configured` (ENXIO) when
  the machine reaches a new high of ptys in use since boot while another process frees one, and
  `Unknown error: -6` when two opens collide. `tmuxOk` retries exactly those (`PTY_RACE` names the kernel
  code), or a test retries until it lands as `machine-tag.test.ts`'s restart does. Only a freshly booted
  Mac shows the ENXIO race, since the kernel's pty table never shrinks: reproduce it on a GitHub macOS
  runner beside a process churning ptys, not locally. `ClaudeStub.runInPane` opens no pty and kills
  nothing, where a respawn that hits the race has already killed the pane's process; it starts the
  process as the stub's child on the pane's own tty and untitles the pane, as the respawn did.
- **127.0.0.1.** Bun's default bind is the dual-stack `[::]`, and macOS lets another process's
  `SO_REUSEADDR` bind of `127.0.0.1` on the same port (a VS Code helper, a dev server) sit on top of it
  and take every `127.0.0.1` dial; the client then retries into the wrong server until its wait times
  out. `daemon/test/harness.test.ts` holds the relay double to it.
- **Portability.** tmux 3.4 mangles tabs in `-F` formats to `_` (see `sessions.ts`/`tmux.ts`); frames on
  a socket Bun dials into workerd die with close code 1002 unless `perMessageDeflate: false`.

## Admitting a test

A test enters a PR only after three checks. Run the first two on its whole file, not only the new test:
the file's other tests are what a new one leaks into.

1. **Reruns in random order.** `bun run test <file> --rerun-each=20 --randomize` (on failure, bun prints
   the seed; `--seed=<n>` replays that order). `scripts/test.ts` hands every `-`-prefixed argument to
   each bun shard, so give a flag's value after `=`: a separate word reads as a path filter. Flags never
   reach the `claude-mods/` shards. This catches order dependence and state one test leaves for the next.
   A suite's own `beforeAll` must survive it: `usePrivateTmux` names a fresh socket per call for that
   reason.
2. **The same under CPU load.** Busy every core for the length of a run:

   ```bash
   pids=()
   for i in $(seq "$(getconf _NPROCESSORS_ONLN)"); do (while :; do :; done) & pids+=($!); done
   trap 'kill "${pids[@]}" 2>/dev/null' EXIT
   bun run test <file> --rerun-each=20
   ```

   Track the PIDs explicitly: in zsh `$(jobs -p)` runs in a subshell with no jobs, so a
   `kill $(jobs -p)` trap kills nothing and the loops outlive the shell.

3. **No real-time window the test does not drive.** List every timer the code under test arms while the
   test is waiting on it: a grace, a debounce, a timeout, an interval. Each must be driven by the test (an
   injected `now`, a hold at the boundary as in "Reproducing a flaky test" below), or be longer than the
   test's own timeout, so the test times out before it could lose the race, or the assertion must not
   depend on which side of it the test lands. A window sized "large enough" for a slow machine, but
   inside the test's timeout, is a flake on a slower one.

The third check is the one that matters most. On 2026-11-23 `messages.test.ts`'s "held within the
grace, its fate is told" failed on the macOS runner: it armed a 50 ms grace, then bound a listener whose
tmux and process reads can take longer. Locally it passed 10 randomized reruns of its file and 50 runs
under full CPU load. Only reading for the window finds it. #583 fixed it the second way: the listener
half now runs under a 60 s grace, past the runner's 15 s test timeout, and the 50 ms one drives only the expiry
half, which the test waits on with `pollUntil`.

## Reproducing a flaky test

A flake is fixed once it fails on demand and then passes the same way, not once
it goes green on a rerun. The daemon and e2e suites reach their external
processes through seams that can force the timing a flake needs, with no
product code touched:

- **A slow tmux.** Every call runs `tmux` by bare name through PATH, so a script
  named `tmux` placed first on PATH can delay one command and then `exec` the real
  binary (its absolute path, from `command -v tmux` before the shim goes in):

  ```bash
  #!/bin/bash
  for a in "$@"; do [ "$a" = list-panes ] && sleep 0.4 && break; done
  exec /opt/homebrew/bin/tmux "$@"
  ```

  `PATH="<shim dir>:$PATH" bun run test daemon/test/relay.test.ts` made the
  status test's stale-stamp race fail every run (#83).

- **A held git.** The same PATH trick for `git`. A repo scan is file reads
  except for a clone with no `origin/HEAD` on disk, which costs one
  `git symbolic-ref` — so a `.git` dir with nothing in it, under an extra repo
  root, gives a scan a call to park. `holdGitInSlowrepo` in
  `daemon/test/relay.test.ts` holds the boot rescan there until the test
  releases it, which made two overlapping rescans drop a new clone every run.

- **A tmux setting.** The private servers read the developer's config, and tmux
  loads `$XDG_CONFIG_HOME/tmux/tmux.conf` after `~/.tmux.conf`, so a file there
  overrides it for every server a run boots. `set -g automatic-rename-format ''`
  pinned every unnamed window's name to `""` (#83).

- **A deep scan queue.** macOS scans each never-executed file on its first exec,
  one at a time machine-wide, which a full run's shards queue behind each other
  (.claude/rules/testing.md). `bun scripts/scan-flood.ts [workers]` keeps that queue
  deep, so one suite run beside it meets the full run's wait every time: under
  16 workers, `auth-health.test.ts`'s nine scripts written in `beforeAll` timed
  the hook out 10/10. It slows only first execs of new files, never a re-exec or
  a link, so it reproduces this and nothing else.

- **A slow claude.** Panes inherit the environment of the tmux server, which the
  suite boots, so a temporary env-gated `Bun.sleep` in `daemon/test/tui-stub.ts`
  (or a stub wrapper) delays one stub without slowing the rest.

Inject at these boundaries rather than inside `daemon/src`: a double of
internal code changes what you are trying to observe. CPU load widens every
window at once and none on demand, so it is a check on a fix, not a
reproduction.

## The Raycast extension

Install it as a bun workspace member — `bun install` from the repo root, never
npm: `"@seance/shared": "workspace:*"` is not a valid npm spec, and npm would
flatten the isolated linker tree that keeps the extension on `typescript@^5.9`
while the root is on TS 7. Adding the member puts no new packages in the root
`node_modules`.

`ray` is not on PATH and not hoisted; it lives at `raycast/node_modules/.bin/ray`.
Run it from inside `raycast/`, or via `bun run --filter seance-raycast <script>`.
Never `npx ray` — that fetches `@raycast/api` from the registry instead of using
the linked one.

| Command                             | What it does                                 |
| ----------------------------------- | -------------------------------------------- |
| `bun run build` (in `raycast/`)     | bundles **and typechecks** — the real gate   |
| `bun run dev` (in `raycast/`)       | imports into Raycast and watches             |
| `bun run typecheck` (in `raycast/`) | `src` on node types, then tests on bun types |

`seance raycast install` runs both of the first two in order — `ray build` for
the typecheck, then `ray develop` long enough to import — and is the command to
use rather than driving `ray` by hand; `seance raycast uninstall` reverses what
it can, and `seance doctor` reports whether the imported copy has gone stale.
`ray develop` by hand is still the right tool while iterating on the extension
itself: it watches, and `install` deliberately stops the watcher once the import
lands. Both go through `raycast/node_modules/.bin/ray`, so the "never `npx ray`"
rule holds for the CLI too.

The install path is macOS-only and needs the Raycast app, so CI never exercises
it for real. `daemon/test/raycast-cli.test.ts` drives the real CLI against a stub `ray` in
a temp `HOME`, with the app's presence probe stubbed too, so it runs everywhere and
never launches Raycast; `daemon/src/raycast.test.ts` covers the
parsing, path and staleness logic everywhere. Two seams exist for those tests:
`SEANCE_RAYCAST_DIR` points the CLI at a workspace other than this checkout's, and
`SEANCE_RAYCAST_ANY_PLATFORM=1` crosses the macOS-only gate so `uninstall`'s
guards — fs work against the temp `HOME`, no Raycast involved — are covered off
macOS too.

Two tsconfigs, for the same reason `pwa/` has two: `tsconfig.json` covers the
shipped extension on `@types/node` and is the one `ray build` drives;
`tsconfig.test.json` covers the colocated tests on bun types, because the drift
guards import the daemon's Bun-shaped modules. Neither loads `lib.dom` — doing so
withdraws the `CryptoKey` and `WebSocket` globals the type packages declare.
`@types/node` must stay on `^26` even though Raycast's runtime is Node 22: 22.x
declares `CryptoKey` only inside the `webcrypto` namespace, and the build fails
with five `TS2304`s.

`raycast/assets/icon.png` is the PWA's `public/icon-512.png` mark with a rounded
rect masked into its alpha channel — 114px on 512, Apple's 22.4% app-icon ratio,
so it sits with Raycast's built-ins instead of as a hard square. Regenerate it
from the PWA copy rather than editing it in place, and leave the PWA's own icons
square: they are masked by the OS and the manifest.

**`ray build` never runs in CI** — it wants macOS and the Raycast app installed —
so CI checks the extension only through `tsc` and `oxlint`. Run
`bun run build` in `raycast/` by hand before merging anything that touches it;
that is the only step that exercises esbuild and the reach into `shared/`'s raw
TS. `ray develop` skips the typecheck entirely, so the dev loop will not catch
`shared/` drift either. `ray develop` also only picks up files that existed when
it started; add a module and restart it, or you get a `ReferenceError` from a
bundle missing the new file.

`ray lint` is not expected to pass unaided, and nothing runs it: it wants
eslint/prettier configs that would fight oxfmt and the repo's formatting hook.
That is consistent with never publishing to the Raycast Store — publishing would
push the source into the `raycast/extensions` repo and force a second copy of the
PSK at rest. Enabling oxlint's `react` plugin for this workspace needed
`react/react-in-jsx-scope` off (both JSX surfaces use the automatic runtime, so
no import is in scope and none is needed) and `react/no-unescaped-entities` off
(an apostrophe in JSX prose is correct as written).

CI runs lint, format and typecheck once, alongside (not gating — the jobs are
independent) the full suite on both `ubuntu-latest` and `macos-latest` — ubuntu
standing in for WSL's Linux userland. The WSL interop tests self-skip on both legs
and stay local-only.

**The macOS leg is temporarily off** (hosted macOS runner acquisition failing): a
stub job reports the required `test (macos-latest)` check without running tests.
Turning it back on is the revert described in `ci.yml`.

`CLAUDE.md` and `.claude/rules/testing.md` carry the conventions and the portability scars worth
knowing before changing test infrastructure; `DESIGN.md` is the decision record for everything else.
