import { describe, expect, test } from "bun:test";
import { MESSAGE_PUSH_MAX, type Task } from "@seance/shared";
import {
  readReplyDraft,
  REPLY_DRAFT_TTL_MS,
  REPLY_DRAFTS_MAX,
  writeReplyDraft,
  clearReplyDraft,
  type DraftStorage,
} from "../src/reply-draft.ts";
import {
  carryingTask,
  REPLY_DELIVERED,
  REPLY_ENDED,
  REPLY_HELD,
  REPLY_MAY_HAVE_LANDED,
  replyFits,
  replyKey,
  replyOutcome,
  replyUnanswered,
  waitingSentence,
} from "../src/reply-view.ts";

const claude = {
  account: { text: "Personal", agent: { kind: "claude" as const, name: "Claude" } },
  machine: "Desktop",
};
const codex = { account: { text: "Codex Two", agent: { kind: "codex" as const, name: "Codex" } }, machine: "Desktop" };

describe("the Reply sheet's texts", () => {
  test("a dialog the session waits on names it and the account to answer it under; another agent its machine", () => {
    expect(waitingSentence(claude, "question")).toBe(
      "Waiting on a question in the Claude app (account Personal). A reply will be read after it is answered.",
    );
    expect(waitingSentence({ ...claude, account: null }, "permission")).toBe(
      "Waiting on a permission prompt in the Claude app. A reply will be read after it is answered.",
    );
    expect(waitingSentence(codex, "input")).toBe(
      "Waiting on a dialog in Codex on Desktop. A reply will be read after it is answered.",
    );
  });

  test("each outcome has its fixed sentence, never the daemon's message", () => {
    expect(replyOutcome({ ok: true, outcome: "delivered" }, claude)).toEqual({
      ok: true,
      text: REPLY_DELIVERED,
      mayHaveLanded: false,
      unsent: false,
      ended: false,
      carrying: null,
    });
    expect(replyOutcome({ ok: true, outcome: "sent" }, claude).text).toBe(REPLY_HELD);
    // Queued behind a dialog: the dialog sentence, delivered or held.
    expect(replyOutcome({ ok: true, outcome: "delivered", waiting: "elicitation" }, claude).text).toBe(
      waitingSentence(claude, "elicitation"),
    );
    const starting = replyOutcome({ ok: false, code: "starting", message: "daemon words" }, claude);
    expect([starting.ok, starting.text]).toEqual([false, "That session is still starting; try again in a moment."]);
    for (const code of ["ended", "unknown"] as const) {
      const ended = replyOutcome({ ok: false, code, message: "daemon words", reason: "nolistener" }, claude);
      expect([ended.text, ended.ended]).toEqual([REPLY_ENDED, true]);
    }
    expect(replyOutcome({ ok: false, code: "too_long", message: "x" }, claude).text).toBe("Too long: at most 8 KiB.");
    expect(replyOutcome({ ok: false, code: "internal_error", message: "secret" }, claude).text).not.toContain("secret");
  });

  test("no answer: a timeout may have landed, a send that never left could not", () => {
    expect(replyUnanswered(true, "Desktop")).toMatchObject({
      text: REPLY_MAY_HAVE_LANDED,
      mayHaveLanded: true,
      unsent: false,
    });
    expect(replyUnanswered(false, "Desktop")).toMatchObject({
      text: "Couldn't reach Desktop.",
      mayHaveLanded: false,
      unsent: true,
    });
  });

  test("a reply fits with something besides whitespace, up to the cap in UTF-8 bytes", () => {
    expect(replyFits("go")).toBe(true);
    expect(replyFits(" \n ")).toBe(false);
    expect(replyFits("x".repeat(MESSAGE_PUSH_MAX))).toBe(true);
    expect(replyFits("x".repeat(MESSAGE_PUSH_MAX + 1))).toBe(false);
    // Three bytes each: past the cap well before the character count is.
    expect(replyFits("€".repeat(Math.floor(MESSAGE_PUSH_MAX / 3) + 1))).toBe(false);
  });

  test("a target's key: a task by its id, an untasked session by machine, pane and conversation", () => {
    expect(replyKey("dev-a", { task: "t-1" })).toBe("task:t-1");
    expect(replyKey("dev-a", { pane: "%3", session: "c" })).toBe("session:dev-a:%3:c");
  });
});

describe("carryingTask", () => {
  const task = (id: string, fields: Partial<Task> = {}): Task => ({
    id,
    spec: { repo: "github.com/acme/app", mode: "worktree" },
    state: "running",
    createdAt: 1,
    ...fields,
  });
  const continuing = (id: string, of: string, createdAt: number): Task =>
    task(id, {
      createdAt,
      spec: {
        repo: "github.com/acme/app",
        mode: "continue",
        continues: { task: of, at: { deviceId: "d", exclave: "default", clone: "app" } },
      },
    });

  test("follows successors and the newest continuation to the end of the chain", () => {
    const tasks = [
      task("a", { state: "superseded", successor: "b" }),
      task("b", { state: "failed" }),
      continuing("c-old", "b", 2),
      continuing("c", "b", 3),
    ];
    expect(carryingTask(tasks, "a")?.id).toBe("c");
    expect(carryingTask(tasks, "c")).toBeNull();
  });

  test("nothing for a task nothing carries on, a successor not listed, or a loop back to the start", () => {
    expect(carryingTask([task("a")], "a")).toBeNull();
    expect(carryingTask([task("a", { successor: "gone" })], "a")).toBeNull();
    const loop = [task("a", { successor: "b" }), task("b", { successor: "a" })];
    expect(carryingTask(loop, "a")?.id).toBe("b");
  });
});

/** `localStorage` in the shape the drafts use, without a browser. */
function memoryStorage(): DraftStorage & { readonly keys: () => string[] } {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    key: (i) => [...items.keys()][i] ?? null,
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => void items.set(k, v),
    removeItem: (k) => void items.delete(k),
    keys: () => [...items.keys()],
  };
}

describe("reply drafts", () => {
  test("kept per target, cleared by a blank text or a clear", () => {
    const store = memoryStorage();
    writeReplyDraft("task:a", "half a thought", 1000, store);
    writeReplyDraft("task:b", "other", 1000, store);
    expect(readReplyDraft("task:a", 2000, store)).toBe("half a thought");
    writeReplyDraft("task:a", "  ", 2000, store);
    expect(readReplyDraft("task:a", 2000, store)).toBe("");
    clearReplyDraft("task:b", store);
    expect(store.keys()).toEqual([]);
  });

  test("gone after 24 hours, and an unreadable one is dropped", () => {
    const store = memoryStorage();
    writeReplyDraft("task:a", "old", 0, store);
    store.setItem("seance:reply-draft:task:junk", "{not json");
    expect(readReplyDraft("task:a", REPLY_DRAFT_TTL_MS, store)).toBe("old");
    expect(readReplyDraft("task:a", REPLY_DRAFT_TTL_MS + 1, store)).toBe("");
    expect(store.keys()).toEqual([]);
  });

  test("at most ten targets, the oldest going first, and a text past the cap not kept", () => {
    const store = memoryStorage();
    for (let i = 0; i <= REPLY_DRAFTS_MAX; i++) writeReplyDraft(`task:${i}`, `draft ${i}`, 1000 + i, store);
    expect(store.keys()).toHaveLength(REPLY_DRAFTS_MAX);
    expect(readReplyDraft("task:0", 2000, store)).toBe("");
    expect(readReplyDraft(`task:${REPLY_DRAFTS_MAX}`, 2000, store)).toBe(`draft ${REPLY_DRAFTS_MAX}`);
    writeReplyDraft("task:5", "x".repeat(MESSAGE_PUSH_MAX + 1), 3000, store);
    expect(readReplyDraft("task:5", 3000, store)).toBe("draft 5");
  });

  test("a storage that throws loses the draft, never the sheet", () => {
    const broken: DraftStorage = {
      length: 0,
      key: () => null,
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("full");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(() => writeReplyDraft("task:a", "text", 0, broken)).not.toThrow();
    expect(readReplyDraft("task:a", 0, broken)).toBe("");
    expect(() => clearReplyDraft("task:a", broken)).not.toThrow();
  });
});
