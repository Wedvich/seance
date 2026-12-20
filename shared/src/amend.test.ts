import { describe, expect, test } from "bun:test";
import {
  amendedFields,
  amendedPromptFits,
  amendSpec,
  appendToPrompt,
  applyDepsChange,
  depsBasis,
  isPromptBasis,
  promptBasis,
} from "./amend.ts";
import {
  ATTACHMENT_LIMITS,
  REPEAT_LIMITS,
  SUCCESSOR_PROMPT_BYTES,
  TASK_REQUEST_LIMITS,
  type Repeat,
  type TaskSpec,
} from "./types.ts";

const BASIS = "a".repeat(64);

function spec(fields: Partial<TaskSpec> = {}): TaskSpec {
  return { repo: "github.com/acme/app", mode: "worktree", prompt: "do it", ...fields };
}

const ATTACHMENT = {
  id: "0b6f0c9e-1a2b-4c3d-8e9f-000000000001",
  name: "shot.png",
  type: "image/png",
  size: 1024,
  hash: "A".repeat(43),
} as const;

describe("promptBasis", () => {
  test("is SHA-256 of the UTF-8 text in lowercase hex, an absent prompt hashing as empty", async () => {
    // The well-known digest of the empty string.
    const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    expect(await promptBasis(undefined)).toBe(empty);
    expect(await promptBasis("")).toBe(empty);
    const basis = await promptBasis("do it");
    expect(isPromptBasis(basis)).toBe(true);
    expect(basis).not.toBe(await promptBasis("do it "));
    expect(await promptBasis("blåbær")).toBe(await promptBasis("blåbær"));
  });

  test("isPromptBasis takes 64 lowercase hex characters only", () => {
    expect(isPromptBasis(BASIS)).toBe(true);
    expect(isPromptBasis("A".repeat(64))).toBe(false);
    expect(isPromptBasis("a".repeat(65))).toBe(false);
    expect(isPromptBasis(7)).toBe(false);
  });
});

describe("appendToPrompt", () => {
  test("joins after a blank line, and is the text alone on an empty or absent prompt", () => {
    expect(appendToPrompt("do it", "also")).toBe("do it\n\nalso");
    expect(appendToPrompt("", "also")).toBe("also");
    expect(appendToPrompt(undefined, "also")).toBe("also");
  });
});

describe("amendedPromptFits", () => {
  test("holds a create's cap in UTF-16 units, the smaller one beside attachments", () => {
    expect(amendedPromptFits("x".repeat(TASK_REQUEST_LIMITS.prompt), spec())).toBe(true);
    expect(amendedPromptFits("x".repeat(TASK_REQUEST_LIMITS.prompt + 1), spec())).toBe(false);
    const attached = spec({ attachments: [ATTACHMENT] });
    expect(amendedPromptFits("x".repeat(ATTACHMENT_LIMITS.prompt), attached)).toBe(true);
    expect(amendedPromptFits("x".repeat(ATTACHMENT_LIMITS.prompt + 1), attached)).toBe(false);
  });

  test("holds the UTF-8 byte bound too, which three-byte characters reach under the unit cap", () => {
    // "€" is one UTF-16 unit and three UTF-8 bytes.
    const fits = Math.floor(SUCCESSOR_PROMPT_BYTES / 3);
    expect(amendedPromptFits("€".repeat(fits), spec())).toBe(true);
    expect(amendedPromptFits("€".repeat(fits + 1), spec())).toBe(false);
    expect(fits + 1).toBeLessThanOrEqual(TASK_REQUEST_LIMITS.prompt);
  });
});

describe("amendSpec", () => {
  test("appends after a blank line, or replaces", () => {
    expect(amendSpec(spec(), { taskId: "t", prompt: { mode: "append", text: "also" }, basis: BASIS })).toEqual(
      spec({ prompt: "do it\n\nalso" }),
    );
    expect(amendSpec(spec(), { taskId: "t", prompt: { mode: "replace", text: "new" }, basis: BASIS })).toEqual(
      spec({ prompt: "new" }),
    );
  });

  test("a replace with nothing drops the prompt", () => {
    const amended = amendSpec(spec(), { taskId: "t", prompt: { mode: "replace", text: "" }, basis: BASIS });
    expect(amended).toEqual({ repo: "github.com/acme/app", mode: "worktree" });
  });

  test("sets a field, keeps an absent one, and drops a null one", () => {
    const before = spec({ title: "t", model: "opus", effort: "high" });
    expect(amendSpec(before, { taskId: "t", title: "renamed", model: null })).toEqual({
      repo: "github.com/acme/app",
      mode: "worktree",
      prompt: "do it",
      title: "renamed",
      effort: "high",
    });
    expect(amendSpec(before, { taskId: "t", title: null, effort: null })).toEqual({
      repo: "github.com/acme/app",
      mode: "worktree",
      prompt: "do it",
      model: "opus",
    });
  });

  test("a successor takes an append only", () => {
    const succeeds = {
      task: "pred",
      account: "org:a",
      at: { deviceId: "a", exclave: "main", clone: "app" },
      trigger: "manual",
    } as const;
    const successor = spec({ succeeds });
    expect(amendSpec(successor, { taskId: "t", prompt: { mode: "replace", text: "x" }, basis: BASIS })).toBe(
      "append_only",
    );
    expect(amendSpec(successor, { taskId: "t", prompt: { mode: "append", text: "x" }, basis: BASIS })).toEqual(
      spec({ succeeds, prompt: "do it\n\nx" }),
    );
    // The fields beside the prompt are its own to change.
    expect(amendSpec(successor, { taskId: "t", title: "t" })).toEqual(spec({ succeeds, title: "t" }));
  });

  test("effort max on a Codex model that does not take it is agent_unsupported, whatever else the amendment names", () => {
    const codex = spec({ agent: "codex", autonomy: "auto", effort: "high", model: "gpt-5-codex" });
    expect(amendSpec(codex, { taskId: "t", effort: "max" })).toBe("agent_unsupported");
    expect(amendSpec(codex, { taskId: "t", title: "t", effort: "max" })).toBe("agent_unsupported");
    // On a model that takes it, `max` lands; moving a `max` task to one that does not is refused, and back is not.
    const listed = spec({ agent: "codex", autonomy: "auto", effort: "high" });
    expect(amendSpec(listed, { taskId: "t", effort: "max" })).toEqual({ ...listed, effort: "max" });
    const atMax = spec({ agent: "codex", autonomy: "auto", effort: "max" });
    expect(amendSpec(atMax, { taskId: "t", model: "gpt-5-codex" })).toBe("agent_unsupported");
    expect(amendSpec(atMax, { taskId: "t", model: "gpt-5-codex", effort: "xhigh" })).toMatchObject({
      model: "gpt-5-codex",
      effort: "xhigh",
    });
    expect(amendSpec({ ...atMax, model: "gpt-5-codex" }, { taskId: "t", model: null })).toEqual(atMax);
    expect(amendSpec(codex, { taskId: "t", effort: "xhigh" })).toEqual({ ...codex, effort: "xhigh" });
    expect(amendSpec(codex, { taskId: "t", effort: null })).toEqual(
      spec({ agent: "codex", autonomy: "auto", model: "gpt-5-codex" }),
    );
    expect(amendSpec(spec(), { taskId: "t", effort: "max" })).toEqual(spec({ effort: "max" }));
    // A family resolves at launch to a version the table may not hold, so it takes no `max`.
    expect(amendSpec(atMax, { taskId: "t", model: "astra" })).toBe("agent_unsupported");
    expect(amendSpec({ ...listed, model: "astra" }, { taskId: "t", effort: "max" })).toBe("agent_unsupported");
  });

  test("an amended prompt past its bound is prompt_too_long, the joining blank line counted", () => {
    const max = TASK_REQUEST_LIMITS.prompt;
    const full = spec({ prompt: "x".repeat(max - 3) });
    expect(amendSpec(full, { taskId: "t", prompt: { mode: "append", text: "y" }, basis: BASIS })).toEqual(
      spec({ prompt: `${"x".repeat(max - 3)}\n\ny` }),
    );
    expect(amendSpec(full, { taskId: "t", prompt: { mode: "append", text: "yy" }, basis: BASIS })).toBe(
      "prompt_too_long",
    );
    const attached = spec({ attachments: [ATTACHMENT] });
    expect(
      amendSpec(attached, {
        taskId: "t",
        prompt: { mode: "replace", text: "x".repeat(ATTACHMENT_LIMITS.prompt + 1) },
        basis: BASIS,
      }),
    ).toBe("prompt_too_long");
  });

  test("keeps every other field, sentinel-bearing ones included", () => {
    const before = spec({
      attachments: [ATTACHMENT],
      requires: ["atlas"],
      deps: [{ task: "a", after: "done" }],
      pin: { deviceId: "d", account: "org:a" },
      avoid: ["e"],
      autonomy: "steer",
    });
    const amended = amendSpec(before, {
      taskId: "t",
      prompt: { mode: "append", text: "also" },
      basis: BASIS,
      effort: "max",
    });
    expect(amended).toEqual({ ...before, prompt: "do it\n\nalso", effort: "max" });
  });
});

describe("amendSpec, notBefore", () => {
  test("sets, moves and clears it", () => {
    const set = amendSpec(spec(), { taskId: "t", notBefore: 5 });
    expect(set).toEqual(spec({ notBefore: 5 }));
    expect(amendSpec(spec({ notBefore: 5 }), { taskId: "t", notBefore: 9 })).toEqual(spec({ notBefore: 9 }));
    expect(amendSpec(spec({ notBefore: 5 }), { taskId: "t", title: "x" })).toEqual(spec({ notBefore: 5, title: "x" }));
    const cleared = amendSpec(spec({ notBefore: 5 }), { taskId: "t", notBefore: null });
    expect(cleared).toEqual(spec());
    expect(cleared).not.toHaveProperty("notBefore");
  });
});

describe("amendSpec, ownerTags", () => {
  test("merges the owner's keys alone, clears one with an empty string, and leaves every other tag and field", () => {
    const base = spec({ tags: { "creator.ref": "linear:ENG-1", "owner.label": "mine" } });
    expect(amendSpec(base, { taskId: "t", ownerTags: { label: "yours", note: "n" } })).toEqual(
      spec({ tags: { "creator.ref": "linear:ENG-1", "owner.label": "yours", "owner.note": "n" } }),
    );
    expect(amendSpec(base, { taskId: "t", ownerTags: { label: "" } })).toEqual(
      spec({ tags: { "creator.ref": "linear:ENG-1" } }),
    );
    const cleared = amendSpec(spec({ tags: { "owner.label": "mine" } }), { taskId: "t", ownerTags: { label: "" } });
    expect(cleared).toEqual(spec());
    expect(cleared).not.toHaveProperty("tags");
  });

  test("a bare ref key lands as owner.ref and never touches creator.ref", () => {
    const base = spec({ tags: { "creator.ref": "linear:ENG-1" } });
    expect(amendSpec(base, { taskId: "t", ownerTags: { ref: "linear:ENG-2" } })).toEqual(
      spec({ tags: { "creator.ref": "linear:ENG-1", "owner.ref": "linear:ENG-2" } }),
    );
  });

  test("a third owner key is tags_full, the existing ones counted", () => {
    const base = spec({ tags: { "owner.a": "1", "owner.b": "2" } });
    expect(amendSpec(base, { taskId: "t", ownerTags: { c: "3" } })).toBe("tags_full");
    expect(amendSpec(base, { taskId: "t", ownerTags: { a: "9" } })).toEqual(
      spec({ tags: { "owner.a": "9", "owner.b": "2" } }),
    );
  });
});

describe("amendSpec, repeat", () => {
  const repeat: Repeat = {
    start: "2026-12-07T09:00:00",
    timeZone: "Europe/Oslo",
    recurrenceRules: [{ frequency: "daily" }],
  };
  const succeeds = {
    task: "t-old",
    account: "org:a",
    at: { deviceId: "a", exclave: "x", clone: "app" },
    trigger: "manual",
  } as const;

  test("sets, replaces and clears the rule; a clear drops the series' prompt and keeps series and failures", () => {
    expect(amendSpec(spec(), { taskId: "t", repeat })).toEqual(spec({ repeat }));
    const daily2 = { ...repeat, recurrenceRules: [{ frequency: "daily" as const, interval: 2 }] };
    expect(amendSpec(spec({ repeat }), { taskId: "t", repeat: daily2 })).toEqual(spec({ repeat: daily2 }));
    const successor = spec({ repeat, series: "s", failures: 1, succeeds, seriesPrompt: "check" });
    expect(amendSpec(successor, { taskId: "t", repeat: null })).toEqual(spec({ series: "s", failures: 1, succeeds }));
  });

  test("goes beside ownerTags, both applied", () => {
    expect(amendSpec(spec(), { taskId: "t", repeat, ownerTags: { label: "nightly" } })).toEqual(
      spec({ repeat, tags: { "owner.label": "nightly" } }),
    );
  });

  test("a rule is refused beside attachments, on a successor that did not repeat, and past the series' prompt bound", () => {
    expect(amendSpec(spec({ attachments: [ATTACHMENT] }), { taskId: "t", repeat })).toBe("repeat_invalid");
    expect(amendSpec(spec({ succeeds }), { taskId: "t", repeat })).toBe("repeat_invalid");
    const long = spec({ prompt: "p".repeat(REPEAT_LIMITS.prompt + 1) });
    expect(amendSpec(long, { taskId: "t", repeat })).toBe("repeat_invalid");
    // Three-byte text under the unit bound still passes the byte bound.
    const wide = spec({ prompt: "€".repeat(REPEAT_LIMITS.prompt) });
    expect(amendSpec(wide, { taskId: "t", repeat })).toBe("repeat_invalid");
    expect(amendSpec(spec({ prompt: "p".repeat(REPEAT_LIMITS.prompt) }), { taskId: "t", repeat })).not.toBeTypeOf(
      "string",
    );
  });

  test("a repeating task's prompt amend meets the series' bounds: alone on a run, shared on a successor", () => {
    expect(amendedPromptFits("p".repeat(REPEAT_LIMITS.prompt), { repeat })).toBe(true);
    expect(amendedPromptFits("p".repeat(REPEAT_LIMITS.prompt + 1), { repeat })).toBe(false);
    const seriesPrompt = "s".repeat(REPEAT_LIMITS.promptBytes);
    const room = REPEAT_LIMITS.successorBytes - REPEAT_LIMITS.promptBytes;
    expect(amendedPromptFits("p".repeat(room), { repeat, succeeds, seriesPrompt })).toBe(true);
    expect(amendedPromptFits("p".repeat(room + 1), { repeat, succeeds, seriesPrompt })).toBe(false);
  });
});

describe("amendedFields", () => {
  test("names ownerTags, never its keys or values", () => {
    expect(amendedFields({ taskId: "t", ownerTags: { label: "secret" } })).toEqual(["ownerTags"]);
  });

  test("names notBefore, never its time", () => {
    expect(amendedFields({ taskId: "t", notBefore: 123 })).toEqual(["notBefore"]);
    expect(amendedFields({ taskId: "t", notBefore: null })).toEqual(["notBefore"]);
  });

  test("names the fields an amendment carries, null ones too, never a value", () => {
    expect(amendedFields({ taskId: "t", title: null, effort: "max" })).toEqual(["title", "effort"]);
    expect(amendedFields({ taskId: "t", prompt: { mode: "append", text: "secret" }, basis: BASIS })).toEqual([
      "prompt",
    ]);
  });

  test("names deps, never an id", () => {
    expect(amendedFields({ taskId: "t", deps: { list: [{ task: "secret", after: "done" }], basis: BASIS } })).toEqual([
      "deps",
    ]);
  });
});

describe("depsBasis", () => {
  test("hashes the list in order, task and after only; none hashes as the empty list", async () => {
    const one = { task: "a", after: "done" } as const;
    const two = { task: "b", after: "opened" } as const;
    expect(await depsBasis(undefined)).toBe(await depsBasis([]));
    expect(await depsBasis([one, two])).not.toBe(await depsBasis([two, one]));
    expect(await depsBasis([one])).not.toBe(await depsBasis([{ ...one, after: "merged" }]));
    expect(isPromptBasis(await depsBasis([one]))).toBe(true);
  });
});

describe("applyDepsChange", () => {
  const held = [
    { task: "a", after: "done" },
    { task: "b", after: "opened" },
    { task: "c", after: "merged" },
  ] as const;

  test("drops the named edges, changes an added edge's when in place, and appends new ones last", () => {
    expect(
      applyDepsChange(held, {
        add: [
          { task: "d", after: "opened" },
          { task: "b", after: "done" },
        ],
        drop: ["a"],
      }),
    ).toEqual([
      { task: "b", after: "done" },
      { task: "c", after: "merged" },
      { task: "d", after: "opened" },
    ]);
    expect(applyDepsChange(undefined, { add: [{ task: "a", after: "done" }] })).toEqual([{ task: "a", after: "done" }]);
    expect(applyDepsChange(held, { drop: ["nobody"] })).toEqual(held);
  });

  test("a replace is the whole list, whatever was held", () => {
    expect(applyDepsChange(held, { replace: [] })).toEqual([]);
    expect(applyDepsChange(undefined, { replace: [{ task: "z", after: "done" }] })).toEqual([
      { task: "z", after: "done" },
    ]);
  });
});

describe("amendSpec, deps", () => {
  test("sets the list, an empty one clearing the field; the rest of the spec is kept", () => {
    const held = spec({ deps: [{ task: "a", after: "done" }], title: "t" });
    expect(amendSpec(held, { taskId: "t", deps: { list: [{ task: "b", after: "opened" }], basis: BASIS } })).toEqual({
      ...held,
      deps: [{ task: "b", after: "opened" }],
    });
    const cleared = amendSpec(held, { taskId: "t", deps: { list: [], basis: BASIS } });
    expect(cleared).toEqual(spec({ title: "t" }));
    expect(cleared).not.toHaveProperty("deps");
  });

  test("an amendment without deps leaves them as they are", () => {
    const held = spec({ deps: [{ task: "a", after: "done" }] });
    expect(amendSpec(held, { taskId: "t", title: "x" })).toEqual({ ...held, title: "x" });
  });
});
