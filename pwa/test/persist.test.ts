import { beforeEach, describe, expect, test } from "bun:test";
import { ATTACHMENT_LIMITS, CODEX_MODELS, parseTask } from "@seance/shared";
// Type-only, so erased: the module itself loads below, after the localStorage fake.
import type { HeldTask } from "../src/state.ts";
import { mintFileKey, type PickedFile } from "../src/attachments.ts";

/**
 * localStorage is an external boundary Bun does not provide, so it is faked here
 * rather than injected into the module under test. Installed before importing
 * persist.ts, which reads the global lazily but would otherwise throw on load.
 */
const store = new Map<string, string>();

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  },
});

const {
  dropFormAttachments,
  dropLegacyHeld,
  dropLegacyHidden,
  dropLegacyPending,
  FORM_FILES_FRESH_MS,
  readForm,
  readFormAttachments,
  readFormFiles,
  readHeld,
  readWorkColumn,
  trackFormAttachments,
  trackFormFiles,
  trackHeld,
  writeForm,
  writeFormFiles,
  writeHeld,
  writeWorkColumn,
} = await import("../src/persist.ts");
const { fileKeyTime, STORED_MAX_AGE_MS } = await import("../src/attachments.ts");
const { DEFAULT_FORM, HELD_MAX, HELD_MAX_AGE_MS, WORKTREE_REPOS_MAX } = await import("../src/state.ts");

beforeEach(() => store.clear());

const TASK = "3f1c2b7e-9d4a-4c1e-8a55-0b6f2d9e7a10";

describe("form persistence", () => {
  test("round-trips a form", () => {
    const form = {
      machine: "dev-1",
      account: "acct-1",
      repo: "github.com/acme/app",
      prompt: "port the pane",
      worktree: false,
      worktreeByRepo: { "github.com/acme/app": false, "github.com/acme/ops": true },
      agent: "claude",
      model: "fable",
      effort: "xhigh",
      after: [{ task: TASK, after: "done" }],
      until: "reported",
      requires: ["atlas", "gpu-2"],
    } as const;
    writeForm(form);
    expect(readForm()).toEqual(form);
  });

  test("a legacy auto form reads as auto/auto: autoRepo becomes repo, a saved machineId is not a pin (D2)", () => {
    store.set(
      "seance:form",
      JSON.stringify({ machineId: "dev-1", auto: true, autoRepo: "github.com/acme/app", repos: { "dev-1": "x" } }),
    );
    expect(readForm()).toMatchObject({ machine: null, account: null, repo: "github.com/acme/app" });
  });

  test("a legacy direct-spawn form (auto false) leaves repo null: its autoRepo is stale", () => {
    store.set(
      "seance:form",
      JSON.stringify({ machineId: "dev-1", auto: false, autoRepo: "github.com/acme/app", repos: { "dev-1": "x" } }),
    );
    expect(readForm()).toMatchObject({ machine: null, account: null, repo: null });
  });

  test("a form from before authoring reads with the authoring fields at their defaults", () => {
    store.set("seance:form", JSON.stringify({ prompt: "old", worktree: true, model: "opus", effort: "high" }));
    expect(readForm()).toMatchObject({ after: [], until: "merged", prompt: "old" });
  });

  test("a saved max effort, which the picker no longer offers, reads as the default", () => {
    store.set("seance:form", JSON.stringify({ effort: "max" }));
    expect(readForm().effort).toBe(DEFAULT_FORM.effort);
  });

  test("worktreeByRepo keeps boolean entries only, the newest at most WORKTREE_REPOS_MAX, and none when malformed", () => {
    store.set(
      "seance:form",
      JSON.stringify({ worktreeByRepo: { a: true, b: "yes", c: null, constructor: false, d: false } }),
    );
    expect(readForm().worktreeByRepo).toEqual({ a: true, constructor: false, d: false });
    const many = Object.fromEntries(Array.from({ length: WORKTREE_REPOS_MAX + 5 }, (_, i) => [`r${i}`, i % 2 === 0]));
    store.set("seance:form", JSON.stringify({ worktreeByRepo: many }));
    const kept = Object.keys(readForm().worktreeByRepo);
    expect(kept).toHaveLength(WORKTREE_REPOS_MAX);
    expect(kept[0]).toBe("r5");
    for (const malformed of [[true], "on", null]) {
      store.set("seance:form", JSON.stringify({ worktreeByRepo: malformed }));
      expect(readForm().worktreeByRepo).toEqual({});
    }
  });

  test("requires is read as trait names only, once each, at most four, and as none when it is not a list", () => {
    store.set(
      "seance:form",
      JSON.stringify({ requires: ["atlas", "Atlas", 7, null, "atlas", "has space", "a", "b", "c", "d", "e"] }),
    );
    expect(readForm().requires).toEqual(["atlas", "a", "b", "c"]);
    store.set("seance:form", JSON.stringify({ requires: "atlas" }));
    expect(readForm().requires).toEqual([]);
    store.set("seance:form", JSON.stringify({ prompt: "from before traits" }));
    expect(readForm().requires).toEqual([]);
  });

  test("authoring fields are validated one by one: junk entries drop, the rest stay", () => {
    const tooMany = Array.from({ length: 20 }, () => ({ task: TASK, after: "opened" }));
    store.set(
      "seance:form",
      JSON.stringify({
        after: [{ task: "has space", after: "opened" }, { task: TASK, after: "eventually" }, 7, null, ...tooMany],
        until: "whenever",
        linearIssue: "ENG-1",
      }),
    );
    const form = readForm();
    expect(form.after).toHaveLength(16);
    expect(form.after.every((dep) => dep.task === TASK && dep.after === "opened")).toBe(true);
    expect(form.until).toBe("merged");
    expect(form).not.toHaveProperty("linearIssue");
  });

  test("an older build's open batch is dropped: the form no longer authors batches", () => {
    store.set("seance:form", JSON.stringify({ prompt: "old", batch: { id: TASK, next: 3 } }));
    expect(readForm()).not.toHaveProperty("batch");
    expect(readForm().prompt).toBe("old");
  });

  test("returns the defaults with nothing stored", () => {
    expect(readForm()).toEqual(DEFAULT_FORM);
  });

  test("survives corrupt JSON", () => {
    store.set("seance:form", "{not json");
    expect(readForm()).toEqual(DEFAULT_FORM);
  });

  // A model or effort dropped from the offered list would otherwise come back as
  // an unselectable value the daemon then rejects.
  test("falls back on a model or effort this build no longer offers", () => {
    store.set("seance:form", JSON.stringify({ ...DEFAULT_FORM, model: "gpt-4", effort: "ludicrous" }));
    const form = readForm();
    expect(form.model).toBe(DEFAULT_FORM.model);
    expect(form.effort).toBe(DEFAULT_FORM.effort);
  });

  test.each(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"])(
    "remembers the family behind an older picker selection %s",
    (model) => {
      store.set("seance:form", JSON.stringify({ agent: "codex", model }));
      expect(readForm()).toMatchObject({ agent: "codex", model: model.split("-").at(-1) });
    },
  );

  test("round-trips a Codex pick: the agent is kept beside its model", () => {
    const form = { ...DEFAULT_FORM, agent: "codex", model: CODEX_MODELS[0] } as const;
    writeForm(form);
    expect(readForm()).toMatchObject({ agent: "codex", model: CODEX_MODELS[0] });
  });

  // The agent decides which list a model is read from: a model never brings its agent with it, nor keeps another's.
  test.each([
    ["a GPT model saved with no agent (an older form)", { agent: undefined, model: CODEX_MODELS[0] }],
    ["a GPT model under claude", { agent: "claude", model: CODEX_MODELS[0] }],
    ["a Claude model under codex", { agent: "codex", model: "opus" }],
    ["an agent this build does not know", { agent: "agy", model: "opus" }],
  ])("%s reads as the default pick", (_name, fields) => {
    store.set("seance:form", JSON.stringify({ ...DEFAULT_FORM, ...fields }));
    expect(readForm()).toMatchObject({ agent: DEFAULT_FORM.agent, model: DEFAULT_FORM.model });
  });

  test("ignores wrongly typed fields rather than trusting them", () => {
    store.set("seance:form", JSON.stringify({ machine: 7, account: false, repo: 3, prompt: null, worktree: "yes" }));
    expect(readForm()).toEqual({ ...DEFAULT_FORM, prompt: "" });
  });
});

describe("a desk's Work column", () => {
  test("shows until its toggle hid it, and a stored value of any other shape shows it", () => {
    expect(readWorkColumn()).toBe(true);
    writeWorkColumn(false);
    expect(readWorkColumn()).toBe(false);
    writeWorkColumn(true);
    expect(readWorkColumn()).toBe(true);
    expect(store.size).toBe(0);
    store.set("seance:work-column-hidden", "{not json");
    expect(readWorkColumn()).toBe(true);
  });
});

describe("held tasks", () => {
  const OTHER = "7b0e4c1d-2f3a-4b5c-9d6e-1a2b3c4d5e6f";
  const held = (id: string, failure: string | null = null, createdAt = 5): HeldTask => ({
    task: {
      id,
      spec: { repo: "github.com/acme/app", mode: "worktree", prompt: "port it" },
      state: "queued",
      createdAt,
    },
    files: [],
    failure,
    sending: true,
  });
  const key = (id: string): string => `seance:held:${id}`;

  test("round-trip one key per task, oldest first, with failures and never as sending", () => {
    writeHeld([], [held(OTHER, "Refused.", 7), held(TASK, null, 6)]);
    expect([...store.keys()].toSorted()).toEqual([key(TASK), key(OTHER)].toSorted());
    expect(readHeld()).toEqual([
      { ...held(TASK, null, 6), sending: false },
      { ...held(OTHER, "Refused.", 7), sending: false },
    ]);
  });

  test("write only what changed: a sending flip writes nothing, a removal clears its key", () => {
    const first = held(TASK);
    const second = held(OTHER);
    writeHeld([], [first, second]);
    store.set(key(OTHER), "written by another tab");
    writeHeld([first, second], [{ ...first, sending: false }, second]);
    expect(store.get(key(OTHER))).toBe("written by another tab");

    writeHeld([first, second], [second]);
    expect(store.has(key(TASK))).toBe(false);
  });

  // Sent as it stands, so anything this build can't parse is dropped rather than sent.
  test("skip entries that don't parse, aren't queued, or sit under another task's key", () => {
    writeHeld([], [held(TASK)]);
    const { task } = held(OTHER);
    store.set(key(OTHER), JSON.stringify({ task: { ...task, state: "running" } }));
    store.set(key("x"), JSON.stringify({ task: { id: "not a task" } }));
    store.set(key("7b0e4c1d-2f3a-4b5c-9d6e-000000000000"), JSON.stringify({ task }));
    store.set(key("junk"), "[{");
    expect(readHeld().map((entry) => entry.task.id)).toEqual([TASK]);
  });

  // Files go only to a leader verified to take them, which holding never checks.
  test("skip one carrying files, though it parses", () => {
    const ref = {
      id: "0b6f0c9e-1a2b-4c3d-8e9f-000000000000",
      name: "a.png",
      type: "image/png",
      size: 1024,
      hash: "A".repeat(43),
    };
    const { task } = held(OTHER);
    const withFiles = { ...task, spec: { ...task.spec, attachments: [ref] } };
    writeHeld([], [held(TASK)]);
    store.set(key(OTHER), JSON.stringify({ task: withFiles }));
    expect(parseTask(withFiles)).not.toBeNull();
    expect(readHeld().map((entry) => entry.task.id)).toEqual([TASK]);
  });

  // Under their own prefix, so a rolled-back build that knows only `seance:held:` never sends one without its files.
  test("one with files round-trips under its own key, each file as it stood, the bytes kept elsewhere", () => {
    const filesKey = `seance:held-files:${TASK}`;
    const before = { ...held(TASK), files: [storedFile(1, 1_500), pendingFile(2, { kind: "uploading", percent: 3 })] };
    writeHeld([], [before]);
    expect([...store.keys()]).toEqual([filesKey]);
    expect(store.get(filesKey)).not.toContain("percent");
    const read = (): unknown[] =>
      readHeld(2_000).flatMap((entry) => entry.files.map((f) => [f.key, f.upload.kind, f.file]));
    expect(read()).toEqual([
      [keyOf(1), "stored", null],
      [keyOf(2), "waiting", null],
    ]);

    // An upload's 201 is kept as it lands; the send that lands the task clears its key.
    const after = { ...before, files: [storedFile(1, 1_500), storedFile(2, 1_600)] };
    writeHeld([before], [after]);
    expect(read()).toEqual([
      [keyOf(1), "stored", null],
      [keyOf(2), "stored", null],
    ]);
    writeHeld([after], []);
    expect(store.size).toBe(0);
  });

  test("skip one with files when any file doesn't read back, it has none, or it sits under the other prefix", () => {
    const third = "7b0e4c1d-2f3a-4b5c-9d6e-000000000003";
    const fourth = "7b0e4c1d-2f3a-4b5c-9d6e-000000000004";
    writeHeld([], [{ ...held(TASK), files: [pendingFile(1)] }]);
    const entry = JSON.parse(store.get(`seance:held-files:${TASK}`) ?? "null");
    const as = (id: string, files: unknown): string => JSON.stringify({ ...entry, task: { ...entry.task, id }, files });
    store.set(`seance:held-files:${OTHER}`, as(OTHER, []));
    store.set(key(third), as(third, entry.files));
    store.set(`seance:held-files:${fourth}`, as(fourth, [...entry.files, { key: keyOf(2), name: 7 }]));
    expect(readHeld(2_000).map((e) => e.task.id)).toEqual([TASK]);
  });

  test("stop at the cap", () => {
    const ids = Array.from({ length: HELD_MAX + 2 }, (_, i) => `${TASK.slice(0, -2)}${String(i).padStart(2, "0")}`);
    writeHeld(
      [],
      ids.map((id) => held(id)),
    );
    expect(readHeld()).toHaveLength(HELD_MAX);
  });

  // The store drops these, and says so: a read that skipped them would lose them unsaid.
  test("read one past the age limit like any other", () => {
    writeHeld([], [held(TASK, null, Date.now() - HELD_MAX_AGE_MS - 1)]);
    expect(readHeld().map((entry) => entry.task.id)).toEqual([TASK]);
  });

  test("clear an earlier build's single-list key", () => {
    store.set("seance:held", JSON.stringify([{ task: held(TASK).task, failure: null }]));
    dropLegacyHeld();
    expect(store.has("seance:held")).toBe(false);
    expect(readHeld()).toEqual([]);
  });
});

describe("tracking held tasks across tabs", () => {
  function tracked(initial: readonly HeldTask[] = []) {
    let state = { held: initial };
    const listeners = new Set<() => void>();
    const adopted: (readonly HeldTask[])[] = [];
    let fire: (key: string | null) => void = () => {};
    const set = (held: readonly HeldTask[]): void => {
      state = { held };
      for (const listener of listeners) listener();
    };
    const source = {
      subscribe: (listener: () => void) => listeners.add(listener),
      getState: () => state,
      adoptHeld: (held: readonly HeldTask[]) => {
        adopted.push(held);
        set(held);
      },
    };
    trackHeld(source, (handler) => {
      fire = handler;
    });
    return { set, adopted, fire: (key: string | null) => fire(key) };
  }
  const entry = (id: string): HeldTask => ({
    task: { id, spec: { repo: "github.com/acme/app", mode: "worktree", prompt: "p" }, state: "queued", createdAt: 1 },
    files: [],
    failure: null,
    sending: false,
  });
  const OTHER = "7b0e4c1d-2f3a-4b5c-9d6e-1a2b3c4d5e6f";

  test("writes this tab's changes, and adopts another tab's without writing them back", () => {
    const t = tracked();
    t.set([entry(TASK)]);
    expect(readHeld().map((e) => e.task.id)).toEqual([TASK]);

    // Another tab's write: storage changes under this one, then the event names the key.
    const theirs = JSON.stringify({ task: entry(OTHER).task, failure: null });
    store.set(`seance:held:${OTHER}`, theirs);
    t.fire(`seance:held:${OTHER}`);
    expect(t.adopted.map((list) => list.map((e) => e.task.id))).toEqual([[TASK, OTHER]]);
    expect(store.get(`seance:held:${OTHER}`)).toBe(theirs);

    t.fire("seance:form");
    expect(t.adopted).toHaveLength(1);

    // A task with files, under its own prefix, is adopted the same way.
    const files = `seance:held-files:${TASK}`;
    writeHeld([], [{ ...entry(TASK), files: [{ ...pendingFile(1), key: mintFileKey() }] }]);
    t.fire(files);
    expect(t.adopted.at(-1)?.flatMap((e) => e.files.map((f) => f.name))).toEqual(["note-1.txt"]);
  });

  // The race a single list had: each tab writing its whole list over the other's.
  test("two tabs holding at once both keep their tasks", () => {
    const a = tracked();
    const b = tracked();
    a.set([entry(TASK)]);
    b.set([entry(OTHER)]);
    expect(readHeld().map((e) => e.task.id)).toEqual([TASK, OTHER]);
  });

  test("adopts an empty list when another tab clears storage", () => {
    const t = tracked();
    t.set([entry(TASK)]);
    store.clear();
    t.fire(null);
    expect(t.adopted).toEqual([[]]);
  });
});

describe("the legacy pending-spawn entry", () => {
  test("is cleared, so a lost-reply record from an older build cannot linger", () => {
    store.set("seance:pending", JSON.stringify({ machineId: "dev-1", repo: "seance", requestedAt: 1 }));
    dropLegacyPending();
    expect(store.get("seance:pending")).toBeUndefined();
  });
});

describe("the legacy hidden-machine list", () => {
  test("is cleared, so an upgrade leaves no stale list behind", () => {
    store.set("seance:hidden", JSON.stringify(["dev-1", "dev-2"]));
    dropLegacyHidden();
    expect(store.get("seance:hidden")).toBeUndefined();
  });

  test("is safe to clear when nothing was stored", () => {
    dropLegacyHidden();
    expect(store.get("seance:hidden")).toBeUndefined();
  });
});

describe("a submit before a share", () => {
  test("round-trip, apart from the form", () => {
    writeForm(DEFAULT_FORM);
    writeFormFiles({ submitting: true });
    expect(readFormFiles()).toEqual({ submitting: true });
    expect(readForm()).toEqual(DEFAULT_FORM);
  });

  test("read as nothing when absent or malformed; an earlier build's file count is ignored", () => {
    expect(readFormFiles()).toBeNull();
    store.set("seance:form-files", JSON.stringify({ submitting: "yes", at: Date.now() }));
    expect(readFormFiles()).toBeNull();
    store.set("seance:form-files", "{");
    expect(readFormFiles()).toBeNull();
    store.set("seance:form-files", JSON.stringify({ files: 2, submitting: false, at: Date.now() }));
    expect(readFormFiles()).toEqual({ submitting: false });
  });

  test("a closed document's facts are not a share's cost", () => {
    writeFormFiles({ submitting: true }, 1_000);
    expect(readFormFiles(1_000 + FORM_FILES_FRESH_MS)).toEqual({ submitting: true });
    expect(readFormFiles(1_001 + FORM_FILES_FRESH_MS)).toBeNull();
    store.set("seance:form-files", JSON.stringify({ submitting: true }));
    expect(readFormFiles()).toBeNull();
  });

  test("tracks the form, and restamps on hide", () => {
    let spawning = false;
    const listeners: (() => void)[] = [];
    let flush = (): void => {};
    trackFormFiles(
      {
        subscribe: (listener) => void listeners.push(listener),
        getState: () => ({ spawning }),
      },
      (hide) => {
        flush = hide;
      },
    );
    expect(readFormFiles()).toEqual({ submitting: false });
    spawning = true;
    for (const listener of listeners) listener();
    expect(readFormFiles()).toEqual({ submitting: true });
    store.clear();
    flush();
    expect(readFormFiles()).toEqual({ submitting: true });
  });
});

/** A key as `mintFileKey` makes one, stamped at `1_000 + i`. */
function keyOf(i: number): string {
  return `${1_000 + i}-0000000${i}-0000-4000-8000-000000000000`;
}

/** A file not yet stored, picked at `1_000 + i`. */
const WAITING: PickedFile["upload"] = { kind: "waiting" };

function pendingFile(i: number, upload: PickedFile["upload"] = WAITING): PickedFile {
  return { key: keyOf(i), file: new Blob(["x"]), name: `note-${i}.txt`, type: "text/plain", size: 1, upload };
}

function storedFile(i: number, at: number = Date.now()): PickedFile {
  return {
    key: keyOf(i),
    file: new Blob(["x"]),
    name: `shot-${i}.png`,
    type: "image/png",
    size: 1,
    upload: { kind: "stored", id: `0000000${i}-0000-4000-8000-000000000000`, hash: "h".repeat(43), at },
  };
}

function refOf(file: PickedFile): Record<string, unknown> {
  if (file.upload.kind !== "stored") throw new Error("not stored");
  return { id: file.upload.id, name: file.name, type: file.type, size: file.size, hash: file.upload.hash };
}

function writeRaw(value: unknown): void {
  store.set("seance:form-attachments", JSON.stringify(value));
}

describe("the form's files across a reload", () => {
  function track(initial: readonly PickedFile[]): { set(next: readonly PickedFile[]): void } {
    let attachments = initial;
    const listeners: (() => void)[] = [];
    trackFormAttachments({
      subscribe: (listener) => void listeners.push(listener),
      getState: () => ({ attachments }),
    });
    return {
      set(next) {
        attachments = next;
        for (const listener of listeners) listener();
      },
    };
  }

  test("every file comes back in order under its key, stored ones stored, the rest waiting for their bytes", () => {
    const form = track([]);
    const failed = pendingFile(3, { kind: "failed", code: "unreachable", short: "unreachable", message: "m" });
    form.set([storedFile(0, 5_000), pendingFile(1, { kind: "uploading", percent: 40 }), storedFile(2, 6_000), failed]);
    const { files: back, dropped } = readFormAttachments(7_000);
    expect(dropped).toBe(0);
    const hash = "h".repeat(43);
    expect(back.map((f) => [f.key, f.name, f.file, f.upload])).toEqual([
      [keyOf(0), "shot-0.png", null, { kind: "stored", id: "00000000-0000-4000-8000-000000000000", hash, at: 5_000 }],
      [keyOf(1), "note-1.txt", null, { kind: "waiting" }],
      [keyOf(2), "shot-2.png", null, { kind: "stored", id: "00000002-0000-4000-8000-000000000000", hash, at: 6_000 }],
      [keyOf(3), "note-3.txt", null, { kind: "waiting" }],
    ]);
  });

  test("removing the last file, or queueing it, clears the key", () => {
    const form = track([]);
    form.set([pendingFile(0)]);
    expect(store.has("seance:form-attachments")).toBe(true);
    form.set([]);
    expect(store.has("seance:form-attachments")).toBe(false);
  });

  test("a progress tick or a failure costs no write; a pick and a 201 do", () => {
    const form = track([storedFile(0), pendingFile(1)]);
    store.delete("seance:form-attachments");
    form.set([storedFile(0), pendingFile(1, { kind: "uploading", percent: 40 })]);
    form.set([storedFile(0), pendingFile(1, { kind: "failed", code: "x", short: "x", message: "x" })]);
    expect(store.has("seance:form-attachments")).toBe(false);
    form.set([storedFile(0), { ...storedFile(1), name: "note-1.txt" }]);
    expect(readFormAttachments().files.map((f) => f.upload.kind)).toEqual(["stored", "stored"]);
    store.delete("seance:form-attachments");
    form.set([storedFile(0), storedFile(1), pendingFile(2)]);
    expect(store.has("seance:form-attachments")).toBe(true);
  });

  test("a file past the age bound, or stamped ahead, is dropped, and the boot write clears it", () => {
    writeRaw([
      { ...refOf(storedFile(0)), at: 1_000 },
      { ...refOf(storedFile(1)), at: 1_000 + STORED_MAX_AGE_MS },
      { ...refOf(storedFile(2)), at: 3_000 + STORED_MAX_AGE_MS },
      { key: keyOf(3), name: "a.txt", type: "text/plain", size: 1, at: 1_500 },
    ]);
    const { files, dropped } = readFormAttachments(2_000 + STORED_MAX_AGE_MS);
    expect(files.map((f) => f.name)).toEqual(["shot-1.png"]);
    expect(dropped).toBe(3);
    track(readFormAttachments(10 * STORED_MAX_AGE_MS).files);
    expect(store.has("seance:form-attachments")).toBe(false);
  });

  test("an earlier build's stored entry, which has no key, comes back under a fresh one", () => {
    writeRaw([{ ...refOf(storedFile(0)), key: undefined, at: 1_000 }]);
    const [file] = readFormAttachments(2_000).files;
    expect(file?.upload.kind).toBe("stored");
    expect(file?.key).not.toBe(keyOf(0));
    expect(fileKeyTime(file?.key ?? "")).not.toBeNull();
  });

  test("anything a pick or the manifest parser would refuse restores nothing, and says how many", () => {
    const at = 1_500;
    const pending = { key: keyOf(5), name: "a.txt", type: "text/plain", size: 1, at };
    const bad: unknown[] = [
      [{ ...refOf(storedFile(0)), at, hash: "short" }],
      [
        { ...refOf(storedFile(0)), at },
        { ...refOf(storedFile(0)), at },
      ],
      [{ ...refOf(storedFile(0)), at: "now" }],
      [{ ...pending, name: "a\u0000.txt" }],
      [{ ...pending, type: "Text/Plain; charset=x" }],
      [{ ...pending, size: ATTACHMENT_LIMITS.fileBytes + 1 }],
      [{ ...pending, key: "k1" }],
      [{ ...pending, key: undefined }],
      [pending, { ...pending, name: "b.txt" }],
      Array.from({ length: ATTACHMENT_LIMITS.files + 1 }, (_, i) => ({ ...pending, key: keyOf(i) })),
      [null],
      { not: "a list" },
    ];
    for (const value of bad) {
      writeRaw(value);
      expect(readFormAttachments(2_000)).toEqual({ files: [], dropped: Array.isArray(value) ? value.length : 1 });
    }
    // Unparseable storage holds nothing it could count.
    store.set("seance:form-attachments", "{");
    expect(readFormAttachments()).toEqual({ files: [], dropped: 0 });
  });

  test("a new key or relay clears the list", () => {
    track([storedFile(0), pendingFile(1)]);
    dropFormAttachments();
    expect(readFormAttachments()).toEqual({ files: [], dropped: 0 });
  });

  // Their objects are sealed under the old key, or on the old relay: the kept bytes go again at send.
  test("a new key or relay puts a held task's stored files back to pending, keeping the task", () => {
    const task = {
      id: TASK,
      spec: { repo: "github.com/acme/app", mode: "worktree", prompt: "p" },
      state: "queued",
      createdAt: 1_500,
    } as const;
    writeHeld([], [{ task, files: [storedFile(1, 1_600), pendingFile(2)], failure: null, sending: false }]);
    dropFormAttachments();
    const [entry] = readHeld(2_000);
    expect(entry?.task.id).toBe(TASK);
    expect(entry?.files.map((f) => [f.key, f.name, f.upload.kind])).toEqual([
      [keyOf(1), "shot-1.png", "waiting"],
      [keyOf(2), "note-2.txt", "waiting"],
    ]);
  });
});
