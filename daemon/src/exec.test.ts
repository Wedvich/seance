import { describe, expect, test } from "bun:test";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec, execFailure } from "./exec.ts";

// Big enough to overflow the pipe buffer, so a child that never reads stdin
// leaves the flush blocked (timeout case) or rejected with EPIPE (exit case).
const OVERFLOW = "x".repeat(4 * 1024 * 1024);

describe("exec stdin", () => {
  test("delivers stdin to the child", async () => {
    const result = await exec(["cat"], { stdin: "hello\n" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hello\n");
  });

  test("a child that exits without draining stdin yields a result, not a throw", async () => {
    const result = await exec(["true"], { stdin: OVERFLOW });
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
  });

  test("the stdin flush phase is bounded by the timeout", async () => {
    const result = await exec(["sleep", "30"], { stdin: OVERFLOW, timeoutMs: 250 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });
});

describe("exec timeout", () => {
  // What a fetch on a dead network looks like: git killed, its transport child
  // still alive and still holding the pipes the result reads to EOF.
  test("killGroup ends at the timeout even when a grandchild holds the pipes", async () => {
    const started = Date.now();
    const result = await exec(["sh", "-c", "sleep 30 & wait"], { timeoutMs: 250, killGroup: true });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("exec signal", () => {
  // A child killed from outside says nothing on stderr: only the signal tells it from a quiet failing exit.
  test("names the signal that ended the child, and none for an exit", async () => {
    const killed = await exec(["sh", "-c", "kill -9 $$"]);
    expect(killed).toMatchObject({ exitCode: 137, signal: "SIGKILL", timedOut: false });
    expect(execFailure(killed)).toBe("exit 137 (SIGKILL): ");
    const exited = await exec(["sh", "-c", "echo no >&2; exit 3"]);
    expect(exited.signal).toBeNull();
    expect(execFailure(exited)).toBe("exit 3: no");
  });
});

describe("exec environment", () => {
  // The tmux server the daemon may cold-boot inherits this env, and every
  // Claude session on the machine inherits it from there — so a leak here is a leak
  // to semi-trusted sessions, not just to one child.
  test("strips the delivered credential path, keeping the rest of the environment", async () => {
    process.env["CREDENTIALS_DIRECTORY"] = "/run/credentials/seanced.service";
    process.env["SEANCE_EXEC_CANARY"] = "kept";
    try {
      const result = await exec(["sh", "-c", 'echo "${CREDENTIALS_DIRECTORY-absent}/${SEANCE_EXEC_CANARY-absent}"']);
      expect(result.stdout.trim()).toBe("absent/kept");
    } finally {
      delete process.env["CREDENTIALS_DIRECTORY"];
      delete process.env["SEANCE_EXEC_CANARY"];
    }
  });

  // A daemon started inside a session carries its lineage; a child that inherited it would be ended with that session.
  test("strips a session's lineage, so nothing the daemon starts is ended as that session's leftover", async () => {
    process.env["SEANCE_LINEAGE"] = "0123abcd.AAAAAAAAAAAA";
    try {
      const result = await exec(["sh", "-c", 'echo "${SEANCE_LINEAGE-absent}"']);
      expect(result.stdout.trim()).toBe("absent");
    } finally {
      delete process.env["SEANCE_LINEAGE"];
    }
  });

  // `default`'s Claude config is the one reached with CLAUDE_CONFIG_DIR unset, so
  // pointing a child at it from inside an exclave session means removing the var.
  test("an undefined override unsets the variable; a string one sets it", async () => {
    process.env["SEANCE_EXEC_UNSET"] = "inherited";
    try {
      const result = await exec(["sh", "-c", 'echo "${SEANCE_EXEC_UNSET-absent}/${SEANCE_EXEC_SET-absent}"'], {
        env: { SEANCE_EXEC_UNSET: undefined, SEANCE_EXEC_SET: "set" },
      });
      expect(result.stdout.trim()).toBe("absent/set");
      expect(process.env["SEANCE_EXEC_UNSET"]).toBe("inherited");
    } finally {
      delete process.env["SEANCE_EXEC_UNSET"];
    }
  });

  test("bareEnv hands the child its env alone: nothing of the daemon's, never the credential path", async () => {
    process.env["SEANCE_EXEC_CANARY"] = "daemon's";
    try {
      const result = await exec(["/usr/bin/env"], {
        env: { ONLY: "this", CREDENTIALS_DIRECTORY: "/run/credentials/seanced.service" },
        bareEnv: true,
      });
      expect(result.stdout.trim().split("\n")).toEqual(["ONLY=this"]);
    } finally {
      delete process.env["SEANCE_EXEC_CANARY"];
    }
  });

  test("stdinFd hands the child an open file as its stdin, and refuses a second stdin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "exec-fd-"));
    try {
      const file = join(dir, "in.txt");
      await writeFile(file, "from the file");
      const handle = await open(file, "r");
      try {
        const result = await exec(["cat"], { stdinFd: handle.fd });
        expect(result.stdout).toBe("from the file");
        await expect(exec(["cat"], { stdinFd: handle.fd, stdin: "x" })).rejects.toThrow("exclusive");
      } finally {
        await handle.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("discardStderr leaves the child's stderr unread: the result carries none", async () => {
    const result = await exec(["sh", "-c", "echo out; echo secret >&2; exit 3"], { discardStderr: true });
    expect(result).toEqual({ exitCode: 3, stdout: "out\n", stderr: "", timedOut: false, signal: null });
  });

  test("discardStdout leaves the child's stdout unread: a flood cannot stall it, and the result carries none", async () => {
    const result = await exec(["sh", "-c", "head -c 4000000 /dev/zero; exit 4"], {
      discardStdout: true,
      timeoutMs: 10_000,
    });
    expect(result).toEqual({ exitCode: 4, stdout: "", stderr: "", timedOut: false, signal: null });
  });
});
