import { describe, expect, test } from "bun:test";
import { depsBasis, promptBasis } from "./amend.ts";
import { codexRefusalText } from "./codex.ts";
import {
  AMEND_CLIENT_REFUSALS,
  parseAmendDraft,
  sendAmend,
  type AmendDraft,
  type AmendSender,
} from "./amend-client.ts";
import type { StoreRefusal, TaskLookup } from "./app-client.ts";
import {
  TASK_SPEC_LIMITS,
  type AmendRequest,
  type Task,
  type TaskDep,
  type TaskReply,
  type TaskSpec,
} from "./types.ts";

function task(prompt: string | undefined): Task {
  return {
    id: "t-1",
    spec: { repo: "github.com/acme/app", mode: "worktree", ...(prompt === undefined ? {} : { prompt }) },
    state: "queued",
    createdAt: 1,
  };
}

/** A client whose store and leader answer from scripts, recording every call. */
function client(
  reads: readonly (TaskLookup | StoreRefusal | null)[],
  answers: readonly (TaskReply | null)[],
): AmendSender & { readonly sent: AmendRequest[]; readonly reads: number } {
  const sent: AmendRequest[] = [];
  let read = 0;
  let answered = 0;
  return {
    sent,
    get reads() {
      return read;
    },
    getTask: async () => reads[Math.min(read++, reads.length - 1)] ?? null,
    amend: async (request) => {
      sent.push(request);
      return answers[Math.min(answered++, answers.length - 1)] ?? null;
    },
  };
}

const found = (prompt: string | undefined): TaskLookup => ({ ok: true, task: { version: 1, task: task(prompt) } });
const landed: TaskReply = { task: task("do it\n\nalso") };
const changed: TaskReply = { ok: false, code: "prompt_changed", message: "moved" };
const append = { taskId: "t-1", prompt: { mode: "append", text: "also" } } as const satisfies AmendDraft;

describe("sendAmend", () => {
  test("a draft with no prompt is sent as it is, with no read", async () => {
    const c = client([], [landed]);
    expect(await sendAmend(c, { taskId: "t-1", title: "x" })).toEqual(landed);
    expect(c.reads).toBe(0);
    expect(c.sent).toEqual([{ taskId: "t-1", title: "x" }]);
  });

  test("a draft naming its own basis is sent with it, with no read", async () => {
    const c = client([], [landed]);
    const basis = await promptBasis("mine");
    await sendAmend(c, { ...append, basis });
    expect(c.reads).toBe(0);
    expect(c.sent).toEqual([{ ...append, basis }]);
  });

  test("a prompt without a basis reads the task and names the prompt it holds", async () => {
    const c = client([found("do it")], [landed]);
    expect(await sendAmend(c, append)).toEqual(landed);
    expect(c.sent).toEqual([{ ...append, basis: await promptBasis("do it") }]);
  });

  test("prompt_changed is sent again on the prompt read afresh, three times in all", async () => {
    const c = client([found("one"), found("two"), found("three"), found("four")], [changed]);
    expect(await sendAmend(c, append)).toEqual(changed);
    expect(c.reads).toBe(3);
    expect(c.sent.map((r) => r.basis)).toEqual([
      await promptBasis("one"),
      await promptBasis("two"),
      await promptBasis("three"),
    ]);

    const settles = client([found("one"), found("two")], [changed, landed]);
    expect(await sendAmend(settles, append)).toEqual(landed);
    expect(settles.sent).toHaveLength(2);
  });

  test("another refusal and a lost answer are never sent again: a lost one may have landed", async () => {
    const refused: TaskReply = { ok: false, code: "placed", message: "placed" };
    const r = client([found("do it")], [refused]);
    expect(await sendAmend(r, append)).toEqual(refused);
    expect(r.sent).toHaveLength(1);

    const lost = client([found("do it")], [null]);
    expect(await sendAmend(lost, append)).toBeNull();
    expect(lost.sent).toHaveLength(1);
  });

  test("a read that fails sends nothing, and says why", async () => {
    const cases: readonly [TaskLookup | StoreRefusal | null, keyof typeof AMEND_CLIENT_REFUSALS][] = [
      [null, "unread"],
      [{ ok: false, code: "rate_limited" }, "unread"],
      [{ ok: true, task: null }, "task_not_found"],
      [{ ok: true, task: { key: "task:t-1", version: 1, reason: "unopenable" } }, "unreadable"],
    ];
    for (const [read, code] of cases) {
      const c = client([read], [landed]);
      // oxlint-disable-next-line no-await-in-loop -- one case at a time
      expect(await sendAmend(c, append)).toEqual({ ok: false, code, message: AMEND_CLIENT_REFUSALS[code] });
      expect(c.sent).toEqual([]);
    }
  });

  test("effort max on a Codex model that does not take it is refused unsent, in codexRefusalText's words", async () => {
    const codexOn = (fields: Partial<TaskSpec>): TaskLookup => ({
      ok: true,
      task: {
        version: 1,
        task: { ...task("do it"), spec: { ...task("do it").spec, agent: "codex", autonomy: "auto", ...fields } },
      },
    });
    const codex = codexOn({ model: "gpt-5-codex" });
    for (const draft of [
      { taskId: "t-1", effort: "max" },
      { ...append, effort: "max" },
      { ...append, basis: "a".repeat(64), effort: "max" },
    ] satisfies AmendDraft[]) {
      const c = client([codex], [landed]);
      // oxlint-disable-next-line no-await-in-loop -- one case at a time
      expect(await sendAmend(c, draft)).toEqual({
        ok: false,
        code: "agent_unsupported",
        message: `${codexRefusalText("effort max")}, so nothing was sent`,
      });
      expect(c.sent).toEqual([]);
    }

    const high = client([codex], [landed]);
    expect(await sendAmend(high, { taskId: "t-1", effort: "high" })).toEqual(landed);
    expect(high.reads).toBe(0);

    const claude = client([found("do it")], [landed]);
    expect(await sendAmend(claude, { taskId: "t-1", effort: "max" })).toEqual(landed);

    // On a model that takes it, `max` is sent after the read.
    const listed = client([codexOn({})], [landed]);
    expect(await sendAmend(listed, { taskId: "t-1", effort: "max" })).toEqual(landed);
    expect(listed.reads).toBe(1);
    expect(claude.reads).toBe(1);
    expect(claude.sent).toEqual([{ taskId: "t-1", effort: "max" }]);

    const unread = client([null], [landed]);
    expect(await sendAmend(unread, { taskId: "t-1", effort: "max" })).toMatchObject({ code: "unread" });
    expect(unread.sent).toEqual([]);
  });
});

describe("sendAmend, deps", () => {
  const holding = (deps: readonly TaskDep[] | undefined, prompt = "do it"): TaskLookup => ({
    ok: true,
    task: {
      version: 1,
      task: { ...task(prompt), spec: { ...task(prompt).spec, ...(deps === undefined ? {} : { deps }) } },
    },
  });
  const a = { task: "a", after: "done" } as const;
  const b = { task: "b", after: "opened" } as const;
  const depsMoved: TaskReply = { ok: false, code: "deps_changed", message: "moved" };

  test("the change is applied to the list read, and sent with that list's basis", async () => {
    const c = client([holding([a])], [landed]);
    expect(await sendAmend(c, { taskId: "t-1", deps: { add: [b] } })).toEqual(landed);
    expect(c.sent).toEqual([{ taskId: "t-1", deps: { list: [a, b], basis: await depsBasis([a]) } }]);

    const dropped = client([holding([a, b])], [landed]);
    await sendAmend(dropped, { taskId: "t-1", deps: { drop: ["a"] } });
    expect(dropped.sent[0]?.deps).toEqual({ list: [b], basis: await depsBasis([a, b]) });

    const replaced = client([holding(undefined)], [landed]);
    await sendAmend(replaced, { taskId: "t-1", deps: { replace: [] } });
    expect(replaced.sent[0]?.deps).toEqual({ list: [], basis: await depsBasis([]) });
  });

  test("deps_changed re-applies the change to the list read afresh, three times in all; a lost answer is never resent", async () => {
    const c = client([holding([a]), holding([b]), holding([]), holding([a, b])], [depsMoved]);
    expect(await sendAmend(c, { taskId: "t-1", deps: { drop: ["a"] } })).toEqual(depsMoved);
    expect(c.sent.map((r) => r.deps)).toEqual([
      { list: [], basis: await depsBasis([a]) },
      { list: [b], basis: await depsBasis([b]) },
      { list: [], basis: await depsBasis([]) },
    ]);

    const lost = client([holding([a])], [null]);
    expect(await sendAmend(lost, { taskId: "t-1", deps: { drop: ["a"] } })).toBeNull();
    expect(lost.sent).toHaveLength(1);
  });

  test("a prompt_changed answering a deps-only draft is not resent: nothing it read moved", async () => {
    const c = client([holding([a])], [changed]);
    expect(await sendAmend(c, { taskId: "t-1", deps: { add: [b] } })).toEqual(changed);
    expect(c.sent).toHaveLength(1);
  });

  test("one read serves a prompt append and a deps change together", async () => {
    const c = client([holding([a], "first")], [landed]);
    await sendAmend(c, { ...append, deps: { add: [b] } });
    expect(c.reads).toBe(1);
    expect(c.sent).toEqual([
      { ...append, basis: await promptBasis("first"), deps: { list: [a, b], basis: await depsBasis([a]) } },
    ]);
  });

  test("a change that would leave more than the limit is refused unsent", async () => {
    const full = Array.from({ length: TASK_SPEC_LIMITS.deps }, (_, i) => ({ task: `t${i}`, after: "done" }) as const);
    const c = client([holding(full)], [landed]);
    expect(await sendAmend(c, { taskId: "t-1", deps: { add: [b] } })).toEqual({
      ok: false,
      code: "deps_full",
      message: AMEND_CLIENT_REFUSALS.deps_full,
    });
    expect(c.sent).toEqual([]);
    const swapped = client([holding(full)], [landed]);
    expect(await sendAmend(swapped, { taskId: "t-1", deps: { add: [b], drop: ["t0"] } })).toEqual(landed);
  });

  test("a read that fails sends nothing", async () => {
    const c = client([null], [landed]);
    expect(await sendAmend(c, { taskId: "t-1", deps: { drop: ["a"] } })).toMatchObject({ code: "unread" });
    expect(c.sent).toEqual([]);
  });
});

describe("parseAmendDraft", () => {
  test("takes a deps change alone or beside other fields, built afresh", () => {
    const add = { taskId: "t-1", deps: { add: [{ task: "a", after: "done" }] } } as const;
    expect(parseAmendDraft(add)).toEqual(add);
    expect(parseAmendDraft({ ...append, deps: { drop: ["a"] } })).toEqual({ ...append, deps: { drop: ["a"] } });
    expect(parseAmendDraft({ taskId: "t-1", deps: { replace: [] } })).toEqual({ taskId: "t-1", deps: { replace: [] } });
  });

  test("refuses a malformed change", () => {
    const edge = { task: "a", after: "done" } as const;
    for (const deps of [
      {},
      { add: [] },
      { drop: [] },
      { replace: [], add: [edge] },
      { replace: [], drop: ["a"] },
      { add: [edge], drop: ["a"] },
      { add: [edge, { ...edge, after: "opened" }] },
      { drop: ["a", "a"] },
      { add: [{ task: "", after: "agent" }] },
      { add: [{ task: "a", after: "later" }] },
      { add: [edge], extra: true },
      { drop: [""] },
      [edge],
    ]) {
      expect(parseAmendDraft({ taskId: "t-1", deps })).toBeNull();
    }
  });

  test("takes a prompt with or without a basis, and drops no field it carries", () => {
    expect(parseAmendDraft(append)).toEqual(append);
    const basis = "b".repeat(64);
    expect(parseAmendDraft({ ...append, basis })).toEqual({ ...append, basis });
    expect(parseAmendDraft({ taskId: "t-1", effort: null })).toEqual({ taskId: "t-1", effort: null });
  });

  test("refuses ownerTags: the owner's labels come from the PWA alone", () => {
    expect(parseAmendDraft({ taskId: "t-1", ownerTags: { label: "x" } })).toBeNull();
    expect(parseAmendDraft({ ...append, ownerTags: { label: "x" } })).toBeNull();
  });

  test("holds the leader parser's other rules", () => {
    expect(parseAmendDraft({ taskId: "t-1", basis: "b".repeat(64), title: "x" })).toBeNull();
    expect(parseAmendDraft({ ...append, basis: "nope" })).toBeNull();
    expect(parseAmendDraft({ ...append, prompt: { mode: "append", text: " " } })).toBeNull();
    expect(parseAmendDraft({ taskId: "t-1" })).toBeNull();
    expect(parseAmendDraft("t-1")).toBeNull();
  });
});
