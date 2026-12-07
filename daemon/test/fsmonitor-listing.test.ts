import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platformFsmonitor, type FsmonitorSeams } from "../src/fsmonitor.ts";

/**
 * The real `ps` + `lsof` listing, against a stand-in rather than git's daemon,
 * which Linux git doesn't ship: a script named `git`, run as
 * `git fsmonitor--daemon run`, holding a directory open on fd 4 as the real
 * one holds its worktree root. Where lsof is missing nothing can be mapped,
 * which the product treats as "leave it alone"; this checks the mapping itself.
 */
const seams: FsmonitorSeams | null = platformFsmonitor();

describe.skipIf(seams === null || Bun.which("lsof") === null)("fsmonitor listing (real ps and lsof)", () => {
  let base: string;
  let root: string;
  let standIn: ReturnType<typeof Bun.spawn> | undefined;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "seance-fsmonitor-listing-"));
    root = join(base, "watched");
    await mkdir(root);
    await mkdir(join(base, "bin"));
    const script = join(base, "bin", "git");
    // `ready` once fd 4 is open, then stdout to /dev/null so no `sleep` holds the pipe.
    await writeFile(
      script,
      '#!/bin/sh\n[ "$1" = warm ] && exit 0\nexec 4<"$STANDIN_ROOT"\necho ready\nexec >/dev/null\nwhile :; do sleep 1; done\n',
    );
    await chmod(script, 0o755);
    // macOS scans a never-executed file on first exec, queued machine-wide behind other shards' (.claude/rules/testing.md): pay it here, outside the test.
    await Bun.spawn([script, "warm"], { stdout: "ignore", stderr: "ignore" }).exited;
    const child = Bun.spawn([script, "fsmonitor--daemon", "run", "--detach", "--ipc-threads=8"], {
      env: { ...process.env, STANDIN_ROOT: root },
      stdout: "pipe",
      stderr: "ignore",
    });
    // A `ps` landing inside the stand-in's exec already reads its argv but an RSS of 0, and lsof, later
    // in the same listing, then finds fd 4: list only once it runs, never while it starts.
    standIn = child;
    const said = await new Response(child.stdout).text();
    if (said.trim() !== "ready") throw new Error(`the stand-in never came up: ${JSON.stringify(said)}`);
  });

  afterAll(async () => {
    standIn?.kill("SIGKILL");
    await rm(base, { recursive: true, force: true });
  });

  test("finds the stand-in by its command, maps it by fd 4, and signals it", async () => {
    const pid = standIn?.pid ?? -1;
    const real = await realpath(root);
    const found = (await seams?.list())?.find((daemon) => daemon.pid === pid);
    expect(found?.worktree === null ? null : await realpath(found?.worktree ?? "")).toBe(real);
    expect(found?.rssKb).toBeGreaterThan(0);

    expect(seams?.signal(pid)).toBe(true);
    expect(await standIn?.exited).not.toBe(0);
    expect(seams?.signal(pid)).toBe(false);
  });
});
