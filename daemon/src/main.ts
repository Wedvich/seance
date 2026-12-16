#!/usr/bin/env bun
// `session-event`'s is the one static import: it runs two or three times a turn
// in every Claude session on the machine (the session-events mod, in every
// exclave), and a static `cli.ts` would load the MCP SDK and zod into each of
// those runs — 47 ms against 11. `inbox` is the second: the inbox mod starts one per session and it lives for the
// session's life, so loading the MCP SDK and zod into every session's listener would be pure cost. `custodian` is the
// third: the round runs its verbs many times a turn. Every other command imports what it needs once picked.
import { commandHelp, CUSTODIAN_OWNER_VERBS, isCommandName, USAGE, usageLine, type CommandName } from "./commands.ts";
import { cmdCustodian } from "./custodian-cli.ts";
import { cmdInbox } from "./inbox-cli.ts";
import { cmdSessionFeed } from "./session-feed-cli.ts";
import { cmdSessionEvent } from "./session-event-cli.ts";

/**
 * One daemon per state dir, refused before anything starts: a second one opens the same launch ledger (reporting the
 * first's pending launches `interrupted`), rewrites state.json and runtime.json from its own memory, and registers the
 * same deviceId, which the relay answers by superseding the other socket back and forth, a term per flip.
 */
async function takeDaemonLock(): Promise<void> {
  const [{ join }, { runDir, stateDir, tildify }, { acquirePidLock, LockHeld }] = await Promise.all([
    import("node:path"),
    import("./paths.ts"),
    import("./pid-lock.ts"),
  ]);
  try {
    const lock = await acquirePidLock(join(runDir(), "daemon.lock"));
    // Every exit but SIGKILL; a killed daemon's lock is taken over by the next start.
    process.on("exit", lock.release);
  } catch (err) {
    if (!(err instanceof LockHeld)) throw err;
    throw new Error(
      `seanced is already running${err.pid === null ? "" : ` (pid ${err.pid})`} on ${tildify(stateDir())}: see \`seance status\`; stop that one first (\`seance restart\` if it is the service)`,
      { cause: err },
    );
  }
}

async function runForeground(): Promise<void> {
  await takeDaemonLock();
  const [
    { log },
    { startPowerLoop },
    { startedBySupervisor },
    { startSupervisor },
    { drainTaskLaunches },
    { SHUTDOWN_DRAIN_MS },
    { createShutdown },
  ] = await Promise.all([
    import("./log.ts"),
    import("./power.ts"),
    import("./service.ts"),
    import("./supervise.ts"),
    import("./run.ts"),
    import("./drain-limits.ts"),
    import("./shutdown.ts"),
  ]);
  // Self-update only under the supervisor that can actually relaunch us.
  const supervised = startedBySupervisor();
  if (!supervised) log.info("not started by a service manager — self-update is off for this run");
  const daemon = await startSupervisor({
    authHealth: {},
    codex: {},
    custodian: {},
    githubRate: {},
    usage: {},
    usageRefresh: {},
    ...(supervised ? { selfUpdate: {} } : {}),
  });
  const stopPower = startPowerLoop();
  const shutdown = createShutdown({
    info: (message) => log.info(message),
    stopPower,
    drain: () => drainTaskLaunches(SHUTDOWN_DRAIN_MS),
    stop: () => daemon.stop(),
    exit: (code) => process.exit(code),
  });
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  await new Promise(() => {}); // run until signalled
}

type Cli = typeof import("./cli.ts");

/** Typed against `COMMANDS`: a command with no entry here, or one that is not a command, does not compile. */
const RUN: Record<
  Exclude<CommandName, "session-event" | "inbox" | "session-feed" | "custodian" | "completion" | "help" | "run">,
  (cli: Cli, rest: readonly string[]) => Promise<void>
> = {
  init: (cli) => cli.cmdInit(),
  "psk-import": (cli) => cli.cmdPskImport(),
  install: (cli, rest) => cli.cmdInstall(rest),
  uninstall: (cli, rest) => cli.cmdUninstall(rest),
  link: (cli, rest) => cli.cmdLink(rest),
  unlink: (cli) => cli.cmdUnlink(),
  restart: (cli) => cli.cmdRestart(),
  update: (cli, rest) => cli.cmdUpdate(rest),
  doctor: (cli) => cli.cmdDoctor(),
  status: (cli) => cli.cmdStatus(),
  scan: (cli) => cli.cmdScan(),
  sessions: (cli) => cli.cmdSessions(),
  spawn: (cli, rest) => cli.cmdSpawn(rest),
  continue: (cli, rest) => cli.cmdContinue(rest),
  start: (cli, rest) => cli.cmdStart(rest),
  close: (cli, rest) => cli.cmdClose(rest),
  open: (cli, rest) => cli.cmdOpen(rest),
  pass: (cli, rest) => cli.cmdPass(rest),
  find: (cli, rest) => cli.cmdFind(rest),
  amend: (cli, rest) => cli.cmdAmend(rest),
  despawn: (cli, rest) => cli.cmdDespawn(rest),
  reap: (cli, rest) => cli.cmdReap(rest),
  mcp: (cli, rest) => cli.cmdMcp(rest),
  mod: (cli, rest) => cli.cmdMod(rest),
  adapter: async (_cli, rest) => (await import("./adapter-cli.ts")).cmdAdapter(rest),
  codex: async (_cli, rest) => (await import("./codex/codex-cli.ts")).cmdCodex(rest),
  usage: async (_cli, rest) => (await import("./usage-cli.ts")).cmdUsage(rest),
  raycast: (cli, rest) => cli.cmdRaycast(rest),
};

function isRunnable(command: string): command is keyof typeof RUN {
  return Object.keys(RUN).includes(command);
}

async function runCommand(command: string, rest: readonly string[]): Promise<void> {
  if (!isRunnable(command)) {
    console.error(`unknown command "${command}"\n`);
    console.log(USAGE);
    process.exit(1);
  }
  await RUN[command](await import("./cli.ts"), rest);
}

const [command, ...rest] = process.argv.slice(2);

try {
  switch (command) {
    case "session-event":
      await cmdSessionEvent(rest);
      break;
    case "inbox":
      await cmdInbox();
      break;
    case "session-feed":
      await cmdSessionFeed();
      break;
    case "custodian":
      // The owner's verbs are loaded on demand: they log and audit, which the round's verbs (statically imported,
      // their stdout the round's data channel) must never reach.
      if (CUSTODIAN_OWNER_VERBS.some((verb) => verb === rest[0])) {
        await (await import("./custodian-owner-cli.ts")).cmdCustodianOwner(rest);
        break;
      }
      await cmdCustodian(rest);
      break;
    case "run":
      if (rest.length > 0) throw new Error(usageLine("run"));
      await runForeground();
      break;
    case undefined: {
      // Bare runs the daemon only for the service definitions that start it so; typed in a shell, where it gets
      // mistaken for help, it is help. Supervisor env inherited by a pane (under a daemon-started tmux) still gets
      // past this: the lock in `runForeground` is what stops a second daemon.
      const { startedBySupervisor } = await import("./service.ts");
      if (!startedBySupervisor()) {
        console.error("no command given; to run the daemon in the foreground, use `seance run`\n");
        console.log(USAGE);
        process.exit(1);
      }
      await runForeground();
      break;
    }
    case "completion":
      await (await import("./completion.ts")).cmdCompletion(rest);
      break;
    case "help":
    case "--help":
    case "-h": {
      const [topic] = rest;
      console.log(topic !== undefined && isCommandName(topic) ? commandHelp(topic) : USAGE);
      break;
    }
    default:
      await runCommand(command, rest);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
