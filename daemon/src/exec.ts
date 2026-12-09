import { LINEAGE_ENV } from "./lineage.ts";

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** The signal that ended the child, beside the 128+n `exitCode` Bun reports for it; null for a normal exit. */
  readonly signal: NodeJS.Signals | null;
}

/**
 * The daemon's environment minus the secrets its service manager delivered to
 * *it*. `Bun.spawn` inherits `process.env`, and under a
 * `LoadCredentialEncrypted=` unit that names the tmpfs holding the PSK — which
 * the daemon would hand to the tmux server it may cold-boot, and through it to
 * every Claude session on the machine. DESIGN.md's "MCP on a credential-delivered
 * box is unsupported" and psk.md's "the plaintext exists only in the service's
 * tmpfs and the daemon's memory" are both true only while this holds, so this
 * is an invariant, not a precaution.
 *
 * Rebuilt per call rather than memoized: the test suites set their isolation
 * env vars after import, and a frozen copy would serve children the wrong ones.
 *
 * Exported so the one caller that spawns a long-running child itself
 * (`raycast.ts`, watching `ray develop`) inherits the scrub rather than
 * rebuilding it. `overrides` layer on top — a caller that has to point a child
 * at a different PATH must not have to reconstruct the exclusion to do it. An
 * `undefined` override unsets the variable: `default`'s Claude config is the
 * one reached *without* `CLAUDE_CONFIG_DIR`, so pointing at it means removal.
 * `bare` drops the daemon's environment altogether: the child gets `overrides`
 * alone (the `/usage` refresh, which names every variable it passes).
 */
export function childEnv(
  overrides: Readonly<Record<string, string | undefined>> = {},
  bare = false,
): NodeJS.ProcessEnv {
  const env = { ...(bare ? {} : process.env), ...overrides };
  for (const [key, value] of Object.entries(overrides)) if (value === undefined) delete env[key];
  // Children only: the daemon's own process.env must keep it, or a supervisor reload
  // re-resolves the key from another source and silently turns the fleet broker off.
  delete env["CREDENTIALS_DIRECTORY"];
  // A daemon started inside a session carries its lineage; a child of the daemon's (a tmux server it cold-boots, an
  // adapter) must not, or that session's close would end it as a leftover (`leftovers.ts`).
  delete env[LINEAGE_ENV];
  return env;
}

/** Drains `stream` but keeps only the first `cap` bytes; no cap keeps everything. */
async function readText(stream: ReadableStream<Uint8Array>, cap: number | undefined): Promise<string> {
  if (cap === undefined) return new Response(stream).text();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  for await (const chunk of stream) {
    if (kept >= cap) continue;
    const part = chunk.subarray(0, cap - kept);
    chunks.push(part);
    kept += part.length;
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export async function exec(
  argv: readonly string[],
  opts: {
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly stdin?: string;
    /**
     * An open file descriptor the child reads as its stdin, so a file's bytes go from the kernel
     * to the child without passing through this process (auth health: the credential store).
     * The caller owns the fd and may close it once exec has spawned the child. Exclusive with `stdin`.
     */
    readonly stdinFd?: number;
    /** The child's stderr is ignored, never read: it may quote its input. `stderr` is then `""`. */
    readonly discardStderr?: boolean;
    /** The child's stdout is ignored, never read, so a descendant holding the pipe cannot stall `exec`: `stdout` is then `""`. */
    readonly discardStdout?: boolean;
    readonly env?: Readonly<Record<string, string | undefined>>;
    /** The child gets `env` alone, never the daemon's environment (`childEnv`'s `bare`). */
    readonly bareEnv?: boolean;
    /**
     * Run the child in its own process group and time out the whole group.
     * Otherwise the timeout kills only the child, and the result still waits for
     * every grandchild holding its stdout/stderr — a fetch's `ssh` or
     * `git-remote-https` on a dead network keeps it for its own connect timeout.
     */
    readonly killGroup?: boolean;
    /**
     * With `killGroup`: SIGKILL the group this long after the timeout's SIGTERM.
     * A child that traps TERM would otherwise hold its caller forever. Opt-in:
     * the git/ssh callers keep the one SIGTERM.
     *
     * Also makes the group signalled only while its leader is unreaped: once the
     * leader's exit is reported the group id is reserved only as long as some
     * member lives, so it may name an unrelated group and no timer here (nor a
     * caller, via `onExit`) may signal it. A descendant that outlives its leader
     * and traps TERM is the price.
     */
    readonly killAfterMs?: number;
    /**
     * With `killGroup`: SIGKILL the group once, the moment the leader's exit is observed, to sweep
     * descendants it left behind (a probe's CLI forking a helper). The one signal sent after the
     * reap, so it takes the reused-id risk `killAfterMs` avoids: the id is reserved while any member
     * lives, which is exactly when there is something to sweep, and the window is the gap between
     * the reap and this callback. Opt-in, for a caller that repeats the run and would pile orphans up.
     */
    readonly sweepGroup?: boolean;
    /** Receives the child's pid as soon as it exists, so a caller can kill its group on shutdown. */
    readonly onSpawn?: (pid: number) => void;
    /** Called once the child has been reaped, whatever its pipes are still doing: the pid is no longer the caller's to signal. */
    readonly onExit?: () => void;
    /** Keep only this many bytes of each of stdout and stderr; the rest is read and dropped. */
    readonly maxOutputBytes?: number;
  } = {},
): Promise<ExecResult> {
  if (opts.stdin !== undefined && opts.stdinFd !== undefined) throw new Error("exec: stdin and stdinFd are exclusive");
  const discardStderr = opts.discardStderr === true;
  const proc = Bun.spawn([...argv], {
    cwd: opts.cwd,
    env: childEnv(opts.env, opts.bareEnv === true),
    stdin: opts.stdinFd ?? (opts.stdin === undefined ? "ignore" : "pipe"),
    stdout: opts.discardStdout === true ? "ignore" : "pipe",
    stderr: discardStderr ? "ignore" : "pipe",
    detached: opts.killGroup === true,
  });
  const strict = opts.killGroup === true && opts.killAfterMs !== undefined;
  let exited = false;
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  void proc.exited.then(() => {
    exited = true;
    if (opts.sweepGroup === true && opts.killGroup === true) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // no member left
      }
    }
    if (strict) {
      clearTimeout(timer);
      clearTimeout(killTimer);
    }
    opts.onExit?.();
  });
  try {
    opts.onSpawn?.(proc.pid);
  } catch (err) {
    // A caller that cannot track the child must not leave it running unmanaged.
    if (opts.killGroup === true) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // group already gone
      }
    }
    proc.kill("SIGKILL");
    throw err;
  }
  timer = setTimeout(() => {
    if (strict && exited) return;
    timedOut = true;
    if (opts.killGroup !== true) {
      proc.kill();
      return;
    }
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      // group already gone
    }
    if (opts.killAfterMs === undefined) return;
    killTimer = setTimeout(() => {
      if (exited) return;
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // group already gone
      }
    }, opts.killAfterMs);
  }, opts.timeoutMs ?? 60_000);
  const sink = proc.stdin;
  if (opts.stdin !== undefined && sink !== undefined && typeof sink !== "number") {
    // A child that dies before draining stdin rejects the flush with EPIPE;
    // its exit code and stderr already tell that story, so a write failure
    // must degrade to a non-zero result, not throw past the caller.
    try {
      // write() returns a promise under backpressure — unawaited, its EPIPE
      // rejection escapes this guard as an unhandled rejection.
      await sink.write(opts.stdin);
      await sink.end();
    } catch {
      // reported via exitCode/stderr
    }
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    proc.stdout === undefined ? "" : readText(proc.stdout, opts.maxOutputBytes),
    proc.stderr === undefined ? "" : readText(proc.stderr, opts.maxOutputBytes),
    proc.exited,
  ]);
  clearTimeout(timer);
  // Strict mode's SIGKILL timer outlives the pipes (a TERM-trapping member may have closed
  // its stdio) and is cleared only when the leader is reaped, above.
  if (!strict) clearTimeout(killTimer);
  return { exitCode, stdout, stderr, timedOut, signal: proc.signalCode };
}

/**
 * Failure detail for error messages: names the timeout instead of a bare kill signal, and any other signal, since a
 * kill from outside (macOS's syspolicyd SIGKILLs at exec) leaves stderr empty.
 */
export function execFailure(result: ExecResult): string {
  if (result.timedOut) return "timed out";
  const signal = result.signal === null ? "" : ` (${result.signal})`;
  return `exit ${result.exitCode}${signal}: ${result.stderr.trim()}`;
}

export async function git(cwd: string, args: readonly string[], timeoutMs?: number): Promise<ExecResult> {
  return exec(["git", ...args], { cwd, timeoutMs });
}
