/**
 * Why reap kept a worktree, and the refusals counted per reason for the custodian's `sessions` (C23). A leaf module:
 * the custodian frame and CLI load it, so it imports nothing that logs (`message-layering.test.ts`).
 */

export const REAP_REFUSAL_WHYS = ["dirty", "unpushed", "unevaluated", "locked"] as const;

export type ReapRefusalWhy = (typeof REAP_REFUSAL_WHYS)[number];

/**
 * Counts, not rows: the rows grow with every kept worktree, and a reply past Claude Code's ~30 KB persist threshold
 * lands in a file the round cannot read.
 */
export interface ReapRefusalCounts {
  readonly at: number;
  readonly total: number;
  readonly byWhy: Readonly<Record<ReapRefusalWhy, number>>;
}

export function countReapRefusals(
  refusals: { readonly at: number; readonly worktrees: readonly { readonly why: ReapRefusalWhy }[] } | null,
): ReapRefusalCounts | null {
  if (refusals === null) return null;
  const byWhy: Record<ReapRefusalWhy, number> = { dirty: 0, unpushed: 0, unevaluated: 0, locked: 0 };
  for (const { why } of refusals.worktrees) byWhy[why] += 1;
  return { at: refusals.at, total: refusals.worktrees.length, byWhy };
}
