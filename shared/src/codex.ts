import { autonomyOf } from "./autonomy.ts";
import { CODEX_MODEL_EFFORTS, DEFAULT_CODEX_MODEL, isCodexFamily, type TaskSpec } from "./types.ts";

/** The version of a catalog model belonging to a Séance Codex family, if any. */
export function codexFamilyVersion(model: string, family: string): string | undefined {
  if (!isCodexFamily(family)) return undefined;
  const match = /^gpt-([0-9]+(?:\.[0-9]+)*)-([a-z]+)$/u.exec(model);
  return match?.[2] === family ? match[1] : undefined;
}

/**
 * What every reader of a Codex task or login holds it to (DESIGN.md, Scheduler, "Codex tasks"; Daemon, "Codex login"):
 * here, in `shared/`, because the daemon's probe and `seance codex`, the leader's routing and the clients' `specError`
 * must agree on them.
 */

/** The version the spikes ran (docs/codex.md, S1–S9): 0.166.0's `account/read` has no `userId`. */
export const CODEX_MIN_VERSION = "0.170.0";

const VERSION_PATTERN = /\b(\d{1,6})\.(\d{1,6})\.(\d{1,6})(-[0-9A-Za-z.-]{1,32})?\b/u;

/** `codex --version`'s `codex-cli 0.170.0` → `0.170.0`; null for anything without a version in it. */
export function parseCodexVersion(stdout: string): string | null {
  const match = VERSION_PATTERN.exec(stdout);
  return match === null ? null : match[0];
}

/** Semver order on the numeric triple; a prerelease of the floor itself is below it, and so is no version at all. */
export function versionAtLeast(version: string, floor: string = CODEX_MIN_VERSION): boolean {
  const a = VERSION_PATTERN.exec(version);
  const b = VERSION_PATTERN.exec(floor);
  if (a === null || b === null) return false;
  for (const i of [1, 2, 3]) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff !== 0) return diff > 0;
  }
  return a[4] === undefined || b[4] !== undefined;
}

/**
 * The version `CODEX_MODEL_EFFORTS` was read from (docs/codex.md, "Effort max"): 0.170.0 named no `max`, 0.171.0 named it on
 * "most models", unrecorded which, and the server takes an effort its model lacks without a word. A Codex task at `max`
 * is placed only on a login at or above it (`login_outdated` otherwise).
 */
export const CODEX_MAX_VERSION = "0.172.0";

/**
 * The version Codex's plan mode was spiked on (docs/codex.md, "Plan mode"): `turn/start`'s `collaborationMode`, an
 * experimental field. A Codex task at `steer` is placed only on a login at or above it (`login_outdated` otherwise).
 */
export const CODEX_STEER_VERSION = "0.172.0";

/** The lowest Codex version a task's login may run: the floor of each thing it asks for that an older one lacks. */
export function codexVersionFloor(spec: Pick<TaskSpec, "agent" | "effort" | "plan" | "autonomy">): string {
  if (codexNeedsMaxLeader(spec)) return CODEX_MAX_VERSION;
  if (codexNeedsSteerLeader(spec)) return CODEX_STEER_VERSION;
  return CODEX_MIN_VERSION;
}

/** The models of `CODEX_MODEL_EFFORTS` whose `model/list` names `max`. */
export const CODEX_MAX_MODELS: readonly string[] = Object.entries(CODEX_MODEL_EFFORTS).flatMap(([model, efforts]) =>
  efforts.some((effort) => effort === "max") ? [model] : [],
);

/** Whether the Codex model a task runs (`DEFAULT_CODEX_MODEL` when it names none) takes effort `max`. */
function codexModelTakesMax(model: string | undefined): boolean {
  return CODEX_MAX_MODELS.includes(model ?? DEFAULT_CODEX_MODEL);
}

/**
 * What V1 refuses beside `agent: "codex"` (docs/codex.md, "The task"), named for a client's refusal: effort `max` on a
 * model whose `model/list` does not name it (`CODEX_MODEL_EFFORTS`; one not in it counts as not naming it, since the
 * server takes any effort without a word, and `max` is never mapped to `xhigh`). `max` on a model that names it runs
 * since its gate, `CAPABILITIES.codexMax` (`codexNeedsMaxLeader`); `steer` since `CAPABILITIES.codexSteer`
 * (`codexNeedsSteerLeader`). `checkpoint` runs since build order item 9 lifted D6; a client
 * still writes it only to a leader advertising `CAPABILITIES.codexCheckpoint` (`codexNeedsCheckpointLeader`).
 * `continues` passes (item 10), its gate `CAPABILITIES.codexContinue`; `succeeds` passes (item 11), its gate
 * `CAPABILITIES.codexPass`; `attachments` pass (item 13), their gate `CAPABILITIES.codexAttachments`; each the
 * leader's and the target's, never this one. Null for a Claude task or a Codex one V1 runs. `specError` refuses on it
 * before a write; routing rejects every candidate of a record that carries one anyway (`agent_unsupported`), so it
 * stays readable and is placed nowhere until a build that supports it.
 */
export function codexSpecRefusal(spec: Pick<TaskSpec, "agent" | "model" | "effort">): string | null {
  if (spec.agent === undefined) return null;
  if (spec.effort === "max" && !codexModelTakesMax(spec.model)) return "effort max";
  return null;
}

/**
 * Whether a Codex spec is placed only by a leader advertising `CAPABILITIES.codexMax`: one before it refuses `max`
 * beside `agent` and places the record nowhere.
 */
export function codexNeedsMaxLeader(spec: Pick<TaskSpec, "agent" | "effort">): boolean {
  return spec.agent !== undefined && spec.effort === "max";
}

/**
 * Whether a Codex spec is placed only by a leader advertising `CAPABILITIES.codexSteer`: one before it refuses `steer`
 * beside `agent` and places the record nowhere. `plan: true` alone reads `steer`.
 */
export function codexNeedsSteerLeader(spec: Pick<TaskSpec, "agent" | "plan" | "autonomy">): boolean {
  return spec.agent !== undefined && autonomyOf(spec) === "steer";
}

/**
 * Whether a Codex spec is placed only by a leader advertising `CAPABILITIES.codexCheckpoint`: an item 8 leader places
 * a Codex task at any level but `auto` nowhere. Every client defaults to `checkpoint`, so an absent level counts.
 */
export function codexNeedsCheckpointLeader(spec: Pick<TaskSpec, "agent" | "plan" | "autonomy">): boolean {
  return spec.agent !== undefined && autonomyOf(spec) === "checkpoint";
}

/** `codexSpecRefusal`'s clause as the line a client refuses with: each says what to send instead. */
export function codexRefusalText(refusal: string): string {
  if (refusal === "effort max") {
    return `a Codex task runs at effort max only on ${CODEX_MAX_MODELS.join(", ")}; pick one of those, or effort xhigh`;
  }
  return `a Codex task can't run with ${refusal} yet`;
}

/**
 * `codexSpecRefusal`'s clause an amendment of `spec` would bring in, or null. Of the fields an amend changes only
 * `effort` and `model` meet a refusal (`max` on a model that does not name it), so such an amend is refused before a
 * write: by `sendAmend` on the spec it reads, and by the leader's `amendSpec` on the one it holds, as a create would
 * be, instead of being placed nowhere.
 */
export function codexAmendRefusal(
  spec: Pick<TaskSpec, "agent" | "model" | "effort">,
  amend: { readonly effort?: string | null; readonly model?: string | null },
): string | null {
  if (amend.effort === undefined && amend.model === undefined) return null;
  const effort = amend.effort === undefined ? spec.effort : (amend.effort ?? undefined);
  const model = amend.model === undefined ? spec.model : (amend.model ?? undefined);
  return spec.agent === undefined || effort !== "max" || codexModelTakesMax(model) ? null : "effort max";
}
