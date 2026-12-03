---
paths:
  - "daemon/src/{cli,launchd,link,service,service-types,systemd,target-user,update,wsl}.ts"
  - "archivist/src/{install,self-update,units,unprivileged}.ts"
---

# What outlives a command: units, plists, the MCP entry

Install, update and uninstall write things that run long after the command exits: the launchd plist, the systemd
unit, the Windows logon task, the Claude MCP entry. docs/platform-notes.md has the per-platform specifics.

- **Never persist `process.execPath`.** It's the realpath'd binary (on Homebrew, `…/Cellar/bun/1.3.14/bin/bun`), so
  anything recording it (launchd plist, systemd unit, the Claude MCP entry) dangles the moment a package manager
  retires that version. Resolve through PATH (`resolvedBun()` in `daemon/src/link.ts`) or invoke bun by bare name and
  let exec resolve it (`update.ts`). Resolving at _use_ time is always fine; the hazard is only what outlives the
  process.
- **The daemon never runs as root.** `install --system` / `uninstall --system` are the only commands that require it
  (they write `/etc/systemd/system`), they refuse a target user that resolves to root, and they never invoke `sudo`
  themselves: the operator supplies the privilege. Under them nothing may read the ambient environment for a value
  that ends up in the unit: as root `homedir()`, `stateDir()`, `logPath()`, `PATH` and `Bun.which` all answer for the
  wrong user, and the unit outlives the install. `daemon/src/target-user.ts` resolves the target instead. The same
  holds for `seance-archivist install --system` / `uninstall --system` (`archivist/src/install.ts`), which reuse that
  module and the daemon's unit helpers rather than copying them.
