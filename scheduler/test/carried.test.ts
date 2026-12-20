import { describe, expect, test } from "bun:test";
import { carriedRepos, splitPrs } from "../src/carried.ts";
import { spec } from "./fixtures.ts";

/** A task's PRs split by repo for a pass (DESIGN.md, "Carried branches"). */

const OWN = "https://github.com/acme/app/pull/7";
const SPOKE = "https://github.com/acme/spoke/pull/3";
const TIP = "c".repeat(40);

describe("splitPrs", () => {
  test("a task with PRs only in its own repo reads exactly as before", () => {
    expect(splitPrs({ prUrl: OWN, spec: spec() })).toEqual({ own: OWN, others: [] });
    expect(splitPrs({ spec: spec() })).toEqual({ own: undefined, others: [] });
    // A URL that names no GitHub repo stays the task's own, as the cross-check always took it.
    const forge = "https://git.example.com/acme/app/-/merge_requests/1";
    expect(splitPrs({ prUrl: forge, spec: spec() })).toEqual({ own: forge, others: [] });
  });

  test("a PR elsewhere is another repo's to cover, even as the primary, and the own PR stays the own", () => {
    const task = { prUrl: SPOKE, prs: [{ url: OWN }, { url: SPOKE }], spec: spec() };
    expect(splitPrs(task)).toEqual({ own: OWN, others: [{ repo: "github.com/acme/spoke", url: SPOKE }] });
    expect(carriedRepos(task)).toEqual(["github.com/acme/spoke"]);
    // Only a PR elsewhere: no own PR to check the task's branch against.
    expect(splitPrs({ prUrl: SPOKE, spec: spec() })).toEqual({
      own: undefined,
      others: [{ repo: "github.com/acme/spoke", url: SPOKE }],
    });
  });

  test("a PR elsewhere the record holds closed or merged is left out", () => {
    const merged = { prUrl: OWN, prs: [{ url: OWN }, { url: SPOKE, merged: true as const }], spec: spec() };
    expect(splitPrs(merged)).toEqual({ own: OWN, others: [] });
    const task = { prUrl: OWN, prs: [{ url: OWN }, { url: SPOKE, closed: true as const }], spec: spec() };
    expect(splitPrs(task).others).toEqual([]);
  });

  test("an own PR merged while one elsewhere is open is no own PR to check the branch against", () => {
    const task = { prUrl: SPOKE, prs: [{ url: OWN, merged: true as const }, { url: SPOKE }], spec: spec() };
    expect(splitPrs(task)).toEqual({ own: undefined, others: [{ repo: "github.com/acme/spoke", url: SPOKE }] });
  });

  test("a successor's carried PRs are still to cover, once each, though its session never reported them", () => {
    const carried = [{ repo: "github.com/acme/spoke", remoteBranch: "spoke/work", tip: TIP, pr: SPOKE }];
    expect(splitPrs({ spec: spec({ carried }) }).others).toEqual([{ repo: "github.com/acme/spoke", url: SPOKE }]);
    expect(splitPrs({ prUrl: SPOKE, spec: spec({ carried }) }).others).toHaveLength(1);
    // A carried branch with no PR adds nothing to cover: its session lists it again.
    const bare = [{ repo: "github.com/acme/spoke", remoteBranch: "spoke/work", tip: TIP }];
    expect(splitPrs({ spec: spec({ carried: bare }) }).others).toEqual([]);
  });

  test("the task's own PR stays its own under an SSH host alias, which keys its clone by another host", () => {
    const aliased = spec({ repo: "github-work/acme/app" });
    expect(splitPrs({ prUrl: OWN, spec: aliased })).toEqual({ own: OWN, others: [] });
    expect(carriedRepos({ prUrl: OWN, spec: aliased })).toEqual([]);
  });

  test("a PR-less carried branch is a repo routing must find, though it adds nothing to cover", () => {
    const bare = [{ repo: "github.com/acme/spoke", remoteBranch: "spoke/work", tip: TIP }];
    expect(carriedRepos({ spec: spec({ carried: bare }) })).toEqual(["github.com/acme/spoke"]);
  });
});
