import { describe, expect, test } from "bun:test";
import type { WatchRepoItem } from "@seance/shared";
import {
  DECLARED_BEFORE_MS,
  DECLARED_SKEW_MS,
  declaredOf,
  liveDeclared,
  parseDeclaredWrites,
  withoutOwn,
  type DeclaredWrite,
} from "./watch-declare.ts";
import { REPO_SETTLE_MS } from "./watch-repo.ts";

const T = 1_800_000_000_000;
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const cursor = { n: 2, at: T };
const issue = (number: number, ...changes: WatchRepoItem["changes"]): WatchRepoItem => ({
  type: "issue",
  number,
  changes,
});
const left = (items: readonly WatchRepoItem[], writes: readonly DeclaredWrite[], at = T + 1_000) =>
  withoutOwn({ kind: "repo", cursor, items }, declaredOf(writes, at)).event.items;

describe("parseDeclaredWrites", () => {
  test("takes the four shapes", () => {
    const writes = [
      { number: 48, changes: ["body", "labels", "labels"] },
      { number: 49, from: "abc1234", to: B },
      { number: 50, changes: ["opened"], to: C },
      { from: A, to: B },
    ];
    expect(parseDeclaredWrites(writes)).toEqual([
      { number: 48, changes: ["body", "labels", "labels"] },
      { number: 49, changes: [], from: "abc1234", to: B },
      { number: 50, changes: ["opened"], to: C },
      { changes: [], from: A, to: B },
    ]);
  });

  test("refuses anything that would claim more than one known write", () => {
    const bad: unknown[] = [
      [],
      Array.from({ length: 11 }, () => ({ number: 1, changes: ["body"] })),
      [{ number: 1 }],
      [{ number: 1, changes: [] }],
      [{ number: 1, changes: ["comment"] }],
      [{ number: 1, changes: Array.from({ length: 21 }, () => "labels") }],
      [{ number: 0, changes: ["body"] }],
      [{ changes: ["body"] }],
      [{ to: B }],
      [{ number: 1, to: B }],
      [{ number: 1, changes: ["body"], to: B }],
      [{ number: 1, changes: ["body"], from: A }],
      [{ number: 1, from: "abc123", to: B }],
      [{ number: 1, from: "HEAD", to: B }],
      [{ number: 1, changes: ["body"], url: "x" }],
      "body",
    ];
    for (const raw of bad) expect(parseDeclaredWrites(raw)).toBeNull();
  });
});

describe("withoutOwn", () => {
  test("one declared change takes away one event: another session's edit at the same moment is still told", () => {
    const own = { what: "body", at: T } as const;
    const foreign = { what: "body", at: T + 500 } as const;
    const write = { number: 48, changes: ["body"] } as const;
    expect(left([issue(48, own)], [write])).toEqual([]);
    expect(left([issue(48, own, foreign)], [write])).toHaveLength(1);
    expect(left([issue(48, own, foreign)], [write])[0]?.changes).toHaveLength(1);
    // Another kind, or the same kind on another issue, is never taken.
    expect(left([issue(48, own, { what: "title", at: T })], [write])).toEqual([issue(48, { what: "title", at: T })]);
    expect(left([issue(47, own)], [write])).toEqual([issue(47, own)]);
  });

  test("a change dated outside the declaration's window is not its own", () => {
    const at = T + 1_000_000;
    const write = { number: 48, changes: ["labels"] } as const;
    const of = (changedAt: number) => left([issue(48, { what: "labels", at: changedAt })], [write], at).length;
    expect(of(at - DECLARED_BEFORE_MS)).toBe(0);
    expect(of(at - DECLARED_BEFORE_MS - 1)).toBe(1);
    expect(of(at + DECLARED_SKEW_MS)).toBe(0);
    expect(of(at + DECLARED_SKEW_MS + 1)).toBe(1);
  });

  test("a push is taken only as the exact move, abbreviated or in steps, and never with a foreign commit between", () => {
    const pr = (from: string, to: string): WatchRepoItem => ({
      type: "pr",
      number: 9,
      changes: [],
      head: { from: from.slice(0, 12), to },
    });
    expect(left([pr(A, B)], [{ number: 9, changes: [], from: A.slice(0, 7), to: B.slice(0, 7) }])).toEqual([]);
    const steps = [
      { number: 9, changes: [], from: A, to: B },
      { number: 9, changes: [], from: B, to: C },
    ];
    expect(left([pr(A, C)], steps)).toEqual([]);
    // Someone pushed B after our A, before our C: our own push starts from a commit the watch never saw us make.
    expect(left([pr(A, C)], [{ number: 9, changes: [], from: B, to: C }])).toEqual([pr(A, C)]);
    // Someone pushed C over our B.
    expect(left([pr(A, C)], [{ number: 9, changes: [], from: A, to: B }])).toEqual([pr(A, C)]);
    expect(left([pr(A, B)], [{ number: 8, changes: [], from: A, to: B }])).toEqual([pr(A, B)]);
  });

  test("a PR the session opened is silent only at the head it opened it with", () => {
    const opened = { what: "opened", at: T } as const;
    const pr = (to: string): WatchRepoItem => ({ type: "pr", number: 9, changes: [opened], head: { to } });
    const write = { number: 9, changes: ["opened"], to: B } as const;
    expect(left([pr(B)], [write])).toEqual([]);
    expect(left([pr(C)], [write])).toEqual([{ type: "pr", number: 9, changes: [], head: { to: C } }]);
    // A head with nothing to compare it to may have been moved by anyone.
    const unknown: WatchRepoItem = { type: "pr", number: 9, changes: [], head: { to: B } };
    expect(left([unknown], [write])).toEqual([unknown]);
  });

  test("the default branch moves by the exact step only, and what overflowed is still told", () => {
    const event = { kind: "repo", cursor, items: [], branch: { from: A.slice(0, 12), to: B }, more: true } as const;
    const own = withoutOwn(event, declaredOf([{ changes: [], from: A, to: B }], T));
    expect(own.event).toEqual({ kind: "repo", cursor, items: [], more: true });
    expect(own.used.size).toBe(1);
    const other = withoutOwn(event, declaredOf([{ changes: [], from: C, to: B }], T));
    expect(other.event.branch).toEqual(event.branch);
    expect(other.used.size).toBe(0);
  });
});

describe("what a declaration outlives", () => {
  const body = declaredOf([{ number: 48, changes: ["body"] }], T);

  test("the window is shorter than the settle time, so nothing already told can spend a declaration", () => {
    expect(DECLARED_BEFORE_MS + DECLARED_SKEW_MS).toBeLessThan(REPO_SETTLE_MS);
  });

  test("a change is dropped once the cursor is past it, a move only with age", () => {
    const move = declaredOf([{ changes: [], from: A, to: B }], T);
    expect(liveDeclared([...body, ...move], T + DECLARED_SKEW_MS, T)).toHaveLength(2);
    expect(liveDeclared([...body, ...move], T + DECLARED_SKEW_MS + 1, T)).toEqual(move);
    expect(liveDeclared([...body, ...move], T, T + 3 * 3_600_000)).toEqual([]);
  });
});
