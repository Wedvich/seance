import { describe, expect, test } from "bun:test";
import type { RepoEntry } from "@seance/shared";
import { resolveCarried } from "../src/carried.ts";
import { parsePassBranches } from "../src/session-events.ts";

/** A carried branch's repo resolved in the daemon's own scan set (DESIGN.md, "Carried branches"), never a path. */

function repo(name: string, origin: string | undefined, parent = "/w", exclave = "main"): RepoEntry {
  return {
    name,
    path: `${parent}/${name}`,
    defaultBranch: "main",
    exclave,
    ...(origin === undefined ? {} : { origin }),
  };
}

const HUB = repo("pengefix-hq", "github.com/acme/hq");
const SPOKE = repo("pengefix-recruitment", "github.com/acme/recruitment");

describe("resolveCarried", () => {
  test("a repo by its folder name or by any form of its origin, on the task's exclave", () => {
    const repos = [HUB, SPOKE];
    for (const name of ["pengefix-recruitment", "github.com/acme/recruitment", "git@github.com:acme/recruitment.git"]) {
      expect(resolveCarried(repos, HUB, [{ repo: name, branch: "b" }])).toEqual({
        ok: true,
        sites: [{ repo: "github.com/acme/recruitment", clone: "/w/pengefix-recruitment", branch: "b" }],
      });
    }
  });

  test("never the task's own clone, another exclave's, or one with no origin a push could reach", () => {
    const own = resolveCarried([HUB, SPOKE], HUB, [{ repo: "pengefix-hq", branch: "b" }]);
    expect(own).toEqual({ ok: false, code: "repo_unknown" });
    const other = repo("pengefix-recruitment", "github.com/acme/recruitment", "/w", "work");
    expect(resolveCarried([HUB, other], HUB, [{ repo: "pengefix-recruitment", branch: "b" }])).toEqual({
      ok: false,
      code: "repo_unknown",
    });
    const local = repo("scratch", undefined);
    expect(resolveCarried([HUB, local], HUB, [{ repo: "scratch", branch: "b" }])).toEqual({
      ok: false,
      code: "repo_unknown",
    });
    // A path names nothing: only the scan set's names and origins do.
    expect(resolveCarried([HUB, SPOKE], HUB, [{ repo: "/w/pengefix-recruitment", branch: "b" }])).toEqual({
      ok: false,
      code: "repo_unknown",
    });
  });

  test("never another clone of the task's own origin: that is its own repo, not a carried one", () => {
    const second = repo("pengefix-hq-2", "github.com/acme/hq");
    expect(resolveCarried([HUB, second, SPOKE], HUB, [{ repo: "pengefix-hq-2", branch: "b" }])).toEqual({
      ok: false,
      code: "repo_unknown",
    });
  });

  test("two clones of one origin: the one beside the task's clone, else ambiguous", () => {
    const beside = SPOKE;
    const away = repo("pengefix-recruitment", "github.com/acme/recruitment", "/old");
    expect(
      resolveCarried([HUB, away, beside], HUB, [{ repo: "github.com/acme/recruitment", branch: "b" }]),
    ).toMatchObject({ ok: true, sites: [{ clone: "/w/pengefix-recruitment" }] });
    const away2 = repo("recruitment-2", "github.com/acme/recruitment", "/old");
    expect(resolveCarried([HUB, away, away2], HUB, [{ repo: "github.com/acme/recruitment", branch: "b" }])).toEqual({
      ok: false,
      code: "branch_ambiguous",
    });
  });

  test("one repo named twice, by name and by origin, is refused", () => {
    expect(
      resolveCarried([HUB, SPOKE], HUB, [
        { repo: "pengefix-recruitment", branch: "a" },
        { repo: "github.com/acme/recruitment", branch: "b" },
      ]),
    ).toMatchObject({ ok: false, code: "invalid_request" });
  });
});

describe("parsePassBranches", () => {
  test("names and branches only, each repo once, at most the carried bound", () => {
    expect(parsePassBranches([{ repo: "spoke", branch: "work/x" }])).toEqual([{ repo: "spoke", branch: "work/x" }]);
    for (const bad of [
      [],
      "spoke",
      [{ repo: "spoke" }],
      [{ repo: "", branch: "x" }],
      [{ repo: "spoke", branch: "a..b" }],
      [{ repo: "spoke", branch: "x", path: "/tmp" }],
      [
        { repo: "spoke", branch: "x" },
        { repo: "spoke", branch: "y" },
      ],
      Array.from({ length: 5 }, (_, i) => ({ repo: `r${i}`, branch: "x" })),
    ]) {
      expect(parsePassBranches(bad)).toBeNull();
    }
  });
});
