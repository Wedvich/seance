import { beforeEach, describe, expect, test } from "bun:test";
import { mintFileKey, type PickedFile } from "../src/attachments.ts";
import {
  FORM_BYTES,
  FORM_BYTES_PATH,
  ORPHAN_BYTES_MIN_AGE_MS,
  restoreFormBytes,
  trackFormBytes,
} from "../src/form-bytes.ts";
import { FakeStorage, ORIGIN } from "./fake-cache.ts";

const NOW = 10 * ORPHAN_BYTES_MIN_AGE_MS;

const WAITING: PickedFile["upload"] = { kind: "waiting" };

function picked(key: string, text: string | null, upload: PickedFile["upload"] = WAITING): PickedFile {
  return {
    key,
    file: text === null ? null : new Blob([text]),
    name: "a.txt",
    type: "text/plain",
    size: text?.length ?? 1,
    upload,
  };
}

/** The store's two seams `form-bytes.ts` reads, over a list the test sets. */
function form(initial: readonly PickedFile[]): {
  readonly source: Parameters<typeof restoreFormBytes>[0];
  set(next: readonly PickedFile[]): void;
  /** Files held tasks took from the form, one task each. */
  hold(next: readonly (readonly PickedFile[])[]): void;
  readonly restored: ReadonlyMap<string, Blob>[];
} {
  let attachments = initial;
  let held: readonly { readonly files: readonly PickedFile[] }[] = [];
  const listeners: (() => void)[] = [];
  const restored: ReadonlyMap<string, Blob>[] = [];
  return {
    source: {
      subscribe: (listener) => void listeners.push(listener),
      getState: () => ({ attachments, held }),
      restoreBytes: (found) => void restored.push(found),
    },
    set(next) {
      attachments = next;
      for (const listener of listeners) listener();
    },
    hold(next) {
      held = next.map((files) => ({ files }));
      for (const listener of listeners) listener();
    },
    restored,
  };
}

const path = (key: string): string => `${FORM_BYTES_PATH}${key}`;

/** The tracker writes off the notify, in order: polls across turns of the loop until `ready`. */
async function settled(ready: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 200; turn += 1) {
    if (ready()) return;
    // oxlint-disable-next-line no-await-in-loop -- a poll
    await Bun.sleep(1);
  }
  throw new Error(`never: ${what}`);
}

let storage = new FakeStorage();
beforeEach(() => {
  storage = new FakeStorage();
});

describe("trackFormBytes", () => {
  test("keeps each file's bytes while it is on the form, and only the ones it added", async () => {
    const restored = picked(mintFileKey(1), "old");
    const f = form([restored]);
    trackFormBytes(f.source, storage);
    const a = picked(mintFileKey(2), "first");
    const b = picked(mintFileKey(3), "second");
    f.set([restored, a, b]);
    await settled(() => storage.cache.paths().length === 2, "both writes");
    // The restored file is read from here, so it is not written again.
    expect(storage.cache.paths()).toEqual([path(a.key), path(b.key)].toSorted());
    expect(await (await storage.cache.match(path(a.key)))?.text()).toBe("first");
    expect(storage.opened).toEqual([FORM_BYTES]);

    // Removed, or carried by a stored task: its bytes go. An upload's progress writes nothing.
    f.set([restored, { ...b, upload: { kind: "uploading", percent: 10 } }]);
    await settled(() => storage.cache.paths().length === 1, "the delete");
    expect(storage.cache.paths()).toEqual([path(b.key)]);
    f.set([]);
    await settled(() => storage.cache.paths().length === 0, "the last delete");
  });

  test("a file a held task took from the form keeps its bytes until the task leaves the held list", async () => {
    const f = form([]);
    trackFormBytes(f.source, storage);
    const a = picked(mintFileKey(2), "first");
    f.set([a]);
    await settled(() => storage.cache.paths().length === 1, "the write");
    // Held: the task takes it, then the form lets it go, as `Store.#hold` does.
    f.hold([[a]]);
    f.set([]);
    const b = picked(mintFileKey(3), "second");
    f.set([b]);
    await settled(() => storage.cache.paths().length === 2, "the later write");
    expect(storage.cache.paths()).toEqual([path(a.key), path(b.key)].toSorted());
    // Landed, discarded or dropped.
    f.hold([]);
    await settled(() => storage.cache.paths().length === 1, "the held file's delete");
    expect(storage.cache.paths()).toEqual([path(b.key)]);
  });

  test("a file removed as soon as it is picked leaves nothing behind", async () => {
    const f = form([]);
    trackFormBytes(f.source, storage);
    const a = picked(mintFileKey(2), "first");
    f.set([a]);
    f.set([]);
    // Operations run in order, so once a later write lands the earlier delete has too.
    const b = picked(mintFileKey(3), "second");
    f.set([b]);
    await settled(() => storage.cache.paths().includes(path(b.key)), "the later write");
    expect(storage.cache.paths()).toEqual([path(b.key)]);
  });

  test("a write the cache refuses costs that file's bytes only", async () => {
    const f = form([]);
    trackFormBytes(f.source, storage);
    const a = picked(mintFileKey(2), "too big");
    const b = picked(mintFileKey(3), "fits");
    storage.cache.refusePut = (url) => url === `${ORIGIN}${path(a.key)}`;
    f.set([a, b]);
    await settled(() => storage.cache.paths().length === 1, "the write that fits");
    expect(storage.cache.paths()).toEqual([path(b.key)]);
  });

  test("a Cache Storage that won't open is tried again on the next change", async () => {
    storage.failOpen = true;
    const f = form([]);
    trackFormBytes(f.source, storage);
    const a = picked(mintFileKey(2), "first");
    f.set([a]);
    await settled(() => storage.attempts === 1, "the failed open");
    storage.failOpen = false;
    const b = picked(mintFileKey(3), "second");
    f.set([a, b]);
    await settled(() => storage.cache.paths().length === 1, "the write after the open came back");
    expect(storage.cache.paths()).toEqual([path(b.key)]);
  });

  test("without Cache Storage, nothing is kept and nothing throws", () => {
    const f = form([]);
    trackFormBytes(f.source, undefined);
    f.set([picked(mintFileKey(2), "first")]);
  });
});

describe("restoreFormBytes", () => {
  test("hands back the bytes of the files restored without them, then sweeps only old orphans", async () => {
    const pending = picked(mintFileKey(NOW - 3 * ORPHAN_BYTES_MIN_AGE_MS), null);
    const gone = picked(mintFileKey(NOW - 1_000), null);
    const stored = picked(mintFileKey(NOW - 2_000), null, { kind: "stored", id: "i", hash: "h", at: NOW - 2_000 });
    const live = picked(mintFileKey(NOW - 5_000), "picked now");
    const oldOrphan = mintFileKey(NOW - ORPHAN_BYTES_MIN_AGE_MS - 1);
    const youngOrphan = mintFileKey(NOW - ORPHAN_BYTES_MIN_AGE_MS + 1);
    const cache = await storage.open(FORM_BYTES);
    await cache.put(path(pending.key), new Response("pending bytes"));
    await cache.put(path(stored.key), new Response("stored bytes"));
    await cache.put(path(live.key), new Response("picked now"));
    await cache.put(path(oldOrphan), new Response("old"));
    await cache.put(path(youngOrphan), new Response("young"));
    await cache.put(`${FORM_BYTES_PATH}not-a-key`, new Response("foreign"));

    const heldKey = mintFileKey(NOW - 3 * ORPHAN_BYTES_MIN_AGE_MS);
    await cache.put(path(heldKey), new Response("held"));
    const f = form([pending, gone, stored, live]);
    f.hold([[picked(heldKey, null)]]);
    await restoreFormBytes(f.source, storage, NOW);

    expect(f.restored).toHaveLength(1);
    const found = f.restored[0];
    expect([...(found?.keys() ?? [])].toSorted()).toEqual([pending.key, stored.key].toSorted());
    expect(await found?.get(pending.key)?.text()).toBe("pending bytes");
    expect(await found?.get(stored.key)?.text()).toBe("stored bytes");
    // A live file, on the form or held, is never swept however old; an orphan only past the age another tab's form could need.
    expect(storage.cache.paths()).toEqual(
      [
        path(pending.key),
        path(stored.key),
        path(live.key),
        path(heldKey),
        path(youngOrphan),
        `${FORM_BYTES_PATH}not-a-key`,
      ].toSorted(),
    );
  });

  test("with no Cache Storage, or one that fails, restores no bytes and never throws", async () => {
    const pending = picked(mintFileKey(NOW), null);
    const none = form([pending]);
    await restoreFormBytes(none.source, undefined, NOW);
    expect(none.restored.map((found) => found.size)).toEqual([0]);

    storage.failOpen = true;
    const failing = form([pending]);
    await restoreFormBytes(failing.source, storage, NOW);
    expect(failing.restored.map((found) => found.size)).toEqual([0]);
  });
});
