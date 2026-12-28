import { describe, expect, test } from "bun:test";
import { isWatchFrameKind, parseWatchFrame } from "./watch-frame.ts";

const ID = "5f0c1c1e-8a5f-4d3a-9d6e-0a3f4a2b7c11";
const PR = "https://github.com/octo/widgets/pull/42";
const RUN = "https://github.com/octo/widgets/actions/runs/123";
const HEAD = "a".repeat(40);
const add = { v: 1, kind: "watch", op: "add", url: PR } as const;

describe("parseWatchFrame", () => {
  test("takes a PR with and without a head", () => {
    expect(parseWatchFrame(add)).toEqual({
      op: "add",
      target: { kind: "pr", pr: { owner: "octo", repo: "widgets", number: 42 } },
    });
    expect(parseWatchFrame({ ...add, head: HEAD })).toEqual({
      op: "add",
      target: { kind: "pr", pr: { owner: "octo", repo: "widgets", number: 42 } },
      head: HEAD,
    });
  });

  test("takes a PR's opt-in review activity, with or without a head", () => {
    const pr = { kind: "pr", pr: { owner: "octo", repo: "widgets", number: 42 } } as const;
    expect(parseWatchFrame({ ...add, comments: true })).toEqual({ op: "add", target: pr, comments: true });
    expect(parseWatchFrame({ ...add, head: HEAD, comments: true })).toEqual({
      op: "add",
      target: pr,
      head: HEAD,
      comments: true,
    });
  });

  test("takes a run with and without an attempt", () => {
    const target = { kind: "run", run: { owner: "octo", repo: "widgets", id: "123" } } as const;
    expect(parseWatchFrame({ ...add, url: RUN })).toEqual({ op: "add", target });
    expect(parseWatchFrame({ ...add, url: `${RUN}/attempts/2` })).toEqual({ op: "add", target });
  });

  test("takes a repository", () => {
    expect(parseWatchFrame({ ...add, url: "https://github.com/octo/widgets" })).toEqual({
      op: "add",
      target: { kind: "repo", repo: { owner: "octo", repo: "widgets" } },
    });
  });

  test("takes a declaration, its writes parsed", () => {
    const declare = { v: 1, kind: "watch", op: "declare", id: ID, writes: [{ number: 3, changes: ["title"] }] };
    expect(parseWatchFrame(declare)).toEqual({ op: "declare", id: ID, writes: [{ number: 3, changes: ["title"] }] });
    for (const extra of [{ writes: [] }, { writes: undefined }, { id: "x" }, { url: PR }, { pane: "%1" }]) {
      expect(parseWatchFrame({ ...declare, ...extra })).toBeNull();
    }
  });

  test("takes a remove", () => {
    expect(parseWatchFrame({ v: 1, kind: "watch", op: "remove", id: ID })).toEqual({ op: "remove", id: ID });
  });

  test("refuses what is not exactly a frame", () => {
    const bad: unknown[] = [
      { ...add, pane: "%1" },
      { ...add, task: "t-0123456789abcdef" },
      { ...add, v: 2 },
      { ...add, kind: "message" },
      { ...add, op: "nope" },
      { ...add, url: RUN, head: HEAD },
      { ...add, head: "abc" },
      { ...add, head: 7 },
      { ...add, comments: false },
      { ...add, comments: "true" },
      { ...add, comments: 1 },
      { ...add, url: RUN, comments: true },
      { v: 1, kind: "watch", op: "remove", id: ID, comments: true },
      { ...add, url: "https://gitlab.com/octo/widgets/pull/42" },
      { ...add, url: `${PR}/files` },
      { ...add, url: "https://github.com/octo/widgets", head: HEAD },
      { ...add, url: "https://github.com/octo/widgets", comments: true },
      { ...add, url: "https://github.com/octo/widgets/issues" },
      { ...add, url: 7 },
      { v: 1, kind: "watch", op: "add" },
      { v: 1, kind: "watch", op: "remove" },
      { v: 1, kind: "watch", op: "remove", id: ID, url: PR },
      { v: 1, kind: "watch", op: "remove", id: "not-a-uuid" },
      null,
      "watch",
      [],
    ];
    for (const raw of bad) expect(parseWatchFrame(raw)).toBeNull();
  });
});

describe("isWatchFrameKind", () => {
  test("is true only for an object of that kind", () => {
    expect(isWatchFrameKind({ kind: "watch" })).toBe(true);
    expect(isWatchFrameKind({ kind: "message" })).toBe(false);
    for (const raw of [null, undefined, "watch", 3, []]) expect(isWatchFrameKind(raw)).toBe(false);
  });
});
