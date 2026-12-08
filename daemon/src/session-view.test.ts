import { describe, expect, test } from "bun:test";
import type { SessionEntry, SessionTag } from "@seance/shared";
import type { ProcessView } from "./conversations.ts";
import { appSessionView, createSessionGeneration, sessionAccountOf } from "./session-view.ts";

const pane = (id: string, extra: Partial<SessionEntry> = {}): SessionEntry => ({
  id,
  window: id,
  repo: null,
  path: "/r",
  ...extra,
});

const processView = (state: ProcessView["state"], extra: Partial<ProcessView> = {}): ProcessView => ({
  pane: "%1",
  pid: 1,
  key: "1:a",
  taskId: null,
  state,
  turnEnded: false,
  asks: false,
  since: 1_000,
  reason: null,
  remote: null,
  kind: null,
  session: null,
  plan: null,
  ...extra,
});

/** A conversation table double: what the view reads of it, per pane. */
function table() {
  const views = new Map<string, ProcessView>();
  const tags = new Map<string, Record<string, SessionTag>>();
  return {
    views,
    tags,
    source: { process: (id: string) => views.get(id) ?? null, tagsFor: (id: string) => tags.get(id) },
  };
}

describe("appSessionView", () => {
  test("joins each pane's tags and live state, turnEnded, asks and reason only beside their own state", () => {
    const t = table();
    t.views.set("%1", processView("idle", { turnEnded: true, asks: true, reason: "question" }));
    t.views.set("%2", processView("needs-input", { turnEnded: true, asks: true, reason: "question", since: 7 }));
    t.views.set("%3", processView(null));
    t.tags.set("%3", { "agent.kind": { value: "claude", at: 1, scope: "conversation" } });
    const joined = appSessionView(t.source, [
      pane("%1"),
      pane("%2"),
      pane("%3"),
      pane("%4"),
      { ...pane("x"), id: undefined },
    ]);
    expect(joined.map((entry) => entry.live)).toEqual([
      { state: "idle", since: 1_000, turnEnded: true, asks: true },
      { state: "needs-input", since: 7, reason: "question" },
      undefined,
      undefined,
      undefined,
    ]);
    expect(joined[2]?.tags?.["agent.kind"]?.value).toBe("claude");
    expect(appSessionView(undefined, [pane("%1")])).toEqual([pane("%1")]);
  });

  test("joins the plan as its two counts alone, and no plan where none was reported", () => {
    const t = table();
    t.views.set("%1", processView("busy", { plan: [2, 5] }));
    t.views.set("%2", processView(null, { plan: [0, 1] }));
    t.views.set("%3", processView("busy"));
    const joined = appSessionView(t.source, [pane("%1"), pane("%2"), pane("%3")]);
    expect(joined.map((entry) => entry.plan)).toEqual([[2, 5], [0, 1], undefined]);
    expect(joined[1]).toEqual({ ...pane("%2"), plan: [0, 1] });
  });

  test("names each entry's account: its folder's exclave's login, a Codex session's the machine's Codex login", () => {
    const exclave = (id: string, root: string) => ({ id, root, configDir: "", configFile: "" });
    const info = (id: string, accountId: string | null) => ({
      id,
      accountId,
      extraUsageEnabled: null,
      authOk: accountId !== null,
      skills: [],
    });
    const scan = {
      exclaves: [exclave("work", "/h/work"), exclave("deep", "/h/work/deep"), exclave("default", "/h")],
      info: [info("work", "org:work"), info("deep", null), info("default", "org:home")],
      rejected: [],
    };
    let codex: { agent: "codex"; accountId: string | null; authOk: boolean } | null = {
      agent: "codex",
      accountId: "codex:a:u",
      authOk: true,
    };
    const accountOf = sessionAccountOf(
      () => scan,
      () => codex,
    );
    const t = table();
    const kind = (value: string) => ({ "agent.kind": { value, at: 1, scope: "conversation" as const } });
    for (const id of ["%1", "%2", "%3"]) t.tags.set(id, kind("claude"));
    t.tags.set("%4", kind("codex"));
    const entries = [
      pane("%1", { path: "/h/work/r" }),
      pane("%2", { path: "/h/work/deep/r" }),
      pane("%3", { path: "/elsewhere" }),
      pane("%4", { path: "/h/work/r" }),
      pane("%5", { path: "/h/work/r" }),
      { ...pane("x", { path: "/h/work" }), id: undefined },
    ];
    // Signed out ("deep") names none; outside every root is `default`'s. No `agent.kind` (a Codex pane of ours before
    // its first event) names none either: by folder it would read as a Claude account.
    expect(appSessionView(t.source, entries, accountOf).map((e) => e.accountId)).toEqual([
      "org:work",
      undefined,
      "org:home",
      "codex:a:u",
      undefined,
      undefined,
    ]);
    codex = null;
    expect(appSessionView(t.source, entries, accountOf)[3]?.accountId).toBeUndefined();
    // No table: no session's agent is known.
    expect(appSessionView(undefined, entries, accountOf).map((e) => e.accountId)).toEqual(entries.map(() => undefined));
  });
});

describe("the session generation", () => {
  const generation = (t: ReturnType<typeof table>, prepare?: () => Promise<void>) =>
    createSessionGeneration({
      seed: 1_763_000_000_000,
      view: (sessions) => appSessionView(t.source, sessions),
      ...(prepare === undefined ? {} : { prepare }),
    });
  const SEED = 1_763_000_000_000;
  const kind = (at: number): Record<string, SessionTag> => ({
    "agent.kind": { value: "claude", at, scope: "conversation" },
  });

  test("starts at its seed and holds while nothing moves", async () => {
    const t = table();
    const sg = generation(t);
    t.views.set("%1", processView("busy"));
    t.tags.set("%1", kind(1));
    expect(await sg.observe([pane("%1")])).toBe(SEED);
    expect(await sg.observe([pane("%1")])).toBe(SEED);
  });

  test("bumps once per change a sessions reply would show, a clock restamp included", async () => {
    const t = table();
    const sg = generation(t);
    let expected = SEED;
    const step = async (sessions: readonly SessionEntry[], change: () => void): Promise<void> => {
      change();
      expected += 1;
      expect(await sg.observe(sessions)).toBe(expected);
      expect(await sg.observe(sessions)).toBe(expected);
    };
    t.views.set("%1", processView("busy"));
    await sg.observe([pane("%1")]);
    await step([pane("%1")], () => t.views.set("%1", processView("idle")));
    await step([pane("%1")], () => t.views.set("%1", processView("idle", { turnEnded: true })));
    // Back to the same state within a beat: a new `since`, which the reply would show.
    await step([pane("%1")], () => t.views.set("%1", processView("busy", { since: 2_000 })));
    await step([pane("%1")], () => t.views.set("%1", processView("idle", { turnEnded: true, since: 3_000 })));
    await step([pane("%1")], () =>
      t.views.set("%1", processView("needs-input", { reason: "permission", since: 4_000 })),
    );
    await step([pane("%1")], () => t.views.set("%1", processView("needs-input", { reason: "question", since: 4_000 })));
    await step([pane("%1")], () => t.tags.set("%1", { "owner.label": { value: "a", at: 1, scope: "conversation" } }));
    await step([pane("%1")], () => t.tags.set("%1", { "owner.label": { value: "b", at: 1, scope: "conversation" } }));
    await step([pane("%1")], () => t.tags.set("%1", { "owner.label": { value: "b", at: 5, scope: "conversation" } }));
    await step([pane("%1")], () =>
      t.views.set("%1", processView("needs-input", { reason: "question", since: 4_000, plan: [0, 2] })),
    );
    await step([pane("%1")], () =>
      t.views.set("%1", processView("needs-input", { reason: "question", since: 4_000, plan: [1, 2] })),
    );
    await step([pane("%1"), pane("%2")], () => {});
    await step([pane("%1", { taskId: "t-1" }), pane("%2")], () => {});
    await step([pane("%2")], () => {});
  });

  test("a reordering of the same tags is no change", async () => {
    const t = table();
    const sg = generation(t);
    const a: SessionTag = { value: "x", at: 1, scope: "conversation" };
    const b: SessionTag = { value: "y", at: 2, scope: "conversation" };
    t.tags.set("%1", { "adapter.a.k": a, "adapter.b.k": b });
    expect(await sg.observe([pane("%1")])).toBe(SEED);
    t.tags.set("%1", { "adapter.b.k": b, "adapter.a.k": a });
    expect(await sg.observe([pane("%1")])).toBe(SEED);
  });

  test("sweeps the table before each read, and a failed sweep is no failure", async () => {
    const t = table();
    let sweeps = 0;
    let fail = false;
    const sg = generation(t, async () => {
      sweeps += 1;
      if (fail) throw new Error("tmux gone");
      t.tags.set("%1", kind(sweeps));
    });
    expect(await sg.observe([pane("%1")])).toBe(SEED);
    // The sweep itself surfaced a tag: seen in this very read.
    expect(await sg.observe([pane("%1")])).toBe(SEED + 1);
    fail = true;
    expect(await sg.observe([pane("%1")])).toBe(SEED + 1);
    expect(sweeps).toBe(3);
  });
});
