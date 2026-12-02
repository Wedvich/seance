---
paths:
  - "daemon/src/{auth-*,exec*,credential*,psk-store*,keychain,dpapi*,tpmcreds*,usage-refresh,usage-collect}.ts"
  - "daemon/src/codex/**"
---

# Credentials in the daemon

Requirements, not observations (DESIGN.md, Threat model). docs/psk.md holds the PSK store and import
constraints.

- A service-delivered credential never leaves the daemon process: `exec.ts` strips
  `CREDENTIALS_DIRECTORY`, or the tmux server it boots hands the PSK's path to every session.
- The daemon process never holds a Claude credential. Auth health (`daemon/src/auth-health.ts`) reads each
  exclave's credential store only through a short-lived `bun -e` child running the one constant script,
  with the file handed over as a file descriptor (or, on macOS, `security -w` run by the child), a bare
  env and a timeout, and keeps only the child's `{lapsed, refreshExpiresAt}` after an exact-shape check —
  never the child's stdout or stderr in a log, and nothing on the wire but `ax`/`ae`/`au` indices, an
  expiry time and `CAPABILITIES.authHealth`.
- The daemon never opens, reads or copies Codex's `auth.json` (DESIGN.md, Daemon, "Codex login"):
  identity, quota and login health come only over `codex app-server` in Séance's own home
  (`stateDir()/codex/home`, 0700, its `config.toml` generated 0600 with the file store), under the bare
  `childEnv` plus `CODEX_HOME`; the file is only `lstat`ed for a reprobe signature. `CODEX_HOME` never
  points at the owner's `~/.codex`, and no answer's text reaches a log or an audit line.
- The owner's `~/.codex/auth.json` is only `lstat`ed, by `ownerCodexAuth` under `codexEnv`'s `userHome` (never
  `CODEX_HOME`), only while Séance's login reads signed out, and only its existence is kept or sent
  (`AgentLogin.ownerHome`). Opening, reading, copying or linking it, or any other look at `~/.codex` than this
  and the next item's, is a threat-model change.
- Token usage (`daemon/src/usage-collect.ts`; DESIGN.md, Threat model, "Transcripts, read for their counts alone")
  reads, of `~/.codex`, only `sessions/**/*.jsonl`, as plain files from a walk that follows no symlink, never
  through a child or `CODEX_HOME`. A Codex response's account comes from its log's `session_meta` creator ids,
  never from `auth.json` or a probe of the owner's login. Of a Claude Code config dir it reads `projects/**/*.jsonl`
  and the account `.claude.json` names, as the exclave scan does; never a credential store.
- A Codex session's pane (DESIGN.md, Daemon, "Codex sessions") gets `CODEX_HOME` only from its own `run.sh`, set to
  Séance's home through `shq()`, with `OPENAI_API_KEY` and `CODEX_API_KEY` unset; the daemon dials its server only
  after `socketState` and accepts it only when `initialize` answers that home's realpath.
- Remote control (DESIGN.md, Daemon, "Codex remote control") keeps only ids in `remote.json` (0600, read as a plain
  file through a strict parser), never a pairing secret: the enrollment stays in the home. `seance codex pair` prints
  only the manual code, and no environment or client id reaches the terminal, a log or an audit line. Its server is
  the verb's own `--listen` one in a 0700 `/tmp/seance-cxp-` run dir, under the same `socketState` and realpath
  checks, killed by group however the verb ends.
