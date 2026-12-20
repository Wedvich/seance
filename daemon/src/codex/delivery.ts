import { droppedNotice, INBOX_MAX_BYTES, INBOX_MAX_MESSAGES, isRecord } from "@seance/shared";
import type { InboxLine } from "../message-frame.ts";
import type { CodexAnswer, CodexConnection } from "./client.ts";
import { turnIdOf } from "./events.ts";

/**
 * Messages into a Codex session (DESIGN.md, "Session messages", "A Codex session"; docs/codex.md O4, build order item 12):
 * what the `inbox` mod does for a Claude session, done by the daemon over its own connection to the pane's server.
 *
 * - A question, a request, and a note the daemon marked `wake` (an answer to what this session asked, or an adapter's
 *   `wake`) are the mod's submit: `turn/steer` into the running turn, else `turn/start`, which wakes an idle session.
 * - Any other note is the mod's append: steered into the running turn, else `thread/inject_items` into the idle
 *   thread's history, which the next turn reads, so it never wakes an idle session (D4) and is the server's to keep
 *   from then on: a daemon restart cannot lose it.
 * - What the server would not take is never dropped: a waking message whose turn was refused is injected (its text
 *   kept, its wake lost, logged), and what no request carried is held here, steered into the next turn when it starts,
 *   carried ahead of the next waking `turn/start`, or sent when a lost connection is held again. A waking message held
 *   because no server heard it was never refused, so it keeps its wake.
 *
 * The text is the line's full rendered body: Codex has no `read_messages`, so a note or question over
 * `MESSAGE_PUSH_MAX` goes whole rather than as a stub (a request over it was refused at the sender). It is data in an
 * input item, never argv, never logged. The methods are constants and the thread and turn ids the daemon's own.
 *
 * `take` answers whether the line was handed to a live connection: that is `delivered`, as a line written to a mod's
 * child is. Held messages are memory only, bounded by the inbox's caps: they are lost only with the daemon while the
 * server cannot be reached, or past the caps (the next delivery says how many).
 */

export interface CodexDeliveryTarget {
  /** The thread this daemon started (or resumed) on the pane's server. */
  readonly thread: string;
  readonly connection: () => CodexConnection | null;
  /** The running turn's id, from the server's own notifications; null when idle. */
  readonly turn: () => string | null;
  /** A waking message's turn the server would not take: its method and code only, never the text. Its text was kept. */
  readonly refused?: (method: "turn/steer" | "turn/start", answer: CodexAnswer) => void;
}

export interface CodexDelivery {
  readonly take: (line: InboxLine) => boolean;
  /** `turn/started` for this thread: the held notes are steered into it. */
  readonly turnStarted: (turn: string) => void;
  /** A connection held again after one was lost: what is held goes now, not with the next message. */
  readonly resumed: () => void;
  /** Messages held for want of a server that would take them, for a test. */
  readonly held: () => number;
}

interface Item {
  readonly text: string;
  readonly wakes: boolean;
}

export function createCodexDelivery(target: CodexDeliveryTarget): CodexDelivery {
  /**
   * Messages no request carried, oldest first, under the inbox's own caps: past them the oldest goes and the next says
   * so. One that `wakes` still does: it was held for want of a connection, never refused, so it goes by `turn/start`.
   */
  const notes: Item[] = [];
  let noteBytes = 0;
  let dropped = 0;
  /** One delivery at a time, in the order taken: a steer and a start must not race each other's turn. */
  let chain: Promise<void> = Promise.resolve();
  /** The turn this daemon's own `turn/start` began, before the server's `turn/started` names it. */
  let started: string | null = null;

  const input = (texts: readonly string[]): readonly object[] =>
    texts.map((text) => ({ type: "text", text, text_elements: [] }));

  const holdNote = (item: Item): void => {
    notes.push(item);
    noteBytes += Buffer.byteLength(item.text, "utf8");
    while (notes.length > INBOX_MAX_MESSAGES || noteBytes > INBOX_MAX_BYTES) {
      const oldest = notes.shift();
      if (oldest === undefined) break;
      noteBytes -= Buffer.byteLength(oldest.text, "utf8");
      dropped += 1;
    }
  };

  /** The held notes, oldest first, the drop notice on the first: emptied, for one request that carries them all. */
  const takeNotes = (): Item[] => {
    const taken = notes.splice(0);
    noteBytes = 0;
    const first = taken[0];
    if (dropped > 0 && first !== undefined) {
      taken[0] = { ...first, text: `${droppedNotice(dropped)}\n\n${first.text}` };
      dropped = 0;
    }
    return taken;
  };

  /** Puts notes back at the head, as they were: the request that carried them was not taken. */
  const restoreNotes = (items: readonly Item[]): void => {
    notes.unshift(...items);
    noteBytes += items.reduce((sum, item) => sum + Buffer.byteLength(item.text, "utf8"), 0);
  };

  const textsOf = (items: readonly Item[]): string[] => items.map((item) => item.text);

  const asNote = (item: Item): Item => ({ text: item.text, wakes: false });

  /** No request reached a server: no connection, or it closed under the request. Not a refusal, so a wake is kept. */
  const unsent = (answer: CodexAnswer | null): boolean => answer === null || answer.kind === "closed";

  const steer = async (turn: string, texts: readonly string[]): Promise<CodexAnswer | null> => {
    const connection = target.connection();
    if (connection === null) return null;
    return connection.request("turn/steer", { threadId: target.thread, expectedTurnId: turn, input: input(texts) });
  };

  /** A user message in the thread's history, read by the next turn; it starts none. */
  const inject = async (texts: readonly string[]): Promise<CodexAnswer | null> => {
    const connection = target.connection();
    if (connection === null) return null;
    return connection.request("thread/inject_items", {
      threadId: target.thread,
      items: texts.map((text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] })),
    });
  };

  /**
   * Into the idle thread's history behind what is already held, else held for the next request the server takes. Never
   * under a running turn: that turn takes them by steer (its `turnStarted`), and an inject under one was not spiked. A
   * held message that still wakes makes it a `turn/start` instead, carrying the rest; a start the server refuses spends
   * their wakes, so they are injected as notes rather than retried, which would hold every later note behind them.
   */
  const injectOrHold = async (items: readonly Item[]): Promise<void> => {
    let carried = takeNotes();
    let fresh = items;
    if (carried.length + fresh.length === 0) return;
    const idle = (): boolean => target.turn() === null && started === null;
    if (idle() && [...carried, ...fresh].some((item) => item.wakes)) {
      const answer = await start(textsOf([...carried, ...fresh]));
      if (answer?.kind === "result") {
        started = turnIdOf(field(answer.value, "turn"));
        return;
      }
      if (!unsent(answer)) {
        refused("turn/start", answer);
        carried = carried.map(asNote);
        fresh = fresh.map(asNote);
      }
    }
    if (idle() && ![...carried, ...fresh].some((item) => item.wakes)) {
      const answer = await inject(textsOf([...carried, ...fresh]));
      if (answer?.kind === "result") return;
    }
    restoreNotes(carried);
    for (const item of fresh) holdNote(item);
  };

  /** What is held, into the running turn if there is one, else as `injectOrHold` sends it. */
  const flush = async (turn: string | null): Promise<void> => {
    if (notes.length === 0) return;
    if (turn !== null) {
      const carried = takeNotes();
      const steered = await steer(turn, textsOf(carried));
      if (steered?.kind === "result") return;
      // The turn ended first, or the connection went: into the history the next turn reads, else held again.
      restoreNotes(carried);
    }
    await injectOrHold([]);
  };

  const start = async (texts: readonly string[]): Promise<CodexAnswer | null> => {
    const connection = target.connection();
    if (connection === null) return null;
    return connection.request("turn/start", { threadId: target.thread, input: input(texts) });
  };

  const refused = (method: "turn/steer" | "turn/start", answer: CodexAnswer | null): void => {
    if (answer !== null) target.refused?.(method, answer);
  };

  /**
   * Into the running turn if there is one; else a note waits for the next turn and a waking message starts one. A steer
   * refused because the turn just ended, or a start refused because one just began, is tried the other way once.
   */
  const deliver = async (item: Item): Promise<void> => {
    const running = target.turn() ?? started;
    if (running !== null) {
      const steered = await steer(running, [item.text]);
      if (steered?.kind === "result") return;
      started = null;
    }
    // Idle, or the turn ended under the steer: a note joins the history the next turn reads, as on an idle session.
    if (!item.wakes) {
      await injectOrHold([item]);
      return;
    }
    const carried = takeNotes();
    const answer = await start([...textsOf(carried), item.text]);
    if (answer?.kind === "result") {
      // Until the server's `turn/started` names it, the turn this start began is the one a next message joins.
      started = turnIdOf(field(answer.value, "turn"));
      return;
    }
    restoreNotes(carried);
    // A turn began between the read and the start (the owner's, from the TUI): the message joins it.
    const now = target.turn();
    if (now !== null) {
      const steered = await steer(now, [item.text]);
      if (steered?.kind === "result") return;
      if (unsent(steered)) {
        holdNote(item);
        return;
      }
      refused("turn/steer", steered);
      await injectOrHold([{ text: item.text, wakes: false }]);
      return;
    }
    if (unsent(answer)) {
      holdNote(item);
      return;
    }
    refused("turn/start", answer);
    await injectOrHold([{ text: item.text, wakes: false }]);
  };

  const enqueue = (run: () => Promise<void>): void => {
    // A request never rejects (client.ts), but a reader's mistake must not stop the chain for the next message.
    chain = chain.then(run).catch(() => undefined);
  };

  return {
    take: (line) => {
      if (target.connection() === null) return false;
      const wakes = line.messageKind !== "note" || line.wake === true;
      const item: Item = { text: line.body ?? line.push, wakes };
      enqueue(() => deliver(item));
      return true;
    },
    turnStarted: (turn) => {
      started = null;
      // Queued even with nothing held: a delivery ahead of it may hold what it carried once this turn is running.
      enqueue(() => flush(turn));
    },
    resumed: () => {
      enqueue(() => flush(target.turn()));
    },
    held: () => notes.length,
  };
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}
