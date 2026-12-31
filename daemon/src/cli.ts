import { chmod, mkdir, realpath, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import {
  DAEMON_PATH,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  fromBase64,
  isAutonomyLevel,
  AGENT_LOGIN_KINDS,
  type AgentLoginKind,
  resolveNotBefore,
  withAutonomy,
  type AmendDraft,
  DEP_AFTER,
  parseDepsChange,
  TASK_SPEC_LIMITS,
  type DepsChange,
  type TaskDep,
  type AutonomyLevel,
  type DespawnRequest,
  hasRepeatFlags,
  localTimeZone,
  repeatFromFlags,
  type Repeat,
  type RepeatFlags,
  type RepoEntry,
  type RescanResponse,
  type SpawnRequest,
} from "@seance/shared";
import { attachmentsRoot } from "./attachments.ts";
import { auditLogChecks, cliSink, despawnAudit, reapAudit, spawnAudit } from "./audit.ts";
import { createBackend } from "./backend-default.ts";
import {
  cmdAmendAuto,
  cmdAccountAvailabilityAuto,
  cmdAvailabilityAuto,
  cmdContinueAuto,
  cmdFindAuto,
  cmdPassAuto,
  cmdSpawnAuto,
  cmdStartAuto,
} from "./cli-auto.ts";
import { installMods, modChecks, uninstallMods } from "./claude-mod.ts";
import { DespawnFailure, SpawnFailure } from "./backend.ts";
import { configSkeleton, loadConfig, loadPsk, REAP_DEFAULTS, type Config } from "./config.ts";
import { bearerTokenWarnings, pskFingerprint, runnableProblems } from "./config-checks.ts";
import type { Check } from "./check.ts";
import { codexMcpCheck, configureCodexMcp } from "./codex/mcp-config.ts";
import { custodianChecks } from "./custodian-checks.ts";
import { CLI_NAME, LEGACY_CLI_NAME, usageLine } from "./commands.ts";
import { cliOnPath, createLink, removeLinks, resolvedBun, resolvedMain } from "./link.ts";
import { localRequest, localSocketReachable } from "./local-client.ts";
import { localSocketChecks } from "./local-socket.ts";
import { exec, execFailure } from "./exec.ts";
import { scanExclaves, tagExclaves, userScopeTargets } from "./exclaves.ts";
import { markClosed } from "./exit-status.ts";
import { mcpFleetChecks } from "./fleet.ts";
import { platformFsmonitor } from "./fsmonitor.ts";
import { platformProcesses } from "./leftovers.ts";
import { mcpChecks, runMcpServer } from "./mcp.ts";
import {
  configDir,
  configPath,
  logPath,
  pruneLogPath,
  reapRefusalsPath,
  socketPath,
  statePath,
  tildify,
} from "./paths.ts";
import { installExtension, raycastChecks, uninstallExtension } from "./raycast.ts";
import { availablePskStore, pskStoreChecks, type PskStore } from "./psk-store.ts";
import {
  auditLogPath,
  doctorServiceChecks,
  installService,
  installSystemService,
  restartService,
  serviceDeliversPsk,
  serviceLoaded,
  servicePath,
  uninstallService,
  uninstallSystemService,
} from "./service.ts";
import { DAY_MS, formatReport, ReapBusy, runReap, withReapLock } from "./reap.ts";
import { scanRepos } from "./scan.ts";
import { adapterChecks } from "./adapter-checks.ts";
import { readAdaptersView } from "./adapter-control.ts";
import { defaultUpdateEffects, updateNow } from "./update.ts";
import { checkoutRoot, describeCheckout, readSource, servingRoot, trimRoot } from "./selfsource.ts";
import { deregisterMachine } from "./deregister.ts";
import { livePid, loadOrInitState, pidAlive, readRuntime, readState, saveState } from "./state.ts";

export async function cmdInit(): Promise<void> {
  const path = configPath();
  if (await Bun.file(path).exists()) {
    console.log(`config already exists at ${path} — not touching it`);
  } else {
    await mkdir(configDir(), { recursive: true });
    await Bun.write(path, configSkeleton(hostname().replace(/\.local$/u, "")));
    await chmod(path, 0o600);
    console.log(`wrote ${path} (0600)`);
  }
  const state = await loadOrInitState();
  console.log(`deviceId: ${state.deviceId}`);
  console.log("\nnext steps:");
  // Standard base64 for the psk (it round-trips through atob); base64url for the
  // bearer token, which the app also has to pass through a `?t=` query value.
  console.log("  1. paste a PSK into psk — generate it offline, e.g. in 1Password or:");
  console.log("       openssl rand -base64 32");
  console.log("  2. fill in relayUrl, repoRoots, and a bearerToken shared with the relay:");
  console.log("       openssl rand -base64 32 | tr '+/' '-_' | tr -d '='");
  console.log("  3. run `seance doctor`, then `seance install`");
}

/**
 * With a daemon running, asks it to rescan over the local socket: it holds `repos` in memory and
 * rewrites state.json from it on every rescan, so a scan written here would be clobbered without
 * ever reaching it. With none, scans here and primes the cache for the next start. A daemon that
 * does not answer (an older one refuses the op, an unbound socket) gets the scan done here and the
 * cache left alone.
 */
export async function cmdScan(): Promise<void> {
  const daemonPid = await livePid();
  if (daemonPid !== null) {
    const answer = await daemonRescan();
    if (typeof answer !== "string") {
      printRepos(answer.repos);
      console.log(`rescanned by daemon pid ${daemonPid}`);
      return;
    }
    // `readState`, never `loadOrInitState`: the daemon owns state.json, and an init would rewrite it.
    const { repoRoots } = await loadConfig();
    printRepos(await scanRepos(repoRoots, (await readState())?.repos ?? []));
    // A timed-out or cut-off request may still have rescanned, so this says unconfirmed, not "did not".
    console.log(
      `cache untouched — daemon pid ${daemonPid} did not confirm a rescan (${answer}). Refresh from the app to rescan.`,
    );
    return;
  }
  // Config first: a missing one must fail before an init writes a fresh state.json.
  const { repoRoots } = await loadConfig();
  const state = await loadOrInitState();
  const repos = await scanRepos(repoRoots, state.repos);
  await saveState({ ...state, repos, scannedAt: Date.now() });
  printRepos(repos);
}

/** The daemon's rescan reply, or why there is none. */
async function daemonRescan(): Promise<RescanResponse | string> {
  try {
    const reply = await localRequest<RescanResponse>("rescan", {});
    return "ok" in reply ? reply.message : reply;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function printRepos(repos: readonly RepoEntry[]): void {
  for (const repo of repos) {
    console.log(`${repo.name.padEnd(30)} ${(repo.defaultBranch ?? "-").padEnd(12)} ${repo.path}`);
  }
  console.log(`\n${repos.length} repos`);
}

export interface SpawnCliArgs {
  readonly repo: string;
  readonly here: boolean;
  readonly title?: string;
  readonly prompt?: string;
  /** Spawn here, now, relay-free; present only when given. Otherwise the spawn is queued (`cli-auto.ts`). */
  readonly now?: true;
  /** Queued spawn only (refused with `--now`): the machine to pin to, by name or deviceId, or `here`. */
  readonly machine?: string;
  /** Queued spawn only (refused with `--now`): the account to pin to, by alias, email or accountId. */
  readonly account?: string;
  /** Queued spawn only (refused with `--now`): machines to keep it off, each as `machine` takes one; present only when given. */
  readonly not?: readonly string[];
  /** Queued spawn only (refused with `--now`): traits the machine must declare, each given by one `--requires`; present only when given. */
  readonly requires?: readonly string[];
  /** Queued spawn only (refused with `--now`): what the task is for, `source:id` (`creator.ref`); present only when given. */
  readonly ref?: string;
  /** Queued spawn only, and only beside `ref`: its https: URL (`creator.ref-url`); present only when given. */
  readonly refUrl?: string;
  /** Queued spawn only (refused with `--now`): start it past the session limit and a paused queue once admitted, as `seance start`; present only when given. */
  readonly start?: true;
  /** The task's autonomy level, queued or `--now`; present only when given. */
  readonly autonomy?: AutonomyLevel;
  /** Queued spawn only (refused with `--now`): `--agent codex`; `--agent claude` is the default and reads as absent. */
  readonly agent?: AgentLoginKind;
  /** Queued spawn only (refused with `--now` and `--start`): `--at <HH:MM | ISO>`, resolved by `cli-auto.ts` against its clock; never with `in`. */
  readonly at?: string;
  /** Queued spawn only (refused with `--now` and `--start`): `--in <duration>`, resolved as `at` is; never with `at`. */
  readonly in?: string;
  /**
   * Queued spawn only (refused with `--now` and `--start`): the schedule flags as typed, converted by `cli-auto.ts`
   * (`repeatFromFlags`) against its clock and this machine's zone; `--at`/`--in` only beside `--every` or `--rrule`,
   * whose first run they set.
   */
  readonly repeat?: RepeatFlags;
}

const SPAWN_USAGE = usageLine("spawn");

/** The flags that take a value, and the field each fills. */
const SPAWN_VALUE_FLAGS = {
  "-t": "title",
  "-p": "prompt",
  "--machine": "machine",
  "--account": "account",
  "--not": "not",
  "--requires": "requires",
  "--ref": "ref",
  "--ref-url": "refUrl",
  "--autonomy": "autonomy",
  "--agent": "agent",
  "--at": "at",
  "--in": "in",
  "--every": "every",
  "--daily": "daily",
  "--days": "days",
  "--rrule": "rrule",
  "--cron": "cron",
} as const;

/** Given at most once each. */
const SPAWN_ONCE_FLAGS: ReadonlySet<string> = new Set([
  "machine",
  "account",
  "autonomy",
  "agent",
  "at",
  "in",
  "ref",
  "refUrl",
  "every",
  "daily",
  "days",
  "rrule",
  "cron",
]);

type SpawnValueFlag = keyof typeof SPAWN_VALUE_FLAGS;

function isSpawnValueFlag(arg: string): arg is SpawnValueFlag {
  return Object.hasOwn(SPAWN_VALUE_FLAGS, arg);
}

/** `--agent`'s value: `claude`, the default, or a kind `AGENT_LOGIN_KINDS` names; a model name never stands in for one. */
function parseAgentFlag(arg: string): AgentLoginKind | "claude" {
  if (arg === "claude") return arg;
  const kind = AGENT_LOGIN_KINDS.find((k) => k === arg);
  if (kind === undefined) throw new Error(`--agent takes claude or ${AGENT_LOGIN_KINDS.join(" or ")}\n${SPAWN_USAGE}`);
  return kind;
}

/**
 * Mirrors /spawn: -p is optional, bare words join into the prompt. The
 * placement flags and `--start` shape a queued spawn, so `--now` — which runs
 * here, right away — refuses them; each takes a value, and `--machine`, `--account`
 * and `--autonomy` are given at most once. `--autonomy` shapes the session, not
 * its placement, so `--now` takes it. Exported for tests.
 */
export function parseSpawnArgs(argv: readonly string[]): SpawnCliArgs {
  let repo: string | undefined;
  let here = false;
  let now = false;
  let start = false;
  let title: string | undefined;
  let machine: string | undefined;
  let account: string | undefined;
  let autonomy: AutonomyLevel | undefined;
  let agent: AgentLoginKind | "claude" | undefined;
  let at: string | undefined;
  let duration: string | undefined;
  let ref: string | undefined;
  let refUrl: string | undefined;
  const repeat: { -readonly [K in keyof RepeatFlags]: RepeatFlags[K] } = {};
  const not: string[] = [];
  const requires: string[] = [];
  const promptParts: string[] = [];
  const given = new Set<string>();
  let expect: (typeof SPAWN_VALUE_FLAGS)[SpawnValueFlag] | null = null;
  for (const arg of argv) {
    if (expect !== null) {
      if (expect === "title") title = arg;
      else if (expect === "prompt") promptParts.push(arg);
      else if (expect === "not") not.push(arg);
      else if (expect === "requires") requires.push(arg);
      else if (expect === "machine") machine = arg;
      else if (expect === "account") account = arg;
      else if (expect === "at") at = arg;
      else if (expect === "in") duration = arg;
      else if (expect === "ref") ref = arg;
      else if (expect === "refUrl") refUrl = arg;
      else if (expect === "agent") agent = parseAgentFlag(arg);
      else if (isRepeatFlagField(expect)) repeat[expect] = arg;
      else if (isAutonomyLevel(arg)) autonomy = arg;
      else throw new Error(SPAWN_USAGE);
      expect = null;
    } else if (arg === "--here") {
      here = true;
    } else if (arg === "--now") {
      now = true;
    } else if (arg === "--start") {
      start = true;
    } else if (isSpawnValueFlag(arg)) {
      expect = SPAWN_VALUE_FLAGS[arg];
      if (SPAWN_ONCE_FLAGS.has(expect)) {
        if (given.has(expect)) throw new Error(SPAWN_USAGE);
        given.add(expect);
      }
    } else if (arg.startsWith("-")) {
      throw new Error(SPAWN_USAGE);
    } else if (repo === undefined) {
      repo = arg;
    } else {
      promptParts.push(arg);
    }
  }
  if (repo === undefined) throw new Error(SPAWN_USAGE);
  if (
    isRepeatFlagField(expect) ||
    expect === "machine" ||
    expect === "account" ||
    expect === "not" ||
    expect === "requires" ||
    expect === "autonomy" ||
    expect === "agent" ||
    expect === "at" ||
    expect === "in" ||
    expect === "ref" ||
    expect === "refUrl"
  ) {
    throw new Error(SPAWN_USAGE);
  }
  if (refUrl !== undefined && ref === undefined) {
    throw new Error(`--ref-url is the URL of the --ref it comes with — give --ref too\n${SPAWN_USAGE}`);
  }
  if (at !== undefined && duration !== undefined) {
    throw new Error(`--at and --in both set the start time — give one\n${SPAWN_USAGE}`);
  }
  if ((at !== undefined || duration !== undefined) && (now || start)) {
    throw new Error(
      `--at and --in hold a queued spawn until then; --now and --start run it now — contradictory\n${SPAWN_USAGE}`,
    );
  }
  const placed = machine !== undefined || account !== undefined || not.length > 0;
  if (now && placed) {
    throw new Error(
      `--now spawns on this machine now; --machine, --account and --not pin a queued spawn\n${SPAWN_USAGE}`,
    );
  }
  if (now && requires.length > 0) {
    throw new Error(`--requires needs the scheduler: --now spawns directly and skips routing\n${SPAWN_USAGE}`);
  }
  if (now && ref !== undefined) {
    throw new Error(`--ref needs the scheduler: --now spawns directly and queues no task to tag\n${SPAWN_USAGE}`);
  }
  // The direct path starts Claude: no daemon here launches another agent outside a scheduler task.
  if (now && agent === "codex") {
    throw new Error(`--agent codex needs the scheduler: --now spawns Claude directly\n${SPAWN_USAGE}`);
  }
  if (now && start) {
    throw new Error(
      `--now spawns here directly; --start starts a queued spawn past the scheduler's limit — give one\n${SPAWN_USAGE}`,
    );
  }
  const repeating = hasRepeatFlags(repeat);
  if (repeating && (now || start)) {
    throw new Error(
      `a repeating task is queued for the scheduler to run at its times; --now and --start run it once, now\n${SPAWN_USAGE}`,
    );
  }
  if ((at !== undefined || duration !== undefined) && (repeat.daily !== undefined || repeat.cron !== undefined)) {
    throw new Error(
      `--daily and --cron name their own times; --at and --in go only with --every or --rrule\n${SPAWN_USAGE}`,
    );
  }
  const prompt = promptParts.join(" ");
  return {
    repo,
    here,
    ...(title !== undefined ? { title } : {}),
    ...(prompt !== "" ? { prompt } : {}),
    ...(now ? { now } : {}),
    ...(start ? { start } : {}),
    ...(machine === undefined ? {} : { machine }),
    ...(account === undefined ? {} : { account }),
    ...(not.length === 0 ? {} : { not }),
    ...(requires.length === 0 ? {} : { requires }),
    ...(ref === undefined ? {} : { ref }),
    ...(refUrl === undefined ? {} : { refUrl }),
    ...(autonomy === undefined ? {} : { autonomy }),
    ...(agent === undefined || agent === "claude" ? {} : { agent }),
    ...(at === undefined ? {} : { at }),
    ...(duration === undefined ? {} : { in: duration }),
    ...(repeating ? { repeat } : {}),
  };
}

const REPEAT_FLAG_FIELDS = ["every", "daily", "days", "rrule", "cron"] as const;

function isRepeatFlagField(field: string | null): field is (typeof REPEAT_FLAG_FIELDS)[number] {
  return REPEAT_FLAG_FIELDS.some((f) => f === field);
}

/**
 * Queues a scheduler task (`cli-auto.ts`); with `--now`, the relay-free spawn
 * path — same code the app request runs, driven over SSH.
 * Audits to the same log the daemon writes, tagged `origin=cli`: a trail that
 * omitted the locally-reachable path would make it the quieter way in.
 */
export async function cmdSpawn(argv: readonly string[]): Promise<void> {
  const args = parseSpawnArgs(argv);
  // Queued unless `--now`; everything below is the relay-free direct path, kept for a leaderless fleet, a keyless machine and SSH debugging.
  if (args.now !== true) return cmdSpawnAuto(args);
  const config = await loadConfig();
  const state = await loadOrInitState();
  // Tagged either way, so the spawn pre-trusts the repo in its own exclave's config.
  const repos =
    state.repos.length > 0
      ? state.repos
      : tagExclaves(await scanRepos(config.repoRoots), (await scanExclaves(homedir())).exclaves);
  const fields: SpawnRequest = {
    repo: args.repo,
    mode: args.here ? "here" : "worktree",
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
    ...(args.autonomy === undefined ? {} : { autonomy: args.autonomy }),
  };
  // `steer` gains `plan: true`, the permission mode the spawn reads. Never null: no `plan` is given.
  const request = withAutonomy(fields) ?? fields;
  const audit = spawnAudit("cli", cliSink);
  await audit.request(request);
  try {
    const outcome = await createBackend(config, { home: homedir() }).spawn(request, repos);
    await audit.ok(outcome);
    if (outcome.note !== undefined) console.log(`note: ${outcome.note}`);
    console.log(`spawned '${outcome.window}' (${outcome.path})`);
  } catch (err) {
    if (err instanceof SpawnFailure) {
      await audit.failed(err.code);
      console.error(`spawn failed [${err.code}] — ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

export interface ContinueCliArgs {
  readonly taskId: string;
  readonly prompt?: string;
  /** `--at <HH:MM | ISO>`, resolved by `cli-auto.ts`; never with `in`. */
  readonly at?: string;
  /** `--in <duration>`, resolved as `at` is; never with `at`. */
  readonly in?: string;
}

const CONTINUE_USAGE = usageLine("continue");

/** Exported for tests. */
export function parseContinueArgs(argv: readonly string[]): ContinueCliArgs {
  let taskId: string | undefined;
  const promptParts: string[] = [];
  let expectPrompt = false;
  let expectTime: "at" | "in" | null = null;
  let at: string | undefined;
  let duration: string | undefined;
  for (const arg of argv) {
    if (expectTime !== null) {
      if (expectTime === "at" ? at !== undefined : duration !== undefined) throw new Error(CONTINUE_USAGE);
      if (expectTime === "at") at = arg;
      else duration = arg;
      expectTime = null;
    } else if (expectPrompt) {
      promptParts.push(arg);
      expectPrompt = false;
    } else if (arg === "-p" || arg === "--prompt") {
      expectPrompt = true;
    } else if (arg === "--at") {
      expectTime = "at";
    } else if (arg === "--in") {
      expectTime = "in";
    } else if (arg.startsWith("-")) {
      throw new Error(CONTINUE_USAGE);
    } else if (taskId === undefined) {
      taskId = arg;
    } else {
      promptParts.push(arg);
    }
  }
  if (taskId === undefined || expectPrompt || expectTime !== null) throw new Error(CONTINUE_USAGE);
  if (at !== undefined && duration !== undefined) {
    throw new Error(`--at and --in both set the start time — give one\n${CONTINUE_USAGE}`);
  }
  const prompt = promptParts.join(" ");
  return {
    taskId,
    ...(prompt === "" ? {} : { prompt }),
    ...(at === undefined ? {} : { at }),
    ...(duration === undefined ? {} : { in: duration }),
  };
}

export interface StartCliArgs {
  readonly taskId: string;
}

const START_USAGE = usageLine("start");

/** Exported for tests. */
export function parseStartArgs(argv: readonly string[]): StartCliArgs {
  const [taskId] = argv;
  if (taskId === undefined || argv.length !== 1 || taskId.startsWith("-")) throw new Error(START_USAGE);
  return { taskId };
}

/** Starts a queued task now, past the session limit and a paused queue (`cli-auto.ts`) — the app's Start now. */
export async function cmdStart(argv: readonly string[]): Promise<void> {
  return cmdStartAuto(parseStartArgs(argv));
}

export interface PassCliArgs {
  readonly taskId: string;
}

const PASS_USAGE = usageLine("pass");

/** Exported for tests. */
export function parsePassArgs(argv: readonly string[]): PassCliArgs {
  const [taskId] = argv;
  if (taskId === undefined || argv.length !== 1 || taskId.startsWith("-")) throw new Error(PASS_USAGE);
  return { taskId };
}

/** Passes a running task to a successor: pushes its branch, closes its session, queues the task that carries on (`cli-auto.ts`). */
export async function cmdPass(argv: readonly string[]): Promise<void> {
  return cmdPassAuto(parsePassArgs(argv));
}

const FIND_USAGE = usageLine("find");

/** Exported for tests. The one argument: a claude.ai/code link or its id, a conversation or task id, or a window's name. */
export function parseFindArgs(argv: readonly string[]): string {
  const [link] = argv;
  if (link === undefined || argv.length !== 1 || link.startsWith("-")) throw new Error(FIND_USAGE);
  return link;
}

/** Says which task or live session a link, an id or a window name names (`find-session.ts`). */
export async function cmdFind(argv: readonly string[]): Promise<void> {
  return cmdFindAuto(parseFindArgs(argv));
}

/**
 * Exported for tests. `close` and `open` take at most the one machine they act on; none means this one.
 * `close` alone takes `--wait` (block until the machine is empty), `--drain` (start the drain: the close before soft
 * close existed) and `--now` (interrupt its sessions at once; implies `--drain`).
 */
export function parseAvailabilityArgs(
  argv: readonly string[],
  verb: "close" | "open",
): { readonly machine: string | null; readonly wait: boolean; readonly now: boolean; readonly drain: boolean } {
  const usage = usageLine(verb);
  const flags = verb === "close" ? ["--wait", "--now", "--drain"] : [];
  const wait = argv.includes("--wait") && verb === "close";
  const now = argv.includes("--now") && verb === "close";
  const drain = now || (argv.includes("--drain") && verb === "close");
  const words = argv.filter((arg) => !flags.includes(arg));
  const [machine] = words;
  if (words.length > 1 || machine?.startsWith("-") === true) throw new Error(usage);
  return { machine: machine ?? null, wait, now, drain };
}

/**
 * Exported for tests. `close --account <account>` and `open --account <account>`: the account named, null without the
 * flag. The account form takes nothing else, since a machine word or a drain flag would mean the other command.
 */
export function parseAccountArg(argv: readonly string[], verb: "close" | "open"): string | null {
  if (!argv.includes("--account")) return null;
  const [flag, account, ...rest] = argv;
  if (flag !== "--account" || account === undefined || account.startsWith("-") || rest.length > 0) {
    throw new Error(usageLine(verb));
  }
  return account;
}

/**
 * Closes a machine to new scheduled work (default: this one): soft where it and the leader support it (running tasks
 * finish where they are), `--drain` to pass them on, `--wait` to block until it is empty. Over the relay (`cli-auto.ts`).
 */
export async function cmdClose(argv: readonly string[]): Promise<void> {
  const account = parseAccountArg(argv, "close");
  if (account !== null) return cmdAccountAvailabilityAuto(account, false);
  const { machine, wait, now, drain } = parseAvailabilityArgs(argv, "close");
  return cmdAvailabilityAuto(machine, false, now, wait, drain);
}

/** Reopens a closed machine, or with `--account` a closed account. */
export async function cmdOpen(argv: readonly string[]): Promise<void> {
  const account = parseAccountArg(argv, "open");
  if (account !== null) return cmdAccountAvailabilityAuto(account, true);
  return cmdAvailabilityAuto(parseAvailabilityArgs(argv, "open").machine, true, false, false, false);
}

const AMEND_USAGE = `${usageLine("amend")}  (text is appended to the prompt; --replace makes it the prompt; --title "" clears the title; --model default and --effort default restore the default; --at, --in or --not-before none set, move or clear the time it starts; --after <id>[:opened|merged|done] adds an edge or changes its when, --drop-after <id> removes one, --replace-after makes the --after list the whole list, none clearing it; --every, --daily [--days], --rrule or --cron make it repeat, --repeat none stops it after the current run, alone and in any unfinished state)`;

/** Exported for tests. Bare words after the task id are the text, as `spawn`'s are its prompt. */
export function parseAmendArgs(argv: readonly string[]): AmendDraft {
  let taskId: string | undefined;
  let replace = false;
  const textParts: string[] = [];
  const set: { title?: string | null; model?: string | null; effort?: string | null; notBefore?: number | null } = {};
  let expect:
    | "title"
    | "model"
    | "effort"
    | "at"
    | "in"
    | "not-before"
    | "after"
    | "drop-after"
    | "repeat"
    | (typeof REPEAT_FLAG_FIELDS)[number]
    | null = null;
  const timing: { at?: string; in?: string; clear?: true } = {};
  const schedule: { -readonly [K in keyof RepeatFlags]: RepeatFlags[K] } = {};
  let stop = false;
  const added: TaskDep[] = [];
  const dropped: string[] = [];
  let replaceAfter = false;
  for (const arg of argv) {
    if (expect === "after") added.push(parseAfterArg(arg));
    else if (expect === "drop-after") dropped.push(arg);
    if (expect === "title") set.title = arg === "" ? null : arg;
    else if (expect === "model") set.model = arg === "default" ? null : arg;
    else if (expect === "effort") set.effort = arg === "default" ? null : arg;
    else if (expect === "at" || expect === "in") {
      if (timing[expect] !== undefined) throw new Error(`--${expect} given twice\n${AMEND_USAGE}`);
      timing[expect] = arg;
    } else if (expect === "not-before") {
      if (arg !== "none") throw new Error(`--not-before takes only \`none\`\n${AMEND_USAGE}`);
      timing.clear = true;
    } else if (expect === "repeat") {
      if (arg !== "none") throw new Error(`--repeat takes only \`none\`\n${AMEND_USAGE}`);
      stop = true;
    } else if (isRepeatFlagField(expect)) {
      if (schedule[expect] !== undefined) throw new Error(`--${expect} given twice\n${AMEND_USAGE}`);
      schedule[expect] = arg;
    }
    if (expect !== null) {
      expect = null;
      continue;
    }
    if (arg === "--replace") replace = true;
    else if (arg === "--after") expect = "after";
    else if (arg === "--drop-after") expect = "drop-after";
    else if (arg === "--replace-after") replaceAfter = true;
    else if (arg === "--title") expect = "title";
    else if (arg === "--model") expect = "model";
    else if (arg === "--effort") expect = "effort";
    else if (arg === "--at") expect = "at";
    else if (arg === "--in") expect = "in";
    else if (arg === "--not-before") expect = "not-before";
    else if (arg === "--repeat") expect = "repeat";
    else if (arg.startsWith("--") && isRepeatFlagField(arg.slice(2))) expect = asRepeatFlagField(arg.slice(2));
    else if (arg.startsWith("-")) throw new Error(AMEND_USAGE);
    else if (taskId === undefined) taskId = arg;
    else textParts.push(arg);
  }
  if (taskId === undefined || expect !== null) throw new Error(AMEND_USAGE);
  if (Object.keys(timing).length > 1) throw new Error(`give one of --at, --in and --not-before\n${AMEND_USAGE}`);
  if (timing.clear === true) set.notBefore = null;
  else if (timing.at !== undefined || timing.in !== undefined) {
    const resolved = resolveNotBefore(timing, Date.now());
    if (!resolved.ok) throw new Error(`${resolved.error}\n${AMEND_USAGE}`);
    set.notBefore = resolved.at;
  }
  if (replaceAfter && dropped.length > 0) throw new Error(`--replace-after takes no --drop-after\n${AMEND_USAGE}`);
  const repeat = amendRepeat(schedule, stop);
  const change: DepsChange | undefined = replaceAfter
    ? { replace: added }
    : added.length + dropped.length === 0
      ? undefined
      : { ...(added.length === 0 ? {} : { add: added }), ...(dropped.length === 0 ? {} : { drop: dropped }) };
  if (change !== undefined && parseDepsChange(change) === null) {
    throw new Error(
      `--after and --drop-after take task ids, at most ${TASK_SPEC_LIMITS.deps} each, no task named twice\n${AMEND_USAGE}`,
    );
  }
  const text = textParts.join(" ");
  // A replace with no words clears the prompt; an append of nothing is no amendment.
  if (text === "" && !replace && Object.keys(set).length === 0 && change === undefined && repeat === undefined) {
    throw new Error(AMEND_USAGE);
  }
  const prompt = replace
    ? { mode: "replace" as const, text }
    : text === ""
      ? undefined
      : { mode: "append" as const, text };
  return {
    taskId,
    ...(prompt === undefined ? {} : { prompt }),
    ...set,
    ...(change === undefined ? {} : { deps: change }),
    ...(repeat === undefined ? {} : { repeat }),
  };
}

function asRepeatFlagField(field: string): (typeof REPEAT_FLAG_FIELDS)[number] | null {
  return REPEAT_FLAG_FIELDS.find((f) => f === field) ?? null;
}

/**
 * Amend's schedule: `--repeat none` (null), a new rule from the flags, or undefined. `--every` and `--rrule` count
 * from now, as the amend has no `--at` of its own beside a repeat change.
 */
function amendRepeat(schedule: RepeatFlags, stop: boolean): Repeat | null | undefined {
  const now = Date.now();
  const converted = repeatFromFlags(schedule, now, localTimeZone(), now);
  if (stop && converted !== null)
    throw new Error(`--repeat none stops the schedule; give no other one\n${AMEND_USAGE}`);
  if (stop) return null;
  if (converted === null) return undefined;
  if (!converted.ok) throw new Error(`${converted.error}\n${AMEND_USAGE}`);
  return converted.repeat;
}

/** `--after <id>[:opened|merged|done]`: an edge, `opened` by default as a create's is. */
function parseAfterArg(arg: string): TaskDep {
  const at = arg.lastIndexOf(":");
  const task = at === -1 ? arg : arg.slice(0, at);
  const when = at === -1 ? "opened" : arg.slice(at + 1);
  const after = DEP_AFTER.find((a) => a === when);
  if (after === undefined || task === "") throw new Error(`--after takes <id>[:opened|merged|done]\n${AMEND_USAGE}`);
  return { task, after };
}

/** Amends a task still waiting in the queue (`cli-auto.ts`), as MCP `amend_task` does. */
export async function cmdAmend(argv: readonly string[]): Promise<void> {
  return cmdAmendAuto(parseAmendArgs(argv));
}

/**
 * Queues a task that resumes a failed or cancelled one's (or a blocked awaiting-merge one's) session (`cli-auto.ts`). Always a scheduler task,
 * never the local op socket's `spawn`: a hand-run `claude --resume` is invisible to the scheduler.
 */
export async function cmdContinue(argv: readonly string[]): Promise<void> {
  return cmdContinueAuto(parseContinueArgs(argv));
}

export interface DespawnCliArgs {
  readonly id: string;
  readonly force: boolean;
}

const DESPAWN_USAGE = usageLine("despawn");

/** Exported for tests. */
export function parseDespawnArgs(argv: readonly string[]): DespawnCliArgs {
  const force = argv.includes("--force");
  const ids = argv.filter((arg) => arg !== "--force");
  const [id] = ids;
  if (id === undefined || ids.length !== 1 || id.startsWith("-")) throw new Error(DESPAWN_USAGE);
  return { id, force };
}

/**
 * The ledger is the daemon's, so a task pane's close is marked in tmux instead, for harvest to
 * note: unmarked, a pane killed here would read as closed from outside (`session_closed`).
 * Best-effort, as the daemon's own note is.
 */
async function markClosedOrWarn(taskId: string): Promise<void> {
  if (!(await markClosed(taskId))) console.error(`warning: could not mark task ${taskId}'s close for the daemon`);
}

/**
 * The relay-free despawn, as `cmdSpawn` is the relay-free spawn: the same
 * backend call the app request runs, audited `origin=cli`.
 */
export async function cmdDespawn(argv: readonly string[]): Promise<void> {
  const args = parseDespawnArgs(argv);
  const backend = createBackend(await loadConfig(), { home: homedir() });
  const audit = despawnAudit("cli", cliSink);
  const request: DespawnRequest = { id: args.id, ...(args.force ? { force: true } : {}) };
  await audit.request(request);
  if (backend.despawn === undefined) {
    await audit.failed("internal_error");
    throw new Error("this machine's session backend cannot despawn");
  }
  try {
    const result = await backend.despawn(args.id, {
      force: args.force,
      closing: markClosedOrWarn,
      leaveDeadTask: true,
    });
    await audit.ok(result);
    console.log(`${result.outcome} '${result.window}' (${args.id})`);
  } catch (err) {
    if (err instanceof DespawnFailure) {
      await audit.failed(err.code);
      console.error(`despawn failed [${err.code}] — ${err.message}`);
      process.exit(1);
    }
    // As the handler does, so an `origin=cli` request line never ends without an outcome.
    await audit.failed("internal_error");
    throw err;
  }
}

export interface ReapCliArgs {
  readonly dryRun: boolean;
  readonly minAgeDays?: number;
}

const REAP_USAGE = usageLine("reap");

/** Exported for tests. */
export function parseReapArgs(argv: readonly string[]): ReapCliArgs {
  let dryRun = false;
  let minAgeDays: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--min-age-days") {
      i += 1;
      const value = Number(argv[i]);
      if (argv[i] === undefined || !Number.isFinite(value) || value < 0) throw new Error(REAP_USAGE);
      minAgeDays = value;
    } else {
      throw new Error(REAP_USAGE);
    }
  }
  return { dryRun, ...(minAgeDays === undefined ? {} : { minAgeDays }) };
}

/**
 * Cleans up after remote sessions on this machine — what `runReap` says — and
 * prints the report. Audited `origin=cli`; a dry run changes and records
 * nothing.
 */
export async function cmdReap(argv: readonly string[]): Promise<void> {
  const args = parseReapArgs(argv);
  const config = await loadConfig();
  const state = await loadOrInitState();
  const repos = state.repos.length > 0 ? state.repos : await scanRepos(config.repoRoots);
  const settings = config.reap ?? REAP_DEFAULTS;
  const minAgeDays = args.minAgeDays ?? settings.minAgeDays;
  // An age asked for by hand means every worktree, a scratchpad's included.
  const scratchpadMinAgeMs =
    args.minAgeDays === undefined ? settings.scratchpadMinAgeHours * 3_600_000 : args.minAgeDays * DAY_MS;
  try {
    const report = await withReapLock(() =>
      runReap({
        repos,
        dryRun: args.dryRun,
        minAgeMs: minAgeDays * DAY_MS,
        scratchpadMinAgeMs,
        audit: reapAudit("cli", cliSink),
        pruneLogPath: pruneLogPath(),
        refusalsPath: reapRefusalsPath(),
        attachments: attachmentsRoot(),
        fsmonitor: platformFsmonitor(),
        processes: platformProcesses(),
      }),
    );
    for (const line of formatReport(report)) console.log(line);
  } catch (err) {
    if (err instanceof ReapBusy) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

export async function cmdStatus(): Promise<void> {
  const loaded = await serviceLoaded();
  console.log(`service:   ${loaded ? "loaded" : "not loaded"} (${servicePath()})`);
  const runtime = await readRuntime();
  if (runtime === null) {
    console.log("daemon:    no runtime info — never started?");
    return;
  }
  const alive = pidAlive(runtime.pid);
  console.log(`daemon:    pid ${runtime.pid} ${alive ? "running" : "not running"}`);
  console.log(
    `relay:     ${runtime.connected && alive ? `connected since ${new Date(runtime.connectedSince ?? 0).toISOString()}` : "disconnected"}`,
  );
  console.log(`socket:    ${(await localSocketReachable()) ? `listening (${socketPath()})` : "not listening"}`);
  const state = await loadOrInitState();
  console.log(
    `repos:     ${state.repos.length}${state.scannedAt !== null ? ` (scanned ${new Date(state.scannedAt).toISOString()})` : ""}`,
  );
  // The running process's sha, not the checkout's: after a `git pull` without a
  // restart those differ, and only the first one answers "what is serving".
  // The clone is the daemon's too, not this CLI's: with several on one machine,
  // only that one says where an update has to land.
  const root = servingRoot(runtime, alive) ?? checkoutRoot();
  const disk = await readSource(root);
  if (alive && runtime.sha !== undefined && runtime.sha !== null) {
    const drifted = disk !== null && disk.sha !== runtime.sha;
    console.log(
      `running:   ${runtime.sha.slice(0, 12)}${drifted ? ` — checkout on disk is ${disk.sha.slice(0, 12)}, restart to pick it up` : ""}`,
    );
  }
  if (disk !== null) {
    console.log(`checkout:  ${describeCheckout(disk, root)}, committed ${new Date(disk.commitTs).toISOString()}`);
  }
  if (state.lastUpdate !== undefined) {
    const { outcome, at, detail } = state.lastUpdate;
    console.log(`update:    ${outcome} at ${new Date(at).toISOString()}${detail !== undefined ? ` — ${detail}` : ""}`);
  }
  console.log(`defaults:  model=${DEFAULT_MODEL} effort=${DEFAULT_EFFORT}`);
}

async function checkRelayReachable(url: string, bearerToken: string): Promise<string | null> {
  return new Promise((resolvePromise) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, { headers: { authorization: `Bearer ${bearerToken}` } });
    } catch (err) {
      resolvePromise(String(err));
      return;
    }
    const timer = setTimeout(() => {
      ws.close();
      resolvePromise("timed out after 5s");
    }, 5_000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      ws.close();
      resolvePromise(null);
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      resolvePromise("connection failed");
    });
  });
}

const ok = (msg: string): void => console.log(`  ok    ${msg}`);
const warn = (msg: string): void => console.log(`  warn  ${msg}`);

export async function cmdDoctor(): Promise<void> {
  let failed = false;
  const fail = (msg: string): void => {
    failed = true;
    console.log(`  FAIL  ${msg}`);
  };
  // Every section that can produce checks produces the same shape, so doctor
  // renders and never branches on where a check came from.
  const render = (checks: readonly Check[]): void => {
    for (const check of checks) {
      if (check.level === "ok") ok(check.message);
      else if (check.level === "warn") warn(check.message);
      else fail(check.message);
    }
  };

  console.log("config");
  let config;
  // Whether this shell holds a key decides how `seance mcp` reaches the fleet,
  // reported under "service" once the socket is known. Null when config failed.
  let keyReadable: boolean | null = null;
  try {
    config = await loadConfig();
    ok(`loads from ${configPath()}`);
    const resolved = await loadPsk(config);
    keyReadable = resolved !== null;
    // Doctor runs in a shell; a delivered key exists only inside the unit. Ask
    // the unit whether it delivers one before condemning the machine for holding none.
    const pskDelivered = resolved === null && (await serviceDeliversPsk());
    const problems = runnableProblems(config, resolved?.psk ?? null, { pskDelivered });
    for (const problem of problems) fail(problem);
    // Independent of those failures: a token can be shape-valid and still be one
    // the app cannot pass through `?t=` intact.
    const tokenWarnings = bearerTokenWarnings(config.bearerToken);
    if (problems.length === 0) {
      ok(tokenWarnings.length === 0 ? "psk, bearerToken, relayUrl look valid" : "psk and relayUrl look valid");
      if (!config.relayUrl.endsWith(DAEMON_PATH)) {
        warn(`relayUrl does not end in ${DAEMON_PATH} — the relay rejects the upgrade and the daemon retries silently`);
      }
      if (pskDelivered) {
        // The one healthy case with no fingerprint to print: it would have to
        // come from a key this process is not meant to be able to read.
        ok(
          "psk delivered to the system unit by systemd (LoadCredentialEncrypted=) — not readable from a shell; " +
            `the daemon logs its fingerprint at start (${logPath()})`,
        );
      }
      if (resolved !== null) {
        // Printed on every device so a mismatched paste is one glance away,
        // rather than surfacing later as "nothing decrypts".
        ok(`psk from ${resolved.source}, fingerprint ${await pskFingerprint(resolved.psk)} — same on every device`);
        const store = resolved.source === "config" ? await availablePskStore() : null;
        if (store !== null) {
          warn(
            `psk sits in config.json, readable by anything running as you — \`seance psk-import\` moves it to ${store.nag}`,
          );
        }
      }
    }
    for (const warning of tokenWarnings) warn(warning);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  console.log("binaries");
  const gitBin = Bun.which("git");
  if (gitBin === null) fail("git not on PATH");
  else ok(`git at ${gitBin}`);
  // Independent, and the claude-CLI probe is a 15s-bounded spawn — no reason
  // for the rest to queue behind it. Rendered in the order they are declared.
  const [cli, mcp, codexMcp, mods, ray] = await Promise.all([
    cliOnPath(),
    mcpChecks(),
    codexMcpCheck(),
    modChecks(),
    raycastChecks(),
  ]);
  render([cli]);
  render(mcp);
  if (codexMcp !== null) render([codexMcp]);
  render(mods);
  render(ray);

  if (config !== undefined) {
    console.log("repo roots");
    for (const root of config.repoRoots) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one stat per configured root, printed in order as it goes
        const info = await stat(root);
        if (info.isDirectory()) ok(root);
        else fail(`${root} is not a directory`);
      } catch {
        fail(`${root} does not exist`);
      }
    }

    // The backend owns its own preflight — the tmux one checks its binaries and
    // probes the server; a replacement reports whatever it depends on instead.
    console.log("backend");
    render(await createBackend(config, { home: homedir() }).doctor());

    if (config.custodian !== undefined) {
      console.log("custodian");
      render(await custodianChecks({ config, home: homedir(), platform: process.platform }));
    }

    if (config.adapters !== undefined && Object.keys(config.adapters).length > 0) {
      console.log("adapters");
      const [daemonPid, view] = await Promise.all([livePid(), readAdaptersView()]);
      render(await adapterChecks(config.adapters, { view: view !== null && view.pid === daemonPid ? view : null }));
    }

    console.log("relay");
    if (/^wss?:\/\/.+/u.test(config.relayUrl)) {
      const problem = await checkRelayReachable(config.relayUrl, config.bearerToken);
      if (problem === null) ok(`reachable at ${config.relayUrl}`);
      else warn(`${config.relayUrl}: ${problem} (not deployed yet?)`);
    } else {
      warn("relayUrl not set — skipping reachability");
    }
  }

  console.log("state");
  const state = await loadOrInitState();
  ok(`deviceId ${state.deviceId} (${statePath()})`);
  // The relay's allowlist is a secret doctor cannot read, so this is a pointer, not a check.
  console.log("        to let this machine lead the scheduler, add its deviceId to the relay's SCHEDULER_LEADERS");
  const source = await readSource();
  if (source === null) warn("checkout version unreadable — not a git checkout? version reporting stays off");
  else ok(`checkout ${describeCheckout(source)}`);
  const elsewhere = await servedElsewhere();
  if (elsewhere !== null) {
    warn(`the running daemon runs from ${tildify(elsewhere)}, not this checkout — update that clone`);
  }

  render(await auditLogChecks(await auditLogPath()));

  console.log("service");
  render(await doctorServiceChecks());
  render(await localSocketChecks());
  if (keyReadable !== null) render(await mcpFleetChecks(keyReadable));
  render(await pskStoreChecks());

  if (failed) process.exit(1);
}

export const INSTALL_USAGE =
  `${usageLine("install")}\n` +
  "  --system  install the root-owned system unit that systemd delivers the TPM-sealed PSK to\n" +
  "            (systemd >= 256; needs sudo — see docs/psk.md)";

export interface InstallCliArgs {
  readonly system: boolean;
  readonly user?: string;
  readonly stateDir?: string;
  readonly pathEnv?: string;
}

/** Exported for tests, like `parseSpawnArgs`. Shared by `install` and `uninstall`, which take the same scope flags. */
export function parseInstallArgs(argv: readonly string[]): InstallCliArgs {
  let system = false;
  let user: string | undefined;
  let stateDir: string | undefined;
  let pathEnv: string | undefined;
  let expect: "user" | "state-dir" | "path" | null = null;
  for (const arg of argv) {
    if (expect === "user") user = arg;
    else if (expect === "state-dir") stateDir = arg;
    else if (expect === "path") pathEnv = arg;
    else if (arg === "--system") {
      system = true;
      continue;
    } else if (arg === "--user") {
      expect = "user";
      continue;
    } else if (arg === "--state-dir") {
      expect = "state-dir";
      continue;
    } else if (arg === "--path") {
      expect = "path";
      continue;
    } else {
      throw new Error(INSTALL_USAGE);
    }
    expect = null;
  }
  // A flag left waiting for its value would otherwise install a unit recording
  // an empty PATH or the wrong user.
  if (expect !== null) throw new Error(INSTALL_USAGE);
  if (!system && (user ?? stateDir ?? pathEnv) !== undefined) {
    throw new Error(`those flags only apply to \`install --system\`\n${INSTALL_USAGE}`);
  }
  return {
    system,
    ...(user !== undefined ? { user } : {}),
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(pathEnv !== undefined ? { pathEnv } : {}),
  };
}

export async function cmdInstall(argv: readonly string[] = []): Promise<void> {
  const args = parseInstallArgs(argv);
  if (args.system) return cmdInstallSystem(args);
  const result = await installService();
  console.log(`installed and started the service (${result.target})`);
  for (const note of result.notes) console.log(`note: ${note}`);
  // The service embeds the absolute main.ts path, so it never needs the name —
  // but every follow-up this CLI prints does, so say so now rather than let
  // `seance restart` be the first discovery.
  const onPath = await cliOnPath();
  if (onPath.level !== "ok") console.log(`note: ${onPath.message}`);
  console.log(`logs: ${logPath()}`);
}

/**
 * No `cliOnPath()` note and no `logPath()`: both answer for root here, and the
 * unit's log path is the target user's — `installSystemService` reports it.
 */
async function cmdInstallSystem(args: InstallCliArgs): Promise<void> {
  const result = await installSystemService({
    ...(args.user !== undefined ? { user: args.user } : {}),
    ...(args.stateDir !== undefined ? { stateDir: args.stateDir } : {}),
    ...(args.pathEnv !== undefined ? { pathEnv: args.pathEnv } : {}),
  });
  console.log(`installed and started the system unit (${result.target})`);
  for (const note of result.notes) console.log(`note: ${note}`);
}

/**
 * Removes this machine from the relay's registry on the way out, so the app
 * stops listing a machine that no longer runs a daemon. Never fatal: the service is
 * already gone by the time this runs, and an unreachable relay or a config
 * cleared ahead of the uninstall must not make `uninstall` look like it failed.
 * `readState`, not `loadOrInitState` — asking who this machine was must not
 * answer by minting an identity on a machine that never ran the daemon.
 */
async function deregisterFromRelay(): Promise<void> {
  const state = await readState();
  if (state === null) {
    console.log("note: no state file, so nothing was registered under this machine");
    return;
  }
  let config: Config;
  try {
    config = await loadConfig();
  } catch (err) {
    console.log(`note: could not read the config, so the relay still lists this machine (${String(err)})`);
    return;
  }
  const outcome = await deregisterMachine(config, state.deviceId);
  if (outcome.kind === "forgotten") console.log("removed this machine from the relay's registry");
  else if (outcome.kind === "absent") console.log("note: the relay's registry did not list this machine");
  else if (outcome.kind === "connected") {
    console.log("note: the relay still holds a socket for this machine — remove it in the app once it drops");
  } else console.log(`note: the relay still lists this machine (${outcome.detail}) — remove it in the app`);
}

export async function cmdUninstall(argv: readonly string[] = []): Promise<void> {
  if (parseInstallArgs(argv).system) {
    const systemNotes = await uninstallSystemService();
    console.log("system unit stopped and removed");
    for (const note of systemNotes) console.log(`note: ${note}`);
    // Not deregistered from here: as root, the relay URL and token belong to the
    // target user's config, and nothing under `--system` may read the ambient
    // environment for a value that answers for the wrong user.
    console.log("note: the relay still lists this machine — remove it in the app, on the bin beside its row");
    return;
  }
  const notes = await uninstallService();
  console.log("service stopped and removed");
  for (const note of notes) console.log(`note: ${note}`);
  // Ordered after the service is down: the relay refuses to forget a machine it
  // still holds a socket for.
  await deregisterFromRelay();
  // link is opt-in, unlinking is not: a name left behind would outlive the
  // checkout the user is presumably about to delete.
  const { removed } = await removeLinks(process.env.PATH ?? "", await resolvedMain());
  for (const file of removed) console.log(`unlinked ${file}`);
}

export async function cmdLink(argv: readonly string[]): Promise<void> {
  const main = await resolvedMain();
  const result = await createLink(process.env.PATH ?? "", homedir(), main, argv[0]);
  if (result.status === "already") console.log(`already linked: ${result.file} → ${main}`);
  else if (result.status === "repointed") console.log(`repointed ${result.file}: was ${result.previous}, now ${main}`);
  else console.log(`linked ${result.file} → ${main}`);
  // The CLI was `seanced` before the rename; its link to this checkout would linger as a second name.
  const legacy = await removeLinks(process.env.PATH ?? "", main, [LEGACY_CLI_NAME]);
  for (const file of legacy.removed) console.log(`removed ${file} (the CLI's old name)`);
  if (Bun.which(CLI_NAME) === null) {
    console.log(`note: ${result.file} still doesn't resolve — is its dir actually on PATH in this shell?`);
  }
}

export async function cmdUnlink(): Promise<void> {
  const { removed, kept } = await removeLinks(process.env.PATH ?? "", await resolvedMain());
  for (const file of removed) console.log(`removed ${file}`);
  for (const entry of kept) console.log(`left ${entry.file} → ${entry.target} — not this checkout's, remove it there`);
  if (removed.length === 0 && kept.length === 0) console.log("nothing linked");
}

export async function cmdRestart(): Promise<void> {
  await restartService();
  console.log("restarted");
}

/**
 * What an announce does, from a shell: fast-forward the clone the live daemon serves from (this
 * one when none runs), install, restart. The same refusals hold — a dirty, re-branched or diverged
 * checkout is left alone — and the restart is `seance restart`'s, not the self-update's exit.
 */
export async function cmdUpdate(argv: readonly string[]): Promise<void> {
  if (argv.length > 0) throw new Error(usageLine("update"));
  const runtime = await readRuntime();
  const alive = runtime !== null && pidAlive(runtime.pid);
  const root = servingRoot(runtime, alive) ?? trimRoot(checkoutRoot());
  const servingSha = alive && typeof runtime?.sha === "string" ? runtime.sha : null;
  console.log(`updating ${tildify(root)}`);
  const result = await updateNow({
    root,
    sink: cliSink,
    servingSha,
    effects: { ...defaultUpdateEffects(), restart: restartService },
  });
  const detail = result.detail === undefined ? "" : ` — ${result.detail}`;
  if (result.outcome === "ok") {
    console.log(`updated${detail}; restarted`);
    return;
  }
  if (result.outcome === "current") {
    console.log(
      result.restarted
        ? `already current; restarted the daemon onto ${tildify(root)}'s HEAD`
        : "already current — nothing to do",
    );
    return;
  }
  console.error(`update ${result.outcome}${detail}`);
  process.exit(1);
}

export async function cmdSessions(): Promise<void> {
  const backend = createBackend(await loadConfig(), { home: homedir() });
  const state = await loadOrInitState();
  const sessions = await backend.sessions(state.repos);
  // The id first: it is what `seance despawn` takes.
  for (const s of sessions) {
    console.log(`${(s.id ?? "-").padEnd(6)} ${s.window.padEnd(30)} ${(s.repo ?? "-").padEnd(20)} ${s.path}`);
  }
  console.log(`\n${sessions.length} running claude session${sessions.length === 1 ? "" : "s"}`);
}

/** Shape complaint as a sentence fragment, or null when the value is a 32-byte base64 key. */
function pskShapeProblem(value: string): string | null {
  let byteLength: number;
  try {
    byteLength = fromBase64(value).byteLength;
  } catch {
    return "is not valid base64";
  }
  return byteLength === 32 ? null : `decodes to ${byteLength} bytes, need 32`;
}

/**
 * Cooked-mode line read with echo off. On macOS `security` owns its own
 * prompt, but DPAPI has no prompt, so on WSL the key is read here; stty
 * inherits our tty via stdin, which beats hand-rolling raw-mode juggling.
 */
async function readLineNoEcho(): Promise<string> {
  await Bun.spawn(["stty", "-echo"], { stdin: "inherit" }).exited;
  try {
    let buffer = "";
    for await (const chunk of process.stdin) {
      buffer += String(chunk);
      const newline = buffer.indexOf("\n");
      if (newline !== -1) return buffer.slice(0, newline);
    }
    return buffer;
  } finally {
    await Bun.spawn(["stty", "echo"], { stdin: "inherit" }).exited;
    console.log();
  }
}

/**
 * One-time setup, at the machine or over SSH. Where the store owns a prompt
 * (macOS `security`) an interactive run hands it the terminal, so the key
 * lands in neither argv nor shell history and never transits this process.
 * Otherwise — a pipe, or a promptless blob store — the value passes through
 * here before crossing to the store as stdin data, still never argv.
 *
 * Validated before storing on every path: an import updates in place, and a
 * bad pipe (empty output, an `op` error message) must not clobber a good entry.
 */
async function runPskImport(store: PskStore): Promise<void> {
  const tty = process.stdin.isTTY === true;
  console.log(store.intro);
  let psk: string | null = null;
  if (store.prompted !== undefined && tty) {
    console.log(store.prompted.notice);
    await store.prompted.run();
  } else {
    if (tty) console.log("paste the base64 value (it will not echo):");
    psk = tty ? (await readLineNoEcho()).trim() : (await new Response(Bun.stdin.stream()).text()).trim();
    const problem = pskShapeProblem(psk);
    if (problem !== null) {
      console.error(`${tty ? "value" : "piped value"} ${problem} — nothing stored`);
      process.exit(1);
    }
    await store.importValue(psk);
  }

  // The store's own prompt swallows the value, so a prompted import can only
  // check what came back is a usable key; the rest also check it is *the* key.
  const stored = await store.read();
  if (stored === null || (psk !== null && stored !== psk)) {
    console.error(`\nstored, but reading it back failed — ${store.readBackHint}`);
    process.exit(1);
  }
  const storedProblem = pskShapeProblem(stored);
  if (storedProblem !== null) {
    console.error(`\nstored value ${storedProblem} — re-run with the right key`);
    process.exit(1);
  }
  console.log(`\nstored — fingerprint ${await pskFingerprint(stored)}`);
  console.log(`now clear "psk" in ${configPath()} so the daemon reads ${store.clearHint}, then \`seance restart\``);
}

export async function cmdPskImport(): Promise<void> {
  const store = await availablePskStore();
  if (store !== null) return runPskImport(store);
  console.error(`no platform key store here (no usable TPM) — the psk stays in ${configPath()}, keep it mode 0600`);
  // A piped value is an explicit request to store a secret, so losing it must
  // not look like success; an interactive invocation has read nothing yet.
  process.exit(process.stdin.isTTY ? 0 : 1);
}

/**
 * Claude registration is delegated to `claude mcp add/remove` rather than editing
 * ~/.claude.json — Claude Code owns that schema. Registered as PATH-resolved bun
 * plus this checkout's main.ts (the same target `link` points at), so it tracks a
 * git pull and a bun upgrade alike, and works whether or not `seanced` is on PATH.
 * Once per exclave (`userScopeTargets`): a user-scope entry reaches one config dir.
 */
export async function cmdMcp(rest: readonly string[]): Promise<void> {
  const [sub, flag] = rest;
  if (sub === undefined) return runMcpServer();
  if ((sub !== "install" && sub !== "uninstall") || rest.length > 2 || (flag !== undefined && flag !== "--codex")) {
    throw new Error(usageLine("mcp"));
  }
  if (flag === "--codex") return configureCodexMcp(sub);
  const claude = Bun.which("claude");
  if (claude === null) throw new Error("claude not on PATH — install Claude Code first");
  const { present, missing } = await userScopeTargets();
  for (const target of missing) console.log(`skipped ${target.label} — ${target.configDir} does not exist yet`);
  const remove = [claude, "mcp", "remove", "--scope", "user", "seance"];
  const add = [claude, "mcp", "add", "--scope", "user", "seance", "--", resolvedBun(), await resolvedMain(), "mcp"];
  const failures: string[] = [];
  // Sequential: each `claude` rewrites its own .claude.json only, but one at a
  // time keeps the output in exclave order and the failure list readable.
  for (const target of present) {
    // `claude mcp add` refuses a name already in the config, and the machines that
    // most need re-registering — a recorded interpreter that has moved — are exactly
    // the registered ones. So clear first: the same bootout-before-bootstrap shape
    // `install` uses for launchd. Failure is ignored (nothing registered yet is the
    // common case); a failing `add` after a clean remove reports itself below.
    // oxlint-disable-next-line no-await-in-loop -- see above
    if (sub === "install") await exec(remove, { env: target.env });
    // oxlint-disable-next-line no-await-in-loop
    const result = await exec(sub === "install" ? add : remove, { timeoutMs: 30_000, env: target.env });
    if (result.exitCode === 0) {
      console.log(`${sub === "install" ? "registered in" : "removed from"} ${target.label}`);
      continue;
    }
    // Uninstall reaches exclaves that never had the entry. Matching Claude's text is
    // brittle, but a miss only degrades to reporting a failure, as before exclaves.
    if (sub === "uninstall" && /No MCP server named/u.test(result.stdout + result.stderr)) {
      console.log(`nothing registered in ${target.label}`);
      continue;
    }
    failures.push(`${target.label}: claude mcp ${sub === "install" ? "add" : "remove"}: ${execFailure(result)}`);
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
  console.log(
    sub === "install"
      ? "Claude Code sessions can now list machines, query sessions, and spawn via the relay — running ones need a restart"
      : "Claude Code no longer loads the séance MCP server",
  );
}

export const MOD_USAGE = usageLine("mod");

/** Same shape as `parseRaycastArgs`. Exported for tests. */
export function parseModArgs(argv: readonly string[]): "install" | "uninstall" {
  const [sub, ...extra] = argv;
  if (sub === undefined) throw new Error(`seance mod needs a subcommand\n${MOD_USAGE}`);
  if (sub !== "install" && sub !== "uninstall") throw new Error(`unknown mod subcommand "${sub}"\n${MOD_USAGE}`);
  if (extra.length > 0) throw new Error(`mod ${sub} takes no arguments\n${MOD_USAGE}`);
  return sub;
}

/**
 * The clone a live daemon runs from when it is not this CLI's, else null. Realpath'd both sides: a symlinked path to
 * this clone is still this clone.
 */
async function servedElsewhere(): Promise<string | null> {
  const runtime = await readRuntime();
  const serving = servingRoot(runtime, runtime !== null && pidAlive(runtime.pid));
  if (serving === null) return null;
  const real = (path: string): Promise<string> => realpath(path).catch(() => path);
  return (await real(serving)) === (await real(trimRoot(checkoutRoot()))) ? null : serving;
}

/** Like `mcp install`, Claude's own CLI does the writing — see claude-mod.ts. */
export async function cmdMod(argv: readonly string[]): Promise<void> {
  if (parseModArgs(argv) === "install") {
    // The marketplace is one per exclave and read in place: an install from another clone repoints every exclave's
    // mods at it, so each new session loads that clone's mods (one it lacks, silently not at all) beside a daemon
    // running this one's (DESIGN.md, "Claude Code mods").
    const elsewhere = await servedElsewhere();
    if (elsewhere !== null) {
      throw new Error(
        `the running daemon runs from ${tildify(elsewhere)}, not this checkout — run \`seance mod install\` from that clone`,
      );
    }
    await installMods((line) => console.log(line));
    console.log("read in place from this checkout: new sessions pick it up, running ones on /reload-plugins");
    return;
  }
  await uninstallMods((line) => console.log(line));
}

export const RAYCAST_USAGE = usageLine("raycast");

/**
 * Allow-listed like `mcp`'s, but with no bare-invocation mode: `mcp` alone
 * serves the MCP server, while `raycast` alone would name no action at all.
 * Exported for tests.
 */
export function parseRaycastArgs(argv: readonly string[]): "install" | "uninstall" {
  const [sub, ...extra] = argv;
  if (sub === undefined) throw new Error(`seance raycast needs a subcommand\n${RAYCAST_USAGE}`);
  if (sub !== "install" && sub !== "uninstall") {
    throw new Error(`unknown raycast subcommand "${sub}"\n${RAYCAST_USAGE}`);
  }
  if (extra.length > 0) throw new Error(`raycast ${sub} takes no arguments\n${RAYCAST_USAGE}`);
  return sub;
}

/**
 * Like `mcp install`, the other tool's own CLI does the writing: `ray build`
 * typechecks and bundles, `ray develop` performs the import. Nothing here
 * touches Raycast's extensions directory or its registry — see DESIGN.md.
 */
export async function cmdRaycast(argv: readonly string[]): Promise<void> {
  if (parseRaycastArgs(argv) === "install") {
    const result = await installExtension((line) => console.log(line));
    for (const warning of result.warnings) console.log(`warn: ${warning}`);
    if (!result.imported) {
      // The warning above already said what happened; printing the success line
      // and exiting 0 on top of it would be the lie.
      console.error(`nothing was imported into ${result.path} — see the warning above`);
      process.exitCode = 1;
      return;
    }
    console.log(`imported "${result.name}" — Raycast can now spawn a session on any paired machine, from a hotkey`);
    console.log("re-run this after a `git pull`: nothing else rebuilds the imported copy");
    return;
  }
  const { removed, wasImported } = await uninstallExtension();
  for (const path of removed) console.log(`removed ${path}`);
  if (!wasImported) console.log("nothing imported into Raycast");
  // The one step this cannot do: the import is recorded in Raycast's own
  // encrypted sqlite, which nothing outside the app may write.
  console.log("Raycast still lists Séance until you remove it in Manage Extensions (⌘⇧E) — it cannot be done here");
}
