import type { AgentLogin, SessionEntry, SessionLive } from "@seance/shared";
import type { ProcessView, SessionTagsSource } from "./conversations.ts";
import { exclaveOf, type ExclaveScan } from "./exclaves.ts";

/** The account a session runs under, from its path and its `agent.kind` (docs/session-view.md D6); null when unknown. */
export type SessionAccountOf = (path: string, agent: string | undefined) => string | null;

/**
 * `SessionAccountOf` over this machine's own state: a Codex session's account is the machine's Codex login's; a Claude
 * session's the login of the exclave its path lies in, by `exclaveOf`, the rule spawns and the clone scan use. By
 * folder, so a hand-started `claude` that set its own `CLAUDE_CONFIG_DIR` is mislabelled, and the card says so. An
 * agent not yet known (no `agent.kind`: a Codex pane of ours before its first event, or no conversation table) has
 * none: the folder rule would give a Codex pane a Claude account. A hook-less `claude` still has its kind, from its
 * adoption by `sessions/<pid>.json` (`conversations.ts`).
 */
export function sessionAccountOf(scan: () => ExclaveScan, codex: () => AgentLogin | null): SessionAccountOf {
  return (path, agent) => {
    if (agent === "codex") return codex()?.accountId ?? null;
    if (agent !== "claude") return null;
    const { exclaves, info } = scan();
    const id = exclaveOf(path, exclaves);
    return info[exclaves.findIndex((exclave) => exclave.id === id)]?.accountId ?? null;
  };
}

/**
 * An app's view of a session list (docs/work.md, "Wire"): each entry joined with its pane's session tags and its newest
 * live `claude`'s state from the conversation table, as held now (the caller sweeps first, or not), and with the
 * account it runs under (`accountOf`, docs/session-view.md D6). The one join both the `sessions` reply (`handlers.ts`)
 * and the status's session generation (which sweeps first too) read, so `sg` moves when the reply's view does.
 * Never for a scheduler-sealed reply, and MCP strips `live` (WS6), `plan` and `accountId`.
 */
export function appSessionView(
  source: Omit<SessionTagsSource, "sweep"> | undefined,
  sessions: readonly SessionEntry[],
  accountOf?: SessionAccountOf,
): readonly SessionEntry[] {
  return sessions.map((entry) => {
    const tags = source === undefined || entry.id === undefined ? undefined : source.tagsFor(entry.id);
    const view = source === undefined || entry.id === undefined ? null : source.process(entry.id);
    const live = view === null ? undefined : liveOf(view);
    // Counts only (docs/session-view.md D1): the plan's text is the owner's `session-digest` op's alone.
    const plan = view?.plan ?? undefined;
    const accountId = accountOf?.(entry.path, tags?.["agent.kind"]?.value) ?? null;
    if (tags === undefined && live === undefined && plan === undefined && accountId === null) return entry;
    return {
      ...entry,
      ...(tags === undefined ? {} : { tags }),
      ...(live === undefined ? {} : { live }),
      ...(plan === undefined ? {} : { plan }),
      ...(accountId === null ? {} : { accountId }),
    };
  });
}

/** A process's state as `SessionEntry.live`; undefined when none is retained (no frame with a state yet). */
export function liveOf(view: ProcessView): SessionLive | undefined {
  // `ended` is never retained (the table drops the process), but the type allows it.
  if (view.state === null || view.state === "ended") return undefined;
  return {
    state: view.state,
    since: view.since,
    ...(view.state === "idle" && view.turnEnded ? { turnEnded: true } : {}),
    ...(view.state === "idle" && view.turnEnded && view.asks ? { asks: true } : {}),
    ...(view.state === "needs-input" && view.reason !== null ? { reason: view.reason } : {}),
  };
}

export interface SessionGeneration {
  /** The generation after seeing `sessions` (the raw list): bumped when the app's view of it differs from the last. */
  readonly observe: (sessions: readonly SessionEntry[]) => Promise<number>;
}

/**
 * `MachineStatus.sg`. Memory only: the fingerprint is a hash of the app's view, and the text it hashes is dropped at
 * once. No clock in it moves without a change a reply would show (`live.since` and a tag's `at` restamp only when the
 * value changes), and one that returns to its old value within a beat (idle, busy, idle) still moves them. Tags are
 * hashed by key, so an adapter's replay reordering the table's map is no change. The status tick is its one caller, so
 * it bumps at most once per tick; `prepare` (the table's sweep, as a reply runs it) runs first, display-only, a
 * failure shown as the table already held. `seed` is the boot time in unix ms, so a restarted daemon starts above any
 * number its predecessor reached unless the clock went back or it bumped over 1000 a second. Clients compare it for
 * inequality only.
 */
export function createSessionGeneration(opts: {
  readonly seed: number;
  readonly view: (sessions: readonly SessionEntry[]) => readonly SessionEntry[];
  readonly prepare?: () => Promise<void>;
}): SessionGeneration {
  let generation = opts.seed;
  let last: bigint | number | null = null;
  return {
    observe: async (sessions) => {
      await opts.prepare?.().catch(() => {});
      const print = Bun.hash(JSON.stringify(opts.view(sessions).map(shown)));
      if (last !== null && print !== last) generation += 1;
      last = print;
      return generation;
    },
  };
}

/** What a reader would act on, in an order the table's insertion order cannot change. */
function shown(entry: SessionEntry): unknown {
  const { tags, live, ...rest } = entry;
  return {
    ...rest,
    ...(tags === undefined
      ? {}
      : {
          tags: Object.entries(tags)
            .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, tag]) => [key, tag.value, tag.scope, tag.verified === true, tag.at]),
        }),
    ...(live === undefined
      ? {}
      : { live: [live.state, live.since, live.turnEnded === true, live.asks === true, live.reason ?? null] }),
  };
}
