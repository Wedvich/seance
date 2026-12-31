import { watch } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import {
  ADAPTER_NAME_PATTERN,
  ADAPTERS_MAX,
  EFFORTS,
  isAdapterName,
  isEffort,
  isRecord,
  isTraitName,
  TASK_REQUEST_LIMITS,
  TRAIT_LIMITS,
  MESSAGE_KINDS,
  TRAIT_NAME_PATTERN,
  type Effort,
  type MessageKind,
} from "@seance/shared";
import { EXCLAVE_NAME } from "./exclaves.ts";
import { log } from "./log.ts";
import { configPath, expandTilde } from "./paths.ts";
import { pskStores, type PskStore, type PskStoreSource } from "./psk-store.ts";

export interface Config {
  readonly name: string;
  readonly relayUrl: string;
  readonly bearerToken: string;
  /** Empty is legitimate on macOS, WSL, and Linux with a TPM: `loadPsk` then reads the platform store. */
  readonly psk: string;
  /** Tilde-expanded parent roots scanned for repos at depth 2. */
  readonly repoRoots: readonly string[];
  /** tmux session group daemon-spawned windows land in. */
  readonly tmuxSession: string;
  /**
   * Appended to the remote-control session name as ` (tag)`, so the Claude UIs
   * say which machine a session is on. Absent means no suffix — never inferred
   * from `name`, which is a display string and makes an ugly tag.
   */
  readonly machineTag?: string;
  /**
   * `seance reap`'s settings; absent means the defaults, with the schedule off. Always set under `custodian`, whose
   * defaults (`CUSTODIAN_REAP_DEFAULTS`) fill the fields the key leaves out.
   */
  readonly reap?: ReapConfig;
  /** Present when the machine's config carries a `custodian` key (docs/custodian.md, C2). */
  readonly custodian?: CustodianConfig;
  /** The `/usage` refresh's settings; absent means the defaults. */
  readonly quota?: QuotaConfig;
  /** Auth health's settings (`auth-health.ts`); absent means the defaults. */
  readonly authHealth?: AuthHealthConfig;
  /**
   * Traits this machine declares about itself (DESIGN.md, "Traits"): the only place one is
   * ever declared, so no frame, client or other machine can make this one claim anything.
   */
  readonly traits?: TraitsConfig;
  /**
   * Adapters this machine runs (DESIGN.md, "Adapters"): the only place one is ever declared, so no frame, client or
   * other machine can make this one run a program.
   */
  readonly adapters?: AdaptersConfig;
  /**
   * Codex on this machine (DESIGN.md, Daemon, "Codex login"): present means the daemon keeps a Codex home and probes
   * its login; absent means no Codex here (no probe, `logins: []`). Only this file sets it, never a frame.
   */
  readonly codex?: CodexConfig;
}

/** Trait name → where it applies. `exclaves` absent means every exclave of this machine. */
export type TraitsConfig = Readonly<Record<string, TraitScope>>;

export interface TraitScope {
  readonly exclaves?: readonly string[];
  readonly probe?: TraitProbeConfig;
  /** Ask the leader to prefer other machines for tasks that don't require this trait: a score penalty, never a filter. Stored only when true. */
  readonly keepFree?: true;
}

/**
 * A trait's health probe (`trait-probes.ts`): an argv array run as the daemon's user with the
 * env a session gets, never through a shell. Exit 0 is healthy, any other exit failing, and a
 * timeout or a spawn failure unknown (which still routes).
 */
export interface TraitProbeConfig {
  readonly argv: readonly string[];
  readonly everyMinutes: number;
  readonly timeoutSeconds: number;
}

export const TRAIT_PROBE_DEFAULTS = { everyMinutes: 30, timeoutSeconds: 10 } as const;

/** Five minutes is the floor (a probe is a command to run, not a poll); the cap keeps a day-long probe inside a 32-bit `setTimeout` and catches a milliseconds typo. */
export const TRAIT_PROBE_LIMITS = {
  argvWords: 32,
  wordLength: 1024,
  minEveryMinutes: 5,
  maxEveryMinutes: 1440,
  minTimeoutSeconds: 1,
  maxTimeoutSeconds: 30,
} as const;

/**
 * Strict, as `parseAuthHealth` is: a trait dropped silently would route work away from (or, worse,
 * onto) a machine on the strength of a typo. Any mistake fails the load, naming where.
 */
function parseTraits(raw: unknown, path: string): TraitsConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new TypeError(`config at ${path}: "traits" must be an object`);
  const names = Object.keys(raw);
  if (names.length > TRAIT_LIMITS.perMachine) {
    throw new TypeError(`config at ${path}: "traits" names ${names.length} traits; at most ${TRAIT_LIMITS.perMachine}`);
  }
  const traits: Record<string, TraitScope> = {};
  for (const name of names) {
    if (!isTraitName(name)) {
      throw new TypeError(`config at ${path}: "traits.${name}" is not a trait name (${TRAIT_NAME_PATTERN})`);
    }
    const scope = raw[name];
    if (!isRecord(scope)) throw new TypeError(`config at ${path}: "traits.${name}" must be an object`);
    for (const key of Object.keys(scope)) {
      if (key === "exclaves" || key === "probe" || key === "keepFree") continue;
      throw new TypeError(
        `config at ${path}: unknown key "traits.${name}.${key}" (the keys are "exclaves", "probe" and "keepFree")`,
      );
    }
    const probe = parseTraitProbe(scope["probe"], path, name);
    const keepFreeRaw = scope["keepFree"];
    if (keepFreeRaw !== undefined && typeof keepFreeRaw !== "boolean") {
      throw new TypeError(`config at ${path}: "traits.${name}.keepFree" must be true or false`);
    }
    const extras = {
      ...(probe === undefined ? {} : { probe }),
      ...(keepFreeRaw === true ? { keepFree: true as const } : {}),
    };
    const exclaves = scope["exclaves"];
    if (exclaves === undefined) {
      traits[name] = extras;
      continue;
    }
    const valid =
      Array.isArray(exclaves) &&
      exclaves.length > 0 &&
      exclaves.every((id) => typeof id === "string" && EXCLAVE_NAME.test(id)) &&
      new Set(exclaves).size === exclaves.length;
    if (!valid) {
      throw new TypeError(
        `config at ${path}: "traits.${name}.exclaves" must be a non-empty array of distinct exclave names ("default" or one from ~/.exclaves)`,
      );
    }
    traits[name] = { exclaves: [...exclaves], ...extras };
  }
  return traits;
}

function parseTraitProbe(raw: unknown, path: string, name: string): TraitProbeConfig | undefined {
  if (raw === undefined) return undefined;
  const at = `config at ${path}: "traits.${name}.probe`;
  if (!isRecord(raw)) throw new TypeError(`${at}" must be an object`);
  for (const key of Object.keys(raw)) {
    if (key === "argv" || key === "everyMinutes" || key === "timeoutSeconds") continue;
    throw new TypeError(
      `config at ${path}: unknown key "traits.${name}.probe.${key}" (the keys are "argv", "everyMinutes" and "timeoutSeconds")`,
    );
  }
  const limits = TRAIT_PROBE_LIMITS;
  const argv = raw["argv"];
  const word = (w: unknown): w is string =>
    typeof w === "string" && w.length > 0 && w.length <= limits.wordLength && !w.includes("\0");
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > limits.argvWords || !argv.every(word)) {
    throw new TypeError(
      `${at}.argv" must be a non-empty array of at most ${limits.argvWords} strings, each 1–${limits.wordLength} characters and free of NUL`,
    );
  }
  const [program = ""] = argv;
  // A relative path has no cwd contract to resolve against; a bare name resolves through PATH at each run.
  if (!isAbsolute(program) && program.includes("/")) {
    throw new TypeError(`${at}.argv[0]" must be an absolute path or a bare program name found on PATH`);
  }
  const every = "everyMinutes" in raw ? raw["everyMinutes"] : TRAIT_PROBE_DEFAULTS.everyMinutes;
  if (
    typeof every !== "number" ||
    !Number.isInteger(every) ||
    every < limits.minEveryMinutes ||
    every > limits.maxEveryMinutes
  ) {
    throw new TypeError(
      `${at}.everyMinutes" must be a whole number of minutes, ${limits.minEveryMinutes}–${limits.maxEveryMinutes}`,
    );
  }
  const timeout = "timeoutSeconds" in raw ? raw["timeoutSeconds"] : TRAIT_PROBE_DEFAULTS.timeoutSeconds;
  if (
    typeof timeout !== "number" ||
    !Number.isInteger(timeout) ||
    timeout < limits.minTimeoutSeconds ||
    timeout > limits.maxTimeoutSeconds
  ) {
    throw new TypeError(
      `${at}.timeoutSeconds" must be a whole number of seconds, ${limits.minTimeoutSeconds}–${limits.maxTimeoutSeconds}`,
    );
  }
  return { argv: [...argv], everyMinutes: every, timeoutSeconds: timeout };
}

/** Adapter name → how it runs (DESIGN.md, "Adapters"). */
export type AdaptersConfig = Readonly<Record<string, AdapterConfig>>;

export interface AdapterConfig {
  /** Run as given, never through a shell; `argv[0]` an absolute path or a bare name resolved through PATH at each start. */
  readonly argv: readonly string[];
  /** The kinds it may deliver (3b); `request` is the owner's opt-in. */
  readonly kinds: readonly MessageKind[];
  /** The repos (scan-set names) whose sessions it sees and reaches; absent, every session on the machine. */
  readonly repos?: readonly string[];
  /** The adapter checkout's commit at `seance adapter add`, when it is a git checkout: `doctor` warns once it moves. */
  readonly commit?: string;
  /** The directory `seance adapter add` read `seance-adapter.json` from: what `doctor` checks the manifest and commit in. */
  readonly dir?: string;
  /**
   * When `seance adapter add` wrote the entry (ISO 8601). Part of the subscriptions' fingerprint, so an add under the
   * same name ends that name's subscriptions at the next start even when the argv and commit are unchanged.
   */
  readonly added?: string;
}

export const ADAPTER_DEFAULT_KINDS: readonly MessageKind[] = ["note", "question"];

const ADAPTER_KEYS = ["argv", "kinds", "repos", "commit", "dir", "added"];
export const ADAPTER_ARGV_LIMITS = { words: 32, wordLength: 4096 } as const;
/** `Date.prototype.toISOString`'s form, the one `seance adapter add` writes. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

/**
 * Strict, as `parseTraits` is: an adapter is declared only here, so any mistake fails the load, naming where, rather
 * than running a program the owner did not quite name.
 */
function parseAdapters(raw: unknown, path: string): AdaptersConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new TypeError(`config at ${path}: "adapters" must be an object`);
  const names = Object.keys(raw);
  if (names.length > ADAPTERS_MAX) {
    throw new TypeError(`config at ${path}: "adapters" names ${names.length} adapters; at most ${ADAPTERS_MAX}`);
  }
  const adapters: Record<string, AdapterConfig> = {};
  for (const name of names) {
    const at = `config at ${path}: "adapters.${name}`;
    if (!isAdapterName(name)) throw new TypeError(`${at}" is not an adapter name (${ADAPTER_NAME_PATTERN})`);
    const entry = raw[name];
    if (!isRecord(entry)) throw new TypeError(`${at}" must be an object`);
    for (const key of Object.keys(entry)) {
      if (!ADAPTER_KEYS.includes(key)) {
        throw new TypeError(`${at}.${key}" is not a key (the keys are ${ADAPTER_KEYS.join(", ")})`);
      }
    }
    const argv = entry["argv"];
    const word = (w: unknown): w is string =>
      typeof w === "string" && w.length > 0 && w.length <= ADAPTER_ARGV_LIMITS.wordLength && !w.includes("\0");
    if (!Array.isArray(argv) || argv.length === 0 || argv.length > ADAPTER_ARGV_LIMITS.words || !argv.every(word)) {
      throw new TypeError(
        `${at}.argv" must be a non-empty array of at most ${ADAPTER_ARGV_LIMITS.words} strings, each 1–${ADAPTER_ARGV_LIMITS.wordLength} characters and free of NUL`,
      );
    }
    const [program = ""] = argv;
    if (!isAbsolute(program) && program.includes("/")) {
      throw new TypeError(`${at}.argv[0]" must be an absolute path or a bare program name found on PATH`);
    }
    const kinds = "kinds" in entry ? entry["kinds"] : ADAPTER_DEFAULT_KINDS;
    const isKind = (k: unknown): k is MessageKind => (MESSAGE_KINDS as readonly unknown[]).includes(k);
    if (!Array.isArray(kinds) || !kinds.every(isKind) || new Set(kinds).size !== kinds.length) {
      throw new TypeError(`${at}.kinds" must be an array of distinct kinds from ${MESSAGE_KINDS.join(", ")}`);
    }
    const repos = entry["repos"];
    const repoName = (r: unknown): r is string => typeof r === "string" && r !== "" && r.length <= 256;
    if (
      repos !== undefined &&
      (!Array.isArray(repos) || !repos.every(repoName) || new Set(repos).size !== repos.length)
    ) {
      throw new TypeError(`${at}.repos" must be an array of distinct repo names`);
    }
    const commit = entry["commit"];
    if (commit !== undefined && (typeof commit !== "string" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(commit))) {
      throw new TypeError(`${at}.commit" must be a full git commit sha`);
    }
    const dir = entry["dir"];
    if (dir !== undefined && (typeof dir !== "string" || !isAbsolute(dir) || dir.length > 4096 || dir.includes("\0"))) {
      throw new TypeError(`${at}.dir" must be an absolute path`);
    }
    const added = entry["added"];
    if (
      added !== undefined &&
      (typeof added !== "string" || !ISO_INSTANT.test(added) || !Number.isFinite(Date.parse(added)))
    ) {
      throw new TypeError(`${at}.added" must be an ISO 8601 time (as \`seance adapter add\` writes it)`);
    }
    adapters[name] = {
      argv: [...argv],
      kinds: [...kinds],
      ...(repos === undefined ? {} : { repos: repos.filter(repoName) }),
      ...(commit === undefined ? {} : { commit }),
      ...(dir === undefined ? {} : { dir }),
      ...(added === undefined ? {} : { added }),
    };
  }
  return adapters;
}

/** How a Codex session may leave its sandbox (docs/codex.md D5): this machine's own word, never a frame's. */
export interface CodexConfig {
  readonly approvalPolicy: CodexApprovalPolicy;
  readonly sandbox: CodexSandbox;
  readonly approvalsReviewer: CodexApprovalsReviewer;
}

export const CODEX_APPROVAL_POLICIES = ["untrusted", "on-request", "never"] as const;
export type CodexApprovalPolicy = (typeof CODEX_APPROVAL_POLICIES)[number];
/** `danger-full-access` is refused, never offered: a session out of every sandbox is not Séance's to grant. */
export const CODEX_SANDBOXES = ["read-only", "workspace-write"] as const;
export type CodexSandbox = (typeof CODEX_SANDBOXES)[number];
export const CODEX_APPROVALS_REVIEWERS = ["user", "auto_review"] as const;
export type CodexApprovalsReviewer = (typeof CODEX_APPROVALS_REVIEWERS)[number];

export const CODEX_DEFAULTS: CodexConfig = {
  approvalPolicy: "on-request",
  sandbox: "workspace-write",
  approvalsReviewer: "auto_review",
};

const CODEX_KEYS = Object.keys(CODEX_DEFAULTS);

/** Strict, as `parseAdapters` is: a mistake fails the load, naming where, rather than running Codex looser than named. */
function parseCodex(raw: unknown, path: string): CodexConfig | undefined {
  if (raw === undefined) return undefined;
  const at = `config at ${path}: "codex`;
  if (!isRecord(raw)) throw new TypeError(`${at}" must be an object (an empty one takes the defaults)`);
  for (const key of Object.keys(raw)) {
    if (!CODEX_KEYS.includes(key))
      throw new TypeError(`${at}.${key}" is not a key (the keys are ${CODEX_KEYS.join(", ")})`);
  }
  const pick = <T extends string>(key: keyof CodexConfig, allowed: readonly T[]): T => {
    const value = key in raw ? raw[key] : CODEX_DEFAULTS[key];
    const known = allowed.find((candidate) => candidate === value);
    if (known !== undefined) return known;
    const refused = key === "sandbox" && value === "danger-full-access" ? " (danger-full-access is refused)" : "";
    throw new TypeError(`${at}.${key}" must be one of ${allowed.join(", ")}${refused}`);
  };
  return {
    approvalPolicy: pick("approvalPolicy", CODEX_APPROVAL_POLICIES),
    sandbox: pick("sandbox", CODEX_SANDBOXES),
    approvalsReviewer: pick("approvalsReviewer", CODEX_APPROVALS_REVIEWERS),
  };
}

export interface AuthHealthConfig {
  /**
   * Read the macOS keychain for each exclave's login. Off by default until the item naming and a
   * no-prompt `security -w` read are checked on a Mac; until then a macOS exclave reads `unknown`
   * and nothing is read, a credentials file included (a leftover one is not the keychain login's truth).
   */
  readonly keychain: boolean;
}

function parseAuthHealth(raw: unknown, path: string): AuthHealthConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new TypeError(`config at ${path}: "authHealth" must be an object`);
  for (const key of Object.keys(raw)) {
    if (key === "keychain") continue;
    throw new TypeError(`config at ${path}: unknown key "authHealth.${key}" (the key is "keychain")`);
  }
  const keychain = "keychain" in raw ? raw["keychain"] : false;
  if (typeof keychain !== "boolean")
    throw new TypeError(`config at ${path}: "authHealth.keychain" must be true or false`);
  return { keychain };
}

export interface QuotaConfig {
  /**
   * The spec's `quota.staleAfter`: an exclave's cached quota older than this is
   * refreshed through `claude -p /usage`. Never under 1 — Claude Code's own 60 s
   * debounce, inside which a run moves nothing.
   */
  readonly staleAfterMinutes: number;
}

export const QUOTA_DEFAULTS: QuotaConfig = { staleAfterMinutes: 10 };

function parseQuota(raw: unknown, path: string): QuotaConfig | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError(`config at ${path}: "quota" must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key === "staleAfterMinutes") continue;
    throw new TypeError(`config at ${path}: unknown key "quota.${key}" (the key is "staleAfterMinutes")`);
  }
  const value = "staleAfterMinutes" in obj ? obj["staleAfterMinutes"] : QUOTA_DEFAULTS.staleAfterMinutes;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    throw new TypeError(`config at ${path}: "quota.staleAfterMinutes" must be a number ≥ 1`);
  }
  return { staleAfterMinutes: value };
}

export interface ReapConfig {
  /** How often the daemon reaps on its own; 0 is off, the default. */
  readonly intervalHours: number;
  /** A worktree touched more recently than this is kept. Shared by the CLI and the schedule. */
  readonly minAgeDays: number;
  /**
   * The shorter gate for a merged worktree in a session's scratchpad (`scratchpad.ts`), where the whole tree is read
   * for writes. One session made 28 of 1-5 GB inside 13 hours, so a day is too long (DESIGN.md, "Scratchpad worktrees").
   */
  readonly scratchpadMinAgeHours: number;
}

export const REAP_DEFAULTS: ReapConfig = { intervalHours: 0, minAgeDays: 4, scratchpadMinAgeHours: 6 };
/** With a custodian configured (custodian C35): old worktrees are reap's, so the timer is on and the age gate short. */
export const CUSTODIAN_REAP_DEFAULTS: ReapConfig = { ...REAP_DEFAULTS, intervalHours: 6, minAgeDays: 1 };

/** The custodian seat's settings (docs/custodian.md C2; DESIGN.md, "The custodian's seat"). Every field is optional. */
export interface CustodianConfig {
  /** `--model` for a round: a cheap model, since the round reads and decides little. */
  readonly model: string;
  readonly effort: Effort;
  /** A round starts when a pane has stood idle or unchanged this long, and the last round ended this long ago. */
  readonly everyMinutes: number;
  /** An idle session is a close candidate after this long (read by `close`). */
  readonly closeAfterMinutes: number;
  /** A round still running this long after it started is closed and counted failed. */
  readonly roundTimeoutMinutes: number;
  /** Nudges per session before it is flagged (read by `nudge`). */
  readonly maxNudges: number;
  /** A busy session with an unchanged screen this long may be interrupted (read by `interrupt`). */
  readonly interruptAfterMinutes: number;
  /**
   * `--remote-control` on a round: what the machine card's `Open round` link needs. Off by default, since each round
   * would otherwise push Remote Control's "ready" note to the owner's phone every `everyMinutes`.
   */
  readonly remoteControl: boolean;
}

export const CUSTODIAN_DEFAULTS: CustodianConfig = {
  model: "haiku",
  effort: "low",
  everyMinutes: 15,
  closeAfterMinutes: 15,
  roundTimeoutMinutes: 10,
  maxNudges: 3,
  interruptAfterMinutes: 30,
  remoteControl: false,
};

export const CUSTODIAN_LIMITS = {
  minMinutes: 1,
  maxMinutes: 1440,
  minNudges: 0,
  maxNudges: 20,
} as const;

const CUSTODIAN_MINUTE_FIELDS = [
  "everyMinutes",
  "closeAfterMinutes",
  "roundTimeoutMinutes",
  "interruptAfterMinutes",
] as const;
const CUSTODIAN_KEYS = [
  "model",
  "effort",
  "everyMinutes",
  "closeAfterMinutes",
  "roundTimeoutMinutes",
  "maxNudges",
  "interruptAfterMinutes",
  "remoteControl",
];

/** The key's fields are read here; an unknown key or a bad value throws, naming it. */
function parseCustodian(raw: unknown, path: string): CustodianConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new TypeError(`config at ${path}: "custodian" must be an object`);
  for (const key of Object.keys(raw)) {
    if (CUSTODIAN_KEYS.includes(key)) continue;
    throw new TypeError(`config at ${path}: "custodian" takes only ${CUSTODIAN_KEYS.join(", ")} (got "${key}")`);
  }
  const at = `config at ${path}: "custodian.`;
  const model = "model" in raw ? raw["model"] : CUSTODIAN_DEFAULTS.model;
  if (typeof model !== "string" || model === "" || model.length > TASK_REQUEST_LIMITS.model) {
    throw new TypeError(`${at}model" must be a non-empty string of at most ${TASK_REQUEST_LIMITS.model} characters`);
  }
  const effort = "effort" in raw ? raw["effort"] : CUSTODIAN_DEFAULTS.effort;
  if (!isEffort(effort)) throw new TypeError(`${at}effort" must be one of ${EFFORTS.join(", ")}`);
  const remoteControl = "remoteControl" in raw ? raw["remoteControl"] : CUSTODIAN_DEFAULTS.remoteControl;
  if (typeof remoteControl !== "boolean") throw new TypeError(`${at}remoteControl" must be true or false`);
  const whole = (key: (typeof CUSTODIAN_MINUTE_FIELDS)[number] | "maxNudges", min: number, max: number): number => {
    const value = key in raw ? raw[key] : CUSTODIAN_DEFAULTS[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new TypeError(`${at}${key}" must be a whole number, ${min}–${max}`);
    }
    return value;
  };
  const minutes = (key: (typeof CUSTODIAN_MINUTE_FIELDS)[number]): number =>
    whole(key, CUSTODIAN_LIMITS.minMinutes, CUSTODIAN_LIMITS.maxMinutes);
  return {
    model,
    effort,
    everyMinutes: minutes("everyMinutes"),
    closeAfterMinutes: minutes("closeAfterMinutes"),
    roundTimeoutMinutes: minutes("roundTimeoutMinutes"),
    maxNudges: whole("maxNudges", CUSTODIAN_LIMITS.minNudges, CUSTODIAN_LIMITS.maxNudges),
    interruptAfterMinutes: minutes("interruptAfterMinutes"),
    remoteControl,
  };
}

/** Per field: a `reap` key naming only some keeps `defaults` for the rest, a custodian's included. */
function parseReap(raw: unknown, path: string, defaults: ReapConfig): ReapConfig | undefined {
  if (raw === undefined) return defaults === REAP_DEFAULTS ? undefined : defaults;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError(`config at ${path}: "reap" must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const number = (key: keyof ReapConfig): number => {
    // Absent takes the default; present-but-null is a mistake worth naming.
    const value = key in obj ? obj[key] : defaults[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`config at ${path}: "reap.${key}" must be a number ≥ 0`);
    }
    return value;
  };
  return {
    intervalHours: number("intervalHours"),
    minAgeDays: number("minAgeDays"),
    scratchpadMinAgeHours: number("scratchpadMinAgeHours"),
  };
}

export function configSkeleton(machineName: string): string {
  const skeleton = {
    name: machineName,
    relayUrl: "wss://",
    bearerToken: "",
    psk: "",
    repoRoots: ["~/repos"],
    tmuxSession: "main",
    machineTag: "",
  };
  return `${JSON.stringify(skeleton, null, 2)}\n`;
}

function requireString(raw: Record<string, unknown>, key: string, path: string): string {
  const value = raw[key];
  if (typeof value !== "string") {
    throw new TypeError(`config at ${path}: "${key}" must be a string`);
  }
  return value;
}

/** Validates shape only — empty psk/bearerToken load fine so `doctor` can report them. */
export async function loadConfig(path: string = configPath()): Promise<Config> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new Error(`no config at ${path} — run \`seance init\` first`);
  }
  let raw: unknown;
  try {
    raw = await file.json();
  } catch {
    throw new Error(`config at ${path} is not valid JSON`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError(`config at ${path} must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  const roots = obj["repoRoots"];
  if (!Array.isArray(roots) || roots.length === 0 || roots.some((r) => typeof r !== "string")) {
    throw new TypeError(`config at ${path}: "repoRoots" must be a non-empty array of strings`);
  }
  const custodian = parseCustodian(obj["custodian"], path);
  const reap = parseReap(obj["reap"], path, custodian === undefined ? REAP_DEFAULTS : CUSTODIAN_REAP_DEFAULTS);
  const quota = parseQuota(obj["quota"], path);
  const authHealth = parseAuthHealth(obj["authHealth"], path);
  const traits = parseTraits(obj["traits"], path);
  const adapters = parseAdapters(obj["adapters"], path);
  const codex = parseCodex(obj["codex"], path);
  return {
    ...(adapters === undefined ? {} : { adapters }),
    ...(codex === undefined ? {} : { codex }),
    ...(reap === undefined ? {} : { reap }),
    ...(custodian === undefined ? {} : { custodian }),
    ...(quota === undefined ? {} : { quota }),
    ...(authHealth === undefined ? {} : { authHealth }),
    ...(traits === undefined ? {} : { traits }),
    name: requireString(obj, "name", path),
    relayUrl: requireString(obj, "relayUrl", path),
    bearerToken: requireString(obj, "bearerToken", path),
    psk: requireString(obj, "psk", path),
    repoRoots: (roots as string[]).map(expandTilde),
    tmuxSession: typeof obj["tmuxSession"] === "string" ? (obj["tmuxSession"] as string) : "main",
    machineTag: typeof obj["machineTag"] === "string" ? (obj["machineTag"] as string) : undefined,
  };
}

export type PskSource = "config" | PskStoreSource;

export interface ResolvedPsk {
  readonly psk: string;
  readonly source: PskSource;
}

/**
 * The config field wins, so every machine keeps one code path; an empty field falls
 * back to the platform stores in order, each self-gated on its platform. Null
 * when nothing holds it, which `runnableProblems` reports rather than throwing.
 * `stores` exists so tests can point at names/paths that cannot exist.
 *
 * Every store is *read* regardless of `available()`: the TPM store's read gate
 * is deliberately weaker than its availability probe (`has-tpm2` reports
 * partial under LXC even with a working seal path — verified, see DESIGN.md),
 * so a machine where unsealing works but the probe says no must still resolve its
 * key.
 */
export async function loadPsk(config: Config, stores: readonly PskStore[] = pskStores()): Promise<ResolvedPsk | null> {
  if (config.psk !== "") return { psk: config.psk, source: "config" };
  for (const store of stores) {
    // oxlint-disable-next-line no-await-in-loop -- ordered fallback: the first store holding a key wins
    const psk = await store.read();
    if (psk !== null) return { psk, source: store.source };
  }
  return null;
}

/** Editors and shell redirects both burst several fs events per save; one reload is enough. */
const WATCH_DEBOUNCE_MS = 250;

/** How long to wait before re-arming a watch that errored or could not be established. */
const WATCH_RETRY_MS = 5_000;

/**
 * Watches the config's *directory*, not the file: a tool that writes
 * temp-plus-rename replaces the inode, which a file-level watch stops
 * following after the first save. Unfiltered on purpose — Bun's `fs.watch`
 * reports that rename under the *temp* file's name, on macOS and Linux both,
 * so filtering by filename would miss the case the directory watch exists for.
 * Neighbours in `~/.config/seance` are rare and the caller re-reads and
 * compares anyway. Watcher errors are logged, not thrown — a daemon that can
 * no longer see edits must still relay — but they are also retried: the runtime
 * closes the watcher after an `error` event, so hitting an inotify limit or
 * having the directory replaced wholesale would otherwise end hot reload for
 * the rest of the process while the README still promises it. Repeat failures
 * log once per outage, not once per retry.
 */
export function watchConfigFile(
  onChange: () => void,
  path: string = configPath(),
  debounceMs: number = WATCH_DEBOUNCE_MS,
  retryMs: number = WATCH_RETRY_MS,
): () => void {
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let watcher: ReturnType<typeof watch> | null = null;
  let closed = false;
  let degraded = false;

  const scheduleRetry = (reason: string): void => {
    if (closed) return;
    watcher = null;
    if (!degraded) {
      degraded = true;
      log.error(
        `cannot watch ${path} for changes (${reason}) — config hot reload is off; retrying every ${retryMs / 1000}s`,
      );
    }
    retry = setTimeout(arm, retryMs);
  };

  function arm(): void {
    if (closed) return;
    retry = null;
    try {
      watcher = watch(dirname(path), () => {
        if (debounce !== null) clearTimeout(debounce);
        debounce = setTimeout(onChange, debounceMs);
      });
    } catch (err) {
      scheduleRetry(err instanceof Error ? err.message : String(err));
      return;
    }
    watcher.on("error", (err: Error) => {
      watcher?.close();
      scheduleRetry(err.message);
    });
    if (degraded) {
      degraded = false;
      log.info(`watching ${path} for changes again`);
    }
  }

  arm();

  return (): void => {
    closed = true;
    if (debounce !== null) clearTimeout(debounce);
    if (retry !== null) clearTimeout(retry);
    watcher?.close();
  };
}
