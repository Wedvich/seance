---
paths:
  - "**/*.test.ts"
  - "**/test/**"
  - "e2e/**"
---

# Writing tests

CLAUDE.md's Testing section holds the rules for every change: a flaky test is a bug, admitting a test, `bun run test`,
`bun:test`. These are for writing one. docs/development.md, "Why the testing rules hold", has the evidence behind each.

- The daemon suites set their own isolation env vars (`SEANCE_TMUX_SOCKET`, `SEANCE_CLAUDE_BIN`; `spawn.test.ts` also
  `SEANCE_MACHINE_TAG`).
- Never a fixed sleep before a _positive_ assertion: poll (`pollUntil`, `daemon/test/fixtures.ts`). A sleep before a
  _negative_ assertion is legitimate.
- Wait on the asserted thing's own signal (`waitForRequests`), never on an independent chain's: two chains finish in
  either order. A read is safe only when the awaited signal can come solely after it.
- An e2e test ends every task it queued through `cancelTask` (`e2e/harness.ts`), never a bare
  `client.cancel(...).catch(() => null)` or a killed window, and a suite that queues tasks asserts `takeLeakedTasks()`
  empty in `afterEach`. Before another leader op on a task just seen `running` in the store, wait for the leader's own
  view (`client.queue()`).
- **First exec outside any timed window.** Never let a test's first exec of a freshly written executable land inside a
  timed window: macOS scans it first, one at a time machine-wide. Exec it once in `beforeAll`, and write no new one: a
  bash stub is a `scriptStub`, a renamed bun is `bunNamed` (`daemon/test/fixtures.ts`), never a hard link of the
  installed bun (`bun-links.test.ts`).
- A shell stub a test stops with SIGINT traps it before writing anything the test waits on, and idles as
  `sleep 1 >/dev/null 2>&1 & wait $!` in a loop, never a foreground `sleep` (`raycast-cli.test.ts`'s `ray` stubs).
- Don't assert on anything the developer's `~/.tmux.conf` can set: name a test window at creation (`-n`).
- A test's tmux calls that open a pty go through `tmuxOk`, as product code's do (CLAUDE.md, Conventions). A test that
  needs its own process in a session's pane uses `ClaudeStub.runInPane`, not `respawn-pane -k`.
- A test server binds `hostname: "127.0.0.1"` on every `Bun.serve`, never Bun's dual-stack default.
- `daemon/test/harness.ts` is a throwaway relay double with behaviors _inverted_ from the real DO; never a reference for
  relay behavior (DESIGN.md's wire protocol is). Each pairwise suite keeps its double on purpose and e2e catches
  drift: don't "upgrade" a double to the real component.
- Reuse `relay/test/harness.ts`'s `startRelay`; never boot your own Miniflare, and every caller `dispose()`s (`bun test`
  fires no exit hooks, so workerd would outlive the process).
