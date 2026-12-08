import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LAUNCHD_LABEL } from "../src/launchd.ts";
import { acquirePidLock, type PidLock } from "../src/pid-lock.ts";

const mainPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));

// How the daemon is entered, through the real CLI: bare `seance` typed in a shell is help, and a second daemon on one
// state dir is refused before it writes anything. No case here boots a daemon: each is refused first, and a scratch
// HOME and state dir keep a regression from reaching the developer's own.
describe("entering the daemon", () => {
  let root: string;
  let stateDir: string;
  let held: PidLock | null;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "seance-entry-cli-"));
    stateDir = join(root, "state");
    held = null;
  });

  afterEach(async () => {
    held?.release();
    await rm(root, { recursive: true, force: true });
  });

  const env = (supervised: boolean): Record<string, string | undefined> => {
    const base: Record<string, string | undefined> = { ...process.env, HOME: root, SEANCE_STATE_DIR: stateDir };
    delete base["INVOCATION_ID"];
    delete base["XPC_SERVICE_NAME"];
    return supervised ? { ...base, INVOCATION_ID: "entry-test", XPC_SERVICE_NAME: LAUNCHD_LABEL } : base;
  };

  const run = async (
    argv: readonly string[],
    supervised = false,
  ): Promise<{ readonly code: number; readonly out: string; readonly err: string }> => {
    const proc = Bun.spawn([process.execPath, mainPath, ...argv], {
      env: env(supervised),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out, err };
  };

  /** What a running daemon leaves in the state dir: here, held by this test process. */
  const holdLock = async (): Promise<void> => {
    held = await acquirePidLock(join(stateDir, "run", "daemon.lock"));
  };

  /** Sorted: `readdir`'s order is the filesystem's, and differs run to run. */
  const stateFiles = async (): Promise<readonly string[]> =>
    (await readdir(stateDir, { recursive: true }).catch((): string[] => [])).toSorted();

  test("bare, typed in a shell, prints help and starts nothing", async () => {
    const { code, out, err } = await run([]);
    expect(code).toBe(1);
    expect(err).toContain("seance run");
    expect(out).toContain("usage: seance");
    expect(await stateFiles()).toEqual([]);
  });

  test("run is refused while a daemon holds the state dir, naming its pid, before writing anything", async () => {
    await holdLock();
    const { code, err } = await run(["run"]);
    expect(code).toBe(1);
    expect(err).toContain(`seanced is already running (pid ${process.pid})`);
    expect(await stateFiles()).toEqual(["run", join("run", "daemon.lock")]);
  });

  test("bare under a service manager still enters the daemon, and so meets the same refusal", async () => {
    await holdLock();
    const { code, err } = await run([], true);
    expect(code).toBe(1);
    expect(err).toContain(`seanced is already running (pid ${process.pid})`);
  });

  test("run takes no arguments", async () => {
    const { code, err } = await run(["run", "now"]);
    expect(code).toBe(1);
    expect(err).toContain("usage: seance run");
    expect(await stateFiles()).toEqual([]);
  });
});
