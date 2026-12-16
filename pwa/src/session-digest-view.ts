import type { Plan, PlanStep, PlanStepStatus, SessionDigest, SessionDigestResponse, ToolStatus } from "@seance/shared";
import { timed, type Timed } from "./timed.ts";
import { seen } from "./view.ts";
import { backgroundWords } from "./work-view.ts";

/**
 * A Work row's Progress block (docs/session-view.md V1c): the session digest read when the row's details open, as
 * lines. Every text in it is the session's own claim, rendered as text and held only in the block's component state.
 */
export type SessionDigestView =
  | {
      readonly kind: "shown";
      /** `key`: the text and how many earlier steps share it, since a plan can repeat a step's words. */
      readonly steps: readonly { readonly key: string; readonly text: string; readonly status: PlanStepStatus }[];
      /** The steps the reply cut to fit, in words; null when none were. */
      readonly stepsCut: string | null;
      readonly tool: Timed | null;
      readonly git: string | null;
      readonly background: string | null;
      /** No part above is present: the block says so rather than show nothing. */
      readonly empty: boolean;
    }
  | { readonly kind: "failed"; readonly text: string };

export const TOOL_STATUS_WORDS: Record<ToolStatus, string> = {
  running: "running",
  ok: "done",
  error: "failed",
  denied: "denied",
};

/** A plan step's mark, a glyph; `STEP_STATUS_WORDS` says it to a screen reader. */
export const STEP_MARKS: Record<PlanStepStatus, string> = { pending: "○", active: "◐", done: "✓" };

/** What a plan step's mark says to a screen reader; the mark itself is a glyph. */
export const STEP_STATUS_WORDS: Record<PlanStepStatus, string> = {
  pending: "To do",
  active: "In progress",
  done: "Done",
};

function keyedSteps(steps: readonly PlanStep[]): Extract<SessionDigestView, { kind: "shown" }>["steps"] {
  const seenTexts = new Map<string, number>();
  return steps.map(({ text, status }) => {
    const nth = seenTexts.get(text) ?? 0;
    seenTexts.set(text, nth + 1);
    return { key: `${nth}:${text}`, text, status };
  });
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function stepsCut(plan: NonNullable<SessionDigest["plan"]>): string | null {
  const cut = [
    ...(plan.more === undefined || plan.more === 0 ? [] : [`${plan.more} done`]),
    ...(plan.moreOpen === undefined || plan.moreOpen === 0 ? [] : [`${plan.moreOpen} to do`]),
  ];
  return cut.length === 0 ? null : `And ${cut.join(", ")} not shown`;
}

function gitLine(git: NonNullable<SessionDigest["git"]>): string {
  const parts = [
    ...(git.files === 0 ? [] : [`${count(git.files, "file", "files")} +${git.insertions} −${git.deletions}`]),
    ...(git.ahead === 0 ? [] : [`${count(git.ahead, "commit", "commits")} ahead`]),
    ...(git.dirty === 0 ? [] : [`${count(git.dirty, "file", "files")} uncommitted`]),
  ];
  return parts.length === 0 ? "No changes from its base" : parts.join(" · ");
}

/**
 * The block's lines from a `session-digest` reply (null: no reply, or one the parser refused). Ages are the daemon's
 * instants aged on this device's clock, as a tag's are: the reply carries no skew. Exported for tests.
 */
export function sessionDigestView(reply: SessionDigestResponse | null, now: number): SessionDigestView {
  if (reply === null || !reply.ok) {
    const text =
      reply?.code === "not_found"
        ? "Its session is no longer reporting"
        : reply?.code === "unsupported"
          ? "Its machine keeps no progress"
          : "Couldn't read its progress";
    return { kind: "failed", text };
  }
  const { plan, tool, git, background } = reply.sessionDigest;
  const work = backgroundWords(background);
  const toolLine =
    tool === undefined
      ? null
      : timed`Last tool: ${tool.summary ?? tool.name} · ${TOOL_STATUS_WORDS[tool.status]} · ${seen(tool.at, now)}`;
  return {
    kind: "shown",
    steps: plan === undefined ? [] : keyedSteps(plan.steps),
    stepsCut: plan === undefined ? null : stepsCut(plan),
    tool: toolLine,
    git: git === undefined ? null : gitLine(git),
    background: work.length === 0 ? null : `In the background: ${work.join(", ")}`,
    empty: plan === undefined && tool === undefined && git === undefined && work.length === 0,
  };
}

/**
 * The live view's side facts (docs/session-view.md, "The target"): the digest its opening answered, its plan replaced by
 * the newest the stream carried, which is fresher. Null before the opening answered.
 */
export function liveSideFacts(digest: SessionDigest | null, plan: Plan | null, now: number): SessionDigestView | null {
  if (digest === null && plan === null) return null;
  const base: SessionDigest = digest ?? { at: now, agent: "claude" };
  const sessionDigest: SessionDigest = plan === null ? base : { ...base, plan: { ...plan, at: now } };
  return sessionDigestView({ ok: true, sessionDigest }, now);
}
