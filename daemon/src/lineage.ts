import { createHash, randomBytes } from "node:crypto";

/**
 * The variable every spawn sets in its pane's environment (`spawn.ts`), naming that session for every process it starts
 * (`leftovers.ts`). Its own module, free of daemon imports, so `exec.ts` can keep it out of the daemon's children.
 */
export const LINEAGE_ENV = "SEANCE_LINEAGE";

/** `<scope>.<nonce>`: 8 hex of scope, 12 base64url of nonce. Anything else in the variable is no lineage of ours. */
const LINEAGE_VALUE = /^[0-9a-f]{8}\.[A-Za-z0-9_-]{12}$/u;

/**
 * The tmux server this daemon addresses, as a lineage prefix. Liveness is judged from that server's panes, so a
 * process of another server's session (a test's private socket, a second daemon on its own socket) has another scope
 * and is never this daemon's to judge.
 */
export function lineageScope(): string {
  const socket = process.env["SEANCE_TMUX_SOCKET"] || "default";
  return createHash("sha256")
    .update(`${process.getuid?.() ?? -1}\0${socket}`)
    .digest("hex")
    .slice(0, 8);
}

/** A fresh lineage for one spawn's pane. */
export function newLineage(): string {
  return `${lineageScope()}.${randomBytes(9).toString("base64url")}`;
}

export function isLineage(value: string): boolean {
  return LINEAGE_VALUE.test(value);
}

// What a sweep ended, here rather than in leftovers.ts so audit.ts's line formats load no tmux or process-table code
// (the archivist's admin closure walks audit.ts's type imports too: .claude/rules/archivist.md).
export type LeftoverReason = "lineage" | "tree" | "worktree-removed" | "worktree-gone";

export interface Ended {
  /** Processes signalled. */
  readonly count: number;
  /** Of those, how many outlived SIGTERM and were sent SIGKILL. */
  readonly killed: number;
  readonly reasons: Readonly<Partial<Record<LeftoverReason, number>>>;
}
