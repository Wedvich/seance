import { fileKeyTime, type PickedFile } from "./attachments.ts";

/**
 * The form's files' bytes across a reload (DESIGN.md, "The PWA: files across a reload"): one Cache
 * Storage entry per file, at `/form-files/<key>`, the `Blob` as the body. Plaintext on this device
 * like the prompt beside it; the uploaded objects stay sealed under the PSK. Which files the form
 * holds, and in what order, is `seance:form-attachments` (`persist.ts`): these entries follow that
 * list, never lead it. Structural types rather than the DOM's `Cache`, as share-inbox.ts has them,
 * so this typechecks under the tests' DOM-free lib.
 */

export const FORM_BYTES = "seance-form-files";
export const FORM_BYTES_PATH = "/form-files/";

export interface BytesCache {
  put(request: string, response: Response): Promise<void>;
  match(request: string): Promise<{ blob(): Promise<Blob> } | undefined>;
  keys(): Promise<readonly { readonly url: string }[]>;
  delete(request: string): Promise<boolean>;
}

export interface BytesStorage {
  open(name: string): Promise<BytesCache>;
}

/**
 * Bytes no list names past this age are swept. Not sooner: another tab's form may hold files the
 * shared list lost to that tab's last write, and tabs can't be asked (the share inbox's rule).
 */
export const ORPHAN_BYTES_MIN_AGE_MS = 24 * 60 * 60 * 1000;

function pathOf(key: string): string {
  return `${FORM_BYTES_PATH}${key}`;
}

/** Only keys `mintFileKey` made name an entry: anything else in a path is no file of ours. */
function keyOf(url: string): string | null {
  const path = new URL(url, "https://form.invalid").pathname;
  if (!path.startsWith(FORM_BYTES_PATH)) return null;
  const key = path.slice(FORM_BYTES_PATH.length);
  return fileKeyTime(key) === null ? null : key;
}

interface Source {
  subscribe(listener: () => void): unknown;
  getState(): {
    readonly attachments: readonly PickedFile[];
    readonly held: readonly { readonly files: readonly PickedFile[] }[];
  };
}

/** Every file whose bytes are kept: the form's, and those held tasks took from it. */
function liveFiles(source: Source): readonly PickedFile[] {
  const { attachments, held } = source.getState();
  return held.length === 0 ? attachments : [...attachments, ...held.flatMap((entry) => entry.files)];
}

/**
 * Reads one file's kept bytes: a held task's upload in a tab that never had them (adopted from another
 * tab, or restored after a reload). Null when absent or unreadable, never a throw.
 */
export function formBytesReader(storage: BytesStorage | undefined): (key: string) => Promise<Blob | null> {
  return async (key) => {
    if (storage === undefined) return null;
    try {
      const response = await (await storage.open(FORM_BYTES)).match(pathOf(key));
      return (await response?.blob()) ?? null;
    } catch {
      return null;
    }
  };
}

/**
 * Reads back the bytes of the files the form restored without them, hands them over
 * (`restoreBytes`: a waiting file with none leaves the form, counted), then sweeps orphans. Never
 * throws: no Cache Storage (an insecure origin, a browser without it) or a failing one restores no
 * bytes. Runs after the first render, so a stalled Cache Storage costs the bytes, never the app.
 */
export async function restoreFormBytes(
  source: Source & { restoreBytes(found: ReadonlyMap<string, Blob>): void },
  storage: BytesStorage | undefined,
  now: number = Date.now(),
): Promise<void> {
  const wanted = source
    .getState()
    .attachments.filter((f) => f.file === null)
    .map((f) => f.key);
  const found = new Map<string, Blob>();
  let cache: BytesCache | null = null;
  try {
    if (storage !== undefined) cache = await storage.open(FORM_BYTES);
  } catch {
    cache = null;
  }
  if (cache !== null) {
    const open = cache;
    await Promise.all(
      wanted.map(async (key) => {
        const blob = await open
          .match(pathOf(key))
          .then((response) => response?.blob())
          .catch(() => undefined);
        if (blob !== undefined) found.set(key, blob);
      }),
    );
  }
  source.restoreBytes(found);
  if (cache === null) return;
  const live = new Set(liveFiles(source).map((f) => f.key));
  const entries = await cache.keys().catch(() => []);
  await Promise.all(
    entries.map(({ url }) => {
      const key = keyOf(url);
      if (key === null || live.has(key)) return null;
      const at = fileKeyTime(key) ?? 0;
      return now - at > ORPHAN_BYTES_MIN_AGE_MS ? cache.delete(url).catch(() => false) : null;
    }),
  );
}

/**
 * Keeps one entry per file on the form or in a held task: written when a file with bytes joins the
 * form, deleted when it leaves both (removed, carried by a stored task, or its held task landed,
 * discarded or dropped). A file moving from the form into a held task stays. The files on the form at the start are taken as
 * kept already (restored, so read from here). One operation at a time, so a delete never overtakes
 * the write it undoes. A write the cache refuses (quota) leaves the file on the form in memory only:
 * after a reload it is missing, and the form says so (`notRestoredText`).
 */
export function trackFormBytes(source: Source, storage: BytesStorage | undefined): void {
  if (storage === undefined) return;
  let opened: Promise<BytesCache> | null = null;
  const cache = (): Promise<BytesCache> => {
    opened ??= storage.open(FORM_BYTES).catch((err: unknown) => {
      opened = null;
      throw err;
    });
    return opened;
  };
  let chain: Promise<unknown> = Promise.resolve();
  const run = (op: (open: BytesCache) => Promise<unknown>): void => {
    chain = chain.then(() => cache().then(op)).catch(() => undefined);
  };

  let known = new Set(liveFiles(source).map((f) => f.key));
  source.subscribe(() => {
    const attachments = liveFiles(source);
    if (attachments.length === known.size && attachments.every((f) => known.has(f.key))) return;
    const now = new Set<string>();
    for (const { key, file } of attachments) {
      now.add(key);
      if (known.has(key) || file === null) continue;
      run((open) => open.put(pathOf(key), new Response(file)));
    }
    for (const key of known) if (!now.has(key)) run((open) => open.delete(pathOf(key)));
    known = now;
  });
}
