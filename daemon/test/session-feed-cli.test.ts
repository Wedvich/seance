import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startLocalSocket, type LocalSocketOpts } from "../src/local-socket.ts";

/**
 * `seance session-feed`, the session-events mod's child, against a real local socket whose `session-feed` surface is a
 * double: what it copies to stdout, and the exit code the mod backs off by.
 */

const MAIN = resolve(import.meta.dir, "../src/main.ts");

let base: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "seance-sfc-")));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

let dirs = 0;

/** A state dir with a socket at the path the CLI dials, served by `sessionFeed` (or with none). */
async function daemon(
  sessionFeed?: LocalSocketOpts["sessionFeed"],
): Promise<{ readonly stateDir: string; readonly stop: () => void }> {
  const stateDir = join(base, `state-${++dirs}`);
  await mkdir(join(stateDir, "run"), { recursive: true, mode: 0o700 });
  const handle = await startLocalSocket({
    handle: () => Promise.resolve(null),
    path: join(stateDir, "run", "seanced.sock"),
    ...(sessionFeed === undefined ? {} : { sessionFeed }),
  });
  return { stateDir, stop: handle.stop };
}

async function run(stateDir: string): Promise<{ readonly code: number; readonly out: string; readonly err: string }> {
  const child = Bun.spawn([process.execPath, MAIN, "session-feed"], {
    env: { ...process.env, SEANCE_STATE_DIR: stateDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
}

describe("seance session-feed", () => {
  test("copies the bind's answer and each count to stdout, silent otherwise, and exits 0 when the daemon ends it", async () => {
    const d = await daemon((raw, _peer, sink) => {
      expect(raw).toEqual({ v: 1, kind: "session-feed" });
      sink.write(JSON.stringify({ ok: true, viewers: 1 }));
      sink.write(JSON.stringify({ viewers: 0 }));
      sink.close();
      return Promise.resolve();
    });
    try {
      const { code, out, err } = await run(d.stateDir);
      expect(out).toBe('{"ok":true,"viewers":1}\n{"viewers":0}\n');
      expect(err).toBe("");
      expect(code).toBe(0);
    } finally {
      d.stop();
    }
  });

  test("an unbound session exits 5 and an unsupported daemon 3, each printing nothing", async () => {
    const unbound = await daemon((_raw, _peer, sink) => {
      sink.write(JSON.stringify({ ok: false, code: "unbound" }));
      sink.close();
      return Promise.resolve();
    });
    const none = await daemon();
    try {
      expect(await run(unbound.stateDir)).toEqual({ code: 5, out: "", err: "" });
      expect(await run(none.stateDir)).toEqual({ code: 3, out: "", err: "" });
    } finally {
      unbound.stop();
      none.stop();
    }
  });

  test("a daemon older than the frame, which closes it unanswered, exits 3, printing nothing", async () => {
    const stateDir = join(base, "older");
    await mkdir(join(stateDir, "run"), { recursive: true, mode: 0o700 });
    const older = Bun.listen<undefined>({
      unix: join(stateDir, "run", "seanced.sock"),
      socket: {
        // As an older daemon's dispatch: a frame it cannot read is dropped and the connection ended.
        data: (sock) => {
          sock.end();
        },
      },
    });
    try {
      expect(await run(stateDir)).toEqual({ code: 3, out: "", err: "" });
    } finally {
      older.stop(true);
    }
  });

  test("with no daemon listening it exits 2, printing nothing", async () => {
    const stateDir = join(base, "empty");
    await mkdir(join(stateDir, "run"), { recursive: true, mode: 0o700 });
    expect(await run(stateDir)).toEqual({ code: 2, out: "", err: "" });
  });
});
