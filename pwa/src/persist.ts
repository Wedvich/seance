import {
  ATTACHMENT_LIMITS,
  DEP_AFTER,
  isTaskId,
  isTraitName,
  parseAttachmentManifest,
  parseTask,
  TASK_SPEC_LIMITS,
  TASK_UNTIL,
  type TaskDep,
} from "@seance/shared";
import {
  DEFAULT_FORM,
  HELD_MAX,
  heldOrder,
  isOfferedEffort,
  modelPickOf,
  WORKTREE_REPOS_MAX,
  type HeldTask,
  type PersistedForm,
} from "./state.ts";
import {
  attachmentName,
  attachmentType,
  fileKeyTime,
  isStale,
  mintFileKey,
  restoredFile,
  restoredPending,
  fileListShape,
  sameFiles,
  type PickedFile,
} from "./attachments.ts";

/**
 * The form survives a reload because iOS kills backgrounded PWAs freely and the
 * prompt is the one thing here the user wrote.
 *
 * The prompt therefore sits in plaintext localStorage, unlike the PSK. That is a
 * deliberate asymmetry — one message's worth of text on your own phone, versus
 * permanent authority over every machine you own. Held tasks (`HeldTask`) extend
 * it to at most `HELD_MAX` prompts, sealed only when sent: sealing them at rest
 * would stop nobody running code in the app, since the key is usable there. The form's
 * stored files ride beside it as manifest entries (`writeFormAttachments`) on the same terms.
 */

const FORM_KEY = "seance:form";
const PENDING_KEY = "seance:pending";
/** One key per held task, `seance:held:<id>`. */
const HELD_PREFIX = "seance:held:";
/**
 * One key per held task carrying files, `seance:held-files:<id>`. Apart from `HELD_PREFIX` so that a
 * build from before held files (a rollback) never reads one, and so never sends the task without them.
 */
const HELD_FILES_PREFIX = "seance:held-files:";
const LEGACY_HELD_KEY = "seance:held";
/** Only cleared now — machines are forgotten at the relay, not hidden per browser. */
const HIDDEN_KEY = "seance:hidden";

/** A desk's hidden Work column; absent while it shows, the default. */
const WORK_COLUMN_KEY = "seance:work-column-hidden";

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Blocked storage costs a lost draft, not a broken session.
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asDeps(value: unknown): readonly TaskDep[] {
  if (!Array.isArray(value)) return [];
  const deps: TaskDep[] = [];
  for (const entry of value) {
    if (deps.length === TASK_SPEC_LIMITS.deps) break;
    if (typeof entry !== "object" || entry === null) continue;
    const task: unknown = Reflect.get(entry, "task");
    const after = DEP_AFTER.find((when) => when === Reflect.get(entry, "after"));
    if (isTaskId(task) && after !== undefined) deps.push({ task, after });
  }
  return deps;
}

/** Drafts persist and are read untrusted: trait names only, once each, at most a task may require. */
function asRequires(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const entry of value) {
    if (names.length === TASK_SPEC_LIMITS.requires) break;
    if (isTraitName(entry) && !names.includes(entry)) names.push(entry);
  }
  return names;
}

/** Boolean entries only, the newest `WORKTREE_REPOS_MAX` kept. */
function asWorktreeByRepo(value: unknown): Readonly<Record<string, boolean>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const entries = Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean");
  return Object.fromEntries(entries.slice(Math.max(0, entries.length - WORKTREE_REPOS_MAX)));
}

/** Hand-validated rather than trusted: this is last week's build's output. */
export function readForm(): PersistedForm {
  const raw = readJson(FORM_KEY);
  if (typeof raw !== "object" || raw === null) return DEFAULT_FORM;
  const record = raw as Record<string, unknown>;
  // Older forms stored the concrete ID behind a family tile. Queued tasks keep their original model.
  const saved = record["model"];
  const model =
    record["agent"] === "codex" && typeof saved === "string"
      ? saved.replace(/^gpt-\d+(?:\.\d+)*-(astra|sol|terra|luna)$/u, "$1")
      : saved;
  return {
    // An older build's open `batch` is dropped: the form no longer authors batches, and a
    // silent one would keep grouping tasks with no tile left to end it.
    // A legacy form's `machineId`, `auto` and `repos` are dropped on purpose: a saved machine
    // pick becomes auto, since a silent pin would make a former direct spawner's next task
    // wait on caps it never chose. Its `autoRepo` is the repo only when `auto` was true: with `auto`
    // false it is a stale leftover from an earlier auto session, and a task queued there is a surprise.
    machine: asString(record["machine"]),
    account: asString(record["account"]),
    repo: asString(record["repo"]) ?? (record["auto"] === true ? asString(record["autoRepo"]) : null),
    prompt: asString(record["prompt"]) ?? "",
    worktree: typeof record["worktree"] === "boolean" ? record["worktree"] : DEFAULT_FORM.worktree,
    worktreeByRepo: asWorktreeByRepo(record["worktreeByRepo"]),
    // One pick or the default one: a model is never kept under an agent whose list lacks it.
    ...(modelPickOf(record["agent"], model) ?? { agent: DEFAULT_FORM.agent, model: DEFAULT_FORM.model }),
    // A saved `max` from before the picker dropped it reads as the default: the sheet could not show it selected.
    effort: isOfferedEffort(record["effort"]) ? record["effort"] : DEFAULT_FORM.effort,
    after: asDeps(record["after"]),
    until: TASK_UNTIL.find((until) => until === record["until"]) ?? DEFAULT_FORM.until,
    requires: asRequires(record["requires"]),
  };
}

export function writeForm(form: PersistedForm): void {
  writeJson(FORM_KEY, form);
}

function isHeldKey(key: string): boolean {
  return key.startsWith(HELD_PREFIX) || key.startsWith(HELD_FILES_PREFIX);
}

function heldKey(id: string, files: readonly PickedFile[]): string {
  return `${files.length === 0 ? HELD_PREFIX : HELD_FILES_PREFIX}${id}`;
}

function heldKeys(): string[] {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key !== null && isHeldKey(key)) keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}

/**
 * Stricter than the form: a held task is sent as it stands, so one this build can't parse is dropped,
 * not sent, and so is one whose files don't all read back. Oldest first. Stale ones are read like any
 * other: the store drops them and says so.
 */
export function readHeld(now: number = Date.now()): readonly HeldTask[] {
  const held: HeldTask[] = [];
  for (const key of heldKeys()) {
    const entry = readJson(key);
    if (typeof entry !== "object" || entry === null) continue;
    const task = parseTask(Reflect.get(entry, "task"));
    // Never a manifest at rest: a held task's files are uploaded, and the manifest built, at send.
    if (task === null || task.state !== "queued" || task.spec.attachments !== undefined) continue;
    const raw: unknown = Reflect.get(entry, "files");
    const files =
      raw === undefined ? { files: [], dropped: 0 } : Array.isArray(raw) ? parseFileEntries(raw, now) : null;
    if (files === null || files.dropped > 0 || (raw !== undefined && files.files.length === 0)) continue;
    if (key !== heldKey(task.id, files.files)) continue;
    const failure: unknown = Reflect.get(entry, "failure");
    held.push({ task, files: files.files, failure: typeof failure === "string" ? failure : null, sending: false });
  }
  return held.toSorted(heldOrder).slice(0, HELD_MAX);
}

/**
 * Writes only what changed between two lists, one key per task, so a tab never rewrites a task
 * another tab holds and `sending` (never persisted) costs no write. Never debounced: a held task lost
 * to a kill is a task that never runs.
 */
export function writeHeld(before: readonly HeldTask[], after: readonly HeldTask[]): void {
  const previous = new Map(before.map((entry) => [entry.task.id, entry]));
  for (const { task, files, failure } of after) {
    const was = previous.get(task.id);
    previous.delete(task.id);
    if (was !== undefined && was.task === task && was.failure === failure && sameFiles(was.files, files)) continue;
    writeJson(
      heldKey(task.id, files),
      files.length === 0 ? { task, failure } : { task, files: fileEntries(files), failure },
    );
  }
  for (const [id, { files }] of previous) writeJson(heldKey(id, files), null);
}

/**
 * Keeps the `seance:held:<id>` and `seance:held-files:<id>` keys and this tab's held list in step both ways. Each tab writes only
 * the tasks it changed, and adopts what other tabs wrote from the `storage` event (fired in every
 * other same-origin tab on a write), so no tab's write can replace another's tasks. An adopted list
 * is not written back.
 */
export function trackHeld(
  source: {
    subscribe(listener: () => void): unknown;
    getState(): { readonly held: readonly HeldTask[] };
    adoptHeld(held: readonly HeldTask[]): void;
  },
  onStorage: (handler: (key: string | null) => void) => void,
): void {
  let written = source.getState().held;
  let adopting = false;
  source.subscribe(() => {
    const { held } = source.getState();
    if (held === written) return;
    if (!adopting) writeHeld(written, held);
    written = held;
  });
  onStorage((key) => {
    // A null key is another tab's `localStorage.clear()`.
    if (key !== null && !isHeldKey(key)) return;
    adopting = true;
    try {
      source.adoptHeld(readHeld());
    } finally {
      adopting = false;
    }
  });
}

/** The single-list key an earlier build wrote; cleared like `dropLegacyHidden`, since nothing held under it is kept. */
export function dropLegacyHeld(): void {
  writeJson(LEGACY_HELD_KEY, null);
}

/** No spawn is sent directly any more, so a pending record has nothing left to reconcile; cleared like `dropLegacyHidden`. */
export function dropLegacyPending(): void {
  writeJson(PENDING_KEY, null);
}

/**
 * Machines are removed at the relay now, so nothing local decides what to show.
 * Cleared rather than left behind: a stored list that once meant "don't show
 * these" is the kind of leftover a later reader mistakes for live state.
 */
export function dropLegacyHidden(): void {
  writeJson(HIDDEN_KEY, null);
}

const FORM_ATTACHMENTS_KEY = "seance:form-attachments";

/** What came back at boot, and how many files did not: too old, or unreadable. */
export interface RestoredAttachments {
  readonly files: readonly PickedFile[];
  readonly dropped: number;
}

/**
 * Every file on the form, in order, so the list survives a reload with the prompt; the bytes are kept
 * apart, in Cache Storage under each file's key (`form-bytes.ts`). A stored file is the manifest entry
 * it will be, stamped with its `201`; one not yet stored is its key, name, type and size, stamped when
 * it came onto the form (`fileKeyTime`). Same plaintext as the prompt (names beside it); the objects
 * stay sealed under the PSK.
 */
export function writeFormAttachments(files: readonly PickedFile[]): void {
  writeJson(FORM_ATTACHMENTS_KEY, files.length === 0 ? null : fileEntries(files));
}

/** Files as they are kept at rest, on the form or in a held task: never the bytes. */
function fileEntries(files: readonly PickedFile[]): readonly object[] {
  return files.map(({ key, name, type, size, upload }) =>
    upload.kind === "stored"
      ? { key, id: upload.id, name, type, size, hash: upload.hash, at: upload.at }
      : { key, name, type, size, at: fileKeyTime(key) ?? Date.now() },
  );
}

/** A file not yet stored, held to what `admitFiles` would have made of it; null otherwise. */
function parsePendingEntry(entry: object): Pick<PickedFile, "name" | "type" | "size"> | null {
  const name: unknown = Reflect.get(entry, "name");
  const type: unknown = Reflect.get(entry, "type");
  const size: unknown = Reflect.get(entry, "size");
  if (typeof name !== "string" || attachmentName(name) !== name) return null;
  if (typeof type !== "string" || attachmentType(type) !== type) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > ATTACHMENT_LIMITS.fileBytes)
    return null;
  return { name, type, size };
}

/**
 * Read untrusted, like the form: stored entries through the manifest's own parser, the rest held to
 * `admitFiles`' rules, the whole within the task's limits, so what comes back is a list the form could
 * have held, or nothing. Entries past `STORED_MAX_AGE_MS`, or stamped in the future, are dropped first;
 * a pending file's bytes are read later (`restoreFormBytes`), and one whose bytes are gone is dropped
 * then. Every drop is counted, so the form can say so: a prompt may name a file that didn't come back.
 * An entry an earlier build wrote (stored only, no key) gets a fresh key, so no bytes.
 */
export function readFormAttachments(now: number = Date.now()): RestoredAttachments {
  const raw = readJson(FORM_ATTACHMENTS_KEY);
  if (raw === null) return { files: [], dropped: 0 };
  if (!Array.isArray(raw)) return { files: [], dropped: 1 };
  return parseFileEntries(raw, now) ?? { files: [], dropped: raw.length };
}

/** `fileEntries` read back, fresh ones only (`dropped` counts the rest); null when any entry is malformed. */
function parseFileEntries(raw: readonly unknown[], now: number): RestoredAttachments | null {
  const fresh: { readonly entry: object; readonly at: number; readonly key: string; readonly stored: boolean }[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return null;
    const at: unknown = Reflect.get(entry, "at");
    if (typeof at !== "number" || !Number.isFinite(at)) return null;
    const stored = Reflect.has(entry, "id");
    const key: unknown = Reflect.get(entry, "key");
    const known = typeof key === "string" && fileKeyTime(key) !== null;
    if (!known && (key !== undefined || !stored)) return null;
    if (at <= now && !isStale(at, now)) fresh.push({ entry, at, key: known ? key : mintFileKey(), stored });
  }
  if (fresh.length === 0) return { files: [], dropped: raw.length };
  if (new Set(fresh.map((f) => f.key)).size !== fresh.length) return null;
  const storedEntries = fresh.filter((f) => f.stored);
  const manifest = storedEntries.length === 0 ? [] : parseAttachmentManifest(storedEntries.map((f) => f.entry));
  // The parser answers one ref per entry, in order, or nothing; anything else restores nothing.
  if (manifest?.length !== storedEntries.length) return null;
  const refs = new Map(storedEntries.map((f, i) => [f.key, manifest[i]]));
  const files: PickedFile[] = [];
  for (const { entry, at, key } of fresh) {
    const ref = refs.get(key);
    const pending = ref === undefined ? parsePendingEntry(entry) : null;
    if (ref !== undefined) files.push(restoredFile(ref, at, key));
    else if (pending !== null) files.push(restoredPending({ key, ...pending }));
    else return null;
  }
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (files.length > ATTACHMENT_LIMITS.files || total > ATTACHMENT_LIMITS.totalBytes) return null;
  return { files, dropped: raw.length - files.length };
}

/** Setup's save of a new key or relay: files stored under the old ones would not open or not be found. */
export function dropFormAttachments(): void {
  writeJson(FORM_ATTACHMENTS_KEY, null);
  dropHeldUploads();
}

/**
 * A held task's stored files go back to pending, to upload again at send under the new key or relay;
 * their bytes are kept (`form-bytes.ts`), so the task needn't fail. Entries are rewritten as read, not
 * parsed: `readHeld` still judges them, and an entry this can't place is left for it to drop.
 */
function dropHeldUploads(): void {
  for (const key of heldKeys()) {
    if (!key.startsWith(HELD_FILES_PREFIX)) continue;
    const entry = readJson(key);
    if (typeof entry !== "object" || entry === null) continue;
    const files: unknown = Reflect.get(entry, "files");
    if (!Array.isArray(files)) continue;
    const pending = files.map((file: unknown) => {
      if (typeof file !== "object" || file === null || !Reflect.has(file, "id")) return file;
      const fileKey: unknown = Reflect.get(file, "key");
      const at = typeof fileKey === "string" ? fileKeyTime(fileKey) : null;
      if (at === null) return file;
      const field = (name: string): unknown => Reflect.get(file, name);
      return { key: fileKey, name: field("name"), type: field("type"), size: field("size"), at };
    });
    writeJson(key, { ...entry, files: pending });
  }
}

/**
 * Writes the list at once and whenever a file joins, leaves or stores, so entries the read dropped (by
 * age, or unreadable) are cleared at boot. Never debounced: a reload can follow a pick or a `201` at once.
 */
export function trackFormAttachments(source: {
  subscribe(listener: () => void): unknown;
  getState(): { readonly attachments: readonly PickedFile[] };
}): void {
  const initial = source.getState().attachments;
  let written = fileListShape(initial);
  writeFormAttachments(initial);
  source.subscribe(() => {
    const { attachments } = source.getState();
    const shape = fileListShape(attachments);
    if (shape === written) return;
    written = shape;
    writeFormAttachments(attachments);
  });
}

const FORM_FILES_KEY = "seance:form-files";
/** The unload of a document a share replaced and the boot that follows are seconds apart; older facts are a closed document's. */
export const FORM_FILES_FRESH_MS = 60_000;

/** What the form was doing when the document a share replaced went away. */
export interface FormBeforeShare {
  readonly submitting: boolean;
}

/**
 * Whether a submit was in flight, kept for one reader: a share is a navigation, so it reloads the
 * document and cuts the submit off, and the boot it lands on says so (share-inbox.ts, `reloadCostText`).
 * The files on the form come back by themselves (`readFormAttachments`, `restoreFormBytes`), and say
 * so if one doesn't. Stamped, so that boot can tell a document the share replaced from one closed
 * long ago. An earlier build also wrote a file count here, ignored now.
 */
export function writeFormFiles(state: FormBeforeShare, now: number = Date.now()): void {
  writeJson(FORM_FILES_KEY, { ...state, at: now });
}

/** Null when absent, malformed, or older than `FORM_FILES_FRESH_MS`: then no live document was replaced. */
export function readFormFiles(now: number = Date.now()): FormBeforeShare | null {
  const raw = readJson(FORM_FILES_KEY);
  if (typeof raw !== "object" || raw === null) return null;
  const submitting: unknown = Reflect.get(raw, "submitting");
  const at: unknown = Reflect.get(raw, "at");
  if (typeof submitting !== "boolean") return null;
  if (typeof at !== "number" || now - at > FORM_FILES_FRESH_MS) return null;
  return { submitting };
}

/**
 * Keeps the fact current as the form changes, and restamps it when the page goes
 * away: a share's navigation fires `pagehide` just before the boot that reads it.
 */
export function trackFormFiles(
  source: {
    subscribe(listener: () => void): unknown;
    getState(): { readonly spawning: boolean };
  },
  onHide: (flush: () => void) => void,
): void {
  let facts: FormBeforeShare = { submitting: false };
  writeFormFiles(facts);
  source.subscribe(() => {
    const { spawning } = source.getState();
    if (spawning === facts.submitting) return;
    facts = { submitting: spawning };
    writeFormFiles(facts);
  });
  onHide(() => writeFormFiles(facts));
}

/** Whether a desk shows its Work column: yes until its toggle hid it in this browser. */
export function readWorkColumn(): boolean {
  return readJson(WORK_COLUMN_KEY) !== true;
}

export function writeWorkColumn(shown: boolean): void {
  writeJson(WORK_COLUMN_KEY, shown ? null : true);
}
