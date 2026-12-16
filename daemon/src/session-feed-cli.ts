import { socketPath } from "./paths.ts";
import { SESSION_FEED_FRAME_KIND, SESSION_FEED_FRAME_VERSION } from "./session-feed-frame.ts";

/**
 * `seance session-feed`: the session-events mod's child (docs/session-events.md SE3). It dials the local daemon, sends
 * one `session-feed` frame and copies what the daemon writes (the bind's answer, then `{"viewers": n}` lines) to
 * stdout, which the mod reads. It holds the connection for the session's life: the mod ending kills this process,
 * and the connection closing drops the daemon's binding.
 *
 * Silent: nothing here logs, because stdout is the mod's data channel. The exit code is the mod's backoff signal.
 * 0: bound, and the connection later ended (a rebind or a restart; retry soon). 3: `unsupported` (retry rarely).
 * 5: `unbound` (retry later). An older daemon, which does not know the frame, closes the connection without a word:
 * that is `unsupported` too, so the mod waits minutes rather than seconds. 2: anything else.
 * A parent that changed (`claude` gone) or a stdout nobody reads ends it, as `seance inbox` does.
 */

const EXIT_BOUND = 0;
const EXIT_OTHER = 2;
const EXIT_UNSUPPORTED = 3;
const EXIT_UNBOUND = 5;

const PARENT_CHECK_MS = 2_000;

type FirstLine = "pending" | "bound" | "unsupported" | "unbound" | "other";

function classify(line: string): FirstLine {
  try {
    const reply: unknown = JSON.parse(line);
    if (typeof reply !== "object" || reply === null) return "other";
    if (Reflect.get(reply, "ok") === true) return "bound";
    const code: unknown = Reflect.get(reply, "code");
    return code === "unsupported" || code === "unbound" ? code : "other";
  } catch {
    return "other";
  }
}

function lostReader(): never {
  process.exit(EXIT_OTHER);
}

export async function cmdSessionFeed(): Promise<void> {
  process.stdout.on("error", lostReader);
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) lostReader();
  }, PARENT_CHECK_MS).unref();
  const decoder = new TextDecoder();
  let head = "";
  let opened = false;
  let heard = false;
  let first: FirstLine = "pending";
  let written: Promise<void> = Promise.resolve();
  const emit = (chunk: Buffer): void => {
    written = written.then(
      () =>
        new Promise<void>((resolve) => {
          process.stdout.write(chunk, (err) => {
            if (err) lostReader();
            resolve();
          });
        }),
    );
  };

  const connected = await new Promise<boolean>((resolve) => {
    Bun.connect<undefined>({
      unix: socketPath(),
      socket: {
        open: (sock): void => {
          opened = true;
          sock.write(`${JSON.stringify({ v: SESSION_FEED_FRAME_VERSION, kind: SESSION_FEED_FRAME_KIND })}\n`);
        },
        data: (_sock, chunk: Buffer): void => {
          heard = true;
          if (first === "pending") {
            head += decoder.decode(chunk, { stream: true });
            const nl = head.indexOf("\n");
            if (nl !== -1) first = classify(head.slice(0, nl));
          }
          if (first === "bound" || first === "pending") emit(chunk);
        },
        close: (): void => resolve(true),
        error: (): void => resolve(true),
      },
    }).catch(() => resolve(false));
  });

  await written;
  // Connected, then closed with nothing said: a daemon older than this frame, which drops it unanswered.
  if (opened && !heard) process.exit(EXIT_UNSUPPORTED);
  if (!connected || first === "pending" || first === "other") process.exit(EXIT_OTHER);
  if (first === "unsupported") process.exit(EXIT_UNSUPPORTED);
  process.exit(first === "unbound" ? EXIT_UNBOUND : EXIT_BOUND);
}
