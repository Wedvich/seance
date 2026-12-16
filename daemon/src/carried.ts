import { dirname } from "node:path";
import { isOriginKey, type PushBranchErrorCode, type RepoEntry } from "@seance/shared";
import type { CarriedSite } from "./push-branch.ts";
import { originQuery } from "./scan.ts";

/**
 * A carried branch as asked (DESIGN.md, "Carried branches"): `repo` a scan-set name or an origin, and either the local
 * `branch` a session listed or the PR head (`expect`) the leader read. Never a path.
 */
export interface CarriedWant {
  readonly repo: string;
  readonly branch?: string;
  readonly expect?: string;
}

export type CarriedResolution =
  | { readonly ok: true; readonly sites: readonly CarriedSite[] }
  | { readonly ok: false; readonly code: PushBranchErrorCode; readonly repo?: string };

/**
 * Each want's clone in this daemon's own scan set: on the task's exclave, never the task's own clone, holding an
 * origin a push can reach (a `host/path` key). A name is taken as given; an origin that several clones share is the one
 * beside the task's clone (the sibling layout a hub session reaches through `..`), else ambiguous. Two wants of one
 * repo, or an unknown one, refuse the whole pass.
 */
export function resolveCarried(
  repos: readonly RepoEntry[],
  own: RepoEntry,
  wants: readonly CarriedWant[],
): CarriedResolution {
  const candidates = repos.filter(
    // Another clone of the task's own origin is its own repo, never a carried one (`TaskSpec.carried` refuses it).
    (r) =>
      r.exclave === own.exclave &&
      r.path !== own.path &&
      r.origin !== undefined &&
      r.origin !== own.origin &&
      isOriginKey(r.origin),
  );
  const sites: CarriedSite[] = [];
  for (const want of wants) {
    const byName = candidates.filter((r) => r.name === want.repo);
    const keys = originQuery(want.repo);
    const byOrigin = candidates.filter((r) => r.origin !== undefined && keys.includes(r.origin));
    const matches = byName.length > 0 ? byName : byOrigin;
    const beside = matches.filter((r) => dirname(r.path) === dirname(own.path));
    const chosen = matches.length === 1 ? matches : beside;
    const entry = chosen[0];
    if (chosen.length > 1) return { ok: false, code: "branch_ambiguous" };
    if (entry === undefined || entry.origin === undefined) {
      return matches.length > 1 ? { ok: false, code: "branch_ambiguous" } : { ok: false, code: "repo_unknown" };
    }
    const origin = entry.origin;
    if (sites.some((s) => s.repo === origin)) return { ok: false, code: "invalid_request", repo: origin };
    sites.push({
      repo: origin,
      clone: entry.path,
      ...(want.branch === undefined ? {} : { branch: want.branch }),
      ...(want.expect === undefined ? {} : { expect: want.expect }),
    });
  }
  return { ok: true, sites };
}
