import type { AgentKind, SessionTag } from "./tags.ts";
import type { AutonomyLevel } from "./autonomy.ts";
import type { MessageKind } from "./messages.ts";
import type { Plan, SessionModelEvent, ToolReading } from "./session-events.ts";

export const PROTOCOL_VERSION = 1;

/** Routing id the app uses on the wire; daemons address responses to it. */
export const APP_ID = "app";

/**
 * Broadcast address: the relay fans an envelope addressed here to every
 * registered daemon socket except the sender. One seal reaches all machines —
 * the AAD binds `to`, so a group needs one shared address. Fire-and-forget:
 * no `undeliverable`, nothing correlates a broadcast; receivers allowlist
 * which ops may arrive group-addressed.
 */
export const MACHINES_ID = "machines";

/**
 * The scheduler's wire address. The relay routes an envelope addressed here to
 * whichever daemon it nominated leader (DESIGN.md, Scheduler, "Leadership"), and
 * the leader's app-role leg sends as it, fenced by its term. Reserved like
 * `APP_ID` and `MACHINES_ID`: no daemon may register under it.
 */
export const SCHEDULER_ID = "scheduler";

/**
 * A routing id's bounds: a `deviceId`, a task id, a store key's id part, a
 * store frame's `id`. Each reaches storage keys and logs, so it stays short and
 * boring. The one copy — the relay's frame bounds, `TASK_ID_PATTERN` and
 * `STORE_KEY_PATTERN` derive from it, so a task id is always a valid key part.
 */
export const ROUTING_ID_MAX_LENGTH = 64;

/** A routing id's characters, as a regex character-class body. */
export const ROUTING_ID_CHARS = "A-Za-z0-9._-";

export const ROUTING_ID_PATTERN = new RegExp(`^[${ROUTING_ID_CHARS}]{1,${ROUTING_ID_MAX_LENGTH}}$`, "u");

/**
 * Plaintext `register.roles` values — the one capability the relay itself
 * reads. `scheduler`: the daemon may be nominated leader. `archivist`: the
 * fleet's one history seat (DESIGN.md, "Archivist"), honoured only from the id on
 * the relay's `ARCHIVIST` secret and never beside `scheduler`. `fallback`, only
 * beside `scheduler`: nominate this daemon only when no eligible daemon without
 * it is connected — a closed machine that has emptied (DESIGN.md, "Closing a
 * machine", "A closed, empty machine leads only as a fallback"). Only a v2
 * register (signature over the roles) carries them; the relay acts on no other
 * value, and accepts an unknown one only so the signature covering it still verifies.
 */
export const DAEMON_ROLES = { scheduler: "scheduler", archivist: "archivist", fallback: "fallback" } as const;

export type DaemonRole = (typeof DAEMON_ROLES)[keyof typeof DAEMON_ROLES];

/** `register.roles` entries at most — a bound for the relay, far above the roles there are. */
export const MAX_REGISTER_ROLES = 8;

/**
 * The `/daemon` close reasons a register is refused with: fixed words a daemon
 * matches on, never prose. `unverified`: the signature, key or freshness
 * failed (closed 1000). `roleRefused`: verified, but it claimed `archivist`
 * from an id other than the relay's `ARCHIVIST`, or beside `scheduler`
 * (closed `CLOSE_ROLE_REFUSED`). Neither writes the registry.
 */
export const REGISTER_REFUSALS = {
  unverified: "register unverified",
  roleRefused: "register role-refused",
} as const;

/** WS upgrade paths. Role is fixed by path, so the app sends no register frame. */
export const DAEMON_PATH = "/daemon";
export const APP_PATH = "/app";
/** Browsers cannot set WS headers, so the app passes the bearer token as `?t=`. */
export const TOKEN_PARAM = "t";

/**
 * Close codes (4000–4999 is the app-defined range, used on both legs). A
 * browser cannot read the HTTP status of a failed WS handshake, so `/app`
 * accepts the upgrade and then closes with `CLOSE_BAD_REQUEST` or
 * `CLOSE_UNAUTHORIZED`; both are permanent, so the app must stop reconnecting
 * rather than back off. Daemons read the real 401 from `fetch`, so `/daemon`
 * keeps refusing pre-upgrade; only after the upgrade, on a verified register,
 * does it close with `CLOSE_ROLE_REFUSED`.
 */
export const CLOSE_BAD_REQUEST = 4400;
export const CLOSE_UNAUTHORIZED = 4401;
/** `/daemon`: a verified register claimed a role the relay will not honour from it (`REGISTER_REFUSALS.roleRefused`). */
export const CLOSE_ROLE_REFUSED = 4403;

export const DEFAULT_MODEL = "opus";
export const DEFAULT_EFFORT = "medium";

/** The efforts the clients offer and `claude --effort` takes; the wire keeps `effort` a free string. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export function isEffort(value: unknown): value is Effort {
  return EFFORTS.some((effort) => effort === value);
}

/** The Codex picker stores a family. Only the selected login can resolve it to an advertised model. */
export const CODEX_MODELS = ["astra", "sol", "terra", "luna"] as const;

export function isCodexFamily(value: unknown): value is (typeof CODEX_MODELS)[number] {
  return CODEX_MODELS.some((family) => family === value);
}

/**
 * The efforts each exact Codex model ID takes, from `model/list`'s `supportedReasoningEfforts` on `codex app-server`
 * 0.172.0 (2026-12-20), kept to Séance's `EFFORTS` (Codex's `ultra` is none of them). What a Codex task at effort
 * `max` is checked against (`codexSpecRefusal`): the server takes an effort its model does not list without a word
 * (`ultra` on `gpt-6-luna` ran, 2026-12-20), so this table is the only check, and a model not in it runs no `max`.
 * Keyed by ID, never by one of `CODEX_MODELS`' families: a family resolves at launch to a version this table may not
 * hold, so a family takes no `max`.
 */
export const CODEX_MODEL_EFFORTS = {
  "gpt-6.2-astra": EFFORTS,
  "gpt-6.2-sol": EFFORTS,
  "gpt-6.1-terra": EFFORTS,
  "gpt-6-luna": EFFORTS,
} as const satisfies Record<string, readonly Effort[]>;

/** The entry 0.171.0's `model/list` marks `isDefault`: what a Codex task with no `model` runs. */
export const DEFAULT_CODEX_MODEL = "gpt-6.2-sol";

/**
 * Encrypted envelope — all the relay sees besides routing. The 12-byte GCM
 * IV doubles as the replay nonce; `v|to|from` are bound as AAD so the relay
 * cannot re-address a captured blob.
 */
export interface Envelope {
  readonly v: number;
  readonly to: string;
  readonly from: string;
  /** base64, 12 bytes */
  readonly iv: string;
  /** base64, ciphertext + 16-byte GCM tag */
  readonly ct: string;
}

/**
 * Layer 1: plaintext daemon→relay frames. Heartbeats are the literal strings
 * "ping"/"pong" (not JSON) so DO auto-response can answer without waking.
 */
export type DaemonFrame =
  | {
      readonly t: "register";
      readonly deviceId: string;
      readonly info: Envelope;
      /** base64 raw ML-DSA-65 public key; `deviceId` is its SHA-256 (`shared/src/identity.ts`). */
      readonly key: string;
      /** Signing time, ms — the relay refuses one outside `REGISTER_FRESHNESS_MS`. */
      readonly ts: number;
      /**
       * base64 signature made with `key`: over `deviceId`, `ts` and `roles` when
       * `roles` is present (v2), over `deviceId` and `ts` alone when it is not
       * (v1, which registers a daemon with no roles).
       */
      readonly sig: string;
      /**
       * What the relay may nominate this daemon for (`DaemonRole`). Plaintext
       * because the relay must read it, signed because it acts on it. Raw
       * strings on the wire: a role minted after the relay was built still has
       * to verify, and is then ignored.
       */
      readonly roles?: readonly string[];
    }
  | { readonly t: "msg"; readonly env: Envelope }
  /**
   * The daemon's current telemetry snapshot (`op: "status"`, sealed to APP_ID
   * like the register blob), every STATUS_INTERVAL_MS. The relay keeps only the
   * latest, on the socket's attachment, and when the socket goes keeps that one
   * in the registry entry until the next register — quota for the machine's
   * accounts, never its pressure. DESIGN.md, Presence & identity.
   */
  | { readonly t: "status"; readonly env: Envelope }
  /**
   * The nominee's answer to `lead`: `env` is a `LeadProof` for `term` (op
   * `lead-proof`, sealed to APP_ID). The relay cannot read it; it keeps the
   * first one the leader's own socket sends under the current term and carries
   * it in the registry push (`SchedulerLeader.proof`), where apps check it.
   * DESIGN.md, Scheduler, "Leadership".
   */
  | { readonly t: "lead-proof"; readonly term: number; readonly env: Envelope }
  /** The leader's store client (M3); writes to a term-fenced prefix carry its term. */
  | StoreRequestFrame;

/**
 * Layer 1: relay→daemon frames. `lead` tells a daemon the relay nominated it
 * scheduler leader under `term`; `follow` that it no longer is. Plaintext relay
 * assertions: the relay is the only party that decides leadership, and what a
 * leader does with the role is sealed and term-fenced (DESIGN.md, Scheduler,
 * "Leadership"). The store frames answer the leader's store requests and nudge it
 * after an app's write (`store-changed`).
 */
export type RelayToDaemonFrame =
  | { readonly t: "msg"; readonly env: Envelope }
  | { readonly t: "lead"; readonly term: number }
  | { readonly t: "follow" }
  | StoreReplyFrame
  | StoreChangedFrame;

/**
 * Layer 1: app→relay frames. `forget` deletes one registry entry — the only
 * frame the app sends that the relay acts on itself rather than routes. It is
 * not an `OpName`: ops are sealed end to end and answered by a daemon, and the
 * machine being forgotten is by definition not there to answer.
 */
export type AppFrame =
  | {
      readonly t: "msg";
      readonly env: Envelope;
      /**
       * The scheduler term an envelope sent `from: SCHEDULER_ID` claims — required
       * there, ignored for `from: APP_ID`. A fence against a stale leader, not
       * authentication: every registry push carries the current term.
       */
      readonly term?: number;
    }
  | { readonly t: "forget"; readonly deviceId: string }
  /** Store ops (M3). Never a `term`: on this leg it would authorize nothing (`StorePutFrame.term`). */
  | AppStoreRequestFrame;

/**
 * Why the relay did not hand an envelope on. `offline`/`unknown`: the target
 * daemon has no open socket, and the registry does or does not hold its entry.
 * `to: SCHEDULER_ID` is only ever `offline` — no leader holds a socket now, but
 * the address is real and one will be back. `not_leader`: the envelope was sent
 * as the scheduler under a term that is not the current leader's.
 */
export type UndeliverableCode = "offline" | "unknown" | "not_leader";

/**
 * The nominated scheduler leader, as the registry push carries it — null when
 * no connected daemon is both capable (signed `roles`) and on the relay's
 * `SCHEDULER_LEADERS` allowlist; unset, that list nominates nobody. `term` is
 * the relay's monotonic counter, bumped on every change of leader or of the
 * leader's socket.
 */
export interface SchedulerLeader {
  readonly deviceId: string;
  readonly term: number;
  /**
   * The leader's `lead-proof` for this term, once its socket has sent one.
   * What an app believes the nominee by: a token holder with a listed
   * machine's seed can register that machine's own `info` blob, but cannot
   * seal a proof for a term the relay minted after taking the socket from it.
   */
  readonly proof?: Envelope;
}

/**
 * The payload of a `lead-proof` envelope: the term the relay told this daemon
 * it leads. Sealed `from` the daemon's own id, so it binds machine and term.
 */
export interface LeadProof {
  readonly term: number;
}

/**
 * Why the relay would not delete an entry. Only one reason, and it is one a
 * blind relay can check without the PSK: the machine is connected, so the
 * entry is live state rather than a leftover. An id the registry doesn't hold
 * is no refusal — deleting it is what the caller asked for.
 */
export const FORGET_REFUSAL_CODES = ["connected"] as const;

export type ForgetRefusalCode = (typeof FORGET_REFUSAL_CODES)[number];

/**
 * Layer 1: relay→app frames. `registry` arrives on connect and on every
 * change. `undeliverable` correlates by `iv` — the request `id` lives inside
 * the ciphertext, so a blind relay has nothing else to echo. App-bound
 * envelopes go to every open app socket; clients drop unmatched `re`. A
 * `forget` that lands needs no ack: the registry push it causes is the ack,
 * and it reaches every open app rather than just the one that asked.
 */
export type RelayToAppFrame =
  | {
      readonly t: "registry";
      readonly entries: readonly RegistryView[];
      /** Who `to: SCHEDULER_ID` reaches now. Absent from relays that predate leadership: read it as null. */
      readonly scheduler?: SchedulerLeader | null;
    }
  | { readonly t: "msg"; readonly env: Envelope }
  /** A daemon's latest `status`, forwarded as it arrives — a small frame, not a registry re-push. */
  | { readonly t: "status"; readonly deviceId: string; readonly env: Envelope }
  | {
      readonly t: "undeliverable";
      readonly to: string;
      readonly iv: string;
      readonly code: UndeliverableCode;
    }
  | {
      readonly t: "forget-refused";
      readonly deviceId: string;
      readonly code: ForgetRefusalCode;
    }
  | StoreReplyFrame
  | StoreChangedFrame;

/**
 * Machine registry as persisted by the Durable Object. An entry is overwritten
 * by a later register and removed only by an app's `forget`; nothing else
 * expires it.
 */
export interface RegistryEntry {
  readonly deviceId: string;
  /** Encrypted MachineInfo, AAD-bound to APP_ID. */
  readonly info: Envelope;
  /** Written on register and on close — the only liveness events the DO observes. */
  readonly lastSeen: number;
  /**
   * The last `status` its socket sent, kept by the close or sweep that wrote
   * `lastSeen`, and cleared by the next register: it indexes the blob that
   * register replaces. Sealed `from` this `deviceId` by the verified socket.
   */
  readonly status?: Envelope;
}

/**
 * A registry entry as sent to the app. `connected` is derived from open
 * sockets at read time and never persisted: heartbeats use DO auto-response
 * and never wake the object, so a stored flag would survive as a stale `true`
 * past an eviction.
 */
export type RegistryView = RegistryEntry & {
  readonly connected: boolean;
  /**
   * The fleet's archivist seat (DESIGN.md, "Archivist"): derived per push like
   * `connected`, set only when this id's last accepted register signed the
   * role and it is the id on the relay's `ARCHIVIST` now. Never a machine:
   * `RelayClient` skips it when it builds `machines`.
   */
  readonly archivist?: true;
  /**
   * The live socket's latest `status` while `connected`, else the one the
   * entry kept. A kept one describes the machine's accounts, not its pressure.
   */
  readonly status?: Envelope;
};

/**
 * The relay's store (scheduler M3; docs/scheduler.md, "Store ops"): sealed
 * records at keys, each `{ version, env }`, `version` 1 on create and +1 per
 * put, ruled by `relay/src/store.ts` (item 1); the app sends
 * `store-list`, `store-get` and `store-put` (`RelayClient`, item 2), and the leader
 * all four, `store-delete` to prune and to `discard`. Plaintext Layer 1 frames, not ops — the
 * relay itself answers them — so a request carries its own `id` (a routing id,
 * `ROUTING_ID_PATTERN`; a UUID fits) and the reply echoes it as `re`. Who may write
 * is a rule per key prefix (`STORE_PREFIXES`); reads are anyone's, since the
 * bearer token already lists ciphertext. Records live in DO storage under a
 * namespace of their own, so no key can alias `device:<id>` or `scheduler:term`.
 *
 * A delete under a prefix with `tombstone` leaves one: the key and its last
 * version, no `env`, kept `STORE_TOMBSTONE_MS`. While it stands, a put there is
 * `version_conflict`, a get reads `null` and a list leaves it out; it counts
 * toward no record cap. Without it, a token holder could re-create a deleted
 * task from its own authentic version-1 blob and run it again, which version
 * binding cannot see. Past its expiry the reader's age rule (`TaskRecord`) takes
 * over. Deterministic keys (an HMAC, a singleton) get none: a tombstone there
 * would block the one key that names the thing for 30 days, so their prefixes
 * refuse deletes instead and are cleared by overwrite (owner decision #8, M4).
 */
export interface StorePrefixRule {
  readonly prefix: string;
  /**
   * The one key the prefix accepts, for a singleton: any other key under it is
   * `invalid_request`. A cap of one alone lets a token holder take the slot with
   * junk and, deletes being refused, keep it.
   */
  readonly key?: string;
  /** Apps may create (`expect: 0`). */
  readonly appCreate: boolean;
  /** Apps may overwrite (`expect > 0`), by `expect` (CAS). */
  readonly appWrite: boolean;
  /**
   * The daemon leg's writes need the current term from the socket it was
   * issued to (`holdsTerm`). Not fenced: any registered daemon socket writes,
   * and its creates meet the create floor as an app's do.
   */
  readonly termFenced: boolean;
  /** The daemon leg may create here (the term holder on a fenced prefix). */
  readonly daemonCreate: boolean;
  /**
   * The daemon leg may overwrite here (the term holder on a fenced prefix). Off: no daemon socket
   * writes the prefix, so the leader's daemon socket is never nudged for it (every app-role leg, daemons'
   * included, still hears `store-changed`: not a privacy property).
   */
  readonly daemonWrite: boolean;
  /** `leader`: only the term holder deletes. `never`: nobody does, the leader included. */
  readonly deletes: "leader" | "never";
  /** A delete leaves a tombstone. On wherever apps can create and anyone can delete. */
  readonly tombstone: boolean;
  /**
   * Live records at most under the prefix; a create past it is `store_full`.
   * The caps sum to at most `MAX_RECORDS` (checked in the relay's tests).
   */
  readonly cap: number;
}

/**
 * Task records at most, in `task:`. M2 held ≤64 unfinished tasks plus the newest
 * 50 finished, which fits. Like `MAX_DEVICES` it bounds a bearer-token holder's
 * junk (the leader skips what does not open), and full means `store_full` on
 * create. The leader prunes finished tasks to keep room; a record it cannot read
 * it reports and never deletes on its own — after a PSK rotation that would be
 * the whole queue — so clearing junk is a person's act (`discard`). With
 * `STORE_MAX_CT_LENGTH`, a full prefix lists as one frame; a deployed relay sent
 * one intact to a daemon and a Bun app leg, a browser's is unchecked (DESIGN.md,
 * "The store", _Send size_, which holds the arithmetic), and paging is the fix
 * if an app leg refuses it.
 */
export const MAX_TASKS = 128;

/**
 * Records across every prefix: the per-prefix caps sum to 203 of it, and the
 * rest is room for a prefix not yet named. 10 MiB at most.
 */
export const MAX_RECORDS = 256;

/** The one key under `queue:`. */
export const PAUSE_KEY = "queue:pause";

/** The one key the leader writes under `settings:`: one `SettingsRecord` holds every setting. */
export const SETTINGS_KEY = "settings:main";

/**
 * The scheduler's own settings (`SchedulerSettingsRecord`: the session limit), under `settings:` beside
 * `SETTINGS_KEY` and apart from it: that record holds the VAPID private key, sits near the store's size
 * bound and is never written over once unreadable, none of which a routing limit should inherit.
 */
export const SCHEDULER_SETTINGS_KEY = "settings:scheduler";

/** The one key under `quota:`. */
export const QUOTA_KEY = "quota:fleet";

/** The one key under `stars:`. */
export const STARRED_REPOS_KEY = "stars:repos";

export const STORE_PREFIXES = {
  /**
   * `task:<id>` → a sealed `TaskRecord`. Any app creates at `expect: 0`, so
   * enqueue needs no leader; every overwrite and delete is the leader's, and
   * the leader creates none (M3 review S4).
   */
  task: {
    prefix: "task:",
    appCreate: true,
    appWrite: false,
    termFenced: true,
    daemonCreate: false,
    daemonWrite: true,
    deletes: "leader",
    tombstone: true,
    cap: MAX_TASKS,
  },
  /**
   * `queue:pause` → the sealed `PauseRecord`: what the queue holds, kept here
   * so a pause outlives the leader that took it (leader changes are routine).
   * The leader's alone, created included; resume overwrites it. Its one key is its cap.
   */
  queue: {
    prefix: "queue:",
    key: PAUSE_KEY,
    appCreate: false,
    appWrite: false,
    termFenced: true,
    daemonCreate: true,
    daemonWrite: true,
    deletes: "never",
    tombstone: false,
    cap: 1,
  },
  /**
   * `settings:<name>` → leader-held singletons. The leader uses one, `SETTINGS_KEY`
   * (the VAPID keypair, the Linear key and the push subscriptions are one
   * `SettingsRecord`); the cap leaves room for a split. Written only by the
   * leader, never by an app (owner decision #9), so fenced as `queue:` is.
   */
  settings: {
    prefix: "settings:",
    appCreate: false,
    appWrite: false,
    termFenced: true,
    daemonCreate: true,
    daemonWrite: true,
    deletes: "never",
    tombstone: false,
    cap: 8,
  },
  /**
   * `account:<hmac>` → an account's alias, edited from any client with no
   * leader up. Apps and every registered daemon socket create and overwrite by
   * `expect` (owner decision #14: the daemon leg is harder to open than the app
   * leg that already has these rights). One per Claude account the fleet
   * signs into; 64 is far past a personal fleet's handful.
   */
  account: {
    prefix: "account:",
    appCreate: true,
    appWrite: true,
    termFenced: false,
    daemonCreate: true,
    daemonWrite: true,
    deletes: "never",
    tombstone: false,
    cap: 64,
  },
  /**
   * `quota:fleet` (`QUOTA_KEY`) → the fleet quota record, written by any daemon by
   * read-open-compare-`expect`, never by an app. One record by decision (one
   * per account would tell the relay when each is in use), so a cap of one.
   */
  quota: {
    prefix: "quota:",
    key: QUOTA_KEY,
    appCreate: false,
    appWrite: false,
    termFenced: false,
    daemonCreate: true,
    daemonWrite: true,
    deletes: "never",
    tombstone: false,
    cap: 1,
  },
  /**
   * `stars:repos` (`STARRED_REPOS_KEY`) → the owner's starred repos, one sealed
   * `StarredReposRecord` for the whole fleet. The PWA's alone: apps create and
   * overwrite by `expect`, no daemon socket writes it, nobody deletes (a
   * singleton, cleared by overwrite, as `account:` is). Its one key is its cap.
   */
  stars: {
    prefix: "stars:",
    key: STARRED_REPOS_KEY,
    appCreate: true,
    appWrite: true,
    termFenced: false,
    daemonCreate: false,
    daemonWrite: false,
    deletes: "never",
    tombstone: false,
    cap: 1,
  },
} as const satisfies Readonly<Record<string, StorePrefixRule>>;

export type StorePrefix = (typeof STORE_PREFIXES)[keyof typeof STORE_PREFIXES]["prefix"];

/**
 * A known prefix, then a routing id — so a key stays a short, boring storage key,
 * and a task id is one as it stands — or, for a singleton prefix, its one key.
 */
export const STORE_KEY_PATTERN = new RegExp(
  `^(?:${Object.values<StorePrefixRule>(STORE_PREFIXES)
    .map((rule) => rule.key ?? `${rule.prefix}[${ROUTING_ID_CHARS}]{1,${ROUTING_ID_MAX_LENGTH}}`)
    .join("|")})$`,
  "u",
);

/**
 * Ciphertext one record may hold, in UTF-8 bytes — the relay measures bytes,
 * not string units (#29), and base64 is one byte a character, so an honest
 * sealer's `ct.length` is the same number. Under the 64 KiB of
 * `ENVELOPE_MAX_CT_LENGTH`: small enough that a whole prefix is one
 * `store-listed` frame. A put past it is `too_large`, so a sealer checks the
 * sealed length first, as the daemon's transport does a reply.
 *
 * A task record grows as the leader writes it — reservation, assignment,
 * decision, PR, branch, failure — so creates get less
 * (`STORE_CREATE_MAX_CT_LENGTH`): created at the full size, the leader's first
 * write would be `too_large` and the task would sit `queued` for good. All the
 * leader adds is bounded but the decision, so a write that would not fit trims
 * the decision first (`Decision.trimmed`), never the task. 40 KiB, not the
 * 32 first planned: at every bound the leader's fields seal to ~8 KB, which a
 * create holding a full prompt left no room for (measured in parse.test.ts).
 */
export const STORE_MAX_CT_LENGTH = 40 * 1024;

/**
 * Ciphertext a create (`expect: 0`) may hold — the relay refuses a larger one
 * `too_large` on either leg, and the app checks its sealed length before
 * sending. 28 KiB holds a task with every field at its bound and a prompt at
 * `TASK_REQUEST_LIMITS.prompt` where each character costs two UTF-8 bytes;
 * three-byte text (CJK) fits about 5,800 characters, and the sealer's check
 * refuses more. The 12 KiB left holds all the leader adds at every bound plus a
 * decision of eight candidates (both measured in parse.test.ts); past that the
 * leader cuts the decision to its winner (`Decision.trimmed`).
 */
export const STORE_CREATE_MAX_CT_LENGTH = 28 * 1024;

/**
 * How long a tombstone stands, and the oldest `createdAt` a leader admits from
 * `queued`: one value, so a record can never outlive its key's tombstone and
 * still be taken. Thirty days is far past any queue left waiting for a leader.
 */
export const STORE_TOMBSTONE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Creates per socket per window — the create rate floor, the register limit's
 * counterpart. Sixty a minute lets one client queue a block of work at once and
 * keeps a token holder's junk to a trickle the leader can skip. Per socket, so
 * it bounds one connection's spend, not an attacker's total (`MAX_TASKS` does).
 */
export const STORE_CREATE_WINDOW_MS = 60_000;
export const MAX_STORE_CREATES_PER_WINDOW = 60;

/**
 * Client-side deadline for a store reply. The relay answers every store frame it
 * can parse, except on a storage throw or a reply the socket refused: then it
 * sends nothing, and this timeout reads the outcome as indeterminate
 * (DESIGN.md, "The store").
 */
export const STORE_TIMEOUT_MS = 10_000;

/**
 * A full `store-list` is `MAX_TASKS` records of up to `STORE_MAX_CT_LENGTH`
 * each, one frame of about 5.2 MB; `STORE_TIMEOUT_MS` is sized for a single
 * record. Measured at 100-250 ms on a good link, so this is slack for a slow
 * one — a takeover that times out here retries, but never lists faster.
 */
export const STORE_LIST_TIMEOUT_MS = 30_000;

export interface StoreListFrame {
  readonly t: "store-list";
  readonly id: string;
  readonly prefix: StorePrefix;
}

/** One record: what a `version_conflict` refreshes from, so a lost race costs one read, not the queue unsealed. */
export interface StoreGetFrame {
  readonly t: "store-get";
  readonly id: string;
  readonly key: string;
}

export interface StorePutFrame {
  readonly t: "store-put";
  readonly id: string;
  readonly key: string;
  /** The version the caller last read; 0 creates. Anything else is `version_conflict`. */
  readonly expect: number;
  /**
   * The sealed record, `ct` under `STORE_MAX_CT_LENGTH` (`STORE_CREATE_MAX_CT_LENGTH`
   * for a create); its sealed body names the version this put produces.
   */
  readonly env: Envelope;
  /**
   * Daemon leg only: the leader's term, required on a `termFenced` prefix and
   * checked as `msg`'s is — and only from the socket the term was issued to.
   * The app leg has no such field: every registry push carries the term, so
   * there it is public, and an app frame with one would authorize nothing.
   */
  readonly term?: number;
}

export interface StoreDeleteFrame {
  readonly t: "store-delete";
  readonly id: string;
  readonly key: string;
  readonly expect: number;
  /** As on `StorePutFrame`. */
  readonly term?: number;
}

export type StoreRequestFrame = StoreListFrame | StoreGetFrame | StorePutFrame | StoreDeleteFrame;

export type AppStoreRequestFrame =
  | StoreListFrame
  | StoreGetFrame
  | Omit<StorePutFrame, "term">
  | Omit<StoreDeleteFrame, "term">;

export interface StoreRecord {
  readonly key: string;
  readonly version: number;
  readonly env: Envelope;
}

/**
 * `version_conflict`: `expect` is not the stored version (0 for none) — the
 * expected answer to a lost race, and to an enqueue retried after its put landed.
 * `not_leader`: a write to a term-fenced prefix without the current term, or
 * not from the leader's socket. `forbidden`: the prefix's rule refuses this leg
 * the act (an app overwriting a task). `invalid_request`: a key outside
 * `STORE_KEY_PATTERN`, an unknown prefix, a malformed field. `too_large`: `ct`
 * past `STORE_MAX_CT_LENGTH`, or a create's past `STORE_CREATE_MAX_CT_LENGTH`.
 * `rate_limited`: past the create floor. `store_full`: a create past its
 * prefix's `cap` or `MAX_RECORDS`, or a delete past the tombstone cap.
 */
export const STORE_ERROR_CODES = [
  "version_conflict",
  "not_leader",
  "forbidden",
  "invalid_request",
  "too_large",
  "rate_limited",
  "store_full",
] as const;

export type StoreErrorCode = (typeof STORE_ERROR_CODES)[number];

/** Relay → app or daemon, correlated on `re`, the request's `id`. */
export type StoreReplyFrame =
  | {
      readonly t: "store-listed";
      readonly re: string;
      /**
       * Every record under the prefix, ascending by key — one frame, unpaged
       * (`MAX_TASKS`). Paging stays open: it would be `after` on the request,
       * which a relay without it ignores and answers whole, and `next` on the
       * reply, which `parseStoreReply` refuses — so a client that predates
       * paging fails loudly on a page rather than reading it as the whole queue.
       */
      readonly records: readonly StoreRecord[];
    }
  | { readonly t: "store-record"; readonly re: string; readonly record: StoreRecord | null }
  /** A put's new version, or the version a delete removed. */
  | { readonly t: "store-written"; readonly re: string; readonly version: number }
  /**
   * A `StoreErrorCode` from this relay. Raw on the wire, as `undeliverable`'s
   * code is read: a code minted after a client was built must still settle its
   * request rather than ride the timeout.
   */
  | { readonly t: "store-refused"; readonly re: string; readonly code: string };

/**
 * Relay → the leader's daemon socket, after a write its term socket did not
 * make itself (an app's enqueue, a follower's `quota:` write): the nudge that
 * makes the loop read the key, so the leader never polls the store. Relay → every
 * app socket but the writer's, after a write under an `appWrite` prefix
 * (`account:`), so an edit made in one client shows in another. `version` 0:
 * the key was deleted. The relay already knows every write it makes, so this
 * tells the receiver nothing new about the relay — and nothing about the record.
 */
export interface StoreChangedFrame {
  readonly t: "store-changed";
  readonly key: string;
  readonly version: number;
}

/**
 * Ops sealed as data at rest rather than sent: the register blob, the `status`
 * beat, the leader's `lead-proof` and the store's records. Opened through `openAtRest`, never the replay
 * guard, and never accepted on a live routing path — one op per kind, so a
 * stored record can stand in neither for a request nor for another kind of
 * record. `task` and `pause-state` are sealed to SCHEDULER_ID: `task` by
 * `sealTaskRecord` (shared/src/task-record.ts), `pause-state` by the leader's
 * queue-store adapter (`daemon/src/queue-store.ts`, `putPause`), which the
 * library writes the pause through (`QueueStore.putPause`).
 *
 * M4's three: `account` (`AccountRecord`, sealed to `"app"` by `sealAccountRecord`,
 * shared/src/account-record.ts), `quota` (`FleetQuotaRecord`, sealed to `"app"` by
 * each daemon's fleet quota writer, `daemon/src/fleet-quota.ts`, and opened only
 * through `openFleetQuotaRecord`) and `settings` (`SettingsRecord`, sealed to
 * SCHEDULER_ID by the leader's settings adapter, `daemon/src/settings-store.ts`).
 * `starred-repos` (`StarredReposRecord`, sealed to `"app"` by `sealStarredReposRecord`,
 * `shared/src/starred-repos.ts`, written only by the PWA).
 */
export const AT_REST_OPS = {
  machineInfo: "machine-info",
  status: "status",
  leadProof: "lead-proof",
  task: "task",
  pauseState: "pause-state",
  account: "account",
  quota: "quota",
  settings: "settings",
  /** `SchedulerSettingsRecord`, sealed to SCHEDULER_ID by the leader's queue-store adapter (`putLimits`). */
  schedulerSettings: "scheduler-settings",
  starredRepos: "starred-repos",
} as const;

export type AtRestOp = (typeof AT_REST_OPS)[keyof typeof AT_REST_OPS];

/**
 * Fire-and-forget ops — nothing correlates a reply: `update-available` a
 * broadcast, `session-event`, `session-pass`, `session-message`, `branch-state`, `custodian-event` and `watch-set`
 * reports to the scheduler, `queue-changed` the scheduler's nudge to every app, and `session-view-event` a daemon's
 * batch of a viewed session's events to every app (docs/session-view.md D4).
 */
export type EventOp =
  | "update-available"
  | "session-event"
  | "session-pass"
  | "session-message"
  | "branch-state"
  | "queue-changed"
  | "custodian-event"
  | "watch-set"
  | "session-view-event";

export type OpName =
  | "sessions"
  | "spawn"
  | "despawn"
  | "availability"
  | "custodian"
  | "session-tag"
  | "owner-reply"
  | "session-digest"
  | "session-view"
  | "rescan"
  | "metrics"
  | "usage"
  | "push-branch"
  | "pass-close"
  | "deliver-message"
  | "message-receipt"
  | "watch-event"
  | "archive-status"
  | "archive-metrics"
  | "archive-tasks"
  | AtRestOp
  | EventOp
  | SchedulerOp;

/** Ops that expect a response. */
export type RequestOp = Exclude<OpName, AtRestOp | EventOp>;

/**
 * Request ops an app sends `to: SCHEDULER_ID`, answered by the leader rather
 * than by a daemon's handlers (DESIGN.md, Scheduler, "The leader"). Only from
 * `APP_ID`: anything else sent the scheduler is an event, never a request.
 * The leader answers every one. Enqueue is not among them — an app
 * `store-put`s the task itself.
 */
export const SCHEDULER_OPS = [
  "queue",
  "route-preview",
  "cancel",
  "mark-done",
  "run-now",
  "pause",
  "resume",
  "discard",
  "push-subscribe",
  "push-unsubscribe",
  "pass",
  "amend",
  "set-limits",
] as const;

export type SchedulerOp = (typeof SCHEDULER_OPS)[number];

/**
 * App-side response deadlines. A backstop rather than the primary error path —
 * the daemon returns a structured error on its own — so spawn's ceiling clears
 * an attachment download (`ATTACHMENT_FETCH_DEADLINE_MS`) plus exec.ts's 60s
 * command timeout and spawn.ts's 3s pane-death check, and
 * despawn's clears its ~5s graceful exit plus the kill and its escalation.
 * `cancel` may despawn on the task's machine first, so it clears `despawn`'s.
 * `push-branch` covers the daemon's local git reads, the fetch of the no-upstream
 * fallback (its own 15 s) and the push (its own 45 s, never started more than 30 s after the
 * request began: `PUSH_START_DEADLINE_MS`). `pass` is the worst path of
 * a pass: the PR head read 15 s, `push-branch` 90 s, the create 10 s (plus, when the create's reply
 * is lost, one re-send and one read-back, 10 s each), the overwrite
 * with its retries about 30 s, then the `sessions` read 10 s and the despawn 20 s,
 * about 175 s, about 195 s on a doubly lost create, which a client outlasting the window retries
 * safely (one pass per task at a time).
 * `pass-close` answers at once (the daemon arms a close and never waits for it).
 * `deliver-message` and `message-receipt` each place one line in a pane's inbox, so one local round trip.
 */
export const OP_TIMEOUT_MS = {
  sessions: 10_000,
  rescan: 15_000,
  spawn: 210_000,
  despawn: 20_000,
  // A local write plus one state save.
  availability: 10_000,
  // Two small file reads and one write, as `availability`.
  custodian: 10_000,
  // A pane listing, at most one session-file read and one small write.
  "session-tag": 10_000,
  // A pane listing, at most one session-file read and one line written to a listener.
  "owner-reply": 10_000,
  // A pane listing and three git reads, run side by side, each with its own 5 s timeout (`SESSION_DIGEST_GIT_TIMEOUT_MS`).
  "session-digest": 15_000,
  // `open` reads the digest as `session-digest` does; `renew` and `close` touch memory only.
  "session-view": 15_000,
  metrics: 15_000,
  // One indexed page of one SQLite file, at most `USAGE_LIMITS.page` rows.
  usage: 15_000,
  // Answered from a cached count and two stat calls, never a scan.
  "archive-status": 10_000,
  // As `metrics`: a bounded read of one SQLite file, a year at most at a coarse step.
  "archive-metrics": 15_000,
  "archive-tasks": 10_000,
  queue: 10_000,
  "route-preview": 10_000,
  cancel: 25_000,
  "mark-done": 10_000,
  "run-now": 10_000,
  pause: 10_000,
  resume: 10_000,
  discard: 10_000,
  "push-subscribe": 10_000,
  "push-unsubscribe": 10_000,
  pass: 180_000,
  amend: 10_000,
  "set-limits": 10_000,
  "push-branch": 90_000,
  "pass-close": 10_000,
  "deliver-message": 10_000,
  "message-receipt": 10_000,
  // As `deliver-message`: the daemon's handler parses and answers, and the watch table places a line in a pane's inbox.
  "watch-event": 10_000,
} as const satisfies Record<RequestOp, number>;

/**
 * Status cadence, on wall-clock slots shared with app pings (`startSlotTimer`). The relay
 * floors it per socket at STATUS_MIN_INTERVAL_MS, as it rate-limits `register`; a sender
 * below the floor is dropped, not closed.
 */
export const STATUS_INTERVAL_MS = 30_000;
export const STATUS_MIN_INTERVAL_MS = 10_000;

/**
 * Ciphertext bound (base64 chars) on a `status` envelope. The relay keeps the
 * latest on the daemon socket's attachment (Cloudflare caps it at 16 KiB,
 * shared with the socket's identity), so the relay refuses a larger one and
 * the daemon trims its blob to fit (`daemon/src/status.ts`) rather than send
 * one that will be dropped. What holds it well under the attachment cap is
 * cost: every status is padded to this length, every 30s from every machine to
 * every app, and the registry push carries one per live machine. 1.5 KiB fits
 * five exclaves' quota whole.
 */
export const STATUS_MAX_CT_LENGTH = 1536;

/**
 * Ciphertext bound (base64 chars) on every other envelope the relay forwards.
 * A DO value caps at 128 KiB; a register blob for ~60 repos is nearer 12 KiB.
 * Shared because a sender whose reply scales with data (`metrics`) must refuse
 * to build one the relay would drop, which the app sees only as a timeout.
 */
export const ENVELOPE_MAX_CT_LENGTH = 64 * 1024;

/**
 * UTF-8 bytes of payload JSON a reply that grows with its data is filled to —
 * the leader's `queue`, a daemon's `sessions` to the scheduler. Sealing is
 * base64 of the whole `Plain`, 4/3 of it, so 44 000 seals to about 58 900 of
 * `ENVELOPE_MAX_CT_LENGTH`'s 65 536, leaving room for the wrapper and a prompt
 * preview's multi-byte characters. Past it `RelayClient` answers `too_large`
 * instead of the reply.
 */
export const REPLY_JSON_BUDGET = 44_000;

/**
 * Heartbeat cadence, shared by both socket legs (daemon↔relay and app↔relay):
 * a bare "ping" every interval (on the app leg, a second into the status beats'
 * wall-clock slot: `startSlotTimer`), "pong" expected within the deadline, a miss
 * closes/redials. The relay sweeps a daemon socket silent for
 * HEARTBEAT_MISSES_TO_SWEEP beats — derived from the interval there, so
 * slowing the beat can never silently outpace the sweep.
 */
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const HEARTBEAT_PONG_TIMEOUT_MS = 10_000;
export const HEARTBEAT_MISSES_TO_SWEEP = 3;

/**
 * Decrypted message body. `ts` feeds the ±60s replay window; `re` correlates
 * a response to its request `id`. `machine-info` and `status` blobs are data
 * at rest (the registry, a socket attachment) — receivers skip the replay
 * check for them.
 */
export interface Plain {
  readonly id: string;
  readonly ts: number;
  readonly op: OpName;
  readonly re?: string;
  readonly payload: unknown;
}

export interface RepoEntry {
  readonly name: string;
  readonly path: string;
  /** From local refs only (origin/HEAD on disk); null when unset. */
  readonly defaultBranch: string | null;
  /** Which exclave's tree this clone sits in (`ExclaveInfo.id`). Absent from older daemons. */
  readonly exclave?: string;
  /**
   * The cross-machine repo key: the origin URL normalised to `host/path` (no
   * scheme, user or `.git`), or the basename when there is no remote. `name` is
   * machine-local and collision-disambiguated, so it cannot say "the same repo"
   * across machines. Absent from older daemons.
   */
  readonly origin?: string;
  /**
   * Project skills: `.claude/skills/<name>/SKILL.md` in the tree of
   * `origin/<default>` as last fetched, which belong to this clone, not to an
   * exclave (DESIGN.md, Scheduler, "Skills filter"). At most `REPO_MAX_SKILLS`,
   * each an `isSkillName`; the scan drops other names and cuts a longer list to
   * its first names. Absent when
   * the clone has none, from older daemons, and when the writer dropped them
   * to fit the blob: the filter reads every absent list as none.
   */
  readonly skills?: readonly string[];
}

/**
 * Project skills one `RepoEntry` carries at most; a reader drops a longer list
 * as none (rejected when the name is known) rather than costing the clone. It bounds one clone's share, not
 * the blob: every clone rides the register blob (~12 KiB for 60 repos), and 16
 * names of ~20 characters add ~350 B a clone, but 60 clones at every bound
 * (~1 KiB each) would pass `ENVELOPE_MAX_CT_LENGTH`. So the writer checks the
 * sealed blob and drops project skills, which are optional, before anything
 * else (`sealMachineInfo` in `daemon/src/machine-info.ts`).
 */
export const REPO_MAX_SKILLS = 16;

/**
 * A skill name's length at most — Claude Code's own limit on a skill's `name`.
 * What `/name` resolves is the directory, so `isSkillName` holds a name to what a
 * directory entry and a prompt's `/name` token can both be.
 */
export const SKILL_NAME_MAX_LENGTH = 64;

/**
 * One exclave as the daemon reports it: a tree at `~/<id>` whose Claude Code
 * config dir is `~/.claude-<id>` (`default` is `~` with `~/.claude`). The
 * `~/.exclaves` contract is in DESIGN.md, "Exclaves" (under _Daemon_).
 */
export interface ExclaveInfo {
  readonly id: string;
  /** `organizationUuid:accountUuid` from the exclave's `.claude.json` (`~/.claude.json` for `default`); null when not signed in. Never the email. */
  readonly accountId: string | null;
  /**
   * `oauthAccount.emailAddress`, for display only: what the PWA names the
   * account by when no alias is set. Never a key — `accountId` is. Absent from
   * older daemons and from accounts whose file doesn't carry one.
   */
  readonly email?: string;
  /** Whether the account may spill into credits; null when its `.claude.json` doesn't say. */
  readonly extraUsageEnabled: boolean | null;
  /**
   * `oauthAccount.seatTier` (`team_tier_1`, `team_standard`): what the scheduler
   * reads a tier's size and included models from (`SchedulerConfig.tiers`). Claude's own field name, kept.
   * Absent from older daemons and from accounts whose file doesn't carry one.
   */
  readonly seatTier?: string;
  /** The config dir holds a signed-in account. */
  readonly authOk: boolean;
  /**
   * User-level skill names: entries under `<configDir>/skills/` holding a
   * `SKILL.md` (symlinks followed). Read with the scan, served from the blob.
   */
  readonly skills: readonly string[];
  /**
   * Trait names that apply to this exclave, sorted: declared only in the machine's
   * own `config.json` (`traits`), never taken from a frame, so a reader trusts a
   * name only because that machine's own sealed blob says so. A task's `requires`
   * is matched against it. Absent means none, and an unreadable list reads as none
   * (the fail-closed direction for placement).
   */
  readonly traits?: readonly string[];
  /**
   * The subset of `traits` the machine asks to keep free: a score penalty for tasks
   * that don't require them, never a filter. Declared like `traits` (own `config.json`
   * only), absent when none, and an older reader drops it.
   */
  readonly keepFree?: readonly string[];
}

/** The agents a machine reports a login of beside its Claude exclaves (docs/codex.md, "The account"). */
export const AGENT_LOGIN_KINDS = ["codex"] as const;
export type AgentLoginKind = (typeof AGENT_LOGIN_KINDS)[number];

/** An agent's name to a person: the PWA's account badge and login row, and an account label's kind tag. */
export const AGENT_NAMES: Readonly<Record<AgentLoginKind, string>> = { codex: "Codex" };

/**
 * What a login's account id starts with: `codex:<account>:<user>` (DESIGN.md, Daemon, "Codex login"). Claude's ids
 * carry no prefix, so the prefix alone names an id's kind (docs/codex.md, "Identity").
 */
export const AGENT_ACCOUNT_PREFIXES: Readonly<Record<AgentLoginKind, string>> = { codex: "codex:" };

/** `AgentLogin`'s display strings at most: a skewed blob must not carry a large one around. */
export const AGENT_LOGIN_TEXT_MAX = 256;

/**
 * A non-Claude agent's login on this machine (DESIGN.md, Daemon, "Codex login"): one per agent in V1, read over the
 * agent's own API by a short-lived probe, never from its credential file. Indexed by `MachineStatus.lq`, `lx`, `lu`
 * and `lb`, never by an exclave index.
 */
export interface AgentLogin {
  readonly agent: AgentLoginKind;
  /**
   * `codex:<account>:<user>`: `account/rateLimits/read`'s `accountId` and `account/read`'s `userId`. Null when signed
   * out or when either half is missing (unidentified), never the email. Held to `isAccountId` like a Claude id.
   */
  readonly accountId: string | null;
  /** Display only, as `ExclaveInfo.email`. */
  readonly email?: string;
  /** `planType`, display only. */
  readonly plan?: string;
  /** `workspaceName`, display only. */
  readonly workspace?: string;
  /** The home holds a login: false when signed out or not read yet; true for an expired one (`lx` says so). */
  readonly authOk: boolean;
  /** The account can spend credits past its included usage (docs/codex.md, "Credits and spill"). */
  readonly credits?: true;
  /**
   * Signed out, while the owner's own `~/.codex` holds an `auth.json` (a plain `codex login`, which Séance never uses);
   * absent whenever the home is signed in. Display only (the hint says why `seance codex login` is still needed), never
   * a routing input; an older reader drops it.
   */
  readonly ownerHome?: true;
  /** The home is paired with a phone (`remote.json`, DESIGN.md, Daemon, "Codex remote control"); display only, never a routing input. */
  readonly paired?: true;
  /** `codex --version`'s number; absent when no `codex` answered. */
  readonly version?: string;
}

export interface SessionEntry {
  /**
   * The backend's handle on the session — a tmux pane id (`%12`) — and what
   * `despawn` targets. Optional: a daemon a version behind omits it.
   */
  readonly id?: string;
  readonly window: string;
  /** Repo name mapped by path prefix — a linked worktree's through its main clone; null when outside every known repo. */
  readonly repo: string | null;
  readonly path: string;
  /**
   * The `SpawnRequest.taskId` the session was spawned with, read back from the
   * pane rather than remembered, so it survives a daemon restart. Absent for a
   * session spawned without one, and from daemons without the capability.
   */
  readonly taskId?: string;
  /**
   * The session's tags (DESIGN.md, "Tags and session identity"): its bound `claude` process's and its current conversation's, full keys,
   * each with its scope. Sent only to an app, never on a scheduler-sealed `sessions`; display-only, read only through
   * `parseTags(…, { scope: "session" })`. Absent when there are none, and from older daemons.
   */
  readonly tags?: Readonly<Record<string, SessionTag>>;
  /**
   * The session's live state (docs/work.md, "Wire"): its newest live `claude` process's last reported state, as the
   * conversation table keeps it. Sent only to an app, never on a scheduler-sealed `sessions` and never in MCP
   * `get_sessions` (WS6); display-only, read only through `parseSessionLive`. Absent when the daemon retained no state
   * for the pane (no frame yet: no hooks, an exclave without the mod), and from daemons without
   * `CAPABILITIES.sessionLive`.
   */
  readonly live?: SessionLive;
  /**
   * The session's plan as counts only, `[done, total]` (docs/session-view.md D1): no step text ever rides on
   * `sessions`. Sent only to an app, never on a scheduler-sealed `sessions` and never in MCP `get_sessions`; a change in
   * either count bumps `MachineStatus.sg`. Absent while the session reported no plan, and from daemons without
   * `CAPABILITIES.sessionDigest`.
   */
  readonly plan?: readonly [number, number];
  /**
   * The account the session runs under (docs/session-view.md D6): a Codex session's the machine's Codex login's
   * (`AgentLogin.accountId`), a Claude session's the login of the exclave its path lies in (`ExclaveInfo.accountId`, by
   * the folder rule spawns use, so a hand-started `claude` that set its own `CLAUDE_CONFIG_DIR` is mislabelled and the
   * card says "by folder"), by its `agent.kind` tag; none while that tag is unknown. Sent only to an app, never on a scheduler-sealed `sessions` and never in MCP `get_sessions`;
   * display-only, never routes, binds or places. Absent when that login is signed out, and from daemons without
   * `CAPABILITIES.sessionAccount`.
   */
  readonly accountId?: string;
}

export const SESSION_LIVE_STATES = ["busy", "idle", "needs-input"] as const;

export type SessionLiveState = (typeof SESSION_LIVE_STATES)[number];

/** `SessionEntry.live`. */
export interface SessionLive {
  readonly state: SessionLiveState;
  /** When the state began, unix ms on the daemon's clock. */
  readonly since: number;
  /** Beside `idle` only: the idle a turn's own end raised. */
  readonly turnEnded?: true;
  /** Beside `idle` with `turnEnded` only: that turn's final text asks the person something (`IdleNote.asks`). */
  readonly asks?: true;
  /** Beside `needs-input` only, as `NEEDS_INPUT_REASONS` holds it. */
  readonly reason?: NeedsInputReason;
}

/** Git identity of a daemon's own checkout. `commitTs` is ms, like every other wire timestamp. */
export interface SourceInfo {
  readonly sha: string;
  readonly commitTs: number;
  /** Null on detached HEAD. */
  readonly branch: string | null;
}

/**
 * Self-update outcomes. The skips are deliberate refusals — a checkout that is
 * dirty, off its default branch, or diverged is someone's work in progress, and
 * an update must never force it.
 */
export const UPDATE_OUTCOMES = [
  "ok",
  "current",
  "skipped_dirty",
  "skipped_branch",
  "skipped_diverged",
  "fetch_failed",
  "install_failed",
  /** Updated on disk, but the restart that would run the new code failed — stranded, visibly. */
  "restart_failed",
] as const;

export type UpdateOutcome = (typeof UPDATE_OUTCOMES)[number];

/** Last self-update attempt, carried in the register blob so skips aren't silent. */
export interface UpdateReport {
  readonly at: number;
  readonly outcome: UpdateOutcome;
  readonly detail?: string;
}

/**
 * Broadcast payload (`op: "update-available"`, sealed to `"machines"`): the
 * announcer's new HEAD. Advisory only — receivers verify against their own
 * origin with ff-only, so a forged sha buys at most one extra fetch.
 */
export interface UpdateAvailable {
  readonly sha: string;
  readonly commitTs: number;
}

/**
 * The archivist's registry blob. Sealed under op `machine-info` like a
 * daemon's, but deliberately not a `MachineInfo`: no `repos`, no `scannedAt`,
 * no exclaves, so `parseMachineInfo` refuses it. A client built before the
 * relay flagged the seat opens the blob, fails that parse and counts the entry
 * `skewed` — "update" — rather than a machine to spawn on. A client with the
 * flag reads it as `ArchivistInfo` (the Fleet screen's card). `name`,
 * `platform` and `source` are display only.
 */
export interface ArchivistInfo {
  readonly archivist: true;
  readonly name: string;
  readonly platform: string;
  readonly source?: SourceInfo;
}

/**
 * Payload of the encrypted register blob (`op: "machine-info"`). `source` and
 * `lastUpdate` are optional on the wire — blobs from older daemons lack them.
 * The app and `list_machines` render both (which build each machine runs is
 * what tells a stale leader apart), beside doctor/status on the machine itself.
 */
export interface MachineInfo {
  readonly name: string;
  readonly platform: string;
  readonly repos: readonly RepoEntry[];
  readonly scannedAt: number;
  readonly source?: SourceInfo | null;
  readonly lastUpdate?: UpdateReport | null;
  /**
   * In the order `MachineStatus` indexes them. Absent from older daemons, which
   * the scheduler then treats as ineligible for `auto` — it can't know which
   * account a spawn would bill.
   */
  readonly exclaves?: readonly ExclaveInfo[];
  /**
   * Agent logins beside the exclaves, in the order `MachineStatus.lq`/`lx`/`lu`/`lb` index them, never an entry in
   * `exclaves` (an older leader would place Claude tasks on it). Absent from an older daemon (unknown); `[]` when the
   * machine's `config.json` configures none.
   */
  readonly logins?: readonly AgentLogin[];
  /**
   * What this daemon's handlers support beyond the base ops (`"metrics"`,
   * `"taskId"`, later `"baseBranch"`), so no reader relies on a field an old
   * daemon would drop. Sealed, unlike the relay-read `roles` of M2.
   */
  readonly capabilities?: readonly string[];
  /**
   * Random per daemon run (a supervisor reload is a new one), so a reader tells the
   * process that took a request reconnecting (same) from a restarted one (new), which
   * will never answer it. Never displayed; absent from an older daemon.
   */
  readonly instance?: string;
}

/**
 * `MachineInfo.capabilities` entries. Keys stay sorted, each flag's paragraph on its key (a test holds the order), so
 * two branches adding flags touch different lines instead of both appending at the end.
 */
export const CAPABILITIES = {
  /**
   * `amend`: as a leader, answers `amend` (a waiting task's prompt, title, model or effort changed in place) — what a
   * client checks of the verified leader before offering it (an older one refuses the op as unknown).
   */
  amend: "amend",
  /**
   * `amendDeps`: as a leader, takes `AmendRequest.deps` (what a waiting task waits on, replaced in place against a
   * basis; DESIGN.md, Scheduler, "Amending a waiting task"). A client sends `deps` only to a verified leader
   * advertising it: an older one refuses the unknown key `invalid_request` (`parseAmendRequest` is strict) and writes
   * nothing.
   */
  amendDeps: "amendDeps",
  /**
   * `attachments`: as a daemon, fetches and seeds `SpawnRequest.attachments`; as a leader, routes, dispatches and leans
   * them — what the PWA checks of the verified leader before offering to attach. One build does both halves.
   */
  attachments: "attachments",
  /**
   * `authHealth`: as a daemon, reports each signed-in exclave's login state from its credential store in `status`
   * (`ax`/`ae`/`au`; DESIGN.md "Auth health"), so a reader knows an exclave in none of the three is `ok` rather than
   * unread.
   */
  authHealth: "authHealth",
  /**
   * `baseBranch`: the spawn field (M4, stacking) — a daemon without it drops the field and starts the worktree from the
   * default branch, so a leader sends it only to a daemon advertising this.
   */
  baseBranch: "baseBranch",
  /**
   * `close`: as a daemon, answers `availability`, sends `cl`, refuses a scheduler spawn `machine_closed` while closed.
   */
  close: "close",
  /**
   * `codex`: as a leader, parses, keeps and re-seals `TaskSpec.agent` behind `AGENT_DEP_SENTINEL`, routes a Codex task
   * on the machine's Codex login (DESIGN.md, Scheduler, "Codex tasks") and sends `SpawnRequest.agent` only to a machine
   * advertising it; as a daemon, launches `agent: "codex"` and is placed on only while its `logins` holds a signed-in
   * Codex login at or above the floor. One build does both halves; no daemon advertises it before the Codex launch
   * (docs/codex.md, build order item 7), so until then no Codex task is placed. A client writes `agent` only to a
   * verified leader advertising it.
   */
  codex: "codex",
  /**
   * `codexAttachments`: a Codex task carries attachments (docs/codex.md, build order item 13; DESIGN.md, Scheduler,
   * "Codex tasks"). As a daemon, launches a Codex spawn carrying them, their paths listed in the seed (the first turn's
   * text); as a leader, places a Codex task carrying them only on a machine advertising it. Advertised by every daemon,
   * as `codexContinue`: `codex` says whether a machine runs Codex at all. An older leader of the Codex build refuses
   * `attachments` beside `agent` (`agent_unsupported` on every candidate), so it holds such a record readable and
   * places it nowhere, and an older daemon refuses the spawn `launch_error`. A client writes a Codex task carrying
   * files only to a verified leader advertising it. One build does both halves.
   */
  codexAttachments: "codexAttachments",
  /**
   * `codexCheckpoint`: as a leader, places a Codex task at autonomy `checkpoint` (docs/codex.md, D6 lifted at build
   * order item 9; DESIGN.md, Scheduler, "Codex tasks"). An older leader holds such a record readable and places it
   * nowhere (`agent_unsupported`), so a client writes a Codex task at `checkpoint` only to a verified leader
   * advertising it. Leader half only: a daemon of any Codex build runs the level, and pairing never decides whether a
   * task starts.
   */
  codexCheckpoint: "codexCheckpoint",
  /**
   * `codexContinue`: as a leader, routes a Codex task carrying `continues` (`mode: "continue"`) only to a machine
   * advertising it; as a daemon, continues a Codex launch by `thread/resume` of the thread its own launch ledger noted
   * (DESIGN.md, Daemon, "Continuing a Codex session"). Advertised by every daemon, whatever its login: `codex` already
   * says whether a machine runs Codex at all. A client writes a Codex continuation only to a verified leader
   * advertising it, and offers one only for a task whose machine does: an item-4 to item-9 leader refuses `continues`
   * beside `agent` (`agent_unsupported`) and would hold the record forever, and such a daemon refuses the spawn
   * `not_continuable`, so neither ever runs it as Claude. One build does both halves.
   */
  codexContinue: "codexContinue",
  /**
   * `codexFamilies`: the leader routes family selections only to machines advertising this capability; each resolves
   * the family through the selected login’s app-server before starting or resuming the thread.
   */
  codexFamilies: "codexFamilies",
  /**
   * `codexMax`: a Codex task runs at effort `max` on a model whose `model/list` takes it (`CODEX_MODEL_EFFORTS`;
   * DESIGN.md, Scheduler, "Codex tasks"). As a daemon, launches a Codex spawn at `max`; as a leader, places a Codex
   * task at `max` only on a machine advertising it whose login runs `CODEX_MAX_VERSION` or later (`login_outdated`
   * otherwise). Advertised by every daemon, as `codexAttachments`. An older leader of the Codex build refuses `max`
   * beside `agent` (`agent_unsupported` on every candidate), so it holds such a record readable and places it nowhere,
   * and an older daemon refuses the spawn `launch_error`. A client writes a Codex task at `max`, by create or amend,
   * only to a verified leader advertising it. One build does both halves.
   */
  codexMax: "codexMax",
  /**
   * `codexPass`: a Codex task passes to a successor (docs/codex.md, build order item 11; DESIGN.md, Scheduler, "Codex
   * tasks"). As a leader, passes one (any trigger) only off a machine advertising it, its account the machine's Codex
   * login's, and places a Codex task carrying `succeeds` only on a machine advertising it; as a daemon, takes a Codex
   * pane's own pass, asks its sessions to drain and lets the custodian interrupt one, each over the session's
   * connection, never keys. Advertised beside `drainAsk` (a despawn is wired). An older leader of the Codex build
   * refuses `succeeds` beside `agent` (`codexSpecRefusal`), so it places such a successor nowhere and passes no Codex
   * task. A client offers a Codex task's pass only to a verified leader and a task machine advertising it.
   */
  codexPass: "codexPass",
  /** The daemon verifies that report-settled Codex tasks can call the Séance MCP done tool before their first turn. */
  codexReportTool: "codexReportTool",
  /**
   * `codexSteer`: a Codex task runs at autonomy `steer` (docs/codex.md, "Plan mode"). As a daemon, opens a `steer`
   * launch's first turn in Codex's plan mode, over a connection that opts into the app-server's experimental API; as a
   * leader, places a Codex task at `steer` only on a machine advertising it whose login runs `CODEX_STEER_VERSION` or
   * later (`login_outdated` otherwise). Advertised by every daemon, as `codexMax`. An older leader of the Codex build
   * refuses `steer` beside `agent` (`agent_unsupported` on every candidate), so it holds such a record readable and
   * places it nowhere. An older daemon would run the spawn without plan mode (it never refused `steer`), so the
   * machine's flag is the only guard on that half. A client writes a Codex task at `steer` only to a verified leader
   * advertising it. One build does both halves.
   */
  codexSteer: "codexSteer",
  /**
   * `continueCancelled`: as a daemon, continues a task that was cancelled after it was placed. It refuses a
   * continuation when a newer launch noted the same worktree, and words the seed from the old note's exit. Clients
   * offer Continue on a cancelled task only on a machine advertising it.
   */
  continueCancelled: "continueCancelled",
  /**
   * `continueHandoff`: as a daemon, notes a hand-off in its launch ledger, words the seed of a continuation of a
   * handed-off session, copies a continued launch's PR URL into the continuation's note (`continuedPr`) and accepts
   * `hand_off_task` from a continuation on it; as a leader, records `Task.continuedBy` on an `awaiting-merge` task and
   * keeps continuation chains past the prune. Clients offer Continue on an `awaiting-merge` task only when both the
   * task's machine and the verified leader advertise it: an older daemon would word the seed "cancelled from séance"
   * and refuse the continuation's hand-off, and an older leader never writes `continuedBy`, so a second Continue would
   * resume a session a continuation already owns.
   */
  continueHandoff: "continueHandoff",
  /**
   * `continueSession`: as a daemon, gives each task spawn a Claude session id of its own choosing (`--session-id`),
   * notes it, and continues by resuming that id (`--resume`) rather than with `--continue`, which misses a worktree
   * spawn's conversation where Claude filed it under the clone. Clients offer Continue, and a leader routes a
   * continuation, only to a machine advertising it.
   */
  continueSession: "continueSession",
  /**
   * `continueTask`: as a daemon, spawns `mode: "continue"`; as a leader, routes and dispatches a continue task — what a
   * client checks of the verified leader before writing one (an older leader refuses the mode, holding the record
   * unreadable).
   */
  continueTask: "continueTask",
  /**
   * `custodian`: as a daemon, holds a custodian seat (docs/custodian.md) — its config carries `custodian`. Configured,
   * not checked: a host that fails the sandbox or agent checks runs no round and still advertises it (its
   * `MachineStatus.cu` then says `failing`). The machine card shows its Custodian row only for a machine that
   * advertises it; a daemon advertises it only while its seat is enabled (`seatEnabled`). It also means the daemon
   * answers the `custodian` app op (round now, pause, resume): no daemon advertised it before the op existed, since
   * rounds were held (`ROUNDS_LIVE`) on every build before custodian 4b, so the one bit gates the machine card's menu
   * too.
   */
  custodian: "custodian",
  /**
   * `drain`: as a leader, routes around `cl` and routes a `machine_closed` refusal again; a client closes a machine
   * only while the verified leader advertises it, since an older leader fails the task.
   */
  drain: "drain",
  /**
   * `drainAsk`: as a daemon, asks its sessions to pass themselves when closed (drain step A) and honours `now`; clients
   * gate `now`/"Drain now" on it, and the leader reads it in reconcile (`#asksItsDaemon`).
   */
  drainAsk: "drainAsk",
  /**
   * `drainPass`: as a leader, passes the work off a closed machine (`trigger: "drain"`) and writes `Task.drained`; what
   * a client checks of the verified leader before showing a drain's per-task counts or offering `seance close --wait`.
   */
  drainPass: "drainPass",
  /**
   * `exitStatus`: its `sessions` `progress` carries `TaskProgress.exit` — a leader then settles a PR-less `ended` event
   * by that machine's next answer, not by the event, whose hook runs before the pane dies (DESIGN.md, Daemon, "Exit
   * status").
   */
  exitStatus: "exitStatus",
  /**
   * `limits`: as a leader, reads its session limit from `settings:scheduler` (none until one is set) and answers
   * `set-limits`. An older leader runs its built-in caps (8 in flight, 4 or 2 per account) and answers the op
   * `invalid_request`, so a client offers the limit only to a verified leader advertising it.
   */
  limits: "limits",
  /**
   * `messageReply`: as a daemon, acks untasked listeners, keeps the `sent` and `received` handle tables, delivers a
   * reply by handle (`replyTo`) and sets `wake`; as a leader, routes a `session-message` carrying `replyTo`. Advertised
   * beside `messages` (the daemon half needs peer binding). `send_message` checks the verified leader for it before
   * routing a reply, and the leader checks the target for it before forwarding one.
   */
  messageReply: "messageReply",
  /**
   * `messageRoute`: as a daemon, answers the leader's `deliver-message` and `message-receipt`; as a leader, routes a
   * `session-message`. Advertised by every daemon (any may lead; receiving a forward needs no peer binding of its own).
   * `send_message` checks the verified leader for it before sending a message off its machine, and the leader checks
   * the target for it (with `messages`) before forwarding.
   */
  messageRoute: "messageRoute",
  /**
   * `messageSession`: as a daemon, takes a `message` frame and a `deliver-message` addressed to a session by its
   * conversation or remote session id (`toSession`) and delivers it to the one live `claude` its own sources show under
   * that id; as a leader, routes a `session-message` carrying `toSession`. Advertised beside `messages`, as
   * `messageReply` is. `send_message` checks the verified leader and the target for it, and the leader the target.
   */
  messageSession: "messageSession",
  /**
   * `messages`: as a daemon, binds `inbox` listeners by peer pid and delivers `message` frames to its own tasked panes
   * (docs/messaging.md); advertised only where the host names a socket's peer.
   */
  messages: "messages",
  /**
   * `metrics`: the op — a daemon without it ignores the op, which an app sees only as a timeout.
   */
  metrics: "metrics",
  /**
   * `ownerReply`: as a daemon, answers `owner-reply` (docs/pwa-reply.md): the owner's reply into a tasked session by
   * task id or an untasked one by its pane and verified conversation, Claude and Codex alike. Advertised beside
   * `messages` (delivery needs a bound listener). Daemon half only: the leader takes no part. An older daemon ignores
   * the unknown op, which an app sees only as a timeout, so the PWA offers a reply only on a machine advertising it.
   */
  ownerReply: "ownerReply",
  /**
   * `pinAccount`: as a leader, routes on `TaskSpec.pin.account` and `TaskSpec.avoid` — what a client checks of the
   * verified leader before writing either. An older leader would rebuild the spec without both; the record's
   * `PIN_SENTINEL` makes it unreadable to one instead (`TaskSpec.pin`).
   */
  pinAccount: "pinAccount",
  /**
   * `queueRemote`: as a leader, takes `QueueRequest.remote` (the tasks whose `remoteSession` is that id, past the
   * reply's cap). Leader half only, advertised unconditionally. A client sends it only to a verified leader advertising
   * it; an older one ignores the key and answers the capped list, which a lookup reads as the leader's whole answer.
   */
  queueRemote: "queueRemote",
  /**
   * `repeat`: as a leader, parses, keeps and re-seals `TaskSpec.repeat`, `series` and `failures` behind
   * `REPEAT_DEP_SENTINEL`, mints a series' next run when one finishes, caps live series at admission
   * (`REPEAT_LIMITS.liveSeries`) and takes `AmendRequest.repeat` (DESIGN.md, Scheduler, "Repeating tasks"). Leader half
   * only: a run is an ordinary task to every daemon. A client writes `repeat`, at create or by amend, only to a
   * verified leader advertising it: an older leader holds the record unreadable and refuses the amend key.
   */
  repeat: "repeat",
  /**
   * `reportedDone`: this daemon ingests a session's `done` report, and as a leader acts on `TaskSpec.until` and `after:
   * "done"` — what a client checks of the verified leader before writing either, since an older leader strips `until`
   * on its first write and holds a `done` edge unreadable.
   */
  reportedDone: "reportedDone",
  /**
   * `runNow`: as a leader, answers `run-now` — what a client checks of the verified leader before offering it (an older
   * one refuses the op as unknown).
   */
  runNow: "runNow",
  /**
   * `runNowPaused`: as a leader, `run-now` places past a whole-queue pause too. A client offers Start now for a task
   * the pause alone holds only to a verified leader advertising it: an older one answers `unplaceable`.
   */
  runNowPaused: "runNowPaused",
  /**
   * `sessionAccount`: as a daemon, sends `SessionEntry.accountId` on an app's `sessions` (docs/session-view.md D6).
   * Advertised unconditionally: the exclave scan always runs. The PWA names an untasked session's account only on a
   * machine advertising it, and reads an entry's `accountId` from no other.
   */
  sessionAccount: "sessionAccount",
  /**
   * `sessionDigest`: as a daemon, keeps each bound process's session digest (docs/session-view.md D1), answers
   * `session-digest` and sends `SessionEntry.plan` on an app's `sessions`. Advertised unconditionally, as
   * `sessionLive`: the conversation table it reads always runs. An older daemon ignores the unknown op, which an app
   * sees only as a timeout, so a client sends it, and reads `plan`, only for a machine advertising it.
   */
  sessionDigest: "sessionDigest",
  /**
   * `sessionLive`: as a daemon, sends `SessionEntry.live` on an app's `sessions` and `MachineStatus.sg` on every status
   * (docs/work.md, "Wire"). Advertised unconditionally, as `sessionTag`: the conversation table both read always runs.
   * A client without it on a machine reads its untasked sessions as state unknown and re-reads them on `sess` changes.
   */
  sessionLive: "sessionLive",
  /**
   * `sessionTag`: as a daemon, answers `session-tag` (the owner's label on an untasked conversation, DESIGN.md,
   * "Session identity", "The owner's label"), keeps it in `conversations.json` and joins it into `SessionEntry.tags` as
   * `owner.label`. Advertised unconditionally: the conversation table it needs starts with the session-events
   * capability, which every daemon runs. The PWA offers a session's Rename only on a machine advertising it: an older
   * daemon ignores the unknown op, which an app sees only as a timeout.
   */
  sessionTag: "sessionTag",
  /**
   * `sessionView`: as a daemon, answers `session-view` (the owner's lease on a pane's live view) and sends
   * `session-view-event` batches while a lease is open; it also tells each viewed Claude pane's `session-feed` child
   * its viewer count, and maps a viewed Codex pane's messages and items (docs/session-view.md D4,
   * docs/session-events.md E4 and E5). Advertised unconditionally, as `sessionDigest`: the conversation table it reads
   * always runs. An older daemon ignores the unknown op, which an app sees only as a timeout, so the PWA opens a view
   * only on a machine advertising it.
   */
  sessionView: "sessionView",
  /**
   * `softClose`: as a daemon, honours `availability`'s `soft`, keeps `closed.drainAt` and reports `MachineStatus.dr`;
   * as a leader, drains a machine only from `drainStart` (`dr`, else `cl` for a daemon without it). A client offers the
   * soft close only to a target advertising it under a verified leader advertising it.
   */
  softClose: "softClose",
  /**
   * `successor` (passing a task to a successor, the outside path): as a daemon, answers `push-branch`; as a leader,
   * answers `pass` and routes and admits a task carrying `spec.succeeds`. What `pass_task`, the PWA and the CLI check
   * of the verified leader, and what a leader checks of the old task's machine before it asks for a push. The session's
   * own path has a capability of its own (`successorSelf`): a leader advertising only `successor` would drop a
   * session's `session-pass` event and time the tool out on every attempt.
   */
  successor: "successor",
  /**
   * `successorAuto`: as a leader, runs the automatic quota trigger and writes `trigger: "quota"` with `since`. Nothing
   * gates on it yet; it marks the leader's version in `status`.
   */
  successorAuto: "successorAuto",
  /**
   * `successorCarried`: carried branches (DESIGN.md, "Carried branches"). As a daemon, takes `pass_to_successor`'s
   * `branches` and `push-branch`'s `carried`, and may leave the task's own branch unpushed; as a leader, takes
   * `SessionPass.carried` (and one without its own `remoteBranch`), sends `push-branch`'s `carried`, keeps
   * `TaskSpec.carried` behind `CARRIED_DEP_SENTINEL` and routes on it (`carried_absent`). A daemon sends either only to
   * a leader advertising it, and a leader sends `carried` only to a machine advertising it.
   */
  successorCarried: "successorCarried",
  /**
   * `successorSelf`: as a daemon, ingests the `pass` frame of its local socket and answers `pass-close`; as a leader,
   * ingests `session-pass`. What `pass_to_successor` checks of the verified leader.
   */
  successorSelf: "successorSelf",
  /**
   * `taskId`: the spawn field — a daemon without it spawns a duplicate rather than refusing one.
   */
  taskId: "taskId",
  /**
   * `taskTags`: as a leader, parses, keeps and re-seals `TaskSpec.tags` behind `TAGS_DEP_SENTINEL` and takes
   * `AmendRequest.ownerTags`, and sends `SpawnRequest.ref` to a daemon advertising it; as a daemon, takes
   * `SpawnRequest.ref`. A client writes `tags` or `ownerTags` only to a verified leader advertising it (a continuation
   * drops its copied tags instead of refusing), since an older leader holds a tagged record unreadable.
   */
  taskTags: "taskTags",
  /**
   * `traits`: as a daemon, fills `ExclaveInfo.traits` from its own config; as a leader, routes on `TaskSpec.requires`
   * (`trait_absent`). Clients write `requires` only to a verified leader advertising it: an older one drops the field,
   * and the sentinel (`REQUIRES_DEP_SENTINEL`) only keeps it from placing the task anywhere. One build does both
   * halves.
   */
  traits: "traits",
  /**
   * `usage`: the `usage` op (DESIGN.md, Daemon, "Token usage"); a daemon without it drops the op, so the archivist
   * pulls only from a machine advertising it.
   */
  usage: "usage",
  /**
   * `watchComments`: as a leader, takes a `watch-set` entry's `comments` and `since`, reads that PR's review activity
   * (the `m<i>` run) and sends a `comments` event (docs/watch-comments.md; DESIGN.md, "PR status", "Review activity").
   * A daemon sends either field only to a verified leader advertising it: an older leader's `parseWatchSet` refuses the
   * entry `invalid`, and the daemon ends the watch. Advertised by every daemon, as `watches`, since any may lead. A
   * daemon of build step 2 advertises it with no daemon half (its `watch` frame refuses a `comments` field), as
   * `watches` was before its frame existed. A leader sends `comments` only for a watch whose set asked for it: no
   * second flag.
   */
  watchComments: "watchComments",
  /**
   * `watchRepos`: as a leader, takes a `watch-set` entry of kind `repo` with its `cursor`, reads that repository in its
   * PR poller and sends a `repo` event (DESIGN.md, "PR status", "Watched repositories"); as a daemon, takes a
   * repository's URL and the `declare` op in its `watch` frame. A daemon leaves its `repo` entries out of a set to a
   * leader without it, which would refuse them `invalid` and so end them.
   */
  watchRepos: "watchRepos",
  /**
   * `watches`: as a leader, takes `watch-set`, reads watched PRs and runs in its PR poller and sends `watch-event`; as
   * a daemon, keeps its sessions' watch table (the local `watch` frame, `watch-set`) and places a note for each
   * `watch-event`. A leader sends `watch-event` only to a machine advertising it, and a daemon sends `watch-set` only
   * to a verified leader advertising it. An older leader drops the unknown event op. A step-2 daemon (which advertised
   * this before the table existed) answers every event `delivered: []`, so nothing is ever marked delivered for it, and
   * closes a `watch` frame as malformed.
   */
  watches: "watches",
} as const;

export type Capability = (typeof CAPABILITIES)[keyof typeof CAPABILITIES];

export const QUOTA_SOURCES = ["cache", "session"] as const;

/**
 * Where a quota number came from, newest wins per account: `cache` is the
 * `cachedUsageUtilization` Claude Code itself leaves in the exclave's
 * `.claude.json`, which the daemon keeps fresh with a `/usage` run (M4) — the
 * one source a daemon emits. `session` was a running session's own rate-limit
 * report (M2–M4), still read because an older daemon's status carries it, and
 * so does a decision record's `QuotaBasis` at rest.
 */
export type QuotaSource = (typeof QUOTA_SOURCES)[number];

/**
 * One account's newest quota observation on this daemon. Keys are short and
 * every number an integer: the whole `status` is padded to `STATUS_MAX_CT_LENGTH`
 * and sent to every app every 30s, and the inputs are already
 * smoothed or stepped, so a float would claim precision nobody has.
 */
export interface ScopedWindow {
  /** Model display name as Claude Code reports it (`"Fable"`); the id is not cached. */
  readonly m: string;
  /** Used, whole percent. */
  readonly p: number;
  /** Resets at, unix seconds. */
  readonly r?: number;
}

export interface QuotaObservation {
  /** Index into the register blob's `exclaves`; the account id lives there, not here. */
  readonly x: number;
  /** Five-hour window used, whole percent. */
  readonly h?: number;
  /** Seven-day window used, whole percent. */
  readonly d?: number;
  /** Five-hour window resets at, unix seconds. */
  readonly hr?: number;
  /** Seven-day window resets at, unix seconds. */
  readonly dr?: number;
  /**
   * Weekly windows scoped to one model (Claude Code's `weekly_scoped` limits —
   * the "Current week (Fable)" bar), beside the all-models `d`. A list keyed by
   * the model's display name rather than a field per model: the next model
   * with its own cap must not be a schema change. Readers take the max over
   * `d` and these.
   */
  readonly w?: readonly ScopedWindow[];
  /**
   * Usage credits spent, whole percent of the monthly cap — what a full window
   * spills into. Absent when credits are off or uncapped. No reset stamp: the
   * cache doesn't say when the month turns.
   */
  readonly c?: number;
  /**
   * Credits spent and the monthly cap in cents (4104 is $41.04) — credits are
   * USD — whatever exponent the cache used: the daemon rescales, readers divide
   * by 100. What routing decides spent on (`c` rounds), and the card's "$41 of
   * $50". Both or neither, and only beside `c`.
   */
  readonly cu?: number;
  readonly cl?: number;
  readonly s: QuotaSource;
  /** Observed at, unix seconds. */
  readonly at: number;
}

/**
 * Payload of the sealed `status` blob (`op: "status"`). Pressure fractions are
 * whole percent, smoothed over ~2 min daemon-side so no reader needs a window
 * of its own. Absent fields are unknown — never null — so the blob stays small.
 * On the wire it also carries `_`, spaces that pad every status to one sealed
 * length (`daemon/src/status.ts`); readers ignore it, so it is not declared here.
 *
 * Indexed fields (`sess`, `quota[].x`) refer to the register blob's `exclaves`,
 * and `scan` names which blob: a status whose `scan` disagrees with the
 * `MachineInfo.scannedAt` a reader holds is dropped for that tick, the same
 * rule the app applies between `rescan` and `machine-info`.
 *
 * "The register blob's" is load-bearing on both ends. Three scan stamps exist:
 * the daemon's `state.scannedAt` advances on every hourly rescan but a
 * re-register happens only when the repo set changed (`daemon/src/run.ts`), and
 * a `rescan` reply stamps a third `Date.now()` that the app merges into
 * `Machine.scannedAt`. The sender stamps the blob it last *registered*; the
 * reader compares against that blob's decrypted `scannedAt`, never against
 * `Machine.scannedAt` — either slip drops every status until the next
 * repo-set change.
 */
export interface MachineStatus {
  /** Sampled at, unix seconds. */
  readonly at: number;
  /** `MachineInfo.scannedAt` of the register blob whose `exclaves` this indexes — ms, as that field is. */
  readonly scan: number;
  readonly cpu?: number;
  readonly mem?: number;
  readonly disk?: number;
  /** Disk free, MiB. */
  readonly free?: number;
  /** Disk read / write rate, KiB/s. */
  readonly rd?: number;
  readonly wr?: number;
  /** Running sessions per exclave, by index. */
  readonly sess?: readonly number[];
  readonly quota?: readonly QuotaObservation[];
  /**
   * Present only when the daemon trimmed this status to fit the relay's
   * bound: how many quota entries it dropped, from the last exclave down — 0
   * when only per-model windows or reset stamps went. In a trimmed status an
   * exclave without an observation is unknown, not unobserved.
   */
  readonly tr?: number;
  /**
   * Exclaves whose login has expired, by index, as `quota[].x` (M4, Auth
   * health; decided #6): the compact form, since auth shares the status's
   * budget with quota. `ax`, `ae` and `au` are disjoint; an exclave in none of
   * them is `ok` on a daemon advertising `CAPABILITIES.authHealth` and `unknown`
   * on any other, and only `ax` is filtered from placement. Never trimmed —
   * `fitStatus` (`daemon/src/status.ts`) takes only quota detail, quota and
   * `sess` — so at most `STATUS_MAX_AUTH_EXPIRED` entries across the three
   * lists, a reader refusing more, or an index repeated within or across them.
   * Status and info arrive separately, so an index may name no exclave of the
   * info a reader holds: range-check against its `exclaves`, as for `sess` and
   * `quota[].x`. Absent from older daemons, and when none has expired.
   */
  readonly ax?: readonly number[];
  /**
   * Exclaves whose login expires within `AUTH_EXPIRING_MS`, as
   * `[exclave index, expiry in unix seconds]`. Still placed. A reader treats a
   * time already past as expired. Absent from older daemons (which ignore it),
   * and when none is expiring.
   */
  readonly ae?: readonly (readonly [number, number])[];
  /**
   * Exclaves whose credentials the daemon could not read, or has not read yet
   * (a fresh daemon lists every signed-in exclave here until its first read
   * lands). Still placed; says nothing, so it neither alerts nor clears one.
   */
  readonly au?: readonly number[];
  /**
   * Trait probes reading failing (M4, Traits), each `[exclave index, trait index into that
   * exclave's `ExclaveInfo.traits`]` — the registered blob's, so a reader range-checks both
   * against the info it holds. Routing rejects the exclave for a task requiring that trait
   * (`trait_unhealthy`). Disjoint from `tu`, at most `STATUS_MAX_TRAIT_PAIRS` across both,
   * `tf` first, and never trimmed. A reader refuses more, or a pair repeated within or across
   * the two. Absent from older daemons (which ignore it), and when none is failing.
   */
  readonly tf?: readonly (readonly [number, number])[];
  /**
   * Trait probes not yet known, as `tf`'s pairs: not run yet, or the last run timed out or
   * could not start. Still placed; says nothing. Disjoint from `tf`, never trimmed.
   */
  readonly tu?: readonly (readonly [number, number])[];
  /**
   * The daemon's task-launch gate is closed (`EndedTasks.drain`: a self-update's
   * restart, or a shutdown), so a task launch sent now is refused `internal_error`
   * and sits reserved until its TTL; routing filters the machine (`draining`).
   * Never trimmed, like `ax`. Absent when the gate is open, and from older daemons;
   * an older reader ignores it.
   */
  readonly drn?: true;
  /**
   * Unix ms this machine was closed to new scheduled work (docs/drain.md), absent while
   * open. Never trimmed. Not `QuotaObservation.cl` (credit limit), which is a field of a
   * quota entry.
   */
  readonly cl?: number;
  /**
   * Unix ms the drain of this close began (`closed.drainAt`, docs/drain.md N5): only beside `cl`; absent while
   * soft-closed, while open, and from an older daemon. Never trimmed: a trimmed `dr` would stop a drain the owner
   * started. Not `QuotaObservation.dr` (seven-day reset), a field of a quota entry.
   */
  readonly dr?: number;
  /**
   * The custodian seat's view (docs/custodian.md; DESIGN.md, "The custodian's status and the machine card"):
   * display-only, never trimmed by `fitStatus`, absent from a daemon with no seat. Not `QuotaObservation.cu`
   * (credits). `e` is the last round's end, unix **seconds** like `at`. `n` is the last round's closed, nudged and
   * flagged counts, each capped at 999. `rc` is the running round's Remote Control id: present only while `s` is
   * `running` and only as `isRemoteSessionId` passes it.
   */
  readonly cu?: CustodianStatus;
  /**
   * This machine's own `gh`'s GitHub API budget (DESIGN.md, "GitHub rate limits"): display-only but for the leader's
   * `github` push, never trimmed by `fitStatus` (it is at most ~70 bytes), absent with no `gh`, no login, or a failed
   * last read. A bad `gh` is dropped alone, never the status.
   */
  readonly gh?: GithubRate;
  /**
   * Quota per agent login (DESIGN.md, Daemon, "Codex login"): `x` indexes `MachineInfo.logins`, never `exclaves`. At
   * most `STATUS_MAX_LOGINS`. Trimmed with quota detail (windows, then resets), and its entries go before any Claude
   * quota entry; a status carrying `tr` may have dropped them, so a login without an entry there is unknown.
   */
  readonly lq?: readonly QuotaObservation[];
  /** Logins whose sign-in the backend refuses (expired), by `logins` index. Never trimmed. */
  readonly lx?: readonly number[];
  /** Logins not read yet or unreadable (unknown), by `logins` index. Never trimmed. */
  readonly lu?: readonly number[];
  /**
   * Logins the backend blocks from included usage (`ordinaryUsageAllowed: false`), by `logins` index. Never trimmed.
   * `lx`, `lu` and `lb` are disjoint and at most `STATUS_MAX_LOGINS` together; a reader refuses more, or a repeat,
   * and range-checks each index against the `logins` of the info it holds. A login in none of them, signed in, is ok.
   */
  readonly lb?: readonly number[];
  /**
   * The session generation (docs/work.md, "`MachineStatus.sg`"): a number the daemon changes whenever its answer to an
   * app's `sessions` would show something new (a pane appears or goes, a task, label, tag or `live` state or reason
   * changes), so a client re-reads that machine's sessions when it differs from the last it saw. Compare for
   * inequality only: a restart starts it afresh (seeded from the boot time in unix ms, so above the last process's in practice, but not promised). Display-only,
   * never trimmed by `fitStatus`, absent from a daemon without `CAPABILITIES.sessionLive` and for a tick whose sessions
   * read failed. A bad `sg` is dropped alone, never the status.
   */
  readonly sg?: number;
}

/**
 * `MachineStatus.lq` entries at most, and `lx`, `lu` and `lb` entries at most combined. One login per agent in V1 and
 * two agents designed (docs/agents.md), so four leaves room without a schema change.
 */
export const STATUS_MAX_LOGINS = 4;

/** A budget's reading: `[limit, remaining, reset]`, reset in unix seconds, remaining at most limit, limit above 0. */
export type GithubBudget = readonly [number, number, number];

/**
 * `MachineStatus.gh`. `u` is the GitHub user id the daemon's `gh` is signed in as, which is what tells budgets
 * apart: every machine signed in as one user reads the same budget, and the leader alerts once per user, not per
 * machine. Absent until `gh api user` has answered; a reading without it is never alerted on. `c` is the REST core
 * budget, `g` the GraphQL one; at least one is present.
 */
export interface GithubRate {
  readonly u?: number;
  readonly c?: GithubBudget;
  readonly g?: GithubBudget;
}

/** The two budgets a `github` push names: REST core and GraphQL, as `GithubRate.c` and `.g`. */
export const GITHUB_RESOURCES = ["core", "graphql"] as const;
export type GithubResource = (typeof GITHUB_RESOURCES)[number];

export const CUSTODIAN_STATES = ["idle", "running", "paused", "failing"] as const;
export type CustodianState = (typeof CUSTODIAN_STATES)[number];

export interface CustodianStatus {
  readonly s: CustodianState;
  readonly e?: number;
  readonly n?: readonly [number, number, number];
  readonly rc?: string;
  /**
   * A pause holds behind `running` or `failing`, which outrank `paused` in `s`: the card offers Resume from it. Only
   * `true`, only beside those two states.
   */
  readonly p?: true;
}

/**
 * `MachineStatus.ax`, `ae` and `au` entries at most, **combined**. What bounds
 * them is the machine's exclave count; 16 is far past any real one (the budget
 * holds five exclaves' quota whole), and 16 entries cost under 200 of the
 * ~1,100 bytes a status may hold, which is what lets the lists go untrimmed.
 * The name predates `ae`/`au`; kept, since a rename touches older-reader-facing
 * code for nothing.
 */
export const STATUS_MAX_AUTH_EXPIRED = 16;

/** `MachineStatus.tf` and `tu` pairs at most, combined; `tf` first. */
export const STATUS_MAX_TRAIT_PAIRS = 16;

/**
 * A refresh token's remaining life at which an exclave reads `expiring`: Claude
 * Code's own "Your login expires in N days" threshold.
 */
export const AUTH_EXPIRING_MS = 3 * 24 * 60 * 60 * 1000;

/** Resolutions the daemon's metrics store keeps, seconds — raw, 5-min and hourly tiers. */
export const METRICS_STEPS = [30, 300, 3600] as const;

export type MetricsStep = (typeof METRICS_STEPS)[number];

/**
 * Points per series one `metrics` request may span, `(to - from) / step + 1`:
 * a month hourly, or two days at 5 min. Bounds the store's work; what bounds
 * the reply is `ENVELOPE_MAX_CT_LENGTH`, checked on the sealed reply.
 */
export const METRICS_MAX_POINTS = 720;

/** `op: "metrics"` — history from the daemon's local store; the PWA asks when a chart opens. */
export interface MetricsRequest {
  /** Unix seconds, inclusive. */
  readonly from: number;
  readonly to: number;
  readonly step: MetricsStep;
  /**
   * `METRIC_NAMES` values to return; absent means every series. A chart asks
   * for its panel's names so the reply fits one envelope — every series of a
   * multi-exclave machine at a day's 5-min points does not. A name this daemon
   * doesn't keep matches nothing, so a newer app gets fewer series, not an error.
   */
  readonly names?: readonly string[];
  /**
   * Prometheus-style equality matchers, all of which a series must meet; a
   * label the series lacks reads as `""`. An account chart sends `{ account }`
   * so a multi-exclave machine's other accounts stay off the wire. A daemon that
   * predates the key ignores it and returns every series, so a caller filters
   * the reply again.
   */
  readonly labels?: Readonly<Record<string, string>>;
}

/**
 * Bounds on `MetricsRequest.names` (entries, each name) and `.labels`
 * (matchers, each name and value): every entry costs a comparison per series read.
 */
export const METRICS_MAX_FILTERS = 8;
export const METRICS_MAX_FILTER_LENGTH = 128;

/** Prometheus's data model and nothing else, so an external metrics stack is a consumer, not a redesign. */
export interface MetricsSeries {
  readonly metric: string;
  /** `machine`, `exclave`, `account` as applicable. */
  readonly labels: Readonly<Record<string, string>>;
  /** `[unix seconds, value]`, ascending. */
  readonly points: readonly (readonly [number, number])[];
}

export interface MetricsResponse {
  readonly series: readonly MetricsSeries[];
}

/**
 * Codes the transport can answer any op with, whatever its handler would have
 * said (`ErrorResponse`): `internal_error` from a crashed handler, `too_large`
 * from a reply that would seal past `ENVELOPE_MAX_CT_LENGTH`.
 */
export const TRANSPORT_ERROR_CODES = ["internal_error", "too_large"] as const;

export type TransportErrorCode = (typeof TRANSPORT_ERROR_CODES)[number];

/** `too_large`: the reply would not fit one envelope — ask fewer `names` or a coarser step. */
export const METRICS_ERROR_CODES = ["invalid_request", ...TRANSPORT_ERROR_CODES] as const;

export type MetricsErrorCode = (typeof METRICS_ERROR_CODES)[number];

export interface MetricsError {
  readonly ok: false;
  readonly code: MetricsErrorCode;
  readonly message: string;
}

export type MetricsReply = MetricsResponse | MetricsError;

/**
 * The agents whose token usage a daemon reads (DESIGN.md, Daemon, "Token usage"). A reader keeps a slug it does not
 * know (`USAGE_LIMITS.label`): a newer daemon's agent costs a label on a chart, never the pull.
 */
export const USAGE_AGENTS = ["claude", "codex"] as const;

/**
 * Where a session ran when its cwd names no repo the daemon knows: a fixed bucket, never the path, which can hold a
 * worktree slug made from a prompt's first words.
 */
export const USAGE_PROJECT_BUCKETS = {
  home: "(home)",
  seance: "(séance)",
  tmp: "(tmp)",
  other: "(other)",
  unknown: "(unknown)",
} as const;

/** Bounds on a usage row's labels: a slug-like harness or agent, a model id, a repo origin, an account id. */
export const USAGE_LIMITS = {
  label: 64,
  model: 128,
  project: 256,
  account: 128,
  /** Rows one `usage` reply carries at most; the reply is also cut to `REPLY_JSON_BUDGET`. */
  page: 500,
} as const;

/**
 * One hour's usage of one model, by one agent and harness, on one account, for one project, on the answering machine:
 * counters as the daemon has summed them so far. A row changes while its hour is open, and when a session's count
 * moves to the model it used most, so a reader replaces the row it holds with a newer `q`, never adds to it.
 */
export interface UsageRow {
  /** The UTC hour's start, unix seconds. */
  readonly h: number;
  /** `USAGE_AGENTS`, or a newer daemon's slug. */
  readonly ag: string;
  /** The Claude config dir's id (an exclave's, or the `<id>` of a `~/.claude-<id>` that is none); `""` for Codex. */
  readonly x: string;
  /** The raw account id the daemon knows the sessions by (`ExclaveInfo.accountId`, `AgentLogin.accountId`); `""` when unknown. */
  readonly ac: string;
  /** The harness: Claude Code's `entrypoint` (`cli`, `claude-desktop`, `sdk-ts`), Codex's `originator`. */
  readonly e: string;
  /** The model id the provider served (`claude-opus-5-5`, `gpt-5.1-codex`). */
  readonly m: string;
  /** `RepoEntry.origin` (`github.com/owner/repo`), else one of `USAGE_PROJECT_BUCKETS`. */
  readonly p: string;
  /** Uncached input tokens. */
  readonly in: number;
  readonly out: number;
  /** Cache writes held 5 minutes and 1 hour. */
  readonly cw5: number;
  readonly cw1: number;
  /** Cache reads. */
  readonly cr: number;
  /** Requests (one model response each). */
  readonly req: number;
  /** Sessions counted here: each once, in its first hour, under the model it used most. */
  readonly ses: number;
  /** The daemon's change sequence: higher is newer within one `epoch`. */
  readonly q: number;
}

/** `op: "usage"`: every row the daemon changed after sequence `after`, oldest change first. Unknown keys are ignored. */
export interface UsageRequest {
  readonly after: number;
}

export interface UsageResponse {
  /**
   * The daemon's usage store, minted when it was created: a sequence from another epoch says nothing about this
   * one, so a reader whose epoch differs asks again from 0.
   */
  readonly epoch: string;
  readonly rows: readonly UsageRow[];
  /** More rows changed after the last one here: ask again from its `q`. */
  readonly more: boolean;
}

/** `internal_error` also stands for a daemon whose usage store could not open. */
export const USAGE_ERROR_CODES = ["invalid_request", ...TRANSPORT_ERROR_CODES] as const;

export type UsageErrorCode = (typeof USAGE_ERROR_CODES)[number];

export interface UsageError {
  readonly ok: false;
  readonly code: UsageErrorCode;
  readonly message: string;
}

export type UsageReply = UsageResponse | UsageError;

/** Nothing to ask: the archivist answers with what it holds. Unknown keys are ignored. */
export type ArchiveStatusRequest = Record<string, never>;

export const ARCHIVE_INGEST_SOURCES = ["store", "registry", "status", "pull"] as const;

export type ArchiveIngestSource = (typeof ARCHIVE_INGEST_SOURCES)[number];

export interface ArchiveTableStatus {
  readonly rows: number;
  /** Ms epoch of the oldest row; null when the table is empty. */
  readonly oldest: number | null;
}

/**
 * Finished tasks whose row SQLite refused and that have not archived since, this process only (A36k):
 * a count and a time, never an id.
 */
export interface ArchiveRefusals {
  readonly tasks: number;
  /** Ms the oldest of them was first refused in this process; null when `tasks` is 0. */
  readonly since: number | null;
}

/** Counts, sizes and timestamps only: no id, name, prompt or account crosses in it. */
export interface ArchiveStatusResponse {
  readonly ok: true;
  /** Ms; the seat socket's latest accepted register in this process. */
  readonly onlineSince: number | null;
  /** Ms, per source, this process only: null until the first success after start. */
  readonly lastIngest: Readonly<Record<ArchiveIngestSource, number | null>>;
  /** The tables are null until the first background count pass finishes (the reply never scans). */
  readonly tasks: ArchiveTableStatus | null;
  /** Raw, 5-min and hourly tiers summed. */
  readonly samples: ArchiveTableStatus | null;
  readonly events: ArchiveTableStatus | null;
  /** Bytes, each file plus its `-wal`. */
  readonly database: { readonly archiveBytes: number; readonly metricsBytes: number };
  /** Ms the counts were taken; null with them. */
  readonly countedAt: number | null;
  /** Absent from an archivist that predates it, or when unreadable: the card then shows nothing for it. */
  readonly refused?: ArchiveRefusals;
}

export const ARCHIVE_STATUS_ERROR_CODES = ["invalid_request", ...TRANSPORT_ERROR_CODES] as const;

export type ArchiveStatusErrorCode = (typeof ARCHIVE_STATUS_ERROR_CODES)[number];

export interface ArchiveStatusError {
  readonly ok: false;
  readonly code: ArchiveStatusErrorCode;
  readonly message: string;
}

export type ArchiveStatusReply = ArchiveStatusResponse | ArchiveStatusError;

/**
 * Steps `archive-metrics` takes, seconds: the daemon's three tiers, then 6 h and
 * 1 d, which the archive averages from its hourly tier at query time so 90 days
 * and a year fit `METRICS_MAX_POINTS`.
 */
export const ARCHIVE_METRICS_STEPS = [...METRICS_STEPS, 21_600, 86_400] as const;

export type ArchiveMetricsStep = (typeof ARCHIVE_METRICS_STEPS)[number];

/**
 * `op: "archive-metrics"` — history from the archivist's `metrics.sqlite`
 * (DESIGN.md, Archivist, A31–A33): `MetricsRequest`'s range, step and filters
 * over exactly one target. `machine` is a device id, its own observed series
 * (retired machines included). `account` is the `account:<hex>` store key,
 * never a raw id: every series labelled with it from any observer, merged per
 * bucket at query time. Same point cap per series as `metrics`. The reply is
 * a `MetricsReply`: past one envelope (a year at 1 d with many series) it is
 * `too_large`, and the ask is fewer `names` or a shorter range.
 */
export type ArchiveMetricsRequest = Omit<MetricsRequest, "step"> & { readonly step: ArchiveMetricsStep } & (
    | { readonly machine: string; readonly account?: never }
    | { readonly account: string; readonly machine?: never }
  );

/** The finished states the archive keeps (A16), each an `outcome` filter. */
export const ARCHIVE_TASK_OUTCOMES = [
  "done",
  "failed",
  "cancelled",
  "superseded",
] as const satisfies readonly TaskState[];

export type ArchiveTaskOutcome = (typeof ARCHIVE_TASK_OUTCOMES)[number];

/** Rows an `archive-tasks` page holds when the request names no `limit`, and the most it may name. */
export const ARCHIVE_TASKS_PAGE = 20;
export const ARCHIVE_TASKS_MAX_PAGE = 50;

/** Where the next page starts: the last row of the one before, in the page's order. */
export interface ArchiveTasksCursor {
  readonly endedAt: number;
  readonly createdAt: number;
  readonly id: string;
}

/**
 * `op: "archive-tasks"` — one page of archived tasks, newest first by
 * `ArchivedTask.endedAt`, then `createdAt`, then id. Every filter is optional
 * and they combine. `since`/`until` bound `endedAt` (ms; `until` exclusive).
 * `title` is a substring of the task's title, case-insensitive for ASCII
 * letters only (SQLite's `LIKE`): "øl" does not find "Øl-oppsett". A task with no
 * title never matches, since its shown title comes from the prompt the archive
 * never holds.
 */
export interface ArchiveTasksRequest {
  readonly limit?: number;
  readonly before?: ArchiveTasksCursor;
  readonly repo?: string;
  readonly outcome?: ArchiveTaskOutcome;
  /** The assigned machine's device id. */
  readonly machine?: string;
  /** The `account:<hex>` store key. */
  readonly account?: string;
  readonly since?: number;
  readonly until?: number;
  readonly title?: string;
}

/**
 * One archived task. `task` is the archive's copy (`archivedTask`): no prompt,
 * no attachment manifest, no raw account id. `endedAt` is when the archive
 * first held it finished, the nearest the record allows (it carries no finish
 * time). `machine` is the assigned machine's last known name, `account` the
 * store key it ran under and `alias` that account's, display only.
 */
export interface ArchivedTask {
  readonly task: Task;
  readonly endedAt: number;
  readonly machine: string | null;
  readonly account: string | null;
  readonly alias: string | null;
}

/**
 * A machine the archive holds assigned tasks for, display only (A24): `name`
 * its last known one (null when the archive never resolved one), `lastSeen`
 * the newest `ArchivedTask.endedAt` among its tasks.
 */
export interface ArchivedMachine {
  readonly deviceId: string;
  readonly name: string | null;
  readonly lastSeen: number;
}

/** The most machines one `archive-tasks` reply lists. */
export const ARCHIVE_MACHINES_MAX = 100;

export interface ArchiveTasksResponse {
  readonly ok: true;
  /** Filled to `REPLY_JSON_BUDGET`: fewer than `limit` when the rows are large, never none while any match. */
  readonly tasks: readonly ArchivedTask[];
  /** Every task matching the filters, the cursor aside. */
  readonly total: number;
  /** Null when this page reached the last match. */
  readonly next: ArchiveTasksCursor | null;
  /**
   * Every machine the archive holds tasks for, the filters aside, newest first;
   * only on a page asked without `before`, and absent from an older archivist.
   */
  readonly machines?: readonly ArchivedMachine[];
}

export const ARCHIVE_TASKS_ERROR_CODES = ["invalid_request", ...TRANSPORT_ERROR_CODES] as const;

export type ArchiveTasksErrorCode = (typeof ARCHIVE_TASKS_ERROR_CODES)[number];

export interface ArchiveTasksError {
  readonly ok: false;
  readonly code: ArchiveTasksErrorCode;
  readonly message: string;
}

export type ArchiveTasksReply = ArchiveTasksResponse | ArchiveTasksError;

/**
 * The series the daemon's store keeps, one per `MachineStatus` field plus the
 * two quota windows — the same whole-percent / MiB / KiB/s units, so a chart
 * and a status tile read alike. Labels: `machine` on all; `exclave` on
 * `sessions` and quota; `account` on quota when the exclave's config dir says, `model` on `w`.
 * A daemon ahead may add names; a reader charts the ones it knows.
 */
/**
 * Disk floor, MiB free (`MachineStatus.free`): under it the scheduler filters a
 * machine out `disk_low`. Shared so the Fleet screen's Disk gauge turns red
 * exactly where routing stops.
 */
export const MIN_FREE_MIB = 1024;

/**
 * Memory ceiling, whole percent used (`MachineStatus.mem`): at or over it the
 * scheduler filters a machine out `mem_high`. Memory, not CPU, is what has
 * killed sessions and machines, and a session's memory stays for its life
 * where a CPU spike passes; below it the score's convex memory cost steers.
 */
export const MEM_HIGH_PCT = 92;

export const METRIC_NAMES = {
  cpu: "cpu_pct",
  mem: "mem_pct",
  disk: "disk_pct",
  free: "disk_free_mib",
  rd: "disk_read_kibs",
  wr: "disk_write_kibs",
  sess: "sessions",
  h: "quota_5h_pct",
  d: "quota_7d_pct",
  /** Label `model` carries the display name. */
  w: "quota_7d_model_pct",
  c: "quota_credits_pct",
  /** The daemon's own `gh` budget used, label `resource` (`core` or `graphql`); `MachineStatus.gh`. */
  gh: "github_used_pct",
} as const;

export type MetricName = (typeof METRIC_NAMES)[keyof typeof METRIC_NAMES];

/**
 * `continue` resumes a failed or cancelled task's session (`claude --resume <noted id>`) in the
 * worktree this machine's launch ledger noted for `SpawnRequest.continues`. It comes only
 * from the leader's dispatch of a continue task (DESIGN.md, Daemon, "Continuing a
 * session"); no direct client sends it.
 */
export type SpawnMode = "worktree" | "here" | "continue";

/**
 * Client names our own senders stamp into `SpawnRequest.client` — compile-time
 * discipline on the sending side only. The wire field stays free-text `string`:
 * a daemon must never reject a spawn over a client name minted after it was
 * built, so receivers never validate against this list.
 */
export const SPAWN_CLIENTS = ["pwa", "mcp", "raycast", "cli"] as const;

export type SpawnClient = (typeof SPAWN_CLIENTS)[number];

/**
 * The `client` every scheduler spawn and despawn carries: it audits as
 * `origin=relay client=scheduler` on another machine, `origin=leader` on the
 * leader's own, and it is what `task_launched` refuses on.
 */
export const SCHEDULER_CLIENT = "scheduler";

export interface SpawnRequest {
  /**
   * Set only by a drain-capable leader on a scheduler spawn: a closed machine answers it
   * `machine_closed` (routed again at once) rather than `internal_error` (an older
   * leader's TTL path).
   */
  readonly routesClosed?: true;
  readonly repo: string;
  readonly mode: SpawnMode;
  readonly prompt?: string;
  readonly title?: string;
  readonly model?: string;
  readonly effort?: string;
  /**
   * Start the session in plan mode (`--permission-mode plan`). Absent or false leaves the
   * flag off entirely, so the session inherits the machine's own settings.json default —
   * the standing behaviour for every other caller. Boolean, not free text: the flag's value
   * is a literal, so unlike `title`/`model`/`effort` nothing wire-supplied reaches the
   * command line. Optional: older clients don't send it, older daemons ignore it. The daemon
   * adds `--allow-dangerously-skip-permissions` beside it when its own user settings default
   * to `bypassPermissions`, so plan never hides bypass there (DESIGN.md, the `plan` bullet).
   */
  readonly plan?: boolean;
  /**
   * How much the session decides on its own (`AUTONOMY_LEVELS`, DESIGN.md "Autonomy level"):
   * the seed's preamble and the window's `SEANCE_AUTONOMY`. `steer` always travels with
   * `plan: true` (`withAutonomy`), so a daemon that ignores this field still starts in plan
   * mode; one that ignores `auto` runs the session as `checkpoint`, the safe direction.
   * Absent: `autonomyOf` reads `plan`.
   */
  readonly autonomy?: AutonomyLevel;
  /**
   * Which app-role client formed the request — audit trail only, so
   * `origin=relay` stays separable into "my phone" vs "an agent on my
   * laptop". Our senders stamp a `SpawnClient`; the wire keeps `string` so a
   * daemon never rejects a name minted after it was built. Optional: older
   * clients don't send it, older daemons ignore it.
   */
  readonly client?: string;
  /**
   * Dispatch idempotency (docs/scheduler.md): a daemon refuses a second spawn for a
   * task id one of its sessions already carries, with `task_running`. Bounded by
   * `TASK_ID_PATTERN`; a request outside it is malformed. Old daemons ignore it —
   * `CAPABILITIES.taskId` says which don't.
   */
  readonly taskId?: string;
  /** Set by the scheduler for Codex tasks that settle on their session's own report. */
  readonly requireReportTool?: true;
  /**
   * Start the worktree from this branch instead of the default (M4, stacking).
   * A branch name by `isBranchName` (git's `check-ref-format` rules), refused as
   * malformed otherwise; resolved against `refs/remotes/origin/<b>`, never
   * interpolated, and unresolvable is `base_not_found`. An old daemon drops it
   * and starts from the default branch, so it is sent only to a daemon
   * advertising `CAPABILITIES.baseBranch`. Set only by the leader's dispatch,
   * to the stacking predecessor's own `Task.branch` (DESIGN.md, Scheduler, "Stacking").
   */
  readonly baseBranch?: string;
  /**
   * The task stacks on a predecessor that left nothing to stack on — `done` with no PR or
   * pushed branch (mark-done, a no-PR session end, a `here` task) — so its worktree starts
   * from the default branch and its preamble says so (decided #4). Only ever `true`, never
   * beside `baseBranch`; set only by the leader's dispatch, sent only to a daemon advertising
   * `CAPABILITIES.baseBranch`. A note for the session's preamble: it changes no git act.
   */
  readonly noBase?: true;
  /**
   * The failed task whose worktree the session resumes. Required exactly when
   * `mode` is `"continue"`. Bounded by `TASK_ID_PATTERN`; resolved against the
   * receiving daemon's own launch ledger, never a path from the wire. An older
   * daemon refuses the mode as malformed.
   */
  readonly continues?: string;
  /**
   * The task's files, copied from its spec by the leader's dispatch. The daemon
   * fetches and verifies every one before launch, or refuses `attachment_unavailable`;
   * sent only to a daemon advertising `CAPABILITIES.attachments`.
   */
  readonly attachments?: readonly AttachmentRef[];
  /**
   * The PR a successor inherited from the task it succeeds (`Task.prUrl` of a task carrying
   * `TaskSpec.succeeds`), set only by the leader's dispatch. The daemon notes it in its launch
   * ledger (`TaskNote.continuedPr`) so the session's `hand_off_task` is accepted, only on a worktree
   * spawn sealed from the scheduler with `client: SCHEDULER_CLIENT` and a `taskId`; from any
   * other sender or beside another mode it is ignored, as an older daemon ignores it. `https:` exactly as `httpsUrl` returns it,
   * else it is ignored. Never logged.
   */
  readonly inheritedPr?: string;
  /**
   * The task's ref (`creator.ref`, and `creator.ref-url` as `url`), set only by the leader's dispatch and only to a
   * daemon advertising `CAPABILITIES.taskTags`. The daemon notes it in its launch ledger (`TaskNote.ref`) and reads it
   * only into an adapter's `Session` (`AdapterSession.task.ref`), only from a spawn sealed from the scheduler with
   * `client: SCHEDULER_CLIENT` and a `taskId`, in any mode; from any other sender it is ignored, as an older daemon
   * ignores it. Each value as `parseTagValue` holds it, else it is ignored. Display only, never logged.
   */
  readonly ref?: { readonly ref: string; readonly url?: string };
  /**
   * The agent to run, absent meaning Claude (DESIGN.md, Scheduler, "Codex tasks"). In a spawn, set only by the leader's
   * dispatch from `TaskSpec.agent`, and only to a daemon advertising `CAPABILITIES.codex`: an older daemon would drop
   * it and start Claude. A daemon with no driver for it refuses the spawn as malformed, never starts Claude instead.
   * A parsed `"claude"` is dropped, so no Claude record or spawn changes by a byte.
   */
  readonly agent?: AgentLoginKind;
}

/**
 * What `SpawnRequest.taskId` may hold: a routing id, so a UUID fits and a shell
 * metacharacter, a separator or a `:` doesn't — and the id is a `task:` key's
 * id part as it stands.
 */
export const TASK_ID_PATTERN = ROUTING_ID_PATTERN;

export const SPAWN_ERROR_CODES = [
  "repo_not_found",
  /** A session already carries the request's `taskId`; the reply's `id` names it. */
  "task_running",
  /**
   * A scheduler spawn (`client: SCHEDULER_CLIENT`) whose `taskId` this machine's
   * launch ledger holds as launched, with no session carrying it: the task ran
   * here once, and a leader re-dispatches one only on the ledger's proof that it
   * never landed — so this is a replay, a relay serving an old record (DESIGN.md,
   * threat model). Audited; nothing runs.
   */
  "task_launched",
  "fetch_failed",
  "no_default_branch",
  /** `baseBranch` names no branch on origin (M4, stacking). */
  "base_not_found",
  /**
   * A `mode: "continue"` spawn that cannot resume: not sealed by the scheduler, no
   * task id of its own or naming itself, no ledger record of the continued task, its
   * launch still in flight, no worktree noted (a `here` run), a different clone from
   * the one `repo` resolved to, a path outside `<clone>/.claude/worktrees/` or not
   * canonical, the worktree gone, a live session still in it, or a lock on it that is
   * not a stale Claude one. Nothing launched. The refusals up to the path check come
   * before the write-ahead launch record; the backend's (worktree gone again, live
   * pane, lock) come after it, and the handler retracts the entry, so none stays.
   */
  "not_continuable",
  /**
   * An attachment would not fetch, verify or decrypt before its deadline, or the spawn
   * carrying them was not the scheduler's. Nothing launched, nothing recorded: there is
   * never a session without its files. The message names the file by index, never by name.
   */
  "attachment_unavailable",
  /**
   * A scheduler spawn (`client: SCHEDULER_CLIENT`, sealed from the scheduler, or the leader's
   * in-process dispatch) to a machine closed to new work. Refused before the launch ledger's
   * write-ahead record, so nothing ran and nothing is recorded. A drain-capable leader routes
   * the task again; an older one fails it.
   */
  "machine_closed",
  "launch_error",
  "claude_died",
  "timeout",
  ...TRANSPORT_ERROR_CODES,
] as const;

export type SpawnErrorCode = (typeof SPAWN_ERROR_CODES)[number];

export type SpawnResponse =
  | {
      readonly ok: true;
      readonly window: string;
      readonly path: string;
      /**
       * Non-fatal detail about a spawn that worked. The daemon emits one when the
       * session started but never registered — it is likely sitting on a startup
       * dialog, and the note carries that screen. A backend may emit others
       * (`SessionBackend` in the daemon's `backend.ts`); clients render whatever
       * arrives.
       */
      readonly note?: string;
      /**
       * The session started but had not registered by the time the ack went out —
       * near-certainly blocked on a startup dialog no remote can answer, with the
       * screen in `note`. Absent means it registered; a daemon a version behind
       * omits it, which reads as the same thing and is the pre-existing behaviour.
       */
      readonly pending?: true;
      readonly sessions: readonly SessionEntry[];
    }
  | {
      readonly ok: false;
      readonly code: SpawnErrorCode;
      readonly message: string;
      /** With `task_running` only: the `SessionEntry.id` of the session already running the task. */
      readonly id?: string;
    };

/**
 * Closes one session: claude is asked to exit, and its pane is killed if it
 * hasn't within a few seconds. The window only — a worktree and its branch are
 * left for `seance reap`.
 */
export interface DespawnRequest {
  /** `SessionEntry.id` from a session list — the daemon accepts nothing else as a target. */
  readonly id: string;
  /** Skip the graceful exit and kill the pane outright. */
  readonly force?: boolean;
  /** Which app-role client formed the request, as on `SpawnRequest` — audit trail only. */
  readonly client?: string;
}

export const DESPAWN_ERROR_CODES = ["invalid_target", "session_not_found", ...TRANSPORT_ERROR_CODES] as const;

export type DespawnErrorCode = (typeof DESPAWN_ERROR_CODES)[number];

/** `exited`: claude left on its own once asked. `killed`: it didn't, or `force` said not to wait. */
export type DespawnOutcome = "exited" | "killed";

/**
 * `now` is the drain's no-wait: a close's interrupt deadline moves to now (a daemon advertising `CAPABILITIES.drainAsk`);
 * ignored on an open, and by an older daemon. `soft` closes without draining (a daemon advertising
 * `CAPABILITIES.softClose`): `true` only; beside `now` the request is refused (`invalid_request`), even on an open. Otherwise ignored on an open
 * and by an older daemon (which closes and drains).
 */
export interface AvailabilityRequest {
  readonly open: boolean;
  readonly now?: boolean;
  readonly soft?: boolean;
}

export const AVAILABILITY_ERROR_CODES = [
  "invalid_request",
  "refused",
  "unsupported",
  ...TRANSPORT_ERROR_CODES,
] as const;

export type AvailabilityErrorCode = (typeof AVAILABILITY_ERROR_CODES)[number];

/** `closed`: the close time (ms) after the request, null when open. */
export type AvailabilityResponse =
  | { readonly ok: true; readonly closed: number | null }
  | { readonly ok: false; readonly code: AvailabilityErrorCode; readonly message: string };

/** What the machine card's menu asks of a machine's custodian seat (`custodian` op, docs/custodian.md C45). */
export const CUSTODIAN_ACTS = ["round", "pause", "resume"] as const;
export type CustodianAct = (typeof CUSTODIAN_ACTS)[number];

/** The longest pause the op takes, as the shell's `pause --for` (30 days). */
export const CUSTODIAN_PAUSE_MAX_MINUTES = 30 * 24 * 60;

/**
 * `custodian`, app → daemon, sealed `from: "app"` only. `minutes` only beside `pause` (1 to
 * `CUSTODIAN_PAUSE_MAX_MINUTES`); a pause without it holds until resumed.
 */
export interface CustodianRequest {
  readonly act: CustodianAct;
  readonly minutes?: number;
}

/**
 * `held`: rounds are held on that daemon's build (`ROUNDS_LIVE`, before custodian 4b; no daemon that advertises
 * `CAPABILITIES.custodian` answers it); `unconfigured`: no `custodian` key in its config.json;
 * `host_failed`: its machine checks failed, so no round can run; `running`: a round runs now; `too_soon`: one started
 * or ended within the request spacing, `after` (ms) saying when one may be asked. Those five refuse `round` only.
 */
export const CUSTODIAN_ERROR_CODES = [
  "invalid_request",
  "refused",
  "unsupported",
  "held",
  "unconfigured",
  "host_failed",
  "running",
  "too_soon",
  ...TRANSPORT_ERROR_CODES,
] as const;

export type CustodianErrorCode = (typeof CUSTODIAN_ERROR_CODES)[number];

/** `pause`: the owner's pause after the act (`until` ms, null until resumed), null when none holds. */
export type CustodianResponse =
  | { readonly ok: true; readonly pause: { readonly until: number | null } | null }
  | { readonly ok: false; readonly code: CustodianErrorCode; readonly message: string; readonly after?: number };

/**
 * `session-tag`, app → daemon, sealed `from: "app"` on the relay leg only (DESIGN.md, "Session identity", "The owner's label"): the owner's label on an
 * untasked conversation, addressed by the pane and the conversation id (`agent.session`) the app read in `sessions`.
 * `key` is a bare suffix, `label` alone; `value` has passed `displayLine` and the title's cap whole (a longer one is refused, never shortened), `""` clearing it.
 */
export interface SessionTagRequest {
  readonly pane: string;
  readonly session: string;
  readonly key: "label";
  readonly value: string;
}

/**
 * `tasked`: the pane's session carries a task (its label is the task's, step 3); `moved`: the pane's newest process claims another conversation (or no
 * conversation), or the id's one claimant is on another pane; `unverified`: the daemon's own source does not corroborate the
 * claim; `ambiguous`: two live processes claim the id; `ended`: no live process in that pane, or no live process claims the id at the act;
 * `unsupported`: this daemon keeps no conversation table or store.
 */
export const SESSION_TAG_ERROR_CODES = [
  "invalid_request",
  "refused",
  "unsupported",
  "tasked",
  "moved",
  "unverified",
  "ambiguous",
  "ended",
  ...TRANSPORT_ERROR_CODES,
] as const;

export type SessionTagErrorCode = (typeof SESSION_TAG_ERROR_CODES)[number];

/** `value`: the label now held, `""` when cleared. */
export type SessionTagResponse =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly code: SessionTagErrorCode; readonly message: string };

/**
 * `owner-reply`, app → daemon, sealed `from: "app"` on the relay leg only (docs/pwa-reply.md; DESIGN.md, "Session
 * messages", "The owner's reply"): the owner's text for one live session on this machine, delivered as a turn under the
 * daemon's owner wrapper. Sent straight to the target machine, never through the leader. `id` is the app's, minted per
 * press, used only to de-duplicate a replay; it reaches neither the session nor a log.
 */
export interface OwnerReplyRequest {
  readonly id: string;
  readonly target: OwnerReplyTarget;
  readonly text: string;
}

/** A tasked session by its task id; an untasked one by its pane and verified conversation id, as `session-tag` names one. */
export type OwnerReplyTarget = { readonly task: string } | { readonly pane: string; readonly session: string };

/**
 * `unknown`: no launch of that task here, or no such pane. `ended`: the session is gone (`reason: "nolistener"`: its
 * inbox has no listener past the grace). `tasked`: an untasked address names a pane now running a task (address it by
 * the task). `starting`: the task's launch is within its grace and its pane is not up yet: retry. `moved`, `unverified`, `ambiguous`: the conversation's re-check at the act (`atAct`). `too_long`: the text
 * passes `MESSAGE_PUSH_MAX`. `refused`: not sealed by an app on the relay leg. `unsupported`: this daemon runs no
 * messaging. `stopping`: it is shutting down.
 */
export const OWNER_REPLY_ERROR_CODES = [
  "invalid_request",
  "refused",
  "unsupported",
  "unknown",
  "ended",
  "starting",
  "tasked",
  "moved",
  "unverified",
  "ambiguous",
  "too_long",
  "rate_limited",
  "stopping",
  ...TRANSPORT_ERROR_CODES,
] as const;

export type OwnerReplyErrorCode = (typeof OWNER_REPLY_ERROR_CODES)[number];

/**
 * `delivered`: written to the session's live listener (or handed to its Codex connection). `sent`: held within the
 * listener grace. `waiting`: the session reports a dialog open; the reply is queued behind it and read once it is answered.
 */
export type OwnerReplyResponse =
  | {
      readonly ok: true;
      readonly outcome: "delivered" | "sent";
      readonly waiting?: OwnerReplyWaiting;
    }
  | {
      readonly ok: false;
      readonly code: OwnerReplyErrorCode;
      readonly message: string;
      readonly reason?: "nolistener";
    };

/**
 * `session-digest`, app → daemon, sealed `from: "app"` on the relay leg only (docs/session-view.md D1): the session
 * digest of the pane's newest live process, read when a row's details open. A read, not an act; refused from the
 * scheduler, absent from the local op socket and MCP.
 */
export interface SessionDigestRequest {
  readonly pane: string;
}

/** The diff stat a `session-digest` read takes from git in the session's worktree (D2.3): numbers only. */
export interface SessionDigestGit {
  /** Files changed, lines added and removed from the base to `HEAD`. */
  readonly files: number;
  readonly insertions: number;
  readonly deletions: number;
  /** Commits on `HEAD` the base lacks. */
  readonly ahead: number;
  /** Files changed against `HEAD`, uncommitted. */
  readonly dirty: number;
  readonly at: number;
}

/**
 * A session's digest (docs/session-view.md D1): where it is, held in the daemon's memory and read on demand. Its
 * texts are the session's own claims (`SessionDigestClaim`), held to D3's caps; `git` is the daemon's own read and
 * `background` the held `Stop` note. `live`, `self.doing` and the PR are on the row already and not restated.
 */
export interface SessionDigest {
  readonly at: number;
  readonly agent: AgentKind;
  readonly plan?: Plan & { readonly at: number };
  readonly tool?: ToolReading & { readonly at: number };
  readonly git?: SessionDigestGit;
  readonly background?: BackgroundWork;
}

/** The reply's cap; past it, done steps are cut first and counted in `plan.more`. */
export const SESSION_DIGEST_MAX_BYTES = 8192;

/**
 * `not_found`: no live pane with that id on this machine. `refused`: not sealed by an app on the relay leg.
 * `unsupported`: this daemon keeps no digests.
 */
export const SESSION_DIGEST_ERROR_CODES = [
  "invalid_request",
  "refused",
  "unsupported",
  "not_found",
  ...TRANSPORT_ERROR_CODES,
] as const;

export type SessionDigestErrorCode = (typeof SESSION_DIGEST_ERROR_CODES)[number];

export type SessionDigestResponse =
  | { readonly ok: true; readonly sessionDigest: SessionDigest }
  | { readonly ok: false; readonly code: SessionDigestErrorCode; readonly message: string };

/** What a `session-view` asks: open a lease, keep it, or close it (docs/session-view.md D4). */
export const SESSION_VIEW_OPS = ["open", "renew", "close"] as const;

export type SessionViewOp = (typeof SESSION_VIEW_OPS)[number];

/**
 * `session-view`, app → daemon, sealed `from: "app"` on the relay leg only (docs/session-view.md D4): the owner's lease
 * on one pane's live view. `lease` is a random id the app picks and names this opening in every frame. A read and its
 * stream, never an act on the session; refused from the scheduler, absent from the local op socket and MCP.
 */
export interface SessionViewRequest {
  readonly pane: string;
  readonly op: SessionViewOp;
  readonly lease: string;
}

/** How long a lease lasts unrenewed; the app renews it every `SESSION_VIEW_RENEW_MS` while the view shows. */
export const SESSION_VIEW_LEASE_MS = 60_000;
export const SESSION_VIEW_RENEW_MS = 20_000;
/** At most this many open leases per pane, and per daemon. */
export const SESSION_VIEW_LEASES_PER_PANE = 4;
export const SESSION_VIEW_LEASES_MAX = 16;
/** One batch per lease per this many ms (two a second), each at most `EVENT_BATCH_BYTES` and `EVENT_BATCH_MAX` events. */
export const SESSION_VIEW_BATCH_MS = 500;

/**
 * `open` answers the pane's session digest as `session-digest` would (absent when it holds none) and `seq`, the last
 * event number already past: the stream's first event is `seq + 1`. `renew` and `close` answer `{ ok: true }`.
 */
export type SessionViewResponse =
  | { readonly ok: true; readonly seq?: number; readonly sessionDigest?: SessionDigest }
  | { readonly ok: false; readonly code: SessionViewErrorCode; readonly message: string };

/**
 * `not_found`: no live pane with that id. `refused`: not sealed by an app on the relay leg. `unsupported`: this daemon
 * streams no views. `full`: past the per-pane or per-daemon lease cap. `expired`: a `renew` of a lease this daemon no
 * longer holds (lapsed, or a restart): the app opens again.
 */
export const SESSION_VIEW_ERROR_CODES = [
  "invalid_request",
  "refused",
  "unsupported",
  "not_found",
  "full",
  "expired",
  ...TRANSPORT_ERROR_CODES,
] as const;

export type SessionViewErrorCode = (typeof SESSION_VIEW_ERROR_CODES)[number];

/**
 * `session-view-event`, daemon → `APP_ID`, fire-and-forget (docs/session-view.md D4): one batch of a viewed pane's
 * events for one lease. It reaches every open app socket; a tab that holds no such lease drops it. Events are in `seq`
 * order; a `seq` that jumps is events skipped. Prompt-derived text throughout: sealed, never logged or kept.
 */
export interface SessionViewEvent {
  readonly lease: string;
  readonly pane: string;
  readonly events: readonly SessionModelEvent[];
}

export type DespawnResponse =
  | {
      readonly ok: true;
      readonly window: string;
      readonly outcome: DespawnOutcome;
      readonly sessions: readonly SessionEntry[];
    }
  | { readonly ok: false; readonly code: DespawnErrorCode; readonly message: string };

/**
 * `op: "push-branch"`, scheduler → the daemon holding a task, sealed `from: SCHEDULER_ID` (or the
 * leader in process): push that task's worktree branch to its remote branch on `origin`
 * (DESIGN.md, Scheduler, "Passing to a successor"). `expect` is the head of the task's PR as the
 * leader read it with its own `gh`: the daemon only compares it, and takes it as the push target
 * only for a branch with no upstream whose origin tip is an ancestor of the local tip and not of the default
 * branch's (fetched with it). The task
 * names its worktree through the daemon's own launch ledger, never a path from the wire.
 */
export interface PushBranchRequest {
  readonly taskId: string;
  readonly expect?: string;
  /**
   * Carried branches (DESIGN.md, "Carried branches"): for each open PR of the task in another repo, that repo's
   * origin key and the PR head the leader read. The daemon resolves the repo in its own scan set and the checkout
   * from the head, never a path. Sent only to a machine advertising `CAPABILITIES.successorCarried`.
   */
  readonly carried?: readonly CarriedAsk[];
}

/** One carried branch the leader asks a push of: the repo's origin key and the PR head it read. */
export interface CarriedAsk {
  readonly repo: string;
  readonly expect: string;
}

/** One carried branch as a daemon pushed it: its repo's origin key, the branch on that `origin`, and the commit. */
export interface CarriedPush {
  readonly repo: string;
  readonly remoteBranch: string;
  readonly tip: string;
  readonly pushed: boolean;
}

/**
 * A carried branch as the successor's record holds it (`TaskSpec.carried`): a branch in another of the task's
 * repos, the repo its origin key, and its PR when it has one, which the leader read open.
 */
export interface CarriedBranch {
  readonly repo: string;
  readonly remoteBranch: string;
  readonly tip: string;
  readonly pr?: string;
}

/** At most this many carried branches on one pass (`too_many_branches`), so the successor's preamble stays bounded. */
export const CARRIED_BRANCHES_MAX = 4;

/**
 * A carried branch's repo (an origin key), UTF-16 units: tighter than `TASK_REQUEST_LIMITS.repo` because the successor's
 * preamble names each of `CARRIED_BRANCHES_MAX` and is never cut. A clone whose origin is longer is not carried.
 */
export const CARRIED_REPO_MAX = 200;

/**
 * `no_upstream` is the session's own path's alone (the daemon knows the task has a PR and the
 * session can set its upstream); the leader never asks for it. The local branch name never
 * crosses the wire.
 */
export const PUSH_BRANCH_ERROR_CODES = [
  "not_launched",
  "detached_head",
  "default_branch",
  "dirty_worktree",
  "branch_mismatch",
  "no_upstream",
  "push_rejected",
  "push_failed",
  "invalid_request",
  /** A carried branch's repo is not in this machine's scan set on the task's exclave, or its branch is not there. */
  "repo_unknown",
  /** Two checkouts of a carried branch's clone match the PR head. */
  "branch_ambiguous",
  "too_many_branches",
  ...TRANSPORT_ERROR_CODES,
] as const;

export type PushBranchErrorCode = (typeof PUSH_BRANCH_ERROR_CODES)[number];

/**
 * `remoteBranch` is the branch on `origin` now holding `tip`; `pushed` false when it already did and nothing was sent,
 * or when origin's branch had moved on past the local tip, in which case `tip` is origin's. Both are absent only
 * beside `carried` (a daemon advertising `successorCarried`): the task's own branch held nothing of its own and
 * was not pushed. A refusal of a carried branch names its repo (`repo`, the origin key).
 */
export type PushBranchResponse =
  | {
      readonly ok: true;
      readonly remoteBranch?: string;
      readonly tip?: string;
      readonly pushed: boolean;
      readonly carried?: readonly CarriedPush[];
    }
  | { readonly ok: false; readonly code: PushBranchErrorCode; readonly message: string; readonly repo?: string };

/**
 * `op: "pass-close"`, scheduler → the daemon holding a task, sealed `from: SCHEDULER_ID` (or the leader in
 * process): the leader has written the commit point of a pass its session asked for, so the daemon may close
 * that session at the end of its turn (DESIGN.md, "Session events", `pass`). The task names the pane through
 * the daemon's own pane map, never a pane from the wire.
 */
export interface PassCloseRequest {
  readonly taskId: string;
}

/**
 * Answered at once, never after the close. `no_pane`: no live pane carries the task, so the session is
 * already gone. `unsupported`: this daemon runs no ingest to arm.
 */
export const PASS_CLOSE_ERROR_CODES = ["no_pane", "unsupported", "invalid_request", ...TRANSPORT_ERROR_CODES] as const;

export type PassCloseErrorCode = (typeof PASS_CLOSE_ERROR_CODES)[number];

export type PassCloseResponse =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: PassCloseErrorCode; readonly message: string };

/**
 * A reply by handle: the id of a message the replier received and the machine whose daemon holds the asker's table.
 * The leader forwards it on the replier's word and keeps nothing; the asker's daemon decides.
 */
export interface ReplyHandle {
  readonly id: string;
  readonly deviceId: string;
}

/**
 * A session named by an id Claude knows it by (`isSessionAddressId`) and the machine the sender's lookup found it on.
 * The leader forwards it on the sender's word and keeps nothing; that machine's daemon decides what the id names.
 */
export interface SessionAddress {
  readonly id: string;
  readonly deviceId: string;
}

interface SessionMessageBase {
  readonly id: string;
  readonly kind: MessageKind;
  readonly text: string;
  readonly fromTask?: string;
  readonly fromTitle?: string;
  readonly inReplyTo?: string;
}

/**
 * `op: "session-message"`, a daemon → the scheduler (an event, sealed `from` the sending daemon's own device id, or the
 * leader in process): a session's message to a task that is not deliverable on its machine (DESIGN.md, "Session
 * messages", "Cross-machine"), or, with `replyTo` and no `to`, a reply to a message the sender received, or, with
 * `toSession` alone, a message to a session by its own id (each forwarded to the machine it names, nothing resolved).
 * `fromTitle` with no `fromTask` is an untasked sender's window name. `fromTask` is the sending pane's task as its own daemon bound it by peer
 * pid; the leader honours it only for a task placed on the sealer. `text` is the message and is never logged anywhere.
 */
export type SessionMessage =
  | (SessionMessageBase & { readonly to: string; readonly replyTo?: undefined; readonly toSession?: undefined })
  | (SessionMessageBase & { readonly to?: undefined; readonly replyTo: ReplyHandle; readonly toSession?: undefined })
  | (SessionMessageBase & {
      readonly to?: undefined;
      readonly replyTo?: undefined;
      readonly toSession: SessionAddress;
    });

interface DeliverMessageBase {
  readonly id: string;
  readonly kind: MessageKind;
  readonly text: string;
  readonly inReplyTo?: string;
  readonly fromTask?: string;
  readonly fromTitle?: string;
  readonly fromMachine: string;
  /**
   * The sealing daemon's device id, from the leader's AAD-bound `from` of the original: what a reply to this message
   * names as its handle's machine. Absent from a leader that predates replies, whose messages cannot be replied to by
   * handle.
   */
  readonly origin?: string;
}

/**
 * `op: "deliver-message"`, scheduler → the daemon holding the resolved task, sealed `from: SCHEDULER_ID` (or the leader
 * in process). `taskId` is the task the leader resolved; `addressed` is the id the sender named, which differs after a
 * supersede or a continuation. `settled`: the leader's record of the task is finished, so the daemon's launch grace
 * (a spawn that has not yet shown its pane) does not apply: no pane is `ended`, never `held`. A reply by handle carries
 * `replyTo`, the id of the message it answers (which the daemon's own `sent` table must hold), and none of `taskId`,
 * `addressed` and `settled`; a message to a session by its own id carries `toSession` alone in the same way.
 */
export type DeliverMessageRequest =
  | (DeliverMessageBase & {
      readonly taskId: string;
      readonly addressed: string;
      readonly settled?: true;
      readonly replyTo?: undefined;
      readonly toSession?: undefined;
    })
  | (DeliverMessageBase & {
      readonly replyTo: string;
      readonly taskId?: undefined;
      readonly addressed?: undefined;
      readonly settled?: undefined;
      readonly toSession?: undefined;
    })
  | (DeliverMessageBase & {
      readonly toSession: string;
      readonly taskId?: undefined;
      readonly addressed?: undefined;
      readonly settled?: undefined;
      readonly replyTo?: undefined;
    });

/** `CheckConclusionState`, lowercased: what a watched run or a PR's checks may end as (`shared/src/watch.ts`). */
export const WATCH_CONCLUSIONS = [
  "action_required",
  "timed_out",
  "cancelled",
  "failure",
  "success",
  "neutral",
  "skipped",
  "startup_failure",
  "stale",
] as const;
export type WatchConclusion = (typeof WATCH_CONCLUSIONS)[number];

/** Why a watch is not being read: a poller class (`limited`, `unauthenticated`, `missing`), the reserve for tasks, or a failed read. */
export const WATCH_SUSPEND_REASONS = ["limited", "reserve", "unauthenticated", "missing", "failed"] as const;
export type WatchSuspendReason = (typeof WATCH_SUSPEND_REASONS)[number];

/** Why the leader did not poll a watch: `fleet_full` means "not polled for now", never "ended". */
export const WATCH_REFUSALS = ["fleet_full", "invalid"] as const;
export type WatchRefusal = (typeof WATCH_REFUSALS)[number];

export const WATCH_EVENT_ERROR_CODES = ["invalid_request", "unsupported", ...TRANSPORT_ERROR_CODES] as const;
export type WatchEventErrorCode = (typeof WATCH_EVENT_ERROR_CODES)[number];

/** A daemon's boot id (its `instance`) and a counter it bumps on every `watch-set` it sends. */
export interface WatchGeneration {
  readonly boot: string;
  readonly n: number;
}

/** What happened to an issue or a PR of a watched repository; a PR's only `opened`, `closed`, `reopened` and `merged`. */
export const WATCH_REPO_CHANGES = [
  "opened",
  "title",
  "body",
  "closed",
  "reopened",
  "merged",
  "labels",
  "assignees",
] as const;
export type WatchRepoChange = (typeof WATCH_REPO_CHANGES)[number];

/**
 * How far a repository watch's session has been told (DESIGN.md, "Watched repositories"). The daemon holds it and
 * states it in every set, so a new leader goes on from it: nothing in between is lost or told twice.
 */
export interface WatchRepoCursor {
  /** Rises by one with each `repo` event taken; an event is taken only when it is the next one. */
  readonly n: number;
  /** GitHub's time (unix ms) of the newest change told; the watch's made time at first. */
  readonly at: number;
  /** The default branch's commit, its first `WATCH_SHORT_OID` hex; absent before the first read and for an empty repo. */
  readonly branch?: string;
  /** Open PRs' heads, shortened alike, by PR number; absent before the first read. */
  readonly heads?: readonly (readonly [number, string])[];
}

/** A moved commit. `from` (shortened) is absent when it was not known: a new PR, or a move before the first read. */
export interface WatchRepoMove {
  readonly from?: string;
  readonly to: string;
}

export interface WatchRepoItem {
  readonly type: "issue" | "pr";
  readonly number: number;
  /** One entry per GitHub event, never merged: two label changes are two, so a declared one leaves the other. */
  readonly changes: readonly { readonly what: WatchRepoChange; readonly at: number }[];
  /** A PR's only. */
  readonly head?: WatchRepoMove;
}

export interface WatchSetEntry {
  readonly id: string;
  readonly kind: "pr" | "run" | "repo";
  readonly url: string;
  readonly head?: string;
  readonly seen: readonly string[];
  /**
   * Opt-in review activity (docs/watch-comments.md P1), a PR's only: both or neither. `since` is the watch's made time
   * (unix ms); activity older than it never counts. Sent only to a verified leader advertising
   * `CAPABILITIES.watchComments`: an older leader's `parseWatchSet` refuses the entry `invalid`.
   */
  readonly comments?: true;
  readonly since?: number;
  /** A `repo` entry's, and always there on one; sent only to a verified leader advertising `CAPABILITIES.watchRepos`. */
  readonly cursor?: WatchRepoCursor;
}

/**
 * `op: "watch-set"`, daemon → scheduler, sealed to `SCHEDULER_ID` from the daemon's own device id (or the leader in
 * process), fire-and-forget (DESIGN.md, Scheduler, "PR status"; docs/gh-watch.md W9). The daemon's whole set of watches:
 * the leader replaces what it holds for that machine. It names no pane, task or session. Generation contract: an equal
 * `gen` is a duplicate, re-answered as last computed without replacing; a lower `n` on the same boot is ignored
 * unanswered; a different boot or a higher `n` replaces. The leader answers every accepted set with a `watch-event`
 * carrying `set`.
 */
export interface WatchSet {
  readonly gen: WatchGeneration;
  readonly watches: readonly WatchSetEntry[];
}

/** `PullRequestReviewState` of a submitted review, as GitHub spells it; `PENDING` is never counted. */
export const WATCH_REVIEW_STATES = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"] as const;
export type WatchReviewState = (typeof WATCH_REVIEW_STATES)[number];

export interface WatchFailing {
  readonly name: string;
  readonly required?: true;
  readonly job?: { readonly run: string; readonly job: string };
}

export type WatchEventBody =
  | {
      readonly kind: "checks";
      readonly outcome: "pass" | "fail";
      readonly head: string;
      readonly headMoved?: true;
      readonly failing?: readonly WatchFailing[];
    }
  | { readonly kind: "conflict"; readonly head: string; readonly headMoved?: true }
  | { readonly kind: "merged"; readonly stacked?: true }
  | { readonly kind: "closed" }
  | {
      readonly kind: "completed";
      readonly attempt: number;
      readonly conclusion: WatchConclusion;
      readonly failing?: readonly WatchFailing[];
    }
  | { readonly kind: "unreadable" }
  | {
      /**
       * New review activity from others (docs/watch-comments.md P1): counts, review states and a time, never a body,
       * login or path. `at` (unix ms) is the newest counted item's `createdAt` or `submittedAt`, and the key's value.
       * `comments` and `reviews` count what is newer than the last told, 0 to 20 each, at least one in all.
       */
      readonly kind: "comments";
      readonly at: number;
      readonly comments: number;
      readonly reviews: number;
      /** The counted reviews' distinct states, in `WATCH_REVIEW_STATES` order; empty exactly when `reviews` is 0. */
      readonly states: readonly WatchReviewState[];
    }
  | {
      /**
       * Everything that changed in a watched repository since the daemon's cursor, by any account: numbers, enums,
       * times and commits, never a title, body, label, login or branch name. No `items`, `branch` or `more` is the
       * first read's baseline, which is stored and told to no one.
       */
      readonly kind: "repo";
      /** The cursor to hold once this is told. */
      readonly cursor: WatchRepoCursor;
      readonly items: readonly WatchRepoItem[];
      /** The default branch moved. */
      readonly branch?: WatchRepoMove;
      /** More changed than one read or one event holds. */
      readonly more?: true;
    }
  | {
      readonly kind: "suspended";
      readonly reason: WatchSuspendReason;
      /** When this leader last read the watch (display only: a new leader's differs, so the key is the reason alone). */
      readonly since: number;
      readonly resetAt?: number;
    };

export interface WatchEvent {
  readonly id: string;
  readonly key: string;
  readonly event: WatchEventBody;
}

/**
 * `op: "watch-event"`, scheduler → the daemon that sent the set, sealed `from: SCHEDULER_ID` (or the leader in
 * process) (DESIGN.md, Scheduler, "PR status"). `set` answers a `watch-set` (its generation, and the entries the
 * leader did not take); `events` are the level-triggered facts it read. It names no pane, task or session: the
 * daemon binds an event to a pane by the watch id it minted.
 */
export interface WatchEventRequest {
  readonly set?: {
    readonly gen: WatchGeneration;
    readonly refused: readonly { readonly id: string; readonly code: WatchRefusal }[];
  };
  readonly events: readonly WatchEvent[];
}

/**
 * `delivered`: the ids of the watches whose events in this frame the daemon placed. Events carry no id of their own, so
 * delivery is all-or-nothing per watch per frame: the leader marks every event it sent for a listed id acknowledged.
 */
export type WatchEventResponse =
  | { readonly ok: true; readonly delivered: readonly string[] }
  | { readonly ok: false; readonly code: WatchEventErrorCode; readonly message: string };

/** `unverified` and `ambiguous` answer only a `toSession`: the id is not proven here, or two live sessions hold it. */
export const DELIVER_OUTCOMES = ["delivered", "sent", "held", "ended", "unknown", "unverified", "ambiguous"] as const;

export type DeliverOutcome = (typeof DELIVER_OUTCOMES)[number];

export const MESSAGE_ROUTE_ERROR_CODES = ["invalid_request", "unsupported", ...TRANSPORT_ERROR_CODES] as const;

export type MessageRouteErrorCode = (typeof MESSAGE_ROUTE_ERROR_CODES)[number];

/** `reason: "nolistener"` beside `ended`: the pane's account has no inbox mod, so nothing will ever read it. */
export type DeliverMessageResponse =
  | { readonly ok: true; readonly outcome: DeliverOutcome; readonly reason?: "nolistener" }
  | { readonly ok: false; readonly code: MessageRouteErrorCode; readonly message: string };

/** What the leader reports to the sender: the target daemon's outcomes, plus the two only the leader can say. */
export const RECEIPT_OUTCOMES = [...DELIVER_OUTCOMES, "unsupported", "offline"] as const;

export type ReceiptOutcome = (typeof RECEIPT_OUTCOMES)[number];

/**
 * `op: "message-receipt"`, scheduler → the sealing daemon, sealed `from: SCHEDULER_ID` (or in process): ids, kind and
 * outcome, never text. `id` is the message's own, which the sealing daemon's `sent` table is keyed by: with no `fromTask`
 * (an untasked sender) the receipt goes to the pane that table names, else it is dropped, as a daemon that predates
 * replies always does. `to` is absent for a reply, which names no task, and for a message to a session by its own id,
 * which `session` marks: the id itself is never sent back.
 */
export interface MessageReceiptRequest {
  readonly id: string;
  readonly to?: string;
  readonly taskId?: string;
  readonly kind: MessageKind;
  readonly outcome: ReceiptOutcome;
  readonly reason?: "nolistener";
  readonly fromTask?: string;
  readonly session?: true;
}

export type MessageReceiptResponse =
  | { readonly ok: true; readonly outcome: "delivered" | "sent" | "dropped" }
  | { readonly ok: false; readonly code: MessageRouteErrorCode; readonly message: string };

export interface SessionsResponse {
  readonly sessions: readonly SessionEntry[];
  readonly at: number;
  /**
   * Task ids this daemon launched, or saw end, that no live pane carries now:
   * what tells a scheduler whose spawn reply and `ended` event were both lost
   * that the task ran, rather than that it never started. Sent only to the
   * scheduler (DESIGN.md, "Session events"); absent from older daemons, and
   * when there are none; a reader that predates it ignores it.
   */
  readonly ended?: readonly string[];
  /**
   * Ms epoch, this daemon's clock: from here on `ended` is complete — every
   * task launched here at or after it that no live pane carries is listed. The
   * launches are recorded write-ahead in a file that survives restarts, so a
   * reservation made after it and found in neither list is proof its spawn
   * never landed. The ledger's creation time on a fresh install; it moves
   * forward as old launches are evicted. Sent only to the scheduler, whose
   * request the reply waits on every launch in flight for; absent from older
   * daemons, which can prove nothing (DESIGN.md, "Session events").
   */
  readonly ledgerSince?: number;
  /**
   * The task ids in `ended` whose launch this daemon recorded but never saw
   * finish, because the process exited mid-spawn (crash, kill, power cut, or a
   * restart past the drain cap): the session may or may not have started.
   * Always a subset of `ended` — the ids stay there, so a reader predating the
   * field reads them as ran, never as never-landed. Sent only to the scheduler,
   * at most `SESSIONS_MAX_PROGRESS` ids; absent from older daemons and when
   * empty. A leader settles one `failed` `dispatch_unconfirmed` and never
   * re-dispatches it.
   */
  readonly interrupted?: readonly string[];
  /**
   * What this daemon last knew of each task's PR and branch, live or ended —
   * the sum of the `session-event`s and `branch-state`s it sent, which are
   * fire-and-forget and lost while no leader listens. A leader reads it on
   * takeover and when a machine holding a task it waits on comes back, so a gap
   * cannot settle a task that ended with an open PR as `done`, or hold an
   * `after: "merged"` dependent past a merge it missed. At most
   * `SESSIONS_MAX_PROGRESS`; absent from older daemons and when there is none.
   */
  readonly progress?: readonly TaskProgress[];
  /**
   * Present only when the daemon dropped entries from `progress` to fit the
   * reply in one envelope, oldest first: how many. In a trimmed reply a task
   * with no entry is unknown, not progress-free: a reader settles it by the PR
   * its record holds, and with none waits for a later read.
   */
  readonly progressTrimmed?: number;
}

/** `SessionsResponse.progress` entries at most: the launch ledger's own bound. */
export const SESSIONS_MAX_PROGRESS = 128;

/**
 * One task's PR and branch as its daemon last saw them. Every field is the
 * daemon's own, as on `SessionEvent` and `BranchState`; each is `true` or
 * absent, since none of them goes back.
 */
export interface TaskProgress {
  readonly taskId: string;
  /** The newest `https:` PR URL its session reported. */
  readonly prUrl?: string;
  /** Absent for a `here` session, which has no task branch of its own. */
  readonly branch?: string;
  /**
   * origin's ref for the branch (`refs/remotes/origin/<branch>`) held its tip at
   * least once — never an upstream: `claude --worktree` branches `--no-track`.
   */
  readonly pushed?: true;
  /** `BranchState.merged`'s verdict. */
  readonly merged?: true;
  /**
   * The session reported its task done (#21), noted in the launch ledger. The
   * leader reads it only for a `until: "reported"` task; it is here so a report
   * the leader missed is recovered on a takeover or sweep.
   */
  readonly reported?: true;
  /**
   * The session's exit status once its pane died (tmux's `pane_dead_status`,
   * 0–255), for `failed` from exit status (M4). A signal death is `128 + signal`
   * (`exitStatus` in `daemon/src/sessions.ts`). Here rather than on `ended`,
   * whose entries are bare ids an older leader reads as such, and on the ledger
   * entry that already survives restarts, so the sweep and a takeover read one
   * value. A task window keeps `remain-on-exit on`, so a clean exit's 0 is seen
   * and noted too. Absent while the pane lives, for a signal death on a tmux that
   * gives no `pane_dead_signal` (before 3.3), for a window closed from outside
   * (`vanished`), and from older daemons — a reader then settles as today.
   */
  readonly exit?: number;
  /**
   * Its pane went from this machine's tmux with no exit status, and the daemon did
   * not close it itself (closed by hand, or its server or machine stopped). Only
   * where `exit` is absent. Ignored by a leader older than `session_closed`, which
   * settles `done` as before.
   */
  readonly vanished?: true;
  /**
   * With `exit: SIGKILL_STATUS` only, on Linux with cgroup v2: whether the
   * kernel counted an OOM kill (`memory.events` `oom_kill`) in the session's
   * cgroup between the last time the daemon saw it alive and the pass that
   * found it dead (`daemon/src/oom-kill.ts`). `true` says an OOM kill landed
   * there then, not that this session was its victim — on a unit install every
   * session shares the cgroup. `false` says no kernel OOM kill did. Absent:
   * unknown (no sample, unreadable, macOS, an older daemon).
   */
  readonly oomKill?: boolean;
  /** When any of these last changed, ms (an unchanged state is not re-stamped). */
  readonly at: number;
}

/** Exit statuses `TaskProgress.exit` may hold: a process's, 0–255. */
export const EXIT_STATUS_MAX = 255;

/** A SIGKILL death as `TaskProgress.exit` holds it (`128 + 9`): the OOM killer's signal, and the only status `oomKill` rides with. */
export const SIGKILL_STATUS = 137;

/**
 * What a session is doing, as `session-event` reports it (docs/scheduler.md).
 * `done` (M4, #21): the session reports its own task finished — after a deploy
 * it watched, say. Bound to the sender's pane like every event, so a session can
 * finish only its own task, and acted on only for a `until: "reported"` task.
 * An older daemon refuses it as an unknown state (`CAPABILITIES.reportedDone`).
 */
export const SESSION_STATES = ["busy", "idle", "needs-input", "ended", "done"] as const;

export type SessionState = (typeof SESSION_STATES)[number];

/**
 * Why a session waits on a person, beside `needs-input` only. `question`: an
 * AskUserQuestion dialog is open, a real choice that cannot flicker the way auto
 * mode's classifier asks do, so the leader alerts it without the 2-minute
 * debounce and the PWA shows it at once (DESIGN.md, "Session events").
 * `permission`: a permission prompt a person must answer, with the tool it is
 * for in `tool`. `elicitation`: an MCP server's own question (Claude's settings
 * `Elicitation` hook, `seance session-event --hook`), display-only like
 * `permission`. All display on the PWA. A reader that does not know a value
 * drops it and keeps the event: an unknown reason costs only the wording.
 */
export const NEEDS_INPUT_REASONS = ["question", "permission", "elicitation"] as const;

export type NeedsInputReason = (typeof NEEDS_INPUT_REASONS)[number];

/**
 * The dialog a `needs-input` session reports (`input`: one it names no kind of): an owner's reply is queued behind it
 * and does not answer it.
 */
export const OWNER_REPLY_WAITING = [...NEEDS_INPUT_REASONS, "input"] as const;

export type OwnerReplyWaiting = (typeof OWNER_REPLY_WAITING)[number];

/**
 * Bounds `SessionEvent.tool` and `Task.inputTool`: display-only, `[A-Za-z0-9_-]`
 * only (`isToolName`), so no command text can ride in a tool name.
 */
export const TOOL_NAME_MAX_LENGTH = 64;

/**
 * What a session left running when its turn ended (Claude's settings `Stop` hook: `background_tasks` by type, and
 * `session_crons` as `wakeup`), so an idle session waiting on its own work (a CI watch) reads apart from one that is
 * done. Counts only, never a command, description or prompt (DESIGN.md, "Session events", "Settings hooks").
 * Display-only: no reader binds, routes, moves, releases or settles anything by it. `agent` is a subagent, and text
 * says so (TAXONOMY.md); the key stays, as older peers parse it.
 */
export const BACKGROUND_KINDS = ["shell", "agent", "monitor", "workflow", "other", "wakeup"] as const;

export type BackgroundKind = (typeof BACKGROUND_KINDS)[number];

/** Each kind's count, 1 to `BACKGROUND_COUNT_MAX`; a kind with none is absent, and nothing running is `{}`. */
export type BackgroundWork = Partial<Record<BackgroundKind, number>>;

export const BACKGROUND_COUNT_MAX = 99;

/**
 * Why a turn ended on an API error (Claude's settings `StopFailure` hook), so an idle session that will not resume on
 * its own says so. Claude's own error names; one this build does not know is `unknown`. Display-only.
 */
export const STOP_ERRORS = [
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "verification_required",
  "billing_error",
  "rate_limit",
  "overloaded",
  "invalid_request",
  "model_not_found",
  "server_error",
  "max_output_tokens",
  "cloud_credential_error",
  "unknown",
] as const;

export type StopError = (typeof STOP_ERRORS)[number];

/**
 * What a session's last turn end left behind, beside an `idle`: its background work, or the API error that ended the
 * turn. The daemon joins it to the idle from the settings hooks' `stop` note (`seance session-event --hook`).
 */
export interface IdleNote {
  readonly background?: BackgroundWork;
  readonly stopError?: StopError;
  /**
   * The turn's final text asks the person something (the session-events mod's classifier, DESIGN.md "Session
   * events"): the session's own idle report carries it, never a `stop` note. The leader alerts it once per stay, as a
   * question; display and that alert only.
   */
  readonly asks?: true;
}

/**
 * Why the custodian flagged a session for its owner (docs/custodian.md, C29). `stuck` and `look` are
 * the round's call; `dirty` and `unpushed` are the daemon's own, after a close kept a worktree because
 * the nothing-lost rule failed. A reader that does not know a reason drops the flag.
 */
export const FLAG_REASONS = ["stuck", "dirty", "unpushed", "look"] as const;

export type FlagReason = (typeof FLAG_REASONS)[number];

/**
 * Bounds a flag's note, in UTF-16 units (`.length`, as `SUCCESSOR_RECORD_MAX`): display-only, model-written
 * from untrusted pane text, so never logged, audited, pushed, archived or shown by MCP (`isFlagNote`).
 */
export const FLAG_NOTE_MAX = 200;

/**
 * A custodian flag on a task record. `at` is the leader's clock, ms. Display-only: no reader binds,
 * routes, moves or settles anything by it.
 */
export interface TaskFlag {
  readonly reason: FlagReason;
  readonly note?: string;
  readonly at: number;
}

/**
 * `op: "session-event"`, daemon → scheduler, sealed to `SCHEDULER_ID`,
 * fire-and-forget. Every field is the daemon's own, never what the session
 * claimed: `session` and `taskId` from its pane map, `exclave` from the pane's
 * path, `prUrl` only once it parsed as `https:`, `remoteSession` only once it
 * matched `isRemoteSessionId`, `reason` only beside `needs-input` and known,
 * `tool` only beside `reason: "permission"` and once it matched `isToolName`
 * (DESIGN.md, "Session events").
 * Sent only for sessions that carry a task id.
 */
export interface SessionEvent {
  /** `SessionEntry.id` — the pane. */
  readonly session: string;
  readonly taskId: string;
  readonly exclave: string;
  readonly state: SessionState;
  /** The newest pull request URL the session reported, `https:` only. */
  readonly prUrl?: string;
  /**
   * Remote Control's id for the session (`session_…`), as its CLI read
   * `$CLAUDE_CODE_BRIDGE_SESSION_ID`: absent until the session's bridge has
   * connected. A claim, display-only — it names the session's claude.ai page.
   */
  readonly remoteSession?: string;
  /** Only beside `needs-input`: the session's claim of why. `question` lifts the alert's debounce for that stay; `permission` is display-only. */
  readonly reason?: NeedsInputReason;
  /**
   * Only beside `reason: "permission"`: the tool the open permission prompt is for, as the
   * session claimed it, kept only as `isToolName` passes it. Display-only.
   */
  readonly tool?: string;
  /**
   * Only beside `idle`: what the session's last turn end left running, or the error that ended it — the daemon's
   * note from the settings hooks (`IdleNote`). Display-only; an older leader drops both.
   */
  readonly background?: BackgroundWork;
  readonly stopError?: StopError;
  /** Only beside `idle`: the turn's final text asks the person something (`IdleNote.asks`). An older leader drops it. */
  readonly asks?: true;
  /** Observed at by the daemon, ms. */
  readonly at: number;
}

/**
 * `op: "session-pass"`, daemon → scheduler, sealed to `SCHEDULER_ID`, fire-and-forget: a session asked to
 * pass its own task to a successor and its daemon has already pushed the branch (DESIGN.md, "Session
 * events", `pass`). Like `SessionEvent`, every field is the daemon's own (the task and pane from its pane
 * map, `exclave` from the pane's path, `remoteBranch` and `tip` from its own push), except `record`: the
 * session's claim, prompt text for the successor, at most `SUCCESSOR_RECORD_MAX` UTF-16 units, never
 * logged and never used to bind, route or close anything.
 */
export interface SessionPass {
  /** `SessionEntry.id` — the pane. */
  readonly session: string;
  readonly taskId: string;
  readonly exclave: string;
  /**
   * The branch on `origin` the daemon pushed to; the leader compares it with the task's PR head. Absent with its
   * `tip` only beside `carried`, to a leader advertising `CAPABILITIES.successorCarried`.
   */
  readonly remoteBranch?: string;
  /** The commit it holds. */
  readonly tip?: string;
  /** The branches in the task's other repos the daemon pushed (DESIGN.md, "Carried branches"). */
  readonly carried?: readonly CarriedPush[];
  readonly record?: string;
  /**
   * Sent while this machine is closed: the leader writes `trigger: "drain"` when the machine's status
   * carries `cl`; an older leader drops it and writes `session`.
   */
  readonly drain?: true;
  /** Observed at by the daemon, ms. */
  readonly at: number;
}

/**
 * `op: "custodian-event"`, daemon → scheduler, sealed to `SCHEDULER_ID`, fire-and-forget (DESIGN.md, "The
 * custodian frame kind"). Like `SessionEvent`, every field is the daemon's own (the task id from its pane
 * map or launch ledger), except `reason` and `note`: the round's claim, `note` display-only and never
 * logged or pushed. `failing` is sent once per run of `FAILING_AFTER` failed rounds; the leader pushes it
 * with the sealer's device id.
 */
export type CustodianEvent =
  | {
      readonly kind: "flag";
      readonly taskId: string;
      readonly reason: FlagReason;
      readonly note?: string;
      readonly at: number;
    }
  | { readonly kind: "unflag"; readonly taskId: string; readonly at: number }
  | { readonly kind: "failing"; readonly at: number };

/**
 * A git ref name's length at most, as `branch-state` and a task record carry one.
 * Those are only length-checked: git made the branch, so it is valid by
 * definition, and a stricter reader would cost a stored task. A branch an app or
 * leader names for git to act on (`baseBranch`) is held to `isBranchName` too.
 */
export const BRANCH_MAX_LENGTH = 255;

/**
 * `op: "branch-state"`, daemon → scheduler, sealed to `SCHEDULER_ID`,
 * fire-and-forget, on change, for task branches only (M3; docs/scheduler.md,
 * "Done detection"). Like `SessionEvent`, every field is the daemon's own: the
 * task id from its pane map or launch ledger, never from a session. `merged` is
 * reap's verdict (`Merged` in `daemon/src/reap-git.ts`: ancestor, squash or
 * gone) against the default branch; `pushed`, that `refs/remotes/origin/<branch>`
 * holds its work tip (live; exactly, where the repo has no `origin/HEAD`).
 * `pushed` and `merged` are reported only once the branch was seen holding
 * work of its own (a tip not reachable from the default branch whose tree
 * differs from the one it forked at: an empty commit or a revert of its only
 * change is none), and both are about that work tip, not whatever the branch
 * points at now: a branch reset to the default after a push is not merged. The
 * one exception: with no `origin/HEAD` nothing can be judged work, so `pushed`
 * is the exact match alone, and never makes a `merged`, which needs a recorded
 * work tip. `merged` also needs pushed evidence (seen pushed, or a recorded PR
 * URL), since a fresh branch reads as merged. Only a
 * daemon sends one; the leader drops an app's. A leader that missed one reads the
 * same state back from `SessionsResponse.progress`.
 */
export interface BranchState {
  readonly taskId: string;
  /** The repo key, `RepoEntry.origin`. */
  readonly repo: string;
  readonly branch: string;
  readonly pushed: boolean;
  readonly merged: boolean;
  /** Observed at by the daemon, ms. */
  readonly at: number;
}

export interface RescanResponse {
  readonly repos: readonly RepoEntry[];
  readonly scannedAt: number;
}

/**
 * Reply payload when an op handler crashes, or (`too_large`) when its reply
 * would seal past `ENVELOPE_MAX_CT_LENGTH` and the daemon's transport sends
 * this instead; `re` still correlates it to the request. Any op's reply can be
 * one, which is why the app-role `request<T>` resolves to `T | ErrorResponse`
 * and every op's own code list includes these.
 */
export interface ErrorResponse {
  readonly ok: false;
  readonly code: TransportErrorCode;
  readonly message: string;
}

/**
 * The scheduler's task states (docs/scheduler.md, "Task states").
 * `scheduler/src/task.ts` holds the one transition table over them. `lost` is
 * a task whose machine stopped answering for it — a running one absent past
 * `lostAfterMs`, or a reservation whose spawn was never confirmed and whose
 * machine was gone at its TTL: held, never dispatched again without proof,
 * until that machine's own `sessions` says what became of it, or `lostExpiryMs`
 * fails it `lost_expired`.
 *
 * M3 adds three. `queued`: stored, not yet admitted by a leader — the only
 * state an app creates a task in. `blocked`: admitted, waiting on its `deps`.
 * `awaiting-merge`: its session ended with a PR open; it frees its slot but
 * keeps `after: "merged"` dependents blocked until the merge is seen, or
 * `mergeExpiryMs` fails it `merge_expired` and them with it.
 *
 * `superseded`: its work was passed to a successor (`Task.successor`), which continues
 * from the pushed branch. Terminal, and neither `done` (which would release its
 * dependents as if the work were finished) nor a failure (which would fail them):
 * they follow the chain to the successor. An older reader holds a record in a state
 * it does not know unreadable, which keeps those dependents waiting: the safe reading.
 */
export const TASK_STATES = [
  "queued",
  "blocked",
  "ready",
  "reserved",
  "running",
  "needs-input",
  "awaiting-merge",
  "lost",
  "done",
  "failed",
  "cancelled",
  "superseded",
] as const;

export type TaskState = (typeof TASK_STATES)[number];

/**
 * What an app asks the scheduler to run: a `SpawnRequest`'s fields minus where
 * it lands, with `repo` naming the repo (`RepoEntry.origin`), never a
 * machine's clone of it. Bounded by `TASK_REQUEST_LIMITS`.
 */
export interface TaskRequest extends Pick<
  SpawnRequest,
  "mode" | "prompt" | "title" | "model" | "effort" | "plan" | "autonomy" | "agent"
> {
  readonly repo: string;
  /**
   * A skill the task needs (decided #19), by `isSkillName`: routing restricts
   * to clones and exclaves that have it, when the fleet's inventory knows the
   * name at all (DESIGN.md, Scheduler, "Skills filter"). Absent, every
   * `/name` token in the prompt the inventory knows is read as a declaration. An older leader's `parseTaskSpec` rebuilds the spec without it,
   * and every write that leader makes (reserve, place, settle) seals that spec
   * back, so the field is lost from the record, not just ignored while it leads.
   * The authoring item must not write it until leaders are upgraded.
   */
  readonly skill?: string;
}

/**
 * Lengths a `TaskRequest` field may reach, in UTF-16 units. A task is held on
 * the leader and echoed in `queue` replies, so its fields are bounded here,
 * not by the envelope alone as a direct spawn's are. `prompt` is sized so a task
 * fits one create (`STORE_CREATE_MAX_CT_LENGTH`, M3): a task names its work and
 * the session gathers the rest with tools (the owner, 2026-10-17). A direct
 * spawn is not bound by it.
 */
export const TASK_REQUEST_LIMITS = { repo: 512, prompt: 8_192, title: 200, model: 64, effort: 64 } as const;

/** Where a session runs or ran: what pins, lineage and dependency distance are measured against. */
export interface Placement {
  readonly deviceId: string;
  readonly exclave: string;
}

/**
 * A task's place in a batch: a group with no record of its own, so a batch is
 * the tasks that name its id. It holds no order and no bound.
 */
export interface BatchMembership {
  /** `TASK_ID_PATTERN`, minted by the client like a task id. */
  readonly id: string;
  readonly index: number;
}

/**
 * When a dependency edge releases. `opened`: the predecessor has a PR and its
 * branch is pushed (stacked work, the default a client offers), in whatever
 * state it is — `running` included. `merged`: its branch merged — a `done`
 * predecessor, or one under `until: "reported"` whose merge is recorded
 * (`Task.merged`). A `done` predecessor releases both, whatever settled it,
 * since `mark-done` always wins. A `here` predecessor has no task branch, so
 * `opened` releases on its PR alone and `merged` only at `done`. `done` (M4,
 * #21): only the predecessor's `done`, whatever settled it — under
 * `until: "reported"` that waits past its merge for its session's report, which
 * is how a dependent waits on a deploy. An older leader reads a task with a
 * `done` edge as malformed and holds it unreadable, never runs it.
 */
export const DEP_AFTER = ["opened", "merged", "done"] as const;

export type DepAfter = (typeof DEP_AFTER)[number];

/**
 * How long a dependent may name a task the store does not hold before it fails
 * `dependency_missing`, from its own `createdAt`: a client puts a batch one
 * record at a time, so a predecessor can land after its dependent.
 */
export const DEP_MISSING_GRACE_MS = 5 * 60_000;

/**
 * One hand-declared edge: this task waits for `task` (another task's id).
 * Linear-derived edges are M4's. An edge that can never release fails the
 * dependent with a `TaskFailureCode`, never holds it `blocked` for good:
 * - `dependency_failed`: the predecessor ended `failed` or `cancelled`. It
 *   cascades, so nothing runs on work that is not there. A `lost` predecessor
 *   is waited on, since it may still finish, until it expires (`lost_expired`),
 *   which fails its dependents.
 * - `dependency_missing`: no task by that id past `DEP_MISSING_GRACE_MS` — a
 *   typo, junk, or a task pruned before it was named. Pruning never deletes a
 *   task an unfinished one names.
 * - `dependency_cycle`: the edges loop, a self-edge included; every member
 *   fails, at admission.
 */
export interface TaskDep {
  readonly task: string;
  readonly after: DepAfter;
}

/** An optional Linear issue the task is for. Informational in M3; M4 reads relations and Done from it. */
export interface LinearLink {
  /** The issue identifier, `ENG-123`. */
  readonly issue: string;
  /** `https:` only, as a PR URL. */
  readonly url?: string;
}

/**
 * Bounds on `TaskSpec`'s M3 fields, beside `TASK_REQUEST_LIMITS`. `batchIndex`
 * is `MAX_TASKS`, inclusive: the store holds no more task records, so no batch
 * held at once has more members, and inclusive admits 1-based numbering.
 */
export const TASK_SPEC_LIMITS = {
  client: 64,
  deps: 16,
  linearIssue: 64,
  placement: ROUTING_ID_MAX_LENGTH,
  batchIndex: MAX_TASKS,
  /** `ExclaveInfo.accountId` is `org:account`, two UUIDs; past this it is no id. */
  account: 128,
  /**
   * Machines a task may avoid: a few to steer around, not a fleet to list. Four
   * keeps the record at every bound, the longest account pin included, under
   * `STORE_MAX_CT_LENGTH` with eight candidates beside it, the alert stamps included
   * (measured in parse.test.ts).
   */
  avoid: 4,
  /** Traits a task may require: the few that make a machine the right one. `TRAIT_LIMITS.requires` reads it. */
  requires: 4,
} as const;

/**
 * Sealed into a task record's `pin.exclave` whenever its spec carries
 * `pin.account` or `avoid` (`sealTaskRecord`). A leader older than `pinAccount`
 * (#303) refuses an empty exclave, so it holds such a record unreadable — never
 * strips the restriction by re-sealing what it parsed. Every leader since ignores
 * `exclave` (exclave pins are gone), so this stops only those: a new gated field
 * needs a sentinel of its own, as `ATTACHMENTS_DEP_SENTINEL` is.
 */
export const PIN_SENTINEL = "";

/**
 * Bounds on a task's attachments (DESIGN.md, "Attachments"). Sizes are plaintext.
 * `name` and `prompt` are UTF-16 units: a manifest at its bounds fits the create
 * cap only beside a prompt shorter than `TASK_REQUEST_LIMITS.prompt` (measured in
 * parse.test.ts), so a spec carrying attachments takes `prompt` instead.
 */
export const ATTACHMENT_LIMITS = {
  files: 10,
  fileBytes: 30 * 1024 * 1024,
  totalBytes: 100 * 1024 * 1024,
  name: 100,
  type: 127,
  prompt: 6_144,
} as const;

/** A stored object's bytes past its plaintext: the IV and the GCM tag (`sealAttachment`). */
export const ATTACHMENT_OVERHEAD_BYTES = 28;
export const ATTACHMENT_MAX_OBJECT_BYTES = ATTACHMENT_LIMITS.fileBytes + ATTACHMENT_OVERHEAD_BYTES;
/** A v4 UUID, lowercase, as `crypto.randomUUID()` mints it: the R2 key as it stands. */
export const ATTACHMENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
/** Unpadded base64url of a SHA-256 (`attachmentHash`). */
export const ATTACHMENT_HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export const ATTACHMENT_PATH = "/attachments/";
/** Bound into an object's AAD, never an envelope's `op`: not an `AT_REST_OPS` member. */
export const ATTACHMENT_OP = "attachment";
/** All of a spawn's downloads together; the leader's spawn wait covers it plus the launch budget. */
export const ATTACHMENT_FETCH_DEADLINE_MS = 120_000;
/** The bucket's lifecycle rule: as long as admission's age limit, so a task still admissible finds its files. */
export const ATTACHMENT_RETENTION_MS = STORE_TOMBSTONE_MS;
/**
 * The relay's upload allowance (the Hub). `windowHours` is summed over one more
 * hour bucket than it names, so any trailing 30 days is covered. `windowBytes`
 * keeps live storage under R2's 10 GB free tier, since objects expire at 30 days.
 */
export const ATTACHMENT_ALLOWANCE = {
  windowHours: 720,
  windowBytes: 9_500_000_000,
  hourBytes: 1_000_000_000,
  hourUploads: 300,
} as const;

/**
 * Sealed into `spec.deps` whenever a spec carries `attachments` (`taskRecordAtRest`).
 * Every older leader's dep parser refuses a `task` that is no task id, and a malformed
 * dep nulls the spec, so such a leader holds the record unreadable rather than seal it
 * back without the files. `PIN_SENTINEL` would not do: today's parser ignores `exclave`.
 * This build's parser drops it before the deps bound applies.
 */
export const ATTACHMENTS_DEP_SENTINEL = { task: "", after: "merged" } as const;

/**
 * Sealed into `spec.deps` whenever a spec carries `requires` (`taskRecordAtRest`),
 * as `ATTACHMENTS_DEP_SENTINEL` is for attachments: an older leader's dep parser
 * refuses the empty `task`, so it holds the record unreadable rather than seal it
 * back without the requirement or place it where the trait is missing. This build's
 * parser drops it only beside `requires`, and refuses it without.
 */
export const REQUIRES_DEP_SENTINEL = { task: "", after: "opened" } as const;

/**
 * Sealed into `spec.deps` whenever a spec carries `succeeds` (`taskRecordAtRest`), as
 * `ATTACHMENTS_DEP_SENTINEL` is: an older leader's dep parser refuses an empty task id, so
 * it holds the record unreadable rather than run a successor without its wait for the
 * predecessor. Told apart from the attachments (`merged`) and requires (`opened`) ones by `after`,
 * so a record carrying several keeps each tied to its own field. This build's parser drops it
 * only beside `succeeds`.
 */
export const SUCCESSOR_DEP_SENTINEL = { task: "", after: "done" } as const;

/**
 * Sealed into `spec.deps` whenever a spec carries `tags` (`taskRecordAtRest`), as `REQUIRES_DEP_SENTINEL` is: an older
 * leader's dep parser refuses the empty `task`, so it holds the record unreadable rather than seal it back without the
 * owner's label and the creator's ref (a tag changes nothing it would route, so this is the one sentinel that guards
 * display data: the next write would erase it silently). `after: "tags"` is outside `DEP_AFTER`, so an older parser
 * refuses it twice (the empty id, the unknown `after`), and it stays apart from the `merged`, `opened` and `done`
 * sentinels of the other three fields. This build's parser drops it only beside `tags`, and refuses it without.
 */
export const TAGS_DEP_SENTINEL = { task: "", after: "tags" } as const;

/**
 * Sealed into `spec.deps` whenever a spec carries `agent` (`taskRecordAtRest`), as `TAGS_DEP_SENTINEL` is: an older
 * leader's dep parser refuses the empty `task` (and `after: "agent"`, outside `DEP_AFTER`), so it holds a Codex record
 * unreadable rather than seal it back without the field and hand the task to `claude`. This build's parser drops it
 * only beside `agent`, and refuses it without.
 */
export const AGENT_DEP_SENTINEL = { task: "", after: "agent" } as const;

/** A leader that cannot resolve model families must leave the record for one that can. */
export const CODEX_FAMILY_DEP_SENTINEL = { task: "", after: "codex-family" } as const;

/**
 * Sealed into `spec.deps` whenever a spec carries `repeat`, `series` or `failures` (`taskRecordAtRest`), as
 * `AGENT_DEP_SENTINEL` is: an older leader's dep parser refuses the empty `task` (and `after: "repeat"`, outside
 * `DEP_AFTER`), so it holds a repeating record unreadable rather than run it once, seal it back without the rule and
 * end the series without a word. This build's parser drops it only beside one of the three, and refuses it without.
 */
export const REPEAT_DEP_SENTINEL = { task: "", after: "repeat" } as const;

/**
 * Sealed into `spec.deps` whenever a spec carries `carried` (`taskRecordAtRest`), as `REPEAT_DEP_SENTINEL` is: an
 * older leader's dep parser refuses the empty `task` (and `after: "carried"`, outside `DEP_AFTER`), so it holds the
 * record unreadable rather than place the successor where a carried repo has no clone, or seal it back without the
 * branches. This build's parser drops it only beside `carried`, and refuses it without.
 */
export const CARRIED_DEP_SENTINEL = { task: "", after: "carried" } as const;

/** A repeat rule's frequency (docs/triggers.md, "The field"): RFC 5545's, cut to these four. */
export const REPEAT_FREQUENCIES = ["hourly", "daily", "weekly", "monthly"] as const;

export type RepeatFrequency = (typeof REPEAT_FREQUENCIES)[number];

/** JSCalendar's weekday names, in week order from Monday (`firstDayOfWeek` is fixed at `mo`). */
export const REPEAT_WEEKDAYS = ["mo", "tu", "we", "th", "fr", "sa", "su"] as const;

export type RepeatWeekday = (typeof REPEAT_WEEKDAYS)[number];

/** A `byDay` entry: a weekday, and in a monthly rule alone which one of the month (±1…±5; −1 the last). */
export interface RepeatDay {
  readonly day: RepeatWeekday;
  readonly nthOfPeriod?: number;
}

/**
 * One recurrence rule, RFC 8984's property names without `@type`. Per frequency, `byHour` limits an hourly rule and
 * expands the rest; `byDay` limits hourly and daily rules and expands weekly and monthly ones; `byMonthDay` (monthly
 * only, never beside `byDay`) expands; `byMonth` (`"1"`…`"12"`, JSCalendar's strings) limits every rule. An absent
 * expanding key takes `start`'s value. `interval` absent is 1.
 */
export interface RepeatRule {
  readonly frequency: RepeatFrequency;
  readonly interval?: number;
  readonly byHour?: readonly number[];
  readonly byDay?: readonly RepeatDay[];
  readonly byMonthDay?: readonly number[];
  readonly byMonth?: readonly string[];
}

/**
 * `TaskSpec.repeat`: the one stored form of a schedule, whichever surface made it (B5). `start` is a local date-time
 * (`YYYY-MM-DDTHH:MM:00`) in `timeZone`, the anchor every interval counts from and the minute of every slot;
 * `timeZone` an IANA name; 1 to `REPEAT_LIMITS.rules` rules, any rule's slot a slot. `nextSlot`
 * (`shared/src/repeat.ts`) reads it.
 */
export interface Repeat {
  readonly start: string;
  readonly timeZone: string;
  readonly recurrenceRules: readonly RepeatRule[];
}

/**
 * Repeat's bounds. `prompt`: beside `repeat` a prompt is held to this many UTF-16 units, as beside attachments, so a
 * rule at every bound fits the create cap (measured in parse.test.ts). `seriesId`: a series id (its first run's id) is
 * at most this long, so `<series>.<slot>` fits `ROUTING_ID_MAX_LENGTH` (slot 8 base-36 chars). `failures`: the most
 * consecutive failed runs a run may follow; one more ends the series (B3). `liveSeries`: unfinished tasks carrying
 * `repeat` at most, enforced at admission (`repeat_limit`). `horizonYears`: how far `nextSlot` searches.
 * `promptBytes`: the series' prompt (a run's `prompt`, a successor's `seriesPrompt`) in UTF-8 bytes, `prompt` in
 * two-byte text, so three-byte text cannot outgrow what was measured. `successorBytes`: a repeating successor's
 * composed prompt and `seriesPrompt` together in UTF-8 bytes (`successorPrompt` cuts to it), since both ride in the one
 * create; at least 3584 bytes over `promptBytes`, so a preamble at its longest (five branch names, eight PR URLs) still
 * fits beside a series' prompt at its bound. `prompt` is lower than attachments' so that one does (parse.test.ts).
 */
export const REPEAT_LIMITS = {
  rules: 4,
  interval: 999,
  byHour: 24,
  byDay: 14,
  byMonthDay: 31,
  byMonth: 12,
  timeZone: 64,
  prompt: 4_608,
  promptBytes: 9_216,
  successorBytes: 12_800,
  seriesId: 55,
  failures: 2,
  liveSeries: 16,
  horizonYears: 8,
} as const;

/** No two runs of a series are placed less than this apart (the 1 h floor). */
export const REPEAT_FLOOR_MS = 60 * 60 * 1000;

/**
 * Why a series ended (`Task.repeatEnd`). `cancelled`: a person cancelled a run (B1). `cleared`: `repeat` was cleared
 * by amend (B1). `collision`: the next run's id was held by a record not of this series. `no_slot`: `nextSlot` found
 * none in its horizon. `failures`: a third consecutive failed run (B3). `limit`: a first run refused at admission
 * because `REPEAT_LIMITS.liveSeries` were live (`repeat_limit`), so the refused run mints nothing.
 */
export const REPEAT_ENDS = ["cancelled", "cleared", "collision", "no_slot", "failures", "limit"] as const;

export type RepeatEnd = (typeof REPEAT_ENDS)[number];

/**
 * `Task.repeatNext`: the leader's write-ahead stamp on the write that finishes a run, `slot` the next run's epoch ms
 * (its `notBefore`, and its id's suffix); `task` the next run's id, written only after its create, as `successor` is.
 */
export interface RepeatNext {
  readonly slot: number;
  readonly task?: string;
}

/** What a session may send as the record of a pass, UTF-16 units: the successor's prompt below the preamble. */
export const SUCCESSOR_RECORD_MAX = 7_168;

/** The preamble's fixed wording alone, before its branch, sha, task id and PR URLs are substituted. */
export const SUCCESSOR_PREAMBLE_MAX = 1_024;

/**
 * The composed successor prompt in UTF-8 bytes, beside `TASK_REQUEST_LIMITS.prompt`'s units: the size
 * `STORE_CREATE_MAX_CT_LENGTH` is built for with two-byte characters. Three-byte text would pass the
 * unit bound and come back `too_large` only after the branch was pushed.
 */
export const SUCCESSOR_PROMPT_BYTES = 16_384;

/** Hops of a `superseded → successor` chain a dependent follows; a longer or looping one reads as waiting. */
export const SUCCESSOR_CHAIN_MAX = 8;

/** How long the leader waits, after a pass's commit point, before it closes the old session itself (the backstop). */
export const PASS_CLOSE_GRACE_MS = 120_000;

/**
 * What set a pass off; a reader refuses any other value. `quota` is written only by the leader's automatic
 * trigger (`CAPABILITIES.successorAuto`); `drain` by the leader's drain pass (`CAPABILITIES.drainPass`) or a
 * session's own pass marked `drain` from a machine whose status carries `cl`.
 */
export const SUCCESSOR_TRIGGERS = ["session", "manual", "quota", "drain"] as const;

export type SuccessorTrigger = (typeof SUCCESSOR_TRIGGERS)[number];

/** One file a task carries: uploaded sealed before the task was created. */
export interface AttachmentRef {
  /** `ATTACHMENT_ID_PATTERN`: minted by the PWA per file (`mintAttachmentId`). */
  readonly id: string;
  /** Display only, as prompt text is: the session's seed and the PWA, never a path. */
  readonly name: string;
  /** MIME, lowercase `type/subtype`, no parameters. */
  readonly type: string;
  /** Plaintext bytes. */
  readonly size: number;
  /** `attachmentHash` of the stored object: pins the entry to one exact ciphertext. */
  readonly hash: string;
}

/**
 * The relay's answers on `ATTACHMENT_PATH`, each a JSON body `{ code }` (the table
 * in DESIGN.md, "The relay: R2 and the routes"). `allowance_exhausted` adds
 * `window` and `retryAfter`.
 */
export const ATTACHMENT_HTTP_CODES = [
  "stored",
  "invalid_length",
  "unauthorized",
  "invalid_id",
  "not_found",
  "method_not_allowed",
  "exists",
  "length_required",
  "too_large",
  "allowance_exhausted",
  "storage_error",
] as const;

export type AttachmentHttpCode = (typeof ATTACHMENT_HTTP_CODES)[number];

/**
 * What settles a task (M4, #21). `merged`, the default: its merge, as today.
 * `reported`: a merge is recorded but settles nothing; its session's `done`
 * report, `mark-done`, Linear Done, or a session ending clean with no PR does.
 */
export const TASK_UNTIL = ["merged", "reported"] as const;

export type TaskUntil = (typeof TASK_UNTIL)[number];

/** What was asked for, plus what the scheduler itself may add. Everything the spawn carries except where it lands. */
export interface TaskSpec extends TaskRequest {
  /**
   * Restrict to a machine, an account (`ExclaveInfo.accountId`), or both;
   * absent fields are free. No exclave: an exclave id is machine-local — `abc`
   * on two machines may be two accounts — so it pins nothing fleet-wide. A
   * client writes `account` only to a leader advertising `CAPABILITIES.pinAccount`.
   */
  readonly pin?: { readonly deviceId?: string; readonly account?: string };
  /**
   * Machines (deviceIds) the task must not run on, at most
   * `TASK_SPEC_LIMITS.avoid`. Avoiding every machine leaves it waiting, never
   * expired (a pin to an absent machine fails `pin_expired`). Gated as `pin.account` is.
   */
  readonly avoid?: readonly string[];
  /** The session this one continues — its owner gets the sticky bonus. */
  readonly lineage?: Placement;
  /** Where the work this task builds on lives (M4's stacking fills it; unset today); drives `dependency_distance`. */
  readonly base?: Placement;
  /**
   * Absent is `merged`. An older leader's `parseTaskSpec` rebuilds the spec
   * without it and seals that back on every write (reserve, place, settle), so
   * the field is lost from the record and the task settles at the merge, early
   * for a `reported` one; its `after: "done"` dependents it holds unreadable
   * regardless (`DEP_AFTER`). A client writes it only when the verified
   * leader advertises `CAPABILITIES.reportedDone`.
   */
  readonly until?: TaskUntil;
  readonly batch?: BatchMembership;
  /** At most `TASK_SPEC_LIMITS.deps`; the leader holds the task `blocked` until every edge releases. */
  readonly deps?: readonly TaskDep[];
  readonly linear?: LinearLink;
  /**
   * The failed task this one resumes and where its worktree is: its id and its
   * `assignment` as a `Target`, copied by the app at enqueue so the old record may
   * be pruned. Present exactly when `mode === "continue"` (the parser requires
   * both), which an older leader refuses, so it holds the record unreadable rather
   * than strip this. Routing and display only: the daemon never reads a path from it.
   */
  readonly continues?: { readonly task: string; readonly at: Target };
  /**
   * The files the session gets (`parseAttachmentManifest`). Never with `mode:
   * "continue"`, and the prompt is held to `ATTACHMENT_LIMITS.prompt` beside it. An
   * older leader holds the record unreadable (`ATTACHMENTS_DEP_SENTINEL`); a client
   * writes it only when the verified leader advertises `CAPABILITIES.attachments`.
   */
  readonly attachments?: readonly AttachmentRef[];
  /**
   * 1 to `TASK_SPEC_LIMITS.requires` unique trait names (`TRAIT_NAME_PATTERN`):
   * placement considers only exclaves whose `ExclaveInfo.traits` carry all of them
   * (`trait_absent`, one reason per missing name). An older leader holds the record
   * unreadable (`REQUIRES_DEP_SENTINEL`); a client writes it only when the verified
   * leader advertises `CAPABILITIES.traits`. Never in a `SpawnRequest`.
   */
  readonly requires?: readonly string[];
  /**
   * Display tags, full keys (`creator.*`, `owner.*`, `scheduler.*`; DESIGN.md, "Task tags"): at most `TASK_TAGS_MAX`, each
   * namespace within `TASK_TAG_BUDGET`. Display only: never routes, binds, places, settles or alerts. `creator.*` is
   * written at create, `owner.*` only by the leader on an `amend`, and `scheduler.*` by the leader (none in v1). Sealed
   * only through `taskRecordAtRest`, which appends `TAGS_DEP_SENTINEL`; a client writes it only when the verified
   * leader advertises `CAPABILITIES.taskTags`.
   */
  readonly tags?: Readonly<Record<string, string>>;
  /**
   * The task whose work this one continues, passed on because its account ran out or its owner
   * asked (`pass`): the predecessor's id, the account its exclave bills (`ExclaveInfo.accountId`),
   * its `assignment` as a `Target`, and what set the pass off. Routing and display only: nothing
   * routes on its clone, and the successor starts a plain worktree spawn that resets its own fresh
   * branch to the pushed one (`successorPrompt`). Held `blocked` until the predecessor is
   * `superseded` naming it. Only with `mode: "worktree"`, never with `continues` or `attachments`.
   * An older leader holds the record unreadable (`SUCCESSOR_DEP_SENTINEL`); a client never writes
   * it, the leader does, through the app leg, only when it advertises `CAPABILITIES.successor`.
   */
  readonly succeeds?: {
    readonly task: string;
    readonly account: string;
    readonly at: Target;
    readonly trigger: SuccessorTrigger;
    /** When the reading that set a `quota` pass off was taken (epoch ms): what "limit to successor running" counts from. Only with `trigger: "quota"`. */
    readonly since?: number;
  };
  /**
   * The branches in the predecessor's other repos the pass pushed (DESIGN.md, "Carried branches"), at most
   * `CARRIED_BRANCHES_MAX`, each repo once and never `repo` itself. Only beside `succeeds`. Routing places the task only
   * on an exclave with a clone of every one (`carried_absent`); the preamble lists them. An older leader holds the
   * record unreadable (`CARRIED_DEP_SENTINEL`); the leader writes it, only when it advertises
   * `CAPABILITIES.successorCarried`.
   */
  readonly carried?: readonly CarriedBranch[];
  /**
   * Which app-role client enqueued it, as `SpawnRequest.client` — audit trail
   * only (the leader's admit line), at most `TASK_SPEC_LIMITS.client`. Absent
   * from older clients.
   */
  readonly client?: string;
  /**
   * Epoch ms; the leader places the task no earlier than its first pass at or after this time on its
   * own clock. Resolved by the client at submit time; never a zone or offset. Not inherited by a
   * successor or continuation. `run-now` ignores it. DESIGN.md, "Not before".
   */
  readonly notBefore?: number;
  /**
   * The schedule this task repeats on (DESIGN.md, Scheduler, "Repeating tasks"): when it finishes `done` or `failed`
   * the leader creates the next run. Never beside `attachments`, and only on a task whose id fits
   * `REPEAT_LIMITS.seriesId`. An older leader holds the record unreadable (`REPEAT_DEP_SENTINEL`); a client writes it
   * only when the verified leader advertises `CAPABILITIES.repeat`, and only from the surfaces `REPEAT_SURFACES` names.
   */
  readonly repeat?: Repeat;
  /** On a run the leader minted (or a successor of a run): the series' first run's id. Never on a first run. */
  readonly series?: string;
  /** On a minted run: consecutive failed runs before it, 1 to `REPEAT_LIMITS.failures`; absent is 0. Only beside `series`. */
  readonly failures?: number;
  /**
   * On a successor of a run alone (`succeeds` beside `repeat`): the series' own prompt, which its `prompt` (the pass's)
   * replaced, so the run minted at its finish runs the series' task, not the pass. At most `REPEAT_LIMITS.prompt`.
   */
  readonly seriesPrompt?: string;
}

/**
 * Lengths, in UTF-16 units, of the names a leader writes into a task: a clone
 * (a repo name), a machine's display name, a tmux window (a task's title, or
 * its worktree's slug). With a `Placement`'s routing-id bounds they keep all a
 * leader adds to a record bounded but the decision (`STORE_MAX_CT_LENGTH`). A
 * reader refuses past them, so a writer cuts first.
 */
export const TARGET_LIMITS = { clone: TASK_REQUEST_LIMITS.repo, machine: 256, window: 256 } as const;

/** A placement plus the machine-local clone name `spawn` takes. */
export interface Target extends Placement {
  readonly clone: string;
}

export interface Reservation extends Target {
  readonly expiresAt: number;
}

export interface Assignment extends Target {
  /** Absent when the daemon answered `task_running`, which names the pane only. */
  readonly window?: string;
  /** The session's pane id, when the daemon reported one. */
  readonly pane?: string;
}

/**
 * Why a candidate was filtered (docs/scheduler.md, "Routing"): structured
 * codes, every one that applies, so the record explains each loser.
 */
export type Reason =
  | { readonly code: "offline" }
  /** Connected, but no status, or one `isStatusStale` calls stale: pressure is unknown. */
  | { readonly code: "status_stale" }
  /** Its status carries `drn`: the daemon is restarting and refuses task launches meanwhile. */
  | { readonly code: "draining" }
  /** Its status carries `cl`: closed to new scheduled work by a person. */
  | { readonly code: "closed" }
  | { readonly code: "task_id_unsupported" }
  /** A daemon predating exclaves: which account a spawn would bill is unknown. */
  | { readonly code: "exclaves_unknown" }
  | { readonly code: "disk_low"; readonly freeMib: number }
  | { readonly code: "pressure_unknown" }
  /** Memory at or over `MEM_HIGH_PCT` (2026-12-16); an older reader drops the reason, never the candidate. */
  | { readonly code: "mem_high"; readonly memPct: number }
  | { readonly code: "pin_mismatch"; readonly field: "deviceId" | "account" }
  /** The machine is in the task's `avoid` list. */
  | { readonly code: "avoided" }
  | { readonly code: "repo_absent" }
  /** The task carries branches (`TaskSpec.carried`) of a repo this exclave has no clone of. */
  | { readonly code: "carried_absent" }
  /** A continue task's target is exactly one (machine, exclave, clone); this is another. */
  | { readonly code: "continue_elsewhere" }
  /**
   * A continue task's target (machine, exclave) no longer lists the clone the session ran in (its name, with the
   * task's origin). Only on the target: everywhere else is `continue_elsewhere`.
   */
  | { readonly code: "continue_clone_gone" }
  /**
   * The task passes on work from this exclave's account (`succeeds.account`, the automatic
   * trigger's only): that account ran out, so it is not where the work goes on. A manual or
   * session pass never has it: the quota filter already rejects a full account.
   */
  | { readonly code: "predecessor_account" }
  /**
   * The target machine does not advertise both `CAPABILITIES.continueTask` and `continueSession`, or, for a Codex
   * continuation, `codexContinue`.
   */
  | { readonly code: "continue_unsupported" }
  /** The task carries attachments and the machine does not advertise `CAPABILITIES.attachments`. */
  | { readonly code: "attachments_unsupported" }
  /**
   * M4, stacking: the task may stack (`mayStack`: a worktree task with an `after: "opened"` edge) and the
   * machine does not advertise `CAPABILITIES.baseBranch`, whose daemon would drop `baseBranch` and start
   * from the default branch silently. Judged from the spec, so routing and the dispatch after it agree.
   */
  | { readonly code: "base_unsupported" }
  /**
   * A task carrying `agent`: the machine does not advertise `CAPABILITIES.codex`, or the spec asks what V1 refuses
   * beside it (`codexSpecRefusal`), then on every candidate (DESIGN.md, Scheduler, "Codex tasks").
   */
  | { readonly code: "agent_unsupported" }
  /** A Codex task: the machine's `logins` is absent or holds no Codex login. */
  | { readonly code: "login_absent" }
  /** A Codex task: the login reports no `version`, or one below `CODEX_MIN_VERSION`. */
  | { readonly code: "login_outdated" }
  /** A Codex task: the login is in its status's `lb` (the backend refuses its included usage). */
  | { readonly code: "login_blocked" }
  /** Signed out or unidentified: the exclave's Claude login, or for a Codex task the machine's Codex login. */
  | { readonly code: "auth_missing" }
  /** M4, Auth health: the exclave is listed in its status's `ax`; for a Codex task, the login in `lx`. */
  | { readonly code: "auth_expired" }
  /**
   * M4, Skills: the task needs `skill` (declared, or its prompt's `/name`), the
   * fleet's inventory knows it, and neither this exclave nor this clone has it.
   */
  | { readonly code: "skill_absent"; readonly skill: string }
  /** M4, Traits: the task requires `trait` and this exclave's `ExclaveInfo.traits` lacks it. One reason per missing trait. */
  | { readonly code: "trait_absent"; readonly trait: string }
  /**
   * M4, Traits: the exclave declares `trait` and its probe reads failing (its pair is in the
   * status's `tf`). An unknown probe (`tu`, or a stale status) is not this reason.
   */
  | { readonly code: "trait_unhealthy"; readonly trait: string }
  /**
   * M4, stacking: the branch the task stacks on is not pushed, so only the
   * exclave holding it could start from it, and this candidate is not that one.
   */
  | { readonly code: "base_unpushed" }
  | { readonly code: "quota_unknown"; readonly why: "unobserved" | "trimmed" }
  | {
      readonly code: "quota_over_line";
      readonly window: string;
      readonly projectedPct: number;
      /** Credits are on but spent to the monthly cap, so the account can't spill. */
      readonly creditsSpent?: true;
    }
  /**
   * The task's model is one its tier bills to credits (`model`, the gated
   * family as `SchedulerConfig.gatedModels` names it). Never spilled past, as
   * `quota_over_line` may be.
   */
  | { readonly code: "model_not_included"; readonly model: string }
  /**
   * `scope` absent is `global`, as M2's leaders sent it: the session limit (`SchedulerLimits.fleet`), and
   * `max: 0` is a limit record the leader cannot read, which holds every task. `account` is what a leader
   * that predates `CAPABILITIES.limits` sends for its per-account cap. (Scope `batch` and the `batch_order`
   * reason went with batch strategies; a reader drops either as a reason it does not know.)
   */
  | {
      readonly code: "cap_reached";
      readonly inFlight: number;
      readonly max: number;
      readonly scope?: "global" | "account";
    }
  /**
   * A pause holds dispatch (`PauseHold`): the whole queue, or the candidate's
   * account. Set by the leader since M3 item 5.
   */
  | { readonly code: "paused"; readonly until: PauseUntil; readonly scope: "queue" | "account" };

export type ReasonCode = Reason["code"];

export interface ScoreComponents {
  readonly accountPressure: number;
  /**
   * `max(cpu, mem)` as a fraction: what the record shows of machine load. Since 2026-12-16 the total
   * weighs cpu and mem apart (`SchedulerConfig.weights`), but a record has ~216 bytes spare beside
   * eight candidates, too few for two more numbers per candidate (DESIGN.md, "Score").
   */
  readonly machinePressure: number;
  readonly dependencyDistance: number;
  readonly queuePressure: number;
  /** 1 when the exclave carries a keepFree trait the task does not require; absent otherwise (and from an older leader). */
  readonly keepFree?: number;
}

export interface Score {
  /** Raw, before weights — what the record shows. */
  readonly components: ScoreComponents;
  /** The bonus subtracted for the lineage owner; 0 elsewhere. */
  readonly sticky: number;
  readonly total: number;
}

/** The reading a candidate's account was judged on, so the record shows its age. */
export interface QuotaBasis {
  /** Unix seconds, as `QuotaObservation.at`. */
  readonly observedAt: number;
  readonly observer: string;
  readonly source: QuotaSource;
}

export interface Candidate {
  readonly deviceId: string;
  readonly machine: string;
  /** Null for a daemon that reports no exclaves. */
  readonly exclave: string | null;
  readonly clone?: string;
  readonly rejected: readonly Reason[];
  readonly score?: Score;
  readonly quota?: QuotaBasis;
  /**
   * Over the line but allowed to spend credits. `spending` when a window the task is judged on already
   * reads full (it names that window): credits bill from the task's start. Without it the spill is a
   * forecast — the projection crossed the line, the reading has not reached 100%. The leader pushes each
   * once per account per window after a confirmed spawn.
   */
  readonly spill?: { readonly window: string; readonly projectedPct: number; readonly spending?: true };
}

/**
 * Candidates one decision lists at most, and reasons one candidate carries: a
 * reader refuses more. The candidate bound is a fleet at the relay's 32
 * machines with two exclaves each; a larger one has the leader trim.
 */
export const DECISION_MAX_CANDIDATES = 64;
export const CANDIDATE_MAX_REASONS = 32;

/** One routing outcome: what `route-preview` returns and a task's record carries. */
export interface Decision {
  readonly at: number;
  readonly chosen: Target | null;
  /** Scored candidates first, lowest total first; then the rejected, in fleet order. */
  readonly candidates: readonly Candidate[];
  /**
   * Present only when the leader cut candidates — past
   * `DECISION_MAX_CANDIDATES`, or to fit the record (`STORE_MAX_CT_LENGTH`) —
   * from the end, rejected ones first: how many. The list is then partial, and
   * a reader says so rather than read it as every loser.
   */
  readonly trimmed?: number;
}

/**
 * The newest continuation of this `awaiting-merge` task's chain that landed (`tookOver`), written by the leader
 * (`scheduler/src/continued.ts`): what a client's Continue resumes, since its `queue` list is bounded and may
 * leave that continuation out. `createdAt` is that task's, which is no later than its launch, so it tells a client
 * its machine's ledger may still hold it. `live` while it is dispatching or placed. Decides nothing on a daemon: its
 * own launch ledger still binds the worktree and session. Dropped, never fatal; dropped on finishing.
 */
export interface ContinuedBy {
  readonly task: string;
  readonly createdAt: number;
  readonly live?: true;
}

/** `Task.prAlert`: what a `pr-blocked` alert was raised for, and when (ms, the leader's clock). */
export interface PrAlertStamp {
  readonly reason: PrBlockedReason;
  readonly head: string;
  readonly at: number;
}

export const PR_STATES = ["open", "draft", "merged", "closed"] as const;
export type PrState = (typeof PR_STATES)[number];

/**
 * `unrun`: the rollup failed only on check runs cancelled before they ran a step (a job no runner took before its
 * timeout), every other check done. Only `checks` carries it, never `required`.
 */
export const PR_CHECKS = ["pending", "passing", "failing", "unrun"] as const;
export type PrChecks = (typeof PR_CHECKS)[number];

/** GitHub's `mergeStateStatus`, lowercased. An enum value outside this list is left out of a reading. */
export const PR_MERGE_STATES = ["clean", "unstable", "has_hooks", "blocked", "behind", "dirty", "unknown"] as const;
export type PrMergeState = (typeof PR_MERGE_STATES)[number];

/**
 * Bounds on `PrStatus.failing`, held by the reader (`daemon/src/pr-status.ts`) and the parser alike: a
 * reading with one name over them is refused whole, so both read this and nothing else.
 */
export const PR_FAILING_LIMITS = { names: 5, length: 100 } as const;

/** Why an `awaiting-merge` task's PR is stuck, first match wins (`prBlocked`, `shared/src/pr-blocked.ts`). */
export const PR_BLOCKED_REASONS = ["checks", "conflict", "behind", "unarmed"] as const;
export type PrBlockedReason = (typeof PR_BLOCKED_REASONS)[number];

/** The leader's forge reading of a task's PR. */
export interface PrStatus {
  readonly state: PrState;
  readonly checks?: PrChecks;
  /** The head commit's oid. Read only for the primary PR of an `awaiting-merge` task. */
  readonly head?: string;
  /**
   * The rollup of the head's required contexts only (the first 50 contexts). Absent: none is required,
   * or the separate blocked-state read did not run or failed.
   */
  readonly required?: PrChecks;
  /** The required contexts that failed, `PR_FAILING_LIMITS` bounded and cleaned. Present only with `required: "failing"`. */
  readonly failing?: readonly string[];
  readonly merge?: PrMergeState;
  /** Auto-merge is enabled, or the PR is in the merge queue: something will merge it. */
  readonly armed?: true;
  /** At least one review is requested. */
  readonly reviewRequested?: true;
  /**
   * With `merged`: it landed in a branch other than the repo's default (a
   * stacked PR merged into its parent's branch), so nothing is on the default
   * branch yet. Shown as merged, settles nothing.
   */
  readonly stacked?: true;
  /** When the leader read it, ms, the leader's clock. */
  readonly at: number;
}

/**
 * An unchanged reading is rewritten once its `at` is this old, so a reader can
 * tell a leader that stopped reading from a PR that did not change. Here with
 * `PR_STATUS_STALE_MS` so the leader and the PWA cannot drift.
 */
export const PR_STATUS_REFRESH_MS = 5 * 60_000;

/** A reading older than this is shown as stale (the PWA); twice the refresh, so one missed poll does not grey it. */
export const PR_STATUS_STALE_MS = 10 * 60_000;

/**
 * The quota window a spill alert fired for (`Task.spillAlert`); `reset` is ms, 0 when the reading carried
 * none. `at` is when it alerted (ms, the leader's clock): with no reset it is all that tells a later term
 * the stamp is too old to describe the window now running. `spending` when the alert was the spending one
 * (`Candidate.spill`): the two de-dupe apart, so a window warned of still alerts once it fills.
 */
export interface SpillStamp {
  readonly accountId: string;
  readonly window: string;
  readonly reset: number;
  readonly at: number;
  readonly spending?: true;
}

/**
 * The window an automatic quota pass or alert fired for (`Task.quotaExhausted`); `reset` is ms, 0 when
 * the reading gave none, `at` when the leader acted (ms, its clock). `since`: the reading's time that
 * the pass attempts count "time from limit to successor" from, kept across a retry. `retry`: one more
 * attempt is owed, an auto pass having been refused for a reason that can pass. `waiting`: an auto task
 * was alerted because routing would not place its successor; the leader looks again each tick.
 */
export interface QuotaExhaustedStamp {
  readonly accountId: string;
  readonly window: string;
  readonly reset: number;
  readonly at: number;
  readonly since?: number;
  readonly retry?: true;
  readonly waiting?: true;
}

/** The pass refusals a drain stamp records: a `pass` code a client can word (`schedulerErrorText`). */
export const DRAIN_REFUSALS = [
  "dispatching",
  "not_running",
  "needs_input",
  "here",
  "offline",
  "successor_unsupported",
  "account_unknown",
  "pr_unreadable",
  "pr_not_open",
  "branch_mismatch",
  "dirty_worktree",
  "detached_head",
  "default_branch",
  "push_rejected",
  "push_failed",
  "not_launched",
  "pass_failed",
] as const satisfies readonly SchedulerErrorCode[];
export type DrainRefusal = (typeof DRAIN_REFUSALS)[number];

/**
 * `Task.stack`'s `on` (M4, stacking; DESIGN.md, Scheduler, "Stacking"): `branch`, its worktree started from
 * the predecessor's pushed branch; `merged`, that predecessor's PR had merged, so it started from the default
 * branch, which holds the work; `nothing`, that predecessor finished with no PR or pushed branch, so it
 * started from the default branch without it (the spawn's `noBase`).
 */
export const STACK_BASES = ["branch", "merged", "nothing"] as const;
export type StackBase = (typeof STACK_BASES)[number];

/**
 * `Task.stack`: what its confirmed dispatch started its worktree from. `task`: its stacking predecessor,
 * the task holding the work after any pass chain, not always the dep the author named. No branch name: the
 * predecessor's record holds it, and a copy here would outlive the archivist's strip of `branch`.
 */
export interface TaskStack {
  readonly task: string;
  readonly on: StackBase;
}

/**
 * `Task.drained`: the leader's write-ahead record of its drain pass. `at`: the machine's `cl` the attempt
 * was for (a stamp for an older close never suppresses a new one). `tried`: the leader's clock (ms) of
 * the last attempt, what the retry waits `drainRetryMs` from. `refused`: that attempt's refusal, what
 * clients show as stuck. `held`: the pass answered `conflict` or `unrecorded`, which can follow the
 * successor's create, so it is never retried for this `at`.
 */
export interface DrainedStamp {
  readonly at: number;
  readonly tried: number;
  readonly refused?: DrainRefusal;
  readonly held?: true;
}

/**
 * One PR a task's session reported (`Task.prs`). `closed`: the leader's poller last read it
 * closed unmerged, so it is not the task's primary while a later or earlier one is not; a reopen clears it.
 * `merged`: read merged (into the default branch, or `stacked` into another PR's branch, whose merge carries it), for
 * good, and never beside `closed`. Written only
 * in a list of two or more: the task settles `done` by `merged` once none is left open and one merged (DESIGN.md,
 * "PR status", "Several PRs"), and a merged one is not the primary while another is open.
 */
export interface TaskPr {
  readonly url: string;
  readonly closed?: true;
  readonly merged?: true;
}

/** `Task.prs` keeps at most this many PRs, oldest dropped first, never the primary. */
export const TASK_PRS_MAX = 8;

/**
 * …and at most this many URL characters across them, the primary's included, dropped the same
 * way (a primary longer alone leaves no list). Small enough that a list at its bound, beside its
 * primary as `prUrl`, seals no larger than a `prUrl` at `PR_URL_MAX_LENGTH` with none: a record
 * at every bound has no room to spare (`STORE_MAX_CT_LENGTH`, measured in parse.test.ts). A
 * GitHub PR URL is ~60 characters, so the count is what binds in practice.
 */
export const TASK_PRS_MAX_LENGTH = 768;

export interface Task {
  readonly id: string;
  /** What was asked for. Its `prompt` and `attachments` are dropped on the write that finishes the task (`forgetPrompt`). */
  readonly spec: TaskSpec;
  readonly state: TaskState;
  readonly createdAt: number;
  readonly reservation?: Reservation;
  readonly assignment?: Assignment;
  /** The routing decision that placed it — written with the reservation, never per tick. */
  readonly decision?: Decision;
  /**
   * A daemon's `SpawnErrorCode`, or a `TaskFailureCode`; a string, so a code
   * minted later still parses. Bounded by `TASK_FAILURE_LIMITS`: the message is
   * often a daemon's, and it is stored. `exit`, with `session_failed` only: the
   * session's exit status (`TaskProgress.exit`, 1–`EXIT_STATUS_MAX`), so a reader
   * words how it ended without parsing the message. Display-only; a reader drops
   * one out of range and keeps the failure, and an older one ignores it.
   * `oomKill`, with `exit: SIGKILL_STATUS` only: `TaskProgress.oomKill`, read
   * the same way and dropped the same way.
   */
  readonly failure?: {
    readonly code: string;
    readonly message: string;
    readonly exit?: number;
    readonly oomKill?: boolean;
  };
  /** With `lost`: when the scheduler first saw the task's machine absent, ms. */
  readonly absentSince?: number;
  /**
   * When its reservation was made, ms, the leader's clock. Kept past `reserved`
   * only into `lost`, where its presence marks a spawn never confirmed — the one
   * `lost` that may return to `ready`, and only on its machine's ledger proof
   * (`SessionsResponse.ledgerSince`).
   */
  readonly reservedAt?: number;
  /**
   * With `cancelled`: its machine was unreachable at the cancel, so nothing was
   * despawned there — whatever session it had may still be running.
   */
  readonly leftRunning?: true;
  /**
   * Its primary PR: the newest `https:` PR URL its session reported that the leader has not read
   * closed, else the newest (`primaryPr`) — what `after: "opened"`, `awaiting-merge` and the PWA's
   * chip read. An older leader's record holds this alone, as the newest.
   */
  readonly prUrl?: string;
  /**
   * Every PR URL its session reported, oldest first, `prUrl` among them (`taskPrs` normalises a
   * record without it), bounded by `TASK_PRS_MAX` and `TASK_PRS_MAX_LENGTH`. Written only with two
   * or more, or with a `closed` flag: one unflagged says nothing `prUrl` does not. A session that folds a newer PR back into an older
   * one and closes it leaves the task on the older (DESIGN.md, "PR status"). Dropped, never fatal,
   * when malformed, and by an older leader's parser, so the task then stands on `prUrl`.
   */
  readonly prs?: readonly TaskPr[];
  /**
   * Remote Control's id for its session (`SessionEvent.remoteSession`), the
   * newest its machine reported: what the PWA links to claude.ai by. Display-only,
   * and dropped when the task goes back to `ready`, since a new session gets a new id.
   */
  readonly remoteSession?: string;
  /**
   * The leader's forge reading of `prUrl`. Dropped whenever `prUrl` changes
   * (`prBound`); display-only, except that `merged` settles the task
   * (`scheduler/src/done.ts`).
   */
  readonly pr?: PrStatus;
  /** Its branch, from its machine's `branch-state`. */
  readonly branch?: string;
  /**
   * Its branch's upstream held its tip. Per branch: a report naming another
   * branch clears it, and within one it never goes back. A `merged` verdict is
   * believed only of a branch seen pushed (`scheduler/src/done.ts`).
   */
  readonly pushed?: true;
  /**
   * A believed merge of a `until: "reported"` task, which settles nothing; it
   * releases `after: "merged"` dependents (`scheduler/src/deps.ts`).
   */
  readonly merged?: true;
  /** With `done`: which signal settled it (docs/scheduler.md, "Done detection"). */
  readonly doneBy?: DoneSignal;
  /** When it last entered `needs-input`, ms: the escalation clock, here so a new leader does not restart it. */
  readonly needsInputSince?: number;
  /** The needs-input escalation fired for this stay — once, never a kill. */
  readonly escalated?: true;
  /**
   * The initial needs-input alert fired for this stay (`needsInputAlertMs` in): once per stay,
   * on the record so a new leader does not repeat it. Cleared with `escalated`.
   */
  readonly inputAlerted?: true;
  /**
   * Why the current needs-input stay waits (`SessionEvent.reason`/`tool`), from its own machine's
   * latest event; cleared with `needsInputSince` (`inputClock`). Display-only: the PWA words it,
   * no reader acts on it. An older reader drops both.
   */
  readonly inputReason?: NeedsInputReason;
  readonly inputTool?: string;
  /**
   * The custodian's flag, written only by the leader from a `custodian-event` sealed by the machine the
   * task is placed on. Display-only. `stuck`/`look` and the daemon's `dirty`/`unpushed` all stay through
   * finishing (a session often outlives its task's `done`); the daemon's `unflag` (a new turn, a clean
   * close, a session gone) and a re-assignment remove it. Dropped, never fatal, when malformed, and by
   * an older reader's parser.
   */
  readonly flag?: TaskFlag;
  /**
   * Its session's idle release ("Session limit" in DESIGN.md): when the stay at its prompt began
   * and on which machine, written by the leader once the stay passes `idleReleaseAfterMs` and
   * dropped by the write that ends it, so a new leader seeds its clock from it instead of counting
   * the task until its next `idle`. Never from a frame. Kept on `running` only; dropped, never
   * fatal, when malformed (a lost one costs the release until the next `idle`), and by an older
   * leader's parser.
   */
  readonly idleRelease?: IdleRelease;
  /**
   * The credit-spill alert this dispatch earned, stamped by the leader after its spawn is
   * confirmed: the account's window and the reset (ms, 0 when unknown) it was alerted under.
   * A new leader seeds its de-dupe from these, so one window alerts once across terms.
   */
  readonly spillAlert?: SpillStamp;
  /**
   * The dedupe stamp of the last `pr-blocked` alert: the reason and head it was raised under. Dropped,
   * never fatal, when malformed (a lost one costs one repeated alert), and on finishing.
   */
  readonly prAlert?: PrAlertStamp;
  /**
   * The leader's per-window dedupe for the automatic quota trigger: written before the pass or alert,
   * so a new leader does not repeat either. Dropped, never fatal, when malformed (a lost one costs one
   * repeated alert), and on finishing.
   */
  readonly quotaExhausted?: QuotaExhaustedStamp;
  /**
   * Written by the leader before its drain pass so a new term does not repeat it; `refused` is the last
   * attempt's refusal, what clients show as stuck. Dropped, never fatal, when malformed, and on finishing.
   */
  readonly drained?: DrainedStamp;
  /**
   * The leader's write-ahead stamp of a series' next run, set by the write that finishes this run (`done` or
   * `failed`) and linked once the next run exists; prune keeps the run until then. Only on a finished task.
   */
  readonly repeatNext?: RepeatNext;
  /**
   * Why this task's series ended here (`RepeatEnd`): written in place of `repeatNext` by the finishing write, or by the
   * amend that cleared `repeat` (`cleared`, on a task still unfinished).
   */
  readonly repeatEnd?: RepeatEnd;
  /**
   * What its worktree started from (`TaskStack`), written by the leader with the `running` its spawn's `ok`
   * confirmed, only for a task with a stacking predecessor, and dropped on a return to `ready` (the next
   * dispatch reads it afresh). Display-only: no reader routes, settles or binds by it. Dropped, never fatal,
   * when malformed, and by an older reader's parser.
   */
  readonly stack?: TaskStack;
  /** The newest landed continuation of an `awaiting-merge` task's chain, the leader's pointer (`ContinuedBy`). */
  readonly continuedBy?: ContinuedBy;
  /**
   * When it entered `awaiting-merge`, ms, the leader's clock — what merge expiry
   * (`SchedulerConfig.mergeExpiryMs`) ages from. Kept once it leaves. Absent on a
   * record an older leader moved there, which ages from `createdAt` instead.
   */
  readonly endedAt?: number;
  /**
   * The task its work was passed to (`pass`): written only by the leader, and only after that
   * task's create. Carried on `running`, `needs-input` and `lost` (the old session is still to be
   * closed) and on `superseded`, which requires it; a reader drops it from any other state's record
   * with the record, since a merge, a `done` report or a cancel that won over the pass leaves none
   * (`advance` drops it).
   */
  readonly successor?: string;
}

/**
 * `merged`: its branch merged (`branch-state`). `session`: its session ended
 * with no PR to wait on. `manual`: `mark-done`, which always wins. `linear`
 * (M4, decided #18): its Linear issue went Done — a person closed it, so it
 * settles as `manual` does, open PR or not. An older leader reads a task done
 * by `linear` as malformed and holds it unreadable. `reported` (M4, #21): its
 * session said so, under `until: "reported"`; older leaders read it likewise.
 */
export const DONE_SIGNALS = ["merged", "session", "manual", "linear", "reported"] as const;

export type DoneSignal = (typeof DONE_SIGNALS)[number];

/**
 * A sealed body that names the version its own put produces (docs/scheduler.md,
 * "Version binding"): a reader rejects a record whose `version` is not the
 * relay's, so an authentic old blob put back by a token holder fails like a
 * forged one.
 */
export interface VersionBound {
  readonly version: number;
}

/**
 * Payload of a `task:<id>` record (`op: "task"`, sealed to SCHEDULER_ID, from
 * its sealer). A reader opens it with `openAtRest`, then keeps it only through
 * `bindTaskRecord`, which holds every rule but the crypto (each a
 * `RecordUnreadable` reason):
 * - its version is the relay's, and `task.id` the key's own id — without the
 *   second, a token holder could create a fresh key holding another task's
 *   version-1 blob and have it run twice;
 * - a version-1 record is `queued`, since a create is an app's enqueue and
 *   only the leader moves a task on — so no client can create one running;
 * - its `createdAt` is at most `REPLAY_WINDOW_MS` ahead of the reader's clock,
 *   or a far-future stamp would let a blob outlive the admit rule below.
 *
 * A leader also admits no `queued` task whose `createdAt` is more than
 * `STORE_TOMBSTONE_MS` old: past that its key's tombstone may be gone, and only
 * the age still refuses the blob put back. That one is the admission's, not the
 * reader's — the record still reads, to be failed `queue_expired` and pruned.
 */
export interface TaskRecord extends VersionBound {
  readonly task: Task;
}

/**
 * Why a stored record was not read: `unopenable`, it did not decrypt, its
 * `op` was not the slot's (`openAtRest`) or it was not sealed to SCHEDULER_ID
 * (`openTaskRecord`); `malformed`, its body failed the parser; `key_mismatch`
 * also covers a listing key outside `task:` or listed twice
 * (`openTaskListing`); `version_regressed` is the leader's alone, a record
 * at a version below the highest it has seen at that key — an authentic old
 * blob a relay put back; the rest are `bindTaskRecord`'s rules.
 * A reader skips and reports such a record and never deletes it on its own:
 * after a PSK rotation every record is `unopenable`, and deleting them would
 * wipe the queue. A person may (`discard`).
 */
export const RECORD_UNREADABLE_REASONS = [
  "unopenable",
  "malformed",
  "version_mismatch",
  "key_mismatch",
  "created_unqueued",
  "created_ahead",
  "version_regressed",
] as const;

export type RecordUnreadable = (typeof RECORD_UNREADABLE_REASONS)[number];

/** `PauseRequest.until`: until a `resume`, or until the account's quota next resets. */
export const PAUSE_UNTIL = ["resume", "reset"] as const;

export type PauseUntil = (typeof PAUSE_UNTIL)[number];

/** One hold on dispatch. Running sessions are never touched; only new dispatch waits. */
export interface PauseHold {
  /** `ExclaveInfo.accountId`; absent holds the whole queue. */
  readonly account?: string;
  readonly until: PauseUntil;
  /** Paused at, ms. */
  readonly at: number;
  /** With `until: "reset"`: when the hold lifts, ms — the account's next reset, resolved by the leader when it paused. */
  readonly resumeAt?: number;
}

/** Holds at most: one for the queue plus one per account. */
export const MAX_PAUSE_HOLDS = 32;

/** Payload of the `queue:pause` record (`op: "pause-state"`, sealed to SCHEDULER_ID by the leader; sealed and opened by `daemon/src/queue-store.ts`). */
export interface PauseRecord extends VersionBound {
  readonly holds: readonly PauseHold[];
}

/** The highest session limit `set-limits` takes: past the store's `MAX_TASKS` nothing could reach it. */
export const FLEET_LIMIT_MAX = MAX_TASKS;

/**
 * What a person set to bound the queue; each part absent means no limit. `fleet`: in-flight scheduler
 * tasks across every machine and account, 1 to `FLEET_LIMIT_MAX` (0 is a pause, and refused).
 */
export interface SchedulerLimits {
  readonly fleet?: number;
}

/**
 * Payload of `settings:scheduler` (`op: "scheduler-settings"`, sealed to SCHEDULER_ID by the leader; sealed
 * and opened by `daemon/src/queue-store.ts`). Absent until a limit is first set: no record is no limit.
 */
export interface SchedulerSettingsRecord extends VersionBound {
  readonly limits: SchedulerLimits;
}

/** An alias's length at most, in UTF-16 units: a name on a card. */
export const ACCOUNT_ALIAS_MAX_LENGTH = 64;

/**
 * Payload of an `account:<hmac>` record (`op: "account"`, sealed to `"app"` by
 * `sealAccountRecord`, read through `openAccountRecord`). A reader keeps it only when `accountId` hashes to its key,
 * so a writer without the PSK can file a record under no account's key.
 */
export interface AccountRecord extends VersionBound {
  /** `ExclaveInfo.accountId`. */
  readonly accountId: string;
  /** Null once cleared: `account:` refuses deletes (decided #8), so a clear is an overwrite. */
  readonly alias: string | null;
}

/** Origins a person may star, at most: the picker's top, not a catalogue. */
export const STARRED_REPOS_MAX = 16;

/**
 * Payload of `stars:repos` (`op: "starred-repos"`, sealed to `"app"` by `sealStarredReposRecord`, read
 * through `openStarredReposRecord`). `repos` are origins, the identity the Repository picker selects by,
 * distinct, at most `STARRED_REPOS_MAX`. Display order only: never routes, places or pins.
 */
export interface StarredReposRecord extends VersionBound {
  readonly repos: readonly string[];
}

/**
 * How far past now a quota stamp may sit. Readers take the newest observation
 * per account, so one far-future stamp would pin that account's quota until
 * the clock caught up: the daemon caps a cached `fetchedAtMs` at this, and a
 * fleet quota writer replaces a stored entry stamped past it.
 */
export const QUOTA_CLOCK_SKEW_MS = 60_000;

/**
 * Fleet quota record cadence: how often a daemon offers its newest readings,
 * and how often an app that reads the record re-reads it (no `store-changed`
 * reaches apps for `quota:`).
 */
export const FLEET_QUOTA_INTERVAL_MS = 5 * 60_000;

/** One account's quota observation without its exclave index — what a `QuotaObservation` is once it leaves its status. */
export type QuotaReading = Omit<QuotaObservation, "x">;

/** One account's newest observation in the fleet quota record. */
export interface FleetQuotaEntry {
  /** `ExclaveInfo.accountId`; at most one entry each. */
  readonly accountId: string;
  /** The deviceId whose status saw it, as `QuotaBasis.observer`. */
  readonly observer: string;
  readonly reading: QuotaReading;
}

/**
 * Accounts the fleet quota record holds at most. Accounts are shared across
 * machines, so this is distinct accounts, not machines times accounts. Sized to
 * the sealed bound: 32 entries at every field's bound (2-byte characters in
 * every free-text field, `FLEET_QUOTA_MAX_WINDOWS` windows each) seal to ~37 KB,
 * under `STORE_MAX_CT_LENGTH` (40 KiB); 64 would not.
 */
export const FLEET_QUOTA_MAX_ACCOUNTS = 32;

/**
 * Scoped windows (`QuotaReading.w`) one fleet entry holds at most, a model
 * display name each, at most `FLEET_QUOTA_WINDOW_MODEL_MAX_LENGTH` UTF-16 units.
 * Held in the fleet record's parse only: a `status` from an older daemon
 * carries `w` unbounded, as before.
 */
export const FLEET_QUOTA_MAX_WINDOWS = 4;
export const FLEET_QUOTA_WINDOW_MODEL_MAX_LENGTH = 32;

/**
 * Payload of the fleet quota record (`op: "quota"`, sealed to `"app"` by the
 * daemon that writes it; M4, Fleet quota record): each account's newest
 * observation, one record so the relay cannot tell which account is in use when.
 * A list, not a map keyed by account id, so no id can name a prototype key.
 */
export interface FleetQuotaRecord extends VersionBound {
  readonly accounts: readonly FleetQuotaEntry[];
}

/**
 * A Web Push subscription as `PushSubscription.toJSON()` gives it, minus
 * `expirationTime`. `endpoint` is `https:` on a `PUSH_SERVICE_HOSTS` host
 * (`pushEndpoint`, at most `PUSH_ENDPOINT_MAX_LENGTH`); `p256dh` (65 bytes) and `auth` (16) are base64url, the
 * RFC 8291 keys a payload is encrypted to.
 */
export interface WebPushSubscription {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

/** A settings-record entry: the subscription, its client-chosen `label` and the leader-stamped `addedAt` (ms, the term's clock). Both display-only and optional: an older leader's write drops them. */
export interface PushSubscriptionEntry extends WebPushSubscription {
  readonly label?: string;
  readonly addedAt?: number;
}

/**
 * The push services a leader may send to (decided #10): an allowlist rather than
 * any public https host, so a forged subscription cannot aim the leader at an
 * arbitrary URL. `*.` names any subdomain, never the bare host. A new browser
 * vendor is one entry. Removing one drops its subscriptions from the record at the
 * leader's next write (`parseSettingsRecord` skips them on read); it never makes
 * the record unreadable.
 */
export const PUSH_SERVICE_HOSTS = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
  "*.notify.windows.com",
] as const;

/**
 * A push endpoint's length at most. Real ones run a few hundred characters;
 * the cap is what keeps the settings record under the store's cap: 16
 * subscriptions at it, each with a `PUSH_LABEL_MAX_LENGTH` label and an `addedAt`, the
 * `DISK_ALERTS_MAX` disk alerts, `AUTH_ALERTS_MAX` auth alerts, `GITHUB_ALERTS_MAX` GitHub alerts, the VAPID pair and a `LINEAR_KEY_MAX_LENGTH` key at
 * their bounds, seal to ~40.6 KB of `STORE_MAX_CT_LENGTH` (40 KiB), measured by the
 * bound test in parse.test.ts. Little headroom is left: grow nothing here unchecked.
 */
export const PUSH_ENDPOINT_MAX_LENGTH = 1024;

/** A subscription's client-chosen browser · OS label, at most this many UTF-16 units; display-only. */
export const PUSH_LABEL_MAX_LENGTH = 64;

/** What a person sees for an entry with no label: its push service's browser family. Keyed by host entry, so a new host without a vendor is a type error. */
export const PUSH_SERVICE_VENDORS: Readonly<Record<(typeof PUSH_SERVICE_HOSTS)[number], string>> = {
  "fcm.googleapis.com": "Chrome/Android",
  "updates.push.services.mozilla.com": "Firefox",
  "web.push.apple.com": "Safari",
  "*.notify.windows.com": "Edge",
};

/** Subscriptions the settings record holds at most, one per endpoint: a person's browsers and devices. */
export const PUSH_MAX_SUBSCRIPTIONS = 16;

/** The VAPID keypair (RFC 8292), base64url: an uncompressed P-256 point (65 bytes) and its private scalar (32). */
export interface VapidKeys {
  readonly publicKey: string;
  readonly privateKey: string;
}

/** A Linear API key's length at most. */
export const LINEAR_KEY_MAX_LENGTH = 256;

/**
 * Payload of the settings record (`op: "settings"`, sealed to SCHEDULER_ID; M4).
 * The leader alone writes it (decided #9), from an
 * app's request sealed `from: "app"`; every PSK holder can open it. Never in
 * logs, `queue`, MCP or `status`. Each part absent until set.
 */
export interface SettingsRecord extends VersionBound {
  readonly vapid?: VapidKeys;
  readonly linearKey?: string;
  readonly subscriptions?: readonly PushSubscriptionEntry[];
  /** Machines whose full disk was alerted and has not recovered yet (`daemon/src/disk-alerts.ts`). */
  readonly diskAlerts?: readonly DiskAlerted[];
  /** Exclaves whose login alert was sent and has not cleared yet (`daemon/src/auth-alerts.ts`). */
  readonly authAlerts?: readonly AuthAlerted[];
  /**
   * The archivist's silence watch (`daemon/src/archivist-silence.ts`). Present once a registry held an
   * archivist entry, so a fleet that never had one is never alerted, whichever leader reads it.
   */
  readonly archivistSilence?: ArchivistSilence;
  /** GitHub budgets alerted in a reset window not yet over (`daemon/src/github-alerts.ts`). */
  readonly githubAlerts?: readonly GithubAlerted[];
}

/**
 * Budgets held in `SettingsRecord.githubAlerts` at most: two GitHub users' REST and GraphQL budgets. An entry
 * goes once its window resets, within the hour, so past the cap a budget alerts once a slot frees. Small
 * because the settings record has under 1 KB of headroom (`PUSH_ENDPOINT_MAX_LENGTH`).
 */
export const GITHUB_ALERTS_MAX = 4;

/** A GitHub user's budget alerted (`u`, the user id; `r`, which budget), the window's reset (unix s), and when (ms). */
export interface GithubAlerted {
  readonly u: number;
  readonly r: GithubResource;
  readonly reset: number;
  readonly at: number;
}

/**
 * Machines held in `SettingsRecord.diskAlerts` at most. The relay's registry holds 32 and a
 * step drops entries for machines gone from it, so this is headroom: a record over its parser's
 * bound reads malformed as a whole, which would switch push off.
 */
export const DISK_ALERTS_MAX = 32;

/**
 * Exclaves held in `SettingsRecord.authAlerts` at most. Held entries are never evicted
 * to make room (`authAlertStep`), so a machine beyond the cap alerts once a slot frees.
 * The bytes come from `DISK_ALERTS_MAX`, which went from 64 to 32.
 */
export const AUTH_ALERTS_MAX = 16;

/**
 * The `AuthAlerted.exclave` (and `auth` push alert `exclave`) an agent login's alert is held under, one per agent
 * (DESIGN.md, Scheduler, "Auth alerts"). A routing id, so an older leader's parser and the service worker still take
 * it, but with a `.`, which no exclave id can hold (`EXCLAVE_NAME`, `[a-z0-9-]`, and `default`): an older leader drops
 * the entry as an exclave gone from the registry and alerts nothing for the login.
 */
export const LOGIN_ALERT_KEYS = { codex: "login.codex" } as const satisfies Record<AgentLoginKind, string>;

/** An exclave (or an agent login, under its `LOGIN_ALERT_KEYS` key) alerted for its login, the state alerted, and when (ms). */
export interface AuthAlerted {
  readonly deviceId: string;
  readonly exclave: string;
  readonly state: "expired" | "expiring";
  readonly at: number;
}

/** A machine alerted for a nearly full disk, and when (ms). */
export interface DiskAlerted {
  readonly deviceId: string;
  readonly at: number;
}

/**
 * Whether the archivist's seat is connected, as the leader last wrote it. `since` is when the absence began
 * (its entry's relay `lastSeen`, else the leader's clock), so a new leader measures 24 h from the same
 * instant; `alerted` is an absence already pushed, held until the archivist connects again.
 */
export type ArchivistSilence =
  | { readonly state: "present" }
  | { readonly state: "absent" | "alerted"; readonly since: number };

/**
 * `Task.failure` codes the scheduler sets itself, beside a daemon's refusal.
 * `dispatch_unconfirmed`: its spawn's reply was lost and its machine, asked
 * later, could neither show the session nor prove it never started (an older
 * daemon, or a ledger pruned past the reservation), or its machine reported the
 * launch interrupted (it restarted or its spawn crashed mid-way). Terminal: re-dispatching
 * could start a twin. `dependency_failed`, `dependency_missing` and
 * `dependency_cycle`: an edge that can never release (`TaskDep`), set at
 * admission. `queue_expired`: `queued` past `STORE_TOMBSTONE_MS`, so it may be
 * a pruned task's blob put back (`TaskRecord`); failed rather than held, so
 * its dependents fail too and it can be pruned. `lost_expired`: `lost` past
 * `SchedulerConfig.lostExpiryMs` since its machine went away, while that machine
 * is disconnected. Failed so it
 * stops holding a slot and can be pruned. Its session may
 * still be running there. `merge_expired`: `awaiting-merge` past `mergeExpiryMs`
 * with no merge. Its `after: "merged"` dependents fail with it.
 * `session_failed`: its session exited nonzero (`TaskProgress.exit`) with no
 * PR and no merge seen, so its dependents fail rather than start on a branch
 * with nothing on it. `continue_expired`: a continuation (`TaskSpec.continues`)
 * still `ready` past `SchedulerConfig.continueExpiryMs` since `createdAt`. Its
 * machine never took it, so it never landed. `pin_expired`: a pinned task
 * (`pin.deviceId` or `pin.account`, no `continues`) still `ready` past
 * `SchedulerConfig.pinExpiryMs` since `createdAt`; it never ran.
 * `session_closed`: its machine reported its window gone with no exit status
 * and no close of its own (`TaskProgress.vanished`), with no PR and no merge
 * seen. Its dependents fail as for `session_failed`. `pass_abandoned`: a successor
 * (`TaskSpec.succeeds`) whose predecessor finished any way but `superseded` naming it
 * (cancelled, failed, done by its own report, or superseded to another task), or is gone
 * past `DEP_MISSING_GRACE_MS`: it would run beside, or without, work that moved on.
 * `repeat_limit`: a series' first run admitted while `REPEAT_LIMITS.liveSeries` series were live; it never runs and
 * its series ends `limit`.
 */
export const TASK_FAILURE_CODES = [
  "dispatch_unconfirmed",
  "dependency_failed",
  "dependency_missing",
  "dependency_cycle",
  "queue_expired",
  "lost_expired",
  "merge_expired",
  "session_failed",
  "continue_expired",
  "pin_expired",
  "session_closed",
  "pass_abandoned",
  "repeat_limit",
] as const;

export type TaskFailureCode = (typeof TASK_FAILURE_CODES)[number];

/**
 * `Task.failure` bounds, in UTF-16 units. A code is an identifier; a message a
 * line for a person, cut by the writer — a daemon's can carry a whole stderr —
 * and by a reader too, so an older leader's long one costs its tail, not the task.
 */
export const TASK_FAILURE_LIMITS = { code: 64, message: 512 } as const;

/**
 * How long a machine's launch ledger keeps a task: a week covers a laptop shut
 * for one, and past it the machine can no longer prove a spawn never landed or
 * report the task's merge. Shared because the scheduler's `mergeExpiryMs` is
 * derived from it — past it nothing waits on a signal that can still arrive.
 */
export const LAUNCH_LEDGER_MAX_AGE_MS = 7 * 24 * 3_600_000;

/**
 * `not_leader`: the daemon the relay routed the request to runs no term — it
 * was demoted in between, or the relay's record outlived its role.
 * `not_ready`: it leads, but its takeover has not finished; ask again shortly.
 */
export const SCHEDULER_ERROR_CODES = [
  "not_leader",
  "not_ready",
  "invalid_request",
  /** `cancel`, `mark-done`, `run-now`: the leader holds no task by that id. `discard`: no unreadable record by that id. */
  "task_not_found",
  /** `cancel`, `mark-done`, `run-now`: the task is `reserved`, its spawn in flight — refused rather than raced; ask again. */
  "dispatching",
  /** `cancel`, `mark-done`, `run-now`: the task is already `done`, `failed` or `cancelled`. */
  "finished",
  /** `run-now`: the task is not `ready` — waiting on admission or its deps, or already placed. */
  "not_waiting",
  /** `run-now`: something besides the session limit (an account's pause, an unreadable pause record or an older leader's queue pause, quota, a pin, …) keeps it from every machine. */
  "unplaceable",
  /** `cancel`, `mark-done` of a running task: its machine answered the despawn with a refusal; the task is unchanged. */
  "despawn_failed",
  /**
   * `cancel`, `mark-done`, `run-now`, `pause`, `resume`, `push-subscribe`, `push-unsubscribe`: the
   * record changed under the request (a lost store race); ask again. `discard`: the unreadable record is
   * at another version than the one asked for — re-read the queue first.
   */
  "conflict",
  /** `pause` with `until: "reset"`: no quota reading says when that account resets. */
  "reset_unknown",
  /** `push-subscribe` (M4): the settings record holds `PUSH_MAX_SUBSCRIPTIONS` already. */
  "subscriptions_full",
  /**
   * `push-subscribe`, `push-unsubscribe`: this term holds no usable settings record (another PSK, a newer
   * build's shape, a version below the floor), so push is off for it. Not a retry: the
   * term will not write over a record it cannot read.
   */
  "settings_unavailable",
  /** `pass`: the task waits, is `lost` or is `awaiting-merge`, or has no assignment: no live session to pass. */
  "not_running",
  /** `pass`: the task is `needs-input`: never moved while a person is asked. */
  "needs_input",
  /** `pass`: the task runs in place (`mode: "here"`), so it has no branch of its own to push. */
  "here",
  /** `pass`: the old task's machine is not connected. */
  "offline",
  /** `pass`: the leader or the old task's machine does not advertise `CAPABILITIES.successor`. */
  "successor_unsupported",
  /** `pass`: the old task's exclave reports no account id, so the successor cannot say whose it succeeds. */
  "account_unknown",
  /** `pass`: the task has a GitHub PR and the leader could not read its head. */
  "pr_unreadable",
  /** `pass`: the task's PR is already merged or closed: nothing to pass. */
  "pr_not_open",
  /** `pass`: the branch the worktree pushes to is not the PR's head, or the PR is from a fork. Nothing was pushed. */
  "branch_mismatch",
  /** `pass`: the worktree holds uncommitted or untracked changes; nothing was pushed. */
  "dirty_worktree",
  /** `pass`: the worktree is on no branch. */
  "detached_head",
  /** `pass`: the local or the remote branch is the repo's default branch. */
  "default_branch",
  /** `pass`: origin refused the push (not a fast-forward, or a protected ref); never forced. */
  "push_rejected",
  /** `pass`: git failed, timed out or refused the repo's config, or the machine did not answer (the push may still have landed). */
  "push_failed",
  /** `pass`: the old machine's launch ledger holds no worktree launch of the task. */
  "not_launched",
  /** `pass`: the successor's create was refused, or went unanswered and was not seen on a read-back. */
  "pass_failed",
  /** `pass`: an open PR of the task in another repo has no carried branch of that repo (a session's own pass). */
  "branch_missing",
  /** `pass`: two checkouts of a carried branch's clone on the task's machine match its PR's head. */
  "branch_ambiguous",
  /** `pass`: the task has more open PRs in other repos (or the session listed more branches) than `CARRIED_BRANCHES_MAX`. */
  "too_many_branches",
  /** `pass`: a carried branch's repo has no clone on the task's machine and exclave. */
  "repo_unknown",
  /** `amend`: the task was placed (`running`, `needs-input`, `lost`, `awaiting-merge`): its session has its prompt. */
  "placed",
  /** `amend`: the prompt is no longer the one the amendment was made against (`AmendRequest.basis`); re-read it. */
  "prompt_changed",
  /** `amend`: the amended prompt would pass its bound (`amendedPromptFits`); nothing was written. */
  "prompt_too_long",
  /** `amend`: the task is a successor, whose prompt the leader built; it takes `append` only. */
  "append_only",
  /** `amend`: the task's deps are no longer the list the amendment was made against (`AmendRequest.deps.basis`); re-read them. */
  "deps_changed",
  /** `amend`: the task is a successor: admission reads only its predecessor, so an edge on it would never be read. */
  "deps_successor",
  /** `amend`: an edge names the task itself. */
  "dep_self",
  /** `amend`: an edge names a task the leader does not hold (never created, or finished and pruned). */
  "dep_unknown",
  /** `amend`: an edge names a record the leader holds as unreadable, so it cannot check a loop through it. */
  "dep_unreadable",
  /** `amend`: an edge names a task that ended `failed` or `cancelled` (followed through `superseded`). */
  "dep_ended",
  /** `amend`: the amended edges would loop through tasks the leader holds. */
  "dep_cycle",
  ...TRANSPORT_ERROR_CODES,
] as const;

export type SchedulerErrorCode = (typeof SCHEDULER_ERROR_CODES)[number];

export interface SchedulerError {
  readonly ok: false;
  /**
   * A `SchedulerErrorCode` from a leader of this build; raw as read, as
   * `store-refused`'s is, so a code minted after a client was built still
   * reads as a refusal (`schedulerErrorText` words one it does not know).
   */
  readonly code: string;
  readonly message: string;
}

/** `queue` replies with at most this many tasks, unfinished first (a task waiting on a person leads), newest first within each: each carries a decision, which grows with the fleet. */
export const QUEUE_MAX_TASKS = 20;

/** A `queue` reply's prompts are cut to this many UTF-16 units — enough to name a task, not to re-read it. */
export const QUEUE_PROMPT_PREVIEW = 120;

/**
 * `op: "queue"` → the leader's most relevant tasks (unfinished first), each with its latest decision.
 * `tasks` asks for those ids only (at most `QUEUE_MAX_TASKS`) — what a
 * `queue-changed` named, or the one task a verdict follows. Older leaders
 * ignore the payload and answer their own listing, so a reader filters the reply again.
 */
export interface QueueRequest {
  readonly tasks?: readonly string[];
  /**
   * Narrows the reply to the tasks whose `remoteSession` is this id (`isRemoteSessionId`), finished ones included: a
   * lookup by claude.ai link (`find_session`, DESIGN.md, "Finding a session by its link"). With `tasks`, a task must
   * match both. Sent only to a verified leader advertising `CAPABILITIES.queueRemote`; an older leader ignores the key
   * and answers its capped list, which the client filters itself.
   */
  readonly remote?: string;
}

export interface QueueResponse {
  /** `spec.prompt` is cut to `QUEUE_PROMPT_PREVIEW`; absent on a finished task from a leader on this build once its sweep has run (an older leader still returns the preview); a ready task's `decision` is its latest, placed or not. */
  readonly tasks: readonly Task[];
  readonly at: number;
  /** What holds dispatch now (M3). Absent from M2's leaders, which have no pause. */
  readonly holds?: readonly PauseHold[];
  /**
   * Every `task:` record the leader cannot read, at most `MAX_TASKS`, whatever
   * `QueueRequest.tasks` asked for: what fills the store without ever running,
   * and what `discard` takes. Absent from older leaders, and when there are none.
   */
  readonly unreadable?: readonly UnreadableTaskRef[];
  /**
   * Every `running` task the leader holds no slot for because its session has
   * sat idle at its prompt past the grace (DESIGN.md, Scheduler, "Routing
   * caps"), whatever `QueueRequest.tasks` asked for: the leader's own clock,
   * which `Task.idleRelease` only seeds, so this is what an app reads it by.
   * Absent from older leaders, and when there are none.
   */
  readonly idle?: readonly IdleTaskRef[];
  /**
   * The session limit (`SchedulerLimits.fleet`): the in-flight cap the header's "8/8 running" divides by. Not a
   * ceiling on `running` — a task placed past it (`run-now`) overprovisions it. Absent when none is set (a
   * leader advertising `CAPABILITIES.limits` then runs unbounded) and from older leaders.
   */
  readonly globalMax?: number;
  /**
   * The leader cannot read `settings:scheduler`, so it places nothing (`cap_reached` at `max: 0`) until a
   * `set-limits` overwrites the record. `true` only.
   */
  readonly limitsUnreadable?: true;
  /**
   * Session passes (`session-pass`, fire-and-forget) this leader refused in the last ten minutes, whatever
   * `QueueRequest.tasks` asked for: what `pass_to_successor` reads to tell its session why no successor came.
   * Memory only, so a new term shows none. Absent from older leaders, and when there are none.
   */
  readonly passRefused?: readonly PassRefusalRef[];
}

/** A session's own pass the leader refused: the code, and the `SessionPass.at` it answers (the sender's clock). */
export interface PassRefusalRef {
  readonly taskId: string;
  /** A `SchedulerErrorCode`, raw as read, as `SchedulerError.code` is. */
  readonly code: string;
  readonly sentAt?: number;
}

/** A task released for sitting idle at its prompt, and since when it has (leader's clock, ms). */
export interface IdleTaskRef {
  readonly taskId: string;
  readonly since: number;
  /**
   * Its session's latest idle note (`SessionEvent.background`/`stopError`/`asks`). The leader's memory only: a new term
   * has none until the session's next `idle`. Display-only.
   */
  readonly background?: BackgroundWork;
  readonly stopError?: StopError;
  readonly asks?: true;
}

/** `Task.idleRelease`: when the stay at the prompt began (leader's clock, ms), and the machine whose `idle` began it. */
export interface IdleRelease {
  readonly since: number;
  readonly deviceId: string;
}

/** A `task:` record the leader holds as unreadable: its id, the relay's version, and why. */
export interface UnreadableTaskRef {
  readonly taskId: string;
  readonly version: number;
  /**
   * A `RecordUnreadable` from a leader of this build; raw as read, as
   * `SchedulerError.code` is, so a reason minted later still lists the record.
   */
  readonly reason: string;
}

/**
 * `op: "discard"`: delete one record the leader holds as unreadable, at the
 * version a `queue` reply listed it under — never a readable task, and never
 * one that changed since. The person's remedy for junk and for records sealed
 * under an old PSK, which no reader deletes on its own (`RECORD_UNREADABLE_REASONS`).
 */
export interface DiscardRequest {
  readonly taskId: string;
  readonly version: number;
}

/** `discard` → the record's id, deleted. */
export interface DiscardResponse {
  readonly taskId: string;
}

/** `op: "cancel"`, `op: "mark-done"`, `op: "run-now"` and `op: "pass"`: the task, by id. */
export interface TaskRef {
  readonly taskId: string;
}

/** `cancel`, `mark-done`, `run-now` and `amend` → the task as it now stands. */
export interface TaskResponse {
  readonly task: Task;
}

export const AMEND_MODES = ["append", "replace"] as const;

export type AmendMode = (typeof AMEND_MODES)[number];

/**
 * `amend` (DESIGN.md, Scheduler, "Amending a waiting task"): changes a task that has not been
 * placed (`queued`, `blocked`, `ready`) in place, so its id and every dependent's `after` stay.
 * `prompt` in `append` mode adds its text after a blank line; `replace` makes it the prompt (`""`
 * drops it). `basis` is `promptBasis` of the prompt the amendment was made against, required beside
 * `prompt`: a prompt changed since is `prompt_changed`, so neither a second editor nor a replayed
 * append lands twice. `title`, `model` and `effort` set the field, or drop it at `null` (the
 * default). At least one field; each held to `TASK_REQUEST_LIMITS`, the amended prompt to
 * `amendedPromptFits`.
 */
export interface AmendRequest {
  readonly taskId: string;
  readonly prompt?: { readonly mode: AmendMode; readonly text: string };
  readonly basis?: string;
  readonly title?: string | null;
  readonly model?: string | null;
  readonly effort?: string | null;
  /** Set or move the not-before time; `null` clears it; needs no `basis`. */
  readonly notBefore?: number | null;
  /**
   * The task's complete new deps, in order (`[]` clears every edge), and `depsBasis` of the list it was made against:
   * a list changed since is `deps_changed`. Held to a create's rules (`parseDep`, at most `TASK_SPEC_LIMITS.deps`).
   * Sent only to a verified leader advertising `CAPABILITIES.amendDeps`; an older one refuses the unknown key
   * (`parseAmendRequest` is strict). DESIGN.md, Scheduler, "Amending a waiting task".
   */
  readonly deps?: { readonly list: readonly TaskDep[]; readonly basis: string };
  /**
   * The owner's labels: bare `owner.*` suffixes, `""` clears a key (`writeTags`). Alone it is taken in any task state,
   * finished included; beside another field it meets that field's state rules. Sent only by the PWA, to a verified leader advertising
   * `CAPABILITIES.taskTags`; `parseAmendDraft` refuses it, so the broker, MCP and the CLI never carry it.
   */
  readonly ownerTags?: Readonly<Record<string, string>>;
  /**
   * A new schedule, or `null` to stop repeating after the current run. Alone it is taken in any unfinished state, as
   * `ownerTags` is; beside another field it meets that field's state rules. Sent only to a verified leader advertising
   * `CAPABILITIES.repeat`, and only from the surfaces `REPEAT_SURFACES` names.
   */
  readonly repeat?: Repeat | null;
}

/**
 * `pass` → the old task as it now stands (`superseded`, or still running with `successor` set when
 * its close is yet to land), the successor's id, and the successor as the leader holds it: null
 * when it cannot be read (an already-passed answer after the successor was pruned).
 */
export interface PassResponse {
  readonly task: Task;
  readonly successorId: string;
  readonly successor: Task | null;
}

/**
 * `op: "pause"`. `reset` needs an `account` — it is that account's reset; with
 * no `account` the hold is on the whole queue, and lasts until `resume`.
 */
export interface PauseRequest {
  readonly until: PauseUntil;
  readonly account?: string;
}

/** `op: "resume"`: lifts the hold on `account`, or the whole-queue hold when absent. */
export interface ResumeRequest {
  readonly account?: string;
}

/** `pause` and `resume` → every hold after the change. */
export interface PauseResponse {
  readonly holds: readonly PauseHold[];
}

/**
 * `op: "set-limits"`, only to a leader advertising `CAPABILITIES.limits`. States every limit, not a change:
 * `fleet` null lifts it. Running sessions are never touched; a limit below what runs places nothing new
 * until the count falls under it.
 */
export interface SetLimitsRequest {
  readonly fleet: number | null;
}

/** `set-limits` → the limits after the change. */
export interface SetLimitsResponse {
  readonly limits: SchedulerLimits;
}

/**
 * `op: "queue-changed"`, the scheduler → `APP_ID`, fire-and-forget, on every
 * change an app would show: apps re-fetch `queue` instead of polling. Sent on
 * the term's leg as `from: SCHEDULER_ID`, so a demoted leader's is fenced.
 */
export interface QueueChanged {
  readonly at: number;
  /**
   * The tasks that changed, at most `QUEUE_MAX_TASKS`, so an app re-fetches
   * those (`QueueRequest.tasks`) rather than the queue. Absent: more changed,
   * or a holds change — re-fetch it whole.
   */
  readonly tasks?: readonly string[];
}

/**
 * `op: "route-preview"`'s request: a `TaskRequest`, and `attachments` when the task
 * will carry some — a flag, never the manifest, so the preview applies
 * `attachments_unsupported`. An older leader ignores it.
 */
export interface RoutePreviewRequest extends TaskRequest {
  readonly attachments?: true;
  /** As `TaskSpec.requires`; an older leader's parser drops it, so its preview ignores traits. */
  readonly requires?: readonly string[];
}

/** `op: "route-preview"` (a `RoutePreviewRequest`) → what routing would decide now, reserving nothing. */
export interface RoutePreviewResponse {
  readonly decision: Decision;
}

/**
 * `op: "push-subscribe"` (M4), app → leader, sealed
 * `from: "app"`: add this browser's subscription to the settings record. The
 * leader parses it with `parsePushSubscribeRequest`, which holds the endpoint
 * to `PUSH_SERVICE_HOSTS`; refusals are `invalid_request` (also what a leader
 * that predates the op answers), `subscriptions_full`, `conflict`, `not_ready`,
 * `settings_unavailable` and `internal_error` (a write the store refused).
 * `label` is optional; a bad one is `invalid_request`.
 */
export const PUSH_SUBSCRIBE_OP = "push-subscribe";

export interface PushSubscribeRequest extends WebPushSubscription {
  /** Browser · OS, at most `PUSH_LABEL_MAX_LENGTH`, trimmed and non-empty; display-only. An older leader drops it. */
  readonly label?: string;
}

/**
 * Why an automatic pass did not run: the old worktree is dirty, its branch does not match its PR, or the
 * pass is refused for a reason that waiting does not clear (a default branch, a closed PR, ...).
 */
export const QUOTA_ALERT_REASONS = ["dirty", "branch", "refused"] as const;

export type QuotaAlertReason = (typeof QUOTA_ALERT_REASONS)[number];

/**
 * What a push carries (RFC 8291-encrypted to the browser, but minimal anyway): ids and
 * state, never a prompt, title, account id or name. `v` versions it so a service worker
 * that predates a kind shows a generic notification instead of misreading one.
 */
export type PushAlert =
  | {
      readonly v: 1;
      readonly kind: "spill";
      readonly at: number;
      readonly taskId: string;
      readonly window: string;
      readonly projectedPct: number;
      /** `Candidate.spill`'s: absent, the alert is a forecast, which a worker that predates the field still words as spending. */
      readonly spending?: true;
    }
  | {
      readonly v: 1;
      readonly kind: "quota-exhausted";
      readonly at: number;
      readonly taskId: string;
      readonly window: string;
      readonly reason?: QuotaAlertReason;
    }
  | { readonly v: 1; readonly kind: "pass-refused"; readonly at: number; readonly taskId: string }
  | {
      readonly v: 1;
      readonly kind: "needs-input";
      readonly at: number;
      readonly taskId: string;
      readonly since: number;
      readonly escalated: boolean;
      /** The session waits on an AskUserQuestion: alerted at once. A worker that predates it words it as any wait. */
      readonly question?: true;
    }
  | {
      readonly v: 1;
      readonly kind: "disk";
      readonly at: number;
      readonly deviceId: string;
      readonly diskPct?: number;
      readonly freeMib?: number;
    }
  | {
      readonly v: 1;
      readonly kind: "pr-blocked";
      readonly at: number;
      readonly taskId: string;
      readonly reason: PrBlockedReason;
    }
  | {
      readonly v: 1;
      readonly kind: "auth";
      readonly at: number;
      readonly deviceId: string;
      readonly exclave: string;
      readonly state: "expired" | "expiring";
    }
  | {
      readonly v: 1;
      readonly kind: "archivist";
      readonly at: number;
      /** When the archivist's absence began (ms). No id: a fleet has one seat. */
      readonly since: number;
    }
  | {
      readonly v: 1;
      readonly kind: "flag";
      readonly at: number;
      readonly taskId: string;
      readonly reason: FlagReason;
    }
  | { readonly v: 1; readonly kind: "custodian-failing"; readonly at: number; readonly deviceId: string }
  | {
      readonly v: 1;
      readonly kind: "github";
      readonly at: number;
      /** Which budget; no GitHub user id, no machine id: one fleet's budget, the same on every machine. */
      readonly resource: GithubResource;
      /** The window's reset, unix seconds. */
      readonly reset: number;
    };

/** A push payload's plaintext at most, in bytes: well under the 4096-byte record a push service must accept. */
export const PUSH_ALERT_MAX_BYTES = 1024;

/** `push-subscribe` → the endpoint now subscribed; subscribing one already held is not a refusal. */
export interface PushSubscribeResponse {
  readonly endpoint: string;
}

export type PushSubscribeReply = PushSubscribeResponse | SchedulerError;

/**
 * `op: "push-unsubscribe"` (M4), app → leader, sealed `from: "app"`: drop this
 * endpoint from the settings record, freeing its slot. The leader parses it with
 * `parsePushUnsubscribeRequest`, which holds the endpoint to `pushEndpoint` as
 * push-subscribe's does; refusals are `invalid_request` (also what a leader that
 * predates the op answers), `conflict`, `not_ready`, `settings_unavailable` and
 * `internal_error` (a write the store refused).
 */
export const PUSH_UNSUBSCRIBE_OP = "push-unsubscribe";

export interface PushUnsubscribeRequest {
  readonly endpoint: string;
}

/** `push-unsubscribe` → the endpoint, no longer held; one the record never held answers the same. */
export interface PushUnsubscribeResponse {
  readonly endpoint: string;
}

export type PushUnsubscribeReply = PushUnsubscribeResponse | SchedulerError;

export type QueueReply = QueueResponse | SchedulerError;
export type RoutePreviewReply = RoutePreviewResponse | SchedulerError;
export type TaskReply = TaskResponse | SchedulerError;
export type PassReply = PassResponse | SchedulerError;
export type PauseReply = PauseResponse | SchedulerError;
export type SetLimitsReply = SetLimitsResponse | SchedulerError;
export type DiscardReply = DiscardResponse | SchedulerError;
