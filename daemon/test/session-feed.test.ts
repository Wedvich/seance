import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ListenerSink } from "../src/messages.ts";
import { processNames } from "../src/peer.ts";
import { listPanePids } from "../src/session-events.ts";
import { createSessionFeeds, type SessionFeeds, type SessionFeedsDeps } from "../src/session-feed.ts";
import { tmuxOk } from "../src/tmux.ts";
import { bunNamed, pollUntil, usePrivateTmux, type PrivateTmux } from "./fixtures.ts";

/**
 * The live view's feed with the binding real: panes in a private tmux server running a `claude`-named process, and the
 * kernel's process table. The view table is a double whose counts the test moves.
 */

const FRAME = { v: 1, kind: "session-feed" };

let base: string;
let privateTmux: PrivateTmux | undefined;
let claudeBin: string;
let counter = 0;

interface Pane {
  readonly id: string;
  readonly pid: number;
}

async function newWindow(name: string, command: readonly string[]): Promise<Pane> {
  counter += 1;
  const out = (
    await tmuxOk([
      "new-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id} #{pane_pid}",
      "-t",
      "sfd:",
      "-n",
      `${name}-${counter}`,
      "-c",
      base,
      ...command,
    ])
  ).trim();
  const [id, pid] = out.split(" ");
  if (id === undefined || pid === undefined) throw new Error(`no pane from ${out}`);
  return { id, pid: Number(pid) };
}

async function claudePane(name: string): Promise<Pane> {
  const made = await newWindow(name, [claudeBin, "-e", "await Bun.sleep(600_000);"]);
  await pollUntil(async () => (await processNames(made.pid)).includes("claude"), `${name}'s claude to exec`);
  return made;
}

/** A view table double: per pane, its count and its watchers. */
function viewsDouble() {
  const counts = new Map<string, number>();
  const watchers = new Map<string, Set<(n: number) => void>>();
  return {
    set: (pane: string, n: number): void => {
      counts.set(pane, n);
      for (const onCount of watchers.get(pane) ?? []) onCount(n);
    },
    watching: (pane: string): number => watchers.get(pane)?.size ?? 0,
    watch: (pane: string, onCount: (n: number) => void): (() => void) => {
      const set = watchers.get(pane) ?? new Set();
      watchers.set(pane, set);
      set.add(onCount);
      onCount(counts.get(pane) ?? 0);
      return () => set.delete(onCount);
    },
  };
}

function sink(): { readonly sink: ListenerSink; readonly lines: unknown[]; closed: boolean; end: () => void } {
  const gone = new AbortController();
  const out = {
    lines: [] as unknown[],
    closed: false,
    end: (): void => gone.abort(),
    sink: {
      write: (line: string): boolean => {
        if (out.closed) return false;
        out.lines.push(JSON.parse(line));
        return true;
      },
      close: (): void => {
        out.closed = true;
        gone.abort();
      },
      gone: gone.signal,
    },
  };
  return out;
}

const stoppers: (() => void)[] = [];

function feeds(views: ReturnType<typeof viewsDouble>, over: Partial<SessionFeedsDeps> = {}): SessionFeeds {
  const made = createSessionFeeds({ panes: listPanePids, views, configDirs: () => [], ...over });
  stoppers.push(() => made.stop());
  return made;
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "seance-sfd-")));
  claudeBin = await bunNamed("claude");
  privateTmux = usePrivateTmux(base, "sfd");
  await tmuxOk(["new-session", "-d", "-s", "sfd", "-c", base, "sleep", "600"]);
});

afterEach(() => {
  for (const stop of stoppers.splice(0)) stop();
});

afterAll(async () => {
  await privateTmux?.dispose();
  await rm(base, { recursive: true, force: true });
});

describe("session-feed", () => {
  test("a bound session hears its own pane's count on bind and at each change, and nothing of another pane's", async () => {
    const views = viewsDouble();
    const table = feeds(views);
    const pane = await claudePane("bound");
    const other = await claudePane("other");
    const out = sink();
    views.set(pane.id, 1);
    await table.listen(FRAME, pane.pid, out.sink);
    expect(out.lines).toEqual([{ ok: true, viewers: 1 }]);
    views.set(pane.id, 2);
    views.set(other.id, 3);
    views.set(pane.id, 0);
    expect(out.lines).toEqual([{ ok: true, viewers: 1 }, { viewers: 2 }, { viewers: 0 }]);
  });

  test("is bound by the peer only: no peer, no pane, a frame with a field, or a host that names none is refused", async () => {
    const views = viewsDouble();
    const table = feeds(views);
    const pane = await claudePane("peer");
    const cases: [unknown, number | null, string][] = [
      [FRAME, null, "unbound"],
      // The test process sits in no pane of this server.
      [FRAME, process.pid, "unbound"],
      [{ ...FRAME, pane: pane.id }, process.pid, "invalid"],
      [{ ...FRAME, v: 2 }, pane.pid, "invalid"],
    ];
    for (const [frame, peer, code] of cases) {
      const out = sink();
      // oxlint-disable-next-line no-await-in-loop -- one refusal each
      await table.listen(frame, peer, out.sink);
      expect(out.lines).toEqual([{ ok: false, code }]);
      expect(out.closed).toBe(true);
    }
    const blind = feeds(views, { hostNamesPeers: () => false });
    const out = sink();
    await blind.listen(FRAME, pane.pid, out.sink);
    expect(out.lines).toEqual([{ ok: false, code: "unsupported" }]);
    expect(views.watching(pane.id)).toBe(0);
  });

  test("a pane with no claude on the peer's chain is unbound", async () => {
    const views = viewsDouble();
    const table = feeds(views);
    const shell = await newWindow("shell", ["sleep", "600"]);
    const out = sink();
    await table.listen(FRAME, shell.pid, out.sink);
    expect(out.lines).toEqual([{ ok: false, code: "unbound" }]);
  });

  test("one feed per pane: a newer bind closes the older, and a gone connection stops watching", async () => {
    const views = viewsDouble();
    const table = feeds(views);
    const pane = await claudePane("rebind");
    const first = sink();
    const second = sink();
    await table.listen(FRAME, pane.pid, first.sink);
    await table.listen(FRAME, pane.pid, second.sink);
    expect(first.closed).toBe(true);
    expect(views.watching(pane.id)).toBe(1);
    second.end();
    expect(views.watching(pane.id)).toBe(0);
  });

  test("stop closes every feed and refuses a new one", async () => {
    const views = viewsDouble();
    const table = feeds(views);
    const pane = await claudePane("stop");
    const out = sink();
    await table.listen(FRAME, pane.pid, out.sink);
    table.stop();
    expect(out.closed).toBe(true);
    expect(views.watching(pane.id)).toBe(0);
    const late = sink();
    await table.listen(FRAME, pane.pid, late.sink);
    expect(late.lines).toEqual([{ ok: false, code: "stopping" }]);
  });
});
