import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { lutimes, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inScratchpad, parseOpenPaths, writtenSince } from "./scratchpad.ts";

const ROOT = "/private/tmp/claude-501";
const UUID = "3e9444d2-dace-43c7-8a29-2225f2a17d37";

describe("inScratchpad", () => {
  test("below a session's scratchpad, in both layouts", () => {
    for (const path of [`s/674392568573/scratchpad/n401`, `s/ab/scratchpad/wt/n401`, `-home-me/${UUID}/scratchpad/x`]) {
      expect(inScratchpad(`${ROOT}/${path}`, [ROOT])).toBe(true);
    }
  });

  test("not the scratchpad itself, another directory of the root, a session's other files, or another root", () => {
    for (const path of [
      `${ROOT}/s/674392568573/scratchpad`,
      `${ROOT}/s/674392568573/tasks/n401`,
      `${ROOT}/ship-pen-2888/hq`,
      `${ROOT}/-home-me/not-a-uuid/scratchpad/x`,
      `${ROOT}2/s/1/scratchpad/x`,
      `/home/me/s/1/scratchpad/x`,
    ]) {
      expect(inScratchpad(path, [ROOT])).toBe(false);
    }
    expect(inScratchpad(`${ROOT}/s/1/scratchpad/x`, [])).toBe(false);
  });
});

describe("writtenSince", () => {
  let base: string;
  const OLD = new Date("2026-01-01T00:00:00Z");
  const CUTOFF = Date.parse("2026-02-01T00:00:00Z");
  const NEW = new Date("2026-03-01T00:00:00Z");

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "seance-written-"));
  });
  afterAll(() => rm(base, { recursive: true, force: true }));

  /** `<name>/_deps/yoga/.git/index`, every entry old. */
  async function tree(name: string): Promise<string> {
    const dir = join(base, name);
    const gitDir = join(dir, "_deps", "yoga", ".git");
    await mkdir(gitDir, { recursive: true });
    await writeFile(join(gitDir, "index"), "");
    for (const path of [join(gitDir, "index"), gitDir, join(dir, "_deps", "yoga"), join(dir, "_deps"), dir]) {
      // oxlint-disable-next-line no-await-in-loop -- children first: each write moves its parent
      await utimes(path, OLD, OLD);
    }
    return dir;
  }

  test("a deep write counts, and a link's target does not", async () => {
    const dir = await tree("deep");
    expect(await writtenSince(dir, CUTOFF)).toBe("quiet");
    const outside = join(base, "outside");
    await writeFile(outside, "");
    await utimes(outside, NEW, NEW);
    await symlink(outside, join(dir, "link"));
    await lutimes(join(dir, "link"), OLD, OLD);
    await utimes(dir, OLD, OLD);
    expect(await writtenSince(dir, CUTOFF)).toBe("quiet");
    await utimes(join(dir, "_deps", "yoga", ".git", "index"), NEW, NEW);
    expect(await writtenSince(dir, CUTOFF)).toBe("written");
  });

  test("a nested clone's fsmonitor daemon coming or going is no write", async () => {
    const dir = await tree("monitor");
    // Moves `.git`'s own time as well.
    await writeFile(join(dir, "_deps", "yoga", ".git", "fsmonitor--daemon.ipc"), "");
    expect(await writtenSince(dir, CUTOFF)).toBe("quiet");
  });

  test("what cannot be read is never quiet", async () => {
    expect(await writtenSince(join(base, "missing"), CUTOFF)).toBe("written");
    const file = join(base, "not-a-directory");
    await writeFile(file, "");
    await utimes(file, OLD, OLD);
    expect(await writtenSince(file, CUTOFF)).toBe("unreadable");
  });
});

test("parseOpenPaths: absolute names by pid, sockets and pipes left out", () => {
  const raw = "p10\nfcwd\nn/private/tmp/a b\nf4\nnTCP 127.0.0.1:1\nf5\nn/private/tmp/c\np11\nf3\nn->0x1\n";
  expect([...parseOpenPaths(raw)]).toEqual([
    [10, ["/private/tmp/a b", "/private/tmp/c"]],
    [11, []],
  ]);
});
